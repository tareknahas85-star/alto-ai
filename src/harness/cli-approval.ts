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

export interface CliToolDecision {
  allow: boolean
  reason?: string
}

export type CliToolApprover = (toolName: string, input: Record<string, unknown>) => Promise<CliToolDecision>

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
  /** Number of questions currently waiting for the owner. */
  pending: () => number
  close: () => Promise<void>
}

const HOOK_TIMEOUT_SECONDS = 3600

export async function startApprovalHook(approve: CliToolApprover): Promise<ApprovalHook> {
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

  return {
    settingsPath,
    pending: () => waiting,
    close: async () => {
      fs.rmSync(settingsPath, { force: true })
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}
