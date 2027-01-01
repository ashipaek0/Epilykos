'use strict';
/**
 * The dashboard card catalog: every card type, what it is for, and the options it takes, for programs and AI agents
 * that build dashboards (API v1 and the MCP server). The layout editor stays the way a person builds one.
 *
 * Two halves, kept in one place each:
 *   - name, description, group and default size come from the editor's own list (public/js/editor-catalog.js),
 *     read as is, so the catalog and the editor's library can't disagree;
 *   - the options live here (OPTIONS), worked out from what the editor saves and the cards read. They cover what a
 *     card shows: every option that names a reading, and the main ones that shape it (titles, units, ranges, lists).
 *     Looks (colours, fonts, borders, glass) are set in the editor; options not listed are kept as they are.
 *
 * test/card-catalog.test.js checks that every type the editor offers and every card the dashboard can draw has
 * options here, and the other way round.
 *
 * A block on a dashboard: { id, type, gridX, gridY, gridW, gridH, enabled, config: { …options } }. metric-cards
 * keeps its list in block.cards. Sizes are in grid cells: the default ones are for the standard 12-column grid with
 * 50 px rows, and a dashboard on a finer grid (24 or 60 columns) scales them (dashboardGrid.js). Each type also has a
 * minimum and a recommended size, measured in a browser (see Sizes below).
 *
 * @module modules/cardCatalog
 */
const fs = require('fs');
const path = require('path');
const looks = require('./cardLooks');

// ── Option helpers: JSON Schema, with x-metric on every option that names a reading ──

const metric = description => ({ type: 'string', 'x-metric': true, description: description || 'A reading name' });
const text = (description, maxLength = 200) => ({ type: 'string', maxLength, ...(description ? { description } : {}) });
const num = (description, min, max) => ({ type: 'number', ...(min !== undefined ? { minimum: min } : {}), ...(max !== undefined ? { maximum: max } : {}), ...(description ? { description } : {}) });
const int = (description, min, max) => ({ ...num(description, min, max), type: 'integer' });
const bool = description => ({ type: 'boolean', ...(description ? { description } : {}) });
const oneOf = (values, description) => ({ enum: values, ...(description ? { description } : {}) });
const color = description => ({ type: 'string', maxLength: 40, 'x-color': 'graphic', description: description || 'A palette name (see the card looks: solar, battery, grid…) or a colour like #be7a08; empty follows the theme' });
const icon = () => text('An icon name from the editor\'s icon list', 40);
const obj = (properties, description) => ({ type: 'object', properties, ...(description ? { description } : {}) });
const list = (item, maxItems, description) => ({ type: 'array', items: item, ...(maxItems ? { maxItems } : {}), ...(description ? { description } : {}) });
const slots = (names, description) => obj(Object.fromEntries(names.map(n => [n, metric(`The reading for ${n.replace(/_/g, ' ')}`)])), description);
const title = () => text('Title shown on the card', 120);

const FLOW_SLOTS = ['solar', 'battery_soc', 'battery_charge', 'battery_discharge', 'consumption', 'grid_import', 'grid_export'];
const POWER_FLOW_SLOTS = ['solar', 'consumption', 'battery_charge', 'battery_discharge', 'battery_soc', 'grid_import', 'grid_export', 'generator'];
const WHEN = oneOf(['on', 'above', 'below'], 'When the rule applies: the reading says on (or is above 0), is above limit, or below limit');
const extras = () => list(obj({ metric: metric(), unit: text('', 12), signed: bool('Show a + sign') }), 3, 'Small readings under the card');
const breakdown = () => oneOf(['off', 'hover', 'inline'], 'Show where a total comes from');
const RANGE = oneOf(['24h', '7d']);
const BUCKET = oneOf(['15m', '1h', '1d']);
const bands = () => list(obj({ to: num('Upper edge of the band'), color: color() }), 8, 'Coloured bands, lowest first');
const TABLE_FIELDS = ['consumption_kwh', 'solar_kwh', 'battery_charge_kwh', 'battery_discharge_kwh', 'grid_import_kwh', 'grid_export_kwh', 'generator_kwh'];
const ENERGY_TOTAL_KEYS = ['grid_export', 'grid_import', 'consumption', 'solar', 'battery_charge', 'battery_discharge'];
const FORECAST_SOURCE = text('Forecast source: solcast, open-meteo, or rest:<name> (blank for the default)', 60);
const control = extra => ({
  source: oneOf(['ha', 'mqtt', 'tuya', 'modbus', 'rs232', 'dongle', 'device'], 'Where the entity lives'),
  device: text('Device name', 80),
  entity: text('The entity or setting it controls', 200),
  metric: metric('The reading that shows its state'),
  action: text('The action to send, such as switch.toggle or number.set_value', 80),
  ...extra,
});

/**
 * Options per type: { options (JSON Schema properties of config), required, block (options kept on the block itself),
 * placement ('dashboard' | 'controls'), agents (false: not to be added by an agent), example (a minimal config) }.
 */
const OPTIONS = {
  'flow-card': { options: { metrics: slots(FLOW_SLOTS), showGauge: bool('Show the solar gauge'), breakdown: breakdown() }, example: { metrics: { solar: 'pv_power', battery_soc: 'battery_soc', consumption: 'load_power' } } },
  'flow-card-2': { options: { metrics: slots(FLOW_SLOTS), inverter_image: text('Picture of the inverter: https://… or a path starting with /', 500), show_daily_energy: bool('Show today\'s energy'), breakdown: breakdown() }, example: { metrics: { solar: 'pv_power', battery_soc: 'battery_soc' } } },
  'flow-card-square': { options: { metrics: slots(FLOW_SLOTS), inverter_image: text('Picture of the inverter', 500), show_daily_energy: bool(), breakdown: breakdown() }, example: { metrics: { solar: 'pv_power' } } },
  'flow-card-square-2': { options: { metrics: slots(FLOW_SLOTS), show_daily_energy: bool(), breakdown: breakdown() }, example: { metrics: { solar: 'pv_power' } } },
  'power-flow': { options: { title: title(), metrics: slots(POWER_FLOW_SLOTS), showGridSource: bool(), showGenerator: bool(), showBatterySource: bool(), showGridExport: bool() }, example: { metrics: { solar: 'pv_power', consumption: 'load_power' } } },
  'system-overview': {
    options: {
      title: title(), inverter_image: text('Picture of the inverter', 500), showWeather: bool(), breakdown: breakdown(),
      extras: list(obj({ metric: metric(), label: text('', 40), unit: text('', 12) }), 3, 'Up to three extra readings'),
      pv: obj({ inverter: metric('PV through the inverter'), charger: metric('PV through the charger') }, 'Split solar into two sources (both or neither)'),
      names: obj(Object.fromEntries(['grid', 'battery', 'solar', 'home', 'pvi', 'pvc', 'weather'].map(k => [k, text('', 40)])), 'Tile names'),
    },
    example: {},
  },

  'system-hero': { options: { title: title(), image: text('Picture: https://… or a path starting with /', 500), layout: oneOf(['stacked', 'side'], 'Picture under or beside the words'), states: list(obj({ metric: metric(), when: WHEN, limit: num(), headline: text('', 80), pill: text('', 40), color: color() }), 8, 'Words that follow rules, first match wins'), extras: extras() }, example: { title: 'Home', states: [{ metric: 'grid_power', when: 'above', limit: 50, headline: 'On grid', pill: 'Grid' }] } },
  'speedometer': { options: { metric: metric(), title: title(), unit: text('', 12), color: color(), min: num(), max: num(), decimals: int('', 0, 6), maxMetric: metric('A reading for the top of the dial'), peakMetric: metric('A reading for the near-peak tag'), ofText: text('', 40), caption: text('', 80), statuses: list(obj({ rule: oneOf(['near-peak', 'above', 'below', 'always'], 'near-peak: from limit % of today\'s peak; above / below: limit % of the highest; always: the fallback'), limit: num(), text: text('', 80), color: color() }), 4), extras: extras() }, required: ['metric'], example: { metric: 'pv_power', unit: 'W', max: 6000 } },
  'flow-rows': { options: { title: title(), rows: list(obj({ label: text('', 40), metric: metric(), unit: text('', 12), color: color(), sign: oneOf(['any', 'positive', 'negative']), max: num('Full bar at this value (0: automatic)') }), 8), idleText: text('', 40), idleBelow: num('Below this it shows Idle'), decimals: int('', 0, 6), showBars: bool() }, example: { rows: [{ label: 'House', metric: 'load_power', unit: 'W' }] } },
  'meter-card': { options: { metric: metric(), label: text('', 80), prefix: text('', 12), unit: text('', 12), color: color(), barMetric: metric('Reading for the bar (default: the metric)'), maxMetric: metric('Reading for the target'), decimals: int('', 0, 6), min: num(), max: num(), segments: int('', 1, 60), lowAt: num(), warnAt: num(), notes: list(text('', 120), 2), extras: extras() }, required: ['metric'], example: { metric: 'pv_today_kwh', label: 'Solar today', unit: 'kWh', max: 30 } },
  'device-card': {
    options: {
      title: title(), subtitle: text('', 120), icon: icon(), metric: metric('The big value'), prefix: text('', 12), unit: text('', 12), note: text('', 120), color: color(),
      showBar: bool(), barMetric: metric(), maxMetric: metric(), barCaption: text('', 80), decimals: int('', 0, 6), min: num(), max: num(), lowAt: num(), warnAt: num(),
      statuses: list(obj({ metric: metric(), when: WHEN, limit: num(), text: text('', 80), color: color() }), 6),
      stats: list(obj({ label: text('', 40), metric: metric(), unit: text('', 12), decimals: int('', 0, 6) }), 3),
      rows: list(obj({ label: text('', 40), metric: metric(), unit: text('', 12), decimals: int('', 0, 6), color: color(), signed: bool() }), 6),
      extras: extras(),
    },
    example: { title: 'Inverter', metric: 'output_power', unit: 'W', rows: [{ label: 'Battery', metric: 'battery_voltage', unit: 'V' }] },
  },
  'sun-tracker': { options: { title: title() }, example: {} },
  'sky-map': { options: { title: title() }, example: {} },
  'hardware-software': { options: { title: title() }, example: {} },
  'equipment': { options: { title: title(), showSources: bool('Show the small "from device / you entered / calculated" labels'), showChecks: bool('Show the Checks tab (signed-in users only)') }, example: {} },
  'prepaid-meter': { options: { title: title(), showFacts: bool(), showHistory: bool(), segments: int('', 1, 60), decimals: int('', 0, 6), words: { type: 'object', description: 'Wording overrides (left, daysText, outText, …)' } }, example: {} },
  'status-list': { options: { title: title(), rows: list(obj({ label: text('', 40), metric: metric(), unit: text('', 12), when: WHEN, limit: num(), color: color() }), 12), showCount: bool(), showValue: bool(), onColor: color(), countText: text('', 40), onText: text('', 40), offText: text('', 40) }, example: { rows: [{ label: 'Geyser', metric: 'geyser_power', when: 'above', limit: 100 }] } },
  'metric-cards': { options: {}, block: { cards: list(obj({ title: text('', 60), metric: metric(), unit: text('', 12), icon: icon() }), 12, 'The values, one card each (kept on the block, not in config)') }, blockExample: { cards: [{ title: 'Battery', metric: 'battery_soc', unit: '%' }] }, example: {} },
  'metric-trend': {
    options: {
      title: title(), icon: icon(), preset: text('', 40),
      value: obj({ source: oneOf(['metric', 'solar-forecast']), metric: metric(), unit: text('', 12), forecastValue: text('', 40) }),
      graph: obj({ enabled: bool(), source: oneOf(['none', 'metric-history', 'solar-forecast']), metric: metric(), window: oneOf(['1h', '6h', '24h', '7d']), lineStyle: oneOf(['area', 'line']), scale: oneOf(['auto', 'manual']), min: num(), max: num() }),
      display: obj({ precision: { type: ['integer', 'null'], minimum: 0, maximum: 6 }, compact: bool(), align: oneOf(['left', 'center', 'right']) }),
      breakdown: breakdown(),
    },
    example: { value: { source: 'metric', metric: 'battery_soc', unit: '%' }, graph: { enabled: true, source: 'metric-history', metric: 'battery_soc', window: '24h' } },
  },
  'dual-metric': {
    options: {
      title: title(), icon: icon(), preset: oneOf(['neutral', 'split-fill']), helpText: text('', 200), breakdown: breakdown(),
      panes: obj({ left: obj({ metric: metric(), label: text('', 40), unit: text('', 12), precision: { type: ['integer', 'null'], minimum: 0, maximum: 6 } }), right: obj({ metric: metric(), label: text('', 40), unit: text('', 12), precision: { type: ['integer', 'null'], minimum: 0, maximum: 6 } }) }),
    },
    example: { panes: { left: { metric: 'pv_power', label: 'Solar', unit: 'W' }, right: { metric: 'load_power', label: 'Load', unit: 'W' } } },
  },
  'multi-value': { options: { metrics: list(obj({ label: text('', 40), metric: metric(), unit: text('', 12), icon: icon() }), 20, 'Label, value and unit rows'), breakdown: breakdown() }, example: { metrics: [{ label: 'Battery', metric: 'battery_voltage', unit: 'V' }] } },
  'text-metric': { options: { metric: metric(), label: text('', 80), unit: text('', 12), icon: icon() }, required: ['metric'], example: { metric: 'inverter_mode', label: 'Mode' } },
  'generator-card': { options: { showTimeline: bool(), periods: list(oneOf(['day', 'week', 'month', 'year', 'all']), 5), showCost: bool(), showDailyHours: bool(), dailyRange: int('Days in the hours-per-day chart', 1, 90) }, example: {} },
  'grid-card': { options: { metrics: obj({ grid_status: metric('Reading that says whether the grid is up') }), showTimeline: bool(), periods: list(oneOf(['day', 'week', 'month', 'year', 'all']), 5), showCost: bool(), showDailyHours: bool(), dailyRange: int('', 1, 90), showPrepaid: bool() }, example: { periods: ['day', 'week'] } },
  'energy-totals': { options: { title: title(), show: list(oneOf(ENERGY_TOTAL_KEYS), 6, 'Which totals, in order'), breakdown: breakdown() }, example: { show: ['solar', 'consumption', 'grid_import', 'grid_export'] } },
  'savings-summary': { options: { title: title(), savings_metric: metric('Reading of money saved (blank: the built-in one)'), showToday: bool(), showWeek: bool(), showMonth: bool(), showYear: bool(), showAll: bool() }, example: {} },

  'ring-gauge': { options: { title: title(), icon: icon(), showTracks: bool(), rings: list(obj({ label: text('', 40), metric: metric(), unit: text('', 12), min: num(), max: num(), color: color() }), 3) }, example: { rings: [{ label: 'Battery', metric: 'battery_soc', unit: '%', min: 0, max: 100 }] } },
  'battery-card': { options: { title: title(), metrics: obj({ soc: metric('State of charge'), current: metric('Battery current') }), showCurrent: bool(), currentMax: num('', 0), lowAt: num('', 0, 100), warnAt: num('', 0, 100), fillColor: color(), chips: list(obj({ label: text('', 40), metric: metric(), unit: text('', 12), color: color() }), 4) }, example: { metrics: { soc: 'battery_soc', current: 'battery_current' } } },
  'gauge-card': { options: { metric: metric(), title: title(), min: num(), max: num(), color: color(), breakdown: breakdown() }, required: ['metric'], example: { metric: 'battery_soc', min: 0, max: 100 } },
  'configurable-gauge': {
    options: {
      metric: metric(), title: title(), unit: text('', 12), min: num(), max: num(), precision: { type: ['integer', 'null'], minimum: 0, maximum: 6 }, showReadout: bool(),
      style: text('', 40), preset: text('', 40),
      band: obj({ show: bool(), thresholds: list(obj({ value: num(), color: color() }), 12) }),
      graph: obj({ show: bool(), metric: metric(), window: oneOf(['1h', '6h', '24h', '7d']), mode: oneOf(['line', 'area']) }),
      breakdown: breakdown(),
    },
    required: ['metric'], example: { metric: 'pv_power', unit: 'W', min: 0, max: 6000 },
  },
  'half-gauge': { options: { metric: metric(), title: title(), min: num(), max: num(), color: color(), breakdown: breakdown() }, required: ['metric'], example: { metric: 'battery_soc', min: 0, max: 100 } },
  'half-gauge-2': { options: { metric: metric(), title: title(), min: num(), max: num(), color: color(), breakdown: breakdown() }, required: ['metric'], example: { metric: 'battery_power', min: -5000, max: 5000 } },
  'bar-gauge': { options: { metrics: list(obj({ label: text('', 40), metric: metric(), unit: text('', 12), min: num(), max: num(), color: color(), gradient: text('', 40) }), 12), orientation: oneOf(['horizontal', 'vertical']), barEnds: oneOf(['rounded', 'square']), breakdown: breakdown() }, example: { metrics: [{ label: 'SOC', metric: 'battery_soc', unit: '%', min: 0, max: 100 }] } },
  'bar-gauge-retro': { options: { metrics: list(obj({ label: text('', 40), metric: metric(), unit: text('', 12), min: num(), max: num(), segments: int('', 2, 60), color: color(), gradient: text('', 40) }), 12), orientation: oneOf(['horizontal', 'vertical']), barEnds: oneOf(['rounded', 'square']), breakdown: breakdown() }, example: { metrics: [{ label: 'SOC', metric: 'battery_soc', min: 0, max: 100, segments: 10 }] } },
  'bar-single': { options: { metric: metric(), range: RANGE, bucket: BUCKET, bandMode: oneOf(['auto', 'fixed']), bands: bands() }, required: ['metric'], example: { metric: 'pv_power', range: '24h', bucket: '1h' } },
  'bar-stacked': { options: { metrics: list(obj({ label: text('', 40), metric: metric(), color: color() }), 8), range: RANGE, bucket: BUCKET, agg: oneOf(['avg', 'sum', 'min', 'max', 'last']) }, example: { metrics: [{ label: 'Solar', metric: 'pv_power' }, { label: 'Grid', metric: 'grid_power' }], range: '24h', bucket: '1h' } },
  'bar-threshold': { options: { metric: metric(), range: RANGE, bucket: BUCKET, valueAgg: oneOf(['last', 'avg']), bandMode: oneOf(['auto', 'fixed']), bands: bands() }, required: ['metric'], example: { metric: 'battery_soc', bands: [{ to: 20, color: '#dc2626' }, { to: 100, color: '#16a34a' }] } },

  'chart-power': { options: { title: title(), datasets: list(obj({ label: text('', 40), metric: metric(), color: color(), unit: oneOf(['', 'W', 'kW']), axis: oneOf(['left', 'right']), scale: num('Multiply readings by this') }), 12), fill: bool(), hideGrid: bool(), stats: { type: 'object', description: 'The statistics table under the chart (set in the editor)' }, appearance: { type: 'object', description: 'Axes, line style, legend (set in the editor)' } }, example: { datasets: [{ label: 'Solar', metric: 'pv_power' }, { label: 'Load', metric: 'load_power' }] } },
  'chart-energy': { options: { title: title(), datasets: list(obj({ label: text('', 40), metric: metric(), color: color(), unit: text('', 12), scale: num() }), 12), fill: bool(), hideGrid: bool() }, example: {} },
  'chart-metric': { options: { title: title(), datasets: list(obj({ label: text('', 40), metric: metric(), color: color(), unit: text('', 12), scale: num('Multiply readings by this') }), 12), fill: bool(), hideGrid: bool() }, example: { datasets: [{ label: 'Battery voltage', metric: 'battery_voltage', unit: 'V' }] } },
  'energy-day': { options: { title: title(), showForecast: bool(), showBattery: bool() }, example: {} },
  'energy-flows': { options: { title: title(), showForecast: bool() }, example: {} },
  'energy-costs': { options: { title: title(), showForecast: bool() }, example: {} },
  'energy-tabs': { options: { title: title(), tabs: list(obj({ type: oneOf(['energy-day', 'energy-flows', 'energy-costs', 'energy-totals']), label: text('', 40) }), 4), breakdown: breakdown() }, example: { tabs: [{ type: 'energy-day', label: 'Today' }, { type: 'energy-flows', label: 'Flows' }] } },
  'peak-bars': { options: { title: title(), source: oneOf(['solar', 'metric']), metric: metric('With source metric: whose daily highest to show'), unit: text('', 12), scale: num(), days: int('Days shown at first (the editor offers 30, 90 and 365)', 1, 3650), color: color() }, example: { source: 'solar', days: 30 } },
  'peak-histogram': { options: { title: title(), source: oneOf(['solar', 'metric']), metric: metric(), unit: text('', 12), scale: num(), days: int('Days shown at first (the editor offers 30, 90 and 365)', 1, 3650), color: color(), mode: oneOf(['peaks', 'time']), bins: int('', 4, 30), includeNight: bool() }, example: { source: 'solar', days: 90, bins: 12 } },
  'data-table-daily': { options: { title: title(), columns: list(obj({ field: oneOf(TABLE_FIELDS), label: text('', 40) }), 7), breakdown: breakdown() }, example: { columns: [{ field: 'solar_kwh', label: 'Solar (kWh)' }, { field: 'consumption_kwh', label: 'Load (kWh)' }] } },
  'data-table-monthly': { options: { title: title(), columns: list(obj({ field: oneOf(TABLE_FIELDS), label: text('', 40) }), 7), breakdown: breakdown() }, example: { columns: [{ field: 'solar_kwh', label: 'Solar (kWh)' }] } },

  'forecast-banner': { options: { title: title(), days: int('', 1, 6), source: FORECAST_SOURCE }, example: { days: 3 } },
  'forecast-info': { options: { title: title(), days: int('', 1, 6), source: FORECAST_SOURCE }, example: { days: 3 } },
  'forecast-sparkline': { options: { title: title(), source: FORECAST_SOURCE }, example: {} },
  'forecast-pvtoday': { options: { location_name: text('Name shown on the card', 80), metrics: obj({ generated: metric('Solar energy today') }), source: FORECAST_SOURCE }, example: {} },
  'weather-block': {
    options: {
      title: title(), source: FORECAST_SOURCE,
      display: obj({ ...Object.fromEntries(['temp', 'feels_like', 'humidity', 'wind', 'desc', 'details', 'hourly', 'sun'].map(k => [k, bool()])), days: int('', 0, 6) }),
      charts: obj({ ghi: bool('Solar radiation'), temp: bool('Temperature') }),
      alerts: list(obj({ metric: oneOf(['temp', 'wind', 'precip', 'cloud']), op: oneOf(['>', '<']), value: num() }), 4),
    },
    example: { display: { temp: true, wind: true, days: 3 } },
  },

  'switch-block': { placement: 'controls', options: control({ label: text('', 80), onColor: color(), offColor: color(), onIcon: icon(), offIcon: icon(), icon: icon() }), required: ['entity'], example: { source: 'ha', entity: 'switch.geyser', action: 'switch.toggle', label: 'Geyser' } },
  'button-card': { placement: 'controls', options: control({ name: text('', 80), tapAction: oneOf(['toggle', 'on', 'off', 'press', 'none']), icon: icon(), iconOff: icon(), onColor: color(), offColor: color(), onText: text('', 40), offText: text('', 40), showName: bool(), showState: bool() }), required: ['entity'], example: { source: 'ha', entity: 'switch.pool_pump', name: 'Pool pump' } },
  'quick-actions': { placement: 'controls', options: { title: title(), group: text('', 24), items: list(obj(control({ name: text('', 80), tapAction: oneOf(['toggle', 'on', 'off', 'press', 'none']), icon: icon(), onColor: color(), offColor: color() })), 6) }, required: ['items'], example: { items: [{ source: 'ha', entity: 'switch.geyser', name: 'Geyser' }] } },
  'state-select': { placement: 'controls', options: control({ label: text('', 80), displayStyle: oneOf(['buttons', 'dropdown']), states: list(obj({ value: text('', 80), label: text('', 80), color: color() }), 12) }), required: ['entity'], example: { source: 'ha', entity: 'select.inverter_mode', states: [{ value: 'SBU', label: 'Battery first' }] } },
  'slider-card': { placement: 'controls', options: control({ label: text('', 80), unit: text('', 12), min: num(), max: num(), step: num('', 0), color: color() }), required: ['entity', 'min', 'max'], example: { source: 'device', device: 'Inverter 1', entity: 'charge_current', min: 0, max: 100, step: 5, unit: 'A' } },
  'rotary-card': { placement: 'controls', options: control({ label: text('', 80), unit: text('', 12), min: num(), max: num(), step: num('', 0), color: color() }), required: ['entity', 'min', 'max'], example: { source: 'device', device: 'Inverter 1', entity: 'charge_current', min: 0, max: 100, step: 5 } },

  'text-card': { options: { content: text('Plain text (no HTML)', 4000) }, required: ['content'], example: { content: 'Back-up power for the clinic' } },
  'iframe-card': { agents: false, options: { url: text('An https:// address to show in a frame', 2000) }, required: ['url'], example: { url: 'https://example.com' } },
};

// ── The editor's half ─────────────────────────────────────────────────────────

const EDITOR_CATALOG = path.join(__dirname, '..', 'public', 'js', 'editor-catalog.js');
let editorBlocks = null;
/**
 * The editor's block list (public/js/editor-catalog.js), loaded once. The file is a browser module with no imports;
 * it is loaded from its text as a module, so Node doesn't have to guess its kind (and warn in the log).
 */
async function loadEditorBlocks() {
  if (!editorBlocks) {
    const source = fs.readFileSync(EDITOR_CATALOG, 'utf8');
    const mod = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
    editorBlocks = { blocks: mod.BLOCKS, groups: mod.GROUPS };
  }
  return editorBlocks;
}

function schemaFor(type) {
  const o = OPTIONS[type];
  // The card's own options, then the look every card has (the editor's Style tab); a card's own option wins.
  const schema = { type: 'object', properties: { ...looks.LOOK, ...o.options }, additionalProperties: true };
  if (o.required) schema.required = o.required;
  return schema;
}

// ── Sizes ─────────────────────────────────────────────────────────────────────
// Measured by scripts/measure-card-sizes.js in a browser (modules/cardSizes.json): for each type the smallest size
// it can be drawn at on a computer screen before something is cut off, squeezed, overlaps or is hidden, and a
// recommended size (the default, taller when the default cuts something off). In cells of the standard grid.

let measured = null;
function sizes() {
  if (!measured) {
    try { measured = require('./cardSizes.json'); } catch (_) { measured = { types: {} }; }
  }
  return measured;
}

/** Cells on the standard grid (12 columns, 50 px rows) as cells on `grid`, rounded up so a card never gets smaller. */
function onGrid(size, grid) {
  const cols = (grid && grid.columns) || 12, row = (grid && grid.rowHeight) || 50;
  return { w: Math.ceil(size.w * cols / 12), h: Math.ceil(size.h * 50 / row) };
}

function sizesOf(type, b) {
  const m = sizes().types[type] || {};
  const min = m.min && Number.isInteger(m.min.w) && Number.isInteger(m.min.h) ? m.min : null;
  return {
    defaultSize: { w: b.w, h: b.h },
    ...(min ? { minSize: min } : {}),
    recommendedSize: m.recommended || { w: b.w, h: b.h },
  };
}

/** Every card type, in the editor's order and groups. */
async function listTypes() {
  const { blocks, groups } = await loadEditorBlocks();
  const groupName = Object.fromEntries(groups.map(g => [g.id, g.label]));
  return Object.entries(blocks).filter(([type]) => OPTIONS[type]).map(([type, b]) => {
    const o = OPTIONS[type];
    return {
      type,
      name: b.name,
      description: b.desc,
      group: groupName[b.group] || b.group,
      placement: o.placement || 'dashboard',
      agents: o.agents !== false,
      ...sizesOf(type, b),
      config: schemaFor(type),
      ...(o.block ? { blockFields: { type: 'object', properties: o.block } } : {}),
      example: { type, config: o.example || {}, ...(o.blockExample || {}) },
    };
  });
}

async function getType(type) {
  return (await listTypes()).find(t => t.type === type) || null;
}

// ── Checking a card ───────────────────────────────────────────────────────────

const ROLE = /^\{\{role:[a-z_]+\}\}$/;

/**
 * Checks one value against a schema fragment. Pushes { path, problem } to `errors`, and the reading names it meets
 * to `metrics`. Unknown object keys are left alone (the editor's look options).
 */
function check(schema, value, at, errors, metricRefs, colourRefs = []) {
  if (value === undefined || value === null) return;
  const say = problem => errors.push({ path: at, problem });
  if (schema.enum) { if (!schema.enum.includes(value)) say(`must be one of ${schema.enum.map(v => JSON.stringify(v)).join(', ')}`); return; }
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes('null') && value === null) return;
  if (types.includes('string')) {
    if (typeof value !== 'string') return say('must be text');
    if (schema.maxLength && value.length > schema.maxLength) say(`must be at most ${schema.maxLength} characters`);
    if (schema['x-metric'] && value.trim()) metricRefs.push({ path: at, name: value.trim() });
    if (schema['x-color'] && value.trim()) colourRefs.push({ path: at, value: value.trim(), role: schema['x-color'] });
    return;
  }
  if (types.includes('number') || types.includes('integer')) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return say('must be a number');
    if (types.includes('integer') && !types.includes('number') && !Number.isInteger(value)) say('must be a whole number');
    if (schema.minimum !== undefined && value < schema.minimum) say(`must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) say(`must be at most ${schema.maximum}`);
    return;
  }
  if (types.includes('boolean')) { if (typeof value !== 'boolean') say('must be true or false'); return; }
  if (types.includes('array')) {
    if (!Array.isArray(value)) return say('must be a list');
    if (schema.maxItems && value.length > schema.maxItems) say(`must have at most ${schema.maxItems} items`);
    value.forEach((v, i) => check(schema.items || {}, v, `${at}[${i}]`, errors, metricRefs, colourRefs));
    return;
  }
  if (types.includes('object')) {
    if (typeof value !== 'object' || Array.isArray(value)) return say('must be an object');
    for (const [k, sub] of Object.entries(schema.properties || {})) check(sub, value[k], at ? `${at}.${k}` : k, errors, metricRefs, colourRefs);
    for (const k of schema.required || []) if (value[k] === undefined || value[k] === '') say(`needs ${k}`);
  }
}

/**
 * Checks a block against the catalog. `readings` is the set of reading names that exist (a name like
 * "{{role:solar}}" stands for the reading chosen for that role and always counts). `placement` is where it is going
 * ('dashboard' or 'controls'); `byAgent` refuses the types agents may not add; `appearance` is the look of the dashboard
 * it is on (its colours are judged against the dashboard's background when the card is transparent).
 *
 * Returns { ok, errors: [{ path, problem }], warnings: [...], readings: [names it uses] }. Warnings don't stop a
 * save: an option the catalog doesn't know is kept as it is.
 */
async function checkBlock(block, { readings = null, placement = 'dashboard', byAgent = false, grid = null, appearance = null } = {}) {
  const errors = [], warnings = [], metricRefs = [], colourRefs = [];
  if (!block || typeof block !== 'object' || Array.isArray(block)) return { ok: false, errors: [{ path: '', problem: 'a card must be an object' }], warnings, readings: [] };
  const entry = OPTIONS[block.type];
  const known = entry && (await loadEditorBlocks()).blocks[block.type];
  if (!entry || !known) {
    return { ok: false, errors: [{ path: 'type', problem: `unknown card type ${JSON.stringify(block.type)}: list them with the card types` }], warnings, readings: [] };
  }
  const where = entry.placement || 'dashboard';
  if (where !== placement) errors.push({ path: 'type', problem: where === 'controls' ? 'a control card goes on the Controls page, not a dashboard' : 'only control cards go on the Controls page' });
  if (byAgent && entry.agents === false) errors.push({ path: 'type', problem: 'an agent may not add this card type; add it in the layout editor' });
  const config = block.config === undefined ? {} : block.config;
  check(schemaFor(block.type), config, 'config', errors, metricRefs, colourRefs);
  if (entry.block) check({ type: 'object', properties: entry.block }, block, '', errors, metricRefs, colourRefs);
  // Colours: real colours (or palette names), and readable on what is behind them in light and dark mode
  // (modules/cardLooks.js). `appearance` is the dashboard's look; without it, the card is taken as a plain card.
  const backdrop = looks.backdropOf(block, appearance || {});
  looks.checkColours(colourRefs, errors, warnings, backdrop);
  // Over the dashboard's picture the text follows the theme but the picture doesn't: light text on a light picture
  // in dark mode, or dark on dark in light mode. A text colour chosen for the picture reads in both.
  const fontColor = (config && typeof config === 'object' && config.fontColor) || block.fontColor;
  if (backdrop.picture && !fontColor) warnings.push({ path: 'config.fontColor', problem: 'this card shows the dashboard\'s background picture, which stays the same in dark mode while the text changes colour: set fontColor to a colour that reads on the picture (it is not checked: look at the preview in both modes)' });
  if (config && typeof config === 'object' && !Array.isArray(config)) {
    for (const k of Object.keys(config)) if (!entry.options[k] && !looks.LOOK[k] && !LOOK_KEYS.has(k)) warnings.push({ path: `config.${k}`, problem: 'not in the catalog; kept as it is' });
  }
  // Addresses that are shown or framed must be web addresses or paths on this box.
  for (const key of ['url', 'image', 'inverter_image']) {
    const v = config && config[key];
    if (typeof v === 'string' && v.trim()) {
      const ok = key === 'url' ? /^https:\/\/[^\s]+$/i.test(v.trim()) : /^(https:\/\/[^\s]+|\/(?!\/)[^\s]*)$/i.test(v.trim());
      if (!ok) errors.push({ path: `config.${key}`, problem: key === 'url' ? 'must be an https:// address' : 'must be an https:// address or a path starting with /' });
    }
  }
  for (const s of ['w', 'h']) {
    const v = block[s === 'w' ? 'gridW' : 'gridH'];
    if (v !== undefined && (!Number.isInteger(v) || v < 1 || v > 200)) errors.push({ path: s === 'w' ? 'gridW' : 'gridH', problem: 'must be a whole number of grid cells from 1 to 200' });
  }
  // Smaller than it was measured to need: a warning, since the measuring used made-up readings. Each minimum holds at
  // the size it was measured at: a card wider than that may need fewer rows (its parts sit side by side), and one
  // taller than that may manage with fewer columns.
  const m = sizes().types[block.type];
  if (m && m.min) {
    const min = onGrid({ w: m.min.w || 1, h: m.min.h || 1 }, grid);
    const at = m.measuredAt || {};
    const atW = Number.isInteger(at.heightAtWidth) ? onGrid({ w: at.heightAtWidth, h: 1 }, grid).w : Infinity;
    const atH = Number.isInteger(at.widthAtHeight) ? onGrid({ w: 1, h: at.widthAtHeight }, grid).h : Infinity;
    const w = block.gridW, h = block.gridH;
    if (Number.isInteger(w) && Number.isInteger(m.min.w) && w < min.w && (!Number.isInteger(h) || h <= atH)) {
      warnings.push({ path: 'gridW', problem: `at ${w} cells it is too narrow: this card needs at least ${min.w} columns to show everything on a computer screen` });
    }
    if (Number.isInteger(h) && Number.isInteger(m.min.h) && h < min.h && (!Number.isInteger(w) || w <= atW)) {
      warnings.push({ path: 'gridH', problem: `at ${h} cells it is too short: this card needs at least ${min.h} rows to show everything on a computer screen` });
    }
  }
  if (readings) {
    for (const ref of metricRefs) {
      if (!ROLE.test(ref.name) && !readings.has(ref.name)) errors.push({ path: ref.path, problem: `there is no reading named ${JSON.stringify(ref.name)}` });
    }
  }
  return { ok: errors.length === 0, errors, warnings, readings: [...new Set(metricRefs.map(r => r.name))] };
}

// Appearance options every card has, set on the editor's Style tab (dashboardAppearance.js keeps them valid).
// Other options the editor keeps on every card that agents needn't set (looks are in the schema, cardLooks.js).
const LOOK_KEYS = new Set(['enabled', 'appearance', 'style', 'title', 'breakdown_depth', 'metrics_legacy']);

/** The paths of a type's colour options, arrays as [] ("config.rings[].color"), for cardLooks.resolvePalette. */
function colourPaths(type) {
  const out = new Set();
  const walk = (schema, at) => {
    if (!schema || typeof schema !== 'object') return;
    if (schema['x-color']) out.add(at);
    for (const [k, v] of Object.entries(schema.properties || {})) walk(v, `${at}.${k}`);
    if (schema.items) walk(schema.items, `${at}[]`);
  };
  if (OPTIONS[type]) walk(schemaFor(type), 'config');
  return out;
}

module.exports = { OPTIONS, listTypes, getType, checkBlock, loadEditorBlocks, sizes, onGrid, colourPaths };
