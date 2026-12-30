// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateWorkflowDispatchGate,
  isStageRunValidForHead,
  parseGhCiStatus,
  scaffoldGithubMetadataKit,
} from '../src/server/ci-scaffold.mjs';
import {
  createProdConfirmController,
  evaluatePreflightOutcome,
  resolveDeployRows,
  waitForStepStatus,
} from '../src/server/connection-model.mjs';
import { diagnoseStepFailure } from '../src/server/publish-pipeline.mjs';
import { resolveGhAccountEnv, resolveGhBin } from '../src/server/git-ops.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'pg-pr1-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFakeGh(binDir: string, logFile: string, scriptBody: string): string {
  const ghPath = path.join(binDir, process.platform === 'win32' ? 'gh.cmd' : 'gh');
  fs.mkdirSync(binDir, { recursive: true });
  const content = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n', 'utf8');
${scriptBody}
`;
  fs.writeFileSync(ghPath, content, 'utf8');
  if (process.platform !== 'win32') fs.chmodSync(ghPath, 0o755);
  return ghPath;
}

function runMcpCall(
  workspaceDir: string,
  fakeGhPath: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: Record<string, unknown> }> {
  const serverEntry = path.resolve(process.cwd(), 'mcp/server.mjs');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverEntry], {
      cwd: workspaceDir,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        PIPEGRAVITY_GH_BIN: fakeGhPath,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buffer = '';
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`MCP call timed out for ${toolName}`));
    }, 10000);
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (const line of buffer.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed);
          if (msg.id === 2) {
            clearTimeout(timeout);
            child.kill();
            resolve(msg.result || msg.error || {});
            return;
          }
        } catch {
          // ignore partial line
        }
      }
    });
    child.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    const init = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });
    const call = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: toolName, arguments: { workspacePath: workspaceDir, ...args } },
    });
    child.stdin.write(`${init}\n${call}\n`);
  });
}

function readGhLog(logFile: string): string[][] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}

function initNonNodeRepo(ws: string, baseBranch = 'trunk'): string {
  execFileSync('git', ['init', '-b', baseBranch], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ws, stdio: 'ignore' });
  fs.writeFileSync(path.join(ws, 'main.go'), 'package main\nfunc main() {}\n', 'utf8');
  execFileSync('git', ['add', 'main.go'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
}

function setupWorkflowWorkspace(ws: string, baseBranch = 'trunk'): string {
  const sha = initNonNodeRepo(ws, baseBranch);
  const wfDir = path.join(ws, '.github', 'workflows');
  fs.mkdirSync(wfDir, { recursive: true });
  fs.writeFileSync(path.join(wfDir, 'deploy-stage.yml'), 'name: stage\nenv:\n  P: ${{ vars.GCP_PROJECT_ID }}\n', 'utf8');
  fs.writeFileSync(path.join(wfDir, 'deploy-prod.yml'), 'name: prod\nenv:\n  P: ${{ vars.GCP_PROJECT_ID }}\n', 'utf8');
  fs.writeFileSync(
    path.join(ws, '.pipegravity.json'),
    JSON.stringify({
      baseBranch,
      githubAccount: 'alice',
      workflows: {
        stage: { file: 'deploy-stage.yml', ref: baseBranch },
        prod: { file: 'deploy-prod.yml', ref: baseBranch, requireConfirm: true },
      },
    }),
    'utf8',
  );
  return sha;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('PR 1 Safe Core — Part A Regression & Behavioral Suite', () => {
  it('fails closed when every CI check is skipped/neutral or when SHA is empty/prefix', () => {
    expect(
      parseGhCiStatus(
        JSON.stringify([
          { name: 'build', bucket: 'skipping', state: 'SKIPPED' },
          { name: 'lint', bucket: 'neutral', state: 'NEUTRAL' },
        ]),
      ).ciPassed,
    ).toBe(false);

    const fullSha = 'a'.repeat(40);
    expect(isStageRunValidForHead({ status: 'completed', conclusion: 'success', headSha: fullSha }, '')).toBe(false);
    expect(isStageRunValidForHead({ status: 'completed', conclusion: 'success', headSha: fullSha }, fullSha.slice(0, 12))).toBe(false);
    expect(isStageRunValidForHead({ status: 'completed', conclusion: 'success', headSha: fullSha }, fullSha)).toBe(true);
  });

  it('generates labels.yml with a space after color colon', () => {
    const ws = makeTempDir('pg-pr1-labels-');
    scaffoldGithubMetadataKit(ws, { login: 'sample-org' });
    const labelsYml = fs.readFileSync(path.join(ws, '.github', 'labels.yml'), 'utf8');
    expect(labelsYml).not.toContain('color:ededed');
    expect(labelsYml).toContain('color: ededed');
  });

  it('uses real baseBranch in baseline diff diagnosis and drops project-specific check names', () => {
    const diag = diagnoseStepFailure(
      'ERROR: dropped below baseline in coverage check',
      { step: 'full_verify', baseBranch: 'trunk' },
    );
    expect(diag.title).not.toContain('origin/main');
    expect(diag.explanation).not.toContain('origin/main');
    expect(diag.explanation).toContain('trunk');

    const src = fs.readFileSync(path.resolve(process.cwd(), 'src/server/publish-pipeline.mjs'), 'utf8');
    expect(src).not.toContain('check-strict-ts');
    expect(src).not.toContain('audit:arch');
    expect(src).not.toContain('diffAgainstBaseline');
    expect(src).not.toContain('access parity');
  });

  it('throws Reconnect GitHub instead of silently falling back when pinned account token fails', () => {
    const bin = makeTempDir('pg-pr1-pin-');
    const log = path.join(bin, 'gh.log');
    const ghBin = writeFakeGh(bin, log, `process.stderr.write('not logged in\\n'); process.exit(1);`);
    const prevEnv = process.env.NODE_ENV;
    const prevBin = process.env.PIPEGRAVITY_GH_BIN;
    process.env.NODE_ENV = 'test';
    process.env.PIPEGRAVITY_GH_BIN = ghBin;
    try {
      expect(() => resolveGhAccountEnv('pinned-user')).toThrow(/Reconnect GitHub/i);
      const calls = readGhLog(log);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls[0]).toEqual(['auth', 'token', '--user', 'pinned-user']);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevBin === undefined) delete process.env.PIPEGRAVITY_GH_BIN;
      else process.env.PIPEGRAVITY_GH_BIN = prevBin;
    }
  });

  it('MCP end-to-end with fake gh: allows exact-SHA dispatch and blocks every unsafe case with specific reason', async () => {
    const parent = makeTempDir('pg-pr1 spaces ');
    const ws = path.join(parent, 'my go app');
    fs.mkdirSync(ws, { recursive: true });
    const fullSha = setupWorkflowWorkspace(ws, 'trunk');
    const otherSha = 'b'.repeat(40);
    const bin = makeTempDir('pg-pr1-gh-');
    const logFile = path.join(bin, 'gh.log');

    const makeScenario = (cfg: {
      tokenOk?: boolean;
      remoteSha?: string;
      ciSha?: string;
      stageRunSha?: string;
      varsOk?: boolean;
    }) => {
      if (fs.existsSync(logFile)) fs.unlinkSync(logFile);
      return writeFakeGh(
        bin,
        logFile,
        `
        if (args[0] === 'auth' && args[1] === 'token') {
          if (${cfg.tokenOk !== false}) { process.stdout.write('fake-token\\n'); process.exit(0); }
          process.stderr.write('signed out\\n'); process.exit(1);
        }
        if (args[0] === 'api' && args[1].includes('/git/ref/heads/')) {
          process.stdout.write(${JSON.stringify((cfg.remoteSha ?? fullSha) + '\n')});
          process.exit(0);
        }
        if (args[0] === 'api' && args[1].includes('/commits/') && args[1].includes('/pulls')) {
          process.stdout.write(JSON.stringify([{ number: 1, state: 'closed', merged_at: '2026-01-01T00:00:00Z', head: { sha: ${JSON.stringify(cfg.ciSha ?? fullSha)} }, merge_commit_sha: ${JSON.stringify(cfg.remoteSha ?? fullSha)} }]));
          process.exit(0);
        }
        if (args[0] === 'api' && args[1].includes('/git/commits/')) {
          const isMatch = ${(cfg.ciSha ?? fullSha) === (cfg.remoteSha ?? fullSha)};
          const treeSha = args[1].includes(${JSON.stringify(cfg.remoteSha ?? fullSha)}) ? '${'1'.repeat(40)}' : (isMatch ? '${'1'.repeat(40)}' : '${'2'.repeat(40)}');
          process.stdout.write(treeSha + '\\n');
          process.exit(0);
        }
        if (args[0] === 'api' && args[1].includes('/check-runs')) {
          const isMatch = ${(cfg.ciSha ?? fullSha) === (cfg.remoteSha ?? fullSha)};
          process.stdout.write(JSON.stringify(isMatch ? { total_count: 1, check_runs: [{ name: 'test', status: 'completed', conclusion: 'success', html_url: '', check_suite: { id: 1001 } }] } : { total_count: 0, check_runs: [] }));
          process.exit(0);
        }
        if (args[0] === 'api' && args[1].endsWith('/status')) {
          process.stdout.write(JSON.stringify({ state: 'success', statuses: [] }));
          process.exit(0);
        }
        if (args[0] === 'api' && args[1].includes('event=push')) {
          process.stdout.write(JSON.stringify({ workflow_runs: [{ id: 10, check_suite_id: 1001 }] }));
          process.exit(0);
        }
        if (args[0] === 'pr' && args[1] === 'checks') {
          process.stdout.write(JSON.stringify([{ name: 'test', bucket: 'pass', state: 'SUCCESS', link: '' }]));
          process.exit(0);
        }
        if (args[0] === 'pr' && args[1] === 'view') {
          process.stdout.write(JSON.stringify({ url: 'https://github.com/o/r/pull/1', state: 'OPEN', headRefOid: ${JSON.stringify(cfg.ciSha ?? fullSha)} }));
          process.exit(0);
        }
        if (args[0] === 'run' && args[1] === 'list') {
          process.stdout.write(JSON.stringify([{ status: 'completed', conclusion: 'success', headSha: ${JSON.stringify(cfg.stageRunSha ?? fullSha)} }]));
          process.exit(0);
        }
        if (args[0] === 'variable' && args[1] === 'list') {
          if (${cfg.varsOk !== false}) { process.stdout.write(JSON.stringify([{ name: 'GCP_PROJECT_ID' }])); process.exit(0); }
          process.stderr.write('api error\\n'); process.exit(1);
        }
        if (args[0] === 'workflow' && args[1] === 'run') {
          process.stdout.write('dispatched\\n'); process.exit(0);
        }
        process.stdout.write('[]\\n');
        `,
      );
    };

    const assertNoDispatch = () => {
      const calls = readGhLog(logFile);
      expect(calls.some((c) => c[0] === 'workflow' && c[1] === 'run')).toBe(false);
      return calls;
    };

    // 1. Allowed dispatch (exact 40-char SHA, green CI, preflight OK, confirmProd: true, expectedSha)
    let ghBin = makeScenario({});
    const allowed = await runMcpCall(ws, ghBin, 'app_dispatch_workflow', {
      target: 'prod',
      confirmProd: true,
      expectedSha: fullSha,
    });
    expect(allowed.isError).toBe(false);
    const allowedCalls = readGhLog(logFile);
    expect(allowedCalls.some((c) => c[0] === 'workflow' && c[1] === 'run' && c[2] === 'deploy-prod.yml' && c[3] === '--ref' && c[4] === 'trunk')).toBe(true);

    // 1b. Production with changed expectedSha is rejected
    ghBin = makeScenario({});
    const changedSha = await runMcpCall(ws, ghBin, 'app_dispatch_workflow', {
      target: 'prod',
      confirmProd: true,
      expectedSha: otherSha,
    });
    expect(changedSha.isError).toBe(true);
    expect(changedSha.content?.[0]?.text || '').toMatch(/changed|expectedSha/i);
    assertNoDispatch();

    // 2. PR commit SHA != remote base commit SHA
    ghBin = makeScenario({ remoteSha: fullSha, ciSha: otherSha });
    const shaMismatch = await runMcpCall(ws, ghBin, 'app_dispatch_workflow', { target: 'stage' });
    expect(shaMismatch.isError).toBe(true);
    expect(shaMismatch.content?.[0]?.text || '').toMatch(/CI has not run|does not match/i);
    assertNoDispatch();

    // 3. Caller ref override rejected (runtime guard + specific reason)
    ghBin = makeScenario({});
    const refOverride = await runMcpCall(ws, ghBin, 'app_dispatch_workflow', { target: 'stage', ref: 'evil-branch' } as Record<string, unknown>);
    expect(refOverride.isError).toBe(true);
    expect(refOverride.content?.[0]?.text || '').toMatch(/ref override is not allowed/i);
    assertNoDispatch();

    // 4. Production on an unstaged SHA
    ghBin = makeScenario({ stageRunSha: otherSha });
    const unstaged = await runMcpCall(ws, ghBin, 'app_dispatch_workflow', {
      target: 'prod',
      confirmProd: true,
      expectedSha: fullSha,
    });
    expect(unstaged.isError).toBe(true);
    expect(unstaged.content?.[0]?.text || '').toMatch(/Staging run/i);
    assertNoDispatch();

    // 5. Missing confirmProd
    ghBin = makeScenario({});
    const noConfirm = await runMcpCall(ws, ghBin, 'app_dispatch_workflow', { target: 'prod', expectedSha: fullSha });
    expect(noConfirm.isError).toBe(true);
    expect(noConfirm.content?.[0]?.text || '').toMatch(/confirmProd/i);
    assertNoDispatch();

    // 6. Signed-out pinned account while another is active
    ghBin = makeScenario({ tokenOk: false });
    const signedOut = await runMcpCall(ws, ghBin, 'app_dispatch_workflow', { target: 'stage' });
    expect(signedOut.isError).toBe(true);
    expect(signedOut.content?.[0]?.text || '').toMatch(/Reconnect GitHub/i);
    assertNoDispatch();
  });

  it('resolveGhBin throws in test mode when PIPEGRAVITY_GH_BIN is missing', () => {
    const prevEnv = process.env.NODE_ENV;
    const prevBin = process.env.PIPEGRAVITY_GH_BIN;
    process.env.NODE_ENV = 'test';
    delete process.env.PIPEGRAVITY_GH_BIN;
    try {
      expect(() => resolveGhBin()).toThrow(/PIPEGRAVITY_GH_BIN/i);
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevBin === undefined) delete process.env.PIPEGRAVITY_GH_BIN;
      else process.env.PIPEGRAVITY_GH_BIN = prevBin;
    }
  });

  it('createProdConfirmController requires 2 clicks, dispatches once on double click, and blocks changed SHA', () => {
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    const ctrl = createProdConfirmController();
    // First click only opens pending confirmation — never dispatches
    ctrl.request({ workflowFile: 'deploy-prod.yml', ref: 'trunk', remoteSha: shaA });
    expect(ctrl.getPending()?.remoteSha).toBe(shaA);

    // Changed SHA blocks and clears pending confirmation
    const mismatch = ctrl.confirm(shaB);
    expect(mismatch.allowed).toBe(false);
    expect(mismatch.reason).toMatch(/changed/i);
    expect(ctrl.getPending()).toBeNull();

    // Valid confirm dispatches once; second click (double-click) is rejected
    ctrl.request({ workflowFile: 'deploy-prod.yml', ref: 'trunk', remoteSha: shaA, workspace: '/repo/a' });
    // Switching workspace from A to B blocks and clears pending confirmation
    const switched = ctrl.confirm(shaA, '/repo/b');
    expect(switched.allowed).toBe(false);
    expect(switched.reason).toMatch(/workspace changed/i);
    expect(ctrl.getPending()).toBeNull();

    ctrl.request({ workflowFile: 'deploy-prod.yml', ref: 'trunk', remoteSha: shaA, workspace: '/repo/a' });
    const first = ctrl.confirm(shaA, '/repo/a');
    expect(first.allowed).toBe(true);
    expect(first.expectedSha).toBe(shaA);
    const second = ctrl.confirm(shaA, '/repo/a');
    expect(second.allowed).toBe(false);
  });

  it('app_get_ci_status resolves distinct stage and prod refs independently', async () => {
    const ws = makeTempDir('pg-pr1-refs-');
    const stageSha = 'a'.repeat(40);
    const prodSha = 'b'.repeat(40);
    initNonNodeRepo(ws, 'main');
    const wfDir = path.join(ws, '.github', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    fs.writeFileSync(path.join(wfDir, 'deploy-stage.yml'), 'name: stage\n', 'utf8');
    fs.writeFileSync(path.join(wfDir, 'deploy-prod.yml'), 'name: prod\n', 'utf8');
    fs.writeFileSync(
      path.join(ws, '.pipegravity.json'),
      JSON.stringify({
        baseBranch: 'main',
        githubAccount: 'alice',
        workflows: {
          stage: { file: 'deploy-stage.yml', ref: 'staging' },
          prod: { file: 'deploy-prod.yml', ref: 'release', requireConfirm: true },
        },
      }),
      'utf8',
    );
    const bin = makeTempDir('pg-pr1-refs-gh-');
    const log = path.join(bin, 'gh.log');
    const ghBin = writeFakeGh(
      bin,
      log,
      `
      if (args[0] === 'auth' && args[1] === 'token') { process.stdout.write('tok\\n'); process.exit(0); }
      if (args[0] === 'api' && args[1].includes('/heads/staging')) { process.stdout.write(${JSON.stringify(stageSha + '\n')}); process.exit(0); }
      if (args[0] === 'api' && args[1].includes('/heads/release')) { process.stdout.write(${JSON.stringify(prodSha + '\n')}); process.exit(0); }
      if (args[0] === 'api' && args[1].includes('/commits/${stageSha}/check-runs')) { process.stdout.write(JSON.stringify({ total_count: 1, check_runs: [{ name: 'test', status: 'completed', conclusion: 'success', html_url: '', check_suite: { id: 1001 } }] })); process.exit(0); }
      if (args[0] === 'api' && args[1].includes('/commits/${prodSha}/check-runs')) { process.stdout.write(JSON.stringify({ total_count: 0, check_runs: [] })); process.exit(0); }
      if (args[0] === 'api' && args[1].endsWith('/status')) { process.stdout.write(JSON.stringify({ state: 'success', statuses: [] })); process.exit(0); }
      if (args[0] === 'api' && args[1].includes('event=push')) { process.stdout.write(JSON.stringify({ workflow_runs: [{ id: 10, check_suite_id: 1001 }] })); process.exit(0); }
      if (args[0] === 'pr' && args[1] === 'checks') { process.stdout.write(JSON.stringify([{ name: 'test', bucket: 'pass', state: 'SUCCESS', link: '' }])); process.exit(0); }
      if (args[0] === 'pr' && args[1] === 'view') { process.stdout.write(JSON.stringify({ url: 'https://github.com/o/r/pull/1', state: 'OPEN', headRefOid: ${JSON.stringify(stageSha)} })); process.exit(0); }
      if (args[0] === 'run' && args[1] === 'list') { process.stdout.write(JSON.stringify([{ status: 'completed', conclusion: 'success', headSha: ${JSON.stringify(stageSha)} }])); process.exit(0); }
      process.stdout.write('[]\\n');
      `,
    );
    const res = await runMcpCall(ws, ghBin, 'app_get_ci_status', {});
    const sc = res.structuredContent as {
      gates?: { stage?: { allowed: boolean }; prod?: { allowed: boolean; reason: string } };
      stageRemoteSha?: string;
      prodRemoteSha?: string;
    };
    expect(sc.stageRemoteSha).toBe(stageSha);
    expect(sc.prodRemoteSha).toBe(prodSha);
    expect(sc.gates?.stage?.allowed).toBe(true);
    expect(sc.gates?.prod?.allowed).toBe(false);
    expect(sc.gates?.prod?.reason).toMatch(/CI has not run|does not match/i);
  });

  it('behavioral helpers: waitForStepStatus, evaluatePreflightOutcome, and resolveDeployRows', async () => {
    // waitForStepStatus waits past 'running' until final status
    let ticks = 0;
    const final = await waitForStepStatus({
      step: 'fast_check',
      intervalMs: 1,
      timeoutMs: 1000,
      sleep: async () => {},
      poll: async () => {
        ticks += 1;
        if (ticks < 3) return { currentRun: { step: 'fast_check', status: 'running' }, steps: { fast_check: { status: 'running' } } };
        return { currentRun: { step: 'fast_check', status: 'passed' }, steps: { fast_check: { status: 'passed' } } };
      },
    });
    expect(final).toBe('passed');
    expect(ticks).toBe(3);

    // evaluatePreflightOutcome fails closed on any error or missing payload
    expect(evaluatePreflightOutcome({ isError: true, structuredContent: { ok: true } }).ok).toBe(false);
    expect(evaluatePreflightOutcome({ isError: false, structuredContent: null }).ok).toBe(false);
    expect(evaluatePreflightOutcome({ isError: false, structuredContent: { ok: true } }).ok).toBe(true);

    // resolveDeployRows: one row per target, supports local-only + deployStageFast + production lock
    const localOnly = resolveDeployRows({
      gates: { fullVerify: 'make test', deployStageFast: 'make stage-fast', deployProd: 'make prod', rollbackProd: 'make rollback' },
      steps: { full_verify: { status: 'idle' } },
    });
    expect(localOnly.stageRow?.mode).toBe('local');
    expect(localOnly.stageRow?.step).toBe('deploy_stage_fast');
    expect(localOnly.prodRow?.mode).toBe('local');
    expect(localOnly.prodRow?.allowed).toBe(false);
    expect(localOnly.prodRow?.reason).toMatch(/Verify & Build/i);
    expect(localOnly.rollbackRow?.mode).toBe('local');

    // Workflow row replaces local row (never duplicates)
    const wfMode = resolveDeployRows({
      stageWf: 'deploy-stage.yml',
      gates: { deployStage: 'make stage' },
      gateResult: { stage: { allowed: false, reason: 'Blocked: CI pending.' } },
    });
    expect(wfMode.stageRow?.mode).toBe('workflow');
    expect(wfMode.stageRow?.allowed).toBe(false);
    expect(wfMode.stageRow?.reason).toBe('Blocked: CI pending.');

    // Direct gate check on prefix SHA fails closed
    expect(
      evaluateWorkflowDispatchGate({
        target: 'stage',
        headSha: 'abc1234',
        ciSha: 'abc1234',
        ci: { ok: true, ciPassed: true, passed: 1, failed: 0, pending: 0, total: 1 },
      }).allowed,
    ).toBe(false);
  });
});
