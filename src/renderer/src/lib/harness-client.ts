import type { Capability, CapabilityChoice, CapabilityState, ModelListState, OwnerNote } from '../types'
import type {
  ApprovalDecision,
  AttachmentInput,
  CliEngineStatus,
  ConnectorConfigureInput,
  ConnectorStatus,
  EffortLevel,
  ExternalSkillEntry,
  HarnessEvent,
  McpServerInput,
  McpServerStatus,
  MemoryContextView,
  MemoryEntry,
  ModelCatalogResponse,
  PermissionMode,
  ProjectRecord,
  ProviderModelsResult,
  ProviderPreset,
  ProviderTestResult,
  RoutingMode,
  SessionEvent,
  SessionMeta,
  SkillDetail,
  SkillSummary,
  TurnDiffView,
  VoiceTranscribeResult
} from '../types'

interface RuntimeConn {
  url: string
  wsUrl: string
  token: string
}

type Listener = (ev: HarnessEvent) => void

class HarnessClient {
  private conn: RuntimeConn | null = null
  private ws: WebSocket | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private attempts = 0
  private readonly listeners = new Map<string, Set<Listener>>()
  private readonly reconnectListeners = new Set<() => void>()
  private hasConnectedOnce = false

  onReconnect(cb: () => void): () => void {
    this.reconnectListeners.add(cb)
    return () => {
      this.reconnectListeners.delete(cb)
    }
  }

  private async getConn(force: boolean = false): Promise<RuntimeConn | null> {
    if (!force && this.conn) return this.conn
    try {
      const info = await window.altoClean.getRuntimeInfo()
      if (info?.status?.state === 'ready' && info.url && info.wsUrl && info.token) {
        this.conn = { url: info.url, wsUrl: info.wsUrl, token: info.token }
        return this.conn
      }
      this.conn = null
      return null
    } catch {
      this.conn = null
      return null
    }
  }

  invalidate(): void {
    this.conn = null
    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        /* ignore */
      }
      this.ws = null
    }
  }

  private async req<T>(pathname: string, init: RequestInit = {}, retryAuth: boolean = true): Promise<{ status: number; data: T }> {
    const conn = await this.getConn(false)
    if (!conn) throw new Error('محرك Harness غير جاهز حالياً.')
    const headers: Record<string, string> = {
      authorization: `Bearer ${conn.token}`,
      ...((init.headers as Record<string, string> | undefined) ?? {})
    }
    if (init.body && !headers['content-type']) headers['content-type'] = 'application/json'
    const res = await fetch(`${conn.url}${pathname}`, { ...init, headers })
    if (res.status === 401 && retryAuth) {
      await this.getConn(true)
      return this.req<T>(pathname, init, false)
    }
    const data = (await res.json().catch(() => ({}))) as T
    return { status: res.status, data }
  }

  async checkHealth(): Promise<{ ok: boolean; pid?: number; version?: string; url?: string }> {
    const conn = await this.getConn(true)
    if (!conn) return { ok: false }
    try {
      const res = await fetch(`${conn.url}/health`)
      if (!res.ok) return { ok: false }
      const body = (await res.json()) as { ok?: boolean; pid?: number; version?: string }
      return { ok: body.ok === true, pid: body.pid, version: body.version, url: conn.url }
    } catch {
      this.conn = null
      return { ok: false }
    }
  }

  private ensureSocket(): void {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return
    void this.getConn(false).then((conn) => {
      if (!conn) return
      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return
      const ws = new WebSocket(`${conn.wsUrl}?token=${encodeURIComponent(conn.token)}`)
      this.ws = ws
      ws.addEventListener('open', () => {
        const isReconnect = this.hasConnectedOnce || this.attempts > 0
        this.hasConnectedOnce = true
        this.attempts = 0
        if (isReconnect) {
          for (const cb of this.reconnectListeners) cb()
        }
      })
      ws.addEventListener('message', (msg) => {
        try {
          const parsed = JSON.parse(String(msg.data)) as { sessionId?: string; event?: HarnessEvent }
          if (!parsed.sessionId || !parsed.event) return
          const subs = this.listeners.get(parsed.sessionId)
          if (!subs) return
          for (const cb of subs) cb(parsed.event)
        } catch {
          /* ignore */
        }
      })
      ws.addEventListener('close', () => {
        if (this.ws === ws) this.ws = null
        if (this.listeners.size === 0 || this.reconnectTimer) return
        this.attempts += 1
        const delayMs = Math.min(500 * 2 ** Math.min(this.attempts, 4), 6_000)
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null
          this.ensureSocket()
        }, delayMs)
      })
      ws.addEventListener('error', () => {
        try {
          ws.close()
        } catch {
          /* ignore */
        }
      })
    })
  }

  subscribe(sessionId: string, listener: Listener): () => void {
    let set = this.listeners.get(sessionId)
    if (!set) {
      set = new Set<Listener>()
      this.listeners.set(sessionId, set)
    }
    set.add(listener)
    this.ensureSocket()
    return () => {
      const cur = this.listeners.get(sessionId)
      if (!cur) return
      cur.delete(listener)
      if (cur.size === 0) this.listeners.delete(sessionId)
    }
  }

  async searchSessions(query: string): Promise<string[]> {
    const { status, data } = await this.req<{ ids?: string[] }>(`/v1/sessions/search?q=${encodeURIComponent(query)}`)
    return status === 200 && Array.isArray(data.ids) ? data.ids : []
  }

  async listSessions(): Promise<SessionMeta[]> {
    const { status, data } = await this.req<{ sessions?: SessionMeta[]; error?: string }>('/v1/sessions')
    if (status < 200 || status >= 300 || !Array.isArray(data.sessions)) {
      throw new Error(data.error ?? `Failed to load sessions (HTTP ${status})`)
    }
    return data.sessions
  }

  async createSession(opts: { title?: string; cwd?: string } = {}): Promise<SessionMeta> {
    const { status, data } = await this.req<{ session?: SessionMeta; error?: string }>('/v1/sessions', {
      method: 'POST',
      body: JSON.stringify(opts)
    })
    if (status !== 201 || !data.session) throw new Error(data.error ?? `Create session failed (${status})`)
    return data.session
  }

  async updateSession(sessionId: string, patch: { title?: string; cwd?: string | null }): Promise<SessionMeta | null> {
    const { status, data } = await this.req<{ session?: SessionMeta }>(`/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch)
    })
    return status === 200 ? data.session ?? null : null
  }

  async forkSession(sessionId: string, upToSeq?: number): Promise<SessionMeta> {
    const { status, data } = await this.req<{ session?: SessionMeta; error?: string }>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/fork`,
      {
        method: 'POST',
        body: JSON.stringify(upToSeq !== undefined ? { upToSeq } : {})
      }
    )
    if (status >= 400 || !data.session) throw new Error(data.error ?? `HTTP ${status}`)
    return data.session
  }

  async listSessionFiles(sessionId: string): Promise<string[]> {
    const { status, data } = await this.req<{ files?: string[] }>(`/v1/sessions/${encodeURIComponent(sessionId)}/files`)
    if (status !== 200 || !Array.isArray(data.files)) throw new Error(`HTTP ${status}`)
    return data.files
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const { status } = await this.req<{ ok?: boolean }>(`/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE'
    })
    return status === 200
  }

  async getEvents(sessionId: string): Promise<SessionEvent[]> {
    const { status, data } = await this.req<{ events?: SessionEvent[] }>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/events`
    )
    return status === 200 && Array.isArray(data.events) ? data.events : []
  }

  async runTurn(
    sessionId: string,
    payload: {
      text: string
      providerId?: string
      modelId?: string
      orchestratorProviderId?: string
      orchestratorModelId?: string
      effort?: EffortLevel
      cwd?: string
      attachments?: AttachmentInput[]
      mode?: RoutingMode
      permissionMode?: PermissionMode
      mcpServerIds?: string[]
      checkDesign?: boolean
      allowFreeOrchestrator?: boolean
    }
  ): Promise<
    | { status: 'completed'; result: { turnId: string; text: string; model: string; provider: string; steps: number; toolCallsCount: number } }
    | { status: 'needs_design'; options: import('../types').DesignOption[] }
    | { status: 'ask_owner'; pick: Extract<import('../types').OrchestratorStateResponse['pick'], { kind: 'ask_owner' }> }
    | { status: 'step_blocked'; title: string; reason: string; resetsAt?: number; notRestored: string[] }
  > {
    const { status, data } = await this.req<{
      status?: 'needs_design' | 'ask_owner'
      options?: import('../types').DesignOption[]
      pick?: Extract<import('../types').OrchestratorStateResponse['pick'], { kind: 'ask_owner' }>
      result?: { turnId: string; text: string; model: string; provider: string; steps: number; toolCallsCount: number }
      stepResult?: { reason?: string; resetsAt?: number; step: { title: string }; notRestored?: string[] }
      error?: string
      code?: string
    }>(`/v1/sessions/${encodeURIComponent(sessionId)}/turns`, {
      method: 'POST',
      body: JSON.stringify(payload)
    })
    if (status === 200 && data.status === 'needs_design' && Array.isArray(data.options)) {
      return { status: 'needs_design', options: data.options }
    }
    if (status === 200 && data.status === 'ask_owner' && data.pick) {
      return { status: 'ask_owner', pick: data.pick }
    }
    if (status === 200 && data.status === 'ask_owner' && data.stepResult) {
      return { status: 'step_blocked', title: data.stepResult.step.title, reason: data.stepResult.reason ?? '', resetsAt: data.stepResult.resetsAt, notRestored: data.stepResult.notRestored ?? [] }
    }
    if (status !== 200 || !data.result) {
      const err = new Error(data.error ?? `Request failed (${status})`) as Error & { code?: string }
      err.code = data.code
      throw err
    }
    return { status: 'completed', result: data.result }
  }

  async abort(sessionId: string): Promise<boolean> {
    const { status, data } = await this.req<{ aborted?: boolean }>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/abort`,
      { method: 'POST' }
    )
    return status === 200 && data.aborted === true
  }

  async enqueueInbox(sessionId: string, text: string): Promise<boolean> {
    const { status, data } = await this.req<{ queued?: number }>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/inbox`,
      { method: 'POST', body: JSON.stringify({ text }) }
    )
    return status === 200 && (data.queued ?? 0) > 0
  }

  async uploadSessionFile(
    sessionId: string,
    input: { name: string; mimeType: string; dataBase64: string; cwd?: string }
  ): Promise<{ path: string; relPath: string; sizeBytes: number; name: string; mimeType: string }> {
    const { status, data } = await this.req<{
      path?: string
      relPath?: string
      sizeBytes?: number
      name?: string
      mimeType?: string
      error?: string
    }>(`/v1/sessions/${encodeURIComponent(sessionId)}/uploads`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
    if (status !== 201 || !data.path) {
      throw new Error(data.error ?? `فشل رفع الملف (${status})`)
    }
    return {
      path: data.path,
      relPath: data.relPath ?? data.name ?? input.name,
      sizeBytes: data.sizeBytes ?? 0,
      name: data.name ?? input.name,
      mimeType: data.mimeType ?? input.mimeType
    }
  }

  async testProvider(profile: {
    id: string
    label: string
    preset: ProviderPreset
    baseURL: string
    apiKey: string
    model: string
    enabled: boolean
    systemRole?: boolean
  }): Promise<ProviderTestResult> {
    const { data } = await this.req<ProviderTestResult>('/v1/providers/test', {
      method: 'POST',
      body: JSON.stringify({ profile })
    })
    return data
  }

  async listProviderModels(profile: {
    id: string
    label: string
    preset: ProviderPreset
    baseURL: string
    apiKey: string
    model: string
    enabled: boolean
  }): Promise<ProviderModelsResult> {
    const { data } = await this.req<ProviderModelsResult>('/v1/providers/models', {
      method: 'POST',
      body: JSON.stringify({ profile })
    })
    return data
  }

  async refreshOrchestratorPools(): Promise<{
    ok: boolean
    pools: Array<{ profileId: string; count: number; freeCount: number; updatedAt: number }>
  }> {
    const { status, data } = await this.req<{
      ok?: boolean
      pools?: Array<{ profileId: string; count: number; freeCount: number; updatedAt: number }>
    }>('/v1/orchestrator/refresh', { method: 'POST' })
    return {
      ok: status === 200 && data.ok === true,
      pools: Array.isArray(data.pools) ? data.pools : []
    }
  }

  async resolveApproval(approvalId: string, decision: ApprovalDecision): Promise<boolean> {
    const { status, data } = await this.req<{ ok?: boolean }>(
      `/v1/approvals/${encodeURIComponent(approvalId)}`,
      { method: 'POST', body: JSON.stringify({ decision }) }
    )
    return status === 200 && data.ok === true
  }

  async listMcpServers(): Promise<McpServerStatus[]> {
    const { status, data } = await this.req<{ servers?: McpServerStatus[]; error?: string }>('/v1/mcp/servers')
    if (status < 200 || status >= 300 || !Array.isArray(data.servers)) {
      throw new Error(data.error ?? `Failed to load MCP servers (HTTP ${status})`)
    }
    return data.servers
  }

  async saveMcpServers(servers: McpServerInput[], confirmEmpty: boolean = false): Promise<McpServerStatus[]> {
    const { status, data } = await this.req<{ servers?: McpServerStatus[]; error?: string }>('/v1/mcp/servers', {
      method: 'POST',
      body: JSON.stringify({ servers, ...(confirmEmpty ? { confirmEmpty: true } : {}) })
    })
    if (status < 200 || status >= 300 || !Array.isArray(data.servers)) {
      throw new Error(data.error ?? `Failed to save MCP servers (HTTP ${status})`)
    }
    return data.servers
  }

  async connectMcpServer(id: string): Promise<McpServerStatus | null> {
    const { status, data } = await this.req<{ server?: McpServerStatus }>(
      `/v1/mcp/servers/${encodeURIComponent(id)}/connect`,
      { method: 'POST' }
    )
    return status === 200 ? data.server ?? null : null
  }

  async disconnectMcpServer(id: string): Promise<McpServerStatus | null> {
    const { status, data } = await this.req<{ server?: McpServerStatus }>(
      `/v1/mcp/servers/${encodeURIComponent(id)}/disconnect`,
      { method: 'POST' }
    )
    return status === 200 ? data.server ?? null : null
  }

  async listConnectors(): Promise<ConnectorStatus[]> {
    const { status, data } = await this.req<{ connectors?: ConnectorStatus[]; error?: string }>('/v1/connectors')
    if (status < 200 || status >= 300 || !Array.isArray(data.connectors)) {
      throw new Error(data.error ?? `Failed to load connectors (HTTP ${status})`)
    }
    return data.connectors
  }

  async configureConnector(
    id: string,
    input: ConnectorConfigureInput
  ): Promise<{ connector: ConnectorStatus; servers: McpServerStatus[] }> {
    const { status, data } = await this.req<{
      connector?: ConnectorStatus
      servers?: McpServerStatus[]
      error?: string
    }>(`/v1/connectors/${encodeURIComponent(id)}/configure`, {
      method: 'POST',
      body: JSON.stringify(input)
    })
    if (status !== 200 || !data.connector) {
      throw new Error(data.error ?? `فشل تهيئة الموصل (${status})`)
    }
    return {
      connector: data.connector,
      servers: Array.isArray(data.servers) ? data.servers : []
    }
  }

  async removeConnector(id: string): Promise<{ ok: boolean; servers: McpServerStatus[] }> {
    const { status, data } = await this.req<{ ok?: boolean; servers?: McpServerStatus[] }>(
      `/v1/connectors/${encodeURIComponent(id)}`,
      { method: 'DELETE' }
    )
    return {
      ok: status === 200 && data.ok === true,
      servers: Array.isArray(data.servers) ? data.servers : []
    }
  }

  async listMemory(cwd?: string): Promise<MemoryContextView> {
    const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''
    const { status, data } = await this.req<Partial<MemoryContextView>>(`/v1/memory${qs}`)
    return {
      global: status === 200 && Array.isArray(data.global) ? data.global : [],
      project: status === 200 && Array.isArray(data.project) ? data.project : [],
      projectKey: data.projectKey,
      autoLearnEnabled: typeof data.autoLearnEnabled === 'boolean' ? data.autoLearnEnabled : true
    }
  }

  async addMemory(input: { scope: 'global' | 'project'; cwd?: string; content: string; tags?: string[] }): Promise<MemoryEntry> {
    const { status, data } = await this.req<{ entry?: MemoryEntry; error?: string }>('/v1/memory', {
      method: 'POST',
      body: JSON.stringify(input)
    })
    if (status !== 201 || !data.entry) throw new Error(data.error ?? `Save memory failed (${status})`)
    return data.entry
  }

  async deleteMemory(id: string): Promise<boolean> {
    const { status } = await this.req<{ ok?: boolean }>(`/v1/memory/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    })
    return status === 200
  }

  async listSkills(cwd?: string): Promise<SkillSummary[]> {
    const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''
    const { status, data } = await this.req<{ skills?: SkillSummary[]; error?: string }>(`/v1/skills${qs}`)
    if (status < 200 || status >= 300 || !Array.isArray(data.skills)) {
      throw new Error(data.error ?? `Failed to load skills (HTTP ${status})`)
    }
    return data.skills
  }

  async getSkill(id: string, cwd?: string): Promise<SkillDetail | null> {
    const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''
    const { status, data } = await this.req<{ skill?: SkillDetail }>(
      `/v1/skills/${encodeURIComponent(id)}${qs}`
    )
    return status === 200 ? data.skill ?? null : null
  }

  async saveSkill(input: {
    slug?: string
    name?: string
    description?: string
    body?: string
    tags?: string[]
    rawMarkdown?: string
    enable?: boolean
    cwd?: string
  }): Promise<{ skill: SkillDetail; skills: SkillSummary[] }> {
    const { status, data } = await this.req<{
      skill?: SkillDetail
      skills?: SkillSummary[]
      error?: string
    }>('/v1/skills', {
      method: 'POST',
      body: JSON.stringify(input)
    })
    if ((status !== 200 && status !== 201) || !data.skill) {
      throw new Error(data.error ?? `فشل حفظ السكيل (${status})`)
    }
    return {
      skill: data.skill,
      skills: Array.isArray(data.skills) ? data.skills : []
    }
  }

  async toggleSkill(id: string, enabled: boolean, cwd?: string): Promise<SkillSummary[]> {
    const { status, data } = await this.req<{ skills?: SkillSummary[] }>(
      `/v1/skills/${encodeURIComponent(id)}/toggle`,
      { method: 'PATCH', body: JSON.stringify({ enabled, cwd }) }
    )
    return status === 200 && Array.isArray(data.skills) ? data.skills : []
  }

  async deleteSkill(slug: string, cwd?: string): Promise<{ ok: boolean; skills: SkillSummary[] }> {
    const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''
    const { status, data } = await this.req<{ ok?: boolean; skills?: SkillSummary[] }>(
      `/v1/skills/${encodeURIComponent(slug)}${qs}`,
      { method: 'DELETE' }
    )
    return {
      ok: status === 200 && data.ok === true,
      skills: Array.isArray(data.skills) ? data.skills : []
    }
  }

  async scanExternalSkills(
    query?: string,
    limit: number = 40
  ): Promise<{ total: number; items: ExternalSkillEntry[] }> {
    const qs = new URLSearchParams()
    if (query?.trim()) qs.set('q', query.trim())
    qs.set('limit', String(limit))
    const { status, data } = await this.req<{ total?: number; items?: ExternalSkillEntry[] }>(
      `/v1/skills/external?${qs.toString()}`
    )
    return {
      total: status === 200 && typeof data.total === 'number' ? data.total : 0,
      items: status === 200 && Array.isArray(data.items) ? data.items : []
    }
  }

  async importSkillsFromFolder(
    sourcePath: string,
    enable: boolean = true,
    cwd?: string
  ): Promise<{ imported: SkillSummary[]; skipped: number; skills: SkillSummary[] }> {
    const { status, data } = await this.req<{
      imported?: SkillSummary[]
      skipped?: number
      skills?: SkillSummary[]
      error?: string
    }>('/v1/skills/import', {
      method: 'POST',
      body: JSON.stringify({ sourcePath, enable, cwd })
    })
    if (status !== 200) {
      throw new Error(data.error ?? `فشل استيراد السكيلز (${status})`)
    }
    return {
      imported: Array.isArray(data.imported) ? data.imported : [],
      skipped: typeof data.skipped === 'number' ? data.skipped : 0,
      skills: Array.isArray(data.skills) ? data.skills : []
    }
  }

  async importSkillsFromGitHub(
    url: string,
    enable: boolean = true,
    cwd?: string
  ): Promise<{ imported: SkillSummary[]; skipped: number; repo: string; branch: string; skills: SkillSummary[] }> {
    const { status, data } = await this.req<{
      imported?: SkillSummary[]
      skipped?: number
      repo?: string
      branch?: string
      skills?: SkillSummary[]
      error?: string
    }>('/v1/skills/import-github', {
      method: 'POST',
      body: JSON.stringify({ url, enable, cwd })
    })
    if (status !== 200) {
      throw new Error(data.error ?? `فشل تحميل السكيلز من GitHub (${status})`)
    }
    return {
      imported: Array.isArray(data.imported) ? data.imported : [],
      skipped: typeof data.skipped === 'number' ? data.skipped : 0,
      repo: data.repo ?? '',
      branch: data.branch ?? 'main',
      skills: Array.isArray(data.skills) ? data.skills : []
    }
  }

  async getMemorySettings(): Promise<{ autoLearnEnabled: boolean }> {
    const { status, data } = await this.req<{ autoLearnEnabled?: boolean }>('/v1/memory/settings')
    return { autoLearnEnabled: status === 200 && typeof data.autoLearnEnabled === 'boolean' ? data.autoLearnEnabled : true }
  }

  async setMemoryAutoLearn(autoLearnEnabled: boolean): Promise<{ autoLearnEnabled: boolean }> {
    const { status, data } = await this.req<{ autoLearnEnabled?: boolean }>('/v1/memory/settings', {
      method: 'PATCH',
      body: JSON.stringify({ autoLearnEnabled })
    })
    return {
      autoLearnEnabled: status === 200 && typeof data.autoLearnEnabled === 'boolean' ? data.autoLearnEnabled : autoLearnEnabled
    }
  }

  async generateSkillDraft(
    idea: string
  ): Promise<{ slug: string; name: string; description: string; body: string }> {
    const { status, data } = await this.req<{
      draft?: { slug: string; name: string; description: string; body: string }
      error?: string
    }>('/v1/skills/generate', {
      method: 'POST',
      body: JSON.stringify({ idea })
    })
    if (status !== 200 || !data.draft) {
      throw new Error(data.error ?? `فشل توليد مسودة السكيل (${status})`)
    }
    return data.draft
  }

  async listProjects(): Promise<ProjectRecord[]> {
    const { status, data } = await this.req<{ projects?: ProjectRecord[]; error?: string }>('/v1/projects')
    if (status < 200 || status >= 300 || !Array.isArray(data.projects)) {
      throw new Error(data.error ?? `Failed to load projects (HTTP ${status})`)
    }
    return data.projects
  }

  async addProject(folderPath: string, name?: string): Promise<{ project?: ProjectRecord; projects: ProjectRecord[] }> {
    const { status, data } = await this.req<{ project?: ProjectRecord; projects?: ProjectRecord[] }>('/v1/projects', {
      method: 'POST',
      body: JSON.stringify({ path: folderPath, name })
    })
    return {
      project: status === 201 ? data.project : undefined,
      projects: Array.isArray(data.projects) ? data.projects : []
    }
  }

  async deleteProject(id: string): Promise<ProjectRecord[]> {
    const { data } = await this.req<{ projects?: ProjectRecord[] }>(`/v1/projects/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    })
    return Array.isArray(data.projects) ? data.projects : []
  }

  private async context(sessionId: string, method: 'GET' | 'POST'): Promise<number> {
    const { data } = await this.req<{ percent?: number; error?: string }>(`/v1/sessions/${encodeURIComponent(sessionId)}/context`, { method })
    if (typeof data.percent !== 'number') throw new Error(data.error ?? 'Context is not available.')
    return data.percent
  }

  getContextPercent(sessionId: string): Promise<number> {
    return this.context(sessionId, 'GET')
  }

  compactSession(sessionId: string): Promise<number> {
    return this.context(sessionId, 'POST')
  }

  async getNotes(): Promise<OwnerNote[]> {
    const { status, data } = await this.req<{ notes?: OwnerNote[] }>('/v1/notes')
    if (status !== 200 || !data.notes) throw new Error(`HTTP ${status}`)
    return data.notes
  }

  async saveNotes(notes: OwnerNote[]): Promise<OwnerNote[]> {
    const { status, data } = await this.req<{ notes?: OwnerNote[] }>('/v1/notes', { method: 'POST', body: JSON.stringify({ notes }) })
    if (status !== 200 || !data.notes) throw new Error(`HTTP ${status}`)
    return data.notes
  }

  async getModelList(refresh: boolean): Promise<ModelListState> {
    const { status, data } = await this.req<ModelListState & { error?: string }>(
      refresh ? '/v1/models/list/refresh' : '/v1/models/list',
      refresh ? { method: 'POST', body: '{}' } : undefined
    )
    if (status !== 200) throw new Error(data.error ?? `HTTP ${status}`)
    return data
  }

  async getCapabilities(): Promise<CapabilityState> {
    const { status, data } = await this.req<CapabilityState & { error?: string }>('/v1/capabilities')
    if (status !== 200) throw new Error(data.error ?? `HTTP ${status}`)
    return data
  }

  async setCapability(capability: Capability, choice: CapabilityChoice | null): Promise<CapabilityState['choices']> {
    const { status, data } = await this.req<{ choices: CapabilityState['choices']; error?: string }>('/v1/capabilities', {
      method: 'POST',
      body: JSON.stringify({ capability, choice })
    })
    if (status !== 200) throw new Error(data.error ?? `HTTP ${status}`)
    return data.choices
  }

  async getModelCatalog(): Promise<ModelCatalogResponse> {
    const { status, data } = await this.req<Partial<ModelCatalogResponse>>('/v1/models/catalog')
    return {
      updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : 0,
      groups: status === 200 && Array.isArray(data.groups) ? data.groups : []
    }
  }

  async refreshModelCatalog(): Promise<ModelCatalogResponse> {
    const { status, data } = await this.req<Partial<ModelCatalogResponse>>('/v1/models/catalog/refresh', {
      method: 'POST'
    })
    return {
      updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : Date.now(),
      groups: status === 200 && Array.isArray(data.groups) ? data.groups : []
    }
  }

  async getCliStatuses(): Promise<CliEngineStatus[]> {
    const { status, data } = await this.req<{ engines?: CliEngineStatus[] }>('/v1/cli/status')
    return status === 200 && Array.isArray(data.engines) ? data.engines : []
  }

  async launchCliLogin(kind: 'claude' | 'codex'): Promise<{ ok: boolean; message: string }> {
    const { data } = await this.req<{ ok?: boolean; message?: string; error?: string }>('/v1/cli/login', {
      method: 'POST',
      body: JSON.stringify({ kind })
    })
    return {
      ok: data.ok === true,
      message: data.message ?? data.error ?? 'تعذّر فتح نافذة تسجيل الدخول.'
    }
  }

  async transcribeVoice(input: { audioBase64: string; mimeType?: string; languageHint?: string; cwd?: string }): Promise<VoiceTranscribeResult> {
    const { status, data } = await this.req<Partial<VoiceTranscribeResult> & { error?: string }>('/v1/voice/transcribe', {
      method: 'POST',
      body: JSON.stringify(input)
    })
    if (status !== 200 || !data.text) {
      throw new Error(data.error ?? `فشل تحويل الصوت (${status})`)
    }
    return {
      ok: true,
      text: data.text,
      engine: data.engine ?? 'google-gemini',
      model: data.model ?? 'gemini-2.5-flash'
    }
  }

  async getTurnDiff(sessionId: string, turnId: string): Promise<TurnDiffView | null> {
    const { status, data } = await this.req<TurnDiffView>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/diff`
    )
    return status === 200 ? data : null
  }

  async listPendingApprovals(sessionId?: string): Promise<Array<{
    sessionId?: string
    approvalId: string
    turnId: string
    callId: string
    toolName: string
    risk: 'medium' | 'high'
    summary: string
    details: string
  }>> {
    const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
    const { status, data } = await this.req<{
      approvals?: Array<{
        sessionId?: string
        approvalId: string
        turnId: string
        callId: string
        toolName: string
        risk: 'medium' | 'high'
        summary: string
        details: string
      }>
    }>(`/v1/approvals${qs}`)
    return status === 200 && Array.isArray(data.approvals) ? data.approvals : []
  }

  async openSessionPath(sessionId: string, opts?: { path?: string; folder?: boolean }): Promise<boolean> {
    const { status, data } = await this.req<{ ok?: boolean }>(
      `/v1/sessions/${encodeURIComponent(sessionId)}/open-path`,
      {
        method: 'POST',
        body: JSON.stringify(opts ?? { folder: true })
      }
    )
    return status === 200 && data.ok === true
  }

  async undoTurn(
    sessionId: string,
    turnId: string,
    opts?: { force?: boolean }
  ): Promise<{ ok: boolean; restoredCount: number; deletedCount: number; files: string[]; skippedModified: string[]; notRestored: string[] }> {
    const { status, data } = await this.req<{
      ok?: boolean
      restoredCount?: number
      deletedCount?: number
      files?: string[]
      skippedModified?: string[]
      notRestored?: string[]
    }>(`/v1/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/undo`, {
      method: 'POST',
      body: JSON.stringify({ force: opts?.force === true })
    })
    return {
      ok: status === 200 && data.ok === true,
      restoredCount: data.restoredCount ?? 0,
      deletedCount: data.deletedCount ?? 0,
      files: Array.isArray(data.files) ? data.files : [],
      skippedModified: Array.isArray(data.skippedModified) ? data.skippedModified : [],
      notRestored: Array.isArray(data.notRestored) ? data.notRestored : []
    }
  }

  async listTools(): Promise<Array<{ name: string; description: string; category: string }>> {
    const { status, data } = await this.req<{ tools?: Array<{ name: string; description: string; category: string }> }>('/v1/tools')
    return status === 200 && Array.isArray(data.tools) ? data.tools : []
  }

  async getOrchestratorState(confidential: boolean = false): Promise<import('../types').OrchestratorStateResponse | null> {
    const qs = confidential ? '?confidential=1' : ''
    const { status, data } = await this.req<import('../types').OrchestratorStateResponse>(`/v1/orchestrator/state${qs}`)
    return status === 200 ? data : null
  }

  async getProjectNotebook(cwd: string): Promise<import('../types').ProjectNotebook | null> {
    const { status, data } = await this.req<{ notebook?: import('../types').ProjectNotebook | null }>(
      `/v1/projects/notebook?cwd=${encodeURIComponent(cwd)}`
    )
    return status === 200 ? data.notebook ?? null : null
  }

  async setProjectConfidential(cwd: string, confidential: boolean): Promise<import('../types').ProjectNotebook | null> {
    const { status, data } = await this.req<{ notebook?: import('../types').ProjectNotebook }>(
      '/v1/projects/confidential',
      { method: 'POST', body: JSON.stringify({ cwd, confidential }) }
    )
    return status === 200 ? data.notebook ?? null : null
  }

  async generateDesignOptions(cwd: string, goal: string, opts?: { personalTaNaLab?: boolean; skipScreenshot?: boolean }): Promise<import('../types').DesignOption[]> {
    const { status, data } = await this.req<{ options?: import('../types').DesignOption[]; error?: string }>(
      '/v1/projects/design-options',
      { method: 'POST', body: JSON.stringify({ cwd, goal, ...opts }) }
    )
    if (status !== 200 || !Array.isArray(data.options)) {
      throw new Error(data.error ?? `Failed to generate design options (${status})`)
    }
    return data.options
  }

  async chooseDesignOption(cwd: string, optionIndex: 1 | 2 | 3, destination: 'local' | 'github'): Promise<{ designMdPath: string; chosen: import('../types').DesignOption }> {
    const { status, data } = await this.req<{ designMdPath?: string; chosen?: import('../types').DesignOption; error?: string }>(
      '/v1/projects/design-choose',
      { method: 'POST', body: JSON.stringify({ cwd, optionIndex, destination }) }
    )
    if (status !== 200 || !data.designMdPath || !data.chosen) {
      throw new Error(data.error ?? `Failed to save design choice (${status})`)
    }
    return { designMdPath: data.designMdPath, chosen: data.chosen }
  }

  async previewPublish(cwd: string, repoName?: string): Promise<import('../types').PublishPreview> {
    const { status, data } = await this.req<import('../types').PublishPreview & { error?: string }>(
      '/v1/projects/publish/preview',
      { method: 'POST', body: JSON.stringify({ cwd, repoName }) }
    )
    if (status !== 200) throw new Error(data.error ?? `Publish preview failed (${status})`)
    return data
  }

  async publishProject(input: { cwd: string; repoName?: string; visibility?: 'private' | 'public'; confirmPublic?: boolean; replaceOrigin?: boolean; dryRun?: boolean }): Promise<import('../types').PublishResult> {
    const { data } = await this.req<import('../types').PublishResult>(
      '/v1/projects/publish',
      { method: 'POST', body: JSON.stringify(input) }
    )
    return data
  }

  async checkForUpdates(): Promise<import('../types').UpdateCheckResult> {
    const { data } = await this.req<import('../types').UpdateCheckResult>('/v1/updates/check')
    return data
  }

  async getUpdateStatus(): Promise<import('../types').UpdateInstallStatus> {
    const { data } = await this.req<{ status?: import('../types').UpdateInstallStatus }>('/v1/updates/status')
    return (
      data.status ?? {
        phase: 'idle',
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0
      }
    )
  }

  async startUpdateInstall(input: {
    assetUrl: string
    assetName: string
    version?: string
  }): Promise<{ ok: boolean; status: import('../types').UpdateInstallStatus; error?: string }> {
    const { status: httpStatus, data } = await this.req<{
      ok?: boolean
      status?: import('../types').UpdateInstallStatus
      error?: string
    }>('/v1/updates/install', {
      method: 'POST',
      body: JSON.stringify(input)
    })
    return {
      ok: httpStatus >= 200 && httpStatus < 300 && data.ok === true,
      status: data.status ?? {
        phase: 'error',
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0,
        error: data.error
      },
      error: data.error
    }
  }
}

export const harnessClient = new HarnessClient()
