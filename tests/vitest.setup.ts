// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Second layer of defense: remove any inherited GIT_* local env vars
// (e.g. GIT_DIR from a linked worktree hook) so tests never mutate the caller's repo.
try {
  const vars = execFileSync('git', ['rev-parse', '--local-env-vars'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
    .split(/\r?\n/)
    .map((v) => v.trim())
    .filter(Boolean);
  for (const name of vars) {
    delete process.env[name];
  }
} catch {
  // Fallback if git is unavailable
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) {
    delete process.env[name];
  }
}

// Default fake `gh` binary for test runs so NO test can accidentally invoke the real `gh`.
// Tests that need custom `gh` behavior override PIPEGRAVITY_GH_BIN themselves.
if (!process.env.PIPEGRAVITY_GH_BIN) {
  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-test-gh-'));
  const fakeGh = path.join(fakeDir, process.platform === 'win32' ? 'gh.cmd' : 'gh');
  const script =
    process.platform === 'win32'
      ? '@echo off\r\nexit /b 1\r\n'
      : '#!/bin/sh\necho "fake-gh: not authenticated in tests" >&2\nexit 1\n';
  fs.writeFileSync(fakeGh, script, 'utf8');
  if (process.platform !== 'win32') fs.chmodSync(fakeGh, 0o755);
  process.env.PIPEGRAVITY_GH_BIN = fakeGh;
}
