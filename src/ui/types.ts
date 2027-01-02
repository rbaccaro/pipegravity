// SPDX-License-Identifier: Apache-2.0

export interface GateCommands {
  fastCheck: string;
  fullVerify: string;
  e2eTest: string;
  deployStage: string;
  deployStageFast: string;
  stageE2e: string;
  gitSync: string;
  deployProd: string;
  rollbackProd: string;
}

export interface EcosystemSnapshot {
  linters: string[];
  playwright: {
    configured: boolean;
    configFile: string | null;
    reportUri: string | null;
  };
  unitTest: {
    configured: boolean;
    tool: string | null;
  };
  cloud: {
    activeProvider: string;
    providerLabel: string;
    gcloud: {
      installed: boolean;
      projectId: string;
      hasCloudRunConfig: boolean;
    };
    firebase: {
      configured: boolean;
      projectId: string;
      hasHosting: boolean;
      hasAppHosting: boolean;
    };
    backends: string[];
    dataTargets?: {
      projectId: string;
      databaseId: string;
      sources: string[];
    };
  };
}

export interface AgentContextFileItem {
  id: string;
  title: string;
  relPath: string;
  fileUri: string;
}

export interface AgentContextSnapshot {
  initialized: boolean;
  hasAgentsMd: boolean;
  agentsMdUri: string;
  hasGeminiMd: boolean;
  geminiMdUri: string;
  hasHooks: boolean;
  hooksUri: string;
  hooksRelPath: string;
  rules: AgentContextFileItem[];
  skills: AgentContextFileItem[];
  totalFiles: number;
}

export interface WorkspaceCloudConfig {
  provider?: string;
  authPrincipal?: string;
  gcpAccount: string;
  gcpProjectId: string;
  gcpRegion: string;
  stageService?: string;
  prodService?: string;
  linkedJobs?: string[];
  linkedDatabases?: string[];
  linkedHostingSites?: string[];
}

export interface CloudAccountItem {
  account: string;
  status: string;
  active: boolean;
}

export interface CloudProjectItem {
  projectId: string;
  name: string;
}

export interface CloudAuthResult {
  ok: boolean;
  status?: 'idle' | 'pending' | 'completed' | 'failed' | 'cancelled';
  loginId?: string;
  authUrl?: string;
  revokedAccount?: string;
  gcloudInstalled: boolean;
  accounts?: CloudAccountItem[];
  projects?: CloudProjectItem[];
  account?: string;
  signedInAccount?: string;
  createdProjectId?: string;
  reauthRequired?: boolean;
  projectsError?: string;
  message?: string;
  error?: string;
}

export interface CloudRunServiceItem {
  name: string;
  region: string;
  url: string;
  customDomains: string[];
  latestReadyRevision: string;
  updatedAt: string;
}

export interface CloudRunJobItem {
  name: string;
  region: string;
  latestExecution: string;
  status: string;
}

export interface CloudSqlInstanceItem {
  name: string;
  region: string;
  databaseVersion: string;
  state: string;
  connectionName: string;
}

export interface FirebaseHostingSiteItem {
  siteId: string;
  url: string;
  type: string;
}

export interface CloudResourcesResult {
  ok: boolean;
  gcloudInstalled: boolean;
  account: string;
  projectId: string;
  region: string;
  services: CloudRunServiceItem[];
  jobs: CloudRunJobItem[];
  sqlInstances: CloudSqlInstanceItem[];
  sqlDatabases?: Array<{ id: string; instance: string; name: string; charset: string }>;
  firestoreDatabases?: Array<{ id: string; name: string; location: string; type: string }>;
  hostingSites: FirebaseHostingSiteItem[];
  warnings: string[];
  reauthRequired: boolean;
  fetchedAt?: string;
  cached?: boolean;
  error?: string;
}

export interface DetectedStack {
  projectName: string;
  framework: string;
  packageManager: string;
  hasConfigFile: boolean;
  hasGcloudIgnore?: boolean;
  prettier?: {
    hasPrettier: boolean;
    formatScript: string;
    hasFormatOnSave: boolean;
  };
  configFilePath?: string;
  configFileUri?: string;
  devCommand: string;
  devPort: number;
  baseBranch: string;
  githubAccount?: string;
  githubGate?: 'off' | 'before_stage' | 'before_prod';
  preview?: { command: string; port: number };
  github?: {
    account: string;
    baseBranch: string;
    prTemplate?: string;
    requireConventionalTitle?: boolean;
    ciStrategy?: 'keep_existing' | 'basic' | 'standard' | 'strict';
    pushEnv?: Record<string, string>;
  };
  workflows?: {
    stage?: { file: string; ref: string; inputs?: Record<string, string> } | null;
    prod?: { file: string; ref: string; inputs?: Record<string, string>; requireConfirm: true } | null;
  };
  stageUrl: string;
  prodUrl: string;
  stageDefaultUrl?: string;
  prodDefaultUrl?: string;
  cloud?: WorkspaceCloudConfig;
  ecosystem: EcosystemSnapshot;
  gates: GateCommands;
}

export interface ChangedFileItem {
  status: string;
  file: string;
  fileUri: string;
}

export interface BranchMetaItem {
  lastCommitDate: string;
  lastCommitSubject: string;
  hasRemote: boolean;
}

export interface GitSnapshot {
  isRepo: boolean;
  hasGitIdentity: boolean;
  gitUserName: string;
  gitUserEmail: string;
  branch: string;
  defaultBranch: string;
  localBranches: string[];
  localOnlyBranches?: string[];
  openPrBranches?: string[];
  branchMeta?: Record<string, BranchMetaItem>;
  dirtyCount: number;
  aheadCount: number;
  behindCount: number;
  baseBehindCount?: number;
  headCommit: string;
  remoteUrl: string;
  remoteHostType?: 'github' | 'gitlab' | 'bitbucket' | 'generic' | 'none';
  remoteWebUrl?: string;
  remotePrUrl?: string;
  upstreamUrl: string;
  isFork: boolean;
  ghInstalled: boolean;
  ghAuthenticated: boolean;
  ghLogin: string;
  ghAccounts?: Array<{ login: string; active: boolean }>;
  changedFiles: ChangedFileItem[];
}

export interface PreviewInfo {
  running: boolean;
  starting?: boolean;
  userStopped?: boolean;
  managedByPlugin: boolean;
  builtinStatic: boolean;
  devPort: number;
  devCommand: string;
  directUrl: string;
  bridgePort: number;
  bridgeUrl: string;
  startupError: string;
}

export interface EnvDoctorReport {
  hasExample: boolean;
  exampleFile: string | null;
  exampleFileUri?: string | null;
  envFilesFound: string[];
  unignoredEnvFiles?: string[];
  primaryEnvFileUri?: string | null;
  scanSubdir?: string;
  additionalEnvDirs?: string[];
  detectedKeyCount?: number;
  requiredCount: number;
  configuredCount: number;
  setCount?: number;
  missingKeys: string[];
  emptyKeys: string[];
  optionalEmptyKeys?: string[];
  extraKeys: string[];
  healthy: boolean;
}

export interface StepRecord {
  status: 'idle' | 'running' | 'passed' | 'stale' | 'failed' | 'cancelled';
  durationMs?: number;
  finishedAt?: string;
  stamp?: string;
  health?: {
    ok: boolean;
    status?: number;
    url?: string;
    reason?: string;
    checkedAt?: string;
  };
}

export interface ActiveRun {
  runId: string;
  step: string;
  label: string;
  command: string;
  targetUrl?: string;
  targetPort?: number;
  status: 'running' | 'passed' | 'failed' | 'cancelled';
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  logTail: string;
  phases?: {
    readinessMs?: number;
    commandMs?: number;
  };
  stageHealthIssue?: {
    ok: boolean;
    status?: number;
    url: string;
    reason?: string;
  };
  postDeployHealth?: {
    ok: boolean;
    status?: number;
    url: string;
    reason?: string;
  };
}

export interface DiagnosticEntry {
  fingerprint: string;
  category: string;
  source: string;
  message: string;
  stack: string;
  framework: string;
  step: string;
  version?: string;
  occurrences: number;
  lastSeenAt: string;
}

export interface DiagnosticsReport {
  totalCount: number;
  pluginErrorsCount: number;
  staleCount?: number;
  entries: DiagnosticEntry[];
}

export interface CandidateProjectItem {
  workspace: string;
  projectName: string;
  framework: string;
}

export interface BrowseDirectoryEntry {
  name: string;
  path: string;
  isProject: boolean;
  isPluginRepo: boolean;
  framework: string;
}

export interface BrowseFoldersResult {
  currentDir: string;
  parentDir: string | null;
  canSelectAsProject: boolean;
  isCurrentDirProject: boolean;
  entries: BrowseDirectoryEntry[];
}

export interface PluginUpdateInfo {
  ok: boolean;
  checked: boolean;
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  releaseUrl: string;
  checkedAt: string;
  error: string;
}

export interface PipeGravitySnapshot {
  workspace: string;
  workspaceState?: 'bound' | 'needs_project_folder';
  suggestedParentDir?: string | null;
  openIdeProjects?: CandidateProjectItem[];
  recentProjects?: CandidateProjectItem[];
  workspaceEpoch?: number;
  activeWorkspace?: string;
  isPluginRepo?: boolean;
  healedFrom?: string;
  candidateWorkspaces: string[];
  candidateProjects?: CandidateProjectItem[];
  hasLocalOverrides?: boolean;
  autoHeal?: boolean;
  pluginRoot?: string;
  upstreamContribDir?: string;
  upstreamRepoUrl?: string;
  updateInfo?: PluginUpdateInfo;
  autoReportCrashes?: boolean;
  diagnostics?: DiagnosticsReport;
  initialTab?: string;
  stack: DetectedStack;
  ciStack?: {
    stack?: string;
    supported?: boolean;
    packageManager?: string;
    commands?: Record<string, string | undefined>;
    reason?: string;
  };
  agentContext: AgentContextSnapshot;
  git: GitSnapshot;
  preview: PreviewInfo;
  envDoctor: EnvDoctorReport;
  cloudConflicts?: Array<{
    resource: string;
    kind: 'service' | 'hostingSite' | 'url';
    otherWorkspace: string;
    otherProjectName: string;
  }>;
  autoSyncedMessage?: string;
  steps: Record<string, StepRecord>;
  currentRun: ActiveRun | null;
  exportedConfigPath?: string | null;
  upstreamResult?: {
    ok: boolean;
    submittedVia?: 'gh' | 'web_url';
    url?: string;
    title?: string;
    body?: string;
    message?: string;
  };
  gitInitResult?: {
    ok: boolean;
    message?: string;
    error?: string;
  };
  branchResult?: {
    ok: boolean;
    branch?: string;
    message?: string;
    error?: string;
  };
  collabResult?: {
    ok: boolean;
    action?: string;
    repoUrl?: string;
    conflictDetected?: boolean;
    message?: string;
    error?: string;
  };
  draftPrResult?: {
    ok: boolean;
    existing?: boolean;
    draft?: boolean;
    branch?: string;
    baseBranch?: string;
    prUrl?: string;
    error?: string;
    metadata?: {
      assignee?: string;
      labels?: string[];
      milestone?: string;
      titleCheck?: {
        ok: boolean;
        type?: string;
        message: string;
      };
    };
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
