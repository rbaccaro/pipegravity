// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildPublicIssueUrl, shouldAutoPollCiRun } from '../src/server/connection-model.mjs';
import { buildPipegravityFourWorkflowPlan } from '../src/server/gcloud-deploy.mjs';
import { computeReleasePipelineState } from '../src/server/release-state-machine.mjs';

describe('Release badges, Unverified drift clarity & cross-step concurrency', () => {
  it('reports Update available from GH SHA drift, Up to Date when GH SHAs match (zero-terminal), and Unverified when SHAs are missing', () => {
    const mismatch = computeReleasePipelineState({
      hasLocalChecks: true,
      baseBranch: 'main',
      targetBranchSha: 'be80113abcdef0',
      stageConfigured: true,
      prodConfigured: true,
      rollbackConfigured: true,
      hasLiveCloudServices: true,
      stageDeployedSha: 'be80113abcdef0',
      prodDeployedSha: '23fcf1fabcdef0',
      stageDeployedDigest: '',
      prodDeployedDigest: '',
      stageHealthy: true,
      prodHealthy: true,
      targetCi: { status: 'success', passed: 3, failed: 0, pending: 0, total: 3 },
      stageRun: { status: 'completed', conclusion: 'success', headSha: 'be80113abcdef0' },
      prodRun: { status: 'completed', conclusion: 'success', headSha: '23fcf1fabcdef0' },
    });
    expect(mismatch.steps.deploy_prod.status).toBe('idle');
    expect(mismatch.steps.deploy_prod.badge).toBe('Update available');
    expect(mismatch.steps.deploy_prod.enabled).toBe(true);
    expect(mismatch.steps.deploy_prod.reason).toContain('23fcf1f');
    expect(mismatch.steps.deploy_prod.reason).toContain('be80113');
    expect(mismatch.steps.deploy_prod.reason).not.toContain('re-authenticate gcloud');

    const matchingShasNoDigests = computeReleasePipelineState({
      hasLocalChecks: true,
      baseBranch: 'main',
      targetBranchSha: 'be80113abcdef0',
      stageConfigured: true,
      prodConfigured: true,
      rollbackConfigured: true,
      hasLiveCloudServices: true,
      stageDeployedSha: 'be80113abcdef0',
      prodDeployedSha: 'be80113abcdef0',
      stageDeployedDigest: '',
      prodDeployedDigest: '',
      stageHealthy: true,
      prodHealthy: true,
      targetCi: { status: 'success', passed: 3, failed: 0, pending: 0, total: 3 },
    });
    expect(matchingShasNoDigests.steps.deploy_prod.badge).toBe('Up to Date');
    expect(matchingShasNoDigests.steps.deploy_prod.status).toBe('up_to_date');
    expect(matchingShasNoDigests.steps.deploy_prod.reason).toContain('Matches Stage (be80113) via GitHub runs');

    const missingShasNoDigests = computeReleasePipelineState({
      hasLocalChecks: true,
      baseBranch: 'main',
      targetBranchSha: 'be80113abcdef0',
      stageConfigured: true,
      prodConfigured: true,
      rollbackConfigured: true,
      hasLiveCloudServices: true,
      stageDeployedSha: '',
      prodDeployedSha: '',
      stageDeployedDigest: '',
      prodDeployedDigest: '',
      stageHealthy: true,
      prodHealthy: true,
      targetCi: { status: 'success', passed: 3, failed: 0, pending: 0, total: 3 },
    });
    expect(missingShasNoDigests.steps.deploy_prod.badge).toBe('Unverified');
    expect(missingShasNoDigests.steps.deploy_prod.status).toBe('blocked');
    expect(missingShasNoDigests.steps.deploy_prod.reason).toContain('could not verify live Cloud Run image digests');

    const url = buildPublicIssueUrl({
      title: 'Preview error',
      body: 'Redacted body',
    });
    expect(url).toContain('https://github.com/rbaccaro/pipegravity/issues/new?');
    expect(url).toContain('title=Preview+error');
    expect(url).toContain('labels=bug%2Cneeds-triage');
  });

  it('locks Staging and Promote when a Production rollback is running, and never locks emergency Rollback on CI/Staging', () => {
    const rollbackActive = computeReleasePipelineState({
      hasLocalChecks: true,
      baseBranch: 'main',
      targetBranchSha: 'abc1234',
      stageConfigured: true,
      prodConfigured: true,
      rollbackConfigured: true,
      hasPreviousProdRevision: true,
      rollbackRun: { databaseId: 99, status: 'in_progress', activeStepName: 'Shift traffic', url: 'https://example.com/99' },
      targetCi: { status: 'success', passed: 1, failed: 0, pending: 0, total: 1 },
    });
    expect(rollbackActive.activeGlobalRun?.target).toBe('rollback');
    expect(rollbackActive.steps.deploy_stage.status).toBe('waiting');
    expect(rollbackActive.steps.deploy_stage.reason).toContain('Production rollback #99');
    expect(rollbackActive.steps.deploy_prod.status).toBe('waiting');
    expect(rollbackActive.steps.rollback_prod.status).toBe('running');

    const ciAndStageActive = computeReleasePipelineState({
      hasLocalChecks: true,
      baseBranch: 'main',
      targetBranchSha: 'abc1234',
      stageConfigured: true,
      prodConfigured: true,
      rollbackConfigured: true,
      hasPreviousProdRevision: true,
      stageRun: { databaseId: 77, status: 'in_progress' },
      targetCi: { status: 'in_progress', passed: 0, failed: 0, pending: 2, total: 2 },
    });
    expect(ciAndStageActive.steps.rollback_prod.enabled).toBe(true);
    expect(ciAndStageActive.steps.rollback_prod.badge).toBe('Ready');
  });

  it('auto-polls across all active remote run targets and stops when idle', () => {
    expect(shouldAutoPollCiRun({ rollbackRun: { status: 'queued' } })).toBe(true);
    expect(shouldAutoPollCiRun({ releaseState: { activeGlobalRun: { target: 'prod' } } })).toBe(true);
    expect(shouldAutoPollCiRun({ releaseState: { steps: { deploy_prod: { badge: 'Waiting for Staging' } } } })).toBe(true);
    expect(shouldAutoPollCiRun({ releaseState: { steps: { rollback_prod: { status: 'running' } } } })).toBe(true);
    expect(
      shouldAutoPollCiRun({
        stageRun: { status: 'completed' },
        prodRun: { status: 'completed' },
        ci: { pending: 0 },
      }),
    ).toBe(false);
  });

  it('emits cancel-in-progress: false concurrency groups on generated deploy, promote, and rollback workflows', () => {
    const plan = buildPipegravityFourWorkflowPlan({
      baseBranch: 'main',
      stageService: 'svc-stage',
      prodService: 'svc-prod',
    });
    const stageWf = plan.files.find((f) => f.path.includes('deploy-staging'));
    const prodWf = plan.files.find((f) => f.path.includes('promote-production'));
    const rollbackWf = plan.files.find((f) => f.path.includes('rollback-production'));
    expect(stageWf?.yaml).toContain('group: deploy-staging');
    expect(stageWf?.yaml).toContain('cancel-in-progress: false');
    expect(prodWf?.yaml).toContain('group: deploy-production');
    expect(prodWf?.yaml).toContain('cancel-in-progress: false');
    expect(rollbackWf?.yaml).toContain('group: deploy-production');
    expect(rollbackWf?.yaml).toContain('cancel-in-progress: false');
  });

  it('uses SOT stepBadgeClass (never defaulting unknown to green), resilient polling, and avoids duplicate Synced button', () => {
    const appTs = fs.readFileSync(path.join(process.cwd(), 'src/ui/app.ts'), 'utf8');
    expect(appTs).toContain('const stepBadgeClass =');
    expect(appTs).toContain('ciPollInFlight');
    expect(appTs).toContain('ciPollConsecutiveErrors');
    expect(appTs).toContain("nothingToPr && prBtnLabel === 'Synced' ? ''");
    expect(appTs).not.toContain('const rollbackBadge = stageRunning || prodRunning');
  });
});
