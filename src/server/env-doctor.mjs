// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileUri } from './platform.mjs';

const EXAMPLE_CANDIDATES = ['.env.example', '.env.sample', '.env.template'];
const ENV_CANDIDATES = ['.env', '.env.local', '.env.development.local'];

/**
 * Parses an `.env` file and extracts ONLY variable names and a boolean indicating
 * whether a non-empty value is present. Secret values are discarded immediately
 * and never stored in memory structures or returned.
 */
export function parseEnvKeysOnly(content) {
  const entries = new Map();
  const lines = String(content || '').split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const withoutExport = trimmed.startsWith('export ')
      ? trimmed.slice(7).trim()
      : trimmed;
    const eqIndex = withoutExport.indexOf('=');
    if (eqIndex <= 0) continue;

    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let rawVal = withoutExport.slice(eqIndex + 1).trim();
    if (
      (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2)
    ) {
      rawVal = rawVal.slice(1, -1).trim();
    } else {
      // Strip trailing inline comments on unquoted values (`FOO=   # comment`)
      const hashIdx = rawVal.indexOf(' #');
      if (hashIdx >= 0) {
        rawVal = rawVal.slice(0, hashIdx).trim();
      }
    }

    const hasValue = rawVal.length > 0;
    entries.set(key, Boolean(entries.get(key) || hasValue));
  }

  return entries;
}

/**
 * Compares `.env.example` variable names against `.env` / `.env.local`.
 * Strictly returns variable NAMES ONLY — zero secret values ever leave this module.
 */
export function runEnvDoctor(workspaceDir) {
  let exampleFile = null;
  let exampleKeys = new Map();

  for (const candidate of EXAMPLE_CANDIDATES) {
    const full = path.join(workspaceDir, candidate);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      exampleFile = candidate;
      exampleKeys = parseEnvKeysOnly(fs.readFileSync(full, 'utf8'));
      break;
    }
  }

  const envFilesFound = [];
  const combinedEnv = new Map();

  for (const candidate of ENV_CANDIDATES) {
    const full = path.join(workspaceDir, candidate);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      envFilesFound.push(candidate);
      const parsed = parseEnvKeysOnly(fs.readFileSync(full, 'utf8'));
      for (const [key, hasValue] of parsed.entries()) {
        combinedEnv.set(key, Boolean(combinedEnv.get(key) || hasValue));
      }
    }
  }

  const missingKeys = [];
  const emptyKeys = [];
  let configuredCount = 0;

  for (const key of exampleKeys.keys()) {
    if (!combinedEnv.has(key)) {
      missingKeys.push(key);
    } else if (!combinedEnv.get(key)) {
      emptyKeys.push(key);
    } else {
      configuredCount += 1;
    }
  }

  const extraKeys = [];
  for (const key of combinedEnv.keys()) {
    if (exampleFile && !exampleKeys.has(key)) {
      extraKeys.push(key);
    }
  }

  const requiredCount = exampleKeys.size;
  const healthy =
    Boolean(exampleFile ? missingKeys.length === 0 && emptyKeys.length === 0 : true);

  const primaryEnvPath =
    envFilesFound.length > 0 ? path.join(workspaceDir, envFilesFound[0]) : null;
  const exampleFullPath = exampleFile ? path.join(workspaceDir, exampleFile) : null;

  return {
    hasExample: Boolean(exampleFile),
    exampleFile,
    exampleFileUri: exampleFullPath ? pathToFileUri(exampleFullPath) : null,
    envFilesFound,
    primaryEnvFileUri: primaryEnvPath ? pathToFileUri(primaryEnvPath) : null,
    requiredCount,
    configuredCount,
    missingKeys,
    emptyKeys,
    extraKeys,
    healthy,
  };
}

/**
 * Safely creates `<workspace>/.env` by copying `.env.example` / `.env.sample` / `.env.template`
 * when no `.env` file exists yet. Never overwrites an existing `.env` file and never reads,
 * parses, logs, or returns secret values.
 */
export function initEnvFromExample(workspaceDir) {
  let sourceExample = null;
  for (const candidate of EXAMPLE_CANDIDATES) {
    const full = path.join(workspaceDir, candidate);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      sourceExample = full;
      break;
    }
  }

  if (!sourceExample) {
    return {
      ok: false,
      created: false,
      envFileUri: null,
      error: 'No .env.example file found in this project.',
      envDoctor: runEnvDoctor(workspaceDir),
    };
  }

  const targetEnv = path.join(workspaceDir, '.env');
  let created = false;
  if (!fs.existsSync(targetEnv)) {
    fs.copyFileSync(sourceExample, targetEnv);
    try {
      fs.chmodSync(targetEnv, 0o600);
    } catch {
      // ignore on platforms without POSIX chmod
    }
    created = true;
  }

  return {
    ok: true,
    created,
    envFileUri: pathToFileUri(targetEnv),
    message: created
      ? 'Created .env from template (mode 0600). Open it in the editor to fill in local values if needed.'
      : '.env already exists in this project.',
    envDoctor: runEnvDoctor(workspaceDir),
  };
}
