// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  resolveBranchMentalModel,
  resolveRoleAwareCtaLabel,
} from '../src/server/release-state-machine.mjs';

describe('resolveBranchMentalModel', () => {
  it('hides the working-branch chip when clean on the base branch', () => {
    const model = resolveBranchMentalModel({
      isRepo: true,
      branch: 'main',
      baseBranch: 'main',
      dirtyCount: 0,
      aheadCount: 0,
      behindCount: 0,
    });
    expect(model.onFeatureBranch).toBe(false);
    expect(model.chipLabel).toBe('');
    expect(model.subtitle).toBe('');
  });

  it('warns when editing directly on the base branch', () => {
    const model = resolveBranchMentalModel({
      isRepo: true,
      branch: 'main',
      baseBranch: 'main',
      dirtyCount: 3,
      aheadCount: 0,
    });
    expect(model.onFeatureBranch).toBe(false);
    expect(model.hasLocalEdits).toBe(true);
    expect(model.chipState).toBe('drift');
    expect(model.subtitle).toContain('new branch & PR');
  });

  it('shows You: <branch> with edits not yet in baseBranch', () => {
    const model = resolveBranchMentalModel({
      isRepo: true,
      branch: 'feat/navbar',
      baseBranch: 'main',
      dirtyCount: 2,
      aheadCount: 1,
    });
    expect(model.onFeatureBranch).toBe(true);
    expect(model.chipLabel).toBe('You: feat/navbar');
    expect(model.chipMeta).toBe('2 edits');
    expect(model.subtitle).toContain('not in main yet');
  });

  it('flags feature branch behind baseBranch', () => {
    const model = resolveBranchMentalModel({
      isRepo: true,
      branch: 'feat/navbar',
      baseBranch: 'main',
      behindCount: 2,
    });
    expect(model.behindBase).toBe(2);
    expect(model.chipMeta).toBe('behind 2');
    expect(model.chipState).toBe('drift');
    expect(model.subtitle).toContain('moved ahead by 2 commits');
  });

  it('flags PR merge conflicts with error state', () => {
    const model = resolveBranchMentalModel({
      isRepo: true,
      branch: 'feat/navbar',
      baseBranch: 'main',
      hasOpenPr: true,
      prNumber: 42,
      prMergeable: false,
    });
    expect(model.hasConflict).toBe(true);
    expect(model.chipMeta).toBe('conflict');
    expect(model.chipState).toBe('error');
    expect(model.subtitle).toContain('#42 conflicts with main');
  });
});

describe('resolveRoleAwareCtaLabel', () => {
  it('never shows Deploy Stage or Promote Prod to a Builder', () => {
    const res = resolveRoleAwareCtaLabel({
      role: 'builder',
      canReview: false,
      canDeploy: false,
      stageBehind: true,
      prodBehind: true,
      hasAnyLink: true,
    });
    expect(res).toEqual({ label: 'Up to Date', dotClass: 'live' });
  });

  it('shows Sync Branch for a feature branch behind main', () => {
    const res = resolveRoleAwareCtaLabel({
      role: 'builder',
      canReview: false,
      canDeploy: false,
      onFeatureBranch: true,
      behindBase: 3,
    });
    expect(res).toEqual({ label: 'Sync Branch', dotClass: 'warn' });
  });

  it('prioritizes Fix Conflicts over Open PR and Promote Prod', () => {
    const res = resolveRoleAwareCtaLabel({
      role: 'release_owner',
      canReview: true,
      canDeploy: true,
      hasConflict: true,
      hasLocalEdits: true,
      prodBehind: true,
    });
    expect(res).toEqual({ label: 'Fix Conflicts', dotClass: 'error' });
  });

  it('shows Ready to merge to Reviewers and Waiting review to Builders on green PR', () => {
    const reviewer = resolveRoleAwareCtaLabel({
      role: 'reviewer',
      canReview: true,
      canDeploy: false,
      hasOpenPr: true,
      prChecksGreen: true,
    });
    const builder = resolveRoleAwareCtaLabel({
      role: 'builder',
      canReview: false,
      canDeploy: false,
      hasOpenPr: true,
      prChecksGreen: true,
    });
    expect(reviewer).toEqual({ label: 'Ready to merge', dotClass: 'warn' });
    expect(builder).toEqual({ label: 'Waiting review', dotClass: 'live' });
  });

  it('shows Deploy Stage before Promote Prod for Release Owners', () => {
    expect(
      resolveRoleAwareCtaLabel({
        role: 'release_owner',
        canDeploy: true,
        stageBehind: true,
        prodBehind: true,
      }),
    ).toEqual({ label: 'Deploy Stage', dotClass: 'warn' });

    expect(
      resolveRoleAwareCtaLabel({
        role: 'release_owner',
        canDeploy: true,
        stageBehind: false,
        prodBehind: true,
      }),
    ).toEqual({ label: 'Promote Prod', dotClass: 'warn' });
  });
});
