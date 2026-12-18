// SPDX-License-Identifier: AGPL-3.0-only
import crypto from 'node:crypto';
import fs from 'node:fs';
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

/**
 * Awaits clean termination of a spawned child process and its entire process group
 * (`process.kill(-pid)` on POSIX, `taskkill /T /F` on Windows) so child processes
 * (`tsx`/`vite`/`node`) never stay orphaned on old ports.
 */
export async function killProcessTreeAsync(child, timeoutMs = 2000) {
  if (!child || typeof child.pid !== 'number') return;
  const pid = child.pid;
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  if (alreadyExited) return;

  const waitForExit = new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.once('exit', done);
    child.once('close', done);
    const t = setTimeout(done, Math.max(300, timeoutMs));
    if (typeof t.unref === 'function') t.unref();
  });

  if (IS_WINDOWS) {
    killProcessTree(child);
    await waitForExit;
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

  const gracefulWait = Promise.race([
    waitForExit,
    new Promise((r) => setTimeout(r, Math.min(1000, timeoutMs))),
  ]);
  await gracefulWait;

  if (child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    await Promise.race([waitForExit, new Promise((r) => setTimeout(r, 400))]);
  }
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

function listListeningPidsForPort(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return [];
  const env = buildChildEnv();
  const pids = new Set();

  if (IS_WINDOWS) {
    try {
      const ps = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess`,
        ],
        { env, encoding: 'utf8', windowsHide: true, timeout: 4000 },
      );
      for (const tok of String(ps.stdout || '').split(/\s+/)) {
        const pid = Number.parseInt(tok, 10);
        if (Number.isInteger(pid) && pid > 4 && pid !== process.pid) pids.add(pid);
      }
    } catch {
      // fall through
    }
    if (pids.size === 0) {
      try {
        const ns = spawnSync('netstat', ['-ano', '-p', 'tcp'], {
          env,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 4000,
        });
        for (const line of String(ns.stdout || '').split(/\r?\n/)) {
          if (!/LISTENING/i.test(line)) continue;
          const parts = line.trim().split(/\s+/);
          const localAddr = parts[1] || '';
          const pid = Number.parseInt(parts[parts.length - 1] || '', 10);
          if (
            localAddr.endsWith(`:${port}`) &&
            Number.isInteger(pid) &&
            pid > 4 &&
            pid !== process.pid
          ) {
            pids.add(pid);
          }
        }
      } catch {
        // ignore
      }
    }
    return Array.from(pids);
  }

  try {
    const out = spawnSync('lsof', ['-nP', `-tiTCP:${port}`, '-sTCP:LISTEN'], {
      env,
      encoding: 'utf8',
      timeout: 3000,
    });
    for (const tok of String(out.stdout || '').split(/\s+/)) {
      const pid = Number.parseInt(tok, 10);
      if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) pids.add(pid);
    }
  } catch {
    // fallback below
  }

  if (pids.size === 0) {
    try {
      const fuser = spawnSync('fuser', [`${port}/tcp`], {
        env,
        encoding: 'utf8',
        timeout: 3000,
      });
      const combined = `${fuser.stdout || ''} ${fuser.stderr || ''}`;
      for (const tok of combined.split(/\s+/)) {
        const pid = Number.parseInt(tok, 10);
        if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) pids.add(pid);
      }
    } catch {
      // ignore
    }
  }

  return Array.from(pids);
}

function canonicalizeDirSafe(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return '';
  try {
    return fs.realpathSync(dirPath);
  } catch {
    return path.resolve(dirPath);
  }
}

function isPathInsideWorkspace(candidatePath, workspaceDir) {
  if (!candidatePath || !workspaceDir) return false;
  const canonCand = canonicalizeDirSafe(candidatePath);
  const canonWs = canonicalizeDirSafe(workspaceDir);
  if (!canonCand || !canonWs) return false;
  if (IS_WINDOWS) {
    const a = canonCand.toLowerCase();
    const b = canonWs.toLowerCase();
    return a === b || a.startsWith(`${b}\\`);
  }
  return canonCand === canonWs || canonCand.startsWith(`${canonWs}${path.sep}`);
}

/**
 * Inspects a local PID's working directory (`cwd`) and command line (`args`) cross-platform.
 * @param {number} pid
 * @returns {{ cwd: string, cmdline: string }}
 */
export function getProcessWorkspaceHints(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return { cwd: '', cmdline: '' };
  const env = buildChildEnv();
  let cwd = '';
  let cmdline = '';

  if (IS_WINDOWS) {
    try {
      const ps = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`,
        ],
        { env, encoding: 'utf8', windowsHide: true, timeout: 2500 },
      );
      if (ps.status === 0 && ps.stdout) cmdline = ps.stdout.trim();
    } catch {
      // ignore
    }
    return { cwd, cmdline };
  }

  // Linux fast path: /proc/<pid>/cwd & /proc/<pid>/cmdline
  if (process.platform === 'linux') {
    try {
      cwd = fs.realpathSync(`/proc/${pid}/cwd`);
    } catch {
      // fall through to lsof
    }
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      cmdline = raw.replace(/\0+/g, ' ').trim();
    } catch {
      // fall through to ps
    }
  }

  // macOS (and Linux fallback): lsof -a -p <pid> -d cwd -Fn
  if (!cwd) {
    try {
      const lsofRes = spawnSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
        env,
        encoding: 'utf8',
        timeout: 2000,
      });
      if (lsofRes.status === 0 && lsofRes.stdout) {
        const line = lsofRes.stdout
          .split(/\r?\n/)
          .find((l) => l.startsWith('n') && l.length > 1);
        if (line) cwd = line.slice(1).trim();
      }
    } catch {
      // ignore
    }
  }

  if (!cmdline) {
    try {
      const psRes = spawnSync('ps', ['-o', 'args=', '-p', String(pid)], {
        env,
        encoding: 'utf8',
        timeout: 2000,
      });
      if (psRes.status === 0 && psRes.stdout) {
        cmdline = psRes.stdout.trim();
      }
    } catch {
      // ignore
    }
  }

  return { cwd, cmdline };
}

/**
 * Verifies whether a process listening on `port` belongs to `workspaceDir` by checking
 * each listener PID's working directory (`cwd`) and command line.
 * Never assumes ownership when `port` is occupied by another workspace.
 *
 * @param {number} port
 * @param {string} workspaceDir
 * @param {number} [probeTimeoutMs]
 * @returns {Promise<{ listening: boolean, ownedByWorkspace: boolean, pids: number[] }>}
 */
export async function inspectPortOwnership(port, workspaceDir, probeTimeoutMs = 300) {
  const listening = await isPortListening(port, probeTimeoutMs);
  if (!listening) {
    return { listening: false, ownedByWorkspace: false, pids: [] };
  }

  const pids = listListeningPidsForPort(port);
  if (pids.length === 0 || !workspaceDir) {
    return { listening: true, ownedByWorkspace: false, pids };
  }

  const canonWs = canonicalizeDirSafe(workspaceDir);
  const rawWs = path.resolve(workspaceDir);
  const normCmp = (s) => (IS_WINDOWS ? s.toLowerCase() : s);

  for (const pid of pids) {
    const { cwd, cmdline } = getProcessWorkspaceHints(pid);
    if (cwd && isPathInsideWorkspace(cwd, workspaceDir)) {
      return { listening: true, ownedByWorkspace: true, pids };
    }
    if (cmdline) {
      const cmdNorm = normCmp(cmdline);
      if (
        (canonWs && cmdNorm.includes(normCmp(canonWs))) ||
        (rawWs && cmdNorm.includes(normCmp(rawWs)))
      ) {
        return { listening: true, ownedByWorkspace: true, pids };
      }
    }
  }

  return { listening: true, ownedByWorkspace: false, pids };
}

/**
 * Deterministically hashes `workspaceDir` into the `3100–3999` range and finds the first
 * truly unused loopback port not in `excludePorts`, falling back to an OS ephemeral port.
 *
 * @param {string} workspaceDir
 * @param {Set<number> | number[]} [excludePorts]
 * @returns {Promise<number>}
 */
export async function findWorkspacePreviewPort(workspaceDir, excludePorts = []) {
  const excluded = new Set(Array.isArray(excludePorts) ? excludePorts : Array.from(excludePorts || []));
  const canonWs = canonicalizeDirSafe(workspaceDir) || String(workspaceDir || 'workspace');
  const hashInt = crypto.createHash('sha256').update(canonWs).digest().readUInt32BE(0);
  const startOffset = hashInt % 900; // 3100..3999

  for (let i = 0; i < 60; i += 1) {
    const candidate = 3100 + ((startOffset + i) % 900);
    if (excluded.has(candidate)) continue;
    if ((await canBindLoopback(candidate)) && !(await isPortListening(candidate, 120))) {
      return candidate;
    }
  }
  return bindEphemeralPort();
}

/**
 * Builds a port-overridden dev command + `PORT` env when PipeGravity auto-assigns a
 * collision-free port for a workspace whose default `devPort` is owned by another project.
 *
 * @param {string} devCommand
 * @param {string} framework
 * @param {number} targetPort
 * @param {number} defaultPort
 * @returns {{ command: string, extraEnv: Record<string, string> }}
 */
export function buildPreviewCommandForPort(devCommand, framework, targetPort, defaultPort) {
  const cleanCmd = String(devCommand || '').trim();
  if (!cleanCmd || !targetPort || targetPort === defaultPort) {
    return { command: cleanCmd, extraEnv: {} };
  }

  const extraEnv = { PORT: String(targetPort) };
  const isNpmRun = /^npm\s+run\s+/i.test(cleanCmd);
  const hasExplicitPortFlag = /(?:^|\s)(?:--server\.port|--port|-p)(?:=|\s+)\d+\b/.test(cleanCmd);

  if (hasExplicitPortFlag) {
    const rewritten = cleanCmd.replace(
      /((?:^|\s)(?:--server\.port|--port|-p)(?:=|\s+))\d+\b/,
      `$1${targetPort}`,
    );
    return { command: rewritten, extraEnv };
  }

  // Django `manage.py runserver 127.0.0.1:8000` or PHP `php -S 127.0.0.1:8000`
  if (/(?:manage\.py\s+runserver|php\s+-S)\s+[\w.:-]+:\d+\b/i.test(cleanCmd)) {
    const rewritten = cleanCmd.replace(
      /((?:manage\.py\s+runserver|php\s+-S)\s+[\w.-]+:)\d+\b/i,
      `$1${targetPort}`,
    );
    return { command: rewritten, extraEnv };
  }

  // Python `http.server 8000`
  if (/\bhttp\.server\s+\d+\b/i.test(cleanCmd)) {
    const rewritten = cleanCmd.replace(/(\bhttp\.server\s+)\d+\b/i, `$1${targetPort}`);
    return { command: rewritten, extraEnv };
  }

  const isViteFamily =
    framework === 'vite' ||
    framework === 'sveltekit' ||
    framework === 'remix' ||
    framework === 'astro' ||
    /\bvite\b/i.test(cleanCmd);

  if (isViteFamily) {
    const flagStr = `--port ${targetPort} --strictPort`;
    return {
      command: isNpmRun ? `${cleanCmd} -- ${flagStr}` : `${cleanCmd} ${flagStr}`,
      extraEnv,
    };
  }

  const isNext = framework === 'nextjs' || /\bnext\s+dev\b/i.test(cleanCmd);
  if (isNext) {
    const flagStr = `-p ${targetPort}`;
    return {
      command: isNpmRun ? `${cleanCmd} -- ${flagStr}` : `${cleanCmd} ${flagStr}`,
      extraEnv,
    };
  }

  if (
    framework === 'nuxt' ||
    framework === 'angular' ||
    framework === 'expo' ||
    framework === 'hugo' ||
    /\b(?:nuxi\s+dev|ng\s+serve|expo\s+start|hugo\s+server|uvicorn|flask\s+run|trunk\s+serve)\b/i.test(
      cleanCmd,
    )
  ) {
    const flagStr = `--port ${targetPort}`;
    return {
      command: isNpmRun ? `${cleanCmd} -- ${flagStr}` : `${cleanCmd} ${flagStr}`,
      extraEnv,
    };
  }

  if (/\bstreamlit\s+run\b/i.test(cleanCmd)) {
    return { command: `${cleanCmd} --server.port ${targetPort}`, extraEnv };
  }

  if (/\bphp\s+artisan\s+serve\b/i.test(cleanCmd)) {
    return { command: `${cleanCmd} --port=${targetPort}`, extraEnv };
  }

  if (framework === 'rails' || /\brails\s+server\b/i.test(cleanCmd)) {
    return { command: `${cleanCmd} -p ${targetPort}`, extraEnv };
  }

  return { command: cleanCmd, extraEnv };
}

/**
 * Safely terminates local unprivileged processes listening on `port` (`>= 1024`)
 * when the user explicitly stops or restarts the preview server.
 * When `workspaceDir` is provided, only terminates listeners verified to belong to that workspace.
 */
export async function terminateLocalPortListeners(port, timeoutMs = 2000, { workspaceDir = '' } = {}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return false;
  if (workspaceDir) {
    const ownership = await inspectPortOwnership(port, workspaceDir, 200);
    if (!ownership.listening) return true;
    if (!ownership.ownedByWorkspace) return false;
  }
  const pids = listListeningPidsForPort(port);
  if (pids.length === 0) {
    return !(await isPortListening(port, 200));
  }

  if (IS_WINDOWS) {
    for (const pid of pids) {
      try {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 4000,
        });
      } catch {
        // ignore
      }
    }
  } else {
    for (const pid of pids) {
      // Kill process group when safe so child processes (tsx/vite/node) don't stay orphaned
      let killedGroup = false;
      try {
        const pgRes = spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], {
          env: buildChildEnv(),
          encoding: 'utf8',
          timeout: 1500,
        });
        const pgid = Number.parseInt(String(pgRes.stdout || '').trim(), 10);
        const selfPgRes = spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], {
          env: buildChildEnv(),
          encoding: 'utf8',
          timeout: 1500,
        });
        const selfPgid = Number.parseInt(String(selfPgRes.stdout || '').trim(), 10);
        if (Number.isInteger(pgid) && pgid > 1 && pgid !== selfPgid) {
          process.kill(-pgid, 'SIGTERM');
          killedGroup = true;
        }
      } catch {
        // fallback to single pid below
      }
      if (!killedGroup) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {
          // ignore
        }
      }
    }
  }

  const gracefulDeadline = Date.now() + Math.min(1200, timeoutMs);
  while (Date.now() < gracefulDeadline) {
    if (!(await isPortListening(port, 150))) return true;
    await new Promise((r) => setTimeout(r, 120));
  }

  if (!IS_WINDOWS) {
    for (const pid of listListeningPidsForPort(port)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    const hardDeadline = Date.now() + 700;
    while (Date.now() < hardDeadline) {
      if (!(await isPortListening(port, 150))) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  return !(await isPortListening(port, 200));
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

const SAFE_TEXT_EDITOR_BASENAME_RE =
  /^(?:\.env(?:\.[A-Za-z0-9._-]+)?|\.pipegravity\.json|.*\.(?:md|json|ya?ml|txt|toml|html|css))$/i;

/**
 * Safely reveals the bound workspace folder in the OS file manager or opens an allowlisted
 * workspace text/config file (such as `.env` or `.pipegravity.json`) in the OS text editor,
 * without ever reading file contents or invoking a shell.
 *
 * @param {string} workspaceDir
 * @param {{ mode?: 'folder' | 'file', fileUri?: string }} [opts]
 * @returns {{ ok: boolean, openedPath?: string, mode?: string, dryRun?: boolean, error?: string }}
 */
export function openWorkspacePathInOs(workspaceDir, opts = {}) {
  const canonWs = canonicalizeDirSafe(workspaceDir);
  if (!canonWs || !fs.existsSync(canonWs)) {
    return { ok: false, error: 'Project folder is not open yet.' };
  }
  let wsStat;
  try {
    wsStat = fs.statSync(canonWs);
  } catch {
    return { ok: false, error: 'Could not access project folder.' };
  }
  if (!wsStat.isDirectory()) {
    return { ok: false, error: 'Workspace path is not a directory.' };
  }

  const mode = opts?.mode === 'file' ? 'file' : 'folder';
  let targetPath = canonWs;

  if (mode === 'file') {
    const rawRef = String(opts?.fileUri || '').trim();
    if (!rawRef) {
      return { ok: false, error: 'No file specified to open.' };
    }
    const candidate = rawRef.startsWith('file://')
      ? fileUriToPath(rawRef)
      : path.resolve(canonWs, rawRef);
    if (!candidate || !fs.existsSync(candidate)) {
      return { ok: false, error: 'Target file does not exist yet.' };
    }
    let fileStat;
    try {
      fileStat = fs.statSync(candidate);
    } catch {
      return { ok: false, error: 'Could not access target file.' };
    }
    if (!fileStat.isFile()) {
      return { ok: false, error: 'Target path is not a regular file.' };
    }
    const realFile = canonicalizeDirSafe(candidate);
    if (!isPathInsideWorkspace(realFile, canonWs)) {
      return {
        ok: false,
        error: 'Security guard: refused to open a file outside the active project folder.',
      };
    }
    const baseName = path.basename(realFile);
    if (!SAFE_TEXT_EDITOR_BASENAME_RE.test(baseName)) {
      return {
        ok: false,
        error: `Security guard: "${baseName}" is not an allowlisted text/config file.`,
      };
    }
    targetPath = realFile;
  }

  if (process.env.PIPEGRAVITY_DRY_RUN_OS_OPEN === '1') {
    return { ok: true, openedPath: targetPath, mode, dryRun: true };
  }

  try {
    const env = buildChildEnv();
    let bin = 'xdg-open';
    let args = [targetPath];
    if (IS_MAC) {
      bin = 'open';
      args = mode === 'file' ? ['-t', targetPath] : [targetPath];
    } else if (IS_WINDOWS) {
      bin = mode === 'file' ? 'notepad.exe' : 'explorer.exe';
      args = [targetPath];
    }
    const child = spawn(bin, args, {
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.on('error', () => {
      // Ignore missing desktop opener on headless hosts
    });
    child.unref();
    return { ok: true, openedPath: targetPath, mode };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Could not launch system opener.',
    };
  }
}
