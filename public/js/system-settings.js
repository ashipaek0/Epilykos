/**
 * The appliance's own settings (EpilykosOS only; contract C-HOST-001).
 * Self-contained like the Notifications section: talks to /api/system and
 * acts at once, outside the settings form and its save bar.
 *
 *   System → Power    Restart, Shut down
 *   System → SSH      on/off, password, public keys (user epilykos; never root)
 *   Network → Wi-Fi   Change Wi-Fi: opens Bluetooth setup for 15 minutes
 *   Network → Address the dashboard's port (80 or 1024-65535); the page follows it
 *
 * The System nav entry and the Network cards stay hidden unless
 * /api/system reports an appliance. In Docker (no appliance) the System
 * entry shows just a Restart button.
 * Loaded after settings-shell.js (window.stShell, window.stConfirm).
 */
(function () {
  'use strict';

  var root = document.getElementById('sys-root');
  var netRoot = document.getElementById('sys-network-root');
  var resetRoot = document.getElementById('sys-reset-root');
  var navItem = document.getElementById('st-nav-system');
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
  function confirmIt(o) {
    return window.stConfirm ? window.stConfirm(o) : Promise.resolve(window.confirm(o.message));
  }

  var state = null;

  async function api(method, path, body) {
    var res = await fetch('/api/system' + path, {
      method: method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    var data = await res.json().catch(function () {
      return {};
    });
    if (!res.ok) throw new Error(data.error || 'Request failed (' + res.status + ')');
    return data;
  }

  function host() {
    return location.hostname || 'epilykos.local';
  }

  // The dashboard's address on a given port (80: no port in it).
  function originForPort(port) {
    return location.protocol + '//' + host() + (Number(port) === 80 ? '' : ':' + port);
  }

  function untilText(epoch) {
    return new Date(epoch * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  // ── Render ───────────────────────────────────────────────────────────
  function render() {
    if (!state) {
      root.innerHTML = '<p class="st-help">Loading…</p>';
      return;
    }
    if (state.error) {
      root.innerHTML = '<div class="st-card"><p class="st-help"></p></div>';
      root.querySelector('p').textContent = "The appliance's system service did not answer: " + state.error;
      if (netRoot) netRoot.innerHTML = root.innerHTML;
      if (resetRoot) resetRoot.innerHTML = '';
      return;
    }
    if (state.container) {
      root.innerHTML = renderContainer();
      return;
    }
    root.innerHTML = renderSystem();
    // Drawn once, so a reload of the section keeps what was typed.
    if (resetRoot && !resetRoot.firstChild) resetRoot.innerHTML = renderReset();
    if (netRoot) netRoot.innerHTML = renderNetwork();
  }

  function renderNetwork() {
    var now = Date.now() / 1000;
    var wifiOpen = state.wifi_setup_until && state.wifi_setup_until > now;
    var html = '';

    html +=
      '<div class="st-card"><div class="st-card-head"><h2>Wi-Fi</h2></div>' +
      '<p class="st-help">Open Bluetooth setup, then join another network at <a href="https://www.improv-wifi.com" target="_blank" rel="noopener">improv-wifi.com</a> in Chrome.</p>' +
      (wifiOpen
        ? '<p class="st-help"><b>Bluetooth setup is open until ' + esc(untilText(state.wifi_setup_until)) + '.</b></p>'
        : '') +
      '<div class="st-inline-actions"><button type="button" class="st-btn" data-act="wifi">' +
      (wifiOpen ? 'Keep setup open 15 more minutes' : 'Change Wi-Fi') +
      '</button></div>' +
      '<div class="test-status" id="sys-wifi-status" role="status"></div></div>';

    var port = state.port || 3000;
    html +=
      '<div class="st-card"><div class="st-card-head"><h2>Dashboard address</h2></div>' +
      '<p class="st-help">Reachable at <code>' +
      esc(originForPort(port)) +
      '/</code>. Port 80 hides the port.</p>' +
      '<div class="st-field"><label for="sys-port">Port</label>' +
      '<input id="sys-port" class="input" type="number" inputmode="numeric" min="80" max="65535" step="1" value="' +
      esc(port) +
      '" style="max-width:10em"></div>' +
      '<div class="st-inline-actions"><button type="button" class="st-btn" data-act="port">Change port</button></div>' +
      '<div class="test-status" id="sys-port-status" role="status"></div></div>';
    return html;
  }

  /** Docker: Restart only. With the Docker socket Docker restarts it; without, Epilykos stops and the restart policy starts it. */
  function renderContainer() {
    return (
      '<div class="st-card"><div class="st-card-head"><h2>Restart</h2></div>' +
      '<p class="st-help">Restarts Epilykos and reloads this page.' +
      (state.container.restart === 'exit' ? ' In Docker, set <code>restart: unless-stopped</code>.' : '') +
      '</p>' +
      '<div class="st-inline-actions"><button type="button" class="st-btn" data-act="restart">Restart</button></div>' +
      '<div class="test-status" id="sys-power-status" role="status"></div></div>'
    );
  }

  function renderSystem() {
    var ssh = state.ssh || { enabled: false, password_set: false, keys: [], user: 'epilykos' };
    var html = '';

    html +=
      '<div class="st-card"><div class="st-card-head"><h2>Power</h2></div>' +
      '<p class="st-help">Restart or shut down. Unplug once the green light stops flashing.</p>' +
      '<div class="st-inline-actions"><button type="button" class="st-btn" data-act="restart">Restart</button>' +
      '<button type="button" class="st-btn st-btn-danger" data-act="shutdown">Shut down</button></div>' +
      '<div class="test-status" id="sys-power-status" role="status"></div></div>';

    html +=
      '<div class="st-card"><div class="st-card-head"><h2>SSH maintenance login</h2>' +
      '<span class="st-badge' +
      (ssh.enabled ? ' is-ok' : '') +
      '">' +
      (ssh.enabled ? 'On' : 'Off') +
      '</span></div>' +
      '<p class="st-help">Log in as <code>' +
      esc(ssh.user) +
      '</code> from another computer' +
      (ssh.enabled ? ': <code>ssh ' + esc(ssh.user) + '@' + esc(host()) + '</code>' : '') +
      '.</p>' +
      '<div class="st-inline-actions"><button type="button" class="st-btn' +
      (ssh.enabled ? '' : ' st-btn-primary') +
      '" data-act="ssh-toggle">' +
      (ssh.enabled ? 'Turn SSH off' : 'Turn SSH on') +
      '</button></div>' +
      (ssh.enabled && !ssh.password_set && !ssh.keys.length
        ? '<p class="st-help"><b>Set a password or add a key below, or nobody can log in.</b></p>'
        : '') +
      '<div class="test-status" id="sys-ssh-status" role="status"></div>';

    html +=
      '<h3 class="st-help" style="margin:18px 0 6px;font-weight:800">Password</h3>' +
      '<p class="st-help">' +
      (ssh.password_set ? 'A password is set.' : 'No password: only the keys below can log in.') +
      '</p>' +
      '<div class="st-field"><label for="sys-ssh-pw">' +
      (ssh.password_set ? 'New password' : 'Password') +
      '</label>' +
      '<input id="sys-ssh-pw" class="input" type="password" autocomplete="new-password" minlength="8" maxlength="128"></div>' +
      '<div class="st-inline-actions"><button type="button" class="st-btn" data-act="ssh-password">Save password</button>' +
      (ssh.password_set ? '<button type="button" class="st-btn" data-act="ssh-clear">Remove password</button>' : '') +
      '</div>';

    html += '<h3 class="st-help" style="margin:18px 0 6px;font-weight:800">Public keys</h3>';
    if (ssh.keys.length) {
      html +=
        '<div class="st-snapshots">' +
        ssh.keys
          .map(function (k) {
            return (
              '<div class="st-snapshot"><div style="min-width:0"><span class="st-snapshot-date">' +
              esc(k.comment || k.type) +
              '</span>' +
              '<span class="st-help"> · ' +
              esc(k.type) +
              ' · <code style="word-break:break-all">' +
              esc(k.fingerprint) +
              '</code></span></div>' +
              '<button type="button" class="st-btn" data-remove-key="' +
              esc(k.fingerprint) +
              '">Remove</button></div>'
            );
          })
          .join('') +
        '</div>';
    } else {
      html += '<p class="st-help">No keys yet.</p>';
    }
    html +=
      '<div class="st-field" style="margin-top:10px"><label for="sys-ssh-key">Add a public key</label>' +
      '<textarea id="sys-ssh-key" class="input" rows="3" spellcheck="false"></textarea>' +
      '<span class="st-help">Paste a <code>.pub</code> file. Never a private key.</span></div>' +
      '<div class="st-inline-actions"><button type="button" class="st-btn" data-act="ssh-add-key">Add key</button></div>' +
      '</div>';
    return html;
  }

  /** Factory reset: typed ERASE, then the host erases DATA on the next boot. */
  function renderReset() {
    return (
      '<div class="st-card"><div class="st-card-head"><h2>Factory reset</h2></div>' +
      '<p class="st-help">Erases all data, settings, Wi-Fi and SSH, then restarts like a new box. <a href="#backup">Download a backup</a> first.</p>' +
      '<div class="st-field"><label for="sys-reset-confirm">Type ERASE to confirm</label>' +
      '<input id="sys-reset-confirm" class="input" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false"></div>' +
      '<div class="st-inline-actions"><button type="button" class="st-btn st-btn-danger" data-act="factory-reset" disabled>Erase everything and restart</button></div>' +
      '<div class="test-status" id="sys-reset-status" role="status"></div></div>'
    );
  }
  function resetConfirmed() {
    var input = document.getElementById('sys-reset-confirm');
    return !!input && input.value.trim().toUpperCase() === 'ERASE';
  }

  function status(id, msg, tone) {
    var el = document.getElementById(id);
    if (!el) return;
    el.className = 'test-status' + (tone ? ' ' + tone : '');
    el.textContent = msg || '';
  }

  // ── Load ─────────────────────────────────────────────────────────────
  async function load() {
    try {
      var data = await api('GET', '');
      if (!data.appliance && !data.container) {
        if (navItem) navItem.hidden = true;
        if (netRoot) netRoot.hidden = true;
        return data;
      }
      state = data;
      if (data.container) {
        if (netRoot) netRoot.hidden = true;
        if (resetRoot) resetRoot.hidden = true;
        var lede = document.querySelector('#section-system .st-lede');
        if (lede) lede.textContent = 'Restart Epilykos without touching the computer it runs on.';
        if (navItem) navItem.hidden = false;
        render();
        return state;
      }
    } catch (e) {
      state = { error: e.message };
    }
    if (navItem) navItem.hidden = false;
    if (netRoot) netRoot.hidden = false;
    render();
    return state;
  }

  // ── Actions ──────────────────────────────────────────────────────────
  async function waitForReturn() {
    // The box comes back with the same address; reload once it answers.
    var started = Date.now();
    await new Promise(function (r) {
      setTimeout(r, 15000);
    });
    while (Date.now() - started < 10 * 60 * 1000) {
      try {
        var res = await fetch('/healthz', { cache: 'no-store' });
        if (res.ok) {
          location.reload();
          return;
        }
      } catch (_) {
        /* still down */
      }
      await new Promise(function (r) {
        setTimeout(r, 5000);
      });
    }
  }

  // Follow the dashboard to its new port. fetch() can't reach another
  // origin under the page's CSP (connect-src 'self'), but an image can:
  // the app icon loads from the new port once Epilykos answers there.
  async function followToPort(port) {
    var started = Date.now();
    await new Promise(function (r) {
      setTimeout(r, 8000);
    });
    while (Date.now() - started < 10 * 60 * 1000) {
      var up = await new Promise(function (resolve) {
        var img = new Image();
        var timer = setTimeout(function () {
          img.src = '';
          resolve(false);
        }, 4000);
        img.onload = function () {
          clearTimeout(timer);
          resolve(true);
        };
        img.onerror = function () {
          clearTimeout(timer);
          resolve(false);
        };
        img.src = originForPort(port) + '/icons/icon-192.png?t=' + Date.now();
      });
      if (up) {
        location.href = originForPort(port) + location.pathname + location.hash;
        return;
      }
      await new Promise(function (r) {
        setTimeout(r, 3000);
      });
    }
    status(
      'sys-port-status',
      'Epilykos has not answered on port ' + port + ' yet. Try ' + originForPort(port) + '/ in a minute.',
      'error'
    );
  }

  async function onClick(ev) {
    var btn = ev.target.closest('button');
    if (!btn || !ev.currentTarget.contains(btn)) return;
    var act = btn.dataset.act;
    var removeKey = btn.dataset.removeKey;
    try {
      if (act === 'restart') {
        var inDocker = !!state.container;
        if (
          !(await confirmIt(
            inDocker
              ? {
                  title: 'Restart Epilykos?',
                  message: 'Epilykos stops and starts again. The dashboard is back in under a minute.',
                  confirmLabel: 'Restart',
                }
              : {
                  title: 'Restart the appliance?',
                  message: 'Epilykos stops, the box restarts, and the dashboard comes back in a minute or two.',
                  confirmLabel: 'Restart',
                }
          ))
        )
          return;
        btn.disabled = true;
        await api('POST', '/restart');
        status('sys-power-status', 'Restarting… this page reloads when Epilykos is back.', 'warning');
        waitForReturn();
      } else if (act === 'factory-reset') {
        if (!resetConfirmed()) return;
        btn.disabled = true;
        document.getElementById('sys-reset-confirm').disabled = true;
        await api('POST', '/factory-reset', { confirm: document.getElementById('sys-reset-confirm').value });
        status(
          'sys-reset-status',
          'Erasing and restarting. This takes a few minutes, then the box waits for setup.',
          'warning'
        );
      } else if (act === 'shutdown') {
        if (
          !(await confirmIt({
            title: 'Shut down the appliance?',
            message: 'Monitoring stops until the power is unplugged and plugged back in.',
            confirmLabel: 'Shut down',
          }))
        )
          return;
        btn.disabled = true;
        await api('POST', '/shutdown');
        status(
          'sys-power-status',
          'Shutting down. Unplug the power once the green light on the board stops flashing.',
          'warning'
        );
      } else if (act === 'wifi') {
        var r = await api('POST', '/wifi-setup');
        state.wifi_setup_until = r.wifi_setup_until;
        render();
        status('sys-wifi-status', 'Bluetooth setup is open until ' + untilText(r.wifi_setup_until) + '.', 'success');
      } else if (act === 'port') {
        var raw = document.getElementById('sys-port').value.trim();
        var newPort = Number(raw);
        if (!/^\d+$/.test(raw) || !(newPort === 80 || (newPort >= 1024 && newPort <= 65535))) {
          status('sys-port-status', 'Choose 80 or a port from 1024 to 65535.', 'error');
          return;
        }
        if (newPort === (state.port || 3000)) {
          status('sys-port-status', 'Epilykos is already on port ' + newPort + '.', 'success');
          return;
        }
        if (
          !(await confirmIt({
            title: 'Move Epilykos to port ' + newPort + '?',
            message:
              'Epilykos restarts and the dashboard moves to ' + originForPort(newPort) + '/. Update any bookmarks.',
            confirmLabel: 'Change port',
          }))
        )
          return;
        btn.disabled = true;
        await api('POST', '/port', { port: newPort });
        status(
          'sys-port-status',
          'Restarting on port ' + newPort + '… this page moves there when Epilykos is back.',
          'warning'
        );
        followToPort(newPort);
      } else if (act === 'ssh-toggle') {
        var turningOn = !state.ssh.enabled;
        if (
          !turningOn &&
          !(await confirmIt({
            title: 'Turn SSH off?',
            message: 'Open SSH sessions are closed. The password and keys are kept for next time.',
            confirmLabel: 'Turn off',
          }))
        )
          return;
        state.ssh = (await api('POST', turningOn ? '/ssh/enable' : '/ssh/disable')).ssh;
        render();
        status('sys-ssh-status', turningOn ? 'SSH is on.' : 'SSH is off.', 'success');
      } else if (act === 'ssh-password') {
        var pw = document.getElementById('sys-ssh-pw').value;
        if (pw.length < 8) {
          status('sys-ssh-status', 'The password needs at least 8 characters.', 'error');
          return;
        }
        state.ssh = (await api('POST', '/ssh/password', { password: pw })).ssh;
        render();
        status('sys-ssh-status', 'SSH password saved.', 'success');
      } else if (act === 'ssh-clear') {
        if (
          !(await confirmIt({
            title: 'Remove the SSH password?',
            message: 'Only the public keys can log in afterwards.',
            confirmLabel: 'Remove',
          }))
        )
          return;
        state.ssh = (await api('POST', '/ssh/password/clear')).ssh;
        render();
        status('sys-ssh-status', 'SSH password removed.', 'success');
      } else if (act === 'ssh-add-key') {
        var key = document.getElementById('sys-ssh-key').value.trim();
        if (/PRIVATE KEY/.test(key)) {
          status(
            'sys-ssh-status',
            'That is a private key. Paste the .pub file instead, and keep the private key secret.',
            'error'
          );
          return;
        }
        state.ssh = (await api('POST', '/ssh/keys', { key: key })).ssh;
        render();
        status('sys-ssh-status', 'Key added.', 'success');
      } else if (removeKey) {
        if (
          !(await confirmIt({
            title: 'Remove this key?',
            message: 'Whoever holds it can no longer log in.',
            confirmLabel: 'Remove',
          }))
        )
          return;
        state.ssh = (await api('POST', '/ssh/keys/remove', { fingerprint: removeKey })).ssh;
        render();
        status('sys-ssh-status', 'Key removed.', 'success');
      }
    } catch (e) {
      btn.disabled = false;
      var target =
        /^ssh|^$/.test(act || '') || removeKey
          ? 'sys-ssh-status'
          : act === 'wifi'
            ? 'sys-wifi-status'
            : act === 'port'
              ? 'sys-port-status'
              : act === 'factory-reset'
                ? 'sys-reset-status'
                : 'sys-power-status';
      if (act === 'factory-reset') {
        var box = document.getElementById('sys-reset-confirm');
        if (box) box.disabled = false;
        btn.disabled = !resetConfirmed();
      }
      status(target, e.message, 'error');
      toast(e.message, 'error');
    }
  }
  root.addEventListener('click', onClick);
  if (resetRoot) {
    resetRoot.addEventListener('click', onClick);
    resetRoot.addEventListener('input', function () {
      var btn = resetRoot.querySelector('[data-act="factory-reset"]');
      if (btn) btn.disabled = !resetConfirmed();
    });
    resetRoot.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Enter' || ev.target.id !== 'sys-reset-confirm') return;
      ev.preventDefault();
      var btn = resetRoot.querySelector('[data-act="factory-reset"]');
      if (btn && !btn.disabled) btn.click();
    });
  }
  if (netRoot) {
    netRoot.addEventListener('click', onClick);
    // The port box sits in the settings form: Enter changes the port
    // instead of submitting the form.
    netRoot.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Enter' || ev.target.id !== 'sys-port') return;
      ev.preventDefault();
      var btn = netRoot.querySelector('[data-act="port"]');
      if (btn && !btn.disabled) btn.click();
    });
  }

  document.addEventListener('st:section-shown', function (ev) {
    if (ev.detail && (ev.detail.section === 'system' || ev.detail.section === 'network')) load();
  });
  load();
})();
