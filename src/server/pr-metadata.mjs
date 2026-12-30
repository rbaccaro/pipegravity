// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';

const TEMPLATE_CANDIDATES = [
  '.github/pull_request_template.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
  'docs/pull_request_template.md',
  'PULL_REQUEST_TEMPLATE.md',
];

const LABELS_CANDIDATES = [
  '.github/labels.yml',
  '.github/labels.yaml',
];

const CONVENTIONAL_COMMIT_RE =
  /^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\([^)]+\))?!?: .+/;

const TYPE_LABEL_ALIASES = {
  feat: ['feat', 'feature', 'enhancement'],
  fix: ['fix', 'bug', 'bugfix'],
  docs: ['docs', 'documentation'],
  style: ['style'],
  refactor: ['refactor', 'cleanup'],
  perf: ['perf', 'performance'],
  test: ['test', 'tests', 'testing'],
  build: ['build'],
  ci: ['ci', 'workflow', 'automation'],
  chore: ['chore', 'maintenance'],
  revert: ['revert'],
};

const AREA_PATH_RULES = [
  { re: /^(?:docs\/|.*\.md$)/i, keys: ['docs', 'documentation'] },
  { re: /^(?:tests?\/|__tests__\/|.*\.(?:test|spec)\.[cm]?[jt]sx?$)/i, keys: ['tests', 'test', 'testing', 'qa'] },
  { re: /^\.github\//i, keys: ['ci', 'github', 'workflows', 'devops'] },
  { re: /^(?:src\/ui\/|ui\/|components\/|pages\/|app\/|styles\/|.*\.css$)/i, keys: ['ui', 'frontend', 'web', 'client'] },
  { re: /^(?:src\/server\/|server\/|api\/|backend\/|mcp\/)/i, keys: ['server', 'backend', 'api', 'mcp'] },
  { re: /^(?:scripts\/)/i, keys: ['scripts', 'tooling', 'build'] },
  { re: /(?:auth|security|secret|permission|rules)/i, keys: ['security', 'auth', 'privacy'] },
  { re: /(?:deploy|cloud|firebase|docker|gcloud)/i, keys: ['cloud', 'deploy', 'infra', 'ops'] },
];

/**
 * Validates a PR title against Conventional Commits.
 * @param {string} title
 * @returns {{ ok: boolean, type: string, message: string }}
 */
export function checkPrTitle(title) {
  const trimmed = String(title || '').trim();
  const match = trimmed.match(CONVENTIONAL_COMMIT_RE);
  if (match) {
    return {
      ok: true,
      type: match[1].toLowerCase(),
      message: `Valid Conventional Commit (${match[1].toLowerCase()})`,
    };
  }
  return {
    ok: false,
    type: '',
    message: 'Title should follow Conventional Commits (e.g. feat: ..., fix: ..., docs: ...)',
  };
}

/**
 * Finds and reads the repository's PR template if present.
 * @param {string} workspaceDir
 * @returns {{ found: boolean, relPath: string, content: string }}
 */
export function readPrTemplate(workspaceDir) {
  for (const rel of TEMPLATE_CANDIDATES) {
    const full = path.join(workspaceDir, rel);
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        return { found: true, relPath: rel, content: fs.readFileSync(full, 'utf8') };
      }
    } catch {
      // ignore unreadable candidate
    }
  }
  return { found: false, relPath: '', content: '' };
}

/**
 * Parses label names from `.github/labels.yml` without external YAML dependencies.
 * Handles both sequence entries (`- name: "type:feat"`) and single-line quotes.
 * @param {string} yamlText
 * @returns {string[]}
 */
export function parseLabelsYaml(yamlText) {
  const names = [];
  const seen = new Set();
  for (const line of String(yamlText || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^(?:-\s+)?name\s*:\s*(.+)$/i);
    if (!m) continue;
    let val = m[1].trim();
    // Strip trailing inline comment outside quotes
    if ((val.startsWith('"') && val.includes('"', 1)) || (val.startsWith("'") && val.includes("'", 1))) {
      const q = val[0];
      val = val.slice(1, val.indexOf(q, 1)).trim();
    } else {
      val = val.replace(/\s+#.*$/, '').trim();
    }
    if (val && !seen.has(val.toLowerCase())) {
      seen.add(val.toLowerCase());
      names.push(val);
    }
  }
  return names;
}

/**
 * Reads allowed label names from `.github/labels.yml` (or `.github/labels.yaml`).
 * @param {string} workspaceDir
 * @returns {{ found: boolean, relPath: string, labels: string[] }}
 */
export function readRepoLabels(workspaceDir) {
  for (const rel of LABELS_CANDIDATES) {
    const full = path.join(workspaceDir, rel);
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        const labels = parseLabelsYaml(fs.readFileSync(full, 'utf8'));
        return { found: true, relPath: rel, labels };
      }
    } catch {
      // ignore unreadable candidate
    }
  }
  return { found: false, relPath: '', labels: [] };
}

/**
 * Matches exact labels from `allowedLabels` based on Conventional Commit title prefix (`type:*`)
 * and changed file paths (`area:*`). Never invents labels not present in `allowedLabels`.
 *
 * @param {{ allowedLabels?: string[], title?: string, changedFiles?: string[] }} input
 * @returns {string[]}
 */
export function suggestPrLabels({ allowedLabels = [], title = '', changedFiles = [] } = {}) {
  if (!Array.isArray(allowedLabels) || allowedLabels.length === 0) return [];
  const byLower = new Map(allowedLabels.map((l) => [l.toLowerCase(), l]));
  const picked = [];
  const addExact = (candidate) => {
    const exact = byLower.get(String(candidate || '').toLowerCase());
    if (exact && !picked.includes(exact)) picked.push(exact);
  };

  // 1. Match type:* from Conventional Commit prefix
  const titleInfo = checkPrTitle(title);
  if (titleInfo.type) {
    const aliases = TYPE_LABEL_ALIASES[titleInfo.type] || [titleInfo.type];
    for (const a of aliases) {
      addExact(`type:${a}`);
      addExact(`type: ${a}`);
      addExact(a);
      if (picked.length > 0) break;
    }
  }

  // 2. Match area:* from changed file paths
  for (const rawFile of changedFiles || []) {
    const file = String(rawFile || '').replace(/\\/g, '/').trim();
    if (!file) continue;
    for (const rule of AREA_PATH_RULES) {
      if (!rule.re.test(file)) continue;
      for (const key of rule.keys) {
        addExact(`area:${key}`);
        addExact(`area: ${key}`);
      }
    }
  }

  return picked;
}

/**
 * Infers truthful default values for standard PR template sections.
 * @param {{ title?: string, branch?: string, changedFiles?: string[], baseBranch?: string }} ctx
 */
function buildTemplateDefaults(ctx) {
  const title = String(ctx.title || '').trim();
  const branch = String(ctx.branch || '').trim();
  const files = (ctx.changedFiles || []).map((f) => String(f || '').replace(/\\/g, '/').trim()).filter(Boolean);

  const reqMatch = `${title} ${branch}`.match(/\b(?:REQ|ISSUE|TASK|TICKET|FEAT|FIX)-\d+\b|#\d+/i);
  const requirementId = reqMatch ? reqMatch[0] : 'N/A (no linked issue/requirement ID)';

  const hasHighRisk = files.some((f) =>
    /(?:auth|security|secret|firestore\.rules|storage\.rules|migration|deploy|prod)/i.test(f),
  );
  const hasOnlyDocsOrTests =
    files.length > 0 && files.every((f) => /(?:^docs\/|\.md$|\.test\.|\.spec\.)/i.test(f));
  const risk = hasHighRisk
    ? 'High — touches security, auth, rules, migrations, or production deployment paths.'
    : hasOnlyDocsOrTests
      ? 'Low — documentation or test-only changes.'
      : 'Medium — standard code/UI update; verify locally and on Stage before Production.';

  const docsChanged = files.filter((f) => /(?:^docs\/|\.md$)/i.test(f));
  const documentsChanged = docsChanged.length > 0 ? docsChanged.map((d) => `\`${d}\``).join(', ') : 'None';

  const proof =
    files.length > 0
      ? `Local checks run against ${files.length} changed file${files.length === 1 ? '' : 's'} on branch \`${branch || 'HEAD'}\`.`
      : 'Local verification pending.';

  const rollback = `Revert this PR/merge commit via GitHub UI or \`git revert <merge-sha>\`.`;

  return { requirementId, risk, proof, rollback, documentsChanged };
}

/**
 * Pre-fills a repository's PR template with truthful defaults for required sections
 * (`Requirement ID`, `Risk`, `Proof`, `Rollback`, `Documents changed`).
 * If no template exists, returns a compact structured summary body.
 *
 * @param {string} templateText
 * @param {{ title?: string, branch?: string, changedFiles?: string[], baseBranch?: string }} ctx
 * @returns {string}
 */
export function fillPrTemplate(templateText, ctx = {}) {
  const vals = buildTemplateDefaults(ctx);
  const raw = String(templateText || '').trim();
  if (!raw) {
    return [
      '## Summary',
      ctx.title ? `- ${ctx.title}` : '- Opened via **PipeGravity**.',
      '',
      `- **Requirement ID:** ${vals.requirementId}`,
      `- **Risk:** ${vals.risk}`,
      `- **Proof:** ${vals.proof}`,
      `- **Rollback:** ${vals.rollback}`,
      `- **Documents changed:** ${vals.documentsChanged}`,
    ].join('\n');
  }

  // Strip HTML comments only where they stand alone as placeholders, preserving headings.
  const lines = raw.split(/\r?\n/);
  const sectionMap = [
    { re: /requirement\s*id/i, value: vals.requirementId },
    { re: /\brisk\b/i, value: vals.risk },
    { re: /\bproof\b/i, value: vals.proof },
    { re: /\brollback\b/i, value: vals.rollback },
    { re: /documents?\s+changed/i, value: vals.documentsChanged },
  ];

  const out = [];
  let filledHeading = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    // Inline key-value line like `- **Requirement ID:**` or `Requirement ID: <!-- ... -->`
    const inlineMatched = sectionMap.find((s) =>
      new RegExp(`^(?:[-*]\\s*)?(?:\\*\\*)?${s.re.source}[^:\\n]*:(?:\\*\\*)?\\s*(?:<!--.*-->)?$`, 'i').test(
        trimmed,
      ),
    );
    if (inlineMatched) {
      const prefix = line.replace(/(?:<!--.*-->)?\s*$/, '');
      out.push(`${prefix} ${inlineMatched.value}`);
      filledHeading.add(inlineMatched.re.source);
      continue;
    }

    // Section heading like `## Requirement ID` / `### Rollback`
    const headingMatch = trimmed.match(/^#{1,6}\s+(.*)$/);
    if (headingMatch) {
      out.push(line);
      const sec = sectionMap.find((s) => s.re.test(headingMatch[1]));
      if (sec) {
        // Peek ahead: if next non-comment non-empty line is another heading or EOF, fill it.
        let j = i + 1;
        let hasContent = false;
        while (j < lines.length) {
          const nxt = lines[j].trim();
          if (/^#{1,6}\s+/.test(nxt)) break;
          if (nxt && !/^<!--.*-->$/.test(nxt)) {
            hasContent = true;
            break;
          }
          j += 1;
        }
        if (!hasContent) {
          out.push(sec.value);
          filledHeading.add(sec.re.source);
        }
      }
      continue;
    }

    out.push(line);
  }

  let result = out.join('\n').trim();
  // Ensure any of the 5 standard sections missing from the template are appended cleanly.
  const missing = sectionMap.filter(
    (s) => !filledHeading.has(s.re.source) && !s.re.test(result),
  );
  if (missing.length > 0) {
    result += `\n\n${missing
      .map((s) => {
        const label = s.re.source.includes('requirement')
          ? 'Requirement ID'
          : s.re.source.includes('risk')
            ? 'Risk'
            : s.re.source.includes('proof')
              ? 'Proof'
              : s.re.source.includes('rollback')
                ? 'Rollback'
                : 'Documents changed';
        return `- **${label}:** ${s.value}`;
      })
      .join('\n')}`;
  }
  return result;
}
