// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cloneGitRepository,
  createPullRequest,
  executeGitSync,
  initGitRepository,
  listCheckpoints,
  manageBranch,
  manageGitRemote,
  normalizeBranchName,
  normalizeCloneRepoUrl,
  parseGithubRepoSlug,
  readGitSnapshot,
  restoreCheckpoint,
  saveCheckpoint,
} from '../src/server/git-ops.mjs';
import { startBuiltinStaticServer } from '../src/server/static-server.mjs';
import { validatePluginDirectory } from '../scripts/validate-plugin.mjs';

const tempDirs: string[] = [];
const staticServers: Array<{ close: () => Promise<void> }> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pg-collab-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (staticServers.length > 0) {
    const s = staticServers.pop();
    if (s) await s.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Beginner Git Collaboration, Static Server & Marketplace Manifest Validation', () => {
  it('serves static HTML folders safely on loopback and blocks path traversal', async () => {
    const ws = makeTempDir('static-srv');
    fs.writeFileSync(path.join(ws, 'index.html'), '<!doctype html><h1>Beginner Landing</h1>');
    fs.writeFileSync(path.join(ws, 'pricing.html'), '<!doctype html><h2>Pricing Tier</h2>');

    const srv = await startBuiltinStaticServer(ws, 0);
    staticServers.push(srv);

    const homeRes = await fetch(srv.url);
    expect(homeRes.status).toBe(200);
    expect(await homeRes.text()).toContain('Beginner Landing');

    // Clean URL resolution (`/pricing` -> `/pricing.html`)
    const cleanRes = await fetch(`${srv.url}/pricing`);
    expect(cleanRes.status).toBe(200);
    expect(await cleanRes.text()).toContain('Pricing Tier');

    // Path traversal blocked
    const travRes = await fetch(`${srv.url}/..%2f..%2fetc%2fpasswd`);
    expect(travRes.status).toBe(403);

    // Empty brand-new starter folder serves friendly 200 onboarding canvas on `/` instead of 404
    const emptyWs = makeTempDir('empty-starter');
    const emptySrv = await startBuiltinStaticServer(emptyWs, 0);
    staticServers.push(emptySrv);
    const starterRes = await fetch(emptySrv.url);
    expect(starterRes.status).toBe(200);
    expect(starterRes.headers.get('x-pipegravity-starter')).toBe('1');
    expect(await starterRes.text()).toContain('What would you like to build first?');
  });

  it('initializes Git version history, sets identity, adds .gitignore, and manages safe branches', () => {
    const ws = makeTempDir('git-beginner');
    fs.writeFileSync(path.join(ws, 'index.html'), '<h1>V1</h1>\n');

    const before = readGitSnapshot(ws);
    expect(before.isRepo).toBe(false);

    const initRes = initGitRepository(ws, {
      userName: 'Beginner Builder',
      userEmail: 'builder@example.com',
      createGitignore: true,
      initialBranch: 'main',
    });
    expect(initRes.ok).toBe(true);
    expect(fs.existsSync(path.join(ws, '.gitignore'))).toBe(true);

    const afterInit = readGitSnapshot(ws);
    expect(afterInit.isRepo).toBe(true);
    expect(afterInit.hasGitIdentity).toBe(true);
    expect(afterInit.branch).toBe('main');
    expect(afterInit.headCommit).toContain('Initialize project history');

    // Natural-language branch name slugifies into `feat/...`
    expect(normalizeBranchName('Add New Hero Section')).toBe('feat/add-new-hero-section');

    const createBranch = manageBranch(ws, {
      action: 'create',
      branchName: 'Add New Hero Section',
    });
    expect(createBranch.ok).toBe(true);
    expect(createBranch.branch).toBe('feat/add-new-hero-section');

    const onFeat = readGitSnapshot(ws);
    expect(onFeat.branch).toBe('feat/add-new-hero-section');
    expect(onFeat.localBranches).toContain('main');
    expect(onFeat.localBranches).toContain('feat/add-new-hero-section');

    // Switch back to main cleanly
    const swMain = manageBranch(ws, { action: 'switch', branchName: 'main' });
    expect(swMain.ok).toBe(true);
    expect(readGitSnapshot(ws).branch).toBe('main');
  });

  it('parses HTTPS and SSH GitHub remote URLs accurately for fork/upstream PR targeting', () => {
    expect(parseGithubRepoSlug('https://github.com/rbaccaro/pipegravity.git')).toBe(
      'rbaccaro/pipegravity',
    );
    expect(parseGithubRepoSlug('git@github.com:rbaccaro/pipegravity.git')).toBe(
      'rbaccaro/pipegravity',
    );
  });

  it('normalizes Git clone URLs safely, expands owner/repo shorthand, and blocks flag injection', () => {
    const httpsRes = normalizeCloneRepoUrl('https://github.com/rbaccaro/pipegravity.git');
    expect(httpsRes).toMatchObject({
      ok: true,
      url: 'https://github.com/rbaccaro/pipegravity.git',
      folderName: 'pipegravity',
    });

    const shorthandRes = normalizeCloneRepoUrl('rbaccaro/pipegravity');
    expect(shorthandRes).toMatchObject({
      ok: true,
      url: 'https://github.com/rbaccaro/pipegravity.git',
      folderName: 'pipegravity',
    });

    const sshRes = normalizeCloneRepoUrl('git@github.com:rbaccaro/my-app.git');
    expect(sshRes).toMatchObject({
      ok: true,
      url: 'git@github.com:rbaccaro/my-app.git',
      folderName: 'my-app',
    });

    // Reject option injection & whitespace
    expect(normalizeCloneRepoUrl('--upload-pack=evil').ok).toBe(false);
    expect(normalizeCloneRepoUrl('https://github.com/a/b --config core.sshCommand=evil').ok).toBe(
      false,
    );
    expect(normalizeCloneRepoUrl('not a url').ok).toBe(false);
  });

  it('clones a local Git repository into a target parent directory cleanly', async () => {
    const sourceRepo = makeTempDir('clone-src');
    const destParent = makeTempDir('clone-dest');
    fs.writeFileSync(path.join(sourceRepo, 'index.html'), '<h1>Cloned App</h1>\n');
    const init = initGitRepository(sourceRepo, {
      userName: 'Clone Tester',
      userEmail: 'clone@example.com',
      createGitignore: false,
      initialBranch: 'main',
    });
    expect(init.ok).toBe(true);

    const cloned = await cloneGitRepository(`file://${sourceRepo}`, destParent, 'my-cloned-app');
    expect(cloned.ok).toBe(true);
    expect(cloned.targetDir).toBe(path.join(destParent, 'my-cloned-app'));
    expect(fs.existsSync(path.join(cloned.targetDir, 'index.html'))).toBe(true);
    expect(readGitSnapshot(cloned.targetDir).isRepo).toBe(true);

    // Re-running against the existing cloned git directory opens it cleanly instead of failing
    const reopen = await cloneGitRepository(`file://${sourceRepo}`, destParent, 'my-cloned-app');
    expect(reopen.ok).toBe(true);
    expect(reopen.alreadyExisted).toBe(true);
  });

  it('restores exact snapshot tree (removing files added after target commit), supports async git sync cancellation, and blocks empty PR branches', async () => {
    const ws = makeTempDir('exact-restore');
    fs.writeFileSync(path.join(ws, 'a.txt'), 'v1\n');
    initGitRepository(ws, {
      userName: 'Restore Tester',
      userEmail: 'restore@example.com',
      createGitignore: false,
      initialBranch: 'main',
    });
    const firstHash = listCheckpoints(ws, 5)[0].hash;

    // Commit B adds a new tracked file `b.txt`
    fs.writeFileSync(path.join(ws, 'b.txt'), 'added-later\n');
    const cp2 = saveCheckpoint(ws, 'add b.txt');
    expect(cp2.ok).toBe(true);
    expect(fs.existsSync(path.join(ws, 'b.txt'))).toBe(true);

    // Restoring Commit A must remove `b.txt` so working tree matches Commit A's exact tree
    const restored = restoreCheckpoint(ws, firstHash, { mode: 'restore', confirmed: true });
    expect(restored.ok).toBe(true);
    expect(fs.existsSync(path.join(ws, 'a.txt'))).toBe(true);
    expect(fs.existsSync(path.join(ws, 'b.txt'))).toBe(false);

    // Async executeGitSync honors AbortSignal cancellation cleanly
    const ac = new AbortController();
    ac.abort();
    fs.writeFileSync(path.join(ws, 'c.txt'), 'pending\n');
    const cancelledSync = await executeGitSync(ws, 'wip', () => {}, { signal: ac.signal });
    expect(cancelledSync.ok).toBe(false);
    expect(cancelledSync.cancelled).toBe(true);

    // Clean tree on main with remote -> createPullRequest refuses to create/push empty orphan branch
    fs.unlinkSync(path.join(ws, 'c.txt'));
    manageGitRemote(ws, { action: 'connect', remoteUrl: 'https://github.com/rbaccaro/pipegravity.git' });
    const emptyPr = await createPullRequest(ws, { baseBranch: 'main', prTitle: 'Empty PR' });
    expect(emptyPr.ok).toBe(false);
    expect(readGitSnapshot(ws).branch).toBe('main');
  });

  it('connects, updates, and safely disconnects a Git origin remote without affecting commits', () => {
    const ws = makeTempDir('git-remote');
    fs.writeFileSync(path.join(ws, 'index.html'), '<h1>Remote Test</h1>\n');
    initGitRepository(ws, {
      userName: 'Remote Tester',
      userEmail: 'remote@example.com',
      createGitignore: false,
      initialBranch: 'main',
    });

    // Reject option-injection URLs
    expect(manageGitRemote(ws, { action: 'connect', remoteUrl: '--upload-pack=evil' }).ok).toBe(
      false,
    );

    // Connect via owner/repo shorthand
    const conn = manageGitRemote(ws, { action: 'connect', remoteUrl: 'rbaccaro/pipegravity' });
    expect(conn.ok).toBe(true);
    expect(readGitSnapshot(ws).remoteUrl).toBe('https://github.com/rbaccaro/pipegravity.git');

    // Update existing origin URL
    const upd = manageGitRemote(ws, {
      action: 'connect',
      remoteUrl: 'https://github.com/rbaccaro/other-app.git',
    });
    expect(upd.ok).toBe(true);
    expect(readGitSnapshot(ws).remoteUrl).toBe('https://github.com/rbaccaro/other-app.git');

    // Safely disconnect origin while keeping local repo & commits intact
    const disc = manageGitRemote(ws, { action: 'disconnect' });
    expect(disc.ok).toBe(true);
    const afterDisc = readGitSnapshot(ws);
    expect(afterDisc.isRepo).toBe(true);
    expect(afterDisc.remoteUrl).toBe('');
    expect(fs.existsSync(path.join(ws, 'index.html'))).toBe(true);
  });

  it('validates repository root against strict Antigravity Marketplace plugin rules', () => {
    const repoRoot = path.resolve(__dirname, '..');
    const result = validatePluginDirectory(repoRoot, 'repo-root');
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('never treats a nested folder inside a parent Git repo as its own repo (#28) and counts untracked files accurately with -uall (#31)', () => {
    const parentDir = makeTempDir('parent-git');
    const childDir = path.join(parentDir, 'child-app');
    fs.mkdirSync(childDir, { recursive: true });
    fs.writeFileSync(path.join(parentDir, 'stray.txt'), 'parent secret file\n');
    fs.writeFileSync(path.join(childDir, 'index.html'), '<h1>Child App</h1>\n');

    // Initialize parent repo
    const parentInit = initGitRepository(parentDir, {
      userName: 'Parent Dev',
      userEmail: 'parent@example.com',
      createGitignore: false,
    });
    expect(parentInit.ok).toBe(true);

    // Child folder inside parent repo must NOT report isRepo=true (#28)
    const beforeChildSnap = readGitSnapshot(childDir);
    expect(beforeChildSnap.isRepo).toBe(false);

    // Initializing Git in child folder creates its own isolated repo
    const childInit = initGitRepository(childDir, {
      userName: 'Child Dev',
      userEmail: 'child@example.com',
      createGitignore: false,
    });
    expect(childInit.ok).toBe(true);
    expect(readGitSnapshot(childDir).isRepo).toBe(true);

    // Untracked nested directories expand to individual files via -uall (#31)
    fs.mkdirSync(path.join(childDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(childDir, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(childDir, 'src', 'b.ts'), 'export const b = 2;\n');
    const dirtySnap = readGitSnapshot(childDir);
    expect(dirtySnap.dirtyCount).toBe(2);
    expect(dirtySnap.changedFiles.map((f) => f.file).sort()).toEqual(['src/a.ts', 'src/b.ts']);

    // Saving a checkpoint in childDir never stages parentDir/stray.txt
    const cp = saveCheckpoint(childDir, 'child checkpoint');
    expect(cp.ok).toBe(true);
    const parentLog = readGitSnapshot(parentDir);
    expect(parentLog.changedFiles.some((f) => f.file === 'stray.txt')).toBe(false);
  });
});
