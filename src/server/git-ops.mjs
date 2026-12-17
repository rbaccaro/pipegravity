// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildChildEnv } from './platform.mjs';
import { scanWorkspaceSecrets } from './secret-scanner.mjs';

let ghStateCache = { checkedAt: 0, installed: false, authenticated: false, login: '' };

const STARTER_GITIGNORE = [
  '# Dependencies & build outputs',
  'node_modules/',
  'dist/',
  'build/',
  '.next/',
  '.astro/',
  '.svelte-kit/',
  '.nuxt/',
  'coverage/',
  '.venv/',
  'venv/',
  '__pycache__/',
  '*.tsbuildinfo',
  '',
  '# OS & logs',
  '.DS_Store',
  'Thumbs.db',
  '*.log',
  '',
  '# Local secrets (never commit live .env files)',
  '.env',
  '.env.*',
  '!.env.example',
  '!.env.sample',
  '!.env.template',
  '!.env.defaults',
  '',
].join('\n');

function runGit(workspaceDir, args, timeoutMs = 15000) {
  return spawnSync('git', args, {
    cwd: workspaceDir,
    env: buildChildEnv({ GIT_TERMINAL_PROMPT: '0' }),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
}

export function parseGithubRepoSlug(remoteUrl) {
  const raw = String(remoteUrl || '').trim();
  if (!raw) return '';
  const httpsMatch = raw.match(/github\.com[/:]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  if (httpsMatch) {
    return `${httpsMatch[1]}/${httpsMatch[2]}`;
  }
  return '';
}

export function normalizeBranchName(rawInput, fallbackPrefix = 'feat') {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) {
    return `${fallbackPrefix}/update-${Date.now().toString(36)}`;
  }
  // If user typed a natural phrase with spaces ("Add pricing table"), turn it into `feat/add-pricing-table`
  const hasSlash = trimmed.includes('/');
  const hasSpaces = /\s/.test(trimmed);
  const cleaned = trimmed
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9._/-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/\/+/g, '/')
    .replace(/^[-/.]+|[-/.]+$/g, '');

  if (!cleaned) {
    return `${fallbackPrefix}/update-${Date.now().toString(36)}`;
  }
  if (!hasSlash && hasSpaces) {
    return `${fallbackPrefix}/${cleaned.toLowerCase()}`;
  }
  return cleaned;
}

export function checkGhStatus(force = false) {
  const now = Date.now();
  if (!force && now - ghStateCache.checkedAt < 30000) {
    return ghStateCache;
  }
  let installed = false;
  let authenticated = false;
  let login = '';

  try {
    const ver = spawnSync('gh', ['--version'], {
      env: buildChildEnv(),
      encoding: 'utf8',
      timeout: 2500,
    });
    installed = ver.status === 0;
    if (installed) {
      const auth = spawnSync('gh', ['auth', 'status'], {
        env: buildChildEnv(),
        encoding: 'utf8',
        timeout: 3500,
      });
      authenticated = auth.status === 0;
      const combined = `${auth.stdout || ''}\n${auth.stderr || ''}`;
      const m = combined.match(/account\s+([A-Za-z0-9_-]+)/i);
      if (m) login = m[1];
    }
  } catch {
    installed = false;
    authenticated = false;
  }

  ghStateCache = { checkedAt: now, installed, authenticated, login };
  return ghStateCache;
}

export function checkGhAuthenticated(force = false) {
  return checkGhStatus(force).authenticated;
}

function readGitAuthorIdentity(workspaceDir) {
  let userName = '';
  let userEmail = '';
  try {
    const n = runGit(workspaceDir, ['config', 'user.name'], 2500);
    if (n.status === 0 && n.stdout) userName = n.stdout.trim();
    const e = runGit(workspaceDir, ['config', 'user.email'], 2500);
    if (e.status === 0 && e.stdout) userEmail = e.stdout.trim();
  } catch {
    // ignore
  }
  return {
    hasGitIdentity: Boolean(userName && userEmail),
    gitUserName: userName,
    gitUserEmail: userEmail,
  };
}

/**
 * Reads current Git & GitHub collaboration state for `workspaceDir`.
 */
export function readGitSnapshot(workspaceDir, preferredBaseBranch = 'main') {
  const gh = checkGhStatus();
  const identity = readGitAuthorIdentity(workspaceDir);

  let isRepo = false;
  let branch = 'uninitialized';
  let defaultBranch = preferredBaseBranch || 'main';
  let localBranches = [];
  let dirtyCount = 0;
  let aheadCount = 0;
  let behindCount = 0;
  let headCommit = '';
  let remoteUrl = '';
  let upstreamUrl = '';
  const changedFiles = [];

  try {
    const rev = runGit(workspaceDir, ['rev-parse', '--is-inside-work-tree'], 3000);
    isRepo = rev.status === 0 && rev.stdout.trim() === 'true';
    if (!isRepo) {
      return {
        isRepo: false,
        ...identity,
        branch: 'uninitialized',
        defaultBranch,
        localBranches: [],
        dirtyCount: 0,
        aheadCount: 0,
        behindCount: 0,
        headCommit: '',
        remoteUrl: '',
        upstreamUrl: '',
        isFork: false,
        ghInstalled: gh.installed,
        ghAuthenticated: gh.authenticated,
        ghLogin: gh.login,
        changedFiles: [],
      };
    }

    branch = 'main';
    const b = runGit(workspaceDir, ['symbolic-ref', '--short', 'HEAD'], 3000);
    if (b.status === 0 && b.stdout.trim()) {
      branch = b.stdout.trim();
    } else {
      const detached = runGit(workspaceDir, ['rev-parse', '--short', 'HEAD'], 3000);
      if (detached.status === 0 && detached.stdout.trim()) {
        branch = `HEAD@${detached.stdout.trim()}`;
      }
    }

    const refs = runGit(
      workspaceDir,
      ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'],
      3000,
    );
    if (refs.status === 0 && refs.stdout) {
      localBranches = refs.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (localBranches.length === 0 && branch && !branch.startsWith('HEAD@')) {
      localBranches = [branch];
    }

    const originHead = runGit(
      workspaceDir,
      ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
      2500,
    );
    if (originHead.status === 0 && originHead.stdout.trim()) {
      defaultBranch = originHead.stdout.trim().replace(/^origin\//, '') || defaultBranch;
    } else if (localBranches.includes('main')) {
      defaultBranch = 'main';
    } else if (localBranches.includes('master')) {
      defaultBranch = 'master';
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

    const r = runGit(workspaceDir, ['remote', 'get-url', 'origin'], 2500);
    if (r.status === 0 && r.stdout.trim()) {
      remoteUrl = r.stdout.trim();
    }

    const up = runGit(workspaceDir, ['remote', 'get-url', 'upstream'], 2500);
    if (up.status === 0 && up.stdout.trim()) {
      upstreamUrl = up.stdout.trim();
    }
  } catch {
    // ignore
  }

  return {
    isRepo,
    ...identity,
    branch,
    defaultBranch,
    localBranches,
    dirtyCount,
    aheadCount,
    behindCount,
    headCommit,
    remoteUrl,
    upstreamUrl,
    isFork: Boolean(upstreamUrl),
    ghInstalled: gh.installed,
    ghAuthenticated: gh.authenticated,
    ghLogin: gh.login,
    changedFiles,
  };
}

/**
 * Initializes Git version history (`git init`), configures optional author identity,
 * creates a safe starter `.gitignore` if absent, and saves an initial checkpoint when possible.
 */
export function initGitRepository(
  workspaceDir,
  { userName = '', userEmail = '', createGitignore = true, initialBranch = 'main' } = {},
) {
  const safeBranch = normalizeBranchName(initialBranch, 'main').replace(/\//g, '-') || 'main';
  const before = readGitSnapshot(workspaceDir, safeBranch);

  if (!before.isRepo) {
    let initRes = runGit(workspaceDir, ['init', '-b', safeBranch]);
    if (initRes.status !== 0) {
      initRes = runGit(workspaceDir, ['init']);
      if (initRes.status !== 0) {
        return {
          ok: false,
          error: initRes.stderr || 'Failed to initialize Git repository (`git init`).',
        };
      }
      runGit(workspaceDir, ['symbolic-ref', 'HEAD', `refs/heads/${safeBranch}`]);
    }
  }

  const cleanName = String(userName || '').trim();
  const cleanEmail = String(userEmail || '').trim();
  if (cleanName) {
    runGit(workspaceDir, ['config', 'user.name', cleanName]);
  }
  if (cleanEmail) {
    runGit(workspaceDir, ['config', 'user.email', cleanEmail]);
  }

  const gitignorePath = path.join(workspaceDir, '.gitignore');
  let createdGitignore = false;
  if (createGitignore !== false && !fs.existsSync(gitignorePath)) {
    try {
      fs.writeFileSync(gitignorePath, STARTER_GITIGNORE, 'utf8');
      createdGitignore = true;
    } catch {
      // ignore
    }
  }

  const afterInit = readGitSnapshot(workspaceDir, safeBranch);
  if (afterInit.hasGitIdentity && afterInit.dirtyCount > 0 && !afterInit.headCommit) {
    const scan = scanWorkspaceSecrets(workspaceDir);
    if (scan.ok) {
      runGit(workspaceDir, ['add', '-A']);
      runGit(workspaceDir, ['commit', '-m', '[checkpoint] Initialize project history']);
    }
  }

  return {
    ok: true,
    createdGitignore,
    message: before.isRepo
      ? 'Updated Git configuration.'
      : `Initialized Git repository on branch "${safeBranch}"${
          createdGitignore ? ' with starter .gitignore' : ''
        }.`,
  };
}

/**
 * Creates a new feature branch or switches between existing branches safely without losing edits.
 */
export function manageBranch(
  workspaceDir,
  { action = 'create', branchName = '' } = {},
) {
  const snap = readGitSnapshot(workspaceDir);
  if (!snap.isRepo) {
    return {
      ok: false,
      error: 'Initialize Git version history first before creating or switching branches.',
    };
  }

  if (action === 'switch') {
    const target = String(branchName || '').trim();
    if (!target) {
      return { ok: false, error: 'Select a branch name to switch to.' };
    }
    if (target === snap.branch) {
      return { ok: true, branch: target, message: `Already on branch "${target}".` };
    }
    const sw = runGit(workspaceDir, ['checkout', target]);
    if (sw.status !== 0) {
      return {
        ok: false,
        error:
          'Uncommitted changes in your workspace would be overwritten by switching branches. Save a Checkpoint first, then switch.',
      };
    }
    return { ok: true, branch: target, message: `Switched to branch "${target}".` };
  }

  // Create & switch to a safe branch (carries uncommitted changes along cleanly)
  const cleanBranch = normalizeBranchName(branchName, 'feat');
  if (snap.localBranches.includes(cleanBranch)) {
    const sw = runGit(workspaceDir, ['checkout', cleanBranch]);
    if (sw.status !== 0) {
      return {
        ok: false,
        error: sw.stderr || `Could not switch to existing branch "${cleanBranch}".`,
      };
    }
    return {
      ok: true,
      branch: cleanBranch,
      message: `Switched to existing branch "${cleanBranch}".`,
    };
  }

  const createRes = runGit(workspaceDir, ['checkout', '-b', cleanBranch]);
  if (createRes.status !== 0) {
    return {
      ok: false,
      error: createRes.stderr || `Failed to create branch "${cleanBranch}".`,
    };
  }

  return {
    ok: true,
    branch: cleanBranch,
    message: `Created and switched to safe branch "${cleanBranch}".`,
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

  const snap = readGitSnapshot(workspaceDir);
  if (!snap.isRepo) {
    return {
      ok: false,
      error: 'This folder does not have Git initialized yet. Click "Start Version History" first.',
    };
  }
  if (!snap.hasGitIdentity) {
    return {
      ok: false,
      error:
        'Git author name/email is not configured yet. Set your Name & Email in the Git setup card above.',
    };
  }
  if (snap.dirtyCount === 0) {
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
 * Executes PipeGravity's secret-scanned GitHub Sync flow.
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
    log('Error: Active workspace is not a Git repository yet. Click "Start Version History" first.\n');
    return { ok: false, exitCode: 1 };
  }

  if (snap.dirtyCount > 0) {
    if (!snap.hasGitIdentity) {
      log('Error: Git user.name / user.email is not set yet. Configure your author identity first.\n');
      return { ok: false, exitCode: 1 };
    }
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
    log('Note: No `origin` remote configured yet. Saved commit locally (use "Publish to GitHub" to connect a remote).\n');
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
      log('Rebase conflict detected — aborted cleanly so your files stay safe.\n');
      return { ok: false, exitCode: rebaseRes.status || 1 };
    }
  }

  log(`$ git push -u origin ${snap.branch}\n`);
  const pushRes = runGit(workspaceDir, ['push', '-u', 'origin', snap.branch], 45000);
  if (pushRes.stdout) log(pushRes.stdout);
  if (pushRes.stderr) log(pushRes.stderr);
  if (pushRes.status !== 0) {
    if (/403|denied|permission/i.test(String(pushRes.stderr || ''))) {
      log(
        '\nTip: You do not have direct push access to `origin`. Click "Fork to My GitHub" to push to your own fork and open a Pull Request!\n',
      );
    }
    return { ok: false, exitCode: pushRes.status || 1 };
  }

  return { ok: true, exitCode: 0 };
}

/**
 * Handles beginner-friendly GitHub collaboration actions:
 * - `publish_repo`: Creates a new Private/Public GitHub repo via `gh repo create` (secret-scanned)
 * - `fork_repo`: Forks a cloned repository to the user's GitHub (`origin` -> user's fork, `upstream` -> original)
 * - `sync_upstream`: Syncs the current branch with `upstream/<baseBranch>` (or `origin/<baseBranch>`)
 */
export function githubCollabAction(
  workspaceDir,
  { action, repoName = '', visibility = 'private', baseBranch = 'main' } = {},
) {
  const gh = checkGhStatus(true);

  if (action === 'publish_repo') {
    const scan = scanWorkspaceSecrets(workspaceDir);
    if (!scan.ok) {
      return {
        ok: false,
        error: `Secret scanner blocked publishing: ${scan.violations
          .slice(0, 4)
          .map((v) => `${v.file} (${v.rule})`)
          .join(', ')}`,
        violations: scan.violations,
      };
    }

    if (!gh.installed || !gh.authenticated) {
      return {
        ok: false,
        error:
          'GitHub CLI (`gh`) is not signed in yet. Click "Ask Agent to Connect GitHub" or run `gh auth login`.',
      };
    }

    let snap = readGitSnapshot(workspaceDir, baseBranch);
    if (!snap.isRepo) {
      const initRes = initGitRepository(workspaceDir, { initialBranch: baseBranch || 'main' });
      if (!initRes.ok) return initRes;
      snap = readGitSnapshot(workspaceDir, baseBranch);
    }

    if (!snap.hasGitIdentity) {
      return {
        ok: false,
        error: 'Configure your Git Name & Email first before publishing to GitHub.',
      };
    }

    if (snap.dirtyCount > 0 || !snap.headCommit) {
      runGit(workspaceDir, ['add', '-A']);
      const commit = runGit(workspaceDir, ['commit', '-m', 'feat: initial commit']);
      if (commit.status !== 0 && !snap.headCommit) {
        return {
          ok: false,
          error: commit.stderr || 'Add at least one file before publishing to GitHub.',
        };
      }
    }

    const safeRepoName =
      String(repoName || path.basename(workspaceDir) || 'my-app')
        .trim()
        .replace(/[^A-Za-z0-9._-]/g, '-') || 'my-app';
    const visFlag = visibility === 'public' ? '--public' : '--private';

    const createRes = spawnSync(
      'gh',
      ['repo', 'create', safeRepoName, visFlag, '--source=.', '--remote=origin', '--push'],
      {
        cwd: workspaceDir,
        env: buildChildEnv(),
        encoding: 'utf8',
        timeout: 45000,
      },
    );

    if (createRes.status !== 0) {
      return {
        ok: false,
        error: createRes.stderr || createRes.stdout || 'Failed to create GitHub repository.',
      };
    }

    const updated = readGitSnapshot(workspaceDir, baseBranch);
    return {
      ok: true,
      action: 'publish_repo',
      repoUrl: updated.remoteUrl.replace(/\.git$/, ''),
      message: `Published ${visibility} repository on GitHub and connected origin!`,
    };
  }

  if (action === 'fork_repo') {
    if (!gh.installed || !gh.authenticated) {
      return {
        ok: false,
        error:
          'GitHub CLI (`gh`) is not signed in yet. Click "Ask Agent to Connect GitHub" or run `gh auth login`.',
      };
    }
    const snap = readGitSnapshot(workspaceDir, baseBranch);
    if (!snap.isRepo || !snap.remoteUrl) {
      return {
        ok: false,
        error: 'This workspace does not have an existing GitHub `origin` remote to fork.',
      };
    }

    const forkRes = spawnSync('gh', ['repo', 'fork', '--remote=true'], {
      cwd: workspaceDir,
      env: buildChildEnv(),
      encoding: 'utf8',
      timeout: 45000,
    });

    if (forkRes.status !== 0) {
      return {
        ok: false,
        error: forkRes.stderr || forkRes.stdout || 'gh repo fork failed.',
      };
    }

    const updated = readGitSnapshot(workspaceDir, baseBranch);
    return {
      ok: true,
      action: 'fork_repo',
      repoUrl: updated.remoteUrl.replace(/\.git$/, ''),
      upstreamUrl: updated.upstreamUrl,
      message: 'Forked repository to your GitHub (`origin`) and linked original as `upstream`!',
    };
  }

  if (action === 'sync_upstream') {
    const snap = readGitSnapshot(workspaceDir, baseBranch);
    if (!snap.isRepo) {
      return { ok: false, error: 'Workspace is not a Git repository.' };
    }
    const syncRemote = snap.upstreamUrl ? 'upstream' : snap.remoteUrl ? 'origin' : '';
    if (!syncRemote) {
      return { ok: false, error: 'No `upstream` or `origin` remote configured to sync from.' };
    }
    const targetBase = String(baseBranch || snap.defaultBranch || 'main').trim();

    const fetchRes = runGit(workspaceDir, ['fetch', syncRemote, targetBase], 30000);
    if (fetchRes.status !== 0) {
      return {
        ok: false,
        error: fetchRes.stderr || `Failed to fetch ${syncRemote}/${targetBase}.`,
      };
    }

    if (snap.dirtyCount === 0 && snap.branch === targetBase) {
      const ff = runGit(
        workspaceDir,
        ['merge', '--ff-only', `${syncRemote}/${targetBase}`],
        20000,
      );
      if (ff.status === 0) {
        return {
          ok: true,
          action: 'sync_upstream',
          message: `Fast-forwarded "${snap.branch}" to latest ${syncRemote}/${targetBase}.`,
        };
      }
    }

    if (snap.dirtyCount > 0) {
      return {
        ok: false,
        error: `Save a Checkpoint first before syncing "${snap.branch}" with ${syncRemote}/${targetBase}.`,
      };
    }

    const reb = runGit(workspaceDir, ['rebase', `${syncRemote}/${targetBase}`], 30000);
    if (reb.status !== 0) {
      runGit(workspaceDir, ['rebase', '--abort']);
      return {
        ok: false,
        conflictDetected: true,
        error: `Sync found overlapping edits with ${syncRemote}/${targetBase} and safely aborted so nothing broke. Click "Ask Agent to Help Merge" to resolve cleanly.`,
      };
    }

    return {
      ok: true,
      action: 'sync_upstream',
      message: `Synced branch "${snap.branch}" with latest ${syncRemote}/${targetBase}!`,
    };
  }

  return { ok: false, error: `Unknown collaboration action: ${action}` };
}

/**
 * Creates or uses a safe feature branch, commits changes (after secret scan), pushes to `origin`,
 * and opens either a Draft or Ready-for-Review Pull Request (targeting `upstream` or `origin`).
 */
export function createPullRequest(
  workspaceDir,
  {
    branchName = '',
    baseBranch = '',
    targetRepo = 'auto',
    draft = true,
    commitMessage = '',
    prTitle = '',
    prBody = '',
  } = {},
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

  const gh = checkGhStatus(true);
  if (!gh.installed || !gh.authenticated) {
    return {
      ok: false,
      error:
        'GitHub CLI (`gh`) is not signed in yet. Click "Ask Agent to Connect GitHub" or run `gh auth login`.',
    };
  }

  const snap = readGitSnapshot(workspaceDir, baseBranch || 'main');
  if (!snap.isRepo) {
    return { ok: false, error: 'Initialize Git version history first.' };
  }
  if (!snap.remoteUrl) {
    return {
      ok: false,
      error: 'Connect or publish this project to GitHub first before opening a Pull Request.',
    };
  }

  const resolvedBase = String(baseBranch || snap.defaultBranch || 'main').trim();
  const onDefaultBranch =
    snap.branch === resolvedBase || snap.branch === 'main' || snap.branch === 'master';

  let activeBranch = snap.branch;
  const requestedBranch = String(branchName || '').trim();

  if (requestedBranch || onDefaultBranch) {
    const seed = requestedBranch || prTitle || commitMessage || '';
    activeBranch = normalizeBranchName(seed, 'feat');
    if (activeBranch !== snap.branch) {
      const brRes = manageBranch(workspaceDir, {
        action: 'create',
        branchName: activeBranch,
      });
      if (!brRes.ok) return brRes;
      activeBranch = brRes.branch;
    }
  }

  const status = runGit(workspaceDir, ['status', '--porcelain']);
  if (status.status === 0 && status.stdout.trim()) {
    if (!snap.hasGitIdentity) {
      return {
        ok: false,
        error: 'Set your Git Name & Email first before committing changes for a Pull Request.',
      };
    }
    runGit(workspaceDir, ['add', '-A']);
    const msg = String(commitMessage || prTitle || `feat: ${activeBranch}`).trim();
    const commit = runGit(workspaceDir, ['commit', '-m', msg]);
    if (commit.status !== 0) {
      return { ok: false, error: commit.stderr || 'Failed to commit changes.' };
    }
  }

  const push = runGit(workspaceDir, ['push', '-u', 'origin', activeBranch], 45000);
  if (push.status !== 0) {
    const stderr = String(push.stderr || '');
    if (/403|denied|permission/i.test(stderr)) {
      return {
        ok: false,
        error:
          'You do not have push access to `origin`. Click "Fork to My GitHub" first so you can push to your fork and open a Pull Request!',
      };
    }
    return { ok: false, error: stderr || 'Failed to push branch to origin.' };
  }

  const title = String(prTitle || commitMessage || activeBranch).trim();
  const body =
    String(prBody || '').trim() ||
    'Opened via **PipeGravity** inside Google Antigravity.';

  const ghArgs = ['pr', 'create'];
  if (draft !== false) {
    ghArgs.push('--draft');
  }
  ghArgs.push('--base', resolvedBase, '--title', title, '--body', body);

  // When working in a fork (`upstream` exists), target upstream unless user explicitly picked `origin`
  const upstreamSlug = parseGithubRepoSlug(snap.upstreamUrl);
  const originSlug = parseGithubRepoSlug(snap.remoteUrl);
  if (upstreamSlug && targetRepo !== 'origin') {
    ghArgs.push('--repo', upstreamSlug);
    const forkOwner = originSlug.split('/')[0] || gh.login;
    if (forkOwner) {
      ghArgs.push('--head', `${forkOwner}:${activeBranch}`);
    }
  }

  const prRes = spawnSync('gh', ghArgs, {
    cwd: workspaceDir,
    env: buildChildEnv(),
    encoding: 'utf8',
    timeout: 30000,
  });

  if (prRes.status !== 0) {
    return {
      ok: false,
      error: prRes.stderr || prRes.stdout || 'gh pr create failed.',
    };
  }

  const prUrl = prRes.stdout.trim().split(/\r?\n/).pop() || '';
  return {
    ok: true,
    draft: draft !== false,
    branch: activeBranch,
    baseBranch: resolvedBase,
    prUrl,
  };
}

export function createBranchAndDraftPr(workspaceDir, opts = {}) {
  return createPullRequest(workspaceDir, { ...opts, draft: true });
}

/**
 * Validates and normalizes a Git repository URL or `owner/repo` shorthand.
 * Rejects leading `-` flags and whitespace to prevent `git clone` argument injection.
 */
export function normalizeCloneRepoUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || trimmed.startsWith('-') || /\s/.test(trimmed)) {
    return { ok: false, url: '', folderName: '', error: 'Enter a valid Git repository URL (e.g. https://github.com/owner/repo).' };
  }

  let url = trimmed;
  // Support `owner/repo` GitHub shorthand
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
    url = `https://github.com/${trimmed}.git`;
  } else if (
    !/^(?:https?:\/\/|ssh:\/\/|git@|file:\/\/)/i.test(trimmed)
  ) {
    return {
      ok: false,
      url: '',
      folderName: '',
      error: 'Repository URL must start with https://, git@, ssh://, or use owner/repo shorthand.',
    };
  }

  const stripped = url.replace(/\/+$/, '').replace(/\.git$/i, '');
  const seg = stripped.split(/[/:]/).filter(Boolean).pop() || '';
  const folderName = seg.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!folderName || folderName === '.' || folderName === '..') {
    return { ok: false, url: '', folderName: '', error: 'Could not determine a valid folder name from that Git URL.' };
  }

  return { ok: true, url, folderName, error: '' };
}

/**
 * Safely clones a Git repository into `<parentDir>/<folderName>` (or opens it if already cloned there).
 */
export function cloneGitRepository(rawRepoUrl, parentDir, customFolderName = '') {
  const parsed = normalizeCloneRepoUrl(rawRepoUrl);
  if (!parsed.ok) {
    return { ok: false, targetDir: '', error: parsed.error };
  }

  const slug = String(customFolderName || parsed.folderName)
    .replace(/[^A-Za-z0-9._ -]+/g, '')
    .trim()
    .replace(/\s+/g, '-');
  if (!slug || slug === '.' || slug === '..') {
    return { ok: false, targetDir: '', error: 'Invalid target folder name.' };
  }

  const targetDir = path.join(parentDir, slug);
  if (fs.existsSync(targetDir)) {
    if (fs.existsSync(path.join(targetDir, '.git'))) {
      return {
        ok: true,
        targetDir,
        alreadyExisted: true,
        message: `Opened existing repository at ${targetDir}.`,
      };
    }
    return {
      ok: false,
      targetDir,
      error: `Folder "${slug}" already exists inside ${parentDir} and is not a Git repository.`,
    };
  }

  const res = spawnSync('git', ['clone', '--', parsed.url, targetDir], {
    cwd: parentDir,
    env: buildChildEnv(),
    encoding: 'utf8',
    timeout: 120000,
  });

  if (res.status !== 0) {
    return {
      ok: false,
      targetDir,
      error: (res.stderr || res.stdout || 'git clone failed.').trim().slice(0, 320),
    };
  }

  return {
    ok: true,
    targetDir,
    alreadyExisted: false,
    message: `Cloned ${slug} into ${targetDir}.`,
  };
}

/**
 * Connects, updates, or disconnects the Git remote (`origin` by default) for a workspace
 * without modifying any local files or commits.
 */
export function manageGitRemote(workspaceDir, { action = 'connect', remoteUrl = '', remoteName = 'origin' } = {}) {
  const safeRemote = /^[A-Za-z0-9._-]+$/.test(String(remoteName || '').trim())
    ? String(remoteName).trim()
    : 'origin';

  if (action === 'disconnect') {
    const existing = runGit(workspaceDir, ['remote', 'get-url', safeRemote]);
    if (existing.status !== 0) {
      return { ok: true, remoteUrl: '', message: `Remote "${safeRemote}" is already disconnected.` };
    }
    const rmRes = runGit(workspaceDir, ['remote', 'remove', safeRemote]);
    if (rmRes.status !== 0) {
      return {
        ok: false,
        remoteUrl: existing.stdout.trim(),
        error: (rmRes.stderr || rmRes.stdout || 'Failed to disconnect Git remote.').trim().slice(0, 260),
      };
    }
    return {
      ok: true,
      remoteUrl: '',
      message: `Disconnected Git remote "${safeRemote}". Local files & commits are untouched.`,
    };
  }

  const parsed = normalizeCloneRepoUrl(remoteUrl);
  if (!parsed.ok) {
    return { ok: false, remoteUrl: '', error: parsed.error };
  }

  const existing = runGit(workspaceDir, ['remote', 'get-url', safeRemote]);
  const res =
    existing.status === 0
      ? runGit(workspaceDir, ['remote', 'set-url', safeRemote, parsed.url])
      : runGit(workspaceDir, ['remote', 'add', safeRemote, parsed.url]);

  if (res.status !== 0) {
    return {
      ok: false,
      remoteUrl: '',
      error: (res.stderr || res.stdout || 'Failed to connect Git remote.').trim().slice(0, 260),
    };
  }

  return {
    ok: true,
    remoteUrl: parsed.url,
    message:
      existing.status === 0
        ? `Updated "${safeRemote}" remote to ${parsed.url}.`
        : `Connected "${safeRemote}" remote to ${parsed.url}.`,
  };
}
