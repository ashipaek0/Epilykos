/**
 * The app's logger (winston). Every line goes to the console, to the in-memory buffer behind Settings → Logs
 * (modules/logBuffer.js), and, unless LOG_TO_FILE=false, to a daily log file in logs/.
 *
 * Use `logger` directly, or getLogger('name') for lines tagged with where they came from. The level starts at
 * LOG_LEVEL (info by default) and can be changed at run time with setLevel().
 */
const winston = require('winston');
const DailyRotateFile = require('winston-daily-rotate-file');
const path = require('path');
const fs = require('fs');
const logBuffer = require('./logBuffer');

// File logging is on by default (Docker Compose deployments read logs/).
// LOG_TO_FILE=false logs to stdout/stderr only and never touches the
// filesystem — required for a read-only container root (EpilykosOS, where
// journald collects stdout). LOG_DIR overrides the log directory.
const logToFile = !/^(false|0|no|off)$/i.test(String(process.env.LOG_TO_FILE ?? 'true'));
const logDir = process.env.LOG_DIR ? path.resolve(process.env.LOG_DIR) : path.join(__dirname, '../logs');
if (logToFile && !fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });

// Determine log level from environment
const logLevel = process.env.LOG_LEVEL || 'info';

// winston only merges object/Error extra args into the log entry; primitive
// extras such as logger.warn('Save failed:', err.message) are dropped. Append
// them to the message so the reason is never lost.
const SPLAT = Symbol.for('splat');
const appendPrimitiveArgs = winston.format((info) => {
  const extras = info[SPLAT];
  if (Array.isArray(extras)) {
    const primitives = extras.filter(a => a === null || (typeof a !== 'object' && typeof a !== 'function'));
    if (primitives.length) info.message = `${info.message} ${primitives.map(String).join(' ')}`;
  }
  return info;
});

// Every transport hides secrets, not only Settings → Logs: the log file and `docker logs` are
// read by whoever reads the box, and a request line or a debug line can carry a token.
// (Values from the saved settings are registered by routes/logs.js; token shapes always match.)
const hideSecrets = winston.format((info) => {
  for (const key of Object.keys(info)) {
    if (key === 'level' || typeof info[key] !== 'string') continue;
    info[key] = logBuffer.redact(info[key]);
  }
  return info;
});

// Define custom format for console (pretty)
// Colour codes only when a human is watching a terminal; journald and
// `docker logs` capture plain text.
const consoleFormat = winston.format.combine(
  hideSecrets(),
  ...(process.stdout.isTTY ? [winston.format.colorize()] : []),
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.printf(({ timestamp, level, message, ...meta }) => {
    let metaStr = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
    return `${timestamp} [${level}]: ${message}${metaStr}`;
  })
);

// File format (JSON for structured logging)
const fileFormat = winston.format.combine(
  hideSecrets(),
  winston.format.timestamp(),
  winston.format.json()
);

// Create logger
const logger = winston.createLogger({
  level: logLevel,
  format: appendPrimitiveArgs(),
  levels: winston.config.npm.levels,
  transports: [
    // Rotating file transport (disabled with LOG_TO_FILE=false)
    ...(logToFile ? [new DailyRotateFile({
      filename: path.join(logDir, 'energy-dashboard-%DATE%.log'),
      datePattern: 'YYYY-MM-DD',
      maxSize: '20m',
      maxFiles: '14d',
      format: fileFormat,
      level: logLevel
    })] : []),
    // Console transport (always, but with level)
    new winston.transports.Console({
      format: consoleFormat,
      level: logLevel
    }),
    // Last few thousand lines in memory for Settings → Logs (secrets removed).
    new logBuffer.BufferTransport({ format: winston.format.timestamp() })
  ]
});
logBuffer.captureConsole();

/**
 * Change the level while running (Settings → Logs). The logger and every
 * transport take it at once; the caller saves it.
 */
const LEVELS = ['error', 'warn', 'info', 'http', 'debug'];
function setLevel(level) {
  if (!LEVELS.includes(level)) throw new Error(`unknown log level ${level}`);
  logger.level = level;
  for (const t of logger.transports) t.level = level;
  return level;
}

// Helper to log HTTP requests (morgan stream)
logger.stream = {
  write: (message) => {
    logger.http(message.trim());
  }
};

// Export a child logger factory for modules
function getLogger(moduleName) {
  return logger.child({ module: moduleName });
}

module.exports = { logger, getLogger, logToFile, logDir, setLevel, LEVELS, envLevel: logLevel };
