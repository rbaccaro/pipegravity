// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  buildRepoScopedWifPreview,
  buildWorkspaceDisconnectPatch,
  resolveWifLinkCardState,
  suggestConventionalPrTitle,
} from '../src/server/connection-model.mjs';

describe('Keyless WIF 3-state card & repo-scoped preview', () => {
  it('detects existing WIF variables and loads straight into linked (read-only)', () => {
    const res = resolveWifLinkCardState({
      repoSlug: 'acme/demo-app',
      projectId: 'demo-proj-123',
      region: 'us-central1',
      existingVars: {
        GCP_WIF_PROVIDER: 'projects/123456/locations/global/workloadIdentityPools/pipegravity-github/providers/github-oidc',
        GCP_DEPLOY_SA: 'pg-deploy-demo-app@demo-proj-123.iam.gserviceaccount.com',
        GCP_PROJECT_ID: 'demo-proj-123',
        GCP_REGION: 'us-central1',
      },
      existingSecrets: ['APP_SESSION_SECRET'],
      requiredSecrets: ['APP_SESSION_SECRET'],
    });

    expect(res.state).toBe('linked');
    expect(res.hasCoreWifVars).toBe(true);
    expect(res.projectId).toBe('demo-proj-123');
    expect(res.region).toBe('us-central1');
    expect(res.deploySa).toBe('pg-deploy-demo-app@demo-proj-123.iam.gserviceaccount.com');
    expect(res.missingSecrets).toEqual([]);
    expect(res.driftWarnings).toEqual([]);
  });

  it('builds strictly repo-scoped OIDC preview with zero JSON keys and no owner/editor roles', () => {
    const preview = buildRepoScopedWifPreview({
      repoSlug: 'acme/demo-app',
      projectId: 'demo-proj-123',
      region: 'us-west1',
      baseBranch: 'main',
      extraVars: ['CLOUD_SQL_INSTANCE'],
    });

    expect(preview.ok).toBe(true);
    expect(preview.oidcCondition).toBe('attribute.repository == "acme/demo-app"');
    expect(preview.usesJsonKeys).toBe(false);
    expect(preview.forbiddenRolesExcluded).toEqual(['roles/owner', 'roles/editor']);
    expect(preview.variables).toContain('GCP_WIF_PROVIDER');
    expect(preview.variables).toContain('GCP_DEPLOY_SA');
    expect(preview.variables).toContain('GCP_PROJECT_ID');
    expect(preview.variables).toContain('GCP_REGION');
    expect(preview.variables).toContain('CLOUD_SQL_INSTANCE');
    expect(preview.items.join(' ')).toContain('attribute.repository == "acme/demo-app"');
    expect(preview.items.join(' ')).toContain('zero JSON keys');
  });

  it('checks missing secret names only and links directly to GitHub Actions Settings', () => {
    const res = resolveWifLinkCardState({
      repoSlug: 'acme/demo-app',
      projectId: 'demo-proj-123',
      region: 'us-central1',
      existingVars: {
        GCP_WIF_PROVIDER: 'projects/123/locations/global/workloadIdentityPools/p/providers/pr',
        GCP_DEPLOY_SA: 'pg-deploy-demo-app@demo-proj-123.iam.gserviceaccount.com',
        GCP_PROJECT_ID: 'demo-proj-123',
      },
      existingSecrets: ['EXISTING_KEY'],
      requiredSecrets: ['EXISTING_KEY', 'DATABASE_URL', 'SESSION_SECRET'],
    });

    expect(res.state).toBe('missing_secrets');
    expect(res.missingSecrets).toEqual(['DATABASE_URL', 'SESSION_SECRET']);
    expect(res.secretsSettingsUrl).toBe('https://github.com/acme/demo-app/settings/secrets/actions');
  });

  it('warns when existing WIF variables drift from workspace project or region', () => {
    const res = resolveWifLinkCardState({
      repoSlug: 'acme/demo-app',
      projectId: 'new-proj-999',
      region: 'europe-west1',
      existingVars: {
        GCP_WIF_PROVIDER: 'projects/123/locations/global/workloadIdentityPools/p/providers/pr',
        GCP_DEPLOY_SA: 'pg-deploy-demo-app@old-proj-111.iam.gserviceaccount.com',
        GCP_PROJECT_ID: 'old-proj-111',
        GCP_REGION: 'us-central1',
      },
    });

    expect(res.state).toBe('linked');
    expect(res.driftWarnings.length).toBe(2);
    expect(res.driftWarnings[0]).toContain('old-proj-111');
    expect(res.driftWarnings[1]).toContain('us-central1');
  });

  it('disconnect clears only the active workspace cloud connection without touching global config', () => {
    const patch = buildWorkspaceDisconnectPatch('cloud');
    expect(patch).toEqual({
      stageUrl: '',
      prodUrl: '',
      cloud: {
        provider: '',
        authPrincipal: '',
        gcpAccount: '',
        gcpProjectId: '',
        gcpRegion: '',
        stageService: '',
        prodService: '',
        linkedDatabases: [],
        linkedHostingSites: [],
        linkedJobs: [],
      },
      workflows: {
        stage: { file: '', ref: '' },
        prod: { file: '', ref: '' },
      },
    });
  });

  it('auto-generates strict lowercase Conventional Commit PR titles from commit or branch', () => {
    expect(
      suggestConventionalPrTitle({
        branch: 'feat/demo',
        baseBranch: 'main',
        headCommit: 'a1b2c3d feat(ui): add wif card',
      }),
    ).toBe('feat(ui): add wif card');

    expect(
      suggestConventionalPrTitle({
        branch: 'fix/broken-header',
        baseBranch: 'main',
        headCommit: '9f8e7d6 WIP tweak',
      }),
    ).toBe('fix: broken header');

    expect(
      suggestConventionalPrTitle({
        branch: 'main',
        baseBranch: 'main',
        headCommit: '1234567 Update docs for deploy',
      }),
    ).toBe('chore: update docs for deploy');

    expect(suggestConventionalPrTitle({})).toBe('chore: update changes');
  });
});
