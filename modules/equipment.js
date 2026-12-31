'use strict';
/**
 * The Equipment card's data: the inverter, the panels and the battery, with where each value came from.
 *
 *   device      read from the equipment itself (its firmware, serial and ratings, when the profile reads them)
 *   you         typed in by the owner (make, model, install and warranty dates, the panels, the battery)
 *   calculated  worked out from readings and the above (cycles, the best output against what the panels are rated for)
 *
 * Nothing here is guessed: a value with no source is left out, and the card shows "Add details" to the owner.
 *
 * What a visitor may see is the owner's choice (`public`, off by default). Even then a visitor never gets the serial
 * numbers, the install and warranty dates, notes or the checks: those are built only for a signed-in user, and the
 * serial numbers only leave this module through `serials()`, which its route gives to a signed-in user alone.
 *
 * Typed details are one JSON setting (`equipment_settings`), checked and trimmed by `cleanSettings`.
 *
 * @module equipment
 */
const { getDb, getConfig, setConfig } = require('./database');
const { localDateString } = require('./localTime');

const KEY = 'equipment_settings';
const NOW_CACHE_MS = 15 * 1000;
const CYCLES_CACHE_MS = 30 * 60 * 1000;

const DEFAULTS = Object.freeze({
  public: false,
  inverter: { make: '', model: '', installed: null, warrantyEnd: null, notes: '' },
  panels: [],                      // one per solar array (Settings > Forecast), by position: { brand, wp, count }
  battery: { make: '', model: '', chemistry: '', ah: null, voltage: null, usableKwh: null, ratedCycles: null, installed: null, warrantyEnd: null },
});
const CHEMISTRIES = ['', 'lithium', 'lead-acid'];
const MAX_ARRAYS = 12;

const text = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
// A real calendar day: new Date('2026-02-30') is accepted by JavaScript (it becomes 2 March), so the day must come back unchanged.
const date = v => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : null;
};
const num = (v, lo, hi) => {
  if (v === null || v === '' || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= lo && n <= hi ? n : null;
};

/** The settings with every value checked; anything unknown is dropped. */
function cleanSettings(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const inv = r.inverter && typeof r.inverter === 'object' ? r.inverter : {};
  const bat = r.battery && typeof r.battery === 'object' ? r.battery : {};
  const panels = (Array.isArray(r.panels) ? r.panels : []).slice(0, MAX_ARRAYS).map(p => {
    const q = p && typeof p === 'object' ? p : {};
    return { brand: text(q.brand, 60), wp: num(q.wp, 1, 2000), count: num(q.count, 1, 1000) };
  });
  return {
    public: r.public === true,
    inverter: { make: text(inv.make, 60), model: text(inv.model, 80), installed: date(inv.installed), warrantyEnd: date(inv.warrantyEnd), notes: text(inv.notes, 300) },
    panels,
    battery: {
      make: text(bat.make, 60), model: text(bat.model, 80),
      chemistry: CHEMISTRIES.includes(bat.chemistry) ? bat.chemistry : '',
      ah: num(bat.ah, 1, 100000), voltage: num(bat.voltage, 1, 1000), usableKwh: num(bat.usableKwh, 0.1, 100000),
      ratedCycles: num(bat.ratedCycles, 1, 100000), installed: date(bat.installed), warrantyEnd: date(bat.warrantyEnd),
    },
  };
}

function loadSettings() {
  try { return cleanSettings(JSON.parse(getConfig(KEY) || '{}')); } catch (_) { return cleanSettings({}); }
}

function saveSettings(raw) {
  const s = cleanSettings(raw);
  setConfig(KEY, JSON.stringify(s));
  invalidate();
  return s;
}

// ── What the devices report ───────────────────────────────────────────────────

// Profiles name the same reading differently (Voltronic "rating_", Phocos "rated_"), so each field lists its names.
const IDENTITY = {
  firmware: ['firmware_version'],
  displayFirmware: ['display_firmware_version'],
  bleFirmware: ['ble_firmware_version'],
  serial: ['serial_number'],
  unitType: ['setting_unit_type', 'device_type'],
  ratedPowerW: ['rated_output_power', 'rating_output_power', 'inverter_rated_power', 'rated_power'],
  ratedVa: ['rated_output_va', 'rating_output_va'],
  ratedVoltage: ['rated_output_voltage', 'rating_output_voltage'],
  ratedCurrent: ['rated_output_current', 'rating_output_current'],
  ratedFrequency: ['rated_output_frequency', 'rating_output_frequency'],
  batteryVoltage: ['rated_battery_voltage', 'rating_battery_voltage'],
  batteryType: ['setting_battery_type_label'],
  mode: ['inverter_mode'],
  loadPercent: ['load_percent', 'load_percentage'],
};
const UNIT_SERIAL = /^unit(\d{1,2})_serial_number$/;

function latestReadings(db) {
  const out = new Map();
  for (const r of db.prepare('SELECT metric, value, value_text, timestamp FROM latest_metrics').all()) out.set(r.metric, r);
  return out;
}

const textOf = r => {
  if (!r) return null;
  const v = r.value_text != null && String(r.value_text).trim() !== '' ? String(r.value_text) : (Number.isFinite(Number(r.value)) ? String(r.value) : null);
  return v === null ? null : v.trim().slice(0, 80) || null;
};
const numberOf = r => (r && r.value !== null && Number.isFinite(Number(r.value)) ? Number(r.value) : null);

/** A firmware the inverter reports as "VERFW:00072.70" is shown as "72.70". */
function tidyFirmware(v) {
  if (!v) return null;
  if (/^[0-9A-F]{4}(-[0-9A-F]{4})+$/i.test(String(v))) return String(v);   // hex groups (Deye): every part matters
  const m = /(\d+(?:\.\d+)*)\s*$/.exec(String(v).replace(/^[A-Za-z]+:/, ''));
  return m ? m[1].replace(/^0+(?=\d)/, '') : String(v);
}

function pick(readings, names) {
  for (const n of names) if (readings.has(n)) return readings.get(n);
  return null;
}

/** What the inverter reports about itself, and the serials (kept apart: they are never part of the view). */
function inverterIdentity(readings) {
  const id = {};
  for (const [field, names] of Object.entries(IDENTITY)) {
    const r = pick(readings, names);
    if (!r) continue;
    id[field] = ['ratedPowerW', 'ratedVa', 'ratedVoltage', 'ratedCurrent', 'ratedFrequency', 'batteryVoltage', 'loadPercent'].includes(field) ? numberOf(r) : textOf(r);
  }
  if (id.firmware) id.firmware = tidyFirmware(id.firmware);
  if (id.displayFirmware) id.displayFirmware = tidyFirmware(id.displayFirmware);
  if (id.bleFirmware) id.bleFirmware = tidyFirmware(id.bleFirmware);
  const serials = [];
  if (id.serial) serials.push({ unit: null, serial: id.serial });
  for (const [metric, r] of readings) {
    const m = UNIT_SERIAL.exec(metric);
    const v = m && textOf(r);
    if (v && /\w/.test(v) && !/^0+$/.test(v)) serials.push({ unit: Number(m[1]), serial: v });
  }
  delete id.serial;
  for (const k of Object.keys(id)) if (id[k] === null || id[k] === '') delete id[k];
  return { id, serials };
}

/** "••••4821": enough to tell units apart, not enough to quote to a manufacturer. */
const mask = s => `••••${String(s).slice(-4)}`;

// ── Panels, battery ───────────────────────────────────────────────────────────

function solarArrays() {
  try { return require('./solar').getArrays(); } catch (_) { return []; }
}

const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
/** 180 → "south", 95 → "east". The azimuth is the compass direction the panels face. */
function facing(azimuth) { return COMPASS[Math.round((((azimuth % 360) + 360) % 360) / 45) % 8]; }

/** The highest solar power (W) today and in the last 30 days, from the stored readings. */
function solarBest(db, now = new Date()) {
  try {
    const { dailySolarPeaks } = require('./peaks');
    const to = Math.floor(now.getTime() / 1000) + 1;
    const from = to - 30 * 86400;
    const days = dailySolarPeaks(db, from, to, localDateString(new Date(from * 1000)));
    let best30 = null;
    // A day with no output recorded is unknown, not 0 W: a card saying "best today 0 W" would be a claim nobody measured.
    for (const v of days.values()) if (v > 0 && (best30 === null || v > best30)) best30 = v;
    const today = days.get(localDateString(now));
    return { todayW: today > 0 ? today : null, best30W: best30 };
  } catch (_) { return { todayW: null, best30W: null }; }
}

let cyclesCache = null;
/** Full cycles since `fromDay` (energy discharged ÷ usable kWh), from the day totals of the mapped discharge counter. */
function cyclesSince(db, usableKwh, fromDay, now = Date.now()) {
  if (!(usableKwh > 0)) return null;
  const key = `${usableKwh}|${fromDay || ''}`;
  if (cyclesCache && cyclesCache.key === key && now - cyclesCache.at < CYCLES_CACHE_MS) return cyclesCache.value;
  let value = null;
  try {
    let roles = {};
    try { roles = JSON.parse(getConfig('role_metrics') || '{}') || {}; } catch (_) { roles = {}; }
    const metric = typeof roles.daily_battery_discharge === 'string' ? roles.daily_battery_discharge.trim() : '';
    if (metric) {
      const { dailyFigures, firstReading } = require('./dailyAverages');
      const first = firstReading(db, metric);
      const from = fromDay ? Math.floor(new Date(`${fromDay}T00:00:00`).getTime() / 1000) : first;
      if (first !== null && from) {
        const days = dailyFigures(db, metric, 'total', Math.max(from, first), Math.floor(now / 1000));
        let kwh = 0;
        for (const v of days.values()) if (Number.isFinite(v) && v > 0) kwh += v;
        value = { cycles: Math.round(kwh / usableKwh), days: days.size, dischargedKwh: Math.round(kwh) };
      }
    }
  } catch (_) { value = null; }
  cyclesCache = { key, at: now, value };
  return value;
}

// ── Checks ────────────────────────────────────────────────────────────────────

const LEAD = /agm|flood|gel|lead|vrla/i;
const LITHIUM = /li|pylon|lfp|lithium|lifepo/i;
const chemistryOf = label => (label ? (LEAD.test(label) ? 'lead-acid' : LITHIUM.test(label) ? 'lithium' : null) : null);

const dayDiff = (a, b) => Math.round((new Date(`${b}T00:00:00`) - new Date(`${a}T00:00:00`)) / 86400000);

/**
 * Things the figures say that are worth a look. Each is { level: 'ok' | 'warn', title, text }, and only what can be
 * judged from what is known is included. Signed-in users only.
 */
function buildChecks({ id, arrays, inverter, battery, totalKwp, today }) {
  const out = [];
  const ac = id.ratedPowerW || null;
  if (ac && totalKwp > 0) {
    const ratio = Math.round(totalKwp * 1000 / ac * 100) / 100;
    out.push(ratio > 1.6
      ? { level: 'warn', title: 'Panels to inverter', text: `${totalKwp} kWp on a ${ac / 1000} kW inverter is ${ratio}. Above about 1.6 the inverter clips the midday peak.` }
      : { level: 'ok', title: 'Panels to inverter', text: `${totalKwp} kWp on a ${ac / 1000} kW inverter is ${ratio}${ratio >= 1 ? ', normal for a hybrid' : ''}.` });
  }
  const invChem = chemistryOf(id.batteryType);
  if (invChem && battery.chemistry) {
    out.push(invChem === battery.chemistry
      ? { level: 'ok', title: 'Battery type', text: `The inverter is set to ${id.batteryType}, matching the battery you entered.` }
      : { level: 'warn', title: 'Battery type', text: `The inverter is set to ${id.batteryType} but the battery you entered is ${battery.chemistry}. The charge settings may be wrong for it.` });
  }
  if (id.batteryVoltage && battery.voltage) {
    const apart = Math.abs(id.batteryVoltage - battery.voltage) / id.batteryVoltage;
    if (apart > 0.2) out.push({ level: 'warn', title: 'Battery voltage', text: `The inverter expects ${id.batteryVoltage} V and the battery you entered is ${battery.voltage} V.` });
  }
  arrays.forEach(a => {
    let lat = Number(getConfig('solar_latitude'));
    if (!Number.isFinite(lat)) lat = null;
    const wantAzimuth = lat !== null && lat < 0 ? 0 : 180;
    const off = Math.abs(((a.azimuth - wantAzimuth + 540) % 360) - 180);
    if (lat !== null && off > 45) out.push({ level: 'warn', title: `${a.name} direction`, text: `Faces ${facing(a.azimuth)} (${Math.round(a.azimuth)}°), more than 45° from due ${wantAzimuth === 180 ? 'south' : 'north'}. It peaks earlier or later in the day and produces less over a year. That is expected, not a fault.` });
  });
  for (const [what, end] of [['Inverter', inverter.warrantyEnd], ['Battery', battery.warrantyEnd]]) {
    if (!end) continue;
    const left = dayDiff(today, end);
    if (left < 0) out.push({ level: 'warn', title: `${what} warranty`, text: `Ended on ${end}.` });
    else if (left <= 90) out.push({ level: 'warn', title: `${what} warranty`, text: `Ends on ${end}, in ${left} day${left === 1 ? '' : 's'}. Check anything you want covered first.` });
  }
  return out;
}

// ── The view ──────────────────────────────────────────────────────────────────

const round = (n, d = 1) => (n === null || n === undefined ? null : Math.round(n * 10 ** d) / 10 ** d);

/** Years and months between two dates, as "2 y 9 m"; null when the date is missing or in the future. */
function ageOf(from, today) {
  if (!from) return null;
  const days = dayDiff(from, today);
  if (days < 0) return null;
  const months = Math.floor(days / 30.44);
  return { days, years: round(days / 365.25, 1), text: months >= 12 ? `${Math.floor(months / 12)} y ${months % 12} m` : `${months} m` };
}

let viewCache = null;
function invalidate() { viewCache = null; cyclesCache = null; }

/**
 * The card's figures. `authed` is a signed-in user: only then are the serials (masked), the dates and the checks built.
 * A visitor gets { visible: false } unless the owner has made the card public.
 */
function view({ authed = false, now = new Date(), db = getDb() } = {}) {
  const settings = loadSettings();
  if (!authed && !settings.public) return { visible: false, reason: 'private' };
  const key = authed ? 'admin' : 'visitor';
  if (viewCache && viewCache.key === key && now.getTime() - viewCache.at < NOW_CACHE_MS) return viewCache.value;

  const readings = latestReadings(db);
  const { id, serials } = inverterIdentity(readings);
  const today = localDateString(now);

  const arrays = solarArrays();
  const totalKwp = round(arrays.reduce((t, a) => t + a.kwp, 0), 2);
  const best = solarBest(db, now);
  const panels = arrays.map((a, i) => {
    const typed = settings.panels[i] || {};
    const row = { name: a.name, kwp: round(a.kwp, 2), tilt: a.tilt, azimuth: a.azimuth, facing: facing(a.azimuth) };
    if (typed.brand) row.brand = typed.brand;
    if (typed.wp && typed.count) { row.wp = typed.wp; row.count = typed.count; }
    return row;
  });

  const b = settings.battery;
  const configuredKwh = Number(getConfig('battery_capacity_kwh'));
  const nominalKwh = b.ah && b.voltage ? round(b.ah * b.voltage / 1000, 1) : null;
  const usableKwh = b.usableKwh || (Number.isFinite(configuredKwh) && configuredKwh > 0 ? configuredKwh : null);
  const cycles = cyclesSince(db, usableKwh, b.installed || null, now.getTime());

  const value = {
    visible: true,
    authed,
    generatedAt: Math.floor(now.getTime() / 1000),
    inverter: {
      model: settings.inverter.model || id.unitType || null,
      make: settings.inverter.make || null,
      modelSource: settings.inverter.model ? 'you' : id.unitType ? 'device' : null,
      firmware: id.firmware || null,
      displayFirmware: id.displayFirmware || null,
      bleFirmware: id.bleFirmware || null,
      ratedPowerW: id.ratedPowerW || null,
      ratedVa: id.ratedVa || null,
      ratedVoltage: id.ratedVoltage || null,
      ratedCurrent: id.ratedCurrent || null,
      ratedFrequency: id.ratedFrequency || null,
      batteryType: id.batteryType || null,
      mode: id.mode || null,
      loadPercent: Number.isFinite(id.loadPercent) ? Math.max(0, Math.min(100, Math.round(id.loadPercent))) : null,
      units: serials.filter(s => s.unit !== null).length || null,
      known: Object.keys(id).length > 0 || Boolean(settings.inverter.model),
    },
    panels: {
      totalKwp, arrays: panels,
      bestTodayW: best.todayW, best30W: best.best30W,
      ofRatedPercent: totalKwp > 0 && best.best30W !== null ? Math.min(999, Math.round(best.best30W / (totalKwp * 10))) : null,
    },
    battery: {
      make: b.make || null, model: b.model || null, chemistry: b.chemistry || null,
      ah: b.ah, voltage: b.voltage, nominalKwh, usableKwh: usableKwh || null,
      ratedCycles: b.ratedCycles,
      cycles: cycles ? cycles.cycles : null, cyclesDays: cycles ? cycles.days : null,
      known: Boolean(b.make || b.model || b.chemistry || b.ah || usableKwh),
    },
  };

  if (authed) {
    const invTyped = settings.inverter;
    value.inverter.installed = invTyped.installed; value.inverter.warrantyEnd = invTyped.warrantyEnd; value.inverter.notes = invTyped.notes || null;
    value.inverter.age = ageOf(invTyped.installed, today);
    value.inverter.serials = serials.map(s => ({ unit: s.unit, masked: mask(s.serial) }));
    value.battery.installed = b.installed; value.battery.warrantyEnd = b.warrantyEnd; value.battery.age = ageOf(b.installed, today);
    value.checks = buildChecks({ id, arrays, inverter: invTyped, battery: b, totalKwp, today });
    value.settings = settings;
  }
  viewCache = { key, at: now.getTime(), value };
  return value;
}

/** The full serial numbers. Only the route that checks for a signed-in user calls this. */
function serials(db = getDb()) {
  return inverterIdentity(latestReadings(db)).serials;
}

module.exports = { view, serials, loadSettings, saveSettings, cleanSettings, invalidate, inverterIdentity, tidyFirmware, facing, chemistryOf, buildChecks, KEY };
