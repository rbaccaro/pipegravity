// SPDX-License-Identifier: AGPL-3.0-only
import http from 'node:http';
import net from 'node:net';
import { findAvailablePort, probeLocalPort } from '../server/platform.mjs';

export const CANDIDATE_BRIDGE_PORTS = [45678, 45679, 45680, 45681, 45682];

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
        if (res && res.status >= 500) {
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
        location.assign(data.path);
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

function buildStandbyHtml(targetPort) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>PipeGravity Standby</title>
  <style>
    body {
      margin: 0; min-height: 100vh; display: grid; place-items: center;
      font-family: system-ui, -apple-system, sans-serif;
      background: #0f172a; color: #e2e8f0; text-align: center; padding: 24px;
    }
    .card {
      max-width: 380px; padding: 24px; border-radius: 12px;
      background: rgba(30, 41, 59, 0.75); border: 1px solid rgba(148, 163, 184, 0.2);
    }
    h2 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
    p { margin: 0; font-size: 13px; color: #94a3b8; line-height: 1.5; }
    code { color: #60a5fa; font-family: ui-monospace, monospace; }
  </style>
</head>
<body>
  <div class="card">
    <h2>Dev Server Not Listening Yet</h2>
    <p>Start the preview server on port <code>${Number(targetPort) || 0}</code> using the <strong>Start Preview</strong> button above.</p>
  </div>
  ${buildBridgeClientScript()}
</body>
</html>`;
}

function sanitizeUpstreamHeaders(rawHeaders) {
  const cleaned = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === 'x-frame-options') continue;
    if (lower === 'content-security-policy') {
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
    cleaned[key] = value;
  }
  return cleaned;
}

/**
 * Starts the local PipeGravity reverse proxy (`127.0.0.1:<bridgePort>` -> `127.0.0.1`/`::1`:`<targetPort>`)
 * with HTML bridge injection and full raw TCP WebSocket upgrade passthrough for Vite/Next/Astro HMR.
 *
 * @param {{
 *   getTargetPort?: () => number,
 *   preferredPorts?: number[]
 * }} [options]
 */
export async function createBridgeProxy({
  getTargetPort,
  preferredPorts = CANDIDATE_BRIDGE_PORTS,
} = {}) {
  const bridgePort = await findAvailablePort(preferredPorts);

  const server = http.createServer(async (req, res) => {
    const targetPort = Number(getTargetPort?.() || 0);
    const upstreamHost = await probeLocalPort(targetPort, 300);

    if (!upstreamHost) {
      const body = Buffer.from(buildStandbyHtml(targetPort), 'utf8');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(body.length),
        'cache-control': 'no-store',
      });
      res.end(body);
      return;
    }

    const forwardHeaders = { ...req.headers };
    forwardHeaders.host = `localhost:${targetPort}`;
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
        const safeHeaders = sanitizeUpstreamHeaders(upstreamRes.headers);

        if (contentType.includes('text/html')) {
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
      const body = Buffer.from(buildStandbyHtml(targetPort), 'utf8');
      if (!res.headersSent) {
        res.writeHead(502, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(body.length),
        });
      }
      res.end(body);
    });

    req.pipe(upstreamReq);
  });

  const activeSockets = new Set();
  server.on('connection', (sock) => {
    activeSockets.add(sock);
    sock.on('close', () => activeSockets.delete(sock));
  });

  // WebSocket Upgrade Passthrough for Vite/Next/Astro HMR
  server.on('upgrade', async (req, clientSocket, head) => {
    activeSockets.add(clientSocket);
    clientSocket.on('close', () => activeSockets.delete(clientSocket));
    clientSocket.on('error', () => {});
    const targetPort = Number(getTargetPort?.() || 0);
    const upstreamHost = (await probeLocalPort(targetPort, 300)) || '127.0.0.1';

    const upstreamSocket = net.connect(targetPort, upstreamHost, () => {
      activeSockets.add(upstreamSocket);
      upstreamSocket.on('close', () => activeSockets.delete(upstreamSocket));
      const headerLines = [`${req.method || 'GET'} ${req.url || '/'} HTTP/${req.httpVersion || '1.1'}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const k = req.rawHeaders[i];
        const v = req.rawHeaders[i + 1];
        if (k.toLowerCase() === 'host') {
          headerLines.push(`Host: localhost:${targetPort}`);
        } else {
          headerLines.push(`${k}: ${v}`);
        }
      }
      headerLines.push('', '');
      upstreamSocket.write(headerLines.join('\r\n'));
      if (head && head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    upstreamSocket.on('error', () => {
      try {
        clientSocket.destroy();
      } catch {
        // ignore
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(bridgePort, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : bridgePort;

  return {
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    localhostUrl: `http://localhost:${actualPort}`,
    close: () =>
      new Promise((resolve) => {
        for (const s of activeSockets) {
          try {
            s.destroy();
          } catch {
            // ignore
          }
        }
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
