// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  buildUpdatePrBranchArgs,
  classifyStaleMergedBranches,
  summarizeOpenPrs,
} from '../src/server/connection-model.mjs';

describe('open PR scanning & stale merged branch classification', () => {
  it('(a) surfaces a green mergeable open PR on another branch as Ready to Merge', () => {
    const prs = summarizeOpenPrs([
      {
        number: 74,
        title: 'fix(server): clear bootstrap inflight on error',
        headRefName: 'feat/other-branch-74',
        baseRefName: 'main',
        headRefOid: 'a'.repeat(40),
        isDraft: false,
        mergeable: 'MERGEABLE',
        url: 'https://github.com/org/repo/pull/74',
        statusCheckRollup: [
          { status: 'COMPLETED', conclusion: 'SUCCESS' },
          { status: 'COMPLETED', conclusion: 'SUCCESS' },
        ],
      },
    ]);
    expect(prs).toHaveLength(1);
    expect(prs[0].state).toBe('ready');
    expect(prs[0].badge).toBe('Ready to Merge');
    expect(prs[0].canMerge).toBe(true);
    expect(prs[0].headRefName).toBe('feat/other-branch-74');
  });

  it('(b) disables merge with exact inline reason for pending, failing, or conflicting PRs', () => {
    const prs = summarizeOpenPrs([
      {
        number: 75,
        title: 'feat: pending work',
        headRefName: 'feat/pending',
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        url: 'https://github.com/org/repo/pull/75',
        statusCheckRollup: [
          { status: 'COMPLETED', conclusion: 'SUCCESS' },
          { status: 'IN_PROGRESS', conclusion: '' },
        ],
      },
      {
        number: 76,
        title: 'fix: failing check',
        headRefName: 'feat/failing',
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        url: 'https://github.com/org/repo/pull/76',
        statusCheckRollup: [
          { status: 'COMPLETED', conclusion: 'FAILURE' },
        ],
      },
      {
        number: 77,
        title: 'chore: conflict',
        headRefName: 'feat/conflict',
        baseRefName: 'main',
        mergeable: 'CONFLICTING',
        url: 'https://github.com/org/repo/pull/77',
        statusCheckRollup: [
          { status: 'COMPLETED', conclusion: 'SUCCESS' },
        ],
      },
    ]);

    expect(prs[0].state).toBe('pending');
    expect(prs[0].canMerge).toBe(false);
    expect(prs[0].reason).toContain('Waiting for 1 check(s)');

    expect(prs[1].state).toBe('failed');
    expect(prs[1].canMerge).toBe(false);
    expect(prs[1].reason).toContain('1 check(s) failing');

    expect(prs[2].state).toBe('blocked');
    expect(prs[2].badge).toBe('Conflicts');
    expect(prs[2].canMerge).toBe(false);
    expect(prs[2].reason).toContain('Merge conflicts');
  });

  it('deduplicates re-run statusCheckRollup entries so a newer green check supersedes an older failure', () => {
    const prs = summarizeOpenPrs([
      {
        number: 75,
        title: 'chore(sot): enforce canonical owners',
        headRefName: 'chore/sot-75',
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        url: 'https://github.com/org/repo/pull/75',
        statusCheckRollup: [
          { name: 'CI / check', status: 'COMPLETED', conclusion: 'FAILURE', completedAt: '2026-12-31T12:00:00Z' } as unknown as { status: string; conclusion: string },
          { name: 'CI / check', status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: '2026-12-31T12:05:00Z' } as unknown as { status: string; conclusion: string },
        ],
      },
    ]);
    expect(prs[0].failed).toBe(0);
    expect(prs[0].passed).toBe(1);
    expect(prs[0].state).toBe('ready');
    expect(prs[0].badge).toBe('Ready to Merge');
    expect(prs[0].canMerge).toBe(true);
  });

  it('flags mergeStateStatus=BEHIND as Needs Update instead of Ready to Merge and validates update-branch argv', () => {
    const prs = summarizeOpenPrs([
      {
        number: 76,
        title: 'ci(deploy): align Production promotion',
        headRefName: 'ci/prod-76',
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'BEHIND',
        url: 'https://github.com/org/repo/pull/76',
        statusCheckRollup: [
          { name: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' } as unknown as { status: string; conclusion: string },
        ],
      },
    ]);
    expect(prs[0].state).toBe('blocked');
    expect(prs[0].badge).toBe('Needs Update');
    expect(prs[0].canMerge).toBe(false);
    expect(prs[0].needsUpdate).toBe(true);
    expect(prs[0].reason).toContain('behind main');

    expect(buildUpdatePrBranchArgs(76)).toEqual({ ok: true, args: ['pr', 'update-branch', '76'] });
    expect(buildUpdatePrBranchArgs('76; rm -rf /').ok).toBe(false);
  });

  it('(c) identifies merged local branches eligible for cleanup and (d) protects base, bot, dirty, and unmerged branches', () => {
    const res = classifyStaleMergedBranches({
      localBranches: [
        'main',
        'feat/merged-done',
        'feat/wip-dirty',
        'feat/unmerged-active',
        'dependabot/npm_and_yarn/vite-6',
        'renovate/eslint-9',
        'release-please--branches--main',
      ],
      mergedBranches: [
        'main',
        'feat/merged-done',
        'feat/wip-dirty',
        'dependabot/npm_and_yarn/vite-6',
        'renovate/eslint-9',
        'release-please--branches--main',
      ],
      baseBranch: 'main',
      currentBranch: 'feat/wip-dirty',
      dirtyCount: 2,
    });

    expect(res.cleanableBranches).toEqual(['feat/merged-done']);
    expect(res.protectedSkipped).toContain('main');
    expect(res.protectedSkipped).toContain('feat/wip-dirty');
    expect(res.protectedSkipped).toContain('dependabot/npm_and_yarn/vite-6');
    expect(res.protectedSkipped).toContain('renovate/eslint-9');
    expect(res.protectedSkipped).toContain('release-please--branches--main');
    expect(res.cleanableBranches).not.toContain('feat/unmerged-active');
  });
});
