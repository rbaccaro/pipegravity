// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CI_STRATEGY_OPTIONS,
  extractPrePushEnvHint,
  getCliInstallCommand,
  parseGhDeviceLoginOutput,
  resolveCloudConnectionState,
  resolvePublishNextAction,
} from '../src/server/connection-model.mjs';
import {
  cancelGithubWebLogin,
  getGithubWebLoginStatus,
  startGithubWebLogin,
} from '../src/server/git-ops.mjs';

const tempDirs: string[] = [];
afterEach(() => {
  cancelGithubWebLogin();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PR 3 — Simple UI, Device-Code Login & OS Install Helpers', () => {
  it('parses GitHub one-time device code, URL, and workflow scope cleanly', () => {
    const sample =
      '! First copy your one-time code: A1B2-C3D4\n' +
      'Press Enter to open https://github.com/login/device in your browser...\n' +
      'Requesting scopes: repo, read:org, workflow\n';
    const parsed = parseGhDeviceLoginOutput(sample);
    expect(parsed.code).toBe('A1B2-C3D4');
    expect(parsed.verificationUrl).toBe('https://github.com/login/device');
    expect(parsed.hasWorkflowScope).toBe(true);
  });

  it('strips ANSI escapes and handles incomplete output safely', () => {
    const parsed = parseGhDeviceLoginOutput('\x1b[1m9Z8Y-7X6W\x1b[0m');
    expect(parsed.code).toBe('9Z8Y-7X6W');
    expect(parsed.verificationUrl).toBe('');
    expect(parsed.hasWorkflowScope).toBe(false);
  });

  it('returns OS-specific install commands for gh and gcloud', () => {
    expect(getCliInstallCommand('gh', 'darwin').command).toBe('brew install gh');
    expect(getCliInstallCommand('gh', 'win32').command).toBe('winget install --id GitHub.cli');
    expect(getCliInstallCommand('gh', 'linux').command).toBe('sudo apt install gh');

    expect(getCliInstallCommand('gcloud', 'darwin').command).toBe('brew install --cask google-cloud-sdk');
    expect(getCliInstallCommand('gcloud', 'win32').command).toBe('winget install Google.CloudSDK');
    expect(getCliInstallCommand('gcloud', 'linux').command).toBe('curl https://sdk.cloud.google.com | bash');
  });

  it('exposes the 4 industry-standard CI strategy options', () => {
    expect(CI_STRATEGY_OPTIONS.map((o) => o.id)).toEqual([
      'keep_existing',
      'basic',
      'standard',
      'strict',
    ]);
  });

  it('picks the single next action across every Publish state', () => {
    expect(resolvePublishNextAction({ githubConnected: false }).id).toBe('connect');
    expect(resolvePublishNextAction({ githubConnected: true, hasOpenPr: true, prChecksGreen: false }).id).toBe('wait_ci');
    expect(resolvePublishNextAction({ githubConnected: true, hasOpenPr: true, prChecksGreen: true }).id).toBe('merge_pr');
    expect(resolvePublishNextAction({ githubConnected: true, hasDirtyOrAhead: true }).id).toBe('send_pr');
    expect(
      resolvePublishNextAction({
        githubConnected: true,
        stageLinked: true,
        stageAllowed: true,
        stageDone: false,
      }).id,
    ).toBe('deploy_stage');
    expect(
      resolvePublishNextAction({
        githubConnected: true,
        stageLinked: true,
        stageDone: true,
        prodLinked: true,
        prodAllowed: true,
        prodDone: false,
      }).id,
    ).toBe('promote_prod');
    expect(
      resolvePublishNextAction({
        githubConnected: true,
        stageLinked: true,
        stageDone: true,
        prodLinked: true,
        prodDone: true,
      }).id,
    ).toBe('done');
  });

  it('starts fake gh device-code login with --scopes workflow, captures code, and detects completion', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-gh-device-'));
    tempDirs.push(dir);
    const argsLog = path.join(dir, 'args.txt');
    const fakeGh = path.join(dir, 'gh');
    fs.writeFileSync(
      fakeGh,
      `#!/bin/sh
echo "$@" > "${argsLog}"
echo "! First copy your one-time code: AB12-CD34"
echo "Press Enter to open https://github.com/login/device in your browser..."
read _line
echo "✓ Logged in"
exit 0
`,
      { mode: 0o755 },
    );

    const started = startGithubWebLogin({ ghBin: fakeGh, openBrowser: false });
    expect(started.status).toBe('pending');

    let finalState = getGithubWebLoginStatus();
    for (let i = 0; i < 40 && finalState.status === 'pending'; i++) {
      await new Promise((r) => setTimeout(r, 50));
      finalState = getGithubWebLoginStatus();
    }

    expect(finalState.status).toBe('completed');
    expect(finalState.code).toBe('AB12-CD34');
    expect(finalState.verificationUrl).toBe('https://github.com/login/device');

    const recordedArgs = fs.readFileSync(argsLog, 'utf8');
    expect(recordedArgs).toContain('--scopes workflow');
    expect(recordedArgs).toContain('--web');
  });

  it('Part B item 1: real MCP app_github_login_web returns awaited snapshot with workspace and stack', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-b1-mcp-'));
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-b1-ws-'));
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-b1-state-'));
    tempDirs.push(dir, ws, stateDir);
    fs.writeFileSync(path.join(ws, 'index.html'), '<h1>Hello</h1>', 'utf8');
    const fakeGh = path.join(dir, 'gh');
    fs.writeFileSync(
      fakeGh,
      `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  echo "! First copy your one-time code: CD34-EF56"
  echo "Press Enter to open https://github.com/login/device in your browser..."
  read _line
  exit 0
fi
exit 0
`,
      { mode: 0o755 },
    );

    const serverPath = path.resolve(process.cwd(), 'mcp', 'server.mjs');
    const child = spawn(process.execPath, [serverPath], {
      env: { ...process.env, NODE_ENV: 'test', PIPEGRAVITY_GH_BIN: fakeGh, PLUGIN_DATA: stateDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    const pending = new Map<number, (msg: unknown) => void>();
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line) as { id?: number };
          if (msg.id && pending.has(msg.id)) {
            const cb = pending.get(msg.id)!;
            pending.delete(msg.id);
            cb(msg);
          }
        } catch {
          // ignore
        }
      }
    });
    let nextId = 1;
    const rpc = (method: string, params: Record<string, unknown>) =>
      new Promise<{ result?: { structuredContent?: Record<string, unknown> } }>((resolve) => {
        const id = nextId++;
        pending.set(id, (m) => resolve(m as { result?: { structuredContent?: Record<string, unknown> } }));
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    try {
      await rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      });
      await rpc('tools/call', {
        name: 'app_github_login_web',
        arguments: { workspacePath: ws, action: 'start' },
      });
      let statusSc: Record<string, unknown> = {};
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 60));
        const res = await rpc('tools/call', {
          name: 'app_github_login_web',
          arguments: { workspacePath: ws, action: 'status' },
        });
        statusSc = res.result?.structuredContent || {};
        if (statusSc.status === 'completed' || statusSc.status === 'failed') break;
      }
      expect(statusSc.status).toBe('completed');
      const snap = statusSc.snapshot as { workspace?: string; stack?: Record<string, unknown> } | undefined;
      expect(snap).toBeTruthy();
      expect(typeof snap?.workspace).toBe('string');
      expect((snap?.workspace || '').length).toBeGreaterThan(0);
      expect(snap?.stack && typeof snap.stack === 'object').toBe(true);
    } finally {
      child.kill();
    }
  });

  it('Part B item 2: resolvePublishNextAction reports blocked step + reason instead of Up to date', () => {
    const stageBlocked = resolvePublishNextAction({
      githubConnected: true,
      stageLinked: true,
      stageDone: false,
      stageAllowed: false,
      stageReason: 'Blocked: CI failed on trunk.',
    });
    expect(stageBlocked.id).toBe('deploy_stage');
    expect(stageBlocked.blocked).toBe(true);
    expect(stageBlocked.label).toBe('Staging blocked');
    expect(stageBlocked.reason).toBe('Blocked: CI failed on trunk.');

    const prodBlocked = resolvePublishNextAction({
      githubConnected: true,
      stageLinked: true,
      stageDone: true,
      prodLinked: true,
      prodDone: false,
      prodAllowed: false,
      prodReason: 'Blocked: Stage run missing for this SHA.',
    });
    expect(prodBlocked.id).toBe('promote_prod');
    expect(prodBlocked.blocked).toBe(true);
    expect(prodBlocked.label).toBe('Production blocked');
    expect(prodBlocked.reason).toBe('Blocked: Stage run missing for this SHA.');
  });

  it('Part B item 4: resolveCloudConnectionState stays disconnected until service linked or Skip pressed', () => {
    const projectOnly = resolveCloudConnectionState({
      account: 'dev@example.com',
      projectId: 'my-proj-123',
      region: 'us-central1',
    });
    expect(projectOnly.state).toBe('disconnected');
    expect(projectOnly.readOnly).toBe(false);

    const withStage = resolveCloudConnectionState({
      account: 'dev@example.com',
      projectId: 'my-proj-123',
      region: 'us-central1',
      stageService: 'api-stage',
    });
    expect(withStage.state).toBe('connected');
    expect(withStage.readOnly).toBe(true);

    const withSkip = resolveCloudConnectionState({
      account: 'dev@example.com',
      projectId: 'my-proj-123',
      region: 'us-central1',
      skipServiceLink: true,
    });
    expect(withSkip.state).toBe('connected');
    expect(withSkip.readOnly).toBe(true);

    // Production linked alone -> Connected
    const withProd = resolveCloudConnectionState({
      account: 'dev@example.com',
      projectId: 'my-proj-123',
      region: 'us-central1',
      prodService: 'api-prod',
    });
    expect(withProd.state).toBe('connected');
    expect(withProd.readOnly).toBe(true);

    // Saved link without project ID -> still stays disconnected so picker stays visible
    const savedNoProject = resolveCloudConnectionState({
      account: 'dev@example.com',
      projectId: '',
      region: 'us-central1',
      stageService: 'gone-svc',
    });
    expect(savedNoProject.state).toBe('disconnected');
    expect(savedNoProject.readOnly).toBe(false);
  });

  it('extracts agnostic KEY=VALUE hints from local pre-push hook failures', () => {
    const msg =
      "[pre-push] BLOCKED: local-only mode is active. Set DEMO_ALLOW_PUSH=1 only when explicitly approved to push.\nerror: failed to push some refs";
    expect(extractPrePushEnvHint(msg)).toEqual({
      key: 'DEMO_ALLOW_PUSH',
      value: '1',
      pair: 'DEMO_ALLOW_PUSH=1',
    });
    expect(extractPrePushEnvHint('error: connection reset')).toBeNull();
  });
});
