// SPDX-License-Identifier: Apache-2.0
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function safeUserScopeSlug() {
  try {
    const info = os.userInfo();
    const uidPart = typeof info.uid === 'number' && info.uid >= 0 ? String(info.uid) : '';
    const raw = uidPart || info.username || 'user';
    return raw.replace(/[^A-Za-z0-9_-]+/g, '_') || 'user';
  } catch {
    return 'user';
  }
}

export function canonicalProjectPath(workspacePath) {
  const resolved = path.resolve(String(workspacePath || ''));
  try {
    return fs.realpathSync(resolved);
  } catch {
    try {
      const parentCanon = fs.realpathSync(path.dirname(resolved));
      return path.join(parentCanon, path.basename(resolved));
    } catch {
      return resolved;
    }
  }
}

export function computeProjectId(workspacePath) {
  const canon = canonicalProjectPath(workspacePath);
  return crypto.createHash('sha256').update(canon).digest('hex').slice(0, 16);
}

/**
 * Returns an owner-only (`0700`) per-user directory holding strictly isolated
 * per-project state files (`<projectId>.json`, mode `0600`).
 */
export function getProjectStoreRoot(env = process.env) {
  const pluginDataDir = typeof env?.PLUGIN_DATA === 'string' ? env.PLUGIN_DATA.trim() : '';
  const candidates = [];
  if (pluginDataDir) {
    candidates.push(path.join(pluginDataDir, 'projects'));
  }
  const geminiConfigDir = path.join(os.homedir(), '.gemini', 'config');
  if (fs.existsSync(geminiConfigDir)) {
    candidates.push(path.join(geminiConfigDir, 'pipegravity-projects'));
  }
  candidates.push(path.join(os.tmpdir(), `pipegravity-${safeUserScopeSlug()}`, 'projects'));

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // Windows / restricted fs
      }
      return dir;
    } catch {
      // try next candidate
    }
  }
  return candidates[candidates.length - 1];
}

export function getProjectStatePath(workspacePath, env = process.env) {
  return path.join(getProjectStoreRoot(env), `${computeProjectId(workspacePath)}.json`);
}

function emptyProjectState(canonPath) {
  return {
    workspace: canonPath,
    overrides: {},
    stepHistory: {},
    autoHeal: false,
    lastStageImage: '',
    lastVerifiedStamp: '',
    stageDefaultUrl: '',
    prodDefaultUrl: '',
    updatedAt: '',
  };
}

/**
 * Loads strictly isolated configuration & step history for ONE project (`workspacePath`).
 * Never reads or merges another project's overrides, `autoHeal`, or step history.
 */
export function loadProjectState(workspacePath, legacyPersistedState = null, env = process.env) {
  const canon = canonicalProjectPath(workspacePath);
  const filePath = getProjectStatePath(canon, env);

  try {
    if (fs.existsSync(filePath)) {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (raw && typeof raw === 'object') {
        return {
          workspace: canon,
          overrides:
            raw.overrides && typeof raw.overrides === 'object' ? { ...raw.overrides } : {},
          stepHistory:
            raw.stepHistory && typeof raw.stepHistory === 'object' ? { ...raw.stepHistory } : {},
          autoHeal: Boolean(raw.autoHeal),
          lastStageImage: typeof raw.lastStageImage === 'string' ? raw.lastStageImage : '',
          lastVerifiedStamp: typeof raw.lastVerifiedStamp === 'string' ? raw.lastVerifiedStamp : '',
          stageDefaultUrl: typeof raw.stageDefaultUrl === 'string' ? raw.stageDefaultUrl : '',
          prodDefaultUrl: typeof raw.prodDefaultUrl === 'string' ? raw.prodDefaultUrl : '',
          updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
        };
      }
    }
  } catch {
    // ignore corrupt project file
  }

  // One-time seamless migration of ONLY this project's own legacy entries
  const migrated = emptyProjectState(canon);
  const legacyOv = legacyPersistedState?.workspaceOverrides?.[canon];
  const legacySteps = legacyPersistedState?.stepHistory?.[canon];
  let didMigrate = false;

  if (legacyOv && typeof legacyOv === 'object' && Object.keys(legacyOv).length > 0) {
    migrated.overrides = { ...legacyOv };
    didMigrate = true;
  }
  if (legacySteps && typeof legacySteps === 'object' && Object.keys(legacySteps).length > 0) {
    migrated.stepHistory = { ...legacySteps };
    didMigrate = true;
  }
  if (didMigrate) {
    saveProjectState(canon, migrated, env);
  }
  return migrated;
}

/**
 * Atomically writes ONE project's isolated state file with owner-only `0600` permissions.
 */
export function saveProjectState(workspacePath, projectState, env = process.env) {
  const canon = canonicalProjectPath(workspacePath);
  const filePath = getProjectStatePath(canon, env);
  const payload = {
    workspace: canon,
    overrides:
      projectState?.overrides && typeof projectState.overrides === 'object'
        ? projectState.overrides
        : {},
    stepHistory:
      projectState?.stepHistory && typeof projectState.stepHistory === 'object'
        ? projectState.stepHistory
        : {},
    autoHeal: Boolean(projectState?.autoHeal),
    lastStageImage: typeof projectState?.lastStageImage === 'string' ? projectState.lastStageImage : '',
    lastVerifiedStamp: typeof projectState?.lastVerifiedStamp === 'string' ? projectState.lastVerifiedStamp : '',
    stageDefaultUrl: typeof projectState?.stageDefaultUrl === 'string' ? projectState.stageDefaultUrl : '',
    prodDefaultUrl: typeof projectState?.prodDefaultUrl === 'string' ? projectState.prodDefaultUrl : '',
    updatedAt: new Date().toISOString(),
  };

  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Windows / restricted fs
    }
  } catch {
    // non-fatal
  }
  return payload;
}

export function migrateProjectStateFile(oldWorkspacePath, newWorkspacePath, env = process.env) {
  const oldCanon = canonicalProjectPath(oldWorkspacePath);
  const newCanon = canonicalProjectPath(newWorkspacePath);
  if (oldCanon === newCanon) return;
  const oldFile = getProjectStatePath(oldCanon, env);
  if (!fs.existsSync(oldFile)) return;
  const existingOld = loadProjectState(oldCanon, null, env);
  const existingNew = loadProjectState(newCanon, null, env);
  saveProjectState(
    newCanon,
    {
      workspace: newCanon,
      overrides: { ...existingOld.overrides, ...existingNew.overrides },
      stepHistory: { ...existingOld.stepHistory, ...existingNew.stepHistory },
      autoHeal: existingNew.autoHeal || existingOld.autoHeal,
    },
    env,
  );
  try {
    fs.rmSync(oldFile, { force: true });
  } catch {
    // ignore
  }
}
