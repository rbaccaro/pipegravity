// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { detectProdWifUpgradeOpportunity } from '../src/server/connection-model.mjs';
import { computeReleasePipelineState } from '../src/server/release-state-machine.mjs';

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

describe('Promote to Production WIF parity', () => {
  it('(a) flags legacy local deployProd with a 1-click GitHub Actions WIF upgrade prompt', () => {
    const opp = detectProdWifUpgradeOpportunity({
      baseBranch: 'main',
      gates: {
        deployStage: 'gh workflow run deploy.yml --ref main -f target=staging',
        deployProd: 'npm run deploy:prod',
      },
    });
    expect(opp.needsUpgrade).toBe(true);
    expect(opp.workflowFile).toBe('deploy.yml');
    expect(opp.ref).toBe('main');
    expect(opp.suggestedProdCmd).toBe('gh workflow run deploy.yml --ref main -f target=production');

    // Already on WIF → no upgrade prompt
    const alreadyWif = detectProdWifUpgradeOpportunity({
      baseBranch: 'main',
      gates: {
        deployStage: 'gh workflow run deploy.yml --ref main -f target=staging',
        deployProd: 'gh workflow run deploy.yml --ref main -f target=production',
      },
    });
    expect(alreadyWif.needsUpgrade).toBe(false);

    // Non-WIF stage → no upgrade prompt
    const localBoth = detectProdWifUpgradeOpportunity({
      baseBranch: 'main',
      gates: {
        deployStage: 'npm run deploy:stage',
        deployProd: 'npm run deploy:prod',
      },
    });
    expect(localBoth.needsUpgrade).toBe(false);
  });

  it('(b) unlocks WIF deploy_prod automatically after verified Staging deploy and locks Up to Date when synced', () => {
    const behind = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_B,
      targetCi: { status: 'success', passed: 5, total: 5 },
      stageConfigured: true,
      stageDeployedSha: SHA_B,
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: SHA_A,
      prodHealthy: true,
    });
    expect(behind.steps.deploy_prod.enabled).toBe(true);
    expect(behind.steps.deploy_prod.badge).toBe('Update available');
    expect(behind.steps.deploy_prod.primaryCta).toBe('Promote to Prod');
    expect(behind.steps.deploy_prod.requiresConfirm).toBe(true);

    const synced = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_B,
      targetCi: { status: 'success', passed: 5, total: 5 },
      stageConfigured: true,
      stageDeployedSha: SHA_B,
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: SHA_B,
      prodHealthy: true,
    });
    expect(synced.steps.deploy_prod.enabled).toBe(false);
    expect(synced.steps.deploy_prod.status).toBe('up_to_date');
    expect(synced.steps.deploy_prod.badge).toBe('Up to Date');
  });

  it('(c) locks both buttons and exposes live run metadata while Production deploy is active', () => {
    const active = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_B,
      stageConfigured: true,
      stageDeployedSha: SHA_B,
      stageHealthy: true,
      prodConfigured: true,
      prodRun: {
        databaseId: 888999,
        status: 'in_progress',
        url: 'https://github.com/org/repo/actions/runs/888999',
        activeStepName: 'Canary verify',
      },
    });
    expect(active.activeGlobalRun?.target).toBe('prod');
    expect(active.activeGlobalRun?.runId).toBe('888999');
    expect(active.activeGlobalRun?.activeStepName).toBe('Canary verify');
    expect(active.steps.deploy_prod.status).toBe('running');
    expect(active.steps.deploy_prod.enabled).toBe(false);
    expect(active.steps.deploy_prod.secondaryCta).toBe('Cancel Run');
    expect(active.steps.deploy_stage.enabled).toBe(false);
    expect(active.steps.deploy_stage.reason).toBe('Waiting for Production deploy #888999 (step: Canary verify)');
  });

  it('(d) always requires explicit 2-step confirmation on Production promote', () => {
    const state = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_B,
      stageConfigured: true,
      stageDeployedSha: SHA_B,
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: SHA_A,
      prodHealthy: true,
    });
    expect(state.steps.deploy_prod.enabled).toBe(true);
    expect(state.steps.deploy_prod.requiresConfirm).toBe(true);
  });
});
