import { buildChildEnv } from '../src/harness/child-env'
import { visualRuns } from '../src/harness/office-tools'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { shouldOfferDesignOptions } from '../src/harness/design-options'
import { toPng } from '../src/harness/image-png'
import { needsNativeMediaTools } from '../src/harness/orchestrator'
import { PermissionGate } from '../src/harness/permissions'
import { listDirection, modeForNewChat } from '../src/renderer/src/lib/ui-rules'

test('documents and audio or video files need the app’s own tools', () => {
  for (const text of [
    'اعمل تقرير مخزون بصيغة PDF',
    'ولّد ملف وورد عن المشروع',
    'حضّرلي عرض تقديمي بشريحتين',
    'بأداة doc_write اعمل report.xlsx',
    'create a PowerPoint about the plan',
    'فرّغ الملف hello.wav نصياً',
    'transcribe meeting.mp3',
    'لخّص الفيديو demo.mp4'
  ]) {
    assert.equal(needsNativeMediaTools(text), true, text)
  }
  for (const text of [
    'اكتب كود بايثون بيقرأ ملف excel',
    'صلّح دالة تصدير pdf بالمشروع',
    'اقرأ report.pdf ولخّصو',
    'write a function that exports xlsx',
    'اشرحلي شو هو الصوت'
  ]) {
    assert.equal(needsNativeMediaTools(text), false, text)
  }
})

test('after two refusals of a tool the owner is not asked again until the next message', async () => {
  const gate = new PermissionGate()
  let asked = 0
  const run = (command: string): Promise<'allow' | 'deny'> =>
    gate.checkAndAwait({
      mode: 'smart',
      sessionId: 's',
      turnId: 't',
      callId: command,
      toolName: 'shell_exec',
      parsedArgs: { command },
      onRequest: (ev) => {
        asked += 1
        queueMicrotask(() => gate.resolve(ev.approvalId, 'deny'))
      },
      onResolved: () => {}
    })

  assert.equal(await run('npm test'), 'deny')
  assert.equal(await run('node --test a.js'), 'deny')
  assert.equal(await run('node --test b.js'), 'deny')
  assert.equal(asked, 2)

  gate.newMessage('s')
  await run('npm test')
  assert.equal(asked, 3)
})

test('a plain "build me a site" in an empty folder offers design directions', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'alto-design-'))
  const offer = (text: string): boolean => shouldOfferDesignOptions(text, { mode: 'one_step', cwd: empty })
  assert.equal(offer('ابنيلي موقع صفحة واحدة لمقهى اسمه قهوة الشام'), true)
  assert.equal(offer('صمّم صفحة هبوط لعيادة'), true)
  assert.equal(offer('build me a landing page for a bakery'), true)
  assert.equal(offer('صلّح خطأ بالموقع'), false)
  fs.writeFileSync(path.join(empty, 'index.html'), '<p></p>')
  assert.equal(offer('اعمل صفحة تواصل للموقع'), false)
  fs.rmSync(empty, { recursive: true, force: true })
})

test('a picture can be saved as a real PNG', { skip: process.platform !== 'win32' }, async () => {
  const gif = Buffer.from('R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAkQBADs=', 'base64')
  const png = await toPng(gif)
  assert.equal(png?.subarray(1, 4).toString('ascii'), 'PNG')
})

test('a new chat does not inherit plan mode', () => {
  assert.equal(modeForNewChat('plan_execute'), 'auto')
  assert.equal(modeForNewChat('manual'), 'manual')
  assert.equal(modeForNewChat('auto'), 'auto')
})

test('a list has one direction, taken from all of its lines', () => {
  assert.equal(listDirection(['`Hello, World!` ← `hello-world`', '`مرحبا` ← مرحبا']), 'rtl')
  assert.equal(listDirection(['first', 'second']), 'ltr')
})

test('an Arabic PDF line draws numbers and Latin words as their own left-to-right pieces', () => {
  assert.deepEqual(visualRuns('total 16800'), ['total 16800'])
  assert.deepEqual(visualRuns('المبيعات 16800 دولار'), [' دولار', '16800', 'المبيعات '])
  assert.deepEqual(visualRuns('تقرير Q4'), ['Q4', 'تقرير '])
})

test('child processes keep the PowerShell module cache location but not unrelated variables', () => {
  process.env.PSModuleAnalysisCachePath = 'C:\\cache\\ModuleAnalysisCache'
  process.env.ALTO_UNRELATED_SECRET = 'x'
  try {
    const env = buildChildEnv()
    assert.equal(env.PSModuleAnalysisCachePath, 'C:\\cache\\ModuleAnalysisCache')
    assert.equal(env.ALTO_UNRELATED_SECRET, undefined)
  } finally {
    delete process.env.PSModuleAnalysisCachePath
    delete process.env.ALTO_UNRELATED_SECRET
  }
})
