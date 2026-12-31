// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { buildChildEnv, killProcessTree } from './platform.mjs';
import {
  classifyLocalBranches,
  detectPrePushHookFailure,
  isSafeToDeleteSquashMergedBranch,
  parseGhCiStatus,
  validateStrictConventionalTitle,
} from './ci-scaffold.mjs';
import {
  checkPrTitle,
  fillPrTemplate,
  readPrTemplate,
  readRepoLabels,
  suggestPrLabels,
} from './pr-metadata.mjs';
import { scanWorkspaceSecrets } from './secret-scanner.mjs';
import { parseGhDeviceLoginOutput } from './connection-model.mjs';

let ghStateCache = { checkedAt: 0, installed: false, authenticated: false, login: '', accounts: [] };
let ghRefreshInFlight = false;

const VALID_GH_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

/**
 * Parses `gh auth status` output into all locally signed-in GitHub accounts without
 * mutating global `gh` active account state.
 * @param {string} combinedOutput
 * @returns {Array<{ login: string, active: boolean }>}
 */
export function parseGhAuthStatusAccounts(combinedOutput) {
  const text = String(combinedOutput || '');
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  const accounts = [];
  const seen = new Set();
  let current = null;

  for (const line of lines) {
    const acctMatch = line.match(/Logged in to\s+\S+\s+account\s+([A-Za-z0-9_-]+)/i);
    if (acctMatch) {
      const login = acctMatch[1].trim();
      if (login && !seen.has(login)) {
        seen.add(login);
        current = { login, active: false };
        accounts.push(current);
      } else {
        current = accounts.find((a) => a.login === login) || null;
      }
      continue;
    }
    if (current) {
      const activeMatch = line.match(/Active account:\s*(true|false)/i);
      if (activeMatch) {
        current.active = activeMatch[1].toLowerCase() === 'true';
      }
    }
  }

  // Fallback for older `gh` CLI versions that only print "Logged in to github.com as <user>"
  if (accounts.length === 0) {
    const legacy = text.match(/(?:account|as)\s+([A-Za-z0-9_-]+)/i);
    if (legacy && legacy[1]) {
      accounts.push({ login: legacy[1].trim(), active: true });
    }
  } else if (!accounts.some((a) => a.active)) {
    accounts[0].active = true;
  }

  return accounts;
}

/**
 * Resolves the `gh` executable path.
 * In test mode only (`NODE_ENV === 'test'`), honors an absolute `PIPEGRAVITY_GH_BIN`
 * so tests can intercept every `gh` invocation deterministically without touching real `gh`.
 * @returns {string}
 */
export function resolveGhBin() {
  if (process.env.NODE_ENV === 'test') {
    const override = String(process.env.PIPEGRAVITY_GH_BIN || '').trim();
    if (!override || !path.isAbsolute(override)) {
      throw new Error(
        'Refusing to invoke real `gh` in tests: set absolute PIPEGRAVITY_GH_BIN when NODE_ENV=test.',
      );
    }
    return override;
  }
  return 'gh';
}

/**
 * Strict pinned-account resolver. Never falls back silently to another active `gh` account.
 * Token is scoped to child-process env only and never logged.
 * @param {string} githubAccount
 * @returns {{ ok: boolean, env: Record<string, string>, error?: string }}
 */
export function resolveGhAccountEnvStrict(githubAccount) {
  const clean = String(githubAccount || '').trim().replace(/^@/, '');
  if (!clean) return { ok: true, env: {} };
  if (!VALID_GH_LOGIN_RE.test(clean)) {
    return {
      ok: false,
      env: {},
      error: `Reconnect GitHub: invalid pinned account "${clean}".`,
    };
  }
  try {
    const res = spawnSync(resolveGhBin(), ['auth', 'token', '--user', clean], {
      env: buildChildEnv(),
      encoding: 'utf8',
      timeout: 3000,
    });
    if (res.status === 0 && res.stdout) {
      const token = res.stdout.trim();
      if (token) return { ok: true, env: { GH_TOKEN: token } };
    }
  } catch {
    // handled below
  }
  return {
    ok: false,
    env: {},
    error: `Reconnect GitHub: could not read token for pinned account @${clean}.`,
  };
}

/**
 * GitHub CLI account without calling `gh auth switch` globally. Token is never logged.
 * When an account is pinned and its token cannot be read, throws instead of silently
 * falling back to another active account.
 * @param {string} githubAccount
 * @returns {Record<string, string>}
 */
export function resolveGhAccountEnv(githubAccount) {
  const resolved = resolveGhAccountEnvStrict(githubAccount);
  if (!resolved.ok) {
    throw new Error(resolved.error || 'Reconnect GitHub.');
  }
  return resolved.env;
}

const STARTER_GITIGNORE = [
  '# Dependencies & build outputs',
  'node_modules/',
  'dist/',
  'build/',
  '.next/',
  '.astro/',
  '.svelte-kit/',
  '.nuxt/',
  'coverage/',
  '.venv/',
  'venv/',
  '__pycache__/',
  '*.tsbuildinfo',
  '',
  '# OS & logs',
  '.DS_Store',
  'Thumbs.db',
  '*.log',
  '',
  '# Local secrets (never commit live .env files)',
  '.env',
  '.env.*',
  '!.env.example',
  '!.env.sample',
  '!.env.template',
  '!.env.defaults',
  '',
].join('\n');

function runGit(workspaceDir, args, timeoutMs = 15000) {
  return spawnSync('git', args, {
    cwd: workspaceDir,
    env: buildChildEnv({ GIT_TERMINAL_PROMPT: '0' }),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
}

/**
 * Non-blocking async process runner for network Git / `gh` operations.
 * Streams output into `log`, respects `signal` cancellation, and notifies `onChild`
 * so `app_cancel_run` can terminate the child process tree cleanly.
 */
export function runProcessAsync(
  bin,
  args,
  {
    cwd,
    env,
    timeoutMs = 45000,
    log = null,
    signal = null,
    onChild = null,
  } = {},
) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ status: 130, stdout: '', stderr: 'Operation cancelled.', cancelled: true });
      return;
    }

    const child = spawn(bin, args, {
      cwd,
      env: env || buildChildEnv({ GIT_TERMINAL_PROMPT: '0' }),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    if (typeof onChild === 'function') {
      try {
        onChild(child);
      } catch {
        // ignore
      }
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let cancelled = false;

    const finish = (status) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && abortHandler) {
        signal.removeEventListener('abort', abortHandler);
      }
      if (typeof onChild === 'function') {
        try {
          onChild(null);
        } catch {
          // ignore
        }
      }
      resolve({ status, stdout, stderr, cancelled });
    };

    const abortHandler = () => {
      cancelled = true;
      killProcessTree(child);
      finish(130);
    };
    if (signal) {
      signal.addEventListener('abort', abortHandler, { once: true });
    }

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            stderr += `\nTimed out after ${Math.round(timeoutMs / 1000)}s.`;
            killProcessTree(child);
            finish(124);
          }, timeoutMs)
        : null;

    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      if (typeof log === 'function') log(text);
    });
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr += text;
      if (typeof log === 'function') log(text);
    });
    child.on('error', (err) => {
      stderr += err.message || String(err);
      finish(1);
    });
    child.on('close', (code) => {
      finish(typeof code === 'number' ? code : cancelled ? 130 : 1);
    });
  });
}

export function parseGithubRepoSlug(remoteUrl) {
  const raw = String(remoteUrl || '').trim();
  if (!raw) return '';
  const httpsMatch = raw.match(/github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  if (httpsMatch) {
    return `${httpsMatch[1]}/${httpsMatch[2]}`;
  }
  return '';
}

/**
 * Detects the Git hosting provider (`github`, `gitlab`, `bitbucket`, or `generic`)
 * and derives a safe web base URL + Merge Request / Pull Request creation URL when known.
 */
function stripUrlCredentials(rawUrl) {
  return String(rawUrl || '')
    .trim()
    .replace(/^(https?:\/\/)[^/@\s]+@/i, '$1');
}

export function detectGitRemoteHost(remoteUrl, branch = '') {
  const raw = stripUrlCredentials(remoteUrl);
  if (!raw) {
    return { hostType: 'none', webBaseUrl: '', prCreateUrl: '' };
  }
  const cleanBranch = encodeURIComponent(String(branch || '').trim());

  const ghSlug = parseGithubRepoSlug(raw);
  if (ghSlug) {
    const webBaseUrl = `https://github.com/${ghSlug}`;
    return {
      hostType: 'github',
      webBaseUrl,
      prCreateUrl: cleanBranch ? `${webBaseUrl}/pull/new/${cleanBranch}` : `${webBaseUrl}/pulls`,
    };
  }

  const glMatch = raw.match(/gitlab\.com[/:]([^\s]+?)(?:\.git)?\/?$/i);
  if (glMatch) {
    const webBaseUrl = `https://gitlab.com/${glMatch[1]}`;
    return {
      hostType: 'gitlab',
      webBaseUrl,
      prCreateUrl: cleanBranch
        ? `${webBaseUrl}/-/merge_requests/new?merge_request[source_branch]=${cleanBranch}`
        : `${webBaseUrl}/-/merge_requests/new`,
    };
  }

  const bbMatch = raw.match(/bitbucket\.org[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  if (bbMatch) {
    const webBaseUrl = `https://bitbucket.org/${bbMatch[1]}/${bbMatch[2]}`;
    return {
      hostType: 'bitbucket',
      webBaseUrl,
      prCreateUrl: cleanBranch
        ? `${webBaseUrl}/pull-requests/new?source=${cleanBranch}`
        : `${webBaseUrl}/pull-requests/new`,
    };
  }

  const httpMatch = raw.match(/^(https?:\/\/[^\s]+?)(?:\.git)?\/?$/i);
  return {
    hostType: 'generic',
    webBaseUrl: httpMatch ? httpMatch[1] : '',
    prCreateUrl: '',
  };
}

export function normalizeBranchName(rawInput, fallbackPrefix = 'feat') {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) {
    return `${fallbackPrefix}/update-${Date.now().toString(36)}`;
  }
  // If user typed a natural phrase with spaces ("Add pricing table"), turn it into `feat/add-pricing-table`
  const hasSlash = trimmed.includes('/');
  const hasSpaces = /\s/.test(trimmed);
  const cleaned = trimmed
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._/-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/\/+/g, '/')
    .replace(/^[-/.]+|[-/.]+$/g, '');

  if (!cleaned) {
    return `${fallbackPrefix}/update-${Date.now().toString(36)}`;
  }
  if (!hasSlash && hasSpaces) {
    return `${fallbackPrefix}/${cleaned.toLowerCase()}`;
  }
  return cleaned;
}

function refreshGhStatusAsync() {
  if (ghRefreshInFlight) return;
  ghRefreshInFlight = true;
  void runProcessAsync(resolveGhBin(), ['--version'], { env: buildChildEnv(), timeoutMs: 2500 })
    .then(async (ver) => {
      const installed = ver.status === 0;
      let authenticated = false;
      let login = '';
      let accounts = [];
      if (installed) {
        const auth = await runProcessAsync(resolveGhBin(), ['auth', 'status'], {
          env: buildChildEnv(),
          timeoutMs: 3500,
        });
        authenticated = auth.status === 0;
        const combined = `${auth.stdout || ''}\n${auth.stderr || ''}`;
        accounts = parseGhAuthStatusAccounts(combined);
        const activeAcct = accounts.find((a) => a.active) || accounts[0];
        if (activeAcct) login = activeAcct.login;
      }
      ghStateCache = { checkedAt: Date.now(), installed, authenticated, login, accounts };
    })
    .catch(() => {
      ghStateCache = { ...ghStateCache, checkedAt: Date.now() };
    })
    .finally(() => {
      ghRefreshInFlight = false;
    });
}

export function checkGhStatus(force = false) {
  const now = Date.now();
  if (!force && ghStateCache.checkedAt > 0) {
    if (now - ghStateCache.checkedAt < 30000) {
      return ghStateCache;
    }
    // Stale-while-revalidate: return cached status immediately and refresh asynchronously
    refreshGhStatusAsync();
    return ghStateCache;
  }
  let installed = false;
  let authenticated = false;
  let login = '';
  let accounts = [];

  try {
    const ver = spawnSync(resolveGhBin(), ['--version'], {
      env: buildChildEnv(),
      encoding: 'utf8',
      timeout: 2500,
    });
    installed = ver.status === 0;
    if (installed) {
      const auth = spawnSync(resolveGhBin(), ['auth', 'status'], {
        env: buildChildEnv(),
        encoding: 'utf8',
        timeout: 3500,
      });
      authenticated = auth.status === 0;
      const combined = `${auth.stdout || ''}\n${auth.stderr || ''}`;
      accounts = parseGhAuthStatusAccounts(combined);
      const activeAcct = accounts.find((a) => a.active) || accounts[0];
      if (activeAcct) login = activeAcct.login;
    }
  } catch {
    installed = false;
    authenticated = false;
    accounts = [];
  }

  ghStateCache = { checkedAt: now, installed, authenticated, login, accounts };
  return ghStateCache;
}

export function checkGhAuthenticated(force = false) {
  return checkGhStatus(force).authenticated;
}

function readGitAuthorIdentity(workspaceDir) {
  let userName = '';
  let userEmail = '';
  try {
    const n = runGit(workspaceDir, ['config', 'user.name'], 2500);
    if (n.status === 0 && n.stdout) userName = n.stdout.trim();
    const e = runGit(workspaceDir, ['config', 'user.email'], 2500);
    if (e.status === 0 && e.stdout) userEmail = e.stdout.trim();
  } catch {
    // ignore
  }
  return {
    hasGitIdentity: Boolean(userName && userEmail),
    gitUserName: userName,
    gitUserEmail: userEmail,
  };
}

function sameCanonicalDir(a, b) {
  if (!a || !b) return false;
  const resolveCanon = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const ca = resolveCanon(a);
  const cb = resolveCanon(b);
  return process.platform === 'win32' ? ca.toLowerCase() === cb.toLowerCase() : ca === cb;
}

/**
 * Reads current Git & GitHub collaboration state for `workspaceDir`.
 * Only treats `workspaceDir` as a Git repository when `git rev-parse --show-toplevel`
 * matches `workspaceDir` itself—never inheriting an ancestor parent repository.
 */
export function readGitSnapshot(workspaceDir, preferredBaseBranch = 'main') {
  const gh = checkGhStatus();
  const identity = readGitAuthorIdentity(workspaceDir);

  let isRepo = false;
  let branch = 'uninitialized';
  let defaultBranch = preferredBaseBranch || 'main';
  let localBranches = [];
  let localOnlyBranches = [];
  /** @type {Record<string, { lastCommitDate: string, lastCommitSubject: string, hasRemote: boolean }>} */
  const branchMeta = {};
  let dirtyCount = 0;
  let aheadCount = 0;
  let behindCount = 0;
  let baseBehindCount = 0;
  let headCommit = '';
  let remoteUrl = '';
  let upstreamUrl = '';
  const changedFiles = [];

  try {
    const topRes = runGit(workspaceDir, ['rev-parse', '--show-toplevel'], 3000);
    const topDir = topRes.status === 0 ? topRes.stdout.trim() : '';
    isRepo = Boolean(topDir && sameCanonicalDir(topDir, workspaceDir));
    if (!isRepo) {
      return {
        isRepo: false,
        ...identity,
        branch: 'uninitialized',
        defaultBranch,
        localBranches: [],
        localOnlyBranches: [],
        branchMeta: /** @type {Record<string, { lastCommitDate: string, lastCommitSubject: string, hasRemote: boolean }>} */ ({}),
        dirtyCount: 0,
        aheadCount: 0,
        behindCount: 0,
        baseBehindCount: 0,
        headCommit: '',
        remoteUrl: '',
        upstreamUrl: '',
        isFork: false,
        ghInstalled: gh.installed,
        ghAuthenticated: gh.authenticated,
        ghLogin: gh.login,
        ghAccounts: gh.accounts || [],
        changedFiles: [],
      };
    }

    branch = 'main';
    const b = runGit(workspaceDir, ['symbolic-ref', '--short', 'HEAD'], 3000);
    if (b.status === 0 && b.stdout.trim()) {
      branch = b.stdout.trim();
    } else {
      const detached = runGit(workspaceDir, ['rev-parse', '--short', 'HEAD'], 3000);
      if (detached.status === 0 && detached.stdout.trim()) {
        branch = `HEAD@${detached.stdout.trim()}`;
      }
    }

    const refs = runGit(
      workspaceDir,
      ['for-each-ref', '--format=%(refname:short)\t%(upstream:short)\t%(committerdate:short)\t%(subject)', 'refs/heads/'],
      3000,
    );
    const remoteOriginBranches = new Set();
    const remoteRefs = runGit(
      workspaceDir,
      ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin/'],
      2500,
    );
    if (remoteRefs.status === 0 && remoteRefs.stdout) {
      for (const raw of remoteRefs.stdout.split(/\r?\n/)) {
        const cleaned = raw.trim().replace(/^origin\//, '');
        if (cleaned && cleaned !== 'HEAD') remoteOriginBranches.add(cleaned);
      }
    }
    if (refs.status === 0 && refs.stdout) {
      for (const raw of refs.stdout.split(/\r?\n/)) {
        if (!raw.trim()) continue;
        const [nameRaw = '', upstreamRaw = '', dateRaw = '', ...subjectParts] = raw.split('\t');
        const name = nameRaw.trim();
        if (!name) continue;
        localBranches.push(name);
        const hasRemote = Boolean(upstreamRaw.trim()) || remoteOriginBranches.has(name);
        branchMeta[name] = {
          lastCommitDate: dateRaw.trim(),
          lastCommitSubject: subjectParts.join('\t').trim().slice(0, 120),
          hasRemote,
        };
        if (!hasRemote) localOnlyBranches.push(name);
      }
    }
    if (localBranches.length === 0 && branch && !branch.startsWith('HEAD@')) {
      localBranches = [branch];
    }

    const originHead = runGit(
      workspaceDir,
      ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
      2500,
    );
    if (originHead.status === 0 && originHead.stdout.trim()) {
      defaultBranch = originHead.stdout.trim().replace(/^origin\//, '') || defaultBranch;
    } else if (localBranches.includes('main')) {
      defaultBranch = 'main';
    } else if (localBranches.includes('master')) {
      defaultBranch = 'master';
    }

    const skippedSecondaryLockfiles = new Set(detectUntrackedSecondaryLockfiles(workspaceDir));
    const s = runGit(workspaceDir, ['status', '--porcelain', '-uall'], 5000);
    if (s.status === 0 && s.stdout) {
      const rawLines = s.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
      const meaningfulLines = rawLines.filter((line) => {
        const st = line.slice(0, 2).trim();
        const filePath = line.slice(3).trim().replace(/^"(.*)"$/, '$1');
        if (st === '??' && skippedSecondaryLockfiles.has(filePath)) {
          return false;
        }
        return true;
      });
      dirtyCount = meaningfulLines.length;
      for (const line of meaningfulLines.slice(0, 50)) {
        changedFiles.push({
          status: line.slice(0, 2).trim() || 'M',
          file: line.slice(3).trim(),
        });
      }
    }

    const lr = runGit(
      workspaceDir,
      ['rev-list', '--left-right', '--count', `origin/${branch}...HEAD`],
      3000,
    );
    if (lr.status === 0 && lr.stdout.trim()) {
      const [behindRaw, aheadRaw] = lr.stdout.trim().split(/\s+/);
      behindCount = Number.parseInt(behindRaw, 10) || 0;
      aheadCount = Number.parseInt(aheadRaw, 10) || 0;
    }

    const c = runGit(workspaceDir, ['log', '-1', '--pretty=%h %s'], 3000);
    if (c.status === 0 && c.stdout.trim()) {
      headCommit = c.stdout.trim();
    }

    const r = runGit(workspaceDir, ['remote', 'get-url', 'origin'], 2500);
    if (r.status === 0 && r.stdout.trim()) {
      remoteUrl = stripUrlCredentials(r.stdout.trim());
    }

    const up = runGit(workspaceDir, ['remote', 'get-url', 'upstream'], 2500);
    if (up.status === 0 && up.stdout.trim()) {
      upstreamUrl = stripUrlCredentials(up.stdout.trim());
    }

    const baseRemote = upstreamUrl ? 'upstream' : remoteUrl ? 'origin' : '';
    if (baseRemote && defaultBranch) {
      const baseRef = `${baseRemote}/${defaultBranch}`;
      const blr = runGit(
        workspaceDir,
        ['rev-list', '--left-right', '--count', `${baseRef}...HEAD`],
        3000,
      );
      if (blr.status === 0 && blr.stdout.trim()) {
        const [baseBehindRaw] = blr.stdout.trim().split(/\s+/);
        baseBehindCount = Number.parseInt(baseBehindRaw, 10) || 0;
      }
    }
  } catch {
    // ignore
  }

  const remoteHost = detectGitRemoteHost(remoteUrl, branch);

  return {
    isRepo,
    ...identity,
    branch,
    defaultBranch,
    localBranches,
    localOnlyBranches,
    branchMeta,
    dirtyCount,
    aheadCount,
    behindCount,
    baseBehindCount,
    headCommit,
    remoteUrl,
    remoteHostType: remoteHost.hostType,
    remoteWebUrl: remoteHost.webBaseUrl,
    remotePrUrl: remoteHost.prCreateUrl,
    upstreamUrl,
    isFork: Boolean(upstreamUrl),
    ghInstalled: gh.installed,
    ghAuthenticated: gh.authenticated,
    ghLogin: gh.login,
    ghAccounts: gh.accounts || [],
    changedFiles,
  };
}

/**
 * Initializes Git version history (`git init`), configures optional author identity,
 * creates a safe starter `.gitignore` if absent, and saves an initial checkpoint when possible.
 */
export function initGitRepository(
  workspaceDir,
  { userName = '', userEmail = '', createGitignore = true, initialBranch = 'main' } = {},
) {
  const safeBranch = normalizeBranchName(initialBranch, 'main').replace(/\//g, '-') || 'main';
  const before = readGitSnapshot(workspaceDir, safeBranch);

  if (!before.isRepo) {
    let initRes = runGit(workspaceDir, ['init', '-b', safeBranch]);
    if (initRes.status !== 0) {
      initRes = runGit(workspaceDir, ['init']);
      if (initRes.status !== 0) {
        return {
          ok: false,
          error: initRes.stderr || 'Failed to initialize Git repository (`git init`).',
        };
      }
      runGit(workspaceDir, ['symbolic-ref', 'HEAD', `refs/heads/${safeBranch}`]);
    }
  }

  const cleanName = String(userName || '').trim();
  let cleanEmail = String(userEmail || '').trim();
  if (!cleanEmail) {
    const existingEmail = runGit(workspaceDir, ['config', 'user.email'], 2000).stdout.trim();
    if (!existingEmail) {
      const noreply = resolveGithubNoreplyIdentity('');
      if (noreply?.email) {
        cleanEmail = noreply.email;
      }
    }
  }
  if (cleanName) {
    runGit(workspaceDir, ['config', '--local', 'user.name', cleanName]);
  }
  if (cleanEmail) {
    runGit(workspaceDir, ['config', '--local', 'user.email', cleanEmail]);
  }

  const gitignorePath = path.join(workspaceDir, '.gitignore');
  let createdGitignore = false;
  if (createGitignore !== false && !fs.existsSync(gitignorePath)) {
    try {
      fs.writeFileSync(gitignorePath, STARTER_GITIGNORE, 'utf8');
      createdGitignore = true;
    } catch {
      // ignore
    }
  }

  const afterInit = readGitSnapshot(workspaceDir, safeBranch);
  if (afterInit.hasGitIdentity && afterInit.dirtyCount > 0 && !afterInit.headCommit) {
    const scan = scanWorkspaceSecrets(workspaceDir);
    if (scan.ok) {
      const stageRes = stageWorkspaceChangesSync(workspaceDir);
      if (!stageRes.ok) {
        return { ok: false, error: stageRes.stderr || 'Failed to stage changes.' };
      }
      runGit(workspaceDir, ['commit', '-m', '[checkpoint] Initialize project history']);
    }
  }

  return {
    ok: true,
    createdGitignore,
    message: before.isRepo
      ? 'Updated Git configuration.'
      : `Initialized Git repository on branch "${safeBranch}"${
          createdGitignore ? ' with starter .gitignore' : ''
        }.`,
  };
}

/**
 * Creates a new feature branch or switches between existing branches safely without losing edits.
 */
export function manageBranch(
  workspaceDir,
  { action = 'create', branchName = '' } = {},
) {
  const snap = readGitSnapshot(workspaceDir);
  if (!snap.isRepo) {
    return {
      ok: false,
      error: 'Initialize Git version history first before creating or switching branches.',
    };
  }

  if (action === 'switch') {
    const target = String(branchName || '').trim();
    if (!target) {
      return { ok: false, error: 'Select a branch name to switch to.' };
    }
    if (target === snap.branch) {
      return { ok: true, branch: target, message: `Already on branch "${target}".` };
    }
    const sw = runGit(workspaceDir, ['checkout', target]);
    if (sw.status !== 0) {
      return {
        ok: false,
        error:
          'Uncommitted changes in your workspace would be overwritten by switching branches. Save a Checkpoint first, then switch.',
      };
    }
    return { ok: true, branch: target, message: `Switched to branch "${target}".` };
  }

  // Create & switch to a safe branch (carries uncommitted changes along cleanly)
  const cleanBranch = normalizeBranchName(branchName, 'feat');
  if (snap.localBranches.includes(cleanBranch)) {
    const sw = runGit(workspaceDir, ['checkout', cleanBranch]);
    if (sw.status !== 0) {
      return {
        ok: false,
        error: sw.stderr || `Could not switch to existing branch "${cleanBranch}".`,
      };
    }
    return {
      ok: true,
      branch: cleanBranch,
      message: `Switched to existing branch "${cleanBranch}".`,
    };
  }

  // Fetch latest remote default branch before branching off so new branches never start stale
  if (snap.remoteUrl) {
    runGit(workspaceDir, ['fetch', '--prune', 'origin'], 8000);
  }
  const baseRef = `origin/${snap.defaultBranch}`;
  const hasRemoteBase =
    Boolean(snap.remoteUrl) &&
    snap.branch === snap.defaultBranch &&
    snap.dirtyCount === 0 &&
    runGit(workspaceDir, ['rev-parse', '--verify', baseRef], 2500).status === 0;

  const createArgs = hasRemoteBase
    ? ['checkout', '-b', cleanBranch, baseRef]
    : ['checkout', '-b', cleanBranch];
  const createRes = runGit(workspaceDir, createArgs);
  if (createRes.status !== 0) {
    return {
      ok: false,
      error: createRes.stderr || `Failed to create branch "${cleanBranch}".`,
    };
  }

  return {
    ok: true,
    branch: cleanBranch,
    message: hasRemoteBase
      ? `Created and switched to safe branch "${cleanBranch}" off latest ${baseRef}.`
      : `Created and switched to safe branch "${cleanBranch}".`,
  };
}

const KNOWN_LOCKFILES = ['bun.lock', 'bun.lockb', 'pnpm-lock.yaml', 'yarn.lock', 'package-lock.json'];

/**
 * Detects untracked secondary lockfiles when the repository already tracks a primary lockfile
 * (e.g. repo tracks `bun.lock` and a collaborator's fallback tool created `package-lock.json`).
 * @param {string} workspaceDir
 * @returns {string[]}
 */
export function detectUntrackedSecondaryLockfiles(workspaceDir) {
  try {
    const trackedRes = runGit(workspaceDir, ['ls-files', '--', ...KNOWN_LOCKFILES], 3000);
    if (trackedRes.status !== 0) return [];
    const tracked = new Set(
      trackedRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
    );
    if (tracked.size === 0) return [];
    const untracked = [];
    for (const lf of KNOWN_LOCKFILES) {
      if (!tracked.has(lf) && fs.existsSync(path.join(workspaceDir, lf))) {
        untracked.push(lf);
      }
    }
    return untracked;
  } catch {
    return [];
  }
}

const PROTECTED_ENV_CANDIDATES = [
  '.env',
  '.env.local',
  '.env.development',
  '.env.development.local',
  '.env.production',
  '.env.production.local',
];

const SAFE_ENV_TEMPLATES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.defaults',
]);

/**
 * Builds a safe `git add -A` argument list and protected-file unstage list.
 * Only passes `:(exclude)<file>` for candidates that are NOT already ignored by `.gitignore`
 * (Git's `builtin/add.c` exits 1 if any explicit pathspec—even `:(exclude)`—matches a gitignored file).
 *
 * @param {string} workspaceDir
 */
export function buildSafeStagePlan(workspaceDir) {
  const secondaryLockfiles = detectUntrackedSecondaryLockfiles(workspaceDir);
  const candidateSet = new Set([...PROTECTED_ENV_CANDIDATES, ...secondaryLockfiles]);

  try {
    for (const entry of fs.readdirSync(workspaceDir)) {
      if ((entry === '.env' || entry.startsWith('.env.')) && !SAFE_ENV_TEMPLATES.has(entry)) {
        candidateSet.add(entry);
      }
    }
  } catch {
    // Ignore unreadable workspace root; fixed candidates still apply.
  }

  const excludePathspecs = [];
  const existingProtectedFiles = [];

  for (const relFile of candidateSet) {
    const absPath = path.join(workspaceDir, relFile);
    const existsOnDisk = fs.existsSync(absPath);
    if (existsOnDisk) {
      existingProtectedFiles.push(relFile);
    }
    // Check whether Git already ignores this path; passing `:(exclude)` for an ignored file
    // causes `git add` to fail with "The following paths are ignored by one of your .gitignore files".
    const checkIgnore = runGit(workspaceDir, ['check-ignore', '-q', '--', relFile], 2000);
    if (checkIgnore.status !== 0 && existsOnDisk) {
      excludePathspecs.push(`:(exclude)${relFile}`);
    }
  }

  const addArgs = ['add', '-A', '--', '.', ...excludePathspecs];
  return {
    addArgs,
    secondaryLockfiles,
    existingProtectedFiles,
  };
}

/**
 * Belt-and-suspenders guard: unstages any protected `.env*` or untracked secondary lockfiles
 * after `git add`, even if previously tracked or unignored.
 *
 * @param {string} workspaceDir
 * @param {string[]} existingProtectedFiles
 */
function unstageProtectedFiles(workspaceDir, existingProtectedFiles) {
  if (!existingProtectedFiles || existingProtectedFiles.length === 0) return;
  const hasHead = runGit(workspaceDir, ['rev-parse', '--verify', 'HEAD'], 2000).status === 0;
  if (hasHead) {
    runGit(workspaceDir, ['reset', '-q', 'HEAD', '--', ...existingProtectedFiles], 5000);
  } else {
    runGit(
      workspaceDir,
      ['rm', '--cached', '-q', '--ignore-unmatch', '--', ...existingProtectedFiles],
      5000,
    );
  }
}

/**
 * Returns `true` when the Git index has at least one staged change ready to commit
 * (`git diff --cached --quiet` exits `1` when staged changes exist and `0` when empty).
 * @param {string} workspaceDir
 * @returns {boolean}
 */
export function hasStagedChanges(workspaceDir) {
  const res = runGit(workspaceDir, ['diff', '--cached', '--quiet'], 3000);
  return res.status !== 0;
}

/**
 * Formats a concise, secret-redacted Git error message from both `stderr` and `stdout`
 * (e.g. `git commit` writes "nothing to commit" to `stdout`, not `stderr`).
 *
 * @param {{ stderr?: string, stdout?: string } | null | undefined} res
 * @param {string} fallback
 * @returns {string}
 */
export function formatSanitizedGitError(res, fallback = 'Git command failed.') {
  const raw = String(res?.stderr || '').trim() || String(res?.stdout || '').trim();
  if (!raw) return fallback;
  const redacted = stripUrlCredentials(raw)
    .replace(/\b(https?:\/\/)([^@\s/]+)@/gi, '$1')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{8,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, '[REDACTED_TOKEN]')
    .replace(/\bsk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]')
    .replace(/\bAIzaSy[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, 'Bearer [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!redacted) return fallback;
  return redacted.length > 280 ? `${redacted.slice(0, 277)}...` : redacted;
}

/**
 * Synchronous safe staging helper for `saveCheckpoint` and `createPullRequest`.
 *
 * @param {string} workspaceDir
 */
export function stageWorkspaceChangesSync(workspaceDir) {
  const plan = buildSafeStagePlan(workspaceDir);
  const addRes = runGit(workspaceDir, plan.addArgs, 15000);
  if (addRes.status !== 0) {
    return {
      ok: false,
      status: addRes.status,
      stdout: addRes.stdout,
      stderr: addRes.stderr,
      secondaryLockfiles: plan.secondaryLockfiles,
      addArgs: plan.addArgs,
    };
  }
  unstageProtectedFiles(workspaceDir, plan.existingProtectedFiles);
  return {
    ok: true,
    status: 0,
    stdout: addRes.stdout,
    stderr: addRes.stderr,
    secondaryLockfiles: plan.secondaryLockfiles,
    addArgs: plan.addArgs,
  };
}

/**
 * Asynchronous safe staging helper for `executeGitSync`.
 *
 * @param {string} workspaceDir
 * @param {{ log?: (chunk: string) => void, signal?: AbortSignal | null, onChild?: ((child: any) => void) | null }} [opts]
 */
export async function stageWorkspaceChangesAsync(
  workspaceDir,
  { log = () => {}, signal = null, onChild = null } = {},
) {
  const plan = buildSafeStagePlan(workspaceDir);
  if (plan.secondaryLockfiles.length > 0) {
    log(
      `Skipping untracked secondary lockfile(s) (${plan.secondaryLockfiles.join(', ')}) because this repo already tracks a primary lockfile.\n`,
    );
  }
  log(`$ git ${plan.addArgs.join(' ')}\n`);
  const addRes = await runProcessAsync('git', plan.addArgs, {
    cwd: workspaceDir,
    timeoutMs: 15000,
    log,
    signal,
    onChild,
  });
  if (addRes.status !== 0) {
    return {
      ok: false,
      status: addRes.status || 1,
      cancelled: Boolean(addRes.cancelled),
      stdout: addRes.stdout,
      stderr: addRes.stderr,
      secondaryLockfiles: plan.secondaryLockfiles,
      addArgs: plan.addArgs,
    };
  }
  unstageProtectedFiles(workspaceDir, plan.existingProtectedFiles);
  return {
    ok: true,
    status: 0,
    cancelled: false,
    stdout: addRes.stdout,
    stderr: addRes.stderr,
    secondaryLockfiles: plan.secondaryLockfiles,
    addArgs: plan.addArgs,
  };
}

/**
 * Detects GitHub's `GH007` private-email push rejection in `git push` or `gh repo create --push` output.
 * @param {string} output
 * @returns {boolean}
 */
export function detectGh007PrivateEmailError(output) {
  return /\bGH007\b|publish a private email address|email privacy restrictions/i.test(
    String(output || ''),
  );
}

/**
 * Parses `gh api user` JSON into a GitHub noreply author identity (`<id>+<login>@users.noreply.github.com`).
 * @param {string | Record<string, any>} raw
 * @returns {{ login: string, id: number | null, name: string, email: string } | null}
 */
export function formatGithubNoreplyIdentity(raw) {
  try {
    const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!data || typeof data !== 'object') return null;
    const login = String(data.login || '').trim();
    if (!login || !/^[A-Za-z0-9-]+$/.test(login)) return null;
    const numericId = Number(data.id);
    const id = Number.isInteger(numericId) && numericId > 0 ? numericId : null;
    const name = String(data.name || login).trim() || login;
    const email = id
      ? `${id}+${login}@users.noreply.github.com`
      : `${login}@users.noreply.github.com`;
    return { login, id, name, email };
  } catch {
    return null;
  }
}

/**
 * Resolves the active or workspace-pinned GitHub account's noreply email via `gh api user`
 * without mutating global `gh auth` state.
 *
 * @param {string} [githubAccount]
 * @param {{ ghBin?: string, env?: Record<string, string | undefined> }} [opts]
 */
export function resolveGithubNoreplyIdentity(githubAccount = '', { ghBin = resolveGhBin(), env } = {}) {
  try {
    const childEnv = env || buildChildEnv(resolveGhAccountEnv(githubAccount));
    const res = spawnSync(ghBin, ['api', 'user', '--jq', '{id,login,name}'], {
      encoding: 'utf8',
      timeout: 6000,
      env: childEnv,
      windowsHide: true,
    });
    if (res.status !== 0 || !res.stdout) return null;
    return formatGithubNoreplyIdentity(res.stdout.trim());
  } catch {
    return null;
  }
}

/**
 * Sets repo-local `user.email` (and `user.name` if unset) to the given GitHub noreply identity.
 * Never mutates global `~/.gitconfig`.
 *
 * @param {string} workspaceDir
 * @param {{ login: string, name: string, email: string }} identity
 */
export function applyRepoLocalGithubAuthor(workspaceDir, identity) {
  if (!identity?.email) return { ok: false, email: '' };
  const setEmail = runGit(workspaceDir, ['config', '--local', 'user.email', identity.email], 3000);
  if (setEmail.status !== 0) {
    return { ok: false, email: '' };
  }
  const existingName = runGit(workspaceDir, ['config', 'user.name'], 2000).stdout.trim();
  if (!existingName && identity.name) {
    runGit(workspaceDir, ['config', '--local', 'user.name', identity.name], 3000);
  }
  return { ok: true, email: identity.email };
}

/**
 * Syncs repo-local `user.email` to the pinned workspace GitHub account's noreply address
 * so commits match the workspace's GitHub identity without touching global `git config`.
 *
 * @param {string} workspaceDir
 * @param {string} githubAccount
 * @param {{ ghBin?: string }} [opts]
 */
export function syncWorkspaceGithubNoreplyEmail(workspaceDir, githubAccount = '', opts = {}) {
  const cleanAcct = String(githubAccount || '').trim();
  if (!cleanAcct) return { ok: false, email: '' };
  const snap = readGitSnapshot(workspaceDir);
  if (!snap.isRepo) return { ok: false, email: '' };
  const identity = resolveGithubNoreplyIdentity(cleanAcct, opts);
  if (!identity) return { ok: false, email: '' };
  return applyRepoLocalGithubAuthor(workspaceDir, identity);
}

/**
 * Rewrites ONLY unpushed local commits in `workspaceDir` to use the repo-local GitHub noreply
 * author email (never rewriting pushed history). Safely aborts rebase on any error.
 *
 * @param {string} workspaceDir
 * @param {{ login: string, name: string, email: string }} identity
 * @param {{ log?: (chunk: string) => void }} [opts]
 */
export function rewriteUnpushedCommitAuthors(workspaceDir, identity, { log = () => {} } = {}) {
  const applied = applyRepoLocalGithubAuthor(workspaceDir, identity);
  if (!applied.ok) {
    return { ok: false, rewrittenCount: 0, email: '', error: 'Failed to set repo-local user.email.' };
  }

  let baseRef = '';
  if (runGit(workspaceDir, ['rev-parse', '--verify', '@{u}'], 2500).status === 0) {
    baseRef = '@{u}';
  } else {
    for (const candidate of ['origin/main', 'origin/master']) {
      if (runGit(workspaceDir, ['rev-parse', '--verify', candidate], 2500).status === 0) {
        baseRef = candidate;
        break;
      }
    }
  }

  const countRange = baseRef ? `${baseRef}..HEAD` : 'HEAD';
  const countRes = runGit(workspaceDir, ['rev-list', '--count', countRange], 3000);
  const aheadCount = Number.parseInt(String(countRes.stdout || '0').trim(), 10) || 0;

  if (aheadCount <= 0) {
    return { ok: true, rewrittenCount: 0, email: identity.email };
  }

  if (aheadCount === 1) {
    log(`Updating repo-local author to ${identity.email} and amending unpushed commit...\n`);
    const amend = runGit(workspaceDir, ['commit', '--amend', '--reset-author', '--no-edit'], 15000);
    if (amend.status !== 0) {
      return {
        ok: false,
        rewrittenCount: 0,
        email: identity.email,
        error: amend.stderr || 'Failed to amend unpushed commit author.',
      };
    }
    return { ok: true, rewrittenCount: 1, email: identity.email };
  }

  if (baseRef && aheadCount <= 50) {
    log(`Updating repo-local author to ${identity.email} across ${aheadCount} unpushed commit(s)...\n`);
    const reb = runGit(
      workspaceDir,
      [
        'rebase',
        '--onto',
        baseRef,
        baseRef,
        '--exec',
        'git commit --amend --reset-author --no-edit',
      ],
      30000,
    );
    if (reb.status !== 0) {
      runGit(workspaceDir, ['rebase', '--abort'], 5000);
      return {
        ok: false,
        rewrittenCount: 0,
        email: identity.email,
        error:
          reb.stderr ||
          `Set repo-local user.email to ${identity.email}, but rewriting ${aheadCount} unpushed commits failed cleanly.`,
      };
    }
    return { ok: true, rewrittenCount: aheadCount, email: identity.email };
  }

  return {
    ok: false,
    rewrittenCount: 0,
    email: identity.email,
    manualRequired: true,
    error: `Set repo-local user.email to ${identity.email}. Rewriting ${aheadCount} local commits without an upstream tracking ref requires manual rebase.`,
  };
}

/**
 * Recovers automatically from GitHub's `GH007` private-email rejection by resolving the account's
 * noreply email, rewriting unpushed commit author(s), and retrying `git push`.
 */
export function sanitizePushEnvMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || v === undefined || v === null) continue;
    out[key] = String(v);
  }
  return out;
}

async function recoverFromGh007AndRetryPush(
  workspaceDir,
  {
    branch,
    githubAccount = '',
    pushEnv = null,
    forceWithLease = false,
    log = () => {},
    signal = null,
    onChild = null,
    ghBin = resolveGhBin(),
  },
) {
  log('\nDetected GitHub GH007 private email block — resolving GitHub noreply email automatically...\n');
  const identity = resolveGithubNoreplyIdentity(githubAccount, { ghBin });
  if (!identity) {
    return {
      ok: false,
      error:
        'GitHub blocked the push (GH007: private email). Set a GitHub noreply email (`<id>+<user>@users.noreply.github.com`) via `git config --local user.email` and amend your commit.',
    };
  }
  const rewrite = rewriteUnpushedCommitAuthors(workspaceDir, identity, { log });
  if (!rewrite.ok) {
    return { ok: false, error: rewrite.error || 'Failed to update unpushed commit author.' };
  }
  const ghEnv = buildChildEnv({
    ...resolveGhAccountEnv(githubAccount),
    ...sanitizePushEnvMap(pushEnv),
  });
  const retryArgs = forceWithLease
    ? ['push', '--force-with-lease', '-u', 'origin', branch]
    : ['push', '-u', 'origin', branch];
  log(`$ git ${retryArgs.join(' ')}\n`);
  const retryPush = await runProcessAsync('git', retryArgs, {
    cwd: workspaceDir,
    env: ghEnv,
    timeoutMs: 45000,
    log,
    signal,
    onChild,
  });
  if (retryPush.status !== 0) {
    return {
      ok: false,
      exitCode: retryPush.status || 1,
      cancelled: retryPush.cancelled,
      error: formatSanitizedGitError(retryPush, 'Retry push failed after GH007 recovery.'),
    };
  }
  return { ok: true, exitCode: 0, email: identity.email, rewrittenCount: rewrite.rewrittenCount };
}

/**
 * Non-blocking `git fetch --prune` for `origin` (and `upstream` if fork) with optional
 * auto-fast-forward on a clean default branch (`dirtyCount === 0 && aheadCount === 0 && behindCount > 0`).
 */
export async function fetchGitRemotesAsync(
  workspaceDir,
  { baseBranch = 'main', githubAccount = '', autoFastForward = false } = {},
) {
  const before = readGitSnapshot(workspaceDir, baseBranch);
  if (!before.isRepo || !before.remoteUrl) {
    return { ok: true, fetched: false, fastForwardedCommits: 0, message: '' };
  }
  const ghEnv = buildChildEnv(resolveGhAccountEnv(githubAccount));
  const originFetch = await runProcessAsync('git', ['fetch', '--prune', 'origin'], {
    cwd: workspaceDir,
    env: ghEnv,
    timeoutMs: 25000,
  });
  if (before.isFork) {
    await runProcessAsync('git', ['fetch', '--prune', 'upstream'], {
      cwd: workspaceDir,
      env: ghEnv,
      timeoutMs: 25000,
    });
  }
  if (originFetch.status !== 0) {
    return {
      ok: false,
      fetched: false,
      fastForwardedCommits: 0,
      error: originFetch.stderr || 'git fetch failed.',
    };
  }

  let fastForwardedCommits = 0;
  let message = '';
  if (autoFastForward) {
    const afterFetch = readGitSnapshot(workspaceDir, baseBranch);
    if (
      afterFetch.branch === afterFetch.defaultBranch &&
      afterFetch.dirtyCount === 0 &&
      afterFetch.aheadCount === 0 &&
      afterFetch.behindCount > 0
    ) {
      const ff = await runProcessAsync(
        'git',
        ['merge', '--ff-only', `origin/${afterFetch.defaultBranch}`],
        { cwd: workspaceDir, env: ghEnv, timeoutMs: 15000 },
      );
      if (ff.status === 0) {
        fastForwardedCommits = afterFetch.behindCount;
        message = `Synced ${fastForwardedCommits} new commit${fastForwardedCommits === 1 ? '' : 's'} from GitHub.`;
      }
    }
  }

  return { ok: true, fetched: true, fastForwardedCommits, message };
}

/**
 * Ensures `.env` and `.env.*` (preserving `!.env.example`) are ignored in `<workspace>/.gitignore`.
 */
export function ensureEnvGitignored(workspaceDir) {
  const gitignorePath = path.join(workspaceDir, '.gitignore');
  let content = '';
  try {
    if (fs.existsSync(gitignorePath)) {
      content = fs.readFileSync(gitignorePath, 'utf8');
    }
  } catch {
    content = '';
  }
  const lines = content.split(/\r?\n/).map((l) => l.trim());
  const toAdd = [];
  if (!lines.includes('.env')) toAdd.push('.env');
  if (!lines.includes('.env.*')) toAdd.push('.env.*');
  if (!lines.includes('!.env.example')) toAdd.push('!.env.example');
  if (toAdd.length === 0) {
    return { ok: true, updated: false, message: '.gitignore already ignores .env files.' };
  }
  const prefix = content && !content.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(
    gitignorePath,
    `${prefix}\n# Environment secrets (added by PipeGravity)\n${toAdd.join('\n')}\n`,
    'utf8',
  );
  return { ok: true, updated: true, message: 'Added .env protection rules to .gitignore.' };
}

/**
 * Lists recent commits/checkpoints with author, timestamp, and changed files.
 */
export function listCheckpoints(workspaceDir, limit = 15) {
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 15));
  const res = runGit(
    workspaceDir,
    [
      'log',
      `-n`,
      String(safeLimit),
      '--pretty=format:__PG_COMMIT__%H%x09%h%x09%an%x09%ar%x09%aI%x09%s',
      '--name-only',
    ],
    6000,
  );

  if (res.status !== 0 || !res.stdout) return [];

  const checkpoints = [];
  let current = null;

  for (const rawLine of res.stdout.split(/\r?\n/)) {
    if (rawLine.startsWith('__PG_COMMIT__')) {
      if (current) checkpoints.push(current);
      const payload = rawLine.slice('__PG_COMMIT__'.length);
      const [hash, shortHash, author, relativeTime, isoTime, ...subjectParts] =
        payload.split('\t');
      current = {
        hash,
        shortHash,
        author: author || 'Unknown',
        relativeTime: relativeTime || '',
        isoTime: isoTime || '',
        subject: subjectParts.join('\t') || '(no message)',
        changedFilesCount: 0,
        files: [],
      };
    } else if (current && rawLine.trim().length > 0) {
      current.files.push(rawLine.trim());
      current.changedFilesCount = current.files.length;
    }
  }
  if (current) checkpoints.push(current);

  return checkpoints;
}

/**
 * Creates a clean Git checkpoint commit after running the secret scanner.
 */
export function saveCheckpoint(workspaceDir, message = '') {
  const scan = scanWorkspaceSecrets(workspaceDir);
  if (!scan.ok) {
    const detail = scan.violations
      .slice(0, 5)
      .map((v) => `${v.file}${v.line ? `:${v.line}` : ''} (${v.rule})`)
      .join('; ');
    return {
      ok: false,
      error: `Blocked by PipeGravity Secret Scanner: ${detail}`,
      violations: scan.violations,
    };
  }

  const snap = readGitSnapshot(workspaceDir);
  if (!snap.isRepo) {
    return {
      ok: false,
      error: 'This folder does not have Git initialized yet. Click "Start Version History" first.',
    };
  }
  if (!snap.hasGitIdentity) {
    return {
      ok: false,
      error:
        'Git author name/email is not configured yet. Set your Name & Email in the Git setup card above.',
    };
  }
  if (snap.dirtyCount === 0) {
    return { ok: false, error: 'Working tree is already clean — nothing to checkpoint.' };
  }

  const add = stageWorkspaceChangesSync(workspaceDir);
  if (!add.ok) {
    return { ok: false, error: formatSanitizedGitError(add, 'git add failed.') };
  }
  if (!hasStagedChanges(workspaceDir)) {
    return {
      ok: false,
      error: 'Working tree has no stageable changes after excluding protected files.',
    };
  }

  const cleanMsg =
    String(message || '').trim() ||
    `Checkpoint ${new Date().toISOString().replace('T', ' ').slice(0, 19)}`;
  const commitMsg = cleanMsg.startsWith('[checkpoint]')
    ? cleanMsg
    : `[checkpoint] ${cleanMsg}`;

  const commit = runGit(workspaceDir, ['commit', '-m', commitMsg]);
  if (commit.status !== 0) {
    return { ok: false, error: formatSanitizedGitError(commit, 'git commit failed.') };
  }

  const head = runGit(workspaceDir, ['rev-parse', '--short', 'HEAD']);
  return {
    ok: true,
    shortHash: head.stdout.trim(),
    message: commitMsg,
  };
}

/**
 * Restores or reverts a commit checkpoint safely (requires `confirmed === true`).
 */
export function restoreCheckpoint(
  workspaceDir,
  commitHash,
  { mode = 'restore', confirmed = false } = {},
) {
  if (confirmed !== true) {
    return {
      ok: false,
      error: 'Restoring or reverting a checkpoint requires explicit confirmation.',
    };
  }
  const cleanHash = String(commitHash || '').trim();
  if (!/^[0-9a-f]{6,40}$/i.test(cleanHash)) {
    return { ok: false, error: 'Invalid commit hash.' };
  }

  if (mode === 'revert') {
    const rev = runGit(workspaceDir, ['revert', '--no-edit', cleanHash]);
    if (rev.status !== 0) {
      runGit(workspaceDir, ['revert', '--abort']);
      return {
        ok: false,
        error: rev.stderr || rev.stdout || 'git revert encountered a conflict and was aborted.',
      };
    }
    return { ok: true, mode: 'revert', message: `Reverted commit ${cleanHash.slice(0, 7)}.` };
  }

  // Safe non-destructive exact snapshot restore:
  // 1. Auto-stash any dirty/untracked changes first.
  // 2. Reset both index and working tree to `<cleanHash>`'s exact tree (removing files added AFTER `<cleanHash>`).
  const status = runGit(workspaceDir, ['status', '--porcelain']);
  if (status.status === 0 && status.stdout.trim()) {
    runGit(workspaceDir, [
      'stash',
      'push',
      '-u',
      '-m',
      `pipegravity-auto-stash-before-${cleanHash.slice(0, 7)}`,
    ]);
  }

  const resetTree = runGit(workspaceDir, ['read-tree', '--reset', '-u', cleanHash]);
  if (resetTree.status !== 0) {
    return {
      ok: false,
      error: resetTree.stderr || 'Failed to restore exact tree from checkpoint.',
    };
  }

  const commit = runGit(workspaceDir, [
    'commit',
    '--allow-empty',
    '-m',
    `[checkpoint] Restore snapshot ${cleanHash.slice(0, 7)}`,
  ]);
  if (commit.status !== 0) {
    return {
      ok: false,
      error: commit.stderr || commit.stdout || 'Failed to commit restored snapshot.',
    };
  }

  return {
    ok: true,
    mode: 'restore',
    message: `Restored working tree to checkpoint ${cleanHash.slice(0, 7)}.`,
  };
}

/**
 * Executes PipeGravity's secret-scanned GitHub Sync flow asynchronously (non-blocking)
 * so the MCP server and local preview proxy stay responsive and `app_cancel_run` works.
 *
 * @param {string} workspaceDir
 * @param {string} [rawCommitMessage]
 * @param {(chunk: string) => void} [log]
 * @param {{ signal?: AbortSignal | null, onChild?: ((child: any) => void) | null, githubAccount?: string, ghBin?: string }} [opts]
 */
export async function executeGitSync(
  workspaceDir,
  rawCommitMessage = '',
  log = () => {},
  { signal = null, onChild = null, githubAccount = '', pushEnv = null, applyPushEnv = false, ghBin = resolveGhBin() } = {},
) {
  log('Running PipeGravity pre-stage secret scanner...\n');
  const scan = scanWorkspaceSecrets(workspaceDir);
  if (!scan.ok) {
    log(`\n[SECRET SCANNER BLOCKED SYNC] Found ${scan.violations.length} violation(s):\n`);
    for (const v of scan.violations) {
      log(`  - ${v.file}${v.line ? `:${v.line}` : ''} [${v.rule}]: ${v.reason}\n`);
    }
    return {
      ok: false,
      exitCode: 2,
      violations: scan.violations,
    };
  }
  log(`Secret scan passed (${scan.scannedCount} modified/untracked file(s) inspected).\n`);

  const snap = readGitSnapshot(workspaceDir);
  if (!snap.isRepo) {
    log('Error: Active workspace is not a Git repository yet. Click "Start Version History" first.\n');
    return { ok: false, exitCode: 1 };
  }

  if (snap.dirtyCount > 0) {
    if (!snap.hasGitIdentity) {
      log('Error: Git user.name / user.email is not set yet. Configure your author identity first.\n');
      return { ok: false, exitCode: 1 };
    }
    const commitMsg =
      String(rawCommitMessage || '').trim() ||
      `chore: sync ${snap.branch} via PipeGravity`;
    const addRes = await stageWorkspaceChangesAsync(workspaceDir, {
      log,
      signal,
      onChild,
    });
    if (!addRes.ok) {
      return {
        ok: false,
        exitCode: addRes.status || 1,
        cancelled: addRes.cancelled,
        error: formatSanitizedGitError(addRes, 'Failed to stage changes.'),
      };
    }

    if (hasStagedChanges(workspaceDir)) {
      log(`$ git commit -m "${commitMsg}"\n`);
      const commitRes = await runProcessAsync('git', ['commit', '-m', commitMsg], {
        cwd: workspaceDir,
        timeoutMs: 15000,
        log,
        signal,
        onChild,
      });
      if (commitRes.status !== 0) {
        return {
          ok: false,
          exitCode: commitRes.status || 1,
          cancelled: commitRes.cancelled,
          error: formatSanitizedGitError(commitRes, 'Failed to commit changes.'),
        };
      }
    } else {
      log('No staged changes left after exclusions — skipping local commit.\n');
    }
  } else {
    log('Working tree clean — no new local commit needed.\n');
  }

  if (!snap.remoteUrl) {
    log('Note: No `origin` remote configured yet. Saved commit locally (use "Create GitHub Repo" or "Connect Git URL" to connect a remote).\n');
    return { ok: true, exitCode: 0 };
  }

  const ghEnv = buildChildEnv(resolveGhAccountEnv(githubAccount));
  const isFeatureBranch =
    snap.branch !== snap.defaultBranch && snap.branch !== 'main' && snap.branch !== 'master';
  let useForceWithLease = false;

  if (isFeatureBranch) {
    await runProcessAsync('git', ['fetch', '--prune', 'origin', snap.defaultBranch], {
      cwd: workspaceDir,
      env: ghEnv,
      timeoutMs: 20000,
      signal,
      onChild,
    });
  }
  log(`$ git fetch origin ${snap.branch}\n`);
  const fetchRes = await runProcessAsync('git', ['fetch', 'origin', snap.branch], {
    cwd: workspaceDir,
    env: ghEnv,
    timeoutMs: 30000,
    log,
    signal,
    onChild,
  });
  if (fetchRes.cancelled) {
    return { ok: false, exitCode: 130, cancelled: true };
  }
  if (fetchRes.status === 0) {
    // If a feature branch was already rebased onto a newer `origin/<defaultBranch>` than `origin/<branch>`,
    // do not rebase backwards onto stale pre-rebase commits on `origin/<branch>` — use `--force-with-lease`.
    const headHasMain =
      isFeatureBranch &&
      runGit(workspaceDir, ['merge-base', '--is-ancestor', `origin/${snap.defaultBranch}`, 'HEAD'], 2500)
        .status === 0;
    const remoteBranchHasMain =
      headHasMain &&
      runGit(
        workspaceDir,
        ['merge-base', '--is-ancestor', `origin/${snap.defaultBranch}`, `origin/${snap.branch}`],
        2500,
      ).status === 0;

    if (headHasMain && !remoteBranchHasMain) {
      useForceWithLease = true;
      log(
        `Branch "${snap.branch}" is already rebased onto latest origin/${snap.defaultBranch} — pushing with --force-with-lease.\n`,
      );
    } else {
      log(`$ git rebase origin/${snap.branch}\n`);
      const rebaseRes = await runProcessAsync('git', ['rebase', `origin/${snap.branch}`], {
        cwd: workspaceDir,
        env: ghEnv,
        timeoutMs: 30000,
        log,
        signal,
        onChild,
      });
      if (rebaseRes.status !== 0) {
        runGit(workspaceDir, ['rebase', '--abort']);
        log('Rebase conflict detected — aborted cleanly so your files stay safe.\n');
        return { ok: false, exitCode: rebaseRes.status || 1, cancelled: rebaseRes.cancelled };
      }
    }
  }

  const pushChildEnv = buildChildEnv({
    ...resolveGhAccountEnv(githubAccount),
    ...(applyPushEnv === true ? sanitizePushEnvMap(pushEnv) : {}),
  });
  const pushArgs = useForceWithLease
    ? ['push', '--force-with-lease', '-u', 'origin', snap.branch]
    : ['push', '-u', 'origin', snap.branch];
  log(`$ git ${pushArgs.join(' ')}\n`);
  const pushRes = await runProcessAsync('git', pushArgs, {
    cwd: workspaceDir,
    env: pushChildEnv,
    timeoutMs: 45000,
    log,
    signal,
    onChild,
  });
  if (pushRes.status !== 0) {
    if (
      !pushRes.cancelled &&
      detectGh007PrivateEmailError(`${pushRes.stderr || ''}\n${pushRes.stdout || ''}`)
    ) {
      const recovered = await recoverFromGh007AndRetryPush(workspaceDir, {
        branch: snap.branch,
        githubAccount,
        pushEnv: applyPushEnv === true ? pushEnv : null,
        forceWithLease: useForceWithLease,
        log,
        signal,
        onChild,
        ghBin,
      });
      if (recovered.ok) {
        return { ok: true, exitCode: 0, recoveredGh007Email: recovered.email };
      }
      return {
        ok: false,
        exitCode: recovered.exitCode || 1,
        cancelled: Boolean(recovered.cancelled),
        error: recovered.error,
      };
    }
    if (/403|denied|permission/i.test(String(pushRes.stderr || ''))) {
      log(
        '\nTip: You do not have direct push access to `origin`. Click "Fork to My GitHub" to push to your own fork and open a Pull Request!\n',
      );
    }
    return { ok: false, exitCode: pushRes.status || 1, cancelled: pushRes.cancelled };
  }

  return { ok: true, exitCode: 0 };
}

/**
 * Handles beginner-friendly GitHub collaboration actions:
 * - `publish_repo`: Creates a new Private/Public GitHub repo via `gh repo create` (secret-scanned)
 * - `fork_repo`: Forks a cloned repository to the user's GitHub (`origin` -> user's fork, `upstream` -> original)
 * - `sync_upstream`: Syncs the current branch with `upstream/<baseBranch>` (or `origin/<baseBranch>`)
 */
export async function githubCollabAction(
  workspaceDir,
  {
    action,
    repoName = '',
    visibility = 'private',
    baseBranch = 'main',
    githubAccount = '',
    pushEnv = null,
    applyPushEnv = false,
    requireConventionalTitle = false,
    log = null,
    signal = null,
    onChild = null,
  } = {},
) {
  const gh = checkGhStatus(true);
  const ghEnv = buildChildEnv(resolveGhAccountEnv(githubAccount));

  if (action === 'publish_repo') {
    const scan = scanWorkspaceSecrets(workspaceDir);
    if (!scan.ok) {
      return {
        ok: false,
        error: `Secret scanner blocked publishing: ${scan.violations
          .slice(0, 4)
          .map((v) => `${v.file} (${v.rule})`)
          .join(', ')}`,
        violations: scan.violations,
      };
    }

    if (!gh.installed || !gh.authenticated) {
      return {
        ok: false,
        error:
          'GitHub CLI (`gh`) is not signed in yet. Click "Ask Agent to Connect GitHub" or run `gh auth login`.',
      };
    }

    let snap = readGitSnapshot(workspaceDir, baseBranch);
    if (!snap.isRepo) {
      const initRes = initGitRepository(workspaceDir, { initialBranch: baseBranch || 'main' });
      if (!initRes.ok) return initRes;
      snap = readGitSnapshot(workspaceDir, baseBranch);
    }

    if (!snap.hasGitIdentity) {
      return {
        ok: false,
        error: 'Configure your Git Name & Email first before publishing to GitHub.',
      };
    }

    if (snap.dirtyCount > 0 || !snap.headCommit) {
      const stageRes = stageWorkspaceChangesSync(workspaceDir);
      if (!stageRes.ok) {
        return { ok: false, error: formatSanitizedGitError(stageRes, 'Failed to stage changes.') };
      }
      if (hasStagedChanges(workspaceDir)) {
        const commit = runGit(workspaceDir, ['commit', '-m', 'feat: initial commit']);
        if (commit.status !== 0 && !snap.headCommit) {
          return {
            ok: false,
            error: formatSanitizedGitError(
              commit,
              'Add at least one file before publishing to GitHub.',
            ),
          };
        }
      }
    }

    const safeRepoName =
      String(repoName || path.basename(workspaceDir) || 'my-app')
        .trim()
        .replace(/[^A-Za-z0-9._-]/g, '-') || 'my-app';
    const visFlag = visibility === 'public' ? '--public' : '--private';

    const createRes = await runProcessAsync(
      resolveGhBin(),
      ['repo', 'create', safeRepoName, visFlag, '--source=.', '--remote=origin', '--push'],
      {
        cwd: workspaceDir,
        env: ghEnv,
        timeoutMs: 45000,
        log,
        signal,
        onChild,
      },
    );

    if (createRes.status !== 0) {
      const combinedOut = `${createRes.stderr || ''}\n${createRes.stdout || ''}`;
      if (detectGh007PrivateEmailError(combinedOut)) {
        const afterCreate = readGitSnapshot(workspaceDir, baseBranch);
        if (afterCreate.remoteUrl) {
          const recovered = await recoverFromGh007AndRetryPush(workspaceDir, {
            branch: afterCreate.branch || baseBranch || 'main',
            githubAccount,
            log: log || (() => {}),
            signal,
            onChild,
          });
          if (recovered.ok) {
            const updated = readGitSnapshot(workspaceDir, baseBranch);
            return {
              ok: true,
              action: 'publish_repo',
              repoUrl: updated.remoteUrl.replace(/\.git$/, ''),
              message: `Published ${visibility} repository on GitHub (auto-switched author to ${recovered.email})!`,
            };
          }
          return { ok: false, error: recovered.error || combinedOut };
        }
      }
      return {
        ok: false,
        error: createRes.stderr || createRes.stdout || 'Failed to create GitHub repository.',
      };
    }

    const updated = readGitSnapshot(workspaceDir, baseBranch);
    return {
      ok: true,
      action: 'publish_repo',
      repoUrl: updated.remoteUrl.replace(/\.git$/, ''),
      message: `Published ${visibility} repository on GitHub and connected origin!`,
    };
  }

  if (action === 'fork_repo') {
    if (!gh.installed || !gh.authenticated) {
      return {
        ok: false,
        error:
          'GitHub CLI (`gh`) is not signed in yet. Click "Ask Agent to Connect GitHub" or run `gh auth login`.',
      };
    }
    const snap = readGitSnapshot(workspaceDir, baseBranch);
    if (!snap.isRepo || !snap.remoteUrl) {
      return {
        ok: false,
        error: 'This workspace does not have an existing GitHub `origin` remote to fork.',
      };
    }

    const forkRes = await runProcessAsync(resolveGhBin(), ['repo', 'fork', '--remote=true'], {
      cwd: workspaceDir,
      env: ghEnv,
      timeoutMs: 45000,
      log,
      signal,
      onChild,
    });

    if (forkRes.status !== 0) {
      return {
        ok: false,
        error: forkRes.stderr || forkRes.stdout || 'gh repo fork failed.',
      };
    }

    const updated = readGitSnapshot(workspaceDir, baseBranch);
    return {
      ok: true,
      action: 'fork_repo',
      repoUrl: updated.remoteUrl.replace(/\.git$/, ''),
      upstreamUrl: updated.upstreamUrl,
      message: 'Forked repository to your GitHub (`origin`) and linked original as `upstream`!',
    };
  }

  if (action === 'rebase_latest') {
    const snap = readGitSnapshot(workspaceDir, baseBranch);
    if (!snap.isRepo) {
      return { ok: false, error: 'Workspace is not a Git repository.' };
    }
    if (!snap.remoteUrl && !snap.upstreamUrl) {
      return { ok: false, error: 'No Git remote configured to rebase from.' };
    }

    await fetchGitRemotesAsync(workspaceDir, { baseBranch, githubAccount, autoFastForward: false });
    const fresh = readGitSnapshot(workspaceDir, baseBranch);
    const targetBase = String(baseBranch || fresh.defaultBranch || 'main').trim();
    const baseRemote = fresh.upstreamUrl ? 'upstream' : 'origin';
    const onDefault = fresh.branch === targetBase;
    const hasBranchRemote =
      runGit(workspaceDir, ['rev-parse', '--verify', `origin/${fresh.branch}`], 2500).status === 0;

    // If a feature branch is already rebased onto latest `origin/<defaultBranch>` while `origin/<branch>`
    // still points to stale pre-rebase commits, sync `origin/<branch>` with `--force-with-lease`
    // instead of rebasing backwards onto stale commits.
    const headHasBase =
      !onDefault &&
      hasBranchRemote &&
      fresh.baseBehindCount === 0 &&
      runGit(
        workspaceDir,
        ['merge-base', '--is-ancestor', `${baseRemote}/${targetBase}`, 'HEAD'],
        2500,
      ).status === 0;
    const remoteBranchHasBase =
      headHasBase &&
      runGit(
        workspaceDir,
        ['merge-base', '--is-ancestor', `${baseRemote}/${targetBase}`, `origin/${fresh.branch}`],
        2500,
      ).status === 0;

    if (headHasBase && !remoteBranchHasBase && fresh.behindCount > 0) {
      const fwl = await runProcessAsync(
        'git',
        ['push', '--force-with-lease', 'origin', fresh.branch],
        { cwd: workspaceDir, env: ghEnv, timeoutMs: 30000, log, signal, onChild },
      );
      if (fwl.status === 0) {
        return {
          ok: true,
          action: 'rebase_latest',
          message: `Synced rebased branch "${fresh.branch}" to origin/${fresh.branch} (--force-with-lease).`,
        };
      }
      if (detectGh007PrivateEmailError(`${fwl.stderr || ''}\n${fwl.stdout || ''}`)) {
        const recovered = await recoverFromGh007AndRetryPush(workspaceDir, {
          branch: fresh.branch,
          githubAccount,
          forceWithLease: true,
          log: log || (() => {}),
          signal,
          onChild,
        });
        if (recovered.ok) {
          return {
            ok: true,
            action: 'rebase_latest',
            message: `Synced rebased branch "${fresh.branch}" to origin/${fresh.branch} (auto-switched author to ${recovered.email}).`,
          };
        }
        return { ok: false, action: 'rebase_latest', error: recovered.error || formatSanitizedGitError(fwl, 'Push failed.') };
      }
      return {
        ok: false,
        action: 'rebase_latest',
        error: formatSanitizedGitError(
          fwl,
          `Branch "${fresh.branch}" is already rebased onto ${baseRemote}/${targetBase}, but pushing --force-with-lease failed.`,
        ),
      };
    }

    const targetRef =
      !onDefault && fresh.baseBehindCount > 0
        ? `${baseRemote}/${targetBase}`
        : hasBranchRemote
          ? `origin/${fresh.branch}`
          : `${baseRemote}/${targetBase}`;

    let stashed = false;
    if (fresh.dirtyCount > 0) {
      const st = await runProcessAsync(
        'git',
        ['stash', 'push', '-u', '-m', 'pipegravity-autostash-rebase'],
        { cwd: workspaceDir, env: ghEnv, timeoutMs: 20000, log, signal, onChild },
      );
      if (st.status !== 0) {
        return { ok: false, error: st.stderr || 'Failed to auto-stash local edits before rebase.' };
      }
      stashed = !/No local changes to save/i.test(String(st.stdout || ''));
    }

    const reb = await runProcessAsync('git', ['rebase', targetRef], {
      cwd: workspaceDir,
      env: ghEnv,
      timeoutMs: 30000,
      log,
      signal,
      onChild,
    });
    if (reb.status !== 0) {
      const unmerged = runGit(workspaceDir, ['diff', '--name-only', '--diff-filter=U'], 3000);
      const conflictingFiles = unmerged.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      runGit(workspaceDir, ['rebase', '--abort'], 5000);
      if (stashed) {
        runGit(workspaceDir, ['stash', 'pop'], 10000);
      }
      return {
        ok: false,
        action: 'rebase_latest',
        conflict: true,
        conflictingFiles,
        error:
          conflictingFiles.length > 0
            ? `Rebase conflict in ${conflictingFiles.slice(0, 5).join(', ')} — aborted cleanly so your files stay safe.`
            : 'Rebase conflict detected — aborted cleanly so your files stay safe.',
      };
    }

    if (stashed) {
      const popRes = await runProcessAsync('git', ['stash', 'pop'], {
        cwd: workspaceDir,
        env: ghEnv,
        timeoutMs: 15000,
        log,
        signal,
        onChild,
      });
      if (popRes.status !== 0) {
        const unmerged = runGit(workspaceDir, ['diff', '--name-only', '--diff-filter=U'], 3000);
        const conflictingFiles = unmerged.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        return {
          ok: false,
          action: 'rebase_latest',
          conflict: true,
          conflictingFiles,
          error:
            conflictingFiles.length > 0
              ? `Rebased onto ${targetRef}, but re-applying local edits conflicted in ${conflictingFiles.slice(0, 5).join(', ')}.`
              : `Rebased onto ${targetRef}, but re-applying your stashed edits had a conflict.`,
        };
      }
    }

    let pushedAfterRebase = false;
    if (!onDefault && targetRef === `${baseRemote}/${targetBase}` && hasBranchRemote) {
      const afterRebSnap = readGitSnapshot(workspaceDir, baseBranch);
      const needsLeasePush = afterRebSnap.behindCount > 0;
      const needsFastForwardPush = afterRebSnap.behindCount === 0 && afterRebSnap.aheadCount > 0;
      if (needsLeasePush || needsFastForwardPush) {
        const pushCmd = needsLeasePush
          ? ['push', '--force-with-lease', 'origin', fresh.branch]
          : ['push', '-u', 'origin', fresh.branch];
        const fwl = await runProcessAsync('git', pushCmd, {
          cwd: workspaceDir,
          env: ghEnv,
          timeoutMs: 30000,
          log,
          signal,
          onChild,
        });
        if (fwl.status === 0) {
          pushedAfterRebase = true;
        } else if (detectGh007PrivateEmailError(`${fwl.stderr || ''}\n${fwl.stdout || ''}`)) {
          const recovered = await recoverFromGh007AndRetryPush(workspaceDir, {
            branch: fresh.branch,
            githubAccount,
            forceWithLease: needsLeasePush,
            log: log || (() => {}),
            signal,
            onChild,
          });
          if (recovered.ok) {
            pushedAfterRebase = true;
          } else {
            return {
              ok: false,
              action: 'rebase_latest',
              error: `Rebased onto ${targetRef}, but syncing origin/${fresh.branch} failed: ${recovered.error || formatSanitizedGitError(fwl, 'Push failed.')}`,
            };
          }
        } else {
          return {
            ok: false,
            action: 'rebase_latest',
            error: `Rebased onto ${targetRef}, but syncing origin/${fresh.branch} failed: ${formatSanitizedGitError(fwl, 'git push failed.')}`,
          };
        }
      }
    }

    return {
      ok: true,
      action: 'rebase_latest',
      message: `Rebased "${fresh.branch}" cleanly onto latest ${targetRef}${stashed ? ', restored local edits' : ''}${pushedAfterRebase ? `, and synced origin/${fresh.branch}` : ''}.`,
    };
  }

  if (action === 'sync_upstream') {
    const snap = readGitSnapshot(workspaceDir, baseBranch);
    if (!snap.isRepo) {
      return { ok: false, error: 'Workspace is not a Git repository.' };
    }
    const syncRemote = snap.upstreamUrl ? 'upstream' : snap.remoteUrl ? 'origin' : '';
    if (!syncRemote) {
      return { ok: false, error: 'No `upstream` or `origin` remote configured to sync from.' };
    }
    const targetBase = String(baseBranch || snap.defaultBranch || 'main').trim();

    const fetchRes = await runProcessAsync('git', ['fetch', syncRemote, targetBase], {
      cwd: workspaceDir,
      timeoutMs: 30000,
      log,
      signal,
      onChild,
    });
    if (fetchRes.status !== 0) {
      return {
        ok: false,
        error: fetchRes.stderr || `Failed to fetch ${syncRemote}/${targetBase}.`,
      };
    }

    if (snap.dirtyCount === 0 && snap.branch === targetBase) {
      const ff = await runProcessAsync(
        'git',
        ['merge', '--ff-only', `${syncRemote}/${targetBase}`],
        {
          cwd: workspaceDir,
          timeoutMs: 20000,
          log,
          signal,
          onChild,
        },
      );
      if (ff.status === 0) {
        return {
          ok: true,
          action: 'sync_upstream',
          message: `Fast-forwarded "${snap.branch}" to latest ${syncRemote}/${targetBase}.`,
        };
      }
    }

    if (snap.dirtyCount > 0) {
      return {
        ok: false,
        error: `Save a Checkpoint first before syncing "${snap.branch}" with ${syncRemote}/${targetBase}.`,
      };
    }

    const reb = await runProcessAsync('git', ['rebase', `${syncRemote}/${targetBase}`], {
      cwd: workspaceDir,
      timeoutMs: 30000,
      log,
      signal,
      onChild,
    });
    if (reb.status !== 0) {
      runGit(workspaceDir, ['rebase', '--abort']);
      return {
        ok: false,
        conflictDetected: true,
        error: `Sync found overlapping edits with ${syncRemote}/${targetBase} and safely aborted so nothing broke. Click "Ask Agent to Help Merge" to resolve cleanly.`,
      };
    }

    return {
      ok: true,
      action: 'sync_upstream',
      message: `Synced branch "${snap.branch}" with latest ${syncRemote}/${targetBase}!`,
    };
  }

  return { ok: false, error: `Unknown collaboration action: ${action}` };
}

/**
 * Parses `gh pr view --json url,state` output and returns the PR URL ONLY if the PR is currently `OPEN`
 * (never redirecting users back to an already `MERGED` or `CLOSED` PR when reusing a branch).
 * @param {string | Record<string, any>} raw
 * @returns {string}
 */
export function parseOpenPrFromGhViewJson(raw) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw.trim()) : raw;
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.url &&
      String(parsed.state || '').toUpperCase() === 'OPEN'
    ) {
      return String(parsed.url);
    }
  } catch {
    // ignore
  }
  return '';
}

/**
 * Collects PR metadata conventions from the workspace (template, allowed labels,
 * suggested labels, default assignee for personal repos, and open GitHub milestones).
 */
export async function listPrMetadata(
  workspaceDir,
  { baseBranch = '', title = '', githubAccount = '' } = {},
) {
  const snap = readGitSnapshot(workspaceDir, baseBranch || 'main');
  const resolvedBase = String(baseBranch || snap.defaultBranch || 'main').trim();
  const changedFiles = listChangedFilesForPr(workspaceDir, resolvedBase);
  const template = readPrTemplate(workspaceDir);
  const labelsInfo = readRepoLabels(workspaceDir);
  const suggestedLabels = suggestPrLabels({
    allowedLabels: labelsInfo.labels,
    title,
    changedFiles,
  });
  const gh = checkGhStatus(false);
  const originSlug = parseGithubRepoSlug(snap.remoteUrl);
  const originOwner = originSlug.split('/')[0] || '';
  const isPersonalRepo =
    Boolean(gh.login) &&
    Boolean(originOwner) &&
    originOwner.toLowerCase() === gh.login.toLowerCase();
  const defaultAssignee = isPersonalRepo ? '@me' : '';
  const openMilestones = originSlug
    ? await fetchOpenMilestones(workspaceDir, originSlug, githubAccount)
    : [];

  return {
    ok: true,
    hasTemplate: template.found,
    templatePath: template.relPath,
    suggestedBody: fillPrTemplate(template.content, {
      title,
      branch: snap.branch,
      baseBranch: resolvedBase,
      changedFiles,
    }),
    hasLabelsFile: labelsInfo.found,
    labelsPath: labelsInfo.relPath,
    availableLabels: labelsInfo.labels,
    suggestedLabels,
    openMilestones,
    defaultAssignee,
    isPersonalRepo,
    titleCheck: checkPrTitle(title),
  };
}

function listChangedFilesForPr(workspaceDir, baseBranch) {
  const files = new Set();
  for (const baseRef of [`origin/${baseBranch}`, baseBranch]) {
    const diffRes = runGit(workspaceDir, ['diff', '--name-only', `${baseRef}...HEAD`]);
    if (diffRes.status === 0) {
      for (const line of String(diffRes.stdout || '').split(/\r?\n/)) {
        const clean = line.trim();
        if (clean) files.add(clean);
      }
      break;
    }
  }
  const stRes = runGit(workspaceDir, ['status', '--porcelain']);
  if (stRes.status === 0) {
    for (const line of String(stRes.stdout || '').split(/\r?\n/)) {
      const rel = line.slice(3).replace(/^"|"$/g, '').split(' -> ').pop()?.trim();
      if (rel) files.add(rel);
    }
  }
  return Array.from(files);
}

async function fetchOpenMilestones(workspaceDir, repoSlug, githubAccount = '') {
  if (!repoSlug || !/^[^/\s]+\/[^/\s]+$/.test(repoSlug)) return [];
  try {
    const ghEnv = buildChildEnv(resolveGhAccountEnv(githubAccount));
    const res = await runProcessAsync(
      resolveGhBin(),
      ['api', `repos/${repoSlug}/milestones?state=open&per_page=50`],
      { cwd: workspaceDir, env: ghEnv, timeoutMs: 8000 },
    );
    if (res.status !== 0 || !res.stdout.trim()) return [];
    const parsed = JSON.parse(res.stdout);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((m) => m && typeof m.title === 'string' && m.title.trim())
      .map((m) => ({
        number: Number(m.number) || 0,
        title: m.title.trim(),
      }));
  } catch {
    return [];
  }
}

/**
 * Creates or uses a safe feature branch, commits changes (after secret scan), pushes to `origin`,
 * and opens (or updates an existing) Draft or Ready-for-Review Pull Request asynchronously.
 */
export async function createPullRequest(
  workspaceDir,
  {
    branchName = '',
    baseBranch = '',
    targetRepo = 'auto',
    draft = true,
    commitMessage = '',
    prTitle = '',
    prBody = '',
    labels = undefined,
    assignee = undefined,
    milestone = '',
    githubAccount = '',
    pushEnv = null,
    applyPushEnv = false,
    requireConventionalTitle = false,
    log = null,
    signal = null,
    onChild = null,
  } = {},
) {
  const scan = scanWorkspaceSecrets(workspaceDir);
  if (!scan.ok) {
    return {
      ok: false,
      error: `Secret scanner blocked branch/PR: ${scan.violations
        .map((v) => `${v.file} (${v.rule})`)
        .join(', ')}`,
      violations: scan.violations,
    };
  }

  const gh = checkGhStatus(true);
  const ghEnv = buildChildEnv(resolveGhAccountEnv(githubAccount));
  if (!gh.installed || !gh.authenticated) {
    return {
      ok: false,
      error:
        'GitHub CLI (`gh`) is not signed in yet. Click "Ask Agent to Connect GitHub" or run `gh auth login`.',
    };
  }

  const snap = readGitSnapshot(workspaceDir, baseBranch || 'main');
  if (!snap.isRepo) {
    return { ok: false, error: 'Initialize Git version history first.' };
  }
  if (!snap.remoteUrl) {
    return {
      ok: false,
      error: 'Connect or publish this project to GitHub first before opening a Pull Request.',
    };
  }

  const resolvedBase = String(baseBranch || snap.defaultBranch || 'main').trim();
  const onDefaultBranch =
    snap.branch === resolvedBase || snap.branch === 'main' || snap.branch === 'master';

  // Guard against creating/pushing an empty orphan branch when there are no meaningful uncommitted edits
  // (excluding skipped secondary lockfiles) and no commits ahead of baseBranch.
  const hasDirtyChanges = snap.dirtyCount > 0;
  let commitsAheadOfBase = 0;
  for (const baseRef of [`origin/${resolvedBase}`, resolvedBase]) {
    const revRes = runGit(workspaceDir, ['rev-list', '--count', `${baseRef}..HEAD`]);
    if (revRes.status === 0) {
      commitsAheadOfBase = Number(revRes.stdout.trim()) || 0;
      break;
    }
  }
  if (!hasDirtyChanges && commitsAheadOfBase === 0) {
    return {
      ok: false,
      error: `No uncommitted changes or commits ahead of "${resolvedBase}" to include in a Pull Request.`,
    };
  }

  let activeBranch = snap.branch;
  const requestedBranch = String(branchName || '').trim();

  if (requestedBranch || onDefaultBranch) {
    const seed = requestedBranch || prTitle || commitMessage || '';
    activeBranch = normalizeBranchName(seed, 'feat');
    if (activeBranch !== snap.branch) {
      const brRes = manageBranch(workspaceDir, {
        action: 'create',
        branchName: activeBranch,
      });
      if (!brRes.ok) return brRes;
      activeBranch = brRes.branch;
    }
  }

  const latestSnap = readGitSnapshot(workspaceDir, resolvedBase);
  if (latestSnap.dirtyCount > 0) {
    if (!snap.hasGitIdentity) {
      return {
        ok: false,
        error: 'Set your Git Name & Email first before committing changes for a Pull Request.',
      };
    }
    const stageRes = stageWorkspaceChangesSync(workspaceDir);
    if (!stageRes.ok) {
      return { ok: false, error: formatSanitizedGitError(stageRes, 'Failed to stage changes.') };
    }
    if (hasStagedChanges(workspaceDir)) {
      const msg = String(commitMessage || prTitle || `feat: ${activeBranch}`).trim();
      const commit = runGit(workspaceDir, ['commit', '-m', msg]);
      if (commit.status !== 0) {
        return { ok: false, error: formatSanitizedGitError(commit, 'Failed to commit changes.') };
      }
    }
  }

  // Pre-validate PR title strictly BEFORE pushing or calling gh pr create/edit
  const preTitle = String(prTitle || commitMessage || activeBranch).trim();
  if (requireConventionalTitle) {
    const strictCheck = validateStrictConventionalTitle(preTitle);
    if (!strictCheck.ok) {
      return { ok: false, error: strictCheck.error, titleCheck: strictCheck };
    }
  }

  const effectivePushEnv = applyPushEnv === true ? sanitizePushEnvMap(pushEnv) : {};
  const pushChildEnv = buildChildEnv({
    ...resolveGhAccountEnv(githubAccount),
    ...effectivePushEnv,
  });
  const push = await runProcessAsync('git', ['push', '-u', 'origin', activeBranch], {
    cwd: workspaceDir,
    env: pushChildEnv,
    timeoutMs: 45000,
    log,
    signal,
    onChild,
  });
  if (push.status !== 0) {
    const stderr = String(push.stderr || '');
    const combinedPush = `${stderr}\n${push.stdout || ''}`;
    if (detectGh007PrivateEmailError(combinedPush)) {
      const recovered = await recoverFromGh007AndRetryPush(workspaceDir, {
        branch: activeBranch,
        githubAccount,
        pushEnv: applyPushEnv === true ? pushEnv : null,
        log: log || (() => {}),
        signal,
        onChild,
      });
      if (!recovered.ok) {
        return {
          ok: false,
          error: recovered.error || formatSanitizedGitError(push, 'Failed to push branch to origin.'),
        };
      }
    } else if (detectPrePushHookFailure(combinedPush).blocked) {
      const hook = detectPrePushHookFailure(combinedPush);
      return {
        ok: false,
        prePushHookBlocked: true,
        error: hook.message,
      };
    } else if (/403|denied|permission/i.test(stderr)) {
      return {
        ok: false,
        error:
          'You do not have push access to `origin`. Click "Fork to My GitHub" first so you can push to your fork and open a Pull Request!',
      };
    } else {
      return {
        ok: false,
        error: formatSanitizedGitError(push, 'Failed to push branch to origin.'),
      };
    }
  }

  // Determine exact target repo slug (`upstream` vs `origin`)
  const upstreamSlug = parseGithubRepoSlug(snap.upstreamUrl);
  const originSlug = parseGithubRepoSlug(snap.remoteUrl);
  const targetingUpstream = Boolean(upstreamSlug && targetRepo !== 'origin');
  const targetSlug = targetingUpstream ? upstreamSlug : originSlug;
  const forkOwner = originSlug.split('/')[0] || gh.login;
  const headSpec = targetingUpstream && forkOwner ? `${forkOwner}:${activeBranch}` : activeBranch;

  const title = String(prTitle || commitMessage || activeBranch).trim();
  const changedFiles = listChangedFilesForPr(workspaceDir, resolvedBase);
  const template = readPrTemplate(workspaceDir);
  const labelsInfo = readRepoLabels(workspaceDir);
  const allowedLabelSet = new Map(labelsInfo.labels.map((l) => [l.toLowerCase(), l]));
  const titleCheck = checkPrTitle(title);

  // Never invent labels not present in `.github/labels.yml`
  const resolvedLabels = Array.isArray(labels)
    ? labels
        .map((l) => allowedLabelSet.get(String(l || '').trim().toLowerCase()) || '')
        .filter(Boolean)
    : suggestPrLabels({
        allowedLabels: labelsInfo.labels,
        title,
        changedFiles,
      });

  // Default assignee to `@me` on personal repos unless explicitly overridden (`'none'` skips)
  const originOwner = originSlug.split('/')[0] || '';
  const isPersonalRepo =
    Boolean(gh.login) &&
    Boolean(originOwner) &&
    originOwner.toLowerCase() === gh.login.toLowerCase();
  const rawAssignee = assignee !== undefined ? String(assignee).trim() : '';
  const resolvedAssignee =
    rawAssignee.toLowerCase() === 'none'
      ? ''
      : rawAssignee || (isPersonalRepo ? '@me' : '');

  const resolvedMilestone = String(milestone || '').trim();
  const metadata = {
    assignee: resolvedAssignee,
    labels: resolvedLabels,
    milestone: resolvedMilestone,
    titleCheck,
  };

  // Check if an OPEN PR already exists for this branch after pushing new commits
  // (ignore MERGED or CLOSED historical PRs on reused branches!)
  const viewArgs = ['pr', 'view', headSpec, '--json', 'url,state'];
  if (targetSlug) viewArgs.push('--repo', targetSlug);
  const existingView = await runProcessAsync(resolveGhBin(), viewArgs, {
    cwd: workspaceDir,
    env: ghEnv,
    timeoutMs: 15000,
    signal,
    onChild,
  });
  if (existingView.status === 0 && existingView.stdout.trim()) {
    const openPrUrl = parseOpenPrFromGhViewJson(existingView.stdout);
    if (openPrUrl) {
      return {
        ok: true,
        existing: true,
        draft: draft !== false,
        branch: activeBranch,
        baseBranch: resolvedBase,
        prUrl: openPrUrl,
        metadata,
      };
    }
  }

  const body =
    String(prBody || '').trim() ||
    fillPrTemplate(template.content, {
      title,
      branch: activeBranch,
      baseBranch: resolvedBase,
      changedFiles,
    });

  const ghArgs = ['pr', 'create'];
  if (draft !== false) {
    ghArgs.push('--draft');
  }
  ghArgs.push('--base', resolvedBase, '--title', title, '--body', body);
  for (const lbl of resolvedLabels) {
    ghArgs.push('--label', lbl);
  }
  if (resolvedAssignee) {
    ghArgs.push('--assignee', resolvedAssignee);
  }
  if (resolvedMilestone) {
    ghArgs.push('--milestone', resolvedMilestone);
  }

  if (targetSlug) {
    ghArgs.push('--repo', targetSlug);
  }
  if (targetingUpstream && forkOwner) {
    ghArgs.push('--head', `${forkOwner}:${activeBranch}`);
  }

  const prRes = await runProcessAsync(resolveGhBin(), ghArgs, {
    cwd: workspaceDir,
    env: ghEnv,
    timeoutMs: 30000,
    log,
    signal,
    onChild,
  });

  if (prRes.status !== 0) {
    const combinedErr = `${prRes.stderr || ''}\n${prRes.stdout || ''}`;
    const existingUrlMatch = combinedErr.match(/https:\/\/github\.com\/[^\s]+\/pull\/\d+/i);
    if (/already exists/i.test(combinedErr) && existingUrlMatch) {
      return {
        ok: true,
        existing: true,
        draft: draft !== false,
        branch: activeBranch,
        baseBranch: resolvedBase,
        prUrl: existingUrlMatch[0],
        metadata,
      };
    }
    return {
      ok: false,
      error: formatSanitizedGitError(prRes, 'gh pr create failed.'),
    };
  }

  const prUrl = prRes.stdout.trim().split(/\r?\n/).pop() || '';
  return {
    ok: true,
    existing: false,
    draft: draft !== false,
    branch: activeBranch,
    baseBranch: resolvedBase,
    prUrl,
    metadata,
  };
}

export async function createBranchAndDraftPr(workspaceDir, opts = {}) {
  return createPullRequest(workspaceDir, { ...opts, draft: true });
}

/**
 * Validates and normalizes a Git repository URL or `owner/repo` shorthand.
 * Rejects leading `-` flags and whitespace to prevent `git clone` argument injection.
 */
export function normalizeCloneRepoUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || trimmed.startsWith('-') || /\s/.test(trimmed)) {
    return { ok: false, url: '', folderName: '', error: 'Enter a valid Git repository URL (e.g. https://github.com/owner/repo).' };
  }

  let url = trimmed;
  // Support `owner/repo` GitHub shorthand
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
    url = `https://github.com/${trimmed}.git`;
  } else if (
    !/^(?:https?:\/\/|ssh:\/\/|git@|file:\/\/)/i.test(trimmed)
  ) {
    return {
      ok: false,
      url: '',
      folderName: '',
      error: 'Repository URL must start with https://, git@, ssh://, or use owner/repo shorthand.',
    };
  }

  const stripped = url.replace(/\/+$/, '').replace(/\.git$/i, '');
  const seg = stripped.split(/[/:]/).filter(Boolean).pop() || '';
  const folderName = seg.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!folderName || folderName === '.' || folderName === '..') {
    return { ok: false, url: '', folderName: '', error: 'Could not determine a valid folder name from that Git URL.' };
  }

  return { ok: true, url, folderName, error: '' };
}

/**
 * Safely clones a Git repository into `<parentDir>/<folderName>` (or opens it if already cloned there).
 */
export async function cloneGitRepository(
  rawRepoUrl,
  parentDir,
  customFolderName = '',
  { log = null, signal = null, onChild = null } = {},
) {
  const parsed = normalizeCloneRepoUrl(rawRepoUrl);
  if (!parsed.ok) {
    return { ok: false, targetDir: '', error: parsed.error };
  }

  const slug = String(customFolderName || parsed.folderName)
    .replace(/[^A-Za-z0-9._ -]+/g, '')
    .trim()
    .replace(/\s+/g, '-');
  if (!slug || slug === '.' || slug === '..') {
    return { ok: false, targetDir: '', error: 'Invalid target folder name.' };
  }

  const targetDir = path.join(parentDir, slug);
  if (fs.existsSync(targetDir)) {
    if (fs.existsSync(path.join(targetDir, '.git'))) {
      return {
        ok: true,
        targetDir,
        alreadyExisted: true,
        message: `Opened existing repository at ${targetDir}.`,
      };
    }
    return {
      ok: false,
      targetDir,
      error: `Folder "${slug}" already exists inside ${parentDir} and is not a Git repository.`,
    };
  }

  const res = await runProcessAsync('git', ['clone', '--', parsed.url, targetDir], {
    cwd: parentDir,
    env: buildChildEnv(),
    timeoutMs: 120000,
    log,
    signal,
    onChild,
  });

  if (res.status !== 0) {
    return {
      ok: false,
      targetDir,
      error: (res.stderr || res.stdout || 'git clone failed.').trim().slice(0, 320),
    };
  }

  return {
    ok: true,
    targetDir,
    alreadyExisted: false,
    message: `Cloned ${slug} into ${targetDir}.`,
  };
}

/**
 * Connects, updates, or disconnects the Git remote (`origin` by default) for a workspace
 * without modifying any local files or commits.
 */
export function manageGitRemote(workspaceDir, { action = 'connect', remoteUrl = '', remoteName = 'origin' } = {}) {
  const safeRemote = /^[A-Za-z0-9._-]+$/.test(String(remoteName || '').trim())
    ? String(remoteName).trim()
    : 'origin';

  if (action === 'disconnect') {
    const existing = runGit(workspaceDir, ['remote', 'get-url', safeRemote]);
    if (existing.status !== 0) {
      return { ok: true, remoteUrl: '', message: `Remote "${safeRemote}" is already disconnected.` };
    }
    const rmRes = runGit(workspaceDir, ['remote', 'remove', safeRemote]);
    if (rmRes.status !== 0) {
      return {
        ok: false,
        remoteUrl: existing.stdout.trim(),
        error: (rmRes.stderr || rmRes.stdout || 'Failed to disconnect Git remote.').trim().slice(0, 260),
      };
    }
    return {
      ok: true,
      remoteUrl: '',
      message: `Disconnected Git remote "${safeRemote}". Local files & commits are untouched.`,
    };
  }

  const parsed = normalizeCloneRepoUrl(remoteUrl);
  if (!parsed.ok) {
    return { ok: false, remoteUrl: '', error: parsed.error };
  }

  const existing = runGit(workspaceDir, ['remote', 'get-url', safeRemote]);
  const res =
    existing.status === 0
      ? runGit(workspaceDir, ['remote', 'set-url', safeRemote, parsed.url])
      : runGit(workspaceDir, ['remote', 'add', safeRemote, parsed.url]);

  if (res.status !== 0) {
    return {
      ok: false,
      remoteUrl: '',
      error: (res.stderr || res.stdout || 'Failed to connect Git remote.').trim().slice(0, 260),
    };
  }

  return {
    ok: true,
    remoteUrl: parsed.url,
    message:
      existing.status === 0
        ? `Updated "${safeRemote}" remote to ${parsed.url}.`
        : `Connected "${safeRemote}" remote to ${parsed.url}.`,
  };
}

/**
 * Merges a PR with `--squash --delete-branch` (unless `skipMerge` is true for already-merged PRs),
 * switches back to `baseBranch`, runs `git pull --ff-only` and `git fetch --prune`,
 * and deletes ONLY fully merged local branches (`git branch -d`).
 * Never force-deletes (`-D`) unmerged branches.
 */
export async function mergeAndCleanupPr(
  workspaceDir,
  {
    prNumber = '',
    expectedHeadSha = '',
    baseBranch = 'main',
    githubAccount = '',
    skipMerge = false,
    readyIfDraft = false,
    ghBin = '',
    log = null,
    signal = null,
    onChild = null,
  } = {},
) {
  const bin = ghBin || resolveGhBin();
  const ghEnv = buildChildEnv(resolveGhAccountEnv(githubAccount));
  const safeBase = String(baseBranch || 'main').trim() || 'main';

  if (!skipMerge) {
    // Require open, non-draft PR with green checks on exact expectedHeadSha
    const viewArgs = ['pr', 'view', ...(prNumber ? [String(prNumber)] : []), '--json', 'state,isDraft,headRefOid,url'];
    const viewRes = spawnSync(bin, viewArgs, { cwd: workspaceDir, env: ghEnv, encoding: 'utf8', timeout: 10000 });
    if (viewRes.status !== 0 || !viewRes.stdout) {
      return {
        ok: false,
        baseBranch: safeBase,
        deletedBranches: [],
        unmergedBranches: [],
        error: 'Blocked: no open Pull Request found to merge.',
      };
    }
    let prView = null;
    try {
      prView = JSON.parse(viewRes.stdout);
    } catch {
      prView = null;
    }
    if (!prView || String(prView.state || '').toUpperCase() !== 'OPEN') {
      return { ok: false, baseBranch: safeBase, deletedBranches: [], unmergedBranches: [], error: 'Blocked: PR is not open.' };
    }
    if (prView.isDraft === true && !readyIfDraft) {
      return { ok: false, baseBranch: safeBase, deletedBranches: [], unmergedBranches: [], error: 'Blocked: cannot merge a draft Pull Request.' };
    }
    const actualHead = String(prView.headRefOid || '').trim().toLowerCase();
    const expected = String(expectedHeadSha || '').trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(expected) || actualHead !== expected) {
      return {
        ok: false,
        baseBranch: safeBase,
        deletedBranches: [],
        unmergedBranches: [],
        error: `Blocked: PR head SHA changed (expected ${expected ? expected.slice(0, 7) : 'missing'}, now ${actualHead ? actualHead.slice(0, 7) : 'unknown'}).`,
      };
    }
    const checksRes = spawnSync(
      bin,
      ['pr', 'checks', ...(prNumber ? [String(prNumber)] : []), '--json', 'name,state,bucket,link'],
      { cwd: workspaceDir, env: ghEnv, encoding: 'utf8', timeout: 10000 },
    );
    const checksOut = String(checksRes.stdout || '');
    const ci = parseGhCiStatus(checksOut);
    if (!ci.ok || !ci.ciPassed) {
      return {
        ok: false,
        baseBranch: safeBase,
        deletedBranches: [],
        unmergedBranches: [],
        error: 'Blocked: PR checks have not passed.',
      };
    }
    if (prView.isDraft === true && readyIfDraft) {
      const readyArgs = ['pr', 'ready', ...(prNumber ? [String(prNumber)] : [])];
      const readyRes = spawnSync(bin, readyArgs, { cwd: workspaceDir, env: ghEnv, encoding: 'utf8', timeout: 15000 });
      if (readyRes.status !== 0) {
        return {
          ok: false,
          baseBranch: safeBase,
          deletedBranches: [],
          unmergedBranches: [],
          error: `Could not mark Draft PR ready: ${String(readyRes.stderr || '').trim() || `exit ${readyRes.status}`}`,
        };
      }
    }

    const mergeArgs = [
      'pr',
      'merge',
      ...(prNumber ? [String(prNumber)] : []),
      '--squash',
      '--delete-branch',
      '--match-head-commit',
      expected,
    ];
    const mergeRes = await runProcessAsync(bin, mergeArgs, {
      cwd: workspaceDir,
      env: ghEnv,
      timeoutMs: 45000,
      log,
      signal,
      onChild,
    });
    if (mergeRes.status !== 0) {
      return {
        ok: false,
        baseBranch: safeBase,
        deletedBranches: [],
        unmergedBranches: [],
        error: formatSanitizedGitError(mergeRes, 'Could not merge Pull Request.'),
      };
    }
  }

  const coRes = runGit(workspaceDir, ['checkout', safeBase]);
  if (coRes.status !== 0) {
    return {
      ok: false,
      baseBranch: safeBase,
      deletedBranches: [],
      unmergedBranches: [],
      error: formatSanitizedGitError(coRes, `Failed to checkout ${safeBase}.`),
    };
  }

  await runProcessAsync('git', ['pull', '--ff-only', 'origin', safeBase], {
    cwd: workspaceDir,
    env: ghEnv,
    timeoutMs: 30000,
    log,
    signal,
    onChild,
  });
  await runProcessAsync('git', ['fetch', '--prune'], {
    cwd: workspaceDir,
    env: ghEnv,
    timeoutMs: 30000,
    log,
    signal,
    onChild,
  });

  return cleanSquashMergedBranches(workspaceDir, { baseBranch: safeBase, githubAccount, ghBin: bin });
}

/**
 * Safely deletes ONLY fully merged local branches (`git branch -d`) relative to `baseBranch`.
 * Never force-deletes (`-D`) unmerged branches and never touches `main`, `master`, `baseBranch`, or HEAD.
 */
export function cleanMergedLocalBranches(workspaceDir, baseBranch = 'main') {
  const safeBase = String(baseBranch || 'main').trim() || 'main';
  const allRes = runGit(workspaceDir, ['branch', '--format=%(refname:short)']);
  const mergedRes = runGit(workspaceDir, ['branch', '--merged', safeBase, '--format=%(refname:short)']);
  const curRes = runGit(workspaceDir, ['rev-parse', '--abbrev-ref', 'HEAD']);

  const branches = String(allRes.stdout || '').split(/\r?\n/).filter(Boolean);
  const mergedBranches = String(mergedRes.stdout || '').split(/\r?\n/).filter(Boolean);
  const currentBranch = String(curRes.stdout || '').trim();

  const { toDelete, unmerged } = classifyLocalBranches({
    branches,
    mergedBranches,
    baseBranch: safeBase,
    currentBranch,
  });

  const deletedBranches = [];
  for (const br of toDelete) {
    const del = runGit(workspaceDir, ['branch', '-d', br]);
    if (del.status === 0) deletedBranches.push(br);
  }

  return { ok: true, baseBranch: safeBase, deletedBranches, unmergedBranches: unmerged };
}

/**
 * Lists all local branch names currently checked out in any git worktree.
 * @param {string} workspaceDir
 * @returns {string[]}
 */
export function listWorktreeBranches(workspaceDir) {
  const res = runGit(workspaceDir, ['worktree', 'list', '--porcelain']);
  if (res.status !== 0 || !res.stdout) return [];
  const out = [];
  for (const line of String(res.stdout).split(/\r?\n/)) {
    const m = line.match(/^branch refs\/heads\/(.+)$/);
    if (m && m[1]) out.push(m[1].trim());
  }
  return out;
}

/**
 * Reads open GitHub PR branch names using the workspace's pinned account.
 * Fails soft to `[]` if offline, unauthenticated, or `gh` is unavailable.
 * @param {string} workspaceDir
 * @param {{ githubAccount?: string, ghBin?: string }} [opts]
 * @returns {string[]}
 */
export function listOpenPrBranches(workspaceDir, { githubAccount = '', ghBin = '' } = {}) {
  try {
    const bin = ghBin || resolveGhBin();
    const ghEnv = buildChildEnv(resolveGhAccountEnv(githubAccount));
    const res = spawnSync(bin, ['pr', 'list', '--state', 'open', '--json', 'headRefName', '--limit', '100'], {
      cwd: workspaceDir,
      env: ghEnv,
      encoding: 'utf8',
      timeout: 8000,
    });
    if (res.status !== 0 || !res.stdout) return [];
    const parsed = JSON.parse(res.stdout);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => String(item?.headRefName || '').trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Safely deletes local branches that were merged normally (`git branch -d`) OR squash-merged
 * ONLY when their PR is confirmed `MERGED` into `baseBranch`, not checked out in any worktree,
 * and still pointing to the exact verified 40-char SHA (`git update-ref -d refs/heads/<br> <sha>`).
 * Runs `git fetch --prune` first when `prune` is enabled.
 * Uses ONE `gh pr list --state merged` call. If GitHub is unavailable, deletes only normally merged branches.
 * @param {string} workspaceDir
 * @param {{ baseBranch?: string, githubAccount?: string, ghBin?: string, prune?: boolean }} [opts]
 */
export function cleanSquashMergedBranches(
  workspaceDir,
  { baseBranch = 'main', githubAccount = '', ghBin = '', prune = true } = {},
) {
  const safeBase = String(baseBranch || 'main').trim() || 'main';
  if (prune) {
    const hasOrigin = runGit(workspaceDir, ['remote', 'get-url', 'origin'], 2500);
    if (hasOrigin.status === 0 && hasOrigin.stdout.trim()) {
      runGit(workspaceDir, ['fetch', '--prune'], 12000);
    }
  }
  const allRes = runGit(workspaceDir, ['branch', '--format=%(refname:short)']);
  const mergedRes = runGit(workspaceDir, ['branch', '--merged', safeBase, '--format=%(refname:short)']);
  const curRes = runGit(workspaceDir, ['rev-parse', '--abbrev-ref', 'HEAD']);

  const metaRes = runGit(
    workspaceDir,
    ['for-each-ref', '--format=%(refname:short)\t%(upstream:short)\t%(committerdate:short)\t%(subject)', 'refs/heads/'],
    3000,
  );
  /** @type {Record<string, { lastCommitDate: string, lastCommitSubject: string, hasRemote: boolean }>} */
  const metaMap = {};
  if (metaRes.status === 0 && metaRes.stdout) {
    for (const raw of metaRes.stdout.split(/\r?\n/)) {
      if (!raw.trim()) continue;
      const [nameRaw = '', upstreamRaw = '', dateRaw = '', ...subjectParts] = raw.split('\t');
      const name = nameRaw.trim();
      if (!name) continue;
      metaMap[name] = {
        lastCommitDate: dateRaw.trim(),
        lastCommitSubject: subjectParts.join('\t').trim().slice(0, 120),
        hasRemote: Boolean(upstreamRaw.trim()),
      };
    }
  }

  const branches = String(allRes.stdout || '').split(/\r?\n/).filter(Boolean);
  const mergedBranches = String(mergedRes.stdout || '').split(/\r?\n/).filter(Boolean);
  const currentBranch = String(curRes.stdout || '').trim();
  const worktreeSet = new Set(listWorktreeBranches(workspaceDir));

  const { toDelete, unmerged } = classifyLocalBranches({
    branches,
    mergedBranches,
    baseBranch: safeBase,
    currentBranch,
  });

  const deletedBranches = [];
  const keptReasons = {};
  for (const br of toDelete) {
    if (worktreeSet.has(br)) {
      keptReasons[br] = 'checked out in an active worktree';
      continue;
    }
    const del = runGit(workspaceDir, ['branch', '-d', br]);
    if (del.status === 0) deletedBranches.push(br);
  }

  let mergedPrs = null;
  let ghUnavailableReason = '';
  if (unmerged.length > 0) {
    try {
      const bin = ghBin || resolveGhBin();
      const ghEnv = buildChildEnv(resolveGhAccountEnv(githubAccount));
      const res = spawnSync(
        bin,
        [
          'pr',
          'list',
          '--state',
          'merged',
          '--base',
          safeBase,
          '--json',
          'state,headRefName,baseRefName,headRefOid',
          '--limit',
          '200',
        ],
        { cwd: workspaceDir, env: ghEnv, encoding: 'utf8', timeout: 12000 },
      );
      if (res.status === 0 && res.stdout) {
        const parsed = JSON.parse(res.stdout);
        mergedPrs = Array.isArray(parsed) ? parsed : null;
      } else {
        ghUnavailableReason = 'GitHub unavailable';
      }
    } catch (err) {
      ghUnavailableReason = err instanceof Error ? err.message : 'GitHub unavailable';
    }
  }

  const keptUnmerged = [];
  for (const br of unmerged) {
    if (worktreeSet.has(br)) {
      keptUnmerged.push(br);
      keptReasons[br] = 'checked out in an active worktree';
      continue;
    }
    if (!mergedPrs) {
      keptUnmerged.push(br);
      keptReasons[br] = ghUnavailableReason || 'GitHub unavailable';
      continue;
    }
    const localSha = String(runGit(workspaceDir, ['rev-parse', br]).stdout || '').trim();
    const match =
      mergedPrs.find(
        (pr) =>
          pr &&
          String(pr.headRefName || '').trim() === br &&
          String(pr.baseRefName || '').trim() === safeBase &&
          String(pr.headRefOid || '').trim().toLowerCase() === localSha.toLowerCase(),
      ) ||
      mergedPrs.find(
        (pr) =>
          pr &&
          String(pr.headRefName || '').trim() === br &&
          String(pr.baseRefName || '').trim() === safeBase,
      );
    if (
      match &&
      isSafeToDeleteSquashMergedBranch({
        prState: match.state,
        prBase: match.baseRefName,
        expectedBase: safeBase,
        prHeadSha: match.headRefOid,
        localBranchSha: localSha,
        isWorktreeBranch: worktreeSet.has(br),
        isCurrentBranch: br === currentBranch,
        isBaseBranch: br === safeBase || br === 'main' || br === 'master',
      })
    ) {
      const del = runGit(workspaceDir, ['update-ref', '-d', `refs/heads/${br}`, localSha]);
      if (del.status === 0) {
        deletedBranches.push(br);
        continue;
      }
    }
    keptUnmerged.push(br);
    keptReasons[br] = match
      ? 'local branch has newer commits than merged PR'
      : `no merged PR into ${safeBase}`;
  }

  const unmergedDetails = keptUnmerged.map((name) => ({
    name,
    reason: keptReasons[name] || 'unmerged',
    lastCommitDate: metaMap[name]?.lastCommitDate || '',
    lastCommitSubject: metaMap[name]?.lastCommitSubject || '',
    hasRemote: Boolean(metaMap[name]?.hasRemote),
  }));

  return {
    ok: true,
    baseBranch: safeBase,
    deletedBranches,
    unmergedBranches: keptUnmerged,
    keptReasons,
    unmergedDetails,
  };
}

/**
 * Force-deletes ONLY the unmerged local branches explicitly checked and confirmed by the user.
 * Requires `confirmed: true` and refuses to delete current branch, `baseBranch`, `main`, `master`,
 * or any branch checked out in a worktree.
 * @param {string} workspaceDir
 * @param {string[]} branchNames
 * @param {{ baseBranch?: string, confirmed?: boolean }} [opts]
 */
export function discardLocalBranches(
  workspaceDir,
  branchNames,
  { baseBranch = 'main', confirmed = false } = {},
) {
  if (!confirmed) {
    return {
      ok: false,
      deletedBranches: [],
      failed: [],
      error: 'Explicit confirmation required before force-deleting unmerged branches.',
    };
  }
  const unique = Array.from(
    new Set(
      (Array.isArray(branchNames) ? branchNames : [])
        .map((b) => String(b || '').trim())
        .filter(Boolean),
    ),
  );
  if (unique.length === 0) {
    return { ok: false, deletedBranches: [], failed: [], error: 'No branches selected.' };
  }
  const deletedBranches = [];
  const failed = [];
  for (const br of unique) {
    const res = discardLocalBranch(workspaceDir, br, { baseBranch });
    if (res.ok) deletedBranches.push(br);
    else failed.push({ branch: br, error: res.error || 'Could not discard branch.' });
  }
  return {
    ok: failed.length === 0,
    deletedBranches,
    failed,
    error: failed.length > 0 ? failed.map((f) => `${f.branch}: ${f.error}`).join('; ') : '',
  };
}

/**
 * Checks if the currently checked-out branch's PR was merged on GitHub.
 * When merged into `baseBranch` AND the working tree is clean, switches to `baseBranch`,
 * runs `git pull --ff-only`, `git fetch --prune`, and safely deletes the merged local branch.
 * @param {string} workspaceDir
 * @param {{ baseBranch?: string, githubAccount?: string, ghBin?: string }} [opts]
 */
export function postMergeAutoSync(
  workspaceDir,
  { baseBranch = 'main', githubAccount = '', ghBin = '' } = {},
) {
  const safeBase = String(baseBranch || 'main').trim() || 'main';
  const curRes = runGit(workspaceDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const currentBranch = String(curRes.stdout || '').trim();
  if (!currentBranch || currentBranch === 'HEAD' || currentBranch === safeBase || currentBranch === 'main' || currentBranch === 'master') {
    return { ok: true, synced: false, reason: 'Already on base branch.' };
  }
  const statusRes = runGit(workspaceDir, ['status', '--porcelain'], 4000);
  if (statusRes.status !== 0 || String(statusRes.stdout || '').trim().length > 0) {
    return { ok: true, synced: false, reason: 'Working tree has uncommitted changes — skipped auto-sync.' };
  }
  try {
    const bin = ghBin || resolveGhBin();
    const ghEnv = buildChildEnv(resolveGhAccountEnv(githubAccount));
    const viewRes = spawnSync(
      bin,
      ['pr', 'view', currentBranch, '--json', 'state,baseRefName,headRefOid,mergeCommit'],
      { cwd: workspaceDir, env: ghEnv, encoding: 'utf8', timeout: 10000 },
    );
    if (viewRes.status !== 0 || !viewRes.stdout) {
      return { ok: true, synced: false, reason: 'No merged PR detected for current branch.' };
    }
    const pr = JSON.parse(viewRes.stdout);
    const prState = String(pr?.state || '').toUpperCase();
    const prBase = String(pr?.baseRefName || '').trim();
    if (prState !== 'MERGED' || prBase !== safeBase) {
      return { ok: true, synced: false, reason: 'PR is not merged into base branch.' };
    }
    const coRes = runGit(workspaceDir, ['checkout', safeBase], 10000);
    if (coRes.status !== 0) {
      return { ok: false, synced: false, reason: formatSanitizedGitError(coRes, `Failed to checkout ${safeBase}.`) };
    }
    runGit(workspaceDir, ['pull', '--ff-only', 'origin', safeBase], 20000);
    runGit(workspaceDir, ['fetch', '--prune'], 15000);
    const cleaned = cleanSquashMergedBranches(workspaceDir, {
      baseBranch: safeBase,
      githubAccount,
      ghBin: bin,
      prune: false,
    });
    return {
      ok: true,
      synced: true,
      previousBranch: currentBranch,
      baseBranch: safeBase,
      deletedBranches: cleaned.deletedBranches,
    };
  } catch (err) {
    return { ok: false, synced: false, reason: err instanceof Error ? err.message : 'Auto-sync failed.' };
  }
}

/**
 * Explicitly discards a SINGLE unmerged local branch (`git branch -D`) after user confirmation.
 * Hard guards: never deletes the current branch, base branch, `main`/`master`, or any worktree branch.
 *
 * @param {string} workspaceDir
 * @param {string} branchName
 * @param {{ baseBranch?: string }} [opts]
 */
export function discardLocalBranch(workspaceDir, branchName, { baseBranch = 'main' } = {}) {
  const br = String(branchName || '').trim();
  const safeBase = String(baseBranch || 'main').trim() || 'main';
  if (!br || br.startsWith('-') || /\s|\.\.|~|\^|:|\\|\?|\*|\[/.test(br)) {
    return { ok: false, branch: br, error: 'Invalid branch name.' };
  }
  if (br === safeBase || br === 'main' || br === 'master') {
    return { ok: false, branch: br, error: `Refusing to delete protected branch "${br}".` };
  }
  const currentBranch = String(runGit(workspaceDir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout || '').trim();
  if (br === currentBranch) {
    return { ok: false, branch: br, error: `Switch off "${br}" before discarding it.` };
  }
  const worktreeSet = new Set(listWorktreeBranches(workspaceDir));
  if (worktreeSet.has(br)) {
    return { ok: false, branch: br, error: `Branch "${br}" is checked out in an active worktree.` };
  }
  const del = runGit(workspaceDir, ['branch', '-D', br]);
  if (del.status !== 0) {
    return {
      ok: false,
      branch: br,
      error: (del.stderr || del.stdout || `Could not discard "${br}".`).trim().slice(0, 260),
    };
  }
  return { ok: true, branch: br };
}

/**
 * Signs a single GitHub account out of `gh` on this machine (`--user <login>`).
 * Strictly validates `login` against `VALID_GH_LOGIN_RE` to prevent flag injection.
 */
export function logoutGithubAccount(login, { ghBin = '' } = {}) {
  const clean = String(login || '').trim().replace(/^@/, '');
  if (!clean || !VALID_GH_LOGIN_RE.test(clean)) {
    return { ok: false, login: clean, error: 'Invalid GitHub username.' };
  }
  const res = spawnSync(ghBin || resolveGhBin(), ['auth', 'logout', '--hostname', 'github.com', '--user', clean], {
    env: buildChildEnv(),
    encoding: 'utf8',
    timeout: 15000,
    input: 'Y\n',
  });
  ghStateCache = { checkedAt: 0, installed: false, authenticated: false, login: '', accounts: [] };
  if (res.status !== 0) {
    return {
      ok: false,
      login: clean,
      error: (res.stderr || res.stdout || `Could not sign out @${clean}.`).trim().slice(0, 260),
    };
  }
  return { ok: true, login: clean };
}

/** @type {{ child: import('node:child_process').ChildProcess | null, status: 'idle' | 'pending' | 'completed' | 'failed' | 'cancelled', code: string, verificationUrl: string, scopes: string[], output: string, error: string, message: string, startedAt: number }} */
let ghWebLoginSession = {
  child: null,
  status: 'idle',
  code: '',
  verificationUrl: '',
  scopes: ['workflow'],
  output: '',
  error: '',
  message: '',
  startedAt: 0,
};

function serializeGhWebLoginSession() {
  return {
    ok: ghWebLoginSession.status !== 'failed',
    status: ghWebLoginSession.status,
    started: ghWebLoginSession.status === 'pending',
    code: ghWebLoginSession.code,
    verificationUrl: ghWebLoginSession.verificationUrl,
    scopes: ghWebLoginSession.scopes,
    message: ghWebLoginSession.message,
    error: ghWebLoginSession.error,
  };
}

/**
 * Returns the live status (one-time device code, verification URL, completion state)
 * of the active or most recent `gh auth login --web` session.
 */
export function getGithubWebLoginStatus() {
  return serializeGhWebLoginSession();
}

/**
 * Cancels any running `gh auth login --web` browser/device-code session.
 */
export function cancelGithubWebLogin() {
  const child = ghWebLoginSession.child;
  if (child) {
    try {
      if (child.pid) killProcessTree(child.pid);
    } catch {
      // best effort cleanup
    }
  }
  ghWebLoginSession = {
    child: null,
    status: 'cancelled',
    code: '',
    verificationUrl: '',
    scopes: ['workflow'],
    output: '',
    error: '',
    message: 'GitHub sign-in cancelled.',
    startedAt: 0,
  };
  return serializeGhWebLoginSession();
}

/**
 * Launches `gh auth login --web` non-blockingly with `--scopes workflow` so the user
 * sees the one-time device code, can open the browser, and PipeGravity detects completion.
 */
export function startGithubWebLogin({ ghBin = resolveGhBin(), openBrowser = true } = {}) {
  if (ghWebLoginSession.child && ghWebLoginSession.status === 'pending') {
    return serializeGhWebLoginSession();
  }
  ghWebLoginSession = {
    child: null,
    status: 'pending',
    code: '',
    verificationUrl: '',
    scopes: ['workflow'],
    output: '',
    error: '',
    message: 'Waiting for GitHub sign-in…',
    startedAt: Date.now(),
  };

  try {
    const child = spawn(
      ghBin,
      ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--scopes', 'workflow', '--web'],
      {
        env: buildChildEnv({ GH_PROMPT_DISABLED: '0', ...(openBrowser ? {} : { BROWSER: 'echo' }) }),
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    ghWebLoginSession.child = child;
    let sentEnter = false;

    const handleChunk = (chunk) => {
      ghWebLoginSession.output += String(chunk || '');
      const parsed = parseGhDeviceLoginOutput(ghWebLoginSession.output);
      if (parsed.code) ghWebLoginSession.code = parsed.code;
      if (parsed.verificationUrl) ghWebLoginSession.verificationUrl = parsed.verificationUrl;
      if (parsed.code) {
        ghWebLoginSession.message = `Enter code ${parsed.code} in your browser to finish signing in (requests workflow scope).`;
      }
      if (!sentEnter && /press enter/i.test(ghWebLoginSession.output)) {
        sentEnter = true;
        try {
          child.stdin?.write('\n');
        } catch {
          // ignore closed stdin
        }
      }
    };

    child.stdout?.on('data', handleChunk);
    child.stderr?.on('data', handleChunk);
    child.on('error', (err) => {
      if (ghWebLoginSession.child !== child) return;
      ghWebLoginSession.child = null;
      ghWebLoginSession.status = 'failed';
      ghWebLoginSession.error = err instanceof Error ? err.message : 'Failed to start `gh auth login --web`.';
      ghWebLoginSession.message = ghWebLoginSession.error;
    });
    child.on('close', (exitCode) => {
      if (ghWebLoginSession.child !== child) return;
      ghWebLoginSession.child = null;
      ghStateCache = { checkedAt: 0, installed: false, authenticated: false, login: '', accounts: [] };
      if (ghWebLoginSession.status === 'cancelled') return;
      if (exitCode === 0) {
        ghWebLoginSession.status = 'completed';
        ghWebLoginSession.error = '';
        ghWebLoginSession.message = 'GitHub sign-in completed with workflow scope.';
      } else {
        ghWebLoginSession.status = 'failed';
        const errText = ghWebLoginSession.output.trim().slice(-260);
        ghWebLoginSession.error = errText || `gh auth login exited with code ${exitCode}.`;
        ghWebLoginSession.message = ghWebLoginSession.error;
      }
    });

    ghStateCache = { checkedAt: 0, installed: false, authenticated: false, login: '', accounts: [] };
    return serializeGhWebLoginSession();
  } catch (err) {
    ghWebLoginSession.child = null;
    ghWebLoginSession.status = 'failed';
    ghWebLoginSession.error = err instanceof Error ? err.message : 'Failed to start `gh auth login --web`.';
    ghWebLoginSession.message = ghWebLoginSession.error;
    return serializeGhWebLoginSession();
  }
}
