// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  computeReleasePipelineState,
  resolveWorkspaceRole,
} from '../src/server/release-state-machine.mjs';

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('workspace role detection & role-gated deploy', () => {
  it('detects builder, reviewer, and release_owner strictly from real credentials', () => {
    const builder = resolveWorkspaceRole({ ghPermission: 'READ', hasCloudAuth: false });
    expect(builder.role).toBe('builder');
    expect(builder.roleLabel).toBe('Builder');
    expect(builder.canDeploy).toBe(false);
    expect(builder.canReview).toBe(false);

    // Fail-closed when permission is missing/unknown
    const unknown = resolveWorkspaceRole({});
    expect(unknown.role).toBe('builder');
    expect(unknown.canDeploy).toBe(false);

    const reviewer = resolveWorkspaceRole({ ghPermission: 'MAINTAIN', hasCloudAuth: false });
    expect(reviewer.role).toBe('reviewer');
    expect(reviewer.roleLabel).toBe('Reviewer');
    expect(reviewer.canReview).toBe(true);
    expect(reviewer.canDeploy).toBe(false);

    const owner = resolveWorkspaceRole({
      ghPermission: 'WRITE',
      hasCloudAuth: true,
      cloudProjectId: 'my-gcp-project',
    });
    expect(owner.role).toBe('release_owner');
    expect(owner.roleLabel).toBe('Release Owner');
    expect(owner.canDeploy).toBe(true);
    expect(owner.roleReason).toContain('my-gcp-project');
  });

  it('locks Staging, Production, and Rollback for builders/reviewers without cloud credentials', () => {
    const builderRole = resolveWorkspaceRole({ ghPermission: 'WRITE', hasCloudAuth: false });
    const state = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_A,
      roleInfo: builderRole,
      targetCi: { status: 'success', passed: 4, total: 4 },
      stageConfigured: true,
      stageDeployedSha: SHA_A,
      stageHealthy: true,
      prodConfigured: true,
      rollbackConfigured: true,
      hasPreviousProdRevision: true,
    });

    expect(state.role).toBe('reviewer');
    expect(state.canDeploy).toBe(false);
    expect(state.steps.deploy_stage.enabled).toBe(false);
    expect(state.steps.deploy_stage.reason).toContain('Requires cloud access');
    expect(state.steps.deploy_prod.enabled).toBe(false);
    expect(state.steps.deploy_prod.reason).toContain('Requires cloud access');
    expect(state.steps.rollback_prod.enabled).toBe(false);
    expect(state.steps.rollback_prod.reason).toContain('Requires cloud access');
  });

  it('unlocks deploy steps for release_owner with cloud credentials when CI is green', () => {
    const ownerRole = resolveWorkspaceRole({ ghPermission: 'ADMIN', hasCloudAuth: true });
    const state = computeReleasePipelineState({
      baseBranch: 'main',
      targetBranchSha: SHA_A,
      roleInfo: ownerRole,
      targetCi: { status: 'success', passed: 4, total: 4 },
      stageConfigured: true,
      prodConfigured: true,
    });

    expect(state.role).toBe('release_owner');
    expect(state.canDeploy).toBe(true);
    expect(state.steps.deploy_stage.enabled).toBe(true);
  });
});
