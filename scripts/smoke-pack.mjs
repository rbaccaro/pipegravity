#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ZIP_PATH = path.join(ROOT, 'dist', 'pipegravity.zip');
const SUMS_PATH = path.join(ROOT, 'dist', 'SHA256SUMS.txt');

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`[Smoke Check Failed] ${msg}`);
  }
}

function sha256File(filePath) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

function extractZipCrossPlatform(zipFile, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    const tarRes = spawnSync('tar.exe', ['-xf', zipFile, '-C', destDir], { stdio: 'ignore' });
    if (tarRes.status === 0) return;

    const ps = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipFile.replace(/'/g, "''")}', '${destDir.replace(/'/g, "''")}')`,
      ],
      { stdio: 'inherit' },
    );
    if (ps.status !== 0) throw new Error('Windows zip extraction failed.');
    return;
  }

  const unz = spawnSync('unzip', ['-q', zipFile, '-d', destDir], { stdio: 'ignore' });
  if (unz.status === 0) return;

  const py = spawnSync(
    'python3',
    [
      '-c',
      'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])',
      zipFile,
      destDir,
    ],
    { stdio: 'inherit' },
  );
  if (py.status !== 0) throw new Error('Failed to extract dist/pipegravity.zip.');
}

async function main() {
  assert(fs.existsSync(ZIP_PATH), 'dist/pipegravity.zip missing — run `npm run package` first.');
  assert(fs.existsSync(SUMS_PATH), 'dist/SHA256SUMS.txt missing — run `npm run package` first.');

  const sumsRaw = fs.readFileSync(SUMS_PATH, 'utf8');
  const expectedMatch = sumsRaw.match(/^([a-f0-9]{64})\s+pipegravity\.zip$/m);
  assert(Boolean(expectedMatch), 'pipegravity.zip entry missing from SHA256SUMS.txt.');
  const actualHash = sha256File(ZIP_PATH);
  assert(
    actualHash === expectedMatch[1],
    `SHA-256 mismatch: expected ${expectedMatch[1]}, got ${actualHash}`,
  );

  // Extract outside the repository tree so Node cannot resolve any repo `node_modules`!
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-cold-smoke-'));
  const pluginDir = path.join(sandboxRoot, 'plugin');
  const dataDir = path.join(sandboxRoot, 'data');
  const appsParentDir = path.join(sandboxRoot, 'UserApps');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(appsParentDir, { recursive: true });

  let proc = null;

  try {
    extractZipCrossPlatform(ZIP_PATH, pluginDir);
    assert(
      !fs.existsSync(path.join(pluginDir, 'node_modules')),
      'Extracted zip must contain zero node_modules.',
    );
    const serverEntry = path.join(pluginDir, 'mcp', 'server.mjs');
    assert(fs.existsSync(serverEntry), 'Extracted zip missing mcp/server.mjs.');

    proc = spawn(process.execPath, [serverEntry], {
      cwd: sandboxRoot,
      env: {
        ...process.env,
        PLUGIN_ROOT: pluginDir,
        PLUGIN_DATA: dataDir,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const pending = new Map();
    let seq = 1;
    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      const msg = JSON.parse(trimmed);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const resolve = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    });

    const rpc = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = seq++;
        const t = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timeout on ${method}`));
        }, 10000);
        pending.set(id, (msg) => {
          clearTimeout(t);
          resolve(msg);
        });
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    // 1. Handshake
    const initRes = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'smoke-test', version: '1.0.0' },
    });
    assert(
      initRes.result?.serverInfo?.name === 'pipegravity',
      'Unexpected serverInfo.name on cold zip boot.',
    );

    // 2. Folderless chat safety (`needs_project_folder` instead of `$HOME`)
    const unboundOpen = await rpc('tools/call', {
      name: 'open_pipegravity',
      arguments: {},
    });
    assert(
      unboundOpen.result?.structuredContent?.workspaceState === 'needs_project_folder',
      'Unbound open_pipegravity must enter needs_project_folder mode.',
    );

    // 3. Create brand-new project folder + auto-start live preview
    const createdRes = await rpc('tools/call', {
      name: 'app_create_project',
      arguments: {
        projectName: 'Smoke Bakery',
        parentDir: appsParentDir,
      },
    });
    assert(createdRes.result?.isError === false, 'app_create_project failed.');
    const createdSnap = createdRes.result.structuredContent;
    assert(createdSnap.workspaceState === 'bound', 'Created project must be bound.');
    assert(createdSnap.preview?.running === true, 'Created project preview must auto-start.');

    const statusJson = await (
      await fetch(`${createdSnap.preview.bridgeUrl}/__pipegravity_status__`)
    ).json();
    assert(statusJson.ready === true, '/__pipegravity_status__ must report ready: true.');
    const pageHtml = await (await fetch(createdSnap.preview.bridgeUrl)).text();
    assert(pageHtml.includes('Smoke Bakery'), 'Live preview did not serve created starter page.');
    assert(
      pageHtml.includes('data-pipegravity-bridge="1"'),
      'Bridge script was not injected into live HTML.',
    );

    // 4. Template-aware .env Doctor (optional blank keys stay healthy!)
    fs.writeFileSync(
      path.join(createdSnap.workspace, '.env.example'),
      'PORT=4173\nOPTIONAL_SMTP_HOST=\n',
      'utf8',
    );
    const envInit = await rpc('tools/call', {
      name: 'app_init_env',
      arguments: { workspacePath: createdSnap.workspace },
    });
    const ed = envInit.result?.structuredContent?.envDoctor;
    assert(ed?.healthy === true, 'Optional blank .env keys must report healthy: true.');
    assert(ed?.configuredCount === 2 && ed?.requiredCount === 2, 'Expected 2/2 Ready.');

    // 5. Self-contained UI bundle integrity
    const uiRead = await rpc('resources/read', { uri: 'ui://pipegravity/app.html' });
    const html = uiRead.result?.contents?.[0]?.text || '';
    assert(html.length > 100_000 && html.length < 2 * 1024 * 1024, 'Invalid ui/app.html size.');

    await rpc('tools/call', {
      name: 'app_toggle_preview',
      arguments: { workspacePath: createdSnap.workspace, action: 'stop' },
    });

    console.log(
      `[PipeGravity] Cold-zip E2E smoke test passed (0 node_modules, SHA-256 verified, ${(
        html.length / 1024
      ).toFixed(1)} KiB UI).`,
    );
  } finally {
    if (proc) {
      try {
        proc.stdin.end();
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    fs.rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
