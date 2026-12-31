// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyLocalBranches,
  groupBranchesForDropdown,
  isBotManagedBranch,
} from '../src/server/ci-scaffold.mjs';
import { isSquashMergedBranchBySubject } from '../src/server/connection-model.mjs';
import {
  cleanSquashMergedBranches,
  discardLocalBranches,
  postMergeAutoSync,
  readGitSnapshot,
} from '../src/server/git-ops.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeFakeGh(dir: string, scriptBody: string): string {
  const binPath = path.join(dir, 'fake-gh.mjs');
  fs.writeFileSync(binPath, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o755 });
  return binPath;
}

function initRepoWithRemote(baseBranch = 'main') {
  const root = makeTempDir('pg-branch-clean-');
  const bare = path.join(root, 'remote.git');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(bare);
  fs.mkdirSync(repo);
  git(bare, ['init', '--bare', '-b', baseBranch]);
  git(repo, ['init', '-b', baseBranch]);
  git(repo, ['config', 'user.name', 'Test User']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'chore: initial commit']);
  git(repo, ['remote', 'add', 'origin', bare]);
  git(repo, ['push', '-u', 'origin', baseBranch]);
  return { root, bare, repo };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Branch dropdown grouping and bot branch filtering', () => {
  it('identifies bot-managed branches accurately', () => {
    expect(isBotManagedBranch('release-please--branches--main')).toBe(true);
    expect(isBotManagedBranch('origin/dependabot/npm_and_yarn/vite-5')).toBe(true);
    expect(isBotManagedBranch('renovate/typescript-5.x')).toBe(true);
    expect(isBotManagedBranch('feat/grouped-branches')).toBe(false);
    expect(isBotManagedBranch('main')).toBe(false);
  });

  it('groups branches into Active / Default, Open PR, and Local Only without bot clutter', () => {
    const grouped = groupBranchesForDropdown({
      branches: [
        'main',
        'feat/open-pr',
        'local/scratch-exp',
        'release-please--branches--main',
        'dependabot/npm_and_yarn/zod-3',
      ],
      activeBranch: 'feat/open-pr',
      baseBranch: 'main',
      openPrBranches: ['feat/open-pr', 'feat/other-pr'],
    });
    expect(grouped.activeDefault).toEqual(['main', 'feat/open-pr']);
    expect(grouped.openPr).toEqual([]);
    expect(grouped.localOnly).toEqual(['local/scratch-exp']);

    const groupedOnMain = groupBranchesForDropdown({
      branches: ['main', 'feat/open-pr', 'local/scratch-exp', 'dependabot/foo'],
      activeBranch: 'main',
      baseBranch: 'main',
      openPrBranches: ['feat/open-pr'],
    });
    expect(groupedOnMain.activeDefault).toEqual(['main']);
    expect(groupedOnMain.openPr).toEqual(['feat/open-pr']);
    expect(groupedOnMain.localOnly).toEqual(['local/scratch-exp']);
  });
});

describe('Safe branch classification and explicit force-delete confirmation', () => {
  it('classifies merged vs unmerged and never deletes current or baseBranch', () => {
    const res = classifyLocalBranches({
      branches: ['main', 'feat/current', 'feat/merged', 'local/wip'],
      mergedBranches: ['main', 'feat/current', 'feat/merged'],
      baseBranch: 'main',
      currentBranch: 'feat/current',
    });
    expect(res.toDelete).toEqual(['feat/merged']);
    expect(res.unmerged).toEqual(['local/wip']);
  });

  it('requires confirmed: true for git branch -D and protects current/baseBranch', () => {
    const { repo } = initRepoWithRemote('main');
    git(repo, ['checkout', '-b', 'local/unmerged-a']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '-m', 'feat: unmerged a']);
    git(repo, ['checkout', 'main']);

    // Without confirmation: refuses and keeps branch
    const blocked = discardLocalBranches(repo, ['local/unmerged-a'], {
      baseBranch: 'main',
      confirmed: false,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toMatch(/confirmation/i);
    expect(git(repo, ['branch', '--list', 'local/unmerged-a'])).toContain('local/unmerged-a');

    // Refuses protected base branch even when confirmed: true
    const protectBase = discardLocalBranches(repo, ['main'], {
      baseBranch: 'main',
      confirmed: true,
    });
    expect(protectBase.ok).toBe(false);
    expect(protectBase.deletedBranches).toEqual([]);

    // With confirmation: deletes only the checked branch
    const allowed = discardLocalBranches(repo, ['local/unmerged-a'], {
      baseBranch: 'main',
      confirmed: true,
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.deletedBranches).toEqual(['local/unmerged-a']);
    expect(git(repo, ['branch', '--list', 'local/unmerged-a'])).toBe('');
  });

  it('auto-deletes merged branches and returns commit metadata for remaining unmerged local-only branches', () => {
    const { root, repo } = initRepoWithRemote('main');
    git(repo, ['checkout', '-b', 'feat/merged-fast']);
    fs.writeFileSync(path.join(repo, 'm.txt'), 'merged\n');
    git(repo, ['add', 'm.txt']);
    git(repo, ['commit', '-m', 'feat: merged fast']);
    git(repo, ['checkout', 'main']);
    git(repo, ['merge', '--no-ff', 'feat/merged-fast', '-m', 'merge feat/merged-fast']);

    git(repo, ['checkout', '-b', 'local/keep-me']);
    fs.writeFileSync(path.join(repo, 'k.txt'), 'keep\n');
    git(repo, ['add', 'k.txt']);
    git(repo, ['commit', '-m', 'wip: experiment metadata']);
    git(repo, ['checkout', 'main']);

    const snap = readGitSnapshot(repo, 'main');
    expect(snap.localOnlyBranches).toContain('local/keep-me');
    expect(snap.branchMeta?.['local/keep-me']?.lastCommitSubject).toBe('wip: experiment metadata');

    const fakeGh = makeFakeGh(root, 'console.log("[]");');
    const clean = cleanSquashMergedBranches(repo, {
      baseBranch: 'main',
      ghBin: fakeGh,
      prune: true,
    });
    expect(clean.deletedBranches).toContain('feat/merged-fast');
    expect(clean.unmergedBranches).toContain('local/keep-me');
    const detail = clean.unmergedDetails?.find((d) => d.name === 'local/keep-me');
    expect(detail?.lastCommitSubject).toBe('wip: experiment metadata');
    expect(detail?.lastCommitDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('postMergeAutoSync switches to baseBranch, pulls, prunes, and deletes merged branch when clean', () => {
    const { root, repo } = initRepoWithRemote('main');
    git(repo, ['checkout', '-b', 'feat/merged-pr']);
    fs.writeFileSync(path.join(repo, 'p.txt'), 'pr\n');
    git(repo, ['add', 'p.txt']);
    git(repo, ['commit', '-m', 'feat: pr work']);
    const headSha = git(repo, ['rev-parse', 'HEAD']);

    // Simulate merge on main + push to remote
    git(repo, ['checkout', 'main']);
    git(repo, ['merge', '--ff-only', 'feat/merged-pr']);
    git(repo, ['push', 'origin', 'main']);
    git(repo, ['checkout', 'feat/merged-pr']);

    const fakeGh = makeFakeGh(
      root,
      `console.log(JSON.stringify({ state: 'MERGED', baseRefName: 'main', headRefOid: '${headSha}', mergeCommit: { oid: '${headSha}' } }));`,
    );

    // Dirty tree must skip auto-sync
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'unsaved\n');
    const skipped = postMergeAutoSync(repo, { baseBranch: 'main', ghBin: fakeGh });
    expect(skipped.synced).toBe(false);
    expect(skipped.reason).toMatch(/uncommitted/i);
    expect(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feat/merged-pr');
    fs.unlinkSync(path.join(repo, 'dirty.txt'));

    // Clean tree syncs and cleans up merged branch
    const synced = postMergeAutoSync(repo, { baseBranch: 'main', ghBin: fakeGh });
    expect(synced.ok).toBe(true);
    expect(synced.synced).toBe(true);
    expect(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');
    expect(synced.deletedBranches).toContain('feat/merged-pr');
  });

  it('flags leftover squash-merged local branches by PR number or matching commit subject', () => {
    const byPr = isSquashMergedBranchBySubject(
      'ci: reuse built artifacts (#71)',
      [],
      [71, 72],
    );
    expect(byPr.matched).toBe(true);
    expect(byPr.prNumber).toBe('71');
    expect(byPr.reason).toContain('PR #71');

    const bySubject = isSquashMergedBranchBySubject(
      'fix(ui): remove duplicate badge',
      ['feat: add header', 'fix(ui): remove duplicate badge'],
      [],
    );
    expect(bySubject.matched).toBe(true);

    const unmatched = isSquashMergedBranchBySubject(
      'wip: local draft experiment',
      ['feat: add header'],
      [71],
    );
    expect(unmatched.matched).toBe(false);
  });
});
