// SPDX-License-Identifier: Apache-2.0
import http from 'node:http';
import net from 'node:net';
import { findAvailablePort, probeLocalPort } from '../server/platform.mjs';

export const CANDIDATE_BRIDGE_PORTS = [
  45678, 45679, 45680, 45681, 45682, 45683,
  45684, 45685, 45686, 45687, 45688, 45689,
];

/**
 * Generates the self-contained client-side `<script data-pipegravity-bridge="1">`
 * injected into HTML responses proxied from the local dev server.
 * Powers:
 *  1. Point-and-click visual element picker (`🎯 Inspect`) with bounding box + selector/route metadata
 *  2. Live runtime & console error capture (`window.onerror`, `unhandledrejection`, `console.error`, HTTP 5xx `fetch`)
 *  3. Route synchronization, Back/Forward/Reload/Goto navigation, and Light/Dark preview theme toggle
 */
export function buildBridgeClientScript() {
  return `<script data-pipegravity-bridge="1">
(function () {
  if (window.__pipegravity_bridge__) return;
  window.__pipegravity_bridge__ = true;

  var inspectEnabled = false;
  var overlay = null;
  var badge = null;
  var hoveredEl = null;

  function post(type, payload) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(
          Object.assign({ source: '__pipegravity_bridge__', type: type }, payload || {}),
          '*'
        );
      }
    } catch (_) {}
  }

  function currentRoute() {
    return (location.pathname || '/') + (location.search || '') + (location.hash || '');
  }

  function notifyRoute() {
    post('route', {
      route: currentRoute(),
      title: document.title || ''
    });
  }

  var origPush = history.pushState;
  var origReplace = history.replaceState;
  history.pushState = function () {
    var r = origPush.apply(this, arguments);
    setTimeout(notifyRoute, 0);
    return r;
  };
  history.replaceState = function () {
    var r = origReplace.apply(this, arguments);
    setTimeout(notifyRoute, 0);
    return r;
  };
  window.addEventListener('popstate', notifyRoute);
  window.addEventListener('hashchange', notifyRoute);
  window.addEventListener('DOMContentLoaded', notifyRoute);
  setTimeout(notifyRoute, 60);

  function ensureOverlay() {
    if (overlay && document.body && document.body.contains(overlay)) return;
    if (!document.body) return;
    overlay = document.createElement('div');
    overlay.setAttribute('data-pipegravity-overlay', '1');
    overlay.style.cssText =
      'position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #3b82f6;' +
      'background:rgba(59,130,246,0.12);border-radius:4px;display:none;box-sizing:border-box;' +
      'transition:top 40ms linear,left 40ms linear,width 40ms linear,height 40ms linear;';
    badge = document.createElement('div');
    badge.setAttribute('data-pipegravity-overlay', '1');
    badge.style.cssText =
      'position:fixed;pointer-events:none;z-index:2147483647;background:#1d4ed8;color:#fff;' +
      'font:600 11px/1.3 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;padding:3px 7px;' +
      'border-radius:4px;box-shadow:0 4px 12px rgba(0,0,0,0.28);display:none;white-space:nowrap;max-width:320px;overflow:hidden;text-overflow:ellipsis;';
    document.body.appendChild(overlay);
    document.body.appendChild(badge);
  }

  function hideOverlay() {
    if (overlay) overlay.style.display = 'none';
    if (badge) badge.style.display = 'none';
    hoveredEl = null;
  }

  function cssEscapeIdent(str) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(str);
    return String(str).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
  }

  function computeSelector(el) {
    if (!el || el.nodeType !== 1) return 'body';
    if (el.id) return '#' + cssEscapeIdent(el.id);
    var testId = el.getAttribute('data-testid') || el.getAttribute('data-qa');
    if (testId) return el.tagName.toLowerCase() + '[data-testid="' + testId.replace(/"/g, '') + '"]';

    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.body && depth < 5) {
      var part = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift('#' + cssEscapeIdent(cur.id));
        break;
      }
      var cls = Array.from(cur.classList || [])
        .filter(function (c) { return c && c.length < 36 && !/[:\\[\\]/]/.test(c); })
        .slice(0, 2);
      if (cls.length > 0) {
        part += '.' + cls.map(cssEscapeIdent).join('.');
      } else if (cur.parentElement) {
        var siblings = Array.from(cur.parentElement.children).filter(function (s) {
          return s.tagName === cur.tagName;
        });
        if (siblings.length > 1) {
          part += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
        }
      }
      parts.unshift(part);
      cur = cur.parentElement;
      depth += 1;
    }
    return parts.join(' > ') || el.tagName.toLowerCase();
  }

  function extractDataHints(el) {
    var hints = {};
    if (!el || !el.attributes) return hints;
    for (var i = 0; i < el.attributes.length; i++) {
      var attr = el.attributes[i];
      if (
        attr.name.indexOf('data-') === 0 ||
        attr.name === 'aria-label' ||
        attr.name === 'role' ||
        attr.name === 'name' ||
        attr.name === 'href'
      ) {
        hints[attr.name] = String(attr.value || '').slice(0, 120);
      }
    }
    return hints;
  }

  function setInspect(enabled) {
    inspectEnabled = Boolean(enabled);
    document.documentElement.style.cursor = inspectEnabled ? 'crosshair' : '';
    if (!inspectEnabled) hideOverlay();
    post('inspect-state', { enabled: inspectEnabled });
  }

  window.addEventListener(
    'mousemove',
    function (e) {
      if (!inspectEnabled) return;
      ensureOverlay();
      var target = e.target;
      if (!target || target.nodeType !== 1 || target.getAttribute('data-pipegravity-overlay')) return;
      hoveredEl = target;
      var rect = target.getBoundingClientRect();
      if (overlay) {
        overlay.style.display = 'block';
        overlay.style.top = rect.top + 'px';
        overlay.style.left = rect.left + 'px';
        overlay.style.width = Math.max(rect.width, 4) + 'px';
        overlay.style.height = Math.max(rect.height, 4) + 'px';
      }
      if (badge) {
        var tag = target.tagName.toLowerCase();
        var idStr = target.id ? '#' + target.id : '';
        var clsStr = Array.from(target.classList || []).slice(0, 2).map(function (c) { return '.' + c; }).join('');
        badge.textContent = tag + idStr + clsStr + ' (' + Math.round(rect.width) + '×' + Math.round(rect.height) + ')';
        badge.style.display = 'block';
        var topPos = rect.top > 26 ? rect.top - 24 : Math.min(window.innerHeight - 24, rect.bottom + 4);
        badge.style.top = Math.max(4, topPos) + 'px';
        badge.style.left = Math.max(4, Math.min(window.innerWidth - 220, rect.left)) + 'px';
      }
    },
    true
  );

  window.addEventListener(
    'click',
    function (e) {
      if (!inspectEnabled) return;
      e.preventDefault();
      e.stopPropagation();
      var el = hoveredEl || e.target;
      if (!el || el.nodeType !== 1) return;
      var rect = el.getBoundingClientRect();
      var rawText = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      post('element-selected', {
        element: {
          tag: el.tagName.toLowerCase(),
          id: el.id || '',
          classes: Array.from(el.classList || []).slice(0, 12),
          selector: computeSelector(el),
          textSnippet: rawText.slice(0, 160),
          route: currentRoute(),
          attributes: extractDataHints(el),
          rect: {
            width: Math.round(rect.width),
            height: Math.round(rect.height)
          }
        }
      });
      setInspect(false);
    },
    true
  );

  window.addEventListener(
    'keydown',
    function (e) {
      if (inspectEnabled && e.key === 'Escape') {
        e.preventDefault();
        setInspect(false);
      }
    },
    true
  );

  // Runtime & Console Error Capture
  function reportError(kind, message, stack, url) {
    post('runtime-error', {
      error: {
        kind: kind,
        message: String(message || 'Unknown error').slice(0, 1000),
        stack: String(stack || '').slice(0, 3000),
        url: String(url || ''),
        route: currentRoute(),
        timestamp: new Date().toISOString()
      }
    });
  }

  window.addEventListener('error', function (ev) {
    var msg = ev.message || (ev.error && ev.error.message) || 'Uncaught window error';
    var stack = (ev.error && ev.error.stack) || (ev.filename ? ev.filename + ':' + ev.lineno + ':' + ev.colno : '');
    reportError('onerror', msg, stack, ev.filename || location.href);
  });

  window.addEventListener('unhandledrejection', function (ev) {
    var reason = ev.reason;
    var msg = reason instanceof Error ? reason.message : String(reason || 'Unhandled Promise rejection');
    var stack = reason instanceof Error && reason.stack ? reason.stack : '';
    reportError('unhandledrejection', msg, stack, location.href);
  });

  var origConsoleError = console.error;
  console.error = function () {
    try {
      var parts = Array.from(arguments).map(function (arg) {
        if (arg instanceof Error) return arg.message;
        if (typeof arg === 'object' && arg !== null) {
          try { return JSON.stringify(arg); } catch (_) { return String(arg); }
        }
        return String(arg);
      });
      var firstErr = Array.from(arguments).find(function (a) { return a instanceof Error; });
      reportError('console.error', parts.join(' '), firstErr && firstErr.stack ? firstErr.stack : '', location.href);
    } catch (_) {}
    return origConsoleError.apply(console, arguments);
  };

  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch;
    window.fetch = function (input, init) {
      var method = (init && init.method) || 'GET';
      var reqUrl = typeof input === 'string' ? input : (input && input.url) || '';
      return origFetch.apply(this, arguments).then(function (res) {
        if (
          res &&
          res.status >= 500 &&
          (!res.headers || res.headers.get('x-pipegravity-standby') !== '1')
        ) {
          reportError(
            'http-5xx',
            'HTTP ' + res.status + ' ' + (res.statusText || '') + ' on ' + method + ' ' + reqUrl,
            '',
            reqUrl
          );
        }
        return res;
      });
    };
  }

  window.addEventListener('message', function (ev) {
    var data = ev && ev.data;
    if (!data || data.target !== '__pipegravity_bridge__') return;
    if (data.cmd === 'set-inspect') {
      setInspect(Boolean(data.enabled));
    } else if (data.cmd === 'navigate') {
      if (data.action === 'back') history.back();
      else if (data.action === 'forward') history.forward();
      else if (data.action === 'reload') location.reload();
      else if (data.action === 'goto' && typeof data.path === 'string') {
        var nextPath = data.path.trim();
        if (nextPath.charAt(0) === '/' && nextPath.charAt(1) !== '/') {
          location.assign(nextPath);
        }
      }
    } else if (data.cmd === 'set-theme') {
      var t = data.theme === 'dark' ? 'dark' : 'light';
      document.documentElement.classList.toggle('dark', t === 'dark');
      document.documentElement.setAttribute('data-theme', t);
      document.documentElement.style.colorScheme = t;
    }
  });
})();
</script>`;
}

export function injectBridgeIntoHtml(html) {
  const snippet = buildBridgeClientScript();
  if (html.includes('data-pipegravity-bridge="1"')) return html;
  const headCloseIdx = html.search(/<\/head>/i);
  if (headCloseIdx !== -1) {
    return `${html.slice(0, headCloseIdx)}${snippet}${html.slice(headCloseIdx)}`;
  }
  const bodyCloseIdx = html.search(/<\/body>/i);
  if (bodyCloseIdx !== -1) {
    return `${html.slice(0, bodyCloseIdx)}${snippet}${html.slice(bodyCloseIdx)}`;
  }
  return `${html}\n${snippet}`;
}

function escapeStandbyHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildStandbyHtml(targetPort, context = {}) {
  const rawName = String(context?.projectName || 'Your Project').trim();
  const normalizedName = rawName.toLowerCase() === 'pipegravity' ? 'PipeGravity' : rawName;
  const projName = escapeStandbyHtml(normalizedName);
  const framework = String(context?.framework || 'custom');
  const isStarter = framework === 'starter';
  const isPluginRepo = Boolean(context?.isPluginRepo);
  const isPaused = Boolean(context?.userStopped);
  const portNum = Number(targetPort) || 0;

  if (isPluginRepo) {
    return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${projName} · Plugin Repository</title>
  <style>
    :root {
      --bg: #0b1120; --card: #131c2e; --text: #f8fafc; --sub: #94a3b8;
      --border: rgba(148, 163, 184, 0.2); --badge-bg: rgba(34, 197, 94, 0.14); --badge-fg: #4ade80;
    }
    html[data-theme="light"] {
      --bg: #f8fafc; --card: #ffffff; --text: #0f172a; --sub: #475569;
      --border: rgba(15, 23, 42, 0.12); --badge-bg: rgba(22, 163, 74, 0.12); --badge-fg: #16a34a;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif;
      background: var(--bg); color: var(--text); padding: 20px;
    }
    .card {
      width: 100%; max-width: 440px; padding: 26px 24px; border-radius: 16px;
      background: var(--card); border: 1px solid var(--border); text-align: center;
      display: flex; flex-direction: column; align-items: center; gap: 10px;
    }
    .pill {
      display: inline-flex; padding: 4px 10px; border-radius: 999px;
      font-size: 11.5px; font-weight: 600; background: var(--badge-bg); color: var(--badge-fg);
    }
    h2 { margin: 2px 0 0; font-size: 18px; font-weight: 700; }
    p { margin: 0; font-size: 13px; color: var(--sub); line-height: 1.55; }
  </style>
</head>
<body>
  <div class="card">
    <span class="pill">✓ MCP Plugin / CLI Repository</span>
    <h2>${projName}</h2>
    <p>This repository builds a plugin/CLI rather than a browser web server. Open <strong>Settings (⚙)</strong> in the top left to view project instructions (<code>AGENTS.md</code>), run Lint &amp; Vitest checks, or sync with GitHub.</p>
  </div>
  ${buildBridgeClientScript()}
</body>
</html>`;
  }

  const commonScripts = `
  ${buildBridgeClientScript()}
  <script>
    (function () {
      var btn = document.getElementById('pg-standby-start');
      if (btn) {
        btn.addEventListener('click', function () {
          btn.textContent = 'Starting Preview…';
          btn.disabled = true;
          try {
            if (window.parent && window.parent !== window) {
              window.parent.postMessage({ source: '__pipegravity_bridge__', type: 'request-start-preview' }, '*');
            }
          } catch (_) {}
        });
      }
      document.querySelectorAll('[data-starter-prompt]').forEach(function (card) {
        card.addEventListener('click', function () {
          var prompt = card.getAttribute('data-starter-prompt') || '';
          try {
            if (window.parent && window.parent !== window) {
              window.parent.postMessage({ source: '__pipegravity_bridge__', type: 'starter-prompt', prompt: prompt }, '*');
            }
          } catch (_) {}
        });
      });
      var pollBusy = false;
      setInterval(function () {
        if (pollBusy) return;
        pollBusy = true;
        fetch('/__pipegravity_status__', { cache: 'no-store' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (st) {
            pollBusy = false;
            if (st && st.ready === true) {
              window.location.reload();
            }
          })
          .catch(function () { pollBusy = false; });
      }, 900);
    })();
  </script>`;

  if (!isStarter) {
    // State A: Existing App Booting / Paused — clean minimal loader (never shows starter cards!)
    const heading = isPaused ? `${projName} preview is paused` : `Starting ${projName}…`;
    const subCopy = isPaused
      ? `Click Start Preview below whenever you're ready to resume on port ${portNum}.`
      : `Connecting to local server${portNum ? ` on port ${portNum}` : ''} — your live app will appear automatically as soon as it's ready.`;

    return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Starting ${projName}</title>
  <style>
    :root {
      --bg: #0b1120; --card: #131c2e; --muted: #1b263b;
      --text: #f8fafc; --sub: #94a3b8; --border: rgba(148, 163, 184, 0.2);
      --accent: #2563eb; --accent-hover: #1d4ed8;
    }
    html[data-theme="light"] {
      --bg: #f8fafc; --card: #ffffff; --muted: #f1f5f9;
      --text: #0f172a; --sub: #475569; --border: rgba(15, 23, 42, 0.12);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif;
      background: var(--bg); color: var(--text); padding: 20px;
    }
    .boot-card {
      width: 100%; max-width: 420px; padding: 28px 24px; border-radius: 16px;
      background: var(--card); border: 1px solid var(--border);
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.22); text-align: center;
      display: flex; flex-direction: column; align-items: center; gap: 12px;
    }
    .spinner {
      width: 28px; height: 28px; border-radius: 50%;
      border: 2.5px solid var(--border); border-top-color: var(--accent);
      animation: pgspin 0.8s linear infinite;
    }
    @keyframes pgspin { to { transform: rotate(360deg); } }
    h2 { margin: 2px 0 0; font-size: 18px; font-weight: 700; letter-spacing: -0.01em; }
    p { margin: 0; font-size: 13px; color: var(--sub); line-height: 1.5; }
    .start-btn {
      margin-top: 6px; appearance: none; border: 1px solid ${isPaused ? 'transparent' : 'var(--border)'};
      border-radius: 9px; padding: 8px 15px;
      background: ${isPaused ? 'var(--accent)' : 'var(--muted)'};
      color: ${isPaused ? '#fff' : 'var(--text)'}; font: 600 12.5px/1.2 inherit;
      cursor: pointer; transition: background 120ms ease, border-color 120ms ease;
    }
    .start-btn:hover { border-color: var(--accent); }
    .start-btn:disabled { opacity: 0.65; cursor: wait; }
  </style>
</head>
<body>
  <div class="boot-card" data-target-port="${portNum}">
    ${isPaused ? '' : '<div class="spinner" aria-hidden="true"></div>'}
    <h2>${heading}</h2>
    <p>${subCopy}</p>
    <button id="pg-standby-start" class="start-btn" type="button">▶ Start Preview</button>
  </div>
  ${commonScripts}
</body>
</html>`;
  }

  // State B: Empty / Brand-New Folder (`framework === 'starter'`)
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>PipeGravity · Welcome</title>
  <style>
    :root {
      --bg: #0b1120; --card: #131c2e; --muted: #1b263b;
      --text: #f8fafc; --sub: #94a3b8; --border: rgba(148, 163, 184, 0.2);
      --accent: #2563eb; --accent-hover: #1d4ed8;
    }
    html[data-theme="light"] {
      --bg: #f8fafc; --card: #ffffff; --muted: #f1f5f9;
      --text: #0f172a; --sub: #475569; --border: rgba(15, 23, 42, 0.12);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif;
      background: var(--bg); color: var(--text); padding: 20px;
    }
    .card {
      width: 100%; max-width: 580px; padding: 26px 24px; border-radius: 16px;
      background: var(--card); border: 1px solid var(--border);
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.26); text-align: left;
    }
    .badge {
      display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px;
      border-radius: 999px; font-size: 11.5px; font-weight: 600;
      background: rgba(37, 99, 235, 0.15); color: #60a5fa; margin-bottom: 12px;
    }
    html[data-theme="light"] .badge { color: #2563eb; }
    h2 { margin: 0 0 8px; font-size: 20px; font-weight: 700; letter-spacing: -0.01em; }
    p.lead { margin: 0 0 18px; font-size: 13.5px; color: var(--sub); line-height: 1.55; }
    .hero-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 20px; }
    .start-btn {
      appearance: none; border: none; border-radius: 10px; padding: 10px 18px;
      background: var(--accent); color: #fff; font: 600 13.5px/1.2 inherit;
      cursor: pointer; transition: background 120ms ease, transform 100ms ease;
      box-shadow: 0 4px 14px rgba(37, 99, 235, 0.35);
    }
    .start-btn:hover { background: var(--accent-hover); transform: translateY(-1px); }
    .start-btn:disabled { opacity: 0.65; cursor: wait; transform: none; }
    .hint-tag { font-size: 11.5px; color: var(--sub); }
    .section-label {
      font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em;
      color: var(--sub); margin-bottom: 8px;
    }
    .starters {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
      gap: 8px; margin-bottom: 18px;
    }
    .starter-card {
      appearance: none; border: 1px solid var(--border); background: var(--muted);
      color: var(--text); border-radius: 10px; padding: 10px 11px; text-align: left;
      cursor: pointer; display: flex; flex-direction: column; gap: 3px;
      transition: border-color 130ms ease, background 130ms ease;
    }
    .starter-card:hover { border-color: var(--accent); }
    .starter-card strong { font-size: 12.5px; font-weight: 600; }
    .starter-card span { font-size: 11px; color: var(--sub); line-height: 1.35; }
    .onboarding {
      border-top: 1px solid var(--border); padding-top: 14px;
      display: grid; grid-template-columns: repeat(auto-fit, minmax(155px, 1fr)); gap: 10px;
    }
    .step-box strong { display: block; font-size: 12px; margin-bottom: 3px; }
    .step-box span { display: block; font-size: 11.5px; color: var(--sub); line-height: 1.4; }
  </style>
</head>
<body>
  <div class="card" data-target-port="${portNum}">
    <div class="badge">✨ Visual Builder &amp; Release Workspace</div>
    <h2>Welcome! Let's build ${projName}</h2>
    <p class="lead">No coding or setup needed. Click Launch Live Preview below or pick a starter idea to tell Antigravity what to create first.</p>

    <div class="hero-actions">
      <button id="pg-standby-start" class="start-btn" type="button">▶ Launch Live Preview</button>
      <span class="hint-tag">Zero terminal commands needed</span>
    </div>

    <div class="section-label">New here? Click an idea to start building in chat</div>
    <div class="starters">
      <button class="starter-card" type="button" data-starter-prompt="Create a modern, responsive landing page with a clear headline, 3 feature highlights, and a call-to-action button, then start Live Preview so we can customize it visually.">
        <strong>✨ Landing Page</strong>
        <span>Headline, features &amp; call-to-action</span>
      </button>
      <button class="starter-card" type="button" data-starter-prompt="Create a clean interactive web app with sample cards, search/filter buttons, and responsive layout, then open it in Live Preview.">
        <strong>🧩 Interactive App</strong>
        <span>Cards, filters &amp; live controls</span>
      </button>
      <button class="starter-card" type="button" data-starter-prompt="Help me plan my app idea step-by-step in plain English and create a clear AGENTS.md before we start building.">
        <strong>📋 Plan My Idea</strong>
        <span>Simple step-by-step feature plan</span>
      </button>
    </div>

    <div class="onboarding">
      <div class="step-box">
        <strong>1. Widen to 50%+ Split</strong>
        <span>Drag the left divider wider (or click Maximize ⤢ above for full screen + floating chat).</span>
      </div>
      <div class="step-box">
        <strong>2. Click "Select" to Edit</strong>
        <span>Point at any button, card, or text in your preview and tell Chat what to change.</span>
      </div>
      <div class="step-box">
        <strong>3. Save &amp; Publish Safely</strong>
        <span>Use ↺ for instant undo points, and Publish to save to GitHub or deploy live.</span>
      </div>
    </div>
  </div>
  ${commonScripts}
</body>
</html>`;
}

export function rewriteBridgeOriginValue(rawValue, bridgePort, targetPort) {
  if (!rawValue || !bridgePort || !targetPort) return rawValue;
  const re = new RegExp(
    `^(https?|wss?)://(?:localhost|127\\.0\\.0\\.1|\\[::1\\]):${bridgePort}(?=/|$)`,
    'i',
  );
  return String(rawValue).replace(re, (_match, scheme) => {
    const outScheme = String(scheme || '').toLowerCase().startsWith('ws') ? 'ws' : 'http';
    return `${outScheme}://localhost:${targetPort}`;
  });
}

function rewriteUpstreamLocationValue(rawValue, bridgePort, targetPort) {
  if (!rawValue || !bridgePort || !targetPort) return rawValue;
  const re = new RegExp(
    `^https?://(?:localhost|127\\.0\\.0\\.1|\\[::1\\]):${targetPort}(?=/|$)`,
    'i',
  );
  return String(rawValue).replace(re, `http://localhost:${bridgePort}`);
}

function sanitizeUpstreamHeaders(
  rawHeaders,
  { isHtml = false, statusCode = 200, bridgePort = 0, targetPort = 0 } = {},
) {
  const cleaned = {};
  const isRedirect = statusCode >= 300 && statusCode < 400;
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === 'x-frame-options') continue;
    if (lower === 'content-security-policy' || lower === 'content-security-policy-report-only') {
      // On local dev HTML responses, strip strict CSP so the injected PipeGravity bridge script can run
      if (isHtml) continue;
      const strVal = Array.isArray(value) ? value.join('; ') : String(value);
      const withoutAncestors = strVal
        .split(';')
        .filter((dir) => !dir.trim().toLowerCase().startsWith('frame-ancestors'))
        .join(';');
      if (withoutAncestors.trim()) {
        cleaned[key] = withoutAncestors;
      }
      continue;
    }
    if (lower === 'location' && isRedirect && bridgePort && targetPort) {
      cleaned[key] = Array.isArray(value)
        ? value.map((v) => rewriteUpstreamLocationValue(v, bridgePort, targetPort))
        : rewriteUpstreamLocationValue(value, bridgePort, targetPort);
      continue;
    }
    if (lower === 'set-cookie') {
      const relaxDevCookie = (rawCookie) =>
        String(rawCookie || '')
          .replace(/;\s*Secure\b/gi, '')
          .replace(/;\s*SameSite=Strict\b/gi, '; SameSite=Lax');
      cleaned[key] = Array.isArray(value) ? value.map(relaxDevCookie) : relaxDevCookie(value);
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

const NON_DOCUMENT_EXT_RE =
  /\.(?:[cm]?[jt]sx?|json|css|map|wasm|svg|png|jpe?g|gif|webp|avif|ico|mp4|webm|m4a|mp3|wav|ogg|woff2?|ttf|otf|eot|pdf|xml|txt)(?:$|\?)/i;

/**
 * Determines whether an incoming proxy request is a top-level or iframe HTML navigation
 * (eligible for the friendly Standby HTML screen) versus an ES module, HMR asset, media,
 * or API subresource request (which must receive a clean 503 status when upstream is down
 * rather than HTML that breaks browser module loaders).
 */
export function isDocumentNavigationRequest(req) {
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;

  const rawUrl = String(req.url || '/');
  const pathname = rawUrl.split('?')[0] || '/';
  if (
    pathname === '/__pipegravity_status__' ||
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/@vite/') ||
    pathname.startsWith('/@fs/') ||
    pathname.startsWith('/@id/') ||
    pathname.startsWith('/__vite') ||
    pathname.startsWith('/_next/') ||
    NON_DOCUMENT_EXT_RE.test(pathname)
  ) {
    return false;
  }

  const secDest = String(req.headers?.['sec-fetch-dest'] || '').toLowerCase();
  if (secDest) {
    return secDest === 'document' || secDest === 'iframe';
  }

  const accept = String(req.headers?.accept || '').toLowerCase();
  if (accept.includes('text/html') || accept.includes('application/xhtml+xml')) {
    return true;
  }
  if (!accept || accept === '*/*') {
    return true;
  }
  return false;
}

function writeOfflineResponse(req, res, targetPort, context = {}, statusOnDocError = 200) {
  if (isDocumentNavigationRequest(req)) {
    const body = Buffer.from(buildStandbyHtml(targetPort, context), 'utf8');
    if (!res.headersSent) {
      res.writeHead(statusOnDocError, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(body.length),
        'cache-control': 'no-store',
        'x-pipegravity-standby': '1',
      });
    }
    res.end(body);
    return;
  }

  const payload = Buffer.from(
    JSON.stringify({
      error: 'Preview server is not running yet',
      targetPort: Number(targetPort) || 0,
    }),
    'utf8',
  );
  if (!res.headersSent) {
    res.writeHead(503, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(payload.length),
      'cache-control': 'no-store',
      'retry-after': '1',
      'x-pipegravity-standby': '1',
    });
  }
  res.end(payload);
}

function configureUpgradeSocket(sock) {
  try {
    sock.setTimeout(0);
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 15000);
  } catch {
    // ignore on already-closed sockets
  }
}

async function resolveUpgradeUpstreamHost(
  targetPort,
  clientSocket,
  { retries = 5, retryDelayMs = 200, probeTimeoutMs = 250 } = {},
) {
  if (!Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) {
    return null;
  }
  const attempts = Math.max(1, Number(retries) || 1);
  for (let i = 0; i < attempts; i += 1) {
    if (clientSocket.destroyed) return null;
    const host = await probeLocalPort(targetPort, probeTimeoutMs);
    if (host) return host;
    if (i < attempts - 1 && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  return null;
}

/**
 * Starts the local PipeGravity reverse proxy (`127.0.0.1`/`::1`:`<bridgePort>` -> `127.0.0.1`/`::1`:`<targetPort>`)
 * with HTML bridge injection and full raw TCP WebSocket upgrade passthrough for Vite/Next/Astro HMR.
 *
 * @param {{
 *   getTargetPort?: () => number,
 *   getProjectContext?: () => { projectName?: string, framework?: string },
 *   preferredPorts?: number[],
 *   upgradeRetryCount?: number,
 *   upgradeRetryDelayMs?: number,
 *   upgradeProbeTimeoutMs?: number,
 * }} [options]
 */
export async function createBridgeProxy({
  getTargetPort,
  getProjectContext,
  onDiagnostic,
  preferredPorts = CANDIDATE_BRIDGE_PORTS,
  upgradeRetryCount = 5,
  upgradeRetryDelayMs = 200,
  upgradeProbeTimeoutMs = 250,
} = {}) {
  const reportProxyDiag = (source, err) => {
    try {
      if (typeof onDiagnostic === 'function') {
        onDiagnostic({
          category: 'proxy_error',
          source,
          message: err instanceof Error ? err.message : String(err || 'Bridge proxy error'),
          stack: err instanceof Error && err.stack ? err.stack : '',
        });
      }
    } catch {
      // Diagnostic reporting must never disrupt proxy traffic
    }
  };
  const bridgePort = await findAvailablePort(preferredPorts);
  let actualBridgePort = bridgePort;

  const handleHttpRequest = async (req, res) => {
    const rawUrl = String(req.url || '/');
    const pathname = rawUrl.split('?')[0] || '/';
    const targetPort = Number(getTargetPort?.() || 0);

    if (pathname === '/__pipegravity_status__') {
      const upstreamHost = await probeLocalPort(targetPort, 250);
      const ctx = getProjectContext?.() || {};
      const payload = Buffer.from(
        JSON.stringify({
          ready: Boolean(upstreamHost),
          targetPort,
          projectName: ctx.projectName || '',
          framework: ctx.framework || 'custom',
        }),
        'utf8',
      );
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': String(payload.length),
        'cache-control': 'no-store',
      });
      res.end(payload);
      return;
    }

    const upstreamHost = await probeLocalPort(targetPort, 300);

    if (!upstreamHost) {
      const ctx = getProjectContext?.() || {};
      writeOfflineResponse(req, res, targetPort, ctx, 200);
      return;
    }

    const forwardHeaders = { ...req.headers };
    forwardHeaders.host = `localhost:${targetPort}`;
    if (forwardHeaders.origin) {
      forwardHeaders.origin = rewriteBridgeOriginValue(forwardHeaders.origin, actualBridgePort, targetPort);
    }
    if (forwardHeaders.referer) {
      forwardHeaders.referer = rewriteBridgeOriginValue(forwardHeaders.referer, actualBridgePort, targetPort);
    }
    // Request uncompressed upstream responses so HTML bridge injection works deterministically
    forwardHeaders['accept-encoding'] = 'identity';

    const upstreamReq = http.request(
      {
        host: upstreamHost,
        port: targetPort,
        method: req.method,
        path: req.url || '/',
        headers: forwardHeaders,
      },
      (upstreamRes) => {
        const contentType = String(upstreamRes.headers['content-type'] || '').toLowerCase();
        const isHtml = contentType.includes('text/html');
        const statusCode = upstreamRes.statusCode || 200;
        const safeHeaders = sanitizeUpstreamHeaders(upstreamRes.headers, {
          isHtml,
          statusCode,
          bridgePort: actualBridgePort,
          targetPort,
        });

        if (isHtml) {
          const chunks = [];
          upstreamRes.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          upstreamRes.on('end', () => {
            const rawHtml = Buffer.concat(chunks).toString('utf8');
            const injected = Buffer.from(injectBridgeIntoHtml(rawHtml), 'utf8');
            delete safeHeaders['content-length'];
            delete safeHeaders['transfer-encoding'];
            delete safeHeaders['content-encoding'];
            safeHeaders['content-length'] = String(injected.length);
            res.writeHead(upstreamRes.statusCode || 200, safeHeaders);
            res.end(injected);
          });
          upstreamRes.on('error', () => {
            if (!res.headersSent) res.writeHead(502);
            res.end();
          });
          return;
        }

        res.writeHead(upstreamRes.statusCode || 200, safeHeaders);
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on('error', () => {
      const ctx = getProjectContext?.() || {};
      writeOfflineResponse(req, res, targetPort, ctx, 502);
    });

    req.pipe(upstreamReq);
  };

  const activeSockets = new Set();
  const trackConnection = (sock) => {
    activeSockets.add(sock);
    sock.on('close', () => activeSockets.delete(sock));
  };

  // WebSocket Upgrade Passthrough for Vite/Next/Astro HMR
  const handleUpgrade = async (req, clientSocket, head) => {
    activeSockets.add(clientSocket);
    clientSocket.on('close', () => activeSockets.delete(clientSocket));
    clientSocket.on('error', () => {});
    // Pause clientSocket while awaiting upstream probe/connect so early frames are never dropped
    clientSocket.pause();
    configureUpgradeSocket(clientSocket);

    const targetPort = Number(getTargetPort?.() || 0);
    const upstreamHost = await resolveUpgradeUpstreamHost(targetPort, clientSocket, {
      retries: upgradeRetryCount,
      retryDelayMs: upgradeRetryDelayMs,
      probeTimeoutMs: upgradeProbeTimeoutMs,
    });

    if (clientSocket.destroyed) return;

    if (!upstreamHost) {
      try {
        clientSocket.end(
          'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
        );
      } catch {
        try {
          clientSocket.destroy();
        } catch {
          // ignore
        }
      }
      return;
    }

    const upstreamSocket = net.connect(targetPort, upstreamHost, () => {
      if (clientSocket.destroyed) {
        try {
          upstreamSocket.destroy();
        } catch {
          // ignore
        }
        return;
      }

      activeSockets.add(upstreamSocket);
      upstreamSocket.on('close', () => activeSockets.delete(upstreamSocket));
      configureUpgradeSocket(upstreamSocket);

      const headerLines = [
        `${req.method || 'GET'} ${req.url || '/'} HTTP/${req.httpVersion || '1.1'}`,
      ];
      let sawHost = false;
      const rawHeaders = Array.isArray(req.rawHeaders) ? req.rawHeaders : [];
      for (let i = 0; i < rawHeaders.length; i += 2) {
        const k = rawHeaders[i];
        const v = rawHeaders[i + 1];
        const lower = k.toLowerCase();
        if (lower === 'host') {
          sawHost = true;
          headerLines.push(`Host: localhost:${targetPort}`);
        } else if (lower === 'origin' || lower === 'referer') {
          headerLines.push(`${k}: ${rewriteBridgeOriginValue(v, actualBridgePort, targetPort)}`);
        } else {
          headerLines.push(`${k}: ${v}`);
        }
      }
      if (!sawHost) {
        headerLines.push(`Host: localhost:${targetPort}`);
      }
      headerLines.push('', '');
      upstreamSocket.write(headerLines.join('\r\n'));
      if (head && head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
      clientSocket.resume();
    });

    const teardownUpstream = () => {
      if (!upstreamSocket.destroyed) {
        try {
          upstreamSocket.destroy();
        } catch {
          // ignore
        }
      }
    };
    const teardownClient = () => {
      if (!clientSocket.destroyed) {
        try {
          clientSocket.destroy();
        } catch {
          // ignore
        }
      }
    };

    clientSocket.on('close', teardownUpstream);
    upstreamSocket.on('close', teardownClient);
    upstreamSocket.on('error', teardownClient);
  };

  const server = http.createServer(handleHttpRequest);
  server.on('connection', trackConnection);
  server.on('upgrade', handleUpgrade);

  await new Promise((resolve, reject) => {
    server.once('error', (err) => {
      reportProxyDiag('bridge_bind', err);
      reject(err);
    });
    server.listen(bridgePort, '127.0.0.1', () => resolve());
  });
  server.on('error', (err) => reportProxyDiag('bridge_server', err));

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : bridgePort;
  actualBridgePort = actualPort;

  // Best-effort IPv6 loopback (`::1`) listener on the same port so `http://localhost:<port>`
  // and `ws://localhost:<port>` succeed whether the browser resolves `localhost` to IPv4 or IPv6.
  let ipv6Server = null;
  if (actualPort > 0) {
    const candidateV6 = http.createServer(handleHttpRequest);
    candidateV6.on('connection', trackConnection);
    candidateV6.on('upgrade', handleUpgrade);
    const v6Bound = await new Promise((resolve) => {
      candidateV6.once('error', () => resolve(false));
      candidateV6.listen(actualPort, '::1', () => resolve(true));
    });
    if (v6Bound) {
      ipv6Server = candidateV6;
    } else {
      try {
        candidateV6.close();
      } catch {
        // ignore
      }
    }
  }

  return {
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    localhostUrl: `http://localhost:${actualPort}`,
    ipv6Listening: Boolean(ipv6Server),
    close: () =>
      new Promise((resolve) => {
        for (const s of activeSockets) {
          try {
            s.destroy();
          } catch {
            // ignore
          }
        }
        const closeServer = (srv) =>
          srv
            ? new Promise((done) => {
                srv.closeAllConnections?.();
                srv.close(() => done());
              })
            : Promise.resolve();
        Promise.all([closeServer(server), closeServer(ipv6Server)]).then(() => resolve());
      }),
  };
}
