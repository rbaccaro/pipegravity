// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileUri } from './platform.mjs';

function extractMarkdownTitle(filePath, fallback) {
  try {
    const content = fs.readFileSync(filePath, 'utf8').slice(0, 2048);
    // Skip optional YAML frontmatter (`--- ... ---`)
    const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
    const match = body.match(/^\s*#\s+(.+)$/m);
    if (match && match[1]) {
      return match[1].trim();
    }
    // Fall back to YAML frontmatter `name:` if present
    const fmName = content.match(/^---\r?\n[\s\S]*?^\s*name:\s*["']?([^"'\r\n]+)["']?/m);
    if (fmName && fmName[1]) {
      return fmName[1].trim();
    }
  } catch {
    // ignore
  }
  return fallback;
}

function collectAgentRules(workspaceDir) {
  const out = [];
  const seen = new Set();
  for (const dirName of ['.agents', '.agent']) {
    const rulesDir = path.join(workspaceDir, dirName, 'rules');
    if (!fs.existsSync(rulesDir)) continue;
    try {
      for (const ent of fs.readdirSync(rulesDir, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.md')) continue;
        const full = path.join(rulesDir, ent.name);
        const relPath = path.relative(workspaceDir, full).split(path.sep).join('/');
        if (seen.has(relPath)) continue;
        seen.add(relPath);
        const id = ent.name.replace(/\.md$/i, '');
        out.push({
          id,
          title: extractMarkdownTitle(full, id),
          relPath,
          fileUri: pathToFileUri(full),
        });
      }
    } catch {
      // ignore
    }
  }
  return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function collectAgentSkills(workspaceDir) {
  const out = [];
  const seen = new Set();
  for (const dirName of ['.agents', '.agent', 'skills']) {
    const skillsDir =
      dirName === 'skills'
        ? path.join(workspaceDir, 'skills')
        : path.join(workspaceDir, dirName, 'skills');
    if (!fs.existsSync(skillsDir)) continue;
    try {
      for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const skillFile = path.join(skillsDir, ent.name, 'SKILL.md');
        if (!fs.existsSync(skillFile)) continue;
        const relPath = path.relative(workspaceDir, skillFile).split(path.sep).join('/');
        if (seen.has(relPath)) continue;
        seen.add(relPath);
        out.push({
          id: ent.name,
          title: extractMarkdownTitle(skillFile, ent.name),
          relPath,
          fileUri: pathToFileUri(skillFile),
        });
      }
    } catch {
      // ignore
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Inspects native Google Antigravity project context files (`AGENTS.md`, `GEMINI.md`,
 * `.agents/rules/<rule>.md`, `.agents/skills/<skill>/SKILL.md`, and `.agents/hooks.json`).
 * Pure filesystem reads only (zero subprocesses, non-blocking).
 *
 * @param {string} workspaceDir
 */
export function inspectAgentContext(workspaceDir) {
  if (!workspaceDir || !fs.existsSync(workspaceDir)) {
    return {
      initialized: false,
      hasAgentsMd: false,
      agentsMdUri: '',
      hasGeminiMd: false,
      geminiMdUri: '',
      hasHooks: false,
      hooksUri: '',
      hooksRelPath: '',
      rules: [],
      skills: [],
      totalFiles: 0,
    };
  }

  const agentsMdPath = path.join(workspaceDir, 'AGENTS.md');
  const geminiMdPath = path.join(workspaceDir, 'GEMINI.md');
  const hasAgentsMd = fs.existsSync(agentsMdPath);
  const hasGeminiMd = fs.existsSync(geminiMdPath);

  let hasHooks = false;
  let hooksUri = '';
  let hooksRelPath = '';
  for (const candidate of ['.agents/hooks.json', '.agent/hooks.json', 'hooks.json']) {
    const full = path.join(workspaceDir, candidate);
    if (fs.existsSync(full)) {
      hasHooks = true;
      hooksUri = pathToFileUri(full);
      hooksRelPath = candidate;
      break;
    }
  }

  const rules = collectAgentRules(workspaceDir);
  const skills = collectAgentSkills(workspaceDir);
  const totalFiles =
    (hasAgentsMd ? 1 : 0) +
    (hasGeminiMd ? 1 : 0) +
    (hasHooks ? 1 : 0) +
    rules.length +
    skills.length;

  return {
    initialized: totalFiles > 0,
    hasAgentsMd,
    agentsMdUri: hasAgentsMd ? pathToFileUri(agentsMdPath) : '',
    hasGeminiMd,
    geminiMdUri: hasGeminiMd ? pathToFileUri(geminiMdPath) : '',
    hasHooks,
    hooksUri,
    hooksRelPath,
    rules,
    skills,
    totalFiles,
  };
}

/**
 * Scaffolds a clean, native Antigravity `AGENTS.md` project instructions file for brand-new
 * workspaces (never overwriting an existing `AGENTS.md` or `GEMINI.md`).
 *
 * @param {string} workspaceDir
 * @param {string} [projectName]
 */
export function scaffoldAgentContextWorkspace(workspaceDir, projectName = '') {
  if (!workspaceDir || !fs.existsSync(workspaceDir)) {
    return { ok: false, created: false, filePath: '' };
  }
  const agentsMdPath = path.join(workspaceDir, 'AGENTS.md');
  const geminiMdPath = path.join(workspaceDir, 'GEMINI.md');
  if (fs.existsSync(agentsMdPath) || fs.existsSync(geminiMdPath)) {
    return {
      ok: true,
      created: false,
      filePath: fs.existsSync(agentsMdPath) ? agentsMdPath : geminiMdPath,
    };
  }

  const displayName = String(projectName || path.basename(workspaceDir) || 'My App').trim();
  const template = [
    `# ${displayName} — Project Instructions`,
    '',
    '## Purpose',
    `Describe what ${displayName} does, who it serves, and its core user flows.`,
    '',
    '## Tech Stack & Preview',
    '- Keep this list updated as frameworks, databases, or hosting providers are added.',
    '- Verify UI changes in PipeGravity Live Preview before committing or publishing.',
    '',
    '## Engineering & Safety Rules',
    '- Never hardcode or commit secrets (`.env*`, API keys, service-account JSONs).',
    '- Use Antigravity `/plan` before major architectural or multi-file changes.',
    '- Keep tests, lint, and build passing before promoting to Staging or Production.',
    '',
  ].join('\n');

  try {
    fs.writeFileSync(agentsMdPath, template, 'utf8');
    return { ok: true, created: true, filePath: agentsMdPath };
  } catch {
    return { ok: false, created: false, filePath: '' };
  }
}
