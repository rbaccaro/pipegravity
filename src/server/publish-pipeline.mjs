// SPDX-License-Identifier: AGPL-3.0-only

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
  openspec_validate: 'Validates OpenSpec proposals and domain specs against project rules.',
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
 * Dynamically resolves the 4-stage Release Pipeline and the guided Pre-Release step queue
 * strictly from the active workspace snapshot. Production is NEVER included in `preReleaseSteps`.
 *
 * @param {any} snapshot
 * @param {{ useFastStageDeploy?: boolean }} [options]
 */
export function resolvePublishPipeline(snapshot, options = {}) {
  const stack = snapshot?.stack || {};
  const gates = stack.gates || {};
  const git = snapshot?.git || {};
  const openspec = snapshot?.openspec || {};
  const envDoctor = snapshot?.envDoctor || {};
  const steps = snapshot?.steps || {};
  const cloud = stack.cloud || {};

  const primaryCheckStep = gates.fullVerify ? 'full_verify' : gates.fastCheck ? 'fast_check' : '';
  const hasChecks = Boolean(gates.fullVerify || gates.fastCheck || gates.e2eTest);
  const hasOpenSpecValidate = Boolean(openspec.initialized && openspec.validateCommand);
  const openTasksCount = Array.isArray(openspec.activeChanges)
    ? openspec.activeChanges.reduce(
        (acc, ch) => acc + Math.max(0, (Number(ch.tasksTotal) || 0) - (Number(ch.tasksDone) || 0)),
        0,
      )
    : 0;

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

  // Stage 1 — Preflight & Quality Gate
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
  if (hasOpenSpecValidate) {
    preflightSteps.push({
      id: 'openspec_validate',
      label: 'Validate Specs',
      command: sanitizeCommandOrLog(openspec.validateCommand),
      type: 'optional',
      status: steps.openspec_validate?.status || 'idle',
      durationMs: steps.openspec_validate?.durationMs,
      why: getStepWhyText('openspec_validate'),
    });
  }

  const stage1 = {
    id: 'preflight',
    number: 1,
    title: 'Preflight & Quality Gate',
    subtitle: 'Verifies code health, tests, and secrets before pushing or deploying.',
    visible: Boolean(hasChecks || hasOpenSpecValidate || envDoctor.hasExample || openTasksCount > 0),
    configured: Boolean(hasChecks || hasOpenSpecValidate),
    autoRunnable: Boolean(primaryCheckStep || gates.e2eTest),
    steps: preflightSteps,
    badges: {
      secretSafe: true,
      envHealthy: envDoctor.healthy !== false,
      envMissingCount: Array.isArray(envDoctor.missingKeys) ? envDoctor.missingKeys.length : 0,
      openTasksCount,
    },
  };

  // Stage 2 — GitHub Upload & Sync
  const hostType = git.remoteHostType || (git.remoteUrl ? 'github' : 'none');
  const stage2 = {
    id: 'github',
    number: 2,
    title:
      hostType === 'gitlab'
        ? 'GitLab Upload & Sync'
        : hostType === 'bitbucket'
          ? 'Bitbucket Upload & Sync'
          : hostType === 'generic'
            ? 'Git Remote Sync'
            : 'GitHub Upload & Sync',
    subtitle: 'Keeps your branch backed up and ready for review or deployment.',
    visible: true,
    configured: Boolean(git.isRepo && git.remoteUrl),
    initialized: Boolean(git.isRepo),
    autoRunnable: Boolean(git.isRepo && git.remoteUrl && dirtyOrUnpushed),
    hostType,
    branch: git.branch || '',
    defaultBranch: stack.baseBranch || git.defaultBranch || 'main',
    dirtyCount,
    aheadCount,
    behindCount,
    dirtyOrUnpushed,
    githubAccount: stack.githubAccount || git.ghLogin || '',
    status: steps.git_sync?.status || (git.isRepo && git.remoteUrl && !dirtyOrUnpushed ? 'passed' : 'idle'),
  };

  // Stage 3 — Staging Deployment & Live Verification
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

  const stage3 = {
    id: 'staging',
    number: 3,
    title: 'Staging Deployment & Live Verification',
    subtitle: 'Deploys to an isolated preview environment and verifies it live before Production.',
    visible: hasStage,
    configured: hasStage,
    autoRunnable: Boolean(activeStageDeployStep || gates.stageE2e),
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

  // Stage 4 — Production Deployment & Guarded Rollback (STRICTLY MANUAL)
  const stage4 = {
    id: 'production',
    number: 4,
    title: 'Production Deployment & Guarded Rollback',
    subtitle: 'Manual, 2-step confirmed promotion to your live Production environment.',
    visible: hasProd,
    configured: hasProd,
    autoRunnable: false, // NEVER auto-triggered
    requiresManualConfirm: true,
    prodUrl: stack.prodUrl || '',
    deployCommand: sanitizeCommandOrLog(gates.deployProd || ''),
    rollbackCommand: sanitizeCommandOrLog(gates.rollbackProd || ''),
    cloudIdentityLabel,
    status: steps.deploy_prod?.status || 'idle',
    stageE2ePassed: Boolean(steps.stage_e2e?.status === 'passed'),
    checksPassed: Boolean(
      steps.full_verify?.status === 'passed' || steps.fast_check?.status === 'passed',
    ),
    stagePassed: Boolean(
      steps.deploy_stage?.status === 'passed' || steps.deploy_stage_fast?.status === 'passed',
    ),
  };

  // Guided Pre-Release Queue ("Ship to Staging" / "Run Pre-Release")
  // Chains ONLY configured non-production stages and ALWAYS pauses before Stage 4.
  const preReleaseSteps = [];
  if (primaryCheckStep) preReleaseSteps.push(primaryCheckStep);
  if (gates.e2eTest) preReleaseSteps.push('e2e_test');
  if (git.isRepo && git.remoteUrl && dirtyOrUnpushed) preReleaseSteps.push('git_sync');
  if (activeStageDeployStep) preReleaseSteps.push(activeStageDeployStep);
  if (gates.stageE2e && (activeStageDeployStep || stack.stageUrl)) preReleaseSteps.push('stage_e2e');

  return {
    stages: [stage1, stage2, stage3, stage4],
    stage1,
    stage2,
    stage3,
    stage4,
    preReleaseSteps,
    preReleaseLabel: activeStageDeployStep ? 'Ship to Staging' : 'Run Pre-Release',
  };
}

/**
 * Agnostically inspects failing step stderr/stdout for high-frequency root causes
 * and returns a concise, secret-safe plain-English diagnosis + suggested fix.
 *
 * @param {string} rawLog
 * @param {{ step?: string, command?: string }} [context]
 * @returns {{ category: string, title: string, explanation: string, suggestion: string }}
 */
export function diagnoseStepFailure(rawLog, context = {}) {
  const safeLog = sanitizeCommandOrLog(rawLog || '');
  const lower = safeLog.toLowerCase();

  // 1. Secret scanner block
  if (/secret scanner blocked/i.test(safeLog)) {
    return {
      category: 'secret_blocked',
      title: 'Secret Scanner Blocked Push',
      explanation: 'A sensitive file or live credential token was detected in your workspace changes.',
      suggestion: 'Move secrets into a gitignored `.env` file, remove them from tracked files, and retry.',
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
      title: 'Playwright Browser Binary Missing',
      explanation: 'Playwright could not find the Chromium browser binary required to run E2E tests.',
      suggestion: 'Run `npx playwright install chromium` in your workspace and re-run the step.',
    };
  }

  // 3. Missing or expired CLI / cloud / GitHub authentication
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
    };
  }

  // 4. Dirty git tree / merge conflict / non-fast-forward push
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
    };
  }

  // 5. Port already in use
  if (/eaddrinuse|address already in use/i.test(safeLog)) {
    return {
      category: 'port_in_use',
      title: 'Local Port Already in Use',
      explanation: 'Another running process is already listening on the configured local port.',
      suggestion: 'Stop the conflicting server or change the Preview Port in Settings (⚙) → General.',
    };
  }

  // 6. Lint / TypeScript / Test assertion failures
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
    };
  }

  // 7. Generic fallback
  const stepLabel = context.step ? `Step \`${context.step}\`` : 'This pipeline step';
  return {
    category: 'command_failed',
    title: 'Pipeline Step Exited with Error',
    explanation: `${stepLabel} exited with a non-zero status code.`,
    suggestion: 'Review the sanitized log tail below or click "Fix in Chat" for guided troubleshooting.',
  };
}
