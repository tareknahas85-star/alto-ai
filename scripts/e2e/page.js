// Injected before every step; runs inside the app window.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const $$ = (s, root = document) => [...root.querySelectorAll(s)]
const label = (e) => (e.innerText || e.title || e.getAttribute('aria-label') || e.placeholder || '').trim().replace(/\n+/g, ' ')
const visible = (s, root) => $$(s, root).filter((e) => e.getClientRects().length)
const find = (text, root) =>
  visible('button,[role=button]', root).find((e) => label(e) === text) ||
  visible('button,[role=button]', root).find((e) => label(e).includes(text))
const click = async (text, root) => {
  const b = find(text, root)
  if (!b) throw new Error('no button: ' + text)
  // approval cards are the owner's decision, never the test's
  if (/^[✔\s]*(اسمح|Allow)/.test(label(b))) throw new Error('the test never approves anything')
  b.click()
  await sleep(600)
}
const setValue = (el, v) => {
  const proto = { TEXTAREA: HTMLTextAreaElement, SELECT: HTMLSelectElement, INPUT: HTMLInputElement }[el.tagName]
  Object.getOwnPropertyDescriptor(proto.prototype, 'value').set.call(el, v)
  el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
}
const api = async (route, method = 'GET', data) => {
  const info = await window.altoClean.getRuntimeInfo()
  const res = await fetch(info.url + route, {
    method,
    headers: { authorization: 'Bearer ' + info.token, 'content-type': 'application/json' },
    body: data ? JSON.stringify(data) : undefined
  })
  return res.json()
}
const pageText = (n = 2000) => document.body.innerText.replace(/\n+/g, ' | ').slice(-n)
const running = () => Boolean(visible('button').find((b) => label(b).startsWith('وقّف')))

const newChat = () => click('محادثة جديدة')
const send = async (text) => {
  setValue(document.querySelector('textarea'), text)
  await sleep(300)
  await click('ابعت')
}
/** Waits for the reply, refusing every approval card on the way. Returns how many were shown. */
const settle = async (max = 240000) => {
  const start = Date.now()
  let cards = 0
  await sleep(2500)
  while (Date.now() - start < max) {
    const refuse = find('رفض')
    if (refuse) {
      cards += 1
      await click('رفض')
    } else if (!running()) {
      return { cards }
    }
    await sleep(1500)
  }
  throw new Error('no reply within ' + max / 1000 + 's')
}

const triggerText = () => label(document.querySelector('.model-picker-trigger'))
/** Sets the orchestrator (null = automatic) and the plan switch. Returns the picked model id. */
const setOrchestrator = async (modelPattern, plan) => {
  const open = async () => {
    if (!document.querySelector('.model-picker-menu')) document.querySelector('.model-picker-trigger').click()
    await sleep(600)
    if (!document.querySelector('.model-picker-submenu')) {
      visible('button', document.querySelector('.model-picker-menu')).find((b) => /Orchestrator/.test(label(b))).click()
    }
    await sleep(600)
    return document.querySelector('.model-picker-submenu')
  }
  const rows = visible('button', await open())
  const row = modelPattern ? rows.find((b) => new RegExp(modelPattern).test(b.title)) : rows[0]
  if (!row) throw new Error('no model matches ' + modelPattern)
  const picked = row.title || null
  row.click()
  await sleep(600)
  await open()
  const box = [...document.querySelectorAll('.model-picker-menu input[type=checkbox]')].at(-1)
  if (box.checked !== plan) box.click()
  await sleep(600)
  if (document.querySelector('.model-picker-menu')) document.querySelector('.model-picker-trigger').click()
  await sleep(400)
  return picked
}

/** The newest chat of a project folder, with what answered it and which tools ran. */
const lastChat = async (cwd) => {
  const sessions = (await api('/v1/sessions')).sessions.filter((s) => s.cwd === cwd)
  const events = (await api(`/v1/sessions/${sessions[0].id}/events`)).events
  return {
    models: events.filter((e) => e.type === 'turn/completed').map((e) => e.model),
    tools: events.filter((e) => e.type === 'tool/result').map((e) => e.name),
    answer: events.filter((e) => e.type === 'assistant/message').map((e) => e.text || '').join(' ')
  }
}
