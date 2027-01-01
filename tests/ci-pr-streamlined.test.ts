// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildRerunFailedArgs,
  CI_CHECK_CATALOG,
  findActiveWorkflowRun,
  groupCiChecksByRootCause,
  recommendDefaultCiChecks,
} from '../src/server/connection-model.mjs';
import { buildPipegravityCiWorkflow, writePipegravityCiWorkflow } from '../src/server/ci-strategy.mjs';

function makeCommands(overrides: Record<string, string> = {}) {
  return {
    install: 'npm ci',
    lint: '',
    format: '',
    types: '',
    test: '',
    coverage: '',
    build: '',
    bundle: '',
    deadCode: '',
    sast: '',
    i18n: '',
    db: '',
    e2e: '',
    audit: '',
    ...overrides,
  };
}

describe('Streamlined CI & PR helpers and minute-saving workflow defaults', () => {
  it('builds gh run rerun --failed args only and rejects non-numeric IDs', () => {
    const ok = buildRerunFailedArgs('52871845430');
    expect(ok.ok).toBe(true);
    expect(ok.args).toEqual(['run', 'rerun', '52871845430', '--failed']);

    const bad = buildRerunFailedArgs('not-a-number');
    expect(bad.ok).toBe(false);
    expect(bad.args).toEqual([]);
  });

  it('separates real failing checks from aggregator/gate wrappers', () => {
    const grouped = groupCiChecksByRootCause([
      { name: 'lint', status: 'completed', conclusion: 'success' },
      { name: 'typecheck', status: 'completed', conclusion: 'success' },
      { name: 'unit-tests', status: 'completed', conclusion: 'failure', detailsUrl: 'https://example.com/u' },
      { name: 'Gate / Deterministic Verify', status: 'completed', conclusion: 'failure', detailsUrl: 'https://example.com/g' },
      { name: 'e2e', status: 'in_progress', conclusion: '' },
    ]);
    expect(grouped.passed).toBe(2);
    expect(grouped.running).toBe(1);
    expect(grouped.failed).toBe(1);
    expect(grouped.total).toBe(5);
    expect(grouped.realFailures.map((f) => f.name)).toEqual(['unit-tests']);
    expect(grouped.aggregatorFailures.map((f) => f.name)).toEqual(['Gate / Deterministic Verify']);
  });

  it('includes concurrency auto-cancel in generated pipegravity-ci.yml', () => {
    const res = buildPipegravityCiWorkflow({
      strategy: 'standard',
      stackInfo: {
        stack: 'node',
        supported: true,
        packageManager: 'npm',
        reason: '',
        commands: makeCommands({
          lint: 'npm run lint',
          types: 'npm run typecheck',
          test: 'npm test',
          build: 'npm run build',
        }),
      },
      baseBranch: 'main',
    });
    expect(res.ok).toBe(true);
    expect(res.yaml).toContain('concurrency:');
    expect(res.yaml).toContain('cancel-in-progress:');
  });

  it('generates only individually selected CI checks when selectedChecks is passed', () => {
    const res = buildPipegravityCiWorkflow({
      strategy: 'basic',
      selectedChecks: ['lint', 'typecheck', 'secret_scan'],
      stackInfo: {
        stack: 'node',
        supported: true,
        packageManager: 'npm',
        reason: '',
        commands: makeCommands({
          lint: 'npm run lint',
          types: 'npm run typecheck',
          test: 'npm test',
          build: 'npm run build',
          e2e: 'npm run e2e',
          audit: 'npm audit',
        }),
      },
      baseBranch: 'main',
    });
    expect(res.ok).toBe(true);
    expect(res.yaml).toContain('npm run lint');
    expect(res.yaml).toContain('npm run typecheck');
    expect(res.yaml).not.toContain('npm run build');
    expect(res.yaml).not.toContain('npm run e2e');
    expect(res.yaml).not.toContain('npm audit');
    expect(res.yaml).toContain('concurrency:');
  });

  it('includes localization / i18n key parity check only when i18n is selected', () => {
    const withScript = buildPipegravityCiWorkflow({
      strategy: 'basic',
      selectedChecks: ['i18n'],
      stackInfo: {
        stack: 'node',
        supported: true,
        packageManager: 'npm',
        reason: '',
        commands: makeCommands({ i18n: 'npm run check:i18n' }),
      },
      baseBranch: 'main',
    });
    expect(withScript.yaml).toContain('Localization / i18n key parity');
    expect(withScript.yaml).toContain('npm run check:i18n');

    const fallback = buildPipegravityCiWorkflow({
      strategy: 'basic',
      selectedChecks: ['i18n'],
      stackInfo: {
        stack: 'node',
        supported: true,
        packageManager: 'npm',
        reason: '',
        commands: makeCommands(),
      },
      baseBranch: 'main',
    });
    expect(fallback.yaml).toContain('Localization / i18n key parity');
    expect(fallback.yaml).toContain('No locale JSON directory with 2+ files found');
  });

  it('exposes 13 unique general-use checks with no container/Docker/Trivy/SBOM or redundant secret_scan entries', () => {
    const ids = CI_CHECK_CATALOG.map((c) => c.id);
    expect(ids).toHaveLength(13);
    expect(new Set(ids).size).toBe(13);
    expect(ids).not.toContain('secret_scan');
    for (const excluded of ['container', 'docker', 'trivy', 'sbom']) {
      expect(ids).not.toContain(excluded);
    }
  });

  it('generates format, coverage, bundle, dead_code, sast, and db checks when selected', () => {
    const withScripts = buildPipegravityCiWorkflow({
      strategy: 'basic',
      selectedChecks: ['format', 'coverage', 'bundle', 'dead_code', 'sast', 'db'],
      stackInfo: {
        stack: 'node',
        supported: true,
        packageManager: 'npm',
        reason: '',
        commands: makeCommands({
          format: 'npm run format:check',
          coverage: 'npm run test:coverage',
          bundle: 'npm run check:bundle',
          deadCode: 'npm run check:dead-code',
          sast: 'npm run check:sast',
          db: 'npm run db:test',
        }),
      },
      baseBranch: 'main',
    });
    expect(withScripts.yaml).toContain('npm run format:check');
    expect(withScripts.yaml).toContain('npm run test:coverage');
    expect(withScripts.yaml).toContain('npm run check:bundle');
    expect(withScripts.yaml).toContain('npm run check:dead-code');
    expect(withScripts.yaml).toContain('npm run check:sast');
    expect(withScripts.yaml).toContain('npm run db:test');

    const fallbacks = buildPipegravityCiWorkflow({
      strategy: 'basic',
      selectedChecks: ['format', 'coverage', 'bundle', 'dead_code', 'sast', 'db'],
      stackInfo: {
        stack: 'node',
        supported: true,
        packageManager: 'npm',
        reason: '',
        commands: makeCommands(),
      },
      baseBranch: 'main',
    });
    expect(fallbacks.yaml).toContain('No format check script detected');
    expect(fallbacks.yaml).toContain('No coverage script detected');
    expect(fallbacks.yaml).toContain('No bundle budget script detected');
    expect(fallbacks.yaml).toContain('No dead-code script detected');
    expect(fallbacks.yaml).toContain('No .semgrep config or SAST script detected');
    expect(fallbacks.yaml).toContain('No database check script detected');
  });

  it('recommends fast detected checks by default, puts heavy checks in optional, and hides missing scripts', () => {
    const rec = recommendDefaultCiChecks(
      makeCommands({
        lint: 'npm run lint',
        format: 'npm run format:check',
        types: 'npm run typecheck',
        test: 'npm test',
        build: 'npm run build',
        bundle: 'npm run check:bundle',
        deadCode: 'npm run check:dead-code',
        i18n: 'npm run check:i18n',
        audit: 'npm audit --audit-level=high || true',
        db: 'npm run db:test',
        sast: 'semgrep scan --config .semgrep --error .',
        e2e: 'npm run test:e2e',
      }),
    );
    expect(rec.recommended).toEqual([
      'lint',
      'format',
      'typecheck',
      'test',
      'build',
      'bundle',
      'dead_code',
      'i18n',
      'audit',
    ]);
    expect(rec.optionalHeavy).toEqual(['sast', 'db', 'smoke']);
    expect(rec.missing).toEqual(['coverage']);
  });

  it('warns without overwriting when a coexisting .github/workflows/ci.yml is present', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-dup-ci-'));
    try {
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ scripts: { lint: 'echo lint' } }));
      fs.mkdirSync(path.join(tmp, '.github', 'workflows'), { recursive: true });
      const oldCiPath = path.join(tmp, '.github', 'workflows', 'ci.yml');
      fs.writeFileSync(oldCiPath, 'name: Existing CI\n');

      const res = writePipegravityCiWorkflow(tmp, {
        strategy: 'basic',
        selectedChecks: ['lint'],
        baseBranch: 'main',
      });
      expect(res.ok).toBe(true);
      expect(res.status).toBe('written');
      expect((res as { duplicateWorkflows?: string[] }).duplicateWorkflows).toEqual(['.github/workflows/ci.yml']);
      expect(res.message).toContain('.github/workflows/ci.yml also exists');
      expect(fs.readFileSync(oldCiPath, 'utf8')).toBe('name: Existing CI\n');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detects active workflow runs to block duplicate deploy dispatches', () => {
    expect(findActiveWorkflowRun([{ databaseId: 1, status: 'completed' }])).toBeNull();
    expect(findActiveWorkflowRun([])).toBeNull();
    expect(
      findActiveWorkflowRun([
        { databaseId: 1, status: 'completed' },
        { databaseId: 2, status: 'in_progress', url: 'https://github.com/o/r/actions/runs/2' },
      ]),
    ).toEqual({ databaseId: 2, status: 'in_progress', url: 'https://github.com/o/r/actions/runs/2' });
    expect(findActiveWorkflowRun([{ databaseId: 3, status: 'queued' }])?.databaseId).toBe(3);
  });
});
