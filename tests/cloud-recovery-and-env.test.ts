// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  buildCloudRunUpdateEnvArgs,
  isGcloudReauthError,
  isSecretLikeEnvName,
  parseMissingCloudRunEnvVar,
} from '../src/server/connection-model.mjs';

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
});
