// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyWorkflowRole, inspectGithubHostingReadiness, resolveHostingAuthStatus } from '../src/server/ci-strategy.mjs';
import { buildWorkspaceDisconnectPatch } from '../src/server/connection-model.mjs';
import { loadProjectState, saveProjectState } from '../src/server/project-store.mjs';

describe('Hosting & GitHub separation, auth status, and store round-trip', () => {
  it('round-trips non-secret hosting bindings in project-store and clears cleanly on Disconnect', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-host-store-'));
    const ws = path.join(tmpRoot, 'my-app');
    const siblingWs = path.join(tmpRoot, 'other-app');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(siblingWs, { recursive: true });
    const env = { PLUGIN_DATA: path.join(tmpRoot, 'data') };

    try {
      saveProjectState(
        ws,
        {
          stageDefaultUrl: 'https://acme-stage-abc.us-west1.run.app',
          prodDefaultUrl: 'https://acme-prod-xyz.us-west1.run.app',
          overrides: {
            stageUrl: 'https://stage.example.com',
            prodUrl: 'https://prod.example.com',
            cloud: {
              provider: 'google-cloud-run',
              authPrincipal: 'deploy@acme.iam.gserviceaccount.com',
              gcpAccount: 'dev@example.com',
              gcpProjectId: 'acme-prod',
              gcpRegion: 'us-west1',
              stageService: 'web-stage',
              prodService: 'web-prod',
              linkedDatabases: ['sql:pg-main/app'],
              linkedHostingSites: ['acme-site'],
              linkedJobs: ['nightly-sync'],
            },
          },
        },
        env,
      );
      saveProjectState(
        siblingWs,
        {
          overrides: {
            cloud: {
              provider: 'aws',
              gcpProjectId: '123456789012',
              gcpRegion: 'us-east-1',
            },
          },
        },
        env,
      );

      const loaded = loadProjectState(ws, null, env);
      expect(loaded.stageDefaultUrl).toBe('https://acme-stage-abc.us-west1.run.app');
      expect(loaded.prodDefaultUrl).toBe('https://acme-prod-xyz.us-west1.run.app');
      expect(loaded.overrides.cloud.provider).toBe('google-cloud-run');
      expect(loaded.overrides.cloud.authPrincipal).toBe('deploy@acme.iam.gserviceaccount.com');
      expect(loaded.overrides.cloud.linkedDatabases).toEqual(['sql:pg-main/app']);
      expect(loaded.overrides.cloud.linkedHostingSites).toEqual(['acme-site']);
      expect(loaded.overrides.cloud.linkedJobs).toEqual(['nightly-sync']);

      // Apply SOT Disconnect patch strictly to active workspace
      const patch = buildWorkspaceDisconnectPatch('cloud');
      saveProjectState(
        ws,
        {
          ...loaded,
          overrides: {
            ...loaded.overrides,
            ...patch,
          },
        },
        env,
      );

      const afterDisconnect = loadProjectState(ws, null, env);
      expect(afterDisconnect.overrides.stageUrl).toBe('');
      expect(afterDisconnect.overrides.prodUrl).toBe('');
      expect(afterDisconnect.overrides.cloud.provider).toBe('');
      expect(afterDisconnect.overrides.cloud.authPrincipal).toBe('');
      expect(afterDisconnect.overrides.cloud.gcpProjectId).toBe('');
      expect(afterDisconnect.overrides.cloud.linkedDatabases).toEqual([]);
      expect(afterDisconnect.overrides.cloud.linkedHostingSites).toEqual([]);
      expect(afterDisconnect.overrides.cloud.linkedJobs).toEqual([]);

      // Sibling workspace remains completely untouched
      const sibling = loadProjectState(siblingWs, null, env);
      expect(sibling.overrides.cloud.provider).toBe('aws');
      expect(sibling.overrides.cloud.gcpProjectId).toBe('123456789012');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('normalizes auth mode and expired/disconnected status badges without hanging', () => {
    const oidc = resolveHostingAuthStatus({
      usesOidc: true,
      detectedPrincipal: 'deploy@acme.iam.gserviceaccount.com',
      cliCheck: { status: 'not_connected' },
    });
    expect(oidc.authMode).toBe('oidc');
    expect(oidc.authModeLabel).toBe('Keyless OIDC / WIF');
    expect(oidc.authStatus).toBe('connected');
    expect(oidc.authStatusLabel).toBe('Connected');
    expect(oidc.authPrincipal).toBe('deploy@acme.iam.gserviceaccount.com');

    const expired = resolveHostingAuthStatus({
      usesOidc: false,
      configuredAccount: 'dev@example.com',
      cliCheck: { status: 'expired', detail: 'gcloud session expired' },
    });
    expect(expired.authMode).toBe('cli');
    expect(expired.authStatus).toBe('expired');
    expect(expired.authStatusLabel).toBe('Expired / Reauth needed');

    const disconnected = resolveHostingAuthStatus({
      usesOidc: false,
      cliCheck: { status: 'not_connected' },
    });
    expect(disconnected.authStatus).toBe('not_connected');
    expect(disconnected.authStatusLabel).toBe('Not connected');
  });

  it('detects provider-agnostic metadata across Google Cloud, AWS, and Azure without leaking secrets', () => {
    const gcp = inspectGithubHostingReadiness({
      workflows: [
        {
          file: 'deploy-staging.yml',
          content: 'permissions:\n  id-token: write\nsteps:\n  - uses: google-github-actions/auth@v2\n  - uses: google-github-actions/deploy-cloudrun@v2\n',
        },
      ],
      ghVariableValues: {
        GCP_PROJECT_ID: 'acme-cloud',
        GCP_REGION: 'us-west1',
        GCP_DEPLOY_SA: 'gh-deploy@acme-cloud.iam.gserviceaccount.com',
        STAGE_PGDATABASE: 'acme_stage',
        PROD_PGDATABASE: 'acme_prod',
      },
      ghSecrets: ['SUPER_SECRET_TOKEN'],
    });
    expect(gcp.provider).toBe('google-cloud-run');
    expect(gcp.providerLabel).toBe('Google Cloud Run');
    expect(gcp.authPrincipal).toBe('gh-deploy@acme-cloud.iam.gserviceaccount.com');
    expect(gcp.stageDatabase).toBe('acme_stage');
    expect(gcp.prodDatabase).toBe('acme_prod');
    expect(gcp.consoleUrl).toBe('https://console.cloud.google.com/run?project=acme-cloud');
    expect(gcp.usesOidc).toBe(true);
    expect(gcp.configuredSecrets).toEqual(['SUPER_SECRET_TOKEN']);
    expect(JSON.stringify(gcp)).not.toContain('sk-');

    const aws = inspectGithubHostingReadiness({
      workflows: [
        {
          file: 'deploy-staging.yml',
          content: 'permissions:\n  id-token: write\nsteps:\n  - uses: aws-actions/configure-aws-credentials@v4\n',
        },
      ],
      ghVariableValues: {
        AWS_ACCOUNT_ID: '123456789012',
        AWS_REGION: 'us-east-1',
        AWS_ROLE_ARN: 'arn:aws:iam::123456789012:role/gh-deploy',
      },
    });
    expect(aws.provider).toBe('aws');
    expect(aws.providerLabel).toBe('AWS');
    expect(aws.authPrincipal).toBe('arn:aws:iam::123456789012:role/gh-deploy');
    expect(aws.consoleUrl).toBe('https://us-east-1.console.aws.amazon.com/console/home');
    expect(aws.usesOidc).toBe(true);

    const azure = inspectGithubHostingReadiness({
      workflows: [
        {
          file: 'deploy-staging.yml',
          content: 'permissions:\n  id-token: write\nsteps:\n  - uses: azure/login@v2\n',
        },
      ],
      ghVariableValues: {
        AZURE_SUBSCRIPTION_ID: 'sub-123',
        AZURE_CLIENT_ID: 'client-456',
      },
    });
    expect(azure.provider).toBe('azure');
    expect(azure.providerLabel).toBe('Azure');
    expect(azure.authPrincipal).toBe('client-456');
    expect(azure.consoleUrl).toContain('portal.azure.com');
  });

  it('classifies workflows strictly by role (CI vs Hosting) without requiring numeric prefixes', () => {
    // Pure automatic CI workflow with no numeric prefix
    expect(
      classifyWorkflowRole({
        file: 'pr-checks.yml',
        content: 'name: Pull Request Checks\non: [pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n',
      }),
    ).toEqual({
      role: 'ci',
      subrole: 'ci',
      file: 'pr-checks.yml',
      displayName: 'Pull Request Checks',
    });

    // Prefixed CI workflow strips prefix cleanly
    expect(
      classifyWorkflowRole({
        file: 'pr-validation.yml',
        content: 'name: "1 · Pull Request & Main Checks"\non: [pull_request]\n',
      }),
    ).toEqual({
      role: 'ci',
      subrole: 'ci',
      file: 'pr-validation.yml',
      displayName: 'Pull Request & Main Checks',
    });

    // Custom filename with OIDC auth is classified as hosting
    expect(
      classifyWorkflowRole({
        file: 'release-cloud.yml',
        content: 'name: Release\npermissions:\n  id-token: write\nsteps:\n  - uses: google-github-actions/auth@v2\n',
      }),
    ).toEqual({
      role: 'hosting',
      subrole: 'deploy',
      file: 'release-cloud.yml',
      displayName: 'Release',
    });

    // Deploy / promote / rollback subroles
    expect(classifyWorkflowRole({ file: 'deploy-staging.yml', content: 'name: 2 · Deploy to Staging\n' }).subrole).toBe('stage');
    expect(classifyWorkflowRole({ file: 'promote-production.yml', content: 'name: 3 · Promote to Production\n' }).subrole).toBe('prod');
    expect(classifyWorkflowRole({ file: 'rollback-production.yml', content: 'name: 4 · Rollback Production\n' }).subrole).toBe('rollback');

    // inspectGithubHostingReadiness separates ciWorkflows and hostingWorkflows with zero overlap
    const readiness = inspectGithubHostingReadiness({
      workflows: [
        { file: 'ci.yml', content: 'name: CI\non: [pull_request]\n' },
        { file: 'deploy-staging.yml', content: 'name: 2 · Deploy to Staging\n' },
        { file: 'promote-production.yml', content: 'name: 3 · Promote to Production\n' },
        { file: 'rollback-production.yml', content: 'name: 4 · Rollback Production\n' },
      ],
    });
    expect(readiness.ciWorkflows.map((w) => w.file)).toEqual(['ci.yml']);
    expect(readiness.hostingWorkflows.map((w) => w.file)).toEqual([
      'deploy-staging.yml',
      'promote-production.yml',
      'rollback-production.yml',
    ]);
  });

  it('places Deployments ↗, Environments ↗, Create Missing Environments, CI Workflows, and raw Actions vars/secrets strictly in GitHub tab', () => {
    const appTs = fs.readFileSync(path.join(process.cwd(), 'src/ui/app.ts'), 'utf8');
    const ghStart = appTs.indexOf('data-advanced-settings="git"');
    const ghEnd = appTs.indexOf("if (settingsScope === 'hosting')", ghStart);
    expect(ghStart).toBeGreaterThan(-1);
    expect(ghEnd).toBeGreaterThan(ghStart);
    const ghSlice = appTs.slice(ghStart, ghEnd);
    expect(ghSlice).toContain('Deployments ↗');
    expect(ghSlice).toContain('Environments ↗');
    expect(ghSlice).toContain('Variables ↗');
    expect(ghSlice).toContain('Secrets ↗');
    expect(ghSlice).toContain('btn-ensure-gh-envs');
    expect(ghSlice).toContain('data-github-ci-workflows="1"');
    expect(ghSlice).toContain('data-github-vars-secrets="1"');
    // Actions & Environments sits last (after CI) inside Git Advanced Settings
    expect(ghSlice.indexOf('data-github-actions-links="1"')).toBeGreaterThan(
      ghSlice.indexOf('data-github-ci-workflows="1"'),
    );
    // Collapsible secondary sections start collapsed (no static open attr)
    expect(ghSlice).not.toMatch(/<details[^>]*data-github-vars-secrets="1"[^>]*\bopen\b/);
    expect(ghSlice).not.toMatch(/<details[^>]*data-github-ci-workflows="1"[^>]*\bopen\b/);

    const hostStart = appTs.indexOf('const hostingWorkflowsDetailsHtml =');
    const hostEnd = appTs.indexOf('body.innerHTML = `', hostStart);
    expect(hostStart).toBeGreaterThan(-1);
    expect(hostEnd).toBeGreaterThan(hostStart);
    const hostSlice = appTs.slice(hostStart, hostEnd);
    expect(hostSlice).not.toContain('>Deployments ↗<');
    expect(hostSlice).not.toContain('>Environments ↗<');
    expect(hostSlice).not.toContain('>GH Variables ↗<');
    expect(hostSlice).not.toContain('>GH Secrets ↗<');
    expect(hostSlice).not.toContain('btn-ensure-gh-envs');
    expect(hostSlice).not.toContain('Variables &amp; Secrets (Names Only');
    // Hosting workflow checklist excludes pure automatic CI workflow
    expect(hostSlice).not.toContain("wfCheckRow('1 · Pull Request & Main Checks'");
    expect(hostSlice).toContain("wfCheckRow('Deploy to Staging'");
    expect(hostSlice).toContain("wfCheckRow('Promote to Production'");
    expect(hostSlice).toContain("wfCheckRow('Rollback Production'");
    expect(hostSlice).toContain('Cloud Console ↗');
    expect(hostSlice).toContain('data-hosting-edit-form="1"');
    expect(hostSlice).toContain('btn-hosting-edit-save');
    expect(hostSlice).toContain('btn-hosting-disconnect-req');
    expect(hostSlice).toContain('btn-hosting-reconnect');
    // Duplicate Live Environments card removed (live links live in the Publish popover for everyone);
    // role-gated collapsed Admin sections remain fail-closed.
    expect(hostSlice).not.toContain('data-hosting-live-environments="1"');
    expect(hostSlice).toContain('const hostingAgnosticCardHtml = isRepoAdmin');
    expect(hostSlice).toContain('data-hosting-details="overview"');
    expect(hostSlice).toContain('data-hosting-details="workflows"');
    expect(hostSlice).toContain('data-hosting-details="oidc"');
    expect(hostSlice).toContain('data-hosting-details="resources"');
    // Connected badge omitted on header row; Cloud Console ↗ aligned in card header
    expect(hostSlice).toContain("authStatus !== 'connected'");
    // Staging/Production & env databases rendered ONCE in Hosting Overview (not duplicated in Linked Resources)
    expect(hostSlice.match(/hasEnvRow\('Staging'/g)).toHaveLength(1);
    expect(hostSlice.match(/hasEnvRow\('Production'/g)).toHaveLength(1);
    expect(hostSlice).not.toContain("resRows.push(['Staging Service'");
    expect(hostSlice).not.toContain("resRows.push(['Production Service'");
    expect(hostSlice).toContain('Advanced: OIDC / WIF details');
    expect(hostSlice).toContain('Only needed during initial setup or if a deploy fails authentication.');
    expect(hostSlice).not.toMatch(/<details[^>]*data-hosting-details="workflows"[^>]*\bopen\b/);
    expect(hostSlice).not.toMatch(/<details[^>]*data-hosting-details="oidc"[^>]*\bopen\b/);
    expect(hostSlice).not.toMatch(/<details[^>]*data-hosting-details="resources"[^>]*\bopen\b/);

    // Exactly one #btn-ensure-gh-envs click listener across the entire UI
    const listenerMatches = appTs.match(/#btn-ensure-gh-envs'\)\?\.addEventListener/g) || [];
    expect(listenerMatches).toHaveLength(1);

    // GitHub Protection exposes a single unified checklist with smart Apply button
    expect(appTs).toContain('data-github-protection-rules="1"');
    expect(appTs).toContain('data-gh-protect-rule=');
    expect(appTs).toContain('Apply ${dirtyCount} change');
    expect(appTs).not.toMatch(/<details[^>]*data-github-protection-rules="1"[^>]*\bopen\b/);

    // Pre-push hook override is conditional, collapsed, plain-English, and 100% project-agnostic
    expect(appTs).toContain('data-github-prepush-override="1"');
    expect(appTs).not.toMatch(/<details[^>]*data-github-prepush-override="1"[^>]*\bopen\b/);
    expect(appTs).toContain("This repo's local pre-push hook requires an opt-in flag when pushing.");
    expect(appTs).not.toContain('Push flag:');
    expect(appTs).not.toContain('CCOS_ALLOW_PUSH');
  });
});
