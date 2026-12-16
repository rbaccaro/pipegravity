// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from 'node:child_process';
import { buildChildEnv } from './platform.mjs';
import { scanWorkspaceSecrets } from './secret-scanner.mjs';

let ghAuthCache = { checkedAt: 0, authenticated: false };

function runGit(workspaceDir, args, timeoutMs = 15000) {
  return spawnSync('git', args, {
    cwd: workspaceDir,
    env: buildChildEnv({ GIT_TERMINAL_PROMPT: '0' }),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
}

export function checkGhAuthenticated(force = false) {
  const now = Date.now();
  if (!force && now - ghAuthCache.checkedAt < 30000) {
    return ghAuthCache.authenticated;
  }
  try {
    const res = spawnSync('gh', ['auth', 'status'], {
      env: buildChildEnv(),
      encoding: 'utf8',
      timeout: 3500,
    });
    ghAuthCache = {
      checkedAt: now,
      authenticated: res.status === 0,
    };
  } catch {
    ghAuthCache = { checkedAt: now, authenticated: false };
  }
  return ghAuthCache.authenticated;
}

/**
 * Reads current Git repository state for `workspaceDir`.
 */
export function readGitSnapshot(workspaceDir) {
  let isRepo = false;
  let branch = 'main';
  let dirtyCount = 0;
  let aheadCount = 0;
  let behindCount = 0;
  let headCommit = '';
  let remoteUrl = '';
  const changedFiles = [];

  try {
    const rev = runGit(workspaceDir, ['rev-parse', '--is-inside-work-tree'], 3000);
    isRepo = rev.status === 0 && rev.stdout.trim() === 'true';
    if (!isRepo) {
      return {
        isRepo: false,
        branch: 'uninitialized',
        dirtyCount: 0,
        aheadCount: 0,
        behindCount: 0,
        headCommit: '',
        remoteUrl: '',
        ghAuthenticated: checkGhAuthenticated(),
        changedFiles: [],
      };
    }

    const b = runGit(workspaceDir, ['symbolic-ref', '--short', 'HEAD'], 3000);
    if (b.status === 0 && b.stdout.trim()) {
      branch = b.stdout.trim();
    } else {
      const detached = runGit(workspaceDir, ['rev-parse', '--short', 'HEAD'], 3000);
      if (detached.status === 0 && detached.stdout.trim()) {
        branch = `HEAD@${detached.stdout.trim()}`;
      }
    }

    const s = runGit(workspaceDir, ['status', '--porcelain'], 5000);
    if (s.status === 0 && s.stdout) {
      const lines = s.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
      dirtyCount = lines.length;
      for (const line of lines.slice(0, 50)) {
        changedFiles.push({
          status: line.slice(0, 2).trim() || 'M',
          file: line.slice(3).trim(),
        });
      }
    }

    const lr = runGit(
      workspaceDir,
      ['rev-list', '--left-right', '--count', `origin/${branch}...HEAD`],
      3000,
    );
    if (lr.status === 0 && lr.stdout.trim()) {
      const [behindRaw, aheadRaw] = lr.stdout.trim().split(/\s+/);
      behindCount = Number.parseInt(behindRaw, 10) || 0;
      aheadCount = Number.parseInt(aheadRaw, 10) || 0;
    }

    const c = runGit(workspaceDir, ['log', '-1', '--pretty=%h %s'], 3000);
    if (c.status === 0 && c.stdout.trim()) {
      headCommit = c.stdout.trim();
    }

    const r = runGit(workspaceDir, ['remote', 'get-url', 'origin'], 3000);
    if (r.status === 0 && r.stdout.trim()) {
      remoteUrl = r.stdout.trim();
    }
  } catch {
    // ignore
  }

  return {
    isRepo,
    branch,
    dirtyCount,
    aheadCount,
    behindCount,
    headCommit,
    remoteUrl,
    ghAuthenticated: checkGhAuthenticated(),
    changedFiles,
  };
}

/**
 * Lists recent commits/checkpoints with author, timestamp, and changed files.
 */
export function listCheckpoints(workspaceDir, limit = 15) {
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 15));
  const res = runGit(
    workspaceDir,
    [
      'log',
      `-n`,
      String(safeLimit),
      '--pretty=format:__PG_COMMIT__%H%x09%h%x09%an%x09%ar%x09%aI%x09%s',
      '--name-only',
    ],
    6000,
  );

  if (res.status !== 0 || !res.stdout) return [];

  const checkpoints = [];
  let current = null;

  for (const rawLine of res.stdout.split(/\r?\n/)) {
    if (rawLine.startsWith('__PG_COMMIT__')) {
      if (current) checkpoints.push(current);
      const payload = rawLine.slice('__PG_COMMIT__'.length);
      const [hash, shortHash, author, relativeTime, isoTime, ...subjectParts] =
        payload.split('\t');
      current = {
        hash,
        shortHash,
        author: author || 'Unknown',
        relativeTime: relativeTime || '',
        isoTime: isoTime || '',
        subject: subjectParts.join('\t') || '(no message)',
        changedFilesCount: 0,
        files: [],
      };
    } else if (current && rawLine.trim().length > 0) {
      current.files.push(rawLine.trim());
      current.changedFilesCount = current.files.length;
    }
  }
  if (current) checkpoints.push(current);

  return checkpoints;
}

/**
 * Creates a clean Git checkpoint commit after running the secret scanner.
 */
export function saveCheckpoint(workspaceDir, message = '') {
  const scan = scanWorkspaceSecrets(workspaceDir);
  if (!scan.ok) {
    const detail = scan.violations
      .slice(0, 5)
      .map((v) => `${v.file}${v.line ? `:${v.line}` : ''} (${v.rule})`)
      .join('; ');
    return {
      ok: false,
      error: `Blocked by PipeGravity Secret Scanner: ${detail}`,
      violations: scan.violations,
    };
  }

  const status = runGit(workspaceDir, ['status', '--porcelain']);
  if (status.status !== 0) {
    return { ok: false, error: status.stderr || 'Not a git repository.' };
  }
  if (!status.stdout.trim()) {
    return { ok: false, error: 'Working tree is already clean — nothing to checkpoint.' };
  }

  const add = runGit(workspaceDir, ['add', '-A']);
  if (add.status !== 0) {
    return { ok: false, error: add.stderr || 'git add failed.' };
  }

  const cleanMsg =
    String(message || '').trim() ||
    `Checkpoint ${new Date().toISOString().replace('T', ' ').slice(0, 19)}`;
  const commitMsg = cleanMsg.startsWith('[checkpoint]')
    ? cleanMsg
    : `[checkpoint] ${cleanMsg}`;

  const commit = runGit(workspaceDir, ['commit', '-m', commitMsg]);
  if (commit.status !== 0) {
    return { ok: false, error: commit.stderr || commit.stdout || 'git commit failed.' };
  }

  const head = runGit(workspaceDir, ['rev-parse', '--short', 'HEAD']);
  return {
    ok: true,
    shortHash: head.stdout.trim(),
    message: commitMsg,
  };
}

/**
 * Restores or reverts a commit checkpoint safely (requires `confirmed === true`).
 * - `mode === 'revert'`: reverts the specified commit as a new forward commit (`git revert --no-edit <hash>`).
 * - `mode === 'restore'`: stashes any uncommitted work and restores the working tree snapshot of `<hash>` as a new checkpoint commit.
 */
export function restoreCheckpoint(
  workspaceDir,
  commitHash,
  { mode = 'restore', confirmed = false } = {},
) {
  if (confirmed !== true) {
    return {
      ok: false,
      error: 'Restoring or reverting a checkpoint requires explicit confirmation.',
    };
  }
  const cleanHash = String(commitHash || '').trim();
  if (!/^[0-9a-f]{6,40}$/i.test(cleanHash)) {
    return { ok: false, error: 'Invalid commit hash.' };
  }

  if (mode === 'revert') {
    const rev = runGit(workspaceDir, ['revert', '--no-edit', cleanHash]);
    if (rev.status !== 0) {
      runGit(workspaceDir, ['revert', '--abort']);
      return {
        ok: false,
        error: rev.stderr || rev.stdout || 'git revert encountered a conflict and was aborted.',
      };
    }
    return { ok: true, mode: 'revert', message: `Reverted commit ${cleanHash.slice(0, 7)}.` };
  }

  // Safe non-destructive snapshot restore: auto-stash dirty changes first
  const status = runGit(workspaceDir, ['status', '--porcelain']);
  if (status.status === 0 && status.stdout.trim()) {
    runGit(workspaceDir, [
      'stash',
      'push',
      '-u',
      '-m',
      `pipegravity-auto-stash-before-${cleanHash.slice(0, 7)}`,
    ]);
  }

  const checkout = runGit(workspaceDir, ['checkout', cleanHash, '--', '.']);
  if (checkout.status !== 0) {
    return {
      ok: false,
      error: checkout.stderr || 'Failed to restore files from checkpoint.',
    };
  }

  const commit = runGit(workspaceDir, [
    'commit',
    '--allow-empty',
    '-m',
    `[checkpoint] Restore snapshot ${cleanHash.slice(0, 7)}`,
  ]);
  if (commit.status !== 0) {
    return {
      ok: false,
      error: commit.stderr || commit.stdout || 'Failed to commit restored snapshot.',
    };
  }

  return {
    ok: true,
    mode: 'restore',
    message: `Restored working tree to checkpoint ${cleanHash.slice(0, 7)}.`,
  };
}

/**
 * Executes PipeGravity's secret-scanned GitHub Sync flow:
 * 1. Scans workspace for `.env*`, private keys, and leaked API tokens
 * 2. Stages & commits changes (if working tree is dirty)
 * 3. Fetches & rebases onto `origin/<branch>` (if remote exists)
 * 4. Pushes to `origin <branch>`
 */
export function executeGitSync(workspaceDir, rawCommitMessage = '', log = () => {}) {
  log('Running PipeGravity pre-stage secret scanner...\n');
  const scan = scanWorkspaceSecrets(workspaceDir);
  if (!scan.ok) {
    log(`\n[SECRET SCANNER BLOCKED SYNC] Found ${scan.violations.length} violation(s):\n`);
    for (const v of scan.violations) {
      log(`  - ${v.file}${v.line ? `:${v.line}` : ''} [${v.rule}]: ${v.reason}\n`);
    }
    return {
      ok: false,
      exitCode: 2,
      violations: scan.violations,
    };
  }
  log(`Secret scan passed (${scan.scannedCount} modified/untracked file(s) inspected).\n`);

  const snap = readGitSnapshot(workspaceDir);
  if (!snap.isRepo) {
    log('Error: Active workspace is not a Git repository.\n');
    return { ok: false, exitCode: 1 };
  }

  if (snap.dirtyCount > 0) {
    const commitMsg =
      String(rawCommitMessage || '').trim() ||
      `chore: sync ${snap.branch} via PipeGravity`;
    log(`$ git add -A\n`);
    const addRes = runGit(workspaceDir, ['add', '-A']);
    if (addRes.status !== 0) {
      log(addRes.stderr || 'git add failed.\n');
      return { ok: false, exitCode: addRes.status || 1 };
    }

    log(`$ git commit -m "${commitMsg}"\n`);
    const commitRes = runGit(workspaceDir, ['commit', '-m', commitMsg]);
    if (commitRes.stdout) log(commitRes.stdout);
    if (commitRes.status !== 0) {
      if (commitRes.stderr) log(commitRes.stderr);
      return { ok: false, exitCode: commitRes.status || 1 };
    }
  } else {
    log('Working tree clean — no new local commit needed.\n');
  }

  if (!snap.remoteUrl) {
    log('Note: No `origin` remote configured yet. Local commit completed.\n');
    return { ok: true, exitCode: 0 };
  }

  log(`$ git fetch origin ${snap.branch}\n`);
  const fetchRes = runGit(workspaceDir, ['fetch', 'origin', snap.branch], 30000);
  if (fetchRes.status === 0) {
    log(`$ git rebase origin/${snap.branch}\n`);
    const rebaseRes = runGit(workspaceDir, ['rebase', `origin/${snap.branch}`], 30000);
    if (rebaseRes.stdout) log(rebaseRes.stdout);
    if (rebaseRes.status !== 0) {
      if (rebaseRes.stderr) log(rebaseRes.stderr);
      runGit(workspaceDir, ['rebase', '--abort']);
      log('Rebase conflict detected — aborted cleanly so you can resolve safely.\n');
      return { ok: false, exitCode: rebaseRes.status || 1 };
    }
  }

  log(`$ git push -u origin ${snap.branch}\n`);
  const pushRes = runGit(workspaceDir, ['push', '-u', 'origin', snap.branch], 45000);
  if (pushRes.stdout) log(pushRes.stdout);
  if (pushRes.stderr) log(pushRes.stderr);
  if (pushRes.status !== 0) {
    return { ok: false, exitCode: pushRes.status || 1 };
  }

  return { ok: true, exitCode: 0 };
}

/**
 * Creates a new branch, commits changes (after secret scan), pushes to origin,
 * and opens a GitHub Draft PR via `gh pr create --draft`.
 */
export function createBranchAndDraftPr(
  workspaceDir,
  { branchName, commitMessage, prTitle, prBody = '' } = {},
) {
  const scan = scanWorkspaceSecrets(workspaceDir);
  if (!scan.ok) {
    return {
      ok: false,
      error: `Secret scanner blocked branch/PR: ${scan.violations
        .map((v) => `${v.file} (${v.rule})`)
        .join(', ')}`,
      violations: scan.violations,
    };
  }

  if (!checkGhAuthenticated(true)) {
    return {
      ok: false,
      error: 'GitHub CLI (`gh`) is not authenticated. Run `gh auth login` first.',
    };
  }

  const cleanBranch =
    String(branchName || '')
      .trim()
      .replace(/[^A-Za-z0-9._/-]/g, '-') ||
    `feat/pipegravity-${Date.now().toString(36)}`;

  const checkout = runGit(workspaceDir, ['checkout', '-b', cleanBranch]);
  if (checkout.status !== 0) {
    return { ok: false, error: checkout.stderr || `Failed to create branch ${cleanBranch}` };
  }

  const status = runGit(workspaceDir, ['status', '--porcelain']);
  if (status.status === 0 && status.stdout.trim()) {
    runGit(workspaceDir, ['add', '-A']);
    const msg = String(commitMessage || prTitle || `feat: ${cleanBranch}`).trim();
    const commit = runGit(workspaceDir, ['commit', '-m', msg]);
    if (commit.status !== 0) {
      return { ok: false, error: commit.stderr || 'Failed to commit changes.' };
    }
  }

  const push = runGit(workspaceDir, ['push', '-u', 'origin', cleanBranch], 45000);
  if (push.status !== 0) {
    return { ok: false, error: push.stderr || 'Failed to push branch to origin.' };
  }

  const title = String(prTitle || commitMessage || cleanBranch).trim();
  const body =
    String(prBody || '').trim() ||
    'Opened via **PipeGravity** inside Google Antigravity.';

  const prRes = spawnSync(
    'gh',
    ['pr', 'create', '--draft', '--title', title, '--body', body],
    {
      cwd: workspaceDir,
      env: buildChildEnv(),
      encoding: 'utf8',
      timeout: 30000,
    },
  );

  if (prRes.status !== 0) {
    return {
      ok: false,
      error: prRes.stderr || prRes.stdout || 'gh pr create --draft failed.',
    };
  }

  const prUrl = prRes.stdout.trim().split(/\r?\n/).pop() || '';
  return {
    ok: true,
    branch: cleanBranch,
    prUrl,
  };
}
