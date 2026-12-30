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
      types: pick(['typecheck', 'check-types', 'types']),
      test: pick(['test', 'test:unit']),
      build: pick(['build']),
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
        types: hasMypy ? 'mypy .' : '',
        test: hasPytest ? 'pytest' : '',
        build: exists(ws, 'pyproject.toml') ? 'python -m compileall -q .' : '',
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
        types: '',
        test: 'go test ./...',
        build: 'go build ./...',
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
        types: '',
        test: 'cargo test',
        build: 'cargo build',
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
 * }} opts
 */
export function buildPipegravityCiWorkflow({
  stackInfo,
  strategy = 'keep_existing',
  baseBranch = 'main',
  addons = {},
}) {
  const safeStrategy = VALID_STRATEGIES.has(strategy) ? strategy : 'keep_existing';
  const safeBase = String(baseBranch || 'main').trim() || 'main';

  if (safeStrategy === 'keep_existing') {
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
  // basic: lint, types, unit tests
  if (cmds.lint) {
    steps.push(`      - name: Lint\n        run: ${cmds.lint}`);
  }
  if (cmds.types) {
    steps.push(`      - name: Type check\n        run: ${cmds.types}`);
  }
  if (cmds.test) {
    steps.push(`      - name: Unit tests\n        run: ${cmds.test}`);
  }

  const includeStandard = safeStrategy === 'standard' || safeStrategy === 'strict';
  const includeStrict = safeStrategy === 'strict';
  const includeSecretScan = includeStandard || Boolean(addons.secretScan);
  const includeDepAudit = includeStrict || Boolean(addons.depAudit);

  // standard: + build, secret scan
  if (includeStandard && cmds.build) {
    steps.push(`      - name: Build\n        run: ${cmds.build}`);
  }
  if (includeSecretScan) {
    steps.push(buildSecretScanStep());
  }

  // strict: + browser smoke test, dependency audit
  if (includeStrict && cmds.e2e) {
    steps.push(`      - name: Smoke / E2E tests\n        run: ${cmds.e2e}`);
  }
  if (includeDepAudit && cmds.audit) {
    steps.push(`      - name: Dependency audit\n        run: ${cmds.audit}`);
  }

  const yaml = [
    `${PIPEGRAVITY_CI_MARKER} (strategy: ${safeStrategy}, stack: ${stackInfo.stack})`,
    '# Remove the line above if you edit this file manually; PipeGravity will never overwrite hand edits.',
    'name: PipeGravity CI',
    '',
    'on:',
    '  pull_request:',
    `    branches: [${yamlQuote(safeBase)}]`,
    '  push:',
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
    `    name: Checks (${safeStrategy})`,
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
    '          echo "All required PipeGravity CI checks passed."',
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
 * }} opts
 */
export function writePipegravityCiWorkflow(
  workspaceDir,
  { strategy = 'keep_existing', baseBranch = 'main', addons = {}, overwrite = false } = {},
) {
  const stackInfo = detectWorkspaceCiStack(workspaceDir);
  const built = buildPipegravityCiWorkflow({ stackInfo, strategy, baseBranch, addons });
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
  return {
    ...built,
    status: 'written',
    path: PIPEGRAVITY_CI_REL_PATH,
  };
}
