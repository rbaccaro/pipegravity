// SPDX-License-Identifier: Apache-2.0
/**
 * Single pure, deterministic Publish / Release pipeline state machine.
 * Zero runtime dependencies, 100% project-agnostic.
 *
 * Derives every step's `status`, `enabled`, primary CTA, secondary CTA, and
 * exact 1-line inline `reason` strictly from live ground truth — never from
 * optimistic local flags or "clicked in this session" assumptions.
 */

/**
 * @typedef {'idle' | 'blocked' | 'waiting' | 'running' | 'passed' | 'up_to_date' | 'failed'} ReleaseStepStatus
 */

/**
 * @typedef {{
 *   id: 'local_checks' | 'pr' | 'target_ci' | 'deploy_stage' | 'stage_e2e' | 'deploy_prod' | 'rollback_prod',
 *   label: string,
 *   status: ReleaseStepStatus,
 *   badge: string,
 *   enabled: boolean,
 *   primaryCta: string,
 *   secondaryCta?: string,
 *   reason: string,
 *   requiresConfirm?: boolean,
 *   runId?: string,
 *   runUrl?: string,
 *   targetSha?: string,
 *   imageDigest?: string,
 * }} ReleaseStepState
 */

/**
 * Shortens a git SHA or image digest cleanly for display.
 * @param {string} val
 * @returns {string}
 */
export function shortSha(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.startsWith('sha256:')) return `sha256:${s.slice(7, 15)}`;
  const atIdx = s.indexOf('@sha256:');
  if (atIdx !== -1) return `sha256:${s.slice(atIdx + 8, atIdx + 16)}`;
  return s.slice(0, 7);
}

/**
 * Bare 8-char digest hex (strips `sha256:` prefix for concise prose like `8f6ccaea → 46a83228`).
 * @param {string} val
 * @returns {string}
 */
export function bareShortId(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.startsWith('sha256:')) return s.slice(7, 15);
  const atIdx = s.indexOf('@sha256:');
  if (atIdx !== -1) return s.slice(atIdx + 8, atIdx + 16);
  return s.slice(0, 7);
}

/**
 * Checks whether a GitHub Actions workflow run is still queued/running.
 * @param {{ status?: string } | null | undefined} run
 * @returns {boolean}
 */
export function isActiveRemoteRun(run) {
  const st = String(run?.status || '').trim().toLowerCase();
  return st === 'queued' || st === 'in_progress' || st === 'waiting' || st === 'pending';
}

/**
 * Compares two deployed revisions (prefers image digest when both exist, falls back to commit SHA).
 * @param {{ sha?: string, digest?: string }} a
 * @param {{ sha?: string, digest?: string }} b
 * @returns {boolean}
 */
export function revisionsMatch(a, b) {
  const da = String(a?.digest || '').trim().toLowerCase();
  const db = String(b?.digest || '').trim().toLowerCase();
  if (da && db) return da === db;
  const sa = String(a?.sha || '').trim().toLowerCase();
  const sb = String(b?.sha || '').trim().toLowerCase();
  if (!sa || !sb) return false;
  return sa === sb || sa.startsWith(sb) || sb.startsWith(sa);
}

/**
 * Formats an active-run blocking reason (`Waiting for Stage deploy #123 (step: Verify canary)`).
 * @param {string} label
 * @param {{ databaseId?: number | string, status?: string, activeStepName?: string } | null | undefined} run
 * @returns {string}
 */
export function formatWaitingForRunReason(label, run) {
  const id = String(run?.databaseId || '').trim();
  const step = String(run?.activeStepName || '').trim();
  const idPart = id ? ` #${id}` : '';
  const stepPart = step ? ` (step: ${step})` : '';
  return `Waiting for ${label}${idPart}${stepPart}`;
}

/**
 * Checks whether a GitHub Actions job name corresponds to a Staging vs Production target.
 * 100% project-agnostic — uses standard environment keywords only.
 */
const STAGE_JOB_RE = /\b(stag(?:e|ing)|preview)\b/i;
const PROD_JOB_RE = /\bprod(?:uction)?\b/i;

/**
 * Verifies whether a completed GitHub Actions workflow run actually succeeded for
 * the requested target (`stage` or `prod`) at the **job level**.
 *
 * Critical for shared workflows (e.g. a single `deploy.yml` with both Staging and
 * Production jobs): a run whose Staging job succeeded and Production job was `skipped`
 * has top-level `conclusion === "success"`, which MUST NOT count as a Production deploy.
 *
 * @param {{ status?: string, conclusion?: string, jobs?: Array<{ name?: string, status?: string, conclusion?: string }> } | null | undefined} run
 * @param {'stage' | 'prod'} target
 * @param {boolean} [isSharedWorkflow]
 * @returns {boolean}
 */
export function didTargetJobSucceed(run, target, isSharedWorkflow = false) {
  if (!run || typeof run !== 'object') return false;
  if (String(run.status || '').toLowerCase() !== 'completed') return false;
  if (String(run.conclusion || '').toLowerCase() !== 'success') return false;

  const jobs = Array.isArray(run.jobs) ? run.jobs : [];
  if (jobs.length === 0) {
    // Fail closed when sharing a workflow file and job-level evidence is unavailable
    return !isSharedWorkflow;
  }

  const matching = jobs.filter((j) => {
    const name = String(j?.name || '').trim();
    if (!name) return false;
    if (target === 'prod') {
      // Must explicitly reference prod/production and NEVER match a Staging job whose
      // name mentions "Promote" (e.g. "Stage ... Canary Verify & Promote")!
      return PROD_JOB_RE.test(name) && !STAGE_JOB_RE.test(name);
    }
    return STAGE_JOB_RE.test(name) && !PROD_JOB_RE.test(name);
  });

  if (matching.length === 0) {
    return !isSharedWorkflow;
  }
  return matching.some(
    (j) =>
      String(j?.status || '').toLowerCase() === 'completed' &&
      String(j?.conclusion || '').toLowerCase() === 'success',
  );
}

/**
 * Finds the newest completed run where the target's own job concluded `success` (not `skipped`).
 *
 * @param {Array<{ databaseId?: number | string, status?: string, conclusion?: string, headSha?: string, url?: string, jobs?: Array<{ name?: string, status?: string, conclusion?: string }> }> | null | undefined} runs
 * @param {'stage' | 'prod'} target
 * @param {boolean} [isSharedWorkflow]
 */
export function resolveLastSuccessfulTargetRun(runs, target, isSharedWorkflow = false) {
  if (!Array.isArray(runs) || runs.length === 0) return null;
  return runs.find((r) => didTargetJobSucceed(r, target, isSharedWorkflow)) || null;
}

/**
 * Single Source of Truth classifier for any deploy workflow run (especially shared
 * workflows like `deploy.yml` containing both Staging and Production jobs).
 *
 * Determines the real environment strictly from executed (non-skipped) `jobs[]`,
 * falling back to `displayTitle` / `runName` only when jobs aren't yet created.
 * Never guesses `'staging'` when ambiguous — returns `'unknown'`.
 *
 * @param {{ databaseId?: number | string, status?: string, conclusion?: string, displayTitle?: string, runName?: string, url?: string, jobs?: Array<{ name?: string, status?: string, conclusion?: string, steps?: Array<{ name?: string, status?: string, conclusion?: string }> }> } | null | undefined} run
 * @returns {{ environment: 'staging' | 'production' | 'unknown', job: { name?: string, status?: string, conclusion?: string } | null, status: string, conclusion: string, activeStep: string, failedStep: string, url: string }}
 */
export function classifyDeployWorkflowRun(run) {
  if (!run || typeof run !== 'object') {
    return {
      environment: 'unknown',
      job: null,
      status: '',
      conclusion: '',
      activeStep: '',
      failedStep: '',
      url: '',
    };
  }
  const jobs = Array.isArray(run.jobs) ? run.jobs : [];
  const executedJobs = jobs.filter((j) => {
    const st = String(j?.status || '').toLowerCase();
    const con = String(j?.conclusion || '').toLowerCase();
    return st !== 'skipped' && con !== 'skipped';
  });
  const isProdJob = (name) => PROD_JOB_RE.test(name) && !STAGE_JOB_RE.test(name);
  const isStageJob = (name) => STAGE_JOB_RE.test(name) && !PROD_JOB_RE.test(name);

  /** @type {'staging' | 'production' | 'unknown'} */
  let matchedEnv = 'unknown';
  /** @type {{ name?: string, status?: string, conclusion?: string, steps?: Array<{ name?: string, status?: string, conclusion?: string }> } | null} */
  let matchedJob = null;

  const prodExec = executedJobs.find((j) => isProdJob(String(j?.name || '').trim()));
  const stageExec = executedJobs.find((j) => isStageJob(String(j?.name || '').trim()));
  if (prodExec && !stageExec) {
    matchedEnv = 'production';
    matchedJob = prodExec;
  } else if (stageExec && !prodExec) {
    matchedEnv = 'staging';
    matchedJob = stageExec;
  } else if (executedJobs.length === 1) {
    matchedJob = executedJobs[0];
  }

  // Fallback to displayTitle / runName ONLY when jobs did not disambiguate
  if (matchedEnv === 'unknown') {
    const title = `${String(run.displayTitle || '')} ${String(run.runName || '')}`.trim();
    const mentionsProd = /\bprod(?:uction)?\b/i.test(title) && !/\b(stag(?:e|ing)|preview)\b/i.test(title);
    const mentionsStage = /\b(stag(?:e|ing)|preview)\b/i.test(title) && !/\bprod(?:uction)?\b/i.test(title);
    if (mentionsProd) matchedEnv = 'production';
    else if (mentionsStage) matchedEnv = 'staging';
  }

  const steps = Array.isArray(matchedJob?.steps) ? matchedJob.steps : [];
  const activeStepObj = steps.find((s) => String(s?.status || '').toLowerCase() === 'in_progress');
  const failedStepObj = steps.find((s) => String(s?.conclusion || '').toLowerCase() === 'failure');

  return {
    environment: matchedEnv,
    job: matchedJob || null,
    status: String(matchedJob?.status || run.status || '').toLowerCase(),
    conclusion: String(matchedJob?.conclusion || run.conclusion || '').toLowerCase(),
    activeStep: String(activeStepObj?.name || '').trim(),
    failedStep: String(failedStepObj?.name || '').trim(),
    url: String(run.url || '').trim(),
  };
}

/**
 * Canonical, unambiguous header label for a deploy workflow run.
 * @param {'staging' | 'production' | 'unknown'} environment
 * @param {string} [wfFile]
 * @param {string | number} [runId]
 * @returns {string}
 */
export function formatDeployRunHeaderLabel(environment, wfFile = '', runId = '') {
  const prefix =
    environment === 'production'
      ? 'Production promote'
      : environment === 'staging'
        ? 'Staging deploy'
        : 'Deploy';
  const wfPart = wfFile ? ` (${wfFile})` : '';
  const idPart = runId ? ` · Run #${String(runId).trim()}` : '';
  return `${prefix}${wfPart}${idPart}`;
}

/**
 * Strip numeric sidebar ordering prefixes (e.g. "1 · ", "2 - ", "3. ") from workflow display names.
 * @param {string} name
 * @returns {string}
 */
export function stripWorkflowOrderPrefix(name) {
  return String(name || '')
    .trim()
    .replace(/^\d+\s*[·•:\-.)]\s*/, '')
    .trim();
}

const KNOWN_CHECK_WORKFLOW_FILES = new Set([
  'pr-validation.yml',
  'pr-validation.yaml',
  'ci.yml',
  'ci.yaml',
  'pipegravity-ci.yml',
  'pipegravity-ci.yaml',
  'semgrep.yml',
  'semgrep.yaml',
]);

const KNOWN_DEPLOY_WORKFLOW_RE = /^(?:pipegravity-)?(?:deploy|promote|rollback)(?:[-_].+)?\.ya?ml$/i;
const KNOWN_DEPLOY_NAME_RE = /\b(deploy|promote|rollback)\b/i;
const KNOWN_CHECK_NAME_RE = /\b(pull\s*request|main\s*checks?|ci|security|semgrep|lint|test|verify|check)\b/i;

/**
 * Extracts basename of a workflow file path (e.g. `.github/workflows/pr-validation.yml` -> `pr-validation.yml`).
 * @param {string} rawPath
 * @returns {string}
 */
function workflowFileBasename(rawPath) {
  const s = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!s) return '';
  const parts = s.split('/');
  return parts[parts.length - 1].toLowerCase();
}

/**
 * Returns true if the workflow run/ref is a deploy, promote, or rollback workflow
 * (ignored when computing default-branch CI readiness).
 * @param {{ path?: string, workflowName?: string, name?: string } | null | undefined} ref
 * @returns {boolean}
 */
export function isDeployWorkflowRef(ref) {
  if (!ref || typeof ref !== 'object') return false;
  const file = workflowFileBasename(ref.path || '');
  if (file) {
    if (KNOWN_CHECK_WORKFLOW_FILES.has(file)) return false;
    if (KNOWN_DEPLOY_WORKFLOW_RE.test(file)) return true;
  }
  const cleanName = stripWorkflowOrderPrefix(ref.workflowName || ref.name || '');
  if (!cleanName) return false;
  return KNOWN_DEPLOY_NAME_RE.test(cleanName);
}

/**
 * Returns true if the workflow run/ref should be treated as a required check workflow.
 * Prefers stable workflow filenames, strips numeric ordering prefixes (`1 · `),
 * ignores deploy/promote/rollback workflows, and treats ANY other non-deploy workflow as required.
 * @param {{ path?: string, workflowName?: string, name?: string } | null | undefined} ref
 * @returns {boolean}
 */
export function isRequiredCheckWorkflowRef(ref) {
  if (!ref || typeof ref !== 'object') return false;
  if (isDeployWorkflowRef(ref)) return false;
  const file = workflowFileBasename(ref.path || '');
  if (file && KNOWN_CHECK_WORKFLOW_FILES.has(file)) return true;
  const cleanName = stripWorkflowOrderPrefix(ref.workflowName || ref.name || '');
  if (cleanName && KNOWN_CHECK_NAME_RE.test(cleanName)) return true;
  // Default fail-closed rule: treat ANY non-deploy workflow as a required check.
  return true;
}

/**
 * Evaluates default-branch HEAD CI readiness strictly by exact SHA + non-deploy check workflows.
 * Fail-closed on query errors, active runs, failed/cancelled/timed_out runs, and zero-run grace window.
 *
 * @param {{
 *   runs?: Array<{ databaseId?: number | string, status?: string, conclusion?: string, headSha?: string, url?: string, workflowName?: string, name?: string, path?: string }> | null,
 *   headSha?: string,
 *   baseBranch?: string,
 *   queryError?: string | null,
 *   headCommitAgeSec?: number | null,
 *   graceWindowSec?: number,
 *   fallbackCi?: { total?: number, passed?: number, failed?: number, pending?: number, ciPassed?: boolean } | null,
 * }} [input]
 * @returns {{
 *   status: 'idle' | 'starting' | 'in_progress' | 'failure' | 'missing' | 'unknown' | 'success',
 *   badge: string,
 *   reason: string,
 *   url: string,
 *   runId: string,
 *   workflowName: string,
 *   workflowFile: string,
 *   shouldAutoPoll: boolean,
 *   checksCount: number,
 * }}
 */
export function evaluateHeadCiReadiness(input = {}) {
  const baseBranch = String(input?.baseBranch || 'main').trim() || 'main';
  const headSha = String(input?.headSha || '').trim();
  const targetLower = headSha.toLowerCase();
  const graceSec = Number.isFinite(Number(input?.graceWindowSec)) ? Number(input.graceWindowSec) : 60;

  if (input?.queryError) {
    return {
      status: 'unknown',
      badge: 'Unknown',
      reason: 'Unable to verify upstream status',
      url: '',
      runId: '',
      workflowName: '',
      workflowFile: '',
      shouldAutoPoll: false,
      checksCount: 0,
    };
  }

  if (!targetLower) {
    return {
      status: 'idle',
      badge: 'Unchecked',
      reason: `Check CI status for ${baseBranch}.`,
      url: '',
      runId: '',
      workflowName: '',
      workflowFile: '',
      shouldAutoPoll: false,
      checksCount: 0,
    };
  }

  const allRuns = Array.isArray(input?.runs) ? input.runs : [];
  const checkRuns = allRuns.filter((r) => {
    const sha = String(r?.headSha || '').trim().toLowerCase();
    return sha === targetLower && isRequiredCheckWorkflowRef(r);
  });

  const activeRun = checkRuns.find((r) => {
    const st = String(r?.status || '').trim().toLowerCase();
    return st === 'queued' || st === 'in_progress' || st === 'waiting' || st === 'requested' || st === 'pending';
  });
  if (activeRun) {
    return {
      status: 'in_progress',
      badge: 'Waiting for CI',
      reason: 'Waiting for CI…',
      url: String(activeRun.url || ''),
      runId: String(activeRun.databaseId || ''),
      workflowName: stripWorkflowOrderPrefix(activeRun.workflowName || activeRun.name || ''),
      workflowFile: workflowFileBasename(activeRun.path || ''),
      shouldAutoPoll: true,
      checksCount: checkRuns.length,
    };
  }

  const failedRun = checkRuns.find((r) => {
    const st = String(r?.status || '').trim().toLowerCase();
    const con = String(r?.conclusion || '').trim().toLowerCase();
    return (
      st === 'completed' &&
      (con === 'failure' || con === 'cancelled' || con === 'timed_out' || con === 'action_required' || con === 'startup_failure')
    );
  });
  if (failedRun) {
    return {
      status: 'failure',
      badge: 'Failed',
      reason: `Fix failing CI on ${baseBranch} first`,
      url: String(failedRun.url || ''),
      runId: String(failedRun.databaseId || ''),
      workflowName: stripWorkflowOrderPrefix(failedRun.workflowName || failedRun.name || ''),
      workflowFile: workflowFileBasename(failedRun.path || ''),
      shouldAutoPoll: false,
      checksCount: checkRuns.length,
    };
  }

  if (checkRuns.length === 0) {
    const fb = input?.fallbackCi || null;
    if (fb && Number(fb.pending || 0) > 0) {
      return {
        status: 'in_progress',
        badge: 'Waiting for CI',
        reason: 'Waiting for CI…',
        url: '',
        runId: '',
        workflowName: '',
        workflowFile: '',
        shouldAutoPoll: true,
        checksCount: Number(fb.total || 0),
      };
    }
    if (fb && Number(fb.failed || 0) > 0) {
      return {
        status: 'failure',
        badge: 'Failed',
        reason: `Fix failing CI on ${baseBranch} first`,
        url: '',
        runId: '',
        workflowName: '',
        workflowFile: '',
        shouldAutoPoll: false,
        checksCount: Number(fb.total || 0),
      };
    }
    if (fb && fb.ciPassed && Number(fb.total || 0) > 0) {
      return {
        status: 'success',
        badge: 'Passed',
        reason: `All required CI checks passed on ${baseBranch}@${targetLower.slice(0, 7)}.`,
        url: '',
        runId: '',
        workflowName: '',
        workflowFile: '',
        shouldAutoPoll: false,
        checksCount: Number(fb.total || 0),
      };
    }
    const age = input?.headCommitAgeSec;
    const withinGrace = age == null || (Number.isFinite(Number(age)) && Number(age) <= graceSec);
    if (withinGrace) {
      return {
        status: 'starting',
        badge: 'Waiting for CI',
        reason: 'Waiting for CI to start…',
        url: '',
        runId: '',
        workflowName: '',
        workflowFile: '',
        shouldAutoPoll: true,
        checksCount: 0,
      };
    }
    return {
      status: 'missing',
      badge: 'Missing',
      reason: `No CI run reported for ${baseBranch}@${targetLower.slice(0, 7)}.`,
      url: '',
      runId: '',
      workflowName: '',
      workflowFile: '',
      shouldAutoPoll: false,
      checksCount: 0,
    };
  }

  const hasSuccess = checkRuns.some((r) => {
    const st = String(r?.status || '').trim().toLowerCase();
    const con = String(r?.conclusion || '').trim().toLowerCase();
    return st === 'completed' && con === 'success';
  });
  if (hasSuccess) {
    const okRun = checkRuns.find((r) => String(r?.conclusion || '').trim().toLowerCase() === 'success') || checkRuns[0];
    return {
      status: 'success',
      badge: 'Passed',
      reason: `All required CI checks passed on ${baseBranch}@${targetLower.slice(0, 7)}.`,
      url: String(okRun?.url || ''),
      runId: String(okRun?.databaseId || ''),
      workflowName: stripWorkflowOrderPrefix(okRun?.workflowName || okRun?.name || ''),
      workflowFile: workflowFileBasename(okRun?.path || ''),
      shouldAutoPoll: false,
      checksCount: checkRuns.length,
    };
  }

  return {
    status: 'missing',
    badge: 'Missing',
    reason: `No CI run reported for ${baseBranch}@${targetLower.slice(0, 7)}.`,
    url: '',
    runId: '',
    workflowName: '',
    workflowFile: '',
    shouldAutoPoll: false,
    checksCount: checkRuns.length,
  };
}

/**
 * Plain-English "Next Step" hint for any pipeline step card (single SOT).
 * @param {Pick<ReleaseStepState, 'status' | 'badge' | 'primaryCta' | 'reason'> | null | undefined} step
 * @returns {string}
 */
export function getStepNextStepHint(step) {
  if (!step) return '';
  if (step.status === 'up_to_date') {
    return 'Everything here matches the latest release. No action needed.';
  }
  if (step.status === 'running') {
    return 'Deployment is running on GitHub Actions. Keep working — status updates automatically.';
  }
  if (step.status === 'waiting' && step.badge === 'Waiting for CI') {
    return 'GitHub Actions is still checking this commit. The button unlocks automatically when checks pass.';
  }
  if (step.badge === 'Waiting for Staging') {
    return 'Staging must finish successfully before promoting to Production.';
  }
  if (step.status === 'failed') {
    return "Click 'Fix in chat' to pull the logs and repair it.";
  }
  if (step.status === 'idle' && step.badge === 'Update available') {
    return `New verified changes are ready to deploy. Click ${step.primaryCta || 'Deploy'} when ready.`;
  }
  return String(step.reason || '').trim();
}

/**
 * Checks whether a GitHub username is listed as an owner for repo-level workflow paths
 * (`*`, `/.github`, `/.github/`, or `/.github/workflows/`) in `.github/CODEOWNERS`.
 * @param {string} content
 * @param {string} login
 * @returns {{ hasFile: boolean, matched: boolean }}
 */
export function isUserInCodeowners(content, login) {
  const raw = String(content || '');
  if (!raw.trim()) return { hasFile: false, matched: false };
  const handle = String(login || '').trim().replace(/^@+/, '').toLowerCase();
  if (!handle) return { hasFile: true, matched: false };
  const target = `@${handle}`;
  // GitHub CODEOWNERS semantics: the LAST matching pattern wins.
  let lastOwners = null;
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    const pattern = parts[0].toLowerCase();
    const matchesWorkflowScope =
      pattern === '*' ||
      pattern === '/.github' ||
      pattern === '/.github/' ||
      pattern === '/.github/**' ||
      pattern === '.github/' ||
      pattern === '.github/**' ||
      pattern.startsWith('/.github/workflows') ||
      pattern.startsWith('.github/workflows');
    if (!matchesWorkflowScope) continue;
    lastOwners = parts.slice(1).map((o) => o.toLowerCase());
  }
  return {
    hasFile: true,
    matched: Array.isArray(lastOwners) && lastOwners.includes(target),
  };
}

/**
 * Determines the contributor's effective PipeGravity role strictly from real
 * GitHub repo permissions (checked FIRST and wins), `.github/CODEOWNERS`,
 * and independent cloud/hosting provider credentials.
 *
 * - `builder`: default; can Preview, Check, Push/Open PR, and read CI/PR status.
 * - `reviewer`: `gh` permission is ADMIN/MAINTAIN/WRITE (adds merge-readiness view & sync).
 * - `release_owner`: verified cloud auth (`gcloud` / `firebase`) for the linked project
 *   (unlocks Hosting tab and read-only Staging/Production/Rollback cards).
 *
 * @param {{
 *   ghPermission?: string,
 *   hasCloudAuth?: boolean,
 *   cloudProjectId?: string,
 *   codeownersContent?: string,
 *   ghLogin?: string,
 * }} [input]
 * @returns {{
 *   role: 'builder' | 'reviewer' | 'release_owner',
 *   roleLabel: string,
 *   roleReason: string,
 *   ghPermission: string,
 *   canDeploy: boolean,
 *   canReview: boolean,
 *   canAdminRepo: boolean,
 *   canAccessHosting: boolean,
 *   codeownersMismatch: boolean,
 *   codeownersWarning: string,
 * }}
 */
export function resolveWorkspaceRole(input = {}) {
  const perm = String(input?.ghPermission || '').trim().toUpperCase();
  const ghPermission = perm || 'NONE';
  const hasCloud = Boolean(input?.hasCloudAuth);
  const projectId = String(input?.cloudProjectId || '').trim();
  const isAdminOrMaintain = perm === 'ADMIN' || perm === 'MAINTAIN';
  const isReviewer = isAdminOrMaintain || perm === 'WRITE';

  // GitHub repo permission is ALWAYS checked first and wins over CODEOWNERS.
  const co = input?.codeownersContent
    ? isUserInCodeowners(input.codeownersContent, input.ghLogin || '')
    : { hasFile: false, matched: false };
  const ghLoginLabel = String(input?.ghLogin || '').trim() ? `@${String(input.ghLogin).trim()}` : 'your GitHub handle';
  const codeownersTooLow = Boolean(co.hasFile && co.matched && !isAdminOrMaintain);
  const codeownersMissingSelf = Boolean(co.hasFile && !co.matched && isAdminOrMaintain);
  const codeownersMismatch = codeownersTooLow || codeownersMissingSelf;
  const codeownersWarning = codeownersTooLow
    ? `Listed in CODEOWNERS, but GitHub permission is ${ghPermission} (need Admin or Maintain). To fix: ask a repo Admin to grant Maintain or Admin under GitHub Settings → Collaborators & teams.`
    : codeownersMissingSelf
      ? `You have GitHub ${ghPermission}, but .github/CODEOWNERS restricts repo admin controls to listed owners. To remove this restriction: add ${ghLoginLabel} to .github/CODEOWNERS (or remove the restricting rule) and commit to your default branch.`
      : '';
  const canAdminRepo = isAdminOrMaintain && (!co.hasFile || co.matched);
  const canAccessHosting = hasCloud;

  if (hasCloud) {
    return {
      role: 'release_owner',
      roleLabel: 'Release Owner',
      roleReason: projectId
        ? `Cloud credentials connected for ${projectId} — Preview, PR, and Deploy enabled.`
        : 'Cloud credentials connected — Preview, PR, and Deploy enabled.',
      ghPermission,
      canDeploy: true,
      canReview: isReviewer,
      canAdminRepo,
      canAccessHosting,
      codeownersMismatch,
      codeownersWarning,
    };
  }
  if (isReviewer) {
    return {
      role: 'reviewer',
      roleLabel: 'Reviewer',
      roleReason: 'GitHub review/write access — approve & merge PRs on GitHub; connect cloud credentials to deploy.',
      ghPermission,
      canDeploy: false,
      canReview: true,
      canAdminRepo,
      canAccessHosting,
      codeownersMismatch,
      codeownersWarning,
    };
  }
  return {
    role: 'builder',
    roleLabel: 'Builder',
    roleReason: 'Preview, check, push branches, and open PRs — review & merge happen on GitHub.',
    ghPermission,
    canDeploy: false,
    canReview: false,
    canAdminRepo: false,
    canAccessHosting: false,
    codeownersMismatch,
    codeownersWarning,
  };
}

/**
 * Computes the complete, deterministic state of all 7 Publish / Release pipeline steps
 * strictly from live ground truth.
 *
 * @param {{
 *   baseBranch?: string,
 *   targetBranchSha?: string,
 *   hasLocalChecks?: boolean,
 *   localCheckStatus?: 'idle' | 'running' | 'passed' | 'failed',
 *   dirtyCount?: number,
 *   aheadCount?: number,
 *   behindCount?: number,
 *   hasOpenPr?: boolean,
 *   prUrl?: string,
 *   prChecks?: { total?: number, passed?: number, failed?: number, pending?: number } | null,
 *   prMergeable?: boolean,
 *   prStatus?: 'idle' | 'running' | 'passed' | 'failed',
 *   targetCi?: { status?: 'idle' | 'starting' | 'queued' | 'in_progress' | 'waiting' | 'requested' | 'success' | 'failure' | 'cancelled' | 'timed_out' | 'missing' | 'unknown', passed?: number, total?: number, failed?: number, pending?: number, url?: string, runId?: string, workflowName?: string, workflowFile?: string, reason?: string, sha?: string } | null,
 *   stageConfigured?: boolean,
 *   stageQueryError?: string,
 *   stageRun?: { databaseId?: number | string, status?: string, conclusion?: string, headSha?: string, url?: string, activeStepName?: string, imageDigest?: string } | null,
 *   stageDeployedSha?: string,
 *   stageDeployedDigest?: string,
 *   stageHealthy?: boolean,
 *   stageE2eConfigured?: boolean,
 *   stageE2eStatus?: 'idle' | 'running' | 'passed' | 'failed',
 *   stageE2eSha?: string,
 *   prodConfigured?: boolean,
 *   prodRun?: { databaseId?: number | string, status?: string, conclusion?: string, headSha?: string, url?: string, activeStepName?: string, imageDigest?: string } | null,
 *   prodDeployedSha?: string,
 *   prodDeployedDigest?: string,
 *   hasLiveCloudServices?: boolean,
 *   prodHealthy?: boolean,
 *   hasPreviousProdRevision?: boolean,
 *   rollbackConfigured?: boolean,
 *   rollbackStatus?: 'idle' | 'running' | 'passed' | 'failed',
 *   rollbackRun?: { databaseId?: number | string, status?: string, conclusion?: string, headSha?: string, url?: string, activeStepName?: string } | null,
 *   stageCiForDeployedSha?: 'success' | 'failure' | 'pending' | 'missing' | 'unknown',
 *   roleInfo?: { role: 'builder' | 'reviewer' | 'release_owner', roleLabel: string, roleReason: string, canDeploy: boolean, canReview: boolean, canAdminRepo?: boolean, canAccessHosting?: boolean, codeownersMismatch?: boolean, codeownersWarning?: string } | null,
 * }} input
 * @returns {{
 *   activeGlobalRun: { target: 'stage' | 'prod' | 'rollback' | 'ci', runId: string, url: string, label: string, activeStepName: string } | null,
 *   role?: 'builder' | 'reviewer' | 'release_owner',
 *   roleLabel?: string,
 *   roleReason?: string,
 *   canDeploy?: boolean,
 *   canReview?: boolean,
 *   nextAction: { id: string, label: string, reason: string, blocked: boolean },
 *   steps: {
 *     local_checks: ReleaseStepState,
 *     pr: ReleaseStepState,
 *     target_ci: ReleaseStepState,
 *     deploy_stage: ReleaseStepState,
 *     stage_e2e: ReleaseStepState,
 *     deploy_prod: ReleaseStepState,
 *     rollback_prod: ReleaseStepState,
 *   },
 *   matrix: ReleaseStepState[],
 * }}
 */
export function computeReleasePipelineState(input = {}) {
  const baseBranch = String(input.baseBranch || 'main').trim();
  const targetSha = String(input.targetBranchSha || '').trim();
  const targetShort = shortSha(targetSha);
  const roleInfo = input.roleInfo || null;
  const deployAllowedByRole = roleInfo ? roleInfo.canDeploy : true;
  const roleDeployLockReason = 'Requires cloud access — connect your Google Cloud account in Settings.';

  const stageActive = isActiveRemoteRun(input.stageRun);
  const prodActive = isActiveRemoteRun(input.prodRun);
  const rollbackActive = isActiveRemoteRun(input.rollbackRun) || input.rollbackStatus === 'running';
  const anyDeployActive = stageActive || prodActive || rollbackActive;
  const ciStatus = String(input.targetCi?.status || 'idle').toLowerCase();
  const ciActive =
    ciStatus === 'starting' ||
    ciStatus === 'queued' ||
    ciStatus === 'in_progress' ||
    ciStatus === 'waiting' ||
    ciStatus === 'requested';
  const ciFailed = ciStatus === 'failure' || ciStatus === 'cancelled' || ciStatus === 'timed_out';
  const ciUnknown = ciStatus === 'unknown';

  /** @type {{ target: 'stage' | 'prod' | 'rollback' | 'ci', runId: string, url: string, label: string, activeStepName: string } | null} */
  const activeGlobalRun = rollbackActive
    ? {
        target: 'rollback',
        runId: String(input.rollbackRun?.databaseId || ''),
        url: String(input.rollbackRun?.url || ''),
        label: 'Production rollback',
        activeStepName: String(input.rollbackRun?.activeStepName || ''),
      }
    : prodActive
      ? {
          target: 'prod',
          runId: String(input.prodRun?.databaseId || ''),
          url: String(input.prodRun?.url || ''),
          label: 'Production deploy',
          activeStepName: String(input.prodRun?.activeStepName || ''),
        }
      : stageActive
        ? {
            target: 'stage',
            runId: String(input.stageRun?.databaseId || ''),
            url: String(input.stageRun?.url || ''),
            label: 'Stage deploy',
            activeStepName: String(input.stageRun?.activeStepName || ''),
          }
        : ciActive
          ? {
              target: 'ci',
              runId: '',
              url: String(input.targetCi?.url || ''),
              label: `${baseBranch} CI`,
              activeStepName: `${input.targetCi?.passed || 0}/${input.targetCi?.total || 0} checks`,
            }
          : null;

  // 1. Live Preview & Local Checks
  /** @type {ReleaseStepState} */
  const local_checks = (() => {
    if (!input.hasLocalChecks) {
      return {
        id: 'local_checks',
        label: 'Local Checks',
        status: 'idle',
        badge: 'Not configured',
        enabled: false,
        primaryCta: 'Run Checks',
        reason: 'No local check scripts configured.',
      };
    }
    const st = input.localCheckStatus || 'idle';
    if (st === 'running') {
      return {
        id: 'local_checks',
        label: 'Local Checks',
        status: 'running',
        badge: 'Running',
        enabled: false,
        primaryCta: 'Running…',
        reason: 'Running local checks…',
      };
    }
    if (st === 'passed') {
      return {
        id: 'local_checks',
        label: 'Local Checks',
        status: 'passed',
        badge: 'Passed',
        enabled: true,
        primaryCta: 'Re-run',
        reason: 'Local checks passed for current workspace files.',
      };
    }
    if (st === 'failed') {
      return {
        id: 'local_checks',
        label: 'Local Checks',
        status: 'failed',
        badge: 'Failed',
        enabled: true,
        primaryCta: 'Re-run',
        secondaryCta: 'Fix in Chat',
        reason: 'Local checks failed — fix before pushing.',
      };
    }
    return {
      id: 'local_checks',
      label: 'Local Checks',
      status: 'idle',
      badge: 'Ready',
      enabled: true,
      primaryCta: 'Run Checks',
      reason: 'Run local checks before sending a PR.',
    };
  })();

  // 2. Branch / Commit / Push / PR
  const dirtyCount = Number(input.dirtyCount || 0);
  const aheadCount = Number(input.aheadCount || 0);
  const hasChanges = dirtyCount > 0 || aheadCount > 0;
  const prTotal = Number(input.prChecks?.total || 0);
  const prPassed = Number(input.prChecks?.passed || 0);
  const prFailed = Number(input.prChecks?.failed || 0);
  const prPending = Number(input.prChecks?.pending || 0);
  const prChecksGreen = prTotal > 0 && prFailed === 0 && prPending === 0 && prPassed > 0;

  /** @type {ReleaseStepState} */
  const pr = (() => {
    if (input.prStatus === 'running') {
      return {
        id: 'pr',
        label: 'Send to GitHub (PR)',
        status: 'running',
        badge: 'Running',
        enabled: false,
        primaryCta: 'Working…',
        reason: 'Syncing branch / PR with GitHub…',
        runUrl: input.prUrl || '',
      };
    }
    if (input.hasOpenPr) {
      if (prFailed > 0) {
        return {
          id: 'pr',
          label: 'Pull Request',
          status: 'failed',
          badge: `${prFailed} failed`,
          enabled: false,
          primaryCta: 'Merge PR',
          secondaryCta: 'Fix in Chat',
          reason: `${prFailed} PR check(s) failing — fix before merging.`,
          runUrl: input.prUrl || '',
        };
      }
      if (prPending > 0 || prTotal === 0) {
        return {
          id: 'pr',
          label: 'Pull Request',
          status: 'waiting',
          badge: prPending > 0 ? `${prPassed}/${prTotal} checks` : 'Waiting for CI',
          enabled: false,
          primaryCta: 'Merge PR',
          reason:
            prPending > 0
              ? `Waiting for ${prPending} PR check(s) to finish before merging.`
              : 'Waiting for PR checks to report before merging.',
          runUrl: input.prUrl || '',
        };
      }
      if (prChecksGreen && input.prMergeable !== false) {
        return {
          id: 'pr',
          label: 'Pull Request',
          status: 'passed',
          badge: 'Ready to merge',
          enabled: !anyDeployActive,
          primaryCta: 'Merge PR',
          reason: anyDeployActive
            ? formatWaitingForRunReason(prodActive ? 'Production deploy' : 'Stage deploy', prodActive ? input.prodRun : input.stageRun)
            : 'All PR checks passed — ready to merge and clean branch.',
          runUrl: input.prUrl || '',
        };
      }
      return {
        id: 'pr',
        label: 'Pull Request',
        status: 'blocked',
        badge: 'Blocked',
        enabled: false,
        primaryCta: 'Merge PR',
        reason: 'PR has merge conflicts or is not mergeable yet.',
        runUrl: input.prUrl || '',
      };
    }
    if (hasChanges) {
      const parts = [];
      if (dirtyCount > 0) parts.push(`${dirtyCount} uncommitted`);
      if (aheadCount > 0) parts.push(`${aheadCount} ahead`);
      return {
        id: 'pr',
        label: 'Send to GitHub (PR)',
        status: 'idle',
        badge: 'Changes to PR',
        enabled: true,
        primaryCta: 'Run',
        reason: `Ready to push & open PR (${parts.join(', ')}).`,
      };
    }
    return {
      id: 'pr',
      label: 'Send to GitHub (PR)',
      status: 'up_to_date',
      badge: '✓ Synced',
      enabled: false,
      primaryCta: 'Synced',
      reason: `Nothing to PR — clean and up to date with ${baseBranch}.`,
    };
  })();

  // 3. Target Branch CI
  /** @type {ReleaseStepState} */
  const target_ci = (() => {
    const label = `${baseBranch} CI`;
    const passed = Number(input.targetCi?.passed || 0);
    const total = Number(input.targetCi?.total || 0);
    const failed = Number(input.targetCi?.failed || 0);
    const shaSuffix = targetShort ? `@${targetShort}` : '';
    if (ciActive) {
      return {
        id: 'target_ci',
        label,
        status: 'running',
        badge: total > 0 ? `${passed}/${total} running` : 'Running',
        enabled: false,
        primaryCta: 'Running…',
        reason: `Waiting for CI on ${baseBranch}${shaSuffix} (${passed}/${total} checks passed).`,
        runUrl: input.targetCi?.url || '',
        targetSha,
      };
    }
    if (ciStatus === 'success') {
      return {
        id: 'target_ci',
        label,
        status: 'passed',
        badge: total > 0 ? `${passed}/${total} passed` : 'Passed',
        enabled: false,
        primaryCta: 'Passed',
        reason: `All required CI checks passed on ${baseBranch}${shaSuffix}.`,
        runUrl: input.targetCi?.url || '',
        targetSha,
      };
    }
    if (ciFailed) {
      return {
        id: 'target_ci',
        label,
        status: 'failed',
        badge: failed > 0 ? `${failed} failed` : 'Failed',
        enabled: true,
        primaryCta: 'Re-run failed',
        secondaryCta: 'Fix in Chat',
        reason: input.targetCi?.reason || `CI failed on ${baseBranch}${shaSuffix} — fix or re-run failed jobs before deploying.`,
        runId: String(input.targetCi?.runId || ''),
        runUrl: input.targetCi?.url || '',
        targetSha,
      };
    }
    if (ciUnknown) {
      return {
        id: 'target_ci',
        label,
        status: 'blocked',
        badge: 'Unknown',
        enabled: true,
        primaryCta: 'Refresh',
        reason: input.targetCi?.reason || 'Unable to check CI status',
        targetSha,
      };
    }
    if (ciStatus === 'missing') {
      return {
        id: 'target_ci',
        label,
        status: 'blocked',
        badge: 'Missing',
        enabled: false,
        primaryCta: 'Refresh',
        reason: `No CI run reported for ${baseBranch}${shaSuffix}.`,
        runUrl: input.targetCi?.url || '',
        targetSha,
      };
    }
    return {
      id: 'target_ci',
      label,
      status: 'idle',
      badge: 'Unchecked',
      enabled: true,
      primaryCta: 'Refresh',
      reason: `Check CI status for ${baseBranch}${shaSuffix}.`,
      targetSha,
    };
  })();

  // 4. Deploy Preview / Staging
  const hasExplicitStageDeployedSha = Object.prototype.hasOwnProperty.call(input, 'stageDeployedSha');
  const effectiveStageSha = String(
    hasExplicitStageDeployedSha
      ? input.stageDeployedSha || ''
      : input.stageRun?.conclusion === 'success'
        ? input.stageRun?.headSha || ''
        : '',
  ).trim();
  const effectiveStageDigest = String(
    input.stageDeployedDigest ||
      (input.stageRun?.conclusion === 'success' ? input.stageRun?.imageDigest || '' : ''),
  ).trim();
  const stageIsHealthy = input.stageHealthy !== false;
  const stageMatchesTarget =
    Boolean(targetSha && effectiveStageSha) &&
    revisionsMatch({ sha: effectiveStageSha }, { sha: targetSha }) &&
    stageIsHealthy;

  /** @type {ReleaseStepState} */
  const deploy_stage = (() => {
    if (!input.stageConfigured) {
      return {
        id: 'deploy_stage',
        label: 'Deploy to Staging',
        status: 'idle',
        badge: 'Not configured',
        enabled: false,
        primaryCta: 'Deploy',
        reason: 'Connect a Staging deploy command or workflow to enable.',
      };
    }
    if (!deployAllowedByRole) {
      return {
        id: 'deploy_stage',
        label: 'Deploy to Staging',
        status: 'blocked',
        badge: 'Locked',
        enabled: false,
        primaryCta: 'Deploy',
        reason: roleDeployLockReason,
      };
    }
    if (stageActive) {
      return {
        id: 'deploy_stage',
        label: 'Deploy to Staging',
        status: 'running',
        badge: 'Running',
        enabled: false,
        primaryCta: 'Deploying…',
        secondaryCta: 'Cancel Run',
        reason: formatWaitingForRunReason('Stage deploy', input.stageRun),
        runId: String(input.stageRun?.databaseId || ''),
        runUrl: String(input.stageRun?.url || ''),
        targetSha,
      };
    }
    if (rollbackActive) {
      return {
        id: 'deploy_stage',
        label: 'Deploy to Staging',
        status: 'waiting',
        badge: 'Waiting',
        enabled: false,
        primaryCta: 'Deploy',
        reason: formatWaitingForRunReason('Production rollback', input.rollbackRun),
        runUrl: String(input.rollbackRun?.url || ''),
        targetSha,
      };
    }
    if (prodActive) {
      return {
        id: 'deploy_stage',
        label: 'Deploy to Staging',
        status: 'waiting',
        badge: 'Waiting',
        enabled: false,
        primaryCta: 'Deploy',
        reason: formatWaitingForRunReason('Production deploy', input.prodRun),
        runUrl: String(input.prodRun?.url || ''),
        targetSha,
      };
    }
    if (stageMatchesTarget) {
      return {
        id: 'deploy_stage',
        label: 'Deploy to Staging',
        status: 'up_to_date',
        badge: 'Up to Date',
        enabled: false,
        primaryCta: 'Up to Date',
        secondaryCta: 'Redeploy',
        reason: `Matches ${baseBranch} · ${bareShortId(targetSha)}`,
        runUrl: String(input.stageRun?.url || ''),
        targetSha,
        imageDigest: effectiveStageDigest,
      };
    }
    if (ciActive) {
      return {
        id: 'deploy_stage',
        label: 'Deploy to Staging',
        status: 'waiting',
        badge: 'Waiting for CI',
        enabled: false,
        primaryCta: 'Deploy',
        reason:
          ciStatus === 'starting'
            ? input.targetCi?.reason || 'Waiting for CI to start…'
            : input.targetCi?.reason || `Waiting for CI on ${baseBranch}${targetShort ? `@${targetShort}` : ''} before deploying.`,
        runId: String(input.targetCi?.runId || ''),
        runUrl: String(input.targetCi?.url || ''),
        targetSha,
      };
    }
    if (ciUnknown) {
      return {
        id: 'deploy_stage',
        label: 'Deploy to Staging',
        status: 'blocked',
        badge: 'Unknown',
        enabled: false,
        primaryCta: 'Deploy',
        reason: input.targetCi?.reason || 'Unable to verify upstream status',
        targetSha,
      };
    }
    if (ciStatus !== 'success') {
      return {
        id: 'deploy_stage',
        label: 'Deploy to Staging',
        status: ciFailed ? 'blocked' : 'waiting',
        badge: ciFailed ? 'Failed' : 'Locked',
        enabled: false,
        primaryCta: 'Deploy',
        ...(ciFailed ? { secondaryCta: 'Fix in Chat' } : {}),
        reason:
          ciFailed
            ? input.targetCi?.reason || `Fix failing CI on ${baseBranch} first`
            : ciStatus === 'missing'
              ? input.targetCi?.reason || `No CI run reported for ${baseBranch}${targetShort ? `@${targetShort}` : ''}.`
              : input.targetCi?.reason || `Waiting for green CI on ${baseBranch}${targetShort ? `@${targetShort}` : ''}.`,
        runId: String(input.targetCi?.runId || ''),
        runUrl: String(input.targetCi?.url || ''),
        targetSha,
      };
    }
    if (input.stageRun?.conclusion === 'failure' && revisionsMatch({ sha: input.stageRun?.headSha }, { sha: targetSha })) {
      return {
        id: 'deploy_stage',
        label: 'Deploy to Staging',
        status: 'failed',
        badge: 'Failed',
        enabled: true,
        primaryCta: targetShort ? `Retry ${targetShort}` : 'Retry Deploy',
        secondaryCta: 'Fix in Chat',
        reason: `Last Staging deploy failed for ${targetShort || 'this commit'} — retry or fix in chat.`,
        runId: String(input.stageRun?.databaseId || ''),
        runUrl: String(input.stageRun?.url || ''),
        targetSha,
      };
    }
    const stageBare = bareShortId(effectiveStageSha);
    const targetBare = bareShortId(targetSha);
    return {
      id: 'deploy_stage',
      label: 'Deploy to Staging',
      status: 'idle',
      badge: 'Update available',
      enabled: true,
      primaryCta: 'Deploy to Staging',
      reason: stageBare && targetBare
        ? `Stage behind ${baseBranch} · ${stageBare} → ${targetBare}`
        : targetBare
          ? `Ready to deploy ${baseBranch} · ${targetBare}`
          : 'Ready to deploy to Stage.',
      targetSha,
    };
  })();

  // 5. Stage Verification / Smoke / A11y
  const hasVerifiedLiveStage = Boolean(effectiveStageSha || effectiveStageDigest) && stageIsHealthy;
  /** @type {ReleaseStepState} */
  const stage_e2e = (() => {
    if (!input.stageE2eConfigured) {
      return {
        id: 'stage_e2e',
        label: 'Stage Verification',
        status: 'idle',
        badge: 'Optional',
        enabled: false,
        primaryCta: 'Verify',
        reason: 'No Stage E2E / smoke command configured.',
      };
    }
    if (anyDeployActive) {
      return {
        id: 'stage_e2e',
        label: 'Stage Verification',
        status: 'waiting',
        badge: 'Waiting',
        enabled: false,
        primaryCta: 'Verify',
        reason: formatWaitingForRunReason(prodActive ? 'Production deploy' : 'Stage deploy', prodActive ? input.prodRun : input.stageRun),
      };
    }
    if (!hasVerifiedLiveStage) {
      return {
        id: 'stage_e2e',
        label: 'Stage Verification',
        status: 'blocked',
        badge: 'Locked',
        enabled: false,
        primaryCta: 'Verify',
        reason: 'Deploy Staging first before running Stage verification.',
      };
    }
    if (input.stageE2eStatus === 'running') {
      return {
        id: 'stage_e2e',
        label: 'Stage Verification',
        status: 'running',
        badge: 'Running',
        enabled: false,
        primaryCta: 'Verifying…',
        reason: `Running Stage verification against ${shortSha(effectiveStageSha) || 'Staging'}…`,
      };
    }
    if (input.stageE2eStatus === 'failed') {
      return {
        id: 'stage_e2e',
        label: 'Stage Verification',
        status: 'failed',
        badge: 'Failed',
        enabled: true,
        primaryCta: 'Re-run',
        secondaryCta: 'Fix in Chat',
        reason: 'Stage verification failed — fix before promoting to Production.',
        targetSha: effectiveStageSha,
      };
    }
    if (
      input.stageE2eStatus === 'passed' &&
      (!input.stageE2eSha || !effectiveStageSha || revisionsMatch({ sha: input.stageE2eSha }, { sha: effectiveStageSha }))
    ) {
      return {
        id: 'stage_e2e',
        label: 'Stage Verification',
        status: 'passed',
        badge: 'Passed',
        enabled: true,
        primaryCta: 'Re-run',
        reason: `Stage verification passed for ${shortSha(effectiveStageSha) || 'Staging'}.`,
        targetSha: effectiveStageSha,
      };
    }
    return {
      id: 'stage_e2e',
      label: 'Stage Verification',
      status: 'idle',
      badge: 'Ready',
      enabled: true,
      primaryCta: 'Verify Stage',
      reason: `Verify live Staging (${shortSha(effectiveStageSha) || 'current'}) before promoting.`,
      targetSha: effectiveStageSha,
    };
  })();

  // 6. Promote to Production (strictly from live verified Staging state + 2-step confirm)
  const hasExplicitProdDeployedSha = Object.prototype.hasOwnProperty.call(input, 'prodDeployedSha');
  const effectiveProdSha = String(
    hasExplicitProdDeployedSha
      ? input.prodDeployedSha || ''
      : input.prodRun?.conclusion === 'success'
        ? input.prodRun?.headSha || ''
        : '',
  ).trim();
  const effectiveProdDigest = String(input.prodDeployedDigest || '').trim();
  const prodIsHealthy = input.prodHealthy !== false;
  const hasBothLiveDigests = Boolean(effectiveStageDigest && effectiveProdDigest);
  const liveDigestsMatch = hasBothLiveDigests && revisionsMatch({ digest: effectiveProdDigest }, { digest: effectiveStageDigest });
  const liveDigestsMismatch = hasBothLiveDigests && !liveDigestsMatch;
  const prodMatchesStage = input.hasLiveCloudServices
    ? liveDigestsMatch && prodIsHealthy
    : Boolean(effectiveStageSha || effectiveStageDigest) &&
      Boolean(effectiveProdSha || effectiveProdDigest) &&
      revisionsMatch(
        { sha: effectiveProdSha, digest: effectiveProdDigest },
        { sha: effectiveStageSha, digest: effectiveStageDigest },
      ) &&
      prodIsHealthy;
  const stageBare = bareShortId(effectiveStageDigest || effectiveStageSha);
  const prodBare = bareShortId(effectiveProdDigest || effectiveProdSha);
  const stageCiStatus = input.stageCiForDeployedSha || '';
  const stageMovedBehindBase = Boolean(
    targetSha &&
      effectiveStageSha &&
      !revisionsMatch({ sha: effectiveStageSha }, { sha: targetSha }),
  );
  const stageAheadOfProd = hasBothLiveDigests
    ? liveDigestsMismatch
    : Boolean(effectiveStageSha || effectiveStageDigest) && !prodMatchesStage;
  const prodGuards = {
    stageAheadOfProd,
    stageMatchesBase: Boolean(targetSha && effectiveStageSha && !stageMovedBehindBase),
    activeDeployRun: Boolean(stageActive || prodActive),
    stageDigest: effectiveStageDigest,
    prodDigest: effectiveProdDigest,
    stageHealthy: stageIsHealthy,
    prodHealthy: prodIsHealthy,
  };
  const promoteStaleMainNote = stageMovedBehindBase
    ? ` · promotes verified Staging (${shortSha(effectiveStageSha)}), not newer ${baseBranch} (${targetShort})`
    : '';

  /** @type {ReleaseStepState} */
  const deploy_prod = (() => {
    if (!input.prodConfigured) {
      return {
        id: 'deploy_prod',
        label: 'Promote to Production',
        status: 'idle',
        badge: 'Not configured',
        enabled: false,
        primaryCta: 'Promote',
        requiresConfirm: true,
        reason: 'Connect a Production deploy command or workflow to enable.',
      };
    }
    if (!deployAllowedByRole) {
      return {
        id: 'deploy_prod',
        label: 'Promote to Production',
        status: 'blocked',
        badge: 'Locked',
        enabled: false,
        primaryCta: 'Promote',
        requiresConfirm: true,
        reason: roleDeployLockReason,
      };
    }
    if (rollbackActive) {
      return {
        id: 'deploy_prod',
        label: 'Promote to Production',
        status: 'waiting',
        badge: 'Waiting',
        enabled: false,
        primaryCta: 'Promote',
        requiresConfirm: true,
        reason: formatWaitingForRunReason('Production rollback', input.rollbackRun),
        runUrl: String(input.rollbackRun?.url || ''),
      };
    }
    if (prodActive) {
      return {
        id: 'deploy_prod',
        label: 'Promote to Production',
        status: 'running',
        badge: 'Running',
        enabled: false,
        primaryCta: 'Deploying…',
        secondaryCta: 'Cancel Run',
        requiresConfirm: true,
        reason: formatWaitingForRunReason('Production deploy', input.prodRun),
        runId: String(input.prodRun?.databaseId || ''),
        runUrl: String(input.prodRun?.url || ''),
        targetSha: effectiveStageSha,
        imageDigest: effectiveStageDigest,
      };
    }
    if (stageActive) {
      return {
        id: 'deploy_prod',
        label: 'Promote to Production',
        status: 'waiting',
        badge: 'Waiting for Staging',
        enabled: false,
        primaryCta: 'Promote',
        requiresConfirm: true,
        reason: formatWaitingForRunReason('Stage deploy', input.stageRun),
        runUrl: String(input.stageRun?.url || ''),
      };
    }
    if (input.stageQueryError) {
      return {
        id: 'deploy_prod',
        label: 'Promote to Production',
        status: 'blocked',
        badge: 'Unknown',
        enabled: false,
        primaryCta: 'Promote',
        requiresConfirm: true,
        reason: 'Unable to verify upstream status',
      };
    }
    const stageConclusion = String(input.stageRun?.conclusion || '').trim().toLowerCase();
    const stageRunStatus = String(input.stageRun?.status || '').trim().toLowerCase();
    const stageRunFailed =
      stageRunStatus === 'completed' &&
      (stageConclusion === 'failure' ||
        stageConclusion === 'cancelled' ||
        stageConclusion === 'timed_out' ||
        stageConclusion === 'action_required' ||
        stageConclusion === 'startup_failure');
    if (stageRunFailed) {
      return {
        id: 'deploy_prod',
        label: 'Promote to Production',
        status: 'blocked',
        badge: 'Waiting for Staging',
        enabled: false,
        primaryCta: 'Promote',
        secondaryCta: 'Fix in Chat',
        requiresConfirm: true,
        reason: 'Latest Staging deploy failed — fix Staging before promoting to Production.',
        runId: String(input.stageRun?.databaseId || ''),
        runUrl: String(input.stageRun?.url || ''),
      };
    }
    if (input.hasLiveCloudServices && !hasBothLiveDigests) {
      const ghStageShort = shortSha(effectiveStageSha);
      const ghProdShort = shortSha(effectiveProdSha);
      if (ghStageShort && ghProdShort && !revisionsMatch({ sha: effectiveProdSha }, { sha: effectiveStageSha })) {
        return {
          id: 'deploy_prod',
          label: 'Promote to Production',
          status: 'idle',
          badge: 'Update available',
          enabled: true,
          primaryCta: 'Promote to Prod',
          requiresConfirm: true,
          reason: `Prod behind Stage · ${ghProdShort} → ${ghStageShort}${promoteStaleMainNote}`,
          targetSha: effectiveStageSha,
          imageDigest: effectiveStageDigest,
        };
      }
      if (
        !effectiveStageDigest &&
        !effectiveProdDigest &&
        ghStageShort &&
        ghProdShort &&
        revisionsMatch({ sha: effectiveProdSha }, { sha: effectiveStageSha })
      ) {
        return {
          id: 'deploy_prod',
          label: 'Promote to Production',
          status: 'up_to_date',
          badge: 'Up to Date',
          enabled: false,
          primaryCta: 'Up to Date',
          requiresConfirm: true,
          reason: `Matches Stage (${ghStageShort}) via GitHub runs`,
        };
      }
      const unverifiedReason =
        ghStageShort && ghProdShort
          ? `GitHub runs match (${ghStageShort}), but live Cloud Run image digests could not be verified (retry or re-authenticate gcloud).`
          : 'Unknown / Stale check — could not verify live Cloud Run image digests for both Stage and Prod (retry or re-authenticate gcloud).';
      return {
        id: 'deploy_prod',
        label: 'Promote to Production',
        status: 'blocked',
        badge: 'Unverified',
        enabled: false,
        primaryCta: 'Promote',
        secondaryCta: 'Retry',
        requiresConfirm: true,
        reason: unverifiedReason,
      };
    }
    if (!stageIsHealthy && (effectiveStageSha || effectiveStageDigest)) {
      return {
        id: 'deploy_prod',
        label: 'Promote to Production',
        status: 'blocked',
        badge: 'Locked',
        enabled: false,
        primaryCta: 'Promote',
        requiresConfirm: true,
        reason: 'Staging is unhealthy — verify Staging health before promoting to Production.',
      };
    }
    if (!hasVerifiedLiveStage) {
      return {
        id: 'deploy_prod',
        label: 'Promote to Production',
        status: 'blocked',
        badge: 'Locked',
        enabled: false,
        primaryCta: 'Promote',
        requiresConfirm: true,
        reason: 'Deploy and verify Staging first',
      };
    }
    if (prodMatchesStage) {
      return {
        id: 'deploy_prod',
        label: 'Promote to Production',
        status: 'up_to_date',
        badge: 'Up to Date',
        enabled: false,
        primaryCta: 'Up to Date',
        requiresConfirm: true,
        reason: `Matches Staging · ${stageBare}`,
        runUrl: String(input.prodRun?.url || ''),
        targetSha: effectiveProdSha,
        imageDigest: effectiveProdDigest,
      };
    }
    if (liveDigestsMismatch) {
      return {
        id: 'deploy_prod',
        label: 'Promote to Production',
        status: 'idle',
        badge: 'Update available',
        enabled: true,
        primaryCta: 'Promote to Prod',
        requiresConfirm: true,
        reason: `Prod behind Stage · ${prodBare} → ${stageBare}${promoteStaleMainNote}`,
        targetSha: effectiveStageSha,
        imageDigest: effectiveStageDigest,
      };
    }
    if (stageCiStatus === 'failure' || stageCiStatus === 'pending') {
      return {
        id: 'deploy_prod',
        label: 'Promote to Production',
        status: stageCiStatus === 'failure' ? 'blocked' : 'waiting',
        badge: 'Locked',
        enabled: false,
        primaryCta: 'Promote to Prod',
        requiresConfirm: true,
        reason: `Waiting for green CI on ${bareShortId(effectiveStageSha) || 'Staging commit'} before promoting.`,
        targetSha: effectiveStageSha,
        imageDigest: effectiveStageDigest,
      };
    }
    return {
      id: 'deploy_prod',
      label: 'Promote to Production',
      status: input.prodRun?.conclusion === 'failure' ? 'failed' : 'idle',
      badge: input.prodRun?.conclusion === 'failure' ? 'Failed' : 'Update available',
      enabled: true,
      primaryCta: 'Promote to Prod',
      requiresConfirm: true,
      reason: prodBare && stageBare
        ? `Prod behind Stage · ${prodBare} → ${stageBare}${promoteStaleMainNote}`
        : stageBare
          ? `Ready to promote Stage · ${stageBare}${promoteStaleMainNote}`
          : 'Ready to promote Stage to Prod.',
      targetSha: effectiveStageSha,
      imageDigest: effectiveStageDigest,
    };
  })();
  // Expose exact boolean guard diagnostics on deploy_prod for transparent auditing
  Object.assign(deploy_prod, { guards: prodGuards });

  // 7. Rollback Production
  /** @type {ReleaseStepState} */
  const rollback_prod = (() => {
    if (!input.rollbackConfigured) {
      return {
        id: 'rollback_prod',
        label: 'Rollback Production',
        status: 'idle',
        badge: 'Not configured',
        enabled: false,
        primaryCta: 'Rollback',
        requiresConfirm: true,
        reason: 'No rollback command configured.',
      };
    }
    if (!deployAllowedByRole) {
      return {
        id: 'rollback_prod',
        label: 'Rollback Production',
        status: 'blocked',
        badge: 'Locked',
        enabled: false,
        primaryCta: 'Rollback',
        requiresConfirm: true,
        reason: roleDeployLockReason,
      };
    }
    // Emergency rollback must NEVER lock on CI or Staging runs — only guard when a rollback itself is running.
    if (rollbackActive) {
      return {
        id: 'rollback_prod',
        label: 'Rollback Production',
        status: 'running',
        badge: 'Running',
        enabled: false,
        primaryCta: 'Rolling back…',
        requiresConfirm: true,
        reason: formatWaitingForRunReason('Production rollback', input.rollbackRun),
        runId: String(input.rollbackRun?.databaseId || ''),
        runUrl: String(input.rollbackRun?.url || ''),
      };
    }
    if (!input.hasPreviousProdRevision) {
      return {
        id: 'rollback_prod',
        label: 'Rollback Production',
        status: 'blocked',
        badge: 'Unavailable',
        enabled: false,
        primaryCta: 'Rollback',
        requiresConfirm: true,
        reason: 'No previous Production revision available to roll back to.',
      };
    }
    return {
      id: 'rollback_prod',
      label: 'Rollback Production',
      status: input.rollbackStatus === 'failed' ? 'failed' : 'idle',
      badge: input.rollbackStatus === 'failed' ? 'Failed' : 'Ready',
      enabled: true,
      primaryCta: 'Rollback',
      requiresConfirm: true,
      reason: 'Run Rollback Production from GitHub Actions to restore the previous live revision.',
    };
  })();

  const steps = {
    local_checks,
    pr,
    target_ci,
    deploy_stage,
    stage_e2e,
    deploy_prod,
    rollback_prod,
  };
  return {
    activeGlobalRun,
    ...(roleInfo
      ? {
          role: roleInfo.role,
          roleLabel: roleInfo.roleLabel,
          roleReason: roleInfo.roleReason,
          canDeploy: roleInfo.canDeploy,
          canReview: roleInfo.canReview,
          ...(typeof roleInfo.canAdminRepo === 'boolean' ? { canAdminRepo: roleInfo.canAdminRepo } : {}),
          ...(typeof roleInfo.canAccessHosting === 'boolean' ? { canAccessHosting: roleInfo.canAccessHosting } : {}),
          ...(typeof roleInfo.codeownersMismatch === 'boolean' ? { codeownersMismatch: roleInfo.codeownersMismatch } : {}),
          ...(roleInfo.codeownersWarning ? { codeownersWarning: roleInfo.codeownersWarning } : {}),
        }
      : {}),
    steps,
    nextAction: deriveNextActionFromSteps(steps),
    matrix: [
      local_checks,
      pr,
      target_ci,
      deploy_stage,
      stage_e2e,
      deploy_prod,
      rollback_prod,
    ],
  };
}

/**
 * Single Source of Truth top-banner summary derived directly from `computeReleasePipelineState` steps.
 * Guarantees the top banner NEVER contradicts the step rows below it.
 *
 * @param {{
 *   pr: ReleaseStepState,
 *   target_ci: ReleaseStepState,
 *   deploy_stage: ReleaseStepState,
 *   deploy_prod: ReleaseStepState,
 * }} steps
 * @returns {{ id: string, label: string, reason: string, blocked: boolean }}
 */
function deriveNextActionFromSteps(steps) {
  if (steps.deploy_prod.status === 'running') {
    return {
      id: 'deploy_prod',
      label: 'Production deploying…',
      reason: steps.deploy_prod.reason,
      blocked: true,
    };
  }
  if (steps.deploy_stage.status === 'running') {
    return {
      id: 'deploy_stage',
      label: 'Staging deploying…',
      reason: steps.deploy_stage.reason,
      blocked: true,
    };
  }
  if (steps.pr.status === 'waiting') {
    return {
      id: 'wait_ci',
      label: 'Waiting for PR CI',
      reason: steps.pr.reason,
      blocked: true,
    };
  }
  if (steps.pr.status === 'failed') {
    return {
      id: 'wait_ci',
      label: 'Fix PR checks',
      reason: steps.pr.reason,
      blocked: true,
    };
  }
  if (steps.pr.status === 'passed' && steps.pr.enabled) {
    return {
      id: 'merge_pr',
      label: 'Merge PR',
      reason: steps.pr.reason,
      blocked: false,
    };
  }
  if (steps.pr.status === 'idle' && steps.pr.enabled) {
    return {
      id: 'send_pr',
      label: 'Send to GitHub (PR)',
      reason: steps.pr.reason,
      blocked: false,
    };
  }
  if (steps.deploy_stage.enabled) {
    return {
      id: 'deploy_stage',
      label: steps.deploy_stage.primaryCta,
      reason: steps.deploy_stage.reason,
      blocked: false,
    };
  }
  if (steps.deploy_stage.status === 'waiting' || steps.deploy_stage.status === 'blocked') {
    return {
      id: 'deploy_stage',
      label: 'Staging blocked',
      reason: steps.deploy_stage.reason,
      blocked: true,
    };
  }
  if (steps.deploy_prod.enabled) {
    return {
      id: 'promote_prod',
      label: steps.deploy_prod.primaryCta,
      reason: steps.deploy_prod.reason,
      blocked: false,
    };
  }
  if (steps.deploy_stage.status === 'up_to_date' && steps.deploy_prod.status === 'up_to_date') {
    return {
      id: 'done',
      label: 'Up to Date',
      reason: 'Staging and Production are both up to date.',
      blocked: false,
    };
  }
  if (steps.deploy_stage.status === 'up_to_date') {
    return {
      id: 'done',
      label: 'Staging Up to Date',
      reason: steps.deploy_stage.reason,
      blocked: false,
    };
  }
  return {
    id: 'done',
    label: 'Up to Date',
    reason: 'Everything linked is current for this commit.',
    blocked: false,
  };
}

/**
 * Plain-English working-branch mental model shown to the left of `baseBranch`
 * when the user is on a separate branch (or has local edits / conflicts).
 *
 * @param {{
 *   isRepo?: boolean,
 *   branch?: string,
 *   baseBranch?: string,
 *   dirtyCount?: number,
 *   aheadCount?: number,
 *   behindCount?: number,
 *   baseBehindCount?: number,
 *   hasOpenPr?: boolean,
 *   prNumber?: number | null,
 *   prMergeable?: boolean | null,
 *   prStepStatus?: string,
 *   canReview?: boolean,
 *   canDeploy?: boolean,
 * }} [input]
 * @returns {{
 *   onFeatureBranch: boolean,
 *   branch: string,
 *   baseBranch: string,
 *   behindBase: number,
 *   hasConflict: boolean,
 *   hasLocalEdits: boolean,
 *   chipLabel: string,
 *   chipMeta: string,
 *   chipState: 'ok' | 'drift' | 'error',
 *   subtitle: string,
 * }}
 */
export function resolveBranchMentalModel(input = {}) {
  const isRepo = Boolean(input?.isRepo);
  const branch = String(input?.branch || '').trim();
  const baseBranch = String(input?.baseBranch || 'main').trim() || 'main';
  const dirtyCount = Number(input?.dirtyCount) || 0;
  const aheadCount = Number(input?.aheadCount) || 0;
  const behindBase = Math.max(Number(input?.behindCount) || 0, Number(input?.baseBehindCount) || 0);
  const hasOpenPr = Boolean(input?.hasOpenPr);
  const prNumber = input?.prNumber ? `#${input.prNumber}` : 'PR';
  const hasConflict = input?.prMergeable === false || input?.prStepStatus === 'blocked';
  const hasLocalEdits = isRepo && (dirtyCount > 0 || aheadCount > 0);
  const onFeatureBranch = Boolean(isRepo && branch && branch !== baseBranch);

  let chipMeta = '';
  /** @type {'ok' | 'drift' | 'error'} */
  let chipState = 'ok';
  let subtitle = '';

  if (hasConflict) {
    chipMeta = 'conflict';
    chipState = 'error';
    subtitle = `${prNumber} conflicts with ${baseBranch} — resolve before merge`;
  } else if (onFeatureBranch && behindBase > 0) {
    chipMeta = `behind ${behindBase}`;
    chipState = 'drift';
    subtitle = `${baseBranch} moved ahead by ${behindBase} commit${behindBase === 1 ? '' : 's'} — update ${branch} before merging`;
  } else if (!onFeatureBranch && hasLocalEdits) {
    const editLabel = dirtyCount > 0 ? `${dirtyCount} edit${dirtyCount === 1 ? '' : 's'}` : `${aheadCount} ahead`;
    chipMeta = editLabel;
    chipState = 'drift';
    subtitle = `You're on ${baseBranch} (${editLabel}) — changes will go to a new branch & PR`;
  } else if (onFeatureBranch && hasLocalEdits) {
    const editLabel = dirtyCount > 0 ? `${dirtyCount} edit${dirtyCount === 1 ? '' : 's'}` : `${aheadCount} unpushed`;
    chipMeta = editLabel;
    chipState = 'drift';
    subtitle = `Working on ${branch} · ${editLabel} not in ${baseBranch} yet`;
  } else if (onFeatureBranch && hasOpenPr) {
    chipMeta = `${prNumber} open`;
    chipState = 'ok';
    subtitle = `${prNumber} open for ${branch} → ${baseBranch}`;
  } else if (onFeatureBranch) {
    chipMeta = '';
    chipState = 'ok';
    subtitle = `Working on ${branch} · synced with ${baseBranch}`;
  }

  return {
    onFeatureBranch,
    branch,
    baseBranch,
    behindBase,
    hasConflict,
    hasLocalEdits,
    chipLabel: onFeatureBranch ? `You: ${branch}` : '',
    chipMeta,
    chipState,
    subtitle,
  };
}

/**
 * Role-aware single-source-of-truth label & dot for both the top-right
 * Publish button and the popover header title.
 *
 * Builders (branch-only) never see `Deploy Stage` / `Promote Prod` / `Merge PR`.
 * Reviewers see `Ready to merge` when an open PR is green, but not deploy labels.
 * Release Owners see the full pipeline through Production.
 *
 * @param {{
 *   mode?: string,
 *   fallbackLabel?: string,
 *   role?: 'builder' | 'reviewer' | 'release_owner' | string,
 *   canReview?: boolean,
 *   canDeploy?: boolean,
 *   rollbackRunning?: boolean,
 *   deployRunning?: boolean,
 *   hasPreviewError?: boolean,
 *   lastRunFailed?: boolean,
 *   anyRemoteDeployFailed?: boolean,
 *   hasConflict?: boolean,
 *   onFeatureBranch?: boolean,
 *   behindBase?: number,
 *   hasLocalEdits?: boolean,
 *   hasOpenPr?: boolean,
 *   prPending?: number,
 *   prChecksGreen?: boolean,
 *   stageBehind?: boolean,
 *   prodBehind?: boolean,
 *   needsRepublish?: boolean,
 *   hasAnyLink?: boolean,
 * }} [input]
 * @returns {{
 *   label: string,
 *   dotClass: 'error' | 'warn' | 'live' | '',
 * }}
 */
export function resolveRoleAwareCtaLabel(input = {}) {
  const mode = String(input?.mode || 'full');
  const fallbackLabel = String(input?.fallbackLabel || 'Publish');
  const role = String(input?.role || '').trim();
  const canDeploy = typeof input?.canDeploy === 'boolean' ? input.canDeploy : role === 'release_owner' || role === '';
  const canReview = typeof input?.canReview === 'boolean' ? input.canReview : role === 'reviewer' || canDeploy;

  if (mode === 'none') {
    return {
      label: fallbackLabel,
      dotClass: input?.hasAnyLink ? 'live' : '',
    };
  }
  if (canDeploy && input?.rollbackRunning) {
    return { label: 'Rolling back…', dotClass: 'warn' };
  }
  if (canDeploy && input?.deployRunning) {
    return { label: 'Deploying…', dotClass: 'warn' };
  }
  if (input?.hasPreviewError || input?.lastRunFailed || (canDeploy && input?.anyRemoteDeployFailed)) {
    return { label: 'Fix Failure', dotClass: 'error' };
  }
  if (input?.hasConflict) {
    return { label: 'Fix Conflicts', dotClass: 'error' };
  }
  if (input?.onFeatureBranch && Number(input?.behindBase || 0) > 0) {
    return { label: 'Sync Branch', dotClass: 'warn' };
  }
  if (input?.hasLocalEdits) {
    return { label: 'Open PR', dotClass: 'warn' };
  }
  if (input?.hasOpenPr && Number(input?.prPending || 0) > 0) {
    return { label: 'Waiting CI…', dotClass: 'warn' };
  }
  if (input?.hasOpenPr && input?.prChecksGreen) {
    return canReview
      ? { label: 'Ready to merge', dotClass: 'warn' }
      : { label: 'Waiting review', dotClass: 'live' };
  }
  if (canDeploy && input?.stageBehind) {
    return { label: 'Deploy Stage', dotClass: 'warn' };
  }
  if (canDeploy && input?.prodBehind) {
    return { label: 'Promote Prod', dotClass: 'warn' };
  }
  if (canDeploy && input?.needsRepublish) {
    return { label: 'Republish', dotClass: 'warn' };
  }
  if (!canDeploy) {
    return { label: 'Up to Date', dotClass: input?.hasAnyLink ? 'live' : '' };
  }
  return {
    label: fallbackLabel,
    dotClass: input?.hasAnyLink ? 'live' : '',
  };
}
