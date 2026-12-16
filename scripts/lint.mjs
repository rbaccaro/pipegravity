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
    if (['node_modules', 'dist', '.git', 'coverage'].includes(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, out);
    else if (ent.isFile()) out.push(full);
  }
  return out;
}

function main() {
  const allFiles = walkFiles(ROOT);
  const forbiddenBrand = new RegExp('vibe' + 'gravity', 'i');

  for (const file of allFiles) {
    const rel = path.relative(ROOT, file);
    const ext = path.extname(file);

    if (['.mjs', '.ts', '.css', '.html', '.json', '.md', '.yml', '.sh', '.ps1'].includes(ext)) {
      const content = fs.readFileSync(file, 'utf8');
      if (forbiddenBrand.test(content)) {
        throw new Error(`Legacy brand identifier found in ${rel}. Use PipeGravity / pipegravity only.`);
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

    // Enforce zero external runtime dependencies in src/server and src/proxy
    if (
      ext === '.mjs' &&
      (rel.startsWith(`src${path.sep}server`) || rel.startsWith(`src${path.sep}proxy`))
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

  // Verify plugin.json and mcp_config.json constraints
  const pluginJson = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'plugin', 'plugin.json'), 'utf8'),
  );
  if (pluginJson.disabled === true) {
    throw new Error('plugin/plugin.json must not set "disabled": true.');
  }
  const mcpConfigRaw = fs.readFileSync(
    path.join(ROOT, 'plugin', 'mcp_config.json'),
    'utf8',
  );
  if (mcpConfigRaw.includes('${')) {
    throw new Error('plugin/mcp_config.json must not contain ${...} template variables.');
  }

  console.log(`[PipeGravity] Lint passed (${allFiles.length} files verified).`);
}

main();
