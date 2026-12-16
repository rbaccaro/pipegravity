#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function collectCodeFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectCodeFiles(full, out);
    } else if (
      ent.isFile() &&
      ['.mjs', '.ts', '.css', '.sh', '.ps1'].includes(path.extname(ent.name))
    ) {
      out.push(full);
    }
  }
  return out;
}

function main() {
  // 1. Check package.json & plugin.json license
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  if (pkg.license !== 'AGPL-3.0-only') {
    throw new Error(`Expected package.json license "AGPL-3.0-only", got "${pkg.license}".`);
  }
  const pluginManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  if (pluginManifest.license !== 'AGPL-3.0-only') {
    throw new Error(`Expected plugin.json license "AGPL-3.0-only", got "${pluginManifest.license}".`);
  }

  // 2. Check full verbatim GNU AGPLv3 LICENSE text
  const licensePath = path.join(ROOT, 'LICENSE');
  if (!fs.existsSync(licensePath)) {
    throw new Error('Missing root LICENSE file.');
  }
  const licenseText = fs.readFileSync(licensePath, 'utf8');
  if (
    !licenseText.includes('GNU AFFERO GENERAL PUBLIC LICENSE') ||
    !licenseText.includes('Version 3, 19 November 2007') ||
    !licenseText.includes('13. Remote Network Interaction') ||
    licenseText.length < 33000
  ) {
    throw new Error(
      'LICENSE does not contain the complete verbatim GNU Affero General Public License v3.0 text.',
    );
  }

  // 3. Check SPDX headers across src/, mcp/, and scripts/
  const files = [
    ...collectCodeFiles(path.join(ROOT, 'src')),
    ...collectCodeFiles(path.join(ROOT, 'mcp')),
    ...collectCodeFiles(path.join(ROOT, 'scripts')),
  ];
  for (const file of files) {
    const head = fs.readFileSync(file, 'utf8').slice(0, 300);
    if (!head.includes('SPDX-License-Identifier: AGPL-3.0-only')) {
      throw new Error(
        `Missing SPDX-License-Identifier: AGPL-3.0-only header in ${path.relative(ROOT, file)}`,
      );
    }
  }

  // 4. Check built UI & dist plugin bundle invariants
  const rootUiHtml = path.join(ROOT, 'ui', 'app.html');
  if (!fs.existsSync(rootUiHtml)) {
    throw new Error('Missing pre-built ui/app.html at repository root. Run `npm run build`.');
  }
  const rootUiStat = fs.statSync(rootUiHtml);
  if (rootUiStat.size >= 2 * 1024 * 1024) {
    throw new Error(`ui/app.html exceeds 2 MiB (${rootUiStat.size} bytes).`);
  }

  const distPlugin = path.join(ROOT, 'dist', 'pipegravity');
  if (fs.existsSync(distPlugin)) {
    if (fs.existsSync(path.join(distPlugin, 'node_modules'))) {
      throw new Error('dist/pipegravity must not contain node_modules.');
    }
    const distUiHtml = path.join(distPlugin, 'ui', 'app.html');
    const stat = fs.statSync(distUiHtml);
    if (stat.size >= 2 * 1024 * 1024) {
      throw new Error(`dist/pipegravity/ui/app.html exceeds 2 MiB (${stat.size} bytes).`);
    }
  }

  console.log(
    `[PipeGravity] AGPL-3.0-only LICENSE + SPDX header check passed (${files.length} files).`,
  );
}

main();
