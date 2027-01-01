export type ProviderPreset =
  | 'openrouter'
  | 'apinex'
  | 'nvidia'
  | 'deepseek'
  | 'openai'
  | 'anthropic'
  | 'gemini'
  | 'ollama'
  | 'custom'
  | 'cli_claude'
  | 'cli_codex'

export interface CliModelEntry {
  id: string
  displayName: string
}

export interface CliEngineStatus {
  kind: 'claude' | 'codex'
  preset: 'cli_claude' | 'cli_codex'
  label: string
  installed: boolean
  binaryPath: string | null
  loggedInHint: boolean
  defaultModel: string
  models: string[]
  modelEntries?: CliModelEntry[]
  proxyUrl?: string
  proxyUnreachable?: boolean
}

export interface VoiceTranscribeResult {
  ok: true
  text: string
  engine: 'google-gemini' | 'openai-whisper'
  model: string
}

export type EffortLevel = 'low' | 'medium' | 'high'
export type ThemeMode = 'dark' | 'light'

export interface MemoryEntry {
  id: string
  scope: 'global' | 'project'
  source?: 'manual' | 'auto'
  projectKey?: string
  projectPath?: string
  content: string
  tags?: string[]
  createdAt: number
  updatedAt: number
}

export interface MemoryContextView {
  global: MemoryEntry[]
  project: MemoryEntry[]
  projectKey?: string
  autoLearnEnabled?: boolean
}

export interface ProjectRecord {
  id: string
  name: string
  path: string
  projectKey: string
  createdAt: number
  lastOpenedAt: number
}

export interface AttachmentInput {
  name: string
  mimeType: string
  kind: 'image' | 'text'
  data: string
}

export type ProviderRole = 'auto' | 'fast' | 'coding' | 'planning'
export type ModelCostTier = 'free' | 'account' | 'paid_key'
export type RoutingMode = 'auto' | 'manual' | 'plan_execute'
export type PermissionMode = 'smart' | 'strict' | 'auto'
export type ApprovalDecision = 'allow_once' | 'allow_session' | 'allow_tool_session' | 'deny'

export interface PendingApproval {
  approvalId: string
  turnId: string
  callId: string
  toolName: string
  risk: 'medium' | 'high'
  summary: string
  details: string
}

export interface PublicProviderProfile {
  id: string
  label: string
  preset: ProviderPreset
  baseURL: string
  model: string
  enabled: boolean
  autoPool?: boolean
  role?: ProviderRole
  costTier?: ModelCostTier
  systemRole?: boolean
  streaming?: boolean
  nativeTools?: boolean
  hasKey: boolean
  keyHint: string
}

export interface SaveProfileInput {
  id: string
  label: string
  preset: ProviderPreset
  baseURL: string
  model: string
  enabled: boolean
  autoPool?: boolean
  role?: ProviderRole
  costTier?: ModelCostTier
  apiKey?: string
  clearKey?: boolean
  systemRole?: boolean
  streaming?: boolean
  nativeTools?: boolean
}

export interface PublicProviderState {
  activeId?: string
  profiles: PublicProviderProfile[]
}

export interface HarnessStatus {
  state: 'stopped' | 'starting' | 'ready' | 'crashed'
  url?: string
  wsUrl?: string
  pid?: number
  restarts: number
  lastFailure?: { kind: string; message: string; at: number; exitCode?: number | null; stderrTail: string }
}

export interface HarnessRuntimeInfo {
  url?: string
  wsUrl?: string
  token: string
  status: HarnessStatus
}

export interface SessionMeta {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  cwd?: string
  eventCount: number
}

export interface TurnChangesSummary {
  fileCount: number
  addedLines: number
  removedLines: number
  unsavedCount?: number
}

export interface TurnDiffFile {
  path: string
  relPath: string
  existed: boolean
  addedLines: number
  removedLines: number
  diff: string
  reverted: boolean
}

export interface TurnDiffView {
  turnId: string
  totalAdded: number
  totalRemoved: number
  unsaved?: string[]
  files: TurnDiffFile[]
}

export interface SessionEvent {
  seq: number
  ts: number
  type: string
  turnId?: string
  id?: string
  text?: string
  source?: string
  attachments?: AttachmentInput[]
  model?: string
  provider?: string
  usage?: { promptTokens: number; completionTokens: number }
  callId?: string
  name?: string
  arguments?: string
  content?: string
  isError?: boolean
  errorCode?: string
  spilledPath?: string
  durationMs?: number
  steps?: number
  reachedMaxSteps?: boolean
  routing?: {
    mode: string
    intent: string
    intentLabel: string
    reason: string
    plannerModel?: string
    effort?: EffortLevel
  }
  changes?: TurnChangesSummary
  code?: string
  message?: string
  summary?: string
  toolCalls?: Array<{ id: string; name: string; arguments: string }>
}

export type HarnessEvent =
  | { type: 'turn/started'; turnId: string }
  | {
      type: 'routing/selected'
      turnId: string
      mode: RoutingMode
      intent: string
      intentLabel: string
      provider: string
      model: string
      poolSize: number
      reason: string
    }
  | { type: 'stream/delta'; turnId: string; delta: string }
  | { type: 'tool/start'; turnId: string; callId: string; name: string; argsPreview: string }
  | {
      type: 'tool/end'
      turnId: string
      callId: string
      name: string
      isError: boolean
      errorCode?: string
      durationMs: number
      outputPreview: string
      spilledPath?: string
    }
  | { type: 'provider/retry'; providerId: string; model: string; attempt: number; delayMs: number; code: string }
  | { type: 'provider/fallback'; from: string; to: string; code: string; reason: string }
  | { type: 'compaction/applied'; summary: string; keptFromSeq: number }
  | { type: 'inbox/claimed'; text: string }
  | ({ type: 'approval/request' } & PendingApproval)
  | { type: 'approval/resolved'; approvalId: string; decision: ApprovalDecision | 'aborted' }
  | {
      type: 'turn/completed'
      turnId: string
      model: string
      provider: string
      steps: number
      durationMs: number
      reachedMaxSteps?: boolean
      routing?: {
        mode: string
        intent: string
        intentLabel: string
        reason: string
        plannerModel?: string
      }
      changes?: TurnChangesSummary
    }
  | { type: 'turn/failed'; turnId: string; code: string; message: string }
  | { type: 'turn/aborted'; turnId: string }

export interface ProviderTestResult {
  ok: boolean
  latencyMs: number
  reply?: string
  code?: string
  status?: number
  error?: string
}

export interface ProviderModelEntry {
  id: string
  displayName?: string
  isFree: boolean
  tier?: 'free' | 'paid' | 'account' | 'key'
  supportsTools?: boolean
}

export interface ProviderModelsResult {
  ok: boolean
  models: string[]
  entries?: ProviderModelEntry[]
  latencyMs: number
  error?: string
}

export interface ModelTarget {
  providerId: string
  modelId: string
}

export interface ModelCatalogGroup {
  providerId: string
  providerLabel: string
  preset: string
  isCli: boolean
  freeOnly: boolean
  models: Array<{ id: string; displayName?: string; isFree: boolean; tier?: string; supportsTools?: boolean }>
}

export interface ModelCatalogResponse {
  updatedAt: number
  groups: ModelCatalogGroup[]
}

export interface McpServerStatus {
  id: string
  name: string
  command: string
  args: string[]
  cwd?: string
  enabled: boolean
  envKeys: string[]
  status: 'disconnected' | 'connecting' | 'connected' | 'error'
  toolCount: number
  tools: Array<{ name: string; fullName: string; description: string }>
  error?: string
}

export interface McpServerInput {
  id: string
  name: string
  command: string
  args: string[]
  env?: Record<string, string>
  keepExistingEnv?: boolean
  cwd?: string
  enabled: boolean
  preferredTools?: string[]
}

export interface ConnectorFieldSpec {
  key: string
  label: string
  placeholder: string
  secret?: boolean
  required: boolean
  advanced?: boolean
}

export interface ConnectorStatus {
  id: string
  name: string
  tagline: string
  category: 'workspace' | 'dev' | 'browser'
  runtimeBinary: string
  runtimeInstalled: boolean
  runtimeInstallHint: string
  setupUrl?: string
  setupUrlLabel?: string
  supportsGhCliImport?: boolean
  ghLoggedIn?: boolean
  detectedGoogleEmails?: string[]
  fields: ConnectorFieldSpec[]
  notes: string
  installed: boolean
  enabled: boolean
  status: 'disconnected' | 'connecting' | 'connected' | 'error'
  toolCount: number
  tools: Array<{ name: string; fullName: string; description: string }>
  configuredKeys: string[]
  error?: string
}

export interface ConnectorConfigureInput {
  env?: Record<string, string>
  enabled?: boolean
  autoConnect?: boolean
  useGhCli?: boolean
}

export type SkillScope = 'user' | 'project' | 'builtin'

export interface SkillSummary {
  id: string
  slug: string
  name: string
  description: string
  scope: SkillScope
  sourceLabel: string
  enabled: boolean
  filePath?: string
  hasReferences: boolean
  tags?: string[]
}

export interface SkillDetail extends SkillSummary {
  body: string
  rawMarkdown: string
  referenceFiles: string[]
}

export interface ExternalSkillEntry {
  slug: string
  name: string
  description: string
  source: 'claude' | 'gemini' | 'agents'
  sourcePath: string
  alreadyImported: boolean
}

declare global {
  interface Window {
    altoClean: {
      getRuntimeInfo: () => Promise<HarnessRuntimeInfo>
      restartHarness: () => Promise<HarnessStatus>
      pickFolder: () => Promise<string | null>
      getProviders: () => Promise<PublicProviderState>
      saveProviders: (payload: { activeId?: string; profiles: SaveProfileInput[] }) => Promise<PublicProviderState>
      exportBackup: (password: string) => Promise<{ path: string } | null>
      importBackup: (password: string) => Promise<{ path: string } | null>
      openExternal: (url: string) => Promise<boolean>
      getAppInfo: () => Promise<{ name: string; version: string; platform: string; arch: string; electronVersion: string }>
    }
  }
}

export const PRESET_META: Record<
  ProviderPreset,
  { label: string; baseURL: string; defaultModel: string; needsKey: boolean; placeholder: string }
> = {
  openrouter: {
    label: 'OpenRouter',
    baseURL: 'https://openrouter.ai/api/v1',
    defaultModel: 'openrouter/free',
    needsKey: true,
    placeholder: 'sk-or-v1-...'
  },
  apinex: {
    label: 'APInex',
    baseURL: 'https://api.apinex.bond/v1',
    defaultModel: 'free/deepseek-v4.1-flash',
    needsKey: true,
    placeholder: 'sk-...'
  },
  nvidia: {
    label: 'NVIDIA NIM',
    baseURL: 'https://integrate.api.nvidia.com/v1',
    defaultModel: 'qwen/qwen3-coder-480b-a35b-instruct',
    needsKey: true,
    placeholder: 'nvapi-...'
  },
  deepseek: {
    label: 'DeepSeek',
    baseURL: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    needsKey: true,
    placeholder: 'sk-...'
  },
  openai: {
    label: 'OpenAI',
    baseURL: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
    needsKey: true,
    placeholder: 'sk-...'
  },
  anthropic: {
    label: 'Anthropic',
    baseURL: 'https://api.anthropic.com/v1/',
    defaultModel: 'claude-sonnet-4-20250514',
    needsKey: true,
    placeholder: 'sk-ant-...'
  },
  gemini: {
    label: 'Gemini',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-3.5-flash-lite',
    needsKey: true,
    placeholder: 'AIza...'
  },
  ollama: {
    label: 'Ollama (محلي)',
    baseURL: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen3:8b',
    needsKey: false,
    placeholder: 'غير مطلوب للمحلي'
  },
  custom: {
    label: 'مزوّد خارجي (Custom API)',
    baseURL: '',
    defaultModel: '',
    needsKey: false,
    placeholder: 'sk-...'
  },
  cli_claude: {
    label: 'Claude (حساب شخصي)',
    baseURL: 'local-cli',
    defaultModel: 'sonnet',
    needsKey: false,
    placeholder: 'غير مطلوب — يستخدم حسابك الرسمي'
  },
  cli_codex: {
    label: 'ChatGPT Codex (حساب شخصي)',
    baseURL: 'local-cli',
    defaultModel: 'gpt-5.4',
    needsKey: false,
    placeholder: 'غير مطلوب — يستخدم حسابك الرسمي'
  }
}

export type NotebookStepStatus = 'todo' | 'running' | 'interrupted' | 'failed' | 'verified' | 'done_unverified' | 'blocked'
export type StepGrade = 1 | 2 | 3 | 4

export interface NotebookStepAttempt {
  model: string
  account: string
  result: 'pass' | 'fail' | 'interrupted'
  why?: string
  evidence?: string
  at: string
  cost?: ModelCostTier
}

export interface NotebookStep {
  id: string
  title: string
  kind: 'code' | 'ui' | 'doc' | 'image' | 'audio' | 'video' | 'research' | 'text'
  grade: StepGrade
  status: NotebookStepStatus
  files: string[]
  skill?: string
  checks: Array<{ type: string; run?: string; path?: string; expect?: string }>
  attempts: NotebookStepAttempt[]
}

export interface ProjectNotebook {
  version: 1
  project: { name: string; goal: string; confidential: boolean }
  decisions: Array<{ at: string; text: string; by: 'owner' | 'orchestrator' | 'system' }>
  stage: string
  orchestrator: { model: string; since: string; freeApproved: boolean }
  steps: NotebookStep[]
  stoppedAt?: { step: string; reason: string; doneSoFar: string; next: string }
  lessons: string[]
}

export interface DesignOption {
  index: 1 | 2 | 3
  name: string
  tagline: string
  htmlPath: string
  screenshotPath?: string
  screenshotDataUrl?: string
  palette: string[]
  layoutNotes: string
}

export interface OrchestratorStateResponse {
  pick:
    | { kind: 'use'; card: { key: string; provider: string; modelId: string; cost: ModelCostTier } }
    | { kind: 'ask_owner'; resetsAt?: number; reason?: string; freeOption?: { key: string; provider: string; modelId: string } }
  cardsCount: number
  activeQuotas: Array<{ key: string; accountId: string; modelId?: string; kind: string; resetsAt: number; reason: string }>
}

export interface PublishPreview {
  ok: boolean
  visibility: 'private'
  repoName: string
  fileCount: number
  files: string[]
  existingOrigin?: string
  secretFindings: Array<{ file: string; line: number; label: string }>
  unscannedFiles?: string[]
  willIgnore: string[]
}

export interface PublishResult {
  ok: boolean
  blocked?: boolean
  reason?: string
  existingOrigin?: string
  repoUrl?: string
  visibility: 'private' | 'public'
  secretFindings: Array<{ file: string; line: number; label: string }>
  unscannedFiles?: string[]
}

export interface UpdateCheckResult {
  ok: boolean
  currentVersion: string
  latestVersion?: string
  updateAvailable: boolean
  noReleasesYet?: boolean
  releaseName?: string
  releaseUrl?: string
  releaseNotes?: string
  publishedAt?: string
  assetName?: string
  assetUrl?: string
  assetSize?: number
  repoUrl: string
  error?: string
}

export interface UpdateInstallStatus {
  phase: 'idle' | 'downloading' | 'verifying' | 'launching' | 'launched' | 'error'
  version?: string
  assetName?: string
  downloadedBytes: number
  totalBytes: number
  percent: number
  installerPath?: string
  error?: string
}

export const CAPABILITY_ORDER = ['image', 'speech', 'video', 'music', 'audio', 'vision', 'documents'] as const
export type Capability = (typeof CAPABILITY_ORDER)[number]

export interface CapabilityChoice {
  profileId: string
  modelId: string
}

export interface CapabilityOption extends CapabilityChoice {
  profileLabel: string
  cost: 'free' | 'account' | 'paid_key'
}

export interface CapabilityState {
  options: Record<Capability, CapabilityOption[]>
  choices: Partial<Record<Capability, CapabilityChoice>>
}

export interface ModelListRow {
  modelId: string
  name: string
  accounts: Array<{ label: string; cost: 'free' | 'account' | 'paid_key' }>
  strength?: number
  coding?: number
  tools: 'yes' | 'no' | 'unknown'
  reads: Array<'image' | 'audio' | 'video' | 'file'>
  makes: Array<'image' | 'speech' | 'video'>
  contextTokens?: number
  pricePerM?: { input: number; output: number }
}

export interface ModelListState {
  /** 0 until the public scores have been downloaded once. */
  updatedAt: number
  models: ModelListRow[]
}

export interface OwnerNote {
  id: string
  text: string
}
