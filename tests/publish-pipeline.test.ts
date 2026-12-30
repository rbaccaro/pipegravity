// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendScriptFlag,
  detectProductionConfirmationFlag,
  detectSkipVerifySupport,
  detectWorkspaceStack,
} from '../src/server/detector.mjs';
import { isTransientGcloudError } from '../src/server/cloud-integrations.mjs';
import {
  buildFixAllFailurePrompt,
  canSafeAutoFix,
  detectFailingScript,
  diagnoseStepFailure,
  extractFailureHighlight,
  formatBoundedFailureLog,
  isRemoteBackendMismatch,
  resolveDefaultStageExpanded,
  resolvePublishPipeline,
  sanitizeCommandOrLog,
} from '../src/server/publish-pipeline.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'pg-pub-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Part 1: Agnostic Production Confirmation-Flag Detection (detector.mjs)', () => {
  it('detects --confirm-production, --confirm-prod, --confirm-deploy, and --allow-production across npm, pnpm, yarn, and bun', () => {
    const cases: Array<{
      pm: 'npm' | 'pnpm' | 'yarn' | 'bun';
      lockFile: string;
      scriptCmd: string;
      scriptFile: string;
      scriptBody: string;
      expectedProd: string;
      expectedRollback: string;
    }> = [
      {
        pm: 'npm',
        lockFile: 'package-lock.json',
        scriptCmd: 'node scripts/promote.mjs',
        scriptFile: 'scripts/promote.mjs',
        scriptBody: "if (!process.argv.includes('--confirm-production')) process.exit(1);",
        expectedProd: 'npm run promote:prod -- --confirm-production',
        expectedRollback: 'npm run rollback:prod -- --confirm-production',
      },
      {
        pm: 'pnpm',
        lockFile: 'pnpm-lock.yaml',
        scriptCmd: 'tsx scripts/deploy.ts',
        scriptFile: 'scripts/deploy.ts',
        scriptBody: 'const ok = process.argv.includes("--confirm-prod");',
        expectedProd: 'pnpm run promote:prod --confirm-prod',
        expectedRollback: 'pnpm run rollback:prod --confirm-prod',
      },
      {
        pm: 'yarn',
        lockFile: 'yarn.lock',
        scriptCmd: 'bash scripts/deploy.sh',
        scriptFile: 'scripts/deploy.sh',
        scriptBody: '#!/usr/bin/env bash\n[[ "$*" == *"--confirm-deploy"* ]] || exit 1\n',
        expectedProd: 'yarn run promote:prod --confirm-deploy',
        expectedRollback: 'yarn run rollback:prod --confirm-deploy',
      },
      {
        pm: 'bun',
        lockFile: 'bun.lock',
        scriptCmd: './scripts/release.sh',
        scriptFile: 'scripts/release.sh',
        scriptBody: '#!/bin/sh\necho "Requires --allow-production"\n',
        expectedProd: 'bun run promote:prod --allow-production',
        expectedRollback: 'bun run rollback:prod --allow-production',
      },
    ];

    for (const tc of cases) {
      const ws = makeTempDir(`pg-flag-${tc.pm}-`);
      writeFile(ws, tc.lockFile, '');
      writeFile(ws, tc.scriptFile, tc.scriptBody);
      writeFile(
        ws,
        'package.json',
        JSON.stringify({
          name: `demo-${tc.pm}`,
          scripts: {
            'promote:prod': tc.scriptCmd,
            'rollback:prod': tc.scriptCmd,
          },
        }),
      );

      const stack = detectWorkspaceStack(ws);
      expect(stack.gates.deployProd).toBe(tc.expectedProd);
      expect(stack.gates.rollbackProd).toBe(tc.expectedRollback);
    }
  });

  it('never duplicates an existing flag, ignores non-local/flagless scripts, blocks path traversal & symlink escapes, and respects .pipegravity.json overrides', () => {
    const ws = makeTempDir('pg-flag-guard-');
    const outside = makeTempDir('pg-flag-outside-');
    writeFile(outside, 'evil.sh', 'echo "--confirm-production"\n');
    writeFile(ws, 'scripts/already.mjs', "process.argv.includes('--confirm-production')");
    writeFile(ws, 'scripts/plain.mjs', 'console.log("deploying without flag");');
    fs.symlinkSync(path.join(outside, 'evil.sh'), path.join(ws, 'scripts/symlink-escape.sh'));

    // 1. Already includes flag -> no duplicate
    expect(
      detectProductionConfirmationFlag(ws, 'node scripts/already.mjs --confirm-production'),
    ).toBe('');

    // 2. Script without confirmation flag -> unchanged
    expect(detectProductionConfirmationFlag(ws, 'node scripts/plain.mjs')).toBe('');

    // 3. Non-local command -> unchanged
    expect(detectProductionConfirmationFlag(ws, 'npx firebase-tools deploy --only hosting')).toBe('');

    // 4. Path traversal (`..`) and symlink escape -> safely ignored
    expect(detectProductionConfirmationFlag(ws, 'bash ../evil.sh')).toBe('');
    expect(detectProductionConfirmationFlag(ws, 'bash scripts/symlink-escape.sh')).toBe('');

    // 5. Missing file -> gracefully ignored
    expect(detectProductionConfirmationFlag(ws, 'node scripts/does-not-exist.mjs')).toBe('');

    // 6. Manual override in `.pipegravity.json` takes full precedence
    writeFile(
      ws,
      'package.json',
      JSON.stringify({
        name: 'override-demo',
        scripts: { 'deploy:prod': 'node scripts/already.mjs' },
      }),
    );
    writeFile(
      ws,
      '.pipegravity.json',
      JSON.stringify({
        gates: { deployProd: 'npm run custom:prod -- --my-own-flag' },
      }),
    );
    const stack = detectWorkspaceStack(ws);
    expect(stack.gates.deployProd).toBe('npm run custom:prod -- --my-own-flag');
  });
});

describe('Part 1.2: PIPEGRAVITY_CONFIRMED_PROD=1 Env Injection (server.mjs)', () => {
  const SERVER_ENTRY = path.resolve(process.cwd(), 'mcp', 'server.mjs');

  function startStdioClient(extraEnv: Record<string, string>) {
    const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [SERVER_ENTRY], {
      env: { ...process.env, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let nextId = 1;
    let buf = '';
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          try {
            const msg = JSON.parse(line);
            if (typeof msg.id === 'number' && pending.has(msg.id)) {
              const p = pending.get(msg.id)!;
              pending.delete(msg.id);
              p.resolve(msg.result);
            }
          } catch {
            // ignore
          }
        }
        nl = buf.indexOf('\n');
      }
    });

    const request = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    const close = async () => {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 80));
    };

    return { request, close };
  }

  it('injects PIPEGRAVITY_CONFIRMED_PROD=1 strictly on prodProtected gates after confirmProd: true and never on non-prod gates', async () => {
    const ws = makeTempDir('pg-env-prod-');
    const stateDir = makeTempDir('pg-env-state-');
    writeFile(ws, 'index.html', '<h1>Env Test</h1>');
    writeFile(
      ws,
      '.pipegravity.json',
      JSON.stringify({
        gates: {
          fastCheck:
            'node -e "console.log(\'FAST_CONFIRMED=\' + (process.env.PIPEGRAVITY_CONFIRMED_PROD || \'unset\'))"',
          deployProd:
            'node -e "console.log(\'PROD_CONFIRMED=\' + (process.env.PIPEGRAVITY_CONFIRMED_PROD || \'unset\'))"',
          rollbackProd:
            'node -e "console.log(\'ROLLBACK_CONFIRMED=\' + (process.env.PIPEGRAVITY_CONFIRMED_PROD || \'unset\'))"',
        },
      }),
    );

    const client = startStdioClient({ PLUGIN_DATA: stateDir });
    try {
      await client.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'vitest', version: '1.0' },
      });

      const pollUntilDone = async (expectedStep: string) => {
        for (let i = 0; i < 40; i += 1) {
          const st = await client.request('tools/call', {
            name: 'app_get_status',
            arguments: { workspacePath: ws, passive: true },
          });
          const run = st?.structuredContent?.currentRun;
          if (run && run.step === expectedStep && run.status !== 'running') {
            return run;
          }
          await new Promise((r) => setTimeout(r, 80));
        }
        throw new Error(`Step ${expectedStep} did not finish`);
      };

      // 1. Non-production gate -> PIPEGRAVITY_CONFIRMED_PROD must be unset
      await client.request('tools/call', {
        name: 'app_run_step',
        arguments: { workspacePath: ws, step: 'fast_check', confirmProd: true },
      });
      const fastRun = await pollUntilDone('fast_check');
      expect(fastRun.logTail).toContain('FAST_CONFIRMED=unset');

      // 2. Unconfirmed deploy_prod -> blocked before execution
      const blocked = await client.request('tools/call', {
        name: 'app_run_step',
        arguments: { workspacePath: ws, step: 'deploy_prod', confirmProd: false },
      });
      expect(blocked.isError).toBe(true);

      // 3. Confirmed deploy_prod -> PIPEGRAVITY_CONFIRMED_PROD=1
      await client.request('tools/call', {
        name: 'app_run_step',
        arguments: { workspacePath: ws, step: 'deploy_prod', confirmProd: true },
      });
      const prodRun = await pollUntilDone('deploy_prod');
      expect(prodRun.logTail).toContain('PROD_CONFIRMED=1');

      // 4. Confirmed rollback_prod -> PIPEGRAVITY_CONFIRMED_PROD=1
      await client.request('tools/call', {
        name: 'app_run_step',
        arguments: { workspacePath: ws, step: 'rollback_prod', confirmProd: true },
      });
      const rbRun = await pollUntilDone('rollback_prod');
      expect(rbRun.logTail).toContain('ROLLBACK_CONFIRMED=1');
    } finally {
      await client.close();
    }
  });
});

describe('Part 2: Dynamic 4-Stage Publish Pipeline Resolver & Failure Diagnostics', () => {
  it('resolves stages in 1:Preflight -> 2:Staging -> 3:Production -> 4:GitHub order, omits git_sync from default preReleaseSteps, and NEVER includes Production', () => {
    // 1. Nothing configured
    const empty = resolvePublishPipeline({
      stack: { gates: {} },
      git: { isRepo: false },
      envDoctor: { healthy: true, missingKeys: [] },
      steps: {},
    });
    expect(empty.stages.map((s) => `${s.number}:${s.id}`)).toEqual([
      '1:preflight',
      '2:staging',
      '3:production',
      '4:github',
    ]);
    expect(empty.preflight.visible).toBe(false);
    expect(empty.preflight.required).toBe(true);
    expect(empty.staging.visible).toBe(false);
    expect(empty.staging.required).toBe(false);
    expect(empty.staging.requirementLabel).toBe('Optional');
    expect(empty.production.visible).toBe(false);
    expect(empty.production.required).toBe(false);
    expect(empty.production.autoRunnable).toBe(false);
    expect(empty.github.visible).toBe(false);
    expect(empty.github.configured).toBe(false);
    expect(empty.github.required).toBe(false);
    expect(empty.preReleaseSteps).toEqual([]);

    // Local git repo without a configured remote must keep Stage 4 hidden
    const localOnlyGit = resolvePublishPipeline({
      stack: { gates: {} },
      git: { isRepo: true, remoteUrl: '', branch: 'main', dirtyCount: 1 },
      envDoctor: { healthy: true, missingKeys: [] },
      steps: {},
    });
    expect(localOnlyGit.github.visible).toBe(false);
    expect(localOnlyGit.github.configured).toBe(false);

    // 2. GitHub-only (with dirty files) — git_sync is NOT auto-queued by default
    const ghOnly = resolvePublishPipeline({
      stack: { gates: {}, githubAccount: 'alice' },
      git: { isRepo: true, remoteUrl: 'https://github.com/acme/app.git', branch: 'main', dirtyCount: 2 },
      envDoctor: { healthy: true, missingKeys: [] },
      steps: {},
    });
    expect(ghOnly.github.number).toBe(4);
    expect(ghOnly.github.visible).toBe(true);
    expect(ghOnly.github.configured).toBe(true);
    expect(ghOnly.github.githubAccount).toBe('alice');
    expect(ghOnly.github.required).toBe(false);
    expect(ghOnly.staging.visible).toBe(false);
    expect(ghOnly.production.visible).toBe(false);
    expect(ghOnly.preReleaseSteps).toEqual([]);
    expect(ghOnly.preReleaseSteps).not.toContain('git_sync');

    // 3. GitHub + Staging — Staging is Required before Prod, git_sync NOT auto-queued before Staging
    const ghStage = resolvePublishPipeline({
      stack: {
        gates: { deployStage: 'npm run deploy:stage', stageE2e: 'npm run test:stage' },
        stageUrl: 'https://stage.example.com',
      },
      git: { isRepo: true, remoteUrl: 'https://github.com/acme/app.git', branch: 'feat/x', aheadCount: 1 },
      envDoctor: { healthy: true, missingKeys: [] },
      steps: {},
    });
    expect(ghStage.staging.number).toBe(2);
    expect(ghStage.staging.visible).toBe(true);
    expect(ghStage.staging.required).toBe(true);
    expect(ghStage.staging.requirementLabel).toBe('Required before Prod');
    expect(ghStage.production.visible).toBe(false);
    expect(ghStage.preReleaseLabel).toBe('Ship to Staging');
    expect(ghStage.preReleaseSteps).toEqual(['deploy_stage', 'stage_e2e']);
    expect(ghStage.preReleaseSteps).not.toContain('git_sync');

    // 4. GitHub + Prod (no staging) — Production flags dirtyOrUnpushed safety warning
    const ghProd = resolvePublishPipeline({
      stack: {
        gates: { deployProd: 'npm run promote:prod -- --confirm-production' },
        prodUrl: 'https://prod.example.com',
      },
      git: { isRepo: true, remoteUrl: 'https://github.com/acme/app.git', branch: 'main', dirtyCount: 1 },
      envDoctor: { healthy: true, missingKeys: [] },
      steps: {},
    });
    expect(ghProd.staging.visible).toBe(false);
    expect(ghProd.staging.required).toBe(false);
    expect(ghProd.production.number).toBe(3);
    expect(ghProd.production.visible).toBe(true);
    expect(ghProd.production.required).toBe(false);
    expect(ghProd.production.dirtyOrUnpushed).toBe(true);
    expect(ghProd.production.autoRunnable).toBe(false);
    expect(ghProd.preReleaseSteps).not.toContain('deploy_prod');

    // 5. Full Preflight + Staging (with fast toggle) + Prod + GitHub
    const fullSnapshot = {
      stack: {
        gates: {
          fullVerify: 'npm run verify',
          e2eTest: 'npm run test:e2e',
          deployStage: 'npm run deploy:stage',
          deployStageFast: 'npm run deploy:stage:fast',
          stageE2e: 'npm run test:stage',
          deployProd: 'npm run promote:prod -- --confirm-production',
          rollbackProd: 'npm run rollback:prod -- --confirm-production',
        },
        stageUrl: 'https://stage.example.com',
        prodUrl: 'https://prod.example.com',
        cloud: { gcpAccount: 'dev@acme.io', gcpProjectId: 'acme-prod', gcpRegion: 'us-central1' },
      },
      git: { isRepo: true, remoteUrl: 'https://github.com/acme/app.git', branch: 'main', dirtyCount: 1 },
      envDoctor: { healthy: true, missingKeys: [] },
      steps: { stage_e2e: { status: 'passed' } },
    };
    const full = resolvePublishPipeline(fullSnapshot, { useFastStageDeploy: true });
    expect(full.preflight.configured).toBe(true);
    expect(full.staging.hasFastToggle).toBe(true);
    expect(full.staging.activeDeployStep).toBe('deploy_stage_fast');
    expect(full.production.autoRunnable).toBe(false);
    expect(full.production.stageE2ePassed).toBe(true);
    expect(full.production.cloudIdentityLabel).toBe('dev@acme.io · acme-prod · us-central1');
    expect(full.preReleaseSteps).toEqual([
      'full_verify',
      'e2e_test',
      'deploy_stage_fast',
      'stage_e2e',
    ]);
    expect(full.preReleaseSteps).not.toContain('git_sync');
    expect(full.preReleaseSteps).not.toContain('deploy_prod');
    expect(full.preReleaseSteps).not.toContain('rollback_prod');

    // Explicit opt-in includeGitSync appends git_sync AFTER Staging verification
    const fullOptIn = resolvePublishPipeline(fullSnapshot, {
      useFastStageDeploy: true,
      includeGitSync: true,
    });
    expect(fullOptIn.preReleaseSteps).toEqual([
      'full_verify',
      'e2e_test',
      'deploy_stage_fast',
      'stage_e2e',
      'git_sync',
    ]);

    // 6. Default collapsed/expanded behavior: all stages start closed by default
    const expInitial = resolveDefaultStageExpanded(full);
    expect(expInitial).toEqual({
      preflight: false,
      staging: false,
      production: false,
      github: false,
    });

    // Even when a stage has failed or is running, stages stay closed by default
    // (live/failed output is surfaced in the single bottom log console)
    const afterPreflight = resolvePublishPipeline({
      ...fullSnapshot,
      steps: {
        full_verify: { status: 'passed' },
        e2e_test: { status: 'passed' },
        git_sync: { status: 'failed' },
      },
    });
    expect(resolveDefaultStageExpanded(afterPreflight)).toEqual({
      preflight: false,
      staging: false,
      production: false,
      github: false,
    });

    // 7. Status-label edge cases:
    // - GitHub must NOT report 'passed' when stale git_sync passed earlier but repo is now dirty or behind base
    const staleGithub = resolvePublishPipeline({
      ...fullSnapshot,
      git: {
        isRepo: true,
        remoteUrl: 'https://github.com/acme/app.git',
        branch: 'feat/x',
        dirtyCount: 0,
        aheadCount: 0,
        behindCount: 0,
        baseBehindCount: 2,
      },
      steps: { git_sync: { status: 'passed' } },
    });
    expect(staleGithub.github.status).toBe('optional');

    const dirtyGithub = resolvePublishPipeline({
      ...fullSnapshot,
      git: {
        isRepo: true,
        remoteUrl: 'https://github.com/acme/app.git',
        branch: 'feat/x',
        dirtyCount: 2,
      },
      steps: { git_sync: { status: 'passed' } },
    });
    expect(dirtyGithub.github.status).toBe('optional');

    // - Cancelled steps report 'cancelled' (rendered as Stopped), idle never reports 'failed' or 'running'
    const cancelledSnap = resolvePublishPipeline({
      ...fullSnapshot,
      steps: {
        full_verify: { status: 'cancelled' },
        deploy_stage: { status: 'idle' },
        deploy_prod: { status: 'cancelled' },
        git_sync: { status: 'cancelled' },
      },
    });
    expect(cancelledSnap.preflight.status).toBe('cancelled');
    expect(cancelledSnap.staging.status).toBe('pending');
    expect(cancelledSnap.production.status).toBe('cancelled');
    expect(cancelledSnap.github.status).toBe('cancelled');
  });

  it('diagnoses high-frequency failures agnostically without ever leaking secrets', () => {
    const pw = diagnoseStepFailure(
      "browserType.launch: Executable doesn't exist at /Users/dev/.cache/ms-playwright/chromium",
      { step: 'e2e_test' },
    );
    expect(pw.category).toBe('playwright_browser_missing');
    expect(pw.suggestion).toContain('Fix in Chat');
    expect(pw.suggestion).not.toContain('npx playwright install');

    const auth = diagnoseStepFailure(
      'ERROR: (gcloud.run.deploy) Reauthentication required. Token has been expired or revoked.',
      { step: 'deploy_stage' },
    );
    expect(auth.category).toBe('auth_error');

    const gitErr = diagnoseStepFailure(
      'CONFLICT (content): Merge conflict in src/app.ts\nAutomatic merge failed; fix conflicts and then commit',
      { step: 'git_sync' },
    );
    expect(gitErr.category).toBe('git_state');

    const portErr = diagnoseStepFailure('Error: listen EADDRINUSE: address already in use :::3000');
    expect(portErr.category).toBe('port_in_use');

    const secretToken = 'ghp_' + '1234567890abcdefghijklmnopqrstuvwxyzABCD';
    const generic = diagnoseStepFailure(
      `Command failed with token ${secretToken} and postgres://admin:SecretPass1@db.host/app`,
      { step: 'deploy_prod' },
    );
    expect(generic.category).toBe('command_failed');
    expect(JSON.stringify(generic)).not.toContain(secretToken);
    expect(JSON.stringify(generic)).not.toContain('SecretPass1');

    const scrubbed = sanitizeCommandOrLog(`curl -H "Authorization: Bearer ${secretToken}" postgres://u:p@h/d`);
    expect(scrubbed).not.toContain(secretToken);
    expect(scrubbed).toContain('postgres://[REDACTED]@h/d');

    // Does NOT false-positive on lowercase "unauthenticated" inside Playwright/Vitest test titles
    const pwTestTitleFailure = diagnoseStepFailure(
      'FAIL tests/e2e/auth.spec.ts\n[Desktop Chrome] › auth.spec.ts:12:5 › redirects unauthenticated users to login\nAssertionError: expected 200 to be 302',
      { step: 'e2e_test' },
    );
    expect(pwTestTitleFailure.category).toBe('check_failed');
    expect(pwTestTitleFailure.category).not.toBe('auth_error');

    // Preserves head (~2,200 chars) + tail (~3,800 chars) when logTail exceeds 6,000 chars
    const headMarker = 'ROOT_CAUSE_FIRST_ERROR: Executable missing';
    const tailMarker = 'FINAL_SUMMARY: 18 failed';
    const hugeLog = `${headMarker}\n${'x'.repeat(8000)}\n${tailMarker}`;
    const bounded = formatBoundedFailureLog(hugeLog);
    expect(bounded).toContain(headMarker);
    expect(bounded).toContain('... [middle output omitted] ...');
    expect(bounded).toContain(tailMarker);
    expect(bounded.length).toBeLessThan(6100);
  });

  it('extracts concise failure highlights for Playwright assertions, HTTP mismatches, webServer timeouts, and redacts secrets', () => {
    // 1. Playwright two-line Expected / Received HTTP status mismatch
    const pwHttpLog = [
      '$ npx playwright test',
      '[target] PLAYWRIGHT_BASE_URL=http://localhost:4173',
      'Running 4 tests using 2 workers',
      '  1) [chromium] › tests/e2e/api.spec.ts:14:5 › returns 200 on health endpoint',
      '    Error: expect(received).toBe(expected)',
      '    Expected: 200',
      '    Received: 403',
      '    1 failed',
    ].join('\n');
    const pwDiag = diagnoseStepFailure(pwHttpLog, {
      step: 'e2e_test',
      targetUrl: 'http://localhost:4173',
    });
    expect(pwDiag.category).toBe('e2e_failed');
    expect(pwDiag.explanation).toContain('http://localhost:4173');
    expect(pwDiag.highlight).toContain('1) [chromium] › tests/e2e/api.spec.ts:14:5');
    expect(pwDiag.highlight).toContain('Expected: 200 · Received: 403');

    // 2. Inline Expected 200, received 403
    const inlineHighlight = extractFailureHighlight(
      '✘ 1 [chromium] › home.spec.ts:5:1 › loads dashboard\nError: Expected 200, received 403',
    );
    expect(inlineHighlight).toContain('home.spec.ts:5:1');
    expect(inlineHighlight).toContain('Expected 200, received 403');

    // 3. Timed out waiting for webServer
    const timeoutDiag = diagnoseStepFailure(
      'Error: Timed out waiting 60000ms from config.webServer.\nCommand failed with exit code 1',
      { step: 'e2e_test', targetUrl: 'http://localhost:5173' },
    );
    expect(timeoutDiag.category).toBe('server_unreachable');
    expect(timeoutDiag.explanation).toContain('http://localhost:5173');
    expect(timeoutDiag.highlight).toContain('Timed out waiting 60000ms from config.webServer.');

    // 4. Secret redaction inside extracted highlight
    const fakeKey = 'sk-proj-' + '1234567890abcdefghijklmnopqrstuvwxyz';
    const safeHighlight = extractFailureHighlight(`Error: API call failed with ${fakeKey}`);
    expect(safeHighlight).not.toContain(fakeKey);
    expect(safeHighlight).toContain('[REDACTED_SECRET]');
  });

  it('captures redacted command, targetUrl/targetPort, and non-empty failure log on a simulated failing e2e_test run', async () => {
    const ws = makeTempDir('pg-e2e-fail-');
    const stateDir = makeTempDir('pg-e2e-state-');
    writeFile(ws, 'index.html', '<h1>E2E Fail Test</h1>');
    writeFile(
      ws,
      'scripts/fake-e2e.mjs',
      [
        "console.log('Running 2 tests using 1 worker');",
        "console.error('  1) [chromium] › smoke.spec.ts:8:3 › serves homepage with HTTP 200');",
        "console.error('    Expected: 200');",
        "console.error('    Received: 403');",
        "console.error('    Target seen: ' + (process.env.PLAYWRIGHT_BASE_URL || 'unset'));",
        'process.exit(1);',
      ].join('\n'),
    );
    writeFile(
      ws,
      '.pipegravity.json',
      JSON.stringify({
        devPort: 4321,
        gates: {
          e2eTest: 'node scripts/fake-e2e.mjs',
        },
      }),
    );

    const proc: ChildProcessWithoutNullStreams = spawn(
      process.execPath,
      [path.resolve('mcp/server.mjs')],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PLUGIN_DATA: stateDir },
      },
    );
    let nextId = 1;
    let buf = '';
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    proc.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      for (;;) {
        const idx = buf.indexOf('\n');
        if (idx === -1) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (typeof msg.id === 'number' && pending.has(msg.id)) {
            const p = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else p.resolve(msg.result);
          }
        } catch {
          // ignore non-json noise
        }
      }
    });
    const request = (method: string, params?: Record<string, unknown>) =>
      new Promise<any>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} })}\n`);
      });

    try {
      await request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'vitest', version: '1.0' },
      });

      await request('tools/call', {
        name: 'app_run_step',
        arguments: { workspacePath: ws, step: 'e2e_test' },
      });

      let failedRun: any = null;
      for (let i = 0; i < 40; i += 1) {
        const st = await request('tools/call', {
          name: 'app_get_status',
          arguments: { workspacePath: ws, passive: true },
        });
        const run = st?.structuredContent?.currentRun;
        if (run && run.step === 'e2e_test' && run.status !== 'running') {
          failedRun = run;
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }

      expect(failedRun).toBeTruthy();
      expect(failedRun.status).toBe('failed');
      expect(failedRun.exitCode).toBe(1);
      expect(failedRun.command).toBe('node scripts/fake-e2e.mjs');
      expect(failedRun.targetUrl).toBe('http://localhost:4321');
      expect(failedRun.targetPort).toBe(4321);
      expect(failedRun.logTail).toContain('[target] PLAYWRIGHT_BASE_URL=http://localhost:4321');
      expect(failedRun.logTail).toContain('Target seen: http://localhost:4321');
      expect(failedRun.logTail).toContain('Expected: 200');
      expect(failedRun.logTail).toContain('Received: 403');

      const diag = diagnoseStepFailure(failedRun.logTail, {
        step: failedRun.step,
        command: failedRun.command,
        targetUrl: failedRun.targetUrl,
      });
      expect(diag.category).toBe('e2e_failed');
      expect(diag.highlight).toContain('1) [chromium] › smoke.spec.ts:8:3');
      expect(diag.highlight).toContain('Expected: 200 · Received: 403');
    } finally {
      proc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 80));
    }
  });

  it('classifies transient cutover/network flakes distinctly from assertion failures and detects transient gcloud errors + .gcloudignore', () => {
    const cutover = diagnoseStepFailure(
      '[CUTOVER_TIMEOUT] Readiness check timed out for https://stage.example.com after 30.1s (HTTP 503)',
      { step: 'stage_e2e', targetUrl: 'https://stage.example.com' },
    );
    expect(cutover.category).toBe('transient_network');
    expect(cutover.suggestion).toContain('Re-run');

    const badGateway = diagnoseStepFailure('Error: page.goto failed with HTTP 502 Bad Gateway', {
      step: 'stage_e2e',
      targetUrl: 'https://stage.example.com',
    });
    expect(badGateway.category).toBe('transient_network');

    const resetErr = diagnoseStepFailure('fetch failed: read ECONNRESET');
    expect(resetErr.category).toBe('transient_network');

    // gcloud transient retry classifier
    expect(isTransientGcloudError('ERROR: (gcloud) UNAVAILABLE: DNS lookup failed (EAI_AGAIN)')).toBe(true);
    expect(isTransientGcloudError('socket hang up')).toBe(true);
    expect(isTransientGcloudError('PERMISSION_DENIED: caller does not have permission')).toBe(false);
    expect(isTransientGcloudError('Reauthentication failed. Invalid grant.')).toBe(false);

    // hasGcloudIgnore detection
    const withoutIgnore = makeTempDir('pg-no-gi-');
    writeFile(withoutIgnore, 'index.html', '<h1>Hi</h1>');
    expect(detectWorkspaceStack(withoutIgnore).hasGcloudIgnore).toBe(false);
    writeFile(withoutIgnore, '.gcloudignore', '.git/\ntest-results/\n');
    expect(detectWorkspaceStack(withoutIgnore).hasGcloudIgnore).toBe(true);
  });

  it('detects --skip-verify support, filters noisy warnings from highlights, detects format-only failures, and checks Prettier formatOnSave', () => {
    const ws = makeTempDir('pg-opt-');
    writeFile(ws, 'scripts/deploy-stage.mjs', "const skip = process.argv.includes('--skip-verify');");
    writeFile(ws, 'scripts/no-skip.mjs', 'console.log("deploying");');

    expect(detectSkipVerifySupport(ws, 'node scripts/deploy-stage.mjs')).toBe(true);
    expect(detectSkipVerifySupport(ws, 'node scripts/deploy-stage.mjs --skip-verify')).toBe(false);
    expect(detectSkipVerifySupport(ws, 'node scripts/no-skip.mjs')).toBe(false);
    expect(detectSkipVerifySupport(ws, 'node ../../outside.mjs')).toBe(false);

    expect(appendScriptFlag('npm', 'npm run deploy:stage', '--skip-verify')).toBe(
      'npm run deploy:stage -- --skip-verify',
    );
    expect(appendScriptFlag('pnpm', 'pnpm run deploy:stage', '--skip-verify')).toBe(
      'pnpm run deploy:stage --skip-verify',
    );
    expect(appendScriptFlag('yarn', 'yarn deploy:stage', '--skip-verify')).toBe(
      'yarn deploy:stage --skip-verify',
    );
    expect(appendScriptFlag('bun', 'bun run deploy:stage', '--skip-verify')).toBe(
      'bun run deploy:stage --skip-verify',
    );
    expect(appendScriptFlag('npm', 'npm run deploy:stage -- --skip-verify', '--skip-verify')).toBe(
      'npm run deploy:stage -- --skip-verify',
    );

    // Strips noisy harmless warnings so the actual FAIL assertion surfaces first
    const noisyLog = [
      "The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.",
      'Warning: An update to App inside a test was not wrapped in act(...).',
      'FAIL tests/checkout.test.ts',
      'AssertionError: expected 500 to be 200',
    ].join('\n');
    const cleaned = extractFailureHighlight(noisyLog);
    expect(cleaned).not.toContain('NO_COLOR');
    expect(cleaned).not.toContain('not wrapped in act');
    expect(cleaned.startsWith('FAIL tests/checkout.test.ts')).toBe(true);

    // Prettier format-only failure vs real test failure
    const fmtOnly = diagnoseStepFailure(
      '[warn] Code style issues found in the above file. Run Prettier with --write to fix.',
    );
    expect(fmtOnly.category).toBe('format_failed');

    const fmtPlusTest = diagnoseStepFailure(
      'Code style issues found. Run Prettier with --write.\nFAIL tests/app.test.ts\nAssertionError: boom',
    );
    expect(fmtPlusTest.category).not.toBe('format_failed');

    // Prettier & VS Code formatOnSave detection
    writeFile(
      ws,
      'package.json',
      JSON.stringify({
        name: 'fmt-app',
        scripts: { format: 'prettier --write .', 'format:check': 'prettier --check .' },
        devDependencies: { prettier: '^3.0.0' },
      }),
    );
    const stBefore = detectWorkspaceStack(ws);
    expect(stBefore.prettier?.hasPrettier).toBe(true);
    expect(stBefore.prettier?.formatScript).toBe('npm run format');
    expect(stBefore.prettier?.hasFormatOnSave).toBe(false);

    writeFile(ws, '.vscode/settings.json', JSON.stringify({ 'editor.formatOnSave': true }));
    expect(detectWorkspaceStack(ws).prettier?.hasFormatOnSave).toBe(true);
  });

  it('propagates stale status across Quality, Staging, and Production and tracks lastFinishedAt per stage', () => {
    const t1 = '2026-12-23T10:00:00.000Z';
    const t2 = '2026-12-23T11:30:00.000Z';
    const snap = resolvePublishPipeline({
      stack: {
        gates: {
          fullVerify: 'npm run verify',
          e2eTest: 'npm run test:e2e',
          deployStage: 'npm run deploy:stage',
          stageE2e: 'npm run test:stage',
          deployProd: 'npm run promote:prod -- --confirm-production',
        },
        stageUrl: 'https://stage.example.com',
        prodUrl: 'https://prod.example.com',
      },
      git: { isRepo: true, remoteUrl: 'https://github.com/acme/app.git', branch: 'main' },
      steps: {
        full_verify: { status: 'stale', finishedAt: t1 },
        e2e_test: { status: 'passed', finishedAt: t2 },
        deploy_stage: { status: 'stale', finishedAt: t1 },
        stage_e2e: { status: 'passed', finishedAt: t2 },
        deploy_prod: { status: 'stale', finishedAt: t1 },
        git_sync: { status: 'passed', finishedAt: t2 },
      },
    });
    expect(snap.preflight.status).toBe('stale');
    expect(snap.preflight.lastFinishedAt).toBe(t2);
    expect(snap.staging.status).toBe('stale');
    expect(snap.staging.lastFinishedAt).toBe(t2);
    expect(snap.production.status).toBe('stale');
    expect(snap.production.lastFinishedAt).toBe(t1);
    expect(snap.github.lastFinishedAt).toBe(t2);
  });

  it('marks passed Quality/Stage/Prod steps stale immediately after a local file edit in a real Git workspace', async () => {
    const ws = makeTempDir('pg-stale-e2e-');
    const stateDir = makeTempDir('pg-stale-state-');
    writeFile(ws, 'index.html', '<h1>v1</h1>');
    writeFile(
      ws,
      '.pipegravity.json',
      JSON.stringify({ gates: { fullVerify: 'node -e "console.log(\'ok\')"' } }),
    );
    const { execFileSync } = await import('node:child_process');
    execFileSync('git', ['init'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['add', '-A'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });

    const proc: ChildProcessWithoutNullStreams = spawn(
      process.execPath,
      [path.resolve('mcp/server.mjs')],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PLUGIN_DATA: stateDir },
      },
    );
    let nextId = 1;
    let buf = '';
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    proc.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      for (;;) {
        const idx = buf.indexOf('\n');
        if (idx === -1) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (typeof msg.id === 'number' && pending.has(msg.id)) {
            const p = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else p.resolve(msg.result);
          }
        } catch {
          // ignore
        }
      }
    });
    const request = (method: string, params?: Record<string, unknown>) =>
      new Promise<any>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} })}\n`);
      });

    try {
      await request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'vitest', version: '1.0' },
      });

      await request('tools/call', {
        name: 'app_run_step',
        arguments: { workspacePath: ws, step: 'full_verify' },
      });

      let passedStatus = '';
      for (let i = 0; i < 40; i += 1) {
        const st = await request('tools/call', {
          name: 'app_get_status',
          arguments: { workspacePath: ws, passive: true },
        });
        const rec = st?.structuredContent?.steps?.full_verify;
        if (rec && rec.status === 'passed') {
          passedStatus = rec.status;
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      expect(passedStatus).toBe('passed');

      // Writing ephemeral test/report artifacts MUST NOT mark full_verify stale
      writeFile(ws, 'test-results/.last-run.json', '{"status":"failed"}');
      writeFile(ws, 'playwright-report/index.html', '<h1>report</h1>');
      writeFile(ws, '.vitest/cache.json', '{}');
      writeFile(ws, 'tmp/scratch.txt', 'temp');
      await new Promise((r) => setTimeout(r, 2150));

      const afterEphemeral = await request('tools/call', {
        name: 'app_get_status',
        arguments: { workspacePath: ws, passive: true },
      });
      expect(afterEphemeral?.structuredContent?.steps?.full_verify?.status).toBe('passed');

      // Edit a tracked file locally and wait >2.1s for stamp cache TTL
      writeFile(ws, 'index.html', '<h1>v2 - edited locally</h1>');
      await new Promise((r) => setTimeout(r, 2150));

      const afterEdit = await request('tools/call', {
        name: 'app_get_status',
        arguments: { workspacePath: ws, passive: true },
      });
      expect(afterEdit?.structuredContent?.steps?.full_verify?.status).toBe('stale');
    } finally {
      proc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 80));
    }
  });
});

describe('Remote backend / API mismatch detection for E2E deadlock recovery', () => {
  it('flags suggestDeployStageFirst only on e2e_test failures caused by remote API/backend mismatches', () => {
    expect(isRemoteBackendMismatch('POST /api/v2/items failed with 404 Not Found')).toBe(true);
    expect(isRemoteBackendMismatch('Expected status 200, received 404')).toBe(true);
    expect(isRemoteBackendMismatch('GraphQL error: unknown field "newStatus"')).toBe(true);
    expect(isRemoteBackendMismatch('CORS policy blocked request')).toBe(true);
    expect(isRemoteBackendMismatch('Expected button to be visible')).toBe(false);

    const apiMismatch = diagnoseStepFailure(
      '1) [chromium] › app.spec.ts:12 › loads feed\nError: expect(received).toBe(expected)\nPOST /api/feed returned 404 Not Found\nExpected: 200\nReceived: 404',
      { step: 'e2e_test', targetUrl: 'http://localhost:3000' },
    );
    expect(apiMismatch.category).toBe('e2e_failed');
    expect(apiMismatch.suggestDeployStageFirst).toBe(true);
    expect(apiMismatch.suggestion).toContain('Deploy Fix to Preview');

    const uiOnly = diagnoseStepFailure(
      '1) [chromium] › app.spec.ts:20 › renders hero\nError: expect(locator).toBeVisible()\nExpected: visible\nReceived: hidden',
      { step: 'e2e_test', targetUrl: 'http://localhost:3000' },
    );
    expect(uiOnly.category).toBe('e2e_failed');
    expect(uiOnly.suggestDeployStageFirst).toBeUndefined();

    const nonE2eStep = diagnoseStepFailure('GET /api/health returned 404 Not Found', {
      step: 'full_verify',
    });
    expect(nonE2eStep.suggestDeployStageFirst).toBeUndefined();
  });

  it('never blames Prettier when another script fails, extracts exact check error lines, and detects verify:changed', () => {
    const verifyLog = [
      '> demo@1.0.0 verify',
      '> npm run format:check && npm run check-strict-ts && npm run audit:arch',
      'All matched files use Prettier code style!',
      '> demo@1.0.0 check-strict-ts',
      '[check-strict-ts] FAIL: 2 strict TypeScript errors in src/app.ts',
      'src/app.ts(14,5): error TS2322: Type string is not assignable to type number.',
      '✗ 1 check failed (exit 1)',
    ].join('\n');

    expect(detectFailingScript(verifyLog)).toBe('check-strict-ts');
    const diag = diagnoseStepFailure(verifyLog, { step: 'full_verify' });
    expect(diag.category).toBe('check_failed');
    expect(diag.title).toBe('Check Failed: check-strict-ts');
    expect(diag.highlight).toContain('[check-strict-ts] FAIL');
    expect(diag.highlight).toContain('error TS2322');

    // Genuine Prettier failure IS labeled format_failed
    const realPrettier = diagnoseStepFailure(
      '[warn] src/ui/app.ts\n[warn] Code style issues found in the above file. Run Prettier with --write to fix.',
      { step: 'full_verify' },
    );
    expect(realPrettier.category).toBe('format_failed');

    // Auto-detects npm run verify:changed for fastCheck when present
    const ws = makeTempDir('pg-verify-changed-');
    writeFile(ws, 'package-lock.json', '');
    writeFile(
      ws,
      'package.json',
      JSON.stringify({
        name: 'demo-changed',
        scripts: {
          'verify:changed': 'node scripts/verify-changed.mjs',
          verify: 'npm run verify:changed && npm test',
        },
      }),
    );
    const stack = detectWorkspaceStack(ws);
    expect(stack.gates.fastCheck).toBe('npm run verify:changed');

    // Baseline / origin/main ratchet diff hint
    const baselineLog = [
      '> demo@1.0.0 audit:arch',
      '[audit:arch] Baseline regression vs origin/main: 2 new boundary violations',
    ].join('\n');
    const baselineDiag = diagnoseStepFailure(baselineLog, { step: 'full_verify' });
    expect(baselineDiag.category).toBe('check_failed');
    expect(baselineDiag.title).toContain('Baseline Diff');
    expect(baselineDiag.explanation).toContain('base branch');
    expect(baselineDiag.explanation).toContain('rather than a syntax or formatting bug');
  });

  it('ignores [PASS]/✓/: PASS lines, isolates last command segment, and handles (a) db:test, (b) baseline loosening, (c) prettier', () => {
    // (a) Passing [PASS] / ✓ / : PASS lines followed by a db:test failure
    const dbFailLog = [
      '> demo@1.0.0 check-baseline',
      '[PASS] baseline vs origin/main: no regression',
      '✓ i18n check: PASS',
      'lint: PASS',
      '> demo@1.0.0 db:test',
      'Connection refused to test database on port 5432',
    ].join('\n');
    expect(detectFailingScript(dbFailLog)).toBe('db:test');
    const dbDiag = diagnoseStepFailure(dbFailLog, { step: 'full_verify' });
    expect(dbDiag.category).toBe('check_failed');
    expect(dbDiag.title).toBe('Check Failed: db:test');
    expect(dbDiag.highlight).toContain('Connection refused');
    expect(dbDiag.highlight).not.toContain('[PASS]');

    // (b) Real check-strict-ts baseline loosening failure
    const loosenedLog = [
      '> demo@1.0.0 check-strict-ts',
      '[check-strict-ts] FAIL: baseline was loosened vs origin/main (42 -> 45)',
    ].join('\n');
    const loosenedDiag = diagnoseStepFailure(loosenedLog, { step: 'full_verify' });
    expect(loosenedDiag.category).toBe('check_failed');
    expect(loosenedDiag.title).toBe('Baseline Diff: check-strict-ts');
    expect(loosenedDiag.explanation).toContain('base branch');

    // (c) Real prettier --check failure
    const prettierLog = [
      '> demo@1.0.0 format:check',
      '$ prettier --check .',
      '[warn] src/index.ts',
      '[warn] Code style issues found in the above file. Run Prettier with --write to fix.',
    ].join('\n');
    const prettierDiag = diagnoseStepFailure(prettierLog, { step: 'full_verify' });
    expect(prettierDiag.category).toBe('format_failed');
    expect(prettierDiag.title).toBe('Code Formatting Issues (Prettier)');
  });

  it('strips 57P01 DB teardown noise, classifies trailing test failures accurately, and never returns : PASS titles', () => {
    // 1. Passing static/baseline check followed by failing test at end of chained run
    const chainedLog = [
      '> app@1.0.0 verify',
      '[PASS] baseline check vs origin/main: OK — 0 diffs',
      '12 tests passed (42ms)',
      '> app@1.0.0 db:test',
      'FAIL tests/integration/orders.test.ts > creates order',
      'AssertionError: expected 201 to equal 200',
      'error: terminating connection due to administrator command (57P01)',
    ].join('\n');
    const chainedDiag = diagnoseStepFailure(chainedLog, { step: 'full_verify' });
    expect(chainedDiag.title).not.toContain('Baseline Diff');
    expect(chainedDiag.title).not.toMatch(/:\s*PASS\b/i);
    expect(chainedDiag.title).toBe('Check Failed: db:test');
    expect(chainedDiag.highlight).toContain('FAIL tests/integration/orders.test.ts');
    expect(chainedDiag.highlight).not.toContain('57P01');
    expect(chainedDiag.highlight).not.toContain('terminating connection');
    expect(chainedDiag.highlight).not.toContain('[PASS]');

    // 2. Genuine baseline regression failure
    const realBaseline = [
      '> app@1.0.0 audit:parity',
      'Access parity diffs found vs origin/main: 1 endpoint dropped below baseline',
    ].join('\n');
    const realBaselineDiag = diagnoseStepFailure(realBaseline, { step: 'full_verify' });
    expect(realBaselineDiag.title).toBe('Baseline Diff: audit:parity');
    expect(realBaselineDiag.highlight).toContain('dropped below baseline');

    // 3. Never return a ": PASS" label even if a script outputs PASS text
    const weirdPassLog = [
      '> app@1.0.0 PASS',
      'ERROR: unexpected exit code 1',
    ].join('\n');
    const weirdDiag = diagnoseStepFailure(weirdPassLog, { step: 'full_verify' });
    expect(weirdDiag.title).not.toMatch(/:\s*PASS\b/i);
  });

  it('guards safe auto-fix strictly and builds grouped Fix All prompts with owner-approval safety boundary', () => {
    // Safe formatting-only -> allowed
    const fmtLog = '[warn] src/ui/app.ts\nCode style issues found. Run Prettier with --write.';
    const fmtDiag = diagnoseStepFailure(fmtLog, { step: 'full_verify' });
    expect(canSafeAutoFix(fmtDiag, fmtLog)).toMatchObject({ safe: true, kind: 'format' });

    // Baseline/approval/RLS failure -> NEVER safe auto-fix
    const baselineLog = '[check-strict-ts] FAIL: baseline was loosened vs origin/main';
    const baselineDiag = diagnoseStepFailure(baselineLog, { step: 'full_verify' });
    expect(canSafeAutoFix(baselineDiag, baselineLog).safe).toBe(false);

    // Fix All prompt groups distinct failures, strips [PASS]/57P01 noise, and includes owner-approval note
    const mixedLog = [
      '[PASS] i18n check: OK',
      '[warn] src/app.ts',
      'src/app.ts(10,2): error TS2322: Type string is not assignable to number.',
      'FAIL tests/auth.test.ts > verifies session',
      'AssertionError: expected 401 to equal 200',
      'error: terminating connection due to administrator command (57P01)',
      '[security] baseline was loosened vs origin/main (4 -> 5)',
    ].join('\n');
    const prompt = buildFixAllFailurePrompt({
      workspace: '/tmp/demo',
      step: 'full_verify',
      label: 'Verify & Build',
      exitCode: 1,
      command: 'npm run verify',
      rawLog: mixedLog,
    });
    expect(prompt).toContain('Formatting:');
    expect(prompt).toContain('Lint / Types:');
    expect(prompt).toContain('Tests:');
    expect(prompt).toContain('Security / Approval Gates:');
    expect(prompt).toContain('STOP and ask for explicit owner approval');
    expect(prompt).not.toContain('57P01');
    expect(prompt).not.toContain('[PASS]');
  });
});
