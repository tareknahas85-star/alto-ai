import fs from 'node:fs'
import path from 'node:path'

function readVersionFromPackageJson(): string {
  const startDirs = [__dirname, process.cwd()]
  const visited = new Set<string>()
  for (const start of startDirs) {
    let cur = path.resolve(start)
    for (let depth = 0; depth < 6; depth++) {
      if (visited.has(cur)) break
      visited.add(cur)
      const pkgPath = path.join(cur, 'package.json')
      if (fs.existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: string; version?: string }
          if (pkg.name === 'alto-clean' && typeof pkg.version === 'string' && pkg.version.trim()) {
            return pkg.version.trim()
          }
        } catch {
          /* continue searching */
        }
      }
      const parent = path.dirname(cur)
      if (parent === cur) break
      cur = parent
    }
  }
  return 'unknown'
}

export const APP_VERSION = readVersionFromPackageJson()
