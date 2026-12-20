import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const out = path.join(os.tmpdir(), 'alto-clean-harness-tests.cjs')

// Pure-Node build: zero Electron stub so any accidental electron import fails immediately.
await build({
  entryPoints: [path.join(root, 'tests', 'harness.test.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: out,
  logLevel: 'warning'
})

const r = spawnSync(process.execPath, ['--test', out], { stdio: 'inherit' })
process.exit(r.status ?? 1)
