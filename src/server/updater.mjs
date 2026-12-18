// SPDX-License-Identifier: AGPL-3.0-only
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcessAsync } from './git-ops.mjs';
import { UPSTREAM_REPO_SLUG, UPSTREAM_REPO_URL } from './upstream-contribute.mjs';

const RELEASES_API_URL = `https://api.github.com/repos/${UPSTREAM_REPO_SLUG}/releases/latest`;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

let cachedUpdateInfo = null;
let cachedAt = 0;

/**
 * Compares two semantic versions (e.g. "0.3.3" vs "v0.3.4").
 * Returns 1 if `a > b`, -1 if `a < b`, 0 if equal.
 */
export function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const na = pa[i] || 0;
    const nb = pb[i] || 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

export function getCachedUpdateInfo(currentVersion) {
  if (cachedUpdateInfo && cachedUpdateInfo.currentVersion === currentVersion) {
    return cachedUpdateInfo;
  }
  return {
    ok: false,
    checked: false,
    currentVersion,
    latestVersion: currentVersion,
    updateAvailable: false,
    releaseUrl: `${UPSTREAM_REPO_URL}/releases`,
    checkedAt: '',
    error: '',
  };
}

/**
 * Privacy-safe, zero-telemetry check against GitHub's public `releases/latest` endpoint.
 */
export async function checkForPluginUpdate(
  currentVersion,
  { force = false, fetchImpl = globalThis.fetch } = {},
) {
  const now = Date.now();
  if (
    !force &&
    cachedUpdateInfo &&
    cachedUpdateInfo.currentVersion === currentVersion &&
    now - cachedAt < CACHE_TTL_MS
  ) {
    return cachedUpdateInfo;
  }

  const fallback = {
    ok: false,
    checked: true,
    currentVersion,
    latestVersion: currentVersion,
    updateAvailable: false,
    releaseUrl: `${UPSTREAM_REPO_URL}/releases`,
    checkedAt: new Date(now).toISOString(),
    error: '',
  };

  if (typeof fetchImpl !== 'function') {
    return { ...fallback, error: 'Fetch API unavailable in this Node runtime.' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetchImpl(RELEASES_API_URL, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `PipeGravity/${currentVersion}`,
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ...fallback, error: `GitHub Releases check returned HTTP ${res.status}.` };
    }
    const data = await res.json();
    const rawTag = String(data?.tag_name || '').trim();
    const latestVersion = rawTag.replace(/^v/i, '') || currentVersion;
    const updateAvailable = compareSemver(latestVersion, currentVersion) > 0;
    const info = {
      ok: true,
      checked: true,
      currentVersion,
      latestVersion,
      updateAvailable,
      releaseUrl:
        typeof data?.html_url === 'string' && data.html_url.startsWith('https://')
          ? data.html_url
          : `${UPSTREAM_REPO_URL}/releases/tag/v${latestVersion}`,
      checkedAt: new Date(now).toISOString(),
      error: '',
    };
    cachedUpdateInfo = info;
    cachedAt = now;
    return info;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ...fallback, error: `Offline or unreachable (${msg.slice(0, 120)}).` };
  } finally {
    clearTimeout(timer);
  }
}

function copyDirSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dest, ent.name);
    if (ent.isDirectory()) {
      copyDirSync(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

/**
 * Downloads the latest GitHub Release `pipegravity.zip`, verifies its SHA-256 checksum
 * against `SHA256SUMS.txt`, and installs it into `~/.gemini/config/plugins/pipegravity`
 * without touching `${PLUGIN_DATA}` user settings.
 */
export async function installLatestPluginUpdate(
  currentVersion,
  {
    targetPluginDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'pipegravity'),
    fetchImpl = globalThis.fetch,
  } = {},
) {
  const info = await checkForPluginUpdate(currentVersion, { force: true, fetchImpl });
  if (!info.ok) {
    return { ok: false, updated: false, error: info.error || 'Could not check GitHub Releases.', updateInfo: info };
  }
  if (!info.updateAvailable) {
    return {
      ok: true,
      updated: false,
      latestVersion: info.latestVersion,
      message: `PipeGravity v${currentVersion} is already up to date.`,
      updateInfo: info,
    };
  }

  const tag = `v${info.latestVersion}`;
  const baseDownload = `${UPSTREAM_REPO_URL}/releases/download/${tag}`;
  const zipUrl = `${baseDownload}/pipegravity.zip`;
  const sumsUrl = `${baseDownload}/SHA256SUMS.txt`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-update-'));
  let stagingDir = '';
  let backupDir = '';
  const downloadController = new AbortController();
  const downloadTimer = setTimeout(() => downloadController.abort(), 45000);
  try {
    const [zipRes, sumsRes] = await Promise.all([
      fetchImpl(zipUrl, {
        headers: { 'User-Agent': `PipeGravity/${currentVersion}` },
        signal: downloadController.signal,
      }),
      fetchImpl(sumsUrl, {
        headers: { 'User-Agent': `PipeGravity/${currentVersion}` },
        signal: downloadController.signal,
      }),
    ]);

    if (!zipRes.ok) {
      return {
        ok: false,
        updated: false,
        error: `Could not download pipegravity.zip for ${tag} (HTTP ${zipRes.status}).`,
        updateInfo: info,
      };
    }

    const zipBuf = Buffer.from(await zipRes.arrayBuffer());
    const actualSha = crypto.createHash('sha256').update(zipBuf).digest('hex');

    if (!sumsRes.ok) {
      return {
        ok: false,
        updated: false,
        error: `Could not download SHA256SUMS.txt for ${tag} (HTTP ${sumsRes.status}). Aborting unverified update.`,
        updateInfo: info,
      };
    }

    const sumsText = await sumsRes.text();
    const match = sumsText.match(/^([a-f0-9]{64})\s+\*?pipegravity\.zip$/im);
    if (!match) {
      return {
        ok: false,
        updated: false,
        error: `SHA256SUMS.txt for ${tag} did not contain a checksum for pipegravity.zip. Aborting update.`,
        updateInfo: info,
      };
    }
    if (match[1].toLowerCase() !== actualSha.toLowerCase()) {
      return {
        ok: false,
        updated: false,
        error: 'SHA-256 checksum verification failed for downloaded release archive.',
        updateInfo: info,
      };
    }

    const zipFile = path.join(tmpDir, 'pipegravity.zip');
    const extractDir = path.join(tmpDir, 'extracted');
    fs.writeFileSync(zipFile, zipBuf);
    fs.mkdirSync(extractDir, { recursive: true });

    let extractRes =
      process.platform === 'win32'
        ? await runProcessAsync(
            'powershell',
            [
              '-NoProfile',
              '-Command',
              `Expand-Archive -Path '${zipFile.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
            ],
            { cwd: tmpDir, timeoutMs: 30000 },
          )
        : await runProcessAsync('unzip', ['-q', '-o', zipFile, '-d', extractDir], {
            cwd: tmpDir,
            timeoutMs: 30000,
          });

    // Fallback to Python 3 zipfile on minimal Linux containers without `unzip`
    if (process.platform !== 'win32' && extractRes.status !== 0) {
      extractRes = await runProcessAsync(
        'python3',
        ['-m', 'zipfile', '-e', zipFile, extractDir],
        { cwd: tmpDir, timeoutMs: 30000 },
      );
    }

    if (extractRes.status !== 0) {
      return {
        ok: false,
        updated: false,
        error: extractRes.stderr || 'Failed to extract pipegravity.zip.',
        updateInfo: info,
      };
    }

    const payloadDir = fs.existsSync(path.join(extractDir, 'pipegravity', 'plugin.json'))
      ? path.join(extractDir, 'pipegravity')
      : extractDir;

    if (!fs.existsSync(path.join(payloadDir, 'plugin.json'))) {
      return {
        ok: false,
        updated: false,
        error: 'Downloaded archive is missing plugin.json.',
        updateInfo: info,
      };
    }

    const parentDir = path.dirname(targetPluginDir);
    fs.mkdirSync(parentDir, { recursive: true });
    const stamp = Date.now();
    stagingDir = path.join(parentDir, `.pipegravity-update-${stamp}`);
    backupDir = path.join(parentDir, `.pipegravity-backup-${stamp}`);
    copyDirSync(payloadDir, stagingDir);

    const hadExisting = fs.existsSync(targetPluginDir);
    if (hadExisting) {
      fs.renameSync(targetPluginDir, backupDir);
    }
    try {
      fs.renameSync(stagingDir, targetPluginDir);
      stagingDir = '';
    } catch (swapErr) {
      if (hadExisting && fs.existsSync(backupDir) && !fs.existsSync(targetPluginDir)) {
        try {
          fs.renameSync(backupDir, targetPluginDir);
          backupDir = '';
        } catch {
          // best-effort rollback
        }
      }
      throw swapErr;
    }
    if (backupDir && fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
      backupDir = '';
    }

    const updatedInfo = {
      ...info,
      updateAvailable: false,
      currentVersion: info.latestVersion,
    };
    cachedUpdateInfo = updatedInfo;
    cachedAt = Date.now();

    return {
      ok: true,
      updated: true,
      latestVersion: info.latestVersion,
      message: `Updated PipeGravity to v${info.latestVersion}! Refresh pipegravity_pipegravity in ... → MCP Servers (or restart Antigravity) to activate.`,
      updateInfo: updatedInfo,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      updated: false,
      error: isAbort
        ? 'Timed out downloading the release archive after 45s. Please retry.'
        : err instanceof Error
          ? err.message
          : String(err),
      updateInfo: info,
    };
  } finally {
    clearTimeout(downloadTimer);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (stagingDir && fs.existsSync(stagingDir)) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
    if (backupDir && fs.existsSync(backupDir) && fs.existsSync(targetPluginDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  }
}
