#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST_PLUGIN = path.join(ROOT, 'dist', 'pipegravity');
const ROOT_UI_DIR = path.join(ROOT, 'ui');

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
  fs.mkdirSync(ROOT_UI_DIR, { recursive: true });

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

  const htmlBytes = Buffer.byteLength(finalHtml, 'utf8');
  const maxBytes = 2 * 1024 * 1024;
  if (htmlBytes >= maxBytes) {
    throw new Error(
      `UI bundle (${htmlBytes} bytes) exceeds 2 MiB budget (${maxBytes} bytes).`,
    );
  }

  // Write UI bundle to both repo root `ui/app.html` (for direct GitHub / Marketplace / CLI installs)
  // and `dist/pipegravity/ui/app.html` (for slim GitHub Release zip archives)
  fs.writeFileSync(path.join(ROOT_UI_DIR, 'app.html'), finalHtml, 'utf8');
  fs.writeFileSync(path.join(DIST_PLUGIN, 'ui', 'app.html'), finalHtml, 'utf8');

  // 2. Copy zero-dependency Node ESM server + proxy modules into slim dist bundle
  copyDirRecursive(
    path.join(ROOT, 'src', 'server'),
    path.join(DIST_PLUGIN, 'mcp', 'server'),
  );
  copyDirRecursive(
    path.join(ROOT, 'src', 'proxy'),
    path.join(DIST_PLUGIN, 'mcp', 'proxy'),
  );
  fs.copyFileSync(
    path.join(ROOT, 'mcp', 'server.mjs'),
    path.join(DIST_PLUGIN, 'mcp', 'server.mjs'),
  );
  fs.chmodSync(path.join(DIST_PLUGIN, 'mcp', 'server.mjs'), 0o755);
  fs.chmodSync(path.join(ROOT, 'mcp', 'server.mjs'), 0o755);

  // 3. Copy root plugin manifest, MCP config, SVG logo, bundled skills, README, NOTICE, and Apache-2.0 LICENSE
  for (const rootFile of ['plugin.json', 'mcp_config.json', 'LICENSE', 'NOTICE', 'README.md']) {
    const srcFile = path.join(ROOT, rootFile);
    if (fs.existsSync(srcFile)) {
      fs.copyFileSync(srcFile, path.join(DIST_PLUGIN, rootFile));
    }
  }
  copyDirRecursive(path.join(ROOT, 'assets'), path.join(DIST_PLUGIN, 'assets'));
  copyDirRecursive(path.join(ROOT, 'skills'), path.join(DIST_PLUGIN, 'skills'));
  const docsImagesDir = path.join(ROOT, 'docs', 'images');
  if (fs.existsSync(docsImagesDir)) {
    copyDirRecursive(docsImagesDir, path.join(DIST_PLUGIN, 'docs', 'images'));
  }

  console.log(
    `[PipeGravity] Built ui/app.html + dist/pipegravity/ (ui/app.html: ${(htmlBytes / 1024).toFixed(1)} KiB)`,
  );
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
