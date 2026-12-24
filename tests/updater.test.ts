import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { HarnessServer } from '../src/harness/server'
import {
  checkForGitHubUpdate,
  compareSemver,
  DEFAULT_UPDATE_REPO,
  isAllowedGitHubAssetUrl
} from '../src/harness/updater'

test('compareSemver orders versions and prereleases accurately', () => {
  assert.equal(compareSemver('2.3.0', '2.2.8'), 1)
  assert.equal(compareSemver('v2.3.0', '2.3.0'), 0)
  assert.equal(compareSemver('2.10.0', '2.3.0'), 1)
  assert.equal(compareSemver('2.3.0', '2.3.0-rc.1'), 1)
  assert.equal(compareSemver('2.2.8', '2.3.0'), -1)
  assert.equal(compareSemver('2.3.0-alpha.1', '2.3.0-beta.1'), -1)
})

test('isAllowedGitHubAssetUrl strictly validates GitHub release exe URLs', () => {
  assert.equal(
    isAllowedGitHubAssetUrl(
      `https://github.com/${DEFAULT_UPDATE_REPO}/releases/download/v2.3.0/Alto-2.3.0-setup.exe`
    ),
    true
  )
  assert.equal(
    isAllowedGitHubAssetUrl(
      `http://github.com/${DEFAULT_UPDATE_REPO}/releases/download/v2.3.0/Alto-2.3.0-setup.exe`
    ),
    false
  )
  assert.equal(
    isAllowedGitHubAssetUrl('https://github.com/other/repo/releases/download/v2.3.0/Alto-2.3.0-setup.exe'),
    false
  )
  assert.equal(
    isAllowedGitHubAssetUrl(
      `https://github.com/${DEFAULT_UPDATE_REPO}/releases/download/v2.3.0/notes.txt`
    ),
    false
  )
  assert.equal(
    isAllowedGitHubAssetUrl(
      `https://github.com/${DEFAULT_UPDATE_REPO}/releases/download/../v2.3.0/Alto-2.3.0-setup.exe`
    ),
    false
  )
  assert.equal(isAllowedGitHubAssetUrl('https://evil.example/Alto-2.3.0-setup.exe'), false)
})

test('checkForGitHubUpdate handles newer release, up-to-date, 404, and network errors', async () => {
  const newerRes = await checkForGitHubUpdate({
    platform: 'win32',
    repo: DEFAULT_UPDATE_REPO,
    currentVersion: '2.3.0',
    fetchFn: async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v2.4.0',
          name: 'Alto v2.4.0',
          html_url: `https://github.com/${DEFAULT_UPDATE_REPO}/releases/tag/v2.4.0`,
          body: 'Bug fixes and speed improvements',
          published_at: '2026-12-25T10:00:00Z',
          assets: [
            {
              name: 'Alto-2.4.0-setup.exe',
              browser_download_url: `https://github.com/${DEFAULT_UPDATE_REPO}/releases/download/v2.4.0/Alto-2.4.0-setup.exe`,
              size: 120_000_000
            }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
  })
  assert.equal(newerRes.ok, true)
  assert.equal(newerRes.updateAvailable, true)
  assert.equal(newerRes.latestVersion, '2.4.0')
  assert.equal(newerRes.assetName, 'Alto-2.4.0-setup.exe')
  assert.equal(newerRes.assetSize, 120_000_000)

  const sameRes = await checkForGitHubUpdate({
    repo: DEFAULT_UPDATE_REPO,
    currentVersion: '2.3.0',
    fetchFn: async () =>
      new Response(JSON.stringify({ tag_name: 'v2.3.0', assets: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
  })
  assert.equal(sameRes.ok, true)
  assert.equal(sameRes.updateAvailable, false)

  const notFoundRes = await checkForGitHubUpdate({
    repo: DEFAULT_UPDATE_REPO,
    currentVersion: '2.3.0',
    fetchFn: async () => new Response('Not Found', { status: 404 })
  })
  assert.equal(notFoundRes.ok, true)
  assert.equal(notFoundRes.noReleasesYet, true)
  assert.equal(notFoundRes.updateAvailable, false)

  const errRes = await checkForGitHubUpdate({
    repo: DEFAULT_UPDATE_REPO,
    currentVersion: '2.3.0',
    fetchFn: async () => {
      throw new Error('network down')
    }
  })
  assert.equal(errRes.ok, false)
  assert.equal(errRes.updateAvailable, false)
  assert.match(errRes.error ?? '', /network down/)
})

test('HarnessServer updater endpoints enforce auth and URL allowlist', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alto-updater-srv-'))
  const srv = new HarnessServer({
    sessionsRoot: path.join(tmpDir, 'sessions'),
    includeVirtualCli: false
  })
  const started = await srv.start()
  try {
    const authHeaders = { authorization: `Bearer ${started.token}` }

    const statusRes = await fetch(`${started.url}/v1/updates/status`, { headers: authHeaders })
    assert.equal(statusRes.status, 200)
    const statusJson = (await statusRes.json()) as { status: { phase: string } }
    assert.equal(statusJson.status.phase, 'idle')

    const badInstallRes = await fetch(`${started.url}/v1/updates/install`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        assetUrl: 'https://evil.example/Alto-2.4.0-setup.exe',
        assetName: 'Alto-2.4.0-setup.exe'
      })
    })
    assert.equal(badInstallRes.status, 400)
    const badJson = (await badInstallRes.json()) as { ok: boolean }
    assert.equal(badJson.ok, false)
  } finally {
    await srv.stop()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('checkForGitHubUpdate offers the Windows installer only on Windows', async () => {
  const exeUrl = `https://github.com/${DEFAULT_UPDATE_REPO}/releases/download/v2.4.0/Alto-2.4.0-setup.exe`
  const res = await checkForGitHubUpdate({
    currentVersion: '2.3.0',
    platform: 'linux',
    fetchFn: async () =>
      new Response(
        JSON.stringify({ tag_name: 'v2.4.0', assets: [{ name: 'Alto-2.4.0-setup.exe', browser_download_url: exeUrl }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
  })
  assert.equal(res.updateAvailable, true)
  assert.equal(res.assetUrl, undefined)
})
