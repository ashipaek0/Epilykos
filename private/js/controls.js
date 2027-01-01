/**
 * Controls page: unlock, safety switches, the dashboards' switch and
 * selector cards, device settings (read → check → change → read back), expert
 * register writes and the change log. The server enforces every rule; this
 * page only explains them and asks before each change.
 *
 * @module controls
 */
import { controlBuilders } from '/js/components/index.js';
import { updateCards } from '/js/cards-update.js';
import { filterChips, matchesFilter } from '/js/components/controlStyle.js';
import { applyBlockStyle } from '/js/components/blockStyle.js';

const $ = id => document.getElementById(id);
const STATE_REFRESH_MS = 10000;

async function api(path, body) {
  const res = await fetch('/api/controls' + path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: JSON.stringify(body)
  });
  if (res.status === 401 && !path.startsWith('/unlock')) { location.href = '/login'; throw new Error('Signed out'); }
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  if (res.status === 423) setStatus({ ...status, unlockedUntil: null });
  return { ok: res.ok, status: res.status, data };
}

// ── Dialog ────────────────────────────────────────────────────────────────

function ask({ title, text, ok, danger = false, check = '' }) {
  const dlg = $('ct-dialog');
  $('ct-dialog-title').textContent = title;
  $('ct-dialog-text').textContent = text;
  const okBtn = $('ct-dialog-ok');
  okBtn.textContent = ok;
  okBtn.className = 'st-btn ' + (danger ? 'st-btn-danger' : 'st-btn-primary');
  const wrap = $('ct-dialog-check-wrap'), box = $('ct-dialog-check');
  wrap.hidden = !check; box.checked = false; $('ct-dialog-check-text').textContent = check;
  okBtn.disabled = !!check;
  box.onchange = () => { okBtn.disabled = !box.checked; };
  return new Promise(resolve => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
    dlg.returnValue = 'cancel';
    dlg.showModal();
    $('ct-dialog-cancel').focus();
  });
}

// ── Lock and switches ─────────────────────────────────────────────────────

let status = { unlockedUntil: null, writesEnabled: false, expertEnabled: false, unlockMinutes: 60 };
let clockSkew = 0, countdown = null;
const unlocked = () => !!status.unlockedUntil && status.unlockedUntil + clockSkew > Date.now();

function setStatus(s) {
  status = { ...status, ...s };
  if (s.now) clockSkew = Date.now() - s.now;
  const on = unlocked();
  $('ct-lock').classList.toggle('is-unlocked', on);
  $('ct-unlock-form').hidden = on;
  $('ct-lock-now').hidden = !on;
  $('ct-lock-title').textContent = on ? 'Unlocked' : 'Locked';
  $('ct-lock-title').className = 'st-badge' + (on ? ' is-ok' : '');
  clearInterval(countdown);
  const tick = () => {
    if (!unlocked()) { clearInterval(countdown); if (on) setStatus({ unlockedUntil: null }); return; }
    const left = Math.max(0, Math.round((status.unlockedUntil + clockSkew - Date.now()) / 1000));
    $('ct-lock-text').textContent = `Locks again in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  };
  if (on) { tick(); countdown = setInterval(tick, 1000); }
  else $('ct-lock-text').textContent = `Unlock for ${status.unlockMinutes} min to make changes.`;
  for (const [id, value] of [['ct-allow', status.writesEnabled], ['ct-expert', status.expertEnabled]]) {
    const b = $(id);
    b.setAttribute('aria-checked', String(!!value));
    b.textContent = value ? 'On' : 'Off';
    b.disabled = !on || (id === 'ct-expert' && !status.writesEnabled);
  }
  $('ct-expert-section').hidden = !status.expertEnabled;
  document.querySelectorAll('[data-needs-unlock]').forEach(el => { el.dataset.locked = String(!on || !status.writesEnabled); el.disabled = el.dataset.locked === 'true' || el.dataset.blocked === 'true' || el.dataset.busy === 'true'; });
  $('ct-cards').toggleAttribute('inert', !on);
  $('ct-cards').classList.toggle('is-locked', !on);
}

$('ct-unlock-form').addEventListener('submit', async e => {
  e.preventDefault();
  const pw = $('ct-password');
  const r = await api('/unlock', { password: pw.value });
  pw.value = '';
  if (r.ok) { setStatus(r.data); $('ct-lock-msg').textContent = ''; loadLog(); }
  else $('ct-lock-msg').textContent = r.data.error || 'Could not unlock.';
});
$('ct-lock-now').addEventListener('click', async () => { const r = await api('/lock', {}); setStatus(r.data); });

async function flip(which) {
  const isAllow = which === 'enabled';
  const now = isAllow ? status.writesEnabled : status.expertEnabled;
  const yes = await ask(isAllow
    ? (now ? { title: 'Turn off device changes?', text: 'Nothing will be able to change an inverter or battery setting until you turn this on again.', ok: 'Turn off' }
      : { title: 'Allow device changes?', text: 'Settings in each device\'s list can then be changed on this page, and the switch and selector cards will work.', ok: 'Allow', danger: true })
    : (now ? { title: 'Turn off expert register writes?', text: 'Only the settings in each device\'s list can be changed after this.', ok: 'Turn off' }
      : { title: 'Turn on expert register writes?', text: 'This allows writing any value to any register. A wrong register or value can stop an inverter or battery working, or damage it.', ok: 'Turn on', danger: true, check: 'I will only write registers I have checked in my device\'s manual' }));
  if (!yes) return;
  const r = await api('/switches', { [which]: !now });
  $('ct-switch-msg').textContent = r.ok ? '' : (r.data.error || 'Could not change it.');
  if (r.ok) { setStatus(r.data); loadLog(); }
}
$('ct-allow').addEventListener('click', () => flip('enabled'));
$('ct-expert').addEventListener('click', () => flip('expert'));

// ── Switch and selector cards ─────────────────────────────────────────────

let cardTypes = new Set();
let cardFilter = null;                       // null = All; otherwise a group name ('' = cards with none)
try { const f = localStorage.getItem('epilykos_controls_filter'); if (f !== null) cardFilter = f === '\u0000all' ? null : f; } catch { /* no storage */ }

/** Chips above the cards: All, one per group, and Other. Hidden when no card has a group. */
function renderFilters(blocks) {
  const box = $('ct-filters');
  const chips = filterChips(blocks);
  if (cardFilter !== null && !chips.includes(cardFilter)) cardFilter = null;   // that group is gone
  box.replaceChildren();
  box.hidden = !chips.length;
  if (!chips.length) return;
  for (const [value, label] of [[null, 'All'], ...chips.map(g => [g, g || 'Other'])]) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'ct-filter'; b.textContent = label;
    b.setAttribute('aria-pressed', String(value === cardFilter));
    b.addEventListener('click', () => {
      cardFilter = value;
      try { localStorage.setItem('epilykos_controls_filter', value === null ? '\u0000all' : value); } catch { /* no storage */ }
      for (const c of box.children) c.setAttribute('aria-pressed', String(c === b));
      applyFilter(blocks);
    });
    box.appendChild(b);
  }
}

/** Show the cards of the chosen group. All keeps the layout editor's places; a group packs its cards together. */
function applyFilter(blocks) {
  const box = $('ct-cards');
  box.classList.toggle('is-filtered', cardFilter !== null);
  box.querySelectorAll('.ct-card').forEach((item, i) => {
    const block = blocks[i];
    item.hidden = !matchesFilter(block, cardFilter);
    if (cardFilter === null) { item.style.gridColumn = item.dataset.col; item.style.gridRow = item.dataset.row; }
    else { item.style.gridColumn = `span ${item.dataset.w}`; item.style.gridRow = `span ${item.dataset.h}`; }
  });
}

async function loadCards() {
  const box = $('ct-cards');
  const r = await api('/layout');
  const blocks = ((r.data && r.data.layout) || [])
    .filter(b => b && controlBuilders[b.type] && b.enabled !== false)
    .sort((a, b) => (a.gridY || 0) - (b.gridY || 0) || (a.gridX || 0) - (b.gridX || 0));
  box.replaceChildren();
  if (!blocks.length) {
    const p = document.createElement('p'); p.className = 'ct-empty';
    p.innerHTML = 'No controls yet. <a href="/editor?tab=controls-page">Add them in the layout editor</a>, under Controls page.';
    box.appendChild(p); $('ct-filters').hidden = true; return;
  }
  cardTypes = new Set(blocks.map(b => b.type));
  for (const block of blocks) {
    const item = document.createElement('div');
    item.className = 'ct-card';
    item.dataset.type = block.type;
    // Same place and size as in the layout editor (12 columns, 50 px rows).
    // A card past the 12th column would add columns and run off the page.
    const w = Math.max(1, Math.min(12, block.gridW || 3));
    const x = Math.max(0, Math.min(12 - w, block.gridX || 0));
    item.dataset.col = `${x + 1} / span ${w}`;
    item.dataset.row = `${(block.gridY || 0) + 1} / span ${block.gridH || 2}`;
    item.dataset.w = String(w); item.dataset.h = String(block.gridH || 2);
    item.style.gridColumn = item.dataset.col;
    item.style.gridRow = item.dataset.row;
    const card = controlBuilders[block.type](block);
    applyBlockStyle(card, block);   // the card's Style settings: colours, text size, transparent, glass, blur, frost
    item.appendChild(card);
    box.appendChild(item);
  }
  renderFilters(blocks);
  applyFilter(blocks);
  refreshState();
}
async function refreshState() {
  if (!cardTypes.size) return;
  try { updateCards(await (await fetch('/api/dashboard-state')).json(), cardTypes); } catch { /* keep the last values */ }
}

// ── Device settings ───────────────────────────────────────────────────────

const fmt = (v, unit) => (v === null || v === undefined ? '—' : `${v}${unit ? ' ' + unit : ''}`);
let devices = [];

function settingRow(dev, s) {
  const row = document.createElement('tr');
  const id = `ct-${dev.name}-${s.name}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  const onOff = dev.kind === 'bms' && !s.register_setting;   // its charging and discharging switches
  const isClock = s.type === 'clock', isSwitch = s.type === 'switch', isSelect = s.type === 'select' || isClock, isTime = s.type === 'time';
  row.innerHTML = `<th scope="row"><div class="ct-set-name"></div><div class="ct-help"></div></th>
    <td class="ct-current" aria-live="polite">—</td>
    <td><label class="pv-visually-hidden" for="${id}"></label>${isSwitch || isSelect
      ? `<select id="${id}" class="ct-input select-input"><option value="">Choose</option></select>`
      : `<input type="${isTime ? 'time' : 'number'}" id="${id}" class="ct-input input">`}</td>
    <td class="ct-row-actions"><button type="button" class="st-btn ct-read">Read</button> <button type="button" class="st-btn st-btn-primary ct-change" data-needs-unlock>Change</button></td>`;
  row.querySelector('.ct-set-name').textContent = s.label;
  row.querySelector('.ct-help').textContent = s.description;
  row.querySelector('label').textContent = `New value for ${s.label}`;
  let input = row.querySelector('input, select');
  const change = row.querySelector('.ct-change');
  // A number setting with a fixed list of values (e.g. 2, 10, 20 … A) gets a
  // dropdown once its read says which values the device accepts.
  let pickList = false;
  // A value may have a name of its own (charger priority 2 is "Solar and utility (SNU)").
  const named = (o, labels) => typeof o === 'object' ? o : { value: o, label: (labels && labels[o]) || String(o) };
  const options = (s.allowed || []).map(o => named(o, s.labels));
  if (isSwitch) options.push(...(onOff ? [{ value:'on',label:'On' },{ value:'off',label:'Off' }] : [{ value:true,label:'On' },{ value:false,label:'Off' }]));
  if (isClock) options.push({ value: 'now', label: 'The time now' });
  if (isSwitch || isSelect) for (const o of options) { const opt = document.createElement('option'); opt.value = String(o.value); opt.textContent = o.label; input.appendChild(opt); }
  if (s.type === 'number') Object.assign(input, { min: s.min, max: s.max, step: s.step });
  if (isTime && s.step) input.step = s.step;
  const show = v => isClock ? v || 'Not set' : isSwitch ? (v === true || v === 'on' ? 'On' : v === false || v === 'off' ? 'Off' : '—') : isSelect ? ((options.find(o => String(o.value) === String(v)) || {}).label || `Unknown (${v})`) : fmt(v, s.unit);
  const cur = row.querySelector('.ct-current');
  const msg = document.createElement('tr');
  msg.className = 'ct-row-msg'; msg.innerHTML = '<td colspan="4" role="status" aria-live="polite"></td>';
  const say = (text, bad = false) => { msg.firstChild.textContent = text; msg.classList.toggle('is-bad', bad); };
  let shown = null, blocked = true, inflight = false, unverified = false, lo = s.min, hi = s.max;
  const updateBlocked = reason => { blocked = !!reason; change.dataset.blocked = String(blocked); change.disabled = blocked || change.dataset.locked === 'true' || inflight; if (reason) say(reason, true); };
  updateBlocked(s.blockedReason || (s.writable === false ? 'Read the device first to verify this setting.' : 'Read the device first.'));
  const read = async () => {
    if (inflight) return null;
    const wasUnverified = unverified; unverified = false;
    cur.textContent = 'Reading…'; change.dataset.blocked = 'true'; change.disabled = true;
    try {
      const r = await api('/read', { device: dev.name, setting: s.name });
      if (!r.ok) { shown = null; cur.textContent = '—'; input.value = ''; updateBlocked(r.data.error || 'Could not read it. Read again before changing.'); return null; }
      const d = r.data; shown = d.value; cur.textContent = show(shown);
      if (d.capability) {
        const c = d.capability; options.splice(0, options.length, ...((c.allowed || []).map(o => named(o, c.labels || s.labels))));
        if (isSwitch && !options.length) options.push({ value:true,label:'On' },{ value:false,label:'Off' });
        if (isSelect) { input.replaceChildren(); const blank=document.createElement('option'); blank.value=''; blank.textContent='Choose'; input.appendChild(blank); for (const o of options) { const opt=document.createElement('option'); opt.value=String(o.value); opt.textContent=o.label; input.appendChild(opt); } }
        if (s.type === 'number') {
          lo = c.min ?? s.min; hi = c.max ?? s.max; const step = c.step ?? s.step;
          if (options.length) {
            for (const o of options) o.label = fmt(o.value, s.unit);
            if (!pickList) { const sel = document.createElement('select'); sel.id = input.id; sel.className = input.className; input.replaceWith(sel); input = sel; pickList = true; }
            input.replaceChildren(); const blank = document.createElement('option'); blank.value = ''; blank.textContent = 'Choose'; input.appendChild(blank);
            for (const o of options) { const opt = document.createElement('option'); opt.value = String(o.value); opt.textContent = o.label; input.appendChild(opt); }
            row.querySelector('.ct-help').textContent = `${s.description} Allowed values: ${options.map(o => o.label).join(', ')}.`;
          } else {
            Object.assign(input, { min: lo, max: hi, step });
            row.querySelector('.ct-help').textContent = `${s.description} Range ${lo}–${hi}${s.unit ? ' '+s.unit : ''}, step ${step}.`;
          }
        }
      }
      // Inside the range but not one of the device's values (set on the panel,
      // say): name the values instead of calling it out of range. It stays
      // blocked: every layer refuses a change from a value it can't confirm.
      const offList = d.inRange === false && pickList && Number.isFinite(shown) && shown >= lo && shown <= hi && !options.some(o => o.value === shown);
      const reason = d.blockedReason || (d.writable === false ? 'This setting is read-only for the detected device.' : null)
        || (offList ? `The device reports ${fmt(shown, s.unit)}, which isn't one of the allowed values (${options.map(o => o.label).join(', ')}). Set one of them on the inverter first; this page only changes a setting from a value it recognises.` : null)
        || (d.inRange === false ? `Current value is outside the supported range (${lo}–${hi}${s.unit ? ' ' + s.unit : ''}).` : null)
        || (!options.length && isSelect ? 'No verified choices are available.' : null);
      updateBlocked(reason);
      if (!blocked) { if (isSwitch) input.value=String(shown); else if (input.value === '' || wasUnverified) input.value=shown; }
      if (!reason) say('');
      return shown;
    } catch (e) { shown=null; cur.textContent='—'; input.value=''; updateBlocked('Could not read it. Read again before changing.'); return null; }
  };
  row.querySelector('.ct-read').addEventListener('click', read);
  change.addEventListener('click', async () => {
    if (inflight || blocked || change.dataset.locked === 'true' || unverified) return;
    const value = input.value.trim();
    if ((isSwitch || isSelect || pickList) && value === '') { say('Choose a value.', true); input.focus(); return; }
    if (!isSwitch && !isSelect && !pickList && (value === '' || !input.checkValidity())) { say(isTime ? 'Enter a time from 00:00 to 23:59.' : `Enter a value from ${input.min} to ${input.max}${s.unit ? ' '+s.unit : ''}, in steps of ${input.step}.`, true); input.focus(); return; }
    if (shown === null) { say('Read the current value before changing this setting.', true); return; }
    const wanted = isSwitch ? (onOff ? value : value === 'true') : (isSelect || pickList) ? ((options.find(o => String(o.value) === value) || {}).value) : isTime ? value : Number(value);
    if (wanted === shown) { say('That is already the current value.'); return; }
    const cutsPower = isSwitch && s.name === 'discharging' && (wanted === 'off' || wanted === false);
    const caution = s.caution ? ` ${s.caution}` : '';
    inflight = true; change.dataset.busy = 'true'; change.disabled = true;
    try {
      const yes = await ask({
        title: isSwitch ? `Turn ${s.label.toLowerCase()} ${show(wanted).toLowerCase()}?` : `Change ${s.label}?`,
        text: cutsPower ? `${dev.name}: the pack stops supplying power, so everything it powers goes off now (possibly including this system). You may need to reach the pack to turn it back on.`
          : isClock ? `${dev.name}: its clock is set to the time on the system Epilykos runs on.`
          : isSwitch ? `${dev.name}: ${s.label.toLowerCase()} goes from ${show(shown)} to ${show(wanted)} straight away.${caution}`
            : `${dev.name}: from ${show(shown)} to ${show(wanted)}. The ${dev.kind.startsWith('bms') ? 'battery' : 'inverter'} starts using it straight away.${caution}`,
        ok: isSwitch ? `Turn ${show(wanted).toLowerCase()}` : 'Change', danger: true,
        check: cutsPower ? 'I understand this cuts the power this battery supplies' : caution ? 'I understand what this can do' : ''
      });
      if (!yes || blocked || change.dataset.locked === 'true') return;
      say('Changing…');
      const r = await api('/change', { device: dev.name, setting: s.name, value: wanted, expected: shown, ...(caution && { confirmed: true }) });
      if (r.ok) { shown = r.data.value; cur.textContent = show(shown); say(r.data.unchanged ? 'It was already set to that.' : `Done. The device now reports ${show(shown)}.`); }
      else {
        if (r.data.current !== undefined) { shown = r.data.current; cur.textContent = show(shown); }
        if (r.data.value !== undefined) { shown = r.data.value; cur.textContent = show(shown); }
        if (r.data.written || r.data.status === 'sent_unverified') { shown=null; unverified=true; cur.textContent='Sent; read to check'; updateBlocked('Sent, but not verified. Read the device before making any further change.'); }
        else if (r.data.current === undefined && r.data.value === undefined) { shown=null; updateBlocked('Change failed. Read the device before trying again.'); }
        say(r.data.error || 'The change failed.', true);
      }
      loadLog();
    } finally { inflight=false; delete change.dataset.busy; change.disabled=blocked || change.dataset.locked === 'true'; }
  });
  return [row, msg, read];
}

async function loadDevices() {
  const box = $('ct-devices');
  const r = await api('/devices');
  devices = (r.data && r.data.devices) || [];
  if (r.data) setStatus(r.data);
  box.replaceChildren();
  const withSettings = devices.filter(d => d.settings.length);
  for (const dev of withSettings) {
    const card = document.createElement('div');
    card.className = 'ct-device';
    const head = document.createElement('div');
    head.className = 'ct-section-head';
    head.innerHTML = '<h3></h3><button type="button" class="st-btn">Read all</button>';
    head.querySelector('h3').textContent = `${dev.name} · ${dev.profileName}`;
    // One table, or for a long list one under each heading, read when it is opened.
    const reads = [], lists = [];
    for (const group of new Set(dev.settings.map(s => s.group || ''))) {
      const table = document.createElement('table');
      table.className = 'ct-table ct-settings';
      table.innerHTML = '<thead><tr><th scope="col">Setting</th><th scope="col">Now</th><th scope="col">New value</th><th scope="col"><span class="pv-visually-hidden">Actions</span></th></tr></thead><tbody></tbody>';
      const own = [];
      for (const s of dev.settings.filter(x => (x.group || '') === group)) { const [row, msg, read] = settingRow(dev, s); table.tBodies[0].append(row, msg); own.push(read); }
      reads.push(...own);
      const wrap = document.createElement('div'); wrap.className = 'ct-table-wrap'; wrap.appendChild(table);
      if (!group) { lists.push(wrap); continue; }
      const fold = document.createElement('details'); fold.className = 'ct-group';
      const title = document.createElement('summary'); title.textContent = group;
      let seen = false;
      fold.addEventListener('toggle', async () => { if (!fold.open || seen || fold.dataset.all) return; seen = true; for (const read of own) await read(); });
      fold.append(title, wrap); lists.push(fold);
    }
    head.querySelector('button').addEventListener('click', async () => { for (const fold of card.querySelectorAll('.ct-group')) { fold.dataset.all = 'true'; fold.open = true; } for (const read of reads) await read(); });
    if (/^luxpower-geta/.test(String(dev.profile))) {
      const verify = document.createElement('button'); verify.type = 'button'; verify.className = 'st-btn'; verify.textContent = 'Download verification';
      const note = document.createElement('p'); note.className = 'ct-help'; note.setAttribute('role', 'status');
      verify.addEventListener('click', async () => {
        verify.disabled = true; note.textContent = 'Reading identity, measurements and controls; no settings will be changed…';
        try {
          const r = await api('/luxpower-verification', { device: dev.name });
          if (!r.ok) throw new Error(r.data.error || 'Could not read verification data');
          const url = URL.createObjectURL(new Blob([JSON.stringify(r.data, null, 2)], { type: 'application/json' }));
          const a = document.createElement('a'); a.href = url; a.download = `luxpower-verification-${Date.now()}.json`; a.hidden = true; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
          note.textContent = r.data.complete ? 'Downloaded. Compare values with LuxCloud and keep before/after files for each change. The file includes device serials.' : 'Downloaded with failed reads. Check the errors in the file before changing controls.';
        } catch (e) { note.textContent = e.message; }
        finally { verify.disabled = false; }
      });
      head.appendChild(verify); card.appendChild(note);
    }

    card.append(head, ...lists);
    box.appendChild(card);
  }
  const without = devices.filter(d => !d.settings.length && d.kind !== 'modbus');
  const p = document.createElement('p');
  p.className = 'ct-empty';
  p.textContent = withSettings.length
    ? (without.length ? `No settings to change yet for: ${without.map(d => d.name + (d.note ? ` (${d.note})` : '')).join(', ')}.` : '')
    : (devices.length ? `None of your devices has a settings list yet (${devices.map(d => d.name).join(', ')}).` : 'No inverters or batteries are set up yet.');
  if (p.textContent) box.appendChild(p);
  const sel = $('ct-raw-device');
  sel.replaceChildren(...devices.filter(d => d.rawWrites).map(d => new Option(`${d.name} (${d.kind === 'modbus' ? 'Modbus' : d.profileName})`, `${d.kind}:${d.name}`)));
  setStatus({});
}

// ── Expert register writes ────────────────────────────────────────────────

function rawTarget() {
  const v = $('ct-raw-device').value, i = v.indexOf(':');
  return { kind: v.slice(0, i), device: v.slice(i + 1), register: $('ct-raw-register').value.trim() };
}
$('ct-raw-read').addEventListener('click', async () => {
  const t = rawTarget();
  const r = await api('/raw-read', t);
  $('ct-raw-msg').textContent = r.ok ? `Register ${t.register} reads ${r.data.value}.` : (r.data.error || 'Could not read it.');
});
$('ct-raw-form').addEventListener('submit', async e => {
  e.preventDefault();
  const t = rawTarget(), value = $('ct-raw-value').value.trim();
  const yes = await ask({ title: `Write ${value} to register ${t.register}?`, text: `${t.device}. This is not checked against any list of settings.`, ok: 'Write', danger: true, check: `I have checked register ${t.register} in my device's manual` });
  if (!yes) return;
  const r = await api('/raw-write', { ...t, value });
  $('ct-raw-msg').textContent = r.ok
    ? (r.data.after !== null && r.data.after !== undefined ? `Done: ${r.data.before} → ${r.data.after}, read back.` : 'Sent. This connection can\'t read it back, so check it on the device.')
    : (r.data.error || 'The write failed.');
  loadLog();
});

// ── Change log ────────────────────────────────────────────────────────────

const OUTCOME = { done: 'Done', refused: 'Refused', failed: 'Failed', unverified: 'Sent, not checked' };
function whatOf(e) {
  if (e.source === 'unlock') return 'Unlock changes';
  if (e.source === 'expert') return `Register ${e.target} (expert write)`;
  if (String(e.source).startsWith('action:')) return `${e.target || e.label || 'Control'} (switch or selector card)`;
  return e.label || e.target || e.source;
}
async function loadLog() {
  const r = await api('/log?limit=50');
  const body = $('ct-log').tBodies[0];
  body.replaceChildren();
  const entries = (r.data && r.data.entries) || [];
  if (!entries.length) { body.innerHTML = '<tr><td colspan="5" class="ct-empty">Nothing yet.</td></tr>'; return; }
  for (const e of entries) {
    const tr = document.createElement('tr');
    const cells = [
      new Date(e.ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }),
      whatOf(e),
      e.device || '—',
      e.old_value !== null || e.new_value !== null ? `${e.old_value ?? '?'} → ${e.new_value ?? '?'}` : '—',
      `${OUTCOME[e.outcome] || e.outcome}${e.detail ? ': ' + e.detail : ''}`
    ];
    for (const c of cells) { const td = document.createElement('td'); td.textContent = c; tr.appendChild(td); }
    tr.classList.add('ct-log-' + e.outcome);
    body.appendChild(tr);
  }
}
$('ct-log-refresh').addEventListener('click', loadLog);

// ── Start ─────────────────────────────────────────────────────────────────

// ── Theme and menu (the same behaviour as Settings) ──
const mql = window.matchMedia('(prefers-color-scheme: dark)');
const storedTheme = () => { try { return localStorage.getItem('theme') || localStorage.getItem('epilykos-theme'); } catch { return null; } };
function applyTheme(choice) {
  document.documentElement.setAttribute('data-theme', choice === 'auto' ? (mql.matches ? 'dark' : 'light') : choice);
  document.querySelectorAll('[data-theme-choice]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.themeChoice === choice)));
}
function setTheme(choice) {
  try {
    if (choice === 'auto') { localStorage.removeItem('theme'); localStorage.removeItem('epilykos-theme'); }
    else { localStorage.setItem('theme', choice); localStorage.setItem('epilykos-theme', choice); }
  } catch { /* private mode */ }
  applyTheme(choice);
}
{
  const t = storedTheme();
  applyTheme(t === 'light' || t === 'dark' ? t : 'auto');
  mql.addEventListener('change', () => { if (!storedTheme()) applyTheme('auto'); });
  $('st-theme').addEventListener('click', e => { const b = e.target.closest('[data-theme-choice]'); if (b) setTheme(b.dataset.themeChoice); });
}
function openNav() { document.body.classList.add('st-nav-open'); $('st-scrim').hidden = false; $('st-nav-open').setAttribute('aria-expanded', 'true'); }
function closeNav() {
  if (!document.body.classList.contains('st-nav-open')) return;
  document.body.classList.remove('st-nav-open'); $('st-scrim').hidden = true; $('st-nav-open').setAttribute('aria-expanded', 'false');
}
$('st-nav-open').addEventListener('click', openNav);
$('st-nav-close').addEventListener('click', closeNav);
$('st-scrim').addEventListener('click', closeNav);
$('st-nav-list').addEventListener('click', closeNav);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeNav(); });
(async () => {
  const s = await api('/status');
  setStatus(s.data);
  await Promise.all([loadDevices(), loadCards(), loadLog()]);
  setInterval(refreshState, STATE_REFRESH_MS);
})();
