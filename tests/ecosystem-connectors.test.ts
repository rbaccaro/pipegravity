// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCloudStepEnv,
  clearGcloudResourcesCache,
  detectGcloudReauthRequired,
  inspectCloudAndQuality,
  listGcloudProjectResources,
  parseFirebaseHostingSitesJson,
  parseGcloudAuthListJson,
  parseGcloudProjectsListJson,
  parseGcloudRunDomainMappingsJson,
  parseGcloudRunJobsJson,
  parseGcloudRunServicesJson,
  parseGcloudSqlInstancesJson,
  revokeGcloudAccount,
  sortCustomDomains,
} from '../src/server/cloud-integrations.mjs';
import { detectWorkspaceStack, writeProjectConfigFile } from '../src/server/detector.mjs';
import { parseGhAuthStatusAccounts } from '../src/server/git-ops.mjs';
import { inspectOpenSpec } from '../src/server/openspec.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pg-eco-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('OpenSpec, Lint, Playwright & Google Cloud / Firebase Connectors', () => {
  it('parses OpenSpec specs and active change task checklists while ignoring archived changes', () => {
    const ws = makeTempDir('openspec');
    fs.mkdirSync(path.join(ws, 'openspec', 'specs', 'auth'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'openspec', 'specs', 'auth', 'spec.md'),
      '# Auth Spec\n',
    );

    const activeChangeDir = path.join(ws, 'openspec', 'changes', 'add-checkout');
    fs.mkdirSync(activeChangeDir, { recursive: true });
    fs.writeFileSync(
      path.join(activeChangeDir, 'proposal.md'),
      '# Proposal: Streamlined Stripe Checkout\n\nSummary here.\n',
    );
    fs.writeFileSync(
      path.join(activeChangeDir, 'tasks.md'),
      [
        '# Tasks',
        '- [x] Create checkout route',
        '- [X] Add mobile summary drawer',
        '- [ ] Add Playwright checkout smoke test',
      ].join('\n'),
    );

    // Archived changes should be ignored in activeChanges
    const archivedDir = path.join(ws, 'openspec', 'changes', 'archive', '2026-12-01-init');
    fs.mkdirSync(archivedDir, { recursive: true });
    fs.writeFileSync(path.join(archivedDir, 'proposal.md'), '# Old Archived Proposal\n');

    const res = inspectOpenSpec(ws);
    expect(res.initialized).toBe(true);
    expect(res.dirName).toBe('openspec');
    expect(res.hasProjectContext).toBe(false);
    expect(res.projectContextUri).toBeNull();
    expect(res.specsCount).toBe(1);
    expect(res.specs).toEqual([
      {
        id: 'auth',
        title: 'Auth Spec',
        fileUri: expect.stringContaining('openspec/specs/auth/spec.md'),
        relPath: 'openspec/specs/auth/spec.md',
      },
    ]);
    expect(res.activeChanges).toHaveLength(1);
    expect(res.activeChanges[0].id).toBe('add-checkout');
    expect(res.activeChanges[0].title).toBe('Streamlined Stripe Checkout');
    expect(res.activeChanges[0].tasksDone).toBe(2);
    expect(res.activeChanges[0].tasksTotal).toBe(3);
    expect(res.activeChanges[0].proposalUri).toContain('file://');
    expect(res.activeChanges[0].tasksUri).toContain('file://');

    // Add openspec/project.md, a second domain spec, and package.json validate:specs script
    fs.writeFileSync(path.join(ws, 'openspec', 'project.md'), '# Project Context\n');
    fs.mkdirSync(path.join(ws, 'openspec', 'specs', 'billing'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'openspec', 'specs', 'billing', 'spec.md'),
      '# Billing Domain\n',
    );
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({ name: 'spec-app', scripts: { 'validate:specs': 'openspec validate --all --strict' } }),
    );
    fs.writeFileSync(path.join(ws, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');

    const res2 = inspectOpenSpec(ws);
    expect(res2.hasProjectContext).toBe(true);
    expect(res2.projectContextUri).toContain('openspec/project.md');
    expect(res2.specsCount).toBe(2);
    expect(res2.specs.map((s) => s.id)).toEqual(['auth', 'billing']);
    expect(res2.validateCommand).toBe('pnpm run validate:specs');

    // Local node_modules/.bin/openspec fallback uses --all --strict when no package script exists
    const wsLocal = makeTempDir('openspec-local-bin');
    fs.mkdirSync(path.join(wsLocal, 'openspec', 'specs'), { recursive: true });
    fs.mkdirSync(path.join(wsLocal, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(
      path.join(wsLocal, 'node_modules', '.bin', process.platform === 'win32' ? 'openspec.cmd' : 'openspec'),
      '#!/bin/sh\nexit 0\n',
      { mode: 0o755 },
    );
    const resLocal = inspectOpenSpec(wsLocal);
    expect(resLocal.validateCommand).toMatch(/openspec validate --all --strict$/);
  });

  it('auto-detects Biome, TypeScript, Playwright E2E, and Firebase Hosting preview/prod commands', () => {
    const ws = makeTempDir('fb-pw-biome');
    fs.writeFileSync(path.join(ws, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(ws, 'biome.json'), '{}');
    fs.writeFileSync(path.join(ws, 'playwright.config.ts'), 'export default {};\n');
    fs.writeFileSync(
      path.join(ws, '.firebaserc'),
      JSON.stringify({ projects: { default: 'demo-antigravity-app' } }),
    );
    fs.writeFileSync(
      path.join(ws, 'firebase.json'),
      JSON.stringify({ hosting: { public: 'dist' } }),
    );
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({
        name: 'streamlined-fb-app',
        scripts: { dev: 'vite', build: 'vite build' },
        devDependencies: {
          vite: '^6.0.0',
          '@playwright/test': '^1.50.0',
          '@biomejs/biome': '^1.9.0',
        },
      }),
    );

    const stack = detectWorkspaceStack(ws);
    expect(stack.ecosystem.linters).toEqual(['TypeScript', 'Biome']);
    expect(stack.ecosystem.playwright.configured).toBe(true);
    expect(stack.ecosystem.cloud.activeProvider).toBe('firebase-hosting');
    expect(stack.ecosystem.cloud.providerLabel).toBe('Firebase Hosting');
    expect(stack.ecosystem.cloud.firebase.projectId).toBe('demo-antigravity-app');

    // Auto-wired Biome + tsc, Playwright E2E, and Firebase preview/prod deploy!
    expect(stack.gates.fastCheck).toBe('npx tsc --noEmit && npx @biomejs/biome check .');
    expect(stack.gates.e2eTest).toBe('npx playwright test');
    expect(stack.gates.stageE2e).toBe('npx playwright test');
    expect(stack.gates.deployStage).toBe(
      'npm run build && npx -y firebase-tools hosting:channel:deploy preview --non-interactive --project demo-antigravity-app',
    );
    expect(stack.gates.deployProd).toBe(
      'npm run build && npx -y firebase-tools deploy --only hosting --non-interactive --project demo-antigravity-app',
    );

    // When workspace cloud.gcpAccount & cloud.gcpProjectId are set, Firebase commands scope both flags!
    const scopedStack = detectWorkspaceStack(ws, {
      cloud: {
        gcpAccount: 'faculty@ucr.edu',
        gcpProjectId: 'ucr-hosting-site',
        gcpRegion: 'us-west1',
      },
    });
    expect(scopedStack.gates.deployStage).toBe(
      'npm run build && npx -y firebase-tools hosting:channel:deploy preview --non-interactive --project ucr-hosting-site --account faculty@ucr.edu',
    );
    expect(scopedStack.gates.deployProd).toBe(
      'npm run build && npx -y firebase-tools deploy --only hosting --non-interactive --project ucr-hosting-site --account faculty@ucr.edu',
    );
  });

  it('detects Google Cloud Run configuration and Supabase / Prisma backends', () => {
    const ws = makeTempDir('cloudrun-sb');
    fs.writeFileSync(path.join(ws, 'Dockerfile'), 'FROM node:22-alpine\n');
    fs.mkdirSync(path.join(ws, 'supabase'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'supabase', 'config.toml'), 'project_id = "sb"\n');
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({
        name: 'cloudrun-api',
        scripts: {
          dev: 'node server.mjs',
          'deploy:prod': 'gcloud run deploy api --source . --region=us-central1',
        },
      }),
    );

    const eco = inspectCloudAndQuality(ws, JSON.parse(fs.readFileSync(path.join(ws, 'package.json'), 'utf8')));
    expect(eco.cloud.activeProvider).toBe('google-cloud-run');
    expect(eco.cloud.providerLabel).toBe('Google Cloud Run');
    expect(eco.cloud.backends).toContain('Supabase');
  });

  it('builds per-workspace CLOUDSDK_* env vars and round-trips cloud config in .pipegravity.json', () => {
    const wsA = makeTempDir('cloud-iso-a');
    const wsB = makeTempDir('cloud-iso-b');

    writeProjectConfigFile(wsA, {
      projectName: 'uni-portal',
      cloud: {
        gcpAccount: 'student@university.edu',
        gcpProjectId: 'uni-portal-prod',
        gcpRegion: 'us-west1',
      },
      gates: {},
    });

    const stackA = detectWorkspaceStack(wsA);
    const stackB = detectWorkspaceStack(wsB);

    expect(stackA.cloud).toEqual({
      gcpAccount: 'student@university.edu',
      gcpProjectId: 'uni-portal-prod',
      gcpRegion: 'us-west1',
      stageService: '',
      prodService: '',
      linkedJobs: [],
      linkedDatabases: [],
      linkedHostingSites: [],
    });
    expect(stackA.ecosystem.cloud.gcloud.projectId).toBe('uni-portal-prod');
    expect(buildCloudStepEnv(stackA.cloud)).toEqual({
      CLOUDSDK_CORE_ACCOUNT: 'student@university.edu',
      CLOUDSDK_CORE_PROJECT: 'uni-portal-prod',
      CLOUDSDK_RUN_REGION: 'us-west1',
    });

    // Workspace B stays completely isolated (no bleed from Workspace A or global gcloud)
    expect(stackB.cloud).toEqual({
      gcpAccount: '',
      gcpProjectId: '',
      gcpRegion: '',
      stageService: '',
      prodService: '',
      linkedJobs: [],
      linkedDatabases: [],
      linkedHostingSites: [],
    });
    expect(buildCloudStepEnv(stackB.cloud)).toEqual({});
  });

  it('parses gcloud auth/projects JSON and detects expired or reauth-required tokens', () => {
    const accounts = parseGcloudAuthListJson(
      JSON.stringify([
        { account: 'personal@gmail.com', status: 'ACTIVE' },
        { account: 'dev@company.com', status: '' },
        { account: 'personal@gmail.com', status: 'ACTIVE' },
      ]),
    );
    expect(accounts).toEqual([
      { account: 'personal@gmail.com', status: 'ACTIVE', active: true },
      { account: 'dev@company.com', status: 'INACTIVE', active: false },
    ]);

    const projects = parseGcloudProjectsListJson(
      JSON.stringify([
        { projectId: 'z-staging', name: 'Z Staging' },
        { projectId: 'a-prod', name: 'A Prod' },
      ]),
    );
    expect(projects).toEqual([
      { projectId: 'a-prod', name: 'A Prod' },
      { projectId: 'z-staging', name: 'Z Staging' },
    ]);

    expect(
      detectGcloudReauthRequired(
        'ERROR: (gcloud.projects.list) There was a problem refreshing your current auth tokens: Reauthentication failed. cannot prompt during non-interactive execution.',
      ),
    ).toBe(true);
    expect(detectGcloudReauthRequired('invalid_grant: Token has been expired or revoked.')).toBe(true);
    expect(detectGcloudReauthRequired('ERROR: Permission denied on resource project foo.')).toBe(false);
  });

  it('parses multi-account gh auth status output and round-trips workspace githubAccount', () => {
    const multiGhOutput = [
      'github.com',
      '  ✓ Logged in to github.com account rbaccaro (/Users/me/.config/gh/hosts.yml)',
      '  - Active account: true',
      '  ✓ Logged in to github.com account ucr-lab-dev (/Users/me/.config/gh/hosts.yml)',
      '  - Active account: false',
    ].join('\n');

    expect(parseGhAuthStatusAccounts(multiGhOutput)).toEqual([
      { login: 'rbaccaro', active: true },
      { login: 'ucr-lab-dev', active: false },
    ]);

    const ws = makeTempDir('gh-acct-iso');
    writeProjectConfigFile(ws, {
      projectName: 'lab-site',
      githubAccount: 'ucr-lab-dev',
      gates: {},
    });
    const stack = detectWorkspaceStack(ws);
    expect(stack.githubAccount).toBe('ucr-lab-dev');
  });

  it('parses Cloud Run services (with custom domains), jobs, Cloud SQL (read-only), and Firebase Hosting sites', () => {
    const mappings = parseGcloudRunDomainMappingsJson(
      JSON.stringify([
        {
          metadata: {
            name: 'app.example.org',
            labels: { 'cloud.googleapis.com/location': 'us-west1' },
          },
          spec: { routeName: 'web-prod' },
        },
      ]),
    );
    expect(mappings).toEqual([
      { domain: 'app.example.org', serviceName: 'web-prod', region: 'us-west1' },
    ]);

    const services = parseGcloudRunServicesJson(
      JSON.stringify([
        {
          metadata: {
            name: 'web-prod',
            labels: { 'cloud.googleapis.com/location': 'us-west1' },
            creationTimestamp: '2026-01-10T00:00:00Z',
          },
          status: {
            url: 'https://web-prod-abc123-uw.a.run.app',
            latestReadyRevisionName: 'web-prod-00012-xyz',
            conditions: [{ type: 'Ready', lastTransitionTime: '2026-02-01T12:00:00Z' }],
          },
        },
      ]),
      mappings,
    );
    expect(services).toEqual([
      {
        name: 'web-prod',
        region: 'us-west1',
        url: 'https://web-prod-abc123-uw.a.run.app',
        customDomains: ['app.example.org'],
        latestReadyRevision: 'web-prod-00012-xyz',
        updatedAt: '2026-02-01T12:00:00Z',
      },
    ]);

    const jobs = parseGcloudRunJobsJson(
      JSON.stringify([
        {
          metadata: {
            name: 'nightly-sync',
            labels: { 'cloud.googleapis.com/location': 'us-central1' },
          },
          status: {
            latestCreatedExecution: {
              name: 'nightly-sync-k9a2',
              completionStatus: 'EXECUTION_SUCCEEDED',
            },
          },
        },
      ]),
    );
    expect(jobs).toEqual([
      {
        name: 'nightly-sync',
        region: 'us-central1',
        latestExecution: 'nightly-sync-k9a2',
        status: 'SUCCEEDED',
      },
    ]);

    const sql = parseGcloudSqlInstancesJson(
      JSON.stringify([
        {
          name: 'primary-pg',
          region: 'us-west1',
          databaseVersion: 'POSTGRES_16',
          state: 'RUNNABLE',
          connectionName: 'demo-proj:us-west1:primary-pg',
          rootPassword: 'must-never-be-exposed',
          serverCaCert: { cert: 'secret-cert' },
        },
      ]),
    );
    expect(sql).toEqual([
      {
        name: 'primary-pg',
        region: 'us-west1',
        databaseVersion: 'POSTGRES_16',
        state: 'RUNNABLE',
        connectionName: 'demo-proj:us-west1:primary-pg',
      },
    ]);
    expect(JSON.stringify(sql)).not.toContain('must-never-be-exposed');
    expect(JSON.stringify(sql)).not.toContain('secret-cert');

    const sites = parseFirebaseHostingSitesJson(
      JSON.stringify({
        status: 'success',
        result: {
          sites: [
            {
              name: 'projects/demo-proj/sites/demo-proj',
              defaultUrl: 'https://demo-proj.web.app',
              type: 'DEFAULT_SITE',
            },
          ],
        },
      }),
      'demo-proj',
    );
    expect(sites).toEqual([
      { siteId: 'demo-proj', url: 'https://demo-proj.web.app', type: 'DEFAULT_SITE' },
    ]);
  });

  it('discovers GCP/Firebase resources asynchronously with partial-error degradation, reauth detection, caching, and zero global config mutation', async () => {
    clearGcloudResourcesCache();
    const ws = makeTempDir('gcp-res-discovery');
    fs.writeFileSync(path.join(ws, '.firebaserc'), JSON.stringify({ projects: { default: 'demo-proj-1' } }));
    const logPath = path.join(ws, 'invocations.log');
    const mockGcloud = path.join(ws, 'mock-gcloud.mjs');
    const mockFirebase = path.join(ws, 'mock-firebase.mjs');

    fs.writeFileSync(
      mockGcloud,
      `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
const logLine = JSON.stringify({
  bin: 'gcloud',
  args,
  acctEnv: process.env.CLOUDSDK_CORE_ACCOUNT || '',
  projEnv: process.env.CLOUDSDK_CORE_PROJECT || '',
});
fs.appendFileSync(${JSON.stringify(logPath)}, logLine + '\\n');
const mode = process.env.PG_MOCK_MODE || 'ok';
if (mode === 'reauth') {
  console.error('ERROR: (gcloud.run.services.list) invalid_grant: Reauthentication failed.');
  process.exit(1);
}
if (args[0] === 'run' && args[1] === 'services') {
  console.log(JSON.stringify([{
    metadata: { name: 'api-stage', labels: { 'cloud.googleapis.com/location': 'us-west1' } },
    status: { url: 'https://api-stage-123.a.run.app', latestReadyRevisionName: 'api-stage-00001' }
  }]));
  process.exit(0);
}
if (args[0] === 'beta' && args[1] === 'run' && args[2] === 'domain-mappings') {
  if (mode === 'partial') {
    console.error('ERROR: (gcloud.beta) Component beta is not installed.');
    process.exit(1);
  }
  const hasRegion = args.some((a) => a.startsWith('--region='));
  if (!hasRegion) {
    console.error('ERROR: --region is required for beta run domain-mappings list');
    process.exit(1);
  }
  console.log(JSON.stringify([
    { metadata: { name: 'www.example.org', labels: { 'cloud.googleapis.com/location': 'us-west1' } }, spec: { routeName: 'api-stage' } },
    { metadata: { name: 'example.org', labels: { 'cloud.googleapis.com/location': 'us-west1' } }, spec: { routeName: 'api-stage' } }
  ]));
  process.exit(0);
}
if (args[0] === 'run' && args[1] === 'jobs') {
  if (mode === 'partial') {
    console.error('ERROR: PERMISSION_DENIED: Caller does not have permission to list jobs.');
    process.exit(1);
  }
  console.log(JSON.stringify([{
    metadata: { name: 'cleanup-job', labels: { 'cloud.googleapis.com/location': 'us-west1' } },
    status: { latestCreatedExecution: { name: 'cleanup-job-1', completionStatus: 'EXECUTION_SUCCEEDED' } }
  }]));
  process.exit(0);
}
if (args[0] === 'sql' && args[1] === 'instances') {
  if (mode === 'partial') {
    console.error('ERROR: SERVICE_DISABLED: Cloud SQL Admin API has not been used in project demo-proj-1 before or it is disabled.');
    process.exit(1);
  }
  console.log(JSON.stringify([{
    name: 'app-db',
    region: 'us-west1',
    databaseVersion: 'POSTGRES_16',
    state: 'RUNNABLE',
    connectionName: 'demo-proj-1:us-west1:app-db'
  }]));
  process.exit(0);
}
console.log('[]');
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      mockFirebase,
      `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ bin: 'firebase', args }) + '\\n');
console.log(JSON.stringify({
  status: 'success',
  result: { sites: [{ name: 'projects/demo-proj-1/sites/demo-proj-1', defaultUrl: 'https://demo-proj-1.web.app', type: 'DEFAULT_SITE' }] }
}));
`,
      { mode: 0o755 },
    );

    // 1. Flag-injection guard
    const invalidRes = await listGcloudProjectResources({
      account: '--impersonate-service-account=evil@x.com',
      projectId: 'demo-proj-1',
      gcloudBin: mockGcloud,
    });
    expect(invalidRes.ok).toBe(false);

    // 2. Full parallel discovery + zero global config mutation
    const full = await listGcloudProjectResources({
      account: 'dev@example.com',
      projectId: 'demo-proj-1',
      region: 'us-west1',
      workspacePath: ws,
      gcloudBin: mockGcloud,
      firebaseBin: mockFirebase,
    });
    expect(full.ok).toBe(true);
    expect(full.services).toHaveLength(1);
    expect(full.services[0].url).toBe('https://api-stage-123.a.run.app');
    expect(full.services[0].customDomains).toEqual(['example.org', 'www.example.org']);
    expect(sortCustomDomains(['www.demo.io', 'sub.demo.io', 'demo.io'])).toEqual([
      'demo.io',
      'sub.demo.io',
      'www.demo.io',
    ]);
    expect(full.jobs).toHaveLength(1);
    expect(full.sqlInstances).toHaveLength(1);
    expect(full.hostingSites).toHaveLength(1);
    expect(full.warnings).toEqual([]);

    const calls = fs
      .readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(calls.length).toBe(7);
    for (const call of calls) {
      expect(call.args.join(' ')).not.toMatch(/\bconfig\s+set\b|\buse\b/i);
      if (call.bin === 'gcloud') {
        expect(call.args).toContain('--account=dev@example.com');
        expect(call.args).toContain('--project=demo-proj-1');
        expect(call.acctEnv).toBe('dev@example.com');
        expect(call.projEnv).toBe('demo-proj-1');
      }
    }

    // 3. Cached call does not re-invoke CLIs
    const cached = await listGcloudProjectResources({
      account: 'dev@example.com',
      projectId: 'demo-proj-1',
      workspacePath: ws,
      gcloudBin: mockGcloud,
      firebaseBin: mockFirebase,
    });
    expect(cached.ok).toBe(true);
    expect(cached.cached).toBe(true);
    expect(fs.readFileSync(logPath, 'utf8').trim().split('\n').length).toBe(7);

    // 4. Partial API-disabled & PERMISSION_DENIED degrades gracefully on forceRefresh
    process.env.PG_MOCK_MODE = 'partial';
    try {
      const partial = await listGcloudProjectResources({
        account: 'dev@example.com',
        projectId: 'demo-proj-1',
        workspacePath: ws,
        forceRefresh: true,
        gcloudBin: mockGcloud,
        firebaseBin: mockFirebase,
      });
      expect(partial.ok).toBe(true);
      expect(partial.reauthRequired).toBe(false);
      expect(partial.services).toHaveLength(1);
      expect(partial.jobs).toEqual([]);
      expect(partial.sqlInstances).toEqual([]);
      expect(partial.warnings.some((w: string) => /Cloud SQL.*API not enabled/i.test(w))).toBe(true);
      expect(partial.warnings.some((w: string) => /Cloud Run Jobs.*Missing IAM permission/i.test(w))).toBe(true);

      // 5. Re-auth required detection
      process.env.PG_MOCK_MODE = 'reauth';
      const reauth = await listGcloudProjectResources({
        account: 'dev@example.com',
        projectId: 'demo-proj-1',
        workspacePath: ws,
        forceRefresh: true,
        gcloudBin: mockGcloud,
        firebaseBin: mockFirebase,
      });
      expect(reauth.ok).toBe(false);
      expect(reauth.reauthRequired).toBe(true);

      // 6. Revoking an account purges its cached resource discovery entries
      delete process.env.PG_MOCK_MODE;
      const beforeRevokeCalls = fs.readFileSync(logPath, 'utf8').trim().split('\n').length;
      const rev = await revokeGcloudAccount('dev@example.com', { gcloudBin: mockGcloud });
      expect(rev.ok).toBe(true);
      const afterRevokeRes = await listGcloudProjectResources({
        account: 'dev@example.com',
        projectId: 'demo-proj-1',
        workspacePath: ws,
        gcloudBin: mockGcloud,
        firebaseBin: mockFirebase,
      });
      expect(afterRevokeRes.cached).not.toBe(true);
      expect(fs.readFileSync(logPath, 'utf8').trim().split('\n').length).toBeGreaterThan(
        beforeRevokeCalls + 2,
      );
    } finally {
      delete process.env.PG_MOCK_MODE;
    }
  });

  it('cleanly disconnects workspace cloud config, preserves/unlinks stageService & prodService, and unbinds stageUrl/prodUrl without snapping back', () => {
    const ws = makeTempDir('cloud-disconnect');
    writeProjectConfigFile(ws, {
      projectName: 'disconnect-app',
      stageUrl: 'https://stage.example.com',
      prodUrl: 'https://prod.example.com',
      cloud: {
        gcpAccount: 'dev@example.com',
        gcpProjectId: 'demo-proj-1',
        gcpRegion: 'us-west1',
        stageService: 'web-stage',
        prodService: 'web-prod',
      },
      gates: {},
    });

    const connected = detectWorkspaceStack(ws);
    expect(connected.cloud?.gcpAccount).toBe('dev@example.com');
    expect(connected.cloud?.stageService).toBe('web-stage');
    expect(connected.cloud?.prodService).toBe('web-prod');
    expect(connected.stageUrl).toBe('https://stage.example.com');
    expect(connected.prodUrl).toBe('https://prod.example.com');

    // Workspace-only disconnect via overrides clears cloud + services + URLs cleanly even when .pipegravity.json exists
    const disconnected = detectWorkspaceStack(ws, {
      stageUrl: '',
      prodUrl: '',
      cloud: {
        gcpAccount: '',
        gcpProjectId: '',
        gcpRegion: '',
        stageService: '',
        prodService: '',
      },
    });
    expect(disconnected.cloud).toEqual({
      gcpAccount: '',
      gcpProjectId: '',
      gcpRegion: '',
      stageService: '',
      prodService: '',
      linkedJobs: [],
      linkedDatabases: [],
      linkedHostingSites: [],
    });
    expect(disconnected.stageUrl).toBe('');
    expect(disconnected.prodUrl).toBe('');
  });
});
