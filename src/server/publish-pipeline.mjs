// SPDX-License-Identifier: Apache-2.0

/**
 * Pure, zero-dependency Publish Pipeline Resolver & Agnostic Failure Diagnostic Parser.
 * Safe to run in both Node.js (server/tests) and the MCP App browser UI bundle.
 */

const SECRET_SCRUB_PATTERNS = [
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
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /(https?:\/\/|postgres(?:ql)?:\/\/|mysql:\/\/|mongodb(?:\+srv)?:\/\/|rediss?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
];

/**
 * Scrubs live secret tokens and embedded URL credentials from commands or log tails
 * before rendering or sending to chat.
 * @param {string} rawText
 * @returns {string}
 */
export function sanitizeCommandOrLog(rawText) {
  let text = String(rawText || '');
  if (!text) return '';
  for (const regex of SECRET_SCRUB_PATTERNS) {
    if (regex.source.startsWith('(https?:')) {
      text = text.replace(regex, '$1[REDACTED]@');
    } else {
      text = text.replace(regex, '[REDACTED_SECRET]');
    }
  }
  return text;
}

/**
 * Formats a sanitized step failure log bounded to `maxChars` while preserving BOTH
 * the head (where the first root-cause/launch error appears) and the tail (final summary).
 * @param {string} rawLog
 * @param {{ headChars?: number, tailChars?: number }} [opts]
 * @returns {string}
 */
export function formatBoundedFailureLog(rawLog, { headChars = 2200, tailChars = 3800 } = {}) {
  const safe = sanitizeCommandOrLog(rawLog || '');
  const maxChars = headChars + tailChars;
  if (safe.length <= maxChars) return safe;
  return `${safe.slice(0, headChars)}\n... [middle output omitted] ...\n${safe.slice(-tailChars)}`;
}

const STEP_EXPLANATIONS = {
  fast_check: 'Runs fast static analysis (lint / typecheck) before pushing or deploying.',
  full_verify: 'Runs full test suite and production build to catch regressions locally.',
  e2e_test: 'Verifies critical user flows in a real browser against your local preview.',
  git_sync: 'Scans for secrets, commits changes, and syncs your branch to the remote.',
  deploy_stage: 'Deploys your app to an isolated Staging / Preview environment.',
  deploy_stage_fast: 'Fast-deploys incremental changes to your Staging / Preview environment.',
  stage_e2e: 'Runs end-to-end verification against the live Staging URL before Production.',
  deploy_prod: 'Manual, 2-step confirmed promotion to your live Production environment.',
  rollback_prod: 'Guarded recovery action to roll back Production to the previous healthy release.',
};

/**
 * Returns a concise, plain-English 1-line explanation of why a pipeline step runs.
 * @param {string} stepName
 * @returns {string}
 */
export function getStepWhyText(stepName) {
  return STEP_EXPLANATIONS[stepName] || 'Executes the configured workspace pipeline gate.';
}

/**
 * Computes a normalized stage-level status (`running` | `failed` | `passed` | `pending` | `optional`)
 * from a stage's step list and required flag.
 *
 * @param {Array<{ status?: string }>} stepList
 * @param {boolean} isRequired
 * @returns {'running' | 'failed' | 'passed' | 'pending' | 'optional'}
 */
function computeStageStatus(stepList, isRequired) {
  if (stepList.some((s) => s.status === 'running')) return 'running';
  if (stepList.some((s) => s.status === 'failed')) return 'failed';
  if (stepList.some((s) => s.status === 'stale')) return 'stale';
  if (stepList.length > 0 && stepList.every((s) => s.status === 'passed')) return 'passed';
  if (stepList.some((s) => s.status === 'cancelled')) return 'cancelled';
  return isRequired ? 'pending' : 'optional';
}

function latestFinishedAt(...records) {
  let best = '';
  let bestMs = 0;
  for (const r of records) {
    const iso = r?.finishedAt;
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > bestMs) {
      bestMs = ms;
      best = iso;
    }
  }
  return best;
}

/**
 * Dynamically resolves the 4-stage Release Pipeline and the guided Pre-Release step queue
 * strictly from the active workspace snapshot.
 *
 * Stage order:
 *   1. `preflight`  — Required
 *   2. `staging`    — Required before Production when Staging is configured; Optional otherwise
 *   3. `production` — Optional per session (strictly manual 2-step confirmation)
 *   4. `github`     — Optional (placed last so solo iteration is never blocked by VCS friction)
 *
 * `preReleaseSteps` ("Ship to Staging" / "Run Pre-Release") NEVER auto-pushes to GitHub by default
 * (opt-in via `options.includeGitSync: true`) and NEVER includes Production deploy or rollback.
 *
 * @param {any} snapshot
 * @param {{ useFastStageDeploy?: boolean, includeGitSync?: boolean }} [options]
 */
export function resolvePublishPipeline(snapshot, options = {}) {
  const stack = snapshot?.stack || {};
  const gates = stack.gates || {};
  const git = snapshot?.git || {};
  const envDoctor = snapshot?.envDoctor || {};
  const steps = snapshot?.steps || {};
  const cloud = stack.cloud || {};

  const primaryCheckStep = gates.fullVerify ? 'full_verify' : gates.fastCheck ? 'fast_check' : '';
  const hasChecks = Boolean(gates.fullVerify || gates.fastCheck || gates.e2eTest);

  const dirtyCount = Number(git.dirtyCount) || 0;
  const aheadCount = Number(git.aheadCount) || 0;
  const behindCount = Number(git.behindCount) || 0;
  const dirtyOrUnpushed = dirtyCount > 0 || aheadCount > 0;

  const hasStage = Boolean(gates.deployStage || gates.deployStageFast || stack.stageUrl);
  const hasProd = Boolean(gates.deployProd || stack.prodUrl || gates.rollbackProd);

  const cloudIdentityParts = [];
  if (cloud.gcpAccount) cloudIdentityParts.push(cloud.gcpAccount);
  if (cloud.gcpProjectId) cloudIdentityParts.push(cloud.gcpProjectId);
  if (cloud.gcpRegion) cloudIdentityParts.push(cloud.gcpRegion);
  const cloudIdentityLabel = cloudIdentityParts.join(' · ');

  // Stage 1 — Preflight & Quality Gate (Always Required)
  const preflightSteps = [];
  if (primaryCheckStep) {
    preflightSteps.push({
      id: primaryCheckStep,
      label: primaryCheckStep === 'full_verify' ? 'Verify & Build' : 'Lint & Typecheck',
      command: sanitizeCommandOrLog(primaryCheckStep === 'full_verify' ? gates.fullVerify : gates.fastCheck),
      type: 'auto',
      status: steps[primaryCheckStep]?.status || 'idle',
      durationMs: steps[primaryCheckStep]?.durationMs,
      why: getStepWhyText(primaryCheckStep),
    });
  }
  if (gates.e2eTest) {
    preflightSteps.push({
      id: 'e2e_test',
      label: 'Playwright E2E',
      command: sanitizeCommandOrLog(gates.e2eTest),
      type: 'auto',
      status: steps.e2e_test?.status || 'idle',
      durationMs: steps.e2e_test?.durationMs,
      why: getStepWhyText('e2e_test'),
    });
  }
  const preflight = {
    id: 'preflight',
    number: 1,
    title: 'Preflight & Quality Gate',
    subtitle: 'Verifies code health, tests, and secrets before pushing or deploying.',
    visible: Boolean(hasChecks || envDoctor.hasExample),
    configured: Boolean(hasChecks),
    required: true,
    requirementLabel: 'Required',
    autoRunnable: Boolean(primaryCheckStep || gates.e2eTest),
    status: computeStageStatus(preflightSteps, true),
    lastFinishedAt: latestFinishedAt(steps[primaryCheckStep], steps.e2e_test),
    steps: preflightSteps,
    badges: {
      secretSafe: true,
      envHealthy: envDoctor.healthy !== false,
      envMissingCount: Array.isArray(envDoctor.missingKeys) ? envDoctor.missingKeys.length : 0,
    },
  };

  // Stage 2 — Staging Deployment & Live Verification (Required before Prod when configured; Optional otherwise)
  const activeStageDeployStep =
    options.useFastStageDeploy && gates.deployStageFast
      ? 'deploy_stage_fast'
      : gates.deployStage
        ? 'deploy_stage'
        : gates.deployStageFast
          ? 'deploy_stage_fast'
          : '';
  const stagingSteps = [];
  if (activeStageDeployStep) {
    stagingSteps.push({
      id: activeStageDeployStep,
      label: activeStageDeployStep === 'deploy_stage_fast' ? 'Fast Deploy Staging' : 'Deploy to Stage',
      command: sanitizeCommandOrLog(
        activeStageDeployStep === 'deploy_stage_fast' ? gates.deployStageFast : gates.deployStage,
      ),
      type: 'auto',
      status: steps[activeStageDeployStep]?.status || steps.deploy_stage?.status || 'idle',
      durationMs: steps[activeStageDeployStep]?.durationMs ?? steps.deploy_stage?.durationMs,
      why: getStepWhyText(activeStageDeployStep),
    });
  }
  if (gates.stageE2e) {
    stagingSteps.push({
      id: 'stage_e2e',
      label: 'Verify Staging (E2E)',
      command: sanitizeCommandOrLog(gates.stageE2e),
      type: 'auto',
      status: steps.stage_e2e?.status || 'idle',
      durationMs: steps.stage_e2e?.durationMs,
      why: getStepWhyText('stage_e2e'),
    });
  }

  const staging = {
    id: 'staging',
    number: 2,
    title: 'Staging Deployment & Live Verification',
    subtitle: 'Deploys to an isolated preview environment and verifies it live before Production.',
    visible: hasStage,
    configured: hasStage,
    required: hasStage,
    requirementLabel: hasStage ? 'Required before Prod' : 'Optional',
    autoRunnable: Boolean(activeStageDeployStep || gates.stageE2e),
    status: computeStageStatus(stagingSteps, hasStage),
    lastFinishedAt: latestFinishedAt(steps[activeStageDeployStep], steps.deploy_stage, steps.stage_e2e),
    hasFastToggle: Boolean(gates.deployStage && gates.deployStageFast),
    activeDeployStep: activeStageDeployStep,
    stageUrl: stack.stageUrl || '',
    cloudIdentityLabel,
    steps: stagingSteps,
    deployPassed: Boolean(
      steps.deploy_stage?.status === 'passed' || steps.deploy_stage_fast?.status === 'passed',
    ),
    e2ePassed: Boolean(steps.stage_e2e?.status === 'passed'),
  };

  // Stage 3 — Production Deployment & Guarded Rollback (Optional per session; STRICTLY MANUAL)
  const prodStatus =
    steps.deploy_prod?.status === 'running' || steps.rollback_prod?.status === 'running'
      ? 'running'
      : steps.deploy_prod?.status === 'failed' || steps.rollback_prod?.status === 'failed'
        ? 'failed'
        : steps.deploy_prod?.status === 'stale'
          ? 'stale'
          : steps.deploy_prod?.status === 'cancelled' || steps.rollback_prod?.status === 'cancelled'
            ? 'cancelled'
            : steps.deploy_prod?.status === 'passed'
              ? 'passed'
              : 'optional';
  const production = {
    id: 'production',
    number: 3,
    title: 'Production Deployment & Guarded Rollback',
    subtitle: 'Manual, 2-step confirmed promotion to your live Production environment.',
    visible: hasProd,
    configured: hasProd,
    required: false,
    requirementLabel: 'Optional',
    autoRunnable: false, // NEVER auto-triggered
    requiresManualConfirm: true,
    prodUrl: stack.prodUrl || '',
    deployCommand: sanitizeCommandOrLog(gates.deployProd || ''),
    rollbackCommand: sanitizeCommandOrLog(gates.rollbackProd || ''),
    cloudIdentityLabel,
    dirtyOrUnpushed: Boolean(git.isRepo && dirtyOrUnpushed),
    status: prodStatus,
    lastFinishedAt: latestFinishedAt(steps.deploy_prod, steps.rollback_prod),
    stageE2ePassed: Boolean(steps.stage_e2e?.status === 'passed'),
    checksPassed: Boolean(
      steps.full_verify?.status === 'passed' || steps.fast_check?.status === 'passed',
    ),
    stagePassed: Boolean(
      steps.deploy_stage?.status === 'passed' || steps.deploy_stage_fast?.status === 'passed',
    ),
  };

  // Stage 4 — GitHub Upload & Sync (Optional, placed last so solo iteration isn't blocked)
  const hostType = git.remoteHostType || (git.remoteUrl ? 'github' : 'none');
  const totalBehind = Math.max(behindCount, Number(git.baseBehindCount) || 0);
  const githubStatus =
    steps.git_sync?.status === 'running'
      ? 'running'
      : steps.git_sync?.status === 'failed'
        ? 'failed'
        : steps.git_sync?.status === 'cancelled'
          ? 'cancelled'
          : git.isRepo && git.remoteUrl && !dirtyOrUnpushed && totalBehind === 0
            ? 'passed'
            : 'optional';
  const github = {
    id: 'github',
    number: 4,
    title:
      hostType === 'gitlab'
        ? 'GitLab Upload & Sync'
        : hostType === 'bitbucket'
          ? 'Bitbucket Upload & Sync'
          : hostType === 'generic'
            ? 'Git Remote Sync'
            : 'GitHub Upload & Sync',
    subtitle: 'Keeps your branch backed up and ready for review or deployment.',
    visible: Boolean(git.isRepo && git.remoteUrl),
    configured: Boolean(git.isRepo && git.remoteUrl),
    initialized: Boolean(git.isRepo),
    required: false,
    requirementLabel: 'Optional',
    autoRunnable: Boolean(git.isRepo && git.remoteUrl && dirtyOrUnpushed),
    hostType,
    branch: git.branch || '',
    defaultBranch: stack.baseBranch || git.defaultBranch || 'main',
    dirtyCount,
    aheadCount,
    behindCount,
    dirtyOrUnpushed,
    githubAccount: stack.githubAccount || git.ghLogin || '',
    status: githubStatus,
    lastFinishedAt: latestFinishedAt(steps.git_sync),
  };

  // Guided Pre-Release Queue ("Ship to Staging" / "Run Pre-Release")
  // Chains ONLY configured local checks + Staging verification by default.
  // Never silently pushes unverified code to GitHub (opt-in only) and NEVER triggers Production.
  const preReleaseSteps = [];
  if (primaryCheckStep) preReleaseSteps.push(primaryCheckStep);
  if (gates.e2eTest) preReleaseSteps.push('e2e_test');
  if (activeStageDeployStep) preReleaseSteps.push(activeStageDeployStep);
  if (gates.stageE2e && (activeStageDeployStep || stack.stageUrl)) preReleaseSteps.push('stage_e2e');
  if (options.includeGitSync === true && git.isRepo && git.remoteUrl && dirtyOrUnpushed) {
    preReleaseSteps.push('git_sync');
  }

  return {
    stages: [preflight, staging, production, github],
    preflight,
    staging,
    production,
    github,
    stage1: preflight,
    stage2: staging,
    stage3: production,
    stage4: github,
    preReleaseSteps,
    preReleaseLabel: activeStageDeployStep ? 'Ship to Staging' : 'Run Pre-Release',
  };
}

/**
 * Computes default collapsed/expanded state for all 4 Publish stages so the narrow
 * Side Pane stays compact: all stages start closed by default (users open any stage
 * explicitly via its header toggle, while live/failed logs appear in the bottom console).
 *
 * @param {ReturnType<typeof resolvePublishPipeline>} _pipeline
 * @returns {{ preflight: boolean, staging: boolean, production: boolean, github: boolean }}
 */
export function resolveDefaultStageExpanded(_pipeline) {
  return {
    preflight: false,
    staging: false,
    production: false,
    github: false,
  };
}

/**
 * Extracts a concise, secret-safe failure summary (1–3 high-signal lines) from a failing
 * pipeline step's stdout/stderr: first failing Playwright/Vitest test name, HTTP/assertion
 * mismatch (`Expected: 200 / Received: 403`), webServer timeout, or first Error line.
 *
 * @param {string} rawLog
 * @returns {string}
 */
export function extractFailureHighlight(rawLog) {
  const safeLog = sanitizeCommandOrLog(rawLog || '');
  if (!safeLog.trim()) return '';

  const lines = safeLog
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l.length > 0 &&
        !/^\[(?:FAILED|PASSED|CANCELLED)\s*·/.test(l) &&
        !/^\[target\]\s+/.test(l) &&
        !/^\$\s+/.test(l) &&
        !/^Running\s+\d+\s+test/i.test(l) &&
        !/not wrapped in act\(/i.test(l) &&
        !/\b(?:NO_COLOR|FORCE_COLOR)\b.*(?:ignored|warning|conflict)/i.test(l) &&
        !/The ['"]?(?:NO_COLOR|FORCE_COLOR)['"]? env/i.test(l),
    );

  const picked = [];
  const pushUnique = (line) => {
    const clean = line.replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const bounded = clean.length > 180 ? `${clean.slice(0, 177)}...` : clean;
    if (!picked.includes(bounded)) picked.push(bounded);
  };

  // 1. First failing Playwright / Vitest / Jest test header
  const failingTestLine = lines.find(
    (l) =>
      /^\d+\)\s+\[[^\]]+\]\s*[›>]/.test(l) ||
      /^[✘×✕]\s+/.test(l) ||
      /^FAIL\s+\S+/.test(l),
  );
  if (failingTestLine) pushUnique(failingTestLine);

  // 2. WebServer timeout or connection refusal
  const serverErrLine = lines.find((l) =>
    /timed out waiting.*webserver|err_connection_refused|econnrefused|net::err_|timeouterror:/i.test(l),
  );
  if (serverErrLine) pushUnique(serverErrLine);

  // 3. Expected / Received mismatch (inline or adjacent two-line Playwright/Vitest format)
  const inlineExpect = lines.find((l) =>
    /expected\b.*\breceived\b|expected\s+\d{3}.*\b\d{3}\b/i.test(l),
  );
  if (inlineExpect) {
    pushUnique(inlineExpect);
  } else {
    const expIdx = lines.findIndex((l) => /^Expected(?:\s+\w+)?:\s*\S+/i.test(l));
    if (expIdx >= 0) {
      const recLine = lines
        .slice(expIdx + 1, expIdx + 4)
        .find((l) => /^Received(?:\s+\w+)?:\s*\S+/i.test(l));
      if (recLine) {
        pushUnique(`${lines[expIdx]} · ${recLine}`);
      } else {
        pushUnique(lines[expIdx]);
      }
    }
  }

  // 4. First Error / AssertionError / TypeScript error line if we still have room
  if (picked.length < 2) {
    const errLine = lines.find(
      (l) =>
        /^(?:Error|AssertionError|TypeError|SyntaxError|ReferenceError):/i.test(l) ||
        /\berror TS\d{4}:/i.test(l) ||
        /^Error:\s*expect\(/i.test(l) ||
        /Timed out \d+ms waiting for expect/i.test(l),
    );
    if (errLine) pushUnique(errLine);
  }

  // 5. Fallback: last meaningful non-separator line
  if (picked.length === 0) {
    const fallback = [...lines]
      .reverse()
      .find((l) => !/^[-─━=⎯]+$/.test(l) && l.length >= 6);
    if (fallback) pushUnique(fallback);
  }

  return picked.slice(0, 3).join('\n');
}

/**
 * Detects whether a local `e2e_test` failure looks like a remote backend / API mismatch
 * (for example, an endpoint or schema change not yet deployed to Staging).
 * 100% project-agnostic and secret-safe.
 *
 * @param {string} rawLog
 * @returns {boolean}
 */
export function isRemoteBackendMismatch(rawLog) {
  const safe = sanitizeCommandOrLog(rawLog || '');
  if (!safe) return false;
  return (
    /\/api\/[^\s'")]*[\s\S]{0,120}(?:\b(?:404|405|500|501|502|503|409|422)\b|not found|method not allowed|internal server error|bad gateway|service unavailable)/i.test(
      safe,
    ) ||
    /(?:expected|status(?:\s+code)?|received)[^\n]{0,40}\b(?:404|405|501|502|503)\b/i.test(safe) ||
    /\b(?:api|backend|endpoint|route|schema|migration|contract)\s+(?:mismatch|not\s+found|missing|out\s+of\s+date|not\s+deployed)\b/i.test(
      safe,
    ) ||
    /\b(?:unknown field|cannot query field|missing column|no such table|relation .+ does not exist)\b/i.test(
      safe,
    ) ||
    /\bcors\b.*\b(?:blocked|error|policy|header)\b/i.test(safe)
  );
}

/**
 * Agnostically inspects failing step stderr/stdout for high-frequency root causes
 * and returns a concise, secret-safe plain-English diagnosis + suggested fix.
 *
 * @param {string} rawLog
 * @param {{ step?: string, command?: string, targetUrl?: string }} [context]
 * @returns {{ category: string, title: string, explanation: string, suggestion: string, highlight: string, suggestDeployStageFirst?: boolean }}
 */
export function diagnoseStepFailure(rawLog, context = {}) {
  const safeLog = sanitizeCommandOrLog(rawLog || '');
  const lower = safeLog.toLowerCase();
  const highlight = extractFailureHighlight(safeLog);
  const targetNote = context.targetUrl ? ` against ${sanitizeCommandOrLog(context.targetUrl)}` : '';
  const suggestDeployStageFirst =
    context.step === 'e2e_test' && isRemoteBackendMismatch(safeLog);

  // 1. Secret scanner block
  if (/secret scanner blocked/i.test(safeLog)) {
    return {
      category: 'secret_blocked',
      title: 'Secret Scanner Blocked Push',
      explanation: 'A sensitive file or live credential token was detected in your workspace changes.',
      suggestion: 'Move secrets into a gitignored `.env` file, remove them from tracked files, and retry.',
      highlight,
    };
  }

  // 2. Missing Playwright browser executable
  if (
    /executable doesn['’]t exist/i.test(safeLog) ||
    /please run the following command to download new browsers/i.test(safeLog) ||
    /npx playwright install/i.test(safeLog) ||
    (/browsertype\.launch/i.test(safeLog) && /failed to launch|enoent/i.test(safeLog))
  ) {
    return {
      category: 'playwright_browser_missing',
      title: 'Playwright Browser Missing',
      explanation: 'The browser needed for automated visual checks is not installed yet.',
      suggestion: 'Click "Fix in Chat" to install it automatically, then re-run this check.',
      highlight,
    };
  }

  // 3. Preview / WebServer unreachable or timed out
  if (
    /timed out waiting.*webserver/i.test(safeLog) ||
    /err_connection_refused|econnrefused/i.test(safeLog)
  ) {
    return {
      category: 'server_unreachable',
      title: 'Preview or Test Server Unreachable',
      explanation: `The test runner could not connect to the target server${targetNote} (timed out or connection refused).`,
      suggestion:
        'Start Live Preview or verify your dev/preview server & `PLAYWRIGHT_BASE_URL` port in Settings (⚙) → General.',
      highlight,
    };
  }

  // 3b. Transient cutover / network / DNS flake (distinct from real app assertions)
  if (
    /\[cutover_timeout\]/i.test(safeLog) ||
    /readiness check timed out/i.test(safeLog) ||
    /\b(?:econnreset|enotfound|etimedout|eai_again|socket hang up|net::err_network_changed|net::err_connection_reset|net::err_connection_closed)\b/i.test(
      safeLog,
    ) ||
    /\b(?:http|status(?:\s+code)?)\s*(?:502|503|504)\b/i.test(safeLog) ||
    /\breceived:\s*(?:502|503|504)\b/i.test(safeLog)
  ) {
    return {
      category: 'transient_network',
      title: 'Transient Cutover or Network Flake',
      explanation: `The target${targetNote} returned a temporary gateway/network error (502/503/504, reset, or DNS timeout) instead of a clear app assertion failure.`,
      suggestion: 'Wait a few seconds for cold start or revision cutover to settle, then click "Re-run".',
      highlight,
    };
  }

  // 4. Missing or expired CLI / cloud / GitHub authentication
  // Note: match uppercase gRPC/GCP `UNAUTHENTICATED` or explicit CLI/API auth errors only —
  // never match lowercase "unauthenticated" inside Playwright/Vitest test titles!
  if (
    /\bUNAUTHENTICATED\b/.test(safeLog) ||
    /reauthentication (?:required|failed)|invalid_grant|token has been expired or revoked|http 401|\bPERMISSION_DENIED\b|not logged in|please run.*gcloud auth login|please run.*firebase login|gh auth login|gcloud auth login|authentication failed for/i.test(
      safeLog,
    )
  ) {
    return {
      category: 'auth_error',
      title: 'Authentication Required or Expired',
      explanation: 'The CLI tool rejected credentials or your local sign-in token has expired.',
      suggestion:
        'Re-authenticate your account in Settings (⚙) → Hosting or GitHub (never mutates global accounts) and retry.',
      highlight,
    };
  }

  // 5. Dirty git tree / merge conflict / non-fast-forward push
  if (
    /conflict \(|unmerged files|fix conflicts and then commit|would be overwritten by (?:merge|checkout)|working tree is not clean|dirty working tree|non-fast-forward|failed to push some refs|cannot pull with rebase/i.test(
      safeLog,
    )
  ) {
    return {
      category: 'git_state',
      title: 'Git Working Tree or Branch Conflict',
      explanation: 'Local uncommitted edits or diverging remote commits prevented Git from completing cleanly.',
      suggestion: 'Save a checkpoint in History (↺), sync/rebase your branch, or resolve conflicts in chat.',
      highlight,
    };
  }

  // 6. Port already in use
  if (/eaddrinuse|address already in use/i.test(safeLog)) {
    return {
      category: 'port_in_use',
      title: 'Local Port Already in Use',
      explanation: 'Another running process is already listening on the configured local port.',
      suggestion: 'Stop the conflicting server or change the Preview Port in Settings (⚙) → General.',
      highlight,
    };
  }

  // 7. Playwright / E2E Test Assertion Failure
  if (
    /\d+\)\s+\[[^\]]+\]\s*[›>]/.test(safeLog) ||
    /[✘×]\s+\d+\s+/.test(safeLog) ||
    /Error:\s*expect\(/i.test(safeLog) ||
    /Timed out \d+ms waiting for expect/i.test(safeLog) ||
    (/Expected(?:\s+\w+)?:\s*\S+/i.test(safeLog) && /Received(?:\s+\w+)?:\s*\S+/i.test(safeLog))
  ) {
    return {
      category: 'e2e_failed',
      title: 'E2E Test Assertion Failed',
      explanation: suggestDeployStageFirst
        ? 'Your live Preview server still has an older version or returned a backend error.'
        : `One or more browser test assertions failed${targetNote}.`,
      suggestion: suggestDeployStageFirst
        ? 'Your live Preview server still has an older version. Click "Deploy Fix to Preview" to update it, then re-check.'
        : 'Review the extracted failure summary below or click "Fix in Chat" to fix the root cause.',
      highlight,
      ...(suggestDeployStageFirst ? { suggestDeployStageFirst: true } : {}),
    };
  }

  // 7b. Prettier / format:check formatting-only failure (1-click auto-fix candidate)
  const hasRealTestOrTypeFailure =
    /\berror ts\d{4}:/i.test(safeLog) ||
    /\bassertionerror\b/i.test(safeLog) ||
    /\bfail\s+\S+\.(?:test|spec)\./i.test(safeLog) ||
    /\d+\)\s+\[[^\]]+\]\s*[›>]/.test(safeLog);
  if (
    !hasRealTestOrTypeFailure &&
    /forgot to run prettier|code style issues found|run prettier with --write|prettier --check|format:check/i.test(
      safeLog,
    )
  ) {
    return {
      category: 'format_failed',
      title: 'Code Formatting Issues (Prettier)',
      explanation: 'Only code formatting differs from Prettier rules — no logic or test failures were detected.',
      suggestion: 'Click "Format & Fix" to auto-format your files, then re-run the check.',
      highlight,
    };
  }

  // 8. Lint / TypeScript / Unit Test assertion failures
  if (
    /\berror ts\d{4}:/i.test(safeLog) ||
    /\bassertionerror\b/i.test(safeLog) ||
    /\bfail\s+\S+\.(?:test|spec)\./i.test(safeLog) ||
    (lower.includes('eslint') && /\berror\b/i.test(safeLog)) ||
    (lower.includes('biome') && /\berror\b/i.test(safeLog))
  ) {
    return {
      category: 'check_failed',
      title: 'Code Check or Test Failed',
      explanation: 'One or more lint, typecheck, or automated test assertions did not pass.',
      suggestion: 'Inspect the highlighted lines below or click "Fix in Chat" to resolve the root cause.',
      highlight,
    };
  }

  // 9. Generic fallback
  const stepLabel = context.step ? `Step \`${context.step}\`` : 'This pipeline step';
  return {
    category: 'command_failed',
    title: 'Pipeline Step Exited with Error',
    explanation: suggestDeployStageFirst
      ? 'Your live Preview server still has an older version or returned a backend error.'
      : `${stepLabel} exited with a non-zero status code${targetNote}.`,
    suggestion: suggestDeployStageFirst
      ? 'Your live Preview server still has an older version. Click "Deploy Fix to Preview" to update it, then re-check.'
      : 'Review the sanitized log tail below or click "Fix in Chat" for guided troubleshooting.',
    highlight,
    ...(suggestDeployStageFirst ? { suggestDeployStageFirst: true } : {}),
  };
}
