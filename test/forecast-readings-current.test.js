'use strict';
const checks = require('./_checks');
/**
 * The forecast readings stay current with no dashboard open, so an automation can use them:
 * - forecast_solar_today is published again, with a fresh time, every time the remaining solar is (once a minute at
 *   most), also when the day's total was kept from an earlier, fuller forecast;
 * - the server asks for the forecast in the background every 15 minutes (it is cached for three hours, so this adds no
 *   Solcast requests).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const database = require('../modules/database');
const FR = require('../modules/forecastRemaining');
const solar = require('../modules/solar');

const queued = [];
database.queueMetricValue = (name, value, ts) => queued.push([name, value, ts]);

// Today, every hour from 06:00 to 18:00 at 1 kW: periods ending 07:00 ... 18:00.
const day = new Date(); day.setHours(0, 0, 0, 0);
const at = (h, m = 0) => day.getTime() + (h * 60 + m) * 60000;
const periods = from => Array.from({ length: 18 - from }, (_, i) => ({ period_end: new Date(at(from + i + 1)).toISOString(), period: 'PT1H', pv_estimate: 1 }));

FR.resetForecastRemaining();
FR.publishForecastRemaining({ hourly: periods(6) }, at(8));
assert.deepStrictEqual(queued.filter(q => q[0] === FR.TODAY_METRIC).map(q => q[1]), [12], 'the whole day, from a forecast with the morning in it');

// Later the forecast only covers what is left of the day: the total stays 12, but is published again, at the new time.
queued.length = 0;
FR.publishForecastRemaining({ hourly: periods(13) }, at(13, 30));
const today = queued.filter(q => q[0] === FR.TODAY_METRIC);
assert.deepStrictEqual(today.map(q => q[1]), [12], 'the fuller total is kept');
assert.strictEqual(today[0][2], Math.floor(at(13, 30) / 1000), 'with a fresh time, so it never looks stale');
assert.deepStrictEqual(queued.filter(q => q[0] === FR.METRIC).map(q => q[1]), [4.5], 'and the remaining solar alongside it');

// A forecast that starts after the morning on a new day is still published once (better than nothing).
FR.resetForecastRemaining(); queued.length = 0;
FR.publishForecastRemaining({ hourly: periods(13) }, at(13, 30));
assert.deepStrictEqual(queued.filter(q => q[0] === FR.TODAY_METRIC).map(q => q[1]), [5]);
queued.length = 0;
FR.publishForecastRemaining({ hourly: periods(14) }, at(14, 30));
assert.deepStrictEqual(queued.filter(q => q[0] === FR.TODAY_METRIC).map(q => q[1]), [5], 'and kept current after that');

// The background refresh: started with the server, every 15 minutes.
assert.strictEqual(solar.FORECAST_REFRESH_MS, 15 * 60 * 1000);
assert.strictEqual(typeof solar.startForecastRefresh, 'function');
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
assert.match(server, /require\('\.\/modules\/solar'\)\.startForecastRefresh\(\)/, 'the server starts it');

console.log('ok - the forecast readings stay current with no dashboard open');
checks.done();
