/**
 * The statistics table under a power chart: for each series on the chart, its mean, highest, lowest and latest power
 * over the chart's range (from /api/history/power-stats). Clicking a row (or Enter / Space on it) shows or hides
 * that series on the chart.
 *
 * The table's settings (`stats` in the card's config) are cleaned by normalizePowerStatsConfig: unknown keys are
 * kept, numbers are clamped to sensible limits, and anything invalid falls back to its default.
 */
import { formatMetric } from './format.js';

const STAT_KEYS = ['mean', 'max', 'min', 'last'];
const DEFAULT_COLUMNS = STAT_KEYS.map(key => ({
  key,
  visible: true,
  label: key[0].toUpperCase() + key.slice(1),
  precision: null,
  ...(key === 'last' ? { showTimestamp: true, staleAfterSeconds: 900 } : {}),
}));
// The fields the server keeps statistics for.
const ALLOWED_FIELDS = new Set(['pv_power', 'grid_power', 'grid_export_power', 'load_power', 'battery_charge_power', 'battery_discharge_power', 'battery_power']);

/** A number from the config, kept between min and max, or `fallback` when it is blank or not a number. */
const finite = (v, fallback, min, max) => v !== '' && v != null && Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Number(v))) : fallback;

/** The table's settings, cleaned. They may sit under `stats` in the card's config, or be the object itself. */
export function normalizePowerStatsConfig(config = {}) {
  const looksLikeStats = 'enabled' in config || 'columns' in config || 'format' in config;
  const raw = config.stats && typeof config.stats === 'object' ? config.stats : (looksLikeStats ? config : {});
  const source = Array.isArray(raw.columns) ? raw.columns : DEFAULT_COLUMNS;
  const seen = new Set();
  const columns = source
    .filter(c => c && STAT_KEYS.includes(c.key) && !seen.has(c.key) && seen.add(c.key))   // each statistic once
    .map(c => ({
      ...c,
      visible: c.visible !== false,
      label: String(c.label ?? c.key).slice(0, 80),
      precision: c.precision == null || c.precision === '' ? null : finite(c.precision, null, 0, 6),
      showTimestamp: c.key === 'last' && c.showTimestamp !== false,
      staleAfterSeconds: finite(c.staleAfterSeconds, 900, 0, 604800),
    }));
  const format = { locale: 'auto', grouping: true, zeroDisplay: '0', noData: '—', ...(raw.format || {}) };
  const style = {
    headerAlign: 'start', labelAlign: 'start', valueAlign: 'end',
    fontSizePx: 14, fontWeight: 'normal', textColor: 'theme',
    border: 'subtle', rowSpacingPx: 8, showSwatches: true, tooltip: true,
    ...(raw.tableStyle || {}),
  };
  style.fontSizePx = finite(style.fontSizePx, 14, 10, 24);
  style.rowSpacingPx = finite(style.rowSpacingPx, 8, 0, 32);
  for (const k of ['headerAlign', 'labelAlign', 'valueAlign']) {
    if (!['start', 'center', 'end'].includes(style[k])) style[k] = k === 'valueAlign' ? 'end' : 'start';
  }
  if (!['normal', 'bold', '500', '600', '700'].includes(String(style.fontWeight))) style.fontWeight = 'normal';
  // A text colour is 'theme' or #rrggbb: nothing else reaches the page's style.
  style.textColor = style.textColor === 'theme' || /^#[\da-f]{6}$/i.test(style.textColor) ? style.textColor : 'theme';
  if (!['none', 'subtle', 'strong'].includes(style.border)) style.border = 'subtle';
  return {
    ...raw,
    enabled: raw.enabled === true,
    titleVisible: raw.titleVisible !== false,
    title: String(raw.title ?? 'Statistics').slice(0, 80),
    headerVisible: raw.headerVisible !== false,
    density: ['comfortable', 'compact'].includes(raw.density) ? raw.density : 'comfortable',
    overflow: 'local-scroll',
    columns,
    includeHiddenSeries: raw.includeHiddenSeries === true,
    series: raw.series && typeof raw.series === 'object' ? raw.series : {},
    format,
    tableStyle: style,
  };
}

/**
 * A statistic as text: converted from the field's unit to the wanted one (W or kW), with a fixed number of
 * decimals, in the chosen locale. Zero and no value have their own text.
 */
export function formatPowerStat(value, field, options = {}) {
  if (!Number.isFinite(value)) return options.noData || '—';
  const from = field?.unit === 'kW' ? 1000 : 1;
  const to = options.unit === 'kW' ? 1000 : 1;
  const precision = finite(options.precision, 1, 0, 6);
  if (value === 0) return options.zeroDisplay ?? '0';
  const scaled = value * from / to;
  try {
    const locale = options.locale === 'auto' ? undefined : options.locale;
    return new Intl.NumberFormat(locale, { minimumFractionDigits: precision, maximumFractionDigits: precision, useGrouping: options.grouping !== false }).format(scaled);
  } catch {
    return scaled.toFixed(precision);
  }
}

/** The statistics field for a series, from its metric name ('PVPower' → pv_power), or null. Export is checked first. */
function fieldFor(metric) {
  const m = String(metric || '').toLowerCase();
  if (/grid.?export/.test(m)) return 'grid_export_power';
  if (/solar|pv/.test(m)) return 'pv_power';
  if (/consumption|load/.test(m)) return 'load_power';
  if (/grid/.test(m)) return 'grid_power';
  if (/battery.?charg/.test(m)) return 'battery_charge_power';
  if (/battery.?discharg/.test(m)) return 'battery_discharge_power';
  if (/battery/.test(m)) return 'battery_power';
  return null;
}

// The data-quality warnings worth telling the person about, in plain words.
const WARNING_LABELS = {
  numeric_overflow: 'A statistic exceeded the numeric range and is unavailable.',
  partial_edge_bucket: 'Part of this range is only stored as 5-minute averages, so some figures are left out.',
  legacy_rollup_lacks_last: 'The latest reading for part of this range is not stored.',
  legacy_rollup_lacks_net_aggregates: 'Older battery data has no combined power figures.',
};
// Bookkeeping notes from the server that don't need the person's attention.
const QUIET_WARNINGS = new Set(['legacy_missing_zero_possible', 'no_valid_observations', 'unsupported_series']);

function humanizeWarning(w) {
  return WARNING_LABELS[w?.code] || String(w?.message || w?.code || 'Data quality warning').replace(/_/g, ' ');
}

function el(tag, text, cls) {
  const n = document.createElement(tag);
  if (text != null) n.textContent = text;
  if (cls) n.className = cls;
  return n;
}

/** The border under a row's cells, from the table's border setting. */
const cellBorder = style => (style.border === 'none' ? 'none' : `1px solid ${style.border === 'strong' ? 'currentColor' : 'var(--border, #ddd)'}`);

/** The empty table (title, header row and body), styled from the config. updatePowerStatsSection fills it. */
export function buildPowerStatsSection(config) {
  const cfg = normalizePowerStatsConfig(config);
  const root = el('section', null, 'power-stats');
  root.hidden = !cfg.enabled;
  root.setAttribute('aria-label', cfg.title || 'Statistics');

  const title = el('h4', cfg.title);
  title.hidden = !cfg.titleVisible;
  root.append(title);

  const table = el('table');
  table.className = `power-stats-table density-${cfg.density}`;
  table.setAttribute('aria-label', cfg.title || 'Power statistics');
  const head = el('thead'), hr = el('tr'), blank = el('th', 'Series');
  blank.scope = 'col';
  blank.style.textAlign = cfg.tableStyle.labelAlign;
  hr.append(blank);
  cfg.columns.filter(c => c.visible).forEach(c => {
    const th = el('th', c.label);
    th.scope = 'col';
    th.style.textAlign = cfg.tableStyle.valueAlign;
    hr.append(th);
  });
  head.append(hr);
  head.hidden = !cfg.headerVisible;
  table.append(head, el('tbody'));
  root.append(table);

  const s = cfg.tableStyle;
  root.style.fontSize = `${s.fontSizePx}px`;
  root.style.fontWeight = s.fontWeight;
  root.style.color = s.textColor === 'theme' ? '' : s.textColor;
  root.style.setProperty('--power-stats-header-align', s.headerAlign);
  root.style.setProperty('--power-stats-label-align', s.labelAlign);
  root.style.setProperty('--power-stats-value-align', s.valueAlign);
  root.style.setProperty('--power-stats-row-spacing', `${s.rowSpacingPx}px`);
  root.dataset.border = s.border;
  root.dataset.density = cfg.density;
  root._config = cfg;
  return root;
}

/**
 * One statistic's cell. The latest reading also gets its time, and "(stale, Ns old)" once it is older than the
 * column allows. Data-quality warnings go in the cell's tooltip and are collected in `warnings` for the note below.
 */
function statCell(c, datum, { cfg, opts, unit, autoFormat, warnings }) {
  const td = el('td');
  td.style.textAlign = cfg.tableStyle.valueAlign;
  td.style.paddingBlock = `${cfg.tableStyle.rowSpacingPx / 2}px`;
  td.style.borderBottom = cellBorder(cfg.tableStyle);

  const value = c.key === 'last' ? datum.last?.value : datum[c.key];
  const missing = datum.status === 'unsupported' || datum.status === 'no_data' || !Number.isFinite(value);
  let display;
  if (missing) {
    display = cfg.format.noData;
  } else if (autoFormat && c.precision == null) {
    // No unit or decimals chosen: the value picks W or kW itself.
    display = value === 0 ? `${cfg.format.zeroDisplay ?? '0'} ${datum.unit || 'W'}` : formatMetric(value * (datum.unit === 'kW' ? 1000 : 1), 'W').text;
  } else {
    const precision = c.precision ?? (opts.precision == null || opts.precision === '' ? 1 : finite(opts.precision, 1, 0, 6));
    display = `${formatPowerStat(value, datum, { ...cfg.format, precision, unit })} ${unit}`;
  }

  // The latest reading's time. A series with no readings in the range has none (last is null).
  const timestamp = datum.last?.timestamp;
  const hasTime = c.key === 'last' && Number.isFinite(timestamp);
  const age = hasTime ? Math.max(0, Math.floor(Date.now() / 1000 - timestamp)) : 0;
  const isStale = hasTime && c.staleAfterSeconds > 0 && (Date.now() / 1000 - timestamp) > c.staleAfterSeconds;
  if (isStale) display += ` (stale, ${age}s old)`;
  td.textContent = display;
  if (hasTime) {
    const stamp = new Date(timestamp * 1000).toISOString();
    const shown = c.showTimestamp ? ` (${new Date(timestamp * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})` : null;
    const time = el('time', shown);
    time.dateTime = stamp;
    time.title = stamp;
    if (!c.showTimestamp) time.setAttribute('aria-hidden', 'true');
    td.append(time);
    td.title = `Last sample: ${stamp}, ${age} seconds ago${isStale ? '; stale' : ''}`;
    td.setAttribute('aria-label', `${display}; last sample ${stamp}, ${age} seconds ago${isStale ? ', stale' : ''}`);
  }

  const ws = (datum.fidelity?.warnings || []).filter(w => !QUIET_WARNINGS.has(w?.code)).map(humanizeWarning);
  if (ws.length) {
    ws.forEach(w => warnings.add(w));
    td.title = [td.title, `Statistics warning: ${ws.join('; ')}`].filter(Boolean).join('. ');
    td.setAttribute('aria-label', `${td.getAttribute('aria-label') || td.textContent}; Warning: ${ws.join('; ')}`);
  }
  return td;
}

/**
 * Fills the table from the server's answer: one row per series the server keeps statistics for (in the config's
 * order, else the chart's), leaving out hidden series unless the config includes them. An answer for another range
 * (the chart has moved on) or in an unknown format is never shown. Returns whether the table was filled.
 *
 * options: isHidden(index), toggleSeries(index), resolveColor(index, item) — from the chart.
 */
export function updatePowerStatsSection(root, response, series, range, options = {}) {
  if (!root || !root._config?.enabled) return false;
  const cfg = root._config, body = root.querySelector('tbody');

  // Says the statistics can't be shown, and clears the rows.
  const unavailable = message => {
    body?.replaceChildren();
    root.hidden = false;
    let notice = root.querySelector('.power-stats-unavailable');
    if (!notice) {
      notice = el('p', null, 'power-stats-unavailable');
      notice.setAttribute('role', 'status');
      notice.setAttribute('aria-live', 'polite');
      root.append(notice);
    }
    notice.textContent = message;
    return false;
  };
  if (!response || response.schemaVersion !== 1 || response.range?.from !== range?.from || response.range?.to !== range?.to) {
    return unavailable('Statistics unavailable: response schema or range did not match the selected chart range.');
  }

  root.querySelector('.power-stats-unavailable')?.remove();
  root.querySelector('.power-stats-warning')?.remove();
  body?.replaceChildren();
  const cols = cfg.columns.filter(c => c.visible), warnings = new Set();

  const orderOf = ({ item, index }) => finite(cfg.series[String(item.metric || '')]?.order, index, -100000, 100000);
  const ordered = (series || []).map((item, index) => ({ item, index })).sort((a, b) => orderOf(a) - orderOf(b));
  for (const { item, index } of ordered) {
    const identity = String(item.metric || ''), f = fieldFor(identity), opts = cfg.series[identity] || {};
    if (!f || !ALLOWED_FIELDS.has(f) || opts.visible === false || (!cfg.includeHiddenSeries && options.isHidden?.(index))) continue;
    const datum = response.fields?.[f] || { status: 'unsupported', unit: item.unit || 'kW' };

    // The row is the series' show/hide button.
    const tr = el('tr');
    tr.dataset.datasetIndex = String(index);
    tr.tabIndex = 0;
    tr.setAttribute('role', 'button');
    tr.setAttribute('aria-pressed', String(!options.isHidden?.(index)));
    tr.setAttribute('aria-label', `${opts.label ?? item.label ?? identity}, toggle chart series`);
    tr.addEventListener('click', () => options.toggleSeries?.(index));
    tr.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        options.toggleSeries?.(index);
      }
    });

    const unit = opts.unit || item.unit || datum.unit || 'kW';
    // With no unit or decimals chosen, each value picks W or kW itself and the label names no unit.
    const autoFormat = !opts.unit && !item.unit && (opts.precision == null || opts.precision === '');
    const name = String(opts.label ?? item.label ?? identity).slice(0, 80);
    const label = el('th', autoFormat ? name : `${name} (${unit})`);
    label.scope = 'row';
    label.style.textAlign = cfg.tableStyle.labelAlign;
    label.style.paddingBlock = `${cfg.tableStyle.rowSpacingPx / 2}px`;
    label.style.borderBottom = cellBorder(cfg.tableStyle);
    if (cfg.tableStyle.showSwatches) {
      const sw = el('span', '● ');
      sw.setAttribute('aria-hidden', 'true');
      sw.style.color = options.resolveColor?.(index, item) || item.color || '#777777';
      label.prepend(sw);
    }
    tr.append(label);
    for (const c of cols) tr.append(statCell(c, datum, { cfg, opts, unit, autoFormat, warnings }));
    body.append(tr);
  }

  // The warnings of every row, in one note under the table (it stays visible when tooltips are off).
  let note = root.querySelector('.power-stats-warning');
  if (warnings.size) {
    if (!note) {
      note = el('p', null, 'power-stats-warning');
      note.setAttribute('role', 'status');
      note.setAttribute('aria-live', 'polite');
      root.append(note);
    }
    note.textContent = `Data quality: ${[...warnings].join('; ')}`;
  } else {
    note?.remove();
  }
  root.hidden = false;
  return true;
}

/**
 * Guards against slow answers: each request captures a revision, and only the latest one may fill the table, so an
 * answer for an old range or old settings that arrives late is dropped.
 */
export function createPowerStatsRequestGate() {
  let revision = 0;
  return {
    capture(snapshot) { return Object.freeze({ ...snapshot, revision: ++revision }); },
    isCurrent(request) { return request?.revision === revision; },
  };
}

export { fieldFor as resolvePowerStatsField };
