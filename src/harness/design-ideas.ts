/** Design directions written by the model for this request, drawn with Alto's own safe layouts. */

export interface DesignIdea {
  name: string
  tagline: string
  /** background, primary, secondary, text-on-primary */
  palette: [string, string, string, string]
  headline: string
  subheading: string
  cta: string
  sections: Array<{ title: string; text: string }>
}

export const IDEA_PROMPT =
  'You are a product designer. Propose 3 clearly different design directions for the request. ' +
  'Use brand colours and names from the request or the attached files when there are any. ' +
  'Write the copy in the language of the request. Return STRICT JSON ONLY: ' +
  '{"options":[{"name":"short","tagline":"one line","palette":["#background","#primary","#secondary","#onPrimary"],' +
  '"headline":"","subheading":"","cta":"","sections":[{"title":"","text":""}]}]} with exactly 3 options and 3-4 sections each.'

const HEX = /^#[0-9a-f]{6}$/i
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')

export function parseDesignIdeas(raw: string): DesignIdea[] | null {
  try {
    const data = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)) as { options?: unknown }
    if (!Array.isArray(data.options) || data.options.length < 3) return null
    const ideas = data.options.slice(0, 3).map((o): DesignIdea | null => {
      const r = o as Record<string, unknown>
      const palette = Array.isArray(r.palette) ? r.palette.slice(0, 4).map((c) => str(c, 7)) : []
      const sections = (Array.isArray(r.sections) ? r.sections : [])
        .slice(0, 4)
        .map((s) => ({ title: str((s as Record<string, unknown>)?.title, 60), text: str((s as Record<string, unknown>)?.text, 220) }))
        .filter((s) => s.title)
      // Colours go into CSS unescaped, so only plain hex is accepted.
      if (palette.length !== 4 || !palette.every((c) => HEX.test(c))) return null
      const idea = {
        name: str(r.name, 40),
        tagline: str(r.tagline, 120),
        palette: palette as DesignIdea['palette'],
        headline: str(r.headline, 90),
        subheading: str(r.subheading, 180),
        cta: str(r.cta, 30),
        sections
      }
      return idea.name && idea.headline && sections.length > 0 ? idea : null
    })
    return ideas.every(Boolean) ? (ideas as DesignIdea[]) : null
  } catch {
    return null
  }
}

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const LAYOUTS = {
  split:
    '.hero{display:grid;grid-template-columns:1.2fr 1fr;gap:32px;align-items:center}.art{height:240px;border-radius:18px;background:linear-gradient(135deg,var(--a),var(--b))}.cards{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin-top:28px}',
  bento:
    '.hero{display:block}.art{display:none}.cards{display:grid;grid-template-columns:2fr 1fr;gap:16px;margin-top:28px}.card:first-child{background:var(--a);color:var(--on)}',
  editorial:
    '.hero{text-align:center}.art{height:120px;margin:28px 0;border-radius:999px;background:linear-gradient(90deg,var(--b),var(--a))}.cards{display:block;margin-top:12px}.card{border:0;border-top:2px solid var(--b);border-radius:0;margin-top:18px}'
} as const

export function renderIdeaHtml(index: 1 | 2 | 3, idea: DesignIdea): string {
  const layout = (['split', 'bento', 'editorial'] as const)[index - 1]
  const [bg, a, b, on] = idea.palette
  const dark = parseInt(bg.slice(1, 3), 16) + parseInt(bg.slice(3, 5), 16) + parseInt(bg.slice(5, 7), 16) < 384
  const cards = idea.sections
    .map((s) => `<div class="card"><h3>${esc(s.title)}</h3><p>${esc(s.text)}</p></div>`)
    .join('')
  return `<!doctype html>
<html lang="ar" dir="rtl" data-layout="${layout}"><head><meta charset="utf-8"/><title>${esc(idea.name)}</title>
<style>
:root{--a:${a};--b:${b};--on:${on}}
body{margin:0;font-family:'Segoe UI',Tahoma,sans-serif;background:${bg};color:${dark ? '#f8fafc' : '#111827'}}
.wrap{max-width:1100px;margin:0 auto;padding:44px 28px}
h1{font-size:42px;margin:0 0 12px;line-height:1.25}
.cta{display:inline-block;margin-top:14px;background:var(--a);color:var(--on);padding:12px 26px;border-radius:12px;font-weight:700}
.card{padding:22px;border-radius:16px;border:1px solid ${dark ? 'rgba(255,255,255,.14)' : 'rgba(0,0,0,.1)'}}
.card h3{margin:0 0 6px}
${LAYOUTS[layout]}
</style></head><body><div class="wrap"><section class="hero"><div><h1>${esc(idea.headline)}</h1><p>${esc(idea.subheading)}</p><span class="cta">${esc(idea.cta)}</span></div><div class="art"></div></section><section class="cards">${cards}</section></div></body></html>`
}
