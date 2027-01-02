// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { computeReleasePipelineState } from '../src/server/release-state-machine.mjs';

const SHA_HEAD = 'cccccccccccccccccccccccccccccccccccccccc';
const DIGEST_STAGE = 'us-west1-docker.pkg.dev/org/app/web@sha256:aaaaaaaa111111112222222233333333';
const DIGEST_PROD = 'us-west1-docker.pkg.dev/org/app/web@sha256:bbbbbbbb444444445555555566666666';

describe('live Cloud Run digest comparison (no stale cache proof)', () => {
  it('1. stageDigest !== prodDigest → Prod is Out of Date / Ready to Promote (enabled) with diff arrow', () => {
    const state = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_HEAD,
      targetCi: { status: 'success', passed: 6, total: 6 },
      stageConfigured: true,
      stageDeployedSha: SHA_HEAD,
      stageDeployedDigest: DIGEST_STAGE,
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: SHA_HEAD,
      prodDeployedDigest: DIGEST_PROD,
      hasLiveCloudServices: true,
      prodHealthy: true,
    });
    expect(state.steps.deploy_prod.enabled).toBe(true);
    expect(state.steps.deploy_prod.status).not.toBe('up_to_date');
    expect(state.steps.deploy_prod.badge).toBe('Update available');
    expect(state.steps.deploy_prod.primaryCta).toBe('Promote to Prod');
    expect(state.steps.deploy_prod.reason).toBe('Production is behind Staging · bbbbbbbb → aaaaaaaa');
    expect(state.steps.deploy_prod.requiresConfirm).toBe(true);
    expect(state.steps.deploy_prod.imageDigest).toBe(DIGEST_STAGE);
  });

  it('2. stageDigest present, prodDigest null (fetch failed / auth expired) → Prod is Unknown, never Up to Date', () => {
    const state = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_HEAD,
      targetCi: { status: 'success', passed: 6, total: 6 },
      stageConfigured: true,
      stageDeployedSha: SHA_HEAD,
      stageDeployedDigest: DIGEST_STAGE,
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: SHA_HEAD,
      prodDeployedDigest: '',
      hasLiveCloudServices: true,
      prodHealthy: true,
    });
    expect(state.steps.deploy_prod.status).toBe('blocked');
    expect(state.steps.deploy_prod.badge).toBe('Unverified');
    expect(state.steps.deploy_prod.enabled).toBe(false);
    expect(state.steps.deploy_prod.reason).toContain('live Cloud Run image digests could not be verified');
  });

  it('3. both live digests freshly fetched, equal, and healthy → Prod is Up to Date (disabled)', () => {
    const state = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_HEAD,
      targetCi: { status: 'success', passed: 6, total: 6 },
      stageConfigured: true,
      stageDeployedSha: SHA_HEAD,
      stageDeployedDigest: DIGEST_STAGE,
      stageHealthy: true,
      prodConfigured: true,
      prodDeployedSha: SHA_HEAD,
      prodDeployedDigest: DIGEST_STAGE,
      hasLiveCloudServices: true,
      prodHealthy: true,
    });
    expect(state.steps.deploy_prod.status).toBe('up_to_date');
    expect(state.steps.deploy_prod.badge).toBe('Up to Date');
    expect(state.steps.deploy_prod.enabled).toBe(false);
    expect(state.steps.deploy_prod.reason).toBe('Matches Staging · aaaaaaaa');
  });
});
