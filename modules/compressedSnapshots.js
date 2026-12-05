'use strict';
/**
 * The daily snapshots in data/snapshots: gzipped copies of the database.
 *
 * Making one: a consistent copy is taken into a private staging folder, compressed (never larger
 * than its free-space allowance), then decompressed again and compared by SHA-256 with the copy,
 * so a snapshot is only kept once it is known to be readable. It is then linked into the folder,
 * and only after that are the oldest snapshots removed, keeping the newest two.
 *
 * Names carry a 20-digit generation number, so "newest" never depends on the clock:
 *   energy-snapshot-g00000000000000000042-2026-12-05T03-00-00-<uuid>.db.gz
 * Older plain `.db` snapshots are still listed and may be restored.
 */
const fs = require('node:fs'), path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { Transform, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createGzip, createGunzip } = require('node:zlib');
const { createBackupSnapshot } = require('./sqliteSnapshot');
const { gzipLimit, StorageAdmissionError } = require('./snapshotBudget');
const { createRestoreStaging, reapRestoreStaging } = require('./restoreStaging');
const { readSpace } = require('./storageStatus');
const host = require('./hostActions');
const { logger } = require('./logger');
const { syncPath: sync } = require('./fsSync');

const MODERN = /^energy-snapshot-g([0-9]{20})-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d)-[0-9a-f-]{36}\.db\.gz$/;
const LEGACY = /^energy-snapshot-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.db$/;
const KEEP = 2;                         // snapshots kept after a new one is made
const SPACE_GUARD = 16 * 1024 * 1024;   // spare room kept free while compressing

/** Flushes a folder's entries to disk (Windows has no such call, and doesn't need it). */
function syncDir(dir) { if (process.platform !== 'win32') sync(dir); }

/**
 * The snapshots in a folder, newest first: { name, path, time, size, format, generation, managed }.
 * "managed" means Epilykos made it (and may prune it); other `.db` files are listed but never removed.
 */
function getSnapshots(directory) {
  let names;
  try { names = fs.readdirSync(directory); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const found = [];
  for (const name of names) {
    const modern = MODERN.exec(name);
    if (!modern && !name.endsWith('.db')) continue;
    const file = path.join(directory, name);
    let info;
    try { info = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    // A new snapshot is briefly linked from its staging folder too, hence up to 2 links.
    // 18 bytes is the smallest a gzip file can be.
    if (!info.isFile() || info.nlink > (modern ? 2 : 1) || (modern && info.size < 18)) continue;
    found.push({ name, path: file, time: info.mtimeMs, size: info.size, format: modern ? 'gzip' : 'sqlite',
      generation: modern ? BigInt(modern[1]) : 0n, managed: Boolean(modern || LEGACY.test(name)) });
  }
  // Highest generation first; then newest file; then by name, so the order never wobbles.
  return found.sort((a, b) => {
    if (a.generation !== b.generation) return a.generation > b.generation ? -1 : 1;
    return b.time - a.time || a.name.localeCompare(b.name);
  });
}

/** Stops with "not enough space" unless `bytes` are free (above the floor an Epilykos box keeps). */
function requireSpace(directory, bytes) {
  const space = readSpace(directory);
  const appliance = Boolean(process.env.EPILYKOS_MAINTENANCE_LOCK) || host.available();
  const floor = appliance ? space.maintenance_floor_bytes : 0;
  if (!space.available || space.available_bytes - floor < bytes) {
    throw new StorageAdmissionError('Not enough DATA space for compressed snapshot output and scratch');
  }
}

/**
 * Takes a snapshot of `db` into the `snapshots` folder. `onPhase` reports each step (used by the
 * tests to cut in at exact moments). Returns { name, path, sha256, bytes, size }.
 */
async function createCompressedSnapshot(db, snapshots, { directory = path.dirname(snapshots), signal, leaseFds = [], now = Date.now, onPhase = () => {} } = {}) {
  directory = path.resolve(directory);
  snapshots = path.resolve(snapshots);
  signal?.throwIfAborted();
  fs.mkdirSync(snapshots, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(snapshots).isDirectory()) throw new Error('Snapshot directory must be a real directory');
  syncDir(path.dirname(snapshots));
  await reapRestoreStaging(directory, { signal });
  const prior = getSnapshots(snapshots).filter(s => s.managed);
  const generation = (prior[0]?.generation || 0n) + 1n;
  if (generation.toString().length > 20) throw new Error('Snapshot generation exhausted');
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const name = `energy-snapshot-g${String(generation).padStart(20, '0')}-${stamp}-${randomUUID()}.db.gz`;
  const published = path.join(snapshots, name);
  const job = await createRestoreStaging(directory, { role: 'snapshot-capture' });
  try {
    const raw = path.join(job.directory, 'snapshot.db');
    const compressed = raw + '.gz';
    const scratch = path.join(job.directory, 'scratch');
    fs.mkdirSync(scratch, { mode: 0o700 });

    // 1. A consistent copy of the database.
    const jobLease = job.leaseFd === undefined ? [] : [job.leaseFd];
    await createBackupSnapshot(db, raw, { signal, compressed: true, scratch, leaseFds: [...leaseFds, ...jobLease] });
    fs.chmodSync(raw, 0o600);
    onPhase('captured');

    // 2. Compress it, hashing what goes in and stopping if the output outgrows its allowance.
    const original = fs.statSync(raw);
    const maximum = gzipLimit(original.size);
    if (!Number.isSafeInteger(maximum)) throw new StorageAdmissionError('Snapshot allocation is too large');
    const hash = createHash('sha256');
    let bytes = 0, compressedBytes = 0;
    requireSpace(directory, maximum + SPACE_GUARD);
    const hashInput = new Transform({ transform(chunk, _, done) { bytes += chunk.length; hash.update(chunk); done(null, chunk); } });
    const meterOutput = new Transform({
      transform(chunk, _, done) {
        try {
          compressedBytes += chunk.length;
          if (compressedBytes > maximum) throw new StorageAdmissionError('Compressed snapshot exceeded its output allowance');
          const written = fs.existsSync(compressed) ? fs.statSync(compressed).size : 0;
          requireSpace(directory, Math.max(0, maximum - written) + SPACE_GUARD);
          done(null, chunk);
        } catch (error) { done(error); }
      },
    });
    await pipeline(fs.createReadStream(raw), hashInput, createGzip(), meterOutput,
      fs.createWriteStream(compressed, { flags: 'wx', mode: 0o600 }), { signal });
    const sha256 = hash.digest('hex');
    onPhase('compressed');

    // 3. Decompress it again and check it gives back exactly the copy.
    const verify = createHash('sha256');
    let verified = 0;
    const check = new Writable({
      write(chunk, _, done) {
        try {
          verified += chunk.length;
          if (verified > bytes) throw new Error('Compressed snapshot expands beyond its source size');
          requireSpace(directory, SPACE_GUARD);
          verify.update(chunk);
          done();
        } catch (error) { done(error); }
      },
    });
    await pipeline(fs.createReadStream(compressed), createGunzip(), check, { signal });
    const after = fs.statSync(raw);
    const copyUnchanged = after.dev === original.dev && after.ino === original.ino && after.size === original.size && after.mtimeMs === original.mtimeMs;
    if (bytes !== original.size || verified !== bytes || verify.digest('hex') !== sha256 || !copyUnchanged) {
      throw new Error('Compressed snapshot verification does not match its validated source');
    }
    signal?.throwIfAborted();
    sync(raw); sync(compressed);
    onPhase('verified');

    // 4. Publish it in the snapshots folder, safely on disk, and drop it from staging.
    fs.linkSync(compressed, published); onPhase('linked');
    syncDir(snapshots); onPhase('durable');
    fs.unlinkSync(compressed); syncDir(job.directory); onPhase('detached');

    // 5. Only now, with the new one safe, remove the oldest. Files Epilykos didn't make are never touched.
    for (const old of getSnapshots(snapshots).filter(s => s.managed).slice(KEEP)) {
      fs.unlinkSync(old.path); syncDir(snapshots); onPhase('pruned');
    }
    return { name, path: published, sha256, bytes, size: compressedBytes };
  } finally {
    try { job.cleanup(); } catch (error) { logger.warn('Snapshot staging cleanup deferred: ' + error.message); }
  }
}
module.exports = { createCompressedSnapshot, getSnapshots };
