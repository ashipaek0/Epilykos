/**
 * Settings → Updates. Self-contained like Logs and System: talks to
 * /api/updates and acts at once, outside the settings form and its save bar.
 *
 *   This version   version, build date, channel
 *   Status         up to date / update ready (release notes, or "security
 *                  updates" for the weekly rebuild) and how to install it
 *   Daily check    on/off
 *
 * Loaded after settings-shell.js (window.stShell).
 */
(function () {
  'use strict';

  var root = document.getElementById('up-root');
  var checkBtn = document.getElementById('up-check');
  if (!root) return;
  var shell = window.stShell || {};
  var esc =
    shell.esc ||
    function (s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    };
  function toast(msg, tone) {
    if (shell.toast) shell.toast(msg, tone ? { tone: tone } : undefined);
  }

  var state = null;
  var installing = false;
  // App update step while this page follows it: 0 downloading, 1 restarting
  // (this page cannot reach Epilykos), 2 checking the new version is healthy.
  var appStep = 0;

  /** A step list: those before `current` done, `current` in progress. */
  function steps(labels, current) {
    return (
      '<ol class="up-steps">' +
      labels
        .map(function (label, i) {
          return (
            '<li class="' + (i < current ? 'is-done' : i === current ? 'is-now' : '') + '">' + esc(label) + '</li>'
          );
        })
        .join('') +
      '</ol>'
    );
  }
  function hostStep(applying) {
    return applying && applying.step === 'starting' ? 2 : 0;
  }

  /**
   * The download of the new version: a bar where the amount is known, a moving
   * one where not. `p` is { bytes, total }; on the appliance the total is an
   * estimate from the registry, so it says "about".
   */
  function downloadBar(p, estimate) {
    if (p && p.total > 0) {
      var done = Math.min(Math.max(0, p.bytes || 0), p.total);
      return (
        '<p class="st-help up-os-progress">Downloading ' +
        mb(done) +
        ' of ' +
        (estimate ? 'about ' : '') +
        mb(p.total) +
        ' · ' +
        Math.floor((done * 100) / p.total) +
        ' %</p>' +
        '<progress class="up-progress" max="' +
        esc(p.total) +
        '" value="' +
        esc(done) +
        '" aria-label="Download progress"></progress>'
      );
    }
    return '<p class="st-help up-os-progress">Downloading…</p><progress class="up-progress" aria-label="Working"></progress>';
  }
  var HOST_APP_STEPS = ['Downloading the new version', 'Starting the new version', 'Checking it is healthy'];
  var DOCKER_STEPS = ['Downloading the new version', 'Restarting Epilykos on it', 'Checking it is healthy'];

  async function api(method, path, body) {
    var res;
    try {
      res = await fetch('/api/updates' + path, {
        method: method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined,
        cache: 'no-store',
      });
    } catch (e) {
      e.connectionLost = true; // the connection itself failed (Epilykos restarting, network drop)
      throw e;
    }
    var data = await res.json().catch(function () {
      return {};
    });
    if (!res.ok) {
      var err = new Error(data.error || 'Request failed (' + res.status + ')');
      err.status = res.status;
      // 502-504 and Cloudflare's 520-530 come from a proxy in front of Epilykos, not from Epilykos itself.
      err.connectionLost =
        !data.error &&
        (res.status === 502 || res.status === 503 || res.status === 504 || (res.status >= 520 && res.status <= 530));
      throw err;
    }
    return data;
  }

  function when(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return isNaN(d)
      ? ''
      : d.toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  function cap(s) {
    s = String(s || '');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  function channelName(c) {
    return c === 'dev' ? 'Development builds' : 'Releases';
  }

  function checkFailed() {
    var st = state && (state.windows ? state.windows.status : state.status);
    return !!(st && st.state === 'error');
  }

  function updateReady() {
    if (!state) return false;
    var host = state.host || {};
    if (state.windows) return !!(state.windows.status && state.windows.status.state === 'available');
    return (
      (state.status && state.status.state === 'available') ||
      !!(host.app && host.app.available) ||
      !!(state.os && state.os.available)
    );
  }

  // ── Render ───────────────────────────────────────────────────────────
  // ── Painting ───────────────────────────────────────────────────────────
  // While an update runs the page is drawn again every couple of seconds.
  // Replacing everything each time makes it flicker, restarts the moving bar
  // and takes the focus off Cancel, so when only the progress changed, only
  // the bar and its line of text are updated.
  var PROGRESS_TEXT = /(<(?:span|p) class="[^"]*\bup-os-progress\b[^"]*">)([^<]*)(<\/(?:span|p)>)/g;
  var PROGRESS_BAR = /<progress class="up-progress"([^>]*)>/g;
  var painted = null; // the last page drawn, without its progress numbers

  function skeleton(html) {
    return html.replace(PROGRESS_TEXT, '$1$3').replace(PROGRESS_BAR, '<progress class="up-progress">');
  }
  function attr(text, name) {
    var m = new RegExp('\\b' + name + '="([^"]*)"').exec(text);
    return m ? m[1] : null;
  }

  function paint(html) {
    var shape = skeleton(html);
    if (shape === painted && patchProgress(html)) return;
    root.innerHTML = html;
    painted = shape;
  }

  /** Same page, new numbers: put them in place. False when the page has to be drawn again. */
  function patchProgress(html) {
    if (typeof root.querySelectorAll !== 'function') return false;
    var texts = [],
      bars = [],
      m;
    PROGRESS_TEXT.lastIndex = 0;
    PROGRESS_BAR.lastIndex = 0;
    while ((m = PROGRESS_TEXT.exec(html))) texts.push(m[2]);
    while ((m = PROGRESS_BAR.exec(html))) bars.push(m[1]);
    var textEls = root.querySelectorAll('.up-os-progress'),
      barEls = root.querySelectorAll('progress.up-progress');
    if (textEls.length !== texts.length || barEls.length !== bars.length) return false;
    texts.forEach(function (t, i) {
      if (textEls[i].innerHTML !== t) textEls[i].innerHTML = t;
    });
    bars.forEach(function (b, i) {
      ['max', 'value', 'aria-label'].forEach(function (name) {
        var v = attr(b, name);
        if (v == null) barEls[i].removeAttribute(name);
        else if (barEls[i].getAttribute(name) !== v) barEls[i].setAttribute(name, v);
      });
    });
    return true;
  }

  function render() {
    if (!state) {
      painted = null;
      root.innerHTML = '<p class="st-help">Loading…</p>';
      return;
    }
    var inst = state.installed || {};
    var st = state.status || {};
    var m = state.method || {};
    var html = '';

    if (state.lastResult) html += resultCard(state.lastResult);

    html += '<div class="st-card"><div class="st-card-head"><h2>This version</h2></div>';
    if (m.kind === 'windows') {
      html += '<p class="st-help"><b>Epilykos ' + esc(inst.version || '') + '</b> · Windows installer</p>';
    } else if (inst.buildId) {
      html +=
        '<p class="st-help"><b>Epilykos ' +
        esc(inst.version || '') +
        '</b> · ' +
        esc(channelName(inst.channel)) +
        ' · built ' +
        esc(when(inst.builtAt)) +
        (inst.commit ? ' · <code>' + esc(inst.commit.slice(0, 7)) + '</code>' : '') +
        '</p>';
    } else {
      html +=
        '<p class="st-help"><b>Epilykos ' +
        esc(inst.version || '') +
        '</b> · a local build (not from the published images), so there is nothing to compare with.</p>';
    }
    html += '</div>';

    if (m.kind === 'windows') html += windowsCard();
    else if (m.kind === 'epilykos-os') html += hostCard() + osCard();
    else if (inst.buildId) html += statusCard(st, m);
    else if (m.kind === 'none')
      html +=
        '<div class="st-card"><div class="st-card-head"><h2>Updating</h2></div><p class="st-help">Not running in Docker. Update this copy with <code>git pull</code>, then <code>npm ci</code>, and restart it.</p></div>';

    html +=
      '<div class="st-card"><div class="st-card-head"><h2>Daily check</h2></div>' +
      '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="up-auto"' +
      (state.auto ? ' checked' : '') +
      (state.autoLocked ? ' disabled' : '') +
      '><span class="slider"></span></label><label for="up-auto">Check for updates once a day</label></span>' +
      '<p class="st-help">' +
      (state.autoLocked
        ? 'Turned off for this install with <code>UPDATE_CHECK=off</code>.'
        : 'Only downloads a small file listing the latest builds; nothing about this install is sent.' +
          ' Separately, official builds send an anonymous daily install count (a random id, the version, channel and kind of install).' +
          (m.kind === 'epilykos-os'
            ? ' Installation is manual unless you turn on automatic installation below.'
            : '')) +
      '</p></div>';

    if (m.kind === 'epilykos-os') html += autoInstallCard();
    paint(html);
    if (shell.setNavBadge) shell.setNavBadge('updates', updateReady() ? '<span class="st-badge is-ok">New</span>' : '');
    schedulePoll();
  }

  /** The Windows installer build: GitHub's latest release against this version. */
  function windowsCard() {
    var w = state.windows || {};
    var st = w.status || {};
    var h = '<div class="st-card"><div class="st-card-head"><h2>Status</h2>';
    if (installing || w.applying) {
      var step = w.applying && w.applying.step;
      return (
        h +
        '<span class="st-badge is-warn">Installing</span></div>' +
        '<p class="st-help">' +
        (step === 'downloading'
          ? 'Downloading the installer…'
          : step === 'verifying'
            ? 'Checking the download…'
            : 'Installing. Epilykos restarts and this page reconnects by itself.') +
        '</p>' +
        (w.applying && w.applying.total
          ? '<progress class="up-progress" max="' +
            esc(w.applying.total) +
            '" value="' +
            esc(w.applying.bytes || 0) +
            '" aria-label="Download progress"></progress>'
          : '<progress class="up-progress" aria-label="Working"></progress>') +
        '</div>'
      );
    }
    if (st.state === 'available') {
      var l = st.latest || {};
      h +=
        '<span class="st-badge is-ok">Update ready</span></div>' +
        '<p class="st-help"><b>Epilykos ' +
        esc(l.version || '') +
        ' is ready.</b></p>' +
        (l.notes ? '<p class="st-help" style="white-space:pre-wrap">' + esc(l.notes) + '</p>' : '') +
        checkedLine(st) +
        (st.asset && st.asset.verifiable === false
          ? '<p class="st-help">This release has no published checksum, so it cannot be installed from here. Download it from GitHub.</p>'
          : '<div class="st-inline-actions"><button type="button" class="st-btn st-btn-primary" id="up-apply">Update now</button></div>' +
            '<p class="st-help">Downloads the installer from GitHub, checks it, then installs and restarts. Your data is kept.</p>');
    } else if (st.state === 'up-to-date') {
      h +=
        '<span class="st-badge is-ok">Up to date</span></div><p class="st-help">You have the newest release.' +
        (st.note ? ' ' + esc(st.note) : '') +
        '</p>' +
        checkedLine(st);
    } else if (st.state === 'error') {
      h +=
        '<span class="st-badge is-error">Could not check</span></div><p class="st-help">' +
        esc(st.error || '') +
        '</p>' +
        checkedLine(st);
    } else {
      h += '</div><p class="st-help">Not checked yet. Use <b>Check now</b>.</p>';
    }
    return h + '</div>';
  }

  function autoInstallCard() {
    var on = !!state.autoInstall;
    var h = '<div class="st-card"><div class="st-card-head"><h2>Automatic app installation</h2></div>';
    h +=
      '<span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="up-install-auto"' +
      (on ? ' checked' : '') +
      (state.auto ? '' : ' disabled') +
      '><span class="slider"></span></label><label for="up-install-auto">Install signed app releases automatically</label></span>';
    h +=
      '<p class="st-help">' +
      (state.auto ? '' : '<b>Turn on the daily check first.</b> ') +
      'Verified, health-checked and rolled back if it fails. Asks for your admin password to turn on.</p>';
    return h + '</div>';
  }

  function checkedLine(st) {
    return st.checkedAt ? '<p class="st-help">Checked ' + esc(when(st.checkedAt)) + '.</p>' : '';
  }

  function statusCard(st, m) {
    var h = '<div class="st-card"><div class="st-card-head"><h2>Status</h2>';
    if (installing || state.applying) {
      return (
        h +
        '<span class="st-badge is-warn">Installing</span></div>' +
        steps(DOCKER_STEPS, installing ? appStep : 2) +
        ((installing ? appStep : 2) === 0 ? downloadBar(state.downloading) : '') +
        '<p class="st-help">Restarting on the new version, this page reconnects by itself' +
        (state.applying && state.applying.startedAt ? ' (started ' + esc(when(state.applying.startedAt)) + ')' : '') +
        '.</p></div>'
      );
    }
    if (st.state === 'available') {
      var l = st.latest || {};
      h += '<span class="st-badge is-ok">Update ready</span></div>';
      if (st.kind === 'rebuild') {
        h += '<p class="st-help"><b>Security updates are ready</b> (built ' + esc(when(l.builtAt)) + ').</p>';
      } else {
        h +=
          '<p class="st-help"><b>Epilykos ' +
          esc(l.version || '') +
          ' is ready</b> (built ' +
          esc(when(l.builtAt)) +
          ').</p>';
        if (st.notes && st.notes.length)
          h +=
            '<ul class="st-help up-notes">' +
            st.notes
              .map(function (n) {
                return '<li>' + esc(n) + '</li>';
              })
              .join('') +
            '</ul>';
      }
      if (st.error) h += '<p class="st-help">' + esc(st.error) + '</p>';
      h += checkedLine(st) + installPart(m);
    } else if (st.state === 'up-to-date') {
      h +=
        '<span class="st-badge is-ok">Up to date</span></div><p class="st-help">You have the newest build.</p>' +
        checkedLine(st);
    } else if (st.state === 'error') {
      h +=
        '<span class="st-badge is-error">Could not check</span></div><p class="st-help">' +
        esc(st.error || '') +
        '</p>' +
        checkedLine(st);
    } else {
      h += '</div><p class="st-help">Not checked yet. Use <b>Check now</b>.</p>';
    }
    return h + '</div>';
  }

  function installPart(m) {
    if (m.kind === 'docker') {
      return (
        '<div class="st-inline-actions"><button type="button" class="st-btn st-btn-primary" id="up-apply">Update now</button></div>' +
        '<p class="st-help">Downloads and restarts on the new version, and rolls back if it fails.</p>'
      );
    }
    if (m.kind === 'compose') {
      return (
        '<p class="st-help">To install, run these next to your <code>docker-compose.yaml</code>:</p>' +
        '<pre class="up-cmd"><code>docker compose pull\ndocker compose up -d</code></pre>' +
        '<p class="st-help">For an <b>Update now</b> button, add the Docker socket line from the latest <code>docker-compose.yaml</code>. It gives Epilykos full control of Docker.</p>'
      );
    }
    return '';
  }

  function hostCard() {
    var host = state.host;
    var h = '<div class="st-card"><div class="st-card-head"><h2>Status</h2></div>';
    if (installing || state.applying) {
      return (
        h +
        '<p class="st-help"><b>The appliance is installing the Epilykos update</b>' +
        (state.applying && state.applying.startedAt ? ' (started ' + esc(when(state.applying.startedAt)) + ')' : '') +
        '.</p>' +
        steps(HOST_APP_STEPS, installing ? appStep : hostStep(state.applying)) +
        ((installing ? appStep : hostStep(state.applying)) === 0 ? downloadBar(state.applying, true) : '') +
        '<p class="st-help">The dashboard returns by itself, or rolls back if the update fails.</p></div>'
      );
    }
    if (!host) return h + '<p class="st-help">Not checked yet. Use <b>Check now</b>.</p></div>';
    if (host.supported === false)
      return h + '<p class="st-help">This version updates itself. Install from here after its next update.</p></div>';
    if (host.error) return h + '<p class="st-help">The appliance could not check: ' + esc(host.error) + '</p></div>';
    var app = host.app || {};
    h += '<div class="st-snapshots">';
    h +=
      '<div class="st-snapshot"><div style="min-width:0"><span class="st-snapshot-date">Epilykos</span><span class="st-help"> · ' +
      (app.available
        ? 'version ' + esc(app.latest_version || '') + ' is ready'
        : app.error
          ? esc(app.error)
          : 'up to date') +
      '</span></div>' +
      (app.available
        ? '<button type="button" class="st-btn st-btn-primary" data-host-apply="app">Update</button>'
        : '') +
      '</div>';
    h += '</div>';
    return h + checkedLine(host) + '</div>';
  }

  // ── EpilykosOS (the system itself) ───────────────────────────────────
  var OS_WORKING = ['queued', 'downloading', 'verifying', 'installing', 'restarting', 'trying'];
  var OS_CANCELLABLE = ['queued', 'downloading', 'verifying'];
  function mb(n) {
    return (n / 1048576).toFixed(n >= 104857600 ? 0 : 1) + ' MB';
  }

  function osProgress(job) {
    if (job.state === 'queued') return 'Starting…';
    if (job.state === 'downloading')
      return job.total ? 'Downloading ' + mb(job.bytes || 0) + ' / ' + mb(job.total) : 'Downloading…';
    if (job.state === 'verifying') return 'Verifying the signature and contents…';
    if (job.state === 'installing') return 'Installing' + (job.percent != null ? ' ' + job.percent + ' %' : '…');
    if (job.state === 'restarting') return 'Restarting onto the new system…';
    if (job.state === 'trying') return 'Starting the new system. It rolls back if it fails.';
    if (job.state === 'reconciling') return 'EpilykosOS is checking an update that was interrupted.';
    return '';
  }

  var OS_STEPS = ['Download', 'Verify', 'Install', 'Restart', 'Confirm'];
  var OS_STEP = { queued: 0, downloading: 0, verifying: 1, installing: 2, ready: 3, restarting: 3, trying: 4 };

  /** A bar where the amount is known (download, install), moving where not. */
  function osBar(job) {
    if (job.state === 'downloading' && job.total)
      return (
        '<progress class="up-progress" max="' +
        esc(job.total) +
        '" value="' +
        esc(job.bytes || 0) +
        '" aria-label="Download progress"></progress>'
      );
    if (job.state === 'installing' && job.percent != null)
      return (
        '<progress class="up-progress" max="100" value="' +
        esc(job.percent) +
        '" aria-label="Install progress"></progress>'
      );
    if (job.state === 'ready' || job.state === 'reconciling') return '';
    return '<progress class="up-progress" aria-label="Working"></progress>';
  }

  function osResult(r, os) {
    var v = esc(r.version || 'the new version');
    var text =
      r.outcome === 'confirmed'
        ? 'Updated to EpilykosOS ' + v + '.'
        : r.outcome === 'rolled_back'
          ? v +
            ' didn\u2019t start properly; the box went back to ' +
            esc(os.version || 'the previous version') +
            (r.reason ? ' (' + esc(r.reason) + ')' : '') +
            '.'
          : r.outcome === 'cancelled'
            ? 'The system update was cancelled.'
            : r.outcome === 'discarded'
              ? 'The prepared system update was discarded; nothing changed.'
              : 'The system update did not finish' + (r.reason ? ': ' + esc(r.reason) : '') + '. Nothing changed.';
    return (
      '<p class="st-help"><b>' +
      text +
      '</b></p><div class="st-inline-actions"><button type="button" class="st-btn" data-os-dismiss="' +
      esc(r.id) +
      '">Dismiss</button></div>'
    );
  }

  function osCard() {
    var os = state.os;
    var h = '<div class="st-card" id="up-os"><div class="st-card-head"><h2>EpilykosOS</h2>';
    if (!os) return h + '</div><p class="st-help">The appliance is not answering right now.</p></div>';
    if (!os.supported) return h + '</div><p class="st-help">' + esc(os.unsupported_reason || '') + '</p></div>';
    var job = os.job;
    if (job && job.state === 'ready') {
      h +=
        '<span class="st-badge is-warn">Restart to finish</span></div>' +
        steps(OS_STEPS, OS_STEP.ready) +
        '<p class="st-help"><b>EpilykosOS ' +
        esc(job.version || '') +
        ' is installed and ready.</b> ' +
        'Monitoring pauses for a few minutes. It rolls back if the update fails.</p>' +
        (job.error ? '<p class="st-help">' + esc(job.error) + '</p>' : '') +
        '<div class="st-inline-actions"><button type="button" class="st-btn st-btn-primary" data-os-restart="' +
        esc(job.id) +
        '">Restart to finish</button>' +
        '<button type="button" class="st-btn" data-os-discard="' +
        esc(job.id) +
        '">Discard</button></div>';
      return h + '</div>';
    }
    if (job) {
      h +=
        '<span class="st-badge is-warn">' +
        (job.state === 'reconciling' ? 'Checking' : 'Updating') +
        '</span></div>' +
        '<p class="st-help"><b>EpilykosOS ' +
        esc(job.version || '') +
        '</b> · <span class="up-os-progress">' +
        esc(osProgress(job)) +
        '</span></p>' +
        osBar(job) +
        (OS_STEP[job.state] != null ? steps(OS_STEPS, OS_STEP[job.state]) : '') +
        (job.state === 'downloading' || job.state === 'verifying' || job.state === 'installing'
          ? '<p class="st-help">Monitoring keeps running. You can close this page.</p>'
          : '') +
        (OS_CANCELLABLE.indexOf(job.state) !== -1
          ? '<div class="st-inline-actions"><button type="button" class="st-btn" data-os-cancel="' +
            esc(job.id) +
            '">Cancel</button></div>'
          : '');
      return h + '</div>';
    }
    var latest = os.latest;
    h +=
      (os.available
        ? '<span class="st-badge is-ok">Update ready</span>'
        : '<span class="st-badge is-ok">Up to date</span>') + '</div>';
    if (os.last_result) h += osResult(os.last_result, os);
    h += '<p class="st-help">This system: <b>EpilykosOS ' + esc(os.version || '') + '</b>.</p>';
    if (os.error) h += '<p class="st-help">' + esc(os.error) + '</p>';
    if (os.available && latest) {
      h +=
        '<p class="st-help"><b>EpilykosOS ' +
        esc(latest.version) +
        ' is ready</b>' +
        (latest.size ? ' (' + mb(latest.size) + ')' : '') +
        (latest.notes_url
          ? ' · <a href="' + esc(latest.notes_url) + '" target="_blank" rel="noopener">Release notes</a>'
          : '') +
        '.</p>';
      var blockers = os.blockers || [];
      if (blockers.length)
        h +=
          '<ul class="st-help up-notes">' +
          blockers
            .map(function (b) {
              return '<li>' + esc(b) + '</li>';
            })
            .join('') +
          '</ul>';
      h +=
        '<div class="st-inline-actions"><button type="button" class="st-btn st-btn-primary" data-os-install="' +
        esc(latest.sequence) +
        '"' +
        (blockers.length ? ' disabled' : '') +
        '>Install</button></div>' +
        '<p class="st-help">Installs while monitoring runs. You choose when to restart.</p>';
    }
    return h + '</div>';
  }

  // While a system update runs, look every 2 s (backing off when the box is away).
  var osTimer = null,
    osDelay = 2000;
  function osWorking() {
    return !!(
      state &&
      state.os &&
      state.os.job &&
      OS_WORKING.concat(['reconciling']).indexOf(state.os.job.state) !== -1
    );
  }
  function schedulePoll() {
    if (osTimer || !osWorking()) return;
    osTimer = setTimeout(async function () {
      osTimer = null;
      if (document.hidden) {
        schedulePoll();
        return;
      }
      try {
        state = await api('GET', '');
        osDelay = 2000;
        render();
      } catch (_) {
        osDelay = Math.min(osDelay * 2, 30000);
      }
      schedulePoll();
    }, osDelay);
  }

  function requestId() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  }

  async function osAction(path, body, confirm) {
    if (confirm) {
      var pw = await askPassword(confirm.title, confirm.text, confirm.label);
      if (pw == null) return;
      body.password = pw;
    }
    try {
      var r = await api('POST', '/os/' + path, body);
      if (r.os) state.os = r.os;
      render();
    } catch (e) {
      toast(e.message, 'error');
      await load();
    }
  }

  function resultCard(r) {
    var h =
      '<div class="st-card"><div class="st-card-head"><h2>Last update</h2>' +
      (r.ok ? '<span class="st-badge is-ok">Installed</span>' : '<span class="st-badge is-error">Failed</span>') +
      '</div>';
    if (r.ok) {
      h +=
        '<p class="st-help">Updated ' +
        esc(when(r.finishedAt)) +
        (r.toVersion ? ' to ' + esc(r.toVersion) : r.toBuild ? ' to build <code>' + esc(r.toBuild) + '</code>' : '') +
        '.</p>';
    } else {
      h +=
        '<p class="st-help"><b>' +
        esc(cap(r.error) || 'The update did not finish.') +
        '</b>' +
        (r.rolledBack ? ' The previous version was put back, so nothing changed.' : '') +
        '</p>';
    }
    if (r.log && r.log.length)
      h +=
        '<details><summary class="st-help">Details</summary><pre class="up-cmd"><code>' +
        esc(r.log.join('\n')) +
        '</code></pre></details>';
    return (
      h +
      '<div class="st-inline-actions"><button type="button" class="st-btn" id="up-dismiss">Dismiss</button></div></div>'
    );
  }

  // ── Load and actions ─────────────────────────────────────────────────
  async function load() {
    try {
      state = await api('GET', '');
      lastSeen = JSON.stringify(state);
    } catch (e) {
      painted = null;
      root.innerHTML = '<div class="st-card"><p class="st-help"></p></div>';
      root.querySelector('p').textContent = e.message;
      return;
    }
    if (state.applying && !installing) {
      // Opened while an app update is under way: follow it to the end.
      var isHost = state.method && state.method.kind === 'epilykos-os';
      installing = true;
      appStep = isHost ? hostStep(state.applying) : 2;
      waitForRestart(isHost);
    }
    render();
  }

  function askPassword(title, text, label) {
    var body = document.createElement('div');
    body.innerHTML =
      '<p>' +
      esc(text) +
      '</p><div class="st-field"><label for="up-pw">Admin password</label><input id="up-pw" class="input" type="password" autocomplete="current-password" required></div>';
    var input = body.querySelector('input');
    setTimeout(function () {
      input.focus();
    }, 50);
    return shell
      .openDialog({
        title: title,
        body: body,
        actions: [
          { label: 'Cancel', value: null },
          { label: label, value: 'ok', kind: 'primary' },
        ],
      })
      .then(function (r) {
        return r && r.value === 'ok' ? input.value : null;
      });
  }

  var sleep = function (ms) {
    return new Promise(function (r) {
      setTimeout(r, ms);
    });
  };

  /** Is an update being installed right now, whatever installs it (Docker helper, the appliance, the Windows installer)? */
  function busyNow(data) {
    return !!(data.applying || (data.windows && data.windows.applying));
  }
  function buildKey(data) {
    var i = (data && data.installed) || {};
    return [i.version, i.buildId, i.commit, i.builtAt].join('|');
  }

  /**
   * Follow an install to its end, then show what the server says now. It is over once Epilykos has been
   * away and is back, or has been seen installing and is not any more, or reports a different build.
   * (Answering "not installing" is not enough: the old Epilykos can still be answering for a few seconds
   * after the installer started, and that would leave the page showing the update as still waiting.)
   */
  async function waitForRestart(isHost) {
    var started = Date.now();
    var before = buildKey(state);
    var wasAway = false,
      wasBusy = false;
    await sleep(isHost ? 3000 : 8000);
    while (Date.now() - started < 15 * 60 * 1000) {
      try {
        var data = await api('GET', '');
        if (busyNow(data)) {
          wasBusy = true;
          // Answering while still applying: on the appliance the host says which
          // step; on Docker the helper is finishing its health check.
          state = data;
          appStep = isHost ? hostStep(data.applying) : 2;
        } else if (wasAway || wasBusy || buildKey(data) !== before || Date.now() - started > 60000) {
          installing = false;
          state = data;
          render();
          if (buildKey(data) !== before)
            toast('Updated to Epilykos ' + ((data.installed && data.installed.version) || '') + '.');
          return;
        }
      } catch (_) {
        wasAway = true;
        appStep = 1; // restarting: Epilykos is away
      }
      render();
      await sleep(isHost ? (appStep === 0 ? 2000 : 3000) : 5000);
    }
    installing = false;
    load();
  }

  /**
   * Keep what the page shows true while it stays open: an update can finish (or be offered) while nobody is
   * clicking: automatic installs, another tab, a restart this page did not start.
   */
  var lastSeen = '';
  async function refreshQuietly() {
    if (installing || osWorking()) return;
    try {
      var data = await api('GET', '');
      var snap = JSON.stringify(data);
      if (installing || snap === lastSeen) return;
      lastSeen = snap;
      var changed = buildKey(data) !== buildKey(state);
      state = data;
      render();
      if (changed) toast('Updated to Epilykos ' + ((data.installed && data.installed.version) || '') + '.');
    } catch (_) {
      /* away, probably restarting: try again later */
    }
  }

  async function install(target) {
    var isHost = state.method && state.method.kind === 'epilykos-os';
    var pw = await askPassword(
      target === 'os' ? 'Update EpilykosOS?' : 'Install the update?',
      isHost
        ? 'The appliance installs it and restarts. The dashboard is away for a few minutes.'
        : 'Epilykos restarts on the new version. The dashboard is away for a minute or two.',
      'Update now'
    );
    if (pw == null) return;
    installing = true;
    appStep = 0; // Docker downloads during this request; the host replies at once
    render();
    var watching = !isHost;
    if (watching)
      watchDownload(function () {
        return watching;
      });
    try {
      var r = await api('POST', '/apply', { password: pw, target: target });
      watching = false;
      if (r.state === 'current') {
        installing = false;
        toast('This is already the newest version.');
        await load();
        return;
      }
      appStep = isHost ? 0 : 1;
      render();
      waitForRestart(isHost);
    } catch (e) {
      watching = false;
      if (e.connectionLost) {
        // The Update request stays open while Docker downloads, and a proxy in front of Epilykos (a Cloudflare
        // tunnel gives up after 100 s) or the restart itself can end it. The update carries on without the
        // request, so follow it as after a normal reply instead of reporting a failure.
        appStep = 1;
        render();
        waitForRestart(isHost);
        return;
      }
      installing = false;
      toast(e.message, 'error');
      render();
    }
  }

  /** Docker downloads while the Update request is still open: ask how far it has got. */
  async function watchDownload(keepGoing) {
    while (keepGoing()) {
      await sleep(1500);
      if (!keepGoing()) return;
      try {
        var data = await api('GET', '');
        if (keepGoing() && appStep === 0) {
          state = data;
          render();
        }
      } catch (_) {
        /* the request itself reports a failure */
      }
    }
  }

  root.addEventListener('click', function (ev) {
    var btn = ev.target.closest('button');
    if (!btn || btn.disabled || !root.contains(btn)) return;
    if (btn.id === 'up-apply') install('app');
    else if (btn.dataset.hostApply) install(btn.dataset.hostApply);
    else if (btn.id === 'up-dismiss')
      api('POST', '/result/dismiss', {}).then(load, function (e) {
        toast(e.message, 'error');
      });
    else if (btn.dataset.osInstall) {
      var latest = state.os && state.os.latest;
      if (!latest) return;
      osAction(
        'install',
        { sequence: latest.sequence, sha256: latest.sha256, request_id: requestId() },
        {
          title: 'Install EpilykosOS ' + latest.version + '?',
          text: 'Installs while monitoring runs. Nothing changes until you restart.',
          label: 'Install',
        }
      );
    } else if (btn.dataset.osCancel) osAction('cancel', { job: btn.dataset.osCancel });
    else if (btn.dataset.osRestart)
      osAction(
        'restart',
        { job: btn.dataset.osRestart },
        {
          title: 'Restart to finish the update?',
          text: 'Monitoring pauses for a few minutes. It rolls back if the update fails.',
          label: 'Restart',
        }
      );
    else if (btn.dataset.osDiscard)
      osAction(
        'discard',
        { job: btn.dataset.osDiscard },
        {
          title: 'Discard the system update?',
          text: 'The box keeps running this version. You can install the update again later.',
          label: 'Discard',
        }
      );
    else if (btn.dataset.osDismiss) osAction('dismiss', { job: btn.dataset.osDismiss });
  });

  root.addEventListener('change', function (ev) {
    if (ev.target.id === 'up-install-auto') {
      var on = ev.target.checked;
      ev.target.checked = !on; // the switch moves once the server agrees
      // Only turning it on needs the admin password.
      var password = on
        ? askPassword(
            'Install updates automatically',
            'Signed app releases will be installed without asking. Epilykos restarts during each one.',
            'Turn on'
          )
        : Promise.resolve('');
      password
        .then(function (pw) {
          if (pw === null) return;
          return api('POST', '/auto-install', { on: on, password: pw }).then(function (r) {
            state.autoInstall = r.autoInstall;
            render();
            toast(r.autoInstall ? 'Automatic installation enabled.' : 'Automatic installation disabled.');
          });
        })
        .catch(function (e) {
          toast(e.message, 'error');
        });
      return;
    }
    if (ev.target.id !== 'up-auto') return;
    api('POST', '/auto', { on: ev.target.checked }).then(
      function (r) {
        state.auto = r.auto;
        toast(r.auto ? 'Daily check on.' : 'Daily check off.');
        load(); // automatic installation depends on it
      },
      function (e) {
        toast(e.message, 'error');
        ev.target.checked = !ev.target.checked;
      }
    );
  });

  if (checkBtn)
    checkBtn.addEventListener('click', async function () {
      checkBtn.disabled = true;
      try {
        await api('POST', '/check', {});
        if (state && state.method && state.method.kind === 'epilykos-os') {
          await api('POST', '/os/check', {}).catch(function (e) {
            toast(e.message, 'error');
          });
        }
        await load();
        toast(
          updateReady()
            ? 'An update is ready.'
            : checkFailed()
              ? 'Could not check for updates.'
              : 'You are up to date.',
          checkFailed() ? 'error' : undefined
        );
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        checkBtn.disabled = false;
      }
    });

  load();
  if (typeof setInterval === 'function' && document.addEventListener) {
    setInterval(function () {
      if (!document.hidden) refreshQuietly();
    }, 30000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) refreshQuietly();
    });
  }
})();
