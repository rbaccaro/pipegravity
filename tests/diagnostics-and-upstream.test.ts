// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearDiagnostics,
  readDiagnostics,
  recordDiagnostic,
  sanitizeDiagnosticText,
} from '../src/server/diagnostics.mjs';
import {
  buildAgnosticProposalPreview,
  parseExistingIssueSearchJson,
} from '../src/server/upstream-contribute.mjs';
import { loadPersistedState } from '../src/server/detector.mjs';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-diag-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Silent Secret-Safe Diagnostic Ring Buffer & Agnostic Upstream Proposals', () => {
  it('scrubs home paths and live secret tokens and deduplicates repeated error fingerprints', () => {
    const dir = makeTempDir();
    const diagFile = path.join(dir, 'diagnostics.jsonl');

    const fakeToken = ['sk', 'ant', 'api03_TestSecretValue1234567890'].join('-');
    const fakeGh = 'ghp_' + '1234567890abcdefghijklmnopqrstuvwxyzABCD';
    const fakeAws = 'AKIA' + 'IOSFODNN7EXAMPLE';
    const fakeGlpat = 'glpat-' + 'abcdefghij1234567890';
    const fakeSlack = 'xoxb-' + '1234567890-abcdefghij';
    const fakeStripe = 'whsec_' + '1234567890abcdefghij';
    const fakeHf = 'hf_' + 'abcdefghijklmnopqrstuvwxyz1234';
    const fakeDbUrl = 'postgres://' + 'admin:SuperSecret99@db.internal:5432/prod';

    const sanitized = sanitizeDiagnosticText(
      `Failed in /Users/alice/secret-app/index.ts with ${fakeToken} ${fakeGh} ${fakeAws} ${fakeGlpat} ${fakeSlack} ${fakeStripe} ${fakeHf} ${fakeDbUrl}`,
    );
    expect(sanitized).toContain('~/secret-app/index.ts');
    expect(sanitized).not.toContain('/Users/alice');
    expect(sanitized).not.toContain('TestSecretValue1234567890');
    expect(sanitized).not.toContain(fakeGh);
    expect(sanitized).not.toContain(fakeAws);
    expect(sanitized).not.toContain(fakeGlpat);
    expect(sanitized).not.toContain(fakeSlack);
    expect(sanitized).not.toContain(fakeStripe);
    expect(sanitized).not.toContain(fakeHf);
    expect(sanitized).not.toContain('SuperSecret99');
    expect(sanitized).toContain('postgres://[REDACTED]@db.internal:5432/prod');
    expect(sanitized).toContain('[REDACTED_SECRET]');

    // Recording the same logical error twice increments occurrences instead of duplicating
    recordDiagnostic(
      {
        category: 'server_error',
        source: 'rpc',
        message: `Port 5173 failed with ${fakeToken}`,
        stack: 'Error: failed\n  at /Users/alice/app/server.mjs:42:10',
      },
      diagFile,
    );
    recordDiagnostic(
      {
        category: 'server_error',
        source: 'rpc',
        message: `Port 5174 failed with ${fakeToken}`,
        stack: 'Error: failed\n  at /Users/alice/app/server.mjs:42:10',
      },
      diagFile,
    );

    const report = readDiagnostics({ limit: 10 }, diagFile);
    expect(report.totalCount).toBe(1);
    expect(report.pluginErrorsCount).toBe(1);
    expect(report.entries[0].occurrences).toBe(2);
    expect(report.entries[0].message).not.toContain('TestSecretValue1234567890');
    expect(report.entries[0].stack).toContain('~/app/server.mjs');

    clearDiagnostics(diagFile);
    expect(readDiagnostics({ limit: 10 }, diagFile).totalCount).toBe(0);
  });

  it('anonymizes project-specific names and enforces agnostic & additive guardrails in upstream proposals', () => {
    const dir = makeTempDir();
    const diagFile = path.join(dir, 'diagnostics.jsonl');

    recordDiagnostic(
      {
        category: 'preview_boot_error',
        source: 'preview',
        message: 'Turborepo workspace filter missing dev target',
      },
      diagFile,
    );

    const preview = buildAgnosticProposalPreview({
      kind: 'feature',
      title: '[Feature]: Add Turborepo filter auto-detection for AcmeInternalPortal',
      description:
        'When running AcmeInternalPortal in a monorepo, detect turbo.json and support optional workspace package selection for all users.',
      projectName: 'AcmeInternalPortal',
      includeDiagnostics: true,
      diagFilePath: diagFile,
    });

    expect(preview.title).toContain('<project>');
    expect(preview.title).not.toContain('AcmeInternalPortal');
    expect(preview.body).toContain('<project>');
    expect(preview.body).not.toContain('AcmeInternalPortal');
    expect(preview.body).toContain('## Agnostic & Additive Design Guardrails');
    expect(preview.body).toContain('Additive & Non-Restrictive');
    expect(preview.body).toContain('Turborepo workspace filter missing dev target');
  });

  it('compares semver accurately and detects available plugin updates via GitHub Releases API', async () => {
    const { compareSemver, checkForPluginUpdate } = await import('../src/server/updater.mjs');
    expect(compareSemver('0.3.4', '0.3.3')).toBe(1);
    expect(compareSemver('v0.3.3', '0.3.3')).toBe(0);
    expect(compareSemver('0.3.2', '0.3.3')).toBe(-1);

    const mockFetchNew = async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v0.4.0',
          html_url: 'https://github.com/rbaccaro/pipegravity/releases/tag/v0.4.0',
        }),
      }) as Response;

    const avail = await checkForPluginUpdate('0.3.3', { force: true, fetchImpl: mockFetchNew });
    expect(avail.ok).toBe(true);
    expect(avail.updateAvailable).toBe(true);
    expect(avail.latestVersion).toBe('0.4.0');

    const mockFetchSame = async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v0.3.3',
          html_url: 'https://github.com/rbaccaro/pipegravity/releases/tag/v0.3.3',
        }),
      }) as Response;

    const upToDate = await checkForPluginUpdate('0.3.3', { force: true, fetchImpl: mockFetchSame });
    expect(upToDate.ok).toBe(true);
    expect(upToDate.updateAvailable).toBe(false);
  });

  it('filters upstream diagnostics strictly to plugin categories, parses GitHub dedupe search JSON, and defaults autoReportCrashes to false', () => {
    const dir = makeTempDir();
    const diagFile = path.join(dir, 'diagnostics.jsonl');

    recordDiagnostic(
      { category: 'app_runtime_error', source: 'ui', message: 'User app TypeError in Checkout.tsx' },
      diagFile,
    );
    recordDiagnostic(
      { category: 'step_failure', source: 'pipeline', message: 'npm test failed in user repo' },
      diagFile,
    );
    const serverRec = recordDiagnostic(
      { category: 'server_error', source: 'server', message: 'Bridge proxy crashed on EADDRINUSE' },
      diagFile,
    );

    const pluginOnly = readDiagnostics({ limit: 10, pluginOnly: true }, diagFile);
    expect(pluginOnly.entries).toHaveLength(1);
    expect(pluginOnly.entries[0].category).toBe('server_error');

    const preview = buildAgnosticProposalPreview({
      kind: 'bug',
      title: '[Bug]: Proxy crash',
      description: 'Proxy crashed on port conflict',
      includeDiagnostics: true,
      diagFilePath: diagFile,
    });
    expect(preview.primaryFingerprint).toBe(serverRec?.fingerprint);
    expect(preview.body).toContain('Bridge proxy crashed on EADDRINUSE');
    expect(preview.body).not.toContain('Checkout.tsx');
    expect(preview.body).not.toContain('npm test failed in user repo');

    // Fingerprint deduplication JSON parser
    const matched = parseExistingIssueSearchJson(
      JSON.stringify([
        {
          number: 42,
          url: 'https://github.com/rbaccaro/pipegravity/issues/42',
          title: '[Auto-Report][server_error]: Bridge proxy crashed',
        },
      ]),
    );
    expect(matched).toEqual({
      number: 42,
      url: 'https://github.com/rbaccaro/pipegravity/issues/42',
      title: '[Auto-Report][server_error]: Bridge proxy crashed',
    });
    expect(parseExistingIssueSearchJson('[]')).toBeNull();

    // Opt-in autoReportCrashes must strictly default to false (zero telemetry)
    const freshState = loadPersistedState(path.join(dir, 'nonexistent-state.json'));
    expect(freshState.autoReportCrashes).toBe(false);
    expect(freshState.reportedCrashKeys).toEqual([]);
  });

  it('filters out stale diagnostics from older plugin versions after an upgrade and refreshes version on recurrence', () => {
    const dir = makeTempDir();
    const diagFile = path.join(dir, 'diagnostics.jsonl');

    // Record an error on an older plugin version (e.g. v0.3.12)
    recordDiagnostic(
      {
        category: 'ui_error',
        source: 'ui',
        message: 'MCP error 4: [deadline_exceeded] failed to call MCP tool app_cloud_auth',
        version: '0.3.12',
      },
      diagFile,
    );

    // After upgrading to v0.3.13, stale v0.3.12 errors must not surface as active plugin errors
    const afterUpgrade = readDiagnostics({ limit: 15, currentVersion: 'v0.3.13' }, diagFile);
    expect(afterUpgrade.totalCount).toBe(0);
    expect(afterUpgrade.pluginErrorsCount).toBe(0);
    expect(afterUpgrade.staleCount).toBe(1);
    expect(afterUpgrade.entries).toHaveLength(0);

    // Upstream bug proposals on v0.3.13 must not attach stale v0.3.12 stack traces
    const cleanPreview = buildAgnosticProposalPreview({
      kind: 'bug',
      title: '[Bug]: Unrelated UI layout glitch',
      description: 'Button wraps awkwardly on narrow side pane.',
      includeDiagnostics: true,
      version: '0.3.13',
      diagFilePath: diagFile,
    });
    expect(cleanPreview.primaryFingerprint).toBe('');
    expect(cleanPreview.body).not.toContain('app_cloud_auth');

    // Opt-in includeStaleVersions preserves access to historical logs when explicitly requested
    const withStale = readDiagnostics(
      { limit: 15, currentVersion: '0.3.13', includeStaleVersions: true },
      diagFile,
    );
    expect(withStale.totalCount).toBe(1);
    expect(withStale.staleCount).toBe(1);

    // If the same error genuinely recurs on v0.3.13, its version updates and it surfaces again
    recordDiagnostic(
      {
        category: 'ui_error',
        source: 'ui',
        message: 'MCP error 4: [deadline_exceeded] failed to call MCP tool app_cloud_auth',
        version: '0.3.13',
      },
      diagFile,
    );
    const afterRecurrence = readDiagnostics({ limit: 15, currentVersion: '0.3.13' }, diagFile);
    expect(afterRecurrence.totalCount).toBe(1);
    expect(afterRecurrence.pluginErrorsCount).toBe(1);
    expect(afterRecurrence.staleCount).toBe(0);
    expect(afterRecurrence.entries[0].version).toBe('0.3.13');
    expect(afterRecurrence.entries[0].occurrences).toBe(2);

    const recurrencePreview = buildAgnosticProposalPreview({
      kind: 'bug',
      title: '[Bug]: Cloud auth timeout still happening',
      description: 'Reproduced on v0.3.13.',
      includeDiagnostics: true,
      version: '0.3.13',
      diagFilePath: diagFile,
    });
    expect(recurrencePreview.body).toContain('app_cloud_auth');
    expect(recurrencePreview.body).toContain('`v0.3.13`');
  });

  it('fails closed in installLatestPluginUpdate when SHA256SUMS.txt is missing or incomplete', async () => {
    const { installLatestPluginUpdate } = await import('../src/server/updater.mjs');
    const mockFetch = async (url: string) => {
      if (url.includes('/releases/latest')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            tag_name: 'v9.9.9',
            html_url: 'https://github.com/rbaccaro/pipegravity/releases/tag/v9.9.9',
            published_at: '2026-12-18T00:00:00Z',
          }),
        };
      }
      if (url.endsWith('pipegravity.zip')) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
        };
      }
      return { ok: false, status: 404, text: async () => 'Not Found' };
    };

    const res = await installLatestPluginUpdate('0.3.17', {
      targetPluginDir: makeTempDir(),
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(res.ok).toBe(false);
    expect(res.updated).toBe(false);
    expect(res.error).toMatch(/SHA256SUMS\.txt/i);
  });
});
