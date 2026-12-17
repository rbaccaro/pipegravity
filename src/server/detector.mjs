// SPDX-License-Identifier: AGPL-3.0-only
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
          autoHeal: Boolean(raw.autoHeal),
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

export function isSameDirectory(dirA, dirB) {
  if (!dirA || !dirB || typeof dirA !== 'string' || typeof dirB !== 'string') return false;
  try {
    return fs.realpathSync(path.resolve(dirA)) === fs.realpathSync(path.resolve(dirB));
  } catch {
    return path.resolve(dirA) === path.resolve(dirB);
  }
}

/**
 * Resolves the active workspace directory dynamically with zero hardcoded paths.
 * Never falls back to `pluginRoot` (PipeGravity's own installed plugin folder) unless
 * explicitly requested via `explicitWorkspace` or IDE `mcpRoots`.
 *
 * @param {{
 *   explicitWorkspace?: string | null,
 *   mcpRoots?: string[],
 *   pluginRoot?: string | null,
 *   persistedState?: { lastWorkspace?: string | null, recentWorkspaces?: string[] } | null,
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

  if (
    persistedState?.lastWorkspace &&
    isValidDirectory(persistedState.lastWorkspace) &&
    !isSameDirectory(persistedState.lastWorkspace, pluginRoot)
  ) {
    return path.resolve(persistedState.lastWorkspace);
  }

  if (Array.isArray(persistedState?.recentWorkspaces)) {
    for (const candidate of persistedState.recentWorkspaces) {
      if (isValidDirectory(candidate) && !isSameDirectory(candidate, pluginRoot)) {
        return path.resolve(candidate);
      }
    }
  }

  if (cwd && isValidDirectory(cwd) && !isSameDirectory(cwd, pluginRoot)) {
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
    $schema: 'https://raw.githubusercontent.com/rbaccaro/pipegravity/main/plugin.json',
    projectName: String(config.projectName || '').trim() || undefined,
    devCommand: String(config.devCommand || '').trim() || undefined,
    devPort: Number(config.devPort) || undefined,
    baseBranch: String(config.baseBranch || '').trim() || undefined,
    stageUrl: String(config.stageUrl || '').trim() || undefined,
    prodUrl: String(config.prodUrl || '').trim() || undefined,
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

  const pm = detectPackageManager(workspaceDir, pkgJson);
  const scripts = pkgJson?.scripts && typeof pkgJson.scripts === 'object' ? pkgJson.scripts : {};
  const allDeps = {
    ...(pkgJson?.dependencies || {}),
    ...(pkgJson?.devDependencies || {}),
  };

  let framework = 'custom';
  let defaultPort = 8080;
  let defaultDevCmd = '';

  const pickNodeDevScript = () => {
    for (const key of ['dev:preview', 'dev', 'start', 'serve']) {
      if (scripts[key]) return key;
    }
    return null;
  };

  if (nextConfig || allDeps.next) {
    framework = 'nextjs';
    defaultPort = 3000;
    defaultDevCmd = scripts.dev ? formatRunScript(pm || 'npm', 'dev') : 'npx next dev';
  } else if (nuxtConfig || allDeps.nuxt) {
    framework = 'nuxt';
    defaultPort = 3000;
    defaultDevCmd = scripts.dev ? formatRunScript(pm || 'npm', 'dev') : 'npx nuxi dev';
  } else if (svelteConfig || allDeps['@sveltejs/kit']) {
    framework = 'sveltekit';
    const cfgPort = extractPortFromConfigFile(workspaceDir, viteConfig);
    defaultPort = cfgPort || 5173;
    defaultDevCmd = scripts.dev ? formatRunScript(pm || 'npm', 'dev') : 'npx vite dev';
  } else if (
    remixOrRrConfig ||
    allDeps['@remix-run/dev'] ||
    allDeps['@react-router/dev']
  ) {
    framework = 'remix';
    const cfgPort = extractPortFromConfigFile(workspaceDir, viteConfig);
    defaultPort = cfgPort || 5173;
    defaultDevCmd = scripts.dev ? formatRunScript(pm || 'npm', 'dev') : 'npx vite';
  } else if (astroConfig || allDeps.astro) {
    framework = 'astro';
    defaultPort = 4321;
    defaultDevCmd = scripts.dev ? formatRunScript(pm || 'npm', 'dev') : 'npx astro dev';
  } else if (angularConfig || allDeps['@angular/core']) {
    framework = 'angular';
    defaultPort = 4200;
    const key = scripts.start ? 'start' : scripts.dev ? 'dev' : null;
    defaultDevCmd = key ? formatRunScript(pm || 'npm', key) : 'npx ng serve';
  } else if (viteConfig || allDeps.vite) {
    framework = 'vite';
    const cfgPort = extractPortFromConfigFile(workspaceDir, viteConfig);
    defaultPort = cfgPort || 5173;
    const devScriptKey = scripts['dev:preview'] ? 'dev:preview' : scripts.dev ? 'dev' : null;
    defaultDevCmd = devScriptKey
      ? formatRunScript(pm || 'npm', devScriptKey)
      : 'npx vite';
  } else if (allDeps.expo) {
    framework = 'expo';
    defaultPort = 8081;
    const key = scripts.web ? 'web' : scripts.start ? 'start' : null;
    defaultDevCmd = key ? formatRunScript(pm || 'npm', key) : 'npx expo start --web';
  } else if (allDeps['react-scripts']) {
    framework = 'cra';
    defaultPort = 3000;
    defaultDevCmd = scripts.start ? formatRunScript(pm || 'npm', 'start') : 'npx react-scripts start';
  } else if (pkgJson) {
    const devScriptKey = pickNodeDevScript();
    if (devScriptKey) {
      framework = 'node';
      defaultDevCmd = formatRunScript(pm || 'npm', devScriptKey);
      defaultPort = extractPortFromCommand(scripts[devScriptKey]) || 3000;
    } else if (staticEntry) {
      framework = 'static';
      defaultPort = 4173;
      defaultDevCmd = BUILTIN_STATIC_CMD;
    } else {
      framework = 'node';
      defaultPort = 3000;
      defaultDevCmd = '';
    }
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
    // Brand-new or empty folder: default to PipeGravity's built-in starter canvas & static server
    // so non-technical builders can launch Live Preview immediately without setup errors!
    framework = 'starter';
    defaultPort = 4173;
    defaultDevCmd = BUILTIN_STATIC_CMD;
  }

  // Refine port if explicitly passed inside package.json dev script
  if (pkgJson) {
    const rawScript =
      scripts['dev:preview'] || scripts.dev || scripts.start || scripts.serve || '';
    const scriptPort = extractPortFromCommand(rawScript);
    if (scriptPort) defaultPort = scriptPort;
  }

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
    // 1. Fast Check (Typecheck + Lint: scripts first, then Biome / ESLint / Oxlint config fallback!)
    if (scripts['check:fast']) {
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

    // 4. Staging & Production Deploy (Scripts first, then Firebase Hosting zero-config channels!)
    if (scripts['deploy:stage']) {
      autoDeployStage = formatRunScript(pm, 'deploy:stage');
    } else if (scripts['deploy:staging']) {
      autoDeployStage = formatRunScript(pm, 'deploy:staging');
    } else if (scripts['deploy:preview']) {
      autoDeployStage = formatRunScript(pm, 'deploy:preview');
    } else if (ecosystem.cloud.firebase.hasHosting) {
      autoDeployStage = 'npx -y firebase-tools hosting:channel:deploy preview';
    }

    if (scripts['deploy:stage:fast']) {
      autoDeployStageFast = formatRunScript(pm, 'deploy:stage:fast');
    }

    autoGitSync = '';

    if (scripts['promote:prod']) {
      autoDeployProd = formatRunScript(pm, 'promote:prod');
    } else if (scripts['deploy:prod']) {
      autoDeployProd = formatRunScript(pm, 'deploy:prod');
    } else if (scripts['deploy:production']) {
      autoDeployProd = formatRunScript(pm, 'deploy:production');
    } else if (scripts.deploy) {
      autoDeployProd = formatRunScript(pm, 'deploy');
    } else if (ecosystem.cloud.firebase.hasHosting) {
      autoDeployProd = 'npx -y firebase-tools deploy --only hosting';
    }

    if (scripts['rollback:prod']) {
      autoRollbackProd = formatRunScript(pm, 'rollback:prod');
    } else if (scripts.rollback) {
      autoRollbackProd = formatRunScript(pm, 'rollback');
    }
  } else if (framework === 'python') {
    autoFastCheck = ecosystem.hasRuff
      ? 'ruff check . && python3 -m compileall -q .'
      : 'python3 -m compileall -q .';
    autoFullVerify = 'pytest';
  } else if (framework === 'go') {
    autoFastCheck = 'go vet ./...';
    autoFullVerify = 'go test ./... && go build ./...';
  } else if (framework === 'rust') {
    autoFastCheck = 'cargo check';
    autoFullVerify = 'cargo test && cargo build';
  } else if (ecosystem.cloud.firebase.hasHosting) {
    // Even a static HTML site with firebase.json gets instant Firebase Hosting Preview & Prod!
    autoDeployStage = 'npx -y firebase-tools hosting:channel:deploy preview';
    autoDeployProd = 'npx -y firebase-tools deploy --only hosting';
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
      : defaultDevCmd;

  const devPort =
    Number.isInteger(Number(mergedOverrides.devPort)) && Number(mergedOverrides.devPort) > 0
      ? Number(mergedOverrides.devPort)
      : defaultPort;

  const baseBranch = String(mergedOverrides.baseBranch || '').trim() || 'main';

  const resolvedGates = {
    fastCheck: mergedOverrides.gates?.fastCheck || autoFastCheck,
    fullVerify: mergedOverrides.gates?.fullVerify || autoFullVerify,
    e2eTest: mergedOverrides.gates?.e2eTest || autoE2eTest,
    deployStage: mergedOverrides.gates?.deployStage || autoDeployStage,
    deployStageFast: mergedOverrides.gates?.deployStageFast || autoDeployStageFast,
    stageE2e: mergedOverrides.gates?.stageE2e || autoStageE2e,
    gitSync: mergedOverrides.gates?.gitSync || autoGitSync,
    deployProd: mergedOverrides.gates?.deployProd || autoDeployProd,
    rollbackProd: mergedOverrides.gates?.rollbackProd || autoRollbackProd,
  };

  if (ecosystem.cloud.activeProvider === 'none' && (resolvedGates.deployProd || resolvedGates.deployStage)) {
    ecosystem.cloud.activeProvider = 'custom';
    ecosystem.cloud.providerLabel = 'Custom Deploy';
  }

  return {
    projectName,
    framework,
    packageManager: pm || framework,
    hasConfigFile: Boolean(readProjectConfigFile(workspaceDir)),
    configFilePath: path.join(workspaceDir, CONFIG_FILENAME),
    devCommand,
    devPort,
    baseBranch,
    stageUrl: mergedOverrides.stageUrl ?? inferredStageUrl ?? '',
    prodUrl: mergedOverrides.prodUrl ?? inferredProdUrl ?? '',
    ecosystem,
    gates: resolvedGates,
  };
}
