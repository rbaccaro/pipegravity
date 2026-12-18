// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { buildChildEnv, IS_WINDOWS, pathToFileUri } from './platform.mjs';

let openspecCliCache = { checkedAt: 0, globalAvailable: false };
let openspecRefreshInFlight = false;

function refreshOpenspecCliAsync() {
  if (openspecRefreshInFlight) return;
  openspecRefreshInFlight = true;
  try {
    const child = IS_WINDOWS
      ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'openspec', '--version'], {
          env: buildChildEnv(),
          stdio: 'ignore',
          windowsHide: true,
        })
      : spawn('openspec', ['--version'], {
          env: buildChildEnv(),
          stdio: 'ignore',
        });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, 2000);
    const finish = (available) => {
      clearTimeout(timer);
      openspecCliCache = { checkedAt: Date.now(), globalAvailable: available };
      openspecRefreshInFlight = false;
    };
    child.on('error', () => finish(false));
    child.on('close', (code) => finish(code === 0));
  } catch {
    openspecCliCache = { checkedAt: Date.now(), globalAvailable: false };
    openspecRefreshInFlight = false;
  }
}

function checkGlobalOpenspecCli() {
  const now = Date.now();
  if (openspecCliCache.checkedAt > 0) {
    if (now - openspecCliCache.checkedAt < 30000) {
      return openspecCliCache.globalAvailable;
    }
    // Stale-while-revalidate: never block passive polls on cache expiry
    refreshOpenspecCliAsync();
    return openspecCliCache.globalAvailable;
  }
  let available = false;
  try {
    const res = IS_WINDOWS
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'openspec', '--version'], {
          env: buildChildEnv(),
          encoding: 'utf8',
          timeout: 2000,
          windowsHide: true,
        })
      : spawnSync('openspec', ['--version'], {
          env: buildChildEnv(),
          encoding: 'utf8',
          timeout: 2000,
        });
    available = res.status === 0;
  } catch {
    available = false;
  }
  openspecCliCache = { checkedAt: now, globalAvailable: available };
  return available;
}

function collectSpecFiles(specsDir, workspaceDir, depth = 0, out = []) {
  if (depth > 3 || !fs.existsSync(specsDir)) return out;
  try {
    for (const ent of fs.readdirSync(specsDir, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(specsDir, ent.name);
      if (ent.isDirectory()) {
        collectSpecFiles(full, workspaceDir, depth + 1, out);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
        const baseNoExt = ent.name.replace(/\.md$/i, '');
        const parentName = path.basename(path.dirname(full));
        const isGenericName = /^(?:spec|index|readme)$/i.test(baseNoExt);
        const id =
          isGenericName && parentName && parentName !== 'specs'
            ? parentName
            : baseNoExt;
        const relPath = path.relative(workspaceDir, full).split(path.sep).join('/');
        out.push({
          id,
          title: extractMarkdownTitle(full, id),
          fileUri: pathToFileUri(full),
          relPath,
        });
      }
    }
  } catch {
    // ignore
  }
  return out;
}

function detectPackageManagerForScript(workspaceDir) {
  if (fs.existsSync(path.join(workspaceDir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(workspaceDir, 'yarn.lock'))) return 'yarn';
  if (
    fs.existsSync(path.join(workspaceDir, 'bun.lock')) ||
    fs.existsSync(path.join(workspaceDir, 'bun.lockb'))
  ) {
    return 'bun';
  }
  return 'npm';
}

function detectPackageValidateSpecsCommand(workspaceDir) {
  const pkgPath = path.join(workspaceDir, 'package.json');
  if (!fs.existsSync(pkgPath)) return '';
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    const scriptKey = scripts['validate:specs']
      ? 'validate:specs'
      : scripts['openspec:validate']
        ? 'openspec:validate'
        : '';
    if (!scriptKey) return '';
    const pm = detectPackageManagerForScript(workspaceDir);
    return `${pm} run ${scriptKey}`;
  } catch {
    return '';
  }
}

/**
 * Scaffolds a lightweight, project-agnostic OpenSpec structure (`openspec/project.md`,
 * `openspec/specs/`, `openspec/changes/`) for newly created workspaces without overwriting
 * existing files.
 */
export function scaffoldOpenSpecWorkspace(targetDir, projectName = '') {
  const openspecDir = path.join(targetDir, 'openspec');
  const specsDir = path.join(openspecDir, 'specs');
  const changesDir = path.join(openspecDir, 'changes');
  const projectMdPath = path.join(openspecDir, 'project.md');

  fs.mkdirSync(specsDir, { recursive: true });
  fs.mkdirSync(changesDir, { recursive: true });

  if (!fs.existsSync(projectMdPath)) {
    const safeName = String(projectName || path.basename(targetDir) || 'My App')
      .replace(/[\r\n]+/g, ' ')
      .trim();
    fs.writeFileSync(
      projectMdPath,
      [
        `# ${safeName} — Project Context`,
        '',
        '## Purpose',
        `Living specification and project context for **${safeName}**. Keep this file updated as the app evolves so every collaborator and AI session stays aligned.`,
        '',
        '## Tech Stack',
        '- Frontend / Runtime: *(auto-detected as you build)*',
        '- Styling & UI: *(update when you choose a framework or design system)*',
        '- Testing & Verification: *(lint, unit tests, Playwright E2E)*',
        '',
        '## Architecture Rules',
        '- Keep local UI preview lightweight and runnable with zero external database prerequisites.',
        '- Never commit secrets, `.env` files, or credentials.',
        '- Verify changes visually in Live Preview before opening a PR or publishing.',
        '',
        '## Conventions',
        '- Track non-trivial features in `openspec/changes/<change-id>/` (`proposal.md`, `tasks.md`).',
        '- Document durable domain behavior under `openspec/specs/`.',
        '',
      ].join('\n'),
      'utf8',
    );
  }

  return { openspecDir, projectMdPath };
}

function extractMarkdownTitle(filePath, fallbackId) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const heading = raw.match(/^#\s+(.+)$/m);
    if (heading && heading[1].trim()) {
      return heading[1].trim().replace(/^Proposal:\s*/i, '').slice(0, 100);
    }
  } catch {
    // ignore
  }
  return String(fallbackId || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function parseTaskChecklist(tasksFilePath) {
  let tasksDone = 0;
  let tasksTotal = 0;
  try {
    if (!fs.existsSync(tasksFilePath)) return { tasksDone: 0, tasksTotal: 0 };
    const text = fs.readFileSync(tasksFilePath, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*[-*]\s+\[[xX]\]\s+/.test(line)) {
        tasksDone += 1;
        tasksTotal += 1;
      } else if (/^\s*[-*]\s+\[\s\]\s+/.test(line)) {
        tasksTotal += 1;
      }
    }
  } catch {
    // ignore
  }
  return { tasksDone, tasksTotal };
}

/**
 * Inspects a workspace for Fission-AI/OpenSpec (`openspec/` or `.openspec/`)
 * with zero runtime dependencies. Reads domain specs and active change proposals + task progress.
 */
export function inspectOpenSpec(workspaceDir) {
  let rootDir = null;
  let dirName = null;

  for (const candidate of ['openspec', '.openspec']) {
    const full = path.join(workspaceDir, candidate);
    try {
      if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
        rootDir = full;
        dirName = candidate;
        break;
      }
    } catch {
      // ignore
    }
  }

  const localBin = path.join(
    workspaceDir,
    'node_modules',
    '.bin',
    IS_WINDOWS ? 'openspec.cmd' : 'openspec',
  );
  const hasLocalBin = fs.existsSync(localBin);
  const hasGlobalBin = checkGlobalOpenspecCli();
  const cliAvailable = hasGlobalBin || hasLocalBin;
  const pkgValidateCmd = detectPackageValidateSpecsCommand(workspaceDir);
  const validateCommand = pkgValidateCmd
    ? pkgValidateCmd
    : hasGlobalBin
      ? 'openspec validate --all --strict'
      : hasLocalBin
        ? 'npx openspec validate --all --strict'
        : '';

  if (!rootDir) {
    return {
      initialized: false,
      dirName: null,
      cliAvailable,
      validateCommand: '',
      hasProjectContext: false,
      projectContextUri: null,
      specsCount: 0,
      specs: [],
      activeChanges: [],
    };
  }

  const projectContextPath = path.join(rootDir, 'project.md');
  const hasProjectContext = fs.existsSync(projectContextPath);
  const projectContextUri = hasProjectContext ? pathToFileUri(projectContextPath) : null;

  const specs = collectSpecFiles(path.join(rootDir, 'specs'), workspaceDir).sort(
    (a, b) => a.id.localeCompare(b.id) || a.relPath.localeCompare(b.relPath),
  );
  const specsCount = specs.length;
  const changesRoot = path.join(rootDir, 'changes');
  const activeChanges = [];

  if (fs.existsSync(changesRoot)) {
    try {
      const entries = fs.readdirSync(changesRoot, { withFileTypes: true });
      for (const ent of entries) {
        if (!ent.isDirectory() || ent.name === 'archive' || ent.name.startsWith('.')) {
          continue;
        }
        const changeDir = path.join(changesRoot, ent.name);
        const proposalPath = path.join(changeDir, 'proposal.md');
        const designPath = path.join(changeDir, 'design.md');
        const tasksPath = path.join(changeDir, 'tasks.md');

        const hasProposal = fs.existsSync(proposalPath);
        const hasDesign = fs.existsSync(designPath);
        const hasTasks = fs.existsSync(tasksPath);
        const title = hasProposal
          ? extractMarkdownTitle(proposalPath, ent.name)
          : extractMarkdownTitle('', ent.name);
        const { tasksDone, tasksTotal } = parseTaskChecklist(tasksPath);

        activeChanges.push({
          id: ent.name,
          title,
          tasksDone,
          tasksTotal,
          proposalUri: hasProposal ? pathToFileUri(proposalPath) : null,
          designUri: hasDesign ? pathToFileUri(designPath) : null,
          tasksUri: hasTasks ? pathToFileUri(tasksPath) : null,
        });
      }
    } catch {
      // ignore
    }
  }

  return {
    initialized: true,
    dirName,
    cliAvailable,
    validateCommand,
    hasProjectContext,
    projectContextUri,
    specsCount,
    specs,
    activeChanges,
  };
}
