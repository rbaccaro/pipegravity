// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CONFIG_FILENAME = '.pipegravity.json';

export function getStateFilePath() {
  const geminiConfigDir = path.join(os.homedir(), '.gemini', 'config');
  try {
    if (fs.existsSync(geminiConfigDir)) {
      return path.join(geminiConfigDir, '.pipegravity-state.json');
    }
  } catch {
    // fallback to tmpdir
  }
  return path.join(os.tmpdir(), 'pipegravity-state.json');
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
    workspaceOverrides: {},
    stepHistory: {},
  };
}

export function savePersistedState(state, stateFilePath = getStateFilePath()) {
  try {
    const dir = path.dirname(stateFilePath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(stateFilePath, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    try {
      const fallback = path.join(os.tmpdir(), 'pipegravity-state.json');
      fs.writeFileSync(fallback, JSON.stringify(state, null, 2), 'utf8');
    } catch {
      // ignore
    }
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

/**
 * Resolves the active workspace directory dynamically with zero hardcoded paths:
 * 1. Explicit `explicitWorkspace` (`open_pipegravity({ workspacePath })` or UI switcher)
 * 2. MCP `roots/list` workspace roots (`mcpRoots`)
 * 3. Ancestor repo when installed inside `<repo>/.agents/plugins/pipegravity/`
 * 4. Persisted per-user config (`~/.gemini/config/.pipegravity-state.json` / `os.tmpdir()`)
 * 5. Process CWD fallback if it looks like a project repo
 *
 * @param {{
 *   explicitWorkspace?: string | null,
 *   mcpRoots?: string[],
 *   pluginRoot?: string | null,
 *   persistedState?: { lastWorkspace?: string | null } | null,
 *   cwd?: string
 * }} [options]
 */
export function resolveActiveWorkspace({
  explicitWorkspace = null,
  mcpRoots = [],
  pluginRoot = null,
  persistedState = null,
  cwd = process.cwd(),
} = {}) {
  if (explicitWorkspace && isValidDirectory(explicitWorkspace)) {
    return path.resolve(explicitWorkspace);
  }

  for (const root of mcpRoots) {
    if (isValidDirectory(root)) {
      return path.resolve(root);
    }
  }

  const ancestor = detectAncestorWorkspace(pluginRoot);
  if (ancestor) return ancestor;

  if (persistedState?.lastWorkspace && isValidDirectory(persistedState.lastWorkspace)) {
    return path.resolve(persistedState.lastWorkspace);
  }

  if (cwd && isValidDirectory(cwd)) {
    return path.resolve(cwd);
  }

  return os.homedir();
}

export function detectPackageManager(workspaceDir, pkgJson = null) {
  if (pkgJson && typeof pkgJson.packageManager === 'string') {
    const pm = pkgJson.packageManager.split('@')[0].trim();
    if (['bun', 'pnpm', 'yarn', 'npm'].includes(pm)) return pm;
  }
  if (
    fs.existsSync(path.join(workspaceDir, 'bun.lockb')) ||
    fs.existsSync(path.join(workspaceDir, 'bun.lock'))
  ) {
    return 'bun';
  }
  if (fs.existsSync(path.join(workspaceDir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(workspaceDir, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(workspaceDir, 'package-lock.json'))) return 'npm';
  return pkgJson ? 'npm' : null;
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

/**
 * Exports non-secret project defaults and gate commands to `<workspace>/.pipegravity.json`.
 */
export function writeProjectConfigFile(workspaceDir, config) {
  const clean = {
    $schema: 'https://pipegravity.dev/schema/v0.1.json',
    projectName: String(config.projectName || '').trim() || undefined,
    devCommand: String(config.devCommand || '').trim() || undefined,
    devPort: Number(config.devPort) || undefined,
    stageUrl: String(config.stageUrl || '').trim() || undefined,
    prodUrl: String(config.prodUrl || '').trim() || undefined,
    gates: {
      fastCheck: String(config.gates?.fastCheck || '').trim(),
      fullVerify: String(config.gates?.fullVerify || '').trim(),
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
 * Stage/Prod URLs, and 5-gate release commands for any Node/Vite/Next/Astro/Python/Go workspace.
 */
export function detectWorkspaceStack(workspaceDir, runtimeOverrides = {}) {
  const projectFileConfig = readProjectConfigFile(workspaceDir) || {};
  const mergedOverrides = {
    ...projectFileConfig,
    ...runtimeOverrides,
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
  const hasPyproject = fs.existsSync(path.join(workspaceDir, 'pyproject.toml'));
  const hasRequirementsTxt = fs.existsSync(path.join(workspaceDir, 'requirements.txt'));
  const hasGoMod = fs.existsSync(path.join(workspaceDir, 'go.mod'));

  const pm = detectPackageManager(workspaceDir, pkgJson);
  const scripts = pkgJson?.scripts && typeof pkgJson.scripts === 'object' ? pkgJson.scripts : {};
  const allDeps = {
    ...(pkgJson?.dependencies || {}),
    ...(pkgJson?.devDependencies || {}),
  };

  let framework = 'custom';
  let defaultPort = 8080;
  let defaultDevCmd = '';

  if (nextConfig || allDeps.next) {
    framework = 'nextjs';
    defaultPort = 3000;
    defaultDevCmd = scripts.dev ? formatRunScript(pm || 'npm', 'dev') : 'npx next dev';
  } else if (astroConfig || allDeps.astro) {
    framework = 'astro';
    defaultPort = 4321;
    defaultDevCmd = scripts.dev ? formatRunScript(pm || 'npm', 'dev') : 'npx astro dev';
  } else if (viteConfig || allDeps.vite) {
    framework = 'vite';
    const cfgPort = extractPortFromConfigFile(workspaceDir, viteConfig);
    defaultPort = cfgPort || 5173;
    const devScriptKey = scripts['dev:preview'] ? 'dev:preview' : scripts.dev ? 'dev' : null;
    defaultDevCmd = devScriptKey
      ? formatRunScript(pm || 'npm', devScriptKey)
      : 'npx vite';
  } else if (pkgJson) {
    framework = 'node';
    const devScriptKey = scripts['dev:preview']
      ? 'dev:preview'
      : scripts.dev
        ? 'dev'
        : scripts.start
          ? 'start'
          : null;
    defaultDevCmd = devScriptKey ? formatRunScript(pm || 'npm', devScriptKey) : '';
    defaultPort =
      extractPortFromCommand(devScriptKey ? scripts[devScriptKey] : '') || 3000;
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
  }

  // Refine port if explicitly passed inside package.json dev script
  if (pkgJson) {
    const rawScript = scripts['dev:preview'] || scripts.dev || scripts.start || '';
    const scriptPort = extractPortFromCommand(rawScript);
    if (scriptPort) defaultPort = scriptPort;
  }

  // Auto-detect Gate Commands
  let autoFastCheck = '';
  let autoFullVerify = '';
  let autoDeployStage = '';
  let autoDeployStageFast = '';
  let autoStageE2e = '';
  let autoGitSync = '';
  let autoDeployProd = '';
  let autoRollbackProd = '';

  if (pkgJson && pm) {
    // Gate 1: Fast Check
    if (scripts['check:fast'] && scripts['check:i18n']) {
      autoFastCheck = `${formatRunScript(pm, 'check:fast')} && ${formatRunScript(pm, 'check:i18n')}`;
    } else if (scripts['check:fast']) {
      autoFastCheck = formatRunScript(pm, 'check:fast');
    } else {
      const fastParts = [];
      if (scripts.typecheck) fastParts.push(formatRunScript(pm, 'typecheck'));
      else if (scripts.check) fastParts.push(formatRunScript(pm, 'check'));
      else if (fs.existsSync(path.join(workspaceDir, 'tsconfig.json'))) {
        fastParts.push('npx tsc --noEmit');
      }
      if (scripts.lint) fastParts.push(formatRunScript(pm, 'lint'));
      autoFastCheck = fastParts.join(' && ');
    }

    // Gate 2: Full Verify
    if (scripts.verify) {
      autoFullVerify = formatRunScript(pm, 'verify');
    } else {
      const verifyParts = [];
      if (scripts.test) verifyParts.push(formatRunScript(pm, 'test'));
      if (scripts.build) verifyParts.push(formatRunScript(pm, 'build'));
      if (scripts['check:bundle']) verifyParts.push(formatRunScript(pm, 'check:bundle'));
      autoFullVerify = verifyParts.join(' && ');
    }

    // Gate 3: Staging
    if (scripts['deploy:stage']) {
      autoDeployStage = formatRunScript(pm, 'deploy:stage');
      autoDeployStageFast = formatRunScript(pm, 'deploy:stage', '--skip-verify');
    } else if (scripts['deploy:staging']) {
      autoDeployStage = formatRunScript(pm, 'deploy:staging');
    } else if (scripts['deploy:preview']) {
      autoDeployStage = formatRunScript(pm, 'deploy:preview');
    }

    if (scripts['test:stage']) {
      autoStageE2e = formatRunScript(pm, 'test:stage');
    } else if (scripts['test:e2e']) {
      autoStageE2e = formatRunScript(pm, 'test:e2e');
    }

    // Gate 4: GitHub Sync (built-in engine used by default unless explicitly overridden)
    autoGitSync = '';

    // Gate 5: Production
    if (scripts['promote:prod']) {
      autoDeployProd = formatRunScript(pm, 'promote:prod', '--confirm-production');
    } else if (scripts['deploy:prod']) {
      autoDeployProd = formatRunScript(pm, 'deploy:prod');
    } else if (scripts['deploy:production']) {
      autoDeployProd = formatRunScript(pm, 'deploy:production');
    } else if (scripts.deploy) {
      autoDeployProd = formatRunScript(pm, 'deploy');
    }

    if (scripts['rollback:prod']) {
      autoRollbackProd = formatRunScript(pm, 'rollback:prod', '--confirm-production');
    } else if (scripts.rollback) {
      autoRollbackProd = formatRunScript(pm, 'rollback');
    }
  } else if (framework === 'python') {
    autoFastCheck = 'python3 -m compileall -q .';
    autoFullVerify = 'pytest';
  } else if (framework === 'go') {
    autoFastCheck = 'go vet ./...';
    autoFullVerify = 'go test ./... && go build ./...';
  }

  const inferredStageUrl = inferUrlFromScripts(
    scripts,
    /(?:PLAYWRIGHT_BASE_URL|STAGE_URL|CCOS_API_ORIGIN)=(https?:\/\/[^\s"']+)/,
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
      : defaultDevCmd;

  const devPort =
    Number.isInteger(Number(mergedOverrides.devPort)) && Number(mergedOverrides.devPort) > 0
      ? Number(mergedOverrides.devPort)
      : defaultPort;

  return {
    projectName,
    framework,
    packageManager: pm || framework,
    hasConfigFile: Boolean(readProjectConfigFile(workspaceDir)),
    devCommand,
    devPort,
    stageUrl: mergedOverrides.stageUrl ?? inferredStageUrl ?? '',
    prodUrl: mergedOverrides.prodUrl ?? '',
    gates: {
      fastCheck: mergedOverrides.gates?.fastCheck || autoFastCheck,
      fullVerify: mergedOverrides.gates?.fullVerify || autoFullVerify,
      deployStage: mergedOverrides.gates?.deployStage || autoDeployStage,
      deployStageFast: mergedOverrides.gates?.deployStageFast || autoDeployStageFast,
      stageE2e: mergedOverrides.gates?.stageE2e || autoStageE2e,
      gitSync: mergedOverrides.gates?.gitSync || autoGitSync,
      deployProd: mergedOverrides.gates?.deployProd || autoDeployProd,
      rollbackProd: mergedOverrides.gates?.rollbackProd || autoRollbackProd,
    },
  };
}
