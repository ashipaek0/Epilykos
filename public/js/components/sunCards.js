/**
 * Two cards about the sun over the site, both worked out in the browser (sunMath.js) from the place and panels saved in
 * Settings > Forecast (/api/sun):
 *
 *   sun-tracker   a house with the sun on its path across the sky, its height and direction, and what the panels could
 *                 make under a clear sky. Sliders pick another time and day, and the day or the year can be played
 *   sky-map       the sky laid flat with the sun where it is now, sunrise and sunset, and how squarely the sun meets
 *                 each array. Always live
 *
 * Signed-in users only, unless the owner shares them with the switch at the foot of either card (one switch for both).
 * A live card is redrawn once a minute; nothing moves on its own unless Play was pressed.
 *
 * Block config: { title }
 *
 * @module components/sunCards
 */
import { el, fmt, addLink } from './equipmentCard.js';
import { localNow, zoneOffset, sunAt, sunDay, clearSkyKw, directShare, compass, dayNumber, daysIn, DAY } from './sunMath.js';
import { sceneMarkup, skyMarkup, planHouse, defaultView, SCENE_BOX } from './sunScene.js';

const DRAW_MS = 60 * 1000, LOAD_MS = 10 * 60 * 1000, FRAME_MS = 50;
const KINDS = { 'sun-tracker': { title: 'Sun tracker', cls: 'sun-tracker-card' }, 'sky-map': { title: 'Sky map', cls: 'sky-map-card' } };
let ids = 0;

export function sunOptions(kind, config = {}) {
  return { title: config.title === undefined ? KINDS[kind].title : String(config.title == null ? '' : config.title).trim().slice(0, 60) };
}

const clock = m => (m === null || m === undefined ? '–' : new Date(Date.UTC(2027, 0, 1, 0, m % DAY)).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }));
const dateText = (year, day) => new Date(Date.UTC(year, 0, day)).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
const hours = m => `${Math.floor(m / 60)} h ${m % 60} min`;
const svg = (cls, box, label) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('class', cls); s.setAttribute('viewBox', box); s.setAttribute('role', 'img'); s.setAttribute('aria-label', label);
  return s;
};

/** A row of figures divided by hairlines; returns a function that fills them: set(i, value, unit, note). */
function figures(labels) {
  const row = el('div', 'eq-figs'), cells = labels.map(label => {
    const f = el('div', 'eq-fig'), k = el('div', 'eq-fk', label), v = el('div', 'eq-fv'), n = el('div', 'sun-note');
    f.append(k, v, n); row.appendChild(f);
    return { v, n };
  });
  return { row, set(i, value, unit, note) { cells[i].v.replaceChildren(el('span', null, value), ...(unit ? [el('u', null, ` ${unit}`)] : [])); cells[i].n.textContent = note || ''; } };
}

/** The sun's figures for a site at a moment; days are kept, as playing the year asks for each of them. */
function almanac(data) {
  const site = { ...data.place, timeZone: data.timeZone }, kept = new Map();
  const day = (year, n) => {
    const key = `${year}-${n}`;
    if (!kept.has(key)) { if (kept.size > 400) kept.clear(); kept.set(key, sunDay(site, year, n)); }
    return kept.get(key);
  };
  return {
    day,
    sun: t => ({ minute: t.minute, ...sunAt(site.lat, site.lon, zoneOffset(site.timeZone, t.year, t.day), t.day, t.minute, t.year) }),
    now: () => localNow(data.timeZone),
    june: year => day(year, dayNumber(year, 6, 21)), december: year => day(year, dayNumber(year, 12, 21)),
  };
}

function header(o) {
  const head = el('div', 'eq-hero'), text = el('div'), title = el('div', 'eq-name sun-when'), side = el('div', 'sun-side');
  if (o.title) text.appendChild(el('div', 'eq-eye', o.title));
  text.appendChild(title); head.append(text, side);
  return { head, title, side };
}
const livePill = () => { const s = el('span', 'sun-live'); s.append(el('i'), document.createTextNode('Live')); return s; };

function footer(card, data, words) {
  const foot = el('div', 'eq-foot');
  foot.appendChild(el('span', null, data.place.rounded ? `${words} Location rounded.` : words));
  if (data.authed) {
    const b = addLink(`Sun cards visible to visitors: ${data.shared ? 'on' : 'off'}`, async () => {
      b.disabled = true;
      try {
        const r = await fetch('/api/sun/share', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: JSON.stringify({ public: !data.shared }) });
        if (r.ok) { shared = null; document.querySelectorAll('.sun-card').forEach(c => load(c)); }
      } catch (_) { /* the switch keeps showing what is saved */ } finally { b.disabled = false; }
    });
    foot.appendChild(b);
  }
  return foot;
}

// ── Sun tracker ──

function drawTracker(card, o, data) {
  const sky = almanac(data), plan = planHouse(data.arrays, data.place.lat), id = card.dataset.sunId;
  // What was picked and how the picture was turned outlive a refresh of the settings.
  const st = card._sun || (card._sun = { live: true, view: null, at: null });
  let frame = 0;
  const { head, title, side } = header(o);
  const pic = svg('sun-scene', SCENE_BOX, 'A house with solar panels and the sun on its path across the sky. Left and right arrow keys turn it.');
  pic.setAttribute('tabindex', '0');
  const legend = el('div', 'sun-legend'), key = (cls, text) => { const s = el('span'); s.append(el('i', cls), document.createTextNode(text)); return s; };
  const figs = figures(['Height', 'Direction', data.arrays.length ? 'Panels could make' : 'Daylight']);
  const slider = (label, lo, hi, step) => {
    const row = el('label', 'sun-slider'), input = el('input'), out = el('output');
    input.type = 'range'; input.min = lo; input.max = hi; input.step = step; input.setAttribute('aria-label', label);
    row.append(el('span', null, label), input, out);
    return { row, input, show(v, text) { input.value = v; out.textContent = text; input.setAttribute('aria-valuetext', text); input.style.setProperty('--fill', `${(v - lo) / (input.max - lo) * 100}%`); } };
  };
  const time = slider('Time', 0, DAY - 5, 5), date = slider('Day', 1, 365, 1);

  const draw = () => {
    if (st.live) st.at = sky.now();
    const t = st.at, s = sky.sun(t), d = sky.day(t.year, t.day), june = dayNumber(t.year, 6, 21), december = dayNumber(t.year, 12, 21);
    if (st.view === null) st.view = defaultView(plan, data.place.lat);
    title.textContent = `${dateText(t.year, t.day)}, ${clock(t.minute)}`;
    if (side.dataset.live !== String(st.live)) { side.dataset.live = st.live; side.replaceChildren(st.live ? livePill() : addLink('Back to now', () => { stop(); st.live = true; draw(); })); }
    pic.innerHTML = sceneMarkup({ plan, view: st.view, sun: s, day: d, june: t.day === june ? null : sky.june(t.year), december: t.day === december ? null : sky.december(t.year), id });
    legend.replaceChildren(key('sun-key-day', dateText(t.year, t.day)), ...(t.day === june ? [] : [key('sun-key-june', dateText(t.year, june))]), ...(t.day === december ? [] : [key('sun-key-december', dateText(t.year, december))]));
    const next = d.rise === null ? (d.length ? 'up all day' : 'down all day') : `rises ${clock(d.rise)}`;
    if (s.alt > 0) figs.set(0, `${fmt(s.alt, 0)}°`, '', 'above the horizon'); else figs.set(0, 'Down', '', next);
    figs.set(1, `${fmt(s.az, 0)}°`, compass(s.az), 'compass bearing');
    if (data.arrays.length) figs.set(2, fmt(clearSkyKw(s, data.arrays, data.lossFactor), 1), 'kW', 'under a clear sky'); else figs.set(2, hours(d.length), '', '');
    date.input.max = daysIn(t.year);
    time.show(t.minute, clock(t.minute)); date.show(t.day, dateText(t.year, t.day));
  };
  card._draw = () => { if (st.live) draw(); };

  const stop = () => { cancelAnimationFrame(frame); frame = 0; playDay.textContent = 'Play the day'; playYear.textContent = 'Play the year'; };
  card._clear = stop;
  const play = (button, step) => {
    const was = frame && button.textContent === 'Stop';
    stop();
    if (was) return;
    button.textContent = 'Stop';
    st.live = false; st.at = { ...st.at };
    let last = 0;
    const go = now => {
      if (!card.isConnected) { frame = 0; return; }
      if (now - last >= FRAME_MS) { last = now; const more = step(); draw(); if (!more) { stop(); return; } }
      frame = requestAnimationFrame(go);
    };
    frame = requestAnimationFrame(go);
  };
  const playDay = addLink('Play the day', () => {
    const d = sky.day(st.at.year, st.at.day), from = d.rise === null ? 0 : d.rise - 20, span = d.rise === null ? DAY - 1 : d.length + 40;
    let n = 0;
    play(playDay, () => { n += 4; st.at.minute = (from + Math.min(n, span) + DAY) % DAY; return n < span; });
  });
  const playYear = addLink('Play the year', () => {
    const count = daysIn(st.at.year);
    let n = 0;
    if (sky.sun(st.at).alt <= 5) st.at = { ...st.at, minute: sky.day(st.at.year, st.at.day).top.minute };   // at night there would be nothing to watch
    play(playYear, () => { n += 2; st.at.day = (st.at.day + 1) % count + 1; return n < count; });
  });
  const pick = change => { stop(); st.live = false; st.at = { ...st.at, ...change }; draw(); };
  time.input.addEventListener('input', () => pick({ minute: Number(time.input.value) }));
  date.input.addEventListener('input', () => pick({ day: Number(date.input.value) }));

  const turn = by => { st.view = (st.view + by + 360) % 360; draw(); };
  let drag = null;
  pic.addEventListener('pointerdown', e => { if (e.button === 0) { drag = e.clientX; try { pic.setPointerCapture(e.pointerId); } catch (_) { /* gone already */ } } });
  pic.addEventListener('pointermove', e => { if (drag === null) return; const by = (drag - e.clientX) * 0.5; drag = e.clientX; if (by) turn(by); });
  for (const end of ['pointerup', 'pointercancel']) pic.addEventListener(end, () => { drag = null; });
  pic.addEventListener('keydown', e => { const by = { ArrowLeft: 10, ArrowRight: -10 }[e.key]; if (by) { e.preventDefault(); turn(by); } });

  const acts = el('div', 'sun-acts');
  acts.append(playDay, playYear);
  card.append(head, pic, legend, figs.row, time.row, date.row, acts, footer(card, data, 'Drag the picture to turn it.'));
  draw();
}

// ── Sky map ──

function drawSkyMap(card, o, data) {
  const sky = almanac(data), id = card.dataset.sunId, { head, title, side } = header(o);
  side.appendChild(livePill());
  const pic = svg('sun-map', '0 0 400 400', 'The sky laid flat: the rim is the horizon and the centre is straight overhead, with the sun where it is now');
  const figs = figures(['Sunrise', 'Highest', 'Sunset']), rows = el('div', 'sun-rows');
  const draw = () => {
    const t = sky.now(), s = sky.sun(t), d = sky.day(t.year, t.day), june = dayNumber(t.year, 6, 21), december = dayNumber(t.year, 12, 21);
    title.textContent = s.alt > 0 ? `${fmt(s.alt, 0)}° high, ${compass(s.az)}` : 'The sun is down';
    pic.innerHTML = skyMarkup({ arrays: data.arrays, sun: s, day: d, june: t.day === june ? null : sky.june(t.year), december: t.day === december ? null : sky.december(t.year), id });
    figs.set(0, clock(d.rise), '', '');
    figs.set(1, clock(d.top.minute), '', d.top.alt > 0 ? `${fmt(d.top.alt, 0)}° high` : 'below the horizon');
    figs.set(2, clock(d.set), '', d.length === DAY ? 'up all day' : d.length ? `${hours(d.length)} of day` : 'down all day');
    rows.replaceChildren(...data.arrays.map(a => {
      const r = el('div', 'eq-row'), share = directShare(s, a), v = el('span', 'eq-v', a.tilt < 1 ? 'Flat' : `${compass(a.azimuth)}, ${fmt(a.tilt, 0)}° tilt`);
      r.append(el('span', 'eq-k', a.name), v, el('span', 'sun-share', s.alt <= 0 ? 'Night' : share <= 0 ? 'Sun is behind it' : `Gets ${Math.round(share * 100)}% of direct sun`));
      return r;
    }));
  };
  card._draw = draw;
  card.append(head, pic, figs.row);
  if (data.arrays.length) card.appendChild(rows);
  card.appendChild(footer(card, data, data.arrays.length ? 'Rim: the horizon. Centre: overhead. Thick bars: where panels face.' : 'Rim: the horizon. Centre: overhead.'));
  draw();
}

// ── Both ──

/** Draw a card from /api/sun's answer. */
export function renderSun(card, data) {
  const o = JSON.parse(card.dataset.sunCfg), same = JSON.stringify(data);
  if (card._shown === same && card._draw) { card._draw(); return; }   // nothing changed: a slider in use is left alone
  card._shown = same;
  if (card._clear) card._clear();
  card._draw = card._clear = null;
  card.replaceChildren();
  const ready = data && data.visible !== false && data.place;
  card.classList.toggle('ep-card-empty', !ready);
  if (!ready) {
    if (o.title) card.appendChild(el('h3', 'ep-card-title', o.title));
    card.appendChild(el('p', null, !data ? 'The sun card could not be loaded.' : data.visible === false ? `Sign in to see the ${KINDS[card.dataset.sunKind].title.toLowerCase()}.`
      : data.authed ? 'Set your location in Settings > Forecast to see the sun here.' : 'No location has been set.'));
    return;
  }
  (card.dataset.sunKind === 'sky-map' ? drawSkyMap : drawTracker)(card, o, data);
}

/** The page supplies the figures itself (the showcase's made-up ones as `state.sun`): drawn from them, nothing requested. */
export function updateSunFromState(state) {
  if (!state || !state.sun) return;
  document.querySelectorAll('.sun-card').forEach(card => {
    if (card._fed) return;
    card._fed = state.sun;
    renderSun(card, state.sun);
  });
}

let shared = null;   // one request for every sun card on the page
function ask() {
  if (!shared || Date.now() - shared.at > LOAD_MS - 1000) {
    shared = { at: Date.now(), data: fetch('/api/sun', { credentials: 'same-origin', cache: 'no-store' }).then(r => (r.ok ? r.json() : null)).catch(() => null) };
  }
  return shared.data;
}
async function load(card) {
  if (card._fed) return;
  const data = await ask();
  if (card._fed) return;
  if (!data) { shared = null; if (card._draw) return; }   // a failed refresh keeps the card that is there
  card._loadedAt = data ? Date.now() : 0;
  renderSun(card, data);
}

function build(kind, block) {
  const card = el('div', `sun-card ${KINDS[kind].cls} ep-card`);
  card.dataset.blockId = block.id || '';
  card.dataset.sunKind = kind;
  card.dataset.sunId = `sun${++ids}`;
  card.dataset.sunCfg = JSON.stringify(sunOptions(kind, block.config || {}));
  card.appendChild(el('p', 'eq-empty', 'Loading…'));
  const timer = setInterval(() => {
    if (!card.isConnected) { clearInterval(timer); if (card._clear) card._clear(); return; }
    if (document.hidden) return;
    if (!card._fed && Date.now() - (card._loadedAt || 0) >= LOAD_MS) load(card); else if (card._draw) card._draw();
  }, DRAW_MS);
  setTimeout(() => load(card), 0);
  return card;
}
export const buildSunTrackerCard = (block = {}) => build('sun-tracker', block);
export const buildSkyMapCard = (block = {}) => build('sky-map', block);
