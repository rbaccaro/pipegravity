// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildChildEnv, pathToFileUri } from './platform.mjs';

let gcloudCache = { checkedAt: 0, installed: false, projectId: '' };

function probeGcloudCli() {
  const envProject = String(
    process.env.CLOUDSDK_CORE_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || '',
  ).trim();
  const now = Date.now();
  if (now - gcloudCache.checkedAt < 30000) {
    return {
      installed: gcloudCache.installed,
      projectId: envProject || gcloudCache.projectId,
    };
  }

  let installed = false;
  let projectId = envProject;
  try {
    const ver = spawnSync('gcloud', ['--version'], {
      env: buildChildEnv(),
      encoding: 'utf8',
      timeout: 2000,
    });
    installed = ver.status === 0;
    if (installed && !projectId) {
      const cfg = spawnSync('gcloud', ['config', 'get-value', 'project', '--quiet'], {
        env: buildChildEnv(),
        encoding: 'utf8',
        timeout: 2000,
      });
      if (cfg.status === 0 && cfg.stdout) {
        const cleaned = cfg.stdout.trim();
        if (cleaned && cleaned !== '(unset)' && cleaned !== 'unset') {
          projectId = cleaned;
        }
      }
    }
  } catch {
    installed = false;
  }

  gcloudCache = { checkedAt: now, installed, projectId };
  return { installed, projectId };
}

function hasAnyFile(workspaceDir, relCandidates) {
  for (const rel of relCandidates) {
    try {
      if (fs.existsSync(path.join(workspaceDir, rel))) return rel;
    } catch {
      // continue
    }
  }
  return null;
}

/**
 * Inspects quality tooling (ESLint, Biome, Oxlint, Ruff, TypeScript, Playwright, Unit Tests)
 * and cloud deployment/backend integrations (Google Cloud Run, Firebase Hosting/App Hosting,
 * Vercel, Cloudflare, Netlify, Fly.io, Supabase, Prisma, Drizzle).
 */
export function inspectCloudAndQuality(workspaceDir, pkgJson = null) {
  const scripts = pkgJson?.scripts && typeof pkgJson.scripts === 'object' ? pkgJson.scripts : {};
  const allDeps = {
    ...(pkgJson?.dependencies || {}),
    ...(pkgJson?.devDependencies || {}),
  };

  // 1. Linters & Typecheckers
  const linters = [];
  const hasTsconfig = Boolean(hasAnyFile(workspaceDir, ['tsconfig.json']));
  const biomeCfg = hasAnyFile(workspaceDir, ['biome.json', 'biome.jsonc']);
  const eslintCfg = hasAnyFile(workspaceDir, [
    'eslint.config.js',
    'eslint.config.mjs',
    'eslint.config.ts',
    '.eslintrc.json',
    '.eslintrc.js',
    '.eslintrc.cjs',
    '.eslintrc.yml',
    '.eslintrc',
  ]);
  const oxlintCfg = hasAnyFile(workspaceDir, ['.oxlintrc.json', 'oxlint.json']);
  const ruffCfg = hasAnyFile(workspaceDir, ['ruff.toml', '.ruff.toml']);
  let pyprojectText = '';
  const pyprojectPath = path.join(workspaceDir, 'pyproject.toml');
  if (fs.existsSync(pyprojectPath)) {
    try {
      pyprojectText = fs.readFileSync(pyprojectPath, 'utf8');
    } catch {
      pyprojectText = '';
    }
  }

  if (hasTsconfig || allDeps.typescript) linters.push('TypeScript');
  if (biomeCfg || allDeps['@biomejs/biome']) linters.push('Biome');
  if (eslintCfg || allDeps.eslint) linters.push('ESLint');
  if (oxlintCfg || allDeps.oxlint) linters.push('Oxlint');
  if (!linters.length && scripts.lint) linters.push('Lint');
  if (ruffCfg || /\[tool\.ruff\]/i.test(pyprojectText)) linters.push('Ruff');
  if (fs.existsSync(path.join(workspaceDir, 'go.mod'))) linters.push('Go Vet');
  if (fs.existsSync(path.join(workspaceDir, 'Cargo.toml'))) linters.push('Cargo Check');

  // 2. Playwright E2E
  const playwrightCfg = hasAnyFile(workspaceDir, [
    'playwright.config.ts',
    'playwright.config.mts',
    'playwright.config.js',
    'playwright.config.mjs',
  ]);
  const hasPlaywrightDep = Boolean(
    allDeps['@playwright/test'] || allDeps.playwright || playwrightCfg,
  );
  const pwReportIndex = path.join(workspaceDir, 'playwright-report', 'index.html');
  const hasPwReport = fs.existsSync(pwReportIndex);

  // 3. Unit Test Runner
  let unitTestTool = null;
  if (allDeps.vitest || hasAnyFile(workspaceDir, ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js'])) {
    unitTestTool = 'Vitest';
  } else if (allDeps.jest || hasAnyFile(workspaceDir, ['jest.config.js', 'jest.config.ts'])) {
    unitTestTool = 'Jest';
  } else if (/pytest/i.test(pyprojectText) || fs.existsSync(path.join(workspaceDir, 'pytest.ini'))) {
    unitTestTool = 'Pytest';
  } else if (fs.existsSync(path.join(workspaceDir, 'go.mod'))) {
    unitTestTool = 'Go Test';
  } else if (scripts.test) {
    unitTestTool = 'Tests';
  }

  // 4. Firebase & Google Cloud + Agnostic Cloud Targets
  let firebaseProjectId = '';
  let hasFirebaseHosting = false;
  let hasFirebaseAppHosting = Boolean(hasAnyFile(workspaceDir, ['apphosting.yaml', 'apphosting.emulator.yaml']));
  const firebasercPath = path.join(workspaceDir, '.firebaserc');
  if (fs.existsSync(firebasercPath)) {
    try {
      const rc = JSON.parse(fs.readFileSync(firebasercPath, 'utf8'));
      firebaseProjectId = String(rc?.projects?.default || '').trim();
    } catch {
      // ignore
    }
  }
  const firebaseJsonPath = path.join(workspaceDir, 'firebase.json');
  const hasFirebaseJson = fs.existsSync(firebaseJsonPath);
  if (hasFirebaseJson) {
    try {
      const fb = JSON.parse(fs.readFileSync(firebaseJsonPath, 'utf8'));
      if (fb && typeof fb === 'object') {
        if ('hosting' in fb) hasFirebaseHosting = true;
        if ('apphosting' in fb) hasFirebaseAppHosting = true;
      }
    } catch {
      // ignore
    }
  }

  const gcloud = probeGcloudCli();
  const cloudRunMarker = hasAnyFile(workspaceDir, [
    'cloudbuild.yaml',
    'cloudbuild.yml',
    'service.yaml',
    'Dockerfile',
    'Procfile',
  ]);
  const scriptsText = Object.values(scripts).join(' ');
  const mentionsCloudRun = /gcloud\s+(?:alpha\s+|beta\s+)?run\s+deploy/i.test(scriptsText);

  const hasVercel = Boolean(hasAnyFile(workspaceDir, ['vercel.json', '.vercel/project.json']));
  const hasCloudflare = Boolean(hasAnyFile(workspaceDir, ['wrangler.toml', 'wrangler.jsonc', 'wrangler.json']));
  const hasNetlify = Boolean(hasAnyFile(workspaceDir, ['netlify.toml']));
  const hasFly = Boolean(hasAnyFile(workspaceDir, ['fly.toml']));

  let activeProvider = 'none';
  let providerLabel = '';
  if (hasFirebaseAppHosting) {
    activeProvider = 'firebase-apphosting';
    providerLabel = 'Firebase App Hosting';
  } else if (hasFirebaseHosting) {
    activeProvider = 'firebase-hosting';
    providerLabel = 'Firebase Hosting';
  } else if (mentionsCloudRun || (cloudRunMarker && gcloud.projectId)) {
    activeProvider = 'google-cloud-run';
    providerLabel = 'Google Cloud Run';
  } else if (hasVercel) {
    activeProvider = 'vercel';
    providerLabel = 'Vercel';
  } else if (hasCloudflare) {
    activeProvider = 'cloudflare';
    providerLabel = 'Cloudflare';
  } else if (hasNetlify) {
    activeProvider = 'netlify';
    providerLabel = 'Netlify';
  } else if (hasFly) {
    activeProvider = 'fly';
    providerLabel = 'Fly.io';
  }

  // 5. Backend / Data Layer Indicators
  const backends = [];
  if (fs.existsSync(path.join(workspaceDir, 'supabase', 'config.toml')) || allDeps['@supabase/supabase-js']) {
    backends.push('Supabase');
  }
  if (fs.existsSync(path.join(workspaceDir, 'firestore.rules')) || allDeps.firebase || allDeps['firebase-admin']) {
    backends.push('Firebase');
  }
  if (fs.existsSync(path.join(workspaceDir, 'prisma', 'schema.prisma')) || allDeps['@prisma/client']) {
    backends.push('Prisma');
  }
  if (hasAnyFile(workspaceDir, ['drizzle.config.ts', 'drizzle.config.js']) || allDeps['drizzle-orm']) {
    backends.push('Drizzle');
  }

  return {
    linters,
    hasBiome: Boolean(biomeCfg || allDeps['@biomejs/biome']),
    hasEslint: Boolean(eslintCfg || allDeps.eslint),
    hasOxlint: Boolean(oxlintCfg || allDeps.oxlint),
    hasTsconfig,
    hasRuff: Boolean(ruffCfg || /\[tool\.ruff\]/i.test(pyprojectText)),
    playwright: {
      configured: hasPlaywrightDep,
      configFile: playwrightCfg,
      reportUri: hasPwReport ? pathToFileUri(pwReportIndex) : null,
    },
    unitTest: {
      configured: Boolean(unitTestTool),
      tool: unitTestTool,
    },
    cloud: {
      activeProvider,
      providerLabel,
      gcloud: {
        installed: gcloud.installed,
        projectId: gcloud.projectId,
        hasCloudRunConfig: Boolean(cloudRunMarker || mentionsCloudRun),
      },
      firebase: {
        configured: Boolean(hasFirebaseJson || firebaseProjectId || hasFirebaseAppHosting),
        projectId: firebaseProjectId,
        hasHosting: hasFirebaseHosting,
        hasAppHosting: hasFirebaseAppHosting,
      },
      backends,
    },
  };
}
