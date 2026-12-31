// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  buildWorkflowFixInChatPrompt,
  detectProdWifUpgradeOpportunity,
  resolveDeployRows,
  shouldAutoPollCiRun,
} from '../src/server/connection-model.mjs';
import { diagnoseStepFailure } from '../src/server/publish-pipeline.mjs';
import {
  classifyDeployWorkflowRun,
  computeReleasePipelineState,
  didTargetJobSucceed,
  formatDeployRunHeaderLabel,
  getStepNextStepHint,
  resolveLastSuccessfulTargetRun,
} from '../src/server/release-state-machine.mjs';

const SHA_1 = '1111111111111111111111111111111111111111';
const SHA_2 = '2222222222222222222222222222222222222222';
const DIGEST_1 = 'us-west1-docker.pkg.dev/org/app/web@sha256:aaaa1111222233334444555566667777';
const DIGEST_2 = 'us-west1-docker.pkg.dev/org/app/web@sha256:bbbb8888999900001111222233334444';

describe('Single-SOT release state machine matrix', () => {
  it('covers idle, ci_running, active_deploy, stage_behind, stage_synced_prod_behind, all_synced, digest_mismatch, and unknown_on_error', () => {
    // 1. idle
    const idle = computeReleasePipelineState({});
    expect(idle.steps.deploy_stage.enabled).toBe(false);
    expect(idle.steps.deploy_prod.enabled).toBe(false);
    expect(idle.steps.pr.status).toBe('up_to_date');

    // 2. ci_running
    const ciRunning = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_2,
      targetCi: { status: 'in_progress', passed: 2, total: 6, pending: 4 },
      stageConfigured: true,
      stageDeployedSha: SHA_1,
      stageHealthy: true,
    });
    expect(ciRunning.steps.target_ci.status).toBe('running');
    expect(ciRunning.steps.deploy_stage.status).toBe('waiting');
    expect(ciRunning.steps.deploy_stage.enabled).toBe(false);

    // 3. active_deploy
    const activeDeploy = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_2,
      stageConfigured: true,
      stageRun: { databaseId: 4242, status: 'in_progress', activeStepName: 'Canary verify' },
      prodConfigured: true,
    });
    expect(activeDeploy.steps.deploy_stage.status).toBe('running');
    expect(activeDeploy.steps.deploy_stage.enabled).toBe(false);
    expect(activeDeploy.steps.deploy_prod.enabled).toBe(false);
    expect(activeDeploy.steps.deploy_prod.reason).toContain('#4242');

    // 4. stage_behind
    const stageBehind = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_2,
      targetCi: { status: 'success', passed: 6, total: 6 },
      stageConfigured: true,
      stageDeployedSha: SHA_1,
      stageHealthy: true,
    });
    expect(stageBehind.steps.deploy_stage.enabled).toBe(true);
    expect(stageBehind.steps.deploy_stage.badge).toBe('Update available');
    expect(stageBehind.steps.deploy_stage.primaryCta).toBe('Deploy to Staging');
    expect(stageBehind.steps.deploy_stage.reason).toBe('Staging is behind main · 1111111 → 2222222');

    // 5. stage_synced_prod_behind
    const stageSyncedProdBehind = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_2,
      targetCi: { status: 'success', passed: 6, total: 6 },
      stageConfigured: true,
      stageDeployedSha: SHA_2,
      stageDeployedDigest: DIGEST_2,
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: SHA_1,
      prodDeployedDigest: DIGEST_1,
      hasLiveCloudServices: true,
      prodHealthy: true,
    });
    expect(stageSyncedProdBehind.steps.deploy_stage.status).toBe('up_to_date');
    expect(stageSyncedProdBehind.steps.deploy_stage.enabled).toBe(false);
    expect(stageSyncedProdBehind.steps.deploy_stage.reason).toBe('Matches main · 2222222');
    expect(stageSyncedProdBehind.steps.deploy_prod.enabled).toBe(true);
    expect(stageSyncedProdBehind.steps.deploy_prod.badge).toBe('Update available');
    expect(stageSyncedProdBehind.steps.deploy_prod.primaryCta).toBe('Promote to Prod');
    expect(stageSyncedProdBehind.steps.deploy_prod.reason).toBe('Production is behind Staging · bbbb8888 → bbbb8888'.replace('bbbb8888 →', 'aaaa1111 →'));

    // 6. all_synced
    const allSynced = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_2,
      targetCi: { status: 'success', passed: 6, total: 6 },
      stageConfigured: true,
      stageDeployedSha: SHA_2,
      stageDeployedDigest: DIGEST_2,
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: SHA_2,
      prodDeployedDigest: DIGEST_2,
      hasLiveCloudServices: true,
      prodHealthy: true,
    });
    expect(allSynced.steps.deploy_stage.status).toBe('up_to_date');
    expect(allSynced.steps.deploy_prod.status).toBe('up_to_date');
    expect(allSynced.steps.deploy_prod.enabled).toBe(false);
    expect(allSynced.steps.deploy_prod.reason).toBe('Matches Staging · bbbb8888');

    // 7. digest_mismatch (equal SHAs, different live digests)
    const digestMismatch = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_2,
      targetCi: { status: 'success', passed: 6, total: 6 },
      stageConfigured: true,
      stageDeployedSha: SHA_2,
      stageDeployedDigest: DIGEST_2,
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: SHA_2,
      prodDeployedDigest: DIGEST_1,
      hasLiveCloudServices: true,
      prodHealthy: true,
    });
    expect(digestMismatch.steps.deploy_prod.enabled).toBe(true);
    expect(digestMismatch.steps.deploy_prod.badge).toBe('Update available');

    // 8. unknown_on_error (missing live digest never falls back to Up to Date)
    const unknown = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_2,
      targetCi: { status: 'success', passed: 6, total: 6 },
      stageConfigured: true,
      stageDeployedSha: SHA_2,
      stageDeployedDigest: DIGEST_2,
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: SHA_2,
      prodDeployedDigest: '',
      hasLiveCloudServices: true,
      prodHealthy: true,
    });
    expect(unknown.steps.deploy_prod.badge).toBe('Unknown');
    expect(unknown.steps.deploy_prod.status).toBe('blocked');
    expect(unknown.steps.deploy_prod.enabled).toBe(false);
  });

  it('enforces job-level parsing on shared deploy.yml and flags legacy local deployProd', () => {
    const runs = [
      {
        databaseId: 500,
        status: 'completed',
        conclusion: 'success',
        headSha: SHA_2,
        jobs: [
          { name: 'Stage Digest Build, Canary Verify & Promote (WIF)', status: 'completed', conclusion: 'success' },
          { name: 'Promote Verified Digest to Production (Manual Gate)', status: 'completed', conclusion: 'skipped' },
        ],
      },
    ];
    expect(didTargetJobSucceed(runs[0], 'stage', true)).toBe(true);
    expect(didTargetJobSucceed(runs[0], 'prod', true)).toBe(false);
    expect(resolveLastSuccessfulTargetRun(runs, 'prod', true)).toBeNull();

    // Regression: when server passes explicit prodDeployedSha: '' (because the prod job
    // was skipped on a shared deploy.yml run), NEVER fall back to prodRun.headSha!
    const state = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_2,
      targetCi: { status: 'success', passed: 6, total: 6 },
      stageConfigured: true,
      stageRun: runs[0],
      stageDeployedSha: SHA_2,
      stageHealthy: true,
      prodConfigured: true,
      prodRun: runs[0],
      prodDeployedSha: '',
      hasLiveCloudServices: false,
      prodHealthy: true,
    });
    expect(state.steps.deploy_stage.status).toBe('up_to_date');
    expect(state.steps.deploy_stage.enabled).toBe(false);
    expect(state.steps.deploy_prod.status).toBe('idle');
    expect(state.steps.deploy_prod.badge).toBe('Update available');
    expect(state.steps.deploy_prod.enabled).toBe(true);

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

  it('keeps BOTH Deploy to Staging and Promote to Prod enabled when main moved ahead of verified Staging', () => {
    const MAIN_SHA = 'b730550439281f4b5ca480033aeb5d48511347d6';
    const STAGE_SHA = 'c9a09da000000000000000000000000000000000';
    const STAGE_DIGEST = 'us-west1-docker.pkg.dev/org/app/web@sha256:46a83228000000000000000000000000';
    const PROD_DIGEST = 'us-west1-docker.pkg.dev/org/app/web@sha256:8f6ccaea000000000000000000000000';

    const state = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: MAIN_SHA,
      targetCi: { status: 'success', passed: 6, total: 6 },
      stageConfigured: true,
      stageDeployedSha: STAGE_SHA,
      stageDeployedDigest: STAGE_DIGEST,
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: '0000000000000000000000000000000000000000',
      prodDeployedDigest: PROD_DIGEST,
      hasLiveCloudServices: true,
      prodHealthy: true,
    });

    expect(state.steps.deploy_stage.enabled).toBe(true);
    expect(state.steps.deploy_stage.badge).toBe('Update available');
    expect(state.steps.deploy_stage.reason).toBe('Staging is behind main · c9a09da → b730550');

    expect(state.steps.deploy_prod.enabled).toBe(true);
    expect(state.steps.deploy_prod.badge).toBe('Update available');
    expect(state.steps.deploy_prod.requiresConfirm).toBe(true);
    expect(state.steps.deploy_prod.reason).toBe(
      'Production is behind Staging · 8f6ccaea → 46a83228 · promotes verified Staging (c9a09da), not newer main (b730550)',
    );
    expect(state.steps.deploy_prod.imageDigest).toBe(STAGE_DIGEST);

    // Unhealthy Staging locks Promote to Prod with an explicit health reason
    const unhealthy = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: MAIN_SHA,
      targetCi: { status: 'success', passed: 6, total: 6 },
      stageConfigured: true,
      stageDeployedSha: STAGE_SHA,
      stageDeployedDigest: STAGE_DIGEST,
      stageHealthy: false,
      prodConfigured: true,
      prodDeployedDigest: PROD_DIGEST,
      hasLiveCloudServices: true,
      prodHealthy: true,
    });
    expect(unhealthy.steps.deploy_prod.enabled).toBe(false);
    expect(unhealthy.steps.deploy_prod.reason).toContain('Staging is unhealthy');
  });

  it('never blocks Promote to Prod with "Pass Verify & Build first" when remote CI passed and Staging is verified', () => {
    const releaseState = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_2,
      localCheckStatus: 'idle',
      targetCi: { status: 'success', passed: 6, total: 6 },
      stageConfigured: true,
      stageDeployedSha: SHA_2,
      stageDeployedDigest: DIGEST_2,
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: SHA_1,
      prodDeployedDigest: DIGEST_1,
      hasLiveCloudServices: true,
      prodHealthy: true,
    });
    expect(releaseState.steps.deploy_prod.enabled).toBe(true);
    expect(releaseState.steps.deploy_prod.badge).toBe('Update available');
    expect(releaseState.steps.deploy_prod.reason).toContain('aaaa1111 → bbbb8888');
    expect(releaseState.steps.deploy_prod.reason).not.toContain('Verify & Build');

    const rows = resolveDeployRows({
      gates: {
        fullVerify: 'npm run verify',
        deployStage: 'npm run deploy:stage',
        deployProd: 'npm run promote:prod',
      },
      steps: {
        full_verify: { status: 'idle' },
        deploy_stage: { status: 'idle' },
      },
      releaseState,
    });
    expect(rows.prodRow?.allowed).toBe(true);
    expect(rows.prodRow?.reason).not.toContain('Verify & Build');

    // Rollback stays locked when no Production deploy/revision exists yet
    const noRollback = computeReleasePipelineState({
      rollbackConfigured: true,
      hasPreviousProdRevision: false,
    });
    expect(noRollback.steps.rollback_prod.enabled).toBe(false);
    expect(noRollback.steps.rollback_prod.badge).toBe('Unavailable');
  });

  it('enforces zero contradictory state combinations and accurate DB/WIF failure diagnosis', () => {
    const scenarios = [
      computeReleasePipelineState({}),
      computeReleasePipelineState({
        baseBranch: 'main',
        targetBranchSha: SHA_2,
        targetCi: { status: 'in_progress', passed: 2, total: 6, pending: 4 },
        stageConfigured: true,
        prodConfigured: true,
      }),
      computeReleasePipelineState({
        baseBranch: 'main',
        targetBranchSha: SHA_2,
        targetCi: { status: 'success', passed: 6, total: 6 },
        stageConfigured: true,
        stageDeployedSha: SHA_2,
        stageDeployedDigest: DIGEST_2,
        stageHealthy: true,
        prodConfigured: true,
        prodDeployedDigest: '',
        hasLiveCloudServices: true,
        prodHealthy: true,
      }),
      computeReleasePipelineState({
        baseBranch: 'main',
        targetBranchSha: SHA_2,
        targetCi: { status: 'success', passed: 6, total: 6 },
        stageConfigured: true,
        stageDeployedSha: SHA_2,
        stageDeployedDigest: DIGEST_2,
        stageHealthy: true,
        prodConfigured: true,
        prodDeployedSha: SHA_2,
        prodDeployedDigest: DIGEST_2,
        hasLiveCloudServices: true,
        prodHealthy: true,
      }),
    ];

    for (const s of scenarios) {
      for (const step of s.matrix) {
        if (['up_to_date', 'running', 'blocked', 'waiting'].includes(step.status)) {
          expect(step.enabled).toBe(false);
        }
        if (step.badge === 'Up to Date') {
          expect(step.status).toBe('up_to_date');
          expect(step.enabled).toBe(false);
        }
        if (step.badge === 'Unknown') {
          expect(step.enabled).toBe(false);
        }
      }
    }

    const dbDiag = diagnoseStepFailure('\x1b[31mBASELINE MISSING: baseline:20260101_init\x1b[0m');
    expect(dbDiag.category).toBe('db_setup_required');
    expect(dbDiag.title).toBe('Database Setup Required');
    expect(dbDiag.highlight).not.toContain('\x1b[');

    const wifDiag = diagnoseStepFailure(
      'ERROR: (gcloud.run.services.describe) Failed to load credential file: [/tmp/work/gha-creds-abc123.json]',
    );
    expect(wifDiag.category).toBe('wif_creds_missing');
  });

  it('classifies shared deploy.yml runs strictly by executed job and never guesses Staging', () => {
    // 1. deploy-staging=skipped, deploy-production=failure -> production
    const prodFail = {
      databaseId: 901,
      status: 'completed',
      conclusion: 'failure',
      displayTitle: 'Deploy (Manual WIF)',
      jobs: [
        { name: 'Stage Digest Build, Canary Verify & Promote (WIF)', status: 'completed', conclusion: 'skipped' },
        {
          name: 'Promote Verified Digest to Production (Manual Gate)',
          status: 'completed',
          conclusion: 'failure',
          steps: [{ name: 'Verify Production canary health', status: 'completed', conclusion: 'failure' }],
        },
      ],
    };
    const clsProd = classifyDeployWorkflowRun(prodFail);
    expect(clsProd.environment).toBe('production');
    expect(clsProd.failedStep).toBe('Verify Production canary health');
    expect(formatDeployRunHeaderLabel(clsProd.environment, 'deploy.yml', 901)).toBe(
      'Production promote (deploy.yml) · Run #901',
    );

    // 2. deploy-staging=success, deploy-production=skipped -> staging only
    const stageOk = {
      databaseId: 902,
      status: 'completed',
      conclusion: 'success',
      displayTitle: 'Deploy (Manual WIF)',
      jobs: [
        { name: 'Stage Digest Build, Canary Verify & Promote (WIF)', status: 'completed', conclusion: 'success' },
        { name: 'Promote Verified Digest to Production (Manual Gate)', status: 'completed', conclusion: 'skipped' },
      ],
    };
    const clsStage = classifyDeployWorkflowRun(stageOk);
    expect(clsStage.environment).toBe('staging');
    expect(formatDeployRunHeaderLabel(clsStage.environment, 'deploy.yml', 902)).toBe(
      'Staging deploy (deploy.yml) · Run #902',
    );

    // 3. Queued run with no jobs yet and neutral title -> unknown (never guesses Staging)
    const queued = {
      databaseId: 903,
      status: 'queued',
      conclusion: '',
      displayTitle: 'Deploy (Manual WIF)',
      jobs: [],
    };
    const clsQueued = classifyDeployWorkflowRun(queued);
    expect(clsQueued.environment).toBe('unknown');
    expect(formatDeployRunHeaderLabel(clsQueued.environment, 'deploy.yml', 903)).toBe(
      'Deploy (deploy.yml) · Run #903',
    );
  });

  it('provides consistent Next Step hints, keeps polling during Waiting for CI, and builds full Fix in Chat prompt', () => {
    expect(getStepNextStepHint({ status: 'up_to_date', badge: 'Up to Date', primaryCta: 'Up to Date', reason: '' })).toBe(
      'Everything here matches the latest release. No action needed.',
    );
    expect(
      getStepNextStepHint({ status: 'waiting', badge: 'Waiting for CI', primaryCta: 'Deploy', reason: '' }),
    ).toBe('GitHub Actions is still checking this commit. The button unlocks automatically when checks pass.');
    expect(
      getStepNextStepHint({ status: 'idle', badge: 'Update available', primaryCta: 'Deploy to Staging', reason: '' }),
    ).toBe('New verified changes are ready to deploy. Click Deploy to Staging when ready.');
    expect(getStepNextStepHint({ status: 'running', badge: 'Running', primaryCta: 'Deploying…', reason: '' })).toBe(
      'Deployment is running on GitHub Actions. Keep working — status updates automatically.',
    );
    expect(getStepNextStepHint({ status: 'failed', badge: 'Failed', primaryCta: 'Retry', reason: '' })).toBe(
      "Click 'Fix in chat' to pull the logs and repair it.",
    );

    expect(
      shouldAutoPollCiRun({
        ci: { pending: 0 },
        releaseState: {
          activeGlobalRun: { target: 'ci' },
          steps: { target_ci: { status: 'running' }, deploy_stage: { badge: 'Waiting for CI' } },
        },
      }),
    ).toBe(true);

    const prompt = buildWorkflowFixInChatPrompt({
      workflowName: 'deploy.yml',
      runId: '12345',
      runUrl: 'https://github.com/org/repo/actions/runs/12345',
      branch: 'main',
      prNumber: '88',
      commitSha: 'abcdef1234567890',
      stepName: 'Verify canary health',
      errorLines: ['Error: HTTP 503 on /health'],
      fastCheck: 'npm run verify',
    });
    expect(prompt).toContain('**Branch:** `main`');
    expect(prompt).toContain('**PR:** #88');
    expect(prompt).toContain('**Commit:** `abcdef1`');
    expect(prompt).toContain('show the exact diff before pushing');
    expect(prompt).toContain('re-run only failed jobs');
    expect(prompt).toContain('or Production');
  });
});
