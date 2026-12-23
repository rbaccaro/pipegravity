// SPDX-License-Identifier: Apache-2.0
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { buildChildEnv, IS_WINDOWS, killProcessTree, pathToFileUri } from './platform.mjs';

const VALID_GCP_EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

let gcloudCache = { checkedAt: 0, installed: false };
let gcloudRefreshInFlight = false;

function refreshGcloudCliAsync() {
  if (gcloudRefreshInFlight) return;
  gcloudRefreshInFlight = true;
  void runGcloudAsync(['--version'], { timeoutMs: 2500 })
    .then((res) => {
      gcloudCache = { checkedAt: Date.now(), installed: Boolean(res.ok) };
    })
    .catch(() => {
      gcloudCache = { ...gcloudCache, checkedAt: Date.now() };
    })
    .finally(() => {
      gcloudRefreshInFlight = false;
    });
}

function probeGcloudCli() {
  const now = Date.now();
  if (gcloudCache.checkedAt > 0) {
    if (now - gcloudCache.checkedAt < 30000) {
      return { installed: gcloudCache.installed };
    }
    // Stale-while-revalidate: never block passive status polls with spawnSync
    refreshGcloudCliAsync();
    return { installed: gcloudCache.installed };
  }

  let installed = false;
  try {
    const ver = IS_WINDOWS
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'gcloud', '--version'], {
          env: buildChildEnv(),
          encoding: 'utf8',
          timeout: 2000,
          windowsHide: true,
        })
      : spawnSync('gcloud', ['--version'], {
          env: buildChildEnv(),
          encoding: 'utf8',
          timeout: 2000,
        });
    installed = ver.status === 0;
  } catch {
    installed = false;
  }

  gcloudCache = { checkedAt: now, installed };
  return { installed };
}

/**
 * Builds per-workspace CLOUDSDK_* child-process environment overrides without ever
 * mutating global `gcloud config` state.
 *
 * @param {{ gcpAccount?: string, gcpProjectId?: string, gcpRegion?: string } | null | undefined} cloudConfig
 * @returns {Record<string, string>}
 */
export function buildCloudStepEnv(cloudConfig, { stageUrl = '', prodUrl = '' } = {}) {
  const env = {};
  const account = String(cloudConfig?.gcpAccount || '').trim();
  const projectId = String(cloudConfig?.gcpProjectId || '').trim();
  const region = String(cloudConfig?.gcpRegion || '').trim();
  const stageService = String(cloudConfig?.stageService || '').trim();
  const prodService = String(cloudConfig?.prodService || '').trim();
  const cleanStageUrl = String(stageUrl || '').trim();
  const cleanProdUrl = String(prodUrl || '').trim();
  if (account) env.CLOUDSDK_CORE_ACCOUNT = account;
  if (projectId) env.CLOUDSDK_CORE_PROJECT = projectId;
  if (region) env.CLOUDSDK_RUN_REGION = region;
  if (stageService) env.PIPEGRAVITY_STAGE_SERVICE = stageService;
  if (prodService) env.PIPEGRAVITY_PROD_SERVICE = prodService;
  if (cleanStageUrl) env.PIPEGRAVITY_STAGE_URL = cleanStageUrl;
  if (cleanProdUrl) env.PIPEGRAVITY_PROD_URL = cleanProdUrl;
  return env;
}

/**
 * Parses `gcloud auth list --format=json --quiet` output into normalized account items.
 * @param {string} rawStdout
 * @returns {Array<{ account: string, status: string, active: boolean }>}
 */
export function parseGcloudAuthListJson(rawStdout) {
  const text = String(rawStdout || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    const out = [];
    for (const item of parsed) {
      const account = String(item?.account || '').trim();
      if (!account || seen.has(account)) continue;
      seen.add(account);
      const status = String(item?.status || '').trim().toUpperCase();
      out.push({
        account,
        status: status || 'INACTIVE',
        active: status === 'ACTIVE',
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Parses `gcloud projects list --format="json(projectId,name)" --quiet` output.
 * @param {string} rawStdout
 * @returns {Array<{ projectId: string, name: string }>}
 */
export function parseGcloudProjectsListJson(rawStdout) {
  const text = String(rawStdout || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    const out = [];
    for (const item of parsed) {
      const projectId = String(item?.projectId || '').trim();
      if (!projectId || seen.has(projectId)) continue;
      seen.add(projectId);
      const name = String(item?.name || projectId).trim();
      out.push({ projectId, name });
    }
    out.sort((a, b) => a.projectId.localeCompare(b.projectId));
    return out;
  } catch {
    return [];
  }
}

/**
 * Detects expired, revoked, or reauth-required Google Cloud OAuth tokens from gcloud output.
 * @param {string} stderr
 * @param {string} [stdout]
 * @returns {boolean}
 */
export function detectGcloudReauthRequired(stderr, stdout = '') {
  const combined = `${String(stderr || '')}\n${String(stdout || '')}`;
  return /(?:reauthentication failed|reauth(?:enticate)?|invalid_grant|invalid_rapt|RefreshError|refreshing your current auth tokens|run:\s*\$?\s*gcloud auth login|not logged in|no credentialed accounts|UNAUTHENTICATED)/i.test(
    combined,
  );
}

function spawnGcloudChild(args, { extraEnv = {}, gcloudBin = 'gcloud' } = {}) {
  const env = buildChildEnv(extraEnv);
  if (IS_WINDOWS && (gcloudBin === 'gcloud' || /\.(?:cmd|bat)$/i.test(gcloudBin))) {
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', gcloudBin, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  }
  return spawn(gcloudBin, args, {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: !IS_WINDOWS,
    windowsHide: true,
  });
}

function isGcloudMissingOutput(errCode, stderr = '') {
  if (errCode === 'ENOENT') return true;
  if (IS_WINDOWS && /is not recognized as an internal or external command/i.test(String(stderr || ''))) {
    return true;
  }
  return false;
}

export function isTransientGcloudError(stderr = '', stdout = '') {
  const combined = `${String(stderr || '')}\n${String(stdout || '')}`;
  return /\b(?:ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UNAVAILABLE|DEADLINE_EXCEEDED|socket hang up|temporary failure in name resolution|connection reset by peer|SSL: UNEXPECTED_EOF_WHILE_READING)\b/i.test(
    combined,
  );
}

function runGcloudAsyncOnce(args, { extraEnv = {}, timeoutMs = 15000, gcloudBin = 'gcloud' } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let finished = false;
    let timer = null;

    let child;
    try {
      child = spawnGcloudChild(args, { extraEnv, gcloudBin });
    } catch (err) {
      resolve({
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: err.message,
        notInstalled: isGcloudMissingOutput(err.code, err.message),
      });
      return;
    }

    const done = (result) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    timer = setTimeout(() => {
      killProcessTree(child);
      done({
        ok: false,
        exitCode: 124,
        stdout,
        stderr: `${stderr}\nTimed out waiting for gcloud command after ${Math.round(timeoutMs / 1000)}s.`.trim(),
        timedOut: true,
      });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      done({
        ok: false,
        exitCode: 1,
        stdout,
        stderr: err.message,
        notInstalled: isGcloudMissingOutput(err.code, err.message),
      });
    });
    child.on('close', (code) => {
      const missingOnWin = code !== 0 && isGcloudMissingOutput(null, stderr);
      done({
        ok: code === 0,
        exitCode: code ?? 1,
        stdout,
        stderr,
        ...(missingOnWin ? { notInstalled: true } : {}),
      });
    });
  });
}

async function runGcloudAsync(
  args,
  { extraEnv = {}, timeoutMs = 15000, gcloudBin = 'gcloud', allowRetry = false } = {},
) {
  const first = await runGcloudAsyncOnce(args, { extraEnv, timeoutMs, gcloudBin });
  if (
    first.ok ||
    !allowRetry ||
    first.notInstalled ||
    first.timedOut ||
    !isTransientGcloudError(first.stderr, first.stdout)
  ) {
    return first;
  }
  const jitterMs = 800 + Math.floor(Math.random() * 400);
  await new Promise((r) => setTimeout(r, jitterMs));
  return runGcloudAsyncOnce(args, { extraEnv, timeoutMs, gcloudBin });
}

/**
 * Reads the currently deployed immutable container image for a Cloud Run service so
 * Production promotions can reuse Staging's already-built image without rebuilding.
 * Returns `''` gracefully on missing CLI, permissions error, or timeout.
 */
export async function describeCloudRunServiceImage({
  service = '',
  projectId = '',
  region = '',
  account = '',
  gcloudBin = 'gcloud',
  timeoutMs = 8000,
} = {}) {
  const cleanService = String(service || '').trim();
  const cleanProject = String(projectId || '').trim();
  const cleanRegion = String(region || '').trim();
  const cleanAccount = String(account || '').trim();
  if (!cleanService || !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(cleanService)) return '';
  const args = [
    'run',
    'services',
    'describe',
    cleanService,
    '--platform=managed',
    '--format=value(spec.template.spec.containers[0].image)',
    '--quiet',
  ];
  if (cleanProject) args.push(`--project=${cleanProject}`);
  if (cleanRegion) args.push(`--region=${cleanRegion}`);
  if (cleanAccount && VALID_GCP_EMAIL_RE.test(cleanAccount)) {
    args.push(`--account=${cleanAccount}`);
  }
  const extraEnv = buildCloudStepEnv({
    gcpAccount: cleanAccount,
    gcpProjectId: cleanProject,
    gcpRegion: cleanRegion,
  });
  const res = await runGcloudAsync(args, { extraEnv, timeoutMs, gcloudBin, allowRetry: true });
  if (!res.ok) return '';
  const image = String(res.stdout || '').trim().split(/\r?\n/)[0]?.trim() || '';
  return /^[A-Za-z0-9./:@_-]+$/.test(image) ? image : '';
}

/**
 * Lists all locally credentialed `gcloud` accounts without mutating global active account.
 */
export async function listGcloudAccounts({ gcloudBin = 'gcloud' } = {}) {
  const res = await runGcloudAsync(['auth', 'list', '--format=json', '--quiet'], {
    timeoutMs: 12000,
    gcloudBin,
    allowRetry: true,
  });
  if (res.notInstalled) {
    return {
      ok: false,
      gcloudInstalled: false,
      accounts: [],
      reauthRequired: false,
      error: 'Google Cloud CLI (gcloud) is not installed on this machine.',
    };
  }
  if (!res.ok) {
    const reauthRequired = detectGcloudReauthRequired(res.stderr, res.stdout);
    return {
      ok: false,
      gcloudInstalled: true,
      accounts: [],
      reauthRequired,
      error: (res.stderr || 'Failed to list Google Cloud accounts.').trim().slice(0, 400),
    };
  }
  return {
    ok: true,
    gcloudInstalled: true,
    accounts: parseGcloudAuthListJson(res.stdout),
    reauthRequired: false,
  };
}

/**
 * Lists accessible GCP projects for a specific Google account without mutating global gcloud state.
 * @param {string} account
 */
export async function listGcloudProjects(account, { gcloudBin = 'gcloud' } = {}) {
  const cleanAccount = String(account || '').trim();
  if (!cleanAccount || !VALID_GCP_EMAIL_RE.test(cleanAccount)) {
    return {
      ok: false,
      gcloudInstalled: true,
      account: cleanAccount,
      projects: [],
      reauthRequired: false,
      error: 'Select a valid Google account email first.',
    };
  }

  const res = await runGcloudAsync(
    [
      'projects',
      'list',
      `--account=${cleanAccount}`,
      '--limit=100',
      '--format=json(projectId,name)',
      '--quiet',
    ],
    {
      extraEnv: { CLOUDSDK_CORE_ACCOUNT: cleanAccount },
      timeoutMs: 20000,
      gcloudBin,
      allowRetry: true,
    },
  );

  if (res.notInstalled) {
    return {
      ok: false,
      gcloudInstalled: false,
      account: cleanAccount,
      projects: [],
      reauthRequired: false,
      error: 'Google Cloud CLI (gcloud) is not installed on this machine.',
    };
  }

  if (!res.ok) {
    const reauthRequired = detectGcloudReauthRequired(res.stderr, res.stdout);
    return {
      ok: false,
      gcloudInstalled: true,
      account: cleanAccount,
      projects: [],
      reauthRequired,
      error: reauthRequired
        ? `Session expired for ${cleanAccount}. Click "+ Add / Re-auth Google Account" to sign in again.`
        : (res.stderr || `Could not list GCP projects for ${cleanAccount}.`).trim().slice(0, 400),
    };
  }

  return {
    ok: true,
    gcloudInstalled: true,
    account: cleanAccount,
    projects: parseGcloudProjectsListJson(res.stdout),
    reauthRequired: false,
  };
}

let activeGcloudLogin = null;

const GCLOUD_OAUTH_URL_RE = /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?[^\s"'<>]+/i;

/**
 * Extracts the Google OAuth browser sign-in URL emitted by `gcloud auth login` so users
 * can copy and paste it into an Incognito window or a different browser profile.
 * @param {string} text
 * @returns {string}
 */
export function extractGcloudAuthUrl(text) {
  const m = String(text || '').match(GCLOUD_OAUTH_URL_RE);
  return m ? m[0].replace(/[),.;]+$/, '') : '';
}

/**
 * Revokes/removes a locally credentialed Google account (`gcloud auth revoke <email> --quiet`)
 * without mutating other signed-in accounts.
 * @param {string} account
 * @param {{ gcloudBin?: string }} [opts]
 */
export async function revokeGcloudAccount(account, { gcloudBin = 'gcloud' } = {}) {
  const cleanAccount = String(account || '').trim();
  if (!cleanAccount || !VALID_GCP_EMAIL_RE.test(cleanAccount)) {
    return {
      ok: false,
      gcloudInstalled: true,
      accounts: [],
      reauthRequired: false,
      error: 'Select a valid Google account email to remove.',
    };
  }

  const res = await runGcloudAsync(['auth', 'revoke', cleanAccount, '--quiet'], {
    timeoutMs: 15000,
    gcloudBin,
  });
  if (res.notInstalled) {
    return {
      ok: false,
      gcloudInstalled: false,
      accounts: [],
      reauthRequired: false,
      error: 'Google Cloud CLI (gcloud) is not installed on this machine.',
    };
  }

  const listRes = await listGcloudAccounts({ gcloudBin });
  const remaining = listRes.accounts || [];
  if (!res.ok) {
    return {
      ok: false,
      gcloudInstalled: listRes.gcloudInstalled !== false,
      account: cleanAccount,
      accounts: remaining,
      reauthRequired: false,
      error:
        (res.stderr || res.stdout || `Could not remove ${cleanAccount} from local gcloud accounts.`)
          .trim()
          .slice(0, 400),
    };
  }

  for (const key of Array.from(cloudResourcesCache.keys())) {
    if (key.startsWith(`${cleanAccount}::`)) {
      cloudResourcesCache.delete(key);
    }
  }

  return {
    ok: true,
    gcloudInstalled: true,
    account: cleanAccount,
    revokedAccount: cleanAccount,
    accounts: remaining,
    reauthRequired: false,
    message: `Removed ${cleanAccount} from local Google Cloud accounts.`,
  };
}

/**
 * Terminates any active background `gcloud auth login` browser session and its child tree.
 */
export async function cancelGcloudLogin() {
  if (!activeGcloudLogin) {
    return {
      ok: true,
      status: 'idle',
      gcloudInstalled: true,
      accounts: [],
      reauthRequired: false,
      message: 'No active Google Cloud sign-in session.',
    };
  }

  const session = activeGcloudLogin;
  session.cancelled = true;
  if (session.timer) {
    clearTimeout(session.timer);
    session.timer = null;
  }
  if (session.child) {
    killProcessTree(session.child);
    session.child = null;
  }

  if (session.finalizingPromise) {
    await Promise.race([
      session.finalizingPromise,
      new Promise((r) => setTimeout(r, 1500)),
    ]);
  }

  session.status = 'cancelled';
  const result = {
    ok: true,
    status: 'cancelled',
    loginId: session.loginId,
    gcloudInstalled: true,
    account: session.requestedAccount,
    accounts: session.beforeAccounts,
    reauthRequired: false,
    message: 'Cancelled Google Cloud sign-in.',
  };
  session.result = result;
  return result;
}

/**
 * Returns the current status of a background `gcloud auth login` session without blocking MCP RPCs.
 */
export async function getGcloudLoginStatus({ loginId = '' } = {}) {
  const cleanId = String(loginId || '').trim();
  if (!activeGcloudLogin || (cleanId && activeGcloudLogin.loginId !== cleanId)) {
    return {
      ok: true,
      status: 'idle',
      gcloudInstalled: true,
      accounts: [],
      reauthRequired: false,
      message: 'No active Google Cloud sign-in session.',
    };
  }

  if (activeGcloudLogin.finalizingPromise) {
    return await activeGcloudLogin.finalizingPromise;
  }
  if (activeGcloudLogin.result) {
    return activeGcloudLogin.result;
  }

  return {
    ok: true,
    status: 'pending',
    loginId: activeGcloudLogin.loginId,
    authUrl: activeGcloudLogin.authUrl || '',
    gcloudInstalled: true,
    account: activeGcloudLogin.requestedAccount,
    accounts: activeGcloudLogin.beforeAccounts,
    reauthRequired: false,
    message: 'Waiting for Google sign-in in your browser…',
  };
}

/**
 * Starts browser sign-in in the background (`--no-activate`) so MCP `tools/call` returns
 * in milliseconds and never hits Antigravity Host's 3m0s gRPC `context deadline exceeded` ceiling.
 *
 * @param {string} [account]
 * @param {{ gcloudBin?: string, timeoutMs?: number, earlySettleMs?: number }} [opts]
 */
export async function startGcloudLogin(
  account = '',
  { gcloudBin = 'gcloud', timeoutMs = 300_000, earlySettleMs = 250 } = {},
) {
  const cleanAccount = String(account || '').trim();
  if (cleanAccount && !VALID_GCP_EMAIL_RE.test(cleanAccount)) {
    return {
      ok: false,
      status: 'failed',
      gcloudInstalled: true,
      accounts: [],
      reauthRequired: false,
      error: 'Invalid Google account email format.',
    };
  }

  if (activeGcloudLogin && activeGcloudLogin.status === 'pending') {
    if (
      activeGcloudLogin.requestedAccount === cleanAccount &&
      activeGcloudLogin.gcloudBin === gcloudBin
    ) {
      return {
        ok: true,
        status: 'pending',
        loginId: activeGcloudLogin.loginId,
        authUrl: activeGcloudLogin.authUrl || '',
        gcloudInstalled: true,
        account: cleanAccount,
        accounts: activeGcloudLogin.beforeAccounts,
        reauthRequired: false,
        message:
          'Google sign-in is already open in your browser — complete sign-in there or click Cancel.',
      };
    }
    await cancelGcloudLogin();
  }

  const beforeRes = await listGcloudAccounts({ gcloudBin });
  if (!beforeRes.gcloudInstalled) {
    return {
      ok: false,
      status: 'failed',
      gcloudInstalled: false,
      accounts: [],
      reauthRequired: false,
      error: beforeRes.error || 'Google Cloud CLI (gcloud) is not installed on this machine.',
    };
  }

  const beforeAccounts = beforeRes.accounts || [];
  const beforeSet = new Set(beforeAccounts.map((a) => a.account));

  const args = ['auth', 'login'];
  if (cleanAccount) args.push(cleanAccount);
  args.push('--no-activate', '--update-adc', '--quiet');

  let child;
  try {
    child = spawnGcloudChild(args, { gcloudBin });
  } catch (err) {
    return {
      ok: false,
      status: 'failed',
      gcloudInstalled: !isGcloudMissingOutput(err.code, err.message),
      accounts: beforeAccounts,
      reauthRequired: false,
      error: isGcloudMissingOutput(err.code, err.message)
        ? 'Google Cloud CLI (gcloud) is not installed on this machine.'
        : err.message || 'Could not launch Google Cloud sign-in.',
    };
  }

  const session = {
    loginId: crypto.randomUUID(),
    requestedAccount: cleanAccount,
    gcloudBin,
    startedAt: Date.now(),
    beforeAccounts,
    beforeSet,
    status: 'pending',
    cancelled: false,
    timedOut: false,
    child,
    timer: null,
    stdout: '',
    stderr: '',
    authUrl: '',
    result: null,
    finalizingPromise: null,
  };
  activeGcloudLogin = session;

  let resolveEarlyExit;
  const earlyExitPromise = new Promise((resolve) => {
    resolveEarlyExit = resolve;
  });

  const finalizeOnce = (exitCode, spawnErr = null) => {
    if (session.finalizingPromise) return session.finalizingPromise;
    if (session.timer) {
      clearTimeout(session.timer);
      session.timer = null;
    }
    session.child = null;

    session.finalizingPromise = (async () => {
      if (spawnErr && isGcloudMissingOutput(spawnErr.code, spawnErr.message)) {
        session.status = 'failed';
        session.result = {
          ok: false,
          status: 'failed',
          loginId: session.loginId,
          gcloudInstalled: false,
          accounts: [],
          reauthRequired: false,
          error: 'Google Cloud CLI (gcloud) is not installed on this machine.',
        };
        return session.result;
      }

      if (session.cancelled) {
        session.status = 'cancelled';
        session.result = {
          ok: true,
          status: 'cancelled',
          loginId: session.loginId,
          gcloudInstalled: true,
          account: cleanAccount,
          accounts: beforeAccounts,
          reauthRequired: false,
          message: 'Cancelled Google Cloud sign-in.',
        };
        return session.result;
      }

      const accountsRes = await listGcloudAccounts({ gcloudBin });
      const latestAccounts = accountsRes.accounts || beforeAccounts;

      if (exitCode !== 0 || session.timedOut || spawnErr) {
        session.status = 'failed';
        const errMsg = session.timedOut
          ? `Timed out waiting for Google sign-in in browser after ${Math.round(timeoutMs / 1000)}s. Click "+ Add" to try again.`
          : (spawnErr?.message || session.stderr || 'Google Cloud sign-in did not complete.')
              .trim()
              .slice(0, 400);
        session.result = {
          ok: false,
          status: 'failed',
          loginId: session.loginId,
          gcloudInstalled: accountsRes.gcloudInstalled !== false,
          account: cleanAccount,
          accounts: latestAccounts,
          reauthRequired: detectGcloudReauthRequired(session.stderr, session.stdout),
          error: errMsg,
        };
        return session.result;
      }

      const loggedInMatch = `${session.stderr}\n${session.stdout}`.match(
        /logged in as \[([^\]]+@[^\]]+)\]/i,
      );
      const newlyAdded = latestAccounts.find((a) => !beforeSet.has(a.account))?.account || '';
      const signedInAccount =
        cleanAccount || (loggedInMatch ? loggedInMatch[1].trim() : '') || newlyAdded;

      let projects = [];
      let projectsError = '';
      let reauthRequired = false;
      if (signedInAccount) {
        const projRes = await listGcloudProjects(signedInAccount, { gcloudBin });
        if (projRes.ok) {
          projects = projRes.projects || [];
        } else {
          projectsError = projRes.error || '';
          reauthRequired = Boolean(projRes.reauthRequired);
        }
      }

      session.status = 'completed';
      session.result = {
        ok: true,
        status: 'completed',
        loginId: session.loginId,
        gcloudInstalled: true,
        account: signedInAccount,
        signedInAccount,
        accounts: latestAccounts,
        projects,
        projectsError,
        reauthRequired,
        message: signedInAccount
          ? `Signed in ${signedInAccount} (without changing global gcloud active account).`
          : 'Signed in Google account (without changing global gcloud active account).',
      };
      return session.result;
    })().finally(() => {
      resolveEarlyExit();
    });

    resolveEarlyExit();
    return session.finalizingPromise;
  };

  session.timer = setTimeout(() => {
    session.timedOut = true;
    if (session.child) {
      killProcessTree(session.child);
    }
    void finalizeOnce(124);
  }, timeoutMs);
  if (typeof session.timer.unref === 'function') session.timer.unref();

  const captureAuthUrl = (text) => {
    if (session.authUrl) return;
    const found = extractGcloudAuthUrl(text);
    if (found) session.authUrl = found;
  };

  child.stdout?.on('data', (chunk) => {
    const s = String(chunk);
    if (session.stdout.length < 16384) {
      session.stdout += s;
    }
    captureAuthUrl(session.stdout);
  });
  child.stderr?.on('data', (chunk) => {
    const s = String(chunk);
    if (session.stderr.length < 16384) {
      session.stderr += s;
    }
    captureAuthUrl(session.stderr);
  });
  child.on('error', (err) => {
    void finalizeOnce(1, err);
  });
  child.on('close', (code) => {
    void finalizeOnce(code ?? 1);
  });

  await Promise.race([
    earlyExitPromise,
    new Promise((r) => setTimeout(r, Math.max(0, earlySettleMs))),
  ]);

  if (session.finalizingPromise) {
    return await session.finalizingPromise;
  }

  return {
    ok: true,
    status: 'pending',
    loginId: session.loginId,
    authUrl: session.authUrl || '',
    gcloudInstalled: true,
    account: cleanAccount,
    accounts: beforeAccounts,
    reauthRequired: false,
    message:
      'Opening Google sign-in in your browser — complete sign-in there or copy the sign-in link for a clean browser profile.',
  };
}

/**
 * Launches browser sign-in to add or re-authenticate a Google account side by side
 * (`--no-activate`) so global `gcloud` active account is never changed.
 * @param {string} [account]
 * @param {{ background?: boolean, gcloudBin?: string, timeoutMs?: number }} [opts]
 */
export async function loginGcloudAccount(
  account = '',
  { background = false, gcloudBin = 'gcloud', timeoutMs = 150_000 } = {},
) {
  const started = await startGcloudLogin(account, { gcloudBin, timeoutMs });
  if (background || started.status !== 'pending') {
    return started;
  }
  const deadline = Date.now() + timeoutMs + 5000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    const st = await getGcloudLoginStatus({ loginId: started.loginId });
    if (st.status !== 'pending') return st;
  }
  return cancelGcloudLogin();
}

const VALID_GCP_PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/**
 * Creates a new GCP project strictly under the selected Google account without mutating
 * global `gcloud config`.
 * @param {string} account
 * @param {string} projectId
 * @param {string} [projectName]
 */
export async function createGcloudProject(
  account,
  projectId,
  projectName = '',
  { gcloudBin = 'gcloud' } = {},
) {
  const cleanAccount = String(account || '').trim();
  const cleanId = String(projectId || '').trim().toLowerCase();
  const cleanName = String(projectName || cleanId)
    .replace(/["&|<>^%\r\n]/g, '')
    .trim()
    .slice(0, 30);

  if (!cleanAccount || !VALID_GCP_EMAIL_RE.test(cleanAccount)) {
    return {
      ok: false,
      gcloudInstalled: true,
      account: cleanAccount,
      projects: [],
      reauthRequired: false,
      error: 'Select a valid Google account email first.',
    };
  }
  if (!VALID_GCP_PROJECT_ID_RE.test(cleanId)) {
    return {
      ok: false,
      gcloudInstalled: true,
      account: cleanAccount,
      projects: [],
      reauthRequired: false,
      error:
        'Project ID must be 6–30 characters, start with a lowercase letter, and contain only lowercase letters, digits, and hyphens.',
    };
  }

  const args = ['projects', 'create', cleanId, `--account=${cleanAccount}`, '--quiet'];
  if (cleanName) args.push(`--name=${cleanName}`);

  const res = await runGcloudAsync(args, {
    extraEnv: { CLOUDSDK_CORE_ACCOUNT: cleanAccount },
    timeoutMs: 45000,
    gcloudBin,
  });

  if (res.notInstalled) {
    return {
      ok: false,
      gcloudInstalled: false,
      account: cleanAccount,
      projects: [],
      reauthRequired: false,
      error: 'Google Cloud CLI (gcloud) is not installed on this machine.',
    };
  }

  if (!res.ok) {
    const reauthRequired = detectGcloudReauthRequired(res.stderr, res.stdout);
    return {
      ok: false,
      gcloudInstalled: true,
      account: cleanAccount,
      projects: [],
      reauthRequired,
      error: reauthRequired
        ? `Session expired for ${cleanAccount}. Click "+ Add / Re-auth Google Account" to sign in again.`
        : (res.stderr || `Could not create GCP project "${cleanId}".`).trim().slice(0, 400),
    };
  }

  const listRes = await listGcloudProjects(cleanAccount, { gcloudBin });
  const projects = listRes.ok ? listRes.projects : [{ projectId: cleanId, name: cleanName || cleanId }];
  return {
    ok: true,
    gcloudInstalled: true,
    account: cleanAccount,
    createdProjectId: cleanId,
    projects,
    reauthRequired: false,
    message: `Created GCP project "${cleanId}" under ${cleanAccount}.`,
  };
}

function hasAnyFile(workspaceDir, relCandidates) {
  for (const rel of relCandidates) {
    try {
      if (fs.existsSync(path.join(workspaceDir, rel))) return rel;
    } catch {
      // continue
    }
  }
  return null;
}

/**
 * Inspects quality tooling (ESLint, Biome, Oxlint, Ruff, TypeScript, Playwright, Unit Tests)
 * and cloud deployment/backend integrations (Google Cloud Run, Firebase Hosting/App Hosting,
 * Vercel, Cloudflare, Netlify, Fly.io, Supabase, Prisma, Drizzle).
 */
export function inspectCloudAndQuality(workspaceDir, pkgJson = null) {
  const scripts = pkgJson?.scripts && typeof pkgJson.scripts === 'object' ? pkgJson.scripts : {};
  const allDeps = {
    ...(pkgJson?.dependencies || {}),
    ...(pkgJson?.devDependencies || {}),
  };

  // 1. Linters & Typecheckers
  const linters = [];
  const hasTsconfig = Boolean(hasAnyFile(workspaceDir, ['tsconfig.json']));
  const biomeCfg = hasAnyFile(workspaceDir, ['biome.json', 'biome.jsonc']);
  const eslintCfg = hasAnyFile(workspaceDir, [
    'eslint.config.js',
    'eslint.config.mjs',
    'eslint.config.ts',
    '.eslintrc.json',
    '.eslintrc.js',
    '.eslintrc.cjs',
    '.eslintrc.yml',
    '.eslintrc',
  ]);
  const oxlintCfg = hasAnyFile(workspaceDir, ['.oxlintrc.json', 'oxlint.json']);
  const ruffCfg = hasAnyFile(workspaceDir, ['ruff.toml', '.ruff.toml']);
  let pyprojectText = '';
  const pyprojectPath = path.join(workspaceDir, 'pyproject.toml');
  if (fs.existsSync(pyprojectPath)) {
    try {
      pyprojectText = fs.readFileSync(pyprojectPath, 'utf8');
    } catch {
      pyprojectText = '';
    }
  }

  if (hasTsconfig || allDeps.typescript) linters.push('TypeScript');
  if (biomeCfg || allDeps['@biomejs/biome']) linters.push('Biome');
  if (eslintCfg || allDeps.eslint) linters.push('ESLint');
  if (oxlintCfg || allDeps.oxlint) linters.push('Oxlint');
  if (!linters.length && scripts.lint) linters.push('Lint');
  if (ruffCfg || /\[tool\.ruff\]/i.test(pyprojectText)) linters.push('Ruff');
  if (fs.existsSync(path.join(workspaceDir, 'go.mod'))) linters.push('Go Vet');
  if (fs.existsSync(path.join(workspaceDir, 'Cargo.toml'))) linters.push('Cargo Check');

  // 2. Playwright E2E
  const playwrightCfg = hasAnyFile(workspaceDir, [
    'playwright.config.ts',
    'playwright.config.mts',
    'playwright.config.js',
    'playwright.config.mjs',
  ]);
  const hasPlaywrightDep = Boolean(
    allDeps['@playwright/test'] || allDeps.playwright || playwrightCfg,
  );
  const pwReportIndex = path.join(workspaceDir, 'playwright-report', 'index.html');
  const hasPwReport = fs.existsSync(pwReportIndex);

  // 3. Unit Test Runner
  let unitTestTool = null;
  if (allDeps.vitest || hasAnyFile(workspaceDir, ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js'])) {
    unitTestTool = 'Vitest';
  } else if (allDeps.jest || hasAnyFile(workspaceDir, ['jest.config.js', 'jest.config.ts'])) {
    unitTestTool = 'Jest';
  } else if (/pytest/i.test(pyprojectText) || fs.existsSync(path.join(workspaceDir, 'pytest.ini'))) {
    unitTestTool = 'Pytest';
  } else if (fs.existsSync(path.join(workspaceDir, 'go.mod'))) {
    unitTestTool = 'Go Test';
  } else if (scripts.test) {
    unitTestTool = 'Tests';
  }

  // 4. Firebase & Google Cloud + Agnostic Cloud Targets
  let firebaseProjectId = '';
  let hasFirebaseHosting = false;
  let hasFirebaseAppHosting = Boolean(hasAnyFile(workspaceDir, ['apphosting.yaml', 'apphosting.emulator.yaml']));
  const firebasercPath = path.join(workspaceDir, '.firebaserc');
  if (fs.existsSync(firebasercPath)) {
    try {
      const rc = JSON.parse(fs.readFileSync(firebasercPath, 'utf8'));
      firebaseProjectId = String(rc?.projects?.default || '').trim();
    } catch {
      // ignore
    }
  }
  const firebaseJsonPath = path.join(workspaceDir, 'firebase.json');
  const hasFirebaseJson = fs.existsSync(firebaseJsonPath);
  if (hasFirebaseJson) {
    try {
      const fb = JSON.parse(fs.readFileSync(firebaseJsonPath, 'utf8'));
      if (fb && typeof fb === 'object') {
        if ('hosting' in fb) hasFirebaseHosting = true;
        if ('apphosting' in fb) hasFirebaseAppHosting = true;
      }
    } catch {
      // ignore
    }
  }

  const gcloud = probeGcloudCli();
  const cloudRunMarker = hasAnyFile(workspaceDir, [
    'cloudbuild.yaml',
    'cloudbuild.yml',
    'service.yaml',
    'Dockerfile',
    'Procfile',
  ]);
  const scriptsText = Object.values(scripts).join(' ');
  const mentionsCloudRun = /gcloud\s+(?:alpha\s+|beta\s+)?run\s+deploy/i.test(scriptsText);

  const hasVercel = Boolean(hasAnyFile(workspaceDir, ['vercel.json', '.vercel/project.json']));
  const hasCloudflare = Boolean(hasAnyFile(workspaceDir, ['wrangler.toml', 'wrangler.jsonc', 'wrangler.json']));
  const hasNetlify = Boolean(hasAnyFile(workspaceDir, ['netlify.toml']));
  const hasFly = Boolean(hasAnyFile(workspaceDir, ['fly.toml']));

  let activeProvider = 'none';
  let providerLabel = '';
  if (hasFirebaseAppHosting) {
    activeProvider = 'firebase-apphosting';
    providerLabel = 'Firebase App Hosting';
  } else if (hasFirebaseHosting) {
    activeProvider = 'firebase-hosting';
    providerLabel = 'Firebase Hosting';
  } else if (mentionsCloudRun || cloudRunMarker) {
    activeProvider = 'google-cloud-run';
    providerLabel = 'Google Cloud Run';
  } else if (hasVercel) {
    activeProvider = 'vercel';
    providerLabel = 'Vercel';
  } else if (hasCloudflare) {
    activeProvider = 'cloudflare';
    providerLabel = 'Cloudflare';
  } else if (hasNetlify) {
    activeProvider = 'netlify';
    providerLabel = 'Netlify';
  } else if (hasFly) {
    activeProvider = 'fly';
    providerLabel = 'Fly.io';
  }

  // 5. Backend / Data Layer Indicators + Non-Secret Config Data Target Inspection
  const backends = [];
  let dataTargetProjectId = '';
  let dataTargetDatabaseId = '';
  const dataTargetSources = [];

  if (fs.existsSync(path.join(workspaceDir, 'supabase', 'config.toml')) || allDeps['@supabase/supabase-js']) {
    backends.push('Supabase');
    dataTargetSources.push('Supabase');
  }
  if (fs.existsSync(path.join(workspaceDir, 'firestore.rules')) || allDeps.firebase || allDeps['firebase-admin']) {
    backends.push('Firebase');
  }
  if (fs.existsSync(path.join(workspaceDir, 'prisma', 'schema.prisma')) || allDeps['@prisma/client']) {
    backends.push('Prisma');
    dataTargetSources.push('Prisma');
  }
  if (hasAnyFile(workspaceDir, ['drizzle.config.ts', 'drizzle.config.js']) || allDeps['drizzle-orm']) {
    backends.push('Drizzle');
    dataTargetSources.push('Drizzle');
  }
  const appletCfgPath = path.join(workspaceDir, 'firebase-applet-config.json');
  if (fs.existsSync(appletCfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(appletCfgPath, 'utf8'));
      const pid = String(cfg?.projectId || '').trim();
      const dbId = String(cfg?.firestoreDatabaseId || '').trim();
      if (pid) dataTargetProjectId = pid;
      if (dbId) dataTargetDatabaseId = dbId;
      dataTargetSources.push('firebase-applet-config.json');
    } catch {
      // ignore malformed config
    }
  }
  if (!dataTargetProjectId && firebaseProjectId) {
    dataTargetProjectId = firebaseProjectId;
    dataTargetSources.push('.firebaserc');
  }

  return {
    linters,
    hasBiome: Boolean(biomeCfg || allDeps['@biomejs/biome']),
    hasEslint: Boolean(eslintCfg || allDeps.eslint),
    hasOxlint: Boolean(oxlintCfg || allDeps.oxlint),
    hasTsconfig,
    hasRuff: Boolean(ruffCfg || /\[tool\.ruff\]/i.test(pyprojectText)),
    playwright: {
      configured: hasPlaywrightDep,
      configFile: playwrightCfg,
      reportUri: hasPwReport ? pathToFileUri(pwReportIndex) : null,
    },
    unitTest: {
      configured: Boolean(unitTestTool),
      tool: unitTestTool,
    },
    cloud: {
      activeProvider,
      providerLabel,
      gcloud: {
        installed: gcloud.installed,
        projectId: '',
        hasCloudRunConfig: Boolean(cloudRunMarker || mentionsCloudRun),
      },
      firebase: {
        configured: Boolean(hasFirebaseJson || firebaseProjectId || hasFirebaseAppHosting),
        projectId: firebaseProjectId,
        hasHosting: hasFirebaseHosting,
        hasAppHosting: hasFirebaseAppHosting,
      },
      backends,
      dataTargets: {
        projectId: dataTargetProjectId,
        databaseId: dataTargetDatabaseId,
        sources: dataTargetSources,
      },
    },
  };
}

const VALID_GCP_READ_PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,63}$/;
const VALID_GCP_REGION_RE = /^[A-Za-z0-9-]{2,40}$/;
const CLOUD_RESOURCES_CACHE_TTL_MS = 60_000;
const cloudResourcesCache = new Map();

/**
 * Clears the in-memory GCP resource discovery cache (for tests or forced refresh).
 */
export function clearGcloudResourcesCache() {
  cloudResourcesCache.clear();
}

function extractLocationFromResourceName(name) {
  const m = String(name || '').match(/\/locations\/([^/]+)\//i);
  return m ? m[1] : '';
}

function extractShortResourceName(name) {
  const text = String(name || '').trim();
  if (!text) return '';
  const parts = text.split('/');
  return parts[parts.length - 1] || text;
}

/**
 * Parses `gcloud run domain-mappings list --platform=managed --format=json --quiet` output.
 * @param {string} rawStdout
 * @returns {Array<{ domain: string, serviceName: string, region: string }>}
 */
export function parseGcloudRunDomainMappingsJson(rawStdout) {
  const text = String(rawStdout || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    const out = [];
    for (const item of parsed) {
      const domain = String(item?.metadata?.name || item?.domain || '').trim();
      const serviceName = String(item?.spec?.routeName || item?.serviceName || '').trim();
      if (!domain || !serviceName) continue;
      const region = String(
        item?.metadata?.labels?.['cloud.googleapis.com/location'] ||
          item?.region ||
          extractLocationFromResourceName(item?.metadata?.selfLink || ''),
      ).trim();
      const key = `${domain.toLowerCase()}::${serviceName}::${region}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ domain, serviceName, region });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Sorts custom domains so apex / shorter non-`www.` domains precede `www.` variants
 * (e.g., `example.com` before `www.example.com`).
 * @param {string[]} domains
 * @returns {string[]}
 */
export function sortCustomDomains(domains) {
  const unique = Array.from(
    new Set((Array.isArray(domains) ? domains : []).map((d) => String(d || '').trim()).filter(Boolean)),
  );
  return unique.sort((a, b) => {
    const aWww = /^www\./i.test(a) ? 1 : 0;
    const bWww = /^www\./i.test(b) ? 1 : 0;
    if (aWww !== bWww) return aWww - bWww;
    const aDots = a.split('.').length;
    const bDots = b.split('.').length;
    if (aDots !== bDots) return aDots - bDots;
    if (a.length !== b.length) return a.length - b.length;
    return a.localeCompare(b);
  });
}

/**
 * Parses `gcloud run services list --platform=managed --format=json --quiet` output.
 * @param {string} rawStdout
 * @param {Array<{ domain: string, serviceName: string, region: string }>} [domainMappings]
 * @returns {Array<{ name: string, region: string, url: string, customDomains: string[], latestReadyRevision: string, updatedAt: string }>}
 */
export function parseGcloudRunServicesJson(rawStdout, domainMappings = []) {
  const text = String(rawStdout || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    const mappings = Array.isArray(domainMappings) ? domainMappings : [];
    const seen = new Set();
    const out = [];
    for (const item of parsed) {
      const rawName = String(item?.metadata?.name || item?.name || '').trim();
      const name = extractShortResourceName(rawName);
      if (!name) continue;
      const region = String(
        item?.metadata?.labels?.['cloud.googleapis.com/location'] ||
          item?.region ||
          extractLocationFromResourceName(rawName) ||
          extractLocationFromResourceName(item?.metadata?.selfLink || ''),
      ).trim();
      const key = `${name}::${region}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const url = String(
        item?.status?.url || item?.status?.address?.url || item?.uri || item?.url || '',
      ).trim();
      const latestReadyRevision = extractShortResourceName(
        item?.status?.latestReadyRevisionName ||
          item?.latestReadyRevision ||
          item?.status?.latestCreatedRevisionName ||
          '',
      );
      const readyCond = Array.isArray(item?.status?.conditions)
        ? item.status.conditions.find((c) => c?.type === 'Ready') || item.status.conditions[0]
        : null;
      const updatedAt = String(
        item?.updateTime ||
          readyCond?.lastTransitionTime ||
          item?.metadata?.creationTimestamp ||
          '',
      ).trim();

      const customDomains = sortCustomDomains(
        mappings
          .filter((m) => m.serviceName === name && (!m.region || !region || m.region === region))
          .map((m) => m.domain),
      );

      out.push({
        name,
        region,
        url,
        customDomains,
        latestReadyRevision,
        updatedAt,
      });
    }
    out.sort((a, b) => a.name.localeCompare(b.name) || a.region.localeCompare(b.region));
    return out;
  } catch {
    return [];
  }
}

/**
 * Parses `gcloud run jobs list --format=json --quiet` output.
 * @param {string} rawStdout
 * @returns {Array<{ name: string, region: string, latestExecution: string, status: string }>}
 */
export function parseGcloudRunJobsJson(rawStdout) {
  const text = String(rawStdout || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    const out = [];
    for (const item of parsed) {
      const rawName = String(item?.metadata?.name || item?.name || '').trim();
      const name = extractShortResourceName(rawName);
      if (!name) continue;
      const region = String(
        item?.metadata?.labels?.['cloud.googleapis.com/location'] ||
          item?.region ||
          extractLocationFromResourceName(rawName) ||
          extractLocationFromResourceName(item?.metadata?.selfLink || ''),
      ).trim();
      const key = `${name}::${region}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const latestExecObj = item?.status?.latestCreatedExecution || item?.latestCreatedExecution || null;
      const latestExecution = extractShortResourceName(
        typeof latestExecObj === 'string'
          ? latestExecObj
          : latestExecObj?.name || item?.latestExecution || '',
      );
      const readyCond = Array.isArray(item?.status?.conditions)
        ? item.status.conditions.find((c) => c?.type === 'Ready') || item.status.conditions[0]
        : null;
      const status = String(
        latestExecObj?.completionStatus ||
          item?.status?.completionStatus ||
          (readyCond?.status === 'True'
            ? 'READY'
            : readyCond?.reason || readyCond?.status || '') ||
          item?.state ||
          'READY',
      )
        .trim()
        .replace(/^EXECUTION_/, '');

      out.push({
        name,
        region,
        latestExecution,
        status: status || 'READY',
      });
    }
    out.sort((a, b) => a.name.localeCompare(b.name) || a.region.localeCompare(b.region));
    return out;
  } catch {
    return [];
  }
}

/**
 * Parses `gcloud sql instances list --format=json --quiet` output into read-only metadata
 * (strictly zero credentials, passwords, or certificates).
 * @param {string} rawStdout
 * @returns {Array<{ name: string, region: string, databaseVersion: string, state: string, connectionName: string }>}
 */
export function parseGcloudSqlInstancesJson(rawStdout) {
  const text = String(rawStdout || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set();
    const out = [];
    for (const item of parsed) {
      const name = String(item?.name || '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push({
        name,
        region: String(item?.region || item?.gceZone || '').trim(),
        databaseVersion: String(item?.databaseVersion || '').trim(),
        state: String(item?.state || 'UNKNOWN').trim().toUpperCase(),
        connectionName: String(item?.connectionName || '').trim(),
      });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  } catch {
    return [];
  }
}

/**
 * Parses `firebase hosting:sites:list --project <projectId> --json --non-interactive` output.
 * @param {string} rawStdout
 * @param {string} [projectId]
 * @returns {Array<{ siteId: string, url: string, type: string }>}
 */
export function parseFirebaseHostingSitesJson(rawStdout, projectId = '') {
  const text = String(rawStdout || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    const rawSites = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.result?.sites)
        ? parsed.result.sites
        : Array.isArray(parsed?.sites)
          ? parsed.sites
          : [];
    const seen = new Set();
    const out = [];
    for (const site of rawSites) {
      const siteId = extractShortResourceName(site?.siteId || site?.name || '');
      if (!siteId || seen.has(siteId)) continue;
      seen.add(siteId);
      const url = String(site?.defaultUrl || site?.url || `https://${siteId}.web.app`).trim();
      const type = String(site?.type || (siteId === projectId ? 'DEFAULT_SITE' : 'USER_SITE')).trim();
      out.push({ siteId, url, type });
    }
    out.sort((a, b) => a.siteId.localeCompare(b.siteId));
    return out;
  } catch {
    return [];
  }
}

function classifyGcloudResourceError(label, res) {
  const combined = `${String(res?.stderr || '')}\n${String(res?.stdout || '')}`.trim();
  if (detectGcloudReauthRequired(res?.stderr, res?.stdout)) {
    return { reauthRequired: true, warning: '' };
  }
  if (/API .* not enabled|SERVICE_DISABLED|has not been used in project|is disabled/i.test(combined)) {
    return { reauthRequired: false, warning: `${label}: API not enabled in this project.` };
  }
  if (/PERMISSION_DENIED|does not have permission|forbidden|403/i.test(combined)) {
    return { reauthRequired: false, warning: `${label}: Missing IAM permission.` };
  }
  if (res?.timedOut) {
    return { reauthRequired: false, warning: `${label}: Request timed out.` };
  }
  const firstLine = combined.split(/\r?\n/).find((l) => l.trim()) || 'Unavailable.';
  return { reauthRequired: false, warning: `${label}: ${firstLine.slice(0, 160)}` };
}

/**
 * Discovers existing read-only Google Cloud (Cloud Run services, custom domain mappings,
 * Cloud Run jobs, Cloud SQL instances) and optional Firebase Hosting sites for a specific
 * `(account, projectId)` pair without ever mutating global `gcloud config` or `firebase use`.
 *
 * @param {{
 *   account: string,
 *   projectId: string,
 *   region?: string,
 *   workspacePath?: string,
 *   forceRefresh?: boolean,
 *   includeFirebase?: boolean,
 *   gcloudBin?: string,
 *   firebaseBin?: string,
 *   timeoutMs?: number,
 * }} opts
 */
const SYSTEM_SQL_DATABASES = new Set([
  'postgres',
  'template0',
  'template1',
  'mysql',
  'information_schema',
  'performance_schema',
  'sys',
  'cloudsqladmin',
]);

/**
 * Parses `gcloud firestore databases list --format=json --quiet` output.
 * @param {string} rawStdout
 */
export function parseGcloudFirestoreDatabasesJson(rawStdout) {
  const text = String(rawStdout || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    const out = [];
    for (const item of parsed) {
      const fullName = String(item?.name || '').trim();
      const dbId = fullName.includes('/databases/')
        ? fullName.split('/databases/').pop() || ''
        : fullName;
      if (!dbId) continue;
      out.push({
        id: `firestore:${dbId}`,
        name: dbId,
        location: String(item?.locationId || '').trim(),
        type: String(item?.type || 'FIRESTORE_NATIVE').trim(),
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

/**
 * Parses `gcloud sql databases list --instance=<inst> --format=json --quiet` output,
 * filtering out internal system databases (`postgres`, `template*`, `mysql`, etc.).
 * @param {string} rawStdout
 * @param {string} instanceName
 */
export function parseGcloudSqlDatabasesJson(rawStdout, instanceName = '') {
  const text = String(rawStdout || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    const out = [];
    for (const item of parsed) {
      const name = String(item?.name || '').trim();
      const inst = String(item?.instance || instanceName || '').trim();
      if (!name || !inst) continue;
      const lower = name.toLowerCase();
      if (SYSTEM_SQL_DATABASES.has(lower) || lower.startsWith('template')) continue;
      out.push({
        id: `sql:${inst}/${name}`,
        instance: inst,
        name,
        charset: String(item?.charset || '').trim(),
      });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  } catch {
    return [];
  }
}

export async function listGcloudProjectResources({
  account = '',
  projectId = '',
  region = '',
  workspacePath = '',
  forceRefresh = false,
  includeFirebase,
  gcloudBin = 'gcloud',
  firebaseBin = 'firebase',
  timeoutMs = 14000,
} = {}) {
  const cleanAccount = String(account || '').trim();
  const cleanProjectId = String(projectId || '').trim();
  const cleanRegion = String(region || '').trim();

  if (!cleanAccount || !VALID_GCP_EMAIL_RE.test(cleanAccount)) {
    return {
      ok: false,
      gcloudInstalled: true,
      account: cleanAccount,
      projectId: cleanProjectId,
      region: cleanRegion,
      services: [],
      jobs: [],
      sqlInstances: [],
      hostingSites: [],
      warnings: [],
      reauthRequired: false,
      error: 'Select a valid Google account email first.',
    };
  }
  if (!cleanProjectId || !VALID_GCP_READ_PROJECT_ID_RE.test(cleanProjectId)) {
    return {
      ok: false,
      gcloudInstalled: true,
      account: cleanAccount,
      projectId: cleanProjectId,
      region: cleanRegion,
      services: [],
      jobs: [],
      sqlInstances: [],
      hostingSites: [],
      warnings: [],
      reauthRequired: false,
      error: 'Select a valid GCP Project ID first.',
    };
  }
  if (cleanRegion && !VALID_GCP_REGION_RE.test(cleanRegion)) {
    return {
      ok: false,
      gcloudInstalled: true,
      account: cleanAccount,
      projectId: cleanProjectId,
      region: cleanRegion,
      services: [],
      jobs: [],
      sqlInstances: [],
      hostingSites: [],
      warnings: [],
      reauthRequired: false,
      error: 'Invalid GCP region format.',
    };
  }

  const hasFirebaseMarker =
    typeof includeFirebase === 'boolean'
      ? includeFirebase
      : Boolean(
          workspacePath &&
            (fs.existsSync(path.join(workspacePath, '.firebaserc')) ||
              fs.existsSync(path.join(workspacePath, 'firebase.json'))),
        );

  const cacheKey = `${cleanAccount}::${cleanProjectId}::${hasFirebaseMarker ? 'fb' : 'gcp'}`;
  const cached = cloudResourcesCache.get(cacheKey);
  if (!forceRefresh && cached && Date.now() - cached.cachedAt < CLOUD_RESOURCES_CACHE_TTL_MS) {
    return { ...cached.data, cached: true };
  }

  const extraEnv = buildCloudStepEnv({
    gcpAccount: cleanAccount,
    gcpProjectId: cleanProjectId,
    gcpRegion: cleanRegion,
  });
  const baseFlags = [
    `--account=${cleanAccount}`,
    `--project=${cleanProjectId}`,
    '--format=json',
    '--quiet',
  ];

  const probeTimeout = Math.max(3000, Math.min(15000, Number(timeoutMs) || 14000));

  const tasks = [
    runGcloudAsync(['run', 'services', 'list', '--platform=managed', ...baseFlags], {
      extraEnv,
      timeoutMs: probeTimeout,
      gcloudBin,
      allowRetry: true,
    }),
    runGcloudAsync(['run', 'jobs', 'list', ...baseFlags], {
      extraEnv,
      timeoutMs: probeTimeout,
      gcloudBin,
      allowRetry: true,
    }),
    runGcloudAsync(['sql', 'instances', 'list', ...baseFlags], {
      extraEnv,
      timeoutMs: probeTimeout,
      gcloudBin,
      allowRetry: true,
    }),
    runGcloudAsync(['firestore', 'databases', 'list', ...baseFlags], {
      extraEnv,
      timeoutMs: probeTimeout,
      gcloudBin,
      allowRetry: true,
    }),
  ];

  if (hasFirebaseMarker) {
    tasks.push(
      runGcloudAsync(
        ['hosting:sites:list', '--project', cleanProjectId, '--json', '--non-interactive'],
        {
          extraEnv,
          timeoutMs: Math.min(probeTimeout, 12000),
          gcloudBin: firebaseBin,
        },
      ),
    );
  }

  const settled = await Promise.allSettled(tasks);
  const unwrap = (idx) => {
    const entry = settled[idx];
    if (!entry) return null;
    if (entry.status === 'fulfilled') return entry.value;
    return { ok: false, exitCode: 1, stdout: '', stderr: String(entry.reason?.message || entry.reason || '') };
  };

  const servicesRes = unwrap(0);
  const jobsRes = unwrap(1);
  const sqlRes = unwrap(2);
  const firestoreRes = unwrap(3);
  const firebaseRes = hasFirebaseMarker ? unwrap(4) : null;

  if (servicesRes?.notInstalled && jobsRes?.notInstalled && sqlRes?.notInstalled) {
    return {
      ok: false,
      gcloudInstalled: false,
      account: cleanAccount,
      projectId: cleanProjectId,
      region: cleanRegion,
      services: [],
      jobs: [],
      sqlInstances: [],
      hostingSites: [],
      warnings: [],
      reauthRequired: false,
      error: 'Google Cloud CLI (gcloud) is not installed on this machine.',
    };
  }

  let reauthRequired = false;
  const warnings = [];

  let services = [];
  if (servicesRes?.ok) {
    const rawServices = parseGcloudRunServicesJson(servicesRes.stdout, []);
    const uniqueRegions = Array.from(
      new Set(
        [...rawServices.map((s) => s.region), ...(cleanRegion ? [cleanRegion] : [])].filter(
          (r) => r && VALID_GCP_REGION_RE.test(r),
        ),
      ),
    );

    const allDomainMappings = [];
    if (uniqueRegions.length > 0) {
      const domainSettled = await Promise.allSettled(
        uniqueRegions.map((reg) =>
          runGcloudAsync(
            [
              'beta',
              'run',
              'domain-mappings',
              'list',
              '--platform=managed',
              `--region=${reg}`,
              ...baseFlags,
            ],
            {
              extraEnv,
              timeoutMs: Math.min(probeTimeout, 10000),
              gcloudBin,
            },
          ).then((res) => ({ reg, res })),
        ),
      );
      for (const entry of domainSettled) {
        if (entry.status !== 'fulfilled') continue;
        const { reg, res } = entry.value;
        if (res?.ok) {
          const parsed = parseGcloudRunDomainMappingsJson(res.stdout).map((m) => ({
            ...m,
            region: m.region || reg,
          }));
          allDomainMappings.push(...parsed);
        } else if (res && detectGcloudReauthRequired(res.stderr, res.stdout)) {
          reauthRequired = true;
        }
        // Gracefully ignore missing `beta` component or domain-mapping API errors
      }
    }
    services = parseGcloudRunServicesJson(servicesRes.stdout, allDomainMappings);
  } else if (servicesRes) {
    const info = classifyGcloudResourceError('Cloud Run Services', servicesRes);
    if (info.reauthRequired) reauthRequired = true;
    else if (info.warning) warnings.push(info.warning);
  }

  let jobs = [];
  if (jobsRes?.ok) {
    jobs = parseGcloudRunJobsJson(jobsRes.stdout);
  } else if (jobsRes) {
    const info = classifyGcloudResourceError('Cloud Run Jobs', jobsRes);
    if (info.reauthRequired) reauthRequired = true;
    else if (info.warning) warnings.push(info.warning);
  }

  let sqlInstances = [];
  const sqlDatabases = [];
  if (sqlRes?.ok) {
    sqlInstances = parseGcloudSqlInstancesJson(sqlRes.stdout);
    const runnableSql = sqlInstances
      .filter((inst) => inst.name && (!inst.state || inst.state.toUpperCase() === 'RUNNABLE'))
      .slice(0, 6);
    if (runnableSql.length > 0) {
      const dbSettled = await Promise.allSettled(
        runnableSql.map((inst) =>
          runGcloudAsync(['sql', 'databases', 'list', `--instance=${inst.name}`, ...baseFlags], {
            extraEnv,
            timeoutMs: Math.min(probeTimeout, 10000),
            gcloudBin,
          }).then((res) => ({ instName: inst.name, res })),
        ),
      );
      for (const entry of dbSettled) {
        if (entry.status !== 'fulfilled') continue;
        const { instName, res } = entry.value;
        if (res?.ok) {
          sqlDatabases.push(...parseGcloudSqlDatabasesJson(res.stdout, instName));
        }
      }
    }
  } else if (sqlRes) {
    const info = classifyGcloudResourceError('Cloud SQL', sqlRes);
    if (info.reauthRequired) reauthRequired = true;
    else if (info.warning) warnings.push(info.warning);
  }

  let firestoreDatabases = [];
  if (firestoreRes?.ok) {
    firestoreDatabases = parseGcloudFirestoreDatabasesJson(firestoreRes.stdout);
  } else if (firestoreRes && detectGcloudReauthRequired(firestoreRes.stderr, firestoreRes.stdout)) {
    reauthRequired = true;
  }

  let hostingSites = [];
  if (firebaseRes?.ok) {
    hostingSites = parseFirebaseHostingSitesJson(firebaseRes.stdout, cleanProjectId);
  }
  // Firebase Hosting discovery is strictly optional — never fail the panel or trigger gcloud reauth if firebase CLI is absent/unauthed.

  if (reauthRequired) {
    return {
      ok: false,
      gcloudInstalled: true,
      account: cleanAccount,
      projectId: cleanProjectId,
      region: cleanRegion,
      services: [],
      jobs: [],
      sqlInstances: [],
      sqlDatabases: [],
      firestoreDatabases: [],
      hostingSites,
      warnings,
      reauthRequired: true,
      error: `Session expired for ${cleanAccount}. Click "Re-auth" to sign in again.`,
    };
  }

  const result = {
    ok: true,
    gcloudInstalled: true,
    account: cleanAccount,
    projectId: cleanProjectId,
    region: cleanRegion,
    services,
    jobs,
    sqlInstances,
    sqlDatabases,
    firestoreDatabases,
    hostingSites,
    warnings,
    reauthRequired: false,
    fetchedAt: new Date().toISOString(),
  };

  cloudResourcesCache.set(cacheKey, { cachedAt: Date.now(), data: result });
  return result;
}
