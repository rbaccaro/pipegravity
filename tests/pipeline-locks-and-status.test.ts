// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  aggregatePaginatedCheckRuns,
  buildActiveProcessList,
  classifyMissingRequiredCheckError,
  parseDbPermissionDeniedError,
  parseGhFailedRunLog,
  resolvePrMergeStatusPill,
  resolveStagingLockState,
  stripLogAnsi,
} from '../src/server/connection-model.mjs';

describe('Strict pipeline locks, status pills, pending-process guard & pagination', () => {
  it('locks Deploy to Staging across no checks, in_progress, failure, missing vars, and active process', () => {
    const noChecks = resolveStagingLockState({
      baseBranch: 'main',
      headSha: '1f6d52c6aaaa',
      checkRuns: [],
    });
    expect(noChecks.locked).toBe(true);
    expect(noChecks.reason).toBe('Waiting for main CI to start… (1f6d52c6)');

    const running = resolveStagingLockState({
      baseBranch: 'main',
      headSha: '1f6d52c6aaaa',
      checkRuns: [
        { name: 'lint', status: 'completed', conclusion: 'success' },
        { name: 'types', status: 'completed', conclusion: 'success' },
        { name: 'tests', status: 'in_progress', conclusion: '' },
        { name: 'build', status: 'queued', conclusion: '' },
      ],
    });
    expect(running.locked).toBe(true);
    expect(running.reason).toBe('Waiting for CI on main (2/4 checks passed · running: tests, build)');
    expect(running.runningCheckNames).toEqual(['tests', 'build']);

    const failed = resolveStagingLockState({
      baseBranch: 'main',
      headSha: '1f6d52c6aaaa',
      checkRuns: [
        { name: 'lint', status: 'completed', conclusion: 'success' },
        { name: 'security-scan', status: 'completed', conclusion: 'failure', detailsUrl: 'https://github.com/acme/demo/runs/1' },
      ],
    });
    expect(failed.locked).toBe(true);
    expect(failed.state).toBe('failed');
    expect(failed.reason).toBe('Blocked — security-scan failed on main');
    expect(failed.failedCheckName).toBe('security-scan');

    const missingVars = resolveStagingLockState({
      baseBranch: 'main',
      headSha: '1f6d52c6aaaa',
      checkRuns: [{ name: 'lint', status: 'completed', conclusion: 'success' }],
      missingVars: ['GCP_REGION', 'GCP_PROJECT_ID'],
    });
    expect(missingVars.locked).toBe(true);
    expect(missingVars.reason).toContain('GCP_REGION');

    const busy = resolveStagingLockState({
      baseBranch: 'main',
      headSha: '1f6d52c6aaaa',
      checkRuns: [{ name: 'lint', status: 'completed', conclusion: 'success' }],
      activeProcessLabel: 'PR merge',
    });
    expect(busy.locked).toBe(true);
    expect(busy.reason).toContain('PR merge');

    const ready = resolveStagingLockState({
      baseBranch: 'main',
      headSha: '1f6d52c6aaaa',
      checkRuns: [
        { name: 'lint', status: 'completed', conclusion: 'success' },
        { name: 'tests', status: 'completed', conclusion: 'success' },
      ],
    });
    expect(ready.locked).toBe(false);
    expect(ready.state).toBe('ready');
    expect(ready.reason).toBe('Ready to deploy (1f6d52c6)');
  });

  it('formats PR & Merge status pills across open -> merging -> merged', () => {
    expect(
      resolvePrMergeStatusPill({ prNumber: 77, state: 'open', ciPassed: false, done: 2, total: 5 }).text,
    ).toBe('PR #77 open — CI running (2/5)');
    expect(
      resolvePrMergeStatusPill({ prNumber: 77, state: 'open', ciPassed: true }).text,
    ).toBe('PR #77 ready to merge ✓');
    expect(resolvePrMergeStatusPill({ prNumber: 77, state: 'merging' }).text).toBe('Merging PR #77…');
    expect(
      resolvePrMergeStatusPill({
        prNumber: 77,
        state: 'merged',
        baseBranch: 'main',
        mergeSha: '4d4572e99999',
      }).text,
    ).toBe('PR #77 merged into main (4d4572e9) ✓');
  });

  it('builds the single workspace-scoped activeProcess list', () => {
    const now = Date.parse('2026-12-30T12:02:08Z');
    const list = buildActiveProcessList({
      mergingPr: true,
      prNumber: 42,
      baseBranch: 'main',
      baseSha: 'abcdef123456',
      ciDone: 4,
      ciTotal: 6,
      ciRunning: 2,
      ciUrl: 'https://github.com/acme/demo/actions',
      stageRun: {
        status: 'in_progress',
        url: 'https://github.com/acme/demo/actions/runs/99',
        createdAt: '2026-12-30T12:00:00Z',
        headSha: 'abcdef123456',
      },
      nowMs: now,
    });
    expect(list.map((p) => p.id)).toEqual(['pr_merge', 'base_ci', 'stage_deploy']);
    expect(list[1].progress).toBe('4/6 done');
    expect(list[2].progress).toBe('2m 08s');
  });

  it('aggregates paginated check-runs (> 30 checks) without requiring jq', () => {
    const page1 = {
      check_runs: Array.from({ length: 30 }, (_, i) => ({
        name: `check-${i + 1}`,
        status: 'completed',
        conclusion: 'success',
      })),
    };
    const page2 = {
      check_runs: [
        { name: 'check-31', status: 'completed', conclusion: 'failure', details_url: 'https://example.com/31' },
      ],
    };
    const all = aggregatePaginatedCheckRuns([page1, page2]);
    expect(all.length).toBe(31);
    const lock = resolveStagingLockState({ baseBranch: 'main', headSha: 'deadbeef0000', checkRuns: all });
    expect(lock.locked).toBe(true);
    expect(lock.failedCheckName).toBe('check-31');
  });

  it('strips ANSI escapes and ignores ::warning:: annotations as non-failures', () => {
    expect(stripLogAnsi('\x1b[31mFAIL\x1b[0m ^[[36;1mmsg^[[0m')).toBe('FAIL msg');
    const parsed = parseGhFailedRunLog(
      [
        'job\tstep\t2026-12-30T10:00:01Z ::warning::Optional smoke check skipped',
        'job\tstep\t2026-12-30T10:00:02Z \x1b[31mERROR: Build failed\x1b[0m',
      ].join('\n'),
    );
    expect(parsed.warnings).toEqual(['Optional smoke check skipped']);
    expect(parsed.errorLines).toEqual(['ERROR: Build failed']);
  });

  it('classifies Required check missing as waiting_for_ci while CI is running, and missing_ci_check otherwise', () => {
    const waiting = classifyMissingRequiredCheckError(
      "ERROR: Required check 'Verify Core' is missing on main.",
      {
        baseBranch: 'main',
        headSha: '7572b639aaaa',
        activeCiRun: { status: 'in_progress', url: 'https://github.com/acme/demo/actions/runs/42' },
      },
    );
    expect(waiting.matched).toBe(true);
    expect(waiting.classification).toBe('waiting_for_ci');
    expect(waiting.title).toBe('Waiting for CI — not a code error');
    expect(waiting.runUrl).toBe('https://github.com/acme/demo/actions/runs/42');
    expect(waiting.actionLabel).toBe('Open CI Run');

    const missing = classifyMissingRequiredCheckError(
      "ERROR: Required check 'Verify Core' is missing on main.",
      { baseBranch: 'main', headSha: '7572b639aaaa', activeCiRun: null },
    );
    expect(missing.matched).toBe(true);
    expect(missing.classification).toBe('missing_ci_check');
    expect(missing.message).toContain("No CI run produced 'Verify Core'");

    const other = classifyMissingRequiredCheckError('ERROR: Out of memory');
    expect(other.matched).toBe(false);
    expect(other.classification).toBe('other');
  });

  it('detects PostgreSQL 42501 permission denied errors for inline Fix DB Grant card', () => {
    const tableErr = parseDbPermissionDeniedError('error: permission denied for table schema_patches');
    expect(tableErr).toEqual({
      matched: true,
      kind: 'table',
      target: 'schema_patches',
      code: '42501',
    });

    const schemaErr = parseDbPermissionDeniedError('\x1b[31mERROR: permission denied for schema public\x1b[0m');
    expect(schemaErr).toEqual({
      matched: true,
      kind: 'schema',
      target: 'public',
      code: '42501',
    });

    expect(parseDbPermissionDeniedError('ERROR: connection refused').matched).toBe(false);
  });
});
