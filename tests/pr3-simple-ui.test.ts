// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CI_STRATEGY_OPTIONS,
  getCliInstallCommand,
  parseGhDeviceLoginOutput,
  resolvePublishNextAction,
} from '../src/server/connection-model.mjs';
import {
  cancelGithubWebLogin,
  getGithubWebLoginStatus,
  startGithubWebLogin,
} from '../src/server/git-ops.mjs';

const tempDirs: string[] = [];
afterEach(() => {
  cancelGithubWebLogin();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PR 3 — Simple UI, Device-Code Login & OS Install Helpers', () => {
  it('parses GitHub one-time device code, URL, and workflow scope cleanly', () => {
    const sample =
      '! First copy your one-time code: A1B2-C3D4\n' +
      'Press Enter to open https://github.com/login/device in your browser...\n' +
      'Requesting scopes: repo, read:org, workflow\n';
    const parsed = parseGhDeviceLoginOutput(sample);
    expect(parsed.code).toBe('A1B2-C3D4');
    expect(parsed.verificationUrl).toBe('https://github.com/login/device');
    expect(parsed.hasWorkflowScope).toBe(true);
  });

  it('strips ANSI escapes and handles incomplete output safely', () => {
    const parsed = parseGhDeviceLoginOutput('\x1b[1m9Z8Y-7X6W\x1b[0m');
    expect(parsed.code).toBe('9Z8Y-7X6W');
    expect(parsed.verificationUrl).toBe('');
    expect(parsed.hasWorkflowScope).toBe(false);
  });

  it('returns OS-specific install commands for gh and gcloud', () => {
    expect(getCliInstallCommand('gh', 'darwin').command).toBe('brew install gh');
    expect(getCliInstallCommand('gh', 'win32').command).toBe('winget install --id GitHub.cli');
    expect(getCliInstallCommand('gh', 'linux').command).toBe('sudo apt install gh');

    expect(getCliInstallCommand('gcloud', 'darwin').command).toBe('brew install --cask google-cloud-sdk');
    expect(getCliInstallCommand('gcloud', 'win32').command).toBe('winget install Google.CloudSDK');
    expect(getCliInstallCommand('gcloud', 'linux').command).toBe('curl https://sdk.cloud.google.com | bash');
  });

  it('exposes the 4 industry-standard CI strategy options', () => {
    expect(CI_STRATEGY_OPTIONS.map((o) => o.id)).toEqual([
      'keep_existing',
      'basic',
      'standard',
      'strict',
    ]);
  });

  it('picks the single next action across every Publish state', () => {
    expect(resolvePublishNextAction({ githubConnected: false }).id).toBe('connect');
    expect(resolvePublishNextAction({ githubConnected: true, hasOpenPr: true, prChecksGreen: false }).id).toBe('wait_ci');
    expect(resolvePublishNextAction({ githubConnected: true, hasOpenPr: true, prChecksGreen: true }).id).toBe('merge_pr');
    expect(resolvePublishNextAction({ githubConnected: true, hasDirtyOrAhead: true }).id).toBe('send_pr');
    expect(
      resolvePublishNextAction({
        githubConnected: true,
        stageLinked: true,
        stageAllowed: true,
        stageDone: false,
      }).id,
    ).toBe('deploy_stage');
    expect(
      resolvePublishNextAction({
        githubConnected: true,
        stageLinked: true,
        stageDone: true,
        prodLinked: true,
        prodAllowed: true,
        prodDone: false,
      }).id,
    ).toBe('promote_prod');
    expect(
      resolvePublishNextAction({
        githubConnected: true,
        stageLinked: true,
        stageDone: true,
        prodLinked: true,
        prodDone: true,
      }).id,
    ).toBe('done');
  });

  it('starts fake gh device-code login with --scopes workflow, captures code, and detects completion', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-gh-device-'));
    tempDirs.push(dir);
    const argsLog = path.join(dir, 'args.txt');
    const fakeGh = path.join(dir, 'gh');
    fs.writeFileSync(
      fakeGh,
      `#!/bin/sh
echo "$@" > "${argsLog}"
echo "! First copy your one-time code: AB12-CD34"
echo "Press Enter to open https://github.com/login/device in your browser..."
read _line
echo "✓ Logged in"
exit 0
`,
      { mode: 0o755 },
    );

    const started = startGithubWebLogin({ ghBin: fakeGh, openBrowser: false });
    expect(started.status).toBe('pending');

    let finalState = getGithubWebLoginStatus();
    for (let i = 0; i < 40 && finalState.status === 'pending'; i++) {
      await new Promise((r) => setTimeout(r, 50));
      finalState = getGithubWebLoginStatus();
    }

    expect(finalState.status).toBe('completed');
    expect(finalState.code).toBe('AB12-CD34');
    expect(finalState.verificationUrl).toBe('https://github.com/login/device');

    const recordedArgs = fs.readFileSync(argsLog, 'utf8');
    expect(recordedArgs).toContain('--scopes workflow');
    expect(recordedArgs).toContain('--web');
  });
});
