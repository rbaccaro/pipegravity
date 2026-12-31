// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { evaluateWorkflowDispatchGate } from '../src/server/ci-scaffold.mjs';
import {
  classifyStaleMergedBranches,
  detectProdWifUpgradeOpportunity,
  findActiveWorkflowRun,
  summarizeGhRunJobs,
  summarizeOpenPrs,
} from '../src/server/connection-model.mjs';
import {
  computeReleasePipelineState,
  didTargetJobSucceed,
  resolveLastSuccessfulTargetRun,
} from '../src/server/release-state-machine.mjs';

const SHA_OLD = '1111111111111111111111111111111111111111';
const SHA_NEW = '2222222222222222222222222222222222222222';
const DIGEST_OLD = 'us-west1-docker.pkg.dev/org/app/web@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const DIGEST_NEW = 'us-west1-docker.pkg.dev/org/app/web@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

describe('End-to-End Release Pipeline Audit (All 8 Proof Cases)', () => {
  it('1. shared deploy.yml: deploy-staging=success + deploy-production=skipped → Stage Up to Date, Prod unlocked', () => {
    const runs = [
      {
        databaseId: 2002,
        status: 'completed',
        conclusion: 'success',
        headSha: SHA_NEW,
        url: 'https://github.com/org/repo/actions/runs/2002',
        jobs: [
          { name: 'Stage Digest Build, Proxy Patch, Canary Verify & Promote (WIF)', status: 'completed', conclusion: 'success' },
          { name: 'Promote Verified Digest to Production (Manual Gate)', status: 'completed', conclusion: 'skipped' },
        ],
      },
      {
        databaseId: 2001,
        status: 'completed',
        conclusion: 'success',
        headSha: SHA_OLD,
        url: 'https://github.com/org/repo/actions/runs/2001',
        jobs: [
          { name: 'Deploy Staging', status: 'completed', conclusion: 'success' },
          { name: 'Deploy Production', status: 'completed', conclusion: 'success' },
        ],
      },
    ];

    expect(didTargetJobSucceed(runs[0], 'stage', true)).toBe(true);
    expect(didTargetJobSucceed(runs[0], 'prod', true)).toBe(false);

    const lastStage = resolveLastSuccessfulTargetRun(runs, 'stage', true);
    const lastProd = resolveLastSuccessfulTargetRun(runs, 'prod', true);
    expect(lastStage?.headSha).toBe(SHA_NEW);
    expect(lastProd?.headSha).toBe(SHA_OLD);

    const state = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_NEW,
      targetCi: { status: 'success', passed: 6, total: 6 },
      stageConfigured: true,
      stageDeployedSha: lastStage?.headSha || '',
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: lastProd?.headSha || '',
      prodHealthy: true,
    });
    expect(state.steps.deploy_stage.status).toBe('up_to_date');
    expect(state.steps.deploy_stage.enabled).toBe(false);
    expect(state.steps.deploy_prod.enabled).toBe(true);
    expect(state.steps.deploy_prod.badge).toBe('Update available');
    expect(state.steps.deploy_prod.primaryCta).toBe('Promote to Prod');
    expect(state.steps.deploy_prod.reason).toBe('Production is behind Staging · 1111111 → 2222222');
  });

  it('2. digest mismatch: even when SHAs match, prodDigest !== stageDigest keeps Prod unlocked/stale', () => {
    const state = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_NEW,
      targetCi: { status: 'success', passed: 6, total: 6 },
      stageConfigured: true,
      stageDeployedSha: SHA_NEW,
      stageDeployedDigest: DIGEST_NEW,
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: SHA_NEW,
      prodDeployedDigest: DIGEST_OLD,
      prodHealthy: true,
    });
    expect(state.steps.deploy_prod.enabled).toBe(true);
    expect(state.steps.deploy_prod.status).not.toBe('up_to_date');
    expect(state.steps.deploy_prod.imageDigest).toBe(DIGEST_NEW);
  });

  it('3. full sync: main === stage === prod with matching digests → both locked Up to Date', () => {
    const state = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_NEW,
      targetCi: { status: 'success', passed: 6, total: 6 },
      stageConfigured: true,
      stageDeployedSha: SHA_NEW,
      stageDeployedDigest: DIGEST_NEW,
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: SHA_NEW,
      prodDeployedDigest: DIGEST_NEW,
      prodHealthy: true,
    });
    expect(state.steps.deploy_stage.status).toBe('up_to_date');
    expect(state.steps.deploy_stage.enabled).toBe(false);
    expect(state.steps.deploy_prod.status).toBe('up_to_date');
    expect(state.steps.deploy_prod.enabled).toBe(false);
  });

  it('4. new commit on main: CI in_progress locks Deploy; CI success unlocks Deploy', () => {
    const running = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_NEW,
      targetCi: { status: 'in_progress', passed: 3, total: 6, pending: 3 },
      stageConfigured: true,
      stageDeployedSha: SHA_OLD,
      stageHealthy: true,
    });
    expect(running.steps.deploy_stage.enabled).toBe(false);
    expect(running.steps.deploy_stage.status).toBe('waiting');
    expect(running.steps.deploy_stage.reason).toContain('Waiting for CI on main@2222222');

    const green = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_NEW,
      targetCi: { status: 'success', passed: 6, total: 6 },
      stageConfigured: true,
      stageDeployedSha: SHA_OLD,
      stageHealthy: true,
    });
    expect(green.steps.deploy_stage.enabled).toBe(true);
    expect(green.steps.deploy_stage.badge).toBe('Update available');
    expect(green.steps.deploy_stage.primaryCta).toBe('Deploy to Staging');
  });

  it('5. active remote run started outside UI is recovered with live step name and blocks duplicate clicks', () => {
    const active = findActiveWorkflowRun([
      { databaseId: 9001, status: 'in_progress', url: 'https://github.com/org/repo/actions/runs/9001' },
    ]);
    const jobs = summarizeGhRunJobs([
      {
        name: 'Deploy Staging',
        status: 'in_progress',
        steps: [
          { name: 'Checkout', status: 'completed', conclusion: 'success' },
          { name: 'Verify canary', status: 'in_progress' },
        ],
      },
    ]);
    const state = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_NEW,
      stageConfigured: true,
      stageRun: { ...active, activeStepName: jobs.activeStepName },
      prodConfigured: true,
    });
    expect(state.activeGlobalRun?.runId).toBe('9001');
    expect(state.activeGlobalRun?.activeStepName).toBe('Verify canary');
    expect(state.steps.deploy_stage.enabled).toBe(false);
    expect(state.steps.deploy_stage.status).toBe('running');
    expect(state.steps.deploy_prod.enabled).toBe(false);
    expect(state.steps.deploy_prod.reason).toContain('#9001');
    expect(state.steps.deploy_prod.reason).toContain('Verify canary');
  });

  it('6. open green PR on another branch + stale merged branch cleanup (bot/base/dirty protected)', () => {
    const prs = summarizeOpenPrs([
      {
        number: 88,
        title: 'feat: external branch PR',
        headRefName: 'feat/other-88',
        baseRefName: 'main',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        url: 'https://github.com/org/repo/pull/88',
        statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
      },
    ]);
    expect(prs[0].badge).toBe('Ready to Merge');
    expect(prs[0].canMerge).toBe(true);

    const cleanup = classifyStaleMergedBranches({
      localBranches: ['main', 'feat/old-merged', 'feat/dirty-now', 'dependabot/npm/esbuild'],
      mergedBranches: ['main', 'feat/old-merged', 'feat/dirty-now', 'dependabot/npm/esbuild'],
      baseBranch: 'main',
      currentBranch: 'feat/dirty-now',
      dirtyCount: 1,
    });
    expect(cleanup.cleanableBranches).toEqual(['feat/old-merged']);
  });

  it('7. legacy local deployProd with WIF deployStage flags mismatch with upgrade action', () => {
    const opp = detectProdWifUpgradeOpportunity({
      baseBranch: 'main',
      gates: {
        deployStage: 'gh workflow run deploy.yml --ref main -f target=staging',
        deployProd: 'npm run deploy:prod',
      },
    });
    expect(opp.needsUpgrade).toBe(true);
    expect(opp.suggestedProdCmd).toBe('gh workflow run deploy.yml --ref main -f target=production');
  });

  it('8. production promote enforces confirmProd: true and rejects confirmProd: false', () => {
    const blocked = evaluateWorkflowDispatchGate({
      target: 'prod',
      headSha: SHA_NEW,
      ciSha: SHA_NEW,
      ci: { ok: true, ciPassed: true, passed: 6, failed: 0, pending: 0, total: 6 },
      hasStage: true,
      stageRun: { status: 'completed', conclusion: 'success', headSha: SHA_NEW },
      confirmProd: false,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain('confirmProd: true');

    const allowed = evaluateWorkflowDispatchGate({
      target: 'prod',
      headSha: SHA_NEW,
      ciSha: SHA_NEW,
      ci: { ok: true, ciPassed: true, passed: 6, failed: 0, pending: 0, total: 6 },
      hasStage: true,
      stageRun: { status: 'completed', conclusion: 'success', headSha: SHA_NEW },
      confirmProd: true,
    });
    expect(allowed.allowed).toBe(true);
  });
});
