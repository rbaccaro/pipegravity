// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  browseDirectoryEntries,
  detectAncestorWorkspace,
  detectSafeProjectsParentDir,
  detectWorkspaceStack,
  getStateFilePath,
  healRenamedWorkspacePath,
  isAntigravityPluginRepo,
  isUnboundWorkspaceDir,
  loadPersistedState,
  resolveActiveWorkspace,
  writeProjectConfigFile,
} from '../src/server/detector.mjs';
import { BUILTIN_STATIC_CMD } from '../src/server/static-server.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pg-det-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Framework & Stack Auto-Detection (100% Agnostic)', () => {
  it('detects Vite + pnpm + custom port without injecting proprietary CLI flags', () => {
    const ws = makeTempDir('vite');
    fs.writeFileSync(path.join(ws, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({
        name: 'acme-vite',
        scripts: {
          dev: 'vite',
          typecheck: 'tsc --noEmit',
          lint: 'eslint .',
          test: 'vitest run',
          build: 'vite build',
          'deploy:stage': 'node deploy.mjs stage',
          'promote:prod': 'node deploy.mjs prod',
        },
        devDependencies: { vite: '^6.0.0' },
      }),
    );
    fs.writeFileSync(
      path.join(ws, 'vite.config.ts'),
      'export default { server: { port: 8080 } };\n',
    );

    const stack = detectWorkspaceStack(ws);
    expect(stack.projectName).toBe('acme-vite');
    expect(stack.framework).toBe('vite');
    expect(stack.packageManager).toBe('pnpm');
    expect(stack.devPort).toBe(8080);
    expect(stack.devCommand).toBe('pnpm run dev');
    expect(stack.gates.fastCheck).toBe('pnpm run typecheck && pnpm run lint');
    expect(stack.gates.fullVerify).toBe('pnpm run test && pnpm run build');
    expect(stack.gates.deployStage).toBe('pnpm run deploy:stage');
    expect(stack.gates.deployStageFast).toBe('');
    expect(stack.gates.deployProd).toBe('pnpm run promote:prod');
  });

  it('enforces Zero-Dependency Local UI Preview: prioritizes dev:preview and pure frontend servers over heavy backend/Docker scripts', () => {
    // 1. Vite app whose default `dev` runs a full-stack tsx backend -> bypasses to pure `npx vite`
    const viteHeavy = makeTempDir('vite-heavy');
    fs.writeFileSync(
      path.join(viteHeavy, 'package.json'),
      JSON.stringify({
        name: 'fullstack-vite',
        scripts: { dev: 'tsx watch server.ts --port 4000' },
        devDependencies: { vite: '^6.0.0' },
      }),
    );
    fs.writeFileSync(
      path.join(viteHeavy, 'vite.config.ts'),
      'export default { server: { port: 5178 } };\n',
    );
    const viteHeavyStack = detectWorkspaceStack(viteHeavy);
    expect(viteHeavyStack.framework).toBe('vite');
    expect(viteHeavyStack.devCommand).toBe('npx vite');
    expect(viteHeavyStack.devPort).toBe(5178);

    // 2. Vite app with `dev:preview` alongside Docker Compose `dev` -> picks `dev:preview`
    const vitePreview = makeTempDir('vite-preview');
    fs.writeFileSync(
      path.join(vitePreview, 'package.json'),
      JSON.stringify({
        name: 'docker-vite',
        scripts: {
          dev: 'docker compose up',
          'dev:preview': 'vite --port 5175',
        },
        devDependencies: { vite: '^6.0.0' },
      }),
    );
    const vitePreviewStack = detectWorkspaceStack(vitePreview);
    expect(vitePreviewStack.devCommand).toBe('npm run dev:preview');
    expect(vitePreviewStack.devPort).toBe(5175);

    // 3. Next.js app whose `dev` runs nodemon backend -> bypasses to `npx next dev` on 3000
    const nextHeavy = makeTempDir('next-heavy');
    fs.writeFileSync(path.join(nextHeavy, 'next.config.mjs'), 'export default {};\n');
    fs.writeFileSync(
      path.join(nextHeavy, 'package.json'),
      JSON.stringify({
        name: 'next-custom-srv',
        scripts: { dev: 'nodemon server.js --port 9000' },
        dependencies: { next: '15.0.0' },
      }),
    );
    const nextHeavyStack = detectWorkspaceStack(nextHeavy);
    expect(nextHeavyStack.framework).toBe('nextjs');
    expect(nextHeavyStack.devCommand).toBe('npx next dev');
    expect(nextHeavyStack.devPort).toBe(3000);

    // 4. Generic Node repo with index.html + heavy backend `dev` -> falls back to built-in static server
    const nodeStatic = makeTempDir('node-static');
    fs.writeFileSync(path.join(nodeStatic, 'index.html'), '<h1>Static UI</h1>\n');
    fs.writeFileSync(
      path.join(nodeStatic, 'package.json'),
      JSON.stringify({
        name: 'static-with-api',
        scripts: { dev: 'tsx watch server.ts' },
      }),
    );
    const nodeStaticStack = detectWorkspaceStack(nodeStatic);
    expect(nodeStaticStack.framework).toBe('static');
    expect(nodeStaticStack.devCommand).toBe(BUILTIN_STATIC_CMD);
    expect(nodeStaticStack.devPort).toBe(4173);
  });

  it('detects Next.js + yarn on port 3000 and SvelteKit / Angular / Static HTML folders', () => {
    const ws = makeTempDir('next');
    fs.writeFileSync(path.join(ws, 'yarn.lock'), '# yarn lockfile v1\n');
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({
        name: 'next-portal',
        scripts: { dev: 'next dev', build: 'next build', lint: 'next lint' },
        dependencies: { next: '15.0.0', react: '19.0.0' },
      }),
    );
    fs.writeFileSync(path.join(ws, 'next.config.mjs'), 'export default {};\n');

    const stack = detectWorkspaceStack(ws);
    expect(stack.framework).toBe('nextjs');
    expect(stack.packageManager).toBe('yarn');
    expect(stack.devPort).toBe(3000);
    expect(stack.devCommand).toBe('yarn dev');

    // SvelteKit
    const skWs = makeTempDir('sveltekit');
    fs.writeFileSync(
      path.join(skWs, 'package.json'),
      JSON.stringify({
        name: 'sk-app',
        scripts: { dev: 'vite dev' },
        devDependencies: { '@sveltejs/kit': '^2.0.0' },
      }),
    );
    expect(detectWorkspaceStack(skWs).framework).toBe('sveltekit');

    // Angular
    const ngWs = makeTempDir('angular');
    fs.writeFileSync(path.join(ngWs, 'angular.json'), '{}');
    fs.writeFileSync(
      path.join(ngWs, 'package.json'),
      JSON.stringify({
        name: 'ng-app',
        scripts: { start: 'ng serve' },
        dependencies: { '@angular/core': '^19.0.0' },
      }),
    );
    const ngStack = detectWorkspaceStack(ngWs);
    expect(ngStack.framework).toBe('angular');
    expect(ngStack.devPort).toBe(4200);

    // Beginner plain static HTML folder (zero package.json!)
    const staticWs = makeTempDir('static');
    fs.writeFileSync(path.join(staticWs, 'index.html'), '<h1>Hello World</h1>\n');
    const staticStack = detectWorkspaceStack(staticWs);
    expect(staticStack.framework).toBe('static');
    expect(staticStack.devPort).toBe(4173);
    expect(staticStack.devCommand).toBe(BUILTIN_STATIC_CMD);
  });

  it('detects Astro + bun on port 4321', () => {
    const ws = makeTempDir('astro');
    fs.writeFileSync(path.join(ws, 'bun.lock'), '{}');
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({
        name: 'astro-docs',
        scripts: { dev: 'astro dev', build: 'astro build' },
        dependencies: { astro: '^5.0.0' },
      }),
    );
    fs.writeFileSync(path.join(ws, 'astro.config.mjs'), 'export default {};\n');

    const stack = detectWorkspaceStack(ws);
    expect(stack.framework).toBe('astro');
    expect(stack.packageManager).toBe('bun');
    expect(stack.devPort).toBe(4321);
    expect(stack.devCommand).toBe('bun run dev');
  });

  it('detects Python FastAPI from pyproject.toml and Go from go.mod', () => {
    const pyWs = makeTempDir('python');
    fs.writeFileSync(
      path.join(pyWs, 'pyproject.toml'),
      '[project]\nname = "py-api"\ndependencies = ["fastapi", "uvicorn"]\n',
    );
    const pyStack = detectWorkspaceStack(pyWs);
    expect(pyStack.framework).toBe('python');
    expect(pyStack.devPort).toBe(8000);
    expect(pyStack.gates.fullVerify).toBe('pytest');

    const goWs = makeTempDir('go');
    fs.writeFileSync(path.join(goWs, 'go.mod'), 'module github.com/acme/gosvc\n\ngo 1.23\n');
    const goStack = detectWorkspaceStack(goWs);
    expect(goStack.framework).toBe('go');
    expect(goStack.projectName).toBe('gosvc');
    expect(goStack.devPort).toBe(8080);
    expect(goStack.gates.fullVerify).toContain('go test ./...');
  });

  it('honors PLUGIN_DATA state path, .pipegravity.json overrides, and ancestor .agents/plugins/pipegravity workspace', () => {
    const pluginData = makeTempDir('plugin-data');
    expect(getStateFilePath({ PLUGIN_DATA: pluginData })).toBe(
      path.join(pluginData, 'pipegravity-state.json'),
    );

    const ws = makeTempDir('cfg');
    writeProjectConfigFile(ws, {
      projectName: 'custom-team-service',
      devCommand: 'npm run custom:dev',
      devPort: 4400,
      baseBranch: 'develop',
      stageUrl: 'https://stage.team.local',
      prodUrl: 'https://team.local',
      gates: {
        fastCheck: 'npm run fast',
        fullVerify: 'npm run verify:all',
        deployStage: 'npm run ship:stage',
        deployStageFast: '',
        stageE2e: '',
        gitSync: '',
        deployProd: 'npm run ship:prod',
        rollbackProd: 'npm run undo:prod',
      },
    });

    const stack = detectWorkspaceStack(ws);
    expect(stack.hasConfigFile).toBe(true);
    expect(stack.projectName).toBe('custom-team-service');
    expect(stack.devPort).toBe(4400);
    expect(stack.baseBranch).toBe('develop');
    expect(stack.stageUrl).toBe('https://stage.team.local');
    expect(stack.gates.deployProd).toBe('npm run ship:prod');

    const localPluginDir = path.join(ws, '.agents', 'plugins', 'pipegravity');
    fs.mkdirSync(localPluginDir, { recursive: true });
    expect(detectAncestorWorkspace(localPluginDir)).toBe(path.resolve(ws));

    const resolved = resolveActiveWorkspace({
      pluginRoot: localPluginDir,
      mcpRoots: [],
    });
    expect(resolved).toBe(path.resolve(ws));

    // Global pluginRoot must never poison or override the user's real workspace on cold boot
    const globalPluginDir = makeTempDir('global-plugin');
    const userAppDir = makeTempDir('user-app');
    expect(
      resolveActiveWorkspace({
        pluginRoot: globalPluginDir,
        persistedState: {
          lastWorkspace: globalPluginDir,
          recentWorkspaces: [globalPluginDir, userAppDir],
        },
        cwd: globalPluginDir,
      }),
    ).toBe(path.resolve(userAppDir));

    // Contributors explicitly opening pluginRoot via explicitWorkspace or mcpRoots still resolve cleanly
    expect(
      resolveActiveWorkspace({
        explicitWorkspace: globalPluginDir,
        pluginRoot: globalPluginDir,
      }),
    ).toBe(path.resolve(globalPluginDir));
  });

  it('self-heals renamed sibling folders (Civic Center -> Civic.Center-OS), migrates overrides, and skips isAntigravityPluginRepo on fallback', () => {
    const parentAppsDir = makeTempDir('apps-parent');
    const stateDir = makeTempDir('rename-state');
    const stateFile = path.join(stateDir, 'pipegravity-state.json');

    const oldFolderPath = path.join(parentAppsDir, 'Civic Center');
    const renamedFolderPath = path.join(parentAppsDir, 'Civic.Center-OS');
    const pluginRepoSibling = path.join(parentAppsDir, 'PipeGravity');

    // 1. Sibling non-web Antigravity plugin source repo (plugin.json + mcp_config.json, no dev script or index.html)
    fs.mkdirSync(pluginRepoSibling, { recursive: true });
    fs.writeFileSync(path.join(pluginRepoSibling, 'plugin.json'), JSON.stringify({ name: 'pipegravity' }));
    fs.writeFileSync(path.join(pluginRepoSibling, 'mcp_config.json'), JSON.stringify({ mcpServers: {} }));
    fs.writeFileSync(
      path.join(pluginRepoSibling, 'package.json'),
      JSON.stringify({ name: 'pipegravity', scripts: { build: 'node build.mjs', test: 'vitest run' } }),
    );
    expect(isAntigravityPluginRepo(pluginRepoSibling)).toBe(true);

    // 2. Renamed sibling web project (`Civic Center` renamed on disk to `Civic.Center-OS`)
    fs.mkdirSync(renamedFolderPath, { recursive: true });
    fs.writeFileSync(
      path.join(renamedFolderPath, 'package.json'),
      JSON.stringify({
        name: 'civic-center-os',
        scripts: { dev: 'vite --port 8080' },
        devDependencies: { vite: '^6.0.0' },
      }),
    );
    expect(isAntigravityPluginRepo(renamedFolderPath)).toBe(false);

    const persistedState: {
      lastWorkspace: string | null;
      recentWorkspaces: string[];
      autoHeal: boolean;
      workspaceOverrides: Record<string, Record<string, unknown>>;
      stepHistory: Record<string, Record<string, unknown>>;
    } = {
      lastWorkspace: oldFolderPath,
      recentWorkspaces: [oldFolderPath, pluginRepoSibling],
      autoHeal: false,
      workspaceOverrides: {
        [oldFolderPath]: {
          projectName: 'Civic Center',
          devPort: 8080,
          stageUrl: 'https://stage.example.org',
        },
      },
      stepHistory: {
        [oldFolderPath]: {
          fast_check: { status: 'passed', durationMs: 420 },
        },
      },
    };

    const canonicalRenamed = fs.realpathSync(renamedFolderPath);
    const healed = healRenamedWorkspacePath(oldFolderPath, persistedState, stateFile);
    expect(healed).toBe(canonicalRenamed);

    // Overrides, stepHistory, lastWorkspace, and recentWorkspaces migrated & persisted cleanly
    expect(persistedState.workspaceOverrides[oldFolderPath]).toBeUndefined();
    expect(persistedState.workspaceOverrides[canonicalRenamed]).toMatchObject({
      projectName: 'Civic Center',
      devPort: 8080,
      stageUrl: 'https://stage.example.org',
    });
    expect(persistedState.stepHistory[canonicalRenamed]).toMatchObject({
      fast_check: { status: 'passed', durationMs: 420 },
    });
    expect(persistedState.lastWorkspace).toBe(canonicalRenamed);
    expect(persistedState.recentWorkspaces).toContain(canonicalRenamed);

    const savedOnDisk = loadPersistedState(stateFile);
    expect(savedOnDisk.lastWorkspace).toBe(canonicalRenamed);
    expect(savedOnDisk.workspaceOverrides[canonicalRenamed]).toBeDefined();

    // Implicit fallback AND mcpRoots skip `isAntigravityPluginRepo(pluginRepoSibling)` when a real web app exists
    const fallbackResolved = resolveActiveWorkspace({
      mcpRoots: [pluginRepoSibling, canonicalRenamed],
      persistedState: {
        lastWorkspace: pluginRepoSibling,
        recentWorkspaces: [pluginRepoSibling, canonicalRenamed],
      },
      cwd: pluginRepoSibling,
      stateFilePath: false,
    });
    expect(fs.realpathSync(fallbackResolved)).toBe(canonicalRenamed);

    // Visual folder browser (`browseDirectoryEntries`) lists projects first, hides hidden/plugin-cache dirs, and never reads .env
    fs.mkdirSync(path.join(parentAppsDir, '.secret-hidden'), { recursive: true });
    fs.mkdirSync(path.join(parentAppsDir, 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(parentAppsDir, 'plain-notes'), { recursive: true });
    const browsed = browseDirectoryEntries(parentAppsDir);
    expect(browsed.currentDir).toBe(fs.realpathSync(parentAppsDir));
    const entryNames = browsed.entries.map((e) => e.name);
    expect(entryNames).toContain('Civic.Center-OS');
    expect(entryNames).toContain('plain-notes');
    expect(entryNames).not.toContain('.secret-hidden');
    expect(entryNames).not.toContain('node_modules');
    expect(browsed.entries[0].name).toBe('Civic.Center-OS');
    expect(browsed.entries[0].isProject).toBe(true);

    // Unbound container checks ($HOME, /, os.tmpdir()) must never be treated as a single web project
    expect(isUnboundWorkspaceDir(os.homedir())).toBe(true);
    expect(isUnboundWorkspaceDir(os.tmpdir())).toBe(true);
    expect(isUnboundWorkspaceDir(path.parse(os.homedir()).root)).toBe(true);
    expect(isUnboundWorkspaceDir(canonicalRenamed)).toBe(false);
    expect(detectSafeProjectsParentDir({ recentWorkspaces: [canonicalRenamed] })).toBe(
      fs.realpathSync(parentAppsDir),
    );
  });

  it('allows disabling auto-detected gates with empty string, omits invalid $schema in .pipegravity.json, and adds --non-interactive + build to Firebase Hosting deploy', () => {
    const ws = makeTempDir('fb-gates');
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({
        name: 'fb-app',
        scripts: { dev: 'vite', build: 'vite build', lint: 'eslint .', test: 'vitest run' },
      }),
    );
    fs.writeFileSync(
      path.join(ws, 'firebase.json'),
      JSON.stringify({ hosting: { public: 'dist' } }),
    );

    const autoStack = detectWorkspaceStack(ws);
    expect(autoStack.gates.deployStage).toBe(
      'npm run build && npx -y firebase-tools hosting:channel:deploy preview --non-interactive',
    );
    expect(autoStack.gates.deployProd).toBe(
      'npm run build && npx -y firebase-tools deploy --only hosting --non-interactive',
    );
    expect(autoStack.gates.fastCheck).toBe('npm run lint');

    // Explicitly clearing a gate to "" disables it instead of reverting to auto-detected default
    const disabledStack = detectWorkspaceStack(ws, {
      gates: { fastCheck: '', deployStage: '' },
    });
    expect(disabledStack.gates.fastCheck).toBe('');
    expect(disabledStack.gates.deployStage).toBe('');
    expect(disabledStack.gates.deployProd).toContain('--non-interactive');

    // Exported `.pipegravity.json` must not contain invalid plugin.json `$schema`
    const cfgPath = writeProjectConfigFile(ws, {
      projectName: 'fb-app',
      gates: disabledStack.gates,
    });
    const rawCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    expect(rawCfg.$schema).toBeUndefined();
  });

  it('auto-generates Cloud Run, Vercel, Netlify, Cloudflare & Fly deploy commands and detects monorepos, Rails, Deno, multi-host Git & multi-stack ports', async () => {
    const { detectGitRemoteHost } = await import('../src/server/git-ops.mjs');
    const { buildPreviewCommandForPort } = await import('../src/server/platform.mjs');
    const { runEnvDoctor } = await import('../src/server/env-doctor.mjs');

    // 1. Linked Cloud Run stageService / prodService auto-generates isolated deploy commands
    const wsCr = makeTempDir('cloudrun-auto');
    fs.writeFileSync(path.join(wsCr, 'package.json'), JSON.stringify({ name: 'cr-app', scripts: { dev: 'vite' } }));
    const crStack = detectWorkspaceStack(wsCr, {
      cloud: {
        gcpAccount: 'dev@example.com',
        gcpProjectId: 'demo-proj',
        gcpRegion: 'europe-west1',
        stageService: 'web-stage',
        prodService: 'web-prod',
      },
    });
    expect(crStack.gates.deployStage).toBe(
      'gcloud run deploy web-stage --source . --project=demo-proj --region=europe-west1 --account=dev@example.com --quiet',
    );
    expect(crStack.gates.deployProd).toBe(
      'gcloud run deploy web-prod --source . --project=demo-proj --region=europe-west1 --account=dev@example.com --quiet',
    );

    // 2. Vercel, Netlify, Cloudflare & Fly zero-config deploy commands
    const wsVercel = makeTempDir('vercel-auto');
    fs.writeFileSync(path.join(wsVercel, 'vercel.json'), '{}');
    fs.writeFileSync(path.join(wsVercel, 'package.json'), JSON.stringify({ name: 'v-app', scripts: { dev: 'next dev' }, dependencies: { next: '15.0.0' } }));
    const vStack = detectWorkspaceStack(wsVercel);
    expect(vStack.gates.deployStage).toBe('npx -y vercel --yes');
    expect(vStack.gates.deployProd).toBe('npx -y vercel --prod --yes');

    const wsFly = makeTempDir('fly-auto');
    fs.writeFileSync(path.join(wsFly, 'fly.toml'), 'app = "demo"\n');
    expect(detectWorkspaceStack(wsFly).gates.deployProd).toBe('fly deploy');

    // 3. Monorepo frontend subdir auto-detection + multi-subdir Env Doctor awareness
    const wsMono = makeTempDir('mono-auto');
    fs.mkdirSync(path.join(wsMono, 'apps', 'web'), { recursive: true });
    fs.mkdirSync(path.join(wsMono, 'apps', 'api'), { recursive: true });
    fs.writeFileSync(path.join(wsMono, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    fs.writeFileSync(
      path.join(wsMono, 'apps', 'web', 'package.json'),
      JSON.stringify({ name: '@mono/web', scripts: { dev: 'vite' }, devDependencies: { vite: '6.0.0' } }),
    );
    fs.writeFileSync(path.join(wsMono, 'apps', 'web', '.env.example'), 'VITE_API_URL=http://localhost:8000\n');
    fs.writeFileSync(path.join(wsMono, 'apps', 'api', '.env.example'), 'DATABASE_URL=\n');
    const monoStack = detectWorkspaceStack(wsMono);
    expect(monoStack.framework).toBe('vite');
    expect(monoStack.devCommand).toBe('pnpm --dir apps/web run dev');
    const envDoc = runEnvDoctor(wsMono);
    expect(envDoc.additionalEnvDirs).toHaveLength(1);

    // 4. Ruby on Rails & Deno stack auto-detection
    const wsRails = makeTempDir('rails-auto');
    fs.mkdirSync(path.join(wsRails, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(wsRails, 'Gemfile'), 'gem "rails"\n');
    fs.writeFileSync(path.join(wsRails, 'bin', 'rails'), '#!/usr/bin/env ruby\n');
    const railsStack = detectWorkspaceStack(wsRails);
    expect(railsStack.framework).toBe('rails');
    expect(railsStack.devCommand).toBe('bin/rails server -p 3000');

    const wsDeno = makeTempDir('deno-auto');
    fs.writeFileSync(path.join(wsDeno, 'deno.json'), '{}');
    const denoStack = detectWorkspaceStack(wsDeno);
    expect(denoStack.framework).toBe('deno');
    expect(denoStack.devCommand).toBe('deno task dev');

    // 5. Multi-host Git remote detection (GitHub, GitLab, Bitbucket, generic)
    expect(detectGitRemoteHost('git@gitlab.com:acme/portal.git', 'feat/ui')).toEqual({
      hostType: 'gitlab',
      webBaseUrl: 'https://gitlab.com/acme/portal',
      prCreateUrl: 'https://gitlab.com/acme/portal/-/merge_requests/new?merge_request[source_branch]=feat%2Fui',
    });
    expect(detectGitRemoteHost('https://bitbucket.org/acme/site.git', 'main').hostType).toBe('bitbucket');
    expect(detectGitRemoteHost('https://git.internal.org/team/app.git', 'main').hostType).toBe('generic');
    expect(
      detectGitRemoteHost('https://x-access-token:secretPat99@git.internal.org/team/app.git', 'main'),
    ).toEqual({
      hostType: 'generic',
      webBaseUrl: 'https://git.internal.org/team/app',
      prCreateUrl: '',
    });

    // 6. Multi-stack port rewriting (Nuxt, Python Django/Streamlit/http.server, PHP, Rails)
    expect(buildPreviewCommandForPort('npx nuxi dev', 'nuxt', 3401, 3000).command).toBe('npx nuxi dev --port 3401');
    expect(buildPreviewCommandForPort('python3 manage.py runserver 127.0.0.1:8000', 'python', 3402, 8000).command).toBe(
      'python3 manage.py runserver 127.0.0.1:3402',
    );
    expect(buildPreviewCommandForPort('streamlit run app.py --server.port 8501', 'python', 3403, 8501).command).toBe(
      'streamlit run app.py --server.port 3403',
    );
    expect(buildPreviewCommandForPort('php -S 127.0.0.1:8000', 'php', 3404, 8000).command).toBe(
      'php -S 127.0.0.1:3404',
    );
    expect(buildPreviewCommandForPort('bin/rails server -p 3000', 'rails', 3405, 3000).command).toBe(
      'bin/rails server -p 3405',
    );
  });
});
