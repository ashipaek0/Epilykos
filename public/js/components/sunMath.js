/**
 * Where the sun is, and what a cloudless sky would give the panels (the Sun tracker and Sky map cards). No page, no requests.
 *
 * The position uses NOAA's short solar equations (gml.noaa.gov/grad/solcalc/solareqns.PDF), good to a fraction of a degree.
 * A `site` is { lat, lon, timeZone }; a day is its number in the year (1 = 1 January); a time is minutes after local midnight.
 * A position is { alt, az, E, N, U }: degrees above the horizon, compass bearing, and the direction as east, north and up.
 *
 * @module components/sunMath
 */
const RAD = Math.PI / 180, { sin, cos } = Math;
export const DAY = 1440;
const SUNRISE_ALT = -0.833;   // the sun's upper edge on the horizon, bent by the air

export const daysIn = year => (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / 864e5;
export const dayNumber = (year, month, day) => Math.round((Date.UTC(year, month - 1, day) - Date.UTC(year, 0, 1)) / 864e5) + 1;

const zones = new Map();
function zoneFormat(timeZone) {
  if (!zones.has(timeZone)) {
    const make = zone => new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    let f; try { f = make(timeZone || undefined); } catch (_) { f = make('UTC'); }
    zones.set(timeZone, f);
  }
  return zones.get(timeZone);
}
/** The date and time in the site's own time zone: { year, day, minute }. */
export function localNow(timeZone, now = new Date()) {
  const p = Object.fromEntries(zoneFormat(timeZone).formatToParts(now).map(x => [x.type, Number(x.value)]));
  return { year: p.year, day: dayNumber(p.year, p.month, p.day), minute: p.hour * 60 + p.minute };
}
/** Minutes the site's clocks are ahead of UTC on that day (at noon: a clock change happens in the night before). */
export function zoneOffset(timeZone, year, day) {
  const noon = Date.UTC(year, 0, day, 12), l = localNow(timeZone, new Date(noon));
  return Math.round((Date.UTC(l.year, 0, l.day, 0, l.minute) - noon) / 6e4);
}

export function sunAt(lat, lon, offset, day, minute, year = 2027) {
  const g = 2 * Math.PI / daysIn(year) * (day - 1 + ((minute - offset) / 60 - 12) / 24);
  const eq = 229.18 * (0.000075 + 0.001868 * cos(g) - 0.032077 * sin(g) - 0.014615 * cos(2 * g) - 0.040849 * sin(2 * g));
  const dec = 0.006918 - 0.399912 * cos(g) + 0.070257 * sin(g) - 0.006758 * cos(2 * g) + 0.000907 * sin(2 * g) - 0.002697 * cos(3 * g) + 0.00148 * sin(3 * g);
  const h = ((minute - offset + eq + 4 * lon) / 4 - 180) * RAD, l = lat * RAD;
  const E = -cos(dec) * sin(h), N = cos(l) * sin(dec) - sin(l) * cos(dec) * cos(h), U = sin(l) * sin(dec) + cos(l) * cos(dec) * cos(h);
  return { E, N, U, alt: Math.asin(Math.max(-1, Math.min(1, U))) / RAD, az: (Math.atan2(E, N) / RAD + 360) % 360 };
}

/**
 * One day's path: `points` every 5 minutes, `rise` and `set` (minutes, null when it does neither), `top` (its highest,
 * with its `minute`) and `length` (minutes of daylight: 0 or 1440 near the poles).
 */
export function sunDay(site, year, day) {
  const offset = zoneOffset(site.timeZone, year, day), at = m => ({ minute: m, ...sunAt(site.lat, site.lon, offset, day, m, year) });
  const points = []; let rise = null, set = null, top = null, prev = null, up = 0;
  for (let m = 0; m <= DAY; m++) {
    const s = at(m);
    if (m % 5 === 0) points.push(s);
    if (prev && prev.alt < SUNRISE_ALT && s.alt >= SUNRISE_ALT) rise = m % DAY;
    if (prev && prev.alt >= SUNRISE_ALT && s.alt < SUNRISE_ALT) set = m % DAY;
    if (m < DAY && s.alt >= SUNRISE_ALT) up++;
    if (m < DAY && (!top || s.alt > top.alt)) top = s;
    prev = s;
  }
  return { points, rise, set, top, length: up, at };
}

/** The share of the direct sun an array catches: 1 facing it squarely, 0 when the sun is down or behind the panels. */
export function directShare(s, a) {
  if (s.alt <= 0) return 0;
  const t = a.tilt * RAD, z = a.azimuth * RAD;
  return Math.max(0, s.U * cos(t) + sin(t) * (s.E * sin(z) + s.N * cos(z)));
}

/** What the arrays could make under a cloudless sky, in kW: the Meinel clear-sky beam plus a tenth of it as light from the sky. */
export function clearSkyKw(s, arrays, lossFactor = 0.9) {
  if (s.alt <= 0) return 0;
  const air = 1 / (s.U + 0.50572 * (s.alt + 6.07995) ** -1.6364), beam = 1.353 * 0.7 ** (air ** 0.678);
  return arrays.reduce((sum, a) => sum + Math.min(a.kwp, a.kwp * lossFactor * beam * (directShare(s, a) + 0.1 * (1 + cos(a.tilt * RAD)) / 2)), 0);
}

const POINTS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
export const compass = az => POINTS[Math.round(az / 22.5) % 16];
