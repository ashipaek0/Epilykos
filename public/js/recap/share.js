/**
 * The recap's overview as a picture to share: drawn straight onto a 1080×1920 canvas from the same tiles as the
 * overview story, then handed to the phone's share sheet, or downloaded where there is none.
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

/** The overview picture as a PNG Blob. */
export async function overviewImage(recap, site, doc = document) {
  const canvas = doc.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  try { await doc.fonts.load('700 64px Manrope'); await doc.fonts.load('500 32px Manrope'); } catch (_) { /* the system font then */ }
  const font = (w, px) => `${w} ${px}px Manrope, system-ui, sans-serif`;
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, '#1d2a3a'); g.addColorStop(1, '#2b2320');
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);

  ctx.textAlign = 'center'; ctx.fillStyle = '#f4f1ec';
  ctx.font = font(700, 64); ctx.fillText(`Your ${recap.year} on Epilykos`, W / 2, 210);
  if (site) { ctx.font = font(500, 36); ctx.fillStyle = '#b9b2a8'; ctx.fillText(fit(ctx, site, W - 160), W / 2, 270); }

  const tiles = overviewTiles(recap);
  const gap = 32, tw = (W - 80 * 2 - gap) / 2, th = 400, top = 340;
  tiles.forEach((t, i) => {
    const x = 80 + (i % 2) * (tw + gap), y = top + Math.floor(i / 2) * (th + gap);
    roundRect(ctx, x, y, tw, th, 36); ctx.fillStyle = 'rgba(255,255,255,0.07)'; ctx.fill();
    ctx.textAlign = 'left';
    ctx.fillStyle = '#b9b2a8'; ctx.font = font(600, 34); ctx.fillText(fit(ctx, t.label, tw - 80), x + 40, y + 76);
    ctx.fillStyle = '#f4f1ec'; ctx.font = font(700, 96);
    const v = fit(ctx, t.value, tw - 80); ctx.fillText(v, x + 40, y + 250);
    const vw = ctx.measureText(v).width;
    ctx.font = font(600, 44); ctx.fillText(t.unit, Math.min(x + 40 + vw + 14, x + tw - 40 - ctx.measureText(t.unit).width), y + 250);
    ctx.fillStyle = '#b9b2a8'; ctx.font = font(500, 32); ctx.fillText(fit(ctx, t.sub, tw - 80), x + 40, y + 320);
  });

  ctx.textAlign = 'center'; ctx.fillStyle = '#8f877d'; ctx.font = font(500, 30);
  ctx.fillText('Epilykos · your energy, counted at home', W / 2, H - 90);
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
