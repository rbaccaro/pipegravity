// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildDefaultCodeownersContent,
  buildDefaultProtectMainRuleset,
  buildDefaultRepoMergeSettingsPayload,
} from '../src/server/ci-strategy.mjs';
import { detectWorkspaceStack } from '../src/server/detector.mjs';
import { buildPipegravityFourWorkflowPlan } from '../src/server/gcloud-deploy.mjs';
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
  evaluateHeadCiReadiness,
  formatDeployRunHeaderLabel,
  getStepNextStepHint,
  isDeployWorkflowRef,
  isRequiredCheckWorkflowRef,
  isUserInCodeowners,
  resolveLastSuccessfulTargetRun,
  resolveWorkspaceRole,
  stripWorkflowOrderPrefix,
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
    expect(unknown.steps.deploy_prod.badge).toBe('Unverified');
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

  it('auto-detects separate 4-file workflow layout AND legacy deploy.yml fallback in any repo', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-wf-detect-'));
    const tmpLegacy = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-wf-legacy-'));
    try {
      const wfDir = path.join(tmp, '.github', 'workflows');
      fs.mkdirSync(wfDir, { recursive: true });
      fs.writeFileSync(path.join(wfDir, 'deploy-staging.yml'), 'name: Deploy to Staging\non:\n  workflow_dispatch:\n', 'utf8');
      fs.writeFileSync(path.join(wfDir, 'promote-production.yml'), 'name: Promote to Production\non:\n  workflow_dispatch:\n', 'utf8');
      fs.writeFileSync(path.join(wfDir, 'rollback-production.yml'), 'name: Rollback Production\non:\n  workflow_dispatch:\n', 'utf8');
      const stack = detectWorkspaceStack(tmp, {});
      expect(stack.workflows?.stage?.file).toBe('deploy-staging.yml');
      expect(stack.workflows?.prod?.file).toBe('promote-production.yml');
      expect(stack.workflows?.prod?.requireConfirm).toBe(true);
      expect(stack.workflows?.rollback?.file).toBe('rollback-production.yml');
      expect(stack.workflows?.rollback?.requireConfirm).toBe(true);

      const legacyDir = path.join(tmpLegacy, '.github', 'workflows');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(
        path.join(legacyDir, 'deploy.yml'),
        'name: Deploy\non:\n  workflow_dispatch:\n    inputs:\n      target:\n        options:\n          - staging\n          - promote-production\n',
        'utf8',
      );
      const legacy = detectWorkspaceStack(tmpLegacy, {});
      expect(legacy.workflows?.stage?.file).toBe('deploy.yml');
      expect(legacy.workflows?.stage?.inputs?.target).toBe('staging');
      expect(legacy.workflows?.prod?.file).toBe('deploy.yml');
      expect(legacy.workflows?.prod?.inputs?.target).toBe('promote-production');
      expect(legacy.workflows?.rollback).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(tmpLegacy, { recursive: true, force: true });
    }
  });

  it('generates the ordered 4-workflow plan with checkout before WIF auth, pinned SHAs, and confirmation gates', () => {
    const plan = buildPipegravityFourWorkflowPlan({
      baseBranch: 'main',
      stageService: 'web-stage',
      prodService: 'web-prod',
      healthPath: '/api/health',
      prYaml: 'name: 1 · Pull Request & Main Checks\non:\n  pull_request:\n',
    });
    expect(plan.ok).toBe(true);
    expect(plan.files.map((f) => f.path)).toEqual([
      '.github/workflows/pr-validation.yml',
      '.github/workflows/deploy-staging.yml',
      '.github/workflows/promote-production.yml',
      '.github/workflows/rollback-production.yml',
    ]);
    const [, stageFile, prodFile, rollbackFile] = plan.files;
    expect(stageFile.yaml).toContain('name: 2 · Deploy to Staging');
    expect(stageFile.yaml).toContain('run-name:');
    expect(stageFile.yaml.indexOf('actions/checkout@')).toBeLessThan(stageFile.yaml.indexOf('google-github-actions/auth@'));
    expect(prodFile.yaml).toContain('name: 3 · Promote to Production');
    expect(prodFile.yaml).toContain('PROMOTE-PRODUCTION');
    expect(prodFile.yaml.indexOf('actions/checkout@')).toBeLessThan(prodFile.yaml.indexOf('google-github-actions/auth@'));
    expect(rollbackFile.yaml).toContain('name: 4 · Rollback Production');
    expect(rollbackFile.yaml).toContain('ROLLBACK-PRODUCTION');
    expect(rollbackFile.yaml.indexOf('actions/checkout@')).toBeLessThan(rollbackFile.yaml.indexOf('google-github-actions/auth@'));
  });

  it('hardens HEAD CI readiness lock: strips prefixes, ignores deploy workflows, fails closed on starting/in_progress/failure/queryError', () => {
    // Prefix stripping & filename-first classification
    expect(stripWorkflowOrderPrefix('1 · Pull Request & Main Checks')).toBe('Pull Request & Main Checks');
    expect(stripWorkflowOrderPrefix('2 - Deploy to Staging')).toBe('Deploy to Staging');
    expect(isDeployWorkflowRef({ path: '.github/workflows/deploy-staging.yml', workflowName: '2 · Deploy to Staging' })).toBe(true);
    expect(isDeployWorkflowRef({ path: '.github/workflows/promote-production.yml', workflowName: '3 · Promote to Production' })).toBe(true);
    expect(isDeployWorkflowRef({ path: '.github/workflows/rollback-production.yml', workflowName: '4 · Rollback Production' })).toBe(true);
    expect(isRequiredCheckWorkflowRef({ path: '.github/workflows/pr-validation.yml', workflowName: '1 · Pull Request & Main Checks' })).toBe(true);
    expect(isRequiredCheckWorkflowRef({ path: '.github/workflows/semgrep.yml', workflowName: 'Security' })).toBe(true);
    expect(isRequiredCheckWorkflowRef({ path: '.github/workflows/deploy-staging.yml', workflowName: '2 · Deploy to Staging' })).toBe(false);

    // 1. Prefixed check workflow in_progress locks Deploy (even if deploy workflow finished)
    const active = evaluateHeadCiReadiness({
      headSha: SHA_2,
      baseBranch: 'main',
      runs: [
        { databaseId: 10, path: '.github/workflows/deploy-staging.yml', workflowName: '2 · Deploy to Staging', status: 'completed', conclusion: 'success', headSha: SHA_2 },
        { databaseId: 11, path: '.github/workflows/pr-validation.yml', workflowName: '1 · Pull Request & Main Checks', status: 'in_progress', conclusion: '', headSha: SHA_2, url: 'https://github.com/o/r/actions/runs/11' },
      ],
    });
    expect(active.status).toBe('in_progress');
    expect(active.badge).toBe('Waiting for CI');
    expect(active.url).toBe('https://github.com/o/r/actions/runs/11');
    expect(active.shouldAutoPoll).toBe(true);

    // 2. Just-merged commit with 0 check runs yet stays locked as "Waiting for CI to start…"
    const starting = evaluateHeadCiReadiness({
      headSha: SHA_2,
      baseBranch: 'main',
      headCommitAgeSec: 12,
      graceWindowSec: 60,
      runs: [],
    });
    expect(starting.status).toBe('starting');
    expect(starting.reason).toBe('Waiting for CI to start…');
    expect(starting.shouldAutoPoll).toBe(true);

    // 3. After grace window with still 0 check runs -> missing (locked)
    const missing = evaluateHeadCiReadiness({
      headSha: SHA_2,
      baseBranch: 'main',
      headCommitAgeSec: 120,
      graceWindowSec: 60,
      runs: [],
    });
    expect(missing.status).toBe('missing');
    expect(missing.shouldAutoPoll).toBe(false);

    // 4. Failed/cancelled/timed_out check run locks Deploy with Fix in Chat metadata
    const failed = evaluateHeadCiReadiness({
      headSha: SHA_2,
      baseBranch: 'main',
      runs: [
        { databaseId: 22, path: '.github/workflows/pr-validation.yml', workflowName: '1 · Pull Request & Main Checks', status: 'completed', conclusion: 'timed_out', headSha: SHA_2, url: 'https://github.com/o/r/actions/runs/22' },
      ],
    });
    expect(failed.status).toBe('failure');
    expect(failed.reason).toBe('Fix failing CI on main first');
    expect(failed.runId).toBe('22');

    // 5. gh query error fails closed as unknown
    const errored = evaluateHeadCiReadiness({
      headSha: SHA_2,
      baseBranch: 'main',
      queryError: 'HTTP 502 Bad Gateway',
      runs: [],
    });
    expect(errored.status).toBe('unknown');
    expect(errored.reason).toBe('Unable to verify upstream status');

    // 6. State machine enforces lock for starting, unknown, and failure (with Fix in Chat)
    const smStarting = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_2,
      stageConfigured: true,
      targetCi: { status: 'starting', reason: 'Waiting for CI to start…' },
    });
    expect(smStarting.steps.deploy_stage.enabled).toBe(false);
    expect(smStarting.steps.deploy_stage.badge).toBe('Waiting for CI');

    const smUnknown = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_2,
      stageConfigured: true,
      targetCi: { status: 'unknown', reason: 'Unable to verify upstream status' },
    });
    expect(smUnknown.steps.deploy_stage.enabled).toBe(false);
    expect(smUnknown.steps.deploy_stage.badge).toBe('Unknown');
    expect(smUnknown.steps.deploy_stage.reason).toBe('Unable to verify upstream status');

    const smFailed = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_2,
      stageConfigured: true,
      targetCi: { status: 'failure', runId: '22', url: 'https://github.com/o/r/actions/runs/22', reason: 'Fix failing CI on main first' },
    });
    expect(smFailed.steps.deploy_stage.enabled).toBe(false);
    expect(smFailed.steps.deploy_stage.secondaryCta).toBe('Fix in Chat');
    expect(smFailed.steps.deploy_stage.reason).toBe('Fix failing CI on main first');
  });

  it('builds default GitHub repo governance payloads (squash-only, auto-delete, strict ruleset, CODEOWNERS)', () => {
    const merge = buildDefaultRepoMergeSettingsPayload();
    expect(merge).toEqual({
      allow_squash_merge: true,
      allow_merge_commit: false,
      allow_rebase_merge: false,
      allow_auto_merge: false,
      delete_branch_on_merge: true,
    });

    const ruleset = buildDefaultProtectMainRuleset({
      requiredCheckContexts: ['Gate / Deterministic Verify'],
    });
    expect(ruleset.name).toBe('protect-main');
    expect(ruleset.enforcement).toBe('active');
    expect(ruleset.conditions.ref_name.include).toEqual(['~DEFAULT_BRANCH']);
    const prRule = ruleset.rules.find((r) => r.type === 'pull_request') as { parameters: Record<string, unknown> };
    expect(prRule.parameters.require_code_owner_review).toBe(true);
    expect(prRule.parameters.dismiss_stale_reviews_on_push).toBe(true);
    expect(prRule.parameters.allowed_merge_methods).toEqual(['squash']);
    const checkRule = ruleset.rules.find((r) => r.type === 'required_status_checks') as { parameters: Record<string, unknown> };
    expect(checkRule.parameters.strict_required_status_checks_policy).toBe(true);
    expect(checkRule.parameters.required_status_checks).toEqual([{ context: 'Gate / Deterministic Verify' }]);

    const codeowners = buildDefaultCodeownersContent('@octocat');
    expect(codeowners).toContain('/.github/ @octocat');
    expect(codeowners).toContain('/.github/CODEOWNERS @octocat');
  });

  it('enforces two-level permissions: GitHub repo permission checked FIRST and wins over CODEOWNERS, with mismatch warning', () => {
    const co = '# comment\n/.github/ @alice\n';
    expect(isUserInCodeowners(co, 'alice')).toEqual({ hasFile: true, matched: true });
    expect(isUserInCodeowners(co, 'bob')).toEqual({ hasFile: true, matched: false });

    // Builder: READ, not in CODEOWNERS, no cloud
    const builder = resolveWorkspaceRole({ ghPermission: 'READ', codeownersContent: co, ghLogin: 'bob', hasCloudAuth: false });
    expect(builder.canReview).toBe(false);
    expect(builder.canAdminRepo).toBe(false);
    expect(builder.canAccessHosting).toBe(false);
    expect(builder.codeownersMismatch).toBe(false);

    // Mismatch: listed in CODEOWNERS, but GitHub permission is only WRITE -> GitHub WINS, warning shown
    const mismatch = resolveWorkspaceRole({ ghPermission: 'WRITE', codeownersContent: co, ghLogin: 'alice', hasCloudAuth: false });
    expect(mismatch.canReview).toBe(true);
    expect(mismatch.canAdminRepo).toBe(false);
    expect(mismatch.codeownersMismatch).toBe(true);
    expect(mismatch.codeownersWarning).toContain('Listed in CODEOWNERS');
    expect(mismatch.codeownersWarning).toContain('WRITE');

    // Repo owner: ADMIN + listed in CODEOWNERS, no cloud
    const repoOwner = resolveWorkspaceRole({ ghPermission: 'ADMIN', codeownersContent: co, ghLogin: 'alice', hasCloudAuth: false });
    expect(repoOwner.canAdminRepo).toBe(true);
    expect(repoOwner.canAccessHosting).toBe(false);
    expect(repoOwner.codeownersMismatch).toBe(false);

    // 7. Full upstream chain: failed Staging deploy & Staging gh error lock Promote (fail-closed)
    //    while emergency Rollback Production NEVER locks on CI or Staging.
    const smStageFailed = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_2,
      targetCi: { status: 'success', passed: 4, total: 4 },
      stageConfigured: true,
      stageDeployedSha: SHA_1,
      stageHealthy: true,
      stageRun: { databaseId: '99', status: 'completed', conclusion: 'failure', headSha: SHA_2, url: 'https://github.com/o/r/actions/runs/99' },
      prodConfigured: true,
      prodDeployedSha: SHA_1,
      rollbackConfigured: true,
      hasPreviousProdRevision: true,
    });
    expect(smStageFailed.steps.deploy_prod.enabled).toBe(false);
    expect(smStageFailed.steps.deploy_prod.badge).toBe('Waiting for Staging');
    expect(smStageFailed.steps.deploy_prod.secondaryCta).toBe('Fix in Chat');
    expect(smStageFailed.steps.rollback_prod.enabled).toBe(true);
    expect(smStageFailed.steps.rollback_prod.requiresConfirm).toBe(true);

    const smStageQueryErr = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_2,
      targetCi: { status: 'success', passed: 4, total: 4 },
      stageConfigured: true,
      stageQueryError: 'gh api timeout',
      stageDeployedSha: SHA_1,
      stageHealthy: true,
      prodConfigured: true,
      rollbackConfigured: true,
      hasPreviousProdRevision: true,
    });
    expect(smStageQueryErr.steps.deploy_prod.enabled).toBe(false);
    expect(smStageQueryErr.steps.deploy_prod.badge).toBe('Unknown');
    expect(smStageQueryErr.steps.deploy_prod.reason).toBe('Unable to verify upstream status');
    expect(smStageQueryErr.steps.rollback_prod.enabled).toBe(true);

    const smCiInProgress = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_2,
      targetCi: { status: 'in_progress', runId: '77', url: 'https://github.com/o/r/actions/runs/77', reason: 'Waiting for CI…' },
      stageConfigured: true,
      prodConfigured: true,
      rollbackConfigured: true,
      hasPreviousProdRevision: true,
    });
    expect(smCiInProgress.steps.deploy_stage.enabled).toBe(false);
    expect(smCiInProgress.steps.deploy_stage.badge).toBe('Waiting for CI');
    expect(smCiInProgress.steps.rollback_prod.enabled).toBe(true);
    expect(smCiInProgress.steps.rollback_prod.requiresConfirm).toBe(true);

    // 8. Admin restricted by CODEOWNERS: GH ADMIN, but NOT listed -> actionable instructions to remove restriction
    const restrictedAdmin = resolveWorkspaceRole({ ghPermission: 'ADMIN', codeownersContent: co, ghLogin: 'carol', hasCloudAuth: false });
    expect(restrictedAdmin.canAdminRepo).toBe(false);
    expect(restrictedAdmin.codeownersMismatch).toBe(true);
    expect(restrictedAdmin.codeownersWarning).toContain('@carol');
    expect(restrictedAdmin.codeownersWarning).toContain('.github/CODEOWNERS');

    // Cloud owner: cloud auth present, GH READ -> Hosting allowed, repo admin & review NOT allowed
    const cloudOwner = resolveWorkspaceRole({ ghPermission: 'READ', codeownersContent: co, ghLogin: 'bob', hasCloudAuth: true });
    expect(cloudOwner.canAccessHosting).toBe(true);
    expect(cloudOwner.canAdminRepo).toBe(false);
    expect(cloudOwner.canReview).toBe(false);

    // GitHub CODEOWNERS last-rule-wins semantics
    const multiRule = '* @bob\n/.github/ @alice\n';
    expect(isUserInCodeowners(multiRule, 'bob')).toEqual({ hasFile: true, matched: false });
    expect(isUserInCodeowners(multiRule, 'alice')).toEqual({ hasFile: true, matched: true });
  });
});
