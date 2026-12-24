// npm run test:app [-- --paid] [-- --full] [-- --only=text]
// Drives the installed app with the owner's providers. Never approves a permission card.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CASES } from './cases.mjs'
import { startApp } from './driver.mjs'

const flags = process.argv.slice(2)
const full = flags.includes('--full')
const paid = full || flags.includes('--paid')
const only = flags.find((f) => f.startsWith('--only='))?.slice('--only='.length)

const root = path.join(os.homedir(), 'alto-e2e-runs', new Date().toISOString().replace(/[:.]/g, '-'))
const results = []

const app = await startApp()
const saved = await app.run(`return { ...localStorage }`)

async function openProject(dir, name) {
  fs.mkdirSync(dir, { recursive: true })
  const project = await app.run(
    `const made = await api('/v1/projects', 'POST', { path: args.dir, name: args.name })
     localStorage.setItem('alto-clean:active-project', made.project.id)
     localStorage.setItem('alto-clean:lang', 'ar'); localStorage.setItem('alto-clean:permission-mode', 'smart')
     localStorage.setItem('alto-clean:routing-mode', 'auto'); localStorage.removeItem('alto-clean:orchestrator-target')
     return made.project`,
    { dir, name }
  )
  await app.reload()
  return project
}

const projects = []
try {
  const version = await app.run(`return (await window.altoClean.getAppInfo()).version`)
  console.log(`Alto ${version} — test folders in ${root}`)
  const chosen = CASES.filter((c) => (!c.paid || paid) && (!c.full || full) && (!only || c.name.includes(only)))
  for (const [index, testCase] of chosen.entries()) {
    const dir = path.join(root, `case-${index + 1}`)
    const started = Date.now()
    let error
    try {
      projects.push(await openProject(dir, `e2e-${index + 1}`))
      await testCase.run(app, { main: path.resolve(dir) })
    } catch (err) {
      error = err.message.split('\n')[0]
      await app.run(`if (running()) await click('وقّف')`).catch(() => {})
    }
    results.push({ name: testCase.name, error })
    console.log(`${error ? 'FAIL' : 'pass'} ${testCase.name} (${Math.round((Date.now() - started) / 1000)}s)${error ? `\n     ${error}` : ''}`)
  }
  const skipped = CASES.length - chosen.length
  if (skipped) console.log(`${skipped} case(s) not selected (--paid, --full, --only)`)
} finally {
  // remove only what this run created, then put the owner's settings back
  await app.run(
    `for (const s of (await api('/v1/sessions')).sessions) {
       if ((s.cwd || '').startsWith(args.root)) await api('/v1/sessions/' + s.id, 'DELETE')
     }
     for (const id of args.ids) await api('/v1/projects/' + id, 'DELETE')
     localStorage.clear()
     for (const [k, v] of Object.entries(args.saved)) localStorage.setItem(k, v)`,
    { root: path.resolve(root), ids: projects.map((p) => p.id), saved }
  )
  const left = await app.quit()
  results.push({ name: 'closing the window leaves no process', error: left ? `${left} left` : undefined })
  console.log(`${left ? 'FAIL' : 'pass'} closing the window leaves no process`)
}

const failed = results.filter((r) => r.error).length
console.log(`\n${results.length - failed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
