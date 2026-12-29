/**
 * Equipment card (type key `equipment`): the inverter, the solar panels and the battery, in tabs, with where each value
 * came from: "from device" (read from the equipment), "you entered" (typed in by the owner) or "calculated" (worked out
 * from readings). A signed-in user also gets a Checks tab (things the figures say are worth a look), the masked serial
 * with a Show button that asks the server for the full number each time and hides it again after 30 seconds, the install
 * and warranty dates, and Edit details. A visitor, when the owner has shared the card, gets none of those: they are not
 * in the response at all (modules/equipment.js), so there is nothing here to hide.
 *
 * The figures come from /api/equipment, asked for once a minute while the card is on the page. Rows with no value are
 * left out rather than shown empty; to the owner they become "Add details".
 *
 * Block config: { title, showSources, showChecks }
 *
 * @module components/equipmentCard
 */
import { openEquipmentDialog } from './equipmentDialog.js';

export const REFRESH_MS = 60 * 1000;
export const SERIAL_SHOW_MS = 30 * 1000;
const TABS = [['inv', 'Inverter'], ['pan', 'Panels'], ['bat', 'Battery'], ['chk', 'Checks']];

/** The valid options of a card's config. */
export function equipmentOptions(config = {}) {
  const title = config.title === undefined ? 'Equipment' : String(config.title == null ? '' : config.title).trim().slice(0, 60);
  return { title, showSources: config.showSources !== false, showChecks: config.showChecks !== false };
}

export const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
export const fmt = (n, d = 1) => new Intl.NumberFormat(undefined, { maximumFractionDigits: d, minimumFractionDigits: 0 }).format(n);
const kw = w => (w >= 1000 ? `${fmt(w / 1000, 1)}` : `${fmt(w, 0)}`);
const kwUnit = w => (w >= 1000 ? 'kW' : 'W');

const SOURCE_TEXT = { device: 'from device', you: 'you entered', calc: 'calculated' };

function tile(label, value, unit) {
  const t = el('div', 'ep-tile eq-tile');
  t.appendChild(el('div', 'ep-label', label));
  const v = el('div', 'ep-value');
  v.appendChild(el('span', 'ep-num', value));
  if (unit) v.appendChild(el('span', 'ep-unit', ` ${unit}`));
  t.appendChild(v);
  return t;
}

function row(label, value, source, o) {
  const r = el('div', 'eq-row');
  r.appendChild(el('span', 'eq-k', label));
  const v = el('span', 'eq-v');
  if (value instanceof Node) v.appendChild(value); else v.textContent = value;
  r.appendChild(v);
  if (source && o.showSources) r.appendChild(el('span', 'eq-src', SOURCE_TEXT[source]));
  return r;
}

export function addLink(text, onClick) {
  const b = el('button', 'eq-link', text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

const dateLine = (date, age) => (date ? `${date}${age ? ` · ${age.text} ago` : ''}` : null);

/** Days from today to a date, for "2 y 2 m left". */
function leftText(end, today = new Date()) {
  if (!end) return null;
  const days = Math.round((new Date(`${end}T00:00:00`) - new Date(today.getFullYear(), today.getMonth(), today.getDate())) / 86400000);
  if (days < 0) return `${end} · ended`;
  const months = Math.floor(days / 30.44);
  const left = months >= 12 ? `${Math.floor(months / 12)} y ${months % 12} m` : months >= 1 ? `${months} m` : `${days} d`;
  return `${end} · ${left} left`;
}

function serialCell(data, card) {
  const wrap = el('span', 'eq-serial');
  const masked = (data.inverter.serials || []).map(s => (s.unit ? `${s.masked} (unit ${s.unit})` : s.masked));
  const text = el('span', 'eq-mask', masked.join(' · '));
  wrap.appendChild(text);
  let timer = null;
  const btn = addLink('Show', async () => {
    if (btn.textContent === 'Hide') { hide(); return; }
    btn.disabled = true;
    try {
      const r = await fetch('/api/equipment/serial', { credentials: 'same-origin', cache: 'no-store' });
      if (!r.ok) throw new Error(String(r.status));
      const { serials } = await r.json();
      text.textContent = serials.map(s => (s.unit ? `${s.serial} (unit ${s.unit})` : s.serial)).join(' · ');
      btn.textContent = 'Hide';
      timer = setTimeout(hide, SERIAL_SHOW_MS);
      card._serialTimer = timer;
    } catch (_) { text.textContent = 'Could not load. Try again.'; setTimeout(hide, 3000); }
    btn.disabled = false;
  });
  function hide() { clearTimeout(timer); text.textContent = masked.join(' · '); btn.textContent = 'Show'; }
  btn.dataset.serialShow = '1';
  wrap.appendChild(btn);
  return wrap;
}

/** The Inverter tab. */
export function inverterPanel(data, o, card, edit) {
  const inv = data.inverter, p = el('div');
  const rows = [];
  const name = [inv.make, inv.model].filter(Boolean).join(' ');
  if (name) rows.push(row('Model', name, inv.modelSource === 'device' ? 'device' : 'you', o));
  const out = [inv.ratedVoltage && `${fmt(inv.ratedVoltage, 0)} V`, inv.ratedFrequency && `${fmt(inv.ratedFrequency, 0)} Hz`, inv.ratedCurrent && `${fmt(inv.ratedCurrent, 1)} A`].filter(Boolean).join(' · ');
  if (out) rows.push(row('Output', out, 'device', o));
  if (inv.firmware) rows.push(row('Firmware', inv.firmware, 'device', o));
  if (inv.units) rows.push(row('Units', String(inv.units), 'device', o));
  if (inv.displayFirmware) rows.push(row('Display firmware', inv.displayFirmware, 'device', o));
  if (inv.bleFirmware) rows.push(row('Bluetooth firmware', inv.bleFirmware, 'device', o));
  if (data.authed && inv.serials && inv.serials.length) rows.push(row(inv.serials.length > 1 ? 'Serials' : 'Serial', serialCell(data, card), 'device', o));
  if (inv.mode) rows.push(row('Mode now', inv.mode, 'device', o));
  if (inv.batteryType) rows.push(row('Battery setting', inv.batteryType, 'device', o));
  if (data.authed) {
    const inst = dateLine(inv.installed, inv.age);
    if (inst) rows.push(row('Installed', inst, 'you', o));
    const war = leftText(inv.warrantyEnd);
    if (war) rows.push(row('Warranty', war, 'you', o));
    if (inv.notes) rows.push(row('Notes', inv.notes, 'you', o));
    if (!inst) rows.push(row('Installed', addLink('+ Add install date', edit), null, o));
  }
  rows.forEach(r => p.appendChild(r));
  if (!rows.length) p.appendChild(el('p', 'eq-empty', data.authed ? 'This inverter does not report its model or firmware, and nothing is entered yet.' : 'No details yet.'));
  if (!inv.known && data.authed) p.appendChild(addLink('+ Add details', edit));
  return p;
}

/** The Panels tab. */
export function panelsPanel(data, o, card, edit) {
  const pn = data.panels, p = el('div');
  if (!pn.arrays.length) {
    p.appendChild(el('p', 'eq-empty', data.authed ? 'No panels set up yet. Add them under Settings, Forecast and weather.' : 'No panels set up yet.'));
    return p;
  }
  const tiles = el('div', 'eq-tiles');
  tiles.appendChild(tile('Total', fmt(pn.totalKwp, 2), 'kWp'));
  if (pn.bestTodayW !== null) tiles.appendChild(tile('Best today', kw(pn.bestTodayW), kwUnit(pn.bestTodayW)));
  if (pn.ofRatedPercent !== null) tiles.appendChild(tile('30-day best', String(pn.ofRatedPercent), '% of rated'));
  p.appendChild(tiles);
  pn.arrays.forEach(a => {
    const what = a.count && a.wp ? `${a.count} × ${fmt(a.wp, 0)} Wp${a.brand ? ` ${a.brand}` : ''}` : `${fmt(a.kwp, 2)} kWp${a.brand ? ` · ${a.brand}` : ''}`;
    p.appendChild(row(a.name, what, 'you', o));
    p.appendChild(row('Tilt and facing', `${fmt(a.tilt, 0)}° · ${a.facing} (${fmt(a.azimuth, 0)}°)`, 'you', o));
  });
  if (data.authed && pn.arrays.some(a => !a.count)) p.appendChild(row('Panel details', addLink('+ Add brand and count', edit), null, o));
  return p;
}

/** The Battery tab. */
export function batteryPanel(data, o, card, edit) {
  const b = data.battery, p = el('div');
  const tiles = el('div', 'eq-tiles');
  if (b.usableKwh) tiles.appendChild(tile('Usable', fmt(b.usableKwh, 1), 'kWh'));
  if (b.cycles !== null && b.cycles !== undefined) tiles.appendChild(tile('Cycles', fmt(b.cycles, 0), b.ratedCycles ? `of ${fmt(b.ratedCycles, 0)}` : ''));
  if (b.age) tiles.appendChild(tile('Age', fmt(b.age.years, 1), 'yr'));
  if (tiles.children.length) p.appendChild(tiles);
  const rows = [];
  const name = [b.make, b.model].filter(Boolean).join(' ');
  if (name) rows.push(row('Model', name, 'you', o));
  const spec = [b.chemistry === 'lithium' ? 'Lithium' : b.chemistry === 'lead-acid' ? 'Lead-acid' : null, b.voltage && `${fmt(b.voltage, 1)} V`, b.ah && `${fmt(b.ah, 0)} Ah`].filter(Boolean).join(' · ');
  if (spec) rows.push(row('Type', spec, 'you', o));
  if (b.nominalKwh) rows.push(row('Nominal capacity', `${fmt(b.nominalKwh, 1)} kWh`, 'calc', o));
  if (b.cycles !== null && b.cycles !== undefined) rows.push(row('Cycles', `${fmt(b.cycles, 0)} over ${b.cyclesDays} days on record`, 'calc', o));
  if (data.authed) {
    const inst = dateLine(b.installed, b.age);
    if (inst) rows.push(row('Installed', inst, 'you', o));
    const war = leftText(b.warrantyEnd);
    if (war) rows.push(row('Warranty', war, 'you', o));
  }
  rows.forEach(r => p.appendChild(r));
  if (!rows.length && !tiles.children.length) p.appendChild(el('p', 'eq-empty', 'No battery details yet.'));
  if (data.authed && (!b.known || !b.chemistry)) p.appendChild(addLink('+ Add battery details', edit));
  return p;
}

/** The Checks tab (signed in only). */
export function checksPanel(data) {
  const p = el('div');
  if (!data.checks || !data.checks.length) {
    p.appendChild(el('p', 'eq-empty', 'Nothing to check yet. Checks appear when the inverter reports its ratings or you enter the battery.'));
    return p;
  }
  data.checks.forEach(c => {
    const r = el('div', `eq-check ${c.level === 'warn' ? 'is-warn' : 'is-ok'}`);
    r.appendChild(el('span', 'eq-check-mark', c.level === 'warn' ? '!' : '✓'));
    const t = el('div');
    t.appendChild(el('b', null, c.title));
    t.appendChild(el('span', null, c.text));
    r.appendChild(t);
    p.appendChild(r);
  });
  return p;
}

export function ago(seconds) {
  const s = Math.max(0, Math.round(Date.now() / 1000 - seconds));
  return s < 60 ? `${s} s ago` : `${Math.round(s / 60)} min ago`;
}

/**
 * The header: the title as a small label, the machine's name as the headline, the inverter's mode as a pill and its load
 * as a ring, then the three parts as plain figures divided by hairlines (no boxes, as inside the other cards).
 */
export function equipmentHeader(data, o) {
  const inv = data.inverter, head = el('div', 'eq-head');
  const top = el('div', 'eq-hero');
  const text = el('div');
  if (o.title) text.appendChild(el('div', 'eq-eye', o.title));
  const name = [inv.make, inv.model].filter(Boolean).join(' ') || inv.model || 'Inverter, panels and battery';
  text.appendChild(el('div', 'eq-name', name));
  if (inv.mode) {
    const pill = el('span', 'eq-pill');
    pill.append(el('i'), document.createTextNode(`${inv.mode} mode`));
    text.appendChild(pill);
  }
  top.appendChild(text);
  if (inv.loadPercent !== null && inv.loadPercent !== undefined) {
    const NS = 'http://www.w3.org/2000/svg', ring = document.createElementNS(NS, 'svg');
    ring.setAttribute('viewBox', '0 0 54 54'); ring.setAttribute('class', 'eq-ring'); ring.setAttribute('role', 'img');
    ring.setAttribute('aria-label', `Inverter load ${inv.loadPercent}%`);
    const circle = (stroke, dash) => {
      const c = document.createElementNS(NS, 'circle');
      c.setAttribute('cx', '27'); c.setAttribute('cy', '27'); c.setAttribute('r', '22'); c.setAttribute('fill', 'none'); c.setAttribute('stroke-width', '5');
      c.setAttribute('stroke', stroke); if (dash) { c.setAttribute('stroke-dasharray', dash); c.setAttribute('transform', 'rotate(-90 27 27)'); c.setAttribute('stroke-linecap', 'round'); }
      return c;
    };
    const t = document.createElementNS(NS, 'text');
    t.setAttribute('x', '27'); t.setAttribute('y', '31'); t.setAttribute('text-anchor', 'middle'); t.setAttribute('font-size', '12'); t.setAttribute('font-weight', '700'); t.setAttribute('fill', 'currentColor');
    t.textContent = `${inv.loadPercent}%`;
    ring.append(circle('var(--border)'), circle('var(--accent, #f59e0b)', `${(inv.loadPercent / 100 * 138.2).toFixed(1)} 138.2`), t);
    top.appendChild(ring);
  }
  head.appendChild(top);
  const figs = [];
  if (inv.ratedPowerW) figs.push(['Inverter', kw(inv.ratedPowerW), kwUnit(inv.ratedPowerW)]);
  if (data.panels.totalKwp > 0) figs.push(['Panels', fmt(data.panels.totalKwp, 1), 'kWp']);
  if (data.battery.usableKwh) figs.push(['Battery', fmt(data.battery.usableKwh, 1), 'kWh']);
  if (figs.length) {
    const row = el('div', 'eq-figs');
    figs.forEach(([k, v, u]) => {
      const f = el('div', 'eq-fig');
      f.appendChild(el('div', 'eq-fk', k));
      const val = el('div', 'eq-fv');
      val.append(el('span', null, v), el('u', null, ` ${u}`));
      f.appendChild(val);
      row.appendChild(f);
    });
    head.appendChild(row);
  }
  return head;
}

/** Draw the card's body from /api/equipment's answer. */
export function renderEquipment(card, data) {
  const o = JSON.parse(card.dataset.equipmentCfg);
  const keep = card.querySelector('.etabs-tab[aria-selected="true"]');
  const active = keep ? keep.dataset.tab : 'inv';
  card._clear && card._clear();
  card.replaceChildren();
  if (!data || data.visible === false) {
    if (o.title) card.appendChild(el('h3', 'ep-card-title', o.title));
    card.classList.add('ep-card-empty');
    card.appendChild(el('p', null, data ? 'Sign in to see the equipment.' : 'The equipment could not be loaded.'));
    return;
  }
  card.classList.remove('ep-card-empty');
  card.appendChild(equipmentHeader(data, o));
  const edit = () => openEquipmentDialog(data, () => load(card, true));
  const panels = {
    inv: () => inverterPanel(data, o, card, edit),
    pan: () => panelsPanel(data, o, card, edit),
    bat: () => batteryPanel(data, o, card, edit),
    chk: () => checksPanel(data),
  };
  const tabs = TABS.filter(([k]) => k !== 'chk' || (data.authed && o.showChecks));
  const list = el('div', 'etabs-list eq-tabs');
  list.setAttribute('role', 'tablist');
  const bodies = {};
  const show = key => {
    list.querySelectorAll('.etabs-tab').forEach(b => { b.setAttribute('aria-selected', b.dataset.tab === key ? 'true' : 'false'); b.tabIndex = b.dataset.tab === key ? 0 : -1; });
    Object.entries(bodies).forEach(([k, b]) => { b.hidden = k !== key; });
  };
  tabs.forEach(([key, label]) => {
    const b = el('button', 'etabs-tab');
    b.type = 'button'; b.dataset.tab = key; b.setAttribute('role', 'tab');
    b.appendChild(document.createTextNode(label));
    if (key === 'chk' && data.checks) {
      const warn = data.checks.filter(c => c.level === 'warn').length;
      if (warn) b.appendChild(el('i', 'eq-count', String(warn)));
    }
    b.addEventListener('click', () => show(key));
    list.appendChild(b);
  });
  card.appendChild(list);
  tabs.forEach(([key]) => {
    const body = el('div', 'eq-panel');
    body.setAttribute('role', 'tabpanel');
    body.appendChild(panels[key]());
    bodies[key] = body;
    card.appendChild(body);
  });
  show(tabs.some(([k]) => k === active) ? active : 'inv');
  const foot = el('div', 'eq-foot');
  foot.appendChild(el('span', null, `Read ${ago(data.generatedAt)}`));
  if (data.authed) foot.appendChild(addLink('Edit details', edit));
  card.appendChild(foot);
}

/** The page supplies the figures itself (the showcase's made-up ones as `state.equipment`): drawn from them, nothing requested. */
export function updateEquipmentFromState(state) {
  if (!state || !state.equipment) return;
  document.querySelectorAll('.equipment-card').forEach(card => {
    if (card._fed === state.equipment) return;
    card._fed = state.equipment;
    renderEquipment(card, state.equipment);
  });
}

function load(card, force) {
  if (card._fed) return Promise.resolve();
  if (!card.isConnected && !force) return Promise.resolve();
  return fetch('/api/equipment', { credentials: 'same-origin', cache: 'no-store' })
    .then(r => (r.ok ? r.json() : null))
    .then(data => { if (!card._fed) renderEquipment(card, data); })
    .catch(() => { if (!card._fed) renderEquipment(card, null); });
}

export function buildEquipmentCard(block = {}) {
  const o = equipmentOptions(block.config || {});
  const card = el('div', 'equipment-card ep-card');
  card.dataset.blockId = block.id || '';
  card.dataset.equipmentCfg = JSON.stringify(o);
  card.appendChild(el('p', 'eq-empty', 'Loading…'));
  // The figures change slowly: asked for once a minute, and not at all once the card has left the page.
  const timer = setInterval(() => { if (!card.isConnected) clearInterval(timer); else load(card); }, REFRESH_MS);
  card._clear = () => { clearTimeout(card._serialTimer); };
  setTimeout(() => load(card, true), 0);
  return card;
}
