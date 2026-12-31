// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  evaluateWorkflowPreflight,
  parseWorkflowRequiredEnv,
} from '../src/server/ci-scaffold.mjs';
import {
  buildWorkflowFixInChatPrompt,
  evaluatePreflightOutcome,
  extractGhActionsRunId,
  isGhWorkflowDispatchCommand,
  parseGhFailedRunLog,
  shouldAutoPollCiRun,
  stripLogAnsi,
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

  it('auto-polls only while a run is active or checks are pending', () => {
    expect(shouldAutoPollCiRun(null)).toBe(false);
    expect(shouldAutoPollCiRun({ stageRun: { status: 'queued' } })).toBe(true);
    expect(shouldAutoPollCiRun({ prodRun: { status: 'in_progress' } })).toBe(true);
    expect(shouldAutoPollCiRun({ ci: { pending: 2 } })).toBe(true);
    expect(
      shouldAutoPollCiRun({
        stageRun: { status: 'completed', conclusion: 'failure' },
        prodRun: { status: 'completed', conclusion: 'success' },
        ci: { pending: 0 },
      }),
    ).toBe(false);
    expect(shouldAutoPollCiRun({ stageRun: { status: 'waiting' } })).toBe(true);
  });

  it('captures last non-empty stderr/help lines when gh prints non-standard CLI output', () => {
    const cliHelp = [
      'Usage: gh run view [<run-id>] [flags]',
      'View a summary of a workflow run.',
      'HTTP 404: Not Found (https://api.github.com/repos/acme/demo/actions/runs/1)',
    ].join('\n');
    const parsed = parseGhFailedRunLog(cliHelp);
    expect(parsed.errorLines.length).toBeGreaterThan(0);
    expect(parsed.summary).toContain('HTTP 404');
  });

  it('detects gh workflow run dispatch commands and extracts run IDs', () => {
    expect(isGhWorkflowDispatchCommand('gh workflow run deploy.yml --ref main -f target=staging')).toBe(true);
    expect(isGhWorkflowDispatchCommand('gcloud run deploy demo --source .')).toBe(false);
    expect(
      extractGhActionsRunId('https://github.com/acme/demo/actions/runs/52855782048\n'),
    ).toBe('52855782048');
    expect(extractGhActionsRunId('no run url yet')).toBe('');
  });

  it('passes effectiveCommand (not undeclared cmd) to isGhWorkflowDispatchCommand in server.mjs', () => {
    const serverSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/server/server.mjs'),
      'utf8',
    );
    expect(serverSrc).toContain('isGhWorkflowDispatchCommand(effectiveCommand)');
    expect(serverSrc).not.toContain('isGhWorkflowDispatchCommand(cmd)');
  });

  it('strips ANSI and literal caret sequences and prefers real ERROR lines over echoed commands', () => {
    const raw = [
      'deploy\tVerify\t2026-12-30T10:00:01Z \x1b[36;1mecho "ERROR: fake echoed error"\x1b[0m',
      'deploy\tVerify\t2026-12-30T10:00:02Z ^[[36;1mRun node check.mjs^[[0m',
      'deploy\tVerify\t2026-12-30T10:00:03Z ::warning::Optional smoke check skipped',
      'deploy\tVerify\t2026-12-30T10:00:04Z \x1b[31mERROR: Missing secret APP_SIGNING_KEY\x1b[0m',
      'deploy\tVerify\t2026-12-30T10:00:05Z ##[error]Process completed with exit code 1.',
    ].join('\n');

    expect(stripLogAnsi('\x1b[36;1mhello^[[0m')).toBe('hello');

    const parsed = parseGhFailedRunLog(raw);
    expect(parsed.errorLines).not.toContain('echo "ERROR: fake echoed error"');
    expect(parsed.errorLines).not.toContain('Optional smoke check skipped');
    expect(parsed.warnings).toEqual(['Optional smoke check skipped']);
    expect(parsed.errorLines[0]).toBe('ERROR: Missing secret APP_SIGNING_KEY');
    expect(parsed.summary).toBe('ERROR: Missing secret APP_SIGNING_KEY');
    expect(parsed.missingSecrets).toEqual(['APP_SIGNING_KEY']);

    const prompt = buildWorkflowFixInChatPrompt({
      workflowName: 'deploy.yml',
      runId: '123',
      runUrl: 'https://github.com/acme/demo/actions/runs/123',
      stepName: parsed.stepName,
      errorLines: parsed.errorLines,
      missingSecrets: parsed.missingSecrets,
      secretsSettingsUrl: 'https://github.com/acme/demo/settings/secrets/actions',
    });
    expect(prompt).toContain('APP_SIGNING_KEY');
    expect(prompt).toContain('https://github.com/acme/demo/settings/secrets/actions');
  });
});
