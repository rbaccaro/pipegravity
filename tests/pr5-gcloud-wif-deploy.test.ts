// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PIPEGRAVITY_DEPLOY_MARKER,
  PIPEGRAVITY_DEPLOY_REL_PATH,
  buildKeylessWifCleanupPlan,
  buildKeylessWifSetupPlan,
  buildPipegravityDeployWorkflow,
  resolveCloudServiceLink,
  writePipegravityDeployWorkflow,
} from '../src/server/gcloud-deploy.mjs';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PR 5 — Google Cloud Search-First Linking, Keyless WIF & Deploy Workflow', () => {
  it('follows search-first rules and only offers Create when search succeeded and found nothing', () => {
    // Failed search must NEVER offer Create
    const failed = resolveCloudServiceLink({ searchOk: false, searchError: 'PERMISSION_DENIED' });
    expect(failed.action).toBe('blocked');
    expect(failed.allowCreate).toBe(false);

    // Saved link recovered automatically
    const recovered = resolveCloudServiceLink({
      searchOk: true,
      savedService: 'demo-stage',
      services: [{ name: 'demo-stage', url: 'https://demo-stage.run.app' }],
    });
    expect(recovered.action).toBe('recovered');
    expect(recovered.service?.name).toBe('demo-stage');
    expect(recovered.allowCreate).toBe(false);

    // Name match asks confirmation
    const matched = resolveCloudServiceLink({
      searchOk: true,
      expectedName: 'demo-api',
      services: [{ name: 'demo-api-stage' }],
    });
    expect(matched.action).toBe('confirm_match');
    expect(matched.service?.name).toBe('demo-api-stage');
    expect(matched.allowCreate).toBe(false);

    // Succeeded + empty -> offer Create
    const empty = resolveCloudServiceLink({ searchOk: true, services: [] });
    expect(empty.action).toBe('offer_create');
    expect(empty.allowCreate).toBe(true);

    // Succeeded + unrelated services -> select existing, do not auto-create
    const existing = resolveCloudServiceLink({ searchOk: true, services: [{ name: 'other-svc' }] });
    expect(existing.action).toBe('select_existing');
    expect(existing.allowCreate).toBe(false);
  });

  it('builds a least-privilege keyless WIF plan scoped to project number, numeric repo ID, and base branch', () => {
    const plan = buildKeylessWifSetupPlan({
      projectId: 'example-app-123',
      projectNumber: '987654321012',
      region: 'us-central1',
      repoSlug: 'example-org/example-app',
      repoId: '555666777',
      baseBranch: 'trunk',
      runtimeServiceAccount: 'runtime@example-app-123.iam.gserviceaccount.com',
    });

    expect(plan.ok).toBe(true);
    expect(plan.usesJsonKeys).toBe(false);
    expect(plan.principalSet).toContain('987654321012');
    expect(plan.principalSet).toContain('attribute.repository_id/555666777');
    expect(plan.roles).not.toContain('roles/owner');
    expect(plan.roles).not.toContain('roles/editor');
    expect(plan.roles).toContain('roles/iam.serviceAccountUser');

    const joined = (plan.commands || []).join('\n');
    expect(joined).toContain("assertion.repository_id == '555666777' && assertion.ref == 'refs/heads/trunk'");
    expect(joined).toContain('roles/iam.serviceAccountUser');
    expect(joined).toContain('gh variable set GCP_WIF_PROVIDER');
    expect(joined).not.toContain('keys create');
    expect(joined).not.toContain('gh secret set');
  });

  it('removes ONLY PipeGravity-created pg-deploy-* accounts and never deletes services or data', () => {
    const refused = buildKeylessWifCleanupPlan({
      projectId: 'example-app-123',
      projectNumber: '987654321012',
      repoId: '555666777',
      deployServiceAccountEmail: 'custom-admin@example-app-123.iam.gserviceaccount.com',
    });
    expect(refused.ok).toBe(false);
    expect(refused.commands).toEqual([]);

    const cleanup = buildKeylessWifCleanupPlan({
      projectId: 'example-app-123',
      projectNumber: '987654321012',
      repoId: '555666777',
      deployServiceAccountEmail: 'pg-deploy-example-app@example-app-123.iam.gserviceaccount.com',
    });
    expect(cleanup.ok).toBe(true);
    expect(cleanup.preservesServicesAndData).toBe(true);
    const joined = cleanup.commands.join('\n');
    expect(joined).toContain('remove-iam-policy-binding');
    expect(joined).toContain('service-accounts delete pg-deploy-example-app@');
    expect(joined).not.toContain('run services delete');
  });

  it('generates pipegravity-deploy.yml with gate re-checks, health-before-traffic, rollback, and pinned SHAs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-deploy-wf-'));
    tempDirs.push(dir);

    const built = buildPipegravityDeployWorkflow({
      baseBranch: 'trunk',
      stageService: 'demo-stage',
      prodService: 'demo-prod',
      healthPath: '/api/health',
    });
    expect(built.ok).toBe(true);
    expect(built.yaml).toContain('target:');
    expect(built.yaml).toContain('sha:');
    expect(built.yaml).toContain('confirm_prod:');
    expect(built.yaml).toContain('--no-traffic');
    expect(built.yaml).toContain('Health check before traffic shift');
    expect(built.yaml).toContain('Rollback traffic on health check failure');

    // Every `uses:` action must be pinned to a 40-char commit SHA
    const usesLines = built.yaml.split('\n').filter((l) => l.includes('uses:'));
    expect(usesLines.length).toBeGreaterThanOrEqual(3);
    for (const line of usesLines) {
      expect(line).toMatch(/uses:\s+[^@]+@[0-9a-f]{40}\s*$/);
    }

    // Write once, then verify hand-edited file is never overwritten
    const first = writePipegravityDeployWorkflow(dir, { baseBranch: 'trunk', stageService: 'demo-stage' });
    expect(first.ok).toBe(true);
    const wfPath = path.join(dir, PIPEGRAVITY_DEPLOY_REL_PATH);
    expect(fs.readFileSync(wfPath, 'utf8').startsWith(PIPEGRAVITY_DEPLOY_MARKER)).toBe(true);

    fs.writeFileSync(wfPath, 'name: Hand Edited Deploy\n');
    const refused = writePipegravityDeployWorkflow(dir, { baseBranch: 'trunk', stageService: 'demo-stage' });
    expect(refused.ok).toBe(false);
    expect(refused.status).toBe('refused_hand_edited');
    expect(fs.readFileSync(wfPath, 'utf8')).toBe('name: Hand Edited Deploy\n');
  });
});
