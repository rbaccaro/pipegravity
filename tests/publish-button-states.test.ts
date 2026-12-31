// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  formatElapsedTimer,
  resolvePublishButtonState,
} from '../src/server/connection-model.mjs';

describe('Shared 5-state Publish button state machine', () => {
  it('formats elapsed durations consistently', () => {
    expect(formatElapsedTimer(4)).toBe('4s');
    expect(formatElapsedTimer(72)).toBe('1m 12s');
    expect(formatElapsedTimer(128)).toBe('2m 08s');
  });

  it('transitions cleanly through blocked -> ready -> running -> succeeded', () => {
    const blocked = resolvePublishButtonState({
      stepLabel: 'Deploy to Staging',
      runningLabel: 'Deploying to Staging…',
      allowed: false,
      blockedReason: 'Waiting for main CI (4/6 done, 2 running)',
    });
    expect(blocked.state).toBe('blocked');
    expect(blocked.disabled).toBe(true);
    expect(blocked.reason).toBe('Waiting for main CI (4/6 done, 2 running)');

    const ready = resolvePublishButtonState({
      stepLabel: 'Deploy to Staging',
      runningLabel: 'Deploying to Staging…',
      allowed: true,
    });
    expect(ready.state).toBe('ready');
    expect(ready.disabled).toBe(false);
    expect(ready.label).toBe('Deploy to Staging');

    const running = resolvePublishButtonState({
      stepLabel: 'Deploy to Staging',
      runningLabel: 'Deploying to Staging…',
      allowed: true,
      running: true,
      elapsedSec: 128,
      runUrl: 'https://github.com/acme/demo/actions/runs/42',
    });
    expect(running.state).toBe('running');
    expect(running.disabled).toBe(true);
    expect(running.label).toBe('Deploying to Staging… (2m 08s)');
    expect(running.runUrl).toContain('/actions/runs/42');

    const succeeded = resolvePublishButtonState({
      stepLabel: 'Deploy to Staging',
      runningLabel: 'Deploying to Staging…',
      allowed: true,
      succeeded: true,
      succeededSha: '5787b5a01234567890',
      succeededAt: '2:41 PM',
    });
    expect(succeeded.state).toBe('succeeded');
    expect(succeeded.badge).toBe('5787b5a0 ✓ · 2:41 PM');
    expect(succeeded.canRerun).toBe(true);
  });

  it('transitions running -> failed -> retry and blocks overlapping steps', () => {
    const failed = resolvePublishButtonState({
      stepLabel: 'Deploy to Staging',
      runningLabel: 'Deploying to Staging…',
      allowed: true,
      failed: true,
      errorReason: 'Missing required variable GCP_REGION',
      runUrl: 'https://github.com/acme/demo/actions/runs/99',
    });
    expect(failed.state).toBe('failed');
    expect(failed.disabled).toBe(false);
    expect(failed.canFixInChat).toBe(true);
    expect(failed.canRerun).toBe(true);
    expect(failed.reason).toBe('Missing required variable GCP_REGION');

    const otherRunning = resolvePublishButtonState({
      stepLabel: 'Promote to Production',
      runningLabel: 'Deploying to Production…',
      allowed: true,
      otherStepRunning: true,
      otherStepLabel: 'Staging deploy',
    });
    expect(otherRunning.state).toBe('blocked');
    expect(otherRunning.disabled).toBe(true);
    expect(otherRunning.reason).toContain('Staging deploy');
  });

  it('always emits a non-empty inline reason for blocked states', () => {
    const blockedNoReason = resolvePublishButtonState({
      stepLabel: 'Promote to Production',
      runningLabel: 'Deploying to Production…',
      allowed: false,
      blockedReason: '',
    });
    expect(blockedNoReason.state).toBe('blocked');
    expect(blockedNoReason.reason.length).toBeGreaterThan(0);
  });
});
