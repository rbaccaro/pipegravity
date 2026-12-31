// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  buildCloudRunUpdateEnvArgs,
  isGcloudReauthError,
  isSecretLikeEnvName,
  parseCloudRunServiceTrace,
  parseMissingCloudRunEnvVar,
  suggestStageAndProdServices,
} from '../src/server/connection-model.mjs';

const REPO_ROOT = path.resolve(__dirname, '..');

describe('Google Cloud re-auth detection and non-secret env var fix guardrails', () => {
  it('detects expired gcloud auth signatures cleanly', () => {
    expect(isGcloudReauthError('ERROR: (gcloud.run.services.list) Reauthentication failed. cannot prompt during non-interactive execution.')).toBe(true);
    expect(isGcloudReauthError('Error: invalid_grant: Token has been expired or revoked.')).toBe(true);
    expect(isGcloudReauthError('ERROR: Refresh token has expired')).toBe(true);
    expect(isGcloudReauthError('Deployment completed successfully.')).toBe(false);
  });

  it('parses missing non-secret env vars and strictly blocks secret-like names', () => {
    const nonSecret = parseMissingCloudRunEnvVar('ERROR: Missing required env var PUBLIC_APP_URL');
    expect(nonSecret.found).toBe(true);
    expect(nonSecret.varName).toBe('PUBLIC_APP_URL');
    expect(nonSecret.isSecret).toBe(false);

    for (const secretName of [
      'APP_SECRET',
      'DB_PASSWORD',
      'GH_TOKEN',
      'STRIPE_API_KEY',
      'DATABASE_URL',
      'SESSION_SECRET',
    ]) {
      expect(isSecretLikeEnvName(secretName)).toBe(true);
      const parsed = parseMissingCloudRunEnvVar(`ERROR: Missing required env var ${secretName}`);
      expect(parsed.found).toBe(true);
      expect(parsed.isSecret).toBe(true);
      expect(parsed.reason).toContain('GitHub Settings');
    }
  });

  it('builds safe argv for non-secret Cloud Run env updates and rejects secrets/newlines', () => {
    const ok = buildCloudRunUpdateEnvArgs({
      service: 'demo-stage',
      projectId: 'demo-proj-123',
      region: 'us-west1',
      name: 'PUBLIC_APP_URL',
      value: 'https://stage.example.com',
    });
    expect(ok.ok).toBe(true);
    expect(ok.args).toEqual([
      'run',
      'services',
      'update',
      'demo-stage',
      '--project=demo-proj-123',
      '--region=us-west1',
      '--update-env-vars=PUBLIC_APP_URL=https://stage.example.com',
      '--quiet',
    ]);

    const blockedSecret = buildCloudRunUpdateEnvArgs({
      service: 'demo-stage',
      projectId: 'demo-proj-123',
      region: 'us-west1',
      name: 'API_KEY',
      value: 'nope',
    });
    expect(blockedSecret.ok).toBe(false);
    expect(blockedSecret.error).toMatch(/secret-like/i);

    const blockedNewline = buildCloudRunUpdateEnvArgs({
      service: 'demo-stage',
      projectId: 'demo-proj-123',
      region: 'us-west1',
      name: 'PUBLIC_APP_URL',
      value: 'https://a.com\nINJECT=1',
    });
    expect(blockedNewline.ok).toBe(false);
    expect(blockedNewline.error).toMatch(/newlines/i);
  });

  it('does not reference undefined buildWorkspaceCloudEnv in server.mjs', () => {
    const serverSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'server', 'server.mjs'), 'utf8');
    expect(serverSrc).not.toContain('buildWorkspaceCloudEnv');
  });

  it('executes app_set_cloudrun_env_var with isolated CLOUDSDK_* env vars and without ReferenceError', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pipegravity-cloud-env-'));
    const wsDir = path.join(tmpRoot, 'ws');
    const binDir = path.join(tmpRoot, 'bin');
    const dataDir = path.join(tmpRoot, 'data');
    const captureFile = path.join(tmpRoot, 'gcloud-capture.json');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    fs.writeFileSync(
      path.join(wsDir, '.pipegravity.json'),
      JSON.stringify({
        projectName: 'demo-app',
        cloud: {
          gcpAccount: 'dev@example.org',
          gcpProjectId: 'demo-proj-123',
          gcpRegion: 'us-west1',
          stageService: 'demo-stage',
        },
      }),
      'utf8',
    );

    const stubScript = path.join(binDir, 'gcloud-stub.mjs');
    fs.writeFileSync(
      stubScript,
      [
        "import fs from 'node:fs';",
        `fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({`,
        '  args: process.argv.slice(2),',
        "  account: process.env.CLOUDSDK_CORE_ACCOUNT || '',",
        "  project: process.env.CLOUDSDK_CORE_PROJECT || '',",
        "  region: process.env.CLOUDSDK_RUN_REGION || '',",
        '}));',
        "console.log('ok');",
      ].join('\n'),
      'utf8',
    );

    const gcloudBin =
      process.platform === 'win32'
        ? path.join(binDir, 'gcloud.cmd')
        : path.join(binDir, 'gcloud');
    if (process.platform === 'win32') {
      fs.writeFileSync(
        gcloudBin,
        `@echo off\r\n"${process.execPath}" "${stubScript}" %*\r\n`,
        'utf8',
      );
    } else {
      fs.writeFileSync(
        gcloudBin,
        `#!/bin/sh\nexec "${process.execPath}" "${stubScript}" "$@"\n`,
        { mode: 0o755 },
      );
    }

    const proc = spawn(process.execPath, [path.join(REPO_ROOT, 'src', 'server', 'server.mjs')], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PIPEGRAVITY_GCLOUD_BIN: gcloudBin,
        PLUGIN_DATA: dataDir,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const pending = new Map<number, (msg: Record<string, unknown>) => void>();
    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      const msg = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const resolve = pending.get(msg.id)!;
        pending.delete(msg.id);
        resolve(msg);
      }
    });

    const request = (id: number, method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        pending.set(id, resolve);
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    try {
      await request(1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'vitest', version: '1.0.0' },
      });

      const res = await request(2, 'tools/call', {
        name: 'app_set_cloudrun_env_var',
        arguments: {
          workspacePath: wsDir,
          name: 'PUBLIC_APP_URL',
          value: 'https://stage.example.com',
        },
      });

      expect(res.error).toBeUndefined();
      const result = res.result as { isError?: boolean; structuredContent?: Record<string, unknown> };
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toEqual({
        ok: true,
        service: 'demo-stage',
        projectId: 'demo-proj-123',
        region: 'us-west1',
        name: 'PUBLIC_APP_URL',
      });

      const captured = JSON.parse(fs.readFileSync(captureFile, 'utf8')) as {
        args: string[];
        account: string;
        project: string;
        region: string;
      };
      expect(captured.account).toBe('dev@example.org');
      expect(captured.project).toBe('demo-proj-123');
      expect(captured.region).toBe('us-west1');
      expect(captured.args).toEqual([
        'run',
        'services',
        'update',
        'demo-stage',
        '--project=demo-proj-123',
        '--region=us-west1',
        '--update-env-vars=PUBLIC_APP_URL=https://stage.example.com',
        '--quiet',
      ]);
    } finally {
      proc.stdin.end();
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          proc.kill('SIGKILL');
          resolve();
        }, 1500);
        proc.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('suggests Staging and Production pair generically from Cloud Run services', () => {
    const pair = suggestStageAndProdServices([
      { name: 'acme-api', region: 'us-west1', url: 'https://acme-api.run.app' },
      { name: 'acme-api-stage', region: 'us-west1', url: 'https://acme-api-stage.run.app' },
    ]);
    expect(pair.hasSuggestion).toBe(true);
    expect(pair.stage?.name).toBe('acme-api-stage');
    expect(pair.prod?.name).toBe('acme-api');
  });

  it('traces non-secret Cloud Run dependencies and ignores secretKeyRef env entries', () => {
    const trace = parseCloudRunServiceTrace({
      metadata: { name: 'demo-stage', labels: { 'cloud.googleapis.com/location': 'us-west1' } },
      status: { url: 'https://demo-stage.run.app' },
      spec: {
        template: {
          metadata: {
            annotations: { 'run.googleapis.com/cloudsql-instances': 'demo-proj:us-west1:demo-db' },
          },
          spec: {
            serviceAccountName: 'runtime@demo-proj.iam.gserviceaccount.com',
            containers: [
              {
                image: 'us-west1-docker.pkg.dev/demo-proj/app/web:1f6d52c6',
                env: [
                  { name: 'PGDATABASE', value: 'demo_stage_db' },
                  { name: 'API_KEY', valueFrom: { secretKeyRef: { name: 'api-key', key: 'latest' } } },
                ],
              },
            ],
          },
        },
      },
    });
    expect(trace.ok).toBe(true);
    expect(trace.service).toBe('demo-stage');
    expect(trace.cloudSqlInstances).toEqual(['demo-proj:us-west1:demo-db']);
    expect(trace.databaseName).toBe('demo_stage_db');
    expect(trace.runtimeServiceAccount).toBe('runtime@demo-proj.iam.gserviceaccount.com');
    expect(trace.imageTag).toBe('1f6d52c6');
  });
});
