import fs from 'node:fs'
import path from 'node:path'
import { quarantineCorruptFile, writeAtomicText, writeJsonAtomic } from './atomic-write'
import type { StepGrade } from './orchestrator-picker'
import { ensureProjectAltoDir } from './projects'

export type NotebookStepStatus = 'todo' | 'running' | 'interrupted' | 'failed' | 'verified' | 'done_unverified' | 'blocked'
export type NotebookStepKind = 'code' | 'ui' | 'doc' | 'image' | 'audio' | 'video' | 'research' | 'text'

export interface StepCheck {
  type: 'command' | 'file_exists' | 'syntax_valid' | 'doc_valid' | 'media_valid' | 'web_valid' | 'review'
  run?: string
  path?: string
  expect?: string
}

export interface StepAttempt {
  model: string
  account: string
  result: 'pass' | 'fail' | 'interrupted'
  why?: string
  evidence?: string
  at: string
  cost?: 'free' | 'account' | 'paid_key'
}

export interface NotebookStep {
  id: string
  title: string
  kind: NotebookStepKind
  grade: StepGrade
  status: NotebookStepStatus
  files: string[]
  skill?: string
  checks: StepCheck[]
  attempts: StepAttempt[]
}

export interface ProjectNotebook {
  version: 1
  project: { name: string; goal: string; confidential: boolean }
  decisions: Array<{ at: string; text: string; by: 'owner' | 'orchestrator' | 'system' }>
  stage: string
  orchestrator: { model: string; since: string; freeApproved: boolean }
  steps: NotebookStep[]
  stoppedAt?: { step: string; reason: string; doneSoFar: string; next: string }
  lessons: string[]
}

function renderNotebookMarkdown(nb: ProjectNotebook): string {
  const lines: string[] = [
    `# ${nb.project.name}`,
    '',
    `- **Goal:** ${nb.project.goal || '(none)'}`,
    `- **Stage:** \`${nb.stage}\``,
    `- **Confidential:** ${nb.project.confidential ? 'YES (paid-only)' : 'NO'}`,
    `- **Orchestrator:** \`${nb.orchestrator.model || 'unassigned'}\` (freeApproved: ${nb.orchestrator.freeApproved ? 'yes' : 'no'})`,
    ''
  ]

  if (nb.decisions.length > 0) {
    lines.push('## Decisions', '')
    for (const d of nb.decisions) {
      lines.push(`- [${d.by}] ${d.text} _(${d.at})_`)
    }
    lines.push('')
  }

  lines.push('## Steps', '')
  if (nb.steps.length === 0) {
    lines.push('_No steps planned yet._', '')
  } else {
    for (const st of nb.steps) {
      const badge =
        st.status === 'verified'
          ? '✅'
          : st.status === 'done_unverified'
            ? '⚪'
            : st.status === 'running'
            ? '⏳'
            : st.status === 'failed'
              ? '❌'
              : st.status === 'interrupted'
                ? '⚠️'
                : st.status === 'blocked'
                  ? '🛑'
                  : '⬜'
      lines.push(`- ${badge} **${st.id}** — ${st.title} _(kind: ${st.kind}, grade: ${st.grade}, status: ${st.status}, attempts: ${st.attempts.length})_`)
    }
    lines.push('')
  }

  if (nb.stoppedAt) {
    lines.push(
      '## Stopped At',
      '',
      `- **Step:** \`${nb.stoppedAt.step}\``,
      `- **Reason:** ${nb.stoppedAt.reason}`,
      `- **Done so far:** ${nb.stoppedAt.doneSoFar}`,
      `- **Next:** ${nb.stoppedAt.next}`,
      ''
    )
  }

  if (nb.lessons.length > 0) {
    lines.push('## Lessons', '')
    for (const l of nb.lessons) lines.push(`- ${l}`)
    lines.push('')
  }

  return lines.join('\n')
}

export class NotebookManager {
  jsonPath(cwd: string): string {
    return path.join(path.resolve(cwd), '.alto', 'notebook.json')
  }

  mdPath(cwd: string): string {
    return path.join(path.resolve(cwd), '.alto', 'NOTEBOOK.md')
  }

  evidenceDir(cwd: string): string {
    const dir = path.join(ensureProjectAltoDir(cwd), 'evidence')
    fs.mkdirSync(dir, { recursive: true })
    return dir
  }

  load(cwd: string): ProjectNotebook | null {
    const fp = this.jsonPath(cwd)
    if (!fs.existsSync(fp)) return null
    try {
      const raw = JSON.parse(fs.readFileSync(fp, 'utf8')) as ProjectNotebook
      if (!raw || typeof raw !== 'object' || raw.version !== 1 || !Array.isArray(raw.steps)) {
        return null
      }
      return raw
    } catch {
      quarantineCorruptFile(fp)
      return null
    }
  }

  save(cwd: string, nb: ProjectNotebook): ProjectNotebook {
    ensureProjectAltoDir(cwd)
    writeJsonAtomic(this.jsonPath(cwd), nb)
    writeAtomicText(this.mdPath(cwd), renderNotebookMarkdown(nb))
    return nb
  }

  initOrLoad(cwd: string, goal: string, name?: string): ProjectNotebook {
    const existing = this.load(cwd)
    if (existing) return existing
    const nb: ProjectNotebook = {
      version: 1,
      project: {
        name: name?.trim() || path.basename(path.resolve(cwd)) || 'project',
        goal: goal.trim(),
        confidential: false
      },
      decisions: [],
      stage: 'triage',
      orchestrator: { model: '', since: new Date().toISOString(), freeApproved: false },
      steps: [],
      lessons: []
    }
    return this.save(cwd, nb)
  }

  addDecision(cwd: string, text: string, by: 'owner' | 'orchestrator' | 'system'): ProjectNotebook {
    const nb = this.initOrLoad(cwd, text)
    nb.decisions.push({ at: new Date().toISOString(), text: text.trim().slice(0, 600), by })
    return this.save(cwd, nb)
  }

  setConfidential(cwd: string, confidential: boolean): ProjectNotebook {
    const nb = this.initOrLoad(cwd, '')
    nb.project.confidential = Boolean(confidential)
    nb.decisions.push({
      at: new Date().toISOString(),
      text: confidential ? 'Confidential mode enabled (paid-only models).' : 'Confidential mode disabled.',
      by: 'owner'
    })
    return this.save(cwd, nb)
  }

  setSteps(cwd: string, steps: NotebookStep[], stage: string = 'build'): ProjectNotebook {
    const nb = this.initOrLoad(cwd, '')
    nb.steps = steps
    nb.stage = stage
    return this.save(cwd, nb)
  }

  updateStep(cwd: string, stepId: string, patch: Partial<NotebookStep>): ProjectNotebook | null {
    const nb = this.load(cwd)
    if (!nb) return null
    const step = nb.steps.find((s) => s.id === stepId)
    if (!step) return null
    Object.assign(step, patch)
    return this.save(cwd, nb)
  }

  recordAttempt(cwd: string, stepId: string, attempt: StepAttempt): ProjectNotebook | null {
    const nb = this.load(cwd)
    if (!nb) return null
    const step = nb.steps.find((s) => s.id === stepId)
    if (!step) return null
    step.attempts.push(attempt)
    return this.save(cwd, nb)
  }

  writeEvidence(cwd: string, stepId: string, attemptNum: number, content: string): string {
    const dir = this.evidenceDir(cwd)
    const safeId = stepId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const fileName = `${safeId}-${attemptNum}.txt`
    const full = path.join(dir, fileName)
    writeAtomicText(full, content.slice(0, 32_000))
    return `.alto/evidence/${fileName}`
  }

  buildExecutorBrief(nb: ProjectNotebook, stepId: string): string {
    const step = nb.steps.find((s) => s.id === stepId)
    if (!step) return ''
    const parts = [
      `[PROJECT] ${nb.project.name} — ${nb.project.goal}`,
      `[STEP ${step.id}] ${step.title} (kind=${step.kind}, grade=${step.grade})`,
      'Do ONLY this step. The other steps run separately; do not start them.',
      step.files.length > 0 ? `[TARGET FILES] ${step.files.join(', ')}` : '',
      step.checks.length > 0
        ? `[VERIFICATION CHECKS]\n${step.checks.map((c) => `- ${c.type}${c.run ? `: ${c.run}` : ''}${c.path ? `: ${c.path}` : ''}`).join('\n')}`
        : '',
      nb.decisions.length > 0
        ? `[RECENT DECISIONS]\n${nb.decisions.slice(-5).map((d) => `- ${d.text}`).join('\n')}`
        : '',
      step.attempts.length > 0
        ? `[PREVIOUS ATTEMPTS]\n${step.attempts.slice(-3).map((a) => `- ${a.model}: ${a.result}${a.why ? ` (${a.why})` : ''}`).join('\n')}`
        : ''
    ]
    return parts.filter(Boolean).join('\n\n')
  }
}
