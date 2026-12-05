'use strict';
/**
 * Protection against other websites making a signed-in browser change things here (CSRF).
 *
 * Every request that changes something (anything but GET, HEAD, OPTIONS) must:
 *   - come from this site, when the browser says where it came from (the Origin header);
 *   - carry `X-Requested-With: XMLHttpRequest`, which a plain cross-site form can't send;
 *   - carry this session's token in `X-CSRF-Token` (public/js/csrf.js adds both headers).
 * The PVOutput webhook is the one exception: it proves itself with its own secret instead.
 */
const crypto = require('node:crypto');

/** Whether the token sent matches the session's, compared in constant time. */
function validCsrfToken(expected, supplied) {
  return typeof expected === 'string' && /^[a-f0-9]{64}$/.test(expected) &&
    typeof supplied === 'string' && /^[a-f0-9]{64}$/.test(supplied) &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(supplied));
}

/**
 * GET /api/csrf-token: the session's token (made the first time; signed in or not). It is only
 * ever sent in a reply like this, never in a link, and never cached.
 */
function csrfToken(req, res) {
  if (!req.session.csrfToken) req.session.csrfToken = crypto.randomBytes(32).toString('hex');
  res.set('Cache-Control', 'no-store').json({ token: req.session.csrfToken });
}

/** The middleware that checks every request that changes something. */
function csrfProtection(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  // These handlers authenticate with their own webhook secret, not a session.
  const pathname = req.originalUrl.split('?')[0];
  if (/^\/api\/pvoutput\/webhook(?:\/[^/]+)?\/?$/.test(pathname)) return next();
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== req.headers.host) {
        return res.status(403).json({ error: 'CSRF protection: Origin mismatch' });
      }
    } catch (_) { return res.status(403).json({ error: 'CSRF protection: Invalid Origin header' }); }
  }
  if (req.headers['x-requested-with'] !== 'XMLHttpRequest') {
    return res.status(403).json({ error: 'CSRF protection: Missing X-Requested-With header' });
  }
  const supplied = req.headers['x-csrf-token'];
  if (!validCsrfToken(req.session.csrfToken, supplied)) {
    return res.set('X-CSRF-Error', 'token').status(403).json({ error: 'CSRF protection: Invalid session token. Refresh and try again.' });
  }
  next();
}

module.exports = { csrfProtection, csrfToken };
