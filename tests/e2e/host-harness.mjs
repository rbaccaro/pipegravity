// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..', '..');

/**
 * Creates a deterministic offline mock `gh` CLI binary in a temp directory so E2E tests
 * can exercise BOTH signed-in (`ghAuthenticated: true`) and guest (`ghAuthenticated: false`)
 * GitHub flows, PR creation, existing PR updates, and forks without touching live GitHub.
 */
export function createMockGhBin({ authenticated = true, login = 'e2e-builder', existingPrUrl = '' } = {}) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-e2e-gh-'));
  const ghPath = path.join(binDir, 'gh');
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
const auth = ${JSON.stringify(Boolean(authenticated))};
const login = ${JSON.stringify(login)};
const existingPrUrl = ${JSON.stringify(existingPrUrl)};

if (args[0] === '--version') {
  console.log('gh version 2.65.0 (mock)');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  if (!auth) {
    console.error('You are not logged into any GitHub hosts.');
    process.exit(1);
  }
  console.log('Logged in to github.com account ' + login + ' (keyring)');
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'user') {
  if (!auth) process.exit(1);
  console.log(login);
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'view') {
  if (existingPrUrl) {
    console.log(JSON.stringify({ url: existingPrUrl }));
    process.exit(0);
  }
  console.error('no pull requests found');
  process.exit(1);
}
if (args[0] === 'pr' && args[1] === 'create') {
  if (!auth) {
    console.error('not authenticated');
    process.exit(1);
  }
  console.log('https://github.com/' + login + '/e2e-demo/pull/42');
  process.exit(0);
}
if (args[0] === 'repo' && args[1] === 'create') {
  if (!auth) process.exit(1);
  console.log('https://github.com/' + login + '/' + (args[2] || 'demo'));
  process.exit(0);
}
if (args[0] === 'repo' && args[1] === 'fork') {
  if (!auth) process.exit(1);
  console.log('https://github.com/' + login + '/forked-demo');
  process.exit(0);
}
console.error('Unhandled mock gh args: ' + args.join(' '));
process.exit(1);
`;
  fs.writeFileSync(ghPath, script, { mode: 0o755 });
  return {
    binDir,
    cleanup: () => fs.rmSync(binDir, { recursive: true, force: true }),
  };
}

/**
 * Live Antigravity MCP App Host Harness for Playwright real-browser E2E testing.
 * Spawns the real `mcp/server.mjs` over stdio and serves a host page that mounts the real
 * bundled `ui/app.html` inside an `<iframe>` and bridges `@modelcontextprotocol/ext-apps`
 * JSON-RPC `postMessage` calls directly to the live MCP server.
 */
export async function startMcpHostHarness({
  pluginRoot = REPO_ROOT,
  pluginDataDir,
  extraEnv = {},
  roots = [],
  allowMessage = true,
  allowUpdateContext = true,
  theme = 'dark',
} = {}) {
  const ownedTempDirs = [];
  const dataDir =
    pluginDataDir ||
    (() => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-e2e-data-'));
      ownedTempDirs.push(d);
      return d;
    })();

  let currentRoots = [...roots];
  const proc = spawn(process.execPath, [path.join(pluginRoot, 'mcp', 'server.mjs')], {
    cwd: pluginRoot,
    env: {
      ...process.env,
      PLUGIN_ROOT: pluginRoot,
      PLUGIN_DATA: dataDir,
      ...extraEnv,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let nextId = 1;
  const pending = new Map();
  const rl = readline.createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (msg.id !== undefined && msg.method === 'roots/list') {
      proc.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { roots: currentRoots } })}\n`,
      );
      return;
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      p.resolve(msg);
    }
  });

  function mcpRequest(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timeout: ${method}`));
      }, 20_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  await mcpRequest('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: { roots: { listChanged: true } },
    clientInfo: { name: 'antigravity-playwright-e2e', version: '1.0.0' },
  });

  const uiResource = await mcpRequest('resources/read', { uri: 'ui://pipegravity/app.html' });
  const uiHtml = uiResource?.result?.contents?.[0]?.text || '';
  if (!uiHtml || !uiHtml.includes('PipeGravity')) {
    throw new Error('Failed to read ui://pipegravity/app.html from live MCP server.');
  }

  const hostCapabilities = {
    serverTools: {},
    openLinks: {},
    ...(allowMessage ? { message: { text: {} } } : {}),
    ...(allowUpdateContext ? { updateModelContext: { text: {} } } : {}),
  };

  const hostHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Antigravity MCP App Host Harness</title>
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #0f172a; }
    #mcp-app-frame { width: 100%; height: 100%; border: 0; display: block; }
  </style>
</head>
<body>
  <iframe id="mcp-app-frame" src="/app.html"></iframe>
  <script>
    (function () {
      const params = new URLSearchParams(location.search);
      const openArgsRaw = params.get('openArgs') || '{}';
      let openArgs = {};
      try { openArgs = JSON.parse(openArgsRaw); } catch {}
      const hostCaps = ${JSON.stringify(hostCapabilities)};
      const hostTheme = params.get('theme') || ${JSON.stringify(theme)};
      const frame = document.getElementById('mcp-app-frame');
      window.__PG_HOST_EVENTS__ = [];

      function postToApp(msg) {
        frame.contentWindow.postMessage(msg, '*');
      }

      async function callServerTool(name, args) {
        const res = await fetch('/rpc', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ method: 'tools/call', params: { name, arguments: args || {} } }),
        });
        const data = await res.json();
        return data.result || { isError: true, content: [{ type: 'text', text: 'RPC failed' }] };
      }

      window.addEventListener('message', async (ev) => {
        if (ev.source !== frame.contentWindow) return;
        const msg = ev.data;
        if (!msg || msg.jsonrpc !== '2.0') return;

        if (msg.method === 'ui/initialize') {
          postToApp({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: msg.params?.protocolVersion || '2026-01-26',
              hostInfo: { name: 'antigravity-e2e-host', version: '1.0.0' },
              hostCapabilities: hostCaps,
              hostContext: { theme: hostTheme, platform: 'web', displayMode: 'inline' },
            },
          });
          return;
        }

        if (msg.method === 'ui/notifications/initialized') {
          postToApp({
            jsonrpc: '2.0',
            method: 'ui/notifications/tool-input',
            params: { arguments: openArgs },
          });
          const openResult = await callServerTool('open_pipegravity', openArgs);
          postToApp({
            jsonrpc: '2.0',
            method: 'ui/notifications/tool-result',
            params: openResult,
          });
          return;
        }

        if (msg.method === 'tools/call') {
          const result = await callServerTool(msg.params?.name, msg.params?.arguments || {});
          postToApp({ jsonrpc: '2.0', id: msg.id, result });
          return;
        }

        if (msg.method === 'ui/message') {
          window.__PG_HOST_EVENTS__.push({ type: 'message', params: msg.params });
          postToApp({ jsonrpc: '2.0', id: msg.id, result: {} });
          return;
        }

        if (msg.method === 'ui/update-model-context') {
          window.__PG_HOST_EVENTS__.push({ type: 'updateModelContext', params: msg.params });
          postToApp({ jsonrpc: '2.0', id: msg.id, result: {} });
          return;
        }

        if (msg.method === 'ui/open-link') {
          window.__PG_HOST_EVENTS__.push({ type: 'openLink', params: msg.params });
          postToApp({ jsonrpc: '2.0', id: msg.id, result: {} });
          return;
        }

        if (msg.method === 'com.google.antigravity/toggle-aux-pane') {
          window.__PG_HOST_EVENTS__.push({ type: 'toggleAuxPane', params: msg.params });
          postToApp({ jsonrpc: '2.0', id: msg.id, result: { isError: false } });
          return;
        }

        if (msg.id !== undefined) {
          postToApp({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      });
    })();
  </script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/app.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(uiHtml);
      return;
    }
    if (reqUrl.pathname === '/host') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(hostHtml);
      return;
    }
    if (reqUrl.pathname === '/rpc' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const rpcRes = await mcpRequest(body.method, body.params || {});
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(rpcRes));
        } catch (err) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: String(err) }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    dataDir,
    setRoots: (nextRoots) => {
      currentRoots = [...nextRoots];
    },
    hostUrl: (openArgs = {}) =>
      `${baseUrl}/host?openArgs=${encodeURIComponent(JSON.stringify(openArgs))}`,
    mcpRequest,
    close: async () => {
      rl.close();
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      await new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      for (const d of ownedTempDirs) {
        fs.rmSync(d, { recursive: true, force: true });
      }
    },
  };
}
