/**
 * Settings → Security → API tokens. Self-contained: talks to /api/tokens and saves nothing through
 * the save bar (the card has data-own-save). Loaded after settings-shell.js.
 *
 * A token lets a script or an agent (Hermes, Claude Code, Home Assistant) use the API without the
 * password. Making one asks for the password; the token is shown once.
 */
(function () {
  'use strict';

  var root = document.getElementById('tok-root');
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

  var SCOPES = {
    read: { label: 'Read only', help: 'Readings, history, devices, settings, automations and health. Changes nothing.' },
    control: {
      label: 'Read and control',
      help: 'Also automations, device settings within their limits, switches, and notices. Device changes still need "Allow device changes" on the Controls page.',
    },
    admin: {
      label: 'Full admin',
      help: 'Everything Settings can do, except passwords, tokens, backups and restore, SSH, remote access and updates.',
    },
  };

  function api(path, body) {
    var opts = { headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' } };
    if (body !== undefined) {
      opts.method = 'POST';
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    return fetch('/api/tokens' + path, opts).then(function (res) {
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

  function el(tag, attrs, html) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      n.setAttribute(k, attrs[k]);
    });
    if (html != null) n.innerHTML = html;
    return n;
  }

  function when(ms) {
    return ms ? new Date(ms).toLocaleString() : 'never';
  }

  function render(tokens) {
    root.innerHTML = '';
    root.appendChild(
      el(
        'p',
        { class: 'st-help' },
        'Let a script or an AI agent use Epilykos without your password. Each request sends ' +
          '<code>Authorization: Bearer &lt;token&gt;</code> to <code>/api/…</code>. Give each agent its own token, ' +
          'with the least it needs, and revoke it when you stop using it.'
      )
    );
    var badge = document.getElementById('tok-badge');
    if (badge) {
      badge.hidden = !tokens.length;
      badge.textContent = tokens.length + (tokens.length === 1 ? ' token' : ' tokens');
    }
    if (tokens.length) {
      var list = el('ul', { class: 'st-list', style: 'list-style:none;padding:0;margin:0 0 12px;' });
      tokens.forEach(function (t) {
        var li = el('li', { style: 'display:flex;gap:12px;align-items:center;justify-content:space-between;padding:8px 0;border-bottom:1px solid var(--border, rgba(127,127,127,.2));' });
        var info = el(
          'div',
          {},
          '<strong>' + esc(t.name) + '</strong> <span class="st-help" style="display:inline">· ' +
            esc((SCOPES[t.scope] || {}).label || t.scope) + ' · ends in …' + esc(t.hint) + '</span>' +
            '<div class="st-help" style="margin:2px 0 0">Made ' + esc(when(t.createdAt)) + '. Last used ' + esc(when(t.lastUsedAt)) +
            (t.lastUsedFrom ? ' from ' + esc(t.lastUsedFrom) : '') + '.</div>'
        );
        var revoke = el('button', { type: 'button', class: 'st-btn st-btn-danger-text' }, 'Revoke');
        revoke.addEventListener('click', function () {
          confirmRevoke(t);
        });
        li.appendChild(info);
        li.appendChild(revoke);
        list.appendChild(li);
      });
      root.appendChild(list);
    }
    var add = el('button', { type: 'button', class: 'st-btn st-btn-primary' }, 'Add token');
    add.addEventListener('click', addToken);
    var row = el('div', { class: 'st-inline-actions' });
    row.appendChild(add);
    root.appendChild(row);
  }

  function load() {
    return api('/')
      .then(function (data) {
        render(data.tokens || []);
      })
      .catch(function (e) {
        root.innerHTML = '<p class="st-help" role="alert">Could not load the tokens: ' + esc(e.message) + '</p>';
      });
  }

  function confirmRevoke(t) {
    shell
      .openDialog({
        title: 'Revoke "' + t.name + '"?',
        body: '<p>Anything using this token stops working at once. This can\'t be undone; you can make a new token instead.</p>',
        actions: [
          { label: 'Cancel', value: null },
          { label: 'Revoke', value: 'ok', kind: 'danger' },
        ],
      })
      .then(function (r) {
        if (r.value !== 'ok') return;
        return api('/' + encodeURIComponent(t.id) + '/revoke', {}).then(function (data) {
          render(data.tokens || []);
          toast('Token revoked');
        });
      })
      .catch(function (e) {
        toast(e.message, 'error');
      });
  }

  function addToken(message) {
    var body = document.createElement('div');
    if (typeof message === 'string' && message) {
      body.appendChild(el('p', { class: 'st-help', role: 'alert', style: 'color: var(--danger, #dc6b4a);' }, esc(message)));
    }
    var name = el('div', { class: 'st-field' });
    name.appendChild(el('label', { for: 'tok-name' }, 'Name'));
    name.appendChild(el('input', { id: 'tok-name', name: 'tok-name', class: 'input', maxlength: '40', required: '', autocomplete: 'off', placeholder: 'Hermes' }));
    body.appendChild(name);
    var scope = el('div', { class: 'st-field' });
    scope.appendChild(el('label', { for: 'tok-scope' }, 'What it may do'));
    var select = el('select', { id: 'tok-scope', name: 'tok-scope', class: 'input' });
    Object.keys(SCOPES).forEach(function (k) {
      select.appendChild(el('option', { value: k }, esc(SCOPES[k].label)));
    });
    scope.appendChild(select);
    var scopeHelp = el('p', { class: 'st-help' }, esc(SCOPES.read.help));
    select.addEventListener('change', function () {
      scopeHelp.textContent = (SCOPES[select.value] || {}).help || '';
    });
    scope.appendChild(scopeHelp);
    body.appendChild(scope);
    var pw = el('div', { class: 'st-field' });
    pw.appendChild(el('label', { for: 'tok-password' }, 'Your password'));
    pw.appendChild(el('input', { id: 'tok-password', name: 'tok-password', type: 'password', class: 'input', required: '', autocomplete: 'current-password' }));
    body.appendChild(pw);
    shell
      .openDialog({
        title: 'Add an API token',
        body: body,
        actions: [
          { label: 'Cancel', value: null },
          { label: 'Make token', value: 'ok', kind: 'primary' },
        ],
      })
      .then(function (r) {
        if (r.value !== 'ok') return;
        var f = r.form.elements;
        return api('/', { name: f['tok-name'].value, scope: f['tok-scope'].value, password: f['tok-password'].value })
          .then(function (data) {
            showToken(data.token, data.record);
            load();
          })
          .catch(function (e) {
            addToken(e.message);
          });
      });
  }

  function showToken(token, record) {
    var base = location.origin;
    // The example leaves the token out, so it can sit on screen while the token itself stays masked.
    var example = 'curl -H "Authorization: Bearer YOUR_TOKEN" ' + base + '/api/auth/status';
    var body = document.createElement('div');
    body.appendChild(el('p', {}, 'Copy it now. It is shown only this once; if you lose it, revoke it and make another.'));
    var box = el('div', { 'data-sensitive-display': 'api-token', 'data-sensitive-label': 'API token' });
    var pre = el('pre', { class: 'st-code', 'aria-label': 'API token', style: 'user-select: all; white-space: pre-wrap; word-break: break-all;' });
    pre.textContent = token;
    box.appendChild(pre);
    body.appendChild(box);
    var copy = el('button', { type: 'button', class: 'st-btn' }, 'Copy');
    copy.addEventListener('click', function () {
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(token).then(
          function () {
            toast('Token copied');
          },
          function () {
            toast('Select the token and copy it by hand', 'error');
          }
        );
      } else {
        var sel = window.getSelection();
        var range = document.createRange();
        range.selectNodeContents(pre);
        sel.removeAllRanges();
        sel.addRange(range);
        toast('Selected: press Copy on your keyboard');
      }
    });
    var row = el('div', { class: 'st-inline-actions' });
    row.appendChild(copy);
    body.appendChild(row);
    body.appendChild(el('p', { class: 'st-help' }, 'Try it:'));
    var ex = el('pre', { class: 'st-code', style: 'white-space: pre-wrap; word-break: break-all;' });
    ex.textContent = example;
    body.appendChild(ex);
    // The same token connects an AI agent over MCP (modules/mcpServer.js).
    body.appendChild(el('p', { class: 'st-help' }, 'Connect an AI agent over MCP (Claude Code shown; other agents take the same address and header):'));
    var mcp = el('pre', { class: 'st-code', style: 'white-space: pre-wrap; word-break: break-all;' });
    mcp.textContent = 'claude mcp add --transport http epilykos ' + base + '/api/mcp --header "Authorization: Bearer YOUR_TOKEN"';
    body.appendChild(mcp);
    shell.openDialog({
      title: 'Token for "' + (record && record.name) + '"',
      body: body,
      actions: [{ label: 'Done', value: 'ok', kind: 'primary' }],
    });
  }

  load();
})();
