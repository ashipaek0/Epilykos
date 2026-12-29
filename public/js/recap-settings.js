/**
 * Settings > Annual recap (modules/recap.js): who sees it and the notification, what it counts from (install date,
 * production before Epilykos, the battery's usable capacity, the EV charger), how the year is compared (PVGIS), and the
 * figures it is shown in (CO2, conversions). One Save for all of it; the finished years, with a link to watch each.
 */
(function () {
  'use strict';
  var root = document.getElementById('rc-root');
  if (!root) return;
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var data = null, saving = false;
  function api(url, body) {
    return fetch(url, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: JSON.stringify(body) } : { headers: { 'X-Requested-With': 'XMLHttpRequest' }, cache: 'no-store' })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { if (!r.ok) throw new Error(d.error || ('Server error ' + r.status)); return d; }); });
  }
  function tell(msg, tone) { if (window.stShell && window.stShell.toast) window.stShell.toast(msg, tone ? { tone: tone } : {}); }

  // [id, setting key, kind, label, help]
  var NUM = 'num', TXT = 'metric', DATE = 'date', BOOL = 'bool';
  var FIELDS = [
    ['rc-enabled', 'enabled', BOOL, 'Show the annual recap', 'Off: no recap link, banner or page for anyone, you included, and no notification. Your settings and past recaps are kept.'],
    ['rc-public', 'public', BOOL, 'Visitors can see the recap', 'Off: only you, when signed in. On: anyone who can see the dashboard, without your lifetime figures; the battery and EV charging only when visitors see every reading.'],
    ['rc-notify', 'notify', BOOL, 'Tell me when it is ready', 'Sends <b>Annual recap ready</b> on 1 December to your Notifications rules.'],
    ['rc-install', 'installDate', DATE, 'Installed on', ''],
    ['rc-baseline', 'lifetimeBaselineKwh', NUM, 'Solar produced before Epilykos (kWh)', 'Counted into the lifetime total and its milestones.'],
    ['rc-lifetime', 'lifetimeMetric', TXT, 'Or: the inverter’s lifetime solar counter (kWh)', 'When set, the lifetime total comes from it instead.'],
    ['rc-battery', 'batteryUsableKwh', NUM, 'Battery usable capacity (kWh)', 'Cycles = energy discharged ÷ usable capacity.'],
    ['rc-ev-power', 'evPowerMetric', TXT, 'EV charger power', 'Counts the charging sessions.'],
    ['rc-ev-unit', 'evPowerUnit', ['W', 'kW'], 'Its unit', ''],
    ['rc-ev-energy', 'evEnergyMetric', TXT, 'EV charger energy counter (kWh)', 'Optional: the energy delivered, when the charger reports it.'],
    ['rc-ev-kind', 'evEnergyKind', [['daily', 'Starts again each day'], ['lifetime', 'Counts up for ever']], 'The counter', ''],
    ['rc-ev-min', 'evSessionMinW', NUM, 'Charging above (W)', 'A pause of under 30 minutes stays one session.'],
    ['rc-pvgis', 'pvgis', BOOL, 'Compare the year with PVGIS', 'Asks PVGIS (European Commission, free) once what your panels should produce where they are. Off, or not reachable: the year is set against the year before.'],
    ['rc-kwp', 'pvKwp', NUM, 'Panels (kWp)', ''],
    ['rc-co2', 'co2GPerKwh', NUM, 'Grid CO₂ (g per kWh)', 'What each kWh from your grid emits. About 250 in the EU, 400–500 in Nigeria, 900 in South Africa.'],
    ['rc-tree', 'kgCo2PerTree', NUM, 'CO₂ a tree takes up in a year (kg)', ''],
    ['rc-evkm', 'evKwhPerKm', NUM, 'Electric car use (kWh per km)', ''],
    ['rc-home', 'homeKwhPerDay', NUM, 'A typical home’s day (kWh)', ''],
    ['rc-phone', 'phoneChargeWh', NUM, 'A phone charge (Wh)', ''],
  ];
  var GROUPS = [['Who sees it', 0, 3], ['Lifetime', 3, 6], ['Battery', 6, 7], ['EV charging', 7, 12], ['How the year compares', 12, 14], ['Figures', 14, 19]];

  function field(f) {
    var id = f[0], key = f[1], kind = f[2], label = f[3], help = f[4], v = data.settings[key], fb = data.fallbacks;
    var h;
    if (kind === BOOL) {
      h = '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="' + id + '"' + (v ? ' checked' : '') + '><span class="slider"></span></label><label for="' + id + '">' + label + '</label></span>';
      return '<div class="st-field">' + h + (help ? '<span class="st-help">' + help + '</span>' : '') + '</div>';
    }
    var ph = '';
    if (key === 'batteryUsableKwh' && fb.batteryKwh) ph = fb.batteryKwh + ' (Prices and savings)';
    if (key === 'pvKwp' && fb.kwp) ph = fb.kwp + ' (Forecast and weather)';
    if (key === 'installDate' && fb.installDate) help = 'Left empty: ' + esc(fb.installDate) + ' from Forecast and weather, which is the day Epilykos was first started unless you changed it.';
    if (Array.isArray(kind)) {
      h = '<select class="input" id="' + id + '">' + kind.map(function (o) { var val = Array.isArray(o) ? o[0] : o, txt = Array.isArray(o) ? o[1] : o; return '<option value="' + val + '"' + (v === val ? ' selected' : '') + '>' + txt + '</option>'; }).join('') + '</select>';
    } else if (kind === TXT) {
      h = '<input class="input" id="' + id + '" list="rc-metrics" autocomplete="off" value="' + esc(v || '') + '" placeholder="Not set">';
    } else if (kind === DATE) {
      h = '<input class="input" id="' + id + '" type="date" value="' + esc(v || '') + '">';
    } else {
      h = '<input class="input" id="' + id + '" type="number" min="0" step="any" inputmode="decimal" value="' + esc(v == null ? '' : v) + '"' + (ph ? ' placeholder="' + esc(ph) + '"' : '') + '>';
    }
    return '<div class="st-field"><label for="' + id + '">' + label + '</label>' + h + (help ? '<span class="st-help">' + help + '</span>' : '') + '</div>';
  }

  function draw() {
    var h = '<datalist id="rc-metrics">' + data.metrics.map(function (m) { return '<option value="' + esc(m) + '">'; }).join('') + '</datalist>';
    GROUPS.forEach(function (g, i) {
      h += '<h2 class="st-card-subhead' + (i ? '' : ' st-first') + '">' + g[0] + '</h2><div class="st-grid-2">';
      FIELDS.slice(g[1], g[2]).forEach(function (f) { h += field(f); });
      h += '</div>';
      if (g[0] === 'How the year compares' && !data.pvgisReady) h += '<p class="st-help">PVGIS needs your location and panels: set them in <a href="#forecast">Forecast and weather</a>.</p>';
    });
    h += '<div><button type="button" class="st-btn st-btn-primary" id="rc-save" disabled>Save</button></div>';
    h += '<h2 class="st-card-subhead">Your recaps</h2>';
    h += data.settings.enabled === false
      ? '<p class="st-help">The annual recap is turned off. Switch on “Show the annual recap” to watch your recaps.</p>'
      : data.years.length
      ? '<ul class="st-list">' + data.years.map(function (y) { return '<li><a href="/?recap=' + y + '" target="_blank" rel="noopener">Watch ' + y + '</a> · <button type="button" class="st-btn st-btn-sm" data-recompute="' + y + '">Work it out again</button></li>'; }).join('') + '</ul>'
      : '<p class="st-help">The recap of the year opens on 1 December.</p>';
    root.innerHTML = h;
    FIELDS.forEach(function (f) { var el = $(f[0]); el.addEventListener(f[2] === BOOL || Array.isArray(f[2]) ? 'change' : 'input', function () { $('rc-save').disabled = saving || !changed(); }); });
    $('rc-save').addEventListener('click', save);
    root.querySelectorAll('[data-recompute]').forEach(function (b) {
      b.addEventListener('click', function () {
        b.disabled = true;
        api('/api/recap/' + b.getAttribute('data-recompute') + '/recompute', {}).then(function () { tell('Worked out again'); }).catch(function (e) { tell(e.message, 'error'); }).then(function () { b.disabled = false; });
      });
    });
  }

  function draft() {
    var out = {};
    FIELDS.forEach(function (f) {
      var el = $(f[0]), kind = f[2];
      if (kind === BOOL) out[f[1]] = el.checked;
      else if (kind === NUM) { var v = el.value.trim(); out[f[1]] = v === '' ? null : Number(v); }
      else { var t = el.value.trim(); out[f[1]] = t === '' ? null : t; }
    });
    if (out.lifetimeBaselineKwh === null) out.lifetimeBaselineKwh = 0;
    return out;
  }
  function changed() {
    var d = draft(), s = data.settings;
    return Object.keys(d).some(function (k) { return (d[k] === null ? null : d[k]) !== (s[k] === undefined ? null : s[k]); });
  }
  function save() {
    var btn = $('rc-save'); if (saving || btn.disabled) return;
    saving = true; btn.disabled = true;
    api('/api/recap/settings', draft())
      .then(function (s) { data.settings = s; tell('Annual recap saved'); return api('/api/recap/setup').then(function (d) { data = d; }); })
      .catch(function (e) { tell(e.message, 'error'); })
      .then(function () { saving = false; draw(); });
  }

  var loading = false;
  function load() {
    if (data || loading) return; loading = true;
    api('/api/recap/setup').then(function (d) { data = d; draw(); })
      .catch(function (e) { root.innerHTML = '<p class="st-help">' + esc(e.message) + '</p>'; })
      .then(function () { loading = false; });
  }
  // Load when the section is first opened (the page shows one section at a time).
  var section = document.getElementById('section-recap');
  if (section && section.hidden) {
    new MutationObserver(function () { if (!section.hidden) load(); }).observe(section, { attributes: true, attributeFilter: ['hidden'] });
  } else { load(); }
})();
