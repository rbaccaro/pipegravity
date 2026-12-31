// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';

const VALID_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const VALID_GCP_PROJECT_RE = /^[a-z][a-z0-9-]{4,62}[a-z0-9]$/;
const VALID_REGION_RE = /^[a-z]+-[a-z]+\d+$/;
const VALID_ID_RE = /^[a-z][a-z0-9-]{2,31}$/;
const VALID_EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

// Pinned 40-char commit SHA for actions/github-script@v7.0.1 (public official release)
const GITHUB_SCRIPT_SHA = '60a0d83039c74a4aee543508d2ffcb1c3799cdea';

/**
 * Safely writes a file only if it does not already exist (unless `overwrite` is true).
 * Returns whether the file was written or skipped.
 */
function writeIfMissing(rootDir, relPath, content, overwrite = false) {
  const full = path.join(rootDir, relPath);
  if (!overwrite && fs.existsSync(full)) {
    return { path: relPath, status: 'skipped' };
  }
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return { path: relPath, status: 'created' };
}

/**
 * Scaffolds an agnostic, idempotent GitHub Metadata Kit.
 * Never overwrites existing files unless `overwrite: true` is explicitly passed.
 *
 * @param {string} workspaceDir
 * @param {{ login?: string, overwrite?: boolean }} [options]
 */
export function scaffoldGithubMetadataKit(workspaceDir, { login = '', overwrite = false } = {}) {
  const ownerHandle = String(login || '').trim().replace(/^@+/, '');
  const codeownersLine = ownerHandle ? `* @${ownerHandle}\n` : '# * @your-github-username\n';

  const files = [
    {
      path: '.github/pull_request_template.md',
      content: [
        '## Summary',
        '<!-- Briefly describe what changed and why. -->',
        '',
        '## Requirement ID',
        '<!-- Link issue, spec, or requirement ID (or N/A). -->',
        '',
        '## Risk',
        '<!-- Low / Medium / High and affected areas. -->',
        '',
        '## Proof',
        '<!-- Commands run, test results, or screenshots. -->',
        '',
        '## Rollback',
        '<!-- How to revert safely (e.g. git revert <merge-sha>). -->',
        '',
        '## Documents changed',
        '<!-- Docs updated or None. -->',
        '',
      ].join('\n'),
    },
    {
      path: '.github/ISSUE_TEMPLATE/bug_report.yml',
      content: [
        'name: Bug Report',
        'description: Report unexpected behavior or a regression.',
        'labels: ["type:fix", "needs-triage"]',
        'body:',
        '  - type: textarea',
        '    id: summary',
        '    attributes:',
        '      label: What happened?',
        '    validations:',
        '      required: true',
        '  - type: textarea',
        '    id: steps',
        '    attributes:',
        '      label: Steps to reproduce',
        '  - type: textarea',
        '    id: expected',
        '    attributes:',
        '      label: Expected behavior',
        '',
      ].join('\n'),
    },
    {
      path: '.github/ISSUE_TEMPLATE/feature_request.yml',
      content: [
        'name: Feature Request',
        'description: Propose an improvement or new capability.',
        'labels: ["type:feat", "needs-triage"]',
        'body:',
        '  - type: textarea',
        '    id: problem',
        '    attributes:',
        '      label: Problem or motivation',
        '    validations:',
        '      required: true',
        '  - type: textarea',
        '    id: proposal',
        '    attributes:',
        '      label: Proposed solution',
        '',
      ].join('\n'),
    },
    {
      path: '.github/labels.yml',
      content: [
        '- name: type:feat',
        '  color: 0e8a16',
        '  description: New feature',
        '- name: type:fix',
        '  color: d73a4a',
        '  description: Bug fix',
        '- name: type:docs',
        '  color: 0075ca',
        '  description: Documentation update',
        '- name: type:refactor',
        '  color: 5319e7',
        '  description: Refactoring without behavior change',
        '- name: type:test',
        '  color: bfd4f2',
        '  description: Tests and verification',
        '- name: type:ci',
        '  color: fbca04',
        '  description: CI/CD workflows',
        '- name: type:chore',
        '  color: cfd3d7',
        '  description: Maintenance',
        '- name: area:ui',
        '  color: 1d76db',
        '  description: User interface',
        '- name: area:server',
        '  color: 006b75',
        '  description: Server and API',
        '- name: area:docs',
        '  color: c5def5',
        '  description: Documentation files',
        '- name: area:ci',
        '  color: f9d0c4',
        '  description: CI and workflows',
        '- name: security',
        '  color: b60205',
        '  description: Security or auth related',
        '- name: a11y',
        '  color: 7057ff',
        '  description: Accessibility',
        '- name: i18n',
        '  color: 0052cc',
        '  description: Internationalization',
        '- name: dependencies',
        '  color: 0366d6',
        '  description: Dependency updates',
        '- name: needs-triage',
        '  color: ededed',
        '  description: Needs maintainer triage',
        '',
      ].join('\n'),
    },
    {
      path: '.github/CODEOWNERS',
      content: codeownersLine,
    },
    {
      path: '.github/workflows/pr-title.yml',
      content: [
        'name: PR Title Check',
        'on:',
        '  pull_request:',
        '    types: [opened, edited, synchronize, reopened]',
        'permissions:',
        '  pull-requests: read',
        'jobs:',
        '  conventional-title:',
        '    if: github.actor != \'dependabot[bot]\'',
        '    runs-on: ubuntu-latest',
        '    steps:',
        `      - uses: actions/github-script@${GITHUB_SCRIPT_SHA}`,
        '        env:',
        '          PR_TITLE: ${{ github.event.pull_request.title }}',
        '        with:',
        '          script: |',
        '            const title = (process.env.PR_TITLE || "").trim();',
        '            const ok = /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\\([^)]+\\))?!?: .+/.test(title);',
        '            if (!ok) {',
        '              core.setFailed(`PR title must follow Conventional Commits: "${title}"`);',
        '            }',
        '',
      ].join('\n'),
    },
    {
      path: '.github/workflows/pr-metadata.yml',
      content: [
        'name: PR Metadata',
        'on:',
        '  pull_request:',
        '    types: [opened, edited, synchronize]',
        'permissions:',
        '  pull-requests: write',
        '  contents: read',
        'jobs:',
        '  enrich:',
        '    if: github.actor != \'dependabot[bot]\'',
        '    runs-on: ubuntu-latest',
        '    steps:',
        `      - uses: actions/github-script@${GITHUB_SCRIPT_SHA}`,
        '        env:',
        '          PR_NUMBER: ${{ github.event.pull_request.number }}',
        '          PR_TITLE: ${{ github.event.pull_request.title }}',
        '          PR_AUTHOR: ${{ github.event.pull_request.user.login }}',
        '        with:',
        '          script: |',
        '            const issue_number = Number(process.env.PR_NUMBER);',
        '            const title = (process.env.PR_TITLE || "").trim();',
        '            const author = (process.env.PR_AUTHOR || "").trim();',
        '            if (author && !author.endsWith("[bot]")) {',
        '              await github.rest.issues.addAssignees({',
        '                owner: context.repo.owner,',
        '                repo: context.repo.repo,',
        '                issue_number,',
        '                assignees: [author],',
        '              }).catch(() => {});',
        '            }',
        '            const m = title.match(/^(feat|fix|docs|refactor|test|ci|chore)/);',
        '            if (m) {',
        '              await github.rest.issues.addLabels({',
        '                owner: context.repo.owner,',
        '                repo: context.repo.repo,',
        '                issue_number,',
        '                labels: [`type:${m[1]}`],',
        '              }).catch(() => {});',
        '            }',
        '',
      ].join('\n'),
    },
  ];

  const results = files.map((f) => writeIfMissing(workspaceDir, f.path, f.content, overwrite));
  return {
    ok: true,
    created: results.filter((r) => r.status === 'created').map((r) => r.path),
    skipped: results.filter((r) => r.status === 'skipped').map((r) => r.path),
    files: results,
  };
}

/**
 * Scaffolds `.agents/skills/verify-ready/SKILL.md` tailored to the detected workspace stack.
 * Never overwrites an existing file unless `overwrite: true` is explicitly passed.
 *
 * @param {string} workspaceDir
 * @param {{ stack?: any, overwrite?: boolean }} [options]
 */
export function scaffoldVerifyReadySkill(workspaceDir, { stack = {}, overwrite = false } = {}) {
  const gates = stack.gates || {};
  const fastCmd = gates.fastCheck || 'npm run lint';
  const fullCmd = gates.fullVerify || 'npm test';
  const fw = stack.framework || 'web app';

  const content = [
    '---',
    'name: verify-ready',
    `description: Verify ${fw} changes cleanly before opening a PR or deploying via CI.`,
    '---',
    '',
    '# Verify-Ready Checklist',
    '',
    'Follow these steps before pushing or opening a Pull Request:',
    '',
    `1. **Fast check:** Run \`${fastCmd}\` to catch lint, strict TypeScript, formatting, and i18n issues early.`,
    `2. **Full verification:** Run \`${fullCmd}\` when changes affect shared code, APIs, or release paths.`,
    '3. **Accessibility & i18n:** Verify semantic HTML, keyboard navigation, focus states, and localized strings when changing UI.',
    '4. **Test sync:** Update matching unit/E2E tests whenever UI copy, labels, or dialogs change.',
    '5. **Secret hygiene:** Never commit `.env*` files, private keys, or live API tokens.',
    '6. **Approval boundary:** **STOP and ask for explicit owner approval** before loosening or modifying security approvals, hash-pinned baselines, RLS policies, coverage thresholds, or lint/TS rules.',
    '',
  ].join('\n');

  const res = writeIfMissing(
    workspaceDir,
    '.agents/skills/verify-ready/SKILL.md',
    content,
    overwrite,
  );
  return {
    ok: true,
    path: res.path,
    status: res.status,
    created: res.status === 'created' ? [res.path] : [],
    skipped: res.status === 'skipped' ? [res.path] : [],
  };
}

/**
 * Generates an idempotent, least-privilege, keyless Google Cloud Workload Identity Federation
 * (WIF) bootstrap plan restricted strictly to `attribute.repository == "<owner>/<repo>"`.
 * Never creates JSON keys, never grants `roles/owner` or `roles/editor`, and writes
 * non-secret config to GitHub Actions **Variables** only.
 */
export function buildWifBootstrapPlan({
  repoSlug = '',
  gcpProjectId = '',
  gcpRegion = '',
  gcpAccount = '',
  poolId = 'github-actions-pool',
  providerId = 'github-oidc',
  serviceAccountName = 'pipegravity-deploy',
} = {}) {
  const slug = String(repoSlug || '').trim();
  const projectId = String(gcpProjectId || '').trim();
  const region = String(gcpRegion || '').trim();
  const account = String(gcpAccount || '').trim();
  const safePool = String(poolId || 'github-actions-pool').trim().toLowerCase();
  const safeProvider = String(providerId || 'github-oidc').trim().toLowerCase();
  const safeSaName = String(serviceAccountName || 'pipegravity-deploy').trim().toLowerCase();

  if (!VALID_SLUG_RE.test(slug)) {
    return { ok: false, error: 'Repository slug must be in `<owner>/<repo>` format.' };
  }
  if (!VALID_GCP_PROJECT_RE.test(projectId)) {
    return { ok: false, error: 'Provide a valid Google Cloud Project ID.' };
  }
  if (region && !VALID_REGION_RE.test(region)) {
    return { ok: false, error: 'Provide a valid Google Cloud region (e.g. us-west1).' };
  }
  if (account && !VALID_EMAIL_RE.test(account)) {
    return { ok: false, error: 'Provide a valid Google Cloud account email.' };
  }
  if (!VALID_ID_RE.test(safePool) || !VALID_ID_RE.test(safeProvider) || !VALID_ID_RE.test(safeSaName)) {
    return { ok: false, error: 'Pool, provider, and service account IDs must be lowercase alphanumeric/hyphens.' };
  }

  const saEmail = `${safeSaName}@${projectId}.iam.gserviceaccount.com`;
  const accountFlag = account ? ` --account=${account}` : '';
  const condition = `attribute.repository=='${slug}'`;
  const principalSet = `principalSet://iam.googleapis.com/projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/${safePool}/attribute.repository/${slug}`;
  const wifProviderPath = `projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/${safePool}/providers/${safeProvider}`;

  const commands = [
    // 1. Pool (reuse if exists)
    `gcloud iam workload-identity-pools create ${safePool} --project=${projectId} --location=global --display-name="GitHub Actions Pool"${accountFlag}`,
    // 2. OIDC Provider strictly scoped to <owner>/<repo>
    `gcloud iam workload-identity-pools providers create-oidc ${safeProvider} --project=${projectId} --location=global --workload-identity-pool=${safePool} --issuer-uri="https://token.actions.githubusercontent.com" --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository" --attribute-condition="${condition}"${accountFlag}`,
    // 3. Dedicated least-privilege deploy Service Account (zero JSON keys)
    `gcloud iam service-accounts create ${safeSaName} --project=${projectId} --display-name="CI Deploy (${slug})"${accountFlag}`,
    // 4. Least-privilege IAM roles (never roles/owner or roles/editor)
    `gcloud projects add-iam-policy-binding ${projectId} --member="serviceAccount:${saEmail}" --role="roles/run.developer"${accountFlag}`,
    `gcloud projects add-iam-policy-binding ${projectId} --member="serviceAccount:${saEmail}" --role="roles/artifactregistry.writer"${accountFlag}`,
    // 5. Bind workloadIdentityUser strictly to this repository
    `gcloud iam service-accounts add-iam-policy-binding ${saEmail} --project=${projectId} --role="roles/iam.workloadIdentityUser" --member="${principalSet}"${accountFlag}`,
    // 6. Write non-secret config as GitHub Actions Variables ONLY (never secrets!)
    `gh variable set GCP_WIF_PROVIDER --repo ${slug} --body "${wifProviderPath}"`,
    `gh variable set GCP_DEPLOY_SA --repo ${slug} --body "${saEmail}"`,
    `gh variable set GCP_PROJECT_ID --repo ${slug} --body "${projectId}"`,
    ...(region ? [`gh variable set GCP_REGION --repo ${slug} --body "${region}"`] : []),
  ];

  return {
    ok: true,
    repoSlug: slug,
    projectId,
    region,
    serviceAccountEmail: saEmail,
    attributeCondition: condition,
    principalSet,
    variablesOnly: ['GCP_WIF_PROVIDER', 'GCP_DEPLOY_SA', 'GCP_PROJECT_ID', ...(region ? ['GCP_REGION'] : [])],
    commands,
    optionalSecretNamesChecklist: [
      'DATABASE_URL (optional — add manually in GitHub Settings → Secrets if your app needs a DB)',
      'SESSION_SECRET (optional — add manually in GitHub Settings → Secrets)',
    ],
  };
}

export const STRICT_CONVENTIONAL_TITLE_RE =
  /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([a-z0-9._-]+\))?!?: [a-z0-9].*/;

/**
 * Validates a PR title against strict lowercase Conventional Commits.
 * @param {string} title
 * @returns {{ ok: boolean, title: string, error?: string }}
 */
export function validateStrictConventionalTitle(title) {
  const clean = String(title || '').trim();
  if (!clean) {
    return { ok: false, title: '', error: 'PR title is required.' };
  }
  if (!STRICT_CONVENTIONAL_TITLE_RE.test(clean)) {
    return {
      ok: false,
      title: clean,
      error:
        'PR title must match lowercase Conventional Commits (e.g. `feat: add flow`, `fix(ui): align button`).',
    };
  }
  return { ok: true, title: clean };
}

/**
 * Detects whether a `git push` failure was caused by a local `pre-push` hook.
 * @param {string} output
 * @returns {{ blocked: boolean, message: string }}
 */
export function detectPrePushHookFailure(output) {
  const text = String(output || '');
  const isHook =
    /\bpre-push\b/i.test(text) ||
    /hook declined/i.test(text) ||
    /failed to push some refs/i.test(text) && /hook/i.test(text);
  if (!isHook) return { blocked: false, message: '' };
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^To\s+\S+/i.test(l));
  return {
    blocked: true,
    message: lines.slice(-6).join('\n') || 'Push was blocked by a local pre-push hook.',
  };
}

const AGGREGATOR_CHECK_RE = /\b(gate|all|summary|ci status|mergeable|required|check suite|status check)\b/i;
const BASELINE_CHECK_RE = /\b(baseline|snapshot|golden|parity|approval|ratchet)\b/i;

/**
 * Fail-closed parser for `gh pr checks --json name,state,bucket,link` output.
 * Groups checks cleanly into failing (real vs aggregator vs baseline), passing, and pending.
 * Only returns `ciPassed: true` when at least one check exists and ALL checks passed.
 * @param {string} rawJson
 */
export function parseGhCiStatus(rawJson) {
  try {
    const parsed = JSON.parse(String(rawJson || ''));
    if (!Array.isArray(parsed)) {
      return {
        ok: false,
        ciPassed: false,
        passed: 0,
        failed: 0,
        pending: 0,
        total: 0,
        failingChecks: [],
        passingChecks: [],
        pendingChecks: [],
        error: 'Invalid check payload',
      };
    }
    if (parsed.length === 0) {
      return {
        ok: true,
        ciPassed: false,
        passed: 0,
        failed: 0,
        pending: 0,
        total: 0,
        failingChecks: [],
        passingChecks: [],
        pendingChecks: [],
      };
    }
    const passingChecks = [];
    const pendingChecks = [];
    const rawFailing = [];
    for (const c of parsed) {
      const name = String(c?.name || 'check').trim();
      const state = String(c?.state || c?.bucket || '').trim();
      const link = String(c?.link || '').trim();
      const bucket = String(c?.bucket || c?.state || '').toLowerCase();
      if (bucket === 'pass' || bucket === 'success' || bucket === 'skipping' || bucket === 'neutral') {
        passingChecks.push({ name, state, link });
      } else if (bucket === 'fail' || bucket === 'failure' || bucket === 'cancel' || bucket === 'cancelled' || bucket === 'error') {
        rawFailing.push({ name, state, link });
      } else {
        pendingChecks.push({ name, state, link });
      }
    }
    const hasNonAggregatorFailure = rawFailing.some((c) => !AGGREGATOR_CHECK_RE.test(c.name));
    const failingChecks = rawFailing.map((c) => {
      if (BASELINE_CHECK_RE.test(c.name)) {
        return {
          ...c,
          kind: 'baseline',
          hint: 'Baseline/approval check failed — ask owner before updating any baseline.',
        };
      }
      if (hasNonAggregatorFailure && AGGREGATOR_CHECK_RE.test(c.name)) {
        return {
          ...c,
          kind: 'aggregator',
          hint: 'Downstream summary gate — fix the underlying failing check(s) first.',
        };
      }
      return {
        ...c,
        kind: 'real',
        hint: 'Direct check failure — inspect logs to fix.',
      };
    });
    const realPassed = passingChecks.filter((c) => {
      const b = String(c.state || '').toLowerCase();
      return b !== 'skipped' && b !== 'skipping' && b !== 'neutral';
    }).length;
    const passed = passingChecks.length;
    const failed = failingChecks.length;
    const pending = pendingChecks.length;
    return {
      ok: true,
      ciPassed: failed === 0 && pending === 0 && realPassed > 0,
      passed,
      failed,
      pending,
      total: parsed.length,
      failingChecks,
      passingChecks,
      pendingChecks,
    };
  } catch {
    return {
      ok: false,
      ciPassed: false,
      passed: 0,
      failed: 0,
      pending: 0,
      total: 0,
      failingChecks: [],
      passingChecks: [],
      pendingChecks: [],
      error: 'Could not parse CI checks',
    };
  }
}

/**
 * Extracts referenced GitHub Actions `vars.<NAME>` and `secrets.<NAME>` names from workflow YAML.
 * Names only — never values. Always ignores built-in `GITHUB_TOKEN`.
 * Classifies smoke-test / `if:`-guarded secrets as `optionalSecrets` so they warn
 * without blocking deploy dispatches.
 * @param {string} yamlText
 * @returns {{ requiredVars: string[], requiredSecrets: string[], optionalSecrets: string[] }}
 */
export function parseWorkflowRequiredEnv(yamlText) {
  const text = String(yamlText || '');
  const vars = new Set();
  const requiredSecrets = new Set();
  const optionalSecrets = new Set();
  const optionalNameRe = /^(?:SMOKE_|E2E_TEST_|TEST_USER_)/i;
  const guardedSecrets = new Set();
  for (const m of text.matchAll(/^\s*if\s*:.*?\bsecrets\.([A-Z_][A-Z0-9_]*)\b/gm)) {
    guardedSecrets.add(m[1]);
  }
  for (const m of text.matchAll(/\bvars\.([A-Z_][A-Z0-9_]*)\b/g)) {
    vars.add(m[1]);
  }
  for (const m of text.matchAll(/\bsecrets\.([A-Z_][A-Z0-9_]*)\b/g)) {
    const name = m[1];
    if (name === 'GITHUB_TOKEN') continue;
    if (optionalNameRe.test(name) || guardedSecrets.has(name)) {
      optionalSecrets.add(name);
    } else {
      requiredSecrets.add(name);
    }
  }
  return {
    requiredVars: Array.from(vars).sort(),
    requiredSecrets: Array.from(requiredSecrets).sort(),
    optionalSecrets: Array.from(optionalSecrets).sort(),
  };
}

/**
 * Evaluates whether required workflow variables/secrets exist by NAME ONLY.
 * Missing `optionalSecrets` are reported for transparency but never block deploy (`ok`).
 * @param {{ requiredVars?: string[], requiredSecrets?: string[], optionalSecrets?: string[], presentVars?: string[], presentSecrets?: string[], repoUrl?: string }} input
 */
export function evaluateWorkflowPreflight({
  requiredVars = [],
  requiredSecrets = [],
  optionalSecrets = [],
  presentVars = [],
  presentSecrets = [],
  repoUrl = '',
} = {}) {
  const varSet = new Set(presentVars.map((v) => String(v || '').trim()).filter(Boolean));
  const secSet = new Set(presentSecrets.map((s) => String(s || '').trim()).filter(Boolean));
  const missingVars = requiredVars.filter((v) => !varSet.has(v));
  const missingSecrets = requiredSecrets.filter((s) => !secSet.has(s));
  const missingOptionalSecrets = optionalSecrets.filter((s) => !secSet.has(s));
  const cleanRepo = String(repoUrl || '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const settingsUrl = cleanRepo ? `${cleanRepo}/settings/secrets/actions` : '';
  return {
    ok: missingVars.length === 0 && missingSecrets.length === 0,
    missingVars,
    missingSecrets,
    missingOptionalSecrets,
    settingsUrl,
  };
}

export { isBotManagedBranch, groupBranchesForDropdown } from './connection-model.mjs';

/**
 * Pure classifier for safe local branch cleanup after a PR merge.
 * Never marks `baseBranch`, `main`, `master`, or `currentBranch` for deletion.
 * Never includes unmerged branches in `toDelete`.
 * @param {{ branches?: string[], mergedBranches?: string[], baseBranch?: string, currentBranch?: string }} [options]
 */
export function classifyLocalBranches({
  branches = [],
  mergedBranches = [],
  baseBranch = 'main',
  currentBranch = '',
} = {}) {
  const protectedSet = new Set([baseBranch, 'main', 'master', currentBranch].filter(Boolean));
  const mergedSet = new Set(mergedBranches.map((b) => String(b || '').trim()).filter(Boolean));
  const toDelete = [];
  const unmerged = [];
  for (const raw of branches) {
    const b = String(raw || '').replace(/^\*\s*/, '').trim();
    if (!b || protectedSet.has(b)) continue;
    if (mergedSet.has(b)) {
      toDelete.push(b);
    } else {
      unmerged.push(b);
    }
  }
  return { toDelete, unmerged };
}

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

/**
 * Parses `gh pr view --json state,url,headRefOid,mergeCommit` output for merge tracking.
 * @param {string} rawJson
 */
export function parseMergedPrInfo(rawJson) {
  try {
    const parsed = JSON.parse(String(rawJson || ''));
    if (!parsed || typeof parsed !== 'object') {
      return { merged: false, state: '', url: '', headRefOid: '', mergeCommitSha: '' };
    }
    const state = String(parsed.state || '').trim().toUpperCase();
    const headRefOid = String(parsed.headRefOid || '').trim().toLowerCase();
    const mergeCommitSha = String(parsed.mergeCommit?.oid || '').trim().toLowerCase();
    return {
      merged: state === 'MERGED' && FULL_SHA_RE.test(mergeCommitSha),
      state,
      url: typeof parsed.url === 'string' ? parsed.url.trim() : '',
      headRefOid: FULL_SHA_RE.test(headRefOid) ? headRefOid : '',
      mergeCommitSha: FULL_SHA_RE.test(mergeCommitSha) ? mergeCommitSha : '',
    };
  } catch {
    return { merged: false, state: '', url: '', headRefOid: '', mergeCommitSha: '' };
  }
}

/**
 * Fail-closed parser for GitHub commit check-runs API (`repos/:owner/:repo/commits/<sha>/check-runs`).
 * Normalizes into the same shape as `parseGhCiStatus` and requires at least one real `success` run.
 * @param {string} rawJson
 */
export function parseCommitCheckRuns(rawJson) {
  try {
    const parsed = JSON.parse(String(rawJson || ''));
    const runs = Array.isArray(parsed?.check_runs) ? parsed.check_runs : null;
    if (!runs) {
      return {
        ok: false,
        ciPassed: false,
        passed: 0,
        failed: 0,
        pending: 0,
        total: 0,
        failingChecks: [],
        passingChecks: [],
        pendingChecks: [],
        error: 'Invalid check-runs payload',
      };
    }
    const normalized = runs.map((r) => {
      const status = String(r?.status || '').toLowerCase();
      const conclusion = String(r?.conclusion || '').toLowerCase();
      const bucket =
        status !== 'completed'
          ? 'pending'
          : conclusion === 'success'
            ? 'pass'
            : conclusion === 'skipped'
              ? 'skipping'
              : conclusion === 'neutral'
                ? 'neutral'
                : 'fail';
      return {
        name: String(r?.name || 'check').trim(),
        state: conclusion || status || 'pending',
        bucket,
        link: String(r?.html_url || '').trim(),
      };
    });
    return parseGhCiStatus(JSON.stringify(normalized));
  } catch {
    return {
      ok: false,
      ciPassed: false,
      passed: 0,
      failed: 0,
      pending: 0,
      total: 0,
      failingChecks: [],
      passingChecks: [],
      pendingChecks: [],
      error: 'Could not parse commit check-runs',
    };
  }
}

const HARMLESS_RESIZE_OBSERVER_RE =
  /^ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)\.?$/i;

/**
 * Matches ONLY the two benign Chromium ResizeObserver warnings.
 * All other errors return false and are handled normally.
 * @param {string} message
 */
export function isHarmlessResizeObserverError(message) {
  return HARMLESS_RESIZE_OBSERVER_RE.test(String(message || '').trim());
}

/**
 * Fail-closed parser for GitHub combined commit status API (`repos/:owner/:repo/commits/<sha>/status`).
 * @param {string} rawJson
 */
export function parseCombinedCommitStatus(rawJson) {
  try {
    const parsed = JSON.parse(String(rawJson || ''));
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, state: '', failed: 0, pending: 0, passed: 0, total: 0 };
    }
    const statuses = Array.isArray(parsed.statuses) ? parsed.statuses : [];
    let failed = 0;
    let pending = 0;
    let passed = 0;
    for (const s of statuses) {
      const st = String(s?.state || '').toLowerCase();
      if (st === 'success') passed += 1;
      else if (st === 'pending') pending += 1;
      else if (st === 'failure' || st === 'error') failed += 1;
    }
    const state = String(parsed.state || '').toLowerCase();
    const totalCount =
      typeof parsed.total_count === 'number' && Number.isFinite(parsed.total_count)
        ? parsed.total_count
        : statuses.length;
    // GitHub returns { state: "pending", total_count: 0, statuses: [] } when NO commit statuses exist at all.
    if (statuses.length === 0 && totalCount === 0 && (state === '' || state === 'pending' || state === 'success')) {
      return { ok: true, state: 'none', failed: 0, pending: 0, passed: 0, total: 0 };
    }
    const ok = failed === 0 && pending === 0 && state !== 'failure' && state !== 'error' && state !== 'pending';
    return { ok, state, failed, pending, passed, total: totalCount };
  } catch {
    return { ok: false, state: '', failed: 0, pending: 0, passed: 0, total: 0 };
  }
}

/**
 * Proof 1 (same content, zero extra CI):
 * Merged PR checks passed AND PR head tree SHA equals merge commit tree SHA.
 * @param {{ merged?: boolean, prChecksPassed?: boolean, prHeadTreeSha?: string, mergeCommitTreeSha?: string }} input
 */
export function verifySameContentProof({
  merged = false,
  prChecksPassed = false,
  prCombinedStatusOk = true,
  mergedCommitChecksOk = true,
  mergedCommitReason = '',
  prHeadTreeSha = '',
  mergeCommitTreeSha = '',
} = {}) {
  if (!merged) return { allowed: false, reason: 'No merged PR matched this commit SHA.' };
  if (!prChecksPassed) return { allowed: false, reason: 'Merged PR checks did not pass.' };
  if (!prCombinedStatusOk) return { allowed: false, reason: 'Merged PR commit status failed, is pending, or is unreadable.' };
  if (!mergedCommitChecksOk) {
    return { allowed: false, reason: mergedCommitReason || 'Merged commit has a failing or pending check or status.' };
  }
  const h = String(prHeadTreeSha || '').trim().toLowerCase();
  const m = String(mergeCommitTreeSha || '').trim().toLowerCase();
  if (!FULL_SHA_RE.test(h) || !FULL_SHA_RE.test(m) || h !== m) {
    return { allowed: false, reason: 'Merged commit tree differs from PR head tree.' };
  }
  return { allowed: true, reason: '' };
}

/**
 * Proof 2 (checks on the commit itself):
 * Verifies pagination completeness, combined status, ignored deploy-workflow runs (matched by check_suite_id),
 * PR check-name parity when a merged PR exists, and `event=push` requirement when no PR exists.
 * @param {{
 *   checkRuns?: Array<{ name?: string, status?: string, conclusion?: string | null, checkSuiteId?: number | string | null, check_suite?: { id?: number | string | null } }>,
 *   totalCheckCount?: number,
 *   combinedStatus?: { ok: boolean, state?: string, failed?: number, pending?: number },
 *   ignoredCheckSuiteIds?: Array<number | string>,
 *   hasMergedPr?: boolean,
 *   prPassedCheckNames?: string[],
 *   pushCheckSuiteIds?: Array<number | string>,
 *   baseBranch?: string,
 * }} input
 */
export function evaluateCommitChecksProof({
  checkRuns = [],
  totalCheckCount = 0,
  combinedStatus = { ok: false, state: '', failed: 0, pending: 0 },
  ignoredCheckSuiteIds = [],
  hasMergedPr = false,
  prPassedCheckNames = [],
  pushCheckSuiteIds = [],
  baseBranch = 'base',
} = {}) {
  const safeBase = String(baseBranch || 'base').trim() || 'base';
  if (!Array.isArray(checkRuns) || checkRuns.length !== totalCheckCount) {
    return {
      allowed: false,
      reason: `Blocked: incomplete check-runs read (${Array.isArray(checkRuns) ? checkRuns.length : 0}/${totalCheckCount}).`,
    };
  }
  const ignoreSet = new Set(ignoredCheckSuiteIds.map((id) => String(id)));
  const pushSet = new Set(pushCheckSuiteIds.map((id) => String(id)));
  const relevant = checkRuns.filter((r) => {
    const sid = r?.checkSuiteId ?? r?.check_suite?.id;
    return sid === undefined || sid === null || !ignoreSet.has(String(sid));
  });

  if (relevant.length === 0 && (!combinedStatus || !combinedStatus.state || combinedStatus.state === '' || combinedStatus.state === 'none')) {
    return {
      allowed: false,
      reason: `CI has not run on this commit. Update the branch before merging, or run CI on ${safeBase}.`,
    };
  }
  if (!combinedStatus || !combinedStatus.ok) {
    return {
      allowed: false,
      reason: `Blocked: commit status is ${combinedStatus?.state || 'unavailable'}.`,
    };
  }

  let realPassed = 0;
  let hasPushSuccess = false;
  const passedNames = new Set();
  for (const r of relevant) {
    const status = String(r?.status || '').toLowerCase();
    const conclusion = String(r?.conclusion || '').toLowerCase();
    if (status !== 'completed') {
      return { allowed: false, reason: `Blocked: check "${r?.name || 'check'}" is still pending.` };
    }
    if (conclusion === 'success') {
      realPassed += 1;
      passedNames.add(String(r?.name || '').trim());
      const sid = r?.checkSuiteId ?? r?.check_suite?.id;
      if (sid !== undefined && sid !== null && pushSet.has(String(sid))) {
        hasPushSuccess = true;
      }
    } else if (conclusion === 'skipped' || conclusion === 'neutral') {
      // allowed individually, but does not count as realPassed
    } else {
      return { allowed: false, reason: `Blocked: check "${r?.name || 'check'}" failed (${conclusion || 'failure'}).` };
    }
  }

  if (realPassed === 0) {
    return {
      allowed: false,
      reason: `CI has not run on this commit. Update the branch before merging, or run CI on ${safeBase}.`,
    };
  }

  if (hasMergedPr) {
    for (const reqName of prPassedCheckNames) {
      const clean = String(reqName || '').trim();
      if (clean && !passedNames.has(clean)) {
        return {
          allowed: false,
          reason: `Blocked: check "${clean}" passed on the merged PR but did not pass on this commit.`,
        };
      }
    }
  } else if (!hasPushSuccess) {
    return {
      allowed: false,
      reason: `Blocked: no successful check came from a push workflow run on ${safeBase}.`,
    };
  }

  return { allowed: true, reason: '' };
}

/**
 * Returns true ONLY when a branch's PR is confirmed `MERGED` into `expectedBase`,
 * the local branch points to the exact same full 40-char commit SHA as the PR head,
 * and it is not protected or checked out in any worktree.
 * @param {{
 *   prState?: string,
 *   prBase?: string,
 *   expectedBase?: string,
 *   prHeadSha?: string,
 *   localBranchSha?: string,
 *   isWorktreeBranch?: boolean,
 *   isCurrentBranch?: boolean,
 *   isBaseBranch?: boolean,
 * }} input
 */
export function isSafeToDeleteSquashMergedBranch({
  prState = '',
  prBase = '',
  expectedBase = '',
  prHeadSha = '',
  localBranchSha = '',
  isWorktreeBranch = false,
  isCurrentBranch = false,
  isBaseBranch = false,
} = {}) {
  if (isWorktreeBranch || isCurrentBranch || isBaseBranch) return false;
  if (String(prState || '').trim().toUpperCase() !== 'MERGED') return false;
  if (expectedBase && String(prBase || '').trim() !== String(expectedBase || '').trim()) {
    return false;
  }
  const cleanPrHead = String(prHeadSha || '').trim().toLowerCase();
  const cleanLocal = String(localBranchSha || '').trim().toLowerCase();
  if (!FULL_SHA_RE.test(cleanPrHead) || !FULL_SHA_RE.test(cleanLocal)) return false;
  return cleanPrHead === cleanLocal;
}

/**
 * Verifies a Staging workflow run succeeded on the EXACT full 40-char commit SHA.
 * Zero prefix matching — partial, empty, or mismatched SHAs all fail closed.
 */
export function isStageRunValidForHead(run, headSha) {
  if (!run || typeof run !== 'object') return false;
  const conclusion = String(run.conclusion || '').toLowerCase();
  const status = String(run.status || '').toLowerCase();
  const runSha = String(run.headSha || '').trim().toLowerCase();
  const expectedSha = String(headSha || '').trim().toLowerCase();
  if (status !== 'completed' || conclusion !== 'success') return false;
  if (!FULL_SHA_RE.test(expectedSha) || !FULL_SHA_RE.test(runSha)) return false;
  return runSha === expectedSha;
}

/**
 * Single server-side gate deciding whether a GitHub Actions workflow dispatch is allowed.
 * Fail-closed: unknown, non-40-char SHA, failing/pending/skipped CI, preflight failure,
 * or unstaged SHA all block with a single clear reason.
 *
 * @param {{
 *   target: 'stage' | 'prod',
 *   headSha?: string,
 *   ciSha?: string,
 *   ci?: { ok?: boolean, ciPassed?: boolean, passed?: number, failed?: number, pending?: number, total?: number, error?: string } | null,
 *   hasStage?: boolean,
 *   stageRun?: { databaseId?: number | string, status?: string, conclusion?: string, headSha?: string } | null,
 *   prodRun?: { databaseId?: number | string, status?: string, conclusion?: string, headSha?: string } | null,
 *   confirmProd?: boolean,
 *   preflight?: { ok?: boolean, error?: string, missingVars?: string[], missingSecrets?: string[] } | null,
 * }} input
 * @returns {{ allowed: boolean, reason: string }}
 */
export function evaluateWorkflowDispatchGate({
  target,
  headSha = '',
  ciSha = '',
  ci = null,
  hasStage = false,
  stageRun = null,
  prodRun = null,
  confirmProd = false,
  preflight = null,
} = {}) {
  const isRunActive = (run) => {
    const st = String(run?.status || '').trim().toLowerCase();
    return st === 'queued' || st === 'in_progress' || st === 'waiting' || st === 'pending';
  };
  const targetActiveRun =
    target === 'prod'
      ? isRunActive(prodRun)
        ? prodRun
        : null
      : isRunActive(stageRun)
        ? stageRun
        : null;
  if (targetActiveRun) {
    const idLabel = targetActiveRun.databaseId ? ` #${targetActiveRun.databaseId}` : '';
    const statusLabel = String(targetActiveRun.status || 'in_progress').trim().toLowerCase();
    return {
      allowed: false,
      reason: `Blocked: a ${target === 'prod' ? 'Production' : 'Staging'} deploy run${idLabel} is already ${statusLabel} on GitHub. Wait for it to finish before dispatching another run.`,
    };
  }
  const cleanHead = String(headSha || '').trim().toLowerCase();
  if (!FULL_SHA_RE.test(cleanHead)) {
    return { allowed: false, reason: 'Blocked: target commit SHA is empty or not a full 40-character SHA.' };
  }
  if (!ci || ci.ok === false || !ci.ciPassed) {
    const detail = ci?.error
      ? ci.error
      : ci && ci.total === 0
        ? 'no CI checks reported'
        : ci && ci.failed > 0
          ? `${ci.failed} check(s) failing`
          : ci && ci.pending > 0
            ? `${ci.pending} check(s) pending`
            : 'CI checks have not passed (all skipped/neutral does not pass)';
    return { allowed: false, reason: `Blocked: ${detail}.` };
  }
  const cleanCiSha = String(ciSha || '').trim().toLowerCase();
  if (!FULL_SHA_RE.test(cleanCiSha) || cleanCiSha !== cleanHead) {
    return {
      allowed: false,
      reason: `Blocked: commit SHA to deploy (${cleanHead.slice(0, 7)}) does not match the CI-verified SHA (${cleanCiSha ? cleanCiSha.slice(0, 7) : 'unknown'}).`,
    };
  }
  if (preflight && preflight.ok === false) {
    const missing = [
      ...(preflight.missingVars || []).map((v) => `var:${v}`),
      ...(preflight.missingSecrets || []).map((s) => `secret:${s}`),
    ];
    return {
      allowed: false,
      reason: preflight.error || `Blocked: missing GitHub Actions config (${missing.join(', ')}).`,
    };
  }
  if (target === 'prod') {
    if (confirmProd !== true) {
      return {
        allowed: false,
        reason: 'Production workflow dispatch blocked: explicit confirmProd: true is required.',
      };
    }
    if (hasStage && !isStageRunValidForHead(stageRun, cleanHead)) {
      return {
        allowed: false,
        reason: `Blocked: Production requires a successful Staging run on commit ${cleanHead.slice(0, 7)}.`,
      };
    }
  }
  return { allowed: true, reason: '' };
}

/**
 * Pure CI-gated Publish step evaluator enforcing:
 *   `fastCheck` -> GitHub CI green -> Staging -> 2-step confirm -> Production.
 */
export function evaluateCiPublishGates({
  hasFastCheck = false,
  fastCheckPassed = false,
  ciChecksPassed = false,
  stagingPassed = false,
  confirmProd = false,
} = {}) {
  const canSendPr = !hasFastCheck || Boolean(fastCheckPassed);
  const canDeployStage = canSendPr && Boolean(ciChecksPassed);
  const canPromoteProd = canDeployStage && Boolean(stagingPassed) && confirmProd === true;

  return {
    canSendPr,
    canDeployStage,
    canPromoteProd,
    blockedReason: !canSendPr
      ? 'Run fast checks first before sending to GitHub.'
      : !canDeployStage
        ? 'Wait for required GitHub CI checks to pass before deploying to Staging.'
        : !stagingPassed
          ? 'Staging deployment must succeed before promoting to Production.'
          : confirmProd !== true
            ? 'Explicit 2-step confirmation (confirmProd: true) is required for Production.'
            : '',
  };
}

/**
 * Appends skill-guided instructions and owner-approval safety boundaries to PipeGravity chat prompts.
 * @param {string} basePrompt
 * @param {{ fastCheckCmd?: string }} [options]
 * @returns {string}
 */
export function appendSkillGuidedInstructions(basePrompt, { fastCheckCmd = '' } = {}) {
  const fastNote = fastCheckCmd ? `Run \`${fastCheckCmd}\` after editing.` : 'Run the configured fast check after editing.';
  return [
    String(basePrompt || '').trim(),
    '',
    '---',
    '- Read and follow `AGENTS.md` and matching `.agents/skills/*/SKILL.md` before editing.',
    `- ${fastNote} Update matching tests/specs when UI copy or dialogs change.`,
    '- **STOP and ask for explicit owner approval** before modifying security approvals, hash-pinned baselines, RLS policies, coverage thresholds, or lint/TS rules.',
  ].join('\n');
}
