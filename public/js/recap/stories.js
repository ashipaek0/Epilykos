/**
 * The annual recap's stories, worked out from /api/recap/:year — pure, with no imports and no DOM, so the tests load it
 * as it is (test/recap-stories.test.js). slides.js draws them; player.js plays them.
 */

export const MONTH_LETTERS = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
export const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** An energy for show: { value: '42.9', unit: 'MWh' } from 1 MWh, else kWh. */
export function energy(kwh) {
  const v = Number(kwh) || 0;
  if (Math.abs(v) >= 1000) return { value: (v / 1000).toLocaleString('en-GB', { maximumFractionDigits: 1, minimumFractionDigits: 1 }), unit: 'MWh' };
  return { value: v.toLocaleString('en-GB', { maximumFractionDigits: Math.abs(v) < 10 ? 1 : 0 }), unit: 'kWh' };
}
export const energyText = kwh => { const e = energy(kwh); return `${e.value} ${e.unit}`; };
export const num = v => Number(v || 0).toLocaleString('en-GB', { maximumFractionDigits: 0 });

/** CO2 for show: tonnes from 1 t, else kg. */
export function co2(kg) {
  const v = Number(kg) || 0;
  return v >= 1000 ? { value: (v / 1000).toLocaleString('en-GB', { maximumFractionDigits: 1 }), unit: 't' } : { value: num(v), unit: 'kg' };
}

/** '2025-05-22' → '22 May'; with the year: '22 May 2025'. */
export function dayText(day, withYear = false) {
  if (!day) return '';
  const [y, m, d] = day.split('-').map(Number);
  return `${d} ${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][m - 1]}${withYear ? ' ' + y : ''}`;
}

/** '2024-09' → 'September 2024'. */
export function monthText(ym) {
  if (!ym) return '';
  const [y, m] = ym.split('-').map(Number);
  return `${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][m - 1]} ${y}`;
}

/**
 * The stories of a recap, in order: those with no data are left out. Each is { id, tone, title, duration }.
 * tone: intro, energy, solar, impact, storage, end.
 */
export function buildStories(r) {
  if (!r || !r.period) return [];
  const out = [{ id: 'intro', tone: 'intro', title: `${r.year} in energy` }];
  if (r.energy && r.energy.available) out.push({ id: 'flow', tone: 'energy', title: 'Made and used' });
  if (r.consumption && r.consumption.available) out.push({ id: 'use', tone: 'energy', title: 'Use by month', chart: true });
  if (r.highs && r.highs.available) out.push({ id: 'highs', tone: 'energy', title: 'Busiest and quietest days' });
  if (r.solar && r.solar.available) out.push({ id: 'solar', tone: 'solar', title: 'Solar by month', chart: true });
  if (r.peakSolarDay && r.peakSolarDay.available) {
    out.push({ id: 'best', tone: 'solar', title: 'Best solar day', chart: true });
    out.push({ id: 'perspective', tone: 'solar', title: 'What that day could do' });
  }
  if (r.impact && r.impact.available) out.push({ id: 'impact', tone: 'impact', title: 'CO\u2082 avoided' });
  if (r.battery && r.battery.available) out.push({ id: 'battery', tone: 'storage', title: 'The battery', chart: true });
  if (r.ev && r.ev.available) out.push({ id: 'ev', tone: 'storage', title: 'EV charging' });
  if (r.lifetime && r.lifetime.available) out.push({ id: 'lifetime', tone: 'storage', title: 'Since day one' });
  out.push({ id: 'thanks', tone: 'end', title: `That was ${r.year}` });
  out.push({ id: 'overview', tone: 'end', title: `${r.year} at a glance`, last: true });
  return out.map(s => ({ ...s, duration: s.last ? 0 : s.chart ? 8000 : 6000 }));
}

/**
 * The overview's tiles (at most six), each { id, icon, label, value, unit, sub }, from what the recap has.
 */
export function overviewTiles(r) {
  const tiles = [];
  if (r.energy && r.energy.available) {
    const e = energy(r.energy.producedKwh);
    tiles.push({ id: 'produced', icon: 'sun', color: '--color-solar', label: 'Solar produced', value: e.value, unit: e.unit, sub: `vs. ${energyText(r.energy.consumedKwh)} used` });
  }
  if (r.comparison && r.comparison.available && r.comparison.kind === 'pvgis') {
    tiles.push({ id: 'compare', icon: 'chartLine', color: '--accent', label: 'Against expected', value: `${r.comparison.pctOfExpected}`, unit: '%', sub: 'of what PVGIS expects' });
  } else if (r.comparison && r.comparison.available && r.comparison.kind === 'lastYear') {
    const d = r.comparison.pctOfLastYear - 100;
    tiles.push({ id: 'compare', icon: 'chartLine', color: '--accent', label: 'Against last year', value: `${d >= 0 ? '+' : ''}${d}`, unit: '%', sub: `solar on ${r.year - 1}` });
  } else if (r.peakSolarDay && r.peakSolarDay.available) {
    const e = energy(r.peakSolarDay.kwh);
    tiles.push({ id: 'best', icon: 'sun', color: '--color-solar', label: 'Best solar day', value: e.value, unit: e.unit, sub: dayText(r.peakSolarDay.day) });
  }
  if (r.impact && r.impact.available) {
    const c = co2(r.impact.co2AvoidedKg);
    tiles.push({ id: 'co2', icon: 'cloud', color: '--success', label: 'CO\u2082 avoided', value: c.value, unit: c.unit, sub: `about ${num(r.impact.trees)} trees' worth` });
  }
  if (r.ev && r.ev.available) {
    tiles.push(r.ev.sessions
      ? { id: 'ev', icon: 'plug', color: '--sky-500', label: 'EV charging', value: num(r.ev.sessions), unit: 'sessions', sub: `${num(r.ev.km)} km of driving` }
      : { id: 'ev', icon: 'plug', color: '--sky-500', label: 'EV charging', value: energy(r.ev.kwh).value, unit: energy(r.ev.kwh).unit, sub: `${num(r.ev.km)} km of driving` });
  }
  if (r.lifetime && r.lifetime.available) {
    const reached = (r.lifetime.milestones || []).filter(m => m.thisYear).pop();
    if (reached) tiles.push({ id: 'milestone', icon: 'calendar', color: '--accent', label: 'Milestone', value: energy(reached.kwh).value, unit: energy(reached.kwh).unit, sub: `reached in ${monthText(reached.date).split(' ')[0]}` });
    else { const e = energy(r.lifetime.totalKwh); tiles.push({ id: 'milestone', icon: 'calendar', color: '--accent', label: 'Since day one', value: e.value, unit: e.unit, sub: 'produced in all' }); }
  }
  if (r.battery && r.battery.available && r.battery.cycles) {
    tiles.push({ id: 'battery', icon: 'chartArea', color: '--color-battery', label: 'Battery', value: num(r.battery.cycles), unit: 'cycles', sub: `about ${Math.round(r.battery.cyclesPerWeek)} a week` });
  } else if (r.energy && r.energy.available && r.energy.selfSufficiencyPct !== null && r.energy.selfSufficiencyPct !== undefined) {
    tiles.push({ id: 'self', icon: 'flow', color: '--color-home', label: 'Self-sufficiency', value: String(r.energy.selfSufficiencyPct), unit: '%', sub: 'of the energy you used' });
  }
  return tiles.slice(0, 6);
}

/**
 * The monthly solar as spokes round a clock: January at the top, clockwise. Each bar's length follows the square root
 * of its month (so the area grows with the energy). Returns [{ month, x1, y1, x2, y2, best, empty }].
 */
export function radialBars(monthly, { cx = 150, cy = 150, inner = 34, outer = 120 } = {}) {
  const vals = monthly.map(v => (v === null || v === undefined ? null : Math.max(0, v)));
  const max = Math.max(0, ...vals.filter(v => v !== null));
  const best = max > 0 ? vals.indexOf(max) : -1;
  return vals.map((v, m) => {
    const a = (m * 30 - 90) * Math.PI / 180;
    const len = v && max ? (outer - inner) * Math.sqrt(v / max) : 0;
    const r2 = inner + Math.max(len, 3);
    const round = x => Math.round(x * 10) / 10;
    return { month: m, x1: round(cx + inner * Math.cos(a)), y1: round(cy + inner * Math.sin(a)), x2: round(cx + r2 * Math.cos(a)), y2: round(cy + r2 * Math.sin(a)), best: m === best, empty: !v };
  });
}

/**
 * How `mark` sits among `values`: counts per bin over [min, max], the bin `mark` falls in, and the share of values below
 * it (in %). For "your best day against every day of the year".
 */
export function histogram(values, mark, bins = 24) {
  const vs = (values || []).filter(v => Number.isFinite(v));
  if (!vs.length) return { counts: [], markBin: -1, belowPct: 0 };
  const lo = Math.min(...vs, mark), hi = Math.max(...vs, mark);
  const width = (hi - lo) / bins || 1;
  const counts = Array(bins).fill(0);
  const binOf = v => Math.min(bins - 1, Math.floor((v - lo) / width));
  for (const v of vs) counts[binOf(v)]++;
  const below = vs.filter(v => v < mark).length;
  return { counts, markBin: binOf(mark), belowPct: Math.round(below / vs.length * 100) };
}

/** A smooth-enough line through the months that have a value: SVG path data, and the points. */
export function linePoints(monthly, { w = 300, h = 120, pad = 6, max = 100 } = {}) {
  const pts = [];
  monthly.forEach((v, m) => { if (v !== null && v !== undefined) pts.push({ m, v, x: Math.round(pad + m * (w - 2 * pad) / 11), y: Math.round(h - pad - (h - 2 * pad) * Math.min(v, max) / max) }); });
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${p.x},${p.y}`).join(' ');
  return { d, pts, area: pts.length ? `${d} L${pts[pts.length - 1].x},${h - pad} L${pts[0].x},${h - pad} Z` : '' };
}

/** Bars for the monthly use: { x, y, w, h, value, month, best } scaled to the tallest month. */
export function monthBars(monthly, highlight, { w = 300, h = 140, gap = 4 } = {}) {
  const max = Math.max(1, ...monthly.filter(v => v !== null));
  const bw = (w - gap * 11) / 12;
  return monthly.map((v, m) => {
    const bh = v ? Math.max(2, Math.round(h * v / max)) : 0;
    return { month: m, value: v, x: Math.round(m * (bw + gap) * 10) / 10, y: h - bh, w: Math.round(bw * 10) / 10, h: bh, best: highlight === m };
  });
}

/**
 * The recap year to offer on the dashboard: this year through December (its recap opens on 1 December, as on VRM),
 * and last year through January. `years` from /api/recap/years.
 */
export function bannerYear(now, years) {
  const y = now.getMonth() === 11 ? now.getFullYear() : now.getMonth() === 0 ? now.getFullYear() - 1 : null;
  return y !== null && (years || []).includes(y) ? y : null;
}

/** The year asked for in the address (?recap=2025), or null. */
export function yearFromQuery(search) {
  const m = /[?&]recap=(\d{4})(?:&|$)/.exec(search || '');
  return m ? Number(m[1]) : null;
}
