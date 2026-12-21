// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const ALLOWED_PLUGIN_KEYS = new Set([
  '$schema',
  'name',
  'displayName',
  'version',
  'description',
  'logo',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'suggestedPrompts',
  'disabled',
]);

const ALLOWED_MCP_TOP_KEYS = new Set(['$schema', 'mcpServers']);
const ALLOWED_MCP_SERVER_KEYS = new Set([
  'command',
  'args',
  'env',
  'cwd',
  'serverUrl',
  'url',
  'headers',
  'authProviderType',
  'tools',
  'enabledTools',
  'disabledTools',
]);

/**
 * Strictly validates an Antigravity plugin directory against Google Antigravity's
 * `plugin.json` v1 schema, `mcp_config.json` v1 schema, `SKILL.md` frontmatter,
 * zero-settings activation invariants, and MCP App HTML bundle limits.
 */
export function validatePluginDirectory(pluginDir, label = pluginDir) {
  const errors = [];

  const pluginJsonPath = path.join(pluginDir, 'plugin.json');
  if (!fs.existsSync(pluginJsonPath)) {
    errors.push(`[${label}] Missing plugin.json at plugin root.`);
    return { ok: false, errors };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8'));
  } catch (err) {
    errors.push(`[${label}] Invalid JSON in plugin.json: ${err.message}`);
    return { ok: false, errors };
  }

  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_PLUGIN_KEYS.has(key)) {
      errors.push(`[${label}] Unknown top-level key "${key}" in plugin.json.`);
    }
  }

  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(String(manifest.name || ''))) {
    errors.push(`[${label}] plugin.json "name" must be lowercase kebab-case.`);
  }
  if (!manifest.displayName || typeof manifest.displayName !== 'string') {
    errors.push(`[${label}] plugin.json "displayName" is required for Marketplace listing.`);
  }
  if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(String(manifest.version || ''))) {
    errors.push(`[${label}] plugin.json "version" must be a valid semantic version.`);
  }
  const descLen = String(manifest.description || '').trim().length;
  if (descLen < 20 || descLen > 165) {
    errors.push(
      `[${label}] plugin.json "description" length (${descLen}) should be between 20 and 165 chars (120-160 recommended by Antigravity Marketplace).`,
    );
  }
  if (/^(antigravity|gemini|claude|cursor)\b/i.test(String(manifest.displayName || ''))) {
    errors.push(
      `[${label}] plugin.json "displayName" must not lead with Antigravity, Gemini, Claude, or Cursor.`,
    );
  }
  if (manifest.disabled === true) {
    errors.push(`[${label}] plugin.json must not set "disabled": true.`);
  }
  if (manifest.license !== 'Apache-2.0') {
    errors.push(`[${label}] plugin.json "license" must be "Apache-2.0".`);
  }

  // Logo must be a relative path (never a URL or absolute path) and exist on disk
  const logoRel = String(manifest.logo || '');
  if (
    !logoRel ||
    logoRel.startsWith('/') ||
    /^https?:\/\//i.test(logoRel) ||
    !/\.(svg|png|jpg|jpeg|webp)$/i.test(logoRel)
  ) {
    errors.push(
      `[${label}] plugin.json "logo" must be a relative asset path ending in .svg/.png/.jpg/.webp.`,
    );
  } else if (!fs.existsSync(path.join(pluginDir, logoRel))) {
    errors.push(`[${label}] Logo asset "${logoRel}" does not exist inside ${label}.`);
  }

  if (
    !Array.isArray(manifest.suggestedPrompts) ||
    manifest.suggestedPrompts.length === 0 ||
    manifest.suggestedPrompts.length > 3 ||
    manifest.suggestedPrompts.some((p) => typeof p !== 'string' || !p.trim())
  ) {
    errors.push(
      `[${label}] plugin.json "suggestedPrompts" must contain 1 to 3 non-empty starter strings.`,
    );
  }

  for (const urlKey of ['homepage', 'repository']) {
    const val =
      typeof manifest[urlKey] === 'object' && manifest[urlKey] !== null
        ? manifest[urlKey].url
        : manifest[urlKey];
    if (typeof val !== 'string' || !val.startsWith('https://github.com/rbaccaro/pipegravity')) {
      errors.push(
        `[${label}] plugin.json "${urlKey}" must point to https://github.com/rbaccaro/pipegravity.`,
      );
    }
  }

  // Validate mcp_config.json
  const mcpPath = path.join(pluginDir, 'mcp_config.json');
  if (!fs.existsSync(mcpPath)) {
    errors.push(`[${label}] Missing mcp_config.json.`);
  } else {
    const rawMcp = fs.readFileSync(mcpPath, 'utf8');
    const mcpCfg = JSON.parse(rawMcp);
    for (const k of Object.keys(mcpCfg)) {
      if (!ALLOWED_MCP_TOP_KEYS.has(k)) {
        errors.push(`[${label}] Unknown top-level key "${k}" in mcp_config.json.`);
      }
    }
    const servers = mcpCfg.mcpServers || {};
    if (Object.keys(servers).length === 0) {
      errors.push(`[${label}] mcp_config.json must declare at least one MCP server.`);
    }
    for (const [srvName, srv] of Object.entries(servers)) {
      for (const sk of Object.keys(srv)) {
        if (!ALLOWED_MCP_SERVER_KEYS.has(sk)) {
          errors.push(
            `[${label}] Disallowed or non-schema key "${sk}" on mcpServers.${srvName} in mcp_config.json.`,
          );
        }
      }
      const args = Array.isArray(srv.args) ? srv.args : [];
      for (const arg of args) {
        if (typeof arg === 'string' && arg.startsWith('${PLUGIN_ROOT}/')) {
          const relTarget = arg.slice('${PLUGIN_ROOT}/'.length);
          if (!fs.existsSync(path.join(pluginDir, relTarget))) {
            errors.push(
              `[${label}] MCP server entrypoint "${relTarget}" referenced in mcp_config.json does not exist.`,
            );
          }
        }
      }
    }
  }

  // Validate README.md, LICENSE & NOTICE presence inside plugin bundle
  for (const docFile of ['README.md', 'LICENSE', 'NOTICE']) {
    if (!fs.existsSync(path.join(pluginDir, docFile))) {
      errors.push(`[${label}] Missing ${docFile} in plugin bundle.`);
    }
  }

  // Validate README.md images for Antigravity Marketplace strict mode
  const readmePath = path.join(pluginDir, 'README.md');
  if (fs.existsSync(readmePath)) {
    const readmeText = fs.readFileSync(readmePath, 'utf8');
    const imgMatches = readmeText.matchAll(/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g);
    for (const m of imgMatches) {
      const imgRef = m[1];
      if (/^https?:\/\//i.test(imgRef)) {
        errors.push(
          `[${label}] README.md references external image "${imgRef}" which is blocked by Antigravity strict mode. Use plain Markdown text or a bundled relative asset.`,
        );
      } else if (!imgRef.startsWith('data:')) {
        const cleanRel = imgRef.replace(/^\.\//, '');
        if (!fs.existsSync(path.join(pluginDir, cleanRel))) {
          errors.push(
            `[${label}] README.md references missing relative image "${imgRef}" inside ${label}.`,
          );
        }
      }
    }
  }

  // Validate skills/*/SKILL.md frontmatter
  const skillsRoot = path.join(pluginDir, 'skills');
  if (!fs.existsSync(skillsRoot)) {
    errors.push(`[${label}] Missing skills/ directory.`);
  } else {
    for (const ent of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const skillFile = path.join(skillsRoot, ent.name, 'SKILL.md');
      if (!fs.existsSync(skillFile)) {
        errors.push(`[${label}] Skill directory "${ent.name}" is missing SKILL.md.`);
        continue;
      }
      const skillText = fs.readFileSync(skillFile, 'utf8');
      const fmMatch = skillText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      if (!fmMatch) {
        errors.push(`[${label}] skills/${ent.name}/SKILL.md is missing YAML frontmatter.`);
        continue;
      }
      const fm = fmMatch[1];
      const fmNameMatch = fm.match(/^name:\s*([a-z0-9-]+)\s*$/m);
      if (!fmNameMatch) {
        errors.push(`[${label}] skills/${ent.name}/SKILL.md frontmatter requires kebab-case "name".`);
      } else if (fmNameMatch[1] !== ent.name) {
        errors.push(
          `[${label}] skills/${ent.name}/SKILL.md frontmatter name "${fmNameMatch[1]}" must match directory "${ent.name}".`,
        );
      }
      if (!/^description:/m.test(fm)) {
        errors.push(`[${label}] skills/${ent.name}/SKILL.md frontmatter requires "description".`);
      }
    }
  }

  // Validate UI bundle
  const uiHtmlPath = path.join(pluginDir, 'ui', 'app.html');
  if (!fs.existsSync(uiHtmlPath)) {
    errors.push(`[${label}] Missing ui/app.html bundle.`);
  } else {
    const size = fs.statSync(uiHtmlPath).size;
    if (size < 1024 || size >= 2 * 1024 * 1024) {
      errors.push(`[${label}] ui/app.html size (${size} bytes) must be between 1 KiB and 2 MiB.`);
    }
  }

  return { ok: errors.length === 0, errors };
}

function main() {
  const rootRes = validatePluginDirectory(ROOT, 'repo-root');
  const allErrors = [...rootRes.errors];

  const distDir = path.join(ROOT, 'dist', 'pipegravity');
  if (fs.existsSync(distDir)) {
    const distRes = validatePluginDirectory(distDir, 'dist/pipegravity');
    allErrors.push(...distRes.errors);

    // Ensure root ui/app.html and dist/pipegravity/ui/app.html match byte-for-byte
    const rootHtml = fs.readFileSync(path.join(ROOT, 'ui', 'app.html'));
    const distHtml = fs.readFileSync(path.join(distDir, 'ui', 'app.html'));
    if (!rootHtml.equals(distHtml)) {
      allErrors.push(
        'Root ui/app.html is out of sync with dist/pipegravity/ui/app.html. Run `npm run build`.',
      );
    }
  }

  if (allErrors.length > 0) {
    console.error('[PipeGravity] Strict plugin validation FAILED:\n' + allErrors.join('\n'));
    process.exit(1);
  }

  console.log('[PipeGravity] Strict Antigravity plugin validation passed (0 errors, 0 warnings).');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
