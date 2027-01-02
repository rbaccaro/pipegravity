// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';

export const PIPEGRAVITY_CI_MARKER = '# Managed by PipeGravity';
export const PIPEGRAVITY_CI_REL_PATH = '.github/workflows/pipegravity-ci.yml';

// Verified official 40-char commit SHAs (never mutable floating tags)
export const PINNED_CI_ACTIONS = {
  checkout: '11d5960a326750d5838078e36cf38b85af677262', // actions/checkout@v4
  setupNode: '49933ea5288caeca8642d1e84afbd3f7d6820020', // actions/setup-node@v4
  setupPython: 'a26af69be951a213d495a4c3e4e4022e16d87065', // actions/setup-python@v5
  setupGo: '40f1582b2485089dde7abd97c1529aa768e1baff', // actions/setup-go@v5
};

const VALID_STRATEGIES = new Set(['keep_existing', 'basic', 'standard', 'strict']);

function exists(ws, rel) {
  try {
    return fs.existsSync(path.join(ws, rel));
  } catch {
    return false;
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readTextSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function nodeRunPrefix(pm) {
  if (pm === 'pnpm') return 'pnpm run';
  if (pm === 'yarn') return 'yarn';
  if (pm === 'bun') return 'bun run';
  return 'npm run';
}

/**
 * Detects the workspace stack and available purpose-based commands.
 * Never falls back to npm in non-Node projects.
 *
 * @param {string} workspaceDir
 */
export function detectWorkspaceCiStack(workspaceDir) {
  const ws = String(workspaceDir || '').trim();
  if (!ws || !fs.existsSync(ws)) {
    return {
      stack: 'unsupported',
      supported: false,
      packageManager: '',
      commands: {},
      reason: 'Workspace folder does not exist.',
    };
  }

  if (exists(ws, 'package.json')) {
    const pkg = readJsonSafe(path.join(ws, 'package.json')) || {};
    const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    const pm = exists(ws, 'pnpm-lock.yaml')
      ? 'pnpm'
      : exists(ws, 'yarn.lock')
        ? 'yarn'
        : exists(ws, 'bun.lockb') || exists(ws, 'bun.lock')
          ? 'bun'
          : 'npm';
    const run = nodeRunPrefix(pm);
    const hasScript = (name) => typeof scripts[name] === 'string' && scripts[name].trim().length > 0;
    const pick = (names) => {
      for (const n of names) {
        if (hasScript(n)) return `${run} ${n}`;
      }
      return '';
    };
    const installCmd =
      pm === 'pnpm'
        ? 'pnpm install --frozen-lockfile'
        : pm === 'yarn'
          ? 'yarn install --frozen-lockfile'
          : pm === 'bun'
            ? 'bun install --frozen-lockfile'
            : exists(ws, 'package-lock.json')
              ? 'npm ci'
              : 'npm install';

    const commands = {
      install: installCmd,
      lint: pick(['lint', 'check:lint']),
      format: pick(['format:check', 'check:format']),
      types: pick(['typecheck', 'check-types', 'types']),
      test: pick(['test', 'test:unit']),
      coverage: pick(['test:coverage', 'coverage']),
      build: pick(['build']),
      bundle: pick(['check:bundle', 'bundle:check', 'size']),
      deadCode: pick(['check:dead-code', 'knip', 'dead-code']),
      sast: pick(['check:sast', 'sast', 'semgrep']),
      i18n: pick(['check:i18n', 'i18n:check', 'i18n:parity', 'check:locales', 'lint:i18n']),
      db: pick(['db:test', 'db:check', 'test:db']),
      e2e: pick(['test:e2e', 'e2e', 'check:smoke']),
      audit: pm === 'npm' ? 'npm audit --audit-level=high || true' : pm === 'pnpm' ? 'pnpm audit --audit-level=high || true' : '',
    };
    return {
      stack: 'node',
      supported: true,
      packageManager: pm,
      commands,
      reason: '',
    };
  }

  if (exists(ws, 'pyproject.toml') || exists(ws, 'requirements.txt')) {
    const pyproject = exists(ws, 'pyproject.toml') ? readTextSafe(path.join(ws, 'pyproject.toml')) : '';
    const hasRuff = /\bruff\b/i.test(pyproject);
    const hasMypy = /\bmypy\b/i.test(pyproject);
    const hasPytest = /\bpytest\b/i.test(pyproject) || exists(ws, 'tests');
    const installCmd = exists(ws, 'requirements.txt')
      ? 'python -m pip install --upgrade pip && pip install -r requirements.txt'
      : 'python -m pip install --upgrade pip && pip install -e .';
    return {
      stack: 'python',
      supported: true,
      packageManager: 'pip',
      commands: {
        install: installCmd,
        lint: hasRuff ? 'ruff check .' : '',
        format: hasRuff ? 'ruff format --check .' : '',
        types: hasMypy ? 'mypy .' : '',
        test: hasPytest ? 'pytest' : '',
        coverage: hasPytest ? 'pytest --cov' : '',
        build: exists(ws, 'pyproject.toml') ? 'python -m compileall -q .' : '',
        bundle: '',
        deadCode: '',
        sast: exists(ws, '.semgrep') ? 'pip install semgrep && semgrep scan --config .semgrep --error .' : '',
        i18n: '',
        db: '',
        e2e: '',
        audit: 'pip install pip-audit && pip-audit || true',
      },
      reason: '',
    };
  }

  if (exists(ws, 'go.mod')) {
    return {
      stack: 'go',
      supported: true,
      packageManager: 'go',
      commands: {
        install: 'go mod download',
        lint: 'go vet ./...',
        format: 'test -z "$(gofmt -l .)"',
        types: '',
        test: 'go test ./...',
        coverage: 'go test -cover ./...',
        build: 'go build ./...',
        bundle: '',
        deadCode: '',
        sast: '',
        i18n: '',
        db: '',
        e2e: '',
        audit: '',
      },
      reason: '',
    };
  }

  if (exists(ws, 'Cargo.toml')) {
    return {
      stack: 'rust',
      supported: true,
      packageManager: 'cargo',
      commands: {
        install: 'cargo fetch',
        lint: 'cargo clippy -- -D warnings',
        format: 'cargo fmt --check',
        types: '',
        test: 'cargo test',
        coverage: '',
        build: 'cargo build',
        bundle: '',
        deadCode: '',
        sast: '',
        i18n: '',
        db: '',
        e2e: '',
        audit: 'command -v cargo-audit >/dev/null 2>&1 && cargo audit || echo "cargo-audit not installed"',
      },
      reason: '',
    };
  }

  return {
    stack: 'unsupported',
    supported: false,
    packageManager: '',
    commands: {},
    reason: 'Unsupported stack: no package.json, pyproject.toml, requirements.txt, go.mod, or Cargo.toml detected.',
  };
}

function yamlQuote(value) {
  return JSON.stringify(String(value || ''));
}

function buildSecretScanStep() {
  return [
    '      - name: Secret scan',
    '        run: |',
    '          if git grep -nE "(sk-ant-|sk-proj-|sk-live-|AIzaSy|ghp_|github_pat_|ya29\\.|BEGIN [A-Z ]*PRIVATE KEY)" -- . ":(exclude)*.example" ":(exclude)*.sample"; then',
    '            echo "::error::Potential secret pattern detected in tracked files."',
    '            exit 1',
    '          fi',
  ].join('\n');
}

function buildI18nParityStep() {
  return [
    '      - name: Localization / i18n key parity',
    '        run: |',
    '          node -e \'',
    '          const fs = require("node:fs");',
    '          const path = require("node:path");',
    '          const dirs = ["locales", "src/locales", "src/i18n", "public/locales", "i18n", "messages"];',
    '          const flatten = (obj, prefix = "") => Object.entries(obj || {}).flatMap(([k, v]) => {',
    '            const key = prefix ? `${prefix}.${k}` : k;',
    '            return v && typeof v === "object" && !Array.isArray(v) ? flatten(v, key) : [key];',
    '          });',
    '          let found = 0, failed = 0;',
    '          for (const d of dirs) {',
    '            if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) continue;',
    '            const files = fs.readdirSync(d).filter((f) => f.endsWith(".json")).sort();',
    '            if (files.length < 2) continue;',
    '            found++;',
    '            const sets = files.map((f) => [f, new Set(flatten(JSON.parse(fs.readFileSync(path.join(d, f), "utf8"))))]);',
    '            const union = new Set(sets.flatMap(([, s]) => [...s]));',
    '            for (const [f, s] of sets) {',
    '              const missing = [...union].filter((k) => !s.has(k));',
    '              if (missing.length) {',
    '                console.error(`::error::Missing ${missing.length} i18n key(s) in ${d}/${f}: ${missing.slice(0, 10).join(", ")}`);',
    '                failed = 1;',
    '              }',
    '            }',
    '          }',
    '          if (!found) console.log("::notice::No locale JSON directory with 2+ files found — skipping i18n parity check.");',
    '          process.exit(failed);',
    '          \'',
  ].join('\n');
}

function buildSetupSteps(stackInfo) {
  const lines = [
    '      - name: Checkout repository',
    `        uses: actions/checkout@${PINNED_CI_ACTIONS.checkout}`,
  ];
  if (stackInfo.stack === 'node') {
    lines.push(
      '      - name: Setup Node.js',
      `        uses: actions/setup-node@${PINNED_CI_ACTIONS.setupNode}`,
      '        with:',
      "          node-version: '22'",
    );
    if (stackInfo.packageManager === 'npm') {
      lines.push("          cache: 'npm'");
    } else if (stackInfo.packageManager === 'yarn') {
      lines.push("          cache: 'yarn'");
    }
  } else if (stackInfo.stack === 'python') {
    lines.push(
      '      - name: Setup Python',
      `        uses: actions/setup-python@${PINNED_CI_ACTIONS.setupPython}`,
      '        with:',
      "          python-version: '3.12'",
    );
  } else if (stackInfo.stack === 'go') {
    lines.push(
      '      - name: Setup Go',
      `        uses: actions/setup-go@${PINNED_CI_ACTIONS.setupGo}`,
      '        with:',
      "          go-version: '1.23'",
    );
  }
  return lines.join('\n');
}

/**
 * Generates `.github/workflows/pipegravity-ci.yml` purely from purpose & stack.
 *
 * @param {{
 *   stackInfo: ReturnType<typeof detectWorkspaceCiStack>,
 *   strategy?: 'keep_existing' | 'basic' | 'standard' | 'strict',
 *   baseBranch?: string,
 *   addons?: { secretScan?: boolean, depAudit?: boolean },
 *   selectedChecks?: string[] | null,
 * }} opts
 */
export function buildPipegravityCiWorkflow({
  stackInfo,
  strategy = 'keep_existing',
  baseBranch = 'main',
  addons = {},
  selectedChecks = null,
}) {
  const hasExplicitChecks = Array.isArray(selectedChecks);
  const pickedSet = hasExplicitChecks
    ? new Set(selectedChecks.map((c) => String(c || '').trim()).filter(Boolean))
    : null;
  const safeStrategy = VALID_STRATEGIES.has(strategy) ? strategy : 'keep_existing';
  const safeBase = String(baseBranch || 'main').trim() || 'main';

  if (!hasExplicitChecks && safeStrategy === 'keep_existing') {
    return {
      ok: true,
      skipped: true,
      strategy: 'keep_existing',
      stack: stackInfo?.stack || 'unsupported',
      yaml: '',
      jobs: [],
      message: 'Keeping existing repository CI workflows.',
    };
  }
  if (hasExplicitChecks && pickedSet && pickedSet.size === 0) {
    return {
      ok: true,
      skipped: true,
      strategy: 'keep_existing',
      stack: stackInfo?.stack || 'unsupported',
      yaml: '',
      jobs: [],
      message: 'No checks selected — keeping existing repository CI workflows.',
    };
  }

  if (!stackInfo || !stackInfo.supported) {
    return {
      ok: true,
      skipped: true,
      strategy: 'keep_existing',
      stack: stackInfo?.stack || 'unsupported',
      yaml: '',
      jobs: [],
      message: stackInfo?.reason
        ? `${stackInfo.reason} Falling back to Keep existing.`
        : 'Stack is not supported for automatic CI generation. Falling back to Keep existing.',
    };
  }

  const cmds = stackInfo.commands || {};
  const steps = [buildSetupSteps(stackInfo)];

  if (cmds.install) {
    steps.push(`      - name: Install dependencies\n        run: ${cmds.install}`);
  }
  const want = (id, fallback) => (pickedSet ? pickedSet.has(id) : fallback);
  const includeStandard = safeStrategy === 'standard' || safeStrategy === 'strict';
  const includeStrict = safeStrategy === 'strict';

  if (want('lint', true) && cmds.lint) {
    steps.push(`      - name: Lint\n        run: ${cmds.lint}`);
  }
  if (want('format', false)) {
    steps.push(
      cmds.format
        ? `      - name: Code format check\n        run: ${cmds.format}`
        : '      - name: Code format check\n        run: echo "::notice::No format check script detected — skipping."',
    );
  }
  if (want('typecheck', true) && cmds.types) {
    steps.push(`      - name: Type check\n        run: ${cmds.types}`);
  }
  if (want('test', true) && cmds.test) {
    steps.push(`      - name: Unit tests\n        run: ${cmds.test}`);
  }
  if (want('coverage', false)) {
    steps.push(
      cmds.coverage
        ? `      - name: Test coverage\n        run: ${cmds.coverage}`
        : '      - name: Test coverage\n        run: echo "::notice::No coverage script detected — skipping."',
    );
  }
  if (want('build', includeStandard) && cmds.build) {
    steps.push(`      - name: Build\n        run: ${cmds.build}`);
  }
  if (want('bundle', false)) {
    steps.push(
      cmds.bundle
        ? `      - name: Bundle size budget\n        run: ${cmds.bundle}`
        : '      - name: Bundle size budget\n        run: echo "::notice::No bundle budget script detected — skipping."',
    );
  }
  if (want('dead_code', false)) {
    steps.push(
      cmds.deadCode
        ? `      - name: Dead code / unused deps\n        run: ${cmds.deadCode}`
        : '      - name: Dead code / unused deps\n        run: echo "::notice::No dead-code script detected — skipping."',
    );
  }
  if (want('secret_scan', includeStandard || Boolean(addons.secretScan))) {
    steps.push(buildSecretScanStep());
  }
  if (want('sast', false)) {
    steps.push(
      cmds.sast
        ? `      - name: Static security scan (SAST)\n        run: ${cmds.sast}`
        : [
            '      - name: Static security scan (SAST)',
            '        run: |',
            '          if [ -d ".semgrep" ] && command -v python3 >/dev/null 2>&1; then',
            '            python3 -m pip install --disable-pip-version-check semgrep && semgrep scan --config .semgrep --error .',
            '          else',
            '            echo "::notice::No .semgrep config or SAST script detected — skipping."',
            '          fi',
          ].join('\n'),
    );
  }
  if (want('i18n', false)) {
    steps.push(
      cmds.i18n
        ? `      - name: Localization / i18n key parity\n        run: ${cmds.i18n}`
        : buildI18nParityStep(),
    );
  }
  if (want('db', false)) {
    steps.push(
      cmds.db
        ? `      - name: Database schema & tests\n        run: ${cmds.db}`
        : '      - name: Database schema & tests\n        run: echo "::notice::No database check script detected — skipping."',
    );
  }
  if (want('smoke', includeStrict) && cmds.e2e) {
    steps.push(`      - name: Smoke / E2E tests\n        run: ${cmds.e2e}`);
  }
  if (want('audit', includeStrict || Boolean(addons.depAudit)) && cmds.audit) {
    steps.push(`      - name: Dependency audit\n        run: ${cmds.audit}`);
  }

  const yaml = [
    `${PIPEGRAVITY_CI_MARKER} (strategy: ${safeStrategy}, stack: ${stackInfo.stack})`,
    '# Remove the line above if you edit this file manually; PipeGravity will never overwrite hand edits.',
    'name: 1 · Pull Request & Main Checks',
    '',
    'on:',
    '  pull_request:',
    `    branches: [${yamlQuote(safeBase)}]`,
    '',
    'concurrency:',
    '  group: pipegravity-ci-${{ github.event.pull_request.number || github.ref }}',
    '  cancel-in-progress: true',
    '',
    'permissions:',
    '  contents: read',
    '',
    'jobs:',
    '  checks:',
    `    name: PR Checks (${safeStrategy})`,
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 15',
    '    steps:',
    steps.join('\n\n'),
    '',
    '  gate:',
    '    name: gate',
    '    runs-on: ubuntu-latest',
    '    needs: [checks]',
    '    if: always()',
    '    steps:',
    '      - name: Verify all required checks passed',
    '        run: |',
    '          if [ "${{ needs.checks.result }}" != "success" ]; then',
    '            echo "::error::Required CI checks did not succeed (result=${{ needs.checks.result }})."',
    '            exit 1',
    '          fi',
    '          echo "All required Pull Request & Main Checks passed."',
    '',
  ].join('\n');

  return {
    ok: true,
    skipped: false,
    strategy: safeStrategy,
    stack: stackInfo.stack,
    yaml,
    jobs: ['checks', 'gate'],
    message: `Generated ${PIPEGRAVITY_CI_REL_PATH} (${safeStrategy} · ${stackInfo.stack}).`,
  };
}

/**
 * Safely writes ONLY `.github/workflows/pipegravity-ci.yml`.
 * Never overwrites user workflows or a hand-edited `pipegravity-ci.yml` lacking the marker.
 *
 * @param {string} workspaceDir
 * @param {{
 *   strategy?: 'keep_existing' | 'basic' | 'standard' | 'strict',
 *   baseBranch?: string,
 *   addons?: { secretScan?: boolean, depAudit?: boolean },
 *   overwrite?: boolean,
 *   selectedChecks?: string[] | null,
 * }} opts
 */
export function writePipegravityCiWorkflow(
  workspaceDir,
  { strategy = 'keep_existing', baseBranch = 'main', addons = {}, overwrite = false, selectedChecks = null } = {},
) {
  const stackInfo = detectWorkspaceCiStack(workspaceDir);
  const built = buildPipegravityCiWorkflow({ stackInfo, strategy, baseBranch, addons, selectedChecks });
  if (built.skipped) {
    return { ...built, status: 'skipped', path: PIPEGRAVITY_CI_REL_PATH };
  }

  const targetPath = path.join(workspaceDir, PIPEGRAVITY_CI_REL_PATH);
  if (fs.existsSync(targetPath)) {
    const existing = readTextSafe(targetPath);
    const isManaged = existing.startsWith(PIPEGRAVITY_CI_MARKER);
    if (!isManaged && !overwrite) {
      return {
        ok: false,
        skipped: true,
        status: 'refused_hand_edited',
        path: PIPEGRAVITY_CI_REL_PATH,
        strategy: built.strategy,
        stack: built.stack,
        yaml: built.yaml,
        jobs: built.jobs,
        message: `Refused to overwrite hand-edited ${PIPEGRAVITY_CI_REL_PATH}. Restore the "${PIPEGRAVITY_CI_MARKER}" header or choose Keep existing.`,
      };
    }
  }

  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, built.yaml, 'utf8');
  const duplicateWorkflows = ['ci.yml', 'ci.yaml']
    .filter((f) => exists(workspaceDir, `.github/workflows/${f}`))
    .map((f) => `.github/workflows/${f}`);
  const dupNote = duplicateWorkflows.length
    ? ` Note: ${duplicateWorkflows.join(', ')} also exists — both will run on PRs/pushes until you remove or merge the older workflow.`
    : '';
  return {
    ...built,
    status: 'written',
    path: PIPEGRAVITY_CI_REL_PATH,
    duplicateWorkflows,
    message: `${built.message}${dupNote}`,
  };
}

/**
 * Default GitHub repository merge settings for PipeGravity-managed repos:
 * squash-only merges + automatic remote branch deletion after reviewer merge.
 */
export function buildDefaultRepoMergeSettingsPayload() {
  return {
    allow_squash_merge: true,
    allow_merge_commit: false,
    allow_rebase_merge: false,
    allow_auto_merge: false,
    delete_branch_on_merge: true,
  };
}

/**
 * Default GitHub `protect-main` Ruleset payload:
 * - Blocks branch deletion and force-push; enforces linear history.
 * - Requires PR with squash-only merges, dismisses stale reviews on push,
 *   and requires Code Owner review so builders cannot weaken CI workflows.
 * - Enables `strict_required_status_checks_policy: true` so CI runs once per PR
 *   against the latest default branch.
 *
 * @param {{
 *   rulesetName?: string,
 *   requiredCheckContexts?: string[],
 *   enforcement?: 'active' | 'evaluate',
 * }} [opts]
 */
export function buildDefaultProtectMainRuleset(opts = {}) {
  const rulesetName = String(opts?.rulesetName || 'protect-main').trim() || 'protect-main';
  const contexts = Array.isArray(opts?.requiredCheckContexts)
    ? opts.requiredCheckContexts.map((c) => String(c || '').trim()).filter(Boolean)
    : [];
  const rules = [
    { type: 'deletion' },
    { type: 'non_fast_forward' },
    { type: 'required_linear_history' },
    {
      type: 'pull_request',
      parameters: {
        required_approving_review_count: 0,
        dismiss_stale_reviews_on_push: true,
        required_reviewers: [],
        require_code_owner_review: true,
        require_last_push_approval: false,
        required_review_thread_resolution: true,
        allowed_merge_methods: ['squash'],
      },
    },
  ];
  if (contexts.length > 0) {
    rules.push({
      type: 'required_status_checks',
      parameters: {
        strict_required_status_checks_policy: true,
        do_not_enforce_on_create: true,
        required_status_checks: contexts.map((context) => ({ context })),
      },
    });
  }
  return {
    name: rulesetName,
    target: 'branch',
    enforcement: opts?.enforcement === 'evaluate' ? 'evaluate' : 'active',
    conditions: {
      ref_name: {
        exclude: [],
        include: ['~DEFAULT_BRANCH'],
      },
    },
    rules,
  };
}

/**
 * Default `.github/CODEOWNERS` content protecting workflow and CODEOWNERS files.
 * @param {string} ownerHandle
 * @returns {string}
 */
export function buildDefaultCodeownersContent(ownerHandle) {
  const clean = String(ownerHandle || '').trim().replace(/^@+/, '');
  if (!clean) return '';
  return [
    '# Protect CI and release workflows so only Code Owners can change them.',
    `/.github/ @${clean}`,
    `/.github/CODEOWNERS @${clean}`,
    '',
  ].join('\n');
}

const LEGACY_KEY_SECRET_RE = /(?:_SA_KEY|_SERVICE_ACCOUNT_KEY|_JSON|_CREDENTIALS|GOOGLE_APPLICATION_CREDENTIALS)$/i;
const OIDC_ACTION_RE = /(?:google-github-actions\/auth|aws-actions\/configure-aws-credentials|azure\/login|workload_identity_provider|role-to-assume)/i;
const OIDC_PERMISSION_RE = /id-token:\s*write/i;

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isSecretOptionalInContent(content, secretName) {
  const esc = escapeRe(secretName);
  // 1. Direct GitHub Actions non-empty guard: secrets.FOO != '' or != ""
  if (new RegExp(`\\bsecrets\\.${esc}\\s*!=\\s*['"]{2}`, 'i').test(content)) return true;

  // 2. Collect env var names bound to ${{ secrets.FOO }} (e.g. EMAIL: ${{ secrets.SMOKE_TEST_EMAIL }})
  const boundEnvNames = new Set([secretName]);
  const bindRe = new RegExp(`^\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*:\\s*\\$\\{\\{\\s*secrets\\.${esc}\\b`, 'gm');
  for (const m of content.matchAll(bindRe)) {
    boundEnvNames.add(m[1]);
  }

  // 3. Check shell non-empty/empty guards ([ -n "$VAR" ], [ -z "$VAR" ], [[ -n "${VAR}" ]])
  for (const envName of boundEnvNames) {
    const e = escapeRe(envName);
    if (new RegExp(`\\[\\[?\\s*-[nz]\\s+["']?\\$\\{?${e}\\}?["']?\\s*\\]\\]?`, 'm').test(content)) {
      return true;
    }
  }

  // 4. Check YAML step blocks containing secrets.FOO for continue-on-error: true or warning/skip without exit 1
  const stepChunks = content.split(/^[ \t]*-\s+(?=(?:name|id|uses|run):)/m);
  for (const chunk of stepChunks) {
    if (!new RegExp(`\\bsecrets\\.${esc}\\b`).test(chunk)) continue;
    if (/^\s*continue-on-error:\s*true\b/im.test(chunk)) return true;
    if (/(?:::warning::|\bSkipping\b)/i.test(chunk) && !/\bexit\s+1\b/.test(chunk)) return true;
  }

  return false;
}

/**
 * Detects the primary hosting provider label & console URL strictly from
 * workflow YAML contents and non-secret GitHub variable values.
 * @param {Array<{ file: string, content: string }>} workflows
 * @param {Record<string, string>} varValues
 */
function detectHostingProviderMeta(workflows, varValues) {
  const joined = workflows.map((w) => String(w?.content || '')).join('\n');
  const get = (...keys) => {
    for (const k of keys) {
      const v = String(varValues[k] || '').trim();
      if (v) return v;
    }
    return '';
  };

  let provider = 'unknown';
  let providerLabel = 'Custom / Unknown';
  let projectId = get('GCP_PROJECT_ID', 'FIREBASE_PROJECT_ID', 'CLOUDFLARE_ACCOUNT_ID', 'AWS_ACCOUNT_ID');
  let region = get('GCP_REGION', 'AWS_REGION', 'FLY_REGION');
  let database = get('PROD_PGDATABASE', 'STAGE_PGDATABASE', 'CLOUD_SQL_INSTANCE');
  let consoleUrl = '';

  if (/google-github-actions\/(?:deploy-cloudrun|auth)/i.test(joined) || /gcloud\s+run\s+deploy/i.test(joined)) {
    provider = 'google-cloud-run';
    providerLabel = 'Google Cloud Run';
    if (projectId) {
      consoleUrl = `https://console.cloud.google.com/run?project=${encodeURIComponent(projectId)}`;
    }
  } else if (/FirebaseExtended\/action-hosting-deploy/i.test(joined) || /firebase\s+deploy/i.test(joined)) {
    provider = 'firebase';
    providerLabel = 'Firebase';
    if (projectId) {
      consoleUrl = `https://console.firebase.google.com/project/${encodeURIComponent(projectId)}`;
    }
  } else if (/amondnet\/vercel-action|vercel\s+deploy/i.test(joined)) {
    provider = 'vercel';
    providerLabel = 'Vercel';
    consoleUrl = 'https://vercel.com/dashboard';
  } else if (/nwtgck\/actions-netlify|netlify\/actions/i.test(joined)) {
    provider = 'netlify';
    providerLabel = 'Netlify';
    consoleUrl = 'https://app.netlify.com';
  } else if (/cloudflare\/wrangler-action|wrangler\s+deploy/i.test(joined)) {
    provider = 'cloudflare';
    providerLabel = 'Cloudflare';
    consoleUrl = projectId
      ? `https://dash.cloudflare.com/${encodeURIComponent(projectId)}`
      : 'https://dash.cloudflare.com';
  } else if (/aws-actions\/configure-aws-credentials/i.test(joined)) {
    provider = 'aws';
    providerLabel = 'AWS';
    consoleUrl = region
      ? `https://${encodeURIComponent(region)}.console.aws.amazon.com/console/home`
      : 'https://console.aws.amazon.com';
  } else if (/superfly\/flyctl-actions|flyctl\s+deploy/i.test(joined)) {
    provider = 'fly';
    providerLabel = 'Fly.io';
    consoleUrl = 'https://fly.io/dashboard';
  }

  return { provider, providerLabel, projectId, region, database, consoleUrl };
}

/**
 * Pure, zero-secret GitHub hosting readiness inspector.
 * Scans workflow YAML contents locally for referenced `vars.*`, `secrets.*`,
 * `environment:` declarations, and OIDC/WIF vs legacy static key usage, then
 * compares against live GitHub **names only** (never values).
 *
 * @param {{
 *   workflows?: Array<{ file: string, content: string }>,
 *   ghVariables?: string[],
 *   ghVariableValues?: Record<string, string>,
 *   ghSecrets?: string[],
 *   ghEnvironments?: string[],
 * }} [input]
 */
export function inspectGithubHostingReadiness(input = {}) {
  const workflows = Array.isArray(input?.workflows) ? input.workflows : [];
  const ghVariableValues =
    input?.ghVariableValues && typeof input.ghVariableValues === 'object' ? input.ghVariableValues : {};
  const ghVars = new Set(
    [...(input?.ghVariables || []), ...Object.keys(ghVariableValues)]
      .map((v) => String(v || '').trim())
      .filter(Boolean),
  );
  const ghSecrets = new Set((input?.ghSecrets || []).map((v) => String(v || '').trim()).filter(Boolean));
  const ghEnvs = new Set((input?.ghEnvironments || []).map((v) => String(v || '').trim().toLowerCase()).filter(Boolean));

  const referencedVars = new Set();
  const varDefaults = new Map();
  const referencedSecrets = new Set();
  const requiredSecrets = new Set();
  const declaredEnvs = new Set();
  const missingEnvBlocks = [];
  let hasOidcAction = false;
  let hasIdTokenWrite = false;
  let usesLegacyKeys = false;

  for (const wf of workflows) {
    const file = String(wf?.file || '').trim();
    const content = String(wf?.content || '');
    if (!content) continue;

    // Detect vars with literal fallback: vars.FOO || 'default' or vars.FOO || "default"
    for (const m of content.matchAll(/\bvars\.([A-Za-z_][A-Za-z0-9_]*)\s*\|\|\s*(['"])([^'"]*)\2/g)) {
      referencedVars.add(m[1]);
      if (!varDefaults.has(m[1])) varDefaults.set(m[1], m[3]);
    }
    for (const m of content.matchAll(/\bvars\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      referencedVars.add(m[1]);
    }

    const wfSecrets = new Set();
    for (const m of content.matchAll(/\bsecrets\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      if (m[1] === 'GITHUB_TOKEN') continue;
      referencedSecrets.add(m[1]);
      wfSecrets.add(m[1]);
    }
    for (const sec of wfSecrets) {
      if (!isSecretOptionalInContent(content, sec)) {
        requiredSecrets.add(sec);
      }
    }

    if (OIDC_ACTION_RE.test(content)) hasOidcAction = true;
    if (OIDC_PERMISSION_RE.test(content)) hasIdTokenWrite = true;

    let fileHasEnv = false;
    for (const m of content.matchAll(/^[ \t]*environment:[ \t]*(?:\{[ \t]*name:[ \t]*)?["']?([A-Za-z0-9_.-]+)["']?/gm)) {
      const envName = String(m[1] || '').trim().toLowerCase();
      if (envName) {
        declaredEnvs.add(envName);
        fileHasEnv = true;
      }
    }
    for (const m of content.matchAll(/^\s*name:\s*["']?([A-Za-z0-9_.-]+)["']?\s*$/gm)) {
      const prevChunk = content.slice(Math.max(0, (m.index || 0) - 60), m.index || 0);
      if (/environment:\s*$/m.test(prevChunk)) {
        declaredEnvs.add(String(m[1] || '').trim().toLowerCase());
        fileHasEnv = true;
      }
    }

    const isDeployFile = /^(?:deploy|promote|rollback)[-_a-z0-9]*\.ya?ml$/i.test(file);
    if (isDeployFile && !fileHasEnv) {
      missingEnvBlocks.push(file);
    }
  }

  const usesOidc = hasOidcAction || hasIdTokenWrite;
  // Never flag cloud JSON key secrets when keyless OIDC/WIF is already active.
  if (!usesOidc) {
    for (const sec of referencedSecrets) {
      if (LEGACY_KEY_SECRET_RE.test(sec)) usesLegacyKeys = true;
    }
  }

  const defaultedVars = Array.from(varDefaults.entries())
    .filter(([name]) => !ghVars.has(name))
    .map(([name, defaultValue]) => ({ name, defaultValue }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const missingVars = Array.from(referencedVars)
    .filter((v) => !ghVars.has(v) && !varDefaults.has(v))
    .sort();
  const missingSecrets = Array.from(requiredSecrets)
    .filter((v) => !ghSecrets.has(v))
    .sort();
  const optionalSecrets = Array.from(referencedSecrets)
    .filter((v) => !requiredSecrets.has(v) && !ghSecrets.has(v))
    .sort();
  const missingEnvs = Array.from(declaredEnvs).filter((e) => !ghEnvs.has(e)).sort();
  const oidcMessage = usesOidc ? 'Keyless OIDC / WIF active — no cloud secrets required.' : '';
  const oidcEnvNote =
    usesOidc && declaredEnvs.size > 0
      ? 'Environment block active with OIDC/WIF — verify the IAM binding condition uses attribute.repository (not ref-pinned attribute.sub).'
      : '';

  const gaps = [];
  if (workflows.length === 0) {
    gaps.push({
      kind: 'no_workflows',
      label: 'No deployment workflows detected',
      detail: 'Scaffold the 4 ordered workflows (pr-validation, deploy-staging, promote-production, rollback-production).',
    });
  }
  if (missingEnvBlocks.length > 0) {
    gaps.push({
      kind: 'missing_env_block',
      label: `Missing environment: block (${missingEnvBlocks.length})`,
      detail: `Add environment: staging/production to ${missingEnvBlocks.join(', ')}.`,
    });
  }
  if (missingEnvs.length > 0) {
    gaps.push({
      kind: 'missing_env',
      label: `Missing GitHub Environment (${missingEnvs.length})`,
      detail: `Create environment(s) on GitHub: ${missingEnvs.join(', ')}.`,
    });
  }
  if (missingVars.length > 0) {
    gaps.push({
      kind: 'missing_var',
      label: `Missing GitHub Variable (${missingVars.length})`,
      detail: `Set repo/env variable(s) on GitHub: ${missingVars.join(', ')}.`,
    });
  }
  if (missingSecrets.length > 0) {
    gaps.push({
      kind: 'missing_secret',
      label: `Missing GitHub Secret (${missingSecrets.length})`,
      detail: `Set secret name(s) on GitHub (never paste values into chat): ${missingSecrets.join(', ')}.`,
    });
  }
  if (usesLegacyKeys) {
    gaps.push({
      kind: 'legacy_key',
      label: 'Legacy static key secret detected',
      detail: 'Prefer keyless OIDC / Workload Identity Federation (WIF) instead of long-lived JSON keys.',
    });
  }

  const meta = detectHostingProviderMeta(workflows, ghVariableValues);

  return {
    ready: gaps.length === 0 && workflows.length > 0,
    ...meta,
    usesOidc,
    oidcMessage,
    oidcEnvNote,
    usesLegacyKeys,
    configuredVars: Array.from(ghVars).sort(),
    configuredSecrets: Array.from(ghSecrets).sort(),
    referencedVars: Array.from(referencedVars).sort(),
    referencedSecrets: Array.from(referencedSecrets).sort(),
    declaredEnvs: Array.from(declaredEnvs).sort(),
    defaultedVars,
    optionalSecrets,
    missingVars,
    missingSecrets,
    missingEnvs,
    missingEnvBlocks: missingEnvBlocks.sort(),
    gaps,
  };
}
