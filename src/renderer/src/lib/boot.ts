/** The engine can take a while to answer on a cold start; keep asking before giving up. */
export async function waitForHealth(
  check: () => Promise<boolean>,
  opts: { attempts?: number; delayMs?: number; isAlive?: () => boolean } = {}
): Promise<boolean> {
  const { attempts = 75, delayMs = 800, isAlive = () => true } = opts
  for (let i = 0; i < attempts && isAlive(); i++) {
    if (await check().catch(() => false)) return true
    await new Promise((r) => setTimeout(r, delayMs))
  }
  return false
}
