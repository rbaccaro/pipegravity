// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import type { CloudAuthResult } from '../src/ui/types';
import {
  HOST_MCP_TOOL_DEADLINE_MS,
  MAX_SAFE_TOOL_TIMEOUT_MS,
  UI_MESSAGE_TIMEOUT_MS,
  connectWithRetry,
  formatMcpErrorForToast,
  getToolTimeoutMs,
  isTransientMcpTransportError,
} from '../src/ui/mcp-resilience';
import {
  cancelGcloudLogin,
  extractGcloudAuthUrl,
  getGcloudLoginStatus,
  revokeGcloudAccount,
  startGcloudLogin,
} from '../src/server/cloud-integrations.mjs';
import { installLatestPluginUpdate } from '../src/server/updater.mjs';

const REPO_ROOT = path.resolve(__dirname, '..');
const tempDirs: string[] = [];

class MiniStdioClient {
  private child: ReturnType<typeof spawn>;
  private pending = new Map<number, (msg: Record<string, unknown>) => void>();
  private nextId = 1;

  constructor(extraEnv: Record<string, string>) {
    this.child = spawn(process.execPath, [path.join(REPO_ROOT, 'mcp', 'server.mjs')], {
      env: { ...process.env, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rl = readline.createInterface({ input: this.child.stdout! });
    rl.on('line', (line) => {
      try {
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
          const resolve = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          resolve(msg);
        }
      } catch {
        // ignore
      }
    });
  }

  request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for ${method}`));
      }, 15000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  close() {
    try {
      this.child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

const clients: MiniStdioClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()?.close();
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('MCP Timeout & Transport Resilience (-32001 / -32000 / gRPC 4 deadline_exceeded)', () => {
  it('keeps all per-tool timeout budgets strictly below Antigravity Host 180s gRPC deadline', () => {
    expect(getToolTimeoutMs('app_cloud_auth', { action: 'login' })).toBe(30_000);
    expect(getToolTimeoutMs('app_cloud_auth', { action: 'login_status' })).toBe(25_000);
    expect(getToolTimeoutMs('app_cloud_auth', { action: 'cancel_login' })).toBe(25_000);
    expect(getToolTimeoutMs('app_cloud_auth', { action: 'create_project' })).toBe(90_000);
    expect(getToolTimeoutMs('app_cloud_auth', { action: 'list_accounts' })).toBe(30_000);

    for (const netTool of [
      'app_clone_repo',
      'app_create_pr',
      'app_create_draft_pr',
      'app_github_collab',
      'app_update_plugin',
      'app_propose_upstream',
    ]) {
      const budget = getToolTimeoutMs(netTool);
      expect(budget).toBe(MAX_SAFE_TOOL_TIMEOUT_MS);
      expect(budget).toBeLessThan(HOST_MCP_TOOL_DEADLINE_MS);
    }

    expect(getToolTimeoutMs('app_get_status', { passive: true })).toBe(15_000);
    expect(getToolTimeoutMs('app_log_diagnostic')).toBe(10_000);
    expect(getToolTimeoutMs('app_save_settings')).toBe(90_000);
    expect(UI_MESSAGE_TIMEOUT_MS).toBe(180_000);
  });

  it('classifies transient -32001/-32000 and Host gRPC 4/14 deadline errors without masking genuine UI bugs', () => {
    const timeoutErr = Object.assign(new Error('MCP error -32001: Request timed out'), { code: -32001 });
    const closedErr = Object.assign(new Error('MCP error -32000: Connection closed'), { code: -32000 });
    const hostDeadlineErr = Object.assign(
      new Error(
        'MCP error 4: [deadline_exceeded] failed to call MCP tool app_cloud_auth for an app: MCP tool call to server "pipegravity_pipegravity" timed out after 3m0s: context deadline exceeded',
      ),
      { code: 4 },
    );
    const hostDeadlineMsgOnly = new Error(
      'McpError: MCP error 4: [deadline_exceeded] failed to call MCP tool app_cloud_auth for an app: context deadline exceeded',
    );
    const hostUnavailableErr = Object.assign(
      new Error('MCP error 14: [unavailable] transport is closing'),
      { code: 14 },
    );
    const abortErr = Object.assign(new Error('Frame torn down'), { name: 'AbortError' });
    const realBug = new TypeError("Cannot read properties of undefined (reading 'foo')");

    expect(isTransientMcpTransportError(timeoutErr)).toBe(true);
    expect(isTransientMcpTransportError(closedErr)).toBe(true);
    expect(isTransientMcpTransportError(hostDeadlineErr)).toBe(true);
    expect(isTransientMcpTransportError(hostDeadlineMsgOnly)).toBe(true);
    expect(isTransientMcpTransportError(hostUnavailableErr)).toBe(true);
    expect(isTransientMcpTransportError(abortErr)).toBe(true);
    expect(isTransientMcpTransportError(realBug)).toBe(false);
    expect(formatMcpErrorForToast(timeoutErr)).toContain('timed out');
    expect(formatMcpErrorForToast(hostDeadlineErr)).toContain('timed out');
    expect(formatMcpErrorForToast(closedErr)).toContain('paused briefly');
    expect(formatMcpErrorForToast(hostUnavailableErr)).toContain('paused briefly');
  });

  it('dispatches Google Cloud browser sign-in non-blockingly, polls completion, and supports cancellation', async () => {
    const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-mock-gcloud-'));
    tempDirs.push(mockDir);

    const stateFile = path.join(mockDir, 'auth-state.json');
    fs.writeFileSync(
      stateFile,
      JSON.stringify([{ account: 'existing@example.com', status: 'ACTIVE' }]),
      'utf8',
    );

    const scriptJs = path.join(mockDir, 'fake-gcloud.mjs');
    fs.writeFileSync(
      scriptJs,
      [
        `import fs from 'node:fs';`,
        `const args = process.argv.slice(2);`,
        `const stateFile = ${JSON.stringify(stateFile)};`,
        `if (args[0] === 'auth' && args[1] === 'list') {`,
        `  process.stdout.write(fs.readFileSync(stateFile, 'utf8'));`,
        `  process.exit(0);`,
        `}`,
        `if (args[0] === 'projects' && args[1] === 'list') {`,
        `  process.stdout.write(JSON.stringify([{ projectId: 'demo-cloud-app', name: 'Demo Cloud App' }]));`,
        `  process.exit(0);`,
        `}`,
        `if (args[0] === 'auth' && args[1] === 'login') {`,
        `  if (!args.includes('--no-activate')) process.exit(2);`,
        `  const delayMs = args.includes('slow@example.com') ? 30000 : 450;`,
        `  setTimeout(() => {`,
        `    const nextAcct = args.find((a) => a.includes('@')) || 'newbuilder@example.edu';`,
        `    const cur = JSON.parse(fs.readFileSync(stateFile, 'utf8'));`,
        `    cur.push({ account: nextAcct, status: 'INACTIVE' });`,
        `    fs.writeFileSync(stateFile, JSON.stringify(cur), 'utf8');`,
        `    process.stderr.write('You are now logged in as [' + nextAcct + '].\\n');`,
        `    process.exit(0);`,
        `  }, delayMs);`,
        `}`,
      ].join('\n'),
      'utf8',
    );

    let gcloudBin: string;
    if (process.platform === 'win32') {
      gcloudBin = path.join(mockDir, 'fake-gcloud.cmd');
      fs.writeFileSync(gcloudBin, `@echo off\r\n"${process.execPath}" "${scriptJs}" %*\r\n`, 'utf8');
    } else {
      gcloudBin = path.join(mockDir, 'fake-gcloud');
      fs.writeFileSync(gcloudBin, `#!/bin/sh\nexec "${process.execPath}" "${scriptJs}" "$@"\n`, {
        mode: 0o755,
      });
    }

    // 1. Non-blocking start returns `pending` immediately instead of holding an open RPC
    const t0 = Date.now();
    const started = await startGcloudLogin('', { gcloudBin, earlySettleMs: 80 });
    const startElapsed = Date.now() - t0;
    expect(started.ok).toBe(true);
    expect(started.status).toBe('pending');
    expect(started.loginId).toBeTruthy();
    expect(startElapsed).toBeLessThan(1500);

    // 2. Polling `getGcloudLoginStatus` transitions cleanly to `completed` with newly added account & projects
    let finalRes: CloudAuthResult = started as CloudAuthResult;
    for (let i = 0; i < 30; i += 1) {
      await new Promise((r) => setTimeout(r, 80));
      finalRes = (await getGcloudLoginStatus({ loginId: started.loginId })) as CloudAuthResult;
      if (finalRes.status !== 'pending') break;
    }
    expect(finalRes.ok).toBe(true);
    expect(finalRes.status).toBe('completed');
    expect(finalRes.signedInAccount).toBe('newbuilder@example.edu');
    expect(finalRes.projects).toEqual([{ projectId: 'demo-cloud-app', name: 'Demo Cloud App' }]);

    // 3. Long-waiting browser OAuth can be cancelled immediately without leaving orphan processes
    const slowStarted = await startGcloudLogin('slow@example.com', {
      gcloudBin,
      earlySettleMs: 80,
    });
    expect(slowStarted.status).toBe('pending');
    const cancelled = await cancelGcloudLogin();
    expect(cancelled.ok).toBe(true);
    expect(cancelled.status).toBe('cancelled');
  });

  it('exposes login_status and cancel_login actions on app_cloud_auth over stdio MCP', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-cloud-rpc-state-'));
    tempDirs.push(stateDir);
    const client = new MiniStdioClient({ PLUGIN_DATA: stateDir });
    clients.push(client);

    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'cloud-auth-test', version: '1.0.0' },
    });

    const listResp = await client.request('tools/list', {});
    const tools = (listResp.result as { tools: Array<{ name: string; inputSchema: { properties: { action: { enum: string[] } } } }> }).tools;
    const cloudTool = tools.find((t) => t.name === 'app_cloud_auth');
    expect(cloudTool?.inputSchema.properties.action.enum).toEqual(
      expect.arrayContaining(['list_accounts', 'list_projects', 'login', 'login_status', 'cancel_login', 'create_project']),
    );

    const statusResp = await client.request('tools/call', {
      name: 'app_cloud_auth',
      arguments: { action: 'login_status' },
    });
    const statusData = (
      statusResp.result as { structuredContent: { cloudAuthResult: { ok: boolean; status: string } } }
    ).structuredContent.cloudAuthResult;
    expect(statusData.ok).toBe(true);
    expect(statusData.status).toBe('idle');

    const invalidResp = await client.request('tools/call', {
      name: 'app_cloud_auth',
      arguments: { action: 'login', account: 'not-an-email' },
    });
    const invalidData = (
      invalidResp.result as { structuredContent: { cloudAuthResult: { ok: boolean; status: string } } }
    ).structuredContent.cloudAuthResult;
    expect(invalidData.ok).toBe(false);
    expect(invalidData.status).toBe('failed');
  });

  it('retries app.connect() on transient transport errors and fails fast on non-transient errors', async () => {
    let attempts = 0;
    await connectWithRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          throw Object.assign(new Error('MCP error -32001: Request timed out'), { code: -32001 });
        }
      },
      { maxAttempts: 3, baseDelayMs: 1, delayFn: async () => {} },
    );
    expect(attempts).toBe(3);

    let fatalAttempts = 0;
    await expect(
      connectWithRetry(
        async () => {
          fatalAttempts += 1;
          throw new Error('Fatal schema mismatch');
        },
        { maxAttempts: 3, baseDelayMs: 1, delayFn: async () => {} },
      ),
    ).rejects.toThrow('Fatal schema mismatch');
    expect(fatalAttempts).toBe(1);
  });

  it('passes AbortSignal to plugin update downloads and handles AbortError cleanly', async () => {
    let sawSignal = false;
    const mockFetch = async (url: string, init?: { signal?: AbortSignal }) => {
      if (url.includes('/releases/latest')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tag_name: 'v9.9.9',
            html_url: 'https://github.com/rbaccaro/pipegravity/releases/tag/v9.9.9',
          }),
        };
      }
      sawSignal = Boolean(init?.signal);
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    };

    const res = await installLatestPluginUpdate('0.3.7', {
      fetchImpl: mockFetch as unknown as typeof fetch,
      targetPluginDir: path.join(os.tmpdir(), 'pg-never-written'),
    });
    expect(sawSignal).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.error).toContain('Timed out downloading');
  });

  it('blocks secret leaks upfront in built-in git_sync and dispatches clean git_sync non-blockingly', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-gitsync-nb-'));
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-gitsync-state-'));
    tempDirs.push(ws, stateDir);

    fs.writeFileSync(path.join(ws, 'index.html'), '<h1>Hello</h1>\n');
    const client = new MiniStdioClient({ PLUGIN_DATA: stateDir });
    clients.push(client);

    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'resilience-test', version: '1.0.0' },
    });

    // Initialize Git
    await client.request('tools/call', {
      name: 'app_init_git',
      arguments: {
        workspacePath: ws,
        userName: 'Test User',
        userEmail: 'test@example.com',
        createGitignore: false,
      },
    });

    // 1. Add a secret file -> built-in git_sync must fail immediately upfront
    fs.writeFileSync(path.join(ws, '.env'), 'ANTHROPIC_API_KEY=sk-ant-api03-secretvalue123456789\n');
    const blockedResp = await client.request('tools/call', {
      name: 'app_run_step',
      arguments: { workspacePath: ws, step: 'git_sync', commitMessage: 'should block' },
    });
    expect((blockedResp.result as { isError: boolean }).isError).toBe(true);
    const blockedSnap = (
      blockedResp.result as { structuredContent: { currentRun: { status: string; logTail: string } } }
    ).structuredContent;
    expect(blockedSnap.currentRun.status).toBe('failed');
    expect(blockedSnap.currentRun.logTail).toContain('SECRET SCANNER BLOCKED');

    // 2. Remove secret file -> clean built-in git_sync returns immediately without blocking!
    fs.unlinkSync(path.join(ws, '.env'));
    fs.writeFileSync(path.join(ws, 'index.html'), '<h1>Updated</h1>\n');
    const startedResp = await client.request('tools/call', {
      name: 'app_run_step',
      arguments: { workspacePath: ws, step: 'git_sync', commitMessage: 'feat: update heading' },
    });
    expect((startedResp.result as { isError: boolean }).isError).toBe(false);
    const startedText = (startedResp.result as { content: Array<{ text: string }> }).content[0].text;
    expect(startedText).toContain('Started GitHub Sync in background');

    // Poll until background git_sync finishes cleanly
    let finalStatus = 'running';
    for (let i = 0; i < 30; i += 1) {
      const st = await client.request('tools/call', {
        name: 'app_get_status',
        arguments: { workspacePath: ws, passive: true },
      });
      finalStatus = (
        st.result as { structuredContent: { currentRun: { status: string } } }
      ).structuredContent.currentRun.status;
      if (finalStatus !== 'running') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(finalStatus).toBe('passed');
  });

  it('captures OAuth sign-in authUrl during background gcloud login and revokes old Google accounts cleanly', async () => {
    const sampleUrl =
      'https://accounts.google.com/o/oauth2/auth?response_type=code&client_id=test123&redirect_uri=http%3A%2F%2Flocalhost%3A8085%2F';
    expect(
      extractGcloudAuthUrl(`Your browser has been opened to visit:\n\n    ${sampleUrl}\n`),
    ).toBe(sampleUrl);
    expect(extractGcloudAuthUrl('no url here')).toBe('');

    // Rejects invalid email formats cleanly before spawning gcloud
    const badRevoke = await revokeGcloudAccount('--flag-injection');
    expect(badRevoke.ok).toBe(false);
    expect(badRevoke.error).toContain('valid Google account email');

    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-mock-gcloud-41-'));
    tempDirs.push(binDir);
    const stateFile = path.join(binDir, 'accounts.json');
    fs.writeFileSync(
      stateFile,
      JSON.stringify([
        { account: 'keep@example.edu', status: 'ACTIVE' },
        { account: 'old@gmail.com', status: '' },
      ]),
    );

    const mockBin = path.join(binDir, process.platform === 'win32' ? 'gcloud.cmd' : 'gcloud');
    const mockScript = [
      '#!/usr/bin/env node',
      `const fs = require('node:fs');`,
      `const stateFile = ${JSON.stringify(stateFile)};`,
      `const args = process.argv.slice(2);`,
      `if (args[0] === 'auth' && args[1] === 'list') {`,
      `  process.stdout.write(fs.readFileSync(stateFile, 'utf8'));`,
      `  process.exit(0);`,
      `}`,
      `if (args[0] === 'auth' && args[1] === 'revoke') {`,
      `  const target = args[2];`,
      `  const list = JSON.parse(fs.readFileSync(stateFile, 'utf8')).filter((a) => a.account !== target);`,
      `  fs.writeFileSync(stateFile, JSON.stringify(list));`,
      `  process.stderr.write('Revoked credentials for [' + target + ']\\n');`,
      `  process.exit(0);`,
      `}`,
      `if (args[0] === 'auth' && args[1] === 'login') {`,
      `  process.stderr.write('Your browser has been opened to visit:\\n\\n    ${sampleUrl}\\n');`,
      `  setTimeout(() => process.exit(0), 3000);`,
      `}`,
    ].join('\n');

    if (process.platform === 'win32') {
      const jsFile = path.join(binDir, 'gcloud.js');
      fs.writeFileSync(jsFile, mockScript);
      fs.writeFileSync(mockBin, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`);
    } else {
      fs.writeFileSync(mockBin, mockScript, { mode: 0o755 });
    }

    // 1. Background login captures authUrl for Copy Sign-In Link
    const started = await startGcloudLogin('', { gcloudBin: mockBin, earlySettleMs: 300 });
    expect(started.status).toBe('pending');
    expect(started.authUrl).toBe(sampleUrl);
    const polled = await getGcloudLoginStatus({ loginId: started.loginId });
    expect(polled.authUrl).toBe(sampleUrl);
    await cancelGcloudLogin();

    // 2. Revoking old@gmail.com removes it and returns remaining accounts
    const revoked = await revokeGcloudAccount('old@gmail.com', { gcloudBin: mockBin });
    expect(revoked.ok).toBe(true);
    expect(revoked.revokedAccount).toBe('old@gmail.com');
    expect((revoked.accounts || []).map((a: { account: string }) => a.account)).toEqual([
      'keep@example.edu',
    ]);
  });

  it('treats MCP_SERVER_STATUS_PENDING startup errors as transient without masking real permission denials (#76)', () => {
    const pendingErr = new Error(
      'MCP error 7: [permission_denied] permission_denied: mcp server "demo_server" is not ready (status MCP_SERVER_STATUS_PENDING)',
    );
    expect(isTransientMcpTransportError(pendingErr)).toBe(true);
    expect(formatMcpErrorForToast(pendingErr)).toBe(
      'PipeGravity is still starting up — please wait a moment and retry.',
    );

    const initErr = new Error('mcp server "demo_server" is not ready (status MCP_SERVER_STATUS_INITIALIZING)');
    expect(isTransientMcpTransportError(initErr)).toBe(true);

    // Real permission denials must NOT be downgraded to transient
    const realDenied = new Error('MCP error 7: [permission_denied] user lacks access to secret');
    expect(isTransientMcpTransportError(realDenied)).toBe(false);
  });

  it('treats host mcp server "not found" errors as transient without masking real permission denials', () => {
    const notFoundErr = new Error(
      'MCP error 7: [permission_denied] permission_denied: mcp server "demo_server" not found',
    );
    expect(isTransientMcpTransportError(notFoundErr)).toBe(true);
    expect(formatMcpErrorForToast(notFoundErr)).toBe(
      'PipeGravity is restarting or unavailable — please wait a moment and retry.',
    );

    const isNotFoundErr = new Error('mcp server "demo_server" is not found');
    expect(isTransientMcpTransportError(isNotFoundErr)).toBe(true);

    // Unrelated "not found" or real permission denials must NOT be downgraded
    const realDenied = new Error('MCP error 7: [permission_denied] user lacks access to secret');
    expect(isTransientMcpTransportError(realDenied)).toBe(false);
    const otherNotFound = new Error('MCP error 7: [permission_denied] workspace resource not found');
    expect(isTransientMcpTransportError(otherNotFound)).toBe(false);
  });
});
