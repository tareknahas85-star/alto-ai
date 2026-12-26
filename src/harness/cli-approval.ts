/**
 * Approval cards for the Claude CLI engine: a PreToolUse HTTP hook asks Alto before every
 * command or write. The CLI runs in `default` permission mode, so if the hook cannot be
 * reached Claude refuses the tool instead of running it.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { isBlockedShellCommand, resolveSafePath } from './builtin-tools'
import type { ToolDefinition, ToolExecutionResult } from './tools'

export interface CliToolDecision {
  allow: boolean
  reason?: string
}

export type CliToolApprover = (toolName: string, input: Record<string, unknown>) => Promise<CliToolDecision>

/** Alto's own tools for the CLI; `run` asks for approval itself, exactly as it does for API models. */
export interface CliToolset {
  tools: ToolDefinition[]
  run: (name: string, args: Record<string, unknown>) => Promise<ToolExecutionResult>
}

const MCP_SERVER_NAME = 'alto'
/** Alto has already asked the owner by the time a tool runs, so the CLI must not ask again. */
export const ALTO_MCP_TOOLS = `mcp__${MCP_SERVER_NAME}`

interface RpcRequest {
  id?: number | string
  method?: string
  params?: { name?: string; arguments?: Record<string, unknown>; protocolVersion?: string }
}

/** The three MCP calls a client needs to list and use tools. Returns undefined for notifications. */
export async function answerMcp(request: RpcRequest, toolset: CliToolset): Promise<Record<string, unknown> | undefined> {
  if (request.id === undefined) return undefined
  const reply = (body: Record<string, unknown>): Record<string, unknown> => ({ jsonrpc: '2.0', id: request.id, ...body })
  if (request.method === 'initialize') {
    return reply({
      result: {
        protocolVersion: request.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: MCP_SERVER_NAME, version: '1' }
      }
    })
  }
  if (request.method === 'ping') return reply({ result: {} })
  if (request.method === 'tools/list') {
    return reply({
      result: { tools: toolset.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters })) }
    })
  }
  if (request.method === 'tools/call') {
    const name = String(request.params?.name ?? '')
    if (!toolset.tools.some((t) => t.name === name)) return reply({ error: { code: -32602, message: `Unknown tool ${name}` } })
    const result = await toolset.run(name, request.params?.arguments ?? {})
    const image = /^data:([^;]+);base64,(.+)$/.exec(result.image ?? '')
    return reply({
      result: {
        content: [{ type: 'text', text: result.content }, ...(image ? [{ type: 'image', mimeType: image[1], data: image[2] }] : [])],
        isError: result.isError
      }
    })
  }
  return reply({ error: { code: -32601, message: 'Method not found' } })
}

/** Maps a Claude Code tool call onto Alto's own tool names, so one policy covers both engines. */
export async function decideCliTool(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  ask: (altoTool: string, args: Record<string, unknown>) => Promise<boolean>
): Promise<CliToolDecision> {
  const answer = async (tool: string, args: Record<string, unknown>): Promise<CliToolDecision> =>
    (await ask(tool, args))
      ? { allow: true, reason: 'Approved in Alto.' }
      : { allow: false, reason: 'The owner did not approve this action in Alto.' }

  if (toolName === 'Bash' || toolName === 'PowerShell') {
    const command = String(input.command ?? '')
    const blocked = isBlockedShellCommand(command)
    if (blocked) return { allow: false, reason: blocked }
    return answer('shell_exec', { command })
  }
  if (toolName === 'Write' || toolName === 'Edit' || toolName === 'MultiEdit' || toolName === 'NotebookEdit') {
    const target = String(input.file_path ?? input.notebook_path ?? '')
    try {
      resolveSafePath(target, cwd)
    } catch {
      return { allow: false, reason: 'Writing outside the project folder is not allowed.' }
    }
    return toolName === 'Write'
      ? answer('fs_write', { path: target, content: String(input.content ?? '') })
      : answer('fs_edit', { path: target })
  }
  // Codex and Gemini cannot ask per command, so the owner approves write access for the whole run.
  if (toolName === 'CliRun') return answer('cli_run', { engine: String(input.engine ?? ''), folder: String(input.folder ?? '') })
  if (toolName === 'WebFetch') return answer('web_fetch', { url: String(input.url ?? '') })
  return answer(`cli_${toolName}`, input)
}

export interface ApprovalHook {
  settingsPath: string
  /** Present when Alto's own tools are offered. */
  mcpConfigPath?: string
  /** Number of questions currently waiting for the owner. */
  pending: () => number
  close: () => Promise<void>
}

const HOOK_TIMEOUT_SECONDS = 3600

export async function startApprovalHook(approve: CliToolApprover, toolset?: CliToolset): Promise<ApprovalHook> {
  const token = randomBytes(24).toString('hex')
  let waiting = 0

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const reply = (decision: CliToolDecision): void => {
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: decision.allow ? 'allow' : 'deny',
              permissionDecisionReason: decision.reason ?? ''
            }
          })
        )
      }
      if (req.headers.authorization !== `Bearer ${token}`) return reply({ allow: false, reason: 'Bad token.' })
      if (req.url === '/mcp') {
        if (!toolset || req.method !== 'POST') return void res.writeHead(405).end()
        waiting += 1
        void (async () => answerMcp(JSON.parse(Buffer.concat(chunks).toString('utf8')) as RpcRequest, toolset))()
          .then((answer) => {
            if (!answer) return void res.writeHead(202).end()
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify(answer))
          })
          .catch(() => res.writeHead(500).end())
          .finally(() => {
            waiting -= 1
          })
        return
      }
      waiting += 1
      void (async () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          tool_name?: string
          tool_input?: Record<string, unknown>
        }
        return approve(String(body.tool_name ?? ''), body.tool_input ?? {})
      })()
        .catch(() => ({ allow: false, reason: 'Approval failed.' }))
        .then(reply)
        .finally(() => {
          waiting -= 1
        })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port

  const settingsPath = path.join(os.tmpdir(), `alto-approval-${randomUUID()}.json`)
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit|WebFetch',
            hooks: [
              {
                type: 'http',
                url: `http://127.0.0.1:${port}/approve`,
                headers: { Authorization: `Bearer ${token}` },
                timeout: HOOK_TIMEOUT_SECONDS
              }
            ]
          }
        ]
      }
    }),
    { mode: 0o600 }
  )

  const mcpConfigPath = toolset ? path.join(os.tmpdir(), `alto-mcp-${randomUUID()}.json`) : undefined
  if (mcpConfigPath) {
    const server = { type: 'http', url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: `Bearer ${token}` } }
    fs.writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: server } }), { mode: 0o600 })
  }

  return {
    settingsPath,
    mcpConfigPath,
    pending: () => waiting,
    close: async () => {
      fs.rmSync(settingsPath, { force: true })
      if (mcpConfigPath) fs.rmSync(mcpConfigPath, { force: true })
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}
