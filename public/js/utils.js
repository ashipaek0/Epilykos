/**
 * Text made safe to put in HTML, in an element or in a quoted attribute: & < > " and ' are escaped (a quote would end
 * the attribute value, and the rest of the value would then be markup).
 */
export function escapeHtml(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function getDayName(dateStr) {
  const date = new Date(dateStr + 'T12:00:00');
  return date.toLocaleDateString(undefined, { weekday: 'long' });
}

/**
 * Whether a metric's value is a real, finite number: the check every card makes before doing arithmetic with it.
 *
 * It looks at the value itself, not at the type the metric was declared with: a wrong or stale declared type can
 * never make text look like a number, so no card can ever show "NaN".
 *
 * False for numbers written as text ('123', '3.5'): readings that are numbers are saved as numbers, so a value
 * that is text means the metric is a text metric.
 *
 * @param {*} v
 * @returns {boolean}
 */
export function isNumericValue(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * A value that isn't a number, as text to show. Never shows 'NaN', 'undefined' or 'null'.
 *
 * - booleans and the four stored boolean tokens (`on`/`off`/`true`/`false`,
 *   which the write path lowercases) map to the Title-case pair `On` / `Off`;
 * - strings are returned verbatim (original case), so `'Charging'` -> `'Charging'`;
 * - missing values (`undefined`/`null`) return the `--` placeholder;
 * - non-finite numbers and objects return the `--` placeholder rather than
 *   leaking a not-a-number value or `[object Object]` into the DOM.
 *
 * The caller must write the result with `textContent`/`escapeHtml`, never
 * `innerHTML`.
 *
 * @param {*} v
 * @returns {string}
 */
export function formatValueText(v) {
  if (v === undefined || v === null) return '--';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '--';
  if (typeof v === 'boolean') return v ? 'On' : 'Off';
  if (typeof v === 'object') return '--';
  const s = String(v);
  const lower = s.trim().toLowerCase();
  if (lower === 'on' || lower === 'true') return 'On';
  if (lower === 'off' || lower === 'false') return 'Off';
  return s;
}
