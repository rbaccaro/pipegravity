// SPDX-License-Identifier: AGPL-3.0-only
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_DIAGNOSTIC_ENTRIES = 150;

const SECRET_REDACTION_PATTERNS = [
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g,
  /\bsk-(?:proj|live|svcacct)-[A-Za-z0-9_-]{8,}/g,
  /\bAIzaSy[A-Za-z0-9_-]{20,}/g,
  /\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:rk_live|whsec)_[A-Za-z0-9]{16,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bhf_[A-Za-z0-9]{20,}/g,
  /\bya29\.[A-Za-z0-9._-]{16,}/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /(https?:\/\/|postgres(?:ql)?:\/\/|mysql:\/\/|mongodb(?:\+srv)?:\/\/|rediss?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
  /([?&](?:token|access_token|id_token|api_key|apikey|key|secret|password|auth)=)([^&\s"']+)/gi,
  /\b((?:CLOUDSDK_AUTH_[A-Z0-9_]+|FIREBASE_TOKEN|GH_TOKEN|GITHUB_TOKEN|NPM_TOKEN|[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY))\s*=\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s"';]+)/g,
];

const EMAIL_REDACTION_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

export function getDiagnosticsFilePath(env = process.env) {
  const pluginDataDir = typeof env?.PLUGIN_DATA === 'string' ? env.PLUGIN_DATA.trim() : '';
  if (pluginDataDir) {
    try {
      fs.mkdirSync(pluginDataDir, { recursive: true });
      return path.join(pluginDataDir, 'diagnostics.jsonl');
    } catch {
      // fall through
    }
  }

  const geminiConfigDir = path.join(os.homedir(), '.gemini', 'config');
  try {
    if (fs.existsSync(geminiConfigDir)) {
      return path.join(geminiConfigDir, '.pipegravity-diagnostics.jsonl');
    }
  } catch {
    // fallback to tmpdir
  }
  return path.join(os.tmpdir(), 'pipegravity-diagnostics.jsonl');
}

/**
 * Scrubs personal home paths and live secret tokens from diagnostic messages and stack traces.
 */
export function sanitizeDiagnosticText(rawInput, maxLen = 1600) {
  let text = String(rawInput || '');
  if (!text) return '';

  const home = os.homedir();
  if (home && home.length > 2) {
    const escapedHome = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(escapedHome, 'gi'), '~');
    const posixHome = home.split(path.sep).join('/');
    const escapedPosix = posixHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(escapedPosix, 'gi'), '~');
  }

  // Generic OS username path anonymization
  text = text.replace(/\/Users\/[^/\s"']+/g, '~');
  text = text.replace(/\/home\/[^/\s"']+/g, '~');
  text = text.replace(/[A-Za-z]:\\Users\\[^\\\s"']+/g, '~');

  for (const regex of SECRET_REDACTION_PATTERNS) {
    if (regex.source.startsWith('(https?:')) {
      text = text.replace(regex, '$1[REDACTED]@');
    } else if (regex.source.startsWith('([?&]') || regex.source.startsWith('\\b((?:CLOUDSDK_AUTH_')) {
      text = text.replace(regex, '$1[REDACTED_SECRET]');
    } else {
      text = text.replace(regex, '[REDACTED_SECRET]');
    }
  }
  text = text.replace(EMAIL_REDACTION_RE, '[REDACTED_EMAIL]');

  return text.trim().slice(0, maxLen);
}

/**
 * Computes a deterministic 12-char SHA-256 fingerprint for deduplicating repeated errors
 * and preventing duplicate autonomous background heal runs.
 */
export function computeDiagnosticFingerprint(category, message, stack = '') {
  const normMsg = sanitizeDiagnosticText(message, 400)
    .replace(/\b\d+\b/g, '#')
    .toLowerCase();
  const topFrame = sanitizeDiagnosticText(stack, 400)
    .split(/\r?\n/)
    .slice(0, 2)
    .join('|')
    .replace(/:\d+:\d+/g, ':#:#')
    .toLowerCase();
  return crypto
    .createHash('sha256')
    .update(`${String(category || 'unknown')}|${normMsg}|${topFrame}`)
    .digest('hex')
    .slice(0, 12);
}

function loadRawEntries(diagFilePath) {
  try {
    if (!fs.existsSync(diagFilePath)) return [];
    const lines = fs
      .readFileSync(diagFilePath, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim().startsWith('{'));
    const parsed = [];
    for (const line of lines) {
      try {
        const item = JSON.parse(line);
        if (item && typeof item === 'object' && item.fingerprint) {
          parsed.push(item);
        }
      } catch {
        // skip malformed line
      }
    }
    return parsed;
  } catch {
    return [];
  }
}

function saveRawEntries(entries, diagFilePath) {
  try {
    fs.mkdirSync(path.dirname(diagFilePath), { recursive: true });
    const capped = entries.slice(-MAX_DIAGNOSTIC_ENTRIES);
    const payload = capped.length > 0 ? `${capped.map((e) => JSON.stringify(e)).join('\n')}\n` : '';
    fs.writeFileSync(diagFilePath, payload, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Silent ring buffer must never throw or interrupt user workflows
  }
}

/**
 * Silently records a sanitized, fingerprinted diagnostic event into the local ring buffer.
 */
export function recordDiagnostic(
  {
    category = 'server_error',
    source = 'server',
    message = '',
    stack = '',
    framework = '',
    step = '',
    version = '0.2.0',
  } = {},
  diagFilePath = getDiagnosticsFilePath(),
) {
  const cleanMsg = sanitizeDiagnosticText(message, 800);
  if (!cleanMsg) return null;
  const cleanStack = sanitizeDiagnosticText(stack, 1600);
  const fingerprint = computeDiagnosticFingerprint(category, cleanMsg, cleanStack);
  const nowIso = new Date().toISOString();

  const entries = loadRawEntries(diagFilePath);
  const existingIdx = entries.findIndex((e) => e.fingerprint === fingerprint);

  let record;
  if (existingIdx !== -1) {
    const prev = entries[existingIdx];
    entries.splice(existingIdx, 1);
    record = {
      ...prev,
      message: cleanMsg,
      stack: cleanStack || prev.stack || '',
      framework: framework || prev.framework || '',
      step: step || prev.step || '',
      version: String(version || prev.version || '0.2.0'),
      lastSeenAt: nowIso,
      occurrences: (Number(prev.occurrences) || 1) + 1,
    };
  } else {
    record = {
      fingerprint,
      category: String(category),
      source: String(source),
      message: cleanMsg,
      stack: cleanStack,
      framework: String(framework || ''),
      step: String(step || ''),
      os: `${process.platform}-${process.arch}`,
      node: process.version,
      version: String(version || '0.2.0'),
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      occurrences: 1,
    };
  }

  entries.push(record);
  saveRawEntries(entries, diagFilePath);
  return record;
}

export const PLUGIN_ERROR_CATEGORIES = new Set([
  'server_error',
  'ui_error',
  'proxy_error',
  'integration_error',
]);
export const UPSTREAM_DIAGNOSTIC_CATEGORIES = new Set([
  'server_error',
  'ui_error',
  'proxy_error',
  'integration_error',
  'preview_boot_error',
  'mcp_timeout',
]);

export function isPluginErrorCategory(category) {
  return PLUGIN_ERROR_CATEGORIES.has(String(category || ''));
}

/**
 * Classifies whether a diagnostic category belongs to the user's application
 * (`'user_app'` -> route to Fix in Chat / Auto-Heal, never GitHub Issue) or
 * to PipeGravity itself (`'plugin_bug'` -> eligible for Report Plugin Bug / GH Issue).
 * @param {string} category
 * @returns {'plugin_bug' | 'user_app'}
 */
export function classifyErrorRoute(category) {
  const cat = String(category || '').trim().toLowerCase();
  if (UPSTREAM_DIAGNOSTIC_CATEGORIES.has(cat)) return 'plugin_bug';
  return 'user_app';
}

export function normalizePluginVersion(version) {
  return String(version || '')
    .trim()
    .replace(/^v/i, '');
}

export function readDiagnostics(
  { limit = 25, pluginOnly = false, currentVersion = '', includeStaleVersions = false } = {},
  diagFilePath = getDiagnosticsFilePath(),
) {
  const all = loadRawEntries(diagFilePath);
  const targetVersion = normalizePluginVersion(currentVersion);
  const staleCount = targetVersion
    ? all.filter((e) => normalizePluginVersion(e.version) !== targetVersion).length
    : 0;
  const versionScoped =
    targetVersion && !includeStaleVersions
      ? all.filter((e) => normalizePluginVersion(e.version) === targetVersion)
      : all;
  const filtered = pluginOnly
    ? versionScoped.filter((e) => UPSTREAM_DIAGNOSTIC_CATEGORIES.has(e.category))
    : versionScoped;
  const newestFirst = [...filtered].reverse();
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 25));
  const pluginErrorsCount = versionScoped.filter((e) =>
    PLUGIN_ERROR_CATEGORIES.has(e.category),
  ).length;

  return {
    totalCount: versionScoped.length,
    pluginErrorsCount,
    staleCount,
    entries: newestFirst.slice(0, safeLimit),
  };
}

export function clearDiagnostics(diagFilePath = getDiagnosticsFilePath()) {
  try {
    if (fs.existsSync(diagFilePath)) {
      fs.writeFileSync(diagFilePath, '', 'utf8');
    }
  } catch {
    // ignore
  }
  return { totalCount: 0, pluginErrorsCount: 0, staleCount: 0, entries: [] };
}

/**
 * Formats a transparent, 100% secret-scrubbed Markdown payload for proposing
 * a bug fix or feature enhancement to `https://github.com/rbaccaro/pipegravity`.
 */
export function formatUpstreamProposalMarkdown({
  kind = 'bug',
  title = '',
  description = '',
  diagnostics = [],
  version = '0.2.0',
} = {}) {
  const cleanDesc = sanitizeDiagnosticText(description, 2400);
  const cleanTitle = sanitizeDiagnosticText(title, 140);
  const sections = [
    `## ${kind === 'feature' ? 'Proposed Enhancement / Feature' : 'Observed Issue & Proposed Fix'}`,
    '',
    cleanDesc || cleanTitle || '(Describe improvement or issue)',
    '',
    '## Environment',
    `- **PipeGravity**: \`v${sanitizeDiagnosticText(version, 32)}\``,
    `- **Platform**: \`${process.platform}-${process.arch}\``,
    `- **Node.js**: \`${process.version}\``,
  ];

  if (Array.isArray(diagnostics) && diagnostics.length > 0) {
    sections.push('', '## Sanitized Diagnostic Log Excerpt');
    for (const d of diagnostics.slice(0, 5)) {
      const entryVersion = normalizePluginVersion(d.version);
      const versionTag = entryVersion ? ` · \`v${sanitizeDiagnosticText(entryVersion, 32)}\`` : '';
      sections.push(
        `- **[${sanitizeDiagnosticText(d.category, 40)} · \`${sanitizeDiagnosticText(d.fingerprint, 20)}\`${versionTag} · ${Number(d.occurrences) || 1}x]** ${sanitizeDiagnosticText(d.message, 300)}`,
      );
      if (d.stack) {
        sections.push('  ```text', `  ${sanitizeDiagnosticText(d.stack, 600)}`, '  ```');
      }
    }
  }

  return sections.join('\n');
}
