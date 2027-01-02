// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectCloudAndQuality } from './cloud-integrations.mjs';
import { BUILTIN_STATIC_CMD } from './static-server.mjs';

const CONFIG_FILENAME = '.pipegravity.json';

export function getStateFilePath(env = process.env) {
  const pluginDataDir = typeof env?.PLUGIN_DATA === 'string' ? env.PLUGIN_DATA.trim() : '';
  if (pluginDataDir) {
    try {
      fs.mkdirSync(pluginDataDir, { recursive: true });
      return path.join(pluginDataDir, 'pipegravity-state.json');
    } catch {
      // fall through
    }
  }

  const geminiConfigDir = path.join(os.homedir(), '.gemini', 'config');
  try {
    if (fs.existsSync(geminiConfigDir)) {
      return path.join(geminiConfigDir, '.pipegravity-state.json');
    }
  } catch {
    // fallback to tmpdir
  }
  let userSlug = 'user';
  try {
    const u = os.userInfo();
    userSlug = String(typeof u.uid === 'number' && u.uid >= 0 ? u.uid : u.username || 'user').replace(
      /[^A-Za-z0-9_-]+/g,
      '_',
    );
  } catch {
    userSlug = 'user';
  }
  const userTmpDir = path.join(os.tmpdir(), `pipegravity-${userSlug}`);
  try {
    fs.mkdirSync(userTmpDir, { recursive: true, mode: 0o700 });
  } catch {
    // ignore
  }
  return path.join(userTmpDir, 'pipegravity-state.json');
}

export function loadPersistedState(stateFilePath = getStateFilePath()) {
  try {
    if (fs.existsSync(stateFilePath)) {
      const raw = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
      if (raw && typeof raw === 'object') {
        return {
          lastWorkspace: typeof raw.lastWorkspace === 'string' ? raw.lastWorkspace : null,
          recentWorkspaces: Array.isArray(raw.recentWorkspaces)
            ? raw.recentWorkspaces.filter((w) => typeof w === 'string')
            : [],
          autoHeal: Boolean(raw.autoHeal),
          autoReportCrashes: Boolean(raw.autoReportCrashes),
          reportedCrashKeys: Array.isArray(raw.reportedCrashKeys)
            ? raw.reportedCrashKeys.filter((k) => typeof k === 'string').slice(-100)
            : [],
          workspaceOverrides:
            raw.workspaceOverrides && typeof raw.workspaceOverrides === 'object'
              ? raw.workspaceOverrides
              : {},
          stepHistory:
            raw.stepHistory && typeof raw.stepHistory === 'object' ? raw.stepHistory : {},
        };
      }
    }
  } catch {
    // ignore corrupt state file
  }
  return {
    lastWorkspace: null,
    recentWorkspaces: [],
    autoHeal: false,
    autoReportCrashes: false,
    reportedCrashKeys: [],
    workspaceOverrides: {},
    stepHistory: {},
  };
}

export function savePersistedState(state, stateFilePath = getStateFilePath()) {
  try {
    const dir = path.dirname(stateFilePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpFile = `${stateFilePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpFile, stateFilePath);
    try {
      fs.chmodSync(stateFilePath, 0o600);
    } catch {
      // Windows / restricted fs
    }
  } catch {
    // non-fatal
  }
}

/**
 * Detects an ancestor repository root when PipeGravity is installed locally inside
 * `<repo>/.agents/plugins/pipegravity/` or `<repo>/_agents/plugins/pipegravity/`.
 */
export function detectAncestorWorkspace(pluginRoot) {
  if (!pluginRoot) return null;
  const normalized = path.resolve(pluginRoot);
  const parts = normalized.split(path.sep);
  for (let i = parts.length - 1; i >= 1; i -= 1) {
    const seg = parts[i];
    const prev = parts[i - 1];
    if (
      seg === 'plugins' &&
      (prev === '.agents' || prev === '_agents' || prev === '.agent' || prev === '_agent')
    ) {
      const candidate = parts.slice(0, i - 1).join(path.sep) || path.sep;
      if (isValidDirectory(candidate)) return candidate;
    }
  }
  return null;
}

export function isValidDirectory(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function isSameDirectory(dirA, dirB) {
  if (!dirA || !dirB || typeof dirA !== 'string' || typeof dirB !== 'string') return false;
  try {
    return fs.realpathSync(path.resolve(dirA)) === fs.realpathSync(path.resolve(dirB));
  } catch {
    return path.resolve(dirA) === path.resolve(dirB);
  }
}

function canonicalizePath(dirPath) {
  const resolved = path.resolve(dirPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    try {
      const canonParent = fs.realpathSync(path.dirname(resolved));
      return path.join(canonParent, path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

/**
 * Expands leading `~` or `~/...` to `os.homedir()` across macOS, Linux, and Windows.
 */
export function expandUserPath(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return '';
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

/**
 * Returns true if `dirPath` is unset, missing, or points to a broad OS container
 * (`$HOME`, `/`, `/Users`, `/home`, `os.tmpdir()`) that MUST NEVER be treated as a single
 * web app repository (preventing accidental `$HOME` scanning, serving, or `git init`).
 */
export function isUnboundWorkspaceDir(dirPath) {
  const expanded = expandUserPath(dirPath);
  if (!expanded || !isValidDirectory(expanded)) return true;
  const resolved = canonicalizePath(expanded);
  const home = canonicalizePath(os.homedir());
  const tmp = canonicalizePath(os.tmpdir());
  const root = path.parse(resolved).root;
  const usersParent = path.dirname(home);

  if (
    resolved === home ||
    resolved === tmp ||
    resolved === root ||
    (usersParent && usersParent !== root && resolved === usersParent)
  ) {
    return true;
  }
  return false;
}

/**
 * Detects a safe, existing dedicated parent directory for creating brand-new projects
 * (e.g. `~/Projects` or `~/Apps`).
 * Returns `null` if no dedicated parent folder can be verified safely on disk so the UI
 * and agent explicitly ask the user to point to their preferred folder instead of guessing!
 *
 * @param {Record<string, any> | null} [persistedState]
 * @returns {string | null}
 */
export function detectSafeProjectsParentDir(persistedState = null) {
  const candidates = [];
  if (Array.isArray(persistedState?.recentWorkspaces)) {
    for (const rw of persistedState.recentWorkspaces) {
      if (rw && isValidDirectory(rw) && !isUnboundWorkspaceDir(rw) && !isInstalledPluginCachePath(rw)) {
        candidates.push(path.dirname(canonicalizePath(rw)));
      }
    }
  }
  if (
    persistedState?.lastWorkspace &&
    isValidDirectory(persistedState.lastWorkspace) &&
    !isUnboundWorkspaceDir(persistedState.lastWorkspace) &&
    !isInstalledPluginCachePath(persistedState.lastWorkspace)
  ) {
    candidates.push(path.dirname(canonicalizePath(persistedState.lastWorkspace)));
  }

  const home = os.homedir();
  candidates.push(
    path.join(home, 'Documents', 'Apps'),
    path.join(home, 'Projects'),
    path.join(home, 'Developer'),
    path.join(home, 'Apps'),
  );

  for (const cand of candidates) {
    if (!cand || !isValidDirectory(cand)) continue;
    if (isUnboundWorkspaceDir(cand) || isInstalledPluginCachePath(cand) || isAntigravityPluginRepo(cand)) {
      continue;
    }
    try {
      fs.accessSync(cand, fs.constants.W_OK);
      return canonicalizePath(cand);
    } catch {
      // not writable
    }
  }

  return null;
}

/**
 * Returns true if `dirPath` points inside an installed plugin cache directory
 * (e.g. `~/.gemini/config/plugins/*` or `<repo>/.agents/plugins/*`).
 */
export function isInstalledPluginCachePath(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  const normalized = path.resolve(dirPath).replace(/\\/g, '/');
  return /\/(?:\.gemini\/config\/plugins|\.antigravity\/plugins|\.agents\/plugins|_agents\/plugins|\.agent\/plugins|_agent\/plugins)(?:\/|$)/i.test(
    normalized,
  );
}

/**
 * Returns true when `dir` is an Antigravity MCP plugin source/bundle directory
 * (`plugin.json` + `mcp_config.json`) with NO web app dev script (`dev`, `dev:preview`,
 * `start`, `serve`) and NO `index.html`.
 */
export function isAntigravityPluginRepo(dir) {
  if (!isValidDirectory(dir)) return false;
  try {
    const hasPluginJson =
      fs.existsSync(path.join(dir, 'plugin.json')) &&
      fs.statSync(path.join(dir, 'plugin.json')).isFile();
    const hasMcpConfig =
      fs.existsSync(path.join(dir, 'mcp_config.json')) &&
      fs.statSync(path.join(dir, 'mcp_config.json')).isFile();
    if (!hasPluginJson || !hasMcpConfig) return false;

    if (
      (fs.existsSync(path.join(dir, 'index.html')) &&
        fs.statSync(path.join(dir, 'index.html')).isFile()) ||
      (fs.existsSync(path.join(dir, 'public', 'index.html')) &&
        fs.statSync(path.join(dir, 'public', 'index.html')).isFile())
    ) {
      return false;
    }

    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
      for (const key of ['dev', 'dev:preview', 'start', 'serve']) {
        if (typeof scripts[key] === 'string' && scripts[key].trim()) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

function normalizeProjectSlug(raw) {
  return String(raw || '')
    .replace(/^@[^/]+\//, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function tokenizeProjectSlug(raw) {
  return String(raw || '')
    .replace(/^@[^/]+\//, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 2);
}

function looksLikeWebOrCodeProject(dirPath) {
  const markers = [
    'package.json',
    'index.html',
    path.join('public', 'index.html'),
    '.pipegravity.json',
    'pyproject.toml',
    'requirements.txt',
    'go.mod',
    'Cargo.toml',
    'hugo.toml',
    'index.php',
  ];
  return markers.some((rel) => {
    try {
      return fs.existsSync(path.join(dirPath, rel));
    } catch {
      return false;
    }
  });
}

const SKIPPED_BROWSE_DIR_NAMES = new Set([
  'node_modules',
  'bower_components',
  'Library',
  'AppData',
  '$Recycle.Bin',
  'System Volume Information',
  '__pycache__',
]);

/**
 * Safely lists visible subdirectories inside `dirPath` (never reading `.env` or file contents)
 * so non-technical users can visually browse and pick an existing project folder or a parent
 * folder for a brand-new project without typing terminal paths.
 *
 * @param {string | null | undefined} dirPath
 * @param {{ persistedState?: Record<string, any> | null, limit?: number }} [options]
 */
export function browseDirectoryEntries(dirPath, { persistedState = null, limit = 80 } = {}) {
  const expanded = expandUserPath(dirPath);
  let baseDir = '';
  if (expanded && isValidDirectory(expanded)) {
    baseDir = canonicalizePath(expanded);
  } else if (expanded) {
    const parentCand = path.dirname(path.resolve(expanded));
    if (isValidDirectory(parentCand)) {
      baseDir = canonicalizePath(parentCand);
    }
  }
  if (!baseDir) {
    baseDir =
      detectSafeProjectsParentDir(persistedState) || canonicalizePath(os.homedir());
  }

  const rootPath = path.parse(baseDir).root;
  const parentDir = baseDir !== rootPath ? path.dirname(baseDir) : null;
  const canSelectAsProject =
    !isUnboundWorkspaceDir(baseDir) &&
    !isInstalledPluginCachePath(baseDir) &&
    !isAntigravityPluginRepo(baseDir);

  let rawEntries = [];
  try {
    rawEntries = fs.readdirSync(baseDir, { withFileTypes: true });
  } catch {
    rawEntries = [];
  }

  const subdirs = [];
  for (const dirent of rawEntries) {
    if (!dirent.isDirectory()) continue;
    const name = dirent.name;
    if (!name || name.startsWith('.') || SKIPPED_BROWSE_DIR_NAMES.has(name)) continue;
    const fullPath = path.join(baseDir, name);
    if (isInstalledPluginCachePath(fullPath)) continue;
    const pluginRepo = isAntigravityPluginRepo(fullPath);
    const isProject = !pluginRepo && looksLikeWebOrCodeProject(fullPath);
    let framework = '';
    if (isProject) {
      try {
        framework = detectWorkspaceStack(fullPath).framework;
      } catch {
        framework = 'project';
      }
    } else if (pluginRepo) {
      framework = 'plugin';
    }
    subdirs.push({
      name,
      path: canonicalizePath(fullPath),
      isProject,
      isPluginRepo: pluginRepo,
      framework,
    });
  }

  subdirs.sort((a, b) => {
    if (a.isProject !== b.isProject) return a.isProject ? -1 : 1;
    if (a.isPluginRepo !== b.isPluginRepo) return a.isPluginRepo ? 1 : -1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  return {
    currentDir: baseDir,
    parentDir,
    canSelectAsProject,
    isCurrentDirProject: canSelectAsProject && looksLikeWebOrCodeProject(baseDir),
    entries: subdirs.slice(0, Math.max(1, Number(limit) || 80)),
  };
}

function migrateWorkspaceStateKeys(persistedState, oldKeys, newPath, stateFilePath) {
  if (!persistedState || typeof persistedState !== 'object') return;
  let mutated = false;

  if (!persistedState.workspaceOverrides || typeof persistedState.workspaceOverrides !== 'object') {
    persistedState.workspaceOverrides = {};
  }
  if (!persistedState.stepHistory || typeof persistedState.stepHistory !== 'object') {
    persistedState.stepHistory = {};
  }

  for (const oldKey of oldKeys) {
    if (!oldKey || oldKey === newPath) continue;
    if (persistedState.workspaceOverrides[oldKey]) {
      persistedState.workspaceOverrides[newPath] = {
        ...persistedState.workspaceOverrides[oldKey],
        ...(persistedState.workspaceOverrides[newPath] || {}),
      };
      delete persistedState.workspaceOverrides[oldKey];
      mutated = true;
    }
    if (persistedState.stepHistory[oldKey]) {
      persistedState.stepHistory[newPath] = {
        ...persistedState.stepHistory[oldKey],
        ...(persistedState.stepHistory[newPath] || {}),
      };
      delete persistedState.stepHistory[oldKey];
      mutated = true;
    }
    if (persistedState.lastWorkspace === oldKey) {
      persistedState.lastWorkspace = newPath;
      mutated = true;
    }
  }

  if (Array.isArray(persistedState.recentWorkspaces)) {
    const oldSet = new Set(oldKeys.filter(Boolean));
    const hadOld = persistedState.recentWorkspaces.some((w) => oldSet.has(w));
    if (hadOld) {
      const seen = new Set();
      const updated = [];
      for (const item of persistedState.recentWorkspaces) {
        const mapped = oldSet.has(item) ? newPath : item;
        if (!seen.has(mapped)) {
          seen.add(mapped);
          updated.push(mapped);
        }
      }
      persistedState.recentWorkspaces = updated;
      mutated = true;
    }
  }

  if (mutated && stateFilePath !== false) {
    savePersistedState(persistedState, stateFilePath || getStateFilePath());
  }
}

/**
 * Self-heals a missing workspace folder when the user renamed or normalized a project folder
 * inside the same parent directory (e.g. `My App` -> `My.App`).
 * Automatically migrates `workspaceOverrides`, `stepHistory`, `lastWorkspace`, and `recentWorkspaces`.
 *
 * @param {string} missingPath
 * @param {Record<string, any> | null} [persistedState]
 * @param {string | false} [stateFilePath]
 * @returns {string | null}
 */
export function healRenamedWorkspacePath(missingPath, persistedState = null, stateFilePath = undefined) {
  if (!missingPath || typeof missingPath !== 'string') return null;
  if (isValidDirectory(missingPath)) return canonicalizePath(missingPath);

  const absMissing = path.resolve(missingPath);
  const parentDir = path.dirname(absMissing);
  if (!parentDir || parentDir === absMissing || !isValidDirectory(parentDir)) {
    return null;
  }

  const oldBase = path.basename(absMissing);
  const oldSlug = normalizeProjectSlug(oldBase);
  const oldTokens = tokenizeProjectSlug(oldBase);

  const prevOverride =
    persistedState?.workspaceOverrides?.[absMissing] ||
    persistedState?.workspaceOverrides?.[missingPath] ||
    null;
  const overrideName = String(prevOverride?.projectName || '').trim();
  const overrideSlug = normalizeProjectSlug(overrideName);
  const overrideTokens = tokenizeProjectSlug(overrideName);

  const now = Date.now();
  const RENAME_WINDOW_MS = 15 * 60 * 1000;
  let bestCandidate = null;
  let bestScore = 0;
  let bestMtime = 0;

  let entries = [];
  try {
    entries = fs.readdirSync(parentDir, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'node_modules') {
      continue;
    }
    const sibPath = path.join(parentDir, ent.name);
    if (isInstalledPluginCachePath(sibPath) || isAntigravityPluginRepo(sibPath)) {
      continue;
    }

    let sibPkgName = '';
    const pkgPath = path.join(sibPath, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (typeof pkg?.name === 'string') sibPkgName = pkg.name;
      } catch {
        // ignore invalid json
      }
    }

    const sibCfg = readProjectConfigFile(sibPath);
    const sibCfgName = typeof sibCfg?.projectName === 'string' ? sibCfg.projectName : '';

    const sibFolderSlug = normalizeProjectSlug(ent.name);
    const sibFolderTokens = tokenizeProjectSlug(ent.name);
    const sibPkgSlug = normalizeProjectSlug(sibPkgName);
    const sibPkgTokens = tokenizeProjectSlug(sibPkgName);
    const sibCfgSlug = normalizeProjectSlug(sibCfgName);

    let score = 0;
    if (
      (overrideSlug &&
        (sibPkgSlug === overrideSlug ||
          sibFolderSlug === overrideSlug ||
          sibCfgSlug === overrideSlug)) ||
      (oldSlug &&
        (sibFolderSlug === oldSlug || sibPkgSlug === oldSlug || sibCfgSlug === oldSlug))
    ) {
      score = 100;
    } else if (
      (oldSlug.length >= 4 &&
        (sibFolderSlug.startsWith(oldSlug) ||
          (sibFolderSlug.length >= 4 && oldSlug.startsWith(sibFolderSlug)) ||
          (sibPkgSlug.length >= 4 &&
            (sibPkgSlug.startsWith(oldSlug) || oldSlug.startsWith(sibPkgSlug))))) ||
      (oldTokens.length >= 2 &&
        (oldTokens.every((t) => sibFolderTokens.includes(t)) ||
          oldTokens.every((t) => sibPkgTokens.includes(t)))) ||
      (overrideTokens.length >= 2 &&
        (overrideTokens.every((t) => sibFolderTokens.includes(t)) ||
          overrideTokens.every((t) => sibPkgTokens.includes(t))))
    ) {
      score = 80;
    } else if (looksLikeWebOrCodeProject(sibPath)) {
      try {
        const st = fs.statSync(sibPath);
        const ts = Math.max(st.ctimeMs || 0, st.mtimeMs || 0);
        if (now - ts <= RENAME_WINDOW_MS) {
          score = 50;
        }
      } catch {
        // ignore
      }
    }

    if (score > 0) {
      let mtime = 0;
      try {
        const st = fs.statSync(sibPath);
        mtime = Math.max(st.ctimeMs || 0, st.mtimeMs || 0);
      } catch {
        mtime = 0;
      }
      if (score > bestScore || (score === bestScore && mtime > bestMtime)) {
        bestScore = score;
        bestMtime = mtime;
        bestCandidate = sibPath;
      }
    }
  }

  if (!bestCandidate) return null;

  const newPath = canonicalizePath(bestCandidate);
  migrateWorkspaceStateKeys(
    persistedState,
    [missingPath, absMissing, canonicalizePath(absMissing)],
    newPath,
    stateFilePath,
  );
  return newPath;
}

function isAllowedImplicitWorkspace(candidate, pluginRoot) {
  if (!candidate || !isValidDirectory(candidate)) return false;
  if (pluginRoot && isSameDirectory(candidate, pluginRoot)) return false;
  if (isInstalledPluginCachePath(candidate)) return false;
  if (isAntigravityPluginRepo(candidate)) return false;
  return true;
}

/**
 * Resolves the active workspace directory dynamically with zero hardcoded paths.
 * Automatically self-heals renamed project folders and never falls back onto `pluginRoot`
 * or any non-web Antigravity plugin source repo unless explicitly requested via
 * `explicitWorkspace` or live IDE `mcpRoots`.
 *
 * @param {{
 *   explicitWorkspace?: string | null,
 *   mcpRoots?: string[],
 *   pluginRoot?: string | null,
 *   persistedState?: { lastWorkspace?: string | null, recentWorkspaces?: string[], workspaceOverrides?: Record<string, any>, stepHistory?: Record<string, any> } | null,
 *   cwd?: string,
 *   stateFilePath?: string | false
 * }} [options]
 */
export function resolveActiveWorkspace({
  explicitWorkspace = null,
  mcpRoots = [],
  pluginRoot = null,
  persistedState = null,
  cwd = process.cwd(),
  stateFilePath = undefined,
} = {}) {
  if (explicitWorkspace) {
    if (isValidDirectory(explicitWorkspace)) {
      return path.resolve(explicitWorkspace);
    }
    const healedExplicit = healRenamedWorkspacePath(explicitWorkspace, persistedState, stateFilePath);
    if (healedExplicit) return healedExplicit;
  }

  const resolvedRoots = [];
  for (const root of mcpRoots) {
    if (isValidDirectory(root)) {
      resolvedRoots.push(path.resolve(root));
      continue;
    }
    const healedRoot = healRenamedWorkspacePath(root, persistedState, stateFilePath);
    if (healedRoot) resolvedRoots.push(healedRoot);
  }
  const nonPluginRoot = resolvedRoots.find(
    (r) => !isInstalledPluginCachePath(r) && !isAntigravityPluginRepo(r),
  );
  if (nonPluginRoot) return nonPluginRoot;
  if (resolvedRoots.length > 0) return resolvedRoots[0];

  const ancestor = detectAncestorWorkspace(pluginRoot);
  if (ancestor) return ancestor;

  if (persistedState?.lastWorkspace) {
    let lw = persistedState.lastWorkspace;
    if (!isValidDirectory(lw)) {
      lw = healRenamedWorkspacePath(lw, persistedState, stateFilePath);
    }
    if (lw && isAllowedImplicitWorkspace(lw, pluginRoot)) {
      return path.resolve(lw);
    }
  }

  if (Array.isArray(persistedState?.recentWorkspaces)) {
    for (const candidate of [...persistedState.recentWorkspaces]) {
      let resolvedCand = candidate;
      if (resolvedCand && !isValidDirectory(resolvedCand)) {
        resolvedCand = healRenamedWorkspacePath(resolvedCand, persistedState, stateFilePath);
      }
      if (resolvedCand && isAllowedImplicitWorkspace(resolvedCand, pluginRoot)) {
        return path.resolve(resolvedCand);
      }
    }
  }

  if (cwd && isAllowedImplicitWorkspace(cwd, pluginRoot)) {
    return path.resolve(cwd);
  }

  return os.homedir();
}

export function isCommandOnPath(cmd, pathEnv = process.env.PATH || '') {
  const clean = String(cmd || '').trim();
  if (!clean) return false;
  const dirs = String(pathEnv || '')
    .split(path.delimiter)
    .filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? ['', '.cmd', '.exe', '.bat', '.ps1']
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, `${clean}${ext}`);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return true;
        }
      } catch {
        // ignore unreadable PATH entry
      }
    }
  }
  return false;
}

export function resolveInstalledPackageManager(preferredPm, { pathEnv = process.env.PATH || '' } = {}) {
  if (!preferredPm) return { pm: null, fallbackFrom: null };
  if (isCommandOnPath(preferredPm, pathEnv)) {
    return { pm: preferredPm, fallbackFrom: null };
  }
  for (const candidate of ['npm', 'pnpm', 'yarn', 'bun']) {
    if (candidate !== preferredPm && isCommandOnPath(candidate, pathEnv)) {
      return { pm: candidate, fallbackFrom: preferredPm };
    }
  }
  return { pm: preferredPm, fallbackFrom: null };
}

export function detectPackageManager(workspaceDir, pkgJson = null, opts = {}) {
  let detected = null;
  if (pkgJson && typeof pkgJson.packageManager === 'string') {
    const pm = pkgJson.packageManager.split('@')[0].trim();
    if (['bun', 'pnpm', 'yarn', 'npm'].includes(pm)) detected = pm;
  }
  if (
    !detected &&
    (fs.existsSync(path.join(workspaceDir, 'bun.lockb')) ||
      fs.existsSync(path.join(workspaceDir, 'bun.lock')))
  ) {
    detected = 'bun';
  } else if (!detected && fs.existsSync(path.join(workspaceDir, 'pnpm-lock.yaml'))) {
    detected = 'pnpm';
  } else if (!detected && fs.existsSync(path.join(workspaceDir, 'yarn.lock'))) {
    detected = 'yarn';
  } else if (!detected && fs.existsSync(path.join(workspaceDir, 'package-lock.json'))) {
    detected = 'npm';
  } else if (!detected) {
    detected = pkgJson ? 'npm' : null;
  }

  if (detected && opts.verifyInstalled) {
    return resolveInstalledPackageManager(detected, { pathEnv: opts.pathEnv }).pm;
  }
  return detected;
}

const PROD_CONFIRMATION_FLAGS = [
  '--confirm-production',
  '--confirm-prod',
  '--confirm-deploy',
  '--allow-production',
];

const PROD_FLAG_INLINE_RE =
  /(?:^|[\s"'`=(])(--(?:confirm-production|confirm-prod|confirm-deploy|allow-production))(?=$|[\s"'`),;\]])/;

const MAX_SCRIPT_INSPECT_BYTES = 65536; // 64 KiB bounded read

function extractLocalScriptPathFromCommand(scriptCommand) {
  const raw = String(scriptCommand || '').trim();
  if (!raw) return '';

  // Check each chained segment (`&&` or `;`) for a local script runner invocation
  const segments = raw.split(/\s*(?:&&|;)\s*/);
  for (const seg of segments) {
    const trimmed = seg.trim().replace(/^(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/, '');
    if (!trimmed) continue;

    // 1. Runner invocations: node / tsx / ts-node / npx tsx / bash / sh / zsh / python3 / ruby / deno run
    const runnerMatch = trimmed.match(
      /^(?:(?:npx|pnpm\s+exec|bunx)\s+)?(?:node|tsx|ts-node|bash|sh|zsh|python3?|ruby|deno\s+run)(?:\s+-[A-Za-z0-9-]+(?:\s+[^\s"';&|]+)?)*\s+(?:"([^"]+)"|'([^']+)'|([^\s"';&|]+))/,
    );
    if (runnerMatch) {
      const candidate = (runnerMatch[1] || runnerMatch[2] || runnerMatch[3] || '').trim();
      if (candidate && !candidate.startsWith('-') && !/^https?:\/\//i.test(candidate)) {
        return candidate;
      }
    }

    // 2. Direct relative executable: `./scripts/deploy.sh` or `"./scripts/deploy.mjs"`
    const directMatch = trimmed.match(/^(?:"(\.[^"]+)"|'(\.[^']+)'|(\.\/[^\s"';&|]+))/);
    if (directMatch) {
      const candidate = (directMatch[1] || directMatch[2] || directMatch[3] || '').trim();
      if (candidate) return candidate;
    }
  }

  return '';
}

function readBoundedFileInsideWorkspace(workspaceDir, relativeScriptPath) {
  if (!workspaceDir || !relativeScriptPath || relativeScriptPath.includes('\0')) return '';
  try {
    const resolvedRoot = path.resolve(workspaceDir);
    const resolvedTarget = path.resolve(resolvedRoot, relativeScriptPath);
    const lexicalRel = path.relative(resolvedRoot, resolvedTarget);
    if (!lexicalRel || lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) {
      return '';
    }
    if (!fs.existsSync(resolvedTarget)) return '';
    const stat = fs.statSync(resolvedTarget);
    if (!stat.isFile()) return '';

    const realRoot = fs.realpathSync(resolvedRoot);
    const realTarget = fs.realpathSync(resolvedTarget);
    const realRel = path.relative(realRoot, realTarget);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
      return '';
    }

    const bytesToRead = Math.min(stat.size, MAX_SCRIPT_INSPECT_BYTES);
    if (bytesToRead <= 0) return '';
    const buf = Buffer.alloc(bytesToRead);
    const fd = fs.openSync(realTarget, 'r');
    try {
      const readBytes = fs.readSync(fd, buf, 0, bytesToRead, 0);
      return buf.subarray(0, readBytes).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/**
 * Inspects a package.json production deploy/rollback script value and, if it invokes
 * a local script inside `workspaceDir` without already passing a confirmation flag,
 * safely reads up to 64 KiB to detect common explicit production-confirmation flags.
 *
 * @param {string} workspaceDir
 * @param {string} scriptCommand
 * @returns {string} Matched flag (e.g. `--confirm-production`) or `''`.
 */
export function detectSkipVerifySupport(workspaceDir, scriptCommand) {
  const cmd = String(scriptCommand || '').trim();
  if (!cmd || /--skip-verify\b/.test(cmd)) return false;
  const localScriptPath = extractLocalScriptPathFromCommand(cmd);
  if (!localScriptPath) return false;
  const content = readBoundedFileInsideWorkspace(workspaceDir, localScriptPath);
  if (!content) return false;
  return /(?:^|[\s"'`=(])--skip-verify(?=$|[\s"'`),;\]])/.test(content);
}

export function appendScriptFlag(pm, command, flag) {
  const cmd = String(command || '').trim();
  const cleanFlag = String(flag || '').trim();
  if (!cmd || !cleanFlag || cmd.includes(cleanFlag)) return cmd;
  if (pm === 'npm' || /^npm\s+run\s+/.test(cmd)) {
    return cmd.includes(' -- ') ? `${cmd} ${cleanFlag}` : `${cmd} -- ${cleanFlag}`;
  }
  return `${cmd} ${cleanFlag}`;
}

export function detectProductionConfirmationFlag(workspaceDir, scriptCommand) {
  const cmd = String(scriptCommand || '').trim();
  if (!cmd) return '';
  // Never duplicate a confirmation flag already present in the package.json script
  if (PROD_FLAG_INLINE_RE.test(cmd)) return '';

  const localScriptPath = extractLocalScriptPathFromCommand(cmd);
  if (!localScriptPath) return '';

  const content = readBoundedFileInsideWorkspace(workspaceDir, localScriptPath);
  if (!content) return '';

  for (const flag of PROD_CONFIRMATION_FLAGS) {
    const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const flagRe = new RegExp(`(?:^|[\\s"'\\\`=(])${escaped}(?=$|[\\s"'\\\`\\),;\\]])`);
    if (flagRe.test(content)) {
      return flag;
    }
  }
  return '';
}

function formatRunScriptWithProdFlag(pm, scriptName, workspaceDir, scriptCommand) {
  const flag = detectProductionConfirmationFlag(workspaceDir, scriptCommand);
  if (!flag) return formatRunScript(pm, scriptName);
  if (pm === 'npm') return `npm run ${scriptName} -- ${flag}`;
  if (pm === 'pnpm') return `pnpm run ${scriptName} ${flag}`;
  if (pm === 'yarn') return `yarn run ${scriptName} ${flag}`;
  if (pm === 'bun') return `bun run ${scriptName} ${flag}`;
  return `npm run ${scriptName} -- ${flag}`;
}

function formatRunScript(pm, scriptName, extraArgs = '') {
  const suffix = extraArgs
    ? pm === 'npm'
      ? ` -- ${extraArgs}`
      : ` ${extraArgs}`
    : '';
  if (pm === 'yarn') return `yarn ${scriptName}${suffix}`;
  if (pm === 'pnpm') return `pnpm run ${scriptName}${suffix}`;
  if (pm === 'bun') return `bun run ${scriptName}${suffix}`;
  return `npm run ${scriptName}${suffix}`;
}

function findExistingFile(workspaceDir, candidates) {
  for (const rel of candidates) {
    const abs = path.join(workspaceDir, rel);
    try {
      if (fs.statSync(abs).isFile()) return rel;
    } catch {
      // continue
    }
  }
  return null;
}

function extractPortFromCommand(cmd) {
  if (!cmd || typeof cmd !== 'string') return null;
  const portFlag = cmd.match(/(?:--port|-p)(?:=|\s+)(\d{2,5})\b/);
  if (portFlag) return Number.parseInt(portFlag[1], 10);
  const envPort = cmd.match(/\bPORT=(\d{2,5})\b/);
  if (envPort) return Number.parseInt(envPort[1], 10);
  const hostPort = cmd.match(/:(\d{4,5})\b/);
  if (hostPort) return Number.parseInt(hostPort[1], 10);
  return null;
}

function extractPortFromConfigFile(workspaceDir, relFile) {
  if (!relFile) return null;
  try {
    const content = fs.readFileSync(path.join(workspaceDir, relFile), 'utf8');
    const match = content.match(/\bport\s*:\s*(\d{2,5})\b/);
    if (match) return Number.parseInt(match[1], 10);
  } catch {
    // ignore
  }
  return null;
}

function inferUrlFromScripts(scripts, pattern) {
  if (!scripts) return '';
  for (const val of Object.values(scripts)) {
    if (typeof val !== 'string') continue;
    const match = val.match(pattern);
    if (match && match[1]) return match[1];
  }
  return '';
}

export function readProjectConfigFile(workspaceDir) {
  const cfgPath = path.join(workspaceDir, CONFIG_FILENAME);
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // ignore invalid JSON
  }
  return null;
}

function normalizeStringList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const clean = String(item || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/**
 * Checks `persistedState.workspaceOverrides` and `<ws>/.pipegravity.json` across other
 * known local workspaces to detect whether a Cloud Run service, Firebase Hosting site,
 * or Stage/Production URL is already claimed by another workspace.
 * @param {string} activeWorkspace
 * @param {any} [candidate]
 * @param {{ recentWorkspaces?: string[], workspaceOverrides?: Record<string, any> }} [state]
 */
export function detectCrossWorkspaceCloudConflicts(
  activeWorkspace,
  candidate = {},
  { recentWorkspaces = [], workspaceOverrides = {} } = {},
) {
  const canonActive = activeWorkspace ? path.resolve(activeWorkspace) : '';
  const candStageSvc = String(candidate.cloud?.stageService || '').trim().toLowerCase();
  const candProdSvc = String(candidate.cloud?.prodService || '').trim().toLowerCase();
  const candSites = new Set(
    normalizeStringList(candidate.cloud?.linkedHostingSites).map((s) => s.toLowerCase()),
  );
  const normUrl = (u) =>
    String(u || '')
      .trim()
      .replace(/\/+$/, '')
      .toLowerCase();
  const candStageUrl = normUrl(candidate.stageUrl);
  const candProdUrl = normUrl(candidate.prodUrl);

  const otherPaths = new Set();
  for (const w of recentWorkspaces || []) {
    if (w) otherPaths.add(path.resolve(w));
  }
  for (const w of Object.keys(workspaceOverrides || {})) {
    if (w) otherPaths.add(path.resolve(w));
  }
  otherPaths.delete(canonActive);

  const conflicts = [];
  for (const otherWs of otherPaths) {
    const ov = workspaceOverrides[otherWs] || {};
    let fileCfg = {};
    try {
      const cfgPath = path.join(otherWs, '.pipegravity.json');
      if (fs.existsSync(cfgPath)) {
        fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) || {};
      }
    } catch {
      fileCfg = {};
    }
    const mergedCloud = { ...(fileCfg.cloud || {}), ...(ov.cloud || {}) };
    const otherName = String(ov.projectName || fileCfg.projectName || path.basename(otherWs)).trim();
    const otherStageSvc = String(mergedCloud.stageService || '').trim().toLowerCase();
    const otherProdSvc = String(mergedCloud.prodService || '').trim().toLowerCase();
    const otherSites = new Set(
      normalizeStringList(mergedCloud.linkedHostingSites).map((s) => s.toLowerCase()),
    );
    const otherStageUrl = normUrl(ov.stageUrl || fileCfg.stageUrl);
    const otherProdUrl = normUrl(ov.prodUrl || fileCfg.prodUrl);

    if (candProdSvc && (candProdSvc === otherProdSvc || candProdSvc === otherStageSvc)) {
      conflicts.push({ resource: candidate.cloud.prodService, kind: 'service', otherWorkspace: otherWs, otherProjectName: otherName });
    }
    if (candStageSvc && candStageSvc !== candProdSvc && (candStageSvc === otherStageSvc || candStageSvc === otherProdSvc)) {
      conflicts.push({ resource: candidate.cloud.stageService, kind: 'service', otherWorkspace: otherWs, otherProjectName: otherName });
    }
    for (const site of candSites) {
      if (otherSites.has(site)) {
        conflicts.push({ resource: site, kind: 'hostingSite', otherWorkspace: otherWs, otherProjectName: otherName });
      }
    }
    if (candProdUrl && (candProdUrl === otherProdUrl || candProdUrl === otherStageUrl)) {
      conflicts.push({ resource: candidate.prodUrl, kind: 'url', otherWorkspace: otherWs, otherProjectName: otherName });
    }
    if (candStageUrl && candStageUrl !== candProdUrl && (candStageUrl === otherStageUrl || candStageUrl === otherProdUrl)) {
      conflicts.push({ resource: candidate.stageUrl, kind: 'url', otherWorkspace: otherWs, otherProjectName: otherName });
    }
  }
  return conflicts;
}

/**
 * Exports non-secret project defaults and gate commands to `<workspace>/.pipegravity.json`.
 */
export function writeProjectConfigFile(workspaceDir, config) {
  const linkedJobs = normalizeStringList(config.cloud?.linkedJobs);
  const linkedDatabases = normalizeStringList(config.cloud?.linkedDatabases);
  const linkedHostingSites = normalizeStringList(config.cloud?.linkedHostingSites);
  const cloudCfg = {
    gcpAccount: String(config.cloud?.gcpAccount || '').trim() || undefined,
    gcpProjectId: String(config.cloud?.gcpProjectId || config.cloud?.projectId || '').trim() || undefined,
    gcpRegion: String(config.cloud?.gcpRegion || config.cloud?.region || '').trim() || undefined,
    provider: String(config.cloud?.provider || '').trim() || undefined,
    authPrincipal: String(config.cloud?.authPrincipal || '').trim() || undefined,
    stageUrl: String(config.cloud?.stageUrl || '').trim() || undefined,
    prodUrl: String(config.cloud?.prodUrl || '').trim() || undefined,
    stageService: String(config.cloud?.stageService || '').trim() || undefined,
    prodService: String(config.cloud?.prodService || '').trim() || undefined,
    linkedJobs: linkedJobs.length > 0 ? linkedJobs : undefined,
    linkedDatabases: linkedDatabases.length > 0 ? linkedDatabases : undefined,
    linkedHostingSites: linkedHostingSites.length > 0 ? linkedHostingSites : undefined,
  };
  const hasCloudCfg = Boolean(
    cloudCfg.gcpAccount ||
      cloudCfg.gcpProjectId ||
      cloudCfg.gcpRegion ||
      cloudCfg.provider ||
      cloudCfg.authPrincipal ||
      cloudCfg.stageService ||
      cloudCfg.prodService ||
      cloudCfg.linkedJobs ||
      cloudCfg.linkedDatabases ||
      cloudCfg.linkedHostingSites,
  );
  const previewCfg = {
    command: String(config.preview?.command || config.devCommand || '').trim() || undefined,
    port: Number(config.preview?.port || config.devPort) || undefined,
  };
  const sanitizePushEnv = (raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      const key = String(k || '').trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      if (v === undefined || v === null) continue;
      out[key] = String(v);
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const pushEnvCfg = sanitizePushEnv(config.github?.pushEnv);
  const githubCfg = {
    account: String(config.github?.account || config.githubAccount || '').trim() || undefined,
    baseBranch: String(config.github?.baseBranch || config.baseBranch || '').trim() || undefined,
    prTemplate: String(config.github?.prTemplate || '').trim() || undefined,
    requireConventionalTitle:
      typeof config.github?.requireConventionalTitle === 'boolean'
        ? config.github.requireConventionalTitle
        : undefined,
    ciStrategy:
      typeof config.github?.ciStrategy === 'string' &&
      ['keep_existing', 'basic', 'standard', 'strict'].includes(config.github.ciStrategy)
        ? config.github.ciStrategy
        : undefined,
    ...(pushEnvCfg ? { pushEnv: pushEnvCfg } : {}),
  };
  const hasWorkflowStage = Boolean(config.workflows?.stage?.file);
  const hasWorkflowProd = Boolean(config.workflows?.prod?.file);
  const workflowsCfg =
    hasWorkflowStage || hasWorkflowProd
      ? {
          ...(hasWorkflowStage
            ? {
                stage: {
                  file: String(config.workflows.stage.file).trim(),
                  ref: String(config.workflows.stage.ref || '').trim() || undefined,
                  inputs:
                    config.workflows.stage.inputs && typeof config.workflows.stage.inputs === 'object'
                      ? config.workflows.stage.inputs
                      : undefined,
                },
              }
            : {}),
          ...(hasWorkflowProd
            ? {
                prod: {
                  file: String(config.workflows.prod.file).trim(),
                  ref: String(config.workflows.prod.ref || '').trim() || undefined,
                  inputs:
                    config.workflows.prod.inputs && typeof config.workflows.prod.inputs === 'object'
                      ? config.workflows.prod.inputs
                      : undefined,
                  requireConfirm: true,
                },
              }
            : {}),
        }
      : undefined;
  const clean = {
    projectName: String(config.projectName || '').trim() || undefined,
    devCommand: String(config.devCommand || config.preview?.command || '').trim() || undefined,
    devPort: Number(config.devPort || config.preview?.port) || undefined,
    baseBranch: String(config.baseBranch || config.github?.baseBranch || '').trim() || undefined,
    githubAccount: String(config.githubAccount || config.github?.account || '').trim() || undefined,
    githubGate:
      config.githubGate === 'before_stage' || config.githubGate === 'before_prod'
        ? config.githubGate
        : undefined,
    stageUrl: String(config.stageUrl || config.cloud?.stageUrl || '').trim() || undefined,
    prodUrl: String(config.prodUrl || config.cloud?.prodUrl || '').trim() || undefined,
    ...(previewCfg.command || previewCfg.port ? { preview: previewCfg } : {}),
    ...(githubCfg.account || githubCfg.baseBranch || githubCfg.prTemplate || githubCfg.requireConventionalTitle !== undefined || githubCfg.pushEnv || githubCfg.ciStrategy
      ? { github: githubCfg }
      : {}),
    ...(workflowsCfg ? { workflows: workflowsCfg } : {}),
    ...(hasCloudCfg ? { cloud: cloudCfg } : {}),
    ...(typeof config.issueReporting === 'boolean' ? { issueReporting: config.issueReporting } : {}),
    gates: {
      fastCheck: String(config.gates?.fastCheck || '').trim(),
      fullVerify: String(config.gates?.fullVerify || '').trim(),
      e2eTest: String(config.gates?.e2eTest || '').trim(),
      deployStage: String(config.gates?.deployStage || '').trim(),
      deployStageFast: String(config.gates?.deployStageFast || '').trim(),
      stageE2e: String(config.gates?.stageE2e || '').trim(),
      gitSync: String(config.gates?.gitSync || '').trim(),
      deployProd: String(config.gates?.deployProd || '').trim(),
      rollbackProd: String(config.gates?.rollbackProd || '').trim(),
    },
  };
  const cfgPath = path.join(workspaceDir, CONFIG_FILENAME);
  fs.writeFileSync(cfgPath, `${JSON.stringify(clean, null, 2)}\n`, 'utf8');
  return cfgPath;
}

/**
 * Auto-detects project framework, package manager, dev server command & port,
 * Linters, Playwright E2E, Google Cloud / Firebase / Web cloud providers, and pipeline commands.
 */
function formatSubdirRunScript(pm, subDir, scriptName) {
  const rel = String(subDir || '').split(path.sep).join('/');
  if (pm === 'pnpm') return `pnpm --dir ${rel} run ${scriptName}`;
  if (pm === 'yarn') return `yarn --cwd ${rel} ${scriptName}`;
  if (pm === 'bun') return `bun --cwd ${rel} run ${scriptName}`;
  return `npm --prefix ${rel} run ${scriptName}`;
}

function detectMonorepoFrontendApp(workspaceDir, rootPm) {
  const candidates = ['apps/web', 'apps/frontend', 'apps/client', 'frontend', 'web', 'client'];
  const appsDir = path.join(workspaceDir, 'apps');
  if (fs.existsSync(appsDir)) {
    try {
      for (const ent of fs.readdirSync(appsDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'node_modules') continue;
        const rel = `apps/${ent.name}`;
        if (!candidates.includes(rel)) candidates.push(rel);
      }
    } catch {
      // ignore
    }
  }

  for (const rel of candidates) {
    const subFull = path.join(workspaceDir, rel);
    const subPkgPath = path.join(subFull, 'package.json');
    if (!fs.existsSync(subPkgPath)) continue;
    try {
      const subPkg = JSON.parse(fs.readFileSync(subPkgPath, 'utf8'));
      const subScripts = subPkg?.scripts && typeof subPkg.scripts === 'object' ? subPkg.scripts : {};
      const subDeps = { ...(subPkg?.dependencies || {}), ...(subPkg?.devDependencies || {}) };
      const devKey = ['dev:preview', 'dev:ui', 'dev', 'start'].find((k) => Boolean(subScripts[k]));
      if (!devKey) continue;
      const pm = rootPm || detectPackageManager(subFull, subPkg) || 'npm';
      let fw = 'node';
      let port = 3000;
      if (subDeps.next) {
        fw = 'nextjs';
        port = 3000;
      } else if (subDeps.nuxt) {
        fw = 'nuxt';
        port = 3000;
      } else if (subDeps['@sveltejs/kit']) {
        fw = 'sveltekit';
        port = 5173;
      } else if (subDeps.astro) {
        fw = 'astro';
        port = 4321;
      } else if (subDeps['@angular/core']) {
        fw = 'angular';
        port = 4200;
      } else if (subDeps.vite) {
        fw = 'vite';
        port = 5173;
      }
      const scriptPort = extractPortFromCommand(subScripts[devKey]);
      if (scriptPort) port = scriptPort;
      return {
        framework: fw,
        defaultPort: port,
        defaultDevCmd: formatSubdirRunScript(pm, rel, devKey),
      };
    } catch {
      // ignore invalid sub package.json
    }
  }
  return null;
}

export function detectWorkspaceStack(workspaceDir, runtimeOverrides = {}, detectOpts = {}) {
  const projectFileConfig = readProjectConfigFile(workspaceDir) || {};
  const mergedOverrides = {
    ...projectFileConfig,
    ...runtimeOverrides,
    cloud: {
      ...(projectFileConfig.cloud || {}),
      ...(runtimeOverrides.cloud || {}),
    },
    gates: {
      ...(projectFileConfig.gates || {}),
      ...(runtimeOverrides.gates || {}),
    },
  };

  let pkgJson = null;
  const pkgPath = path.join(workspaceDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      pkgJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch {
      pkgJson = null;
    }
  }

  const ecosystem = inspectCloudAndQuality(workspaceDir, pkgJson);

  const viteConfig = findExistingFile(workspaceDir, [
    'vite.config.ts',
    'vite.config.mts',
    'vite.config.js',
    'vite.config.mjs',
  ]);
  const nextConfig = findExistingFile(workspaceDir, [
    'next.config.ts',
    'next.config.mjs',
    'next.config.js',
    'next.config.cjs',
  ]);
  const astroConfig = findExistingFile(workspaceDir, [
    'astro.config.mjs',
    'astro.config.ts',
    'astro.config.js',
  ]);
  const svelteConfig = findExistingFile(workspaceDir, [
    'svelte.config.js',
    'svelte.config.mjs',
    'svelte.config.ts',
  ]);
  const nuxtConfig = findExistingFile(workspaceDir, [
    'nuxt.config.ts',
    'nuxt.config.js',
    'nuxt.config.mjs',
  ]);
  const remixOrRrConfig = findExistingFile(workspaceDir, [
    'react-router.config.ts',
    'react-router.config.js',
    'remix.config.js',
    'remix.config.mjs',
  ]);
  const angularConfig = findExistingFile(workspaceDir, ['angular.json']);
  const hugoConfig = findExistingFile(workspaceDir, [
    'hugo.toml',
    'hugo.yaml',
    'hugo.yml',
    'hugo.json',
  ]);
  const staticEntry = findExistingFile(workspaceDir, ['index.html', 'public/index.html']);

  const hasPyproject = fs.existsSync(path.join(workspaceDir, 'pyproject.toml'));
  const hasRequirementsTxt = fs.existsSync(path.join(workspaceDir, 'requirements.txt'));
  const hasGoMod = fs.existsSync(path.join(workspaceDir, 'go.mod'));
  const hasTrunkToml = fs.existsSync(path.join(workspaceDir, 'Trunk.toml'));
  const hasCargoToml = fs.existsSync(path.join(workspaceDir, 'Cargo.toml'));
  const hasLaravelArtisan = fs.existsSync(path.join(workspaceDir, 'artisan'));
  const hasIndexPhp =
    fs.existsSync(path.join(workspaceDir, 'index.php')) ||
    fs.existsSync(path.join(workspaceDir, 'public', 'index.php'));
  const hasRails =
    fs.existsSync(path.join(workspaceDir, 'Gemfile')) &&
    fs.existsSync(path.join(workspaceDir, 'bin', 'rails'));
  const denoConfig = findExistingFile(workspaceDir, ['deno.json', 'deno.jsonc']);

  const verifyInstalled =
    typeof detectOpts.verifyPackageManagerInstalled === 'boolean'
      ? detectOpts.verifyPackageManagerInstalled
      : !process.env.VITEST;
  const pm = detectPackageManager(workspaceDir, pkgJson, {
    verifyInstalled,
    pathEnv: detectOpts.pathEnv,
  });
  const scripts = pkgJson?.scripts && typeof pkgJson.scripts === 'object' ? pkgJson.scripts : {};
  const allDeps = {
    ...(pkgJson?.dependencies || {}),
    ...(pkgJson?.devDependencies || {}),
  };

  let framework = 'custom';
  let defaultPort = 8080;
  let defaultDevCmd = '';
  let selectedScriptKey = null;

  /**
   * Detects heavy full-stack / backend / container dev scripts that should NOT be
   * auto-selected for lightweight local UI Live Preview when a frontend-only option exists.
   */
  const isHeavyFullStackDevScript = (rawCmd) => {
    const cmd = String(rawCmd || '').trim();
    if (!cmd) return false;
    return /\b(?:docker[\s-]compose|podman[\s-]compose|docker\s+run|nodemon|ts-node-dev|ts-node|tsx\b[^&|;]*\bserver|node\b[^&|;]*\bserver|bun\b[^&|;]*\bserver|supabase\s+start|pg_ctl|postgres|redis-server|mongod)\b/i.test(
      cmd,
    );
  };

  const FRONTEND_PREVIEW_SCRIPT_KEYS = [
    'dev:preview',
    'dev:ui',
    'dev:web',
    'dev:client',
    'dev:frontend',
  ];

  const pickLightweightFrontendScript = (primaryKeys, fallbackCmd) => {
    for (const key of FRONTEND_PREVIEW_SCRIPT_KEYS) {
      if (scripts[key]) {
        selectedScriptKey = key;
        return formatRunScript(pm || 'npm', key);
      }
    }
    for (const key of primaryKeys) {
      if (scripts[key] && !isHeavyFullStackDevScript(scripts[key])) {
        selectedScriptKey = key;
        return formatRunScript(pm || 'npm', key);
      }
    }
    selectedScriptKey = null;
    return fallbackCmd;
  };

  const pickNodeDevScript = () => {
    for (const key of [...FRONTEND_PREVIEW_SCRIPT_KEYS, 'dev', 'start', 'serve']) {
      if (scripts[key]) return key;
    }
    return null;
  };

  if (nextConfig || allDeps.next) {
    framework = 'nextjs';
    defaultPort = 3000;
    defaultDevCmd = pickLightweightFrontendScript(['dev'], 'npx next dev');
  } else if (nuxtConfig || allDeps.nuxt) {
    framework = 'nuxt';
    defaultPort = 3000;
    defaultDevCmd = pickLightweightFrontendScript(['dev'], 'npx nuxi dev');
  } else if (svelteConfig || allDeps['@sveltejs/kit']) {
    framework = 'sveltekit';
    const cfgPort = extractPortFromConfigFile(workspaceDir, viteConfig);
    defaultPort = cfgPort || 5173;
    defaultDevCmd = pickLightweightFrontendScript(['dev'], 'npx vite dev');
  } else if (
    remixOrRrConfig ||
    allDeps['@remix-run/dev'] ||
    allDeps['@react-router/dev']
  ) {
    framework = 'remix';
    const cfgPort = extractPortFromConfigFile(workspaceDir, viteConfig);
    defaultPort = cfgPort || 5173;
    defaultDevCmd = pickLightweightFrontendScript(['dev'], 'npx vite');
  } else if (astroConfig || allDeps.astro) {
    framework = 'astro';
    defaultPort = 4321;
    defaultDevCmd = pickLightweightFrontendScript(['dev'], 'npx astro dev');
  } else if (angularConfig || allDeps['@angular/core']) {
    framework = 'angular';
    defaultPort = 4200;
    defaultDevCmd = pickLightweightFrontendScript(['start', 'dev'], 'npx ng serve');
  } else if (viteConfig || allDeps.vite) {
    framework = 'vite';
    const cfgPort = extractPortFromConfigFile(workspaceDir, viteConfig);
    defaultPort = cfgPort || 5173;
    defaultDevCmd = pickLightweightFrontendScript(['dev'], 'npx vite');
  } else if (allDeps.expo) {
    framework = 'expo';
    defaultPort = 8081;
    defaultDevCmd = pickLightweightFrontendScript(['web', 'start'], 'npx expo start --web');
  } else if (allDeps['react-scripts']) {
    framework = 'cra';
    defaultPort = 3000;
    defaultDevCmd = pickLightweightFrontendScript(['start'], 'npx react-scripts start');
  } else if (pkgJson) {
    const previewKey = FRONTEND_PREVIEW_SCRIPT_KEYS.find((k) => Boolean(scripts[k])) || null;
    const devScriptKey = previewKey || pickNodeDevScript();
    if (previewKey) {
      framework = 'node';
      selectedScriptKey = previewKey;
      defaultDevCmd = formatRunScript(pm || 'npm', previewKey);
      defaultPort = extractPortFromCommand(scripts[previewKey]) || 3000;
    } else if (staticEntry && (!devScriptKey || isHeavyFullStackDevScript(scripts[devScriptKey]))) {
      framework = 'static';
      defaultPort = 4173;
      defaultDevCmd = BUILTIN_STATIC_CMD;
    } else if (devScriptKey) {
      framework = 'node';
      selectedScriptKey = devScriptKey;
      defaultDevCmd = formatRunScript(pm || 'npm', devScriptKey);
      defaultPort = extractPortFromCommand(scripts[devScriptKey]) || 3000;
    } else {
      const monoApp = detectMonorepoFrontendApp(workspaceDir, pm);
      if (monoApp) {
        framework = monoApp.framework;
        defaultPort = monoApp.defaultPort;
        defaultDevCmd = monoApp.defaultDevCmd;
      } else {
        framework = 'node';
        defaultPort = 3000;
        defaultDevCmd = '';
      }
    }
  } else if (denoConfig) {
    framework = 'deno';
    defaultPort = 8000;
    defaultDevCmd = 'deno task dev';
  } else if (hasRails) {
    framework = 'rails';
    defaultPort = 3000;
    defaultDevCmd = 'bin/rails server -p 3000';
  } else if (hasPyproject || hasRequirementsTxt) {
    framework = 'python';
    let pyText = '';
    try {
      if (hasPyproject) {
        pyText = fs.readFileSync(path.join(workspaceDir, 'pyproject.toml'), 'utf8');
      } else if (hasRequirementsTxt) {
        pyText = fs.readFileSync(path.join(workspaceDir, 'requirements.txt'), 'utf8');
      }
    } catch {
      // ignore
    }
    if (/fastapi|uvicorn/i.test(pyText)) {
      defaultPort = 8000;
      defaultDevCmd = 'uvicorn main:app --reload --port 8000';
    } else if (/flask/i.test(pyText)) {
      defaultPort = 5000;
      defaultDevCmd = 'flask run --port 5000';
    } else if (/streamlit/i.test(pyText)) {
      defaultPort = 8501;
      defaultDevCmd = 'streamlit run app.py --server.port 8501';
    } else if (/django/i.test(pyText)) {
      defaultPort = 8000;
      defaultDevCmd = 'python3 manage.py runserver 127.0.0.1:8000';
    } else {
      defaultPort = 8000;
      defaultDevCmd = 'python3 -m http.server 8000';
    }
  } else if (hasGoMod) {
    framework = 'go';
    defaultPort = 8080;
    defaultDevCmd = 'go run .';
  } else if (hasTrunkToml || hasCargoToml) {
    framework = 'rust';
    defaultPort = 8080;
    defaultDevCmd = hasTrunkToml ? 'trunk serve --port 8080' : 'cargo run';
  } else if (hugoConfig) {
    framework = 'hugo';
    defaultPort = 1313;
    defaultDevCmd = 'hugo server -D --port 1313';
  } else if (hasLaravelArtisan || hasIndexPhp) {
    framework = 'php';
    defaultPort = 8000;
    defaultDevCmd = hasLaravelArtisan
      ? 'php artisan serve --host=127.0.0.1 --port=8000'
      : 'php -S 127.0.0.1:8000';
  } else if (staticEntry) {
    framework = 'static';
    defaultPort = 4173;
    defaultDevCmd = BUILTIN_STATIC_CMD;
  } else if (!pkgJson) {
    const monoApp = detectMonorepoFrontendApp(workspaceDir, pm);
    if (monoApp) {
      framework = monoApp.framework;
      defaultPort = monoApp.defaultPort;
      defaultDevCmd = monoApp.defaultDevCmd;
    } else {
      // Brand-new or empty folder: default to PipeGravity's built-in starter canvas & static server
      // so non-technical builders can launch Live Preview immediately without setup errors!
      framework = 'starter';
      defaultPort = 4173;
      defaultDevCmd = BUILTIN_STATIC_CMD;
    }
  }

  // Refine port if explicitly passed inside the selected package.json dev script
  if (pkgJson && selectedScriptKey && scripts[selectedScriptKey]) {
    const scriptPort = extractPortFromCommand(scripts[selectedScriptKey]);
    if (scriptPort) defaultPort = scriptPort;
  }

  // Resolve workspace-scoped Cloud & GitHub identity BEFORE auto-detecting deploy commands
  const cloudProvider = String(mergedOverrides.cloud?.provider ?? '').trim();
  const cloudAuthPrincipal = String(mergedOverrides.cloud?.authPrincipal ?? '').trim();
  const cloudStageUrl = String(mergedOverrides.cloud?.stageUrl ?? '').trim();
  const cloudProdUrl = String(mergedOverrides.cloud?.prodUrl ?? '').trim();
  const resolvedCloud = {
    gcpAccount: String(mergedOverrides.cloud?.gcpAccount ?? '').trim(),
    gcpProjectId: String(mergedOverrides.cloud?.gcpProjectId ?? mergedOverrides.cloud?.projectId ?? '').trim(),
    gcpRegion: String(mergedOverrides.cloud?.gcpRegion ?? mergedOverrides.cloud?.region ?? '').trim(),
    ...(cloudProvider ? { provider: cloudProvider } : {}),
    ...(cloudAuthPrincipal ? { authPrincipal: cloudAuthPrincipal } : {}),
    ...(cloudStageUrl ? { stageUrl: cloudStageUrl } : {}),
    ...(cloudProdUrl ? { prodUrl: cloudProdUrl } : {}),
    stageService: String(mergedOverrides.cloud?.stageService ?? '').trim(),
    prodService: String(mergedOverrides.cloud?.prodService ?? '').trim(),
    linkedJobs: normalizeStringList(mergedOverrides.cloud?.linkedJobs),
    linkedDatabases: normalizeStringList(mergedOverrides.cloud?.linkedDatabases),
    linkedHostingSites: normalizeStringList(mergedOverrides.cloud?.linkedHostingSites),
  };
  const githubAccount = String(mergedOverrides.githubAccount ?? '').trim();
  const githubGate =
    mergedOverrides.githubGate === 'before_stage' || mergedOverrides.githubGate === 'before_prod'
      ? mergedOverrides.githubGate
      : 'off';

  const buildFirebaseScopeFlags = () => {
    const parts = [];
    const projId = resolvedCloud.gcpProjectId || ecosystem.cloud.firebase.projectId || '';
    if (projId && /^[a-z0-9][a-z0-9-]{2,62}$/i.test(projId)) {
      parts.push(`--project ${projId}`);
    }
    if (
      resolvedCloud.gcpAccount &&
      /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(resolvedCloud.gcpAccount)
    ) {
      parts.push(`--account ${resolvedCloud.gcpAccount}`);
    }
    return parts.length ? ` ${parts.join(' ')}` : '';
  };

  const buildCloudRunDeployCmd = (serviceName) => {
    const cleanSvc = String(serviceName || '').trim();
    if (!cleanSvc || !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(cleanSvc)) return '';
    const parts = [`gcloud run deploy ${cleanSvc}`, '--source .'];
    if (
      resolvedCloud.gcpProjectId &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{2,63}$/.test(resolvedCloud.gcpProjectId)
    ) {
      parts.push(`--project=${resolvedCloud.gcpProjectId}`);
    }
    if (resolvedCloud.gcpRegion && /^[A-Za-z0-9-]{2,40}$/.test(resolvedCloud.gcpRegion)) {
      parts.push(`--region=${resolvedCloud.gcpRegion}`);
    }
    if (
      resolvedCloud.gcpAccount &&
      /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(resolvedCloud.gcpAccount)
    ) {
      parts.push(`--account=${resolvedCloud.gcpAccount}`);
    }
    parts.push('--quiet');
    return parts.join(' ');
  };

  const applyProviderDeployFallbacks = (hasBuildScript) => {
    const buildPrefix = hasBuildScript && pm ? `${formatRunScript(pm, 'build')} && ` : '';
    if (!autoDeployStage) {
      if (resolvedCloud.stageService) {
        autoDeployStage = buildCloudRunDeployCmd(resolvedCloud.stageService);
      } else if (ecosystem.cloud.firebase.hasHosting) {
        autoDeployStage = `${buildPrefix}npx -y firebase-tools hosting:channel:deploy preview --non-interactive${buildFirebaseScopeFlags()}`;
      } else if (ecosystem.cloud.activeProvider === 'vercel') {
        autoDeployStage = 'npx -y vercel --yes';
      } else if (ecosystem.cloud.activeProvider === 'netlify') {
        autoDeployStage = `${buildPrefix}npx -y netlify-cli deploy`;
      }
    }
    if (!autoDeployProd) {
      if (resolvedCloud.prodService) {
        autoDeployProd = buildCloudRunDeployCmd(resolvedCloud.prodService);
      } else if (ecosystem.cloud.firebase.hasHosting) {
        autoDeployProd = `${buildPrefix}npx -y firebase-tools deploy --only hosting --non-interactive${buildFirebaseScopeFlags()}`;
      } else if (ecosystem.cloud.activeProvider === 'vercel') {
        autoDeployProd = 'npx -y vercel --prod --yes';
      } else if (ecosystem.cloud.activeProvider === 'netlify') {
        autoDeployProd = `${buildPrefix}npx -y netlify-cli deploy --prod`;
      } else if (ecosystem.cloud.activeProvider === 'cloudflare') {
        autoDeployProd = `${buildPrefix}npx -y wrangler deploy`;
      } else if (ecosystem.cloud.activeProvider === 'fly') {
        autoDeployProd = 'fly deploy';
      }
    }
  };

  // Auto-detect Gate Commands (Lint, Typecheck, Tests, Playwright E2E, Staging & Cloud Deploy)
  let autoFastCheck = '';
  let autoFullVerify = '';
  let autoE2eTest = '';
  let autoDeployStage = '';
  let autoDeployStageFast = '';
  let autoStageE2e = '';
  let autoGitSync = '';
  let autoDeployProd = '';
  let autoRollbackProd = '';

  if (pkgJson && pm) {
    // 1. Fast Check (verify:changed / check:fast first, then Typecheck + Lint!)
    if (scripts['verify:changed']) {
      autoFastCheck = formatRunScript(pm, 'verify:changed');
    } else if (scripts['check:fast']) {
      autoFastCheck = formatRunScript(pm, 'check:fast');
    } else {
      const fastParts = [];
      if (scripts.typecheck) fastParts.push(formatRunScript(pm, 'typecheck'));
      else if (scripts.check) fastParts.push(formatRunScript(pm, 'check'));
      else if (ecosystem.hasTsconfig) fastParts.push('npx tsc --noEmit');

      if (scripts.lint) fastParts.push(formatRunScript(pm, 'lint'));
      else if (ecosystem.hasBiome) fastParts.push('npx @biomejs/biome check .');
      else if (ecosystem.hasEslint) fastParts.push('npx eslint .');
      else if (ecosystem.hasOxlint) fastParts.push('npx oxlint');

      autoFastCheck = fastParts.join(' && ');
    }

    // 2. Full Verify (Tests + Production Build)
    if (scripts.verify) {
      autoFullVerify = formatRunScript(pm, 'verify');
    } else {
      const verifyParts = [];
      if (scripts.test) verifyParts.push(formatRunScript(pm, 'test'));
      if (scripts.build) verifyParts.push(formatRunScript(pm, 'build'));
      if (scripts['check:bundle']) verifyParts.push(formatRunScript(pm, 'check:bundle'));
      autoFullVerify = verifyParts.join(' && ') || autoFastCheck;
    }

    // 3. Playwright Browser E2E (Local & Stage)
    if (scripts['test:e2e']) {
      autoE2eTest = formatRunScript(pm, 'test:e2e');
    } else if (scripts.e2e) {
      autoE2eTest = formatRunScript(pm, 'e2e');
    } else if (ecosystem.playwright.configured) {
      autoE2eTest = 'npx playwright test';
    }

    if (scripts['test:stage']) {
      autoStageE2e = formatRunScript(pm, 'test:stage');
    } else if (autoE2eTest) {
      autoStageE2e = autoE2eTest;
    }

    // 4. Staging & Production Deploy (Scripts first, then linked Cloud Run / Firebase / Vercel / Netlify / Cloudflare / Fly!)
    if (scripts['deploy:stage']) {
      autoDeployStage = formatRunScript(pm, 'deploy:stage');
    } else if (scripts['deploy:staging']) {
      autoDeployStage = formatRunScript(pm, 'deploy:staging');
    } else if (scripts['deploy:preview']) {
      autoDeployStage = formatRunScript(pm, 'deploy:preview');
    }

    if (scripts['deploy:stage:fast']) {
      autoDeployStageFast = formatRunScript(pm, 'deploy:stage:fast');
    }

    autoGitSync = '';

    if (scripts['promote:prod']) {
      autoDeployProd = formatRunScriptWithProdFlag(pm, 'promote:prod', workspaceDir, scripts['promote:prod']);
    } else if (scripts['deploy:prod']) {
      autoDeployProd = formatRunScriptWithProdFlag(pm, 'deploy:prod', workspaceDir, scripts['deploy:prod']);
    } else if (scripts['deploy:production']) {
      autoDeployProd = formatRunScriptWithProdFlag(pm, 'deploy:production', workspaceDir, scripts['deploy:production']);
    } else if (scripts.deploy) {
      autoDeployProd = formatRunScriptWithProdFlag(pm, 'deploy', workspaceDir, scripts.deploy);
    }

    applyProviderDeployFallbacks(Boolean(scripts.build));

    if (scripts['rollback:prod']) {
      autoRollbackProd = formatRunScriptWithProdFlag(pm, 'rollback:prod', workspaceDir, scripts['rollback:prod']);
    } else if (scripts.rollback) {
      autoRollbackProd = formatRunScriptWithProdFlag(pm, 'rollback', workspaceDir, scripts.rollback);
    }
  } else if (framework === 'deno') {
    autoFastCheck = 'deno check .';
    autoFullVerify = 'deno test';
    applyProviderDeployFallbacks(false);
  } else if (framework === 'rails') {
    autoFastCheck = 'bundle exec rubocop';
    autoFullVerify = 'bundle exec rspec';
    applyProviderDeployFallbacks(false);
  } else if (framework === 'python') {
    autoFastCheck = ecosystem.hasRuff
      ? 'ruff check . && python3 -m compileall -q .'
      : 'python3 -m compileall -q .';
    autoFullVerify = 'pytest';
    applyProviderDeployFallbacks(false);
  } else if (framework === 'go') {
    autoFastCheck = 'go vet ./...';
    autoFullVerify = 'go test ./... && go build ./...';
    applyProviderDeployFallbacks(false);
  } else if (framework === 'rust') {
    autoFastCheck = 'cargo check';
    autoFullVerify = 'cargo test && cargo build';
    applyProviderDeployFallbacks(false);
  } else {
    applyProviderDeployFallbacks(false);
  }

  const inferredStageUrl = inferUrlFromScripts(
    scripts,
    /(?:STAGE_URL|STAGING_URL|PREVIEW_URL|PLAYWRIGHT_BASE_URL|CYPRESS_BASE_URL)=(https?:\/\/[^\s"']+)/,
  );
  const inferredProdUrl = inferUrlFromScripts(
    scripts,
    /(?:PROD_URL|PRODUCTION_URL)=(https?:\/\/[^\s"']+)/,
  );

  let goModuleName = '';
  if (hasGoMod) {
    try {
      const modRaw = fs.readFileSync(path.join(workspaceDir, 'go.mod'), 'utf8');
      const m = modRaw.match(/^module\s+(\S+)/m);
      if (m) goModuleName = m[1].split('/').pop() || '';
    } catch {
      // ignore
    }
  }

  const projectName =
    mergedOverrides.projectName ||
    pkgJson?.name ||
    goModuleName ||
    path.basename(workspaceDir) ||
    'workspace';

  const devCommand =
    mergedOverrides.devCommand !== undefined && mergedOverrides.devCommand !== ''
      ? mergedOverrides.devCommand
      : mergedOverrides.preview?.command !== undefined && mergedOverrides.preview?.command !== ''
        ? mergedOverrides.preview.command
        : defaultDevCmd;

  const devPortRaw = Number(mergedOverrides.devPort ?? mergedOverrides.preview?.port);
  const devPort = Number.isInteger(devPortRaw) && devPortRaw > 0 ? devPortRaw : defaultPort;

  const baseBranch =
    String(mergedOverrides.baseBranch || mergedOverrides.github?.baseBranch || '').trim() || 'main';

  const rawPushEnv = mergedOverrides.github?.pushEnv;
  const resolvedPushEnv = {};
  if (rawPushEnv && typeof rawPushEnv === 'object' && !Array.isArray(rawPushEnv)) {
    for (const [k, v] of Object.entries(rawPushEnv)) {
      const key = String(k || '').trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || v === undefined || v === null) continue;
      resolvedPushEnv[key] = String(v);
    }
  }
  const resolvedGithub = {
    account: String(mergedOverrides.github?.account ?? githubAccount ?? '').trim(),
    baseBranch,
    prTemplate: String(mergedOverrides.github?.prTemplate ?? '').trim(),
    requireConventionalTitle: mergedOverrides.github?.requireConventionalTitle === true,
    ciStrategy: mergedOverrides.github?.ciStrategy || 'keep_existing',
    ...(Object.keys(resolvedPushEnv).length > 0 ? { pushEnv: resolvedPushEnv } : {}),
  };

  const autoDetectDispatchWorkflow = (candidates, defaultInputs = {}) => {
    const wfDir = path.join(workspaceDir, '.github', 'workflows');
    if (!fs.existsSync(wfDir)) return null;
    for (const file of candidates) {
      const fullPath = path.join(wfDir, file);
      if (!fs.existsSync(fullPath)) continue;
      try {
        const text = fs.readFileSync(fullPath, 'utf8');
        if (/\bworkflow_dispatch\s*:/i.test(text)) {
          return { file, ref: baseBranch, inputs: { ...defaultInputs } };
        }
      } catch {
        // ignore unreadable workflow file
      }
    }
    return null;
  };

  const readWorkflowText = (file) => {
    try {
      const fullPath = path.join(workspaceDir, '.github', 'workflows', file);
      return fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf8') : '';
    } catch {
      return '';
    }
  };
  const sharedDeployText = readWorkflowText('deploy.yml');
  const hasSharedDeployDispatch = Boolean(sharedDeployText && /\bworkflow_dispatch\s*:/i.test(sharedDeployText));
  const sharedProdTarget = /promote-production/i.test(sharedDeployText) ? 'promote-production' : 'production';

  const autoStageWorkflow =
    autoDetectDispatchWorkflow([
      'deploy-staging.yml',
      'deploy-stage.yml',
      'staging.yml',
      'deploy-preview.yml',
    ]) ||
    (hasSharedDeployDispatch ? { file: 'deploy.yml', ref: baseBranch, inputs: { target: 'staging' } } : null);
  const autoProdWorkflow =
    autoDetectDispatchWorkflow([
      'promote-production.yml',
      'deploy-production.yml',
      'deploy-prod.yml',
      'production.yml',
    ]) ||
    (hasSharedDeployDispatch ? { file: 'deploy.yml', ref: baseBranch, inputs: { target: sharedProdTarget } } : null);
  const autoRollbackWorkflow = autoDetectDispatchWorkflow([
    'rollback-production.yml',
    'rollback-prod.yml',
    'rollback.yml',
  ]);
  const autoCiWorkflow = (() => {
    const candidates = ['pr-validation.yml', 'ci.yml', 'checks.yml', 'main.yml'];
    for (const file of candidates) {
      if (fs.existsSync(path.join(workspaceDir, '.github', 'workflows', file))) {
        return { file, ref: baseBranch };
      }
    }
    return null;
  })();

  const resolvedWorkflows = {
    ci: mergedOverrides.workflows?.ci?.file
      ? {
          file: String(mergedOverrides.workflows.ci.file).trim(),
          ref: String(mergedOverrides.workflows.ci.ref || baseBranch).trim(),
        }
      : autoCiWorkflow,
    stage: mergedOverrides.workflows?.stage?.file
      ? {
          file: String(mergedOverrides.workflows.stage.file).trim(),
          ref: String(mergedOverrides.workflows.stage.ref || baseBranch).trim(),
          inputs:
            mergedOverrides.workflows.stage.inputs && typeof mergedOverrides.workflows.stage.inputs === 'object'
              ? mergedOverrides.workflows.stage.inputs
              : {},
        }
      : autoStageWorkflow,
    prod: mergedOverrides.workflows?.prod?.file
      ? {
          file: String(mergedOverrides.workflows.prod.file).trim(),
          ref: String(mergedOverrides.workflows.prod.ref || baseBranch).trim(),
          inputs:
            mergedOverrides.workflows.prod.inputs && typeof mergedOverrides.workflows.prod.inputs === 'object'
              ? mergedOverrides.workflows.prod.inputs
              : {},
          requireConfirm: true,
        }
      : autoProdWorkflow
        ? { ...autoProdWorkflow, requireConfirm: true }
        : null,
    rollback: mergedOverrides.workflows?.rollback?.file
      ? {
          file: String(mergedOverrides.workflows.rollback.file).trim(),
          ref: String(mergedOverrides.workflows.rollback.ref || baseBranch).trim(),
          inputs:
            mergedOverrides.workflows.rollback.inputs && typeof mergedOverrides.workflows.rollback.inputs === 'object'
              ? mergedOverrides.workflows.rollback.inputs
              : {},
          requireConfirm: true,
        }
      : autoRollbackWorkflow
        ? { ...autoRollbackWorkflow, requireConfirm: true }
        : null,
  };

  const pickGate = (key, fallback) =>
    mergedOverrides.gates?.[key] !== undefined ? mergedOverrides.gates[key] : fallback;

  const resolvedGates = {
    fastCheck: pickGate('fastCheck', autoFastCheck),
    fullVerify: pickGate('fullVerify', autoFullVerify),
    e2eTest: pickGate('e2eTest', autoE2eTest),
    deployStage: pickGate('deployStage', autoDeployStage),
    deployStageFast: pickGate('deployStageFast', autoDeployStageFast),
    stageE2e: pickGate('stageE2e', autoStageE2e),
    gitSync: pickGate('gitSync', autoGitSync),
    deployProd: pickGate('deployProd', autoDeployProd),
    rollbackProd: pickGate('rollbackProd', autoRollbackProd),
  };

  if (ecosystem.cloud.activeProvider === 'none' && (resolvedGates.deployProd || resolvedGates.deployStage)) {
    ecosystem.cloud.activeProvider = 'custom';
    ecosystem.cloud.providerLabel = 'Custom Deploy';
  }

  if (resolvedCloud.gcpProjectId) {
    ecosystem.cloud.gcloud.projectId = resolvedCloud.gcpProjectId;
  }

  let hasGcloudIgnore = false;
  try {
    hasGcloudIgnore = fs.existsSync(path.join(workspaceDir, '.gcloudignore'));
  } catch {
    hasGcloudIgnore = false;
  }

  const prettierConfigFiles = [
    '.prettierrc',
    '.prettierrc.json',
    '.prettierrc.js',
    '.prettierrc.cjs',
    '.prettierrc.mjs',
    '.prettierrc.yml',
    '.prettierrc.yaml',
    'prettier.config.js',
    'prettier.config.cjs',
    'prettier.config.mjs',
  ];
  const hasPrettier = Boolean(
    pkgJson?.devDependencies?.prettier ||
      pkgJson?.dependencies?.prettier ||
      pkgJson?.prettier ||
      scripts.format ||
      scripts['format:check'] ||
      findExistingFile(workspaceDir, prettierConfigFiles),
  );
  const formatScript =
    scripts.format && pm
      ? formatRunScript(pm, 'format')
      : hasPrettier
        ? 'npx prettier --write .'
        : '';
  let hasFormatOnSave = false;
  try {
    const vsPath = path.join(workspaceDir, '.vscode', 'settings.json');
    if (fs.existsSync(vsPath)) {
      const vsRaw = fs.readFileSync(vsPath, 'utf8');
      hasFormatOnSave = /"editor\.formatOnSave"\s*:\s*true/.test(vsRaw);
    }
  } catch {
    hasFormatOnSave = false;
  }

  return {
    projectName,
    framework,
    packageManager: pm || framework,
    hasConfigFile: Boolean(readProjectConfigFile(workspaceDir)),
    hasGcloudIgnore,
    prettier: {
      hasPrettier,
      formatScript,
      hasFormatOnSave,
    },
    configFilePath: path.join(workspaceDir, CONFIG_FILENAME),
    devCommand,
    devPort,
    baseBranch,
    githubAccount: resolvedGithub.account,
    githubGate,
    ...(typeof readProjectConfigFile(workspaceDir)?.issueReporting === 'boolean'
      ? { issueReporting: readProjectConfigFile(workspaceDir).issueReporting }
      : {}),
    preview: { command: devCommand, port: devPort },
    github: resolvedGithub,
    workflows: resolvedWorkflows,
    stageUrl: mergedOverrides.stageUrl ?? resolvedCloud.stageUrl ?? inferredStageUrl ?? '',
    prodUrl: mergedOverrides.prodUrl ?? resolvedCloud.prodUrl ?? inferredProdUrl ?? '',
    stageDefaultUrl:
      [resolvedCloud.stageUrl, inferredStageUrl].find((u) =>
        /^https?:\/\/[^/]+\.(?:run\.app|web\.app|firebaseapp\.com|vercel\.app|netlify\.app|pages\.dev|workers\.dev|azurewebsites\.net|ondigitalocean\.app|fly\.dev|onrender\.com|herokuapp\.com|amplifyapp\.com)(?:\/|$)/i.test(
          String(u || '').trim(),
        ),
      ) || '',
    prodDefaultUrl:
      [resolvedCloud.prodUrl, inferredProdUrl].find((u) =>
        /^https?:\/\/[^/]+\.(?:run\.app|web\.app|firebaseapp\.com|vercel\.app|netlify\.app|pages\.dev|workers\.dev|azurewebsites\.net|ondigitalocean\.app|fly\.dev|onrender\.com|herokuapp\.com|amplifyapp\.com)(?:\/|$)/i.test(
          String(u || '').trim(),
        ),
      ) || '',
    cloud: resolvedCloud,
    ecosystem,
    gates: resolvedGates,
  };
}
