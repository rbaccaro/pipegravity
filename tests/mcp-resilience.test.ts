// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  UI_MESSAGE_TIMEOUT_MS,
  connectWithRetry,
  formatMcpErrorForToast,
  getToolTimeoutMs,
  isTransientMcpTransportError,
} from '../src/ui/mcp-resilience';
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

describe('MCP Timeout & Transport Resilience (-32001 / -32000)', () => {
  it('assigns appropriate per-tool timeout budgets for long-running OAuth, Git, and passive polls', () => {
    expect(getToolTimeoutMs('app_cloud_auth', { action: 'login' })).toBe(210_000);
    expect(getToolTimeoutMs('app_cloud_auth', { action: 'create_project' })).toBe(90_000);
    expect(getToolTimeoutMs('app_cloud_auth', { action: 'list_accounts' })).toBe(30_000);
    expect(getToolTimeoutMs('app_clone_repo')).toBe(180_000);
    expect(getToolTimeoutMs('app_create_pr')).toBe(180_000);
    expect(getToolTimeoutMs('app_github_collab')).toBe(180_000);
    expect(getToolTimeoutMs('app_update_plugin')).toBe(180_000);
    expect(getToolTimeoutMs('app_get_status', { passive: true })).toBe(15_000);
    expect(getToolTimeoutMs('app_log_diagnostic')).toBe(10_000);
    expect(getToolTimeoutMs('app_save_settings')).toBe(90_000);
    expect(UI_MESSAGE_TIMEOUT_MS).toBe(180_000);
  });

  it('classifies transient -32001/-32000 errors without masking genuine UI runtime bugs', () => {
    const timeoutErr = Object.assign(new Error('MCP error -32001: Request timed out'), { code: -32001 });
    const closedErr = Object.assign(new Error('MCP error -32000: Connection closed'), { code: -32000 });
    const abortErr = Object.assign(new Error('Frame torn down'), { name: 'AbortError' });
    const realBug = new TypeError("Cannot read properties of undefined (reading 'foo')");

    expect(isTransientMcpTransportError(timeoutErr)).toBe(true);
    expect(isTransientMcpTransportError(closedErr)).toBe(true);
    expect(isTransientMcpTransportError(abortErr)).toBe(true);
    expect(isTransientMcpTransportError(realBug)).toBe(false);
    expect(formatMcpErrorForToast(timeoutErr)).toContain('timed out');
    expect(formatMcpErrorForToast(closedErr)).toContain('paused briefly');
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
});
