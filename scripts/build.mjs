#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST_PLUGIN = path.join(ROOT, 'dist', 'pipegravity');

function copyDirRecursive(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

async function build() {
  fs.rmSync(DIST_PLUGIN, { recursive: true, force: true });
  fs.mkdirSync(path.join(DIST_PLUGIN, 'ui'), { recursive: true });
  fs.mkdirSync(path.join(DIST_PLUGIN, 'mcp'), { recursive: true });

  // 1. Bundle TypeScript MCP App UI into a single self-contained HTML file (< 2 MiB)
  const bundleResult = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'ui', 'app.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    legalComments: 'none',
  });

  const jsCode = bundleResult.outputFiles[0].text;
  const cssCode = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'styles.css'), 'utf8');
  const htmlTemplate = fs.readFileSync(
    path.join(ROOT, 'src', 'ui', 'index.html'),
    'utf8',
  );

  // Use function replacers so `$&` sequences inside minified JS are preserved verbatim
  const finalHtml = htmlTemplate
    .replace('<!-- __PG_INLINE_STYLES__ -->', () => `<style>\n${cssCode}\n</style>`)
    .replace('<!-- __PG_INLINE_SCRIPT__ -->', () => `<script>\n${jsCode}\n</script>`);

  const outHtmlPath = path.join(DIST_PLUGIN, 'ui', 'app.html');
  fs.writeFileSync(outHtmlPath, finalHtml, 'utf8');

  const htmlBytes = Buffer.byteLength(finalHtml, 'utf8');
  const maxBytes = 2 * 1024 * 1024;
  if (htmlBytes >= maxBytes) {
    throw new Error(
      `UI bundle ${outHtmlPath} (${htmlBytes} bytes) exceeds 2 MiB budget (${maxBytes} bytes).`,
    );
  }

  // 2. Copy zero-dependency Node ESM server + proxy modules
  copyDirRecursive(
    path.join(ROOT, 'src', 'server'),
    path.join(DIST_PLUGIN, 'mcp', 'server'),
  );
  copyDirRecursive(
    path.join(ROOT, 'src', 'proxy'),
    path.join(DIST_PLUGIN, 'mcp', 'proxy'),
  );

  const entryMjs = [
    '#!/usr/bin/env node',
    '// SPDX-License-Identifier: AGPL-3.0-only',
    "import './server/server.mjs';",
    '',
  ].join('\n');
  const entryPath = path.join(DIST_PLUGIN, 'mcp', 'server.mjs');
  fs.writeFileSync(entryPath, entryMjs, { encoding: 'utf8', mode: 0o755 });

  // 3. Copy plugin manifest, MCP config, SVG logo, bundled skill, and AGPLv3 LICENSE
  copyDirRecursive(path.join(ROOT, 'plugin'), DIST_PLUGIN);
  if (fs.existsSync(path.join(ROOT, 'LICENSE'))) {
    fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(DIST_PLUGIN, 'LICENSE'));
  }

  console.log(
    `[PipeGravity] Built dist/pipegravity/ (ui/app.html: ${(htmlBytes / 1024).toFixed(1)} KiB)`,
  );
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
