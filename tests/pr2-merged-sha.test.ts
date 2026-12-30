// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateCommitChecksProof,
  isHarmlessResizeObserverError,
  isSafeToDeleteSquashMergedBranch,
  parseCombinedCommitStatus,
  parseCommitCheckRuns,
  parseMergedPrInfo,
  verifySameContentProof,
} from '../src/server/ci-scaffold.mjs';
import { cleanSquashMergedBranches, listWorktreeBranches } from '../src/server/git-ops.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'pg-pr2-'): string {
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

function readGhLog(logFile: string): string[][] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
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

function initRepo(ws: string, baseBranch = 'trunk'): string {
  execFileSync('git', ['init', '-b', baseBranch], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ws, stdio: 'ignore' });
  fs.writeFileSync(path.join(ws, 'main.go'), 'package main\nfunc main() {}\n', 'utf8');
  execFileSync('git', ['add', 'main.go'], { cwd: ws, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
}

function setupWorkflows(ws: string, baseBranch = 'trunk', prodRef = baseBranch) {
  const wfDir = path.join(ws, '.github', 'workflows');
  fs.mkdirSync(wfDir, { recursive: true });
  fs.writeFileSync(path.join(wfDir, 'deploy-stage.yml'), 'name: stage\n', 'utf8');
  fs.writeFileSync(path.join(wfDir, 'deploy-prod.yml'), 'name: prod\n', 'utf8');
  fs.writeFileSync(
    path.join(ws, '.pipegravity.json'),
    JSON.stringify({
      baseBranch,
      githubAccount: 'alice',
      workflows: {
        stage: { file: 'deploy-stage.yml', ref: baseBranch },
        prod: { file: 'deploy-prod.yml', ref: prodRef, requireConfirm: true },
      },
    }),
    'utf8',
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('PR 2 — Complete Proof 1/2, Safe Merge, Cleanup & Diagnostics Suite', () => {
  it('D: isHarmlessResizeObserverError matches only the two benign ResizeObserver messages', () => {
    expect(isHarmlessResizeObserverError('ResizeObserver loop completed with undelivered notifications.')).toBe(true);
    expect(isHarmlessResizeObserverError('ResizeObserver loop limit exceeded')).toBe(true);
    expect(isHarmlessResizeObserverError('TypeError: Cannot read properties of undefined')).toBe(false);
    expect(isHarmlessResizeObserverError('ResizeObserver is not defined')).toBe(false);
  });

  it('A: parseMergedPrInfo, parseCommitCheckRuns, parseCombinedCommitStatus fail closed', () => {
    const mergeSha = 'c'.repeat(40);
    const headSha = 'd'.repeat(40);
    const info = parseMergedPrInfo(
      JSON.stringify({
        state: 'MERGED',
        url: 'https://github.com/o/r/pull/42',
        headRefOid: headSha,
        mergeCommit: { oid: mergeSha },
      }),
    );
    expect(info.merged).toBe(true);
    expect(info.mergeCommitSha).toBe(mergeSha);
    expect(parseMergedPrInfo('not-json').merged).toBe(false);

    expect(parseCommitCheckRuns(JSON.stringify({ check_runs: [] })).ciPassed).toBe(false);
    expect(parseCombinedCommitStatus(JSON.stringify({ state: 'failure', total_count: 1, statuses: [{ context: 'ext', state: 'failure' }] })).ok).toBe(false);
    expect(parseCombinedCommitStatus(JSON.stringify({ state: 'pending', total_count: 1, statuses: [{ context: 'ext', state: 'pending' }] })).ok).toBe(false);
    expect(parseCombinedCommitStatus(JSON.stringify({ state: 'success', total_count: 1, statuses: [{ context: 'ext', state: 'success' }] })).ok).toBe(true);
    // GitHub returns state: "pending" with statuses: [] when NO commit statuses exist at all
    expect(parseCombinedCommitStatus(JSON.stringify({ state: 'pending', total_count: 0, statuses: [] })).ok).toBe(true);
    expect(parseCombinedCommitStatus('not-json').ok).toBe(false);
  });

  it('A: verifySameContentProof & evaluateCommitChecksProof enforce exact tree/check invariants', () => {
    const treeA = '1'.repeat(40);
    const treeB = '2'.repeat(40);
    expect(
      verifySameContentProof({
        merged: true,
        prChecksPassed: true,
        prHeadTreeSha: treeA,
        mergeCommitTreeSha: treeA,
      }).allowed,
    ).toBe(true);
    expect(
      verifySameContentProof({
        merged: true,
        prChecksPassed: true,
        prHeadTreeSha: treeA,
        mergeCommitTreeSha: treeB,
      }).allowed,
    ).toBe(false);

    // Incomplete check-runs list blocks
    const incomplete = evaluateCommitChecksProof({
      checkRuns: [{ name: 'ci', status: 'completed', conclusion: 'success', checkSuiteId: 1001 }],
      totalCheckCount: 2,
      combinedStatus: { ok: true, state: 'success', failed: 0, pending: 0 },
      ignoredCheckSuiteIds: [],
      hasMergedPr: false,
      prPassedCheckNames: [],
      pushCheckSuiteIds: [1001],
      baseBranch: 'trunk',
    });
    expect(incomplete.allowed).toBe(false);
    expect(incomplete.reason).toMatch(/incomplete/i);

    // Unrelated green workflow (not event=push) blocks when no merged PR
    const nonPush = evaluateCommitChecksProof({
      checkRuns: [{ name: 'docs', status: 'completed', conclusion: 'success', checkSuiteId: 9991 }],
      totalCheckCount: 1,
      combinedStatus: { ok: true, state: 'success', failed: 0, pending: 0 },
      ignoredCheckSuiteIds: [],
      hasMergedPr: false,
      prPassedCheckNames: [],
      pushCheckSuiteIds: [],
      baseBranch: 'trunk',
    });
    expect(nonPush.allowed).toBe(false);

    // Different content + CI never ran gives exact required message
    const noCi = evaluateCommitChecksProof({
      checkRuns: [],
      totalCheckCount: 0,
      combinedStatus: { ok: true, state: '', failed: 0, pending: 0 },
      ignoredCheckSuiteIds: [],
      hasMergedPr: true,
      prPassedCheckNames: ['ci'],
      pushCheckSuiteIds: [],
      baseBranch: 'trunk',
    });
    expect(noCi.allowed).toBe(false);
    expect(noCi.reason).toBe('CI has not run on this commit. Update the branch before merging, or run CI on trunk.');
  });

  it('C: isSafeToDeleteSquashMergedBranch enforces exact SHA, base branch, and worktree protection', () => {
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    expect(
      isSafeToDeleteSquashMergedBranch({
        prState: 'MERGED',
        prBase: 'trunk',
        expectedBase: 'trunk',
        prHeadSha: shaA,
        localBranchSha: shaA,
      }),
    ).toBe(true);
    // Different PR base -> KEEP
    expect(
      isSafeToDeleteSquashMergedBranch({
        prState: 'MERGED',
        prBase: 'other',
        expectedBase: 'trunk',
        prHeadSha: shaA,
        localBranchSha: shaA,
      }),
    ).toBe(false);
    // Newer local commit -> KEEP
    expect(
      isSafeToDeleteSquashMergedBranch({
        prState: 'MERGED',
        prBase: 'trunk',
        expectedBase: 'trunk',
        prHeadSha: shaA,
        localBranchSha: shaB,
      }),
    ).toBe(false);
    // Active worktree -> KEEP
    expect(
      isSafeToDeleteSquashMergedBranch({
        prState: 'MERGED',
        prBase: 'trunk',
        expectedBase: 'trunk',
        prHeadSha: shaA,
        localBranchSha: shaA,
        isWorktreeBranch: true,
      }),
    ).toBe(false);
  });

  it('C (test 11): cleanSquashMergedBranches uses ONE gh pr list call and protects newer, wrong-base, and worktree branches', () => {
    const ws = makeTempDir('pg-pr2-cleanup-');
    const wtDir = makeTempDir('pg-pr2-wt-');
    initRepo(ws, 'trunk');

    // 1. Safe squash-merged branch -> DELETED
    execFileSync('git', ['checkout', '-b', 'feat/clean'], { cwd: ws, stdio: 'ignore' });
    fs.writeFileSync(path.join(ws, 'c1.txt'), '1\n', 'utf8');
    execFileSync('git', ['add', 'c1.txt'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'clean'], { cwd: ws, stdio: 'ignore' });
    const cleanSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();

    // 2. Newer commit -> KEPT
    execFileSync('git', ['checkout', 'trunk'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['checkout', '-b', 'feat/newer'], { cwd: ws, stdio: 'ignore' });
    fs.writeFileSync(path.join(ws, 'n1.txt'), '1\n', 'utf8');
    execFileSync('git', ['add', 'n1.txt'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'n1'], { cwd: ws, stdio: 'ignore' });
    const oldSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(ws, 'n2.txt'), '2\n', 'utf8');
    execFileSync('git', ['add', 'n2.txt'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'n2'], { cwd: ws, stdio: 'ignore' });

    // 3. Different PR base -> KEPT
    execFileSync('git', ['checkout', 'trunk'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['checkout', '-b', 'feat/wrong-base'], { cwd: ws, stdio: 'ignore' });
    fs.writeFileSync(path.join(ws, 'w1.txt'), '1\n', 'utf8');
    execFileSync('git', ['add', 'w1.txt'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'wb'], { cwd: ws, stdio: 'ignore' });
    const wrongBaseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();

    // 4. Checked out in a linked worktree -> KEPT
    execFileSync('git', ['checkout', 'trunk'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['checkout', '-b', 'feat/worktree'], { cwd: ws, stdio: 'ignore' });
    fs.writeFileSync(path.join(ws, 'wt.txt'), '1\n', 'utf8');
    execFileSync('git', ['add', 'wt.txt'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'wt'], { cwd: ws, stdio: 'ignore' });
    const wtSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
    execFileSync('git', ['checkout', 'trunk'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['worktree', 'add', wtDir, 'feat/worktree'], { cwd: ws, stdio: 'ignore' });

    expect(listWorktreeBranches(ws)).toContain('feat/worktree');

    const bin = makeTempDir('pg-pr2-clean-gh-');
    const log = path.join(bin, 'gh.log');
    const ghBin = writeFakeGh(
      bin,
      log,
      `
      if (args[0] === 'pr' && args[1] === 'list') {
        process.stdout.write(JSON.stringify([
          { state: 'MERGED', headRefName: 'feat/clean', baseRefName: 'trunk', headRefOid: ${JSON.stringify(cleanSha)} },
          { state: 'MERGED', headRefName: 'feat/newer', baseRefName: 'trunk', headRefOid: ${JSON.stringify(oldSha)} },
          { state: 'MERGED', headRefName: 'feat/wrong-base', baseRefName: 'develop', headRefOid: ${JSON.stringify(wrongBaseSha)} },
          { state: 'MERGED', headRefName: 'feat/worktree', baseRefName: 'trunk', headRefOid: ${JSON.stringify(wtSha)} },
        ]));
        process.exit(0);
      }
      process.stdout.write('[]');
      `,
    );

    const res = cleanSquashMergedBranches(ws, { baseBranch: 'trunk', ghBin });
    const prListCalls = readGhLog(log).filter((c) => c[0] === 'pr' && c[1] === 'list');
    expect(prListCalls.length).toBe(1);
    expect(res.deletedBranches).toEqual(['feat/clean']);
    expect(res.unmergedBranches).toContain('feat/newer');
    expect(res.unmergedBranches).toContain('feat/wrong-base');
    expect(res.unmergedBranches).toContain('feat/worktree');

    execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: ws, stdio: 'ignore' });
  });

  it('E (tests 1-10): MCP end-to-end with fake gh covers Proof 1/2, retries, pagination, statuses, separate refs, and safe merge', async () => {
    const ws = makeTempDir('pg-pr2-e2e-');
    initRepo(ws, 'trunk');
    setupWorkflows(ws, 'trunk', 'release');
    const squashSha = 'a'.repeat(40);
    const prHeadSha = 'b'.repeat(40);
    const prodSha = 'c'.repeat(40);
    const treeA = '1'.repeat(40);
    const treeB = '2'.repeat(40);

    const bin = makeTempDir('pg-pr2-e2e-gh-');
    const log = path.join(bin, 'gh.log');

    const runScenario = async (
      name: string,
      opts: {
        trunkSha?: string;
        releaseSha?: string;
        mergeTree?: string;
        headTree?: string;
        hasMergedPr?: boolean;
        checkRuns?: Array<Record<string, unknown>>;
        totalCount?: number;
        combinedState?: string;
        combinedStatuses?: Array<{ context: string; state: string }>;
        prCombinedState?: string;
        prCombinedStatuses?: Array<{ context: string; state: string }>;
        prCheckRuns?: Array<Record<string, unknown>>;
        pushWorkflowRuns?: Array<{ id: number; check_suite_id: number }>;
        stageRunSha?: string;
        stageConclusion?: string;
        openPr?: { draft: boolean; headRefOid: string; checkBucket: string } | null;
      },
      tool: string,
      args: Record<string, unknown>,
    ) => {
      if (fs.existsSync(log)) fs.unlinkSync(log);
      // Real GitHub REST API shape: check_suite.id (NOT workflow_run_id)
      const runs = opts.checkRuns ?? [
        { name: 'CI', status: 'completed', conclusion: 'success', html_url: 'https://x/1', check_suite: { id: 1001 } },
      ];
      const total = opts.totalCount ?? runs.length;
      const mergedStatuses = opts.combinedStatuses ?? [];
      const mergedState = opts.combinedState ?? (mergedStatuses.length ? 'success' : 'pending');
      const prStatuses = opts.prCombinedStatuses ?? [];
      const prState = opts.prCombinedState ?? (prStatuses.length ? 'success' : 'pending');
      const prRuns = opts.prCheckRuns ?? [
        { name: 'CI', status: 'completed', conclusion: 'success', html_url: 'https://x/pr', check_suite: { id: 1002 } },
      ];
      const pushRuns = opts.pushWorkflowRuns ?? [{ id: 10, check_suite_id: 1001 }];
      const ghBin = writeFakeGh(
        bin,
        log,
        `
        if (args[0] === 'auth' && args[1] === 'token') { process.stdout.write('tok\\n'); process.exit(0); }
        if (args[0] === 'api' && args[1].includes('/git/ref/heads/trunk')) { process.stdout.write(${JSON.stringify((opts.trunkSha ?? squashSha) + '\n')}); process.exit(0); }
        if (args[0] === 'api' && args[1].includes('/git/ref/heads/release')) { process.stdout.write(${JSON.stringify((opts.releaseSha ?? prodSha) + '\n')}); process.exit(0); }
        if (args[0] === 'api' && args[1].includes('/commits/${squashSha}/pulls')) {
          process.stdout.write(JSON.stringify(${opts.hasMergedPr === false ? '[]' : `[{ number: 7, state: 'closed', merged_at: '2026-01-01T00:00:00Z', head: { sha: '${prHeadSha}' }, merge_commit_sha: '${squashSha}', base: { ref: 'trunk' } }]`}));
          process.exit(0);
        }
        if (args[0] === 'api' && args[1].includes('/git/commits/${squashSha}')) { process.stdout.write(${JSON.stringify((opts.mergeTree ?? treeA) + '\n')}); process.exit(0); }
        if (args[0] === 'api' && args[1].includes('/git/commits/${prHeadSha}')) { process.stdout.write(${JSON.stringify((opts.headTree ?? treeA) + '\n')}); process.exit(0); }
        if (args[0] === 'api' && args[1].includes('/commits/${prHeadSha}/check-runs')) {
          process.stdout.write(JSON.stringify({ total_count: ${prRuns.length}, check_runs: ${JSON.stringify(prRuns)} }));
          process.exit(0);
        }
        if (args[0] === 'api' && args[1].includes('/commits/${prHeadSha}/status')) {
          const st = ${JSON.stringify(prStatuses)};
          process.stdout.write(JSON.stringify({ state: ${JSON.stringify(prState)}, total_count: st.length, statuses: st }));
          process.exit(0);
        }
        if (args[0] === 'api' && args[1].includes('/check-runs')) {
          process.stdout.write(JSON.stringify({ total_count: ${total}, check_runs: ${JSON.stringify(runs)} }));
          process.exit(0);
        }
        if (args[0] === 'api' && args[1].endsWith('/status')) {
          const st = ${JSON.stringify(mergedStatuses)};
          process.stdout.write(JSON.stringify({ state: ${JSON.stringify(mergedState)}, total_count: st.length, statuses: st }));
          process.exit(0);
        }
        if (args[0] === 'api' && args[1].includes('/actions/workflows/')) {
          process.stdout.write(JSON.stringify({ workflow_runs: [{ id: 777, check_suite_id: 7771 }] }));
          process.exit(0);
        }
        if (args[0] === 'api' && args[1].includes('event=push')) {
          process.stdout.write(JSON.stringify({ workflow_runs: ${JSON.stringify(pushRuns)} }));
          process.exit(0);
        }
        if (args[0] === 'pr' && args[1] === 'view') {
          const openPr = ${JSON.stringify(opts.openPr ?? null)};
          if (!openPr) { process.stderr.write('no open pr'); process.exit(1); }
          process.stdout.write(JSON.stringify({ url: 'https://github.com/o/r/pull/9', state: 'OPEN', isDraft: openPr.draft, headRefOid: openPr.headRefOid }));
          process.exit(0);
        }
        if (args[0] === 'pr' && args[1] === 'checks') {
          const openPr = ${JSON.stringify(opts.openPr ?? null)};
          const bucket = openPr ? openPr.checkBucket : 'pass';
          process.stdout.write(JSON.stringify([{ name: 'CI', bucket, state: bucket.toUpperCase(), link: '' }]));
          process.exit(0);
        }
        if (args[0] === 'pr' && args[1] === 'merge') { process.stdout.write('merged\\n'); process.exit(0); }
        if (args[0] === 'pr' && args[1] === 'list') { process.stdout.write('[]'); process.exit(0); }
        if (args[0] === 'run' && args[1] === 'list') {
          process.stdout.write(JSON.stringify([{ status: 'completed', conclusion: ${JSON.stringify(opts.stageConclusion ?? 'success')}, headSha: ${JSON.stringify(opts.stageRunSha ?? squashSha)} }]));
          process.exit(0);
        }
        if (args[0] === 'workflow' && args[1] === 'run') { process.stdout.write('dispatched\\n'); process.exit(0); }
        process.stdout.write('[]');
        `,
      );
      const res = await runMcpCall(ws, ghBin, tool, args);
      return { name, res, calls: readGhLog(log) };
    };

    // Test 2a: Same content Proof 1 allows Staging with NO commit check-runs
    const sameContent = await runScenario(
      'same-content',
      { mergeTree: treeA, headTree: treeA, checkRuns: [], totalCount: 0, combinedState: '' },
      'app_dispatch_workflow',
      { target: 'stage' },
    );
    expect(sameContent.res.isError).toBe(false);

    // Test 2b: Different content + CI never ran -> exact required message
    const diffNoCi = await runScenario(
      'diff-no-ci',
      { mergeTree: treeB, headTree: treeA, checkRuns: [], totalCount: 0, combinedState: '' },
      'app_dispatch_workflow',
      { target: 'stage' },
    );
    expect(diffNoCi.res.isError).toBe(true);
    expect(diffNoCi.res.content?.[0]?.text).toBe(
      'CI has not run on this commit. Update the branch before merging, or run CI on trunk.',
    );
    expect(diffNoCi.calls.some((c) => c[0] === 'workflow' && c[1] === 'run')).toBe(false);

    // Part B item 6: When the merged PR's own check failed, name that check instead of "CI has not run"
    const prCheckFailed = await runScenario(
      'pr-check-failed',
      {
        mergeTree: treeA,
        headTree: treeA,
        checkRuns: [],
        totalCount: 0,
        combinedState: '',
        prCheckRuns: [
          { name: 'Lint Check', status: 'completed', conclusion: 'failure', html_url: 'https://x/lint', check_suite: { id: 1002 } },
        ],
      },
      'app_dispatch_workflow',
      { target: 'stage' },
    );
    expect(prCheckFailed.res.isError).toBe(true);
    expect(prCheckFailed.res.content?.[0]?.text).toContain('Lint Check');
    expect(prCheckFailed.res.content?.[0]?.text).not.toContain('CI has not run');
    expect(prCheckFailed.calls.some((c) => c[0] === 'workflow' && c[1] === 'run')).toBe(false);

    // Test 3: Failed Staging run (check_suite.id 7771) does NOT block retry; failed CI check DOES
    const retryOk = await runScenario(
      'retry-stage',
      {
        mergeTree: treeB,
        headTree: treeA,
        checkRuns: [
          { name: 'CI', status: 'completed', conclusion: 'success', html_url: '', check_suite: { id: 1001 } },
          { name: 'Stage Deploy', status: 'completed', conclusion: 'failure', html_url: '', check_suite: { id: 7771 } },
        ],
        totalCount: 2,
      },
      'app_dispatch_workflow',
      { target: 'stage' },
    );
    expect(retryOk.res.isError).toBe(false);

    // Part A: Failed CI check on merged commit blocks even when tree matches PR head
    const redOnMergedWithSameTree = await runScenario(
      'red-on-merged-same-tree',
      {
        mergeTree: treeA,
        headTree: treeA,
        checkRuns: [
          { name: 'CI', status: 'completed', conclusion: 'failure', html_url: '', check_suite: { id: 1001 } },
        ],
        totalCount: 1,
      },
      'app_dispatch_workflow',
      { target: 'stage' },
    );
    expect(redOnMergedWithSameTree.res.isError).toBe(true);
    expect(redOnMergedWithSameTree.calls.some((c) => c[0] === 'workflow' && c[1] === 'run')).toBe(false);

    // Part A: Failing commit status on PR head blocks Proof 1
    const prRedStatus = await runScenario(
      'pr-red-status',
      {
        mergeTree: treeA,
        headTree: treeA,
        checkRuns: [],
        totalCount: 0,
        prCombinedState: 'failure',
        prCombinedStatuses: [{ context: 'external/ci', state: 'failure' }],
      },
      'app_dispatch_workflow',
      { target: 'stage' },
    );
    expect(prRedStatus.res.isError).toBe(true);
    expect(prRedStatus.calls.some((c) => c[0] === 'workflow' && c[1] === 'run')).toBe(false);

    // Part A: Pending commit status on PR head blocks Proof 1
    const prPendingStatus = await runScenario(
      'pr-pending-status',
      {
        mergeTree: treeA,
        headTree: treeA,
        checkRuns: [],
        totalCount: 0,
        prCombinedState: 'pending',
        prCombinedStatuses: [{ context: 'external/ci', state: 'pending' }],
      },
      'app_dispatch_workflow',
      { target: 'stage' },
    );
    expect(prPendingStatus.res.isError).toBe(true);
    expect(prPendingStatus.calls.some((c) => c[0] === 'workflow' && c[1] === 'run')).toBe(false);

    // Part A: Direct push (no PR) with green CI matching check_suite_id is allowed
    const directPushOk = await runScenario(
      'direct-push-ok',
      {
        hasMergedPr: false,
        checkRuns: [
          { name: 'CI', status: 'completed', conclusion: 'success', html_url: '', check_suite: { id: 1001 } },
        ],
        totalCount: 1,
        pushWorkflowRuns: [{ id: 10, check_suite_id: 1001 }],
      },
      'app_dispatch_workflow',
      { target: 'stage' },
    );
    expect(directPushOk.res.isError).toBe(false);

    // Part A: Only an unrelated non-push workflow is green (no PR) -> blocked
    const unrelatedNonPush = await runScenario(
      'unrelated-non-push',
      {
        hasMergedPr: false,
        checkRuns: [
          { name: 'Nightly', status: 'completed', conclusion: 'success', html_url: '', check_suite: { id: 9991 } },
        ],
        totalCount: 1,
        pushWorkflowRuns: [],
      },
      'app_dispatch_workflow',
      { target: 'stage' },
    );
    expect(unrelatedNonPush.res.isError).toBe(true);
    expect(unrelatedNonPush.calls.some((c) => c[0] === 'workflow' && c[1] === 'run')).toBe(false);

    // Test 4: 31st check fails -> blocked
    const thirtyOne = [
      ...Array.from({ length: 30 }, (_, i) => ({
        name: `c${i}`,
        status: 'completed',
        conclusion: 'success',
        html_url: '',
        check_suite: { id: 1001 },
      })),
      { name: 'c30', status: 'completed', conclusion: 'failure', html_url: '', check_suite: { id: 1001 } },
    ];
    const fail31 = await runScenario(
      'fail-31',
      { mergeTree: treeB, headTree: treeA, checkRuns: thirtyOne, totalCount: 31 },
      'app_dispatch_workflow',
      { target: 'stage' },
    );
    expect(fail31.res.isError).toBe(true);
    expect(fail31.calls.some((c) => c[0] === 'workflow' && c[1] === 'run')).toBe(false);

    // Test 5: Failed combined commit status -> blocked
    const badStatus = await runScenario(
      'bad-status',
      { mergeTree: treeB, headTree: treeA, combinedState: 'failure', combinedStatuses: [{ context: 'ext', state: 'failure' }] },
      'app_dispatch_workflow',
      { target: 'stage' },
    );
    expect(badStatus.res.isError).toBe(true);
    expect(badStatus.calls.some((c) => c[0] === 'workflow' && c[1] === 'run')).toBe(false);

    // Test 7: Another open PR locally does NOT block deploying merged base commit
    const otherOpenPr = await runScenario(
      'other-open-pr',
      {
        mergeTree: treeA,
        headTree: treeA,
        openPr: { draft: true, headRefOid: 'f'.repeat(40), checkBucket: 'fail' },
      },
      'app_dispatch_workflow',
      { target: 'stage' },
    );
    expect(otherOpenPr.res.isError).toBe(false);

    // Test 10: Merge blocked for draft, red checks, or changed head SHA
    const draftMerge = await runScenario(
      'draft-merge',
      { openPr: { draft: true, headRefOid: prHeadSha, checkBucket: 'pass' } },
      'app_merge_and_cleanup_pr',
      { expectedHeadSha: prHeadSha },
    );
    expect(draftMerge.res.isError).toBe(true);
    expect(draftMerge.calls.some((c) => c[0] === 'pr' && c[1] === 'merge')).toBe(false);

    const redMerge = await runScenario(
      'red-merge',
      { openPr: { draft: false, headRefOid: prHeadSha, checkBucket: 'fail' } },
      'app_merge_and_cleanup_pr',
      { expectedHeadSha: prHeadSha },
    );
    expect(redMerge.res.isError).toBe(true);
    expect(redMerge.calls.some((c) => c[0] === 'pr' && c[1] === 'merge')).toBe(false);

    const changedHeadMerge = await runScenario(
      'changed-head-merge',
      { openPr: { draft: false, headRefOid: 'f'.repeat(40), checkBucket: 'pass' } },
      'app_merge_and_cleanup_pr',
      { expectedHeadSha: prHeadSha },
    );
    expect(changedHeadMerge.res.isError).toBe(true);
    expect(changedHeadMerge.calls.some((c) => c[0] === 'pr' && c[1] === 'merge')).toBe(false);
  });
});
