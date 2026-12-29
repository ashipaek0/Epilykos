/**
 * Hardware and software card (type key `hardware-software`): what this computer is and what it runs. The title as a small
 * label, the machine's name as the headline, whether Epilykos is up to date as a pill, then uptime, CPU temperature and
 * how full the disk is as plain figures, and two tabs: Hardware and Software. Everything is read from the system itself and
 * a value that cannot be read is left out.
 *
 * A signed-in user also gets the network address, the last cloud backup, the database size and a switch for sharing the
 * card with visitors. A visitor, when the owner has shared it, gets none of those: they are not in the response at all
 * (modules/hardwareInfo.js).
 *
 * Block config: { title }
 *
 * @module components/hardwareCard
 */
import { el, fmt, ago, addLink } from './equipmentCard.js';

export const REFRESH_MS = 60 * 1000;

export function hardwareOptions(config = {}) {
  const title = config.title === undefined ? 'System' : String(config.title == null ? '' : config.title).trim().slice(0, 60);
  return { title };
}

function row(label, value) {
  const r = el('div', 'eq-row');
  r.appendChild(el('span', 'eq-k', label));
  const v = el('span', 'eq-v');
  if (value instanceof Node) v.appendChild(value); else v.textContent = value;
  r.appendChild(v);
  return r;
}

/** 3700000 seconds as "42 days", 7300 as "2 h 1 m". */
export function durationText(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  if (d >= 2) return { n: String(d), unit: 'days' };
  if (d === 1) return { n: '1', unit: 'day' };
  const h = Math.floor(s / 3600);
  if (h >= 1) return { n: String(h), unit: h === 1 ? 'hour' : 'hours' };
  return { n: String(Math.floor(s / 60)), unit: 'min' };
}

const when = ts => new Date(ts * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function hardwareRows(data) {
  const m = data.machine, s = data.software;
  const hw = [], sw = [];
  if (m.model) hw.push(row('Model', m.model + (m.memoryGb ? ` · ${fmt(m.memoryGb, 1)} GB` : '')));
  else if (m.memoryGb) hw.push(row('Memory', `${fmt(m.memoryGb, 1)} GB`));
  if (m.cpuCores) hw.push(row('Processor', `${m.cpuCores} cores · ${m.arch}`));
  if (m.diskTotalGb) hw.push(row('Storage', `${fmt(m.diskFreeGb, 1)} GB free of ${fmt(m.diskTotalGb, 0)} GB`));
  if (m.hostname) hw.push(row('Host name', m.hostname));
  if (data.network && data.network.address) hw.push(row('Network', `${data.network.address} · ${data.network.kind === 'wifi' ? 'Wi-Fi' : data.network.kind === 'ethernet' ? 'Ethernet' : 'network'}`));
  if (s.epilykos) sw.push(row('Epilykos', s.epilykos));
  if (s.os) sw.push(row(s.inContainer ? 'System in the container' : 'Operating system', s.os));
  if (s.kernel) sw.push(row('Kernel', s.kernel));
  if (s.node) sw.push(row('Node.js', s.node));
  if (s.timeZone) sw.push(row('Time zone', s.timeZone));
  if (data.authed) {
    if (s.databaseMb) sw.push(row('Database', `${fmt(s.databaseMb, 0)} MB${s.historyDays ? ` · ${fmt(s.historyDays, 0)} days of history` : ''}`));
    if (s.lastBackupAt) sw.push(row('Last cloud backup', when(s.lastBackupAt)));
  }
  return { hw, sw };
}

/** Draw the card from /api/hardware's answer. */
export function renderHardware(card, data) {
  const o = JSON.parse(card.dataset.hardwareCfg);
  const keep = card.querySelector('.etabs-tab[aria-selected="true"]');
  const active = keep ? keep.dataset.tab : 'hw';
  card.replaceChildren();
  if (!data || data.visible === false) {
    card.classList.add('ep-card-empty');
    if (o.title) card.appendChild(el('h3', 'ep-card-title', o.title));
    card.appendChild(el('p', null, data ? 'Sign in to see the system.' : 'The system details could not be loaded.'));
    return;
  }
  card.classList.remove('ep-card-empty');
  const m = data.machine, s = data.software;

  const head = el('div', 'eq-head');
  const text = el('div');
  if (o.title) text.appendChild(el('div', 'eq-eye', o.title));
  text.appendChild(el('div', 'eq-name', m.model || 'This computer'));
  const pillText = s.update === 'up-to-date' ? `Up to date${s.epilykos ? ` · ${s.epilykos}` : ''}` : s.update === 'available' ? 'Update available' : (s.epilykos ? `Epilykos ${s.epilykos}` : null);
  if (pillText) {
    const pill = el('span', 'eq-pill');
    pill.append(el('i'), document.createTextNode(pillText));
    if (s.update === 'available') pill.classList.add('is-warn');
    text.appendChild(pill);
  }
  head.appendChild(text);
  const figs = [];
  if (m.uptimeSeconds) { const d = durationText(m.uptimeSeconds); figs.push(['Uptime', d.n, d.unit]); }
  if (m.tempC !== null && m.tempC !== undefined) figs.push(['CPU', fmt(m.tempC, 0), '°C']);
  if (m.diskUsedPercent !== null && m.diskUsedPercent !== undefined) figs.push(['Disk used', String(m.diskUsedPercent), '%']);
  if (figs.length) {
    const fr = el('div', 'eq-figs');
    figs.forEach(([k, v, u]) => {
      const f = el('div', 'eq-fig');
      f.appendChild(el('div', 'eq-fk', k));
      const val = el('div', 'eq-fv');
      val.append(el('span', null, v), el('u', null, ` ${u}`));
      f.appendChild(val);
      fr.appendChild(f);
    });
    head.appendChild(fr);
  }
  card.appendChild(head);

  const { hw, sw } = hardwareRows(data);
  const tabs = [['hw', 'Hardware', hw], ['sw', 'Software', sw]];
  const list = el('div', 'etabs-list eq-tabs');
  list.setAttribute('role', 'tablist');
  const bodies = {};
  const show = key => {
    list.querySelectorAll('.etabs-tab').forEach(b => { b.setAttribute('aria-selected', b.dataset.tab === key ? 'true' : 'false'); b.tabIndex = b.dataset.tab === key ? 0 : -1; });
    Object.entries(bodies).forEach(([k, b]) => { b.hidden = k !== key; });
  };
  tabs.forEach(([key, label]) => {
    const b = el('button', 'etabs-tab', label);
    b.type = 'button'; b.dataset.tab = key; b.setAttribute('role', 'tab');
    b.addEventListener('click', () => show(key));
    list.appendChild(b);
  });
  card.appendChild(list);
  tabs.forEach(([key, , rows]) => {
    const body = el('div', 'eq-panel');
    body.setAttribute('role', 'tabpanel');
    if (rows.length) rows.forEach(r => body.appendChild(r));
    else body.appendChild(el('p', 'eq-empty', 'Nothing readable here. This system does not expose these details.'));
    bodies[key] = body;
    card.appendChild(body);
  });
  show(active);

  const foot = el('div', 'eq-foot');
  foot.appendChild(el('span', null, `Read ${ago(data.generatedAt)}`));
  if (data.authed) {
    foot.appendChild(addLink(data.shared ? 'Visible to visitors: on' : 'Visible to visitors: off', async ev => {
      const b = ev.currentTarget; b.disabled = true;
      try {
        const r = await fetch('/api/hardware/share', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: JSON.stringify({ public: !data.shared }) });
        if (r.ok) load(card, true);
      } finally { b.disabled = false; }
    }));
  }
  card.appendChild(foot);
}

/** The page supplies the figures itself (the showcase's made-up ones as `state.hardware`): drawn from them, nothing requested. */
export function updateHardwareFromState(state) {
  if (!state || !state.hardware) return;
  document.querySelectorAll('.hardware-card').forEach(card => {
    if (card._fed === state.hardware) return;
    card._fed = state.hardware;
    renderHardware(card, state.hardware);
  });
}

function load(card, force) {
  if (card._fed) return Promise.resolve();
  if (!card.isConnected && !force) return Promise.resolve();
  return fetch('/api/hardware', { credentials: 'same-origin', cache: 'no-store' })
    .then(r => (r.ok ? r.json() : null))
    .then(data => { if (!card._fed) renderHardware(card, data); })
    .catch(() => { if (!card._fed) renderHardware(card, null); });
}

export function buildHardwareCard(block = {}) {
  const o = hardwareOptions(block.config || {});
  const card = el('div', 'hardware-card ep-card');
  card.dataset.blockId = block.id || '';
  card.dataset.hardwareCfg = JSON.stringify(o);
  card.appendChild(el('p', 'eq-empty', 'Loading…'));
  const timer = setInterval(() => { if (!card.isConnected) clearInterval(timer); else load(card); }, REFRESH_MS);
  setTimeout(() => load(card, true), 0);
  return card;
}
