// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { findAvailablePort } from './platform.mjs';

export const BUILTIN_STATIC_CMD = '__pipegravity_static__';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

export function resolveStaticRoot(workspaceDir) {
  const rootIndex = path.join(workspaceDir, 'index.html');
  if (fs.existsSync(rootIndex)) return path.resolve(workspaceDir);
  const publicIndex = path.join(workspaceDir, 'public', 'index.html');
  if (fs.existsSync(publicIndex)) return path.resolve(workspaceDir, 'public');
  return path.resolve(workspaceDir);
}

function isInsideRoot(rootDir, candidatePath) {
  const rel = path.relative(rootDir, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isRealPathInsideRoot(realRootDir, candidatePath) {
  try {
    const realCandidate = fs.realpathSync(candidatePath);
    return isInsideRoot(realRootDir, realCandidate);
  } catch {
    return false;
  }
}

function resolveRequestedFile(rootDir, rawUrlPath, acceptHeader = '') {
  let decodedPath = '/';
  try {
    decodedPath = decodeURIComponent(String(rawUrlPath || '/').split('?')[0].split('#')[0]);
  } catch {
    return { status: 400, filePath: null };
  }

  const sanitizedRel = decodedPath.replace(/^\/+/, '');
  const candidate = path.resolve(rootDir, sanitizedRel);
  if (!isInsideRoot(rootDir, candidate)) {
    return { status: 403, filePath: null };
  }

  let realRootDir = rootDir;
  try {
    realRootDir = fs.realpathSync(rootDir);
  } catch {
    realRootDir = path.resolve(rootDir);
  }

  try {
    if (fs.existsSync(candidate)) {
      if (!isRealPathInsideRoot(realRootDir, candidate)) {
        return { status: 403, filePath: null };
      }
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        return { status: 200, filePath: candidate };
      }
      if (stat.isDirectory()) {
        const dirIndex = path.join(candidate, 'index.html');
        if (
          fs.existsSync(dirIndex) &&
          isRealPathInsideRoot(realRootDir, dirIndex) &&
          fs.statSync(dirIndex).isFile()
        ) {
          return { status: 200, filePath: dirIndex };
        }
      }
    }

    // Clean URL fallback (`/about` -> `/about.html`)
    if (!path.extname(candidate)) {
      const htmlVariant = `${candidate}.html`;
      if (
        isInsideRoot(rootDir, htmlVariant) &&
        fs.existsSync(htmlVariant) &&
        isRealPathInsideRoot(realRootDir, htmlVariant) &&
        fs.statSync(htmlVariant).isFile()
      ) {
        return { status: 200, filePath: htmlVariant };
      }

      // SPA fallback to root `index.html` for HTML navigations
      const rootIndex = path.join(rootDir, 'index.html');
      if (
        acceptHeader.includes('text/html') &&
        fs.existsSync(rootIndex) &&
        isRealPathInsideRoot(realRootDir, rootIndex) &&
        fs.statSync(rootIndex).isFile()
      ) {
        return { status: 200, filePath: rootIndex };
      }
    }
  } catch {
    return { status: 500, filePath: null };
  }

  return { status: 404, filePath: null };
}

function escapeStarterHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildEmptyWorkspaceStarterHtml(projectName = 'My New App') {
  const safeName = escapeStarterHtml(projectName);
  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${safeName} · Ready to Build</title>
  <style>
    :root {
      --bg: #0b1120; --card: #131c2e; --muted: #1e293b;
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
      background: var(--bg); color: var(--text); padding: 24px;
    }
    .wrap {
      width: 100%; max-width: 580px; background: var(--card); border: 1px solid var(--border);
      border-radius: 16px; padding: 26px 24px; box-shadow: 0 18px 44px rgba(0,0,0,0.22);
    }
    .pill {
      display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px;
      border-radius: 999px; font-size: 11.5px; font-weight: 600;
      background: rgba(34, 197, 94, 0.14); color: #22c55e; margin-bottom: 12px;
    }
    h1 { margin: 0 0 8px; font-size: 21px; font-weight: 700; letter-spacing: -0.01em; }
    p.lead { margin: 0 0 18px; font-size: 13.5px; color: var(--sub); line-height: 1.55; }
    .starters-label { font-size: 11.5px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--sub); margin-bottom: 8px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); gap: 8px; margin-bottom: 18px; }
    .idea-btn {
      appearance: none; border: 1px solid var(--border); background: var(--muted); color: var(--text);
      border-radius: 11px; padding: 11px 12px; text-align: left; cursor: pointer;
      display: flex; flex-direction: column; gap: 4px; transition: border-color 140ms ease, transform 120ms ease;
    }
    .idea-btn:hover { border-color: var(--accent); transform: translateY(-1px); }
    .idea-btn strong { font-size: 12.5px; font-weight: 600; }
    .idea-btn span { font-size: 11.5px; color: var(--sub); line-height: 1.35; }
    .steps {
      border-top: 1px solid var(--border); padding-top: 14px;
      display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px;
    }
    .step strong { display: block; font-size: 12px; margin-bottom: 2px; }
    .step span { font-size: 11.5px; color: var(--sub); line-height: 1.4; display: block; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="pill">● Live Canvas Active · ${safeName}</div>
    <h1>What would you like to build first?</h1>
    <p class="lead">Your live preview is running! Describe your idea in plain English in the Antigravity chat on the left — or click a starter template below. This screen updates automatically the moment your first page is created.</p>

    <div class="starters-label">1-Click Starter Ideas (Sends to Chat)</div>
    <div class="grid">
      <button class="idea-btn" type="button" data-prompt="Create a modern, welcoming landing page with a clear headline, 3 feature highlights, and a call-to-action button in index.html so I can preview and customize it visually.">
        <strong>✨ Landing Page</strong>
        <span>Hero headline, feature cards &amp; call-to-action</span>
      </button>
      <button class="idea-btn" type="button" data-prompt="Create a clean interactive web app in index.html with sample cards, instant search/filter buttons, and a polished responsive layout so we can customize it together.">
        <strong>🧩 Interactive App</strong>
        <span>Cards, filters &amp; interactive controls</span>
      </button>
      <button class="idea-btn" type="button" data-prompt="Help me plan my app idea step-by-step in plain language using a lightweight OpenSpec checklist before we build the first screen.">
        <strong>📋 Plan My Idea First</strong>
        <span>Guided step-by-step feature checklist</span>
      </button>
    </div>

    <div class="steps">
      <div class="step">
        <strong>1. Give Yourself Room (50%+)</strong>
        <span>Drag the divider between Chat and PipeGravity wider (or click Maximize ⤢ above).</span>
      </div>
      <div class="step">
        <strong>2. Click "Select" to Edit</strong>
        <span>Point at any button or text on your page and tell Chat how to change it.</span>
      </div>
      <div class="step">
        <strong>3. Save &amp; Publish</strong>
        <span>Click ↺ to save safe undo points, or Publish to sync GitHub &amp; deploy to the web.</span>
      </div>
    </div>
  </div>
  <script>
    (function () {
      document.querySelectorAll('[data-prompt]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var prompt = btn.getAttribute('data-prompt') || '';
          try {
            if (window.parent && window.parent !== window) {
              window.parent.postMessage({ source: '__pipegravity_bridge__', type: 'starter-prompt', prompt: prompt }, '*');
            }
          } catch (_) {}
        });
      });
      // Automatically reload as soon as Antigravity creates a real index.html on disk
      setInterval(function () {
        fetch('/?__pg_check=' + Date.now(), { headers: { 'x-pipegravity-probe': '1' } })
          .then(function (r) {
            if (r.ok && r.headers.get('x-pipegravity-starter') !== '1') {
              location.reload();
            }
          })
          .catch(function () {});
      }, 2500);
    })();
  </script>
</body>
</html>`;
}

/**
 * Starts a zero-dependency loopback (`127.0.0.1`) static file server so plain HTML/CSS/JS
 * and brand-new starter folders preview in 1 click without requiring Node frameworks or Python.
 */
export async function startBuiltinStaticServer(
  workspaceDir,
  preferredPort = 4173,
  { onDiagnostic } = {},
) {
  const reportStaticDiag = (source, err) => {
    try {
      if (typeof onDiagnostic === 'function') {
        onDiagnostic({
          category: 'proxy_error',
          source,
          message: err instanceof Error ? err.message : String(err || 'Static server error'),
          stack: err instanceof Error && err.stack ? err.stack : '',
        });
      }
    } catch {
      // never interrupt static preview serving
    }
  };
  const rootDir = resolveStaticRoot(workspaceDir);
  const projectLabel = path.basename(path.resolve(workspaceDir)) || 'My New App';
  const port = await findAvailablePort([
    preferredPort,
    4173,
    4174,
    4175,
    5500,
    8088,
  ]);

  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    const rawUrl = req.url || '/';
    const cleanPathname = String(rawUrl).split('?')[0].split('#')[0] || '/';
    const { status, filePath } = resolveRequestedFile(
      rootDir,
      rawUrl,
      String(req.headers.accept || ''),
    );

    // Friendly onboarding canvas when root `/` is opened in a brand-new folder with no index.html yet
    if (status === 404 && (cleanPathname === '/' || cleanPathname === '/index.html')) {
      const starterBuf = Buffer.from(buildEmptyWorkspaceStarterHtml(projectLabel), 'utf8');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': String(starterBuf.length),
        'cache-control': 'no-store',
        'x-pipegravity-starter': '1',
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(starterBuf);
      }
      return;
    }

    if (status !== 200 || !filePath) {
      const msg = status === 403 ? 'Forbidden' : status === 400 ? 'Bad Request' : 'Not Found';
      res.writeHead(status, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(msg);
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    try {
      const data = fs.readFileSync(filePath);
      res.writeHead(200, {
        'content-type': contentType,
        'content-length': String(data.length),
        'cache-control': 'no-store',
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(data);
      }
    } catch (err) {
      reportStaticDiag('static_read', err);
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
    }
  });

  server.on('error', (err) => reportStaticDiag('static_server', err));

  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;

  return {
    port: actualPort,
    rootDir,
    url: `http://127.0.0.1:${actualPort}`,
    close: () =>
      new Promise((resolve) => {
        for (const sock of sockets) {
          try {
            sock.destroy();
          } catch {
            // ignore
          }
        }
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
