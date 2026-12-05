'use strict';
/**
 * Keeps work that started before a restore from writing into the restored database.
 *
 * Each request and each background task runs inside `run()`, which tags it (and everything it
 * awaits) with the current "generation". A restore bumps the generation with `retire()`. Work
 * from before then is now stale: `assertCurrent()` throws for it (503, "retry the request").
 */
const { AsyncLocalStorage } = require('node:async_hooks');

const context = new AsyncLocalStorage();
let generation = 0;

/** Runs `fn` (and all it awaits) tagged with the current generation. */
function run(fn) { return context.run({ generation }, fn); }

/** Whether the running work belongs to the current database (work outside run() always does). */
function isCurrent() {
  const scope = context.getStore();
  return !scope || scope.generation === generation;
}

/** Throws when the running work started before the last restore. */
function assertCurrent() {
  if (!isCurrent()) throw Object.assign(new Error('The database was restored while this work was running; retry the request'), { code: 'DB_RETIRED', status: 503 });
}
/** A restore swapped the database: everything running until now is stale. */
function retire() { generation++; }

/**
 * Brings the running work up to date. Only the restore itself does this, so it can finish its
 * reply (and keep the person signed in) on the restored database. All other work stays stale.
 */
function refresh() {
  const scope = context.getStore();
  if (scope) scope.generation = generation;
}

module.exports = { run, isCurrent, assertCurrent, retire, refresh };
