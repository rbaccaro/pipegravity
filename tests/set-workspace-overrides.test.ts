// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';

function createTempDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeGhBin(dir: string) {
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const ghPath = path.join(binDir, 'gh');
  fs.writeFileSync(
    ghPath,
    [
      '#!/bin/sh',
      'case "$1 $2" in',
      '  "auth logout") exit 0 ;;',
      '  "auth status") echo "Logged in to github.com account test-user" ; exit 0 ;;',
      '  "auth token") echo "fake-token" ; exit 0 ;;',
      '  *) exit 0 ;;',
      'esac',
    ].join('\n'),
    { mode: 0o755 },
  );
  return binDir;
}

class McpClient {
  private proc: ReturnType<typeof spawn>;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  constructor(serverPath: string, env: Record<string, string>) {
    this.proc = spawn(process.execPath, [serverPath], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout?.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      let nl = this.buffer.indexOf('\n');
      while (nl !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line) {
          try {
            const msg = JSON.parse(line);
            if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
              const entry = this.pending.get(msg.id)!;
              this.pending.delete(msg.id);
              entry.resolve(msg);
            }
          } catch {
            // ignore non-JSON output
          }
        }
        nl = this.buffer.indexOf('\n');
      }
    });
  }

  request(method: string, params: Record<string, unknown> = {}) {
    const id = this.nextId++;
    return new Promise<any>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async callTool(name: string, args: Record<string, unknown> = {}) {
    const msg = await this.request('tools/call', { name, arguments: args });
    return msg.result;
  }

  close() {
    this.proc.kill('SIGTERM');
  }
}

describe('setWorkspaceOverrides regression suite', () => {
  it('defines setWorkspaceOverrides next to getWorkspaceOverrides in src/server/server.mjs', () => {
    const src = fs.readFileSync(path.resolve('src/server/server.mjs'), 'utf8');
    expect(src).toContain('function getWorkspaceOverrides(ws)');
    expect(src).toContain('function hasWorkspaceOverrides(ws)');
    expect(src).toContain('function setWorkspaceOverrides(ws, nextOverrides)');
    expect(src).not.toMatch(/throw new ReferenceError/);
  });

  it('runs app_apply_ci_strategy (non-dry-run) and app_logout_github_account without ReferenceError', async () => {
    const tmp = createTempDir('pg-set-overrides-');
    const ws = path.join(tmp, 'app');
    const pluginData = path.join(tmp, 'plugin-data');
    const fakeBin = createFakeGhBin(tmp);
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(pluginData, { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({ name: 'sample-app', scripts: { lint: 'echo lint', test: 'echo test' } }, null, 2),
    );

    const serverPath = path.resolve('mcp/server.mjs');
    const client = new McpClient(serverPath, {
      PATH: `${fakeBin}:${process.env.PATH || ''}`,
      PLUGIN_DATA: pluginData,
      PIPEGRAVITY_DISABLE_AUTO_REPORT: '1',
    });

    try {
      await client.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'vitest', version: '1.0.0' },
      });

      const cfgRes = await client.callTool('configure_pipegravity', {
        workspacePath: ws,
        githubAccount: 'test-user',
      });
      expect(cfgRes.isError).toBe(false);

      const ciRes = await client.callTool('app_apply_ci_strategy', {
        workspacePath: ws,
        strategy: 'basic',
        dryRun: false,
      });
      expect(ciRes.isError).toBe(false);
      expect(JSON.stringify(ciRes)).not.toContain('setWorkspaceOverrides is not defined');
      expect(ciRes.structuredContent?.ok).toBe(true);

      const logoutRes = await client.callTool('app_logout_github_account', {
        workspacePath: ws,
        login: 'test-user',
      });
      expect(JSON.stringify(logoutRes)).not.toContain('setWorkspaceOverrides is not defined');
      expect(logoutRes.structuredContent?.logoutResult).toBeDefined();
    } finally {
      client.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 15000);
});
