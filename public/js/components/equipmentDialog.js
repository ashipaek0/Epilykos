/**
 * The Equipment card's "Edit details" dialog, opened from the card by a signed-in user: the make, model, install and
 * warranty dates of the inverter, the brand, panel watts and count of each array, the battery, and whether visitors may
 * see the card. Nothing is sent until Save. What the devices report (firmware, ratings, serials) is not edited here:
 * it comes from the equipment. The look is the prepaid meter's dialog (public/prepaid-dialog.css).
 *
 * @module components/equipmentDialog
 */
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

function ensureStyles() {
  if (document.querySelector('link[data-prepaid-dialog]')) return;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = '/prepaid-dialog.css';
  link.dataset.prepaidDialog = '1';
  document.head.appendChild(link);
}

let uidN = 0;
function field(label, value, { unit, type = 'text', maxLength, placeholder, options } = {}) {
  const id = `eq-f-${++uidN}`;
  const wrap = el('label', 'pm-field');
  wrap.htmlFor = id;
  wrap.appendChild(el('span', 'pm-field-label', label));
  let input;
  if (options) {
    input = el('select', 'eq-select');
    options.forEach(([v, t]) => { const o = el('option', null, t); o.value = v; input.appendChild(o); });
    input.value = value || '';
    wrap.appendChild(input);
  } else {
    const row = el('span', 'pm-input');
    input = el('input');
    input.type = type === 'date' ? 'date' : 'text';
    if (type === 'number') input.inputMode = 'decimal';
    if (maxLength) input.maxLength = maxLength;
    if (placeholder) input.placeholder = placeholder;
    input.autocomplete = 'off';
    input.value = value === null || value === undefined ? '' : String(value);
    row.appendChild(input);
    if (unit) row.appendChild(el('em', '', unit));
    wrap.appendChild(row);
  }
  input.id = id;
  return { wrap, input, type };
}

const number = v => {
  const s = String(v).trim().replace(',', '.');
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
};

/** The settings the form holds, as /api/equipment/settings takes them. Throws a sentence for a bad number. */
export function readForm(groups) {
  const out = {};
  for (const [name, fields] of Object.entries(groups)) {
    const read = f => {
      const v = f.input.value;
      if (f.type === 'number') {
        const n = number(v);
        if (Number.isNaN(n)) throw new Error(`"${v}" is not a number.`);
        return n;
      }
      return v.trim() === '' ? (f.type === 'date' ? null : '') : v.trim();
    };
    if (Array.isArray(fields)) out[name] = fields.map(group => Object.fromEntries(Object.entries(group).map(([k, f]) => [k, read(f)])));
    else out[name] = Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, read(f)]));
  }
  return out;
}

/** Open the dialog with `data` (the card's answer, which carries the settings); `done()` runs after a save. */
export async function openEquipmentDialog(data, done) {
  ensureStyles();
  let settings;
  try {
    const r = await fetch('/api/equipment/settings', { credentials: 'same-origin', cache: 'no-store' });
    if (!r.ok) throw new Error(String(r.status));
    settings = await r.json();
  } catch (_) { alert('The details could not be loaded. Sign in again and retry.'); return; }

  const previous = document.activeElement;
  const backdrop = el('div', 'pm-backdrop');
  const dialog = el('form', 'pm-dialog eq-dialog');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'eq-dialog-title');
  dialog.noValidate = true;
  const heading = el('h3', 'pm-dialog-title', 'Equipment details');
  heading.id = 'eq-dialog-title';
  dialog.appendChild(heading);
  dialog.appendChild(el('p', 'pm-lead', 'Only what you type here. The firmware, ratings and serial numbers come from the equipment itself, when it reports them.'));

  const section = (title, fields) => {
    const s = el('fieldset', 'eq-set');
    s.appendChild(el('legend', null, title));
    fields.forEach(f => s.appendChild(f.wrap));
    dialog.appendChild(s);
  };
  const i = settings.inverter, b = settings.battery;
  const inv = {
    make: field('Make', i.make, { maxLength: 60 }), model: field('Model', i.model, { maxLength: 80 }),
    installed: field('Installed on', i.installed, { type: 'date' }), warrantyEnd: field('Warranty ends', i.warrantyEnd, { type: 'date' }),
    notes: field('Notes', i.notes, { maxLength: 300 }),
  };
  section('Inverter', Object.values(inv));
  const arrays = (data.panels && data.panels.arrays) || [];
  const panels = arrays.map((a, n) => {
    const t = settings.panels[n] || {};
    return { brand: field(`${a.name}: brand`, t.brand, { maxLength: 60 }), wp: field(`${a.name}: watts per panel`, t.wp, { type: 'number', unit: 'Wp' }), count: field(`${a.name}: number of panels`, t.count, { type: 'number' }) };
  });
  if (panels.length) panels.forEach((g, n) => section(arrays.length > 1 ? `Panels: ${arrays[n].name}` : 'Panels', Object.values(g)));
  else dialog.appendChild(el('p', 'pm-lead', 'No panels yet. Add them under Settings, Forecast and weather, and their details can be entered here.'));
  const bat = {
    make: field('Make', b.make, { maxLength: 60 }), model: field('Model', b.model, { maxLength: 80 }),
    chemistry: field('Type', b.chemistry, { options: [['', 'Not set'], ['lithium', 'Lithium (LiFePO₄, NMC)'], ['lead-acid', 'Lead-acid (AGM, gel, flooded)']] }),
    ah: field('Capacity', b.ah, { type: 'number', unit: 'Ah' }), voltage: field('Nominal voltage', b.voltage, { type: 'number', unit: 'V' }),
    usableKwh: field('Usable energy', b.usableKwh, { type: 'number', unit: 'kWh', placeholder: 'Blank: from Prices and savings' }),
    ratedCycles: field('Rated cycles', b.ratedCycles, { type: 'number' }),
    installed: field('Installed on', b.installed, { type: 'date' }), warrantyEnd: field('Warranty ends', b.warrantyEnd, { type: 'date' }),
  };
  section('Battery', Object.values(bat));

  const share = el('label', 'pm-learn');
  const cb = el('input'); cb.type = 'checkbox'; cb.checked = settings.public === true;
  share.append(cb, el('span', null, 'Visitors can see this card. They never get serial numbers, dates, notes or the checks.'));
  dialog.appendChild(share);

  const errorEl = el('div', 'pm-error'); errorEl.setAttribute('role', 'alert'); errorEl.hidden = true;
  dialog.appendChild(errorEl);
  const buttons = el('div', 'pm-buttons');
  const ok = el('button', 'pm-btn pm-primary', 'Save'); ok.type = 'submit';
  const cancel = el('button', 'pm-btn', 'Cancel'); cancel.type = 'button';
  buttons.append(ok, cancel);
  dialog.appendChild(buttons);
  backdrop.appendChild(dialog);
  document.body.appendChild(backdrop);

  const close = () => { document.removeEventListener('keydown', onKey, true); backdrop.remove(); if (previous && previous.focus) previous.focus(); };
  const onKey = ev => { if (ev.key === 'Escape') { ev.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  backdrop.addEventListener('mousedown', ev => { if (ev.target === backdrop) close(); });
  cancel.addEventListener('click', close);
  dialog.addEventListener('submit', async ev => {
    ev.preventDefault();
    errorEl.hidden = true; ok.disabled = true;
    try {
      const body = readForm({ inverter: inv, battery: bat, panels });
      body.public = cb.checked;
      const r = await fetch('/api/equipment/settings', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: JSON.stringify(body),
      });
      if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || `The server said ${r.status}.`); }
      close();
      if (done) done();
    } catch (e) { errorEl.textContent = e.message; errorEl.hidden = false; ok.disabled = false; }
  });
  const first = dialog.querySelector('input, select');
  if (first) first.focus();
}
