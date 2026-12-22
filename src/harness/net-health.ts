const CACHE_TTL_MS = 15_000
const PROBE_TIMEOUT_MS = 2_500

let lastCheckedAt = 0
let lastOnline = true
let customProbe: (() => Promise<boolean>) | null = null

export function setNetworkProbeForTest(fn: (() => Promise<boolean>) | null): void {
  customProbe = fn
  lastCheckedAt = 0
  lastOnline = true
}

async function defaultProbe(): Promise<boolean> {
  const endpoints = [
    'https://www.google.com/generate_204',
    'https://1.1.1.1/cdn-cgi/trace'
  ]
  for (const url of endpoints) {
    try {
      const res = await fetch(url, {
        method: 'HEAD',
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
      })
      if (res.status > 0) return true
    } catch {
      /* try next endpoint */
    }
  }
  return false
}

/**
 * Checks whether the machine has basic outbound internet access (memoized for 15s).
 * Helps distinguish user offline network from an individual provider outage.
 */
export async function checkNetworkOnline(opts?: { bypassCache?: boolean }): Promise<boolean> {
  const now = Date.now()
  if (!opts?.bypassCache && now - lastCheckedAt < CACHE_TTL_MS && lastCheckedAt > 0) {
    return lastOnline
  }
  const probe = customProbe ?? defaultProbe
  const online = await probe().catch(() => false)
  lastCheckedAt = Date.now()
  lastOnline = online
  return online
}
