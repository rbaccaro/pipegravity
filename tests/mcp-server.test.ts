// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..');
const SERVER_ENTRY = path.join(REPO_ROOT, 'mcp', 'server.mjs');

class StdioMcpClient {
  proc: ChildProcessWithoutNullStreams;
  private pending = new Map<
    number | string,
    { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  serverRequests: Array<Record<string, unknown>> = [];
  private seq = 1;

  constructor(env: Record<string, string> = {}) {
    const entry = fs.existsSync(SERVER_ENTRY)
      ? SERVER_ENTRY
      : path.join(REPO_ROOT, 'src', 'server', 'server.mjs');
    this.proc = spawn(process.execPath, [entry], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const rl = readline.createInterface({ input: this.proc.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      const msg = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof msg.method === 'string' && msg.id !== undefined) {
        this.serverRequests.push(msg);
        return;
      }
      if (msg.id !== undefined) {
        const waiter = this.pending.get(msg.id as number | string);
        if (waiter) {
          this.pending.delete(msg.id as number | string);
          waiter.resolve(msg);
        }
      }
    });
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method: string, params: Record<string, unknown> = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  respond(id: unknown, result: Record<string, unknown>) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  }

  async waitForServerRequest(method: string, timeoutMs = 4000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const idx = this.serverRequests.findIndex((r) => r.method === method);
      if (idx !== -1) {
        const [req] = this.serverRequests.splice(idx, 1);
        return req;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for server request: ${method}`);
  }

  async close() {
    this.proc.stdin.end();
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        this.proc.kill('SIGKILL');
        resolve();
      }, 1500);
      this.proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

const tempDirs: string[] = [];
const clients: StdioMcpClient[] = [];

afterEach(async () => {
  while (clients.length > 0) {
    const c = clients.pop();
    if (c) await c.close();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('MCP Stdio Server End-to-End Integration', () => {
  it('negotiates initialize + roots/list, serves ui://pipegravity/app.html with CSP frameDomains, manages git checkpoints, and enforces the Production confirmation guard', async () => {
    // Prepare isolated git workspace fixture
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-mcp-ws-'));
    tempDirs.push(ws);

    spawnSync('git', ['init', '-b', 'main'], { cwd: ws });
    spawnSync('git', ['config', 'user.name', 'Test User'], { cwd: ws });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ws });

    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({
        name: 'mcp-fixture-web',
        scripts: {
          dev: 'vite --port 5199',
          'promote:prod': 'node -e "console.log(\'PROD_DEPLOYED_OK\')"',
        },
        devDependencies: { vite: '^6.0.0' },
      }),
    );
    fs.writeFileSync(path.join(ws, 'hello.txt'), 'v1\n');
    spawnSync('git', ['add', '-A'], { cwd: ws });
    spawnSync('git', ['commit', '-m', 'initial commit'], { cwd: ws });

    const client = new StdioMcpClient();
    clients.push(client);

    // 1. Initialize with roots capability
    const initResp = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: { roots: { listChanged: true } },
      clientInfo: { name: 'antigravity-test', version: '1.0.0' },
    });
    const initResult = initResp.result as Record<string, unknown>;
    expect(initResult.protocolVersion).toBe('2025-06-18');
    expect((initResult.serverInfo as Record<string, unknown>).name).toBe('pipegravity');

    // 2. Trigger notifications/initialized and satisfy server's roots/list request
    client.notify('notifications/initialized');
    const rootsReq = await client.waitForServerRequest('roots/list');
    client.respond(rootsReq.id, {
      roots: [{ uri: pathToFileURL(ws).href, name: 'mcp-fixture-web' }],
    });
    await new Promise((r) => setTimeout(r, 80));

    // 3. Verify tools/list metadata
    const toolsResp = await client.request('tools/list');
    const tools = (toolsResp.result as { tools: Array<Record<string, unknown>> }).tools;
    const openTool = tools.find((t) => t.name === 'open_pipegravity');
    expect(openTool).toBeDefined();
    const meta = openTool?._meta as Record<string, unknown>;
    expect((meta.ui as Record<string, unknown>).resourceUri).toBe(
      'ui://pipegravity/app.html',
    );
    const agyMeta = meta['com.google.antigravity/ui'] as {
      entrypoints: Array<{ type: string; title: string }>;
    };
    expect(agyMeta.entrypoints.map((e) => e.type)).toEqual(['aux_pane', 'global']);

    // 4. Verify open_pipegravity resolves workspace from MCP roots/list automatically
    const statusResp = await client.request('tools/call', {
      name: 'open_pipegravity',
      arguments: {},
    });
    const statusResult = statusResp.result as {
      isError: boolean;
      structuredContent: {
        workspace: string;
        stack: { projectName: string; devPort: number };
        preview: { bridgeUrl: string };
      };
    };
    expect(statusResult.isError).toBe(false);
    expect(fs.realpathSync(statusResult.structuredContent.workspace)).toBe(
      fs.realpathSync(ws),
    );
    expect(statusResult.structuredContent.stack.projectName).toBe('mcp-fixture-web');
    expect(statusResult.structuredContent.stack.devPort).toBe(5199);

    // 5. Verify resources/read MIME type, bundle size, and CSP frameDomains
    const readResp = await client.request('resources/read', {
      uri: 'ui://pipegravity/app.html',
    });
    const contents = (
      readResp.result as {
        contents: Array<{
          uri: string;
          mimeType: string;
          text: string;
          _meta: { ui: { csp: { frameDomains: string[] } } };
        }>;
      }
    ).contents;
    expect(contents).toHaveLength(1);
    expect(contents[0].mimeType).toBe('text/html;profile=mcp-app');
    expect(contents[0].text.length).toBeGreaterThan(1000);
    expect(contents[0].text.length).toBeLessThan(2 * 1024 * 1024);
    expect(contents[0]._meta.ui.csp.frameDomains).toContain(
      statusResult.structuredContent.preview.bridgeUrl,
    );

    // 6. Verify Checkpoints save + confirmation-guarded restore
    fs.writeFileSync(path.join(ws, 'hello.txt'), 'v2\n');
    const saveCpResp = await client.request('tools/call', {
      name: 'app_save_checkpoint',
      arguments: { message: 'update hello to v2' },
    });
    expect((saveCpResp.result as { isError: boolean }).isError).toBe(false);

    const listCpResp = await client.request('tools/call', {
      name: 'app_list_checkpoints',
      arguments: { limit: 5 },
    });
    const cpList = (
      listCpResp.result as {
        structuredContent: { checkpoints: Array<{ hash: string; subject: string }> };
      }
    ).structuredContent.checkpoints;
    expect(cpList.length).toBeGreaterThanOrEqual(2);

    const unconfirmedRestore = await client.request('tools/call', {
      name: 'app_restore_checkpoint',
      arguments: { commitHash: cpList[1].hash, confirmed: false },
    });
    expect((unconfirmedRestore.result as { isError: boolean }).isError).toBe(true);

    // 7. Verify Production confirmation guard blocks unconfirmed deploy_prod
    const blockedProd = await client.request('tools/call', {
      name: 'app_run_step',
      arguments: { step: 'deploy_prod', confirmProd: false },
    });
    const blockedRes = blockedProd.result as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    expect(blockedRes.isError).toBe(true);
    expect(blockedRes.content[0].text).toContain('confirmProd: true');

    // Confirming production allows execution
    const confirmedProd = await client.request('tools/call', {
      name: 'app_run_step',
      arguments: { step: 'deploy_prod', confirmProd: true },
    });
    expect((confirmedProd.result as { isError: boolean }).isError).toBe(false);

    // 8. Verify chat-driven configure_pipegravity + resetOverrides
    const cfgResp = await client.request('tools/call', {
      name: 'configure_pipegravity',
      arguments: {
        devPort: 4455,
        stageUrl: 'https://stage.example.org',
      },
    });
    const cfgSnap = (cfgResp.result as {
      isError: boolean;
      structuredContent: {
        hasLocalOverrides: boolean;
        stack: { devPort: number; stageUrl: string };
      };
    }).structuredContent;
    expect((cfgResp.result as { isError: boolean }).isError).toBe(false);
    expect(cfgSnap.hasLocalOverrides).toBe(true);
    expect(cfgSnap.stack.devPort).toBe(4455);
    expect(cfgSnap.stack.stageUrl).toBe('https://stage.example.org');

    const resetResp = await client.request('tools/call', {
      name: 'configure_pipegravity',
      arguments: { resetOverrides: true },
    });
    const resetSnap = (resetResp.result as {
      structuredContent: { hasLocalOverrides: boolean; stack: { devPort: number } };
    }).structuredContent;
    expect(resetSnap.hasLocalOverrides).toBe(false);
    expect(resetSnap.stack.devPort).toBe(5199);

    // 9. Verify safe branch creation via app_manage_branch
    const branchResp = await client.request('tools/call', {
      name: 'app_manage_branch',
      arguments: { action: 'create', branchName: 'feat/chat-onboarding' },
    });
    expect((branchResp.result as { isError: boolean }).isError).toBe(false);
    expect(
      (branchResp.result as { structuredContent: { git: { branch: string } } })
        .structuredContent.git.branch,
    ).toBe('feat/chat-onboarding');
  });

  it('previews a beginner static HTML folder (no package.json, no git) in 1 click and initializes Git via app_init_git', async () => {
    const staticWs = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-static-ws-'));
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-state-'));
    tempDirs.push(staticWs, stateDir);

    fs.writeFileSync(
      path.join(staticWs, 'index.html'),
      '<!doctype html><html><body><h1 id="hero">Hello Static PipeGravity</h1></body></html>',
    );

    const client = new StdioMcpClient({ PLUGIN_DATA: stateDir });
    clients.push(client);

    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'antigravity-static-test', version: '1.0.0' },
    });

    const openResp = await client.request('tools/call', {
      name: 'open_pipegravity',
      arguments: { workspacePath: staticWs },
    });
    const openSnap = (openResp.result as {
      structuredContent: {
        stack: { framework: string };
        git: { isRepo: boolean };
      };
    }).structuredContent;
    expect(openSnap.stack.framework).toBe('static');
    expect(openSnap.git.isRepo).toBe(false);

    // Start 1-click built-in static preview server and fetch proxied HTML with injected bridge
    const startResp = await client.request('tools/call', {
      name: 'app_toggle_preview',
      arguments: { workspacePath: staticWs, action: 'start' },
    });
    const startSnap = (startResp.result as {
      isError: boolean;
      structuredContent: { preview: { running: boolean; bridgeUrl: string } };
    }).structuredContent;
    expect((startResp.result as { isError: boolean }).isError).toBe(false);
    expect(startSnap.preview.running).toBe(true);

    const proxiedRes = await fetch(startSnap.preview.bridgeUrl);
    const proxiedHtml = await proxiedRes.text();
    expect(proxiedHtml).toContain('Hello Static PipeGravity');
    expect(proxiedHtml).toContain('data-pipegravity-bridge="1"');

    // Initialize Git version history in 1 click
    const initGitResp = await client.request('tools/call', {
      name: 'app_init_git',
      arguments: {
        workspacePath: staticWs,
        userName: 'New Builder',
        userEmail: 'newbuilder@example.com',
        createGitignore: true,
      },
    });
    const gitSnap = (initGitResp.result as {
      isError: boolean;
      structuredContent: { git: { isRepo: boolean; hasGitIdentity: boolean; branch: string } };
    }).structuredContent;
    expect((initGitResp.result as { isError: boolean }).isError).toBe(false);
    expect(gitSnap.git.isRepo).toBe(true);
    expect(gitSnap.git.hasGitIdentity).toBe(true);
    expect(gitSnap.git.branch).toBe('main');
  });

  it('reclaims an external local dev port on restart and never persists PLUGIN_ROOT as lastWorkspace', async () => {
    const appWs = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-reclaim-ws-'));
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-reclaim-state-'));
    tempDirs.push(appWs, stateDir);

    // Spawn an external background HTTP server on a random loopback port ("v1-external")
    const externalProc = spawn(
      process.execPath,
      [
        '-e',
        `const http = require('node:http');
         const srv = http.createServer((_req, res) => { res.writeHead(200, {'content-type':'text/html'}); res.end('<h1>v1-external</h1>'); });
         srv.listen(0, '127.0.0.1', () => { console.log('PORT=' + srv.address().port); });`,
      ],
      { cwd: appWs, stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const testPort = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('External server timeout')), 4000);
      externalProc.stdout.on('data', (chunk) => {
        const m = String(chunk).match(/PORT=(\d+)/);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
    });

    try {
      fs.writeFileSync(
        path.join(appWs, 'package.json'),
        JSON.stringify({
          name: 'reclaim-app',
          scripts: {
            dev: `node -e "require('node:http').createServer((_q,r)=>{r.writeHead(200,{'content-type':'text/html'});r.end('<h1>v2-restarted</h1>');}).listen(${testPort},'127.0.0.1')"`,
          },
        }),
      );

      const client = new StdioMcpClient({ PLUGIN_DATA: stateDir });
      clients.push(client);

      await client.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'antigravity-reclaim-test', version: '1.0.0' },
      });

      // Cold resources/read before workspace selection must NOT persist REPO_ROOT (PLUGIN_ROOT) into state
      await client.request('resources/read', { uri: 'ui://pipegravity/app.html' });
      const stateFile = path.join(stateDir, 'pipegravity-state.json');
      if (fs.existsSync(stateFile)) {
        const rawState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        expect(rawState.lastWorkspace).not.toBe(REPO_ROOT);
      }

      await client.request('tools/call', {
        name: 'configure_pipegravity',
        arguments: {
          workspacePath: appWs,
          devPort: testPort,
          devCommand: 'npm run dev',
          restartPreview: false,
        },
      });

      // Verify initial external server is detected (`running: true`, `managedByPlugin: false`)
      const beforeResp = await client.request('tools/call', {
        name: 'app_get_status',
        arguments: { workspacePath: appWs },
      });
      const beforeSnap = (beforeResp.result as {
        structuredContent: {
          preview: { running: boolean; managedByPlugin: boolean; bridgeUrl: string };
        };
      }).structuredContent;
      expect(beforeSnap.preview.running).toBe(true);
      expect(beforeSnap.preview.managedByPlugin).toBe(false);
      expect(await (await fetch(beforeSnap.preview.bridgeUrl)).text()).toContain('v1-external');

      // Explicit restart reclaims `testPort` from external process and launches `v2-restarted`
      const restartResp = await client.request('tools/call', {
        name: 'app_toggle_preview',
        arguments: { workspacePath: appWs, action: 'restart' },
      });
      const restartSnap = (restartResp.result as {
        isError: boolean;
        structuredContent: {
          preview: { running: boolean; managedByPlugin: boolean; bridgeUrl: string };
        };
      }).structuredContent;
      expect((restartResp.result as { isError: boolean }).isError).toBe(false);
      expect(restartSnap.preview.running).toBe(true);
      expect(restartSnap.preview.managedByPlugin).toBe(true);
      expect(await (await fetch(restartSnap.preview.bridgeUrl)).text()).toContain('v2-restarted');

      // Stop cleans up managed server
      await client.request('tools/call', {
        name: 'app_toggle_preview',
        arguments: { workspacePath: appWs, action: 'stop' },
      });
    } finally {
      try {
        externalProc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  });

  it('strictly isolates multiple simultaneous project windows on dedicated proxy ports without cross-project leakage', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-multi-state-'));
    const projA = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-multi-alpha-'));
    const projB = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-multi-beta-'));
    tempDirs.push(stateDir, projA, projB);

    fs.writeFileSync(path.join(projA, 'index.html'), '<!doctype html><h1>Alpha Window Only</h1>');
    fs.writeFileSync(path.join(projB, 'index.html'), '<!doctype html><h1>Beta Window Only</h1>');

    const client = new StdioMcpClient({ PLUGIN_DATA: stateDir });
    clients.push(client);

    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'antigravity-multi-window', version: '1.0.0' },
    });

    // Window 1 opens Project Alpha & starts preview
    const openA = await client.request('tools/call', {
      name: 'open_pipegravity',
      arguments: { workspacePath: projA },
    });
    const snapA1 = (
      openA.result as {
        structuredContent: {
          workspace: string;
          candidateWorkspaces: string[];
          preview: { bridgePort: number; bridgeUrl: string };
        };
      }
    ).structuredContent;

    const startA = await client.request('tools/call', {
      name: 'app_toggle_preview',
      arguments: { workspacePath: projA, action: 'start' },
    });
    const runningA = (
      startA.result as {
        structuredContent: { preview: { running: boolean; bridgePort: number; bridgeUrl: string } };
      }
    ).structuredContent;
    expect(runningA.preview.running).toBe(true);

    // Window 2 opens Project Beta & starts preview simultaneously on the SAME MCP server process
    const openB = await client.request('tools/call', {
      name: 'open_pipegravity',
      arguments: { workspacePath: projB },
    });
    const snapB1 = (
      openB.result as {
        structuredContent: {
          workspace: string;
          candidateWorkspaces: string[];
          preview: { bridgePort: number; bridgeUrl: string };
        };
      }
    ).structuredContent;

    const startB = await client.request('tools/call', {
      name: 'app_toggle_preview',
      arguments: { workspacePath: projB, action: 'start' },
    });
    const runningB = (
      startB.result as {
        structuredContent: { preview: { running: boolean; bridgePort: number; bridgeUrl: string } };
      }
    ).structuredContent;
    expect(runningB.preview.running).toBe(true);

    // 1. Dedicated isolated proxy ports
    expect(runningA.preview.bridgePort).not.toBe(runningB.preview.bridgePort);

    // 2. Strictly 1-window = 1-project: neither window exposes the other project in candidateWorkspaces
    expect(snapA1.candidateWorkspaces).toEqual([fs.realpathSync(projA)]);
    expect(snapB1.candidateWorkspaces).toEqual([fs.realpathSync(projB)]);

    // 3. Both previews serve ONLY their own window's project simultaneously!
    const htmlA = await (await fetch(runningA.preview.bridgeUrl)).text();
    const htmlB = await (await fetch(runningB.preview.bridgeUrl)).text();
    expect(htmlA).toContain('Alpha Window Only');
    expect(htmlA).not.toContain('Beta Window Only');
    expect(htmlB).toContain('Beta Window Only');
    expect(htmlB).not.toContain('Alpha Window Only');

    // 4. Polling Window 1 (`app_get_status` with pinned `workspacePath: projA`) stays strictly on Alpha
    const pollA = await client.request('tools/call', {
      name: 'app_get_status',
      arguments: { workspacePath: projA },
    });
    const polledA = (
      pollA.result as {
        structuredContent: { workspace: string; preview: { running: boolean; bridgeUrl: string } };
      }
    ).structuredContent;
    expect(polledA.workspace).toBe(fs.realpathSync(projA));
    expect(polledA.preview.running).toBe(true);
    expect(polledA.preview.bridgeUrl).toBe(runningA.preview.bridgeUrl);

    // 5. Stopping Beta never stops Alpha!
    await client.request('tools/call', {
      name: 'app_toggle_preview',
      arguments: { workspacePath: projB, action: 'stop' },
    });
    const htmlAAfterBStop = await (await fetch(runningA.preview.bridgeUrl)).text();
    expect(htmlAAfterBStop).toContain('Alpha Window Only');

    await client.request('tools/call', {
      name: 'app_toggle_preview',
      arguments: { workspacePath: projA, action: 'stop' },
    });
  });

  it('handles folderless chats via needs_project_folder + app_create_project, keeps passive polls side-effect-free, and heals renamed folders', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-epoch-state-'));
    const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-epoch-apps-'));
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-fake-home-'));
    tempDirs.push(stateDir, parentDir, fakeHome);

    const oldAppTwo = path.join(parentDir, 'Civic Center');
    const renamedAppTwo = path.join(parentDir, 'Civic.Center-OS');
    fs.mkdirSync(oldAppTwo, { recursive: true });
    fs.writeFileSync(path.join(oldAppTwo, 'index.html'), '<!doctype html><h1>Civic Center Renamed Live</h1>');

    const client = new StdioMcpClient({
      PLUGIN_DATA: stateDir,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
    });
    clients.push(client);

    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'antigravity-zero-touch', version: '1.0.0' },
    });

    // 1. Brand-new folderless chat enters `needs_project_folder` with `suggestedParentDir: null` (never guessing!)
    const unboundResp = await client.request('tools/call', {
      name: 'open_pipegravity',
      arguments: {},
    });
    const unboundSnap = (
      unboundResp.result as {
        structuredContent: {
          workspaceState: string;
          suggestedParentDir: string | null;
          candidateWorkspaces: string[];
        };
      }
    ).structuredContent;
    expect(unboundSnap.workspaceState).toBe('needs_project_folder');
    expect(unboundSnap.suggestedParentDir).toBeNull();
    expect(unboundSnap.candidateWorkspaces).toEqual([]);

    // Refuses to guess parent folder when none exists safely
    const missingParentCreate = await client.request('tools/call', {
      name: 'app_create_project',
      arguments: { projectName: 'Bakery App' },
    });
    expect((missingParentCreate.result as { isError: boolean }).isError).toBe(true);

    // 2. Creating a brand-new project in the user-chosen `parentDir` creates folder, initializes Git & auto-starts preview!
    const createdResp = await client.request('tools/call', {
      name: 'app_create_project',
      arguments: { projectName: 'Bakery App', parentDir },
    });
    const createdSnap = (
      createdResp.result as {
        isError: boolean;
        structuredContent: {
          workspace: string;
          workspaceState: string;
          autoHeal: boolean;
          git: { isRepo: boolean };
          preview: { running: boolean; bridgeUrl: string };
        };
      }
    ).structuredContent;
    expect((createdResp.result as { isError: boolean }).isError).toBe(false);
    expect(createdSnap.workspaceState).toBe('bound');
    expect(createdSnap.autoHeal).toBe(false);
    expect(createdSnap.git.isRepo).toBe(true);
    expect(createdSnap.preview.running).toBe(true);
    expect(await (await fetch(createdSnap.preview.bridgeUrl)).text()).toContain('Bakery App');
    // Verify app_create_project scaffolds lightweight agnostic openspec/ context from day 1
    expect(fs.existsSync(path.join(createdSnap.workspace, 'openspec', 'project.md'))).toBe(true);
    expect(fs.existsSync(path.join(createdSnap.workspace, 'openspec', 'specs'))).toBe(true);
    expect(fs.existsSync(path.join(createdSnap.workspace, 'openspec', 'changes'))).toBe(true);
    expect(
      fs.readFileSync(path.join(createdSnap.workspace, 'openspec', 'project.md'), 'utf8'),
    ).toContain('Bakery App');

    // 3. Chat configures oldAppTwo with its own isolated projectName, prodUrl & autoHeal: true
    const cfgTwo = await client.request('tools/call', {
      name: 'configure_pipegravity',
      arguments: {
        workspacePath: oldAppTwo,
        projectName: 'Civic Center',
        prodUrl: 'https://civic.example.org',
        autoHeal: true,
      },
    });
    const snapTwo = (
      cfgTwo.result as {
        structuredContent: {
          workspace: string;
          autoHeal: boolean;
          stack: { projectName: string; prodUrl: string };
        };
      }
    ).structuredContent;
    expect(snapTwo.workspace).toBe(fs.realpathSync(oldAppTwo));
    expect(snapTwo.autoHeal).toBe(true);
    expect(snapTwo.stack.prodUrl).toBe('https://civic.example.org');

    // 3b. Hardened cross-window isolation: an unbound window (`app_get_status({})` / `open_pipegravity({})`)
    // MUST remain `needs_project_folder` and NEVER be overridden by `oldAppTwo` or `Bakery App`!
    const unboundPoll = await client.request('tools/call', {
      name: 'app_get_status',
      arguments: {},
    });
    const unboundPollSnap = (
      unboundPoll.result as { structuredContent: { workspaceState: string; workspace: string } }
    ).structuredContent;
    expect(unboundPollSnap.workspaceState).toBe('needs_project_folder');
    expect(unboundPollSnap.workspace).toBe('');

    // 4. Passive background poll from Window 1 (`createdSnap.workspace`) stays 100% isolated from Project 2's config & autoHeal!
    const passivePoll = await client.request('tools/call', {
      name: 'app_get_status',
      arguments: { workspacePath: createdSnap.workspace, passive: true },
    });
    const passiveSnap = (
      passivePoll.result as {
        structuredContent: {
          workspace: string;
          autoHeal: boolean;
          stack: { prodUrl: string };
          candidateWorkspaces: string[];
        };
      }
    ).structuredContent;
    expect(passiveSnap.workspace).toBe(createdSnap.workspace);
    expect(passiveSnap.autoHeal).toBe(false);
    expect(passiveSnap.stack.prodUrl).toBe('');
    expect(passiveSnap.candidateWorkspaces).toEqual([createdSnap.workspace]);

    // Verify per-project isolated state file exists under `<PLUGIN_DATA>/projects/<sha256>.json`
    const projectsDir = path.join(stateDir, 'projects');
    expect(fs.existsSync(projectsDir)).toBe(true);
    expect(fs.readdirSync(projectsDir).filter((f) => f.endsWith('.json')).length).toBeGreaterThanOrEqual(1);

    // 5. Rename `Civic Center` -> `Civic.Center-OS` on disk, then switch via `app_set_workspace` using the old path!
    fs.renameSync(oldAppTwo, renamedAppTwo);
    const switchRes = await client.request('tools/call', {
      name: 'app_set_workspace',
      arguments: { workspacePath: oldAppTwo },
    });
    const switchedSnap = (
      switchRes.result as {
        isError: boolean;
        structuredContent: {
          workspace: string;
          healedFrom?: string;
          autoHeal: boolean;
          candidateWorkspaces: string[];
          stack: { projectName: string; prodUrl: string };
          preview: { running: boolean; bridgeUrl: string };
        };
      }
    ).structuredContent;
    expect((switchRes.result as { isError: boolean }).isError).toBe(false);
    expect(switchedSnap.workspace).toBe(fs.realpathSync(renamedAppTwo));
    expect(switchedSnap.healedFrom).toBe(oldAppTwo);
    expect(switchedSnap.stack.projectName).toBe('Civic Center');
    expect(switchedSnap.stack.prodUrl).toBe('https://civic.example.org');
    expect(switchedSnap.autoHeal).toBe(true);
    expect(switchedSnap.preview.running).toBe(true);
    expect(switchedSnap.candidateWorkspaces).toEqual([fs.realpathSync(renamedAppTwo)]);
    expect(await (await fetch(switchedSnap.preview.bridgeUrl)).text()).toContain(
      'Civic Center Renamed Live',
    );

    // 6. Verify UI bundle exposes `app_create_project`, `app_browse_folders`, `pop-btn-change-folder`, centered `pg-preview-cluster`, and NO cross-project `data-switch-ws` or `tab-btn-ship`
    const uiRes = await client.request('resources/read', { uri: 'ui://pipegravity/app.html' });
    const uiHtml = (
      uiRes.result as { contents: Array<{ text: string }> }
    ).contents[0].text;
    expect(uiHtml).toContain('app_create_project');
    expect(uiHtml).toContain('app_browse_folders');
    expect(uiHtml).toContain('pop-btn-change-folder');
    expect(uiHtml).toContain('pop-btn-new-project');
    expect(uiHtml).toContain('set-workspace');
    expect(uiHtml).toContain('pg-preview-cluster');
    expect(uiHtml).toContain('publish-popover');
    expect(uiHtml).toContain('pg-history-item');
    expect(uiHtml).toContain('scope-tab-general');
    expect(uiHtml).toContain('scope-tab-hosting');
    expect(uiHtml).toContain('scope-tab-quality');
    expect(uiHtml).toContain('scope-tab-help');
    expect(uiHtml).not.toContain('data-switch-ws');
    expect(uiHtml).not.toContain('tab-btn-ship');
    expect(uiHtml).not.toContain('panel-publish');
  });

  it('skips PipeGravity plugin repo in mcpRoots to auto-detect Civic.Center-OS, asks confirmation on 2+ open apps, and supports app_browse_folders', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-roots-filter-state-'));
    const appsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-roots-filter-apps-'));
    tempDirs.push(stateDir, appsDir);

    const pluginRepoDir = path.join(appsDir, 'PipeGravity');
    const civicAppDir = path.join(appsDir, 'Civic.Center-OS');
    const secondAppDir = path.join(appsDir, 'Second-App');

    fs.mkdirSync(pluginRepoDir, { recursive: true });
    fs.writeFileSync(path.join(pluginRepoDir, 'plugin.json'), JSON.stringify({ name: 'pipegravity' }));
    fs.writeFileSync(path.join(pluginRepoDir, 'mcp_config.json'), JSON.stringify({ mcpServers: {} }));
    fs.writeFileSync(
      path.join(pluginRepoDir, 'package.json'),
      JSON.stringify({ name: 'pipegravity', scripts: { build: 'node build.mjs' } }),
    );

    fs.mkdirSync(civicAppDir, { recursive: true });
    fs.writeFileSync(path.join(civicAppDir, 'index.html'), '<!doctype html><h1>Civic Center App</h1>');

    fs.mkdirSync(secondAppDir, { recursive: true });
    fs.writeFileSync(path.join(secondAppDir, 'index.html'), '<!doctype html><h1>Second App</h1>');

    let currentRoots = [
      { uri: pathToFileURL(pluginRepoDir).href, name: 'PipeGravity' },
      { uri: pathToFileURL(civicAppDir).href, name: 'Civic.Center-OS' },
    ];

    const client = new StdioMcpClient({ PLUGIN_DATA: stateDir });
    clients.push(client);

    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: { roots: { listChanged: true } },
      clientInfo: { name: 'antigravity-multi-root-test', version: '1.0.0' },
    });

    client.notify('notifications/initialized', {});
    const initRootsReq = await client.waitForServerRequest('roots/list');
    client.respond(initRootsReq.id, { roots: currentRoots });
    await new Promise((r) => setTimeout(r, 50));

    // 1. Clicking `+ PipeGravity` (`open_pipegravity({})`) skips `PipeGravity` plugin repo and detects `Civic.Center-OS`!
    const openPromise1 = client.request('tools/call', {
      name: 'open_pipegravity',
      arguments: {},
    });
    const refreshReq1 = await client.waitForServerRequest('roots/list');
    client.respond(refreshReq1.id, { roots: currentRoots });
    const openResp1 = await openPromise1;
    const snap1 = (
      openResp1.result as {
        structuredContent: {
          workspace: string;
          workspaceState: string;
          preview: { running: boolean };
        };
      }
    ).structuredContent;
    expect(snap1.workspaceState).toBe('bound');
    expect(snap1.workspace).toBe(fs.realpathSync(civicAppDir));
    expect(snap1.preview.running).toBe(true);

    // 2. When ONLY `PipeGravity` plugin repo is open in mcpRoots (e.g. working directly inside PipeGravity itself),
    // `open_pipegravity({})` auto-detects that single valid root (including its openspec/ & checks) instead of dropping to unbound!
    currentRoots = [{ uri: pathToFileURL(pluginRepoDir).href, name: 'PipeGravity' }];
    const openPromise2 = client.request('tools/call', {
      name: 'open_pipegravity',
      arguments: {},
    });
    const refreshReq2 = await client.waitForServerRequest('roots/list');
    client.respond(refreshReq2.id, { roots: currentRoots });
    const openResp2 = await openPromise2;
    const snap2 = (
      openResp2.result as {
        structuredContent: {
          workspace: string;
          workspaceState: string;
          isPluginRepo: boolean;
        };
      }
    ).structuredContent;
    expect(snap2.workspaceState).toBe('bound');
    expect(snap2.workspace).toBe(fs.realpathSync(pluginRepoDir));
    expect(snap2.isPluginRepo).toBe(true);

    // 3. When 2+ real web apps are open simultaneously across windows, `open_pipegravity({})` asks user to confirm in 1 click!
    currentRoots = [
      { uri: pathToFileURL(civicAppDir).href, name: 'Civic.Center-OS' },
      { uri: pathToFileURL(secondAppDir).href, name: 'Second-App' },
    ];
    const openPromise3 = client.request('tools/call', {
      name: 'open_pipegravity',
      arguments: {},
    });
    const refreshReq3 = await client.waitForServerRequest('roots/list');
    client.respond(refreshReq3.id, { roots: currentRoots });
    const openResp3 = await openPromise3;
    const snap3 = (
      openResp3.result as {
        structuredContent: {
          workspaceState: string;
          openIdeProjects: Array<{ workspace: string; projectName: string }>;
        };
      }
    ).structuredContent;
    expect(snap3.workspaceState).toBe('needs_project_folder');
    expect(snap3.openIdeProjects.map((p) => p.workspace)).toEqual([
      fs.realpathSync(civicAppDir),
      fs.realpathSync(secondAppDir),
    ]);

    // 4. Visual folder browser (`app_browse_folders`) returns clickable project entries cleanly
    const browseResp = await client.request('tools/call', {
      name: 'app_browse_folders',
      arguments: { dirPath: appsDir },
    });
    const browseData = (
      browseResp.result as {
        isError: boolean;
        structuredContent: {
          currentDir: string;
          entries: Array<{ name: string; isProject: boolean; isPluginRepo: boolean }>;
        };
      }
    ).structuredContent;
    expect((browseResp.result as { isError: boolean }).isError).toBe(false);
    expect(browseData.currentDir).toBe(fs.realpathSync(appsDir));
    expect(browseData.entries.some((e) => e.name === 'Civic.Center-OS' && e.isProject)).toBe(true);
    expect(browseData.entries.some((e) => e.name === 'PipeGravity' && e.isPluginRepo)).toBe(true);
  });

  it('clones a repository via app_clone_repo and binds the cloned project cleanly', async () => {
    const srcRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-mcp-clone-src-'));
    const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-mcp-clone-dest-'));
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-mcp-clone-state-'));
    tempDirs.push(srcRepo, parentDir, stateDir);

    fs.writeFileSync(path.join(srcRepo, 'index.html'), '<!doctype html><h1>Cloned via MCP</h1>');
    const client = new StdioMcpClient({ PLUGIN_DATA: stateDir });
    clients.push(client);

    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'antigravity-clone-test', version: '1.0.0' },
    });

    // Initialize source repo via app_init_git
    const initResp = await client.request('tools/call', {
      name: 'app_init_git',
      arguments: {
        workspacePath: srcRepo,
        userName: 'MCP Cloner',
        userEmail: 'cloner@example.com',
        createGitignore: false,
      },
    });
    expect((initResp.result as { isError: boolean }).isError).toBe(false);

    // Clone via app_clone_repo
    const cloneResp = await client.request('tools/call', {
      name: 'app_clone_repo',
      arguments: {
        repoUrl: pathToFileURL(srcRepo).href,
        parentDir,
        folderName: 'cloned-mcp-site',
      },
    });
    expect((cloneResp.result as { isError: boolean }).isError).toBe(false);
    const cloneSnap = (
      cloneResp.result as {
        structuredContent: {
          workspace: string;
          workspaceState: string;
          git: { isRepo: boolean };
          stack: { framework: string };
        };
      }
    ).structuredContent;
    expect(cloneSnap.workspaceState).toBe('bound');
    expect(cloneSnap.workspace).toBe(fs.realpathSync(path.join(parentDir, 'cloned-mcp-site')));
    expect(cloneSnap.git.isRepo).toBe(true);
    expect(cloneSnap.stack.framework).toBe('static');

    // Verify bundled UI includes app_clone_repo, stage-gated Publish actions, reload/recheck, and focus preservation
    const uiHtml = fs.readFileSync(path.join(REPO_ROOT, 'ui', 'app.html'), 'utf8');
    expect(uiHtml).toContain('app_clone_repo');
    expect(uiHtml).toContain('PR to GitHub');
    expect(uiHtml).toContain('Deploy to Stage');
    expect(uiHtml).toContain('Promote to Production');
    expect(uiHtml).toContain('Fix preview error');
    expect(uiHtml).toContain('Preview your changes first');
    expect(uiHtml).toContain('Clear &amp; Recheck');
    expect(uiHtml).toMatch(/Opening PR(?:…|\\u2026)/);
    expect(uiHtml).toContain('Commit &amp; Push');
    expect(uiHtml).toContain('app_check_update');
    expect(uiHtml).toContain('app_update_plugin');
    expect(uiHtml).toContain('Fix Locally &amp; Open PR');
    expect(uiHtml).toContain('Sign In to GitHub');
    expect(uiHtml).toContain('plugin-error-banner');
  });

  it('self-heals renamed roots/list URIs automatically and extracts labeled/last deployed cloud URLs', async () => {
    const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-root-heal-'));
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-root-heal-state-'));
    tempDirs.push(parentDir, stateDir);

    const renamedDir = path.join(parentDir, 'Civic.Center-OS');
    fs.mkdirSync(renamedDir, { recursive: true });
    fs.writeFileSync(
      path.join(renamedDir, 'package.json'),
      JSON.stringify({ name: 'civic-center', scripts: { dev: 'vite' } }),
    );
    const oldMissingRoot = path.join(parentDir, 'Civic Center');

    const client = new StdioMcpClient({ PLUGIN_DATA: stateDir });
    clients.push(client);

    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: { roots: { listChanged: true } },
      clientInfo: { name: 'antigravity-root-heal-test', version: '1.0.0' },
    });

    const openPromise = client.request('tools/call', {
      name: 'open_pipegravity',
      arguments: {},
    });
    const rootsReq = await client.waitForServerRequest('roots/list');
    client.respond(rootsReq.id, {
      roots: [{ uri: pathToFileURL(oldMissingRoot).href, name: 'Civic Center' }],
    });
    const openResp = await openPromise;
    const snap = (
      openResp.result as {
        structuredContent: { workspace: string; workspaceState: string };
      }
    ).structuredContent;
    expect(snap.workspaceState).toBe('bound');
    expect(snap.workspace).toBe(fs.realpathSync(renamedDir));

    // Also verify extractDeployedUrlFromLog prefers labeled URLs and takes the LAST cloud URL
    const { extractDeployedUrlFromLog } = await import('../src/server/server.mjs');
    const multiLog = [
      'Uploading build to https://old-preview.web.app',
      'Channel URL (preview): https://new-channel-42.web.app',
      'Docs: https://docs.vercel.app/guide',
    ].join('\n');
    expect(extractDeployedUrlFromLog(multiLog)).toBe('https://new-channel-42.web.app');

    const unlabeledLog = [
      'Previous revision: https://rev-1.run.app',
      'Active revision: https://rev-2.run.app',
    ].join('\n');
    expect(extractDeployedUrlFromLog(unlabeledLog)).toBe('https://rev-2.run.app');

    expect(
      extractDeployedUrlFromLog('Website Draft URL: https://draft-123--demo.netlify.app'),
    ).toBe('https://draft-123--demo.netlify.app');
    expect(
      extractDeployedUrlFromLog('Published worker at https://edge-api.acme.workers.dev'),
    ).toBe('https://edge-api.acme.workers.dev');
    expect(
      extractDeployedUrlFromLog('Live at https://my-svc-prod.up.railway.app and https://demo.onrender.com'),
    ).toBe('https://demo.onrender.com');
  });

  it('persists per-workspace cloud config via configure_pipegravity and injects CLOUDSDK_* env vars strictly per workspace', async () => {
    const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-cloud-ws-a-'));
    const wsB = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-cloud-ws-b-'));
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-cloud-state-'));
    tempDirs.push(wsA, wsB, stateDir);

    fs.writeFileSync(path.join(wsA, 'index.html'), '<h1>Workspace A</h1>\n');
    fs.writeFileSync(path.join(wsB, 'index.html'), '<h1>Workspace B</h1>\n');

    const client = new StdioMcpClient({ PLUGIN_DATA: stateDir });
    clients.push(client);

    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'antigravity-cloud-iso-test', version: '1.0.0' },
    });

    const envEchoCmd =
      'node -e "console.log(JSON.stringify({acct:process.env.CLOUDSDK_CORE_ACCOUNT||\'\',proj:process.env.CLOUDSDK_CORE_PROJECT||\'\',reg:process.env.CLOUDSDK_RUN_REGION||\'\'}))"';

    // Configure Workspace A with university Google account + project + region and export .pipegravity.json
    const cfgA = await client.request('tools/call', {
      name: 'configure_pipegravity',
      arguments: {
        workspacePath: wsA,
        cloud: {
          gcpAccount: 'researcher@ucr.edu',
          gcpProjectId: 'ucr-lab-prod',
          gcpRegion: 'us-west1',
        },
        gates: {
          deployStage: envEchoCmd,
        },
        exportToRepo: true,
        restartPreview: false,
      },
    });
    expect((cfgA.result as { isError: boolean }).isError).toBe(false);
    const snapA = (
      cfgA.result as {
        structuredContent: {
          stack: { cloud: { gcpAccount: string; gcpProjectId: string; gcpRegion: string } };
        };
      }
    ).structuredContent;
    expect(snapA.stack.cloud).toEqual({
      gcpAccount: 'researcher@ucr.edu',
      gcpProjectId: 'ucr-lab-prod',
      gcpRegion: 'us-west1',
      stageService: '',
      prodService: '',
      linkedJobs: [],
      linkedDatabases: [],
      linkedHostingSites: [],
    });

    // Verify .pipegravity.json exported the cloud block
    const exportedJson = JSON.parse(fs.readFileSync(path.join(wsA, '.pipegravity.json'), 'utf8'));
    expect(exportedJson.cloud).toEqual({
      gcpAccount: 'researcher@ucr.edu',
      gcpProjectId: 'ucr-lab-prod',
      gcpRegion: 'us-west1',
    });

    // Configure Workspace B with NO cloud identity, same deployStage echo command
    await client.request('tools/call', {
      name: 'configure_pipegravity',
      arguments: {
        workspacePath: wsB,
        gates: {
          deployStage: envEchoCmd,
        },
        restartPreview: false,
      },
    });

    // Run deploy_stage in Workspace A and Workspace B
    await client.request('tools/call', {
      name: 'app_run_step',
      arguments: { workspacePath: wsA, step: 'deploy_stage' },
    });
    await client.request('tools/call', {
      name: 'app_run_step',
      arguments: { workspacePath: wsB, step: 'deploy_stage' },
    });

    // Poll until both complete
    const waitRunLog = async (ws: string) => {
      for (let i = 0; i < 30; i += 1) {
        const st = await client.request('tools/call', {
          name: 'app_get_status',
          arguments: { workspacePath: ws, passive: true },
        });
        const run = (
          st.result as {
            structuredContent: { currentRun: { status: string; logTail: string } | null };
          }
        ).structuredContent.currentRun;
        if (run && run.status !== 'running') return run.logTail;
        await new Promise((r) => setTimeout(r, 120));
      }
      return '';
    };

    const logA = await waitRunLog(wsA);
    const logB = await waitRunLog(wsB);

    expect(logA).toContain('"acct":"researcher@ucr.edu"');
    expect(logA).toContain('"proj":"ucr-lab-prod"');
    expect(logA).toContain('"reg":"us-west1"');

    // Workspace B must NOT receive Workspace A's CLOUDSDK_* values
    expect(logB).not.toContain('researcher@ucr.edu');
    expect(logB).not.toContain('ucr-lab-prod');

    // Verify app_list_gcloud_resources MCP handler resolves workspace cleanly with zero ReferenceError
    const resCall = await client.request('tools/call', {
      name: 'app_list_gcloud_resources',
      arguments: {
        workspacePath: wsB,
        account: '',
        projectId: '',
      },
    });
    expect((resCall.result as { isError: boolean }).isError).toBe(false);
    const resPayload = (
      resCall.result as {
        structuredContent: { cloudResourcesResult: { ok: boolean; error?: string } };
      }
    ).structuredContent.cloudResourcesResult;
    expect(resPayload.ok).toBe(false);
    expect(resPayload.error).toMatch(/Select a valid Google account/i);

    // Verify bundled UI contains multi-account cloud picker hooks
    const uiHtml = fs.readFileSync(path.join(REPO_ROOT, 'ui', 'app.html'), 'utf8');
    expect(uiHtml).toContain('app_cloud_auth');
    expect(uiHtml).toContain('app_list_gcloud_resources');
    expect(uiHtml).toContain('Google Cloud Account');
    expect(uiHtml).toContain('Add or re-authenticate a Google account');
  });

  it('never attaches blindly to another workspace port, auto-picks a free port in 3100-3999, and cleans up process trees on stop', async () => {
    const { buildPreviewCommandForPort, isPortListening } = await import(
      '../src/server/platform.mjs'
    );

    // 1. Verify framework-aware port flag & PORT env injection
    expect(buildPreviewCommandForPort('npm run dev', 'vite', 3456, 5173)).toEqual({
      command: 'npm run dev -- --port 3456 --strictPort',
      extraEnv: { PORT: '3456' },
    });
    expect(buildPreviewCommandForPort('pnpm run dev', 'vite', 3456, 5173)).toEqual({
      command: 'pnpm run dev --port 3456 --strictPort',
      extraEnv: { PORT: '3456' },
    });
    expect(buildPreviewCommandForPort('npm run dev', 'nextjs', 3456, 3000)).toEqual({
      command: 'npm run dev -- -p 3456',
      extraEnv: { PORT: '3456' },
    });

    // 2. Real multi-project collision test: Project Alpha owns `sharedPort`, Project Beta configures same `sharedPort`
    const wsAlpha = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-port-alpha-'));
    const wsBeta = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-port-beta-'));
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-port-state-'));
    tempDirs.push(wsAlpha, wsBeta, stateDir);

    const sharedPort = await new Promise<number>((resolve) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });

    const alphaScript = path.join(wsAlpha, 'srv.mjs');
    fs.writeFileSync(
      alphaScript,
      `import http from 'node:http';
http.createServer((_req, res) => { res.writeHead(200, {'Content-Type':'text/html'}); res.end('<h1>Project Alpha</h1>'); }).listen(${sharedPort}, '127.0.0.1');
`,
    );
    const betaScript = path.join(wsBeta, 'srv.mjs');
    fs.writeFileSync(
      betaScript,
      `import http from 'node:http';
const port = Number(process.env.PORT || ${sharedPort});
http.createServer((_req, res) => { res.writeHead(200, {'Content-Type':'text/html'}); res.end('<h1>Project Beta on ' + port + '</h1>'); }).listen(port, '127.0.0.1');
`,
    );
    fs.writeFileSync(
      path.join(wsBeta, 'package.json'),
      JSON.stringify({ name: 'beta-app', scripts: { dev: 'node srv.mjs' } }),
    );

    const alphaProc = spawn(process.execPath, [alphaScript], { cwd: wsAlpha, stdio: 'ignore' });
    try {
      // Wait for Alpha to bind `sharedPort`
      for (let i = 0; i < 30; i += 1) {
        if (await isPortListening(sharedPort, 150)) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      expect(await isPortListening(sharedPort, 200)).toBe(true);

      const client = new StdioMcpClient({ PLUGIN_DATA: stateDir });
      clients.push(client);
      await client.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'antigravity-port-collision-test', version: '1.0.0' },
      });

      await client.request('tools/call', {
        name: 'configure_pipegravity',
        arguments: {
          workspacePath: wsBeta,
          devPort: sharedPort,
          devCommand: 'node srv.mjs',
          restartPreview: false,
        },
      });

      // Status for Beta MUST NOT blindly report running=true just because Alpha owns sharedPort
      const statusBefore = (
        (
          await client.request('tools/call', {
            name: 'app_get_status',
            arguments: { workspacePath: wsBeta, passive: true },
          })
        ).result as { structuredContent: { preview: { running: boolean; devPort: number } } }
      ).structuredContent;
      expect(statusBefore.preview.running).toBe(false);

      // Starting Beta auto-picks a collision-free port in 3100-3999 and proxies Beta (not Alpha!)
      const startBeta = (
        (
          await client.request('tools/call', {
            name: 'app_toggle_preview',
            arguments: { workspacePath: wsBeta, action: 'start' },
          })
        ).result as {
          structuredContent: { preview: { running: boolean; devPort: number; bridgeUrl: string } };
        }
      ).structuredContent;
      expect(startBeta.preview.running).toBe(true);
      expect(startBeta.preview.devPort).not.toBe(sharedPort);
      expect(startBeta.preview.devPort).toBeGreaterThanOrEqual(3100);
      expect(startBeta.preview.devPort).toBeLessThanOrEqual(3999);

      const betaHtml = await (await fetch(startBeta.preview.bridgeUrl)).text();
      expect(betaHtml).toContain(`Project Beta on ${startBeta.preview.devPort}`);
      expect(betaHtml).not.toContain('Project Alpha');

      // Stopping Beta kills its process group cleanly and leaves Alpha completely untouched!
      await client.request('tools/call', {
        name: 'app_toggle_preview',
        arguments: { workspacePath: wsBeta, action: 'stop' },
      });
      await new Promise((r) => setTimeout(r, 200));
      expect(await isPortListening(startBeta.preview.devPort, 200)).toBe(false);
      expect(await isPortListening(sharedPort, 200)).toBe(true);
    } finally {
      try {
        alphaProc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  });

  it('safely opens allowlisted workspace files/folders via app_open_in_os and blocks traversal or executables', async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-os-open-'));
    const ws = path.join(parent, 'my-app');
    const stateDir = path.join(parent, 'state');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    tempDirs.push(parent);

    const envFile = path.join(ws, '.env');
    const scriptFile = path.join(ws, 'evil.sh');
    const outsideFile = path.join(parent, 'outside.txt');
    fs.writeFileSync(envFile, 'DEMO_KEY=placeholder\n');
    fs.writeFileSync(scriptFile, '#!/bin/sh\necho nope\n');
    fs.writeFileSync(outsideFile, 'outside\n');

    const client = new StdioMcpClient({
      PLUGIN_DATA: stateDir,
      PIPEGRAVITY_DRY_RUN_OS_OPEN: '1',
    });
    clients.push(client);
    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'antigravity-os-open-test', version: '1.0.0' },
    });

    const folderRes = (
      await client.request('tools/call', {
        name: 'app_open_in_os',
        arguments: { workspacePath: ws, mode: 'folder' },
      })
    ).result as { isError: boolean; structuredContent: { osOpenResult: { ok: boolean; dryRun: boolean } } };
    expect(folderRes.isError).toBe(false);
    expect(folderRes.structuredContent.osOpenResult.ok).toBe(true);
    expect(folderRes.structuredContent.osOpenResult.dryRun).toBe(true);

    const envRes = (
      await client.request('tools/call', {
        name: 'app_open_in_os',
        arguments: { workspacePath: ws, mode: 'file', fileUri: pathToFileURL(envFile).href },
      })
    ).result as { isError: boolean; structuredContent: { osOpenResult: { ok: boolean } } };
    expect(envRes.isError).toBe(false);
    expect(envRes.structuredContent.osOpenResult.ok).toBe(true);

    const traversalRes = (
      await client.request('tools/call', {
        name: 'app_open_in_os',
        arguments: { workspacePath: ws, mode: 'file', fileUri: pathToFileURL(outsideFile).href },
      })
    ).result as { isError: boolean };
    expect(traversalRes.isError).toBe(true);

    const scriptRes = (
      await client.request('tools/call', {
        name: 'app_open_in_os',
        arguments: { workspacePath: ws, mode: 'file', fileUri: pathToFileURL(scriptFile).href },
      })
    ).result as { isError: boolean };
    expect(scriptRes.isError).toBe(true);
  });

  it('resolves workspace and saved cloud defaults cleanly in app_list_gcloud_resources', async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-gcloud-res-'));
    const ws = path.join(parent, 'cloud-app');
    const stateDir = path.join(parent, 'state');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'cloud-app' }));
    tempDirs.push(parent);

    const client = new StdioMcpClient({ PLUGIN_DATA: stateDir });
    clients.push(client);
    await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'antigravity-gcloud-resources-test', version: '1.0.0' },
    });

    // Save workspace-scoped cloud defaults via configure_pipegravity
    await client.request('tools/call', {
      name: 'configure_pipegravity',
      arguments: {
        workspacePath: ws,
        cloud: {
          gcpAccount: 'builder@example.com',
          gcpProjectId: 'demo-project-123',
          gcpRegion: 'INVALID REGION',
        },
        restartPreview: false,
      },
    });

    // Calling app_list_gcloud_resources with only workspacePath must resolve saved cloud defaults
    // without throwing ReferenceError (resolveWorkspace / activeWorkspace / getOrCreateSession).
    // Passing an invalid region triggers deterministic early validation without invoking gcloud CLI.
    const savedRes = (
      await client.request('tools/call', {
        name: 'app_list_gcloud_resources',
        arguments: { workspacePath: ws },
      })
    ).result as {
      isError: boolean;
      structuredContent: {
        cloudResourcesResult: {
          ok: boolean;
          account: string;
          projectId: string;
          region: string;
          error: string;
        };
      };
    };
    expect(savedRes.isError).toBe(false);
    expect(savedRes.structuredContent.cloudResourcesResult.ok).toBe(false);
    expect(savedRes.structuredContent.cloudResourcesResult.account).toBe('builder@example.com');
    expect(savedRes.structuredContent.cloudResourcesResult.projectId).toBe('demo-project-123');
    expect(savedRes.structuredContent.cloudResourcesResult.region).toBe('INVALID REGION');
    expect(savedRes.structuredContent.cloudResourcesResult.error).toContain('Invalid GCP region');

    // Calling app_list_gcloud_resources with no workspacePath (unbound) also handles gracefully
    const unboundRes = (
      await client.request('tools/call', {
        name: 'app_list_gcloud_resources',
        arguments: {},
      })
    ).result as {
      isError: boolean;
      structuredContent: {
        cloudResourcesResult: { ok: boolean; error: string };
      };
    };
    expect(unboundRes.isError).toBe(false);
    expect(unboundRes.structuredContent.cloudResourcesResult.ok).toBe(false);
    expect(unboundRes.structuredContent.cloudResourcesResult.error).toContain('valid Google account');
  });
});
