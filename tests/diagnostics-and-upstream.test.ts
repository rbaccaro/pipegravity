// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearDiagnostics,
  isPluginDiagnosticEntry as isServerPluginDiagnosticEntry,
  readDiagnostics,
  recordDiagnostic,
  sanitizeDiagnosticText,
} from '../src/server/diagnostics.mjs';
import { isPluginDiagnosticEntry as isUiPluginDiagnosticEntry } from '../src/ui/mcp-resilience';
import { buildAgnosticProposalPreview } from '../src/server/upstream-contribute.mjs';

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

    const sanitized = sanitizeDiagnosticText(
      `Failed in /Users/alice/secret-app/index.ts with key ${fakeToken} and ${fakeGh}`,
    );
    expect(sanitized).toContain('~/secret-app/index.ts');
    expect(sanitized).not.toContain('/Users/alice');
    expect(sanitized).not.toContain('TestSecretValue1234567890');
    expect(sanitized).not.toContain(fakeGh);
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

  it('strictly separates user-app runtime errors (e.g. HTTP 5xx) from internal PipeGravity plugin errors', () => {
    const dir = makeTempDir();
    const diagFile = path.join(dir, 'diagnostics.jsonl');

    // Legacy v0.3.8 entries recorded app_runtime_error with source: "ui"
    recordDiagnostic(
      {
        category: 'app_runtime_error',
        source: 'ui',
        message: '[http-5xx] HTTP 500 Internal Server Error on GET /api/bootstrap',
      },
      diagFile,
    );
    recordDiagnostic(
      {
        category: 'app_runtime_error',
        source: 'preview',
        message: '[http-5xx] HTTP 500 Internal Server Error on POST /api/submit',
      },
      diagFile,
    );
    recordDiagnostic(
      {
        category: 'mcp_timeout',
        source: 'ui',
        message: 'MCP error -32001: Request timed out',
      },
      diagFile,
    );
    recordDiagnostic(
      {
        category: 'preview_boot_error',
        source: 'preview',
        message: 'Dev server exited with code 1',
      },
      diagFile,
    );
    recordDiagnostic(
      {
        category: 'step_failure',
        source: 'pipeline',
        message: 'Lint failed (exit 1)',
      },
      diagFile,
    );

    const reportWithoutPluginErrors = readDiagnostics({ limit: 25 }, diagFile);
    expect(reportWithoutPluginErrors.totalCount).toBe(5);
    expect(reportWithoutPluginErrors.pluginErrorsCount).toBe(0);
    expect(reportWithoutPluginErrors.entries.filter((e) => isServerPluginDiagnosticEntry(e))).toHaveLength(0);
    expect(reportWithoutPluginErrors.entries.filter((e) => isUiPluginDiagnosticEntry(e))).toHaveLength(0);

    // Genuine internal plugin errors must still be classified as plugin errors
    recordDiagnostic(
      {
        category: 'ui_error',
        source: 'ui',
        message: 'TypeError: Cannot read properties of undefined',
      },
      diagFile,
    );
    recordDiagnostic(
      {
        category: 'server_error',
        source: 'server',
        message: 'Unhandled RPC exception',
      },
      diagFile,
    );
    recordDiagnostic(
      {
        category: 'proxy_error',
        source: 'proxy',
        message: 'Bridge proxy bind failure',
      },
      diagFile,
    );

    const reportWithPluginErrors = readDiagnostics({ limit: 25 }, diagFile);
    expect(reportWithPluginErrors.pluginErrorsCount).toBe(3);
    expect(reportWithPluginErrors.entries.filter((e) => isServerPluginDiagnosticEntry(e))).toHaveLength(3);
    expect(reportWithPluginErrors.entries.filter((e) => isUiPluginDiagnosticEntry(e))).toHaveLength(3);

    // Transient MCP transport errors tagged ui_error are still suppressed in UI
    expect(
      isUiPluginDiagnosticEntry({
        category: 'ui_error',
        source: 'ui',
        message: 'MCP error -32001: Request timed out',
      }),
    ).toBe(false);
  });
});
