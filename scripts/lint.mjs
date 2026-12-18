#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function walkFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.git', 'coverage', 'ui'].includes(ent.name) && dir === ROOT) {
      continue;
    }
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, out);
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

function main() {
  const allFiles = walkFiles(ROOT);
  const forbiddenBrand = new RegExp('vibe' + 'gravity', 'i');
  const forbiddenCompetitor = new RegExp('lov' + 'able', 'i');
  const staleOwner = new RegExp('renato' + 'baccaro', 'i');
  const staleProjectVar = new RegExp('CCOS_' + 'API_ORIGIN');

  for (const file of allFiles) {
    const rel = path.relative(ROOT, file);
    const ext = path.extname(file);

    if (['.mjs', '.ts', '.css', '.html', '.json', '.md', '.yml', '.sh', '.ps1'].includes(ext)) {
      const content = fs.readFileSync(file, 'utf8');
      if (forbiddenBrand.test(content)) {
        throw new Error(`Legacy brand identifier found in ${rel}. Use PipeGravity / pipegravity only.`);
      }
      if (forbiddenCompetitor.test(content)) {
        throw new Error(`External product reference found in ${rel}. Keep PipeGravity branding independent.`);
      }
      if (staleOwner.test(content)) {
        throw new Error(`Stale GitHub owner handle found in ${rel}. Use rbaccaro only.`);
      }
      if (staleProjectVar.test(content)) {
        throw new Error(`Project-specific env identifier found in ${rel}. Keep PipeGravity 100% project-agnostic.`);
      }
    }

    if (ext === '.json') {
      try {
        JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        throw new Error(`Invalid JSON in ${rel}: ${err.message}`);
      }
    }

    if (ext === '.mjs') {
      const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      if (check.status !== 0) {
        throw new Error(`Syntax check failed for ${rel}:\n${check.stderr}`);
      }
    }

    // Enforce zero external runtime dependencies in src/server, src/proxy, and mcp
    if (
      ext === '.mjs' &&
      (rel.startsWith(`src${path.sep}server`) ||
        rel.startsWith(`src${path.sep}proxy`) ||
        rel.startsWith(`mcp${path.sep}`))
    ) {
      const text = fs.readFileSync(file, 'utf8');
      const imports = text.matchAll(
        /^\s*(?:import|export)\b(?:[^;\n'"]+?\bfrom\s+|\s+)['"]([^'"]+)['"]/gm,
      );
      for (const m of imports) {
        const spec = m[1];
        if (!spec.startsWith('node:') && !spec.startsWith('./') && !spec.startsWith('../')) {
          throw new Error(
            `External runtime dependency "${spec}" imported in ${rel}. Server/proxy must use pure node:* built-ins only.`,
          );
        }
      }
    }
  }

  // Verify root plugin.json and mcp_config.json zero-settings activation constraints
  const pluginJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  if (pluginJson.disabled === true) {
    throw new Error('plugin.json must not set "disabled": true.');
  }

  const mcpConfigRaw = fs.readFileSync(path.join(ROOT, 'mcp_config.json'), 'utf8');
  const mcpConfig = JSON.parse(mcpConfigRaw);
  for (const [srvName, srvCfg] of Object.entries(mcpConfig.mcpServers || {})) {
    if (srvCfg && typeof srvCfg === 'object' && 'variables' in srvCfg) {
      throw new Error(
        `mcp_config.json server "${srvName}" must not declare user-prompted "variables" (keeps plugin enabled with zero Settings setup).`,
      );
    }
  }
  const templateVars = Array.from(mcpConfigRaw.matchAll(/\$\{([^}]+)\}/g)).map((m) => m[1]);
  for (const v of templateVars) {
    if (v !== 'PLUGIN_ROOT' && v !== 'PLUGIN_DATA') {
      throw new Error(
        `Disallowed template placeholder "\${${v}}" in mcp_config.json. Only \${PLUGIN_ROOT} and \${PLUGIN_DATA} are permitted.`,
      );
    }
  }

  // Enforce mandatory observability & error-tracking coverage across all runtime layers
  const serverSrc = fs.readFileSync(path.join(ROOT, 'src', 'server', 'server.mjs'), 'utf8');
  const proxySrc = fs.readFileSync(path.join(ROOT, 'src', 'proxy', 'bridge-proxy.mjs'), 'utf8');
  const staticSrc = fs.readFileSync(path.join(ROOT, 'src', 'server', 'static-server.mjs'), 'utf8');
  const diagSrc = fs.readFileSync(path.join(ROOT, 'src', 'server', 'diagnostics.mjs'), 'utf8');
  const upstreamSrc = fs.readFileSync(path.join(ROOT, 'src', 'server', 'upstream-contribute.mjs'), 'utf8');
  const uiSrc = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'app.ts'), 'utf8');

  const observabilityChecks = [
    [serverSrc.includes("process.on('uncaughtException'") && serverSrc.includes('recordDiagnostic'), 'server.mjs must capture uncaughtException into recordDiagnostic()'],
    [serverSrc.includes("process.on('unhandledRejection'") && serverSrc.includes('recordDiagnostic'), 'server.mjs must capture unhandledRejection into recordDiagnostic()'],
    [serverSrc.includes('onDiagnostic:') && proxySrc.includes('onDiagnostic'), 'bridge-proxy.mjs must wire onDiagnostic into server.mjs recordDiagnostic()'],
    [staticSrc.includes('onDiagnostic'), 'static-server.mjs must wire onDiagnostic for runtime/read errors'],
    [uiSrc.includes("window.addEventListener('error'") && uiSrc.includes("window.addEventListener('unhandledrejection'") && uiSrc.includes("'app_log_diagnostic'"), 'src/ui/app.ts must capture window error + unhandledrejection into app_log_diagnostic'],
    [diagSrc.includes('EMAIL_REDACTION_RE') && diagSrc.includes('CLOUDSDK_AUTH_') && diagSrc.includes('FIREBASE_TOKEN') && diagSrc.includes('0o600'), 'diagnostics.mjs must enforce email, cloud/Firebase token redaction, and 0600 file permissions'],
    [!upstreamSrc.includes("'agent-ready'") && !upstreamSrc.includes('"agent-ready"'), 'upstream-contribute.mjs must never auto-apply the agent-ready label (use triage intake only)'],
  ];
  for (const [ok, msg] of observabilityChecks) {
    if (!ok) throw new Error(`[Observability Guard] ${msg}`);
  }

  console.log(`[PipeGravity] Lint + observability guard passed (${allFiles.length} files verified).`);
}

main();
