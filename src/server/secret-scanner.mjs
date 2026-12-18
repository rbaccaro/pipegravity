// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildChildEnv } from './platform.mjs';

const ALLOWED_ENV_TEMPLATES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.defaults',
]);

const BLOCKED_EXTENSIONS = [
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.tok',
  '.tfstate',
  '.keystore',
  '.jks',
];

const BLOCKED_BASENAME_PATTERNS = [
  { rule: 'dotenv-file', test: (base) => (base === '.env' || base.startsWith('.env.')) && !ALLOWED_ENV_TEMPLATES.has(base), reason: 'Environment file may contain live secrets (only .env.example / .env.sample / .env.template are allowed).' },
  { rule: 'service-account-json', test: (base) => /^service[-_]?account.*\.json$/i.test(base), reason: 'Service account credential JSON file must never be committed.' },
  { rule: 'ssh-private-key', test: (base) => /^(id_rsa|id_dsa|id_ecdsa|id_ed25519)$/.test(base), reason: 'SSH private key file detected.' },
  { rule: 'terraform-state-backup', test: (base) => base.endsWith('.tfstate.backup'), reason: 'Terraform state backup may contain cloud secrets.' },
];

const TOKEN_PATTERNS = [
  { rule: 'anthropic-api-key', regex: /\bsk-ant-[A-Za-z0-9_-]{10,}/, reason: 'Anthropic API key prefix (sk-ant-) detected.' },
  { rule: 'openai-api-key', regex: /\bsk-(?:proj|live|svcacct)-[A-Za-z0-9_-]{12,}/, reason: 'Live API key prefix (sk-proj- / sk-live- / sk-svcacct-) detected.' },
  { rule: 'stripe-live-key', regex: /\b(?:rk_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{20,})/, reason: 'Stripe live key or webhook secret detected.' },
  { rule: 'aws-access-key', regex: /\bAKIA[0-9A-Z]{16}\b/, reason: 'AWS Access Key ID (AKIA...) detected.' },
  { rule: 'google-api-key', regex: /\bAIzaSy[A-Za-z0-9_-]{25,}/, reason: 'Google Cloud / Firebase API key prefix (AIzaSy) detected.' },
  { rule: 'github-pat', regex: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,})/, reason: 'GitHub Personal Access / OAuth token detected.' },
  { rule: 'gitlab-pat', regex: /\bglpat-[A-Za-z0-9_-]{16,}/, reason: 'GitLab Personal Access Token (glpat-) detected.' },
  { rule: 'slack-token', regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}/, reason: 'Slack API token (xox*-) detected.' },
  { rule: 'huggingface-token', regex: /\bhf_[A-Za-z0-9]{20,}/, reason: 'HuggingFace access token (hf_) detected.' },
  { rule: 'google-oauth-token', regex: /\bya29\.[A-Za-z0-9._-]{20,}/, reason: 'Google OAuth2 access token prefix (ya29.) detected.' },
  { rule: 'db-url-with-password', regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s"']+:((?!(?:password|pass|changeme|example|secret|postgres|root|admin|test|local|your[-_]?password)[@/\s])[^@\s"'<>]{6,})@[^\s"'<>]+/i, reason: 'Database connection URL with embedded password detected.' },
  { rule: 'private-key-header', regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/, reason: 'PEM PRIVATE KEY block detected.' },
];

const MAX_SCAN_BYTES = 2 * 1024 * 1024;

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.astro',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
]);

function listCandidateFilesFromGit(workspaceDir) {
  try {
    const res = spawnSync('git', ['status', '--porcelain', '-z', '-uall'], {
      cwd: workspaceDir,
      env: buildChildEnv(),
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    });
    if (res.status !== 0 || typeof res.stdout !== 'string') return null;

    const entries = res.stdout.split('\0').filter(Boolean);
    const files = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry.length < 4) continue;
      const status = entry.slice(0, 2);
      const relPath = entry.slice(3);
      // Skip deleted files
      if (status.includes('D')) continue;
      // In -z mode, renames/copies have the original path in the next NUL token
      if (status.includes('R') || status.includes('C')) {
        i += 1;
      }
      files.push(relPath);
    }
    return files;
  } catch {
    return null;
  }
}

function walkWorkspaceFallback(rootDir) {
  const results = [];
  function visit(currentDir) {
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (IGNORED_DIRS.has(ent.name)) continue;
      const abs = path.join(currentDir, ent.name);
      if (ent.isDirectory()) {
        visit(abs);
      } else if (ent.isFile()) {
        results.push(path.relative(rootDir, abs));
      }
    }
  }
  visit(rootDir);
  return results;
}

function isProbablyBinary(buf) {
  const checkLen = Math.min(buf.length, 4096);
  for (let i = 0; i < checkLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Scans modified and untracked files in `workspaceDir` for sensitive filenames and live secret prefixes.
 * Never returns or logs raw secret values — only `{ file, line, rule, reason }`.
 */
export function scanWorkspaceSecrets(workspaceDir, explicitRelativeFiles = null) {
  const relFiles =
    explicitRelativeFiles ??
    listCandidateFilesFromGit(workspaceDir) ??
    walkWorkspaceFallback(workspaceDir);

  const violations = [];

  for (const rawRel of relFiles) {
    const normalizedRel = rawRel.split(path.sep).join('/');
    const base = path.basename(normalizedRel);
    const lowerBase = base.toLowerCase();

    let blockedByName = false;
    for (const check of BLOCKED_BASENAME_PATTERNS) {
      if (check.test(lowerBase)) {
        violations.push({
          file: normalizedRel,
          line: null,
          rule: check.rule,
          reason: check.reason,
        });
        blockedByName = true;
        break;
      }
    }
    if (blockedByName) continue;

    const matchedExt = BLOCKED_EXTENSIONS.find((ext) => lowerBase.endsWith(ext));
    if (matchedExt) {
      violations.push({
        file: normalizedRel,
        line: null,
        rule: `sensitive-extension-${matchedExt.slice(1)}`,
        reason: `Sensitive key/state file (*${matchedExt}) must not be committed.`,
      });
      continue;
    }

    const absPath = path.join(workspaceDir, rawRel);
    let stat;
    try {
      stat = fs.statSync(absPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_SCAN_BYTES) continue;

    let buf;
    try {
      buf = fs.readFileSync(absPath);
    } catch {
      continue;
    }
    if (isProbablyBinary(buf)) continue;

    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      if (!line || line.length > 10000) continue;
      // Allow explicit safe documentation/test annotations when marked
      if (line.includes('pipegravity-ignore-secret')) continue;

      for (const pattern of TOKEN_PATTERNS) {
        if (pattern.regex.test(line)) {
          violations.push({
            file: normalizedRel,
            line: idx + 1,
            rule: pattern.rule,
            reason: pattern.reason,
          });
          break;
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    scannedCount: relFiles.length,
    violations,
  };
}
