// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectProductionConfirmationFlag,
  detectWorkspaceStack,
} from '../src/server/detector.mjs';
import {
  diagnoseStepFailure,
  formatBoundedFailureLog,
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
  it('resolves stages cleanly across all settings permutations and NEVER includes Production in preReleaseSteps', () => {
    // 1. Nothing configured
    const empty = resolvePublishPipeline({
      stack: { gates: {} },
      git: { isRepo: false },
      openspec: { initialized: false },
      envDoctor: { healthy: true, missingKeys: [] },
      steps: {},
    });
    expect(empty.stage1.visible).toBe(false);
    expect(empty.stage2.configured).toBe(false);
    expect(empty.stage3.visible).toBe(false);
    expect(empty.stage4.visible).toBe(false);
    expect(empty.stage4.autoRunnable).toBe(false);
    expect(empty.preReleaseSteps).toEqual([]);

    // 2. GitHub-only (with dirty files)
    const ghOnly = resolvePublishPipeline({
      stack: { gates: {}, githubAccount: 'alice' },
      git: { isRepo: true, remoteUrl: 'https://github.com/acme/app.git', branch: 'main', dirtyCount: 2 },
      openspec: { initialized: false },
      envDoctor: { healthy: true, missingKeys: [] },
      steps: {},
    });
    expect(ghOnly.stage2.configured).toBe(true);
    expect(ghOnly.stage2.githubAccount).toBe('alice');
    expect(ghOnly.stage3.visible).toBe(false);
    expect(ghOnly.stage4.visible).toBe(false);
    expect(ghOnly.preReleaseSteps).toEqual(['git_sync']);

    // 3. GitHub + Staging
    const ghStage = resolvePublishPipeline({
      stack: {
        gates: { deployStage: 'npm run deploy:stage', stageE2e: 'npm run test:stage' },
        stageUrl: 'https://stage.example.com',
      },
      git: { isRepo: true, remoteUrl: 'https://github.com/acme/app.git', branch: 'feat/x', aheadCount: 1 },
      openspec: { initialized: false },
      envDoctor: { healthy: true, missingKeys: [] },
      steps: {},
    });
    expect(ghStage.stage3.visible).toBe(true);
    expect(ghStage.stage4.visible).toBe(false);
    expect(ghStage.preReleaseLabel).toBe('Ship to Staging');
    expect(ghStage.preReleaseSteps).toEqual(['git_sync', 'deploy_stage', 'stage_e2e']);

    // 4. GitHub + Prod (no staging)
    const ghProd = resolvePublishPipeline({
      stack: {
        gates: { deployProd: 'npm run promote:prod -- --confirm-production' },
        prodUrl: 'https://prod.example.com',
      },
      git: { isRepo: true, remoteUrl: 'https://github.com/acme/app.git', branch: 'main', dirtyCount: 0 },
      openspec: { initialized: false },
      envDoctor: { healthy: true, missingKeys: [] },
      steps: {},
    });
    expect(ghProd.stage3.visible).toBe(false);
    expect(ghProd.stage4.visible).toBe(true);
    expect(ghProd.stage4.autoRunnable).toBe(false);
    expect(ghProd.preReleaseSteps).not.toContain('deploy_prod');

    // 5. Full Preflight + GitHub + Staging (with fast toggle) + Prod + OpenSpec open tasks
    const full = resolvePublishPipeline(
      {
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
        openspec: {
          initialized: true,
          validateCommand: 'openspec validate --all --strict',
          activeChanges: [{ id: 'c1', title: 'C1', tasksDone: 2, tasksTotal: 5 }],
        },
        envDoctor: { healthy: true, missingKeys: [] },
        steps: { stage_e2e: { status: 'passed' } },
      },
      { useFastStageDeploy: true },
    );
    expect(full.stage1.badges.openTasksCount).toBe(3);
    expect(full.stage3.hasFastToggle).toBe(true);
    expect(full.stage3.activeDeployStep).toBe('deploy_stage_fast');
    expect(full.stage4.autoRunnable).toBe(false);
    expect(full.stage4.stageE2ePassed).toBe(true);
    expect(full.stage4.cloudIdentityLabel).toBe('dev@acme.io · acme-prod · us-central1');
    expect(full.preReleaseSteps).toEqual([
      'full_verify',
      'e2e_test',
      'git_sync',
      'deploy_stage_fast',
      'stage_e2e',
    ]);
    expect(full.preReleaseSteps).not.toContain('deploy_prod');
    expect(full.preReleaseSteps).not.toContain('rollback_prod');
  });

  it('diagnoses high-frequency failures agnostically without ever leaking secrets', () => {
    const pw = diagnoseStepFailure(
      "browserType.launch: Executable doesn't exist at /Users/dev/.cache/ms-playwright/chromium",
      { step: 'e2e_test' },
    );
    expect(pw.category).toBe('playwright_browser_missing');
    expect(pw.suggestion).toContain('npx playwright install chromium');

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
});
