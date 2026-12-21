'use strict';
/**
 * The OpenAPI 3.1 description of API v1 (routes/v1.js), served at /api/v1/openapi.json.
 * test/api-v1.test.js checks that every route here exists there and the other way round.
 *
 * @module modules/apiV1Spec
 */

const ref = name => ({ $ref: `#/components/schemas/${name}` });
const json = schema => ({ content: { 'application/json': { schema } } });
const ok = (schema, description = 'OK') => ({ description, ...json(schema) });
const obj = (properties, required) => ({ type: 'object', properties, ...(required ? { required } : {}) });
const err = description => ({ description, ...json(ref('Error')) });
const pathParam = (name, description) => ({ name, in: 'path', required: true, description, schema: { type: 'string' } });
const query = (name, description, schema) => ({ name, in: 'query', required: false, description, schema });
const idParam = { name: 'id', in: 'path', required: true, description: 'Automation id', schema: { type: 'integer', minimum: 1 } };

const COMMON = { 401: err('No API token or session (code unauthenticated), or a revoked token (invalid_token)'), 403: err('This token may not do this (code forbidden)') };
const op = (summary, extra) => ({ summary, ...extra, responses: { ...extra.responses, ...COMMON } });
const automationReply = ok(obj({ automation: ref('Automation') }, ['automation']));
const locked = err('Changes are locked: unlock on the Controls page, or use a control or admin token');

function spec() {
  let version = '0';
  try { version = require('./version').appVersion() || version; } catch (_) { /* unknown */ }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Epilykos API',
      version: '1',
      description:
        'The public API of an Epilykos box. Authenticate with an API token from Settings → Security → API tokens ' +
        '(Authorization: Bearer ekt_…). Replies are JSON objects; times are ISO 8601 UTC; errors are ' +
        '{ error, code }. Changes go through the same safety checks as the web pages and are logged. ' +
        `This box runs Epilykos ${version}.`,
    },
    servers: [{ url: '/api/v1' }],
    security: [{ token: [] }],
    paths: {
      '/': { get: op('About this box and the caller', { responses: { 200: ok(ref('About')) } }) },
      '/openapi.json': { get: op('This description', { responses: { 200: ok({ type: 'object' }) } }) },
      '/readings': {
        get: op('Every current reading', {
          parameters: [query('names', 'Only these readings, comma-separated', { type: 'string' })],
          responses: { 200: ok(obj({ readings: { type: 'array', items: ref('Reading') } }, ['readings'])) },
        }),
      },
      '/readings/{name}': {
        get: op('One current reading', {
          parameters: [pathParam('name', 'Reading name')],
          responses: { 200: ok(obj({ reading: ref('Reading') }, ['reading'])), 404: err('No such reading') },
        }),
      },
      '/readings/{name}/history': {
        get: op('A reading over time', {
          parameters: [
            pathParam('name', 'Reading name'),
            query('hours', 'How far back (default 24)', { type: 'integer', minimum: 1, maximum: 8760 }),
            query('maxPoints', 'Thin the series to about this many points', { type: 'integer', minimum: 10, maximum: 100000 }),
          ],
          responses: {
            200: ok(obj({
              name: { type: 'string' }, unit: { type: ['string', 'null'] },
              from: { type: 'string', format: 'date-time' }, to: { type: 'string', format: 'date-time' },
              points: { type: 'array', items: obj({ time: { type: 'string', format: 'date-time' }, value: {} }) },
            }, ['name', 'points'])),
            400: err('Bad hours or maxPoints'), 404: err('No such reading'),
          },
        }),
      },
      '/devices': {
        get: op('Devices with settings that can be changed', {
          responses: { 200: ok(obj({ devicesWritable: { type: 'boolean', description: '"Allow device changes" on the Controls page' }, devices: { type: 'array', items: ref('Device') } })) },
        }),
      },
      '/devices/changes': {
        get: op('The change log: every device change and automation change, refused ones included', {
          parameters: [query('limit', 'How many (default 100)', { type: 'integer', minimum: 1, maximum: 500 })],
          responses: { 200: ok(obj({ changes: { type: 'array', items: ref('Change') } })) },
        }),
      },
      '/devices/{device}/settings/{setting}': {
        get: op('Read a setting from the device now', {
          parameters: [pathParam('device', 'Device name'), pathParam('setting', 'Setting name')],
          responses: {
            200: ok(obj({ device: { type: 'string' }, setting: { type: 'string' }, value: {}, inRange: { type: 'boolean' }, time: { type: 'string', format: 'date-time' } })),
            404: err('No such device or setting'), 502: err('The device did not answer'),
          },
        }),
        put: op('Change a setting', {
          description: 'Read the setting first and send that value as expected: the change is refused if it has changed since. ' +
            'The value must be within the setting\'s range and step; it is read back after writing.',
          parameters: [pathParam('device', 'Device name'), pathParam('setting', 'Setting name')],
          requestBody: { required: true, ...json(obj({ value: {}, expected: {} }, ['value'])) },
          responses: {
            200: ok(obj({ success: { type: 'boolean' }, device: { type: 'string' }, setting: { type: 'string' }, value: {}, unchanged: { type: 'boolean' } })),
            400: err('No value'), 404: err('No such device or setting'), 409: err('Refused (out of range, changed since read: code changed_since_read)'),
            423: locked, 502: err('Sent, but the device did not confirm it (code not_confirmed)'),
          },
        }),
      },
      '/automations': {
        get: op('Every automation', { responses: { 200: ok(obj({ paused: { type: 'boolean' }, automations: { type: 'array', items: ref('Automation') } })) } }),
        post: op('Make an automation', {
          requestBody: { required: true, ...json(ref('AutomationDefinition')) },
          responses: { 201: automationReply, 400: err('Not a valid definition (errors lists why)'), 423: locked },
        }),
      },
      '/automations/targets': {
        get: op('What a step can change, and the readings a condition can use', {
          responses: { 200: ok(obj({ targets: { type: 'array', items: { type: 'object' } }, readings: { type: 'array', items: ref('Reading') } })) },
        }),
      },
      '/automations/runs': {
        get: op('Recent automation runs', {
          parameters: [query('limit', 'How many (default 100)', { type: 'integer', minimum: 1, maximum: 500 }), query('id', 'One automation only', { type: 'integer', minimum: 1 })],
          responses: { 200: ok(obj({ runs: { type: 'array', items: { type: 'object' } } })) },
        }),
      },
      '/automations/validate': {
        post: op('Check a definition; saves nothing', {
          requestBody: { required: true, ...json(ref('AutomationDefinition')) },
          responses: { 200: ok(obj({ ok: { type: 'boolean' }, errors: { type: 'array', items: { type: 'string' } } })) },
        }),
      },
      '/automations/dry-run': {
        post: op('What a definition would do right now; sends nothing', {
          requestBody: { required: true, ...json(ref('AutomationDefinition')) },
          responses: { 200: ok(obj({ dryRun: { type: 'object' } })), 400: err('Not a valid definition') },
        }),
      },
      '/automations/pause': { post: op('Stop every automation', { responses: { 200: ok(obj({ paused: { type: 'boolean' } })) } }) },
      '/automations/unpause': { post: op('Start automations again', { responses: { 200: ok(obj({ paused: { type: 'boolean' } })), 423: locked } }) },
      '/automations/{id}': {
        get: op('One automation', { parameters: [idParam], responses: { 200: automationReply, 404: err('No such automation') } }),
        put: op('Replace an automation\'s definition', {
          parameters: [idParam], requestBody: { required: true, ...json(ref('AutomationDefinition')) },
          responses: { 200: automationReply, 400: err('Not a valid definition'), 404: err('No such automation'), 423: locked },
        }),
        delete: op('Delete an automation', { parameters: [idParam], responses: { 200: ok(obj({ deleted: { type: 'boolean' }, id: { type: 'integer' } })), 404: err('No such automation') } }),
      },
      '/automations/{id}/enable': { post: op('Turn on', { parameters: [idParam], responses: { 200: automationReply, 404: err('No such automation'), 423: locked } }) },
      '/automations/{id}/disable': { post: op('Turn off', { parameters: [idParam], responses: { 200: automationReply, 404: err('No such automation') } }) },
      '/automations/{id}/suspend': {
        post: op('Suspend for some hours, or until resumed', {
          parameters: [idParam],
          requestBody: { required: false, ...json(obj({ hours: { type: 'number', exclusiveMinimum: 0, maximum: 72, default: 1 }, untilResumed: { type: 'boolean' } })) },
          responses: { 200: automationReply, 400: err('Bad hours'), 404: err('No such automation') },
        }),
      },
      '/automations/{id}/resume': { post: op('End a suspension', { parameters: [idParam], responses: { 200: automationReply, 404: err('No such automation') } }) },
      '/card-types': {
        get: op('Dashboard card types: what each shows, where it goes and its default size', {
          parameters: [query('group', 'Only one group, such as "Gauges and bars"', { type: 'string' })],
          responses: { 200: ok(obj({ cardTypes: { type: 'array', items: obj({ type: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' }, group: { type: 'string' }, placement: { enum: ['dashboard', 'controls'] }, agents: { type: 'boolean', description: 'false: add it in the layout editor' }, defaultSize: obj({ w: { type: 'integer' }, h: { type: 'integer' } }), recommendedSize: obj({ w: { type: 'integer' }, h: { type: 'integer' } }), minSize: obj({ w: { type: ['integer', 'null'] }, h: { type: ['integer', 'null'] } }, 'Smallest size, measured in a browser, at which the card shows everything (warned below)') }) }, grid: { type: 'string' }, sizes: { type: 'string' } })) },
        }),
      },
      '/card-types/{type}': {
        get: op('One card type with its options (JSON Schema; x-metric marks an option that names a reading) and an example', {
          parameters: [pathParam('type', 'Card type, such as gauge-card')],
          responses: { 200: ok(obj({ cardType: { type: 'object' } })), 404: err('No such card type') },
        }),
      },
      '/cards/check': {
        post: op('Check a card against the catalog and the readings there are; saves nothing', {
          requestBody: { required: true, ...json(obj({ card: obj({ type: { type: 'string' }, config: { type: 'object' } }, ['type']), placement: { enum: ['dashboard', 'controls'], default: 'dashboard' } }, ['card'])) },
          responses: {
            200: ok(obj({ ok: { type: 'boolean' }, errors: { type: 'array', items: obj({ path: { type: 'string' }, problem: { type: 'string' } }) }, warnings: { type: 'array', items: { type: 'object' } }, readings: { type: 'array', items: { type: 'string' } } })),
            400: err('Bad placement'),
          },
        }),
      },
      '/dashboards': {
        get: op('The dashboards: id, name, how many cards, and whether visitors can see it', { responses: { 200: ok(obj({ dashboards: { type: 'array', items: obj({ id: { type: 'string' }, name: { type: 'string' }, cards: { type: 'integer' }, visibleToVisitors: { type: 'boolean' }, grid: { type: 'object' } }) } })) } }),
      },
      '/dashboards/{id}': {
        get: op('One dashboard with its cards, to base a draft on', { parameters: [pathParam('id', 'Dashboard id')], responses: { 200: ok(obj({ dashboard: { type: 'object' } })), 404: err('No such dashboard') } }),
      },
      '/dashboard-drafts': {
        get: op('Dashboard drafts waiting for a person to publish them', { responses: { 200: ok(obj({ drafts: { type: 'array', items: { type: 'object' } } })) } }),
        post: op('Make a dashboard draft. Every card is checked against the card catalog and the readings; cards without a place are laid out in order at their recommended sizes', {
          requestBody: { required: true, ...json(ref('DraftInput')) },
          responses: { 201: ok(ref('DraftReply')), 400: err('A card is wrong (errors lists each one with its card index)'), 409: err('Too many drafts (code too_many)') },
        }),
      },
      '/dashboard-drafts/{id}': {
        get: op('One draft', { parameters: [pathParam('id', 'Draft id')], responses: { 200: ok(ref('DraftReply')), 404: err('No such draft') } }),
        put: op('Replace a draft', { parameters: [pathParam('id', 'Draft id')], requestBody: { required: true, ...json(ref('DraftInput')) }, responses: { 200: ok(ref('DraftReply')), 400: err('A card is wrong'), 404: err('No such draft') } }),
        delete: op('Discard a draft', { parameters: [pathParam('id', 'Draft id')], responses: { 200: ok(obj({ deleted: { type: 'boolean' }, id: { type: 'string' } })), 404: err('No such draft') } }),
      },
      '/dashboard-drafts/{id}/publish': {
        post: op('Publish a draft: a person signed in only, never an API token. Adds it as a dashboard (hidden from visitors until Settings shows it), or puts it in place of the one it replaces, which is kept', {
          parameters: [pathParam('id', 'Draft id')],
          responses: { 200: ok(obj({ dashboardId: { type: 'string' }, replaced: { type: 'boolean' } })), 404: err('No such draft'), 409: err('A card is no longer valid') },
        }),
      },
      '/dashboard-history': {
        get: op('Dashboards that publishing replaced, newest first, to put back', { responses: { 200: ok(obj({ versions: { type: 'array', items: obj({ id: { type: 'string' }, savedAt: { type: 'string', format: 'date-time' }, reason: { type: 'string' }, dashboardId: { type: 'string' }, name: { type: 'string' }, cards: { type: 'integer' } }) } })) } }),
      },
      '/dashboard-history/{id}/restore': {
        post: op('Put an earlier version back: a person signed in only', { parameters: [pathParam('id', 'Version id')], responses: { 200: ok(obj({ dashboardId: { type: 'string' } })), 404: err('No such version') } }),
      },
      '/card-looks': {
        get: op('The colour palette (each colour checked on a light and a dark card), the rules for colours, and the look options of cards and dashboards', { responses: { 200: ok(obj({ palette: { type: 'array', items: obj({ name: { type: 'string' }, hex: { type: 'string' }, use: { type: 'string' }, contrast: obj({ light: { type: 'number' }, dark: { type: 'number' } }) }) }, cardBackground: { type: 'object' }, rules: { type: 'array', items: { type: 'string' } }, cardOptions: { type: 'object' }, dashboardOptions: { type: 'object' } })) } }),
      },
      '/dashboards/{id}/sketch': {
        get: op('A sketch of a dashboard\'s layout: a map in characters with a legend (format=text, the default) or a picture (format=svg), and its problems', {
          parameters: [pathParam('id', 'Dashboard id'), query('format', 'text or svg', { enum: ['text', 'svg'] })],
          responses: { 200: { description: 'The sketch', content: { 'application/json': { schema: obj({ sketch: { type: 'string' }, problems: { type: 'array', items: { type: 'object' } } }) }, 'image/svg+xml': { schema: { type: 'string' } } } }, 404: err('No such dashboard') },
        }),
      },
      '/dashboard-drafts/{id}/sketch': {
        get: op('A sketch of a draft\'s layout, the same as for a dashboard: overlaps, cards past the edge, cards too small, holes', {
          parameters: [pathParam('id', 'Draft id'), query('format', 'text or svg', { enum: ['text', 'svg'] })],
          responses: { 200: { description: 'The sketch', content: { 'application/json': { schema: obj({ sketch: { type: 'string' }, problems: { type: 'array', items: { type: 'object' } } }) }, 'image/svg+xml': { schema: { type: 'string' } } } }, 404: err('No such draft') },
        }),
      },
      '/notices': { get: op('Warnings the box is showing', { responses: { 200: ok(obj({ notices: { type: 'array', items: ref('Notice') } })) } }) },
      '/health': {
        get: op('Setup checks, notices and how fresh the readings are', {
          responses: {
            200: ok(obj({
              attention: { type: 'integer' },
              checks: { type: 'array', items: obj({ id: { type: 'string' }, level: { enum: ['ok', 'warn', 'fail'] }, title: { type: 'string' }, detail: { type: ['string', 'null'] }, fix: { type: ['string', 'null'] }, dismissed: { type: 'boolean' } }) },
              notices: { type: 'array', items: ref('Notice') },
              newestReading: { type: ['string', 'null'], format: 'date-time' },
              newestReadingAgeSeconds: { type: ['integer', 'null'] },
              automationsPaused: { type: 'boolean' },
              devicesWritable: { type: 'boolean' },
            })),
          },
        }),
      },
    },
    components: {
      securitySchemes: { token: { type: 'http', scheme: 'bearer', description: 'An API token (ekt_…). Its scope (read, control, admin) decides what it may change.' } },
      schemas: {
        Error: obj({ error: { type: 'string' }, code: { type: 'string', description: 'unauthenticated, invalid_token, forbidden, not_found, invalid, invalid_json, locked, device_changes_off, refused, changed_since_read, not_confirmed, device_error, internal' } }, ['error']),
        About: obj({
          apiVersion: { const: 1 }, appVersion: { type: ['string', 'null'] }, time: { type: 'string', format: 'date-time' },
          timeZone: { type: 'string' }, caller: obj({ via: { enum: ['token', 'session'] }, name: { type: 'string' }, scope: { enum: ['read', 'control', 'admin'] } }),
        }),
        Reading: obj({
          name: { type: 'string' }, value: { description: 'A number, or text when type is text' }, type: { type: 'string' },
          unit: { type: ['string', 'null'] }, time: { type: ['string', 'null'], format: 'date-time' }, ageSeconds: { type: ['integer', 'null'] },
        }, ['name', 'value']),
        Device: obj({
          name: { type: 'string' }, kind: { type: 'string' }, profile: { type: ['string', 'null'] }, profileName: { type: ['string', 'null'] }, note: { type: ['string', 'null'] },
          settings: { type: 'array', items: obj({
            name: { type: 'string' }, label: { type: 'string' }, description: { type: 'string' }, type: { type: 'string' }, unit: { type: 'string' },
            min: { type: 'number' }, max: { type: 'number' }, step: { type: 'number' }, allowed: {}, labels: {}, writable: { type: 'boolean' }, blockedReason: { type: 'string' },
          }) },
        }),
        Change: obj({
          time: { type: 'string', format: 'date-time' }, source: { type: 'string' }, device: { type: ['string', 'null'] }, setting: { type: ['string', 'null'] },
          label: { type: ['string', 'null'] }, from: { type: ['string', 'null'] }, to: { type: ['string', 'null'] }, outcome: { type: 'string' }, detail: { type: ['string', 'null'] },
        }),
        Notice: obj({ id: { type: 'string' }, severity: { type: 'string' }, message: { type: 'string' } }),
        DraftInput: obj({
          name: { type: 'string', maxLength: 60 },
          cards: { type: 'array', maxItems: 60, items: obj({ type: { type: 'string' }, config: { type: 'object' }, gridX: { type: 'integer' }, gridY: { type: 'integer' }, gridW: { type: 'integer' }, gridH: { type: 'integer' } }, ['type']), description: 'Cards, in reading order. Types and options from /card-types.' },
          grid: obj({ columns: { enum: [12, 24, 60] }, gap: { type: 'integer', minimum: 0, maximum: 24 } }),
          appearance: { type: 'object', description: 'The dashboard\'s own look: see dashboardOptions in /card-looks' },
          replaces: { type: 'string', description: 'Id of the dashboard this draft is meant to replace when published' },
          note: { type: 'string', maxLength: 500, description: 'For the person who will publish it' },
        }, ['name', 'cards']),
        DraftReply: obj({ draft: { type: 'object' }, previewUrl: { type: 'string', description: 'Where a signed-in person sees and publishes it' }, warnings: { type: 'array', items: { type: 'object' } } }),
        AutomationDefinition: {
          type: 'object',
          description: 'name, enabled, join (all|any), for_s, max_age_s, window {from,to,days}, when [conditions], then [steps], else [steps]. ' +
            'Condition: {type:"metric", metric, operator: gt|gte|lt|lte|eq|neq, value, hysteresis?, max_age_s?} or {type:"time", from:"HH:MM", to:"HH:MM", days?}. ' +
            'Step: {target:{source,device,entity}, op: on|off|set, value?}; {target, op: lower|raise, by, limit, every_s, only?}; ' +
            '{target, op: keep_under, metric, max, margin?, negative?, low, high, step_down?, step_up?, every_s?}. Targets come from /automations/targets.',
          properties: {
            name: { type: 'string' }, enabled: { type: 'boolean' }, join: { enum: ['all', 'any'] }, for_s: { type: 'number' }, max_age_s: { type: 'number' },
            window: obj({ from: { type: 'string' }, to: { type: 'string' }, days: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 } } }),
            when: { type: 'array', items: { type: 'object' } }, then: { type: 'array', items: { type: 'object' } }, else: { type: 'array', items: { type: 'object' } },
          },
          required: ['name', 'when', 'then'],
        },
        Automation: obj({
          id: { type: 'integer' }, name: { type: 'string' }, enabled: { type: 'boolean' }, suspended: { type: 'boolean' },
          suspendedUntil: { type: ['string', 'null'], format: 'date-time' }, suspendedUntilResumed: { type: 'boolean' },
          state: { type: ['object', 'null'], properties: { active: { type: 'boolean' }, branch: { type: ['string', 'null'] }, note: { type: 'string' }, waiting: { type: 'boolean' }, inActiveHours: { type: ['boolean', 'null'] } } },
          definition: ref('AutomationDefinition'), createdAt: { type: ['string', 'null'] }, updatedAt: { type: ['string', 'null'] }, updatedBy: { type: ['string', 'null'] },
        }),
      },
    },
  };
}

module.exports = { spec };
