import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { writeAtomicText } from './atomic-write'
import { parseDesignIdeas, renderIdeaHtml } from './design-ideas'
import type { NotebookManager } from './notebook'
import { ensureProjectAltoDir } from './projects'

export interface DesignOption {
  index: 1 | 2 | 3
  name: string
  tagline: string
  htmlPath: string
  screenshotPath?: string
  screenshotDataUrl?: string
  palette: string[]
  layoutNotes: string
}

const SKIP_DESIGN_RE = /بلّش دغري|بلش دغري|بدون خيارات|بدون ديزاين|skip design|no options|go straight/i
const UI_GOAL_RE = /موقع|صفحة|واجهة|تطبيق|متجر|محل|داشبورد|لاندينغ|\b(?:website|landing|page|ui|dashboard|store|shop|app)\b/i

const NEW_BUILD_RE =
  /من الصفر|مشروع جديد|موقع جديد|تطبيق جديد|(?:ابني|ابنيلي|اعمل|اعملي|اعمللي|صمم|صمّم|صمملي|ساويلي|سويلي)[^\n]{0,20}(?:موقع|صفحة|متجر|تطبيق|داشبورد|لاندينغ)|from scratch|\bnew (?:website|site|app|landing|project)\b|\b(?:build|create|make|design)\s+(?:me\s+)?(?:a|an)\s[^\n]{0,30}\b(?:website|landing page|web ?app|dashboard|online store)\b/i

function hasPages(cwd: string): boolean {
  try {
    return fs.readdirSync(cwd).some((f) => /\.(html?|tsx|jsx|vue|svelte|php)$/i.test(f) || f === 'package.json' || f === 'src')
  } catch {
    return false
  }
}

export function shouldOfferDesignOptions(
  userText: string,
  triage: { mode: string; needsDesign?: boolean; cwd?: string }
): boolean {
  if (SKIP_DESIGN_RE.test(userText)) return false
  if (triage.needsDesign === true) return true
  // Outside plan mode: only a clear "build me a new one", in a folder with no pages yet.
  if (triage.cwd && NEW_BUILD_RE.test(userText) && UI_GOAL_RE.test(userText) && !hasPages(triage.cwd)) return true
  if (triage.mode === 'project' && UI_GOAL_RE.test(userText)) return true
  return false
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function findHeadlessBrowser(): string | null {
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  for (const fp of candidates) {
    try {
      if (fs.existsSync(fp)) return fp
    } catch {
      /* ignore */
    }
  }
  return null
}

function captureScreenshot(browserExe: string, htmlPath: string, pngPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const url = pathToFileURL(htmlPath).href
    execFile(
      browserExe,
      ['--headless=new', '--disable-gpu', '--no-sandbox', '--window-size=1280,800', `--screenshot=${pngPath}`, url],
      { timeout: 15_000, windowsHide: true },
      (err) => {
        resolve(!err && fs.existsSync(pngPath) && fs.statSync(pngPath).size > 0)
      }
    )
  })
}

function withBrand(palette: string[], brand: string[] | undefined, slots: number[]): string[] {
  return palette.map((c, i) => brand?.[slots.indexOf(i)] ?? c)
}

function buildOptionHtml(opts: {
  index: 1 | 2 | 3
  goal: string
  brand?: string[]
  personalTaNaLab: boolean
}): { name: string; tagline: string; palette: string[]; layoutNotes: string; html: string } {
  const safeGoal = escapeHtml(opts.goal.trim() || 'مشروع جديد')
  const tana = opts.personalTaNaLab

  if (opts.index === 1) {
    // TaNa Lab exact palette: navy #0B192C, orange #F15A24, gold #F4A261, teal #00B4D8, border #1E355A
    const palette = withBrand(tana ? ['#0B192C', '#1E355A', '#F15A24', '#00B4D8'] : ['#0F172A', '#1E293B', '#F97316', '#38BDF8'], opts.brand, [2, 3])
    return {
      name: 'Bold Split Hero',
      tagline: 'توزيع مقسوم جريء مع زر واضح وتركيز بصري عالي',
      palette,
      layoutNotes: 'Split 2-column hero, strong contrast CTA, 3 crisp highlight cards below the fold.',
      html: `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"/><title>${safeGoal} — 1</title>
<style>
body{margin:0;font-family:'Segoe UI',Tahoma,sans-serif;background:${palette[0]};color:#f8fafc}
.wrap{max-width:1120px;margin:0 auto;padding:48px 28px}
.hero{display:grid;grid-template-columns:1.2fr 1fr;gap:32px;align-items:center;background:${palette[1]};padding:42px;border-radius:20px}
h1{font-size:38px;margin:0 0 14px;line-height:1.25}
.cta{display:inline-block;background:${palette[2]};color:#fff;padding:13px 26px;border-radius:10px;font-weight:700;text-decoration:none;margin-top:14px}
.art{height:240px;border-radius:16px;background:linear-gradient(135deg,${palette[3]},${palette[2]});opacity:.9}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:18px;margin-top:26px}
.card{background:rgba(255,255,255,.06);padding:22px;border-radius:14px;border:1px solid rgba(255,255,255,.1)}
</style></head><body><div class="wrap"><section class="hero"><div><h1>${safeGoal}</h1><p>تصميم جريء وسريع يضع العرض الرئيسي والزر قدام عين الزائر فوراً.</p><span class="cta">ابدأ هلأ</span></div><div class="art"></div></section><div class="grid"><div class="card"><h3>سرعة وأداء</h3><p>واجهة خفيفة واضحة على الموبايل والكمبيوتر.</p></div><div class="card"><h3>هوية قوية</h3><p>ألوان متناسقة وتباين مريح للعين.</p></div><div class="card"><h3>تحويل مباشر</h3><p>أزرار تواصل وطلب واضحة بدون تعقيد.</p></div></div></div></body></html>`
    }
  }

  if (opts.index === 2) {
    const palette = withBrand(tana ? ['#F8FAFC', '#0B192C', '#F15A24', '#00B4D8'] : ['#F8FAFC', '#111827', '#2563EB', '#0D9488'], opts.brand, [2, 3])
    return {
      name: 'Clean Light Bento',
      tagline: 'شبكة Bento فاتحة ونظيفة بتفاصيل مرتّبة وعصرية',
      palette,
      layoutNotes: 'Bright minimalist surface, asymmetric Bento grid showcasing key features and pricing.',
      html: `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"/><title>${safeGoal} — 2</title>
<style>
body{margin:0;font-family:'Segoe UI',Tahoma,sans-serif;background:${palette[0]};color:${palette[1]}}
.wrap{max-width:1120px;margin:0 auto;padding:48px 28px}
.top{display:flex;justify-content:space-between;align-items:center;margin-bottom:28px}
.pill{background:${palette[2]};color:#fff;padding:10px 20px;border-radius:999px;font-weight:700}
.bento{display:grid;grid-template-columns:2fr 1fr;gap:18px}
.box{background:#fff;border:1px solid #e2e8f0;border-radius:20px;padding:30px;box-shadow:0 8px 24px rgba(15,23,42,.05)}
.accent{background:${palette[3]};color:#fff}
h1{font-size:34px;margin:0 0 10px}
</style></head><body><div class="wrap"><div class="top"><strong>ALTO PREVIEW</strong><span class="pill">تواصل مباشر</span></div><div class="bento"><div class="box"><h1>${safeGoal}</h1><p>ترتيب Bento فاتح يجمع الصورة، الميزات، والأسعار بلمحة وحدة نظيفة.</p></div><div class="box accent"><h3>الأكثر طلباً</h3><p>بطاقة بارزة للعرض الأساسي أو الرقم المباشر.</p></div><div class="box"><h3>تفاصيل مرتّبة</h3><p>مساحات بيضاء مريحة وقراءة سهلة بالعربي.</p></div><div class="box"><h3>جاهز للنشر</h3><p>متوافق مع كل الشاشات والسرعات.</p></div></div></div></body></html>`
    }
  }

  const palette = withBrand(tana ? ['#0B192C', '#00B4D8', '#F4A261', '#1E355A'] : ['#18181B', '#7C3AED', '#EC4899', '#27272A'], opts.brand, [1, 2])
  return {
    name: 'Editorial Showcase',
    tagline: 'عرض تحريري فاخر بعناوين كبيرة وأقسام متتابعة',
    palette,
    layoutNotes: 'Centered editorial headline, full-width color banner, clean two-column feature rows.',
    html: `<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"/><title>${safeGoal} — 3</title>
<style>
body{margin:0;font-family:'Segoe UI',Tahoma,sans-serif;background:${palette[0]};color:#fff;text-align:center}
.wrap{max-width:980px;margin:0 auto;padding:64px 28px}
.eyebrow{color:${palette[2]};font-weight:700;letter-spacing:1px;font-size:13px}
h1{font-size:44px;margin:14px 0 18px}
.banner{margin:34px 0;padding:42px;border-radius:24px;background:linear-gradient(120deg,${palette[3]},${palette[1]})}
.cta{display:inline-block;margin-top:16px;background:${palette[2]};color:#fff;padding:12px 28px;border-radius:12px;font-weight:700}
</style></head><body><div class="wrap"><div class="eyebrow">عرض مميّز</div><h1>${safeGoal}</h1><p>طابع تحريري فخم يبرز القصة والمنتج بخطوط كبيرة وألوان متوازنة.</p><div class="banner"><h2>كل التفاصيل بمكان واحد</h2><span class="cta">اكتشف المزيد</span></div></div></body></html>`
  }
}

/** A heading for the mock-ups: the quoted name if there is one, else the first short line. */
function designTitle(goal: string): string {
  const quoted = goal.match(/«([^»\n]{2,60})»/)?.[1]
  const line = (quoted ?? goal.split(/[\n.!؟?]/)[0] ?? '').trim()
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line
}

export async function generateDesignOptions(opts: {
  cwd: string
  goal: string
  personalTaNaLab?: boolean
  skipScreenshot?: boolean
  /** Asks the model for three directions; anything unusable falls back to the built-in ones. */
  ideate?: () => Promise<string>
}): Promise<DesignOption[]> {
  const ideas = opts.ideate ? parseDesignIdeas(await opts.ideate().catch(() => '')) : null
  const designDir = path.join(ensureProjectAltoDir(opts.cwd), 'design')
  fs.mkdirSync(designDir, { recursive: true })
  const browser = opts.skipScreenshot ? null : findHeadlessBrowser()
  const options = await Promise.all(
    ([1, 2, 3] as const).map(async (index): Promise<DesignOption> => {
      const idea = ideas?.[index - 1]
      const built = idea
        ? {
            name: idea.name,
            tagline: idea.tagline,
            palette: [...idea.palette] as string[],
            layoutNotes: `${idea.tagline} — sections: ${idea.sections.map((s) => s.title).join(', ')}`,
            html: renderIdeaHtml(index, idea)
          }
        : buildOptionHtml({
            index,
            goal: designTitle(opts.goal),
            brand: [...new Set((opts.goal.match(/#[0-9a-f]{6}\b/gi) ?? []).map((c) => c.toUpperCase()))],
            personalTaNaLab: opts.personalTaNaLab !== false
          })
      const htmlPath = path.join(designDir, `option-${index}.html`)
      writeAtomicText(htmlPath, built.html)
      let screenshotPath: string | undefined
      let screenshotDataUrl: string | undefined
      if (browser) {
        const pngPath = path.join(designDir, `option-${index}.png`)
        const ok = await captureScreenshot(browser, htmlPath, pngPath)
        if (ok) {
          screenshotPath = pngPath
          try {
            const stat = fs.statSync(pngPath)
            if (stat.size > 0 && stat.size <= 500_000) {
              screenshotDataUrl = `data:image/png;base64,${fs.readFileSync(pngPath).toString('base64')}`
            }
          } catch {
            /* ignore thumbnail read failure */
          }
        }
      }
      return {
        index,
        name: built.name,
        tagline: built.tagline,
        htmlPath,
        ...(screenshotPath ? { screenshotPath } : {}),
        ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
        palette: built.palette,
        layoutNotes: built.layoutNotes
      }
    })
  )

  return options.sort((a, b) => a.index - b.index)
}

export function commitDesignChoice(opts: {
  cwd: string
  optionIndex: 1 | 2 | 3
  destination: 'local' | 'github'
  options: DesignOption[]
  notebookManager: NotebookManager
}): { designMdPath: string; chosen: DesignOption } {
  const chosen = opts.options.find((o) => o.index === opts.optionIndex) ?? opts.options[0]
  if (!chosen) throw new Error('Design option not found.')

  const designDir = path.join(ensureProjectAltoDir(opts.cwd), 'design')
  const designMdPath = path.join(designDir, 'DESIGN.md')
  const md = [
    `# DESIGN.md — ${chosen.name}`,
    '',
    `- **Selected option:** #${chosen.index} (${chosen.name})`,
    `- **Tagline:** ${chosen.tagline}`,
    `- **Destination:** ${opts.destination}`,
    `- **Palette:** ${chosen.palette.map((c) => `\`${c}\``).join(', ')}`,
    `- **Typography:** \`Segoe UI\`, \`Tahoma\`, system sans-serif (RTL for Arabic, LTR for English)`,
    `- **Layout notes:** ${chosen.layoutNotes}`,
    `- **Reference HTML:** \`${path.relative(opts.cwd, chosen.htmlPath).replace(/\\/g, '/')}\``,
    ''
  ].join('\n')
  writeAtomicText(designMdPath, md)

  const nb = opts.notebookManager.initOrLoad(opts.cwd, '')
  nb.decisions.push({
    at: new Date().toISOString(),
    text: `Design option #${chosen.index} (${chosen.name}) selected — destination: ${opts.destination}.`,
    by: 'owner'
  })
  nb.stage = 'plan'
  opts.notebookManager.save(opts.cwd, nb)

  return { designMdPath, chosen }
}
