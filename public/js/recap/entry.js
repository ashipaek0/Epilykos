/**
 * Ways into the annual recap from the dashboard: from 1 December to the end of January, a "2025 recap" link in the
 * header and a banner, for a recap this visitor may see; all year, the address /?recap=2025 (where /recap/2025
 * leads). Nothing shows for a visitor when the recap is not shared.
 */
import { bannerYear, yearFromQuery } from './stories.js';

const siteName = () => (document.getElementById('dashboard-title')?.textContent || '')
  .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '').trim();

const store = {
  get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (_) { /* private mode: the banner comes back next time */ } },
};

async function open(year) {
  try {
    const { openRecap } = await import('./player.js');
    await openRecap(year, { site: siteName() });
  } catch (e) {
    console.warn('[recap]', e.message);
    alert(e.message);
  }
}

function headerLink(year) {
  const right = document.querySelector('.container > header .header-right');
  if (!right || document.getElementById('recap-link')) return;
  const a = document.createElement('a');
  a.id = 'recap-link';
  a.className = 'settings-link recap-link';
  a.href = `/?recap=${year}`;
  a.textContent = `${year} recap`;
  a.addEventListener('click', e => { e.preventDefault(); open(year); });
  right.insertBefore(a, right.firstChild);
}

function banner(year) {
  const key = `recap-banner-dismissed-${year}`;
  if (store.get(key) || document.getElementById('recap-banner')) return;
  const after = document.getElementById('setup-banner');
  const el = document.createElement('div');
  el.id = 'recap-banner';
  el.className = 'recap-banner';
  el.innerHTML = `<span>✨ Your ${year} in energy is ready: the year in a few stories.</span>
    <button type="button" class="recap-banner-btn">See your ${year}</button>
    <button type="button" class="recap-banner-dismiss" aria-label="Dismiss">✕</button>`;
  el.querySelector('.recap-banner-btn').addEventListener('click', () => open(year));
  el.querySelector('.recap-banner-dismiss').addEventListener('click', () => { store.set(key, '1'); el.remove(); });
  if (after && after.parentNode) after.parentNode.insertBefore(el, after.nextSibling);
  else document.querySelector('.container')?.prepend(el);
}

export async function initRecapEntry() {
  let years = [];
  try {
    const res = await fetch('/api/recap/years', { credentials: 'same-origin' });
    if (!res.ok) return;
    years = (await res.json()).years || [];
  } catch (_) { return; }
  if (!years.length) return;
  // The header link and the banner show only in the recap season, 1 December to 31 January; the rest of the year the
  // recaps are in Settings → Annual recap and at /recap/YYYY.
  const promoted = bannerYear(new Date(), years);
  if (promoted) { headerLink(promoted); banner(promoted); }
  const asked = yearFromQuery(location.search);
  if (asked && years.includes(asked)) open(asked);
}
