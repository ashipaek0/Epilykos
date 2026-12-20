'use strict';
/**
 * The admin password and sign-in.
 *
 * The password is stored as "salt:hash" (scrypt) in data/settings-password, never as plain text.
 * It comes from one of these, in this order:
 *   1. the SETTINGS_PASSWORD environment variable (then it can't be changed from Settings);
 *   2. data/settings-password (an old plain-text file is converted to salt:hash on first start);
 *   3. a random password written there on first start, until the setup wizard sets a real one.
 *
 * Also here: the "signed in?" check for routes, and the limits on password attempts.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { rateLimit } = require('express-rate-limit');

const PASSWORD_FILE = path.join(__dirname, '..', 'data', 'settings-password');

let storedSalt = null;
let storedHash = null;

function hashPasswordWithSalt(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

/** Uses `password` from now on (with a new random salt), and saves it to the file when `save`. */
function usePassword(password, { save = false } = {}) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPasswordWithSalt(password, salt);
  if (save) {
    fs.mkdirSync(path.dirname(PASSWORD_FILE), { recursive: true });
    fs.writeFileSync(PASSWORD_FILE, `${salt}:${hash}`, { mode: 0o600 });
  }
  storedSalt = salt;
  storedHash = hash;
}

const passwordEnvManaged = !!process.env.SETTINGS_PASSWORD;

/** Works out the password at start-up (see the list at the top). */
function loadPassword() {
  if (passwordEnvManaged) {
    usePassword(process.env.SETTINGS_PASSWORD);
    // Still accepted, so an existing install keeps working; the wizard needs 12 for a new one.
    if (process.env.SETTINGS_PASSWORD.length < 12) {
      console.warn('⚠️  SETTINGS_PASSWORD is shorter than 12 characters. Use at least 12: remote access refuses a shorter admin password.');
    }
    return;
  }
  try {
    if (!fs.existsSync(PASSWORD_FILE)) {
      usePassword(crypto.randomBytes(8).toString('hex'), { save: true });
      console.warn('⚠️  WARNING: No SETTINGS_PASSWORD provided in environment.');
      console.warn('🔒  A random password has been generated and saved securely to data/settings-password');
      return;
    }
    const content = fs.readFileSync(PASSWORD_FILE, 'utf8').trim();
    if (!content) throw new Error('Empty password file');
    if (content.includes(':')) {
      [storedSalt, storedHash] = content.split(':');
    } else {
      // A password file from an old version holds the password itself: replace it with salt:hash.
      usePassword(content, { save: true });
      console.log('🔒 Migrated settings password from plain text to salted hash');
    }
  } catch (err) {
    // Can't read or write the file: use a random password nobody knows rather than none at all.
    usePassword(crypto.randomBytes(8).toString('hex'));
    console.error('Failed to persist settings password:', err.message);
  }
}
loadPassword();

// A longer "password" costs nothing extra to check but is never a real one.
const MAX_PASSWORD_LENGTH = 1024;

/** Whether `inputPassword` is the admin password (blocks while it hashes: prefer the async one). */
function verifyPassword(inputPassword) {
  if (typeof inputPassword !== 'string' || inputPassword.length > MAX_PASSWORD_LENGTH || !storedSalt || !storedHash) return false;
  const computedHash = hashPasswordWithSalt(inputPassword, storedSalt);
  try {
    return crypto.timingSafeEqual(Buffer.from(computedHash, 'hex'), Buffer.from(storedHash, 'hex'));
  } catch (_) {
    return false;
  }
}

/**
 * The same check without blocking the server: scrypt takes ~50 ms (several
 * hundred on a Raspberry Pi), and the synchronous version stops every other
 * request, the live dashboard included, for that long on each attempt.
 */
function verifyPasswordAsync(inputPassword) {
  if (typeof inputPassword !== 'string' || inputPassword.length > MAX_PASSWORD_LENGTH || !storedSalt || !storedHash) return Promise.resolve(false);
  const salt = storedSalt, expected = storedHash;
  return new Promise(resolve => {
    crypto.scrypt(inputPassword, salt, 64, (err, key) => {
      if (err) return resolve(false);
      try { resolve(crypto.timingSafeEqual(key, Buffer.from(expected, 'hex'))); } catch (_) { resolve(false); }
    });
  });
}

/** Changes the admin password (Settings → Security, the setup wizard). Refused when it comes from the environment. */
function setSettingsPassword(pw) {
  if (passwordEnvManaged) {
    const err = new Error('Password is managed by environment');
    err.status = 403;
    throw err;
  }
  usePassword(String(pw), { save: true });
  return true;
}

/** Route guard: lets signed-in requests through; others get 401 (API) or the sign-in page. */
function isAuthenticated(req, res, next) {
  if (req.session && req.session.authenticated) {
    return next();
  }
  if (req.xhr || req.originalUrl.startsWith('/api/')) {
    res.status(401).json({ error: 'Authentication required' });
  } else {
    res.redirect('/login');
  }
}

// Limits on password attempts, for every route that checks the admin password:
//   - 10 a minute from one address (the address Express reports: modules/trustProxy.js explains
//     why a forwarded address is only believed from a trusted proxy);
//   - 30 a minute from all addresses together, so many addresses can't add up to unlimited tries.
const perAddressLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  message: { error: 'Too many login attempts, please try again later' }
});
const GLOBAL_WINDOW_MS = 60 * 1000;
const GLOBAL_LIMIT = 30;
let globalAttempts = [];
function resetLoginThrottle() { globalAttempts = []; }

function globalLoginGuard(req, res, next) {
  const now = Date.now();
  globalAttempts = globalAttempts.filter(t => now - t < GLOBAL_WINDOW_MS);
  if (globalAttempts.length >= GLOBAL_LIMIT) {
    const wait = Math.max(1, Math.ceil((globalAttempts[0] + GLOBAL_WINDOW_MS - now) / 1000));
    res.set('Retry-After', String(wait));
    return res.status(429).json({ error: 'Too many login attempts, please try again later' });
  }
  globalAttempts.push(now);
  next();
}
/** Both limits, as one middleware. */
function loginLimiter(req, res, next) {
  perAddressLimiter(req, res, err => (err ? next(err) : globalLoginGuard(req, res, next)));
}

// Exported from here too, for routes and tests that load it with the sign-in check.
const { csrfProtection } = require('./csrfProtection');

module.exports = {
  isAuthenticated,
  loginLimiter,
  csrfProtection,
  passwordEnvManaged,
  verifyPassword,
  verifyPasswordAsync,
  setSettingsPassword,
  resetLoginThrottle,
  MAX_PASSWORD_LENGTH
};

