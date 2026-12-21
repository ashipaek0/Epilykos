'use strict';
/**
 * How dashboard cards look, for agents: the colour palette, and checks that a card stays readable in light and dark
 * mode (modules/cardCatalog.js uses them).
 *
 * Why a palette of fixed colours. Cards don't take the theme's colour variables (charts draw on a canvas, and the
 * configurable gauge refuses var()), so a colour saved on a card stays the same in both modes, while the card
 * behind it changes from light (#f5f5f5) to dark (#111111). Each palette colour is the theme's own colour moved to a
 * brightness that stands out on both (at least 3:1, the usual bar for graphics), so solar is a deeper amber than the
 * theme's, which is too pale on a light card. Leaving a colour empty is still best: the card then follows the theme.
 *
 * Text is different. No single text colour is readable (4.5:1) on both a light and a dark card, so an agent should
 * leave text colour alone; a text colour is checked only against a card background set with it, and the pair then
 * looks the same in both modes.
 *
 * @module modules/cardLooks
 */

const CARD = { light: '#f5f5f5', dark: '#111111' };   // --surface-raised in public/style.css, light and dark
const PAGE = { light: '#f8fafc', dark: '#0f172a' };   // the dashboard background when Settings → Appearance sets none (public/js/appearance.js)
const MIN_GRAPHIC = 3, MIN_TEXT = 4.5;

/** Colours an agent can name instead of giving a hex value ("color": "solar"). Each checked against both cards. */
const PALETTE = {
  solar:     { hex: '#be7a08', use: 'Solar production (the theme\'s amber, deep enough for a light card)' },
  battery:   { hex: '#769250', use: 'Battery' },
  grid:      { hex: '#c94a3e', use: 'Grid import' },
  home:      { hex: '#8a837e', use: 'Home consumption' },
  export:    { hex: '#be7a08', use: 'Export to the grid' },
  generator: { hex: '#0c92ce', use: 'Generator' },
  success:   { hex: '#1b9d4b', use: 'Good / on / charging' },
  warning:   { hex: '#cf7106', use: 'Attention' },
  danger:    { hex: '#db6644', use: 'Fault / low / off-grid' },
  info:      { hex: '#0c92ce', use: 'Neutral information' },
  neutral:   { hex: '#778aa5', use: 'Secondary series, backgrounds of bars' },
};

// ── Colours ───────────────────────────────────────────────────────────────────

const NAMED = { black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', blue: '#0000ff', orange: '#ffa500', yellow: '#ffff00', gray: '#808080', grey: '#808080', transparent: null };

/** A colour as { hex } (#rrggbb; alpha dropped), { name } for a palette colour, or { error }. Empty: null. */
function parseColor(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return { error: 'must be text: a palette name or a colour like #be7a08' };
  const v = value.trim().toLowerCase();
  if (PALETTE[v]) return { name: v, hex: PALETTE[v].hex };
  let m = /^#([0-9a-f]{3,4})$/.exec(v);
  if (m) return { hex: '#' + m[1].slice(0, 3).split('').map(c => c + c).join('') };
  m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/.exec(v);
  if (m) return { hex: '#' + m[1] };
  m = /^rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*(?:[,/]\s*(?:\d*\.?\d+%?)\s*)?\)$/.exec(v);
  if (m && [m[1], m[2], m[3]].every(n => Number(n) <= 255)) return { hex: '#' + [m[1], m[2], m[3]].map(n => Number(n).toString(16).padStart(2, '0')).join('') };
  if (Object.prototype.hasOwnProperty.call(NAMED, v)) return NAMED[v] ? { hex: NAMED[v] } : { transparent: true };
  return { error: 'must be a palette name, a colour like #be7a08, or rgb(…); not a CSS variable or expression' };
}

function luminance(hex) {
  const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(x => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
/** WCAG contrast ratio of two #rrggbb colours (1 to 21). */
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}

/** The palette with each colour's contrast on a light and a dark card. */
function palette() {
  return Object.entries(PALETTE).map(([name, p]) => ({ name, hex: p.hex, use: p.use, contrast: { light: contrast(p.hex, CARD.light), dark: contrast(p.hex, CARD.dark) } }));
}

// ── Look options every card has (the editor's Style tab) ─────────────────────

const FONT_SIZES = ['', '80%', '90%', '115%', '130%', '150%', '175%'];
const LOOK = {
  transparent: { type: 'boolean', description: 'No card background (it shows the dashboard behind it)' },
  bgColor: { type: 'string', 'x-color': 'background', maxLength: 40, description: 'Card background. Stays the same in dark mode: set fontColor with it, or leave both empty to follow the theme' },
  fontColor: { type: 'string', 'x-color': 'text', maxLength: 40, description: 'Text colour. Leave empty: no text colour reads well on both light and dark cards' },
  fontSize: { enum: FONT_SIZES, description: 'Text size: empty for the default, or 80% to 175%' },
  glass: { enum: ['', 'on', 'off'], description: 'Frosted glass: empty follows the dashboard' },
  glassBlur: { type: 'integer', minimum: 0, maximum: 40, description: 'Glass blur in px (empty follows the dashboard)' },
  glassFrost: { type: 'integer', minimum: 20, maximum: 200, description: 'Glass frost in % (empty follows the dashboard)' },
};
const LOOK_KEYS = Object.keys(LOOK);

/** A dashboard's own look (modules/dashboardAppearance.js keeps the same rules on save). */
const DASHBOARD_LOOK = {
  bgLight: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$', description: 'Dashboard background in light mode (#rrggbb)' },
  bgDark: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$', description: 'Dashboard background in dark mode (#rrggbb)' },
  transparentBlocks: { type: 'boolean' }, squareCorners: { type: 'boolean' }, glassCards: { type: 'boolean' },
  glassBlur: { type: 'integer', minimum: 0, maximum: 40 }, glassFrost: { type: 'integer', minimum: 20, maximum: 200 },
};

// ── Checking ──────────────────────────────────────────────────────────────────

/**
 * What is behind a card's colours: its own background in light and dark mode, the dashboard's background when the
 * card is transparent, or the dashboard's picture (`look` is the dashboard's appearance with Settings → Appearance
 * under it). A see-through card (transparent, or glass) over a picture can't be judged: the picture is the same in
 * both modes, so a fixed colour chosen for it is right, and only a look at the preview tells.
 */
function backdropOf(block, look) {
  const b = block || {}, cfg = (b.config && typeof b.config === 'object') ? b.config : {};
  const own = k => (b[k] !== undefined && b[k] !== '' ? b[k] : cfg[k]);
  const l = look || {};
  const transparent = own('transparent') === true || l.transparentBlocks === true;
  const glass = own('glass') === 'on' || ((own('glass') === undefined || own('glass') === '') && l.glassCards === true);
  if ((transparent || glass) && l.bgImage) return { picture: true };
  if (transparent) return { light: l.bgLight || PAGE.light, dark: l.bgDark || PAGE.dark, on: 'dashboard background', transparent: true };
  return { ...CARD, on: 'card' };
}

/**
 * Checks every colour option of a card: `colours` is [{ path, value, role }] where role is 'graphic', 'text' or
 * 'background' (from the catalog's x-color marks), against `backdrop` (backdropOf; plain cards by default).
 * Pushes to errors (not a colour) and warnings (hard to see).
 */
function checkColours(colours, errors, warnings, backdrop = { ...CARD, on: 'card' }) {
  const byPath = Object.fromEntries(colours.map(c => [c.path, c]));
  const ownBg = !backdrop.transparent && !backdrop.picture && byPath['config.bgColor'] && byPath['config.bgColor'].value ? parseColor(byPath['config.bgColor'].value) : null;
  const modes = ['light', 'dark'];
  for (const { path, value, role } of colours) {
    const c = parseColor(value);
    if (!c) continue;
    if (c.error) { errors.push({ path, problem: c.error }); continue; }
    if (c.transparent || backdrop.picture) continue;
    if (role === 'graphic') {
      const behind = ownBg && ownBg.hex ? { light: ownBg.hex, dark: ownBg.hex } : backdrop;
      const low = modes.filter(m => contrast(c.hex, behind[m]) < MIN_GRAPHIC);
      if (low.length) warnings.push({ path, problem: `${value} is hard to see on ${ownBg && ownBg.hex ? `its background ${byPath['config.bgColor'].value}` : `a ${low.join(' and a ')} ${backdrop.on}`} (under ${MIN_GRAPHIC}:1); use a palette colour, or leave it empty to follow the theme` });
    } else if (role === 'text') {
      if (ownBg && ownBg.hex) {
        if (contrast(c.hex, ownBg.hex) < MIN_TEXT) warnings.push({ path, problem: `text ${value} on ${byPath['config.bgColor'].value} is hard to read (${contrast(c.hex, ownBg.hex)}:1, under ${MIN_TEXT}:1)` });
      } else {
        const low = modes.filter(m => contrast(c.hex, backdrop[m]) < MIN_TEXT);
        if (low.length) warnings.push({ path, problem: `text ${value} is hard to read on the ${low.join(' and the ')} ${backdrop.on} (under ${MIN_TEXT}:1); leave it empty to follow the theme, or set bgColor with it` });
      }
    } else if (role === 'background') {
      if (backdrop.transparent) continue;   // a transparent card shows no background of its own
      if (!byPath['config.fontColor'] || !byPath['config.fontColor'].value) warnings.push({ path, problem: 'a card background stays the same in dark mode while the text changes colour: set fontColor with it, or leave it empty' });
    }
  }
}

/** Palette names in a config (any depth) turned into their colours, for saving: cards take colours, not names. */
function resolvePalette(value, colourPaths, at = 'config') {
  if (Array.isArray(value)) return value.map((v, i) => resolvePalette(v, colourPaths, `${at}[${i}]`));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolvePalette(v, colourPaths, `${at}.${k}`)]));
  if (typeof value === 'string' && colourPaths.has(at.replace(/\[\d+\]/g, '[]'))) {
    const c = parseColor(value);
    if (c && c.name) return c.hex;
  }
  return value;
}

module.exports = { PALETTE, CARD, PAGE, backdropOf, LOOK, LOOK_KEYS, DASHBOARD_LOOK, FONT_SIZES, palette, parseColor, contrast, checkColours, resolvePalette, MIN_GRAPHIC, MIN_TEXT };
