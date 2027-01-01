// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { computeReleasePipelineState } from '../src/server/release-state-machine.mjs';

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const DIGEST_A = 'us-west1-docker.pkg.dev/org/repo/app@sha256:11111111222222223333333344444444';
const DIGEST_B = 'us-west1-docker.pkg.dev/org/repo/app@sha256:55555555666666667777777788888888';

describe('computeReleasePipelineState', () => {
  it('handles dirty tree, open PR, and failing PR checks', () => {
    const dirty = computeReleasePipelineState({
      baseBranch: 'main',
      dirtyCount: 3,
      aheadCount: 1,
      hasLocalChecks: true,
      localCheckStatus: 'passed',
    });
    expect(dirty.steps.pr.status).toBe('idle');
    expect(dirty.steps.pr.enabled).toBe(true);
    expect(dirty.steps.pr.badge).toBe('Changes to PR');

    const failingPr = computeReleasePipelineState({
      baseBranch: 'main',
      hasOpenPr: true,
      prUrl: 'https://github.com/org/repo/pull/42',
      prChecks: { total: 4, passed: 2, failed: 2, pending: 0 },
    });
    expect(failingPr.steps.pr.status).toBe('failed');
    expect(failingPr.steps.pr.enabled).toBe(false);
    expect(failingPr.steps.pr.secondaryCta).toBe('Fix in Chat');
    expect(failingPr.steps.pr.reason).toContain('2 PR check(s) failing');

    const greenPr = computeReleasePipelineState({
      baseBranch: 'main',
      hasOpenPr: true,
      prUrl: 'https://github.com/org/repo/pull/42',
      prChecks: { total: 4, passed: 4, failed: 0, pending: 0 },
      prMergeable: true,
    });
    expect(greenPr.steps.pr.status).toBe('passed');
    expect(greenPr.steps.pr.enabled).toBe(true);
    expect(greenPr.steps.pr.badge).toBe('Ready to merge');
  });

  it('locks/unlocks Staging accurately across main CI in_progress, failure, and success', () => {
    const ciRunning = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_B,
      targetCi: { status: 'in_progress', passed: 2, total: 5, pending: 3 },
      stageConfigured: true,
      stageDeployedSha: SHA_A,
      stageHealthy: true,
    });
    expect(ciRunning.steps.target_ci.status).toBe('running');
    expect(ciRunning.steps.deploy_stage.enabled).toBe(false);
    expect(ciRunning.steps.deploy_stage.status).toBe('waiting');
    expect(ciRunning.steps.deploy_stage.reason).toContain('Waiting for CI on main@bbbbbbb');

    const ciFailed = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_B,
      targetCi: { status: 'failure', passed: 3, total: 5, failed: 2 },
      stageConfigured: true,
      stageDeployedSha: SHA_A,
      stageHealthy: true,
    });
    expect(ciFailed.steps.target_ci.status).toBe('failed');
    expect(ciFailed.steps.target_ci.primaryCta).toBe('Re-run failed');
    expect(ciFailed.steps.deploy_stage.enabled).toBe(false);
    expect(ciFailed.steps.deploy_stage.status).toBe('blocked');

    const ciPassed = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_B,
      targetCi: { status: 'success', passed: 5, total: 5 },
      stageConfigured: true,
      stageDeployedSha: SHA_A,
      stageHealthy: true,
    });
    expect(ciPassed.steps.target_ci.status).toBe('passed');
    expect(ciPassed.steps.deploy_stage.enabled).toBe(true);
    expect(ciPassed.steps.deploy_stage.badge).toBe('Update available');
    expect(ciPassed.steps.deploy_stage.primaryCta).toBe('Deploy to Staging');
    expect(ciPassed.steps.deploy_stage.reason).toBe('Staging is behind main · aaaaaaa → bbbbbbb');
  });

  it('recovers active Staging deploy and locks conflicting downstream actions with active step name', () => {
    const state = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_B,
      stageConfigured: true,
      stageRun: {
        databaseId: 12345,
        status: 'in_progress',
        url: 'https://github.com/org/repo/actions/runs/12345',
        activeStepName: 'Verify canary',
      },
      stageE2eConfigured: true,
      prodConfigured: true,
      rollbackConfigured: true,
      hasPreviousProdRevision: true,
    });
    expect(state.activeGlobalRun?.target).toBe('stage');
    expect(state.activeGlobalRun?.activeStepName).toBe('Verify canary');
    expect(state.steps.deploy_stage.status).toBe('running');
    expect(state.steps.deploy_stage.enabled).toBe(false);
    expect(state.steps.deploy_stage.secondaryCta).toBe('Cancel Run');
    expect(state.steps.deploy_stage.reason).toBe('Waiting for Stage deploy #12345 (step: Verify canary)');
    expect(state.steps.stage_e2e.enabled).toBe(false);
    expect(state.steps.deploy_prod.enabled).toBe(false);
    expect(state.steps.deploy_prod.badge).toBe('Waiting for Staging');
    expect(state.steps.deploy_prod.reason).toBe('Waiting for Stage deploy #12345 (step: Verify canary)');
    // Emergency rollback must NEVER lock on CI or Staging runs (only guarded by explicit confirmation)
    expect(state.steps.rollback_prod.enabled).toBe(true);
    expect(state.steps.rollback_prod.requiresConfirm).toBe(true);
  });

  it('locks Deploy to Staging as Up to Date when Stage matches HEAD, while unlocking Promote if Prod is behind', () => {
    const state = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_B,
      targetCi: { status: 'success', passed: 5, total: 5 },
      stageConfigured: true,
      stageDeployedSha: SHA_B,
      stageDeployedDigest: DIGEST_B,
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: SHA_A,
      prodDeployedDigest: DIGEST_A,
      prodHealthy: true,
    });
    expect(state.steps.deploy_stage.status).toBe('up_to_date');
    expect(state.steps.deploy_stage.enabled).toBe(false);
    expect(state.steps.deploy_stage.badge).toBe('Up to Date');
    expect(state.steps.deploy_stage.secondaryCta).toBe('Redeploy');
    expect(state.steps.deploy_stage.reason).toBe('Matches main · bbbbbbb');

    // Promote is unlocked purely from live verified Staging state (no session click flag!)
    expect(state.steps.deploy_prod.enabled).toBe(true);
    expect(state.steps.deploy_prod.requiresConfirm).toBe(true);
    expect(state.steps.deploy_prod.imageDigest).toBe(DIGEST_B);
    expect(state.steps.deploy_prod.badge).toBe('Update available');
    expect(state.steps.deploy_prod.primaryCta).toBe('Promote to Prod');
    expect(state.steps.deploy_prod.reason).toBe('Production is behind Staging · 11111111 → 55555555');
  });

  it('locks Promote to Production as Up to Date when Prod matches Stage', () => {
    const state = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_B,
      targetCi: { status: 'success', passed: 5, total: 5 },
      stageConfigured: true,
      stageDeployedSha: SHA_B,
      stageDeployedDigest: DIGEST_B,
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: SHA_B,
      prodDeployedDigest: DIGEST_B,
      prodHealthy: true,
    });
    expect(state.steps.deploy_prod.status).toBe('up_to_date');
    expect(state.steps.deploy_prod.enabled).toBe(false);
    expect(state.steps.deploy_prod.badge).toBe('Up to Date');
    expect(state.steps.deploy_prod.reason).toBe('Matches Staging · 55555555');
  });

  it('enables Rollback Production only when a prior Prod revision exists', () => {
    const noPrev = computeReleasePipelineState({
      rollbackConfigured: true,
      hasPreviousProdRevision: false,
    });
    expect(noPrev.steps.rollback_prod.enabled).toBe(false);
    expect(noPrev.steps.rollback_prod.status).toBe('blocked');
    expect(noPrev.steps.rollback_prod.reason).toContain('No previous Production revision');

    const withPrev = computeReleasePipelineState({
      rollbackConfigured: true,
      hasPreviousProdRevision: true,
    });
    expect(withPrev.steps.rollback_prod.enabled).toBe(true);
    expect(withPrev.steps.rollback_prod.requiresConfirm).toBe(true);
  });
});
