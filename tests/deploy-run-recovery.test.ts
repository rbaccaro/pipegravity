// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { evaluateWorkflowDispatchGate } from '../src/server/ci-scaffold.mjs';
import {
  buildCancelWorkflowRunArgs,
  findActiveWorkflowRun,
  formatActiveDeployPillText,
  mapGhDeployRunStatus,
  parseGhWorkflowRunCommand,
  resolveDeployWorkflowTarget,
  resolvePublishButtonState,
  summarizeGhRunJobs,
} from '../src/server/connection-model.mjs';

describe('deploy workflow parsing and target resolution', () => {
  it('parses workflow file and --ref from gh workflow run commands', () => {
    expect(
      parseGhWorkflowRunCommand('gh workflow run deploy.yml --ref main -f target=staging'),
    ).toEqual({ file: 'deploy.yml', ref: 'main' });

    expect(
      parseGhWorkflowRunCommand('gh workflow run "ci-deploy.yaml" -r release/v2', 'main'),
    ).toEqual({ file: 'ci-deploy.yaml', ref: 'release/v2' });

    expect(parseGhWorkflowRunCommand('gh workflow run deploy.yml', 'main')).toEqual({
      file: 'deploy.yml',
      ref: 'main',
    });

    expect(parseGhWorkflowRunCommand('gcloud run deploy my-svc --source .', 'main')).toEqual({
      file: '',
      ref: '',
    });
  });

  it('prefers workflows.{stage,prod} and falls back cleanly to gates commands', () => {
    expect(
      resolveDeployWorkflowTarget(
        {
          baseBranch: 'main',
          workflows: { stage: { file: 'stage.yml', ref: 'staging' } },
          gates: { deployStage: 'gh workflow run fallback.yml --ref main' },
        },
        'stage',
      ),
    ).toEqual({ file: 'stage.yml', ref: 'staging', source: 'workflows' });

    expect(
      resolveDeployWorkflowTarget(
        {
          baseBranch: 'main',
          gates: { deployStage: 'gh workflow run deploy.yml --ref main -f target=staging' },
        },
        'stage',
      ),
    ).toEqual({ file: 'deploy.yml', ref: 'main', source: 'gate' });

    expect(
      resolveDeployWorkflowTarget(
        {
          baseBranch: 'main',
          gates: { deployProd: 'npm run deploy:prod' },
        },
        'prod',
      ),
    ).toEqual({ file: '', ref: '', source: 'none' });
  });
});

describe('duplicate deploy prevention & active run recovery', () => {
  it('(a) blocks a second deploy click when a run is active on GitHub', () => {
    const active = findActiveWorkflowRun([
      { databaseId: 101, status: 'completed', url: 'https://github.com/org/repo/actions/runs/101' },
      { databaseId: 102, status: 'in_progress', url: 'https://github.com/org/repo/actions/runs/102' },
    ]);
    expect(active?.databaseId).toBe(102);

    const btn = resolvePublishButtonState({
      stepLabel: 'Run',
      runningLabel: 'Deploying…',
      allowed: true,
      running: Boolean(active),
      elapsedSec: 75,
      runUrl: active?.url || '',
    });
    expect(btn.state).toBe('running');
    expect(btn.disabled).toBe(true);
    expect(btn.badge).toBe('Running');
    expect(btn.label).toContain('Deploying…');
  });

  it('(b) recovers an active run job/step summary into status pill and log lines', () => {
    const summary = summarizeGhRunJobs([
      {
        name: 'Stage Deploy',
        status: 'in_progress',
        steps: [
          { name: 'Checkout', status: 'completed', conclusion: 'success' },
          { name: 'Build & push image', status: 'in_progress' },
          { name: 'Apply DB patches', status: 'queued' },
        ],
      },
    ]);
    expect(summary.activeStepName).toBe('Build & push image');
    expect(summary.completedSteps).toBe(1);
    expect(summary.totalSteps).toBe(3);
    expect(summary.stepLines).toEqual([
      '✓ Checkout',
      '◌ Build & push image (in_progress)',
      '○ Apply DB patches (pending)',
    ]);

    expect(
      formatActiveDeployPillText({
        databaseId: 52886211645,
        status: 'in_progress',
        activeStepName: summary.activeStepName,
      }),
    ).toBe('Deploying… (Run #52886211645 · Build & push image)');
  });

  it('(c) transitions cleanly between running, passed, failed, and cancelled', () => {
    expect(mapGhDeployRunStatus({ status: 'queued' })).toBe('running');
    expect(mapGhDeployRunStatus({ status: 'in_progress' })).toBe('running');
    expect(mapGhDeployRunStatus({ status: 'completed', conclusion: 'success' })).toBe('passed');
    expect(mapGhDeployRunStatus({ status: 'completed', conclusion: 'failure' })).toBe('failed');
    expect(mapGhDeployRunStatus({ status: 'completed', conclusion: 'timed_out' })).toBe('failed');
    expect(mapGhDeployRunStatus({ status: 'completed', conclusion: 'cancelled' })).toBe('cancelled');
    expect(mapGhDeployRunStatus(null)).toBe('idle');
  });

  it('validates numeric IDs for safe gh run cancel argv', () => {
    expect(buildCancelWorkflowRunArgs('52886211645')).toEqual({
      ok: true,
      args: ['run', 'cancel', '52886211645'],
    });
    expect(buildCancelWorkflowRunArgs('123; rm -rf /').ok).toBe(false);
    expect(buildCancelWorkflowRunArgs('').ok).toBe(false);
  });

  it('rejects duplicate dispatch in evaluateWorkflowDispatchGate when stage or prod run is active', () => {
    const sha = 'a'.repeat(40);
    const stageBlocked = evaluateWorkflowDispatchGate({
      target: 'stage',
      headSha: sha,
      ciSha: sha,
      ci: { ok: true, ciPassed: true, passed: 3, failed: 0, pending: 0, total: 3 },
      stageRun: { databaseId: 901, status: 'in_progress' },
    });
    expect(stageBlocked.allowed).toBe(false);
    expect(stageBlocked.reason).toContain('#901');
    expect(stageBlocked.reason).toContain('in_progress');

    const prodBlocked = evaluateWorkflowDispatchGate({
      target: 'prod',
      headSha: sha,
      ciSha: sha,
      ci: { ok: true, ciPassed: true, passed: 3, failed: 0, pending: 0, total: 3 },
      hasStage: true,
      stageRun: { status: 'completed', conclusion: 'success', headSha: sha },
      prodRun: { databaseId: 902, status: 'queued' },
      confirmProd: true,
    });
    expect(prodBlocked.allowed).toBe(false);
    expect(prodBlocked.reason).toContain('#902');
    expect(prodBlocked.reason).toContain('queued');
  });
});
