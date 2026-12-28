// Nothing leaves the machine unless every file was read and none holds a key.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { previewPublish, publishProjectToGitHub } from '../src/harness/publish'
import { scanFiles } from '../src/harness/secret-scan'

const FAKE_KEY = `OPENAI_API_KEY=${'x'.repeat(30)}`

async function withRepo(files: Record<string, string | Buffer>, check: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alto-publish-'))
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir, windowsHide: true })
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
      fs.writeFileSync(path.join(dir, name), content)
    }
    await check(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const hiding: Record<string, [string, string | Buffer]> = {
  'an Arabic file name': ['مجلد/مفاتيح.txt', FAKE_KEY],
  'a 3 MB file': ['big.txt', `${'a line\n'.repeat(450_000)}${FAKE_KEY}\n`],
  'one 3 MB line': ['min.js', `${'a '.repeat(1_600_000)}${FAKE_KEY}`],
  'a UTF-16 file, as PowerShell writes them': ['ps.txt', Buffer.from(`\ufeffone\r\n${FAKE_KEY}\r\n`, 'utf16le')],
  'a binary file': ['data.bin', Buffer.concat([Buffer.alloc(500), Buffer.from(FAKE_KEY), Buffer.alloc(500)])]
}

for (const [where, [name, content]] of Object.entries(hiding)) {
  test(`a key in ${where} stops the publish`, () =>
    withRepo({ [name]: content }, async (dir) => {
      const out = await publishProjectToGitHub({ cwd: dir, dryRun: true })
      assert.equal(out.blocked, true)
      assert.deepEqual([...new Set(out.secretFindings.map((f) => f.file))], [name])
      assert.equal(previewPublish(dir).ok, false)
    }))
}

test('a key across the edge of two chunks is found, on its own line number', () => {
  const chunk = 1024 * 1024
  for (const shift of [5, 20, 40]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alto-chunk-'))
    try {
      fs.writeFileSync(path.join(dir, 'f.txt'), `first\n${'a '.repeat((chunk - shift - 6) / 2)}${FAKE_KEY}\nlast`)
      assert.deepEqual(scanFiles(dir, ['f.txt']).findings.map((f) => f.line), [2], `shift ${shift}`)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('a file that cannot be read stops the publish and is named', () =>
  withRepo({ 'ok.txt': 'fine', 'locked.txt': 'secret?' }, async (dir) => {
    const locked = path.join(dir, 'locked.txt')
    const realOpen = fs.openSync
    fs.openSync = ((file: fs.PathLike, ...rest: [fs.OpenMode]) => {
      if (path.resolve(String(file)) === locked) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      return realOpen(file, ...rest)
    }) as typeof fs.openSync
    try {
      const out = await publishProjectToGitHub({ cwd: dir, dryRun: true })
      assert.equal(out.blocked, true)
      assert.deepEqual(out.unscannedFiles, ['locked.txt'])
      assert.match(out.reason ?? '', /locked\.txt/)
      assert.deepEqual(previewPublish(dir).unscannedFiles, ['locked.txt'])
    } finally {
      fs.openSync = realOpen
    }
  }))

test('a clean project with pictures, Arabic names and a deleted file is published', () =>
  withRepo({ 'صورة.png': Buffer.from([0x89, 0x50, 0, 1, 2, 3]), 'index.js': 'ok', 'removed.txt': 'x' }, async (dir) => {
    execFileSync('git', ['add', '-A'], { cwd: dir, windowsHide: true })
    fs.rmSync(path.join(dir, 'removed.txt'))
    const preview = previewPublish(dir)
    assert.equal(preview.ok, true)
    assert.deepEqual(preview.files.sort(), ['index.js', 'صورة.png'].sort())
    assert.equal((await publishProjectToGitHub({ cwd: dir, dryRun: true })).ok, true)
  }))

test('.env is ignored before the scan, and a preview changes nothing', () =>
  withRepo({ '.env': FAKE_KEY, 'index.js': 'ok' }, async (dir) => {
    assert.equal(previewPublish(dir).ok, true)
    assert.equal(fs.existsSync(path.join(dir, '.gitignore')), false)
    assert.equal((await publishProjectToGitHub({ cwd: dir, dryRun: true })).ok, true)
    assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /^\.env$/m)
  }))
