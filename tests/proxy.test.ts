// SPDX-License-Identifier: AGPL-3.0-only
import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildStandbyHtml,
  createBridgeProxy,
  rewriteBridgeOriginValue,
} from '../src/proxy/bridge-proxy.mjs';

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

  it('rewrites Origin/Referer on HTTP & WS upgrades, rewrites 3xx Location headers, and strips strict CSP on HTML responses', async () => {
    let seenHttpOrigin = '';
    let seenHttpReferer = '';
    let seenWsOrigin = '';
    let targetPort = 0;

    const upstream = http.createServer((req, res) => {
      if (req.url === '/action') {
        seenHttpOrigin = String(req.headers.origin || '');
        seenHttpReferer = String(req.headers.referer || '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/login-redirect') {
        res.writeHead(302, {
          location: `http://localhost:${targetPort}/dashboard?welcome=1`,
          'set-cookie': 'pg_session=abc123; Path=/; HttpOnly; Secure; SameSite=Strict',
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'self'; script-src 'nonce-abc123'",
      });
      res.end('<!doctype html><html><head></head><body><h1>Strict CSP</h1></body></html>');
    });

    upstream.on('upgrade', (req, socket) => {
      seenWsOrigin = String(req.headers.origin || '');
      socket.write(
        ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', '', ''].join(
          '\r\n',
        ),
      );
      socket.end();
    });

    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
    targetPort = (upstream.address() as net.AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          upstream.closeAllConnections?.();
          upstream.close(() => resolve());
        }),
    );

    const proxy = await createBridgeProxy({
      getTargetPort: () => targetPort,
      preferredPorts: [0],
    });
    cleanups.push(() => proxy.close());

    // 1. HTTP Origin & Referer rewritten from bridgePort -> targetPort
    const actRes = await fetch(`${proxy.url}/action`, {
      method: 'POST',
      headers: {
        Origin: `http://localhost:${proxy.port}`,
        Referer: `http://127.0.0.1:${proxy.port}/settings?tab=1`,
      },
    });
    expect(actRes.status).toBe(200);
    expect(seenHttpOrigin).toBe(`http://localhost:${targetPort}`);
    expect(seenHttpReferer).toBe(`http://localhost:${targetPort}/settings?tab=1`);

    // 2. 3xx Location rewritten from targetPort -> bridgePort & Set-Cookie relaxed for local HTTP iframe
    const redirRes = await fetch(`${proxy.url}/login-redirect`, { redirect: 'manual' });
    expect(redirRes.status).toBe(302);
    expect(redirRes.headers.get('location')).toBe(
      `http://localhost:${proxy.port}/dashboard?welcome=1`,
    );
    const relaxedCookie = redirRes.headers.get('set-cookie') || '';
    expect(relaxedCookie).toContain('pg_session=abc123');
    expect(relaxedCookie).not.toMatch(/;\s*Secure\b/i);
    expect(relaxedCookie).toContain('SameSite=Lax');

    // 3. Strict script-src CSP stripped on HTML response so bridge script executes
    const htmlRes = await fetch(`${proxy.url}/`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-security-policy')).toBeNull();
    expect(await htmlRes.text()).toContain('data-pipegravity-bridge="1"');

    // 4. WebSocket upgrade Origin rewritten from bridgePort -> targetPort
    await new Promise<void>((resolve, reject) => {
      const sock = net.connect(proxy.port, '127.0.0.1', () => {
        sock.write(
          [
            'GET /__hmr HTTP/1.1',
            `Host: localhost:${proxy.port}`,
            `Origin: http://localhost:${proxy.port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            '',
            '',
          ].join('\r\n'),
        );
      });
      sock.on('data', () => {
        sock.destroy();
        resolve();
      });
      sock.on('error', reject);
    });
    expect(seenWsOrigin).toBe(`http://localhost:${targetPort}`);
  });

  it('retries WebSocket HMR upgrades while upstream is restarting, preserves vite-hmr subprotocol & token, and returns 503 when permanently offline', async () => {
    // 1. Reserve a free port that is initially offline, then bind it ~120ms after WS upgrade begins
    const delayedPort = await new Promise<number>((resolve) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });

    const proxy = await createBridgeProxy({
      getTargetPort: () => delayedPort,
      preferredPorts: [0],
      upgradeRetryCount: 8,
      upgradeRetryDelayMs: 50,
      upgradeProbeTimeoutMs: 100,
    });
    cleanups.push(() => proxy.close());

    let seenUrl = '';
    let seenProtocol = '';
    let seenHost = '';
    let seenOrigin = '';

    const lateUpstream = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    const lateUpstreamSockets = new Set<{ destroy: () => void }>();
    lateUpstream.on('connection', (s) => {
      lateUpstreamSockets.add(s);
      s.on('close', () => lateUpstreamSockets.delete(s));
    });
    lateUpstream.on('upgrade', (req, socket) => {
      lateUpstreamSockets.add(socket);
      socket.on('close', () => lateUpstreamSockets.delete(socket));
      seenUrl = String(req.url || '');
      seenProtocol = String(req.headers['sec-websocket-protocol'] || '');
      seenHost = String(req.headers.host || '');
      seenOrigin = String(req.headers.origin || '');
      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Protocol: vite-hmr',
          '',
          '',
        ].join('\r\n'),
      );
      socket.on('data', (chunk) => socket.write(`hmr-ack:${chunk.toString('utf8')}`));
    });

    const bindTimer = setTimeout(() => {
      lateUpstream.listen(delayedPort, '127.0.0.1');
    }, 120);

    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          clearTimeout(bindTimer);
          for (const s of lateUpstreamSockets) s.destroy();
          if (!lateUpstream.listening) {
            resolve();
            return;
          }
          lateUpstream.closeAllConnections?.();
          lateUpstream.close(() => resolve());
        }),
    );

    const upgraded = await new Promise<string>((resolve, reject) => {
      const client = net.connect(proxy.port, '127.0.0.1', () => {
        client.write(
          [
            'GET /?token=test-vite-token HTTP/1.1',
            `Host: localhost:${proxy.port}`,
            `Origin: http://[::1]:${proxy.port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Protocol: vite-hmr',
            '',
            '',
          ].join('\r\n'),
        );
      });
      let buf = '';
      let sent = false;
      client.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (!sent && buf.includes('101 Switching Protocols')) {
          sent = true;
          client.write('ping');
        }
        if (buf.includes('hmr-ack:ping')) {
          client.destroy();
          resolve(buf);
        }
      });
      client.on('error', reject);
    });

    expect(upgraded).toContain('101 Switching Protocols');
    expect(upgraded).toContain('hmr-ack:ping');
    expect(seenUrl).toBe('/?token=test-vite-token');
    expect(seenProtocol).toBe('vite-hmr');
    expect(seenHost).toBe(`localhost:${delayedPort}`);
    expect(seenOrigin).toBe(`http://localhost:${delayedPort}`);

    // 2. If IPv6 loopback listener bound, verify WebSocket upgrade over ::1 succeeds as well
    if (proxy.ipv6Listening) {
      const v6Upgraded = await new Promise<string>((resolve, reject) => {
        const client = net.connect(proxy.port, '::1', () => {
          client.write(
            [
              'GET /?token=v6-token HTTP/1.1',
              `Host: localhost:${proxy.port}`,
              `Origin: http://localhost:${proxy.port}`,
              'Upgrade: websocket',
              'Connection: Upgrade',
              'Sec-WebSocket-Protocol: vite-hmr',
              '',
              '',
            ].join('\r\n'),
          );
        });
        let buf = '';
        client.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          if (buf.includes('101 Switching Protocols')) {
            client.destroy();
            resolve(buf);
          }
        });
        client.on('error', reject);
      });
      expect(v6Upgraded).toContain('101 Switching Protocols');
    }

    // 3. Permanently offline upstream returns a clean HTTP 503 instead of silently dropping
    const deadPort = await new Promise<number>((resolve) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    const offlineProxy = await createBridgeProxy({
      getTargetPort: () => deadPort,
      preferredPorts: [0],
      upgradeRetryCount: 1,
      upgradeRetryDelayMs: 0,
      upgradeProbeTimeoutMs: 50,
    });
    cleanups.push(() => offlineProxy.close());

    const offlineResp = await new Promise<string>((resolve, reject) => {
      const client = net.connect(offlineProxy.port, '127.0.0.1', () => {
        client.write(
          [
            'GET /?token=offline HTTP/1.1',
            `Host: localhost:${offlineProxy.port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            '',
            '',
          ].join('\r\n'),
        );
      });
      let buf = '';
      client.on('data', (chunk) => {
        buf += chunk.toString('utf8');
      });
      client.on('end', () => resolve(buf));
      client.on('error', reject);
    });
    expect(offlineResp).toContain('503 Service Unavailable');

    // 4. Origin rewriter normalizes IPv4, localhost, IPv6 [::1], and ws/wss origins
    expect(rewriteBridgeOriginValue('http://[::1]:45678', 45678, 3000)).toBe(
      'http://localhost:3000',
    );
    expect(rewriteBridgeOriginValue('ws://localhost:45678/hmr', 45678, 3000)).toBe(
      'ws://localhost:3000/hmr',
    );
  });

  it('blocks symlinks escaping the static preview root directory with HTTP 403', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { startBuiltinStaticServer } = await import('../src/server/static-server.mjs');

    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-static-root-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-static-outside-'));
    cleanups.push(async () => {
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    });

    fs.writeFileSync(path.join(rootDir, 'index.html'), '<h1>Safe Root</h1>');
    const outsideSecret = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_ROOT');
    fs.symlinkSync(outsideSecret, path.join(rootDir, 'leak.txt'));

    const srv = await startBuiltinStaticServer(rootDir, 0);
    cleanups.push(() => srv.close());

    const okRes = await fetch(`http://127.0.0.1:${srv.port}/index.html`);
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toContain('Safe Root');

    const leakRes = await fetch(`http://127.0.0.1:${srv.port}/leak.txt`);
    expect(leakRes.status).toBe(403);
    expect(await leakRes.text()).not.toContain('TOP_SECRET_OUTSIDE_ROOT');
  });
});
