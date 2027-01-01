/**
 * The Sun tracker and Sky map cards' settings (served at /api/sun, routes/sun.js): where the site is, its time zone and
 * its solar panels, from Settings > Forecast. The browser works out the sun's position itself (public/js/components/sunMath.js),
 * so nothing is asked of any service.
 *
 * Where the sun stands at a given minute tells where you are, so a visitor gets { visible: false } unless the owner shares
 * the cards (off by default, one switch for both), and then a place rounded to a whole degree (about 110 km).
 *
 * @module sunCards
 */
'use strict';
const { getConfig, setConfig } = require('./database');
const { timeZoneName } = require('./localTime');

const SHARE_KEY = 'sun_cards_public';
const isShared = () => getConfig(SHARE_KEY) === 'true';
function setShared(on) { setConfig(SHARE_KEY, on === true ? 'true' : 'false'); return isShared(); }

/** A saved number within its limits, or null. An empty setting is not 0. */
function numberIn(key, min, max) {
  const raw = getConfig(key);
  if (raw === null || raw === undefined || String(raw).trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function view({ authed = false } = {}) {
  if (!authed && !isShared()) return { visible: false, reason: 'private' };
  const lat = numberIn('solar_latitude', -90, 90), lon = numberIn('solar_longitude', -180, 180);
  const place = v => (authed ? v : Math.round(v) + 0);
  let arrays = [];
  try { arrays = require('./solar').getArrays(); } catch (_) { /* no panels saved */ }
  const value = {
    visible: true, authed,
    place: lat === null || lon === null ? null : { lat: place(lat), lon: place(lon), rounded: !authed },
    timeZone: timeZoneName(),
    arrays: arrays.map(a => ({ name: a.name, kwp: a.kwp, tilt: a.tilt, azimuth: ((a.azimuth % 360) + 360) % 360 })),
    // The share of the panels' rating left after the site's usual losses, as the forecast uses it.
    lossFactor: numberIn('solar_loss_factor', 0.01, 1) || 0.9,
  };
  if (authed) value.shared = isShared();
  return value;
}

module.exports = { view, isShared, setShared, SHARE_KEY };
