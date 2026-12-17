// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initEnvFromExample, runEnvDoctor } from '../src/server/env-doctor.mjs';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-env-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Zero-Knowledge Env Doctor', () => {
  it('flags missing and required-empty keys while guaranteeing zero secret value leakage', () => {
    const ws = makeTempDir();
    const ultraSecretDb = 'postgres://admin:UltraTopSecretPassword_918273@db.internal:5432/prod';
    const ultraSecretJwt = 'jwt_signing_secret_never_expose_me_00112233';

    fs.writeFileSync(
      path.join(ws, '.env.example'),
      [
        '# Required database & auth',
        'DATABASE_URL=',
        'JWT_SECRET=',
        '# Required value in local dev',
        'EMPTY_VAR=',
        'MISSING_API_KEY=',
      ].join('\n'),
    );

    fs.writeFileSync(
      path.join(ws, '.env'),
      [
        `DATABASE_URL="${ultraSecretDb}"`,
        'EMPTY_VAR=""',
        'LOCAL_ONLY_FLAG=enabled_value_xyz',
      ].join('\n'),
    );

    fs.writeFileSync(
      path.join(ws, '.env.local'),
      `export JWT_SECRET='${ultraSecretJwt}'\n`,
    );

    const report = runEnvDoctor(ws);
    expect(report.hasExample).toBe(true);
    expect(report.exampleFile).toBe('.env.example');
    expect(report.requiredCount).toBe(4);
    expect(report.configuredCount).toBe(2);
    expect(report.missingKeys).toEqual(['MISSING_API_KEY']);
    expect(report.emptyKeys).toEqual(['EMPTY_VAR']);
    expect(report.extraKeys).toEqual(['LOCAL_ONLY_FLAG']);
    expect(report.healthy).toBe(false);

    // Confirm zero secret values exist anywhere in serialized output
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('UltraTopSecretPassword_918273');
    expect(serialized).not.toContain(ultraSecretDb);
    expect(serialized).not.toContain(ultraSecretJwt);
    expect(serialized).not.toContain('enabled_value_xyz');
  });

  it('treats optional blank keys in .env.example (20 set + 9 optional blank) as 29/29 Ready (healthy: true) and syncs newly added keys safely', () => {
    const ws = makeTempDir();
    const lines: string[] = [];
    for (let i = 1; i <= 20; i += 1) {
      lines.push(`APP_DEFAULT_${i}=default_val_${i}`);
    }
    const optionalKeys = [
      'DEFAULT_ORG_SLUG',
      'BOOTSTRAP_OPERATOR_EMAIL',
      'GCS_BUCKET',
      'SMTP_HOST',
      'SMTP_USER',
      'SMTP_PASS',
      'RESEND_API_KEY',
      'VITE_DEFAULT_ORG_SLUG',
      'VITE_MEDIA_BASE_URL',
    ];
    for (const k of optionalKeys) {
      lines.push(`${k}=`);
    }
    fs.writeFileSync(path.join(ws, '.env.example'), `${lines.join('\n')}\n`);

    const created = initEnvFromExample(ws);
    expect(created.ok).toBe(true);
    expect(created.created).toBe(true);
    expect(created.envDoctor.requiredCount).toBe(29);
    expect(created.envDoctor.configuredCount).toBe(29);
    expect(created.envDoctor.setCount).toBe(20);
    expect(created.envDoctor.optionalEmptyKeys).toEqual(optionalKeys);
    expect(created.envDoctor.emptyKeys).toEqual([]);
    expect(created.envDoctor.missingKeys).toEqual([]);
    expect(created.envDoctor.healthy).toBe(true);

    // Put a private secret in .env, add a new key to .env.example, and verify incremental sync appends safely
    fs.appendFileSync(path.join(ws, '.env'), 'SMTP_PASS="private_smtp_secret_999"\n');
    fs.appendFileSync(path.join(ws, '.env.example'), 'NEW_FEATURE_FLAG=true\n');

    const beforeSync = runEnvDoctor(ws);
    expect(beforeSync.missingKeys).toEqual(['NEW_FEATURE_FLAG']);
    expect(beforeSync.healthy).toBe(false);

    const synced = initEnvFromExample(ws);
    expect(synced.ok).toBe(true);
    expect(synced.created).toBe(false);
    expect(synced.syncedCount).toBe(1);
    expect(synced.envDoctor.healthy).toBe(true);
    expect(synced.envDoctor.configuredCount).toBe(30);
    expect(fs.readFileSync(path.join(ws, '.env'), 'utf8')).toContain('private_smtp_secret_999');
    expect(fs.readFileSync(path.join(ws, '.env'), 'utf8')).toContain('NEW_FEATURE_FLAG=true');
    expect(JSON.stringify(synced)).not.toContain('private_smtp_secret_999');
  });

  it('detects .env keys without .env.example, scans monorepo apps/*, and generates names-only .env.example without secret leakage', () => {
    const ws = makeTempDir();
    const webDir = path.join(ws, 'apps', 'web');
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(
      path.join(webDir, '.env.local'),
      'API_URL=https://api.example.com\nSECRET_TOKEN=super_secret_do_not_copy_42\nEMPTY_KEY=\n',
    );

    const before = runEnvDoctor(ws);
    expect(before.hasExample).toBe(false);
    expect(before.scanSubdir).toBe('apps/web');
    expect(before.envFilesFound).toEqual(['apps/web/.env.local']);
    expect(before.detectedKeyCount).toBe(3);
    expect(before.setCount).toBe(2);
    expect(before.emptyKeys).toEqual(['EMPTY_KEY']);
    expect(before.healthy).toBe(false);
    expect(JSON.stringify(before)).not.toContain('super_secret_do_not_copy_42');

    // Generate names-only .env.example from existing .env.local
    const generated = initEnvFromExample(ws);
    expect(generated.ok).toBe(true);
    expect(generated.syncedCount).toBe(3);
    const exampleContent = fs.readFileSync(path.join(webDir, '.env.example'), 'utf8');
    expect(exampleContent).toContain('API_URL=');
    expect(exampleContent).toContain('SECRET_TOKEN=');
    expect(exampleContent).not.toContain('super_secret_do_not_copy_42');
    expect(exampleContent).not.toContain('https://api.example.com');
  });
});
