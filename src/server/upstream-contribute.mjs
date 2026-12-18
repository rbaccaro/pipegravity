// SPDX-License-Identifier: AGPL-3.0-only
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { checkGhStatus, runProcessAsync } from './git-ops.mjs';
import { buildChildEnv } from './platform.mjs';
import {
  formatUpstreamProposalMarkdown,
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
  version = '0.3.10',
  diagFilePath = '',
} = {}) {
  const diagReport = includeDiagnostics
    ? readDiagnostics({ limit: 5 }, diagFilePath || undefined)
    : { entries: [] };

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
    version,
  });

  const guardrailSection = [
    '',
    '## Agnostic & Additive Design Guardrails',
    '- **Agnostic & Reusable:** Generalizes across projects and stacks (zero hardcoded user paths, ports, org IDs, or repo-specific assumptions).',
    '- **Additive & Non-Restrictive:** Amplifies PipeGravity capabilities while keeping all existing workflows and manual `Settings (⚙)` / `.pipegravity.json` overrides intact.',
    '- **Lightweight Core:** Preserves zero external npm runtime dependencies (`node:*` built-ins only) and `AGPL-3.0-only` licensing.',
  ].join('\n');

  return {
    title: cleanTitle,
    body: `${baseMd}\n${guardrailSection}`,
  };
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
  version = '0.3.10',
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
      'gh',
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
        'gh',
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
  version = '0.3.10',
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
    const labelArgs =
      kind === 'bug'
        ? ['--label', 'bug', '--label', 'triage']
        : ['--label', 'enhancement', '--label', 'triage'];
    let res = await runProcessAsync(
      'gh',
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
        'gh',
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
