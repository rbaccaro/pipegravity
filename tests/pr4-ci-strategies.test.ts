// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PIPEGRAVITY_CI_MARKER,
  PIPEGRAVITY_CI_REL_PATH,
  buildPipegravityCiWorkflow,
  detectWorkspaceCiStack,
  writePipegravityCiWorkflow,
} from '../src/server/ci-strategy.mjs';

const tempDirs: string[] = [];
function makeTmp(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PR 4 — Agnostic CI Strategy Generator (ci-strategy.mjs)', () => {
  it('generates basic, standard, and strict Node workflows with pinned SHAs and final gate job', () => {
    const dir = makeTmp('pg-ci-node-');
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'demo-app',
        scripts: {
          lint: 'eslint .',
          typecheck: 'tsc --noEmit',
          test: 'vitest run',
          build: 'vite build',
          'test:e2e': 'playwright test',
        },
      }),
    );
    fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}');

    const stack = detectWorkspaceCiStack(dir);
    expect(stack.stack).toBe('node');
    expect(stack.packageManager).toBe('npm');

    const basic = buildPipegravityCiWorkflow({ stackInfo: stack, strategy: 'basic', baseBranch: 'trunk' });
    expect(basic.ok).toBe(true);
    expect(basic.yaml).toContain('branches: ["trunk"]');
    expect(basic.yaml).toContain('npm run lint');
    expect(basic.yaml).toContain('npm run typecheck');
    expect(basic.yaml).toContain('npm run test');
    expect(basic.yaml).not.toContain('npm run build');
    expect(basic.yaml).not.toContain('Secret scan');

    const standard = buildPipegravityCiWorkflow({ stackInfo: stack, strategy: 'standard', baseBranch: 'trunk' });
    expect(standard.yaml).toContain('npm run build');
    expect(standard.yaml).toContain('Secret scan');
    expect(standard.yaml).not.toContain('npm run test:e2e');

    const strict = buildPipegravityCiWorkflow({ stackInfo: stack, strategy: 'strict', baseBranch: 'trunk' });
    expect(strict.yaml).toContain('npm run test:e2e');
    expect(strict.yaml).toContain('Dependency audit');
    expect(strict.yaml).toContain('  gate:');
    expect(strict.yaml).toContain('    needs: [checks]');
    expect(strict.yaml).toContain('    if: always()');

    // Every `uses:` action must be pinned to a 40-char commit SHA
    const usesLines = strict.yaml.split('\n').filter((l) => l.includes('uses:'));
    expect(usesLines.length).toBeGreaterThanOrEqual(2);
    for (const line of usesLines) {
      expect(line).toMatch(/uses:\s+[^@]+@[0-9a-f]{40}\s*$/);
    }

    // Add-ons work on top of basic
    const basicWithAddons = buildPipegravityCiWorkflow({
      stackInfo: stack,
      strategy: 'basic',
      baseBranch: 'trunk',
      addons: { secretScan: true, depAudit: true },
    });
    expect(basicWithAddons.yaml).toContain('Secret scan');
    expect(basicWithAddons.yaml).toContain('Dependency audit');
  });

  it('never falls back to npm for Python, Go, or Rust projects', () => {
    const pyDir = makeTmp('pg-ci-py-');
    fs.writeFileSync(path.join(pyDir, 'pyproject.toml'), '[tool.ruff]\n[tool.mypy]\n[tool.pytest]\n');
    const py = buildPipegravityCiWorkflow({
      stackInfo: detectWorkspaceCiStack(pyDir),
      strategy: 'standard',
      baseBranch: 'develop',
    });
    expect(py.stack).toBe('python');
    expect(py.yaml).toContain('ruff check .');
    expect(py.yaml).toContain('mypy .');
    expect(py.yaml).toContain('pytest');
    expect(py.yaml).not.toContain('npm ');

    const goDir = makeTmp('pg-ci-go-');
    fs.writeFileSync(path.join(goDir, 'go.mod'), 'module example.com/app\n\ngo 1.23\n');
    const go = buildPipegravityCiWorkflow({
      stackInfo: detectWorkspaceCiStack(goDir),
      strategy: 'standard',
      baseBranch: 'main',
    });
    expect(go.stack).toBe('go');
    expect(go.yaml).toContain('go vet ./...');
    expect(go.yaml).toContain('go test ./...');
    expect(go.yaml).toContain('go build ./...');
    expect(go.yaml).not.toContain('npm ');

    const rsDir = makeTmp('pg-ci-rs-');
    fs.writeFileSync(path.join(rsDir, 'Cargo.toml'), '[package]\nname = "demo"\n');
    const rs = buildPipegravityCiWorkflow({
      stackInfo: detectWorkspaceCiStack(rsDir),
      strategy: 'standard',
      baseBranch: 'main',
    });
    expect(rs.stack).toBe('rust');
    expect(rs.yaml).toContain('cargo clippy');
    expect(rs.yaml).toContain('cargo test');
    expect(rs.yaml).toContain('cargo build');
    expect(rs.yaml).not.toContain('npm ');
  });

  it('falls back to keep_existing with a clear message for unsupported stacks', () => {
    const emptyDir = makeTmp('pg-ci-empty-');
    const res = writePipegravityCiWorkflow(emptyDir, { strategy: 'strict', baseBranch: 'main' });
    expect(res.ok).toBe(true);
    expect(res.skipped).toBe(true);
    expect(res.strategy).toBe('keep_existing');
    expect(res.message).toMatch(/unsupported stack/i);
    expect(fs.existsSync(path.join(emptyDir, PIPEGRAVITY_CI_REL_PATH))).toBe(false);
  });

  it('writes only pr-validation.yml, preserves user workflows, and refuses to overwrite hand edits', () => {
    const dir = makeTmp('pg-ci-write-');
    fs.writeFileSync(path.join(dir, 'go.mod'), 'module example.com/svc\n');
    const userWfPath = path.join(dir, '.github/workflows/custom.yml');
    fs.mkdirSync(path.dirname(userWfPath), { recursive: true });
    fs.writeFileSync(userWfPath, 'name: Custom User CI\n');

    const first = writePipegravityCiWorkflow(dir, { strategy: 'basic', baseBranch: 'release' });
    expect(first.ok).toBe(true);
    expect(first.status).toBe('written');
    expect(PIPEGRAVITY_CI_REL_PATH).toBe('.github/workflows/pr-validation.yml');
    expect(fs.readFileSync(userWfPath, 'utf8')).toBe('name: Custom User CI\n');

    const pgWfPath = path.join(dir, PIPEGRAVITY_CI_REL_PATH);
    expect(fs.readFileSync(pgWfPath, 'utf8').startsWith(PIPEGRAVITY_CI_MARKER)).toBe(true);

    // Updating a managed file succeeds
    const updated = writePipegravityCiWorkflow(dir, { strategy: 'standard', baseBranch: 'release' });
    expect(updated.ok).toBe(true);
    expect(updated.status).toBe('written');
    expect(fs.readFileSync(pgWfPath, 'utf8')).toContain('Secret scan');

    // Hand-editing (removing marker) blocks overwrite
    fs.writeFileSync(pgWfPath, 'name: Hand Edited CI\n');
    const refused = writePipegravityCiWorkflow(dir, { strategy: 'strict', baseBranch: 'release' });
    expect(refused.ok).toBe(false);
    expect(refused.status).toBe('refused_hand_edited');
    expect(fs.readFileSync(pgWfPath, 'utf8')).toBe('name: Hand Edited CI\n');
  });
});
