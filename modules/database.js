/**
 * The database: one SQLite file, data/energy.db.
 *
 * Main tables:
 *   config          every setting, as key → text (JSON for anything structured)
 *   metrics         every reading, raw, for 30 days       metrics_5m   5-minute summaries after that
 *   latest_metrics  the newest value of each metric (what the dashboard shows)
 *   history         the role readings (solar, consumption, battery, grid...) each poll; history_5m after 30 days
 *   grid_status / generator_status   when the grid or generator went on and off
 * plus smaller tables for PVOutput, savings, the recap cache and combined-metric parts.
 *
 * Also here:
 *   - getConfig / setConfig, which encrypt and decrypt saved secrets (passwords, API keys) as they go;
 *   - the write queue: readings are buffered and written together every 5 seconds, which is far
 *     kinder to an SD card than one write per reading;
 *   - start-up migrations that bring older databases up to date.
 *
 * @module database
 */
const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');
const { logger } = require('./logger');
const { localDateString } = require('./localTime');
const databaseWork = require('./databaseWork');
const {
  SECRET_FIELDS,
  encryptString,
  decryptString,
  isEncrypted,
  encryptSecretFields,
} = require('./encryption');

let db;
const DB_PATH = './data/energy.db';

// The starter dashboard on a new install. Its cards read the metric roles (Settings → Metrics), so it
// names no metrics of its own; '{{role:...}}' is filled in from the roles when the dashboard is
// read (dashboard-config.js).
const DEFAULT_DASHBOARD_LAYOUTS = [
  {
    id: 'main', name: 'Main',
    layout: [
      { id: 'b_overview', type: 'system-overview', gridX: 0, gridY: 0, gridW: 12, gridH: 7, enabled: true, config: {} },
      { id: 'b_totals', type: 'energy-totals', gridX: 0, gridY: 7, gridW: 12, gridH: 3, enabled: true, config: {} },
      { id: 'b_energy', type: 'energy-tabs', gridX: 0, gridY: 10, gridW: 12, gridH: 9, enabled: true, config: { title: 'Energy' } },
      { id: 'b_forecast', type: 'forecast-pvtoday', gridX: 0, gridY: 19, gridW: 6, gridH: 7, enabled: true, config: { location_name: '', metrics: { generated: '{{role:solar}}' } } },
      { id: 'b_grid', type: 'grid-card', gridX: 6, gridY: 19, gridW: 6, gridH: 7, enabled: true, config: { showTimeline: true, metrics: { grid_status: '' } } },
      { id: 'b_savings', type: 'savings-summary', gridX: 0, gridY: 26, gridW: 4, gridH: 4, enabled: true, config: {} },
      { id: 'b_power', type: 'chart-power', gridX: 4, gridY: 26, gridW: 8, gridH: 8, enabled: true, config: { title: 'Power' } },
      { id: 'b_daily', type: 'data-table-daily', gridX: 0, gridY: 34, gridW: 12, gridH: 8, enabled: true, config: {} },
    ],
  },
];
const DEFAULT_DASHBOARD_LAYOUTS_JSON = JSON.stringify(DEFAULT_DASHBOARD_LAYOUTS);

function getDb() {
  databaseWork.assertCurrent();
  if (!db) throw new Error('Database not initialized');
  return db;
}

/** Adds the history columns newer versions use (generator, last readings, net battery power). */
function migratePowerStatsSchema(handle) {
  // Generator input (power + energy today), added after the first release.
  const historyColumns = new Set(handle.prepare('PRAGMA table_info(history)').all().map(column => column.name));
  for (const name of ['generator', 'daily_generator']) {
    if (!historyColumns.has(name)) handle.exec(`ALTER TABLE history ADD COLUMN ${name} REAL`);
  }
  const rollupColumns = new Set(handle.prepare('PRAGMA table_info(history_5m)').all().map(column => column.name));
  for (const [name, type] of Object.entries({
    generator_avg: 'REAL', generator_min: 'REAL', generator_max: 'REAL',
    generator_count: 'INTEGER NOT NULL DEFAULT 0 CHECK (generator_count >= 0)',
    daily_generator_last: 'REAL'
  })) {
    if (!rollupColumns.has(name)) handle.exec(`ALTER TABLE history_5m ADD COLUMN ${name} ${type}`);
  }
  const columns = new Set(handle.prepare('PRAGMA table_info(history_5m)').all().map(column => column.name));
  const fields = ['consumption', 'solar', 'battery_charge', 'battery_discharge', 'grid_import', 'grid_export', 'battery_soc', 'generator'];
  for (const field of fields) {
    for (const suffix of ['last_value', 'last_timestamp']) {
      const name = `${field}_${suffix}`;
      if (!columns.has(name)) handle.exec(`ALTER TABLE history_5m ADD COLUMN ${name} ${suffix === 'last_timestamp' ? 'INTEGER' : 'REAL'}`);
    }
  }
  for (const [name, type] of Object.entries({
    battery_power_sum: 'REAL', battery_power_avg: 'REAL', battery_power_min: 'REAL',
    battery_power_max: 'REAL', battery_power_count: 'INTEGER',
    battery_power_last_value: 'REAL', battery_power_last_timestamp: 'INTEGER'
  })) {
    if (!columns.has(name)) handle.exec(`ALTER TABLE history_5m ADD COLUMN ${name} ${type}`);
  }
}

/** Opens the database file with Epilykos's settings (WAL mode, untrusted schema off). */
function openConnection(dbFile, fileMustExist = false) {
  db = new Database(dbFile, { fileMustExist });
  db.pragma('trusted_schema = OFF');
  // Only takes effect on a new, empty file: its free pages can then be returned
  // to the disk (modules/dbCompact.js does this after the retention rollup).
  if (db.pragma('page_count', { simple: true }) === 0) db.pragma('auto_vacuum = INCREMENTAL');
  db.pragma('journal_mode = WAL');
  applySynchronousMode(db);
  return db;
}

/**
 * Opens a restored database that was already migrated while it was prepared, without running the
 * start-up steps again (a restore uses this; start-up uses initializeDatabase).
 */
function openPreparedDatabase() {
  if (db?.open) throw new Error('Close the live database before opening a prepared restore');
  return openConnection(DB_PATH, true);
}

/**
 * Opens the database at start-up: finishes or undoes an interrupted restore, creates any missing
 * tables and columns, fills in default settings and moves old settings to their current form.
 * `filePath` is only set when preparing a restored copy.
 */
/**
 * Rows named like "dongle_config[0][baud]" or "rs232_devices[0][custom_path]": a settings form once sent its
 * device lists flattened, one field per key, and each field was kept as a setting of its own. Nothing reads them
 * (each list is one JSON value under its own name), and they make the settings look as if a device were set up, so
 * they are removed. Settings no longer accepts such names (routes/settings.js).
 */
function removeFlattenedConfigKeys() {
  try {
    const keys = db.prepare("SELECT key FROM config WHERE instr(key, '[') > 0 OR instr(key, ']') > 0").all().map(r => r.key);
    if (!keys.length) return;
    const del = db.prepare('DELETE FROM config WHERE key = ?');
    db.transaction(() => { for (const k of keys) del.run(k); })();
    logger.info(`Removed ${keys.length} leftover flattened setting(s): ${keys.slice(0, 5).join(', ')}${keys.length > 5 ? ', …' : ''}`);
  } catch (err) {
    logger.warn('Could not remove leftover flattened settings:', err.message);
  }
}

function initializeDatabase({ filePath = DB_PATH } = {}) {
  if (filePath === DB_PATH) {
    if (db?.open && fs.existsSync(path.join(path.dirname(DB_PATH), '.restore-transaction.json'))) {
      throw new Error('Close all database handles before restore recovery');
    }
    require('./restoreTransaction').recoverRestore(DB_PATH);
  }
  const dataDir = path.dirname(filePath);
  let dbFile = filePath;
  if (!fs.existsSync(dataDir)) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
    } catch (err) {
      if (filePath !== DB_PATH) throw err;   // a restore copy must never fall back to memory
      // Keep the app running on a database in memory (nothing will be kept), and say why loudly.
      logger.error(`Cannot create data directory ${dataDir}: ${err.message}. Falling back to in-memory database.`);
      dbFile = ':memory:';
    }
  }

  openConnection(dbFile);
  createTables(db);
  migrateColumns(db);
  seedDefaultSettings(db);
  migrateLegacyConfig();
  removeFlattenedConfigKeys();
  migrateDashboardConfigBlob();   // must run before the default dashboards are put in
  ensureDefaultDashboards();
  // No metric names ship with the app: metrics come from the sources you add. Installs from before
  // that had 35 names put in for them; the ones nothing uses are removed (once).
  removeUnusedSeededMetrics();
  logger.info('Database initialized');
}

/** Creates any table that doesn't exist yet. */
function createTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS history (
      timestamp INTEGER PRIMARY KEY,
      consumption REAL,
      solar REAL,
      battery_charge REAL,
      battery_discharge REAL,
      grid_import REAL,
      grid_export REAL,
      battery_soc REAL,
      daily_consumption REAL,
      daily_solar REAL,
      daily_battery_charge REAL,
      daily_battery_discharge REAL,
      daily_grid_import REAL,
      daily_grid_export REAL
    );
    CREATE INDEX IF NOT EXISTS idx_timestamp ON history(timestamp);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS grid_status (
      timestamp INTEGER PRIMARY KEY,
      state INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_grid_status_state ON grid_status(state);
    CREATE TABLE IF NOT EXISTS generator_status (
      timestamp INTEGER PRIMARY KEY,
      state INTEGER
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS config (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS metrics (
      timestamp INTEGER NOT NULL,
      metric TEXT NOT NULL,
      value REAL,
      PRIMARY KEY (timestamp, metric)
    );
    CREATE INDEX IF NOT EXISTS idx_metrics_metric_ts ON metrics(metric, timestamp);
    CREATE TABLE IF NOT EXISTS latest_metrics (
      metric TEXT PRIMARY KEY,
      value REAL,
      timestamp INTEGER,
      unit TEXT
    );

    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS metrics_5m (
      bucket_start INTEGER NOT NULL,
      metric       TEXT    NOT NULL,
      value_avg    REAL,
      value_min    REAL,
      value_max    REAL,
      value_count  INTEGER NOT NULL CHECK (value_count >= 0),
      PRIMARY KEY (bucket_start, metric)
    );
    CREATE INDEX IF NOT EXISTS idx_metrics_5m_metric_bucket ON metrics_5m(metric, bucket_start);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS recap_cache (
      year        INTEGER PRIMARY KEY,
      computed_at INTEGER NOT NULL,
      inputs_hash TEXT    NOT NULL,
      json        TEXT    NOT NULL
    );
    CREATE TABLE IF NOT EXISTS history_5m (
      bucket_start INTEGER PRIMARY KEY,
      consumption_avg REAL, consumption_min REAL, consumption_max REAL, consumption_count INTEGER NOT NULL CHECK (consumption_count >= 0),
      solar_avg REAL, solar_min REAL, solar_max REAL, solar_count INTEGER NOT NULL CHECK (solar_count >= 0),
      battery_charge_avg REAL, battery_charge_min REAL, battery_charge_max REAL, battery_charge_count INTEGER NOT NULL CHECK (battery_charge_count >= 0),
      battery_discharge_avg REAL, battery_discharge_min REAL, battery_discharge_max REAL, battery_discharge_count INTEGER NOT NULL CHECK (battery_discharge_count >= 0),
      grid_import_avg REAL, grid_import_min REAL, grid_import_max REAL, grid_import_count INTEGER NOT NULL CHECK (grid_import_count >= 0),
      grid_export_avg REAL, grid_export_min REAL, grid_export_max REAL, grid_export_count INTEGER NOT NULL CHECK (grid_export_count >= 0),
      battery_soc_avg REAL, battery_soc_min REAL, battery_soc_max REAL, battery_soc_count INTEGER NOT NULL CHECK (battery_soc_count >= 0),
      daily_consumption_last REAL,
      daily_solar_last REAL,
      daily_battery_charge_last REAL,
      daily_battery_discharge_last REAL,
      daily_grid_import_last REAL,
      daily_grid_export_last REAL
    );
  `);

  // What each finished day's solar was worth, at the prices in force when the day was counted
  // (modules/solarValue.js). Changing prices later does not re-value these days.
  db.exec(`
    CREATE TABLE IF NOT EXISTS savings_daily (
      day TEXT PRIMARY KEY,
      kwh REAL NOT NULL,
      price REAL NOT NULL,
      value REAL NOT NULL,
      method TEXT NOT NULL
    );
  `);

  // PVOutput: uploads waiting to go, what was sent, alerts received and the system's details.
  db.exec(`
    CREATE TABLE IF NOT EXISTS pvoutput_upload_queue (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      date         TEXT NOT NULL,
      time         TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      reason       TEXT,
      status       TEXT DEFAULT 'pending',
      attempts     INTEGER DEFAULT 0,
      created_at   TEXT NOT NULL,
      uploaded_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_pvoutput_queue_date_status ON pvoutput_upload_queue(date, status);

    CREATE TABLE IF NOT EXISTS pvoutput_history (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      date         TEXT NOT NULL,
      time         TEXT NOT NULL,
      energy_gen   INTEGER,
      power_gen    INTEGER,
      energy_con   INTEGER,
      power_con    INTEGER,
      efficiency   REAL,
      temperature  REAL,
      voltage      REAL,
      UNIQUE(date, time)
    );
    CREATE INDEX IF NOT EXISTS idx_pvoutput_history_date ON pvoutput_history(date);

    CREATE TABLE IF NOT EXISTS pvoutput_daily_outputs (
      date         TEXT PRIMARY KEY,
      energy_gen   INTEGER,
      peak_power   INTEGER,
      peak_time    TEXT,
      energy_con   INTEGER,
      temperature_min REAL,
      temperature_max REAL,
      condition    TEXT,
      status       TEXT DEFAULT 'pending',
      attempts     INTEGER DEFAULT 0,
      source       TEXT NOT NULL DEFAULT 'push'
    );

    CREATE TABLE IF NOT EXISTS pvoutput_alerts (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      system_id        TEXT,
      alert_type       INTEGER,
      message          TEXT,
      pvoutput_datetime TEXT,
      received_at      TEXT NOT NULL,
      acknowledged     INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_pvoutput_alerts_type ON pvoutput_alerts(alert_type, acknowledged);

    CREATE TABLE IF NOT EXISTS pvoutput_system (
      system_id    TEXT PRIMARY KEY,
      system_name  TEXT,
      system_size  INTEGER,
      postcode     TEXT,
      install_date TEXT,
      latitude     REAL,
      longitude    REAL,
      status_interval INTEGER,
      fetched_at   TEXT
    );

    -- Daily kWh of each part of a combined total (modules/combinedMetrics.js),
    -- for the Daily and Monthly tables. total = the combined metric, part = a
    -- metric anywhere in its tree.
    CREATE TABLE IF NOT EXISTS combined_part_daily (
      day   TEXT NOT NULL,
      total TEXT NOT NULL,
      part  TEXT NOT NULL,
      kwh   REAL NOT NULL,
      PRIMARY KEY (day, total, part)
    );
  `);
}

/** Adds the columns newer versions use to tables made by older ones. */
function migrateColumns(db) {
  const hasColumn = (tableName, columnName) => db.prepare(`PRAGMA table_info(${tableName})`).all().some(c => c.name === columnName);
  const addColumnIfNotExists = (tableName, columnName, definition) => {
    if (!hasColumn(tableName, columnName)) db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
  };
  migratePowerStatsSchema(db);
  addColumnIfNotExists('latest_metrics', 'unit', 'TEXT');
  addColumnIfNotExists('latest_metrics', 'value_text', 'TEXT');   // text readings ("Battery mode": "Charging")
  addColumnIfNotExists('latest_metrics', 'value_type', "TEXT DEFAULT 'number'");
  addColumnIfNotExists('metrics', 'value_text', 'TEXT');
  addColumnIfNotExists('metrics', 'value_type', "TEXT DEFAULT 'number'");
}

/** Makes sure the settings the app reads exist (empty), and gives the ones with a default their default. */
function seedDefaultSettings(db) {
  const essentialKeys = [
    'ha_devices', 'mqtt_devices', 'modbus_devices', 'dashboard_config',
    'solar_latitude', 'solar_longitude', 'solar_tilt', 'solar_azimuth',
    'solar_capacity_kwp', 'solcast_api_key', 'forecast_enabled',
    'solar_loss_factor', 'solar_install_date', 'solcast_resource_id',
    'forecast_default_source', 'weather_default_source', 'solcast_daily_limit', 'solcast_weather',
    'savings_currency', 'savings_rate', 'savings_solar_metric', 'dashboard_title', 'dashboard_logo', 'dashboard_favicon', 'dashboard_bg_color', 'dashboard_bg_color_light', 'dashboard_bg_color_dark', 'dashboard_bg_image', 'transparent_blocks', 'square_corners', 'glass_cards', 'glass_blur', 'glass_frost', 'desktop_dashboard', 'mobile_dashboard', 'public_dashboards', 'tabs_position',
    'grid_status_entity', 'generator_status_entity', 'all_time_pv_savings_override', 'external_sources', 'external_poll_interval',
    'user_metrics', 'bms_devices', 'dongle_config', 'pvoutput_config', 'pvoutput_stats_cache', 'pvoutput_rate_limit_state',
    'rs232_devices',
    'tuya_devices',
    'tuya_cloud',
    // Dashboard blob split: new granular keys
    'dashboard_layouts', 'dashboard_active',
    // Network
    'network_local_url', 'network_remote_url',
    // Setup wizard
    'setup_wizard_completed'
  ];

  const insertConfig = db.prepare('INSERT OR IGNORE INTO config (key, value) VALUES (?, ?)');
  const updateConfig = db.prepare('UPDATE config SET value = ? WHERE key = ? AND value = ?');

  const seedTransaction = db.transaction(() => {
    for (const key of essentialKeys) insertConfig.run(key, '');
    // Default values
    const defaults = {
      forecast_enabled: 'false',
      forecast_default_source: 'auto',
      weather_default_source: 'auto',
      dashboard_title: '⚡ Epilykos',
      savings_currency: '€',
      savings_rate: '0.30',
      solar_loss_factor: '0.9',
      solar_install_date: localDateString(),
      external_poll_interval: '60'
    };
    // A default only fills a setting that is still empty: nothing someone set is ever overwritten.
    for (const [key, val] of Object.entries(defaults)) updateConfig.run(val, key, '');
  });
  seedTransaction();
}

/** Puts the starter dashboard in when there are no dashboards yet. */
function ensureDefaultDashboards() {
  const dashLayouts = getConfig('dashboard_layouts');
  if (!dashLayouts || dashLayouts === '' || dashLayouts === 'null') {
    const defaultLayouts = JSON.parse(DEFAULT_DASHBOARD_LAYOUTS_JSON);
    setConfig('dashboard_layouts', JSON.stringify(defaultLayouts));
    setConfig('dashboard_active', 'main');
    logger.info('Initialised default dashboard layouts');
  }

  const activeDash = getConfig('dashboard_active');
  if (!activeDash || activeDash === '') {
    setConfig('dashboard_active', 'main');
  }

  // The old single-setting form of the dashboards, still kept for code that reads it.
  const dashConfig = getConfig('dashboard_config');
  if (!dashConfig || dashConfig === '' || dashConfig === 'null') {
    const defaultConfig = { dashboards: JSON.parse(DEFAULT_DASHBOARD_LAYOUTS_JSON), activeDashboard: 'main' };
    setConfig('dashboard_config', JSON.stringify(defaultConfig));
    logger.info('Initialised default dashboard configuration (legacy blob)');
  }
}

// The metric names earlier versions seeded into every install.
const FORMER_SEEDED_METRICS = ['Battery Power', 'Battery Voltage', 'Battery Current', 'Battery Runtime', 'Battery Charge Power',
  'Battery Discharge Power', 'Battery Energy (Capacity)', 'Battery Energy (Charge)', 'Battery Energy (Discharge)', 'Battery SOC',
  'Battery Cell Voltage (Lowest)', 'Battery Cell Voltage (Highest)', 'Battery Cell Voltage (Average)', 'Battery Temperature',
  'Grid Voltage', 'Grid Power', 'Grid Current', 'Grid Energy Import', 'Grid Energy Export', 'Grid Status', 'PV Power', 'PV Voltage',
  'PV Energy Generated', 'PV Current', 'PV Forecast Energy', 'Load Power', 'Load Current', 'Load Energy Consumed', 'Load %',
  'Inverter Status', 'Inverter Temperature', 'Ambient Temperature', 'Load Voltage', 'Grid Frequency', 'Load Frequency'];

/**
 * Remove formerly seeded metric names that are unused: no stored readings and
 * not mentioned in any other config value (sources, roles, dashboards,
 * battery banks...). Runs once; anything in use stays.
 */
function removeUnusedSeededMetrics() {
  if (getConfig('seeded_metrics_cleanup_v1') === 'done') return;
  try {
    const list = JSON.parse(getConfig('user_metrics') || '[]');
    if (Array.isArray(list) && list.length) {
      const seeded = new Set(FORMER_SEEDED_METRICS);
      const others = db.prepare("SELECT key, value FROM config WHERE key NOT IN ('user_metrics', 'seeded_metrics_cleanup_v1')").all();
      const hasData = db.prepare('SELECT 1 FROM latest_metrics WHERE metric = ? UNION SELECT 1 FROM metrics WHERE metric = ? LIMIT 1');
      const used = name => others.some(r => typeof r.value === 'string' && (r.value === name || r.value.includes(JSON.stringify(name))))
        || !!hasData.get(name, name);
      const keep = list.filter(m => !(m && seeded.has(m.name)) || used(m.name));
      if (keep.length !== list.length) {
        setConfig('user_metrics', JSON.stringify(keep));
        logger.info(`Removed ${list.length - keep.length} unused bundled metric names`);
      }
    }
  } catch (e) {
    logger.warn('Could not tidy bundled metric names:', e.message);
  }
  setConfig('seeded_metrics_cleanup_v1', 'done');
}

// The readings the very first versions could map, each in its own setting.
const LEGACY_MAPPED_READINGS = [
  'consumption', 'solar', 'battery_charge', 'battery_discharge',
  'grid_import', 'grid_export', 'battery_soc',
  'daily_consumption', 'daily_solar', 'daily_battery_charge',
  'daily_battery_discharge', 'daily_grid_import', 'daily_grid_export',
  'battery_voltage', 'inverter_temp', 'solar_voltage', 'load_power',
];

/** Collects the old one-setting-per-reading mappings (`<prefix><reading>`) into one object. */
function legacyMappings(prefix) {
  const found = {};
  for (const reading of LEGACY_MAPPED_READINGS) {
    const value = getConfig(`${prefix}${reading}`);
    if (value) found[reading] = value;
  }
  return found;
}

/**
 * The first versions had one Home Assistant and one MQTT connection, spread over many settings.
 * They become one entry in the lists used now (ha_devices, mqtt_devices), and the old settings go.
 */
function migrateLegacyConfig() {
  const haDevicesStr = getConfig('ha_devices');
  const mqttDevicesStr = getConfig('mqtt_devices');

  if (!haDevicesStr || JSON.parse(haDevicesStr || '[]').length === 0) {
    const haUrl = getConfig('ha_url');
    const haToken = getConfig('ha_token');
    const haEnabled = getConfig('ha_enabled') === 'true';
    if (haUrl || haToken) {
      const entities = legacyMappings('ha_entity_');
      const device = {
        name: 'Home Assistant',
        url: haUrl,
        token: haToken,
        enabled: haEnabled,
        poll_interval: 30,
        entities
      };
      setConfig('ha_devices', JSON.stringify([device]));
      db.prepare("DELETE FROM config WHERE key LIKE 'ha_entity_%' OR key IN ('ha_url','ha_token','ha_enabled')").run();
      logger.info('Migrated legacy Home Assistant config to ha_devices array.');
    }
  }

  if (!mqttDevicesStr || JSON.parse(mqttDevicesStr || '[]').length === 0) {
    const brokerUrl = getConfig('mqtt_broker_url');
    const username = getConfig('mqtt_username');
    const password = getConfig('mqtt_password');
    const mqttEnabled = getConfig('mqtt_enabled') === 'true';
    if (brokerUrl) {
      const topics = legacyMappings('mqtt_topic_');
      const device = {
        name: 'MQTT Broker',
        broker: brokerUrl,
        username,
        password,
        enabled: mqttEnabled,
        topics
      };
      setConfig('mqtt_devices', JSON.stringify([device]));
      db.prepare("DELETE FROM config WHERE key LIKE 'mqtt_topic_%' OR key IN ('mqtt_broker_url','mqtt_username','mqtt_password','mqtt_enabled')").run();
      logger.info('Migrated legacy MQTT config to mqtt_devices array.');
    }
  }
}

/**
 * Dashboards used to be one big setting (dashboard_config). Its parts move to their own settings
 * (dashboard_layouts, dashboard_active, backgrounds, default dashboards...) the first time; the old
 * setting is kept, since some code still reads it as a fallback.
 */
function migrateDashboardConfigBlob() {
  const oldBlob = getConfig('dashboard_config');
  if (!oldBlob || oldBlob === '' || oldBlob === 'null') return;

  try {
    const parsed = JSON.parse(oldBlob);
    if (!parsed || typeof parsed !== 'object') return;

    // Only migrate if the new keys are empty (first-run migration)
    const existingLayouts = getConfig('dashboard_layouts');
    if (existingLayouts && existingLayouts !== '' && existingLayouts !== 'null') {
      // Already migrated — skip
      return;
    }

    // Extract dashboards array
    if (parsed.dashboards && Array.isArray(parsed.dashboards)) {
      setConfig('dashboard_layouts', JSON.stringify(parsed.dashboards));
    }

    // Extract activeDashboard
    if (parsed.activeDashboard) {
      setConfig('dashboard_active', parsed.activeDashboard);
    }

    // Extract flat keys from the blob (only if not already set)
    const flatKeys = [
      'desktop_dashboard', 'mobile_dashboard', 'transparent_blocks',
      'dashboard_bg_color_light', 'dashboard_bg_color_dark',
      'dashboard_bg_image', 'grid_status_entity'
    ];
    for (const key of flatKeys) {
      if (parsed[key] !== undefined && parsed[key] !== null) {
        const existing = getConfig(key);
        if (!existing || existing === '') {
          setConfig(key, String(parsed[key]));
        }
      }
    }

    logger.info('Migrated dashboard_config blob to granular keys (old blob preserved for fallback)');
  } catch (err) {
    logger.warn('Failed to migrate dashboard_config blob:', err.message);
  }
}

// How hard SQLite works to keep each write safe on disk, set from SQLITE_SYNCHRONOUS:
//   NORMAL (default)  a power cut can't damage the database, but may lose the last few writes
//   FULL / EXTRA      every write is flushed to disk before it counts (slower, more SD-card wear)
// OFF isn't allowed: it risks a damaged database for a little speed.
const SYNCHRONOUS_MODES = ['NORMAL', 'FULL', 'EXTRA'];
const DEFAULT_SYNCHRONOUS = 'NORMAL';

/** Applies SQLITE_SYNCHRONOUS (see above) to a connection; returns the mode used. */
function applySynchronousMode(handle) {
  const wanted = String(process.env.SQLITE_SYNCHRONOUS || DEFAULT_SYNCHRONOUS).trim().toUpperCase();
  const mode = SYNCHRONOUS_MODES.includes(wanted) ? wanted : DEFAULT_SYNCHRONOUS;
  if (mode !== wanted) {
    logger.warn(`SQLITE_SYNCHRONOUS=${wanted} is not allowed (use ${SYNCHRONOUS_MODES.join('/')}); using ${mode}`);
  }
  handle.pragma(`synchronous = ${mode}`);
  return mode;
}

/** journal_mode + synchronous as SQLite reports them (for /healthz and diagnostics). */
function getDurabilitySettings() {
  const names = { 0: 'OFF', 1: 'NORMAL', 2: 'FULL', 3: 'EXTRA' };
  const handle = getDb();
  return {
    journal_mode: handle.pragma('journal_mode', { simple: true }),
    synchronous: names[handle.pragma('synchronous', { simple: true })] || 'UNKNOWN'
  };
}

/** A setting's value ('' when it isn't set). Saved secrets come back decrypted. */
function getConfig(key) {
  const row = getDb().prepare('SELECT value FROM config WHERE key = ?').get(key);
  if (!row) return '';
  return decryptConfigValue(key, row.value);
}

/** Saves a setting. Secrets (passwords, tokens, API keys) are encrypted before they're written. */
function setConfig(key, value) {
  getDb().prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)').run(key, encryptConfigValue(key, String(value)));
}

// ── Saved secrets, encrypted on disk ───────────────────────────────
// Writing: setConfig encrypts the secret fields of a setting (see encryption.js for which those are).
// Every write goes through setConfig or encryptConfigValue, so nothing is saved in the clear; an
// already-encrypted value ($enc1$...) passes through unchanged.
//
// Reading: getConfig decrypts them, field by field, so one bad field doesn't spoil the rest. A field
// that can't be decrypted (usually a backup restored on another box, with a different key) reads as
// empty, never as its scrambled text: an integration then says "no token" instead of sending
// "$enc1$..." somewhere and failing in a confusing way. Each one is logged once and listed by
// unreadableSecrets() (shown as a notice) until it is saved again.

const SECRET_LABELS = {
  solcast_api_key: 'Solcast API key',
  mqtt_password: 'MQTT password',
  ha_token: 'Home Assistant token',
  pvoutput_config: 'PVOutput API key',
  tuya_cloud: 'Tuya cloud login',
  ha_devices: 'Home Assistant device tokens',
  mqtt_devices: 'MQTT device passwords',
  tuya_devices: 'Tuya device keys',
  cloudflare_tunnel: 'Cloudflare Tunnel token',
  influx_connection: 'InfluxDB password or token',
  notification_channels: 'Notification channel credentials',
  notification_devices: 'Notification devices (subscribe again)',
  notification_vapid: 'Web push keys (made again automatically)'
};
const unreadable = new Map();   // 'key' or 'key.field' -> config key

function noteUnreadable(configKey, field, err) {
  const id = field ? `${configKey}.${field}` : configKey;
  if (!unreadable.has(id)) {
    logger.error(`encryption: '${id}' cannot be decrypted and reads as empty (${err.message}). `
      + 'Its encryption key is not the one that saved it, usually after a backup was restored onto a different box. '
      + 'Enter it again in Settings, or put the old data/encryption-key back.');
  }
  unreadable.set(id, configKey);
}

// After reading `configKey`, forget the ones that read fine this time.
function dropReadable(configKey, stillBad) {
  for (const [id, key] of unreadable) if (key === configKey && !stillBad.has(id)) unreadable.delete(id);
}

/** Labels of the saved secrets that currently cannot be decrypted. */
function unreadableSecrets() {
  return [...new Set(unreadable.values())].map(key => SECRET_LABELS[key] || key);
}

/**
 * Encrypt `strValue` for storage under `key`. Idempotent (existing $enc1$
 * envelopes pass through). Non-secret keys and empty values pass through.
 * Blob keys with unparseable JSON are stored raw + warn (never brick a save).
 */
function encryptConfigValue(key, strValue) {
  const fields = SECRET_FIELDS[key];
  if (fields === undefined || strValue === '') return strValue;
  if (fields.length === 0) {
    // Top-level scalar secret (e.g. solcast_api_key, mqtt_password, ha_token).
    if (isEncrypted(strValue)) return strValue;
    return encryptString(strValue);
  }
  // Blob key (e.g. tuya_devices, ha_devices, pvoutput_config): encrypt
  // matching leaf fields wherever they appear (objects/arrays recursed,
  // case-insensitive — see modules/encryption.js encryptSecretFields).
  let parsed;
  try {
    parsed = JSON.parse(strValue);
  } catch (_) {
    logger.warn(`encryption: config key '${key}' is not JSON — storing raw`);
    return strValue;
  }
  return JSON.stringify(encryptSecretFields(parsed, fields));
}

/**
 * Inverse of encryptConfigValue: decrypt stored `strValue` for `key`.
 * Non-envelopes pass through (partial-migration safety). Per-field try/catch
 * on blob keys: a corrupt/wrong-key field reads as empty without killing the
 * whole read; a scalar that cannot be decrypted reads as empty too (see
 * unreadableSecrets(); use decryptString directly when a throw is wanted).
 */
function decryptConfigValue(key, strValue) {
  const fields = SECRET_FIELDS[key];
  if (fields === undefined || typeof strValue !== 'string' || strValue === '') return strValue;
  const bad = new Set();
  if (fields.length === 0) {
    if (!isEncrypted(strValue)) { dropReadable(key, bad); return strValue; }
    try {
      const plain = decryptString(strValue);
      dropReadable(key, bad);
      return plain;
    } catch (err) {
      noteUnreadable(key, null, err);
      return '';
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(strValue);
  } catch (_) {
    return strValue;
  }
  const wanted = new Set(fields.map((f) => String(f).toLowerCase()));
  decryptLeaves(parsed, wanted, key, bad);
  dropReadable(key, bad);
  return JSON.stringify(parsed);
}

/** Decrypts, in place, every secret field (by name, at any depth) of a parsed setting. */
function decryptLeaves(node, wanted, configKey, bad) {
  if (Array.isArray(node)) {
    // Bare array scalars are never secret leaves (encrypt side only touches
    // keyed leaves) — recurse into objects only.
    for (let i = 0; i < node.length; i++) {
      const v = node[i];
      if (v !== null && typeof v === 'object') decryptLeaves(v, wanted, configKey, bad);
    }
  } else if (node !== null && typeof node === 'object') {
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (v !== null && typeof v === 'object') { decryptLeaves(v, wanted, configKey, bad); continue; }
      if (!wanted.has(String(k).toLowerCase())) continue;
      if (typeof v !== 'string' || !isEncrypted(v)) continue;
      try { node[k] = decryptString(v); }
      catch (err) { noteUnreadable(configKey, k, err); bad.add(`${configKey}.${k}`); node[k] = ''; }
    }
  }
}

/**
 * Encrypts any secret still saved in the clear (from versions before encryption), in one
 * transaction over the config table only. Already-encrypted values are skipped, so running it
 * again changes nothing. Returns { migrated, skipped }.
 */
function migrateSecretsToEncrypted() {
  if (!getDb()) return { migrated: 0, skipped: 0 };
  const selectAll = getDb().prepare('SELECT key, value FROM config');
  const rows = selectAll.all().filter((r) => Object.prototype.hasOwnProperty.call(SECRET_FIELDS, r.key));
  let migrated = 0;
  let skipped = 0;
  const run = getDb().transaction((list) => {
    const write = getDb().prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)');
    for (const { key, value } of list) {
      const fields = SECRET_FIELDS[key];
      let needs = false;
      if (typeof value === 'string' && value !== '') {
        if (fields.length === 0) {
          needs = !isEncrypted(value);
        } else {
          try {
            needs = secretLeafNeedsMigration(JSON.parse(value), new Set(fields.map((f) => String(f).toLowerCase())));
          } catch (_) { needs = false; }
        }
      }
      if (!needs) { skipped++; continue; }
      write.run(key, encryptConfigValue(key, value));
      migrated++;
    }
  });
  run(rows);
  logger.info(`encryption: secrets migration — ${migrated} migrated, ${skipped} already encrypted`);
  return { migrated, skipped };
}

function secretLeafNeedsMigration(node, wanted) {
  if (Array.isArray(node)) {
    return node.some((v) => {
      if (v !== null && typeof v === 'object') return secretLeafNeedsMigration(v, wanted);
      return false; // bare array scalars are not keyed secret leaves
    });
  }
  if (node !== null && typeof node === 'object') {
    return Object.keys(node).some((k) => {
      const v = node[k];
      if (v !== null && typeof v === 'object') return secretLeafNeedsMigration(v, wanted);
      return wanted.has(String(k).toLowerCase())
        && typeof v === 'string' && v !== '' && !isEncrypted(v);
    });
  }
  return false;
}

// ── Metric write queue ─────────────────────────────────────────────
// Sources don't write each reading straight to SQLite: they queue it here, and flushMetrics writes
// the lot in one transaction. That happens every 5 seconds, before anything reads the latest values
// (modules/metrics.js), and at shutdown. Only readings are queued; settings are written at once.
const METRIC_BUFFER_CAP = 500;   // beyond this the oldest queued readings are dropped (and logged)
// A power cut loses at most this much of the readings (EpilykosOS documents this figure).
const METRIC_FLUSH_INTERVAL_MS = 5000;
let metricBuffer = [];
let metricFlushTimer = null;
const flushListeners = new Set();

/**
 * Call `fn(count, rows)` after a batch of readings is stored. `rows` is the stored batch
 * ({ metric, value, value_text, value_type, unit, timestamp (s) }); a listener must not change it.
 * Returns a function that removes the listener.
 */
function onMetricsFlushed(fn) {
  flushListeners.add(fn);
  return () => flushListeners.delete(fn);
}

/** Queues one reading: { metric, value | value_text + value_type, unit, timestamp (s) }. */
function queueMetricWrite(entry) {
  if (!databaseWork.isCurrent()) return;   // from before a restore: it belongs to the old database
  if (!entry || entry.metric === undefined || entry.metric === null) return;
  metricBuffer.push({
    metric: entry.metric,
    value: typeof entry.value === 'number' ? entry.value : null,
    value_text: entry.value_text !== undefined ? entry.value_text : null,
    value_type: entry.value_type !== undefined ? entry.value_type : null,
    unit: entry.unit !== undefined ? entry.unit : null,
    timestamp: (entry.timestamp !== undefined && entry.timestamp !== null)
      ? entry.timestamp : Math.floor(Date.now() / 1000)
  });
  if (metricBuffer.length > METRIC_BUFFER_CAP) {
    const dropped = metricBuffer.length - METRIC_BUFFER_CAP;
    metricBuffer.splice(0, dropped);
    logger.warn(`Metric write buffer overflow: dropped ${dropped} oldest entries (cap ${METRIC_BUFFER_CAP})`);
  }
}

/**
 * Queue one raw source value, classified the way every poller stores it:
 * numeric strings/numbers → `value`; on/off/true/false (and booleans) →
 * value_text with type 'boolean' (lower-cased); anything else → value_text
 * with type 'string'. null/undefined and plain objects are ignored.
 */
function queueMetricValue(metric, rawValue, timestamp, unit) {
  if (rawValue === null || rawValue === undefined) return;
  if (typeof rawValue === 'object' && !Array.isArray(rawValue)) return;
  const extra = (unit !== undefined && unit !== null) ? { unit } : {};
  const num = parseFloat(rawValue);
  if (!isNaN(num) && num === Number(rawValue)) {
    queueMetricWrite({ metric, value: num, timestamp, ...extra });
    return;
  }
  const strVal = typeof rawValue === 'boolean' ? String(rawValue) : String(rawValue).trim();
  const lower = strVal.toLowerCase();
  const isBool = typeof rawValue === 'boolean' || lower === 'on' || lower === 'off' || lower === 'true' || lower === 'false';
  queueMetricWrite({
    metric,
    value: null,
    value_text: isBool ? lower : strVal,
    value_type: isBool ? 'boolean' : 'string',
    timestamp,
    ...extra
  });
}

/** Queue a battery's reading. Text stays text: a firmware version "15.40" is not the number 15.4. */
function queueBatteryValue(metric, value, timestamp, unit) {
  if (typeof value === 'string') queueMetricWrite({ metric, value_text: value, value_type: 'string', timestamp, unit });
  else queueMetricValue(metric, value, timestamp, unit);
}

/**
 * Writes every queued reading in one transaction: into the history (metrics) and as the latest
 * value (latest_metrics). Returns how many were written. A failed write keeps the queue intact.
 */
function flushMetrics() {
  if (metricBuffer.length === 0) return 0;
  const batch = metricBuffer;
  const dbm = getDb();
  const metricInsert = dbm.prepare('INSERT OR IGNORE INTO metrics (timestamp, metric, value) VALUES (?, ?, ?)');
  const metricInsertText = dbm.prepare('INSERT OR IGNORE INTO metrics (timestamp, metric, value_text, value_type) VALUES (?, ?, ?, ?)');
  const latestUpsert = dbm.prepare('INSERT OR REPLACE INTO latest_metrics (metric, value, timestamp) VALUES (?, ?, ?)');
  const latestUpsertText = dbm.prepare('INSERT OR REPLACE INTO latest_metrics (metric, value_text, value_type, timestamp) VALUES (?, ?, ?, ?)');
  const latestUpsertUnit = dbm.prepare('INSERT OR REPLACE INTO latest_metrics (metric, value, timestamp, unit) VALUES (?, ?, ?, ?)');
  const latestUpsertTextUnit = dbm.prepare('INSERT OR REPLACE INTO latest_metrics (metric, value_text, value_type, timestamp, unit) VALUES (?, ?, ?, ?, ?)');
  const runBatch = dbm.transaction((rows) => {
    for (const e of rows) {
      if (e.value !== null) {
        metricInsert.run(e.timestamp, e.metric, e.value);
        if (e.unit !== null && e.unit !== undefined) latestUpsertUnit.run(e.metric, e.value, e.timestamp, e.unit);
        else latestUpsert.run(e.metric, e.value, e.timestamp);
      } else {
        metricInsertText.run(e.timestamp, e.metric, e.value_text, e.value_type);
        if (e.unit !== null && e.unit !== undefined) latestUpsertTextUnit.run(e.metric, e.value_text, e.value_type, e.timestamp, e.unit);
        else latestUpsertText.run(e.metric, e.value_text, e.value_type, e.timestamp);
      }
    }
  });
  runBatch(batch);
  metricBuffer = []; // synchronous transaction: keep the batch intact on failure
  if (flushListeners.size) {
    // After the flush returns, so a listener never slows or breaks the write.
    setImmediate(() => { for (const fn of flushListeners) { try { fn(batch.length, batch); } catch (_) { /* a listener must not break storage */ } } });
  }
  return batch.length;
}

/** The same as flushMetrics (the name shutdown code and tests use). */
function flushSync() {
  return flushMetrics();
}

function clearMetricBuffer() {
  const n = metricBuffer.length;
  metricBuffer = [];
  return n;
}

function getMetricBufferSize() {
  return metricBuffer.length;
}

/** Starts writing the queue every 5 seconds. */
function startMetricAutoFlush(intervalMs = METRIC_FLUSH_INTERVAL_MS) {
  if (metricFlushTimer) return metricFlushTimer;
  metricFlushTimer = setInterval(() => {
    try { flushMetrics(); } catch (err) { logger.warn('Metric auto-flush failed:', err.message); }
  }, intervalMs);
  if (typeof metricFlushTimer.unref === 'function') metricFlushTimer.unref();
  return metricFlushTimer;
}

function stopMetricAutoFlush() {
  if (metricFlushTimer) { clearInterval(metricFlushTimer); metricFlushTimer = null; }
}

/**
 * Settings pages receive saved secrets still encrypted ($enc1$…) and send
 * them back as-is when a Test / Fetch button is pressed. Swap such a value
 * for the real secret, but only when it's one this server stored under one
 * of `configKeys`; anything else passes through untouched.
 * @param {*} value - value from a request body
 * @param {string[]} configKeys - config keys whose stored secrets may match
 */
function resolveStoredSecret(value, configKeys) {
  if (typeof value !== 'string' || !isEncrypted(value)) return value;
  for (const key of configKeys) {
    const row = getDb().prepare('SELECT value FROM config WHERE key = ?').get(key);
    if (row && typeof row.value === 'string' && row.value.includes(value)) {
      try { return decryptString(value); } catch (err) { noteUnreadable(key, null, err); return ''; }
    }
  }
  return value;
}

module.exports = {
  onMetricsFlushed,
  openPreparedDatabase,
  DEFAULT_DASHBOARD_LAYOUTS_JSON,
  initializeDatabase,
  migratePowerStatsSchema,
  resolveStoredSecret,
  unreadableSecrets,
  getConfig,
  setConfig,
  encryptConfigValue,
  migrateSecretsToEncrypted,
  getDb,
  getDurabilitySettings,
  DB_PATH,
  queueMetricWrite,
  queueMetricValue,
  queueBatteryValue,
  flushMetrics,
  flushSync,
  clearMetricBuffer,
  getMetricBufferSize,
  startMetricAutoFlush,
  stopMetricAutoFlush,
  METRIC_BUFFER_CAP,
  METRIC_FLUSH_INTERVAL_MS
};
