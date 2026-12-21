/**
 * Whether a colour on a card is easy to see, for the layout editor: the same rules the server uses to check cards
 * from agents (modules/cardLooks.js), judged against what is behind the card in light and dark mode. The numbers and
 * rules are kept in step with that module; test/card-looks.test.js checks that they agree.
 *
 * @module colourContrast
 */

export const CARD = { light: '#f5f5f5', dark: '#111111' };   // --surface-raised, light and dark (style.css)
export const PAGE = { light: '#f8fafc', dark: '#0f172a' };   // the dashboard background when none is set (appearance.js)
export const MIN_GRAPHIC = 3, MIN_TEXT = 4.5;                 // WCAG: graphics and large text, body text
// Colours that stand out on light and dark cards (the palette in modules/cardLooks.js).
export const PALETTE = { solar: '#be7a08', battery: '#769250', grid: '#c94a3e', home: '#8a837e', generator: '#0c92ce', success: '#1b9d4b', warning: '#cf7106', danger: '#db6644', neutral: '#778aa5' };

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** '#rrggbb' for a #rgb or #rrggbb colour, else null. */
export function hexOf(value) {
  const v = String(value || '').trim();
  if (!HEX.test(v)) return null;
  return v.length === 4 ? '#' + v.slice(1).split('').map(c => c + c).join('').toLowerCase() : v.toLowerCase();
}

function luminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  const ch = [n >> 16 & 255, n >> 8 & 255, n & 255].map(c => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

/** WCAG contrast of two #rrggbb colours, to two decimals. */
export function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return Math.round(((x + 0.05) / (y + 0.05)) * 100) / 100;
}

/**
 * What is behind a card: { light, dark, on } for its own background or the dashboard's (when it is transparent), or
 * { picture: true } for a transparent or glass card over the dashboard's picture, which can't be judged.
 * `card` is { transparent, glass } as set on the card; `look` is the dashboard's appearance.
 */
export function backdropOf(card, look) {
  const c = card || {}, l = look || {};
  const transparent = c.transparent === true || l.transparentBlocks === true;
  const glass = c.glass === 'on' || ((c.glass === undefined || c.glass === '') && l.glassCards === true);
  if ((transparent || glass) && l.bgImage) return { picture: true };
  if (transparent) return { light: l.bgLight || PAGE.light, dark: l.bgDark || PAGE.dark, on: 'dashboard background', transparent: true };
  return { light: CARD.light, dark: CARD.dark, on: 'card' };
}

/**
 * A short note when `value` is hard to see, else ''. `role` is 'graphic' (chart lines, rings, bars), 'text' or
 * 'background'; `own` is { bgColor, fontColor } set on the card.
 */
export function colourNote(value, role, backdrop, own = {}) {
  const hex = hexOf(value);
  if (!hex || !backdrop) return '';
  if (backdrop.picture) return '';   // the picture is the same in both modes: only a look tells
  const ownBg = !backdrop.transparent && hexOf(own.bgColor);
  const modes = ['light', 'dark'];
  if (role === 'background') {
    if (backdrop.transparent) return '';
    const text = hexOf(own.fontColor);
    if (!text) return 'The text changes colour in dark mode but this background doesn\'t: set a text colour with it.';
    const r = contrast(text, hex);
    return r < MIN_TEXT ? `The text colour is hard to read on this background (${r}:1).` : '';
  }
  const behind = ownBg ? { light: ownBg, dark: ownBg } : backdrop;
  const min = role === 'text' ? MIN_TEXT : MIN_GRAPHIC;
  const low = modes.filter(m => contrast(hex, behind[m]) < min);
  if (!low.length) return '';
  if (ownBg) return `Hard to ${role === 'text' ? 'read' : 'see'} on this card's background (${contrast(hex, ownBg)}:1).`;
  const where = low.map(m => `${m} mode`).join(' and ');
  return `Hard to ${role === 'text' ? 'read' : 'see'} in ${where} (${Math.min(...low.map(m => contrast(hex, behind[m])))}:1)` +
    (role === 'text' ? ': leave it empty to follow the theme.' : ': these stand out in both modes.');
}
