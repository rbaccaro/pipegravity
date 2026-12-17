#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  getStateFilePath,
  isAntigravityPluginRepo,
  isInstalledPluginCachePath,
  isUnboundWorkspaceDir,
  isValidDirectory,
  loadPersistedState,
  savePersistedState,
} from '../src/server/detector.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const REPO = 'rbaccaro/pipegravity';

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    stdio: 'inherit',
    ...opts,
  });
  if (res.status !== 0) {
    process.exit(res.status || 1);
  }
}

function capture(cmd, args) {
  const res = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8' });
  return {
    ok: res.status === 0,
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
  };
}

function sha256(filePath) {
  if (!fs.existsSync(filePath)) return '';
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

function printUsage() {
  console.log(`PipeGravity Fast Agentic Maintainer CLI

Commands:
  npm run maint:doctor                    Verify local plugin sync, clean stale state entries & show repo status
  npm run maint:pr -- "<title>"           Verify, push current branch, open PR & enable auto-squash-merge on green CI
  npm run maint:triage                    List open triage/agent-ready Issues & Pull Requests on ${REPO}
  npm run maint:test-pr -- <PR#>          Checkout PR #<PR#>, run npm run verify, and install locally
  npm run maint:release -- <patch|minor|major|X.Y.Z>
                                          Bump version across all manifests, run full verify + zip smoke check
`);
}

function cmdDoctor() {
  console.log(`\n=== [1/3] Local Persisted Workspace State Cleanup ===`);
  const statePath = getStateFilePath();
  if (fs.existsSync(statePath)) {
    const state = loadPersistedState(statePath);
    const cleanedRecent = state.recentWorkspaces.filter(
      (w) =>
        isValidDirectory(w) &&
        !isUnboundWorkspaceDir(w) &&
        !isInstalledPluginCachePath(w) &&
        !isAntigravityPluginRepo(w),
    );
    const nextLast =
      state.lastWorkspace &&
      isValidDirectory(state.lastWorkspace) &&
      !isUnboundWorkspaceDir(state.lastWorkspace) &&
      !isInstalledPluginCachePath(state.lastWorkspace) &&
      !isAntigravityPluginRepo(state.lastWorkspace)
        ? state.lastWorkspace
        : cleanedRecent[0] || null;

    for (const key of Object.keys(state.workspaceOverrides || {})) {
      const val = state.workspaceOverrides[key];
      if (
        !isValidDirectory(key) ||
        isInstalledPluginCachePath(key) ||
        !val ||
        Object.keys(val).length === 0
      ) {
        delete state.workspaceOverrides[key];
      }
    }
    for (const key of Object.keys(state.stepHistory || {})) {
      const val = state.stepHistory[key];
      if (
        !isValidDirectory(key) ||
        isInstalledPluginCachePath(key) ||
        isAntigravityPluginRepo(key) ||
        !val ||
        Object.keys(val).length === 0
      ) {
        delete state.stepHistory[key];
      }
    }

    state.lastWorkspace = nextLast;
    state.recentWorkspaces = cleanedRecent;
    savePersistedState(state, statePath);
    console.log(
      `✓ Cleaned ${statePath} (lastWorkspace: ${nextLast || 'none'}, recent valid apps: ${cleanedRecent.length})`,
    );
  } else {
    console.log(`✓ No state file at ${statePath} (clean).`);
  }

  console.log(`\n=== [2/3] Installed Plugin Bundle Sync Check ===`);
  const localUi = path.join(ROOT, 'ui', 'app.html');
  const installedUi = path.join(
    os.homedir(),
    '.gemini',
    'config',
    'plugins',
    'pipegravity',
    'ui',
    'app.html',
  );
  const localHash = sha256(localUi);
  const installedHash = sha256(installedUi);
  if (!installedHash) {
    console.log('! Global plugin not installed yet at ~/.gemini/config/plugins/pipegravity');
  } else if (localHash === installedHash) {
    console.log(`✓ Installed UI matches repo build (${localHash.slice(0, 12)}…)`);
  } else {
    console.log(
      `! Installed UI (${installedHash.slice(0, 12)}…) differs from repo (${localHash.slice(0, 12)}…) — run: bash scripts/install.sh --archive dist/pipegravity.zip`,
    );
  }

  console.log(`\n=== [3/3] Git & GitHub Status ===`);
  spawnSync('git', ['status', '--short', '-b'], { cwd: ROOT, stdio: 'inherit' });
  spawnSync('gh', ['pr', 'list', '--repo', REPO, '--limit', '5'], { cwd: ROOT, stdio: 'inherit' });
}

function cmdPr(titleArg) {
  const branchRes = capture('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = branchRes.stdout;
  if (!branch || branch === 'main' || branch === 'HEAD') {
    console.error('Create or checkout a feature/fix branch first (must not be main).');
    process.exit(1);
  }

  const title =
    String(titleArg || '').trim() || capture('git', ['log', '-1', '--pretty=%s']).stdout;
  if (!title) {
    console.error('Usage: npm run maint:pr -- "feat: concise PR title"');
    process.exit(1);
  }

  console.log(`[Maintainer] Running full verification + cold-zip smoke check...`);
  run('npm', ['run', 'verify']);

  console.log(`[Maintainer] Pushing branch ${branch}...`);
  run('git', ['push', '-u', 'origin', branch]);

  const existing = capture('gh', [
    'pr',
    'view',
    branch,
    '--repo',
    REPO,
    '--json',
    'number,url',
  ]);
  if (!existing.ok) {
    console.log(`[Maintainer] Creating Pull Request on ${REPO}...`);
    run('gh', [
      'pr',
      'create',
      '--repo',
      REPO,
      '--base',
      'main',
      '--head',
      branch,
      '--title',
      title,
      '--fill',
    ]);
  }

  console.log(`[Maintainer] Enabling automatic squash-merge once deterministic CI turns green...`);
  run('gh', ['pr', 'merge', '--repo', REPO, '--auto', '--squash', '--delete-branch']);
}

function cmdTriage() {
  console.log(`\n=== [1/3] Issues Awaiting Human Triage (label: triage) ===`);
  spawnSync(
    'gh',
    ['issue', 'list', '--repo', REPO, '--label', 'triage', '--limit', '20'],
    { cwd: ROOT, stdio: 'inherit' },
  );

  console.log(`\n=== [2/3] Approved Issues Ready for Agent Build (label: agent-ready) ===`);
  spawnSync(
    'gh',
    ['issue', 'list', '--repo', REPO, '--label', 'agent-ready', '--limit', '20'],
    { cwd: ROOT, stdio: 'inherit' },
  );

  console.log(`\n=== [3/3] Open Pull Requests ===`);
  spawnSync('gh', ['pr', 'list', '--repo', REPO, '--limit', '20'], {
    cwd: ROOT,
    stdio: 'inherit',
  });
}

function cmdTestPr(prArg) {
  const prNum = String(prArg || '').replace(/^#/, '').trim();
  if (!/^\d+$/.test(prNum)) {
    console.error('Usage: npm run maint:test-pr -- <PR_NUMBER>');
    process.exit(1);
  }
  console.log(`[Maintainer] Checking out PR #${prNum} from ${REPO}...`);
  run('gh', ['pr', 'checkout', prNum, '--repo', REPO]);

  console.log(`[Maintainer] Running full deterministic verification (npm run verify)...`);
  run('npm', ['run', 'verify']);

  const zipPath = path.join(ROOT, 'dist', 'pipegravity.zip');
  if (process.platform === 'win32') {
    run('powershell', [
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      path.join(ROOT, 'scripts', 'install.ps1'),
      '-Archive',
      zipPath,
    ]);
  } else {
    run('bash', [path.join(ROOT, 'scripts', 'install.sh'), '--archive', zipPath]);
  }

  console.log(`\n[Maintainer] PR #${prNum} verified and installed locally!`);
}

function computeNextVersion(rawArg) {
  const cleaned = String(rawArg || '').replace(/^v/, '').trim();
  const current = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const [maj, min, pat] = String(current)
    .split('-')[0]
    .split('.')
    .map((n) => Number(n) || 0);
  if (cleaned === 'patch') return `${maj}.${min}.${pat + 1}`;
  if (cleaned === 'minor') return `${maj}.${min + 1}.0`;
  if (cleaned === 'major') return `${maj + 1}.0.0`;
  return cleaned;
}

function updateJsonVersion(filePath, nextVersion) {
  const obj = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  obj.version = nextVersion;
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function replaceRegexInFile(filePath, pattern, replacement) {
  const prev = fs.readFileSync(filePath, 'utf8');
  const next = prev.replace(pattern, replacement);
  fs.writeFileSync(filePath, next, 'utf8');
}

function cmdRelease(versionArg) {
  const ver = computeNextVersion(versionArg);
  if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(ver)) {
    console.error('Usage: npm run maint:release -- <patch|minor|major|X.Y.Z>');
    process.exit(1);
  }

  console.log(`[Maintainer] Updating PipeGravity version to ${ver}...`);
  updateJsonVersion(path.join(ROOT, 'package.json'), ver);
  updateJsonVersion(path.join(ROOT, 'plugin.json'), ver);
  replaceRegexInFile(
    path.join(ROOT, 'src', 'server', 'server.mjs'),
    /const SERVER_VERSION = '[^']+';/,
    `const SERVER_VERSION = '${ver}';`,
  );
  replaceRegexInFile(
    path.join(ROOT, 'src', 'server', 'upstream-contribute.mjs'),
    /version = '\d+\.\d+\.\d+[^']*'/g,
    `version = '${ver}'`,
  );
  replaceRegexInFile(
    path.join(ROOT, 'src', 'ui', 'app.ts'),
    /new App\(\{ name: 'PipeGravity', version: '[^']+' \}/,
    `new App({ name: 'PipeGravity', version: '${ver}' }`,
  );
  replaceRegexInFile(
    path.join(ROOT, 'src', 'ui', 'app.ts'),
    /<span class="pg-badge">v\d+\.\d+\.\d+[^<]*<\/span>/,
    `<span class="pg-badge">v${ver}</span>`,
  );

  console.log(`[Maintainer] Running full verification + cold-zip smoke check...`);
  run('npm', ['run', 'verify']);

  console.log(`\n[Maintainer] Release v${ver} verified and built cleanly!
To publish:
  git add -A && git commit -m "chore(release): v${ver}"
  git tag -a "v${ver}" -m "PipeGravity v${ver}"
  git push origin main --follow-tags
`);
}

const [, , subcmd, arg1] = process.argv;
if (subcmd === 'doctor') {
  cmdDoctor();
} else if (subcmd === 'pr') {
  cmdPr(arg1);
} else if (subcmd === 'triage') {
  cmdTriage();
} else if (subcmd === 'test-pr') {
  cmdTestPr(arg1);
} else if (subcmd === 'release') {
  cmdRelease(arg1);
} else {
  printUsage();
}
