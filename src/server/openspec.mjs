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
    const child = spawn('openspec', ['--version'], {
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
    const res = spawnSync('openspec', ['--version'], {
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

function countSpecFiles(dir, depth = 0) {
  if (depth > 3 || !fs.existsSync(dir)) return 0;
  let count = 0;
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        count += countSpecFiles(full, depth + 1);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
        count += 1;
      }
    }
  } catch {
    // ignore
  }
  return count;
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
  const validateCommand = hasGlobalBin
    ? 'openspec validate'
    : hasLocalBin
      ? 'npx openspec validate'
      : '';

  if (!rootDir) {
    return {
      initialized: false,
      dirName: null,
      cliAvailable,
      validateCommand: '',
      specsCount: 0,
      activeChanges: [],
    };
  }

  const specsCount = countSpecFiles(path.join(rootDir, 'specs'));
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
    specsCount,
    activeChanges,
  };
}
