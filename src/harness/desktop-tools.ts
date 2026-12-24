import { execFile } from 'node:child_process'
import { buildChildEnv } from './child-env'
import type { ToolRegistry } from './tools'

export const ALLOWED_APPS: Record<string, { exe: string; label: string }> = {
  notepad: { exe: 'notepad.exe', label: 'Notepad' },
  calc: { exe: 'calc.exe', label: 'Calculator' },
  calculator: { exe: 'calc.exe', label: 'Calculator' },
  explorer: { exe: 'explorer.exe', label: 'File Explorer' },
  edge: { exe: 'msedge.exe', label: 'Microsoft Edge' },
  chrome: { exe: 'chrome.exe', label: 'Google Chrome' },
  code: { exe: 'code.cmd', label: 'VS Code' },
  paint: { exe: 'mspaint.exe', label: 'Paint' }
}

export const DESKTOP_TOOL_NAMES = new Set([
  'app_open',
  'desktop_list_windows',
  'desktop_snapshot',
  'desktop_act'
])

const DESKTOP_INTENT_RE =
  /\b(window|desktop|notepad|calculator|calc|paint|explorer|open app|click button|type into|uiautomation|app_open|desktop_)\b|افتح\s+(?:برنامج|تطبيق|النوتباد|الحاسبة|الرسام|إكسبلورر)|اضغط\s+على\s+زر|نافذة\s+البرنامج/i

export function isDesktopIntent(text: string): boolean {
  return DESKTOP_INTENT_RE.test(text)
}

export const BLOCKED_WINDOW_PATTERNS: readonly RegExp[] = [
  /alto[\s_-]*clean/i,
  /alto[\s_-]*ai/i,
  /^alto$/i,
  /powershell/i,
  /\bpwsh\b/i,
  /\bcmd\.exe\b|command prompt/i,
  /windows terminal/i,
  /1password|bitwarden|keepass|lastpass|dashlane/i,
  /registry editor|regedit/i,
  /task manager/i,
  /windows security|defender/i,
  /user account control/i
]

export const BLOCKED_WINDOW_PS_REGEX =
  'alto[\\s_-]*clean|alto[\\s_-]*ai|^alto$|powershell|pwsh|\\bcmd\\.exe\\b|command prompt|windows terminal|1password|bitwarden|keepass|lastpass|dashlane|registry editor|regedit|task manager|windows security|defender|user account control'

export const SENSITIVE_FIELD_PS_REGEX =
  'password|passcode|pin\\b|otp\\b|cvv\\b|cvc\\b|card\\s*number|credit\\s*card|secret|token'

export function buildBlockedTitlePsCheck(): string {
  return `if ($p.MainWindowTitle -match '${BLOCKED_WINDOW_PS_REGEX}' -or $p.ProcessName -match '${BLOCKED_WINDOW_PS_REGEX}') { throw "Blocked actual window title for safety: $($p.MainWindowTitle)" }`
}

export function assertActualWindowAllowed(actualTitle: string, processName: string = ''): void {
  if (isBlockedWindowTitle(actualTitle) || (processName && isBlockedWindowTitle(processName))) {
    throw new Error(`Blocked actual window title for safety: "${actualTitle || processName}".`)
  }
}

export const SENSITIVE_FIELD_RE =
  /password|passcode|pin\b|otp\b|cvv\b|cvc\b|card\s*number|credit\s*card|secret|token|كلمة\s*(?:المرور|السر)|رمز\s*التحقق|بطاقة/i

export const MAX_UI_ACTIONS_PER_STEP = 25

export function isBlockedWindowTitle(title: string): boolean {
  return BLOCKED_WINDOW_PATTERNS.some((re) => re.test(title))
}

export function isSensitiveFieldLabel(label: string): boolean {
  return SENSITIVE_FIELD_RE.test(label)
}

function runPowerShellUtf8(script: string, timeoutMs: number = 15_000): Promise<string> {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('Desktop UI Automation tools are only supported on Windows.'))
  }
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { env: buildChildEnv(), timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) reject(new Error(String(stderr || stdout || err.message).trim()))
        else resolve(String(stdout ?? '').trim())
      }
    )
  })
}

const uiActionCounts = new Map<string, number>()

export function resetUiActionCount(scopeKey?: string): void {
  if (scopeKey) uiActionCounts.delete(scopeKey)
  else uiActionCounts.clear()
}

export function registerDesktopTools(registry: ToolRegistry): void {
  registry.register({
    name: 'app_open',
    description: 'Open an allowlisted desktop application (notepad, calc, explorer, edge, chrome, code, paint). Requires approval.',
    category: 'core',
    timeoutMs: 15_000,
    parameters: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'Friendly app key from allowlist.' }
      },
      required: ['app']
    },
    execute: async (args) => {
      const key = String(args.app ?? '').trim().toLowerCase()
      const spec = ALLOWED_APPS[key]
      if (!spec) {
        return {
          content: `Blocked app "${key}". Allowed apps: ${Object.keys(ALLOWED_APPS).join(', ')}`,
          isError: true,
          errorCode: 'TOOL_ERROR'
        }
      }
      if (process.platform !== 'win32') {
        return { content: 'app_open is currently supported on Windows only.', isError: true, errorCode: 'TOOL_ERROR' }
      }
      await new Promise<void>((resolve, reject) => {
        execFile('cmd.exe', ['/d', '/c', 'start', '', spec.exe], { env: buildChildEnv(), windowsHide: true }, (err) => {
          if (err) reject(err)
          else resolve()
        })
      })
      return `Opened ${spec.label} (${spec.exe}).`
    }
  })

  registry.register({
    name: 'desktop_list_windows',
    description: 'List visible desktop window titles (read-only).',
    category: 'core',
    timeoutMs: 15_000,
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      const out = await runPowerShellUtf8(
        `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object -Property ProcessName,Id,MainWindowTitle | ConvertTo-Json -Compress`
      )
      return out || '[]'
    }
  })

  registry.register({
    name: 'desktop_snapshot',
    description: 'Capture a compact UI Automation snapshot of a target window by title substring (read-only). Blocks sensitive/system windows.',
    category: 'core',
    timeoutMs: 20_000,
    parameters: {
      type: 'object',
      properties: {
        windowTitle: { type: 'string', description: 'Window title substring.' }
      },
      required: ['windowTitle']
    },
    execute: async (args) => {
      const title = String(args.windowTitle ?? '').trim()
      if (!title) return { content: 'windowTitle is required.', isError: true, errorCode: 'TOOL_ERROR' }
      if (isBlockedWindowTitle(title)) {
        return { content: `Blocked window title for safety: "${title}".`, isError: true, errorCode: 'TOOL_ERROR' }
      }
      const titleB64 = Buffer.from(title, 'utf8').toString('base64')
      const script = [
        '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
        'Add-Type -AssemblyName UIAutomationClient',
        `$t = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${titleB64}'))`,
        '$p = Get-Process | Where-Object { $_.MainWindowTitle -like "*$t*" } | Select-Object -First 1',
        'if (-not $p) { Write-Output "WINDOW_NOT_FOUND"; exit 0 }',
        buildBlockedTitlePsCheck(),
        '$el = [System.Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)',
        '$cond = [System.Windows.Automation.Condition]::TrueCondition',
        '$items = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)',
        '$out = @()',
        'for ($i=0; $i -lt [Math]::Min($items.Count, 80); $i++) { $c=$items[$i]; if ($c.Current.Name) { $out += @{ name=$c.Current.Name; controlType=$c.Current.ControlType.ProgrammaticName; automationId=$c.Current.AutomationId } } }',
        '@{ window=$p.MainWindowTitle; controls=$out } | ConvertTo-Json -Depth 4 -Compress'
      ].join('; ')
      return await runPowerShellUtf8(script, 20_000)
    }
  })

  registry.register({
    name: 'desktop_act',
    description: 'Perform a guarded UI action (click or type) on a non-blocked window. Blocks password/OTP/card fields and caps 25 actions per step.',
    category: 'core',
    timeoutMs: 20_000,
    parameters: {
      type: 'object',
      properties: {
        windowTitle: { type: 'string' },
        action: { type: 'string', enum: ['click', 'type'] },
        target: { type: 'string', description: 'Control name or AutomationId.' },
        text: { type: 'string', description: 'Text to type when action is "type".' }
      },
      required: ['windowTitle', 'action', 'target']
    },
    execute: async (args, ctx) => {
      const windowTitle = String(args.windowTitle ?? '').trim()
      const action = String(args.action ?? '').trim()
      const target = String(args.target ?? '').trim()
      const text = typeof args.text === 'string' ? args.text : ''

      if (isBlockedWindowTitle(windowTitle)) {
        return { content: `Blocked window for safety: "${windowTitle}".`, isError: true, errorCode: 'TOOL_ERROR' }
      }
      if (action === 'type' && isSensitiveFieldLabel(target)) {
        return {
          content: `Refused to type into sensitive field "${target}" (password/card/OTP protection).`,
          isError: true,
          errorCode: 'TOOL_ERROR'
        }
      }

      const scope = `${ctx.sessionId}`
      const used = (uiActionCounts.get(scope) ?? 0) + 1
      if (used > MAX_UI_ACTIONS_PER_STEP) {
        return {
          content: `Action limit exceeded (${MAX_UI_ACTIONS_PER_STEP} UI actions per step).`,
          isError: true,
          errorCode: 'TOOL_ERROR'
        }
      }
      uiActionCounts.set(scope, used)

      const winB64 = Buffer.from(windowTitle, 'utf8').toString('base64')
      const tgtB64 = Buffer.from(target, 'utf8').toString('base64')
      const txtB64 = Buffer.from(text, 'utf8').toString('base64')

      const script = [
        '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
        'Add-Type -AssemblyName UIAutomationClient',
        `$w = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${winB64}'))`,
        `$tg = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${tgtB64}'))`,
        `$tx = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${txtB64}'))`,
        '$p = Get-Process | Where-Object { $_.MainWindowTitle -like "*$w*" } | Select-Object -First 1',
        'if (-not $p) { throw "Window not found" }',
        buildBlockedTitlePsCheck(),
        '$root = [System.Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)',
        '$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)',
        '$el = $null; foreach ($item in $all) { if ($item.Current.Name -eq $tg -or $item.Current.AutomationId -eq $tg) { $el = $item; break } }',
        'if (-not $el) { throw "Control not found" }',
        action === 'click'
          ? '$pat = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern); $pat.Invoke(); Write-Output "CLICKED"'
          : `if ($el.Current.IsPassword) { throw "Refused to type into password control (IsPassword=true)" }; if ($el.Current.Name -match '${SENSITIVE_FIELD_PS_REGEX}' -or $el.Current.AutomationId -match '${SENSITIVE_FIELD_PS_REGEX}') { throw "Refused to type into sensitive control" }; $pat = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern); $pat.SetValue($tx); Write-Output "TYPED"`
      ].join('; ')

      const out = await runPowerShellUtf8(script, 20_000)
      return `${out} (${used}/${MAX_UI_ACTIONS_PER_STEP})`
    }
  })
}
