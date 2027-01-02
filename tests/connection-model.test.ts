// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  buildWorkspaceDisconnectPatch,
  resolveAdaptivePublishState,
  resolveCloudConnectionState,
  resolveGithubConnectionState,
} from '../src/server/connection-model.mjs';

describe('Simple 2-State Connection Model & Adaptive Publish UX', () => {
  it('renders existing GitHub and Google Cloud connections as strictly read-only until Disconnect', () => {
    const ghConnected = resolveGithubConnectionState({
      githubAccount: '@alice',
      remoteUrl: 'https://github.com/alice/app.git',
      baseBranch: 'main',
      ghAuthenticated: true,
    });
    expect(ghConnected.state).toBe('connected');
    expect(ghConnected.readOnly).toBe(true);
    expect(ghConnected.account).toBe('alice');

    const ghDisconnected = resolveGithubConnectionState({
      githubAccount: '',
      remoteUrl: '',
      ghAuthenticated: false,
    });
    expect(ghDisconnected.state).toBe('disconnected');
    expect(ghDisconnected.readOnly).toBe(false);

    const cloudConnected = resolveCloudConnectionState({
      account: 'dev@example.com',
      projectId: 'my-gcp-project',
      region: 'us-west1',
      stageService: 'web-stage',
      prodService: 'web-prod',
    });
    expect(cloudConnected.state).toBe('connected');
    expect(cloudConnected.readOnly).toBe(true);
    expect(cloudConnected.projectId).toBe('my-gcp-project');

    const cloudDisconnected = resolveCloudConnectionState({});
    expect(cloudDisconnected.state).toBe('disconnected');
    expect(cloudDisconnected.readOnly).toBe(false);
  });

  it('builds workspace-only disconnect patches that clear active workspace state cleanly', () => {
    const ghPatch = buildWorkspaceDisconnectPatch('github');
    expect(ghPatch).toEqual({
      githubAccount: '',
      github: { account: '' },
    });
    const afterGh = resolveGithubConnectionState({
      githubAccount: ghPatch.githubAccount,
      remoteUrl: '',
      ghAuthenticated: false,
    });
    expect(afterGh.state).toBe('disconnected');
    expect(afterGh.readOnly).toBe(false);

    const cloudPatch = buildWorkspaceDisconnectPatch('cloud');
    expect(cloudPatch.cloud?.provider).toBe('');
    expect(cloudPatch.cloud?.authPrincipal).toBe('');
    expect(cloudPatch.cloud?.gcpAccount).toBe('');
    expect(cloudPatch.cloud?.gcpProjectId).toBe('');
    expect(cloudPatch.cloud?.gcpRegion).toBe('');
    expect(cloudPatch.workflows?.stage.file).toBe('');
    expect(cloudPatch.workflows?.prod.file).toBe('');
    const afterCloud = resolveCloudConnectionState({
      account: cloudPatch.cloud?.gcpAccount,
      projectId: cloudPatch.cloud?.gcpProjectId,
      region: cloudPatch.cloud?.gcpRegion,
    });
    expect(afterCloud.state).toBe('disconnected');
    expect(afterCloud.readOnly).toBe(false);
  });

  it('adapts Publish button label and visible steps across all 4 provider combinations', () => {
    // 1. No providers connected
    const none = resolveAdaptivePublishState({
      githubConnected: false,
      hasStaging: false,
      hasProduction: false,
    });
    expect(none.mode).toBe('none');
    expect(none.primaryLabel).toBe('Connect Provider');
    expect(none.showGithubStep).toBe(false);
    expect(none.showStagingStep).toBe(false);
    expect(none.showProductionStep).toBe(false);

    // 2. GitHub only
    const ghOnly = resolveAdaptivePublishState({
      githubConnected: true,
      hasStaging: false,
      hasProduction: false,
    });
    expect(ghOnly.mode).toBe('github_only');
    expect(ghOnly.primaryLabel).toBe('Send to GitHub (PR)');
    expect(ghOnly.showGithubStep).toBe(true);
    expect(ghOnly.showStagingStep).toBe(false);
    expect(ghOnly.showProductionStep).toBe(false);
    expect(ghOnly.showOptionalCloudLink).toBe(true);

    // 3. GitHub + Staging
    const ghStage = resolveAdaptivePublishState({
      githubConnected: true,
      hasStaging: true,
      hasProduction: false,
    });
    expect(ghStage.mode).toBe('github_stage');
    expect(ghStage.primaryLabel).toBe('Send to GitHub (PR)');
    expect(ghStage.showGithubStep).toBe(true);
    expect(ghStage.showStagingStep).toBe(true);
    expect(ghStage.showProductionStep).toBe(false);

    // 4. GitHub + Staging + Production
    const full = resolveAdaptivePublishState({
      githubConnected: true,
      hasStaging: true,
      hasProduction: true,
    });
    expect(full.mode).toBe('github_stage_prod');
    expect(full.primaryLabel).toBe('Send to GitHub (PR)');
    expect(full.showGithubStep).toBe(true);
    expect(full.showStagingStep).toBe(true);
    expect(full.showProductionStep).toBe(true);
  });
});
