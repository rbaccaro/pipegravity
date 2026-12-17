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
  it('reports missing and empty variable names while guaranteeing zero secret value leakage', () => {
    const ws = makeTempDir();
    const ultraSecretDb = 'postgres://admin:UltraTopSecretPassword_918273@db.internal:5432/prod';
    const ultraSecretJwt = 'jwt_signing_secret_never_expose_me_00112233';

    fs.writeFileSync(
      path.join(ws, '.env.example'),
      [
        '# Required app configuration',
        'DATABASE_URL=',
        'JWT_SECRET=',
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

  it('safely initializes .env from .env.example without overwriting existing .env or exposing values', () => {
    const ws = makeTempDir();
    fs.writeFileSync(path.join(ws, '.env.example'), 'PORT=8080\nSECRET_KEY=\n');

    const created = initEnvFromExample(ws);
    expect(created.ok).toBe(true);
    expect(created.created).toBe(true);
    expect(fs.existsSync(path.join(ws, '.env'))).toBe(true);
    expect(created.envDoctor.configuredCount).toBe(1);
    expect(created.envDoctor.emptyKeys).toEqual(['SECRET_KEY']);

    // Write custom value into .env and ensure repeat calls never overwrite it
    fs.writeFileSync(path.join(ws, '.env'), 'PORT=9000\nSECRET_KEY=top_secret_never_leak\n');
    const second = initEnvFromExample(ws);
    expect(second.ok).toBe(true);
    expect(second.created).toBe(false);
    expect(fs.readFileSync(path.join(ws, '.env'), 'utf8')).toContain('PORT=9000');
    expect(JSON.stringify(second)).not.toContain('top_secret_never_leak');
  });
});
