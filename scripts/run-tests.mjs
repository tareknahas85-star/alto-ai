import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const entries = [
  { src: path.join(root, 'tests', 'harness.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-harness-tests.cjs') },
  { src: path.join(root, 'tests', 'batch2.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-batch2-tests.cjs') },
  { src: path.join(root, 'tests', 'batch3.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-batch3-tests.cjs') },
  { src: path.join(root, 'tests', 'fixes.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-fixes-tests.cjs') },
  { src: path.join(root, 'tests', 'fixes2.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-fixes2-tests.cjs') },
  { src: path.join(root, 'tests', 'fixes3.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-fixes3-tests.cjs') },
  { src: path.join(root, 'tests', 'fixes4.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-fixes4-tests.cjs') },
  { src: path.join(root, 'tests', 'fixes5.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-fixes5-tests.cjs') },
  { src: path.join(root, 'tests', 'fixes6.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-fixes6-tests.cjs') },
  { src: path.join(root, 'tests', 'fixes7.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-fixes7-tests.cjs') },
  { src: path.join(root, 'tests', 'fixes8.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-fixes8-tests.cjs') },
  { src: path.join(root, 'tests', 'fixes9.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-fixes9-tests.cjs') },
  { src: path.join(root, 'tests', 'connectors-backup.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-connectors-backup-tests.cjs') },
  { src: path.join(root, 'tests', 'connectors-turn.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-connectors-turn-tests.cjs') },
  { src: path.join(root, 'tests', 'cli-activity.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-cli-activity-tests.cjs') },
  { src: path.join(root, 'tests', 'undo-safety.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-undo-safety-tests.cjs') },
  { src: path.join(root, 'tests', 'publish-scan.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-publish-scan-tests.cjs') },
  { src: path.join(root, 'tests', 'free-consent.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-free-consent-tests.cjs') },
  { src: path.join(root, 'tests', 'model-list.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-model-list-tests.cjs') },
  { src: path.join(root, 'tests', 'usage-limits.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-usage-limits-tests.cjs') },
  { src: path.join(root, 'tests', 'google-connector.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-google-connector-tests.cjs') },
  { src: path.join(root, 'tests', 'music.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-music-tests.cjs') },
  { src: path.join(root, 'tests', 'updater.test.ts'), out: path.join(os.tmpdir(), 'alto-clean-updater-tests.cjs') }
]

// Pure-Node build: zero Electron stub so any accidental electron import fails immediately.
const outs = []
for (const entry of entries) {
  await build({
    entryPoints: [entry.src],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: entry.out,
    logLevel: 'warning'
  })
  outs.push(entry.out)
}

const r = spawnSync(process.execPath, ['--test', ...outs], { stdio: 'inherit' })
process.exit(r.status ?? 1)
