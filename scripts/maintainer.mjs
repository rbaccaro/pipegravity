#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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

function printUsage() {
  console.log(`PipeGravity Maintainer CLI (Human-in-the-Loop Collaborative Workflow)

Commands:
  npm run maint:triage                List open triage/agent-ready Issues & Draft PRs on ${REPO}
  npm run maint:test-pr -- <PR#>      Checkout PR #<PR#>, run npm run verify, and install locally to click-test
  npm run maint:release -- <X.Y.Z>    Bump version across manifests/server/UI, run full verify, and show release tag steps
`);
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

  console.log(`\n=== [3/3] Open Pull Requests Awaiting Human Test & Merge ===`);
  spawnSync('gh', ['pr', 'list', '--repo', REPO, '--limit', '20'], {
    cwd: ROOT,
    stdio: 'inherit',
  });

  console.log(`\nNext-step commands:
  • Approve issue #<N> for agent build:
      gh issue edit <N> --repo ${REPO} --add-label agent-ready --remove-label triage
  • Human-test PR #<PR> locally in Antigravity Side Pane:
      npm run maint:test-pr -- <PR>
  • Cut human-verified release vX.Y.Z:
      npm run maint:release -- <X.Y.Z>
`);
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
  console.log(`Test in Antigravity Side Pane, then return to main via: git checkout main`);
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
  const ver = String(versionArg || '').replace(/^v/, '').trim();
  if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(ver)) {
    console.error('Usage: npm run maint:release -- <X.Y.Z>');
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

  console.log(`[Maintainer] Running full verification & rebuilding ui/app.html + release zip...`);
  run('npm', ['run', 'verify']);

  console.log(`\n[Maintainer] Release v${ver} verified and built cleanly!
Review 'git diff', update CHANGELOG.md if needed, then run as human maintainer:
  git add -A
  git commit -m "chore(release): v${ver}"
  git tag -a "v${ver}" -m "PipeGravity v${ver}"
  git push origin main --follow-tags
`);
}

const [, , subcmd, arg1] = process.argv;
if (subcmd === 'triage') {
  cmdTriage();
} else if (subcmd === 'test-pr') {
  cmdTestPr(arg1);
} else if (subcmd === 'release') {
  cmdRelease(arg1);
} else {
  printUsage();
}
