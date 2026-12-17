// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileUri } from './platform.mjs';

const EXAMPLE_CANDIDATES = ['.env.example', '.env.sample', '.env.template'];
const ENV_CANDIDATES = ['.env', '.env.local', '.env.development.local'];

function parseKeyAndValuePresence(trimmed) {
  const withoutExport = trimmed.startsWith('export ')
    ? trimmed.slice(7).trim()
    : trimmed;
  const eqIndex = withoutExport.indexOf('=');
  if (eqIndex <= 0) return null;

  const key = withoutExport.slice(0, eqIndex).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return null;

  let rawVal = withoutExport.slice(eqIndex + 1).trim();
  let inlineComment = '';

  if (
    (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) ||
    (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2)
  ) {
    rawVal = rawVal.slice(1, -1).trim();
  } else {
    const hashIdx = rawVal.indexOf(' #');
    if (hashIdx >= 0) {
      inlineComment = rawVal.slice(hashIdx + 2).trim();
      rawVal = rawVal.slice(0, hashIdx).trim();
    } else if (rawVal.startsWith('#')) {
      inlineComment = rawVal.slice(1).trim();
      rawVal = '';
    }
  }

  return {
    key,
    hasValue: rawVal.length > 0,
    inlineComment,
  };
}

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
    const parsed = parseKeyAndValuePresence(trimmed);
    if (!parsed) continue;
    entries.set(parsed.key, Boolean(entries.get(parsed.key) || parsed.hasValue));
  }

  return entries;
}

/**
 * Parses `.env.example` / template metadata WITHOUT storing any values:
 * tracks whether each template key provides a non-empty default (`PORT=8080`) vs
 * an intentionally blank optional placeholder (`GCS_BUCKET=`), and whether comments
 * explicitly mark the variable as required or optional.
 */
export function parseEnvTemplateMetadata(content) {
  const metaMap = new Map();
  const lines = String(content || '').split(/\r?\n/);
  let pendingComment = '';

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      pendingComment = '';
      continue;
    }
    if (trimmed.startsWith('#')) {
      const commentBody = trimmed.replace(/^#+\s*/, '');
      pendingComment = pendingComment ? `${pendingComment} ${commentBody}` : commentBody;
      continue;
    }

    const parsed = parseKeyAndValuePresence(trimmed);
    if (!parsed) {
      pendingComment = '';
      continue;
    }

    const combinedComment = `${pendingComment} ${parsed.inlineComment}`.trim();
    const markedOptional = /\boptional\b/i.test(combinedComment);
    const markedRequired =
      !markedOptional && /\b(?:required|mandatory|must\s+be\s+set)\b/i.test(combinedComment);

    const prev = metaMap.get(parsed.key);
    metaMap.set(parsed.key, {
      hasTemplateDefault: Boolean(prev?.hasTemplateDefault || parsed.hasValue),
      markedRequired: Boolean(prev?.markedRequired || markedRequired),
      markedOptional: Boolean(prev?.markedOptional || markedOptional),
    });
    pendingComment = '';
  }

  return metaMap;
}

/**
 * Compares `.env.example` variable names against `.env` / `.env.local`.
 * Strictly returns variable NAMES ONLY — zero secret values ever leave this module.
 * Keys left blank (`KEY=`) in BOTH `.env.example` and `.env` (unless marked `# required`)
 * are recognized as valid optional blank keys rather than false-positive errors.
 */
export function runEnvDoctor(workspaceDir) {
  let exampleFile = null;
  let exampleMeta = new Map();

  for (const candidate of EXAMPLE_CANDIDATES) {
    const full = path.join(workspaceDir, candidate);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      exampleFile = candidate;
      exampleMeta = parseEnvTemplateMetadata(fs.readFileSync(full, 'utf8'));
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
  const optionalEmptyKeys = [];
  let setCount = 0;

  for (const [key, meta] of exampleMeta.entries()) {
    if (!combinedEnv.has(key)) {
      missingKeys.push(key);
    } else if (combinedEnv.get(key)) {
      setCount += 1;
    } else {
      const requiresNonEmpty =
        (meta.hasTemplateDefault && !meta.markedOptional) || meta.markedRequired;
      if (requiresNonEmpty) {
        emptyKeys.push(key);
      } else {
        optionalEmptyKeys.push(key);
      }
    }
  }

  const extraKeys = [];
  for (const key of combinedEnv.keys()) {
    if (exampleFile && !exampleMeta.has(key)) {
      extraKeys.push(key);
    }
  }

  const requiredCount = exampleMeta.size;
  const configuredCount = setCount + optionalEmptyKeys.length;
  const healthy = Boolean(
    exampleFile ? missingKeys.length === 0 && emptyKeys.length === 0 : true,
  );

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
    setCount,
    missingKeys,
    emptyKeys,
    optionalEmptyKeys,
    extraKeys,
    healthy,
  };
}

/**
 * Safely creates `<workspace>/.env` from `.env.example` when missing, OR appends only
 * newly-added missing key lines from `.env.example` into an existing `.env` without reading,
 * modifying, logging, or exposing any existing `.env` secret values.
 */
export function initEnvFromExample(workspaceDir) {
  let sourceExample = null;
  let exampleName = null;
  for (const candidate of EXAMPLE_CANDIDATES) {
    const full = path.join(workspaceDir, candidate);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      sourceExample = full;
      exampleName = candidate;
      break;
    }
  }

  if (!sourceExample) {
    return {
      ok: false,
      created: false,
      syncedCount: 0,
      envFileUri: null,
      error: 'No .env.example file found in this project.',
      envDoctor: runEnvDoctor(workspaceDir),
    };
  }

  const targetEnv = path.join(workspaceDir, '.env');
  if (!fs.existsSync(targetEnv)) {
    fs.copyFileSync(sourceExample, targetEnv);
    try {
      fs.chmodSync(targetEnv, 0o600);
    } catch {
      // ignore on platforms without POSIX chmod
    }
    const report = runEnvDoctor(workspaceDir);
    return {
      ok: true,
      created: true,
      syncedCount: report.requiredCount,
      envFileUri: pathToFileUri(targetEnv),
      message: `Created .env from ${exampleName} (mode 0600).`,
      envDoctor: report,
    };
  }

  const before = runEnvDoctor(workspaceDir);
  if (before.missingKeys.length === 0) {
    return {
      ok: true,
      created: false,
      syncedCount: 0,
      envFileUri: pathToFileUri(targetEnv),
      message: 'All template keys are already present in .env.',
      envDoctor: before,
    };
  }

  // Extract ONLY missing key lines from the public `.env.example` template (never reading `.env` secrets)
  const missingSet = new Set(before.missingKeys);
  const templateLines = fs.readFileSync(sourceExample, 'utf8').split(/\r?\n/);
  const linesToAppend = [];
  const appendedKeys = new Set();

  for (const rawLine of templateLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parsed = parseKeyAndValuePresence(trimmed);
    if (parsed && missingSet.has(parsed.key) && !appendedKeys.has(parsed.key)) {
      appendedKeys.add(parsed.key);
      linesToAppend.push(rawLine);
    }
  }

  if (linesToAppend.length > 0) {
    const appendBlock = `\n# Synced missing keys from ${exampleName}\n${linesToAppend.join('\n')}\n`;
    fs.appendFileSync(targetEnv, appendBlock, 'utf8');
  }

  const after = runEnvDoctor(workspaceDir);
  return {
    ok: true,
    created: false,
    syncedCount: appendedKeys.size,
    envFileUri: pathToFileUri(targetEnv),
    message: `Added ${appendedKeys.size} missing key(s) from ${exampleName} to .env.`,
    envDoctor: after,
  };
}
