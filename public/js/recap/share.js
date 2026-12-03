/**
 * The recap's overview as a picture to share, in the dashboard's look: drawn straight onto a 1080×1920 canvas from the
 * same tiles as the overview story, then handed to the phone's share sheet, or downloaded where there is none.
 */
import { overviewTiles } from './stories.js';

const W = 1080, H = 1920;

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

function fit(ctx, text, max) {
  let t = String(text);
  while (t.length > 1 && ctx.measureText(t).width > max) t = t.slice(0, -2) + '…';
  return t;
}

/** The theme's colour for a custom property ('--card-bg'), as the page shows it now. */
function colour(doc, name, fallback) {
  try { const v = getComputedStyle(doc.documentElement).getPropertyValue(name).trim(); return v || fallback; } catch (_) { return fallback; }
}

function loadImage(src) {
  return new Promise(resolve => { const img = new Image(); img.onload = () => resolve(img); img.onerror = () => resolve(null); img.src = src; });
}

/** The overview picture as a PNG Blob: the dashboard's look, in the theme it is shown in. */
export async function overviewImage(recap, site, doc = document) {
  const canvas = doc.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  try { await doc.fonts.load('600 64px Manrope'); await doc.fonts.load('500 32px Manrope'); } catch (_) { /* the system font then */ }
  const font = (w, px) => `${w} ${px}px Manrope, system-ui, sans-serif`;
  const c = {
    bg: colour(doc, '--bg', '#f5f5f0'), card: colour(doc, '--card-bg', '#f5f5f5'), border: colour(doc, '--border', '#d4d2cc'),
    text: colour(doc, '--text', '#111111'), muted: colour(doc, '--text-secondary', '#555555'), accent: colour(doc, '--accent', '#f59e0b'),
  };
  ctx.fillStyle = c.bg; ctx.fillRect(0, 0, W, H);

  // The dashboard's logo and the year, as in its header.
  const logoEl = doc.getElementById('logo-img');
  const logo = await loadImage((logoEl && logoEl.getAttribute('src')) || '/icons/epilykos-mark.svg');
  let x0 = 80;
  if (logo) { const h = 72, w = Math.min(160, h * (logo.naturalWidth || 1) / (logo.naturalHeight || 1)); ctx.drawImage(logo, 80, 120, w, h); x0 = 80 + w + 24; }
  ctx.textAlign = 'left'; ctx.fillStyle = c.text; ctx.font = font(600, 64);
  ctx.fillText(`${recap.year} at a glance`, x0, 178);
  if (site) { ctx.font = font(500, 36); ctx.fillStyle = c.muted; ctx.fillText(fit(ctx, site, W - 160), 80, 270); }

  const tiles = overviewTiles(recap);
  const gap = 28, tw = (W - 80 * 2 - gap) / 2, th = 380, top = 320;
  tiles.forEach((t, i) => {
    const x = 80 + (i % 2) * (tw + gap), y = top + Math.floor(i / 2) * (th + gap);
    const role = colour(doc, t.color, c.accent);
    ctx.save(); roundRect(ctx, x, y, tw, th, 28); ctx.clip();
    ctx.fillStyle = c.card; ctx.fillRect(x, y, tw, th);
    ctx.fillStyle = role; ctx.fillRect(x, y + th - 6, tw, 6);
    ctx.restore();
    roundRect(ctx, x, y, tw, th, 28); ctx.strokeStyle = c.border; ctx.lineWidth = 2; ctx.stroke();
    ctx.fillStyle = role; ctx.beginPath(); ctx.arc(x + 50, y + 66, 10, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = c.muted; ctx.font = font(600, 32); ctx.fillText(fit(ctx, t.label, tw - 110), x + 74, y + 77);
    ctx.fillStyle = c.text; ctx.font = font(600, 92);
    const v = fit(ctx, t.value, tw - 80); ctx.fillText(v, x + 40, y + 225);
    const vw = ctx.measureText(v).width;
    ctx.fillStyle = c.muted; ctx.font = font(500, 40); ctx.fillText(t.unit, Math.min(x + 40 + vw + 12, x + tw - 40 - ctx.measureText(t.unit).width), y + 225);
    ctx.font = font(500, 30); ctx.fillText(fit(ctx, t.sub, tw - 80), x + 40, y + 295);
  });

  ctx.textAlign = 'center'; ctx.fillStyle = c.muted; ctx.font = font(500, 30);
  ctx.fillText('Epilykos', W / 2, H - 90);
  return new Promise((resolve, reject) => canvas.toBlob(b => (b ? resolve(b) : reject(new Error('No image'))), 'image/png'));
}

/**
 * Shares the overview picture: the share sheet where the browser can share files, else a download.
 * Returns 'shared', 'downloaded' or 'cancelled'.
 */
export async function shareOverview(recap, site, { nav = navigator, doc = document, url = URL } = {}) {
  const blob = await overviewImage(recap, site, doc);
  const name = `epilykos-${recap.year}.png`;
  const file = typeof File === 'function' ? new File([blob], name, { type: 'image/png' }) : null;
  if (file && nav.canShare && nav.canShare({ files: [file] })) {
    try { await nav.share({ files: [file], title: `My ${recap.year} in energy` }); return 'shared'; } catch (e) { if (e && e.name === 'AbortError') return 'cancelled'; }
  }
  const href = url.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = href; a.download = name;
  doc.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => url.revokeObjectURL(href), 10000);
  return 'downloaded';
}
