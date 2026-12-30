// SPDX-License-Identifier: Apache-2.0
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { checkGhStatus, resolveGhBin, runProcessAsync } from './git-ops.mjs';
import { buildChildEnv } from './platform.mjs';
import {
  formatUpstreamProposalMarkdown,
  isPluginErrorCategory,
  readDiagnostics,
  sanitizeDiagnosticText,
} from './diagnostics.mjs';

export const UPSTREAM_REPO_SLUG = 'rbaccaro/pipegravity';
export const UPSTREAM_REPO_URL = `https://github.com/${UPSTREAM_REPO_SLUG}`;

/**
 * Scrubs workspace-specific project names and custom hostnames from user proposal text
 * so upstream issues and PRs stay clean, anonymous, and reusable across the community.
 */
export function anonymizeProjectSpecifics(rawText, projectName = '') {
  let cleaned = sanitizeDiagnosticText(rawText, 2400);
  const proj = String(projectName || '').trim();
  if (proj && proj.length >= 4 && proj.toLowerCase() !== 'pipegravity') {
    const escaped = proj.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cleaned = cleaned.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), '<project>');
  }
  return cleaned;
}

export function buildAgnosticProposalPreview({
  kind = 'feature',
  title = '',
  description = '',
  projectName = '',
  includeDiagnostics = true,
  version = '',
  diagFilePath = '',
} = {}) {
  const diagReport = includeDiagnostics
    ? readDiagnostics(
        { limit: 5, pluginOnly: true, currentVersion: version },
        diagFilePath || undefined,
      )
    : { entries: [] };
  const primaryFingerprint =
    diagReport.entries.find((e) => isPluginErrorCategory(e.category))?.fingerprint ||
    diagReport.entries[0]?.fingerprint ||
    '';

  const cleanTitle =
    anonymizeProjectSpecifics(title, projectName).slice(0, 120) ||
    (kind === 'bug'
      ? '[Fix]: Improve cross-stack handling in PipeGravity'
      : '[Feature]: Expand agnostic ecosystem support in PipeGravity');

  const cleanDesc = anonymizeProjectSpecifics(description || title, projectName);

  const baseMd = formatUpstreamProposalMarkdown({
    kind,
    title: cleanTitle,
    description: cleanDesc,
    diagnostics: diagReport.entries,
    version: version || '0.3.13',
  });

  const guardrailSection = [
    '',
    '## Agnostic & Additive Design Guardrails',
    '- **Agnostic & Reusable:** Generalizes across projects and stacks (zero hardcoded user paths, ports, org IDs, or repo-specific assumptions).',
    '- **Additive & Non-Restrictive:** Amplifies PipeGravity capabilities while keeping all existing workflows and manual `Settings (⚙)` / `.pipegravity.json` overrides intact.',
    '- **Lightweight Core:** Preserves zero external npm runtime dependencies (`node:*` built-ins only) and `Apache-2.0` licensing.',
  ].join('\n');

  return {
    title: cleanTitle,
    body: `${baseMd}\n${guardrailSection}`,
    primaryFingerprint,
  };
}

/**
 * Parses `gh issue list --json number,url,title` output to find an existing open issue
 * matching a diagnostic fingerprint.
 * @param {string} rawStdout
 * @returns {{ number: number, url: string, title: string } | null}
 */
export function parseExistingIssueSearchJson(rawStdout) {
  const text = String(rawStdout || '').trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const first = parsed[0];
    if (first && typeof first.url === 'string' && first.url.startsWith('https://')) {
      return {
        number: Number(first.number) || 0,
        url: first.url,
        title: String(first.title || ''),
      };
    }
  } catch {
    // ignore malformed output
  }
  return null;
}

async function findExistingUpstreamIssueByFingerprint(fingerprint) {
  const cleanFp = String(fingerprint || '').trim();
  if (!cleanFp || !/^[a-f0-9]{8,20}$/i.test(cleanFp)) return null;
  const searchRes = await runProcessAsync(
    resolveGhBin(),
    [
      'issue',
      'list',
      '--repo',
      UPSTREAM_REPO_SLUG,
      '--state',
      'open',
      '--search',
      cleanFp,
      '--json',
      'number,url,title',
      '--limit',
      '5',
    ],
    {
      env: buildChildEnv(),
      timeoutMs: 12000,
    },
  );
  if (searchRes.status !== 0) return null;
  return parseExistingIssueSearchJson(searchRes.stdout);
}

/**
 * Submits a sanitized, agnostic Issue or Feature Proposal to `rbaccaro/pipegravity`
 * via `gh issue create` when authenticated, or returns a pre-filled GitHub web URL
 * so any user can submit in 1 click even without `gh` CLI installed.
 */
export function submitUpstreamProposal({
  kind = 'feature',
  title = '',
  description = '',
  projectName = '',
  includeDiagnostics = true,
  version = '0.3.14',
  diagFilePath = '',
} = {}) {
  const preview = buildAgnosticProposalPreview({
    kind,
    title,
    description,
    projectName,
    includeDiagnostics,
    version,
    diagFilePath,
  });

  const gh = checkGhStatus(true);
  if (gh.installed && gh.authenticated) {
    const labelArgs =
      kind === 'bug'
        ? ['--label', 'bug', '--label', 'triage']
        : ['--label', 'enhancement', '--label', 'triage'];
    let res = spawnSync(
      resolveGhBin(),
      [
        'issue',
        'create',
        '--repo',
        UPSTREAM_REPO_SLUG,
        '--title',
        preview.title,
        '--body',
        preview.body,
        ...labelArgs,
      ],
      {
        env: buildChildEnv(),
        encoding: 'utf8',
        timeout: 25000,
      },
    );

    // Retry without `--label` if custom repo labels haven't been created yet
    if (res.status !== 0 && /label/i.test(String(res.stderr || ''))) {
      res = spawnSync(
        resolveGhBin(),
        [
          'issue',
          'create',
          '--repo',
          UPSTREAM_REPO_SLUG,
          '--title',
          preview.title,
          '--body',
          preview.body,
        ],
        {
          env: buildChildEnv(),
          encoding: 'utf8',
          timeout: 25000,
        },
      );
    }

    if (res.status === 0 && res.stdout.trim()) {
      const issueUrl = res.stdout.trim().split(/\r?\n/).pop() || '';
      return {
        ok: true,
        submittedVia: 'gh',
        url: issueUrl,
        title: preview.title,
        body: preview.body,
        message: 'Submitted upstream proposal to rbaccaro/pipegravity via GitHub CLI!',
      };
    }
  }

  // Fallback for users without `gh` CLI: pre-filled GitHub Issue URL (capped safely at ~6KB)
  const urlBody = preview.body.slice(0, 5500);
  const prefilledUrl = `${UPSTREAM_REPO_URL}/issues/new?title=${encodeURIComponent(
    preview.title,
  )}&body=${encodeURIComponent(urlBody)}`;

  return {
    ok: true,
    submittedVia: 'web_url',
    url: prefilledUrl,
    title: preview.title,
    body: preview.body,
    message: 'Prepared pre-filled GitHub proposal — opening in browser so you can review and submit.',
  };
}

/**
 * Non-blocking async variant of `submitUpstreamProposal` so `gh issue create` never
 * blocks the MCP stdio event loop.
 */
export async function submitUpstreamProposalAsync({
  kind = 'feature',
  title = '',
  description = '',
  projectName = '',
  includeDiagnostics = true,
  fingerprint = '',
  version = '0.3.14',
  diagFilePath = undefined,
}) {
  const preview = buildAgnosticProposalPreview({
    kind,
    title,
    description,
    projectName,
    includeDiagnostics,
    version,
    diagFilePath,
  });

  const gh = checkGhStatus(false);
  if (gh.installed && gh.authenticated) {
    // Deduplicate bug reports against existing open GitHub issues by 12-char fingerprint
    const targetFp = String(fingerprint || (kind === 'bug' ? preview.primaryFingerprint : '')).trim();
    if (kind === 'bug' && targetFp) {
      const existing = await findExistingUpstreamIssueByFingerprint(targetFp);
      if (existing && existing.number > 0) {
        const commentBody = [
          `+1 deduplicated occurrence of fingerprint \`${targetFp}\`:`,
          `- **PipeGravity**: \`v${sanitizeDiagnosticText(version, 32)}\``,
          `- **Platform**: \`${process.platform}-${process.arch}\` · **Node**: \`${process.version}\``,
        ].join('\n');
        await runProcessAsync(
          resolveGhBin(),
          ['issue', 'comment', String(existing.number), '--repo', UPSTREAM_REPO_SLUG, '--body', commentBody],
          { env: buildChildEnv(), timeoutMs: 15000 },
        );
        return {
          ok: true,
          submittedVia: 'gh',
          deduplicated: true,
          url: existing.url,
          title: existing.title || preview.title,
          body: preview.body,
          message: `Matched existing open issue #${existing.number} (fingerprint ${targetFp}) and added occurrence note.`,
        };
      }
    }

    const labelArgs =
      kind === 'bug'
        ? ['--label', 'bug', '--label', 'triage']
        : ['--label', 'enhancement', '--label', 'triage'];
    let res = await runProcessAsync(
      resolveGhBin(),
      [
        'issue',
        'create',
        '--repo',
        UPSTREAM_REPO_SLUG,
        '--title',
        preview.title,
        '--body',
        preview.body,
        ...labelArgs,
      ],
      {
        env: buildChildEnv(),
        timeoutMs: 25000,
      },
    );

    if (res.status !== 0 && /label/i.test(String(res.stderr || ''))) {
      res = await runProcessAsync(
        resolveGhBin(),
        [
          'issue',
          'create',
          '--repo',
          UPSTREAM_REPO_SLUG,
          '--title',
          preview.title,
          '--body',
          preview.body,
        ],
        {
          env: buildChildEnv(),
          timeoutMs: 25000,
        },
      );
    }

    if (res.status === 0 && res.stdout.trim()) {
      const issueUrl = res.stdout.trim().split(/\r?\n/).pop() || '';
      return {
        ok: true,
        submittedVia: 'gh',
        url: issueUrl,
        title: preview.title,
        body: preview.body,
        message: 'Submitted upstream proposal to rbaccaro/pipegravity via GitHub CLI!',
      };
    }
  }

  const urlBody = preview.body.slice(0, 5500);
  const prefilledUrl = `${UPSTREAM_REPO_URL}/issues/new?title=${encodeURIComponent(
    preview.title,
  )}&body=${encodeURIComponent(urlBody)}`;

  return {
    ok: true,
    submittedVia: 'web_url',
    url: prefilledUrl,
    title: preview.title,
    body: preview.body,
    message: 'Prepared pre-filled GitHub proposal — opening in browser so you can review and submit.',
  };
}

/**
 * Resolves the recommended local directory where an Antigravity agent can fork/clone
 * `https://github.com/rbaccaro/pipegravity` to author, verify, and submit an agnostic source PR.
 */
export function resolveUpstreamContribDir(pluginRoot, env = process.env) {
  const pluginData = typeof env?.PLUGIN_DATA === 'string' ? env.PLUGIN_DATA.trim() : '';
  if (pluginData) {
    return path.join(pluginData, 'upstream-src', 'pipegravity');
  }
  return path.join(os.homedir(), '.gemini', 'config', 'pipegravity-upstream-src');
}
