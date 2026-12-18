// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanWorkspaceSecrets } from '../src/server/secret-scanner.mjs';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-sec-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Pre-Stage Cross-Platform Secret Scanner', () => {
  it('allows .env.example and clean source files', () => {
    const ws = makeTempDir();
    fs.writeFileSync(path.join(ws, '.env.example'), 'API_BASE_URL=https://api.example.com\nAPI_KEY=\n');
    fs.writeFileSync(path.join(ws, 'index.ts'), 'export const answer = 42;\n');

    const result = scanWorkspaceSecrets(ws);
    expect(result.ok).toBe(true);
    expect(result.violations).toHaveLength(0);
  });

  it('blocks .env, .env.local, *.pem, *.tfstate, and service-account*.json files', () => {
    const ws = makeTempDir();
    fs.writeFileSync(path.join(ws, '.env'), 'SECRET=123\n');
    fs.writeFileSync(path.join(ws, '.env.production'), 'SECRET=456\n');
    fs.writeFileSync(path.join(ws, 'cert.pem'), 'cert');
    fs.writeFileSync(path.join(ws, 'terraform.tfstate'), '{}');
    fs.writeFileSync(path.join(ws, 'service-account-staging.json'), '{}');

    const result = scanWorkspaceSecrets(ws);
    expect(result.ok).toBe(false);
    const rules = result.violations.map((v: { rule: string }) => v.rule);
    expect(rules).toContain('dotenv-file');
    expect(rules).toContain('sensitive-extension-pem');
    expect(rules).toContain('sensitive-extension-tfstate');
    expect(rules).toContain('service-account-json');
  });

  it('blocks leaked API tokens in source files without leaking the secret value in output', () => {
    const ws = makeTempDir();
    const fakeAnthropic = ['sk', 'ant', 'api03_SuperSensitiveTokenValue99887766'].join('-');
    const fakeGoogle = 'AIza' + 'SyD99887766554433221100AABBCCDDEEFF';
    const fakeGithub = 'ghp_' + '1234567890abcdefghijklmnopqrstuvwxyzABCD';
    const fakePemHeader = '-----BEGIN ' + 'RSA PRIVATE KEY-----';

    fs.writeFileSync(
      path.join(ws, 'leaked.ts'),
      [
        `const a = "${fakeAnthropic}";`,
        `const g = "${fakeGoogle}";`,
        `const gh = "${fakeGithub}";`,
        `const pem = "${fakePemHeader}";`,
      ].join('\n'),
    );

    const result = scanWorkspaceSecrets(ws);
    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(4);

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('SuperSensitiveTokenValue99887766');
    expect(serialized).not.toContain(fakeGoogle);
    expect(serialized).not.toContain(fakeGithub);
  });

  it('detects AWS, GitLab, Stripe, Slack, HuggingFace, and DB credential URLs while ignoring placeholder passwords', () => {
    const ws = makeTempDir();
    const fakeAws = 'AKIA' + 'IOSFODNN7EXAMPLE';
    const fakeGitlab = 'glpat-' + 'AbCdEf1234567890_xyz';
    const fakeStripe = 'rk_live_' + '1234567890abcdefghij';
    const fakeSlack = 'xoxb-' + '1234567890-abcdefghijkl';
    const fakeHf = 'hf_' + 'AbCdEfGhIjKlMnOpQrStUvWx';
    const fakeDbUrl = 'postgres://' + 'produser:S3cr3tP4ss99@db.internal:5432/app';
    const safePlaceholderDb = 'postgres://user:password@localhost:5432/dev';

    fs.writeFileSync(
      path.join(ws, 'cloud-leaks.ts'),
      [
        `const aws = "${fakeAws}";`,
        `const gl = "${fakeGitlab}";`,
        `const st = "${fakeStripe}";`,
        `const sl = "${fakeSlack}";`,
        `const hf = "${fakeHf}";`,
        `const db = "${fakeDbUrl}";`,
      ].join('\n'),
    );
    fs.writeFileSync(path.join(ws, 'safe-example.ts'), `const localDb = "${safePlaceholderDb}";\n`);

    const result = scanWorkspaceSecrets(ws);
    expect(result.ok).toBe(false);
    const rules = result.violations.map((v) => v.rule);
    expect(rules).toContain('aws-access-key');
    expect(rules).toContain('gitlab-pat');
    expect(rules).toContain('stripe-live-key');
    expect(rules).toContain('slack-token');
    expect(rules).toContain('huggingface-token');
    expect(rules).toContain('db-url-with-password');
    expect(result.violations.some((v) => v.file === 'safe-example.ts')).toBe(false);
  });
});
