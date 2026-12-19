// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildSafeStagePlan,
  detectUntrackedSecondaryLockfiles,
  ensureEnvGitignored,
  executeGitSync,
  fetchGitRemotesAsync,
  githubCollabAction,
  readGitSnapshot,
  saveCheckpoint,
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
});
