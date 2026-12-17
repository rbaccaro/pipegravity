// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cloneGitRepository,
  initGitRepository,
  manageBranch,
  manageGitRemote,
  normalizeBranchName,
  normalizeCloneRepoUrl,
  parseGithubRepoSlug,
  readGitSnapshot,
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

  it('clones a local Git repository into a target parent directory cleanly', () => {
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

    const cloned = cloneGitRepository(`file://${sourceRepo}`, destParent, 'my-cloned-app');
    expect(cloned.ok).toBe(true);
    expect(cloned.targetDir).toBe(path.join(destParent, 'my-cloned-app'));
    expect(fs.existsSync(path.join(cloned.targetDir, 'index.html'))).toBe(true);
    expect(readGitSnapshot(cloned.targetDir).isRepo).toBe(true);

    // Re-running against the existing cloned git directory opens it cleanly instead of failing
    const reopen = cloneGitRepository(`file://${sourceRepo}`, destParent, 'my-cloned-app');
    expect(reopen.ok).toBe(true);
    expect(reopen.alreadyExisted).toBe(true);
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
});
