// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectCloudAndQuality } from '../src/server/cloud-integrations.mjs';
import { detectWorkspaceStack } from '../src/server/detector.mjs';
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
    expect(res.specsCount).toBe(1);
    expect(res.activeChanges).toHaveLength(1);
    expect(res.activeChanges[0].id).toBe('add-checkout');
    expect(res.activeChanges[0].title).toBe('Streamlined Stripe Checkout');
    expect(res.activeChanges[0].tasksDone).toBe(2);
    expect(res.activeChanges[0].tasksTotal).toBe(3);
    expect(res.activeChanges[0].proposalUri).toContain('file://');
    expect(res.activeChanges[0].tasksUri).toContain('file://');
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
      'npm run build && npx -y firebase-tools hosting:channel:deploy preview --non-interactive',
    );
    expect(stack.gates.deployProd).toBe(
      'npm run build && npx -y firebase-tools deploy --only hosting --non-interactive',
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
});
