#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packagedEntry = path.join(__dirname, 'server', 'server.mjs');
const repoSourceEntry = path.resolve(__dirname, '..', 'src', 'server', 'server.mjs');
const entryPath = fs.existsSync(packagedEntry) ? packagedEntry : repoSourceEntry;

await import(pathToFileURL(entryPath).href);
