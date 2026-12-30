// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkPrTitle,
  fillPrTemplate,
  parseLabelsYaml,
  readPrTemplate,
  readRepoLabels,
  suggestPrLabels,
} from '../src/server/pr-metadata.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'pg-pr-meta-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PR metadata enrichment (pr-metadata.mjs)', () => {
  it('validates Conventional Commit PR titles', () => {
    expect(checkPrTitle('feat(publish): add milestone dropdown')).toEqual({
      ok: true,
      type: 'feat',
      message: 'Valid Conventional Commit (feat)',
    });
    expect(checkPrTitle('fix: handle empty labels').ok).toBe(true);
    expect(checkPrTitle('Update stuff').ok).toBe(false);
  });

  it('parses label names from .github/labels.yml safely without external deps', () => {
    const yaml = `
# Repository labels
- name: "type:feat"
  color: 0e8a16
- name: 'type:fix' # bug fix
  color: d73a4a
- name: area:ui
  color: 1d76db
- name: area:docs
  color: 0075ca
- name: type:feat
  color: 0e8a16
`;
    expect(parseLabelsYaml(yaml)).toEqual(['type:feat', 'type:fix', 'area:ui', 'area:docs']);
  });

  it('suggests only exact allowed labels from .github/labels.yml and never invents labels', () => {
    const allowed = ['type:feat', 'type:fix', 'area:ui', 'area:docs'];
    const matched = suggestPrLabels({
      allowedLabels: allowed,
      title: 'feat(ui): improve layout',
      changedFiles: ['src/ui/app.ts', 'docs/guide.md', 'src/server/api.mjs'],
    });
    expect(matched).toEqual(['type:feat', 'area:ui', 'area:docs']);

    // Title type not present in allowedLabels -> never invented
    expect(
      suggestPrLabels({
        allowedLabels: ['area:ui'],
        title: 'chore: bump deps',
        changedFiles: ['package.json'],
      }),
    ).toEqual([]);
  });

  it('pre-fills required PR template sections (Requirement ID, Risk, Proof, Rollback, Documents changed)', () => {
    const template = [
      '## Requirement ID',
      '<!-- REQ-123 -->',
      '',
      '## Risk',
      '',
      '## Proof',
      '',
      '## Rollback',
      '',
      '## Documents changed',
    ].join('\n');

    const body = fillPrTemplate(template, {
      title: 'feat(auth): REQ-42 harden login',
      branch: 'feat/req-42-login',
      changedFiles: ['src/auth/login.ts', 'docs/security.md'],
    });

    expect(body).toContain('REQ-42');
    expect(body).toContain('High — touches security, auth, rules, migrations, or production deployment paths.');
    expect(body).toContain('2 changed files');
    expect(body).toContain('git revert <merge-sha>');
    expect(body).toContain('`docs/security.md`');
  });

  it('reads .github/pull_request_template.md and .github/labels.yml from disk gracefully', () => {
    const ws = makeTempDir();
    fs.mkdirSync(path.join(ws, '.github'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.github', 'pull_request_template.md'), '## Proof\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.github', 'labels.yml'), '- name: type:docs\n- name: area:docs\n', 'utf8');

    expect(readPrTemplate(ws)).toMatchObject({
      found: true,
      relPath: '.github/pull_request_template.md',
    });
    expect(readRepoLabels(ws)).toMatchObject({
      found: true,
      relPath: '.github/labels.yml',
      labels: ['type:docs', 'area:docs'],
    });

    const emptyWs = makeTempDir();
    expect(readPrTemplate(emptyWs).found).toBe(false);
    expect(readRepoLabels(emptyWs).found).toBe(false);
  });
});
