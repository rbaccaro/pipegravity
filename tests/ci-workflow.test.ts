// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildWifBootstrapPlan,
  classifyLocalBranches,
  detectPrePushHookFailure,
  evaluateCiPublishGates,
  evaluateWorkflowPreflight,
  isStageRunValidForHead,
  parseGhCiStatus,
  parseWorkflowRequiredEnv,
  scaffoldGithubMetadataKit,
  scaffoldVerifyReadySkill,
  validateStrictConventionalTitle,
} from '../src/server/ci-scaffold.mjs';
import { detectWorkspaceStack, writeProjectConfigFile } from '../src/server/detector.mjs';
import { cleanMergedLocalBranches, logoutGithubAccount } from '../src/server/git-ops.mjs';
import { execFileSync } from 'node:child_process';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'pg-ci-wf-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Agnostic GitHub-CI-gated workflow (ci-scaffold.mjs & detector.mjs)', () => {
  it('supports extended .pipegravity.json schema while staying backward-compatible with legacy keys', () => {
    const ws = makeTempDir();
    fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'demo' }), 'utf8');

    // Legacy config still works
    const legacy = detectWorkspaceStack(ws, {
      devCommand: 'npm run dev',
      devPort: 4173,
      baseBranch: 'develop',
      githubAccount: 'alice',
      cloud: { gcpProjectId: 'my-proj-123', gcpRegion: 'us-west1' },
    });
    expect(legacy.devCommand).toBe('npm run dev');
    expect(legacy.devPort).toBe(4173);
    expect(legacy.baseBranch).toBe('develop');
    expect(legacy.githubAccount).toBe('alice');
    expect(legacy.cloud.gcpProjectId).toBe('my-proj-123');
    expect(legacy.preview).toEqual({ command: 'npm run dev', port: 4173 });

    // Extended nested schema works & round-trips cleanly
    const cfgPath = writeProjectConfigFile(ws, {
      preview: { command: 'npm run dev:preview', port: 3001 },
      github: {
        account: 'bob',
        baseBranch: 'main',
        prTemplate: '.github/pull_request_template.md',
        requireConventionalTitle: true,
        pushEnv: { ALLOW_HOOK_PUSH: '1', 'BAD-KEY': 'ignored' },
      },
      workflows: {
        stage: { file: 'deploy-stage.yml', ref: 'main' },
        prod: { file: 'deploy-prod.yml', ref: 'main', requireConfirm: true },
      },
      cloud: { provider: 'cloud_run', projectId: 'demo-prod-123', region: 'us-east1' },
      gates: { fastCheck: 'npm run verify:changed' },
    });
    const saved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    expect(saved.preview).toEqual({ command: 'npm run dev:preview', port: 3001 });
    expect(saved.github.requireConventionalTitle).toBe(true);
    expect(saved.github.pushEnv).toEqual({ ALLOW_HOOK_PUSH: '1' });
    expect(saved.workflows.stage.file).toBe('deploy-stage.yml');
    expect(saved.workflows.prod.requireConfirm).toBe(true);
    expect(saved.cloud.gcpProjectId).toBe('demo-prod-123');
  });

  it('scaffolds GitHub Metadata Kit and verify-ready skill idempotently without overwriting existing files', () => {
    const ws = makeTempDir();
    const prTpl = path.join(ws, '.github', 'pull_request_template.md');
    fs.mkdirSync(path.dirname(prTpl), { recursive: true });
    fs.writeFileSync(prTpl, '# Custom existing PR template\n', 'utf8');

    const kit = scaffoldGithubMetadataKit(ws, { login: 'octocat' });
    expect(kit.ok).toBe(true);
    expect(kit.skipped).toContain('.github/pull_request_template.md');
    expect(fs.readFileSync(prTpl, 'utf8')).toBe('# Custom existing PR template\n');
    expect(kit.created).toContain('.github/ISSUE_TEMPLATE/bug_report.yml');
    expect(kit.created).toContain('.github/ISSUE_TEMPLATE/feature_request.yml');
    expect(kit.created).toContain('.github/labels.yml');
    expect(kit.created).toContain('.github/CODEOWNERS');
    expect(kit.created).toContain('.github/workflows/pr-title.yml');
    expect(kit.created).toContain('.github/workflows/pr-metadata.yml');

    expect(fs.readFileSync(path.join(ws, '.github', 'CODEOWNERS'), 'utf8')).toContain('@octocat');
    // Actions pinned to 40-char commit SHA & inputs passed via env:
    const titleWf = fs.readFileSync(path.join(ws, '.github', 'workflows', 'pr-title.yml'), 'utf8');
    expect(titleWf).toMatch(/actions\/github-script@[0-9a-f]{40}/);
    expect(titleWf).toContain('dependabot[bot]');
    expect(titleWf).toContain('PR_TITLE:');

    // Skill scaffolder creates once and never overwrites
    const skill1 = scaffoldVerifyReadySkill(ws, {
      stack: { framework: 'Vite', gates: { fastCheck: 'npm run verify:changed' } },
    });
    expect(skill1.status).toBe('created');
    const skillPath = path.join(ws, '.agents', 'skills', 'verify-ready', 'SKILL.md');
    fs.writeFileSync(skillPath, '# My custom skill\n', 'utf8');
    const skill2 = scaffoldVerifyReadySkill(ws, { stack: { framework: 'Vite' } });
    expect(skill2.status).toBe('skipped');
    expect(fs.readFileSync(skillPath, 'utf8')).toBe('# My custom skill\n');
  });

  it('enforces sequential CI-gated Publish progression: fastCheck -> CI green -> Staging -> confirmProd -> Production', () => {
    expect(
      evaluateCiPublishGates({ hasFastCheck: true, fastCheckPassed: false }),
    ).toMatchObject({ canSendPr: false, canDeployStage: false, canPromoteProd: false });

    expect(
      evaluateCiPublishGates({ hasFastCheck: true, fastCheckPassed: true, ciChecksPassed: false }),
    ).toMatchObject({ canSendPr: true, canDeployStage: false, canPromoteProd: false });

    expect(
      evaluateCiPublishGates({
        hasFastCheck: true,
        fastCheckPassed: true,
        ciChecksPassed: true,
        stagingPassed: false,
      }),
    ).toMatchObject({ canSendPr: true, canDeployStage: true, canPromoteProd: false });

    expect(
      evaluateCiPublishGates({
        hasFastCheck: true,
        fastCheckPassed: true,
        ciChecksPassed: true,
        stagingPassed: true,
        confirmProd: false,
      }),
    ).toMatchObject({ canSendPr: true, canDeployStage: true, canPromoteProd: false });

    expect(
      evaluateCiPublishGates({
        hasFastCheck: true,
        fastCheckPassed: true,
        ciChecksPassed: true,
        stagingPassed: true,
        confirmProd: true,
      }),
    ).toMatchObject({ canSendPr: true, canDeployStage: true, canPromoteProd: true });
  });

  it('scopes keyless WIF bootstrap strictly to <owner>/<repo> with least-privilege roles and Variables only', () => {
    const plan = buildWifBootstrapPlan({
      repoSlug: 'acme/web-app',
      gcpProjectId: 'acme-cloud-123',
      gcpRegion: 'us-west1',
      gcpAccount: 'dev@example.com',
    });
    expect(plan.ok).toBe(true);
    const joined = plan.commands!.join('\n');
    expect(joined).toContain("attribute.repository=='acme/web-app'");
    expect(joined).toContain('attribute.repository/acme/web-app');
    expect(joined).not.toContain('roles/owner');
    expect(joined).not.toContain('roles/editor');
    expect(joined).not.toContain('keys create');
    expect(joined).toContain('gh variable set GCP_WIF_PROVIDER');
    expect(joined).toContain('gh variable set GCP_DEPLOY_SA');
    expect(joined).toContain('gh variable set GCP_PROJECT_ID');
    expect(joined).toContain('gh variable set GCP_REGION');
    expect(joined).not.toContain('gh secret set');
  });

  it('fails closed on CI checks and requires exact HEAD SHA match for Staging proof', () => {
    // Empty, pending, failed, and malformed payloads all stay locked
    expect(parseGhCiStatus('[]').ciPassed).toBe(false);
    expect(parseGhCiStatus('not-json').ciPassed).toBe(false);
    expect(
      parseGhCiStatus(JSON.stringify([{ bucket: 'pass' }, { bucket: 'pending' }])).ciPassed,
    ).toBe(false);
    expect(
      parseGhCiStatus(JSON.stringify([{ bucket: 'pass' }, { bucket: 'fail' }])).ciPassed,
    ).toBe(false);
    // Only unlocks when >=1 check and ALL checks pass
    expect(
      parseGhCiStatus(JSON.stringify([{ bucket: 'pass' }, { bucket: 'skipping' }])).ciPassed,
    ).toBe(true);

    // SHA mismatch or prefix-only match locks Production even if previous Staging run succeeded
    const fullSha = 'a'.repeat(40);
    const otherSha = 'b'.repeat(40);
    expect(
      isStageRunValidForHead(
        { status: 'completed', conclusion: 'success', headSha: fullSha },
        otherSha,
      ),
    ).toBe(false);
    expect(
      isStageRunValidForHead(
        { status: 'completed', conclusion: 'success', headSha: fullSha },
        fullSha.slice(0, 7),
      ),
    ).toBe(false);
    expect(
      isStageRunValidForHead(
        { status: 'completed', conclusion: 'success', headSha: fullSha },
        fullSha,
      ),
    ).toBe(true);
    expect(
      isStageRunValidForHead(
        { status: 'in_progress', conclusion: '', headSha: fullSha },
        fullSha,
      ),
    ).toBe(false);
  });

  it('validates strict lowercase Conventional Commit PR titles', () => {
    expect(validateStrictConventionalTitle('feat(ui): align publish button').ok).toBe(true);
    expect(validateStrictConventionalTitle('fix!: handle empty payload').ok).toBe(true);
    expect(validateStrictConventionalTitle('feat: Uppercase start').ok).toBe(false);
    expect(validateStrictConventionalTitle('FEAT: loud type').ok).toBe(false);
    expect(validateStrictConventionalTitle('update docs').ok).toBe(false);
    expect(validateStrictConventionalTitle('').ok).toBe(false);
  });

  it('detects local pre-push hook failures cleanly', () => {
    const blocked = detectPrePushHookFailure(
      'error: failed to push some refs\n[pre-push] Set ALLOW_PUSH=1 to confirm push.\nerror: hook declined to update refs/heads/feat/demo',
    );
    expect(blocked.blocked).toBe(true);
    expect(blocked.message).toContain('pre-push');
    expect(detectPrePushHookFailure('fatal: repository not found').blocked).toBe(false);
  });

  it('groups failing CI checks into real, aggregator, and baseline categories', () => {
    const res = parseGhCiStatus(
      JSON.stringify([
        { name: 'unit-tests', bucket: 'fail', link: 'https://github.com/o/r/runs/1' },
        { name: 'security-baseline', bucket: 'fail', link: 'https://github.com/o/r/runs/2' },
        { name: 'CI Status Gate', bucket: 'fail', link: 'https://github.com/o/r/runs/3' },
        { name: 'lint', bucket: 'pass', link: '' },
        { name: 'e2e', bucket: 'pending', link: '' },
      ]),
    );
    expect(res.ciPassed).toBe(false);
    expect(res.passed).toBe(1);
    expect(res.pending).toBe(1);
    expect(res.failed).toBe(3);
    expect(res.failingChecks.find((c: { name: string }) => c.name === 'unit-tests')?.kind).toBe('real');
    expect(res.failingChecks.find((c: { name: string }) => c.name === 'security-baseline')?.kind).toBe('baseline');
    expect(res.failingChecks.find((c: { name: string }) => c.name === 'CI Status Gate')?.kind).toBe('aggregator');
  });

  it('classifies only fully merged non-protected local branches for safe deletion', () => {
    const res = classifyLocalBranches({
      branches: ['main', 'feat/merged', 'feat/wip', 'chore/current'],
      mergedBranches: ['main', 'feat/merged', 'chore/current'],
      baseBranch: 'main',
      currentBranch: 'chore/current',
    });
    expect(res.toDelete).toEqual(['feat/merged']);
    expect(res.unmerged).toEqual(['feat/wip']);
  });

  it('extracts workflow vars/secrets by name only and ignores GITHUB_TOKEN', () => {
    const yaml = `
      env:
        PROJECT: \${{ vars.GCP_PROJECT_ID }}
        REGION: \${{ vars.GCP_REGION }}
        TOKEN: \${{ secrets.GITHUB_TOKEN }}
        DB: \${{ secrets.DATABASE_URL }}
    `;
    const req = parseWorkflowRequiredEnv(yaml);
    expect(req.requiredVars).toEqual(['GCP_PROJECT_ID', 'GCP_REGION']);
    expect(req.requiredSecrets).toEqual(['DATABASE_URL']);

    const pre = evaluateWorkflowPreflight({
      requiredVars: req.requiredVars,
      requiredSecrets: req.requiredSecrets,
      presentVars: ['GCP_PROJECT_ID'],
      presentSecrets: [],
      repoUrl: 'https://github.com/acme/web-app.git',
    });
    expect(pre.ok).toBe(false);
    expect(pre.missingVars).toEqual(['GCP_REGION']);
    expect(pre.missingSecrets).toEqual(['DATABASE_URL']);
    expect(pre.settingsUrl).toBe('https://github.com/acme/web-app/settings/secrets/actions');
  });

  it('rejects invalid GitHub usernames in logoutGithubAccount and safely deletes only merged branches', () => {
    expect(logoutGithubAccount('--flag').ok).toBe(false);
    expect(logoutGithubAccount('').ok).toBe(false);
    expect(logoutGithubAccount('bad user; rm').ok).toBe(false);

    const ws = makeTempDir('pg-clean-br-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ws, stdio: 'ignore' });
    fs.writeFileSync(path.join(ws, 'a.txt'), '1\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });

    // Create merged branch
    execFileSync('git', ['checkout', '-b', 'feat/merged'], { cwd: ws, stdio: 'ignore' });
    fs.writeFileSync(path.join(ws, 'b.txt'), '2\n', 'utf8');
    execFileSync('git', ['add', 'b.txt'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'merged'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['checkout', 'main'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['merge', '--no-ff', 'feat/merged', '-m', 'merge'], { cwd: ws, stdio: 'ignore' });

    // Create unmerged branch
    execFileSync('git', ['checkout', '-b', 'feat/unmerged'], { cwd: ws, stdio: 'ignore' });
    fs.writeFileSync(path.join(ws, 'c.txt'), '3\n', 'utf8');
    execFileSync('git', ['add', 'c.txt'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'wip'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['checkout', 'main'], { cwd: ws, stdio: 'ignore' });

    const cleaned = cleanMergedLocalBranches(ws, 'main');
    expect(cleaned.ok).toBe(true);
    expect(cleaned.deletedBranches).toEqual(['feat/merged']);
    expect(cleaned.unmergedBranches).toEqual(['feat/unmerged']);
  });
});
