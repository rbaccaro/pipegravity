// SPDX-License-Identifier: Apache-2.0

/**
 * Pure, browser-safe 2-state connection model and adaptive Publish resolver.
 * Zero Node built-ins, zero npm deps — shared identically between MCP server, UI, and tests.
 */

/**
 * Evaluates GitHub connection state for a single workspace.
 * Strictly binary: `'connected'` (read-only) or `'disconnected'`.
 * Never guesses or falls back to another workspace's account.
 *
 * @param {{ githubAccount?: string, remoteUrl?: string, baseBranch?: string, ghAuthenticated?: boolean }} input
 */
export function resolveGithubConnectionState({
  githubAccount = '',
  remoteUrl = '',
  baseBranch = 'main',
  ghAuthenticated = false,
} = {}) {
  const account = String(githubAccount || '').trim().replace(/^@/, '');
  const repo = String(remoteUrl || '').trim();
  const connected = Boolean(account || (repo && ghAuthenticated));
  if (!connected) {
    return {
      state: /** @type {'disconnected'} */ ('disconnected'),
      readOnly: false,
      account: '',
      repo: '',
      baseBranch: String(baseBranch || 'main').trim() || 'main',
    };
  }
  return {
    state: /** @type {'connected'} */ ('connected'),
    readOnly: true,
    account,
    repo,
    baseBranch: String(baseBranch || 'main').trim() || 'main',
  };
}

/**
 * Evaluates Google Cloud connection state for a single workspace.
 * Strictly binary: `'connected'` (read-only) or `'disconnected'`.
 *
 * @param {{ account?: string, projectId?: string, region?: string, stageService?: string, prodService?: string, stageWorkflow?: string, prodWorkflow?: string, skipServiceLink?: boolean }} input
 */
export function resolveCloudConnectionState({
  account = '',
  projectId = '',
  region = '',
  stageService = '',
  prodService = '',
  stageWorkflow = '',
  prodWorkflow = '',
  skipServiceLink = false,
} = {}) {
  const cleanAccount = String(account || '').trim();
  const cleanProject = String(projectId || '').trim();
  const cleanRegion = String(region || '').trim();
  const cleanStage = String(stageService || '').trim();
  const cleanProd = String(prodService || '').trim();
  const cleanStageWf = String(stageWorkflow || '').trim();
  const cleanProdWf = String(prodWorkflow || '').trim();
  // Item 4: Connected ONLY after the user links Staging, links Production, or presses Skip.
  // Merely choosing a project leaves the tab disconnected so the service picker stays visible.
  const hasLinkedResource = Boolean(cleanStage || cleanProd || cleanStageWf || cleanProdWf || skipServiceLink);
  const connected = Boolean(cleanProject && hasLinkedResource);
  if (!connected) {
    return {
      state: /** @type {'disconnected'} */ ('disconnected'),
      readOnly: false,
      account: cleanAccount,
      projectId: cleanProject,
      region: cleanRegion,
      stageService: cleanStage,
      prodService: cleanProd,
      stageWorkflow: cleanStageWf,
      prodWorkflow: cleanProdWf,
    };
  }
  return {
    state: /** @type {'connected'} */ ('connected'),
    readOnly: true,
    account: cleanAccount,
    projectId: cleanProject,
    region: cleanRegion,
    stageService: cleanStage,
    prodService: cleanProd,
    stageWorkflow: cleanStageWf,
    prodWorkflow: cleanProdWf,
  };
}

/**
 * Clears ONLY the active workspace's connection fields for the given provider.
 * Returns a pure patch object for workspace overrides — never touches global `gh` or `gcloud` config.
 *
 * @param {'github' | 'cloud'} provider
 */
export function buildWorkspaceDisconnectPatch(provider) {
  if (provider === 'github') {
    return {
      githubAccount: '',
      github: { account: '' },
    };
  }
  return {
    stageUrl: '',
    prodUrl: '',
    cloud: {
      gcpAccount: '',
      gcpProjectId: '',
      gcpRegion: '',
      stageService: '',
      prodService: '',
      linkedJobs: [],
      linkedDatabases: [],
      linkedHostingSites: [],
    },
    workflows: {
      stage: { file: '', ref: '' },
      prod: { file: '', ref: '' },
    },
  };
}

/**
 * Adaptive Publish state for all 4 optional provider combinations:
 * 1. No providers connected -> "Connect Provider"
 * 2. GitHub only -> "Send to GitHub (PR)"
 * 3. GitHub + Staging -> "Send to GitHub (PR)" -> "Deploy to Staging"
 * 4. GitHub + Staging + Production -> "Send to GitHub (PR)" -> "Deploy to Staging" -> "Promote to Production"
 *
 * @param {{ githubConnected?: boolean, hasStaging?: boolean, hasProduction?: boolean }} input
 */
export function resolveAdaptivePublishState({
  githubConnected = false,
  hasStaging = false,
  hasProduction = false,
} = {}) {
  if (!githubConnected) {
    return {
      mode: /** @type {'none'} */ ('none'),
      primaryLabel: 'Connect Provider',
      showGithubStep: false,
      showStagingStep: false,
      showProductionStep: false,
      showOptionalCloudLink: false,
    };
  }
  if (!hasStaging && !hasProduction) {
    return {
      mode: /** @type {'github_only'} */ ('github_only'),
      primaryLabel: 'Send to GitHub (PR)',
      showGithubStep: true,
      showStagingStep: false,
      showProductionStep: false,
      showOptionalCloudLink: true,
    };
  }
  if (hasStaging && !hasProduction) {
    return {
      mode: /** @type {'github_stage'} */ ('github_stage'),
      primaryLabel: 'Send to GitHub (PR)',
      showGithubStep: true,
      showStagingStep: true,
      showProductionStep: false,
      showOptionalCloudLink: false,
    };
  }
  return {
    mode: /** @type {'github_stage_prod'} */ ('github_stage_prod'),
    primaryLabel: 'Send to GitHub (PR)',
    showGithubStep: true,
    showStagingStep: hasStaging,
    showProductionStep: hasProduction,
    showOptionalCloudLink: false,
  };
}

/**
 * Pure behavioral helper that waits for a background step (e.g. `fast_check`)
 * to leave `'running'` state before returning its final status.
 *
 * @param {{
 *   poll: () => Promise<{ currentRun?: { step?: string, status?: string } | null, steps?: Record<string, { status?: string }> } | null>,
 *   step: string,
 *   timeoutMs?: number,
 *   intervalMs?: number,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 * }} opts
 * @returns {Promise<string>}
 */
export async function waitForStepStatus({
  poll,
  step,
  timeoutMs = 120000,
  intervalMs = 800,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    const snap = await poll();
    const cur = snap?.currentRun;
    if (!cur || cur.step !== step || cur.status !== 'running') {
      const stepStatus = snap?.steps?.[step]?.status;
      return stepStatus || cur?.status || 'unknown';
    }
    await sleep(intervalMs);
  }
  return 'timeout';
}

/**
 * Pure fail-closed interpreter for `app_check_workflow_preflight` MCP responses.
 * Any tool error, missing payload, or `ok: false` blocks workflow dispatch.
 *
 * @param {{ isError?: boolean, structuredContent?: { ok?: boolean, error?: string, missingVars?: string[], missingSecrets?: string[], settingsUrl?: string } | null } | null | undefined} res
 */
export function evaluatePreflightOutcome(res) {
  const pre = res?.structuredContent;
  if (!res || res.isError || !pre || pre.ok !== true) {
    return {
      ok: false,
      error: pre?.error || 'Workflow preflight check failed.',
      missingVars: Array.isArray(pre?.missingVars) ? pre.missingVars : [],
      missingSecrets: Array.isArray(pre?.missingSecrets) ? pre.missingSecrets : [],
      settingsUrl: pre?.settingsUrl || '',
    };
  }
  return {
    ok: true,
    error: '',
    missingVars: [],
    missingSecrets: [],
    settingsUrl: pre.settingsUrl || '',
  };
}

/**
 * Pure resolver producing AT MOST ONE deploy row per target (stage, prod, rollback),
 * never mixing a locked workflow row with a duplicate local row.
 * Supports local-only workspaces without GitHub connected and `deployStageFast`.
 *
 * @param {{
 *   stageWf?: string,
 *   prodWf?: string,
 *   gates?: { fullVerify?: string, fastCheck?: string, e2eTest?: string, deployStage?: string, deployStageFast?: string, stageE2e?: string, deployProd?: string, rollbackProd?: string },
 *   steps?: Record<string, { status?: string } | undefined>,
 *   gateResult?: { stage?: { allowed: boolean, reason: string }, prod?: { allowed: boolean, reason: string } } | null,
 * }} input
 */
export function resolveDeployRows({
  stageWf = '',
  prodWf = '',
  gates = {},
  steps = {},
  gateResult = null,
} = {}) {
  const cleanStageWf = String(stageWf || '').trim();
  const cleanProdWf = String(prodWf || '').trim();
  const hasLocalStage = Boolean(gates.deployStage || gates.deployStageFast);
  const hasLocalProd = Boolean(gates.deployProd);
  const localStageStep = gates.deployStage ? 'deploy_stage' : 'deploy_stage_fast';

  const stageRow = cleanStageWf
    ? {
        target: /** @type {'stage'} */ ('stage'),
        mode: /** @type {'workflow'} */ ('workflow'),
        step: 'deploy_stage',
        workflowFile: cleanStageWf,
        allowed: Boolean(gateResult?.stage?.allowed),
        reason: gateResult?.stage?.reason || 'CI status not checked yet.',
      }
    : hasLocalStage
      ? {
          target: /** @type {'stage'} */ ('stage'),
          mode: /** @type {'local'} */ ('local'),
          step: localStageStep,
          workflowFile: '',
          allowed: true,
          reason: '',
        }
      : null;

  // Previous Production lock (minus githubGate): require configured checks/stage/stage_e2e to pass
  const checksStep = gates.fullVerify ? 'full_verify' : gates.fastCheck ? 'fast_check' : '';
  let productionLockedReason = '';
  if (checksStep && steps[checksStep]?.status !== 'passed') {
    productionLockedReason = `Pass ${checksStep === 'full_verify' ? 'Verify & Build' : 'Fast Check'} first`;
  } else if (gates.e2eTest && steps.e2e_test?.status !== 'passed') {
    productionLockedReason = 'Pass Playwright E2E first';
  } else if (hasLocalStage && steps[localStageStep]?.status !== 'passed' && steps.deploy_stage?.status !== 'passed') {
    productionLockedReason = 'Pass Deploy to Staging first';
  } else if (gates.stageE2e && steps.stage_e2e?.status !== 'passed') {
    productionLockedReason = 'Pass Verify Staging (E2E) first';
  }

  const prodRow = cleanProdWf
    ? {
        target: /** @type {'prod'} */ ('prod'),
        mode: /** @type {'workflow'} */ ('workflow'),
        step: 'deploy_prod',
        workflowFile: cleanProdWf,
        allowed: Boolean(gateResult?.prod?.allowed),
        reason: gateResult?.prod?.reason || 'CI status not checked yet.',
      }
    : hasLocalProd
      ? {
          target: /** @type {'prod'} */ ('prod'),
          mode: /** @type {'local'} */ ('local'),
          step: 'deploy_prod',
          workflowFile: '',
          allowed: !productionLockedReason,
          reason: productionLockedReason,
        }
      : null;

  const rollbackRow = gates.rollbackProd
    ? {
        target: /** @type {'rollback'} */ ('rollback'),
        mode: /** @type {'local'} */ ('local'),
        step: 'rollback_prod',
        workflowFile: '',
        allowed: true,
        reason: '',
      }
    : null;

  return { stageRow, prodRow, rollbackRow };
}

/**
 * Returns true for automated bot-managed branch names that should not clutter local dropdowns.
 * @param {string} branch
 * @returns {boolean}
 */
export function isBotManagedBranch(branch) {
  const clean = String(branch || '').trim().replace(/^origin\//, '');
  if (!clean) return false;
  return /^(?:release-please--|dependabot\/|renovate\/)/i.test(clean);
}

/**
 * Groups local branches for the Branch dropdown into three distinct sections:
 * - `activeDefault`: current branch and `baseBranch`
 * - `openPr`: branches matching an open GitHub PR
 * - `localOnly`: remaining branches (no remote tracking branch / no open PR)
 * Filters out bot-managed branches unless literally checked out as `activeBranch`.
 * @param {{
 *   branches?: string[],
 *   activeBranch?: string,
 *   baseBranch?: string,
 *   openPrBranches?: string[],
 * }} [options]
 */
export function groupBranchesForDropdown({
  branches = [],
  activeBranch = '',
  baseBranch = 'main',
  openPrBranches = [],
} = {}) {
  const cur = String(activeBranch || '').trim();
  const base = String(baseBranch || 'main').trim() || 'main';
  const openSet = new Set(openPrBranches.map((b) => String(b || '').trim()).filter(Boolean));
  const seen = new Set();
  /** @type {string[]} */
  const activeDefault = [];
  /** @type {string[]} */
  const openPr = [];
  /** @type {string[]} */
  const localOnly = [];

  for (const raw of branches) {
    const name = String(raw || '').trim();
    if (!name || seen.has(name)) continue;
    if (isBotManagedBranch(name) && name !== cur) continue;
    seen.add(name);
    if (name === cur || name === base) {
      activeDefault.push(name);
    } else if (openSet.has(name)) {
      openPr.push(name);
    } else {
      localOnly.push(name);
    }
  }
  return { activeDefault, openPr, localOnly };
}

const CORE_WIF_VARS = ['GCP_WIF_PROVIDER', 'GCP_DEPLOY_SA', 'GCP_PROJECT_ID'];

/**
 * Pure 3-state resolver for the "Link GitHub -> Google Cloud (Keyless WIF)" card.
 * Compares names only for secrets — never accepts, reads, or returns secret values.
 * @param {{
 *   repoSlug?: string,
 *   projectId?: string,
 *   region?: string,
 *   existingVars?: Record<string, string>,
 *   existingSecrets?: string[],
 *   requiredVars?: string[],
 *   requiredSecrets?: string[],
 *   secretsSettingsUrl?: string,
 * }} [options]
 */
export function resolveWifLinkCardState({
  repoSlug = '',
  projectId = '',
  region = '',
  existingVars = {},
  existingSecrets = [],
  requiredVars = [],
  requiredSecrets = [],
  secretsSettingsUrl = '',
} = {}) {
  const varsMap = existingVars && typeof existingVars === 'object' ? existingVars : {};
  const varNameSet = new Set(Object.keys(varsMap).map((k) => String(k || '').trim()).filter(Boolean));
  const secretNameSet = new Set(
    (Array.isArray(existingSecrets) ? existingSecrets : [])
      .map((s) => String(s || '').trim())
      .filter(Boolean),
  );

  const hasCoreWifVars = CORE_WIF_VARS.every((v) => varNameSet.has(v));
  const allRequiredVars = Array.from(
    new Set([...CORE_WIF_VARS, ...(Array.isArray(requiredVars) ? requiredVars : [])].filter(Boolean)),
  );
  const missingVars = allRequiredVars.filter((v) => !varNameSet.has(v));
  const missingSecrets = Array.from(
    new Set((Array.isArray(requiredSecrets) ? requiredSecrets : []).map((s) => String(s || '').trim()).filter(Boolean)),
  ).filter((s) => !secretNameSet.has(s));

  /** @type {string[]} */
  const driftWarnings = [];
  if (projectId && varsMap.GCP_PROJECT_ID && varsMap.GCP_PROJECT_ID !== projectId) {
    driftWarnings.push(
      `Existing GCP_PROJECT_ID (${varsMap.GCP_PROJECT_ID}) differs from selected project (${projectId}).`,
    );
  }
  if (region && varsMap.GCP_REGION && varsMap.GCP_REGION !== region) {
    driftWarnings.push(
      `Existing GCP_REGION (${varsMap.GCP_REGION}) differs from selected region (${region}).`,
    );
  }

  /** @type {'unlinked' | 'missing_secrets' | 'linked'} */
  const state = !hasCoreWifVars
    ? 'unlinked'
    : missingSecrets.length > 0
      ? 'missing_secrets'
      : 'linked';

  const cleanRepo = String(repoSlug || '').trim();
  const fallbackSettingsUrl =
    cleanRepo && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanRepo)
      ? `https://github.com/${cleanRepo}/settings/secrets/actions`
      : '';

  return {
    state,
    hasCoreWifVars,
    repoSlug: cleanRepo,
    projectId: String(varsMap.GCP_PROJECT_ID || projectId || '').trim(),
    region: String(varsMap.GCP_REGION || region || '').trim(),
    deploySa: String(varsMap.GCP_DEPLOY_SA || '').trim(),
    wifProvider: String(varsMap.GCP_WIF_PROVIDER || '').trim(),
    missingVars,
    missingSecrets,
    driftWarnings,
    secretsSettingsUrl: String(secretsSettingsUrl || fallbackSettingsUrl).trim(),
  };
}

/**
 * Pure preview model for the one-time "Link GitHub -> Google Cloud (Keyless WIF)" confirmation card.
 * Enforces strict repo scoping (`attribute.repository == "<owner>/<repo>"`), zero JSON keys,
 * and excludes `roles/owner` and `roles/editor`.
 * @param {{
 *   repoSlug?: string,
 *   projectId?: string,
 *   region?: string,
 *   baseBranch?: string,
 *   deploySaName?: string,
 *   extraVars?: string[],
 * }} [options]
 */
export function buildRepoScopedWifPreview({
  repoSlug = '',
  projectId = '',
  region = '',
  baseBranch = 'main',
  deploySaName = '',
  extraVars = [],
} = {}) {
  const cleanRepo = String(repoSlug || '').trim();
  const validRepo = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanRepo);
  const cleanProject = String(projectId || '').trim();
  const cleanRegion = String(region || '').trim();
  const cleanBase = String(baseBranch || 'main').trim() || 'main';
  if (!validRepo) {
    return {
      ok: false,
      error: 'Connect a valid GitHub repository (owner/repo) first.',
      usesJsonKeys: false,
      forbiddenRolesExcluded: ['roles/owner', 'roles/editor'],
      oidcCondition: '',
      variables: [],
      items: [],
    };
  }
  const slugSuffix =
    cleanRepo
      .split('/')[1]
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 14) || 'app';
  const saName = String(deploySaName || `pg-deploy-${slugSuffix}`).trim();
  const oidcCondition = `attribute.repository == "${cleanRepo}"`;
  const variables = Array.from(
    new Set([
      ...CORE_WIF_VARS,
      ...(cleanRegion ? ['GCP_REGION'] : []),
      ...(Array.isArray(extraVars) ? extraVars.map((v) => String(v || '').trim()).filter(Boolean) : []),
    ]),
  );

  return {
    ok: true,
    repoSlug: cleanRepo,
    projectId: cleanProject,
    region: cleanRegion,
    baseBranch: cleanBase,
    deploySaName: saName,
    usesJsonKeys: false,
    forbiddenRolesExcluded: ['roles/owner', 'roles/editor'],
    oidcCondition,
    variables,
    items: [
      `Workload Identity Pool + GitHub OIDC Provider restricted strictly to ${oidcCondition}`,
      `Dedicated least-privilege deploy Service Account (${saName}) — no roles/owner, no roles/editor, zero JSON keys`,
      `roles/iam.workloadIdentityUser binding locked strictly to ${cleanRepo}`,
      `Non-secret GitHub Actions Variables: ${variables.join(', ')}`,
    ],
  };
}

const STRICT_CONVENTIONAL_TITLE_RE =
  /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([a-z0-9._-]+\))?!?: [a-z0-9].*/;
const CONVENTIONAL_PREFIX_RE =
  /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\/|$)/i;

/**
 * Generates a strict lowercase Conventional Commit PR title automatically from the
 * latest commit subject or branch name so the user never has to type it manually.
 * @param {{ branch?: string, baseBranch?: string, headCommit?: string }} [input]
 * @returns {string}
 */
export function suggestConventionalPrTitle({
  branch = '',
  baseBranch = 'main',
  headCommit = '',
} = {}) {
  const cleanCommit = String(headCommit || '')
    .trim()
    .replace(/^[0-9a-f]{7,40}\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (STRICT_CONVENTIONAL_TITLE_RE.test(cleanCommit)) {
    return cleanCommit;
  }

  const lowerCommit = cleanCommit
    .replace(/^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\([^)]+\))?(!)?:\s*/i, (_, t, s, b) => {
      const scope = s ? String(s).toLowerCase().replace(/[^a-z0-9._()-]/g, '-') : '';
      return `${String(t).toLowerCase()}${scope}${b || ''}: `;
    });
  if (STRICT_CONVENTIONAL_TITLE_RE.test(lowerCommit)) {
    return lowerCommit;
  }

  const cleanBranch = String(branch || '').trim();
  const cleanBase = String(baseBranch || 'main').trim() || 'main';
  if (
    cleanBranch &&
    cleanBranch !== cleanBase &&
    cleanBranch !== 'main' &&
    cleanBranch !== 'master' &&
    cleanBranch !== 'uninitialized' &&
    !cleanBranch.startsWith('HEAD@')
  ) {
    const m = cleanBranch.match(CONVENTIONAL_PREFIX_RE);
    const type = m ? m[1].toLowerCase() : 'feat';
    const rest = cleanBranch
      .replace(/^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)\//i, '')
      .replace(/[-_/]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    if (rest && /^[a-z0-9]/.test(rest)) {
      return `${type}: ${rest}`;
    }
  }

  if (cleanCommit) {
    const normalized = cleanCommit.toLowerCase().replace(/^[^a-z0-9]+/, '');
    if (normalized) {
      return `chore: ${normalized}`;
    }
  }

  return 'chore: update changes';
}

/**
 * Strips real ANSI escape sequences (`\x1b[...m`) and literal caret-escaped forms
 * (`^[[36;1m`, `^[[0m`) that GitHub Actions logs occasionally emit.
 * @param {string} text
 * @returns {string}
 */
export function stripLogAnsi(text) {
  return String(text || '')
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\^\[\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r/g, '');
}

/**
 * Extracts the exact failing job name, step name, error line(s), optional warnings,
 * and missing secret names (never values) from `gh run view <id> --log-failed` output.
 * Handles GitHub Actions tab-separated `<job>\t<step>\t<timestamp> <message>` lines.
 * @param {string} rawLog
 */
export function parseGhFailedRunLog(rawLog) {
  const lines = stripLogAnsi(rawLog)
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);

  let jobName = '';
  let stepName = '';
  /** @type {string[]} */
  const strongErrorLines = [];
  /** @type {string[]} */
  const weakErrorLines = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  const fallbackLines = [];
  /** @type {Set<string>} */
  const missingSecrets = new Set();

  for (const raw of lines) {
    const parts = raw.split('\t');
    let j = '';
    let s = '';
    let msg = raw;
    if (parts.length >= 3) {
      j = parts[0].trim();
      s = parts[1].trim();
      msg = parts.slice(2).join('\t').trim();
    }
    // Strip leading BOM / ISO timestamp if present
    msg = msg.replace(/^\ufeff/, '').replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s*/, '').trim();
    if (!msg) continue;
    // Ignore harmless shell cleanup / teardown markers
    if (/^##\[(group|endgroup|command)\]/i.test(msg)) continue;
    if (/^Post job cleanup/i.test(s)) continue;
    if (/57P01|terminating connection due to administrator command/i.test(msg)) continue;

    // Collect ::warning:: annotations separately — never treat them as step failures
    if (/^(?:::warning[^:]*::|##\[warning\])/i.test(msg)) {
      const warnText = msg.replace(/^(?:::warning[^:]*::|##\[warning\])\s*/i, '').trim();
      if (warnText && !warnings.includes(warnText)) warnings.push(warnText);
      continue;
    }

    // Detect missing secret NAMES only (never values)
    for (const sm of msg.matchAll(/\bsecrets\.([A-Z_][A-Z0-9_]*)\b/g)) {
      if (sm[1] !== 'GITHUB_TOKEN') missingSecrets.add(sm[1]);
    }
    const missingNamed = msg.match(/\b(?:missing|unset|required)\s+(?:github\s+)?secret[s]?[:\s]+([A-Z][A-Z0-9_,\s]{2,})/i);
    if (missingNamed && missingNamed[1]) {
      for (const tok of missingNamed[1].split(/[,\s]+/)) {
        if (/^[A-Z][A-Z0-9_]{2,}$/.test(tok)) missingSecrets.add(tok);
      }
    }

    if (!jobName && j) jobName = j;
    if (!stepName && s) stepName = s;

    // Skip echoed shell script lines like `echo "ERROR: ..."` or `Run ...`
    const isEchoedShellLine = /^(?:echo\s+|Run\s+|shell:\s+|env:\s*)/i.test(msg);
    if (isEchoedShellLine) continue;

    const isStrongError =
      /^(?:##\[error\]|ERROR:|FAIL\b|Error:|FATAL:|AssertionError:|TypeError:|SyntaxError:|ReferenceError:)/i.test(msg) ||
      /##\[error\]/i.test(msg);
    const isWeakError =
      /\b(error|failed|failure|fatal|exception|not found|denied|missing|exit code [1-9])\b/i.test(msg);

    if (isStrongError) {
      if (j) jobName = j;
      if (s) stepName = s;
      const cleaned = msg.replace(/^##\[error\]\s*/i, '').trim();
      if (cleaned && !strongErrorLines.includes(cleaned)) {
        strongErrorLines.push(cleaned);
      }
    } else if (isWeakError) {
      if (j) jobName = j;
      if (s) stepName = s;
      if (!weakErrorLines.includes(msg)) {
        weakErrorLines.push(msg);
      }
    } else {
      fallbackLines.push(msg);
    }
  }

  const picked = (
    strongErrorLines.length > 0
      ? strongErrorLines
      : weakErrorLines.length > 0
        ? weakErrorLines
        : fallbackLines.slice(-3)
  ).slice(0, 10);
  const summary = picked[0] || lines.slice(-1)[0] || 'Workflow run failed (no error lines extracted).';
  return {
    jobName,
    stepName,
    errorLines: picked,
    warnings,
    missingSecrets: Array.from(missingSecrets).sort(),
    summary,
  };
}

/**
 * Builds the structured "Fix in Chat" prompt for a failed GitHub Actions CI or Deploy run.
 * Includes run metadata, failing step/error lines, re-trigger instructions, and strict safety boundaries.
 * Never includes or requests secret values.
 * @param {{
 *   workflowName?: string,
 *   runId?: string | number,
 *   runUrl?: string,
 *   jobName?: string,
 *   stepName?: string,
 *   errorLines?: string[],
 *   fastCheck?: string,
 *   missingSecrets?: string[],
 *   secretsSettingsUrl?: string,
 * }} [input]
 * @returns {string}
 */
export function buildWorkflowFixInChatPrompt({
  workflowName = 'workflow',
  runId = '',
  runUrl = '',
  jobName = '',
  stepName = '',
  errorLines = [],
  fastCheck = '',
  missingSecrets = [],
  secretsSettingsUrl = '',
} = {}) {
  const cleanId = String(runId || '').trim();
  const cleanUrl = String(runUrl || '').trim();
  const headerLines = [
    `GitHub Actions run failed — please fix the root cause and re-trigger.`,
    `- **Workflow:** ${workflowName || 'workflow'}`,
    ...(cleanId ? [`- **Run ID:** \`${cleanId}\``] : []),
    ...(cleanUrl ? [`- **Run URL:** ${cleanUrl}`] : []),
    ...(jobName ? [`- **Job:** ${jobName}`] : []),
    ...(stepName ? [`- **Failing Step:** ${stepName}`] : []),
  ];

  const errBlock =
    Array.isArray(errorLines) && errorLines.length > 0
      ? `\n### Extracted Error Lines\n\`\`\`\n${errorLines.slice(0, 10).join('\n')}\n\`\`\``
      : '';

  const secretNotice =
    Array.isArray(missingSecrets) && missingSecrets.length > 0
      ? `\n### Missing Secret Names (add in GitHub Settings — never paste values in chat)\n- ${missingSecrets.join(', ')}${secretsSettingsUrl ? `\n- Link: ${secretsSettingsUrl}` : ''}`
      : '';

  const rerunCmd = cleanId
    ? `\`gh run rerun ${cleanId} --failed\``
    : `\`gh workflow run ${workflowName || '<workflow>'}\``;
  const checkInstruction = fastCheck
    ? `Run \`${fastCheck}\` after code edits`
    : 'Run the repo’s configured fast check after code edits';

  return `${headerLines.join('\n')}${errBlock}${secretNotice}

### Required Steps
1. Read and follow \`AGENTS.md\` and matching \`.agents/skills/*/SKILL.md\` before editing.
2. Fix the root cause. **NEVER read, print, or ask for secret values in chat** — if a secret is missing, stop and link the user to GitHub Settings → Secrets and variables → Actions.
3. ${checkInstruction}, commit and push to the branch (if code changed), and **re-trigger the failed workflow/job** (${rerunCmd} once prerequisites exist).
4. **STOP and ask for explicit owner approval** before modifying security approvals, hash-pinned baselines, RLS policies, coverage thresholds, or lint/TS rules.`;
}

/**
 * Pure check deciding whether the Publish popover should auto-poll GitHub Actions status.
 * Returns true only while a Staging/Production run is queued/in_progress/waiting or PR checks are pending.
 * @param {{
 *   stageRun?: { status?: string, conclusion?: string } | null,
 *   prodRun?: { status?: string, conclusion?: string } | null,
 *   ci?: { pending?: number } | null,
 * } | null | undefined} status
 * @returns {boolean}
 */
export function shouldAutoPollCiRun(status) {
  if (!status || typeof status !== 'object') return false;
  const isActive = (s) => {
    const lower = String(s || '').trim().toLowerCase();
    return Boolean(lower && lower !== 'completed');
  };
  if (isActive(status.stageRun?.status)) return true;
  if (isActive(status.prodRun?.status)) return true;
  if (Number(status.ci?.pending || 0) > 0) return true;
  return false;
}

/**
 * Formats an elapsed duration in seconds cleanly (`4s`, `1m 12s`, `2m 08s`).
 * @param {number} elapsedSec
 * @returns {string}
 */
export function formatElapsedTimer(elapsedSec) {
  const sec = Math.max(0, Math.floor(Number(elapsedSec) || 0));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

/**
 * Shared 5-state button state machine for Publish steps:
 * - `blocked`   : disabled, muted, ALWAYS includes a concise inline reason
 * - `ready`     : enabled primary CTA with clear action verb
 * - `running`   : disabled (prevents double-submit), active present-participle label + elapsed timer
 * - `succeeded` : green badge with short SHA / timestamp + optional link
 * - `failed`    : red badge with concise error reason + retry & Fix-in-Chat flags
 *
 * @param {{
 *   stepLabel: string,
 *   runningLabel: string,
 *   allowed?: boolean,
 *   blockedReason?: string,
 *   running?: boolean,
 *   elapsedSec?: number,
 *   otherStepRunning?: boolean,
 *   otherStepLabel?: string,
 *   succeeded?: boolean,
 *   succeededSha?: string,
 *   succeededAt?: string,
 *   failed?: boolean,
 *   errorReason?: string,
 *   runUrl?: string,
 * }} input
 */
export function resolvePublishButtonState({
  stepLabel,
  runningLabel,
  allowed = true,
  blockedReason = '',
  running = false,
  elapsedSec = 0,
  otherStepRunning = false,
  otherStepLabel = '',
  succeeded = false,
  succeededSha = '',
  succeededAt = '',
  failed = false,
  errorReason = '',
  runUrl = '',
}) {
  if (running) {
    const timer = formatElapsedTimer(elapsedSec);
    return {
      state: /** @type {'running'} */ ('running'),
      label: `${runningLabel} (${timer})`,
      badge: 'Running',
      disabled: true,
      reason: '',
      runUrl: String(runUrl || ''),
      canFixInChat: false,
      canRerun: false,
    };
  }
  if (otherStepRunning) {
    return {
      state: /** @type {'blocked'} */ ('blocked'),
      label: stepLabel,
      badge: 'Waiting',
      disabled: true,
      reason: otherStepLabel
        ? `Waiting for ${otherStepLabel} to finish.`
        : 'Another step is currently running in this workspace.',
      runUrl: String(runUrl || ''),
      canFixInChat: false,
      canRerun: false,
    };
  }
  if (failed) {
    return {
      state: /** @type {'failed'} */ ('failed'),
      label: 'Re-run',
      badge: 'Failed',
      disabled: !allowed,
      reason: String(errorReason || blockedReason || 'Previous run failed.').trim(),
      runUrl: String(runUrl || ''),
      canFixInChat: true,
      canRerun: allowed,
    };
  }
  if (succeeded) {
    const shortSha = String(succeededSha || '').trim().slice(0, 8);
    const badgeParts = [shortSha ? `${shortSha} ✓` : 'Done ✓'];
    if (succeededAt) badgeParts.push(String(succeededAt).trim());
    return {
      state: /** @type {'succeeded'} */ ('succeeded'),
      label: 'Re-run',
      badge: badgeParts.join(' · '),
      disabled: !allowed,
      reason: '',
      runUrl: String(runUrl || ''),
      canFixInChat: false,
      canRerun: allowed,
    };
  }
  if (!allowed) {
    return {
      state: /** @type {'blocked'} */ ('blocked'),
      label: stepLabel,
      badge: 'Locked',
      disabled: true,
      reason: String(blockedReason || 'Waiting for required prerequisite before running.').trim(),
      runUrl: String(runUrl || ''),
      canFixInChat: false,
      canRerun: false,
    };
  }
  return {
    state: /** @type {'ready'} */ ('ready'),
    label: stepLabel,
    badge: 'Ready',
    disabled: false,
    reason: '',
    runUrl: String(runUrl || ''),
    canFixInChat: false,
    canRerun: false,
  };
}

/**
 * Returns true if a shell step command queues a GitHub Actions workflow (`gh workflow run ...`)
 * whose exit code 0 only confirms queueing — NOT workflow completion.
 * @param {string} cmd
 * @returns {boolean}
 */
export function isGhWorkflowDispatchCommand(cmd) {
  return /\bgh\s+workflow\s+run\b/i.test(String(cmd || ''));
}

/**
 * Extracts a numeric GitHub Actions run ID from command stdout/stderr logs.
 * @param {string} logText
 * @returns {string}
 */
export function extractGhActionsRunId(logText) {
  const m = String(logText || '').match(/\/actions\/runs\/(\d+)/i);
  return m && m[1] ? m[1] : '';
}

/**
 * Aggregates paginated GitHub `check-runs` API pages (from `--paginate --slurp`)
 * without requiring `jq` on the host machine.
 * @param {Array<{ check_runs?: Array<{ name?: string, status?: string, conclusion?: string | null, details_url?: string }> }>} pages
 */
export function aggregatePaginatedCheckRuns(pages) {
  /** @type {Array<{ name: string, status: string, conclusion: string, detailsUrl: string }>} */
  const runs = [];
  if (!Array.isArray(pages)) return runs;
  for (const page of pages) {
    const list = Array.isArray(page?.check_runs) ? page.check_runs : [];
    for (const r of list) {
      if (!r || typeof r !== 'object') continue;
      runs.push({
        name: String(r.name || '').trim() || 'check',
        status: String(r.status || '').trim().toLowerCase(),
        conclusion: String(r.conclusion || '').trim().toLowerCase(),
        detailsUrl: String(r.details_url || '').trim(),
      });
    }
  }
  return runs;
}

/**
 * Strict lock evaluator for "Deploy to Staging".
 * Never unlocks when base CI is missing, pending, failing, required variables are missing,
 * or another mutating step is already running in this workspace.
 * @param {{
 *   baseBranch?: string,
 *   headSha?: string,
 *   checkRuns?: Array<{ name?: string, status?: string, conclusion?: string | null, detailsUrl?: string }>,
 *   missingVars?: string[],
 *   activeProcessLabel?: string,
 * }} [input]
 */
export function resolveStagingLockState({
  baseBranch = 'main',
  headSha = '',
  checkRuns = [],
  missingVars = [],
  activeProcessLabel = '',
} = {}) {
  const base = String(baseBranch || 'main').trim() || 'main';
  const shortSha = String(headSha || '').trim().slice(0, 8);
  const shaSuffix = shortSha ? ` (${shortSha})` : '';

  if (activeProcessLabel) {
    return {
      locked: true,
      state: /** @type {'blocked'} */ ('blocked'),
      reason: `Waiting for ${activeProcessLabel} to finish.`,
      failedCheckName: '',
      failedCheckUrl: '',
      done: 0,
      total: 0,
      running: 0,
    };
  }

  if (Array.isArray(missingVars) && missingVars.length > 0) {
    return {
      locked: true,
      state: /** @type {'blocked'} */ ('blocked'),
      reason: `Missing required GitHub Actions variable${missingVars.length === 1 ? '' : 's'}: ${missingVars.join(', ')}`,
      failedCheckName: '',
      failedCheckUrl: '',
      done: 0,
      total: 0,
      running: 0,
    };
  }

  const list = Array.isArray(checkRuns) ? checkRuns : [];
  if (list.length === 0) {
    return {
      locked: true,
      state: /** @type {'blocked'} */ ('blocked'),
      reason: `Waiting for ${base} CI to start…${shaSuffix}`,
      failedCheckName: '',
      failedCheckUrl: '',
      done: 0,
      total: 0,
      running: 0,
    };
  }

  const badConclusions = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure']);
  let done = 0;
  let running = 0;
  let failedCheck = null;

  for (const r of list) {
    const st = String(r?.status || '').toLowerCase();
    const conc = String(r?.conclusion || '').toLowerCase();
    if (st && st !== 'completed') {
      running += 1;
    } else {
      done += 1;
      if (!failedCheck && badConclusions.has(conc)) {
        failedCheck = r;
      }
    }
  }

  if (running > 0) {
    return {
      locked: true,
      state: /** @type {'blocked'} */ ('blocked'),
      reason: `Waiting for ${base} CI (${done}/${list.length} done, ${running} running)…`,
      failedCheckName: '',
      failedCheckUrl: '',
      done,
      total: list.length,
      running,
    };
  }

  if (failedCheck) {
    const name = String(failedCheck.name || 'check').trim();
    return {
      locked: true,
      state: /** @type {'failed'} */ ('failed'),
      reason: `Blocked — ${name} failed on ${base}`,
      failedCheckName: name,
      failedCheckUrl: String(failedCheck.detailsUrl || '').trim(),
      done,
      total: list.length,
      running: 0,
    };
  }

  return {
    locked: false,
    state: /** @type {'ready'} */ ('ready'),
    reason: `Ready to deploy${shaSuffix}`,
    failedCheckName: '',
    failedCheckUrl: '',
    done,
    total: list.length,
    running: 0,
  };
}

/**
 * Pure PR & Merge status pill formatter.
 * @param {{
 *   prNumber?: number | string,
 *   state?: 'open' | 'merging' | 'merged' | 'none',
 *   ciPassed?: boolean,
 *   done?: number,
 *   total?: number,
 *   baseBranch?: string,
 *   mergeSha?: string,
 * }} [input]
 */
export function resolvePrMergeStatusPill({
  prNumber = '',
  state = 'none',
  ciPassed = false,
  done = 0,
  total = 0,
  baseBranch = 'main',
  mergeSha = '',
} = {}) {
  const num = String(prNumber || '').replace(/^#/, '').trim();
  const labelPr = num ? `PR #${num}` : 'PR';
  const base = String(baseBranch || 'main').trim() || 'main';
  const shortSha = String(mergeSha || '').trim().slice(0, 8);

  if (state === 'merging') {
    return { tone: /** @type {'running'} */ ('running'), text: `Merging ${labelPr}…` };
  }
  if (state === 'merged') {
    return {
      tone: /** @type {'succeeded'} */ ('succeeded'),
      text: `${labelPr} merged into ${base}${shortSha ? ` (${shortSha})` : ''} ✓`,
    };
  }
  if (state === 'open') {
    if (ciPassed) {
      return { tone: /** @type {'ready'} */ ('ready'), text: `${labelPr} ready to merge ✓` };
    }
    return {
      tone: /** @type {'running'} */ ('running'),
      text: `${labelPr} open — CI running (${done}/${total})`,
    };
  }
  return { tone: /** @type {'idle'} */ ('idle'), text: '' };
}

/**
 * Builds the single workspace-scoped `activeProcess` list shown in the top "In Progress" strip.
 * @param {{
 *   pushingPr?: boolean,
 *   mergingPr?: boolean,
 *   prNumber?: number | string,
 *   baseBranch?: string,
 *   baseSha?: string,
 *   ciDone?: number,
 *   ciTotal?: number,
 *   ciRunning?: number,
 *   ciUrl?: string,
 *   stageRun?: { status?: string, url?: string, createdAt?: string, headSha?: string } | null,
 *   prodRun?: { status?: string, url?: string, createdAt?: string, headSha?: string } | null,
 *   wifRunning?: boolean,
 *   nowMs?: number,
 * }} [input]
 */
export function buildActiveProcessList({
  pushingPr = false,
  mergingPr = false,
  prNumber = '',
  baseBranch = 'main',
  baseSha = '',
  ciDone = 0,
  ciTotal = 0,
  ciRunning = 0,
  ciUrl = '',
  stageRun = null,
  prodRun = null,
  wifRunning = false,
  nowMs = Date.now(),
} = {}) {
  /** @type {Array<{ id: string, label: string, progress: string, url: string }>} */
  const items = [];
  const shortSha = String(baseSha || '').trim().slice(0, 8);
  /** @param {string | undefined} iso */
  const elapsedFor = (iso) => {
    if (!iso) return '';
    const sec = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000));
    return Number.isFinite(sec) ? formatElapsedTimer(sec) : '';
  };

  if (pushingPr) {
    items.push({ id: 'pr_push', label: 'Pushing PR', progress: 'In progress…', url: '' });
  }
  if (mergingPr) {
    items.push({
      id: 'pr_merge',
      label: prNumber ? `Merging PR #${String(prNumber).replace(/^#/, '')}` : 'Merging PR',
      progress: 'In progress…',
      url: '',
    });
  }
  if (ciRunning > 0) {
    items.push({
      id: 'base_ci',
      label: `${baseBranch} CI${shortSha ? ` (${shortSha})` : ''}`,
      progress: `${ciDone}/${ciTotal} done`,
      url: String(ciUrl || ''),
    });
  }
  if (stageRun?.status && String(stageRun.status).toLowerCase() !== 'completed') {
    items.push({
      id: 'stage_deploy',
      label: `Staging deploy${stageRun.headSha ? ` (${String(stageRun.headSha).slice(0, 8)})` : ''}`,
      progress: elapsedFor(stageRun.createdAt) || 'Running…',
      url: String(stageRun.url || ''),
    });
  }
  if (prodRun?.status && String(prodRun.status).toLowerCase() !== 'completed') {
    items.push({
      id: 'prod_deploy',
      label: `Production deploy${prodRun.headSha ? ` (${String(prodRun.headSha).slice(0, 8)})` : ''}`,
      progress: elapsedFor(prodRun.createdAt) || 'Running…',
      url: String(prodRun.url || ''),
    });
  }
  if (wifRunning) {
    items.push({ id: 'wif_setup', label: 'Keyless WIF setup', progress: 'Running…', url: '' });
  }

  return items;
}

/**
 * Returns true when a `gcloud` error requires interactive browser re-authentication.
 * @param {string} text
 * @returns {boolean}
 */
export function isGcloudReauthError(text) {
  return /(?:Reauthentication failed|invalid_grant|cannot prompt during non-interactive execution|refresh token.*expired|Reauthentication required)/i.test(
    String(text || ''),
  );
}

const SECRET_LIKE_ENV_RE =
  /(?:_SECRET$|_SECRET_|_PASSWORD$|_PASS$|_TOKEN$|_KEY$|_APIKEY$|_CREDENTIAL|_PRIVATE|DATABASE_URL|PGPASSWORD|COOKIE_SECRET|SESSION_SECRET)/i;

/**
 * Strict guardrail: returns true for any environment variable name that looks like a secret.
 * PipeGravity never reads, displays, or asks for secret values in UI or chat.
 * @param {string} name
 * @returns {boolean}
 */
export function isSecretLikeEnvName(name) {
  const clean = String(name || '').trim().toUpperCase();
  if (!clean) return true;
  return SECRET_LIKE_ENV_RE.test(clean);
}

/**
 * Parses a failed deploy log for a missing Cloud Run env var name (never secret values).
 * @param {string} rawLog
 */
export function parseMissingCloudRunEnvVar(rawLog) {
  const clean = stripLogAnsi(rawLog);
  const patterns = [
    /ERROR:\s*Missing required env(?:\s+var)?[:\s]+([A-Z][A-Z0-9_]{2,})/i,
    /Missing required environment variable[:\s]+([A-Z][A-Z0-9_]{2,})/i,
    /\benv\s+var\s+([A-Z][A-Z0-9_]{2,})\s+(?:is\s+)?(?:missing|required|not set)\b/i,
  ];
  for (const re of patterns) {
    const m = clean.match(re);
    if (m && m[1]) {
      const varName = m[1].trim().toUpperCase();
      const isSecret = isSecretLikeEnvName(varName);
      return {
        found: true,
        varName,
        isSecret,
        reason: isSecret
          ? `${varName} looks like a secret — add it directly in GitHub Settings → Secrets or Cloud Secret Manager (never in chat/UI).`
          : '',
      };
    }
  }
  return { found: false, varName: '', isSecret: false, reason: '' };
}

/**
 * Builds safe argv for `gcloud run services update --update-env-vars=<NAME>=<VALUE> --quiet`.
 * Strictly rejects secret-like names, shell metacharacters, and invalid GCP identifiers.
 * @param {{ service: string, projectId: string, region: string, name: string, value: string }} input
 */
export function buildCloudRunUpdateEnvArgs({ service, projectId, region, name, value }) {
  const cleanService = String(service || '').trim();
  const cleanProject = String(projectId || '').trim();
  const cleanRegion = String(region || '').trim();
  const cleanName = String(name || '').trim().toUpperCase();
  const cleanVal = String(value ?? '');

  if (!/^[a-z][a-z0-9-]{0,62}$/.test(cleanService)) {
    return { ok: false, args: [], error: 'Invalid Cloud Run service name.' };
  }
  if (!/^[a-z][a-z0-9-]{4,29}$/.test(cleanProject)) {
    return { ok: false, args: [], error: 'Invalid Google Cloud project ID.' };
  }
  if (!/^[a-z]+-[a-z0-9]+\d+$/.test(cleanRegion)) {
    return { ok: false, args: [], error: 'Invalid Google Cloud region.' };
  }
  if (!/^[A-Z][A-Z0-9_]{1,127}$/.test(cleanName)) {
    return { ok: false, args: [], error: 'Invalid environment variable name.' };
  }
  if (isSecretLikeEnvName(cleanName)) {
    return {
      ok: false,
      args: [],
      error: `Refusing to set secret-like variable "${cleanName}" in UI — use GitHub Settings → Secrets or Cloud Secret Manager.`,
    };
  }
  if (/[\r\n]/.test(cleanVal)) {
    return { ok: false, args: [], error: 'Env var value cannot contain newlines.' };
  }
  return {
    ok: true,
    error: '',
    args: [
      'run',
      'services',
      'update',
      cleanService,
      `--project=${cleanProject}`,
      `--region=${cleanRegion}`,
      `--update-env-vars=${cleanName}=${cleanVal}`,
      '--quiet',
    ],
  };
}

/**
 * Pure 2-step confirmation controller for Production workflow dispatch.
 * Guarantees:
 * - First click (`request`) only opens pending state, never dispatches.
 * - `confirm(currentSha)` succeeds ONCE; double-click is rejected.
 * - Changed SHA blocks and clears pending state immediately.
 */
export function createProdConfirmController() {
  /** @type {{ workflowFile: string, ref: string, remoteSha: string, workspace: string } | null} */
  let pending = null;
  let inFlight = false;

  return {
    /** @param {{ workflowFile: string, ref: string, remoteSha: string, workspace?: string }} payload */
    request(payload) {
      if (!payload || !payload.remoteSha) {
        pending = null;
        return;
      }
      pending = {
        workflowFile: String(payload.workflowFile || ''),
        ref: String(payload.ref || ''),
        remoteSha: String(payload.remoteSha || '').trim().toLowerCase(),
        workspace: String(payload.workspace || '').trim(),
      };
      inFlight = false;
    },
    cancel() {
      pending = null;
      inFlight = false;
    },
    getPending() {
      return pending ? { ...pending } : null;
    },
    /**
     * @param {string} currentSha
     * @param {string} [currentWorkspace]
     * @returns {{ allowed: boolean, expectedSha: string, reason: string }}
     */
    confirm(currentSha, currentWorkspace = '') {
      if (inFlight || !pending) {
        return { allowed: false, expectedSha: '', reason: 'No pending Production confirmation.' };
      }
      if (pending.workspace && String(currentWorkspace || '').trim() !== pending.workspace) {
        pending = null;
        inFlight = false;
        return {
          allowed: false,
          expectedSha: '',
          reason: 'Blocked: active workspace changed since confirmation was opened.',
        };
      }
      const cleanCurrent = String(currentSha || '').trim().toLowerCase();
      if (!cleanCurrent || cleanCurrent !== pending.remoteSha) {
        pending = null;
        inFlight = false;
        return {
          allowed: false,
          expectedSha: '',
          reason: 'Blocked: target commit SHA changed since confirmation was opened.',
        };
      }
      const expectedSha = pending.remoteSha;
      pending = null;
      inFlight = true;
      return { allowed: true, expectedSha, reason: '' };
    },
    finish() {
      inFlight = false;
    },
  };
}

/**
 * Industry-standard CI strategy options exposed in Settings -> GitHub.
 * Workflow file generation is handled separately (PR 4).
 */
export const CI_STRATEGY_OPTIONS = [
  {
    id: /** @type {'keep_existing'} */ ('keep_existing'),
    label: 'Keep existing',
    description: 'Use the CI workflows already in this repository.',
  },
  {
    id: /** @type {'basic'} */ ('basic'),
    label: 'Basic (lint, types, unit tests)',
    description: 'Fast checks on every pull request and base branch push.',
  },
  {
    id: /** @type {'standard'} */ ('standard'),
    label: 'Standard (+ build, secret scan)',
    description: 'Adds production build verification and secret scanning.',
  },
  {
    id: /** @type {'strict'} */ ('strict'),
    label: 'Strict (+ browser smoke, dep audit)',
    description: 'Adds browser smoke tests and dependency vulnerability audit.',
  },
];

/**
 * Parses `gh auth login --web` output to extract the one-time device code,
 * browser verification URL, and whether the `workflow` scope is requested.
 *
 * @param {string} rawText
 * @returns {{ code: string, verificationUrl: string, hasWorkflowScope: boolean }}
 */
export function parseGhDeviceLoginOutput(rawText) {
  const text = String(rawText || '').replace(/\x1b\[[0-9;]*m/g, '');
  const codeMatch = text.match(/one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i)
    || text.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/);
  const urlMatch = text.match(/https:\/\/github\.com\/login\/device[^\s)'"<>]*/i);
  return {
    code: codeMatch ? codeMatch[1].toUpperCase() : '',
    verificationUrl: urlMatch ? urlMatch[0] : '',
    hasWorkflowScope: /\bworkflow\b/i.test(text),
  };
}

/**
 * Returns a cross-platform install command and official download link for
 * `gh` (GitHub CLI) or `gcloud` (Google Cloud CLI).
 *
 * @param {'gh' | 'gcloud'} tool
 * @param {string} [platform]
 * @returns {{ tool: 'gh' | 'gcloud', label: string, command: string, url: string }}
 */
export function getCliInstallCommand(tool, platform = 'darwin') {
  const os = String(platform || '').toLowerCase();
  if (tool === 'gh') {
    if (os === 'win32') {
      return {
        tool: 'gh',
        label: 'Install GitHub CLI (Windows)',
        command: 'winget install --id GitHub.cli',
        url: 'https://cli.github.com/',
      };
    }
    if (os === 'linux') {
      return {
        tool: 'gh',
        label: 'Install GitHub CLI (Linux)',
        command: 'sudo apt install gh',
        url: 'https://github.com/cli/cli/blob/trunk/docs/install_linux.md',
      };
    }
    return {
      tool: 'gh',
      label: 'Install GitHub CLI (macOS)',
      command: 'brew install gh',
      url: 'https://cli.github.com/',
    };
  }
  if (os === 'win32') {
    return {
      tool: 'gcloud',
      label: 'Install Google Cloud CLI (Windows)',
      command: 'winget install Google.CloudSDK',
      url: 'https://cloud.google.com/sdk/docs/install#windows',
    };
  }
  if (os === 'linux') {
    return {
      tool: 'gcloud',
      label: 'Install Google Cloud CLI (Linux)',
      command: 'curl https://sdk.cloud.google.com | bash',
      url: 'https://cloud.google.com/sdk/docs/install#linux',
    };
  }
  return {
    tool: 'gcloud',
    label: 'Install Google Cloud CLI (macOS)',
    command: 'brew install --cask google-cloud-sdk',
    url: 'https://cloud.google.com/sdk/docs/install#mac',
  };
}

/**
 * Picks the single clear "next action" for the Publish popover based strictly
 * on which steps are linked and what state each step is in.
 *
 * @param {{
 *   githubConnected?: boolean,
 *   hasOpenPr?: boolean,
 *   prChecksGreen?: boolean,
 *   hasDirtyOrAhead?: boolean,
 *   stageLinked?: boolean,
 *   stageAllowed?: boolean,
 *   stageDone?: boolean,
 *   stageReason?: string,
 *   prodLinked?: boolean,
 *   prodAllowed?: boolean,
 *   prodDone?: boolean,
 *   prodReason?: string,
 * }} input
 * @returns {{
 *   id: 'connect' | 'send_pr' | 'wait_ci' | 'merge_pr' | 'deploy_stage' | 'promote_prod' | 'done',
 *   label: string,
 *   reason: string,
 *   blocked: boolean,
 * }}
 */
export function resolvePublishNextAction({
  githubConnected = false,
  hasOpenPr = false,
  prChecksGreen = false,
  hasDirtyOrAhead = false,
  stageLinked = false,
  stageAllowed = false,
  stageDone = false,
  stageReason = '',
  prodLinked = false,
  prodAllowed = false,
  prodDone = false,
  prodReason = '',
} = {}) {
  if (!githubConnected) {
    return {
      id: /** @type {'connect'} */ ('connect'),
      label: 'Connect Provider',
      reason: 'Connect GitHub to open PRs and run checks.',
      blocked: false,
    };
  }
  if (hasOpenPr && !prChecksGreen) {
    return {
      id: /** @type {'wait_ci'} */ ('wait_ci'),
      label: 'Check PR CI',
      reason: 'Waiting for required GitHub checks to pass before merging.',
      blocked: true,
    };
  }
  if (hasOpenPr && prChecksGreen) {
    return {
      id: /** @type {'merge_pr'} */ ('merge_pr'),
      label: 'Merge PR',
      reason: 'All PR checks passed. Merge to update the base branch.',
      blocked: false,
    };
  }
  if (hasDirtyOrAhead) {
    return {
      id: /** @type {'send_pr'} */ ('send_pr'),
      label: 'Send to GitHub (PR)',
      reason: 'Push your changes and open a pull request.',
      blocked: false,
    };
  }
  if (stageLinked && !stageDone) {
    if (stageAllowed) {
      return {
        id: /** @type {'deploy_stage'} */ ('deploy_stage'),
        label: 'Deploy to Staging',
        reason: 'Checks passed on this commit. Deploy to Staging next.',
        blocked: false,
      };
    }
    return {
      id: /** @type {'deploy_stage'} */ ('deploy_stage'),
      label: 'Staging blocked',
      reason: stageReason || 'Staging is blocked until its gate passes.',
      blocked: true,
    };
  }
  if (prodLinked && !prodDone) {
    if (prodAllowed) {
      return {
        id: /** @type {'promote_prod'} */ ('promote_prod'),
        label: 'Promote to Production',
        reason: 'Ready to promote this verified commit to Production.',
        blocked: false,
      };
    }
    return {
      id: /** @type {'promote_prod'} */ ('promote_prod'),
      label: 'Production blocked',
      reason: prodReason || 'Production is blocked until its gate passes.',
      blocked: true,
    };
  }
  return {
    id: /** @type {'done'} */ ('done'),
    label: 'Up to date',
    reason: 'Everything linked is current for this commit.',
    blocked: false,
  };
}

/**
 * Extracts an explicit `KEY=VALUE` push-override flag hinted by a local `pre-push` hook error.
 * 100% project-agnostic — never hardcodes any repository's env var name.
 *
 * @param {string} rawError
 * @returns {{ key: string, value: string, pair: string } | null}
 */
export function extractPrePushEnvHint(rawError) {
  const text = String(rawError || '');
  if (!text) return null;
  // Prefer explicit instructions ("Set FOO=1", "export FOO=true", "with FOO=1")
  const explicit = text.match(/(?:set|export|with|pass)\s+([A-Z][A-Z0-9_]{2,})=([A-Za-z0-9._-]+)/i);
  if (explicit) {
    return { key: explicit[1], value: explicit[2], pair: `${explicit[1]}=${explicit[2]}` };
  }
  // Fallback: any ALL_CAPS env assignment matching *ALLOW* / *PUSH* / *FORCE* / *SKIP*
  const fallback = text.match(/\b([A-Z][A-Z0-9_]*(?:ALLOW|PUSH|APPROV|ENABLE)[A-Z0-9_]*)=([A-Za-z0-9._-]+)/);
  if (fallback) {
    return { key: fallback[1], value: fallback[2], pair: `${fallback[1]}=${fallback[2]}` };
  }
  return null;
}
