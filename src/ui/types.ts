// SPDX-License-Identifier: AGPL-3.0-only

export interface GateCommands {
  fastCheck: string;
  fullVerify: string;
  deployStage: string;
  deployStageFast: string;
  stageE2e: string;
  gitSync: string;
  deployProd: string;
  rollbackProd: string;
}

export interface DetectedStack {
  projectName: string;
  framework: string;
  packageManager: string;
  hasConfigFile: boolean;
  devCommand: string;
  devPort: number;
  stageUrl: string;
  prodUrl: string;
  gates: GateCommands;
}

export interface ChangedFileItem {
  status: string;
  file: string;
  fileUri: string;
}

export interface GitSnapshot {
  isRepo: boolean;
  branch: string;
  dirtyCount: number;
  aheadCount: number;
  behindCount: number;
  headCommit: string;
  remoteUrl: string;
  ghAuthenticated: boolean;
  changedFiles: ChangedFileItem[];
}

export interface PreviewInfo {
  running: boolean;
  managedByPlugin: boolean;
  devPort: number;
  devCommand: string;
  directUrl: string;
  bridgePort: number;
  bridgeUrl: string;
}

export interface EnvDoctorReport {
  hasExample: boolean;
  exampleFile: string | null;
  envFilesFound: string[];
  requiredCount: number;
  configuredCount: number;
  missingKeys: string[];
  emptyKeys: string[];
  extraKeys: string[];
  healthy: boolean;
}

export interface StepRecord {
  status: 'running' | 'passed' | 'failed' | 'cancelled';
  durationMs?: number;
  finishedAt?: string;
}

export interface ActiveRun {
  runId: string;
  step: string;
  label: string;
  command: string;
  status: 'running' | 'passed' | 'failed' | 'cancelled';
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  logTail: string;
}

export interface PipeGravitySnapshot {
  workspace: string;
  candidateWorkspaces: string[];
  initialTab?: 'preview' | 'pipeline' | 'tools';
  stack: DetectedStack;
  git: GitSnapshot;
  preview: PreviewInfo;
  envDoctor: EnvDoctorReport;
  steps: Record<string, StepRecord>;
  currentRun: ActiveRun | null;
  exportedConfigPath?: string | null;
  draftPrResult?: {
    ok: boolean;
    branch?: string;
    prUrl?: string;
    error?: string;
  };
  checkpointResult?: {
    ok: boolean;
    shortHash?: string;
    message?: string;
    error?: string;
  };
  restoreResult?: {
    ok: boolean;
    mode?: string;
    message?: string;
    error?: string;
  };
}

export interface CheckpointCommit {
  hash: string;
  shortHash: string;
  author: string;
  relativeTime: string;
  isoTime: string;
  subject: string;
  changedFilesCount: number;
  files: string[];
  fileItems: Array<{ file: string; fileUri: string }>;
}

export interface SelectedElementPayload {
  tag: string;
  id: string;
  classes: string[];
  selector: string;
  textSnippet: string;
  route: string;
  attributes: Record<string, string>;
  rect: { width: number; height: number };
}

export interface CapturedRuntimeError {
  kind: 'onerror' | 'unhandledrejection' | 'console.error' | 'http-5xx';
  message: string;
  stack: string;
  url: string;
  route: string;
  timestamp: string;
}
