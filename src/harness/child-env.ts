const SAFE_ENV_KEYS = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  // Without it Windows PowerShell 5.1 rebuilds its module cache on machines that relocate it (30s on CI).
  'PSMODULEANALYSISCACHEPATH',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
  'LANG',
  'LC_ALL',
  'TERM',
  'COLORTERM',
  'SHELL',
  'USER',
  'USERNAME',
  'NODE_ENV',
  'UV_CACHE_DIR',
  'NPM_CONFIG_CACHE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME'
])

const BLOCKED_ENV_KEYS = new Set(['ALTO_HARNESS_TOKEN', 'ALTO_MCP_KEY'])

/**
 * Constructs a minimal allowlisted environment for child processes (shell_exec, MCP, CLI)
 * so internal harness tokens and unrelated API keys from process.env never leak.
 */
export function buildChildEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    const upper = k.toUpperCase()
    if (BLOCKED_ENV_KEYS.has(upper)) continue
    if (SAFE_ENV_KEYS.has(upper)) out[k] = v
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) continue
      if (BLOCKED_ENV_KEYS.has(k.toUpperCase())) continue
      out[k] = v
    }
  }
  return out
}
