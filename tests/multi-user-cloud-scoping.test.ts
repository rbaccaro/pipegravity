// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSafeStagePlan,
  detectGh007PrivateEmailError,
  detectUntrackedSecondaryLockfiles,
  ensureEnvGitignored,
  executeGitSync,
  fetchGitRemotesAsync,
  formatGithubNoreplyIdentity,
  formatSanitizedGitError,
  githubCollabAction,
  hasStagedChanges,
  parseOpenPrFromGhViewJson,
  readGitSnapshot,
  rewriteUnpushedCommitAuthors,
  saveCheckpoint,
  stageWorkspaceChangesSync,
} from '../src/server/git-ops.mjs';
import {
  detectCrossWorkspaceCloudConflicts,
  detectPackageManager,
  detectWorkspaceStack,
  writeProjectConfigFile,
} from '../src/server/detector.mjs';
import { runEnvDoctor } from '../src/server/env-doctor.mjs';
import {
  buildCloudStepEnv,
  inspectCloudAndQuality,
  parseGcloudFirestoreDatabasesJson,
  parseGcloudSqlDatabasesJson,
} from '../src/server/cloud-integrations.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'pg-multi-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function git(cwd: string, args: string[]) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Part 1: Multi-User Git Freshness, Auto-FF, Autostash Rebase & Lockfile/.env Guards', () => {
  it('auto-fast-forwards a clean default branch on fetch and tracks baseBehindCount + autostash rebase cleanly', async () => {
    const bare = makeTempDir('pg-bare-');
    const repoA = makeTempDir('pg-repo-a-');
    const repoB = makeTempDir('pg-repo-b-');

    git(bare, ['init', '--bare', '-b', 'main']);

    // Repo A initializes and pushes initial commit
    writeFile(repoA, 'app.txt', 'v1\n');
    git(repoA, ['init', '-b', 'main']);
    git(repoA, ['config', 'user.name', 'Alice']);
    git(repoA, ['config', 'user.email', 'alice@example.com']);
    git(repoA, ['add', '-A']);
    git(repoA, ['commit', '-m', 'initial']);
    git(repoA, ['remote', 'add', 'origin', bare]);
    git(repoA, ['push', '-u', 'origin', 'main']);

    // Repo B clones origin
    git(repoB, ['clone', bare, '.']);
    git(repoB, ['config', 'user.name', 'Bob']);
    git(repoB, ['config', 'user.email', 'bob@example.com']);

    // Repo A pushes 2 new commits while Repo B is idle
    writeFile(repoA, 'teammate.txt', 'from-alice-1\n');
    git(repoA, ['add', '-A']);
    git(repoA, ['commit', '-m', 'alice 1']);
    writeFile(repoA, 'teammate.txt', 'from-alice-2\n');
    git(repoA, ['add', '-A']);
    git(repoA, ['commit', '-m', 'alice 2']);
    git(repoA, ['push', 'origin', 'main']);

    // 1. Clean default branch auto-fast-forwards cleanly
    const ffRes = await fetchGitRemotesAsync(repoB, {
      baseBranch: 'main',
      autoFastForward: true,
    });
    expect(ffRes.ok).toBe(true);
    expect(ffRes.fastForwardedCommits).toBe(2);
    expect(ffRes.message).toContain('Synced 2 new commits');
    expect(fs.readFileSync(path.join(repoB, 'teammate.txt'), 'utf8')).toBe('from-alice-2\n');

    // 2. Repo A pushes another commit while Repo B has local uncommitted edits -> autostash rebase!
    writeFile(repoA, 'remote-only.txt', 'remote-change\n');
    git(repoA, ['add', '-A']);
    git(repoA, ['commit', '-m', 'alice 3']);
    git(repoA, ['push', 'origin', 'main']);

    writeFile(repoB, 'local-wip.txt', 'bobs-wip\n');
    const rebRes = (await githubCollabAction(repoB, {
      action: 'rebase_latest',
      baseBranch: 'main',
    } as any)) as any;
    expect(rebRes.ok).toBe(true);
    expect(fs.readFileSync(path.join(repoB, 'remote-only.txt'), 'utf8')).toBe('remote-change\n');
    expect(fs.readFileSync(path.join(repoB, 'local-wip.txt'), 'utf8')).toBe('bobs-wip\n');

    // 3. Feature branch detects baseBehindCount when main moves ahead
    git(repoB, ['checkout', '-b', 'feat/work']);
    writeFile(repoB, 'feat.txt', 'feature\n');
    git(repoB, ['add', '-A']);
    git(repoB, ['commit', '-m', 'feat commit']);

    writeFile(repoA, 'main-ahead.txt', 'main moved\n');
    git(repoA, ['add', '-A']);
    git(repoA, ['commit', '-m', 'alice 4']);
    git(repoA, ['push', 'origin', 'main']);

    await fetchGitRemotesAsync(repoB, { baseBranch: 'main', autoFastForward: false });
    const snap = readGitSnapshot(repoB, 'main');
    expect(snap.baseBehindCount).toBe(1);

    // 4. Overlapping conflict aborts cleanly (zero REBASE_HEAD left behind) and reports conflictingFiles
    writeFile(repoA, 'app.txt', 'alice-conflict-line\n');
    git(repoA, ['add', '-A']);
    git(repoA, ['commit', '-m', 'alice conflict']);
    git(repoA, ['push', 'origin', 'main']);

    writeFile(repoB, 'app.txt', 'bob-conflict-line\n');
    git(repoB, ['add', '-A']);
    git(repoB, ['commit', '-m', 'bob conflict']);

    const conflictRes = (await githubCollabAction(repoB, {
      action: 'rebase_latest',
      baseBranch: 'main',
    } as any)) as any;
    expect(conflictRes.ok).toBe(false);
    expect(conflictRes.conflict).toBe(true);
    expect(conflictRes.conflictingFiles).toContain('app.txt');
    expect(fs.existsSync(path.join(repoB, '.git', 'rebase-merge'))).toBe(false);
  });

  it('falls back to installed npm when bun/pnpm/yarn is missing on PATH, detects secondary lockfiles, and guards unignored .env', () => {
    const ws = makeTempDir('pg-pm-env-');
    const fakeBinDir = makeTempDir('pg-fake-bin-');
    // Only `npm` exists in fakeBinDir (simulating collaborator without bun/pnpm)
    writeFile(fakeBinDir, process.platform === 'win32' ? 'npm.cmd' : 'npm', '#!/bin/sh\necho npm\n');

    writeFile(ws, 'bun.lock', '');
    writeFile(
      ws,
      'package.json',
      JSON.stringify({ name: 'bun-repo', scripts: { dev: 'vite' } }),
    );
    expect(
      detectPackageManager(ws, null, { verifyInstalled: true, pathEnv: fakeBinDir }),
    ).toBe('npm');
    const stack = detectWorkspaceStack(ws, {}, {
      verifyPackageManagerInstalled: true,
      pathEnv: fakeBinDir,
    });
    expect(stack.devCommand).toBe('npm run dev');

    // Track `bun.lock`, then drop an untracked `package-lock.json`
    git(ws, ['init', '-b', 'main']);
    git(ws, ['config', 'user.name', 'Test']);
    git(ws, ['config', 'user.email', 'test@example.com']);
    git(ws, ['add', 'bun.lock', 'package.json']);
    git(ws, ['commit', '-m', 'track bun.lock']);
    writeFile(ws, 'package-lock.json', '{}');
    expect(detectUntrackedSecondaryLockfiles(ws)).toEqual(['package-lock.json']);

    // Unignored `.env` detection + 1-click `.gitignore` fix
    writeFile(ws, '.gitignore', '*.local\nnode_modules/\n');
    writeFile(ws, '.env', 'API_KEY=placeholder\n');
    const beforeDoc = runEnvDoctor(ws);
    expect(beforeDoc.unignoredEnvFiles).toContain('.env');

    const fixRes = ensureEnvGitignored(ws);
    expect(fixRes.ok).toBe(true);
    expect(fixRes.updated).toBe(true);
    const afterDoc = runEnvDoctor(ws);
    expect(afterDoc.unignoredEnvFiles).toEqual([]);
  });

  it('stages & commits only source files in executeGitSync and saveCheckpoint when .env is gitignored and a secondary lockfile is untracked', async () => {
    const ws = makeTempDir('pg-stage-guard-');
    writeFile(ws, '.gitignore', '.env\n.env.local\n');
    writeFile(ws, 'bun.lock', 'bun-lock-v1\n');
    writeFile(ws, 'src/index.ts', 'export const v = 1;\n');
    git(ws, ['init', '-b', 'main']);
    git(ws, ['config', 'user.name', 'Test']);
    git(ws, ['config', 'user.email', 'test@example.com']);
    git(ws, ['add', '.gitignore', 'bun.lock', 'src/index.ts']);
    git(ws, ['commit', '-m', 'initial commit']);

    // Create gitignored .env + .env.local, untracked secondary package-lock.json, and a source edit
    writeFile(ws, '.env', 'LOCAL_FLAG=1\n');
    writeFile(ws, '.env.local', 'LOCAL_FLAG=2\n');
    writeFile(ws, 'package-lock.json', '{"lockfileVersion":3}\n');
    writeFile(ws, 'src/index.ts', 'export const v = 2;\n');

    // Verify buildSafeStagePlan omits :(exclude) for gitignored .env files (avoiding Git exit 1)
    // while excluding untracked secondary lockfile
    const plan = buildSafeStagePlan(ws);
    expect(plan.addArgs).not.toContain(':(exclude).env');
    expect(plan.addArgs).not.toContain(':(exclude).env.local');
    expect(plan.addArgs).toContain(':(exclude)package-lock.json');

    // Run executeGitSync and verify exitCode 0 + only src/index.ts committed
    const logs: string[] = [];
    const syncRes = await executeGitSync(ws, 'feat: update index', (chunk) => logs.push(chunk));
    expect(syncRes.ok).toBe(true);
    expect(syncRes.exitCode).toBe(0);

    const committedFiles = git(ws, ['show', '--name-only', '--pretty=format:', 'HEAD'])
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    expect(committedFiles).toEqual(['src/index.ts']);

    // Also verify saveCheckpoint uses the same safe staging guard
    writeFile(ws, 'src/index.ts', 'export const v = 3;\n');
    const cpRes = saveCheckpoint(ws, 'checkpoint v3');
    expect(cpRes.ok).toBe(true);
    const cpFiles = git(ws, ['show', '--name-only', '--pretty=format:', 'HEAD'])
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    expect(cpFiles).toEqual(['src/index.ts']);
  });
});

describe('Part 2: Cloud DB Discovery, Per-App Resource Scoping & Cross-Workspace Collision Guardrails', () => {
  it('parses Firestore databases & Cloud SQL logical databases (filtering system DBs) and detects cross-project firebase-applet-config.json', () => {
    const fsDbs = parseGcloudFirestoreDatabasesJson(
      JSON.stringify([
        {
          name: 'projects/shared-org/databases/(default)',
          locationId: 'nam5',
          type: 'FIRESTORE_NATIVE',
        },
        {
          name: 'projects/shared-org/databases/analytics-db',
          locationId: 'us-west1',
          type: 'FIRESTORE_NATIVE',
        },
      ]),
    );
    expect(fsDbs).toEqual([
      { id: 'firestore:(default)', name: '(default)', location: 'nam5', type: 'FIRESTORE_NATIVE' },
      { id: 'firestore:analytics-db', name: 'analytics-db', location: 'us-west1', type: 'FIRESTORE_NATIVE' },
    ]);

    const sqlDbs = parseGcloudSqlDatabasesJson(
      JSON.stringify([
        { name: 'postgres', instance: 'shared-pg' },
        { name: 'template0', instance: 'shared-pg' },
        { name: 'template1', instance: 'shared-pg' },
        { name: 'app_alpha_prod', instance: 'shared-pg', charset: 'UTF8' },
        { name: 'app_beta_stage', instance: 'shared-pg', charset: 'UTF8' },
      ]),
      'shared-pg',
    );
    expect(sqlDbs.map((d) => d.id)).toEqual([
      'sql:shared-pg/app_alpha_prod',
      'sql:shared-pg/app_beta_stage',
    ]);

    const ws = makeTempDir('pg-data-target-');
    writeFile(
      ws,
      'firebase-applet-config.json',
      JSON.stringify({ projectId: 'other-firestore-proj', firestoreDatabaseId: 'app-db-1' }),
    );
    const eco = inspectCloudAndQuality(ws, null);
    expect(eco.cloud.dataTargets).toEqual({
      projectId: 'other-firestore-proj',
      databaseId: 'app-db-1',
      sources: ['firebase-applet-config.json'],
    });
  });

  it('persists linkedJobs/linkedDatabases/linkedHostingSites, injects scoped PIPEGRAVITY_* env vars, and detects cross-workspace conflicts', () => {
    const wsAlpha = makeTempDir('pg-ws-alpha-');
    const wsBeta = makeTempDir('pg-ws-beta-');

    writeProjectConfigFile(wsAlpha, {
      projectName: 'App Alpha',
      stageUrl: 'https://alpha-stage.run.app',
      prodUrl: 'https://alpha.example.com',
      cloud: {
        gcpAccount: 'dev@acme.io',
        gcpProjectId: 'shared-org-gcp',
        gcpRegion: 'us-west1',
        stageService: 'alpha-stage',
        prodService: 'alpha-prod',
        linkedJobs: ['alpha-nightly-job'],
        linkedDatabases: ['sql:shared-pg/alpha_db', 'firestore:alpha-fs'],
        linkedHostingSites: ['alpha-site'],
      },
      gates: {},
    });

    const alphaStack = detectWorkspaceStack(wsAlpha);
    expect(alphaStack.cloud.linkedJobs).toEqual(['alpha-nightly-job']);
    expect(alphaStack.cloud.linkedDatabases).toEqual(['sql:shared-pg/alpha_db', 'firestore:alpha-fs']);
    expect(alphaStack.cloud.linkedHostingSites).toEqual(['alpha-site']);

    const deployEnv = buildCloudStepEnv(alphaStack.cloud, {
      stageUrl: alphaStack.stageUrl,
      prodUrl: alphaStack.prodUrl,
    });
    expect(deployEnv).toEqual({
      CLOUDSDK_CORE_ACCOUNT: 'dev@acme.io',
      CLOUDSDK_CORE_PROJECT: 'shared-org-gcp',
      CLOUDSDK_RUN_REGION: 'us-west1',
      PIPEGRAVITY_STAGE_SERVICE: 'alpha-stage',
      PIPEGRAVITY_PROD_SERVICE: 'alpha-prod',
      PIPEGRAVITY_STAGE_URL: 'https://alpha-stage.run.app',
      PIPEGRAVITY_PROD_URL: 'https://alpha.example.com',
    });

    // Cross-workspace conflict detection when Workspace Beta tries to bind Alpha's service/site/URL
    const conflicts = detectCrossWorkspaceCloudConflicts(
      wsBeta,
      {
        prodUrl: 'https://alpha.example.com',
        cloud: {
          prodService: 'alpha-prod',
          linkedHostingSites: ['alpha-site'],
        },
      },
      { recentWorkspaces: [wsAlpha, wsBeta], workspaceOverrides: {} },
    );
    expect(conflicts.length).toBe(3);
    expect(conflicts.map((c) => c.kind).sort()).toEqual(['hostingSite', 'service', 'url']);
    expect(conflicts[0].otherProjectName).toBe('App Alpha');
  });

  it('detects GH007 private-email rejections, formats GitHub noreply identity, rewrites single & multi unpushed commits, and auto-recovers push', async () => {
    expect(
      detectGh007PrivateEmailError(
        'remote: error: GH007: Your push would publish a private email address.',
      ),
    ).toBe(true);
    expect(detectGh007PrivateEmailError('email privacy restrictions enabled')).toBe(true);
    expect(detectGh007PrivateEmailError('Everything up-to-date')).toBe(false);

    expect(
      formatGithubNoreplyIdentity(
        JSON.stringify({ id: 98765, login: 'octocat', name: 'The Octocat' }),
      ),
    ).toEqual({
      id: 98765,
      login: 'octocat',
      name: 'The Octocat',
      email: '98765+octocat@users.noreply.github.com',
    });
    expect(formatGithubNoreplyIdentity({ login: 'octocat' })).toEqual({
      id: null,
      login: 'octocat',
      name: 'octocat',
      email: 'octocat@users.noreply.github.com',
    });
    expect(formatGithubNoreplyIdentity('not-json')).toBeNull();

    // Real bare remote with a pre-receive hook that rejects `private@secret.org` with GH007
    const root = makeTempDir('pg-gh007-');
    const bareDir = path.join(root, 'origin.git');
    const localDir = path.join(root, 'local');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(bareDir, { recursive: true });
    fs.mkdirSync(localDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    git(bareDir, ['init', '--bare', '-b', 'main']);

    // Initial pushed commit with an allowed email
    git(localDir, ['init', '-b', 'main']);
    git(localDir, ['config', 'user.name', 'Octo']);
    git(localDir, ['config', 'user.email', '98765+octocat@users.noreply.github.com']);
    git(localDir, ['remote', 'add', 'origin', bareDir]);
    writeFile(localDir, 'README.md', '# Hello\n');
    git(localDir, ['add', 'README.md']);
    git(localDir, ['commit', '-m', 'init']);
    git(localDir, ['push', '-u', 'origin', 'main']);

    // Install GH007 pre-receive hook on bare remote (rejects private@secret.org in any new commit)
    const hookPath = path.join(bareDir, 'hooks', 'pre-receive');
    fs.writeFileSync(
      hookPath,
      [
        '#!/bin/sh',
        'while read oldrev newrev refname; do',
        '  if git log "$oldrev..$newrev" --format="%ae" | grep -q "private@secret.org"; then',
        '    echo "remote: error: GH007: Your push would publish a private email address." >&2',
        '    exit 1',
        '  fi',
        'done',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    // Stub `gh` CLI that returns our noreply identity JSON
    const ghStub = path.join(binDir, 'gh');
    fs.writeFileSync(
      ghStub,
      [
        '#!/bin/sh',
        'echo \'{"id":98765,"login":"octocat","name":"The Octocat"}\'',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );

    // 1. Multi-commit unpushed author rewrite (aheadCount === 2 above @{u})
    git(localDir, ['config', '--local', 'user.email', 'private@secret.org']);
    writeFile(localDir, 'a.txt', 'one\n');
    git(localDir, ['add', 'a.txt']);
    git(localDir, ['commit', '-m', 'commit 1']);
    writeFile(localDir, 'b.txt', 'two\n');
    git(localDir, ['add', 'b.txt']);
    git(localDir, ['commit', '-m', 'commit 2']);

    const multiRes = rewriteUnpushedCommitAuthors(localDir, {
      login: 'octocat',
      name: 'The Octocat',
      email: '98765+octocat@users.noreply.github.com',
    });
    expect(multiRes.ok).toBe(true);
    expect(multiRes.rewrittenCount).toBe(2);
    const emailsAfterMulti = git(localDir, ['log', '@{u}..HEAD', '--format=%ae'])
      .split(/\r?\n/)
      .filter(Boolean);
    expect(emailsAfterMulti).toEqual([
      '98765+octocat@users.noreply.github.com',
      '98765+octocat@users.noreply.github.com',
    ]);
    git(localDir, ['push', 'origin', 'main']);

    // 2. End-to-end executeGitSync GH007 auto-recovery (private email commit -> hook rejects GH007 -> auto-amend -> retry push succeeds)
    git(localDir, ['config', '--local', 'user.email', 'private@secret.org']);
    writeFile(localDir, 'c.txt', 'three\n');
    const syncLogs: string[] = [];
    const syncRes = await executeGitSync(
      localDir,
      'feat: add c.txt',
      (chunk) => syncLogs.push(chunk),
      { ghBin: ghStub },
    );
    expect(syncRes.ok).toBe(true);
    expect(syncRes.exitCode).toBe(0);
    expect(syncRes.recoveredGh007Email).toBe('98765+octocat@users.noreply.github.com');
    expect(git(localDir, ['config', '--local', 'user.email'])).toBe(
      '98765+octocat@users.noreply.github.com',
    );
    expect(git(localDir, ['log', '-1', '--format=%ae'])).toBe(
      '98765+octocat@users.noreply.github.com',
    );
  });

  it('clears behindCount after rebasing a pushed feature branch onto newer origin/main via --force-with-lease', async () => {
    const root = makeTempDir('pg-rebase-fwl-');
    const bareDir = path.join(root, 'origin.git');
    const devA = path.join(root, 'devA');
    const devB = path.join(root, 'devB');
    fs.mkdirSync(bareDir, { recursive: true });
    git(bareDir, ['init', '--bare', '-b', 'main']);

    // devA creates initial commit and pushes main
    fs.mkdirSync(devA, { recursive: true });
    git(devA, ['init', '-b', 'main']);
    git(devA, ['config', 'user.name', 'Dev A']);
    git(devA, ['config', 'user.email', 'deva@example.com']);
    git(devA, ['remote', 'add', 'origin', bareDir]);
    writeFile(devA, 'index.ts', 'export const a = 1;\n');
    git(devA, ['add', 'index.ts']);
    git(devA, ['commit', '-m', 'init']);
    git(devA, ['push', '-u', 'origin', 'main']);

    // devB clones, creates a feature branch, commits & pushes it (like after opening a PR)
    git(root, ['clone', bareDir, devB]);
    git(devB, ['config', 'user.name', 'Dev B']);
    git(devB, ['config', 'user.email', 'devb@example.com']);
    git(devB, ['checkout', '-b', 'feat-ui']);
    writeFile(devB, 'feature.ts', 'export const feat = true;\n');
    git(devB, ['add', 'feature.ts']);
    git(devB, ['commit', '-m', 'feat: add feature']);
    git(devB, ['push', '-u', 'origin', 'feat-ui']);

    // devA merges another commit onto origin/main
    writeFile(devA, 'main-update.ts', 'export const m = 2;\n');
    git(devA, ['add', 'main-update.ts']);
    git(devA, ['commit', '-m', 'chore: update main']);
    git(devA, ['push', 'origin', 'main']);

    // devB runs rebase_latest: must rebase onto origin/main AND sync origin/feat-ui via --force-with-lease
    const res = (await githubCollabAction(devB, {
      action: 'rebase_latest',
      baseBranch: 'main',
    } as any)) as { ok: boolean; message?: string };
    expect(res.ok).toBe(true);

    const after = readGitSnapshot(devB, 'main');
    expect(after.baseBehindCount).toBe(0);
    expect(after.behindCount).toBe(0);
    expect(after.aheadCount).toBe(0);

    // Also verify fast-forward rebase (when feature branch has 0 local commits ahead of origin/main
    // and origin/main advances by 3 commits) syncs origin/feat-ui atomically in 1 click (0 ahead, 0 behind)
    for (let i = 1; i <= 3; i += 1) {
      writeFile(devA, `ff-${i}.ts`, `export const ff${i} = ${i};\n`);
      git(devA, ['add', `ff-${i}.ts`]);
      git(devA, ['commit', '-m', `chore: main commit ${i}`]);
    }
    git(devA, ['push', 'origin', 'main']);

    const ffReb = (await githubCollabAction(devB, {
      action: 'rebase_latest',
      baseBranch: 'main',
    } as any)) as { ok: boolean; message?: string };
    expect(ffReb.ok).toBe(true);
    const afterFf = readGitSnapshot(devB, 'main');
    expect(afterFf.baseBehindCount).toBe(0);
    expect(afterFf.behindCount).toBe(0);
    expect(afterFf.aheadCount).toBe(0);
  });

  it('excludes untracked secondary lockfiles from dirtyCount, skips empty staged commits cleanly, and surfaces sanitized git errors', async () => {
    const root = makeTempDir('pg-secondary-dirty-');
    const bareDir = path.join(root, 'origin.git');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(bareDir, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    git(bareDir, ['init', '--bare', '-b', 'main']);

    git(ws, ['init', '-b', 'main']);
    git(ws, ['config', 'user.name', 'Test Dev']);
    git(ws, ['config', 'user.email', 'test@example.com']);
    git(ws, ['remote', 'add', 'origin', bareDir]);
    writeFile(ws, 'bun.lock', 'bun-v1\n');
    writeFile(ws, 'app.ts', 'export const x = 1;\n');
    git(ws, ['add', 'bun.lock', 'app.ts']);
    git(ws, ['commit', '-m', 'init']);
    git(ws, ['push', '-u', 'origin', 'main']);

    // (a) Drop ONLY an untracked secondary lockfile (`package-lock.json`) -> dirtyCount MUST be 0
    writeFile(ws, 'package-lock.json', '{"lockfileVersion":3}\n');
    const snapOnlySecondary = readGitSnapshot(ws, 'main');
    expect(snapOnlySecondary.dirtyCount).toBe(0);
    expect(snapOnlySecondary.changedFiles).toEqual([]);

    // (b) Create a real commit on a feature branch while untracked secondary `package-lock.json` stays on disk:
    //     staging leaves nothing staged (hasStagedChanges === false) and executeGitSync pushes cleanly with exit 0!
    git(ws, ['checkout', '-b', 'feat-clean-pr']);
    writeFile(ws, 'app.ts', 'export const x = 2;\n');
    git(ws, ['add', 'app.ts']);
    git(ws, ['commit', '-m', 'feat: update app']);

    const stageRes = stageWorkspaceChangesSync(ws);
    expect(stageRes.ok).toBe(true);
    expect(hasStagedChanges(ws)).toBe(false);

    const syncLogs: string[] = [];
    const syncRes = await executeGitSync(ws, 'chore: sync', (c) => syncLogs.push(c));
    expect(syncRes.ok).toBe(true);
    expect(syncRes.exitCode).toBe(0);
    expect(syncLogs.join('')).toContain('Working tree clean');

    // (c) Real git errors surface sanitized stderr/stdout (redacting tokens & URL credentials)
    expect(
      formatSanitizedGitError(
        {
          stderr:
            'remote: error: GH007: Your push to https://user:ghp_SuperSecretToken12345@github.com/org/repo.git failed with Bearer eyJhbGciOiJIUzI1NiJ9',
          stdout: '',
        },
        'Failed to commit changes.',
      ),
    ).toBe(
      'remote: error: GH007: Your push to https://github.com/org/repo.git failed with Bearer [REDACTED]',
    );
    expect(
      formatSanitizedGitError(
        { stderr: '', stdout: 'nothing to commit, working tree clean\n' },
        'Failed to commit changes.',
      ),
    ).toBe('nothing to commit, working tree clean');
    expect(formatSanitizedGitError({ stderr: '', stdout: '' }, 'Fallback msg')).toBe('Fallback msg');

    // Verify saveCheckpoint reports clean tree when only untracked secondary lockfile exists
    const cpEmpty = saveCheckpoint(ws, 'empty');
    expect(cpEmpty.ok).toBe(false);
    expect(cpEmpty.error).toContain('already clean');

    // Verify parseOpenPrFromGhViewJson only treats OPEN PRs as existing (never redirecting to MERGED/CLOSED PR #1)
    expect(
      parseOpenPrFromGhViewJson(
        JSON.stringify({ url: 'https://github.com/org/repo/pull/2', state: 'OPEN' }),
      ),
    ).toBe('https://github.com/org/repo/pull/2');
    expect(
      parseOpenPrFromGhViewJson(
        JSON.stringify({ url: 'https://github.com/org/repo/pull/1', state: 'MERGED' }),
      ),
    ).toBe('');
    expect(
      parseOpenPrFromGhViewJson(
        JSON.stringify({ url: 'https://github.com/org/repo/pull/1', state: 'CLOSED' }),
      ),
    ).toBe('');
  });
});
