/**
 * Settings → Network → Remote access (Tailscale). Self-contained: talks to
 * /api/remote/tailscale and saves nothing through the save bar (the card has
 * data-own-save). Polls while the section is open: every 3 s while waiting on
 * the user (sign in, enable HTTPS), otherwise every 20 s.
 */
(function () {
  'use strict';

  var root = document.getElementById('rm-root');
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

  var st = null,
    open = false,
    timer = null,
    busy = false;

  function api(path, body) {
    var opts = { headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' } };
    if (body !== undefined) {
      opts.method = 'POST';
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    return fetch('/api/remote/tailscale' + path, opts).then(function (res) {
      return res
        .json()
        .catch(function () {
          return {};
        })
        .then(function (data) {
          if (res.status === 401) {
            location.href = '/login';
            throw new Error('Signed out');
          }
          if (!res.ok) {
            var e = new Error(data.error || 'HTTP ' + res.status);
            e.code = data.code;
            throw e;
          }
          return data;
        });
    });
  }

  function badge(text, tone) {
    var b = document.getElementById('rm-badge');
    if (!b) return;
    b.hidden = !text;
    b.textContent = text || '';
    b.className = 'st-badge' + (tone ? ' is-' + tone : '');
  }

  function waiting() {
    return (
      st &&
      (st.state === 'starting' ||
        st.state === 'needs-login' ||
        (st.state === 'running' && !st.serving && st.enableLink))
    );
  }

  function schedule() {
    clearTimeout(timer);
    if (!open || document.hidden) return;
    timer = setTimeout(
      function () {
        refresh().then(schedule);
      },
      waiting() ? 3000 : 20000
    );
  }

  function refresh() {
    if (busy) return Promise.resolve();
    return api('')
      .then(function (data) {
        st = data;
        render();
      })
      .catch(function (e) {
        root.innerHTML = '<p class="st-help">Could not read remote access: ' + esc(e.message) + '</p>';
      });
  }

  function act(path, body, okMsg) {
    busy = true;
    render();
    return api(path, body)
      .then(function (data) {
        st = data;
        busy = false;
        render();
        if (data.filledRemoteUrl) toast('Address away from home set to ' + data.privateUrl);
        else if (okMsg) toast(okMsg);
      })
      .catch(function (e) {
        busy = false;
        render();
        toast(e.message, 'error');
        throw e;
      })
      .then(schedule, schedule);
  }

  function copyButton(text) {
    return '<button type="button" class="st-btn rm-copy" data-copy="' + esc(text) + '">Copy</button>';
  }

  function render() {
    if (!st) return;
    var h = '';
    var about =
      '<p class="st-help">Reach your dashboard away from home with <a href="https://tailscale.com" target="_blank" rel="noopener">Tailscale</a>, with no port forwarding.</p>';
    var dis = busy ? ' disabled' : '';
    if (st.state === 'not-installed') {
      badge('');
      h = about + '<p class="st-help"><strong>Not included in this install.</strong> Update Epilykos to use it.</p>';
    } else if (st.state === 'off') {
      badge('');
      h =
        about +
        '<div class="st-inline-actions"><button type="button" class="st-btn st-btn-primary" id="rm-connect"' +
        dis +
        '>' +
        (busy ? 'Starting…' : 'Connect with Tailscale') +
        '</button></div>';
    } else if (st.state === 'starting' || (st.state === 'needs-login' && !st.signInLink)) {
      badge('Starting');
      h = '<p class="st-help">Starting Tailscale…</p>' + offButton();
    } else if (st.state === 'needs-login') {
      badge('Sign in needed', 'warn');
      h = st.needsApproval
        ? '<p>Approve this device in the <a href="https://login.tailscale.com/admin/machines" target="_blank" rel="noopener">Tailscale admin console</a>.</p>'
        : '<p><strong>Sign in to Tailscale.</strong> Open the link or scan the code.</p>' +
          '<div class="rm-pair" data-sensitive-display="tailscale-signin" data-sensitive-label="sign-in link and code"><div class="rm-qr" aria-hidden="true">' +
          (st.signInQr || '') +
          '</div><div class="rm-pair-text">' +
          '<a class="st-btn st-btn-primary" href="' +
          esc(st.signInLink) +
          '" target="_blank" rel="noopener">Open sign-in page</a>' +
          '<p class="st-help">This page updates by itself once you have signed in.</p></div></div>';
      h += offButton();
    } else if (st.state === 'running') {
      var where =
        '<p class="st-help">Connected as <strong>' +
        esc(st.dnsName || 'this device') +
        '</strong>' +
        (st.tailnet ? ' on ' + esc(st.tailnet) : '') +
        (st.version ? ' · Tailscale ' + esc(st.version) : '') +
        '.</p>';
      if (!st.serving) {
        badge('Connected', 'ok');
        h = where;
        if (st.enableLink) {
          h +=
            '<p><strong>Turn on HTTPS in Tailscale</strong> for a secure address.</p>' +
            '<div class="st-inline-actions"><a class="st-btn st-btn-primary" href="' +
            esc(st.enableLink) +
            '" target="_blank" rel="noopener">Turn on HTTPS</a></div>' +
            '<p class="st-help">This page updates by itself once it is on.</p>';
        } else {
          h +=
            '<div class="st-inline-actions"><button type="button" class="st-btn st-btn-primary" id="rm-serve"' +
            dis +
            '>' +
            (busy ? 'Setting up…' : 'Create my address') +
            '</button></div>';
        }
        h += offButton();
      } else {
        badge(st.funnel ? 'Open to the internet' : 'Private', st.funnel ? 'warn' : 'ok');
        h =
          where +
          '<div class="rm-pair" data-sensitive-display="tailscale-url" data-sensitive-label="address and QR code"><div class="rm-qr" aria-hidden="true">' +
          (st.urlQr || '') +
          '</div><div class="rm-pair-text">' +
          '<div class="rm-url"><a href="' +
          esc(st.privateUrl) +
          '" target="_blank" rel="noopener">' +
          esc(st.privateUrl) +
          '</a>' +
          copyButton(st.privateUrl) +
          '</div>' +
          '<p class="st-help">' +
          (st.funnel
            ? 'Anyone with this address can reach your sign-in page from any browser.'
            : 'Only devices on your Tailscale account can open it.') +
          '</p></div></div>' +
          (st.funnel ? '<p class="rm-warn">Open to the internet. Keep your admin password long and private.</p>' : '') +
          '<div class="st-toggle-row"><span class="toggle-wrap"><label class="toggle-switch"><input type="checkbox" id="rm-funnel"' +
          (st.funnel ? ' checked' : '') +
          dis +
          (st.funnelAllowed || st.funnel ? '' : ' data-needs-enable="1"') +
          '><span class="slider"></span></label><label for="rm-funnel">Open to the internet</label></span></div>' +
          '<p class="st-help">Lets any browser open the address.</p>' +
          (st.enableLink
            ? '<p class="st-help"><a href="' +
              esc(st.enableLink) +
              '" target="_blank" rel="noopener">Allow it in Tailscale</a> first, then try again.</p>'
            : '') +
          offButton();
      }
    } else {
      badge('Stopped', 'warn');
      h =
        '<p class="st-help">Tailscale is stopped (' +
        esc(st.backendState || st.state) +
        ').</p><div class="st-inline-actions"><button type="button" class="st-btn" id="rm-connect"' +
        dis +
        '>Connect again</button></div>' +
        offButton();
    }
    if (st.error && st.state === 'starting') h += '<p class="st-help">' + esc(st.error) + '</p>';
    root.innerHTML = h;
  }

  function offButton() {
    return (
      '<div class="st-inline-actions rm-off"><button type="button" class="st-btn st-btn-danger-text" id="rm-disconnect"' +
      (busy ? ' disabled' : '') +
      '>Turn off remote access</button></div>'
    );
  }

  function askPassword() {
    var body = document.createElement('div');
    body.innerHTML =
      '<p>Anyone can reach your sign-in page and try passwords. Use an admin password of 12 or more characters.</p>' +
      '<div class="st-field"><label for="rm-pw">Admin password</label><input id="rm-pw" class="input" type="password" autocomplete="current-password" required></div>';
    var input = body.querySelector('input');
    setTimeout(function () {
      input.focus();
    }, 50);
    return shell
      .openDialog({
        title: 'Open your dashboard to the internet?',
        body: body,
        actions: [
          { label: 'Cancel', value: null },
          { label: 'Open to the internet', value: 'ok', kind: 'danger' },
        ],
      })
      .then(function (r) {
        return r && r.value === 'ok' ? input.value : null;
      });
  }

  root.addEventListener('click', function (e) {
    var t = e.target.closest('button');
    if (!t || t.disabled) return;
    if (t.id === 'rm-connect') act('/connect', {}).catch(function () {});
    else if (t.id === 'rm-serve') act('/serve', {}).catch(function () {});
    else if (t.id === 'rm-disconnect') {
      var ask = window.stConfirm
        ? window.stConfirm({
            title: 'Turn off remote access?',
            message: 'This device leaves your Tailscale network, and its remote address stops working.',
            confirmLabel: 'Turn off',
          })
        : Promise.resolve(true);
      Promise.resolve(ask).then(function (yes) {
        if (yes) act('/disconnect', {}, 'Remote access turned off').catch(function () {});
      });
    } else if (t.classList.contains('rm-copy')) {
      var text = t.dataset.copy;
      (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(
        function () {
          toast('Copied');
        },
        function () {
          toast(text);
        }
      );
    }
  });

  root.addEventListener('change', function (e) {
    if (e.target.id !== 'rm-funnel') return;
    var box = e.target,
      on = box.checked;
    box.checked = !on; // stays as it was until the server agrees
    if (!on) {
      act('/funnel', { on: false }, 'Closed to the internet').catch(function () {});
      return;
    }
    askPassword().then(function (pw) {
      if (pw === null) return;
      return act('/funnel', { on: true, password: pw }, 'Open to the internet').catch(function () {});
    });
  });

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && open) refresh().then(schedule);
    else clearTimeout(timer);
  });
  document.addEventListener('st:section-shown', function (ev) {
    open = ev.detail && ev.detail.section === 'network';
    if (open) refresh().then(schedule);
    else clearTimeout(timer);
  });
})();

/**
 * Settings → Network → Cloudflare Tunnel. For a public address on your own
 * domain: paste the tunnel token (or the whole install command) from the
 * Cloudflare dashboard. Talks to /api/remote/cloudflare; the token is never
 * sent back to the page.
 */
(function () {
  'use strict';

  var root = document.getElementById('cf-root');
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

  var st = null,
    open = false,
    timer = null,
    busy = false;

  function api(path, body) {
    var opts = { headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' } };
    if (body !== undefined) {
      opts.method = 'POST';
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    return fetch('/api/remote/cloudflare' + path, opts).then(function (res) {
      return res
        .json()
        .catch(function () {
          return {};
        })
        .then(function (data) {
          if (res.status === 401) {
            location.href = '/login';
            throw new Error('Signed out');
          }
          if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
          return data;
        });
    });
  }

  function badge(text, tone) {
    var b = document.getElementById('cf-badge');
    if (!b) return;
    b.hidden = !text;
    b.textContent = text || '';
    b.className = 'st-badge' + (tone ? ' is-' + tone : '');
  }

  function schedule() {
    clearTimeout(timer);
    if (!open || document.hidden) return;
    timer = setTimeout(
      function () {
        refresh().then(schedule);
      },
      st && st.state === 'connecting' ? 3000 : 20000
    );
  }

  function refresh() {
    if (busy) return Promise.resolve();
    return api('')
      .then(function (data) {
        st = data;
        render();
      })
      .catch(function (e) {
        root.innerHTML = '<p class="st-help">Could not read the tunnel: ' + esc(e.message) + '</p>';
      });
  }

  function form() {
    var port = st.port || 3000;
    return (
      '<p class="st-help">A public address on your own domain through Cloudflare. Needs a Cloudflare account.</p>' +
      '<ol class="cf-steps">' +
      '<li>In Cloudflare Zero Trust, go to <strong>Networks → Tunnels</strong> and create a tunnel (type <strong>Cloudflared</strong>).</li>' +
      '<li>Paste the install command below, or just the code starting <code>eyJ</code>.</li>' +
      '<li>Under <strong>Public hostname</strong>, add your address with service <strong>HTTP</strong> and URL <code>localhost:' +
      esc(port) +
      '</code>.</li>' +
      '</ol>' +
      '<div class="st-field"><label for="cf-token">Tunnel token or install command</label><input id="cf-token" class="input" type="password" autocomplete="off" spellcheck="false"></div>' +
      '<div class="st-field"><label for="cf-url">Public address</label><input id="cf-url" class="input" type="text" inputmode="url" autocomplete="off" spellcheck="false"><span class="st-help">The hostname from step 3. Fills in “Address away from home” if that is empty.</span></div>' +
      '<div class="st-inline-actions"><button type="button" class="st-btn st-btn-primary" id="cf-connect"' +
      (busy ? ' disabled' : '') +
      '>' +
      (busy ? 'Connecting…' : 'Connect tunnel') +
      '</button></div>' +
      '<p class="st-help">Optional: add Cloudflare Access for an extra sign-in.</p>'
    );
  }

  function render() {
    if (!st) return;
    var h;
    if (st.state === 'not-installed') {
      badge('');
      h = '<p class="st-help"><strong>Not included in this install.</strong> Update Epilykos to use it.</p>';
    } else if (st.state === 'off') {
      badge('');
      h = form();
    } else {
      var connected = st.state === 'connected';
      badge(
        connected ? 'Connected' : st.state === 'error' ? 'Problem' : 'Connecting',
        connected ? 'ok' : st.state === 'error' ? 'error' : 'warn'
      );
      h =
        '<p class="st-help">' +
        (connected
          ? 'Connected to Cloudflare (' + esc(st.connections) + ' connection' + (st.connections === 1 ? '' : 's') + ').'
          : st.state === 'error'
            ? 'The tunnel is not connecting.'
            : 'Connecting to Cloudflare…') +
        (st.tunnelId ? ' Tunnel <code>' + esc(String(st.tunnelId).slice(0, 8)) + '…</code>.' : '') +
        '</p>';
      if (st.error && !connected) h += '<p class="rm-warn">' + esc(st.error) + '</p>';
      if (st.publicUrl) {
        h +=
          '<div class="rm-pair" data-sensitive-display="tunnel-url" data-sensitive-label="address and QR code"><div class="rm-qr" aria-hidden="true">' +
          (st.urlQr || '') +
          '</div><div class="rm-pair-text">' +
          '<div class="rm-url"><a href="' +
          esc(st.publicUrl) +
          '" target="_blank" rel="noopener">' +
          esc(st.publicUrl) +
          '</a><button type="button" class="st-btn cf-copy" data-copy="' +
          esc(st.publicUrl) +
          '">Copy</button></div>' +
          '<p class="st-help">Open to the internet. On a Cloudflare error, point the hostname at <code>localhost:' +
          esc(st.port || 3000) +
          '</code> (service HTTP).</p></div></div>';
      }
      h +=
        '<div class="st-inline-actions rm-off"><button type="button" class="st-btn st-btn-danger-text" id="cf-disconnect"' +
        (busy ? ' disabled' : '') +
        '>Turn off tunnel</button></div>';
    }
    root.innerHTML = h;
  }

  function askPassword() {
    var body = document.createElement('div');
    body.innerHTML =
      '<p>Your address will be reachable from anywhere. Use an admin password of 12 or more characters.</p>' +
      '<div class="st-field"><label for="cf-pw">Admin password</label><input id="cf-pw" class="input" type="password" autocomplete="current-password" required></div>';
    var input = body.querySelector('input');
    return shell
      .openDialog({
        title: 'Open your dashboard to the internet?',
        body: body,
        actions: [
          { label: 'Cancel', value: null },
          { label: 'Connect tunnel', value: 'ok', kind: 'danger' },
        ],
      })
      .then(function (r) {
        return r && r.value === 'ok' ? input.value : null;
      });
  }

  root.addEventListener('click', function (e) {
    var t = e.target.closest('button');
    if (!t || t.disabled) return;
    if (t.id === 'cf-connect') {
      var token = document.getElementById('cf-token').value,
        url = document.getElementById('cf-url').value;
      if (!token.trim()) {
        toast('Paste the tunnel token or install command first', 'error');
        document.getElementById('cf-token').focus();
        return;
      }
      askPassword().then(function (pw) {
        if (pw === null) return;
        busy = true;
        render();
        return api('/connect', { token: token, publicUrl: url, password: pw })
          .then(
            function (data) {
              st = data;
              busy = false;
              render();
              toast(data.filledRemoteUrl ? 'Tunnel on. Address away from home set to ' + data.publicUrl : 'Tunnel on');
            },
            function (err) {
              busy = false;
              render();
              toast(err.message, 'error');
              // keep what was typed so it can be corrected
              var tk = document.getElementById('cf-token'),
                u = document.getElementById('cf-url');
              if (tk) tk.value = token;
              if (u) u.value = url;
            }
          )
          .then(schedule);
      });
    } else if (t.id === 'cf-disconnect') {
      var ask = window.stConfirm
        ? window.stConfirm({
            title: 'Turn off the tunnel?',
            message: 'Your public address stops working and the token is forgotten.',
            confirmLabel: 'Turn off',
          })
        : Promise.resolve(true);
      Promise.resolve(ask).then(function (yes) {
        if (!yes) return;
        busy = true;
        render();
        return api('/disconnect', {}).then(
          function (data) {
            st = data;
            busy = false;
            render();
            toast('Tunnel turned off');
          },
          function (err) {
            busy = false;
            render();
            toast(err.message, 'error');
          }
        );
      });
    } else if (t.classList.contains('cf-copy')) {
      var text = t.dataset.copy;
      (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(
        function () {
          toast('Copied');
        },
        function () {
          toast(text);
        }
      );
    }
  });

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && open) refresh().then(schedule);
    else clearTimeout(timer);
  });
  document.addEventListener('st:section-shown', function (ev) {
    open = ev.detail && ev.detail.section === 'network';
    if (open) refresh().then(schedule);
    else clearTimeout(timer);
  });
})();
