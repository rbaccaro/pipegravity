// SPDX-License-Identifier: AGPL-3.0-only
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const IS_WINDOWS = process.platform === 'win32';

/**
 * Builds an enriched cross-platform PATH so GUI-launched Electron/Antigravity
 * processes reliably locate node, npm, pnpm, yarn, bun, git, gh, gcloud,
 * vercel, fly, wrangler, python3, and go across macOS, Linux, and Windows.
 */
export function buildChildPath(baseEnv = process.env) {
  const home = os.homedir();
  const execDir = path.dirname(process.execPath);

  const existingKey =
    Object.keys(baseEnv).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const rawExisting = baseEnv[existingKey] || '';
  const existingParts = rawExisting.split(path.delimiter).filter(Boolean);

  const extraDirs = IS_WINDOWS
    ? [
        execDir,
        path.join(home, 'AppData', 'Roaming', 'npm'),
        path.join(home, 'AppData', 'Local', 'pnpm'),
        path.join(home, '.bun', 'bin'),
        path.join(home, 'go', 'bin'),
        path.join(home, '.cargo', 'bin'),
      ]
    : [
        execDir,
        '/opt/homebrew/bin',
        '/opt/homebrew/sbin',
        '/usr/local/bin',
        '/usr/local/sbin',
        path.join(home, '.local', 'bin'),
        path.join(home, '.bun', 'bin'),
        path.join(home, '.pnpm'),
        path.join(home, 'go', 'bin'),
        path.join(home, '.cargo', 'bin'),
        '/usr/bin',
        '/bin',
        '/usr/sbin',
        '/sbin',
      ];

  const seen = new Set();
  const merged = [];
  for (const dir of [...extraDirs, ...existingParts]) {
    const key = IS_WINDOWS ? dir.toLowerCase() : dir;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(dir);
    }
  }
  return merged.join(path.delimiter);
}

/**
 * Builds a clean child environment preserving platform-specific PATH casing on Windows.
 */
export function buildChildEnv(extraEnv = {}, baseEnv = process.env) {
  const env = { ...baseEnv, ...extraEnv };
  const enrichedPath = buildChildPath(baseEnv);
  if (IS_WINDOWS) {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'PATH' && key !== 'Path') {
        delete env[key];
      }
    }
    env.Path = enrichedPath;
  } else {
    env.PATH = enrichedPath;
  }
  env.FORCE_COLOR = env.FORCE_COLOR ?? '0';
  env.NO_COLOR = env.NO_COLOR ?? '1';
  return env;
}

/**
 * Spawns a shell command cross-platform (`cmd.exe` on Windows, `/bin/sh` on POSIX)
 * with process-group detachment on POSIX so child trees terminate cleanly.
 */
export function spawnShellCommand(command, { cwd, extraEnv = {}, stdio = 'pipe' } = {}) {
  const env = buildChildEnv(extraEnv);
  if (IS_WINDOWS) {
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command], {
      cwd,
      env,
      stdio,
      windowsHide: true,
    });
  }
  return spawn('/bin/sh', ['-c', command], {
    cwd,
    env,
    stdio,
    detached: true,
  });
}

/**
 * Terminates a spawned child process and all of its descendants across Windows & POSIX.
 */
export function killProcessTree(child) {
  if (!child || typeof child.pid !== 'number') return;
  const pid = child.pid;
  if (IS_WINDOWS) {
    try {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  const timer = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }, 1500);
  if (typeof timer.unref === 'function') timer.unref();
}

export function stripAnsi(input) {
  // eslint-disable-next-line no-control-regex
  return String(input || '').replace(/\x1B\[[0-9;]*[A-Za-z]/g, '');
}

function tryConnectHost(port, host, timeoutMs) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

/**
 * Checks whether a local dev server is listening on either IPv4 (127.0.0.1) or IPv6 (::1).
 * Returns the reachable host ('127.0.0.1' | '::1') or null if not listening.
 */
export async function probeLocalPort(port, timeoutMs = 350) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  if (await tryConnectHost(port, '127.0.0.1', timeoutMs)) return '127.0.0.1';
  if (await tryConnectHost(port, '::1', timeoutMs)) return '::1';
  return null;
}

export async function isPortListening(port, timeoutMs = 350) {
  const host = await probeLocalPort(port, timeoutMs);
  return host !== null;
}

export async function waitForPort(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortListening(port, 300)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return isPortListening(port, 300);
}

/**
 * Finds an available loopback port from a preferred candidate list, falling back to an OS port.
 */
export async function findAvailablePort(candidates = [45678, 45679, 45680, 45681, 45682]) {
  for (const port of candidates) {
    if (!Number.isInteger(port) || port <= 0) continue;
    const free = await canBindLoopback(port);
    if (free) return port;
  }
  return bindEphemeralPort();
}

function canBindLoopback(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true));
    });
  });
}

function bindEphemeralPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 45678;
      srv.close(() => resolve(port));
    });
  });
}

export function pathToFileUri(fsPath) {
  return pathToFileURL(path.resolve(fsPath)).href;
}

export function fileUriToPath(uri) {
  try {
    if (String(uri).startsWith('file://')) {
      return fileURLToPath(uri);
    }
  } catch {
    // ignore invalid file URL
  }
  return null;
}
