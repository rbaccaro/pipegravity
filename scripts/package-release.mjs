#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const PLUGIN_DIR = path.join(DIST, 'pipegravity');

function createZipCrossPlatform(sourceDir, outZipPath) {
  fs.rmSync(outZipPath, { force: true });

  if (process.platform === 'win32') {
    const ps = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Compress-Archive -Path "${path.join(sourceDir, '*')}" -DestinationPath "${outZipPath}" -Force`,
      ],
      { stdio: 'inherit' },
    );
    if (ps.status !== 0) {
      throw new Error('PowerShell Compress-Archive failed.');
    }
    return;
  }

  const zipRes = spawnSync('zip', ['-qr', outZipPath, '.'], {
    cwd: sourceDir,
    stdio: 'ignore',
  });
  if (zipRes.status === 0 && fs.existsSync(outZipPath)) return;

  // Fallback to Python 3 zipfile on minimal Linux containers without `zip`
  const pyScript = [
    'import os, sys, zipfile',
    'src, dst = sys.argv[1], sys.argv[2]',
    'with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as zf:',
    '    for root, _, files in os.walk(src):',
    '        for f in sorted(files):',
    '            full = os.path.join(root, f)',
    '            zf.write(full, os.path.relpath(full, src))',
  ].join('\n');
  const pyRes = spawnSync('python3', ['-c', pyScript, sourceDir, outZipPath], {
    stdio: 'inherit',
  });
  if (pyRes.status !== 0) {
    throw new Error('Failed to create release zip archive.');
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function main() {
  if (!fs.existsSync(path.join(PLUGIN_DIR, 'plugin.json'))) {
    throw new Error('dist/pipegravity/ not found. Run `npm run build` first.');
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = pkg.version || '0.1.0';

  const canonicalZip = path.join(DIST, 'pipegravity.zip');
  const versionedZip = path.join(DIST, `pipegravity-v${version}.zip`);

  createZipCrossPlatform(PLUGIN_DIR, canonicalZip);
  fs.copyFileSync(canonicalZip, versionedZip);

  const canonicalHash = sha256File(canonicalZip);
  const versionedHash = sha256File(versionedZip);

  const sumsContent = [
    `${canonicalHash}  pipegravity.zip`,
    `${versionedHash}  pipegravity-v${version}.zip`,
    '',
  ].join('\n');
  const sumsPath = path.join(DIST, 'SHA256SUMS.txt');
  fs.writeFileSync(sumsPath, sumsContent, 'utf8');

  console.log(
    `[PipeGravity] Packaged dist/pipegravity.zip + dist/pipegravity-v${version}.zip + dist/SHA256SUMS.txt`,
  );
}

main();
