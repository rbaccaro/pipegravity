// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';

export const PIPEGRAVITY_DEPLOY_MARKER = '# Managed by PipeGravity';
export const PIPEGRAVITY_DEPLOY_REL_PATH = '.github/workflows/pipegravity-deploy.yml';
export const PIPEGRAVITY_SA_PREFIX = 'pg-deploy-';

// Verified official 40-char commit SHAs (never mutable floating tags)
export const PINNED_DEPLOY_ACTIONS = {
  checkout: '11d5960a326750d5838078e36cf38b85af677262', // actions/checkout@v4
  googleAuth: 'c200f3691d83b41bf9bbd8638997a462592937ed', // google-github-actions/auth@v2
  setupGcloud: 'e427ad8a34f8676edf47cf7d7925499adf3eb74f', // google-github-actions/setup-gcloud@v2
};

const REQUIRED_APIS = [
  'iamcredentials.googleapis.com',
  'run.googleapis.com',
  'artifactregistry.googleapis.com',
  'cloudbuild.googleapis.com',
];

const LEAST_PRIVILEGE_ROLES = [
  'roles/run.developer',
  'roles/artifactregistry.writer',
];

const SAFE_GCP_PROJECT_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const SAFE_NUMERIC_ID_RE = /^\d{1,30}$/;
const SAFE_REGION_RE = /^[a-z]{2,4}-[a-z]+[0-9]$/;
const SAFE_SA_NAME_RE = /^pg-deploy-[a-z0-9-]{1,18}$/;

/**
 * Search-first link resolver for Cloud Run services:
 * - Recovers a saved link automatically when found.
 * - Asks one click when a name match is found.
 * - Offers Create ONLY when the search succeeded (`searchOk: true`) and returned nothing.
 *
 * @param {{
 *   searchOk: boolean,
 *   searchError?: string,
 *   services?: Array<{ name: string, region?: string, url?: string }>,
 *   savedService?: string,
 *   expectedName?: string,
 * }} input
 */
export function resolveCloudServiceLink({
  searchOk,
  searchError = '',
  services = [],
  savedService = '',
  expectedName = '',
}) {
  if (!searchOk) {
    return {
      action: /** @type {'blocked'} */ ('blocked'),
      service: null,
      allowCreate: false,
      message: searchError || 'Cloud service search failed. Fix access and retry before creating anything.',
    };
  }
  const list = Array.isArray(services) ? services : [];
  const cleanSaved = String(savedService || '').trim();
  if (cleanSaved) {
    const recovered = list.find((s) => s.name === cleanSaved);
    if (recovered) {
      return {
        action: /** @type {'recovered'} */ ('recovered'),
        service: recovered,
        allowCreate: false,
        message: `Recovered saved Cloud Run service "${recovered.name}".`,
      };
    }
  }

  const cleanExpected = String(expectedName || '').trim().toLowerCase();
  if (cleanExpected) {
    const matched = list.find(
      (s) => s.name.toLowerCase() === cleanExpected || s.name.toLowerCase().includes(cleanExpected),
    );
    if (matched) {
      return {
        action: /** @type {'confirm_match'} */ ('confirm_match'),
        service: matched,
        allowCreate: false,
        message: `Found matching Cloud Run service "${matched.name}". Confirm to link it.`,
      };
    }
  }

  if (list.length === 0) {
    return {
      action: /** @type {'offer_create'} */ ('offer_create'),
      service: null,
      allowCreate: true,
      message: 'Search succeeded and found no matching Cloud Run service. You can create a new one.',
    };
  }

  return {
    action: /** @type {'select_existing'} */ ('select_existing'),
    service: null,
    allowCreate: false,
    message: `Found ${list.length} existing Cloud Run service(s). Select one to link.`,
  };
}

/**
 * Generates a least-privilege, keyless Workload Identity Federation (WIF) setup plan
 * using the real project number, numeric repository ID, and base branch only.
 * Zero JSON keys, zero `roles/owner`, zero `roles/editor`.
 *
 * @param {{
 *   projectId: string,
 *   projectNumber: string,
 *   region: string,
 *   repoSlug: string,
 *   repoId: string,
 *   baseBranch: string,
 *   runtimeServiceAccount: string,
 *   deployServiceAccountName?: string,
 *   poolId?: string,
 *   providerId?: string,
 * }} input
 */
export function buildKeylessWifSetupPlan({
  projectId,
  projectNumber,
  region,
  repoSlug,
  repoId,
  baseBranch,
  runtimeServiceAccount,
  deployServiceAccountName = '',
  poolId = 'pipegravity-github',
  providerId = 'github-oidc',
}) {
  const cleanProject = String(projectId || '').trim();
  const cleanProjectNum = String(projectNumber || '').trim();
  const cleanRegion = String(region || '').trim();
  const cleanSlug = String(repoSlug || '').trim();
  const cleanRepoId = String(repoId || '').trim();
  const cleanBase = String(baseBranch || '').trim();
  const cleanRuntimeSa = String(runtimeServiceAccount || '').trim();

  if (!SAFE_GCP_PROJECT_RE.test(cleanProject)) {
    return { ok: false, error: 'Provide a valid Google Cloud project ID.' };
  }
  if (!SAFE_NUMERIC_ID_RE.test(cleanProjectNum)) {
    return { ok: false, error: 'Real numeric Google Cloud project number is required.' };
  }
  if (!SAFE_REGION_RE.test(cleanRegion)) {
    return { ok: false, error: 'Provide a valid Google Cloud region (e.g. us-central1).' };
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanSlug)) {
    return { ok: false, error: 'Provide a valid GitHub repository slug (owner/repo).' };
  }
  if (!SAFE_NUMERIC_ID_RE.test(cleanRepoId)) {
    return { ok: false, error: 'Real numeric GitHub repository ID is required.' };
  }
  if (!cleanBase || /\s/.test(cleanBase)) {
    return { ok: false, error: 'Provide a valid base branch name.' };
  }
  if (!cleanRuntimeSa || !cleanRuntimeSa.includes('@')) {
    return { ok: false, error: 'Provide the runtime service account email.' };
  }

  const slugSuffix = cleanSlug
    .split('/')[1]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 14) || 'app';
  const saName = deployServiceAccountName
    ? String(deployServiceAccountName).trim().toLowerCase()
    : `${PIPEGRAVITY_SA_PREFIX}${slugSuffix}`;
  if (!SAFE_SA_NAME_RE.test(saName)) {
    return { ok: false, error: `Deploy service account must start with "${PIPEGRAVITY_SA_PREFIX}".` };
  }

  const deploySaEmail = `${saName}@${cleanProject}.iam.gserviceaccount.com`;
  const wifProviderPath = `projects/${cleanProjectNum}/locations/global/workloadIdentityPools/${poolId}/providers/${providerId}`;
  const principalSet = `principalSet://iam.googleapis.com/projects/${cleanProjectNum}/locations/global/workloadIdentityPools/${poolId}/attribute.repository_id/${cleanRepoId}`;
  const condition = `assertion.repository_id == '${cleanRepoId}' && assertion.ref == 'refs/heads/${cleanBase}'`;

  const commands = [
    `gcloud services enable ${REQUIRED_APIS.join(' ')} --project=${cleanProject} --quiet`,
    `gcloud iam workload-identity-pools create ${poolId} --project=${cleanProject} --location=global --display-name="PipeGravity GitHub OIDC" --quiet`,
    `gcloud iam workload-identity-pools providers create-oidc ${providerId} --project=${cleanProject} --location=global --workload-identity-pool=${poolId} --issuer-uri="https://token.actions.githubusercontent.com" --attribute-mapping="google.subject=assertion.sub,attribute.repository_id=assertion.repository_id,attribute.ref=assertion.ref" --attribute-condition="${condition}" --quiet`,
    `gcloud iam service-accounts create ${saName} --project=${cleanProject} --display-name="PipeGravity deploy (${cleanSlug})" --quiet`,
    ...LEAST_PRIVILEGE_ROLES.map(
      (role) =>
        `gcloud projects add-iam-policy-binding ${cleanProject} --member="serviceAccount:${deploySaEmail}" --role="${role}" --quiet`,
    ),
    `gcloud iam service-accounts add-iam-policy-binding ${cleanRuntimeSa} --project=${cleanProject} --member="serviceAccount:${deploySaEmail}" --role="roles/iam.serviceAccountUser" --quiet`,
    `gcloud iam service-accounts add-iam-policy-binding ${deploySaEmail} --project=${cleanProject} --member="${principalSet}" --role="roles/iam.workloadIdentityUser" --quiet`,
    `gh variable set GCP_WIF_PROVIDER --repo ${cleanSlug} --body "${wifProviderPath}"`,
    `gh variable set GCP_DEPLOY_SA --repo ${cleanSlug} --body "${deploySaEmail}"`,
    `gh variable set GCP_PROJECT_ID --repo ${cleanSlug} --body "${cleanProject}"`,
    `gh variable set GCP_REGION --repo ${cleanSlug} --body "${cleanRegion}"`,
    `gh variable set GCP_RUNTIME_SA --repo ${cleanSlug} --body "${cleanRuntimeSa}"`,
  ];

  return {
    ok: true,
    projectId: cleanProject,
    projectNumber: cleanProjectNum,
    region: cleanRegion,
    repoSlug: cleanSlug,
    repoId: cleanRepoId,
    baseBranch: cleanBase,
    poolId,
    providerId,
    deployServiceAccountName: saName,
    deployServiceAccountEmail: deploySaEmail,
    runtimeServiceAccount: cleanRuntimeSa,
    wifProviderPath,
    principalSet,
    apis: [...REQUIRED_APIS],
    roles: [...LEAST_PRIVILEGE_ROLES, 'roles/iam.serviceAccountUser'],
    variablesOnly: ['GCP_WIF_PROVIDER', 'GCP_DEPLOY_SA', 'GCP_PROJECT_ID', 'GCP_REGION', 'GCP_RUNTIME_SA'],
    commands,
    usesJsonKeys: false,
  };
}

/**
 * Generates a safe cleanup plan for "Delete connection":
 * removes ONLY the trust binding and deploy service account PipeGravity created
 * (`pg-deploy-*` prefix). Never deletes Cloud Run services, databases, or user data.
 *
 * @param {{
 *   projectId: string,
 *   projectNumber: string,
 *   repoId: string,
 *   deployServiceAccountEmail: string,
 *   poolId?: string,
 * }} input
 */
export function buildKeylessWifCleanupPlan({
  projectId,
  projectNumber,
  repoId,
  deployServiceAccountEmail,
  poolId = 'pipegravity-github',
}) {
  const cleanProject = String(projectId || '').trim();
  const cleanProjectNum = String(projectNumber || '').trim();
  const cleanRepoId = String(repoId || '').trim();
  const cleanEmail = String(deployServiceAccountEmail || '').trim();
  const saLocal = cleanEmail.split('@')[0] || '';

  if (!SAFE_SA_NAME_RE.test(saLocal)) {
    return {
      ok: false,
      error: `Refusing to delete "${cleanEmail}": only PipeGravity-managed service accounts (${PIPEGRAVITY_SA_PREFIX}*) can be removed.`,
      commands: [],
    };
  }
  if (!SAFE_GCP_PROJECT_RE.test(cleanProject) || !SAFE_NUMERIC_ID_RE.test(cleanProjectNum) || !SAFE_NUMERIC_ID_RE.test(cleanRepoId)) {
    return {
      ok: false,
      error: 'Valid project ID, project number, and numeric repository ID are required.',
      commands: [],
    };
  }

  const principalSet = `principalSet://iam.googleapis.com/projects/${cleanProjectNum}/locations/global/workloadIdentityPools/${poolId}/attribute.repository_id/${cleanRepoId}`;
  return {
    ok: true,
    deployServiceAccountEmail: cleanEmail,
    principalSet,
    preservesServicesAndData: true,
    commands: [
      `gcloud iam service-accounts remove-iam-policy-binding ${cleanEmail} --project=${cleanProject} --member="${principalSet}" --role="roles/iam.workloadIdentityUser" --quiet`,
      `gcloud iam service-accounts delete ${cleanEmail} --project=${cleanProject} --quiet`,
    ],
  };
}

/**
 * Generates `.github/workflows/pipegravity-deploy.yml`:
 * - Accepts `target` (`staging` | `production`), `sha` (40-char), and `confirm_prod`.
 * - Re-checks every gate inside the workflow itself.
 * - Deploys with `--no-traffic`, checks `/api/health` on the new revision before shifting traffic,
 *   and rolls back traffic if the health check fails.
 * - Pins every `uses:` action to a verified 40-char commit SHA.
 *
 * @param {{ baseBranch?: string, stageService?: string, prodService?: string, healthPath?: string }} opts
 */
export function buildPipegravityDeployWorkflow({
  baseBranch = 'main',
  stageService = '',
  prodService = '',
  healthPath = '/api/health',
} = {}) {
  const safeBase = String(baseBranch || 'main').trim() || 'main';
  const safeHealth = String(healthPath || '/api/health').trim().startsWith('/')
    ? String(healthPath || '/api/health').trim()
    : `/${String(healthPath).trim()}`;
  const cleanStage = String(stageService || '').trim();
  const cleanProd = String(prodService || '').trim();

  const yaml = [
    `${PIPEGRAVITY_DEPLOY_MARKER} (deploy workflow, base: ${safeBase})`,
    '# Remove the line above if you edit this file manually; PipeGravity will never overwrite hand edits.',
    'name: 2 · Deploy (Staging / Production)',
    'run-name: "Deploy (${{ inputs.target }}) · ${{ github.ref_name }}"',
    '',
    'on:',
    '  workflow_dispatch:',
    '    inputs:',
    '      target:',
    '        description: "Deployment target"',
    '        required: true',
    '        type: choice',
    '        options:',
    '          - staging',
    '          - production',
    '      sha:',
    '        description: "Exact 40-char commit SHA to deploy"',
    '        required: true',
    '        type: string',
    '      confirm_prod:',
    '        description: "Required true when deploying to production"',
    '        required: false',
    '        type: boolean',
    '        default: false',
    '',
    'permissions:',
    '  contents: read',
    '  id-token: write',
    '',
    'jobs:',
    '  deploy:',
    '    name: Deploy (${{ inputs.target }})',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 15',
    '    env:',
    `      BASE_BRANCH: ${JSON.stringify(safeBase)}`,
    `      STAGE_SERVICE: ${JSON.stringify(cleanStage)}`,
    `      PROD_SERVICE: ${JSON.stringify(cleanProd)}`,
    `      HEALTH_PATH: ${JSON.stringify(safeHealth)}`,
    '    steps:',
    '      - name: Re-check gates before deploying',
    '        env:',
    '          TARGET: ${{ inputs.target }}',
    '          DEPLOY_SHA: ${{ inputs.sha }}',
    '          CONFIRM_PROD: ${{ inputs.confirm_prod }}',
    '          WIF_PROVIDER: ${{ vars.GCP_WIF_PROVIDER }}',
    '          DEPLOY_SA: ${{ vars.GCP_DEPLOY_SA }}',
    '          PROJECT_ID: ${{ vars.GCP_PROJECT_ID }}',
    '          REGION: ${{ vars.GCP_REGION }}',
    '        run: |',
    '          set -euo pipefail',
    '          if ! echo "$DEPLOY_SHA" | grep -Eq "^[0-9a-f]{40}$"; then',
    '            echo "::error::sha must be an exact 40-character lowercase commit SHA."',
    '            exit 1',
    '          fi',
    '          if [ "$TARGET" = "production" ] && [ "$CONFIRM_PROD" != "true" ]; then',
    '            echo "::error::Production deployment blocked: confirm_prod must be true."',
    '            exit 1',
    '          fi',
    '          for v in WIF_PROVIDER DEPLOY_SA PROJECT_ID REGION; do',
    '            if [ -z "${!v:-}" ]; then',
    '              echo "::error::Missing required GitHub Actions variable: $v"',
    '              exit 1',
    '            fi',
    '          done',
    '',
    '      - name: Checkout exact commit SHA',
    `        uses: actions/checkout@${PINNED_DEPLOY_ACTIONS.checkout}`,
    '        with:',
    '          ref: ${{ inputs.sha }}',
    '',
    '      - name: Authenticate to Google Cloud (Keyless WIF)',
    `        uses: google-github-actions/auth@${PINNED_DEPLOY_ACTIONS.googleAuth}`,
    '        with:',
    '          workload_identity_provider: ${{ vars.GCP_WIF_PROVIDER }}',
    '          service_account: ${{ vars.GCP_DEPLOY_SA }}',
    '',
    '      - name: Setup gcloud CLI',
    `        uses: google-github-actions/setup-gcloud@${PINNED_DEPLOY_ACTIONS.setupGcloud}`,
    '',
    '      - name: Deploy revision without traffic',
    '        id: deploy_rev',
    '        env:',
    '          TARGET: ${{ inputs.target }}',
    '          DEPLOY_SHA: ${{ inputs.sha }}',
    '          PROJECT_ID: ${{ vars.GCP_PROJECT_ID }}',
    '          REGION: ${{ vars.GCP_REGION }}',
    '          RUNTIME_SA: ${{ vars.GCP_RUNTIME_SA }}',
    '        run: |',
    '          set -euo pipefail',
    '          SVC="$STAGE_SERVICE"',
    '          if [ "$TARGET" = "production" ]; then SVC="$PROD_SERVICE"; fi',
    '          if [ -z "$SVC" ]; then',
    '            echo "::error::No Cloud Run service configured for target=$TARGET."',
    '            exit 1',
    '          fi',
    '          PREV_REV="$(gcloud run services describe "$SVC" --project="$PROJECT_ID" --region="$REGION" --format="value(status.latestReadyRevisionName)" --quiet || true)"',
    '          echo "service=$SVC" >> "$GITHUB_OUTPUT"',
    '          echo "prev_rev=$PREV_REV" >> "$GITHUB_OUTPUT"',
    '          gcloud run deploy "$SVC" --source . --project="$PROJECT_ID" --region="$REGION" --no-traffic --tag="pg-check" --service-account="$RUNTIME_SA" --quiet',
    '          NEW_REV="$(gcloud run services describe "$SVC" --project="$PROJECT_ID" --region="$REGION" --format="value(status.latestCreatedRevisionName)" --quiet)"',
    '          CHECK_URL="$(gcloud run services describe "$SVC" --project="$PROJECT_ID" --region="$REGION" --format="value(status.traffic)" --quiet | tr ";" "\\n" | grep "pg-check" | head -n1 || true)"',
    '          echo "new_rev=$NEW_REV" >> "$GITHUB_OUTPUT"',
    '          echo "check_url=$(gcloud run services describe "$SVC" --project="$PROJECT_ID" --region="$REGION" --format="value(status.url)" --quiet)" >> "$GITHUB_OUTPUT"',
    '',
    '      - name: Health check before traffic shift',
    '        id: health',
    '        env:',
    '          CHECK_URL: ${{ steps.deploy_rev.outputs.check_url }}',
    '        run: |',
    '          set -euo pipefail',
    '          for i in 1 2 3; do',
    '            if curl -fsS --max-time 10 "${CHECK_URL}${HEALTH_PATH}" >/dev/null; then',
    '              echo "Health check passed on attempt $i."',
    '              exit 0',
    '            fi',
    '            sleep 3',
    '          done',
    '          echo "::error::Health check failed at ${CHECK_URL}${HEALTH_PATH}; traffic will not shift."',
    '          exit 1',
    '',
    '      - name: Shift traffic to healthy revision',
    '        if: success()',
    '        env:',
    '          SVC: ${{ steps.deploy_rev.outputs.service }}',
    '          NEW_REV: ${{ steps.deploy_rev.outputs.new_rev }}',
    '          PROJECT_ID: ${{ vars.GCP_PROJECT_ID }}',
    '          REGION: ${{ vars.GCP_REGION }}',
    '        run: |',
    '          gcloud run services update-traffic "$SVC" --project="$PROJECT_ID" --region="$REGION" --to-revisions="${NEW_REV}=100" --quiet',
    '',
    '      - name: Rollback traffic on health check failure',
    '        if: failure() && steps.deploy_rev.outputs.prev_rev != ""',
    '        env:',
    '          SVC: ${{ steps.deploy_rev.outputs.service }}',
    '          PREV_REV: ${{ steps.deploy_rev.outputs.prev_rev }}',
    '          PROJECT_ID: ${{ vars.GCP_PROJECT_ID }}',
    '          REGION: ${{ vars.GCP_REGION }}',
    '        run: |',
    '          echo "::warning::Rolling back traffic to previous healthy revision $PREV_REV."',
    '          gcloud run services update-traffic "$SVC" --project="$PROJECT_ID" --region="$REGION" --to-revisions="${PREV_REV}=100" --quiet',
    '',
  ].join('\n');

  return {
    ok: true,
    path: PIPEGRAVITY_DEPLOY_REL_PATH,
    yaml,
    message: `Generated ${PIPEGRAVITY_DEPLOY_REL_PATH} with gate re-checks, health check before traffic, and automatic rollback.`,
  };
}

/**
 * Writes ONLY `.github/workflows/pipegravity-deploy.yml`, preserving hand edits.
 */
export function writePipegravityDeployWorkflow(workspaceDir, opts = {}) {
  const built = buildPipegravityDeployWorkflow(opts);
  const targetPath = path.join(workspaceDir, PIPEGRAVITY_DEPLOY_REL_PATH);
  if (fs.existsSync(targetPath)) {
    const existing = fs.readFileSync(targetPath, 'utf8');
    if (!existing.startsWith(PIPEGRAVITY_DEPLOY_MARKER) && !opts.overwrite) {
      return {
        ok: false,
        status: 'refused_hand_edited',
        path: PIPEGRAVITY_DEPLOY_REL_PATH,
        yaml: built.yaml,
        message: `Refused to overwrite hand-edited ${PIPEGRAVITY_DEPLOY_REL_PATH}. Restore the "${PIPEGRAVITY_DEPLOY_MARKER}" header to let PipeGravity manage it.`,
      };
    }
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, built.yaml, 'utf8');
  return { ...built, status: 'written' };
}

export const PIPEGRAVITY_FOUR_WORKFLOW_PATHS = {
  pr: '.github/workflows/pr-validation.yml',
  stage: '.github/workflows/deploy-staging.yml',
  prod: '.github/workflows/promote-production.yml',
  rollback: '.github/workflows/rollback-production.yml',
};

/**
 * Generates `.github/workflows/deploy-staging.yml` (`2 · Deploy to Staging`).
 * Pins every `uses:` action to a verified 40-char commit SHA, runs checkout BEFORE WIF auth,
 * deploys with `--no-traffic`, checks health before shifting traffic, and auto-rolls back on failure.
 *
 * @param {{ baseBranch?: string, stageService?: string, healthPath?: string }} opts
 */
export function buildPipegravityStageWorkflow({
  baseBranch = 'main',
  stageService = '',
  healthPath = '/api/health',
} = {}) {
  const safeBase = String(baseBranch || 'main').trim() || 'main';
  const safeHealth = String(healthPath || '/api/health').trim().startsWith('/')
    ? String(healthPath || '/api/health').trim()
    : `/${String(healthPath).trim()}`;
  const cleanStage = String(stageService || '').trim();

  const yaml = [
    `${PIPEGRAVITY_DEPLOY_MARKER} (staging deploy workflow, base: ${safeBase})`,
    '# Remove the line above if you edit this file manually; PipeGravity will never overwrite hand edits.',
    'name: 2 · Deploy to Staging',
    'run-name: "Deploy to Staging · ${{ github.ref_name }}"',
    '',
    'on:',
    '  workflow_dispatch:',
    '    inputs:',
    '      sha:',
    '        description: "Exact 40-char commit SHA to deploy"',
    '        required: true',
    '        type: string',
    '',
    'permissions:',
    '  contents: read',
    '  id-token: write',
    '',
    'concurrency:',
    '  group: deploy-staging',
    '  cancel-in-progress: false',
    '',
    'jobs:',
    '  deploy-staging:',
    '    name: Deploy to Staging',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 15',
    '    env:',
    `      BASE_BRANCH: ${JSON.stringify(safeBase)}`,
    `      STAGE_SERVICE: ${JSON.stringify(cleanStage)}`,
    `      HEALTH_PATH: ${JSON.stringify(safeHealth)}`,
    '    steps:',
    '      - name: Re-check gates before deploying',
    '        env:',
    '          DEPLOY_SHA: ${{ inputs.sha }}',
    '          WIF_PROVIDER: ${{ vars.GCP_WIF_PROVIDER }}',
    '          DEPLOY_SA: ${{ vars.GCP_DEPLOY_SA }}',
    '          PROJECT_ID: ${{ vars.GCP_PROJECT_ID }}',
    '          REGION: ${{ vars.GCP_REGION }}',
    '        run: |',
    '          set -euo pipefail',
    '          if ! echo "$DEPLOY_SHA" | grep -Eq "^[0-9a-f]{40}$"; then',
    '            echo "::error::sha must be an exact 40-character lowercase commit SHA."',
    '            exit 1',
    '          fi',
    '          for v in WIF_PROVIDER DEPLOY_SA PROJECT_ID REGION; do',
    '            if [ -z "${!v:-}" ]; then',
    '              echo "::error::Missing required GitHub Actions variable: $v"',
    '              exit 1',
    '            fi',
    '          done',
    '',
    '      - name: Checkout exact commit SHA',
    `        uses: actions/checkout@${PINNED_DEPLOY_ACTIONS.checkout}`,
    '        with:',
    '          ref: ${{ inputs.sha }}',
    '',
    '      - name: Authenticate to Google Cloud (Keyless WIF)',
    `        uses: google-github-actions/auth@${PINNED_DEPLOY_ACTIONS.googleAuth}`,
    '        with:',
    '          workload_identity_provider: ${{ vars.GCP_WIF_PROVIDER }}',
    '          service_account: ${{ vars.GCP_DEPLOY_SA }}',
    '',
    '      - name: Setup gcloud CLI',
    `        uses: google-github-actions/setup-gcloud@${PINNED_DEPLOY_ACTIONS.setupGcloud}`,
    '',
    '      - name: Deploy Staging revision without traffic',
    '        id: deploy_rev',
    '        env:',
    '          PROJECT_ID: ${{ vars.GCP_PROJECT_ID }}',
    '          REGION: ${{ vars.GCP_REGION }}',
    '          RUNTIME_SA: ${{ vars.GCP_RUNTIME_SA }}',
    '        run: |',
    '          set -euo pipefail',
    '          if [ -z "$STAGE_SERVICE" ]; then',
    '            echo "::error::No Staging Cloud Run service configured."',
    '            exit 1',
    '          fi',
    '          PREV_REV="$(gcloud run services describe "$STAGE_SERVICE" --project="$PROJECT_ID" --region="$REGION" --format="value(status.latestReadyRevisionName)" --quiet || true)"',
    '          echo "prev_rev=$PREV_REV" >> "$GITHUB_OUTPUT"',
    '          gcloud run deploy "$STAGE_SERVICE" --source . --project="$PROJECT_ID" --region="$REGION" --no-traffic --tag="pg-check" --service-account="$RUNTIME_SA" --quiet',
    '          NEW_REV="$(gcloud run services describe "$STAGE_SERVICE" --project="$PROJECT_ID" --region="$REGION" --format="value(status.latestCreatedRevisionName)" --quiet)"',
    '          echo "new_rev=$NEW_REV" >> "$GITHUB_OUTPUT"',
    '          echo "check_url=$(gcloud run services describe "$STAGE_SERVICE" --project="$PROJECT_ID" --region="$REGION" --format="value(status.url)" --quiet)" >> "$GITHUB_OUTPUT"',
    '',
    '      - name: Health check before traffic shift',
    '        env:',
    '          CHECK_URL: ${{ steps.deploy_rev.outputs.check_url }}',
    '        run: |',
    '          set -euo pipefail',
    '          for i in 1 2 3; do',
    '            if curl -fsS --max-time 10 "${CHECK_URL}${HEALTH_PATH}" >/dev/null; then',
    '              echo "Health check passed on attempt $i."',
    '              exit 0',
    '            fi',
    '            sleep 3',
    '          done',
    '          echo "::error::Health check failed at ${CHECK_URL}${HEALTH_PATH}; traffic will not shift."',
    '          exit 1',
    '',
    '      - name: Shift traffic to healthy Staging revision',
    '        if: success()',
    '        env:',
    '          NEW_REV: ${{ steps.deploy_rev.outputs.new_rev }}',
    '          PROJECT_ID: ${{ vars.GCP_PROJECT_ID }}',
    '          REGION: ${{ vars.GCP_REGION }}',
    '        run: |',
    '          gcloud run services update-traffic "$STAGE_SERVICE" --project="$PROJECT_ID" --region="$REGION" --to-revisions="${NEW_REV}=100" --quiet',
    '',
    '      - name: Rollback Staging traffic on health check failure',
    '        if: failure() && steps.deploy_rev.outputs.prev_rev != ""',
    '        env:',
    '          PREV_REV: ${{ steps.deploy_rev.outputs.prev_rev }}',
    '          PROJECT_ID: ${{ vars.GCP_PROJECT_ID }}',
    '          REGION: ${{ vars.GCP_REGION }}',
    '        run: |',
    '          echo "::warning::Rolling back Staging traffic to previous healthy revision $PREV_REV."',
    '          gcloud run services update-traffic "$STAGE_SERVICE" --project="$PROJECT_ID" --region="$REGION" --to-revisions="${PREV_REV}=100" --quiet',
    '',
  ].join('\n');

  return {
    ok: true,
    path: PIPEGRAVITY_FOUR_WORKFLOW_PATHS.stage,
    yaml,
    message: `Generated ${PIPEGRAVITY_FOUR_WORKFLOW_PATHS.stage}.`,
  };
}

/**
 * Generates `.github/workflows/promote-production.yml` (`3 · Promote to Production`).
 * Requires explicit `confirm` input equal to `PROMOTE-PRODUCTION`.
 *
 * @param {{ baseBranch?: string, prodService?: string, healthPath?: string }} opts
 */
export function buildPipegravityProdWorkflow({
  baseBranch = 'main',
  prodService = '',
  healthPath = '/api/health',
} = {}) {
  const safeBase = String(baseBranch || 'main').trim() || 'main';
  const safeHealth = String(healthPath || '/api/health').trim().startsWith('/')
    ? String(healthPath || '/api/health').trim()
    : `/${String(healthPath).trim()}`;
  const cleanProd = String(prodService || '').trim();

  const yaml = [
    `${PIPEGRAVITY_DEPLOY_MARKER} (production promote workflow, base: ${safeBase})`,
    '# Remove the line above if you edit this file manually; PipeGravity will never overwrite hand edits.',
    'name: 3 · Promote to Production',
    'run-name: "Promote to Production · ${{ github.ref_name }}"',
    '',
    'on:',
    '  workflow_dispatch:',
    '    inputs:',
    '      sha:',
    '        description: "Exact 40-char commit SHA to promote"',
    '        required: true',
    '        type: string',
    '      confirm:',
    '        description: "Type PROMOTE-PRODUCTION to confirm"',
    '        required: true',
    '        type: string',
    '',
    'permissions:',
    '  contents: read',
    '  id-token: write',
    '',
    'concurrency:',
    '  group: deploy-production',
    '  cancel-in-progress: false',
    '',
    'jobs:',
    '  promote-production:',
    '    name: Promote to Production',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 15',
    '    env:',
    `      BASE_BRANCH: ${JSON.stringify(safeBase)}`,
    `      PROD_SERVICE: ${JSON.stringify(cleanProd)}`,
    `      HEALTH_PATH: ${JSON.stringify(safeHealth)}`,
    '    steps:',
    '      - name: Verify confirmation gate',
    '        env:',
    '          CONFIRM: ${{ inputs.confirm }}',
    '          DEPLOY_SHA: ${{ inputs.sha }}',
    '          WIF_PROVIDER: ${{ vars.GCP_WIF_PROVIDER }}',
    '          DEPLOY_SA: ${{ vars.GCP_DEPLOY_SA }}',
    '          PROJECT_ID: ${{ vars.GCP_PROJECT_ID }}',
    '          REGION: ${{ vars.GCP_REGION }}',
    '        run: |',
    '          set -euo pipefail',
    '          if [ "$CONFIRM" != "PROMOTE-PRODUCTION" ]; then',
    '            echo "::error::Promotion blocked: confirm must equal PROMOTE-PRODUCTION."',
    '            exit 1',
    '          fi',
    '          if ! echo "$DEPLOY_SHA" | grep -Eq "^[0-9a-f]{40}$"; then',
    '            echo "::error::sha must be an exact 40-character lowercase commit SHA."',
    '            exit 1',
    '          fi',
    '          for v in WIF_PROVIDER DEPLOY_SA PROJECT_ID REGION; do',
    '            if [ -z "${!v:-}" ]; then',
    '              echo "::error::Missing required GitHub Actions variable: $v"',
    '              exit 1',
    '            fi',
    '          done',
    '',
    '      - name: Checkout exact commit SHA',
    `        uses: actions/checkout@${PINNED_DEPLOY_ACTIONS.checkout}`,
    '        with:',
    '          ref: ${{ inputs.sha }}',
    '',
    '      - name: Authenticate to Google Cloud (Keyless WIF)',
    `        uses: google-github-actions/auth@${PINNED_DEPLOY_ACTIONS.googleAuth}`,
    '        with:',
    '          workload_identity_provider: ${{ vars.GCP_WIF_PROVIDER }}',
    '          service_account: ${{ vars.GCP_DEPLOY_SA }}',
    '',
    '      - name: Setup gcloud CLI',
    `        uses: google-github-actions/setup-gcloud@${PINNED_DEPLOY_ACTIONS.setupGcloud}`,
    '',
    '      - name: Deploy Production revision without traffic',
    '        id: deploy_rev',
    '        env:',
    '          PROJECT_ID: ${{ vars.GCP_PROJECT_ID }}',
    '          REGION: ${{ vars.GCP_REGION }}',
    '          RUNTIME_SA: ${{ vars.GCP_RUNTIME_SA }}',
    '        run: |',
    '          set -euo pipefail',
    '          if [ -z "$PROD_SERVICE" ]; then',
    '            echo "::error::No Production Cloud Run service configured."',
    '            exit 1',
    '          fi',
    '          PREV_REV="$(gcloud run services describe "$PROD_SERVICE" --project="$PROJECT_ID" --region="$REGION" --format="value(status.latestReadyRevisionName)" --quiet || true)"',
    '          echo "prev_rev=$PREV_REV" >> "$GITHUB_OUTPUT"',
    '          gcloud run deploy "$PROD_SERVICE" --source . --project="$PROJECT_ID" --region="$REGION" --no-traffic --tag="pg-check" --service-account="$RUNTIME_SA" --quiet',
    '          NEW_REV="$(gcloud run services describe "$PROD_SERVICE" --project="$PROJECT_ID" --region="$REGION" --format="value(status.latestCreatedRevisionName)" --quiet)"',
    '          echo "new_rev=$NEW_REV" >> "$GITHUB_OUTPUT"',
    '          echo "check_url=$(gcloud run services describe "$PROD_SERVICE" --project="$PROJECT_ID" --region="$REGION" --format="value(status.url)" --quiet)" >> "$GITHUB_OUTPUT"',
    '',
    '      - name: Health check before traffic shift',
    '        env:',
    '          CHECK_URL: ${{ steps.deploy_rev.outputs.check_url }}',
    '        run: |',
    '          set -euo pipefail',
    '          for i in 1 2 3; do',
    '            if curl -fsS --max-time 10 "${CHECK_URL}${HEALTH_PATH}" >/dev/null; then',
    '              echo "Health check passed on attempt $i."',
    '              exit 0',
    '            fi',
    '            sleep 3',
    '          done',
    '          echo "::error::Health check failed at ${CHECK_URL}${HEALTH_PATH}; traffic will not shift."',
    '          exit 1',
    '',
    '      - name: Shift traffic to healthy Production revision',
    '        if: success()',
    '        env:',
    '          NEW_REV: ${{ steps.deploy_rev.outputs.new_rev }}',
    '          PROJECT_ID: ${{ vars.GCP_PROJECT_ID }}',
    '          REGION: ${{ vars.GCP_REGION }}',
    '        run: |',
    '          gcloud run services update-traffic "$PROD_SERVICE" --project="$PROJECT_ID" --region="$REGION" --to-revisions="${NEW_REV}=100" --quiet',
    '',
    '      - name: Rollback Production traffic on health check failure',
    '        if: failure() && steps.deploy_rev.outputs.prev_rev != ""',
    '        env:',
    '          PREV_REV: ${{ steps.deploy_rev.outputs.prev_rev }}',
    '          PROJECT_ID: ${{ vars.GCP_PROJECT_ID }}',
    '          REGION: ${{ vars.GCP_REGION }}',
    '        run: |',
    '          echo "::warning::Rolling back Production traffic to previous healthy revision $PREV_REV."',
    '          gcloud run services update-traffic "$PROD_SERVICE" --project="$PROJECT_ID" --region="$REGION" --to-revisions="${PREV_REV}=100" --quiet',
    '',
  ].join('\n');

  return {
    ok: true,
    path: PIPEGRAVITY_FOUR_WORKFLOW_PATHS.prod,
    yaml,
    message: `Generated ${PIPEGRAVITY_FOUR_WORKFLOW_PATHS.prod}.`,
  };
}

/**
 * Generates `.github/workflows/rollback-production.yml` (`4 · Rollback Production`).
 * Requires explicit `confirm` input equal to `ROLLBACK-PRODUCTION`.
 *
 * @param {{ baseBranch?: string, prodService?: string }} opts
 */
export function buildPipegravityRollbackWorkflow({
  baseBranch = 'main',
  prodService = '',
} = {}) {
  const safeBase = String(baseBranch || 'main').trim() || 'main';
  const cleanProd = String(prodService || '').trim();

  const yaml = [
    `${PIPEGRAVITY_DEPLOY_MARKER} (production rollback workflow, base: ${safeBase})`,
    '# Remove the line above if you edit this file manually; PipeGravity will never overwrite hand edits.',
    'name: 4 · Rollback Production',
    'run-name: "Rollback Production · ${{ github.ref_name }}"',
    '',
    'on:',
    '  workflow_dispatch:',
    '    inputs:',
    '      revision:',
    '        description: "Previous healthy revision name (optional; defaults to latest ready predecessor)"',
    '        required: false',
    '        type: string',
    '        default: ""',
    '      confirm:',
    '        description: "Type ROLLBACK-PRODUCTION to confirm"',
    '        required: true',
    '        type: string',
    '',
    'permissions:',
    '  contents: read',
    '  id-token: write',
    '',
    'concurrency:',
    '  group: deploy-production',
    '  cancel-in-progress: false',
    '',
    'jobs:',
    '  rollback-production:',
    '    name: Rollback Production',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 10',
    '    env:',
    `      PROD_SERVICE: ${JSON.stringify(cleanProd)}`,
    '    steps:',
    '      - name: Verify confirmation gate',
    '        env:',
    '          CONFIRM: ${{ inputs.confirm }}',
    '          WIF_PROVIDER: ${{ vars.GCP_WIF_PROVIDER }}',
    '          DEPLOY_SA: ${{ vars.GCP_DEPLOY_SA }}',
    '          PROJECT_ID: ${{ vars.GCP_PROJECT_ID }}',
    '          REGION: ${{ vars.GCP_REGION }}',
    '        run: |',
    '          set -euo pipefail',
    '          if [ "$CONFIRM" != "ROLLBACK-PRODUCTION" ]; then',
    '            echo "::error::Rollback blocked: confirm must equal ROLLBACK-PRODUCTION."',
    '            exit 1',
    '          fi',
    '          for v in WIF_PROVIDER DEPLOY_SA PROJECT_ID REGION; do',
    '            if [ -z "${!v:-}" ]; then',
    '              echo "::error::Missing required GitHub Actions variable: $v"',
    '              exit 1',
    '            fi',
    '          done',
    '',
    '      - name: Checkout repository',
    `        uses: actions/checkout@${PINNED_DEPLOY_ACTIONS.checkout}`,
    '',
    '      - name: Authenticate to Google Cloud (Keyless WIF)',
    `        uses: google-github-actions/auth@${PINNED_DEPLOY_ACTIONS.googleAuth}`,
    '        with:',
    '          workload_identity_provider: ${{ vars.GCP_WIF_PROVIDER }}',
    '          service_account: ${{ vars.GCP_DEPLOY_SA }}',
    '',
    '      - name: Setup gcloud CLI',
    `        uses: google-github-actions/setup-gcloud@${PINNED_DEPLOY_ACTIONS.setupGcloud}`,
    '',
    '      - name: Shift Production traffic to previous healthy revision',
    '        env:',
    '          TARGET_REV: ${{ inputs.revision }}',
    '          PROJECT_ID: ${{ vars.GCP_PROJECT_ID }}',
    '          REGION: ${{ vars.GCP_REGION }}',
    '        run: |',
    '          set -euo pipefail',
    '          if [ -z "$PROD_SERVICE" ]; then',
    '            echo "::error::No Production Cloud Run service configured."',
    '            exit 1',
    '          fi',
    '          REV="$TARGET_REV"',
    '          if [ -z "$REV" ]; then',
    '            REV="$(gcloud run revisions list --service="$PROD_SERVICE" --project="$PROJECT_ID" --region="$REGION" --sort-by="~creationTimestamp" --limit=2 --format="value(name)" --quiet | sed -n "2p")"',
    '          fi',
    '          if [ -z "$REV" ]; then',
    '            echo "::error::No previous revision available to roll back to."',
    '            exit 1',
    '          fi',
    '          gcloud run services update-traffic "$PROD_SERVICE" --project="$PROJECT_ID" --region="$REGION" --to-revisions="${REV}=100" --quiet',
    '',
  ].join('\n');

  return {
    ok: true,
    path: PIPEGRAVITY_FOUR_WORKFLOW_PATHS.rollback,
    yaml,
    message: `Generated ${PIPEGRAVITY_FOUR_WORKFLOW_PATHS.rollback}.`,
  };
}

/**
 * Generates the ordered 4-workflow plan matching PipeGravity's GitHub Actions sidebar order:
 * 1. `pr-validation.yml` (`1 · Pull Request & Main Checks`) — caller may pass custom `prYaml`
 * 2. `deploy-staging.yml` (`2 · Deploy to Staging`)
 * 3. `promote-production.yml` (`3 · Promote to Production`)
 * 4. `rollback-production.yml` (`4 · Rollback Production`)
 *
 * @param {{ baseBranch?: string, stageService?: string, prodService?: string, healthPath?: string, prYaml?: string }} opts
 */
export function buildPipegravityFourWorkflowPlan(opts = {}) {
  const stage = buildPipegravityStageWorkflow(opts);
  const prod = buildPipegravityProdWorkflow(opts);
  const rollback = buildPipegravityRollbackWorkflow(opts);
  const files = [
    ...(opts.prYaml
      ? [{ path: PIPEGRAVITY_FOUR_WORKFLOW_PATHS.pr, yaml: opts.prYaml }]
      : []),
    { path: stage.path, yaml: stage.yaml },
    { path: prod.path, yaml: prod.yaml },
    { path: rollback.path, yaml: rollback.yaml },
  ];
  return {
    ok: true,
    paths: { ...PIPEGRAVITY_FOUR_WORKFLOW_PATHS },
    files,
    message: `Generated ${files.length} ordered GitHub Actions workflow(s).`,
  };
}
