/**
 * Automations page: list, editor, test, suspend, pause all and the run log.
 * The server checks everything again; this page explains it in plain words.
 *
 * @module automations
 */
const $ = id => document.getElementById(id);
const ADJUST = ['lower', 'raise'];
const OPS = { gt: 'is above', gte: 'is at or above', lt: 'is below', lte: 'is at or below', eq: 'equals', neq: 'does not equal' };
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const REFRESH_MS = 10000;

let data = { automations: [], paused: false, unlockedUntil: null, unlockMinutes: 60 };
let catalog = { targets: [], metrics: [] };
let clockSkew = 0, countdown = null;
let draft = null, editingId = null;

async function api(method, path, body) {
  const res = await fetch('/api/automations' + path, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status === 401) { location.href = '/login'; throw new Error('Signed out'); }
  let json = {};
  try { json = await res.json(); } catch { /* empty */ }
  if (res.status === 423) setLock(null);
  return { ok: res.ok, status: res.status, data: json };
}

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  // Settings' field look (settings-datum.css) is keyed on these classes.
  if (tag === 'input' && !['checkbox', 'radio'].includes(el.type)) { el.classList.add('input'); if (!el.getAttribute('type')) el.type = 'text'; }
  if (tag === 'select') el.classList.add('select-input');
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}
const say = (id, text, bad) => { const el = $(id); el.textContent = text || ''; el.style.color = bad ? 'var(--st-danger, #c0392b)' : ''; };

function ask({ title, text, ok }) {
  const dlg = $('ct-dialog');
  $('ct-dialog-title').textContent = title; $('ct-dialog-text').textContent = text; $('ct-dialog-ok').textContent = ok;
  return new Promise(resolve => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
    dlg.returnValue = 'cancel'; dlg.showModal(); $('ct-dialog-cancel').focus();
  });
}

// ── Lock ──
const unlocked = () => !!data.unlockedUntil && data.unlockedUntil + clockSkew > Date.now();
function setLock(until) {
  data.unlockedUntil = until;
  const on = unlocked();
  $('ct-unlock-form').hidden = on; $('ct-lock-now').hidden = !on;
  const badge = $('au-lock-badge');
  badge.textContent = on ? 'Unlocked' : 'Locked';
  badge.className = 'st-badge' + (on ? ' is-ok' : '');
  clearInterval(countdown);
  const tick = () => {
    if (!unlocked()) { clearInterval(countdown); if (on) setLock(null); return; }
    const left = Math.max(0, Math.round((data.unlockedUntil + clockSkew - Date.now()) / 1000));
    $('ct-lock-text').textContent = `Locks again in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  };
  if (on) { tick(); countdown = setInterval(tick, 1000); } else $('ct-lock-text').textContent = `Unlock for ${data.unlockMinutes} min to save or turn on an automation.`;
}
$('ct-unlock-form').addEventListener('submit', async e => {
  e.preventDefault();
  const res = await fetch('/api/controls/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: JSON.stringify({ password: $('ct-password').value }) });
  const j = await res.json().catch(() => ({}));
  $('ct-password').value = '';
  if (!res.ok) return say('ct-lock-msg', j.error || 'Could not unlock', true);
  say('ct-lock-msg', ''); clockSkew = Date.now() - j.now; setLock(j.unlockedUntil); render();
});
$('ct-lock-now').addEventListener('click', async () => {
  await fetch('/api/controls/lock', { method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest' } });
  setLock(null); render();
});

// ── Plain-English summary ──
const targetOf = t => catalog.targets.find(c => c.source === t.source && c.device === t.device && c.entity === t.entity);
function condText(c) {
  if (c.type === 'time') return `it is between ${c.from} and ${c.to}${c.days ? ' on ' + c.days.map(d => DAYS[d]).join(', ') : ''}`;
  const m = catalog.metrics.find(x => x.name === c.metric);
  return `${c.metric} ${OPS[c.operator]} ${c.value}${m && m.unit ? ' ' + m.unit : ''}${c.hysteresis ? ` (margin ${c.hysteresis})` : ''}`;
}
function stepText(s) {
  const t = targetOf(s.target);
  const name = t ? `${t.label} (${t.device})` : s.target.entity;
  if (s.op === 'set') {
    const opt = t && t.options && t.options.find(o => o.value === String(s.value));
    return `set ${name} to ${opt ? opt.label : s.value}${t && t.unit && !opt ? ' ' + t.unit : ''}`;
  }
  if (s.op === 'keep_under') {
    const u = t && t.unit ? ' ' + t.unit : '';
    return `keep ${s.metric} under ${s.max}${unitOfMetric(s.metric)} by turning ${name} down (its normal value is ${s.high}${u}, never below ${s.low}${u})`;
  }
  if (ADJUST.includes(s.op)) {
    const u = t && t.unit ? ' ' + t.unit : '';
    const only = s.only && s.only.metric ? `, only while ${s.only.metric} ${OPS[s.only.operator]} ${s.only.value}${unitOfMetric(s.only.metric)}` : '';
    return `${s.op} ${name} by ${s.by}${u}, ${s.op === 'lower' ? 'not below' : 'not above'} ${s.limit}${u}, at most every ${forText(Number(s.every_s) || 60)}${only}`;
  }
  return `turn ${name} ${s.op}`;
}
function unitOfMetric(name) { const m = catalog.metrics.find(x => x.name === name); return m && m.unit ? ' ' + m.unit : ''; }
function forText(sec) { return sec >= 120 && sec % 60 === 0 ? `${sec / 60} minutes` : `${sec} seconds`; }
function sentence(a) {
  const when = a.when.map(condText).join(a.join === 'any' ? ' or ' : ' and ');
  const parts = [h('span', {}, a.window ? h('b', {}, `Between ${a.window.from} and ${a.window.to}${a.window.days ? ' on ' + a.window.days.map(d => DAYS[d]).join(', ') : ''}`) : null, a.window ? ', when ' : 'When ', h('b', {}, when), a.for_s ? ` for ${forText(a.for_s)}` : '', ': ', h('b', {}, a.then.map(stepText).join('; then ')), '.')];
  if (a.else && a.else.length) parts.push(a.window ? ' Otherwise, and outside those hours: ' : ' Otherwise: ', h('b', {}, a.else.map(stepText).join('; then ')), '.');
  // A "keep … under" setting goes back to normal when its side stops applying (unless the other side sets it itself).
  const key = t => t && `${t.source}|${t.device}|${t.entity}`;
  for (const [mine, other] of [[a.then, a.else || []], [a.else || [], a.then]]) {
    for (const st of mine.filter(x => x.op === 'keep_under' && !other.some(y => key(y.target) === key(x.target)))) {
      const t = targetOf(st.target);
      parts.push(` When ${mine === a.then ? 'the conditions stop holding' : 'they hold'}, ${t ? t.label : st.target.entity} goes back to ${st.high}${t && t.unit ? ' ' + t.unit : ''}.`);
    }
  }
  return parts;
}

// ── List ──
function statusOf(a) {
  if (!a.enabled) return { text: 'Off', cls: '' };
  if (data.paused) return { text: 'All paused', cls: '' };
  if (a.takenOver) return { text: a.paused_until === -1 ? 'Suspended' : 'Suspended until ' + new Date(a.paused_until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), cls: '' };
  const s = a.status;
  if (!s) return { text: 'Starting', cls: 'is-warn' };
  if (s.note) return { text: s.pending ? 'Waiting' : 'Waiting for data', cls: 'is-warn' };
  if (s.inHours === false) return { text: 'Outside its hours', cls: '' };
  return { text: s.active ? 'Conditions met' : 'Conditions not met', cls: 'is-ok' };
}
async function takeOver(a, how) {
  const r = await api('POST', `/${a.id}/takeover`, how);
  say('au-msg', r.ok ? `You have suspended "${a.name}". It will not change anything until ${how.untilResumed ? 'you resume it' : 'the hour is up'}.` : r.data.error, !r.ok);
  load();
}
function card(a) {
  const st = statusOf(a);
  const needsUnlock = () => { if (!unlocked()) { say('au-msg', 'Unlock first (top of the page).', true); return true; } return false; };
  const actions = h('div', { class: 'au-actions' },
    a.enabled
      ? h('button', { type: 'button', class: 'st-btn', onclick: async () => { const r = await api('POST', `/${a.id}/disable`); say('au-msg', r.ok ? `"${a.name}" is off.` : r.data.error, !r.ok); load(); } }, 'Turn off')
      : h('button', { type: 'button', class: 'st-btn st-btn-primary', onclick: async () => {
        if (needsUnlock()) return;
        if (!await ask({ title: `Turn on "${a.name}"?`, text: 'It will change your devices by itself from now on, even when "Allow device changes" is off. Use "Test" first to see what it would do right now.', ok: 'Turn on' })) return;
        const r = await api('POST', `/${a.id}/enable`); say('au-msg', r.ok ? `"${a.name}" is on.` : r.data.error, !r.ok); load();
      } }, 'Turn on'),
    a.enabled && (a.takenOver
      ? h('button', { type: 'button', class: 'st-btn', onclick: async () => { await api('POST', `/${a.id}/resume`); load(); } }, 'Resume')
      : [h('button', { type: 'button', class: 'st-btn', title: 'Stop this automation for an hour so you can change its settings by hand', onclick: () => takeOver(a, { hours: 1 }) }, 'Suspend for 1 h'),
        h('button', { type: 'button', class: 'st-btn', title: 'Stop this automation until you resume it', onclick: () => takeOver(a, { untilResumed: true }) }, 'Suspend until I resume')]),
    h('button', { type: 'button', class: 'st-btn', onclick: () => testIt(a) }, 'Test'),
    h('button', { type: 'button', class: 'st-btn', onclick: () => openEditor(a) }, 'Edit'),
    h('button', { type: 'button', class: 'st-btn st-btn-danger', onclick: async () => {
      if (!await ask({ title: `Delete "${a.name}"?`, text: 'It stops at once. Devices stay as they are.', ok: 'Delete' })) return;
      await api('DELETE', `/${a.id}`); load();
    } }, 'Delete'));
  return h('article', { class: 'au-card' + (a.enabled ? '' : ' is-off') },
    h('div', { class: 'au-card-top' }, h('h3', { class: 'au-name' }, a.name), h('span', { class: 'st-badge ' + st.cls }, st.text)),
    h('p', { class: 'au-sentence' }, sentence(a)),
    a.enabled && a.status && a.status.held ? h('p', { class: 'au-note' }, a.status.held + '.') : null,
    a.enabled && a.status && a.status.note ? h('p', { class: 'au-note' }, a.status.note) : null,
    actions, h('div', { class: 'au-result', hidden: true, id: `au-test-${a.id}` }));
}
function render() {
  const list = $('au-list');
  list.replaceChildren(...(data.automations.length ? data.automations.map(card) : [h('p', { class: 'au-empty' }, 'No automations yet. Choose "New automation" to make one.')]));
  $('au-pause').checked = data.paused;
}
async function load() {
  const r = await api('GET', '');
  if (!r.ok) return;
  clockSkew = Date.now() - r.data.now;
  data = { ...r.data, unlockedUntil: data.unlockedUntil };
  if (r.data.unlockedUntil) setLock(r.data.unlockedUntil);
  if (!editingId || !$('au-editor').contains(document.activeElement)) render();
}
$('au-pause').addEventListener('change', async e => {
  const want = e.target.checked;
  e.target.checked = !want;   // the switch moves once the server agrees
  if (!want && !unlocked()) return say('au-msg', 'Unlock first (top of the page).', true);
  const r = await api('POST', '/pause-all', { paused: want });
  if (r.ok) { data = { ...data, ...r.data }; render(); say('au-msg', data.paused ? 'All automations are paused.' : 'Automations are running again.'); } else say('au-msg', r.data.error, true);
});

function showResult(el, res) {
  const parts = res.parts || [];
  const met = res.met === null ? 'cannot be decided yet' : res.met ? 'met' : 'not met';
  const why = parts.filter(p => p.met === null && p.reason).map(p => p.reason);
  el.hidden = false;
  el.replaceChildren(h('b', {}, res.inHours === false ? 'Right now it is outside its hours, so the conditions count as not met.' : `Right now the conditions are ${met}.`), why.length ? ` ${why.join('. ')}.` : '',
    res.branch ? h('ul', {}, ...(res.steps.length ? res.steps.map(s => h('li', {}, `${s.target} → ${s.wanted}: `, s.error ? s.error
      : s.next !== undefined ? (s.wouldSend ? `would go from ${s.current} to ${s.next}${s.unit ? ' ' + s.unit : ''}` : `stays at ${s.current === null ? '?' : s.current}${s.unit ? ' ' + s.unit : ''}${s.held ? ' (' + s.held + ')' : ''}`)
      : s.wouldSend ? `would be sent${s.current === null ? '' : ' (now ' + s.current + ')'}` : 'already set'))
      : [h('li', {}, 'Nothing to do on this side.')])) : '',
    res.met && res.forSeconds ? h('p', { class: 'au-note' }, `It would wait ${forText(res.forSeconds)} first.`) : '',   // '' not null: replaceChildren shows a null as "null"
    h('p', { class: 'au-note' }, 'Nothing was sent.'));
}
async function testIt(a) {
  const el = $(`au-test-${a.id}`);
  el.hidden = false; el.textContent = 'Checking…';
  const r = await api('POST', '/dry-run', a);
  if (!r.ok) { el.textContent = r.data.error || 'Could not test it'; return; }
  showResult(el, r.data);
}

// ── Editor ──
// Laid out as the sentence it makes: When (one line per condition), Then, Otherwise (one line per action).
const blankCond = () => ({ type: 'metric', metric: '', operator: 'gt', value: '' });
const blankStep = () => ({ target: null, op: 'on', value: '' });
function openEditor(a) {
  editingId = a ? a.id : null;
  draft = a ? JSON.parse(JSON.stringify({ name: a.name, enabled: a.enabled, join: a.join, for_s: a.for_s, max_age_s: a.max_age_s, window: a.window || null, when: a.when, then: a.then, else: a.else || [] }))
    : { name: '', enabled: false, join: 'all', for_s: 0, max_age_s: 900, window: null, when: [blankCond()], then: [blankStep()], else: [] };
  $('au-editor-title').textContent = a ? `Edit "${a.name}"` : 'New automation';
  $('au-editor').hidden = false;
  drawEditor();
  $('au-editor').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function closeEditor() { $('au-editor').hidden = true; draft = null; editingId = null; render(); }

const num = v => (v === '' || v === null || v === undefined ? '' : v);
function field(label, input, cls) { const id = 'au-f' + Math.random().toString(36).slice(2, 8); input.id = id; return h('div', { class: 'st-field ' + (cls || '') }, h('label', { for: id }, label), input); }

const filled = v => v !== '' && v !== null && v !== undefined;
const stepReady = x => x.target && (x.op === 'set' ? filled(x.value) : ADJUST.includes(x.op) ? filled(x.by) && filled(x.limit)
  : x.op === 'keep_under' ? filled(x.metric) && filled(x.max) && filled(x.low) && filled(x.high) : true);

/** The sentence under the name, as far as the draft is filled in. */
function updateSummary() {
  const el = $('au-says');
  if (!el || !draft) return;
  const ready = draft.when.length && draft.when.every(c => c.type === 'time' || (c.metric && c.value !== '')) && draft.then.length && [...draft.then, ...draft.else.filter(x => x.target)].every(stepReady);
  el.hidden = !ready;
  if (!ready) return;
  const d = { ...draft, for_s: Number(draft.for_s) || 0, else: draft.else.filter(x => x.target) };
  el.replaceChildren(h('small', {}, 'In plain words'), ...sentence(d));
}
const touch = fn => e => { fn(e); updateSummary(); };

function lineButtons(list, i, what, extra) {
  const move = (dir, label) => h('button', { type: 'button', class: 'st-btn au-move', 'aria-label': label, onclick: () => { const j = i + dir; if (j < 0 || j >= list.length) return; [list[i], list[j]] = [list[j], list[i]]; drawEditor(true); } }, dir < 0 ? '↑' : '↓');
  return h('div', { class: 'au-acts' }, extra || null, list.length > 1 && what === 'action' ? [move(-1, `Move action ${i + 1} up`), move(1, `Move action ${i + 1} down`)] : null,
    h('button', { type: 'button', class: 'st-btn st-btn-danger-text au-remove', 'aria-label': `Remove ${what} ${i + 1}`, onclick: () => { list.splice(i, 1); drawEditor(true); } }, 'Remove'));
}

/** Only a threshold with a number has a margin. */
const marginable = c => ['gt', 'gte', 'lt', 'lte'].includes(c.operator);
const trim = n => String(Math.round(n * 1e6) / 1e6);
/** The margin is kept as a distance; it is shown as the level the reading has to get back past. */
function marginLine(c, m) {
  const up = c.operator === 'gt' || c.operator === 'gte', v = Number(c.value);
  if (c.value === '' || !Number.isFinite(v)) return h('div', { class: 'au-sub' }, 'Set the value above first, then the margin.');
  const hasMargin = c.hysteresis !== undefined && c.hysteresis !== '' && Number.isFinite(Number(c.hysteresis));
  const level = hasMargin ? trim(up ? v - Number(c.hysteresis) : v + Number(c.hysteresis)) : '';
  return h('div', { class: 'au-sub' }, up ? 'Stays true until it drops below' : 'Stays true until it rises above',
    h('input', { class: 'au-num', 'aria-label': 'Level the reading has to get back past', value: level, inputmode: 'decimal', onchange: touch(e => {
      const x = Number(e.target.value);
      c.hysteresis = e.target.value === '' || !Number.isFinite(x) ? '' : String(Math.max(0, Math.abs(v - x)));
    }) }), m && m.unit ? h('span', {}, m.unit) : null, h('span', { class: 'au-hint' }, '· a margin, so it does not flap'));
}

function condRow(c, i) {
  const lab = h('span', { class: 'au-lab' }, i === 0 ? 'IF' : draft.join === 'any' ? 'OR' : 'AND');
  // One list for what the condition looks at: a reading, or the time of day.
  const names = catalog.metrics.map(m => m.name);
  if (c.type === 'metric' && c.metric && !names.includes(c.metric)) names.unshift(c.metric);
  const type = h('select', { class: 'au-type', 'aria-label': 'Reading or time of day', onchange: e => {
    const v = e.target.value;
    if (v === '\u0000time') draft.when[i] = { type: 'time', from: '09:00', to: '16:00' };
    else if (c.type === 'metric') c.metric = v;
    else draft.when[i] = { ...blankCond(), metric: v };
    drawEditor(true); updateSummary();
  } }, c.type === 'metric' && !c.metric ? h('option', { value: '' }, 'Choose a reading…') : null,
  names.map(n => h('option', { value: n, selected: c.type === 'metric' && c.metric === n }, n)),
  h('option', { value: '\u0000time', selected: c.type === 'time' }, 'Time of day'));
  if (c.type === 'time') {
    const days = h('span', { class: 'au-days' }, DAYS.map((d, n) => {
      const on = !c.days || c.days.includes(n);
      return h('button', { type: 'button', class: 'au-day', 'aria-pressed': String(on), onclick: e => {
        const set = new Set(c.days || [0, 1, 2, 3, 4, 5, 6]); on ? set.delete(n) : set.add(n);
        c.days = set.size === 7 || set.size === 0 ? undefined : [...set].sort(); e.currentTarget.setAttribute('aria-pressed', String(!on)); drawEditor(true);
      } }, d);
    }));
    return h('div', { class: 'au-cond' },
      h('div', { class: 'au-line' }, lab, h('div', { class: 'au-c' }, type),
        h('div', { class: 'au-c' }, h('span', { class: 'au-t' }, 'between'), h('input', { type: 'time', 'aria-label': 'From', value: c.from, onchange: touch(e => { c.from = e.target.value; }) })),
        h('div', { class: 'au-c' }, h('span', { class: 'au-t' }, 'and'), h('input', { type: 'time', 'aria-label': 'To', value: c.to, onchange: touch(e => { c.to = e.target.value; }) })),
        lineButtons(draft.when, i, 'condition')),
      h('div', { class: 'au-sub' }, 'On these days', days));
  }
  const m = catalog.metrics.find(x => x.name === c.metric);
  const more = marginable(c) ? h('button', { type: 'button', class: 'st-btn au-more', 'aria-expanded': String(!!c._more), onclick: () => { c._more = !c._more; drawEditor(true); } }, 'More') : null;
  const showMargin = c._more || (c.hysteresis !== undefined && c.hysteresis !== '');
  return h('div', { class: 'au-cond' },
    h('div', { class: 'au-line' }, lab, h('div', { class: 'au-c' }, type),
      h('div', { class: 'au-c' }, h('select', { 'aria-label': 'Is', onchange: e => { c.operator = e.target.value; drawEditor(true); updateSummary(); } }, Object.entries(OPS).map(([k, v]) => h('option', { value: k, selected: c.operator === k }, v)))),
      h('div', { class: 'au-c' },
        h('input', { class: 'au-num', 'aria-label': 'Value', value: num(c.value), inputmode: 'decimal', onchange: touch(e => { c.value = e.target.value; }) }),
        m && m.unit ? h('span', { class: 'au-t' }, m.unit) : null,
        null),
      lineButtons(draft.when, i, 'condition', more)),
    c.metric ? h('div', { class: 'au-sub au-nowline' }, h('span', { class: 'au-now' }, m ? `now ${typeof m.value === 'number' ? m.value.toLocaleString() : m.value}${m.unit ? ' ' + m.unit : ''}${m.ageS >= 600 ? ` (updated ${Math.round(m.ageS / 60)} min ago)` : ''}` : 'no reading yet')) : null,
    showMargin && marginable(c) ? marginLine(c, m) : null);
}

/** "Lower by 20 A, not below 0 A, at most every 60 s" (and an optional "only while" line under it). */
function adjustInputs(entry, s) {
  const u = entry.unit ? h('span', { class: 'au-t' }, entry.unit) : null;
  const n = (key, label, attrs) => h('input', { class: 'au-num', type: 'number', 'aria-label': label, value: num(s[key]), onchange: touch(e => { s[key] = e.target.value; }), ...attrs });
  const st = { step: entry.step || 'any' };
  return h('div', { class: 'au-sub au-adjust' }, s.op === 'lower' ? 'Lower by' : 'Raise by', n('by', s.op === 'lower' ? 'Lower by' : 'Raise by', { min: entry.step || 0, ...st }), u,
    s.op === 'lower' ? 'but not below' : 'but not above', n('limit', s.op === 'lower' ? 'Lowest value' : 'Highest value', { min: entry.min, max: entry.max, ...st }), entry.unit ? h('span', { class: 'au-t' }, entry.unit) : null,
    'at most every', n('every_s', 'Seconds between changes', { min: 30, max: 3600, step: 1 }), 'seconds');
}
function onlyLine(s) {
  const o = s.only;
  if (!o) return h('div', { class: 'au-sub' }, h('button', { type: 'button', class: 'st-btn au-more', onclick: () => { s.only = { metric: '', operator: 'lt', value: '' }; drawEditor(true); } }, '+ Only while a reading is above or below a value'));
  const names = catalog.metrics.map(m => m.name);
  if (o.metric && !names.includes(o.metric)) names.unshift(o.metric);
  return h('div', { class: 'au-sub au-only' }, 'Only while',
    h('select', { 'aria-label': 'Reading', onchange: touch(e => { o.metric = e.target.value; }) }, o.metric ? null : h('option', { value: '' }, 'Choose a reading…'), names.map(nm => h('option', { value: nm, selected: o.metric === nm }, nm))),
    h('select', { 'aria-label': 'Is', onchange: touch(e => { o.operator = e.target.value; }) }, ['gt', 'gte', 'lt', 'lte'].map(k => h('option', { value: k, selected: o.operator === k }, OPS[k]))),
    h('input', { class: 'au-num', 'aria-label': 'Value', inputmode: 'decimal', value: num(o.value), onchange: touch(e => { o.value = e.target.value; }) }),
    h('span', { class: 'au-t' }, unitOfMetric(o.metric).trim()),
    h('button', { type: 'button', class: 'st-btn st-btn-danger-text', onclick: () => { delete s.only; drawEditor(true); updateSummary(); } }, 'Remove'),
    h('span', { class: 'au-hint' }, '· otherwise it holds still'));
}
/**
 * "Keep grid_power under 2000 W by turning it down, never below 0 A; its normal value is 100 A", with the finer points
 * (steps, interval, margin, a reading that is negative for import) behind "More".
 */
function keepUnderInputs(entry, s) {
  const u = entry.unit ? h('span', { class: 'au-t' }, entry.unit) : null;
  const n = (key, label, attrs) => h('input', { class: 'au-num', type: 'number', 'aria-label': label, value: num(s[key]), onchange: touch(e => { s[key] = e.target.value; }), ...attrs });
  const st = { step: entry.step || 'any', min: entry.min, max: entry.max };
  const names = catalog.metrics.map(m => m.name).sort((x, y) => (/grid/i.test(y) - /grid/i.test(x)) || x.localeCompare(y));
  if (s.metric && !names.includes(s.metric)) names.unshift(s.metric);
  const max = Number(s.max), margin = filled(s.margin) ? Number(s.margin) : Math.abs(max) * 0.1;
  const more = s._more ? h('div', { class: 'au-sub au-adjust' },
    'Turn it down', n('step_down', 'Step down', { min: entry.step || 0, step: entry.step || 'any', placeholder: 'auto' }), entry.unit ? h('span', { class: 'au-t' }, entry.unit) : null,
    'and up', n('step_up', 'Step up', { min: entry.step || 0, step: entry.step || 'any', placeholder: 'auto' }), entry.unit ? h('span', { class: 'au-t' }, entry.unit) : null,
    'at a time, at most every', n('every_s', 'Seconds between changes', { min: 30, max: 3600, step: 1 }), 'seconds. Back up once it is under',
    h('input', { class: 'au-num', type: 'number', 'aria-label': 'Level the reading has to fall below before the setting goes back up', value: Number.isFinite(max) && Number.isFinite(margin) ? Math.round((max - margin) * 1000) / 1000 : '',
      onchange: touch(e => { const x = Number(e.target.value); s.margin = e.target.value === '' || !Number.isFinite(x) || !Number.isFinite(max) ? '' : String(Math.max(0, max - x)); }) }),
    h('span', { class: 'au-t' }, unitOfMetric(s.metric).trim()),
    h('label', { class: 'au-check' }, h('input', { type: 'checkbox', checked: !!s.negative, onchange: touch(e => { s.negative = e.target.checked; }) }), ' The reading is negative when it should count (for example grid import shown as −2,000 W)')) : null;
  return [
    h('div', { class: 'au-sub au-only' }, 'Keep',
      h('select', { 'aria-label': 'Reading', onchange: touch(e => { s.metric = e.target.value; }) }, s.metric ? null : h('option', { value: '' }, 'Choose a reading…'), names.map(nm => h('option', { value: nm, selected: s.metric === nm }, nm))),
      'under', h('input', { class: 'au-num', 'aria-label': 'Value to keep the reading under', inputmode: 'decimal', value: num(s.max), onchange: touch(e => { s.max = e.target.value; }) }), h('span', { class: 'au-t' }, unitOfMetric(s.metric).trim())),
    h('div', { class: 'au-sub au-adjust' }, 'by turning it down, never below', n('low', 'Lowest value', st), u, '· its normal value is', n('high', 'Normal value', st), entry.unit ? h('span', { class: 'au-t' }, entry.unit) : null,
      h('button', { type: 'button', class: 'st-btn au-more', 'aria-expanded': String(!!s._more), onclick: () => { s._more = !s._more; drawEditor(true); } }, 'More')),
    more,
    h('div', { class: 'au-sub' }, h('span', { class: 'au-hint' }, 'It turns it down while the reading is over, and back up when there is room. When the conditions stop holding it goes back to its normal value.')),
  ];
}
function keepDefaults(entry, s) {
  if (!filled(s.metric)) s.metric = (catalog.metrics.find(m => /grid/i.test(m.name) && /power/i.test(m.name)) || {}).name || '';
  if (!filled(s.low)) s.low = entry.min;
  if (!filled(s.high)) s.high = entry.max;
  if (!filled(s.every_s)) s.every_s = 60;
}

/** Sensible first numbers for a lower/raise step from the setting's range: a fifth of it down, a twentieth up. */
function adjustDefaults(entry, s) {
  const st = entry.step > 0 ? entry.step : 1, snap = n => Math.max(st, Math.round(n / st) * st);
  const range = (Number(entry.max) || 0) - (Number(entry.min) || 0);
  if (!filled(s.by) && range > 0) s.by = snap(range / (s.op === 'lower' ? 5 : 20));
  if (!filled(s.limit)) s.limit = s.op === 'lower' ? entry.min : entry.max;
  if (!filled(s.every_s)) s.every_s = 60;
}
function valueInput(entry, s) {
  if (s.op !== 'set' || !entry) return null;
  if (entry.kind === 'number') return [
    h('input', { class: 'au-num', type: 'number', 'aria-label': 'Value', min: entry.min, max: entry.max, step: entry.step || 'any', value: num(s.value), onchange: touch(e => { s.value = e.target.value; }) }),
    entry.unit ? h('span', { class: 'au-t' }, entry.unit) : null,
    h('span', { class: 'au-hint' }, `${entry.min}–${entry.max}, step ${entry.step}`)];
  if (entry.kind === 'select') return h('select', { 'aria-label': 'Value', onchange: touch(e => { s.value = e.target.value; }) }, h('option', { value: '' }, 'Choose…'), entry.options.map(o => h('option', { value: o.value, selected: String(s.value) === o.value }, o.label)));
  return h('input', { class: 'au-num', 'aria-label': 'Value', value: num(s.value), onchange: touch(e => { s.value = e.target.value; }) });
}
function stepRow(list, s, i) {
  const entry = s.target && targetOf(s.target);
  const groups = [...new Set(catalog.targets.map(t => t.group))];
  const sel = h('select', { class: 'au-device', 'aria-label': 'Device or setting', onchange: e => {
    const t = catalog.targets.find(x => x.key === e.target.value);
    s.target = t ? { source: t.source, device: t.device, entity: t.entity } : null;
    if (!t || !t.ops.includes(s.op)) s.op = t ? t.ops[0] : 'on';
    s.value = '';
    if (t && ADJUST.includes(s.op)) adjustDefaults(t, s);
    if (t && s.op === 'keep_under') keepDefaults(t, s);
    // A lower step and a raise step at the same place on the other side move the same setting (the grid limit).
    const other = list === draft.then ? draft.else : draft.then, twin = other[i];
    if (t && twin && !twin.target && ADJUST.includes(s.op) && ADJUST.includes(twin.op) && t.ops.includes(twin.op)) {
      twin.target = { ...s.target }; adjustDefaults(t, twin);
    }
    drawEditor(true); updateSummary();
  } }, h('option', { value: '' }, 'Choose a device or setting…'),
  groups.map(g => h('optgroup', { label: g }, catalog.targets.filter(t => t.group === g).map(t => h('option', { value: t.key, selected: !!entry && entry.key === t.key }, t.label)))));
  const OP_LABELS = { set: 'Set to', on: 'Turn on', off: 'Turn off', lower: 'Lower by', raise: 'Raise by', keep_under: 'Keep a reading under' };
  const opSel = entry ? h('select', { 'aria-label': 'Action', onchange: e => {
    s.op = e.target.value;
    if (ADJUST.includes(s.op)) adjustDefaults(entry, s);
    if (s.op === 'keep_under') keepDefaults(entry, s);
    drawEditor(true); updateSummary();
  } },
    entry.ops.map(o => h('option', { value: o, selected: s.op === o }, OP_LABELS[o] || o))) : null;
  const row = h('div', { class: 'au-line' }, h('span', { class: 'au-idx' }, String(i + 1)), h('div', { class: 'au-c' }, sel), h('div', { class: 'au-c' }, opSel), h('div', { class: 'au-c' }, valueInput(entry, s)), lineButtons(list, i, 'action'));
  if (entry && s.op === 'keep_under') return h('div', { class: 'au-cond' }, row, keepUnderInputs(entry, s));
  return entry && ADJUST.includes(s.op) ? h('div', { class: 'au-cond' }, row, adjustInputs(entry, s), onlyLine(s)) : row;
}

/** "True for" is kept in seconds; shown in minutes when it is a whole number of them. */
function forShown() { const sec = Number(draft.for_s) || 0; return sec >= 60 && sec % 60 === 0 ? { n: sec / 60, unit: 'minutes' } : { n: sec, unit: 'seconds' }; }
function setFor(n, unit) { const x = Number(n); draft.for_s = Number.isFinite(x) && x >= 0 ? Math.round(x * (unit === 'minutes' ? 60 : 1)) : 0; }

function drawEditor(keepFocus) {
  const f = $('au-form');
  const stepBlock = (key, n, title, help, addLabel) => h('section', { class: 'au-step' },
    h('h3', {}, h('span', { class: 'au-n' }, n), title, key === 'else' ? h('span', { class: 'au-opt' }, 'optional') : null), h('p', { class: 'st-help' }, help),
    draft[key].map((s, i) => stepRow(draft[key], s, i)),
    h('button', { type: 'button', class: 'st-btn au-add', onclick: () => { draft[key].push(blankStep()); drawEditor(true); } }, addLabel));
  const choice = (value, label) => h('button', { type: 'button', 'aria-pressed': String(draft.join === value), onclick: () => { draft.join = value; drawEditor(true); updateSummary(); } }, label);
  f.replaceChildren(
    h('datalist', { id: 'au-metrics' }, catalog.metrics.map(m => h('option', { value: m.name }))),
    field('Name', h('input', { value: draft.name, maxlength: 80, required: true, onchange: touch(e => { draft.name = e.target.value; }) })),
    h('p', { class: 'au-says', id: 'au-says', hidden: true }),
    h('section', { class: 'au-step' },
      h('h3', {}, h('span', { class: 'au-n' }, '1'), 'When'),
      h('p', { class: 'st-help au-checked' }, 'Checked about every 15 seconds. ', h('span', { class: 'au-choice', role: 'group', 'aria-label': 'How the conditions combine' }, choice('all', 'All of these'), choice('any', 'Any of these'))),
      draft.when.map((c, i) => condRow(c, i)),
      h('button', { type: 'button', class: 'st-btn au-add', onclick: () => { draft.when.push(blankCond()); drawEditor(true); } }, '+ Add a condition'),
      h('div', { class: 'au-inline au-first' }, 'Act only once it has been true for', h('input', { class: 'au-num', type: 'number', min: 0, step: 1, 'aria-label': 'How long the conditions must hold', value: forShown().n, onchange: touch(e => { setFor(e.target.value, $('au-for-unit').value); }) }),
        h('select', { id: 'au-for-unit', 'aria-label': 'Unit', onchange: touch(e => { setFor($('au-for-unit').previousSibling.value, e.target.value); }) }, h('option', { value: 'seconds', selected: forShown().unit === 'seconds' }, 'seconds'), h('option', { value: 'minutes', selected: forShown().unit === 'minutes' }, 'minutes'))),
      h('div', { class: 'au-inline' }, 'Ignore a reading older than', h('input', { class: 'au-num', type: 'number', min: 1, step: 1, value: Math.round(draft.max_age_s / 60), 'aria-label': 'Minutes after which a reading is ignored', onchange: e => { draft.max_age_s = Number(e.target.value) * 60; } }), 'minutes. If a reading is older, nothing happens.'),
      hoursBlock(() => drawEditor(true), updateSummary, 'Outside these hours the conditions count as not met, so the "Otherwise" actions apply, if there are any. A time before the start (22:00 to 06:00) runs through midnight.')),
    stepBlock('then', '2', 'Then', 'Kept like this while the conditions hold. Several actions run in order.', '+ Add another action'),
    stepBlock('else', '3', 'Otherwise', 'Kept like this when the conditions stop holding.', '+ Add an action'),
    h('div', { class: 'au-result', id: 'au-editor-result', hidden: true }),
    h('div', { class: 'au-bar' },
      h('button', { type: 'submit', class: 'st-btn st-btn-primary' }, editingId ? 'Save changes' : 'Save (turned off)'),
      h('button', { type: 'button', class: 'st-btn', onclick: async () => {
        const r = await api('POST', '/dry-run', clean()); if (!r.ok) return say('au-editor-msg', r.data.error, true); say('au-editor-msg', ''); showResult($('au-editor-result'), r.data);
      } }, 'Test now'),
      h('button', { type: 'button', class: 'st-btn', onclick: closeEditor }, 'Cancel'),
      h('span', { class: 'st-help au-bar-msg', id: 'au-editor-msg', role: 'status', 'aria-live': 'polite' }),
      h('span', { class: 'st-help au-bar-hint' }, 'Test reads your devices and sends nothing.')));
  updateSummary();
  if (!keepFocus) $('au-form').querySelector('input')?.focus();
}
function clean() {
  const c = JSON.parse(JSON.stringify(draft));
  c.for_s = c.for_s === '' ? 0 : Number(c.for_s);
  if (!c.window) delete c.window;
  c.when = c.when.map(x => { const y = { ...x, hysteresis: x.hysteresis === '' ? undefined : x.hysteresis }; delete y._more; return y; });
  for (const k of ['then', 'else']) {
    c[k] = c[k].filter(s => s.target).map(s => {
      if (s.op === 'set') return s;
      if (s.op === 'keep_under') {
        const out = { target: s.target, op: s.op, metric: s.metric, max: s.max, low: s.low, high: s.high, negative: !!s.negative };
        for (const k of ['margin', 'step_down', 'step_up', 'every_s']) if (filled(s[k])) out[k] = s[k];   // blank: worked out by the server
        return out;
      }
      if (!ADJUST.includes(s.op)) return { target: s.target, op: s.op };
      const out = { target: s.target, op: s.op, by: s.by, limit: s.limit, every_s: s.every_s };
      if (s.only) out.only = s.only;
      return out;
    });
  }
  return c;
}
$('au-form').addEventListener('submit', async e => {
  e.preventDefault();
  if (!unlocked()) return say('au-editor-msg', 'Unlock first (top of the page).', true);
  const r = editingId ? await api('PUT', `/${editingId}`, clean()) : await api('POST', '', clean());
  if (!r.ok) return say('au-editor-msg', r.data.error || 'Could not save', true);
  say('au-msg', editingId ? 'Saved.' : 'Saved. It is turned off: use "Test", then "Turn on".');
  closeEditor(); load();
});
$('au-new').addEventListener('click', () => openEditor(null));

/**
 * "Only at certain times": the draft's active hours (draft.window), for both kinds of automation. `redraw` draws the
 * editor again (the switch adds or removes the fields), `changed` refreshes the plain-words summary.
 */
function hoursBlock(redraw, changed, help) {
  const w = draft.window;
  const days = w ? h('span', { class: 'au-days' }, DAYS.map((d, i) => {
    const on = !w.days || w.days.includes(i);
    return h('button', { type: 'button', class: 'au-day', 'aria-pressed': String(on), onclick: () => {
      const all = new Set(w.days || [0, 1, 2, 3, 4, 5, 6]); on ? all.delete(i) : all.add(i);
      w.days = all.size === 7 || all.size === 0 ? undefined : [...all].sort(); redraw(); changed();
    } }, d);
  })) : null;
  return h('div', { class: 'au-hours' },
    h('div', { class: 'st-toggle-row' }, h('span', { class: 'toggle-wrap' }, h('label', { class: 'toggle-switch' }, h('input', { type: 'checkbox', id: 'au-hours', checked: !!w, onchange: e => { draft.window = e.target.checked ? { from: '17:00', to: '22:00' } : null; redraw(); changed(); } }), h('span', { class: 'slider' })),
      h('label', { for: 'au-hours' }, 'Only at certain times'))),
    w ? [h('div', { class: 'au-inline' }, 'Between', h('input', { type: 'time', 'aria-label': 'From', value: w.from, onchange: e => { w.from = e.target.value; changed(); } }), 'and', h('input', { type: 'time', 'aria-label': 'To', value: w.to, onchange: e => { w.to = e.target.value; changed(); } })),
      h('div', { class: 'au-sub' }, 'On these days', days),
      h('p', { class: 'st-help' }, help)] : h('p', { class: 'st-help' }, 'Otherwise it works all day, every day.'));
}

// ── Log ──
async function loadLog() {
  const r = await api('GET', '/runs?limit=50');
  const tb = $('au-log').querySelector('tbody');
  const rows = (r.data.runs || []).map(x => h('tr', {}, h('td', {}, new Date(x.ts).toLocaleString()), h('td', {}, x.name || ''), h('td', {}, `${x.target || ''} → ${x.wanted || ''}`), h('td', {}, x.outcome === 'done' ? (x.detail || 'Done') : `${x.outcome}: ${x.detail || ''}`)));
  tb.replaceChildren(...(rows.length ? rows : [h('tr', {}, h('td', { colspan: 4 }, 'Nothing yet.'))]));
}
$('au-log-refresh').addEventListener('click', loadLog);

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
  const c = await api('GET', '/catalog');
  if (c.ok) catalog = c.data;
  await load(); loadLog();
  setInterval(() => { load(); loadLog(); }, REFRESH_MS);
})();
