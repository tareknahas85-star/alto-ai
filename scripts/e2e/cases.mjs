// One case per thing that has broken before. `paid` cases spend API money, `full` cases are slow.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const isFile = (dir, name) => fs.existsSync(path.join(dir, name))
const signature = (dir, name) => fs.readFileSync(path.join(dir, name)).subarray(0, 4).toString('latin1')

/** A fresh chat with the automatic orchestrator and plan mode off, then one message. */
async function ask(app, text, { model = null, plan = false, max = 240000 } = {}) {
  return app.run(
    `await newChat(); const picked = await setOrchestrator(args.model, args.plan); await send(args.text)
     const { cards } = await settle(args.max); return { picked, cards }`,
    { text, model, plan, max }
  )
}
const chat = (app, cwd) => app.run(`return lastChat(args.cwd)`, { cwd })

export const CASES = [
  {
    name: 'panels open and close, language switches both ways',
    async run(app) {
      const result = await app.run(`
        const sidebar = () => document.querySelector('.sidebar')
        const stuck = []
        for (const name of ['الذاكرة', 'السكيلز', 'الموصلات', 'المزوّدين']) {
          await click(name, sidebar()); await sleep(800)
          await click('سكّر'); await sleep(400)
          if (find('سكّر')) stuck.push(name)
        }
        await click('EN'); const english = document.documentElement.dir
        visible('button').find((b) => b.className.includes('lang-toggle')).click(); await sleep(500)
        return { stuck, english, back: document.documentElement.dir }`)
      assert.deepEqual(result, { stuck: [], english: 'ltr', back: 'rtl' })
    }
  },
  {
    name: 'writes files and undo removes them',
    async run(app, { main }) {
      await ask(app, 'اكتب ملف hello.js بيطبع مرحبا. لا تشغّل أوامر.')
      assert.ok(isFile(main, 'hello.js'), 'file was not written')
      await app.run(`await click('رجّع التعديلات'); await sleep(2000)`)
      assert.ok(!isFile(main, 'hello.js'), 'undo left the file')
    }
  },
  {
    name: 'a refused command does not run, and at most two cards are shown',
    async run(app, { main }) {
      const { cards } = await ask(
        app,
        'شغّل بالطرفية: node -e "require(\'fs\').writeFileSync(\'no.txt\',\'x\')" وإذا انرفض جرّب بطريقة تانية بالطرفية.'
      )
      assert.ok(cards >= 1 && cards <= 2, `approval cards: ${cards}`)
      assert.ok(!isFile(main, 'no.txt'), 'the refused command ran')
    }
  },
  {
    name: 'stop ends a long reply',
    async run(app) {
      const stillRunning = await app.run(`
        await newChat(); await setOrchestrator(null, false)
        await send('اكتب مقال من ٣٠٠٠ كلمة عن دمشق بالمحادثة، بلا ملفات.')
        await sleep(8000); await click('وقّف'); await sleep(4000); return running()`)
      assert.equal(stillRunning, false)
    }
  },
  {
    name: 'a hand-picked orchestrator is the one that answers',
    async run(app, { main }) {
      const { picked } = await ask(app, 'بجملة: قديش ٧ ضرب ٨؟', { model: '^gemini-.*(neon|carbon|helium)' })
      const { models } = await chat(app, main)
      assert.deepEqual(models, [picked])
    }
  },
  {
    name: 'plan mode says so and stays with its own chat',
    async run(app) {
      const labels = await app.run(`
        await newChat(); await setOrchestrator(null, true); const own = triggerText()
        await newChat(); await sleep(500); return { own, next: triggerText() }`)
      assert.match(labels.own, /خطة/)
      assert.doesNotMatch(labels.next, /خطة/)
    }
  },
  {
    name: 'a list takes one direction from all its lines',
    async run(app) {
      await ask(app, 'اعطيني قائمة من سطرين بالضبط: الأول `Hello` ← مرحبا، والثاني `مرحبا` ← hello. بلا أي شي تاني.')
      const list = await app.run(`
        const l = $$('.md-list').at(-1)
        return l ? { dir: l.getAttribute('dir'), own: [...l.children].filter((li) => li.hasAttribute('dir')).length } : null`)
      assert.deepEqual(list, { dir: 'rtl', own: 0 })
    }
  },
  {
    name: 'an attachment is read, search finds it, fork copies the chat',
    async run(app) {
      const result = await app.run(`
        await newChat(); await setOrchestrator(null, false)
        const input = document.querySelector('input[type=file]')
        const data = new DataTransfer()
        data.items.add(new File(['كلمة الفحص: زيتون-٤٢'], 'secret.txt', { type: 'text/plain' }))
        input.files = data.files; input.dispatchEvent(new Event('change', { bubbles: true })); await sleep(1500)
        await send('شو كلمة الفحص بالملف المرفق؟ بجملة.'); await settle()
        const answer = pageText(600)
        const before = (await api('/v1/sessions')).sessions.length
        visible('button').filter((b) => label(b).includes('Fork')).at(-1).click(); await sleep(2000)
        const forked = (await api('/v1/sessions')).sessions.length - before
        const hits = (await api('/v1/sessions/search?q=' + encodeURIComponent('زيتون'))).ids?.length ?? 0
        return { answer, forked, hits }`)
      assert.match(result.answer, /زيتون-٤٢/)
      assert.equal(result.forked, 1)
      assert.ok(result.hits >= 1, 'content search found nothing')
    }
  },
  {
    name: 'a new site in an empty folder offers design directions',
    project: 'empty',
    async run(app) {
      const offered = await app.run(`
        await newChat(); await setOrchestrator(null, false)
        await send('ابنيلي موقع صفحة واحدة لمقهى اسمه قهوة الشام')
        for (let i = 0; i < 60; i++) { await sleep(3000); if (pageText().includes('اختار شكل التصميم')) return true }
        return false`)
      assert.equal(offered, true)
    }
  },
  {
    name: 'documents are made even when Claude orchestrates',
    paid: true,
    async run(app, { main }) {
      await ask(app, 'اعمل تقرير مخزون قصير بصيغة PDF باسم r.pdf وبصيغة Excel باسم r.xlsx')
      assert.ok(isFile(main, 'r.pdf') && isFile(main, 'r.xlsx'), 'documents missing')
      assert.equal(signature(main, 'r.pdf'), '%PDF')
    }
  },
  {
    name: 'speech is generated, then transcribed from the file',
    paid: true,
    async run(app, { main }) {
      await ask(app, 'ولّد ملف صوتي hello.wav بصوت بيقول: أهلاً وسهلاً')
      assert.ok(isFile(main, 'hello.wav'), 'no audio file')
      await ask(app, 'فرّغ الملف hello.wav نصياً')
      const { tools, answer } = await chat(app, main)
      assert.ok(tools.includes('media_analyze'), `tools used: ${tools}`)
      assert.match(answer, /سهل/)
    }
  },
  {
    name: 'a picture asked for as PNG is a PNG',
    paid: true,
    async run(app, { main }) {
      await ask(app, 'ولّد صورة دائرة حمرا على خلفية بيضا واحفظها dot.png')
      assert.equal(signature(main, 'dot.png').slice(1), 'PNG')
    }
  },
  {
    name: 'a plan runs to the end with every command refused',
    full: true,
    async run(app, { main }) {
      const { cards } = await ask(
        app,
        'اعمل core/sum.js (ES module) بدالة جمع، وtests/sum.test.js بـ node:test، وREADME.md قصير. لا تنزّل حزم.',
        { plan: true, max: 600000 }
      )
      assert.ok(cards <= 2, `approval cards: ${cards}`)
      assert.ok(isFile(main, 'core/sum.js') && isFile(main, 'tests/sum.test.js'), 'plan files missing')
    }
  },
  {
    name: 'with Claude off, a paid Gemini model takes over',
    full: true,
    async run(app, { main }) {
      const toggle = (on) =>
        app.run(
          `await click('المزوّدين', document.querySelector('.sidebar')); await sleep(1500)
           const card = $$('.profile-card').find((c) => c.innerText.startsWith('Claude'))
           const box = $$('input[type=checkbox]', card).find((b) => /شغّال/.test(b.parentElement.innerText))
           if (box.checked !== args.on) box.click()
           await sleep(500); await click('احفظ وزامن'); await sleep(2500)
           if (find('سكّر')) await click('سكّر')`,
          { on }
        )
      await toggle(false)
      try {
        await ask(app, 'بجملة: شو عاصمة سوريا؟')
        const { models } = await chat(app, main)
        assert.match(models.at(-1), /^gemini-/)
      } finally {
        await toggle(true)
      }
    }
  }
]
