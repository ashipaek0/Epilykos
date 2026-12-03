/**
 * The annual recap's story player: a full-screen dialog over the dashboard. Tap the right of the screen (or →, or swipe
 * left) for the next story, the left for the one before; hold to pause; Escape, swipe down or ✕ to close. Each story
 * moves on by itself after a few seconds, except with reduced motion, where the stories wait for a tap.
 */
import { buildStories } from './stories.js';
import { renderStory } from './slides.js';
import { mdiSvg } from '../components/buttonIcons.js';

const CLOSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z"/></svg>';
const SHARE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M18,16.08C17.24,16.08 16.56,16.38 16.04,16.85L8.91,12.7C8.96,12.47 9,12.24 9,12C9,11.76 8.96,11.53 8.91,11.3L15.96,7.19C16.5,7.69 17.21,8 18,8A3,3 0 0,0 21,5A3,3 0 0,0 18,2A3,3 0 0,0 15,5C15,5.24 15.04,5.47 15.09,5.7L8.04,9.81C7.5,9.31 6.79,9 6,9A3,3 0 0,0 3,12A3,3 0 0,0 6,15C6.79,15 7.5,14.69 8.04,14.19L15.16,18.34C15.11,18.55 15.08,18.77 15.08,19C15.08,20.61 16.39,21.91 18,21.91C19.61,21.91 20.92,20.61 20.92,19A2.92,2.92 0 0,0 18,16.08Z"/></svg>';
const HOLD_MS = 250;
const SWIPE_PX = 50;

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Counts a number up to what it shows (keeping its decimals, sign and thousands separators). */
function countUp(el, ms = 900) {
  const text = el.dataset.count || el.textContent;
  const m = /^([+-]?)([\d,]+)(\.\d+)?(.*)$/.exec(text);
  if (!m || reducedMotion()) return;
  const sign = m[1], target = Number((m[2] + (m[3] || '')).replace(/,/g, '')), decimals = m[3] ? m[3].length - 1 : 0, rest = m[4];
  const grouped = m[2].includes(',');
  const t0 = performance.now();
  const step = now => {
    if (!el.isConnected) return;
    const p = Math.min(1, (now - t0) / ms), eased = 1 - Math.pow(1 - p, 3);
    const v = (target * eased).toFixed(decimals);
    el.textContent = sign + (grouped ? Number(v).toLocaleString('en-GB', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) : v) + rest;
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** Opens the recap of `year`. `site`: the name shown on the intro and the overview. */
export async function openRecap(year, { site = '' } = {}) {
  const res = await fetch(`/api/recap/${year}`, { credentials: 'same-origin' });
  if (!res.ok) {
    let msg = 'The recap could not be loaded.';
    try { msg = (await res.json()).error || msg; } catch (_) { /* the plain message */ }
    throw new Error(msg);
  }
  const recap = await res.json();
  const stories = buildStories(recap);
  if (!stories.length) throw new Error('There is nothing to show for that year yet.');

  // The dashboard's own logo (it may be a custom one), as in its header.
  const logo = (document.getElementById('logo-img') && document.getElementById('logo-img').getAttribute('src')) || '/icons/epilykos-mark.svg';
  const dlg = document.createElement('dialog');
  dlg.className = 'recap';
  dlg.setAttribute('aria-label', `Your ${year} recap`);
  dlg.innerHTML = `
    <div class="recap-stage">
      <div class="recap-progress">${stories.map(() => '<span><i></i></span>').join('')}</div>
      <div class="recap-top">
        <span class="recap-brand"><img src="${logo.replace(/["<>&]/g, '')}" alt="" width="26" height="26"><span>${year}</span></span>
        <span class="recap-tools">
          <button type="button" class="recap-tool" data-recap="pause" aria-label="Pause">${mdiSvg('pause')}</button>
          <button type="button" class="recap-tool" data-recap="share" aria-label="Share">${SHARE}</button>
          <button type="button" class="recap-tool" data-recap="close" aria-label="Close">${CLOSE}</button>
        </span>
      </div>
      <h2 class="recap-title" aria-live="polite"></h2>
      <div class="recap-slide"></div>
    </div>`;
  document.body.appendChild(dlg);
  const stage = dlg.querySelector('.recap-stage'), slide = dlg.querySelector('.recap-slide'), title = dlg.querySelector('.recap-title');
  const segs = [...dlg.querySelectorAll('.recap-progress i')];
  const pauseBtn = dlg.querySelector('[data-recap="pause"]');

  let index = 0, elapsed = 0, last = 0, paused = false, raf = 0, closed = false;
  const auto = !reducedMotion();

  function show(i) {
    index = Math.max(0, Math.min(stories.length - 1, i));
    elapsed = 0; last = performance.now();
    const s = stories[index];
    stage.dataset.tone = s.tone;
    stage.dataset.story = s.id;
    title.textContent = s.id === 'intro' || s.id === 'thanks' ? '' : s.title;
    slide.innerHTML = renderStory(s, recap, site);
    slide.classList.remove('is-in'); void slide.offsetWidth; slide.classList.add('is-in');
    segs.forEach((seg, k) => { seg.style.width = k < index ? '100%' : '0%'; });
    slide.querySelectorAll('[data-count]').forEach(el => countUp(el));
  }
  function tick(now) {
    if (closed) return;
    if (!paused && auto) {
      elapsed += now - last;
      const d = stories[index].duration;
      if (d > 0) {
        segs[index].style.width = `${Math.min(100, elapsed / d * 100)}%`;
        if (elapsed >= d) { if (index < stories.length - 1) show(index + 1); }
      } else segs[index].style.width = '100%';
    }
    last = now;
    raf = requestAnimationFrame(tick);
  }
  function setPaused(p) {
    paused = p;
    pauseBtn.innerHTML = mdiSvg(p ? 'play' : 'pause');
    pauseBtn.setAttribute('aria-label', p ? 'Play' : 'Pause');
  }
  async function share() {
    const was = paused; setPaused(true);
    try { const { shareOverview } = await import('./share.js'); await shareOverview(recap, site); }
    catch (e) { console.warn('[recap] share failed:', e); }
    finally { setPaused(was); }
  }
  function close() {
    if (closed) return;
    closed = true;
    cancelAnimationFrame(raf);
    document.removeEventListener('visibilitychange', onHidden);
    if (dlg.open) dlg.close();
    dlg.remove();
    if (/[?&]recap=/.test(location.search)) history.replaceState(null, '', location.pathname);
  }
  const onHidden = () => { if (document.visibilityState === 'hidden') setPaused(true); };
  document.addEventListener('visibilitychange', onHidden);

  // Taps, holds and swipes on the story; the buttons do their own thing.
  let down = null, held = false, holdTimer = 0;
  stage.addEventListener('pointerdown', e => {
    if (e.target.closest('button')) return;
    down = { x: e.clientX, y: e.clientY }; held = false;
    holdTimer = setTimeout(() => { held = true; setPaused(true); }, HOLD_MS);
  });
  stage.addEventListener('pointerup', e => {
    clearTimeout(holdTimer);
    if (!down) return;
    const dx = e.clientX - down.x, dy = e.clientY - down.y;
    down = null;
    if (held) { setPaused(false); return; }
    if (dy > 90 && Math.abs(dy) > Math.abs(dx)) return close();
    if (Math.abs(dx) > SWIPE_PX) return show(index + (dx < 0 ? 1 : -1));
    const r = stage.getBoundingClientRect();
    show(index + (e.clientX - r.left < r.width * 0.3 ? -1 : 1));
  });
  stage.addEventListener('pointercancel', () => { clearTimeout(holdTimer); down = null; if (held) setPaused(false); });
  dlg.addEventListener('click', e => {
    const b = e.target.closest('[data-recap]');
    if (!b) return;
    const what = b.dataset.recap;
    if (what === 'close') close();
    else if (what === 'pause') setPaused(!paused);
    else if (what === 'share') share();
    else if (what === 'again') show(0);
  });
  dlg.addEventListener('keydown', e => {
    if (e.key === 'ArrowRight') { e.preventDefault(); show(index + 1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); show(index - 1); }
    else if (e.key === ' ') { e.preventDefault(); setPaused(!paused); }
  });
  dlg.addEventListener('cancel', e => { e.preventDefault(); close(); });

  dlg.showModal();
  show(0);
  raf = requestAnimationFrame(t => { last = t; tick(t); });
  return { close, show: i => show(i), get index() { return index; }, stories };
}
