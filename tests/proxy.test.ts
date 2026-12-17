// SPDX-License-Identifier: AGPL-3.0-only
import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { buildStandbyHtml, createBridgeProxy } from '../src/proxy/bridge-proxy.mjs';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe('Local HMR Bridge Reverse Proxy', () => {
  it('injects __pipegravity_bridge__ into HTML, strips X-Frame-Options, passes JS untouched, and tunnels WebSocket HMR upgrades', async () => {
    // 1. Start mock upstream dev server with both HTTP and WebSocket Upgrade
    const upstream = http.createServer((req, res) => {
      if (req.url === '/app.js') {
        const js = 'console.log("unchanged-module");';
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end(js);
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'x-frame-options': 'DENY',
        'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
      });
      res.end('<!doctype html><html><head><title>Demo</title></head><body><h1>Hello</h1></body></html>');
    });

    const upstreamSockets = new Set<{ destroy: () => void }>();
    upstream.on('connection', (s) => {
      upstreamSockets.add(s);
      s.on('close', () => upstreamSockets.delete(s));
    });
    upstream.on('upgrade', (req, socket) => {
      upstreamSockets.add(socket);
      socket.on('close', () => upstreamSockets.delete(socket));
      expect(req.url).toBe('/__hmr');
      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          '',
          '',
        ].join('\r\n'),
      );
      socket.on('data', (chunk) => {
        socket.write(`echo:${chunk.toString('utf8')}`);
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    const upstreamAddr = upstream.address() as net.AddressInfo;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const s of upstreamSockets) s.destroy();
          upstream.closeAllConnections?.();
          upstream.close(() => resolve());
        }),
    );

    // 2. Start PipeGravity bridge proxy pointing at upstream
    const proxy = await createBridgeProxy({
      getTargetPort: () => upstreamAddr.port,
      preferredPorts: [0],
    });
    cleanups.push(() => proxy.close());

    // 3. Verify HTML injection + frame-blocking header removal
    const htmlRes = await fetch(`${proxy.url}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('x-frame-options')).toBeNull();
    expect(htmlRes.headers.get('content-security-policy') || '').not.toContain(
      'frame-ancestors',
    );
    const htmlBody = await htmlRes.text();
    expect(htmlBody).toContain('data-pipegravity-bridge="1"');
    expect(htmlBody).toContain('window.__pipegravity_bridge__');
    expect(htmlBody).toContain('<h1>Hello</h1>');

    // 4. Verify non-HTML JS module passes through untouched
    const jsRes = await fetch(`${proxy.url}/app.js`);
    const jsBody = await jsRes.text();
    expect(jsBody).toBe('console.log("unchanged-module");');

    // 5. Verify raw TCP WebSocket HMR upgrade passthrough
    const echoed = await new Promise<string>((resolve, reject) => {
      const client = net.connect(proxy.port, '127.0.0.1', () => {
        client.write(
          [
            'GET /__hmr HTTP/1.1',
            `Host: 127.0.0.1:${proxy.port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            '',
            '',
          ].join('\r\n'),
        );
      });

      let buffer = '';
      let sentPing = false;
      client.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        if (!sentPing && buffer.includes('101 Switching Protocols')) {
          sentPing = true;
          client.write('vite-hmr-ping');
        }
        if (buffer.includes('echo:vite-hmr-ping')) {
          client.destroy();
          resolve(buffer);
        }
      });
      client.on('error', reject);
    });

    expect(echoed).toContain('101 Switching Protocols');
    expect(echoed).toContain('echo:vite-hmr-ping');
  });

  it('renders a welcoming, non-technical onboarding HTML page with 50%+ split tip and 1-click starter prompts', () => {
    const html = buildStandbyHtml(4173, { projectName: 'cozy-bakery', framework: 'starter' });
    expect(html).toContain('cozy-bakery');
    expect(html).toContain('Launch Live Preview');
    expect(html).toContain('data-starter-prompt=');
    expect(html).toContain('50%+');
    expect(html).toContain('window.__pipegravity_bridge__');
    expect(html).toContain('/__pipegravity_status__');

    // Existing app (`framework !== 'starter'`) shows minimal "Starting <projectName>…" loader and omits starter cards
    const existingBootHtml = buildStandbyHtml(8080, {
      projectName: 'Civic.Center-OS',
      framework: 'vite',
    });
    expect(existingBootHtml).toContain('Starting Civic.Center-OS…');
    expect(existingBootHtml).not.toContain('Visual Builder &amp; Release Workspace');
    expect(existingBootHtml).not.toContain('data-starter-prompt=');
    expect(existingBootHtml).toContain('/__pipegravity_status__');
  });

  it('serves Standby HTML only on document navigations and returns 503 JSON for HMR modules and /api/* when upstream is offline', async () => {
    // Pick an guaranteed-unused port by binding and immediately closing an ephemeral socket
    const closedPort = await new Promise<number>((resolve) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });

    const proxy = await createBridgeProxy({
      getTargetPort: () => closedPort,
      getProjectContext: () => ({ projectName: 'offline-demo', framework: 'vite' }),
      preferredPorts: [0],
    });
    cleanups.push(() => proxy.close());

    // 1. Top-level / iframe document navigation -> 200 text/html Boot Loader screen (no starter cards!)
    const docRes = await fetch(`${proxy.url}/`, {
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    expect(docRes.status).toBe(200);
    expect(docRes.headers.get('content-type')).toContain('text/html');
    expect(docRes.headers.get('x-pipegravity-standby')).toBe('1');
    const docHtml = await docRes.text();
    expect(docHtml).toContain('Starting offline-demo…');
    expect(docHtml).not.toContain('data-starter-prompt=');

    // 1b. Readiness JSON endpoint `/__pipegravity_status__` reports `{ ready: false }` while offline
    const offlineStatusRes = await fetch(`${proxy.url}/__pipegravity_status__`);
    expect(offlineStatusRes.status).toBe(200);
    const offlineStatus = (await offlineStatusRes.json()) as {
      ready: boolean;
      targetPort: number;
      projectName: string;
      framework: string;
    };
    expect(offlineStatus).toEqual({
      ready: false,
      targetPort: closedPort,
      projectName: 'offline-demo',
      framework: 'vite',
    });

    // 2. Vite HMR ES module dynamic import -> 503 JSON (never HTML that breaks module MIME check!)
    const modRes = await fetch(`${proxy.url}/src/components/HeroVideo.tsx?t=1700000000`, {
      headers: { 'Sec-Fetch-Dest': 'script', Accept: '*/*' },
    });
    expect(modRes.status).toBe(503);
    expect(modRes.headers.get('content-type')).toContain('application/json');
    expect(modRes.headers.get('x-pipegravity-standby')).toBe('1');

    // 3. API request while preview server is stopped -> 503 JSON with standby header
    const apiRes = await fetch(`${proxy.url}/api/data/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(apiRes.status).toBe(503);
    expect(apiRes.headers.get('x-pipegravity-standby')).toBe('1');

    // 4. Once upstream server binds `closedPort`, `/__pipegravity_status__` immediately flips to `{ ready: true }`
    const lateUpstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<h1>Now Live!</h1>');
    });
    await new Promise<void>((resolve) => lateUpstream.listen(closedPort, '127.0.0.1', () => resolve()));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          lateUpstream.closeAllConnections?.();
          lateUpstream.close(() => resolve());
        }),
    );

    const liveStatusRes = await fetch(`${proxy.url}/__pipegravity_status__`);
    const liveStatus = (await liveStatusRes.json()) as { ready: boolean };
    expect(liveStatus.ready).toBe(true);
  });
});
