// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  evaluateWorkflowPreflight,
  parseWorkflowRequiredEnv,
} from '../src/server/ci-scaffold.mjs';
import {
  buildWorkflowFixInChatPrompt,
  evaluatePreflightOutcome,
  parseGhFailedRunLog,
} from '../src/server/connection-model.mjs';

describe('Deploy workflow pre-flight, failed-log extraction & Fix-in-Chat UX', () => {
  it('parses vars.* and secrets.* from workflow YAML and catches missing names without values', () => {
    const yaml = `
name: Deploy Demo
on:
  workflow_dispatch:
jobs:
  deploy:
    runs-on: ubuntu-latest
    env:
      PROJECT_ID: \${{ vars.GCP_PROJECT_ID }}
      REGION: \${{ vars.GCP_REGION }}
      API_KEY: \${{ secrets.APP_API_KEY }}
      DB_URL: \${{ secrets.DATABASE_URL }}
`;
    const refs = parseWorkflowRequiredEnv(yaml);
    expect(refs.requiredVars).toEqual(['GCP_PROJECT_ID', 'GCP_REGION']);
    expect(refs.requiredSecrets).toEqual(['APP_API_KEY', 'DATABASE_URL']);
    expect(refs.optionalSecrets).toEqual([]);

    const pre = evaluateWorkflowPreflight({
      requiredVars: refs.requiredVars,
      requiredSecrets: refs.requiredSecrets,
      presentVars: ['GCP_PROJECT_ID'],
      presentSecrets: ['APP_API_KEY'],
      repoUrl: 'https://github.com/acme/demo-app',
    });
    expect(pre.ok).toBe(false);
    expect(pre.missingVars).toEqual(['GCP_REGION']);
    expect(pre.missingSecrets).toEqual(['DATABASE_URL']);
    expect(pre.settingsUrl).toBe('https://github.com/acme/demo-app/settings/secrets/actions');
  });

  it('treats smoke-test and if-guarded secrets as optional warnings without blocking deploy', () => {
    const yaml = `
name: Deploy Stage
on:
  workflow_dispatch:
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - name: Deploy
        env:
          PROJECT_ID: \${{ vars.GCP_PROJECT_ID }}
      - name: Optional auth smoke test
        if: \${{ secrets.CUSTOM_OPT_TOKEN != '' }}
        env:
          SMOKE_EMAIL: \${{ secrets.SMOKE_TEST_EMAIL }}
          SMOKE_PASSWORD: \${{ secrets.SMOKE_TEST_PASSWORD }}
          TOKEN: \${{ secrets.CUSTOM_OPT_TOKEN }}
`;
    const refs = parseWorkflowRequiredEnv(yaml);
    expect(refs.requiredVars).toEqual(['GCP_PROJECT_ID']);
    expect(refs.requiredSecrets).toEqual([]);
    expect(refs.optionalSecrets).toEqual([
      'CUSTOM_OPT_TOKEN',
      'SMOKE_TEST_EMAIL',
      'SMOKE_TEST_PASSWORD',
    ]);

    const pre = evaluateWorkflowPreflight({
      requiredVars: refs.requiredVars,
      requiredSecrets: refs.requiredSecrets,
      optionalSecrets: refs.optionalSecrets,
      presentVars: ['GCP_PROJECT_ID'],
      presentSecrets: [],
      repoUrl: 'https://github.com/acme/demo-app',
    });
    expect(pre.ok).toBe(true);
    expect(pre.missingSecrets).toEqual([]);
    expect(pre.missingOptionalSecrets).toEqual([
      'CUSTOM_OPT_TOKEN',
      'SMOKE_TEST_EMAIL',
      'SMOKE_TEST_PASSWORD',
    ]);
  });

  it('blocks dispatch via evaluatePreflightOutcome when required vars/secrets are missing', () => {
    const blocked = evaluatePreflightOutcome({
      isError: true,
      structuredContent: {
        ok: false,
        missingVars: ['GCP_REGION'],
        missingSecrets: ['DATABASE_URL'],
        settingsUrl: 'https://github.com/acme/demo-app/settings/secrets/actions',
      },
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.missingVars).toEqual(['GCP_REGION']);
    expect(blocked.missingSecrets).toEqual(['DATABASE_URL']);
    expect(blocked.settingsUrl).toContain('/settings/secrets/actions');
  });

  it('extracts exact failing job, step, and error line while stripping teardown noise', () => {
    const sampleLog = [
      'deploy\tCheckout\t2026-12-30T10:00:01Z ##[group]Run actions/checkout@v4',
      'deploy\tAuthenticate to Google Cloud\t2026-12-30T10:00:05Z ##[error]google-github-actions/auth failed with: invalid workload_identity_provider',
      'deploy\tAuthenticate to Google Cloud\t2026-12-30T10:00:06Z ERROR: terminating connection due to administrator command (57P01)',
      'deploy\tPost job cleanup\t2026-12-30T10:00:07Z Cleaning up orphan processes',
    ].join('\n');

    const parsed = parseGhFailedRunLog(sampleLog);
    expect(parsed.jobName).toBe('deploy');
    expect(parsed.stepName).toBe('Authenticate to Google Cloud');
    expect(parsed.errorLines).toEqual([
      'google-github-actions/auth failed with: invalid workload_identity_provider',
    ]);
    expect(parsed.summary).toContain('invalid workload_identity_provider');
  });

  it('builds Fix-in-Chat prompt with run URL, failing step, error line, re-trigger, and safety boundary', () => {
    const prompt = buildWorkflowFixInChatPrompt({
      workflowName: 'deploy-stage.yml',
      runId: '987654321',
      runUrl: 'https://github.com/acme/demo-app/actions/runs/987654321',
      jobName: 'deploy',
      stepName: 'Authenticate to Google Cloud',
      errorLines: ['invalid workload_identity_provider'],
      fastCheck: 'npm run lint',
    });

    expect(prompt).toContain('deploy-stage.yml');
    expect(prompt).toContain('987654321');
    expect(prompt).toContain('https://github.com/acme/demo-app/actions/runs/987654321');
    expect(prompt).toContain('Authenticate to Google Cloud');
    expect(prompt).toContain('invalid workload_identity_provider');
    expect(prompt).toContain('AGENTS.md');
    expect(prompt).toContain('.agents/skills/*/SKILL.md');
    expect(prompt).toContain('npm run lint');
    expect(prompt).toContain('gh run rerun 987654321 --failed');
    expect(prompt).toContain('STOP and ask for explicit owner approval');
    expect(prompt).toContain('NEVER read, print, or ask for secret values');
  });
});
