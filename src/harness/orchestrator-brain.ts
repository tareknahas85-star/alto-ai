import { HarnessError } from './errors'
import type { NotebookStep, NotebookStepKind, ProjectNotebook, StepCheck } from './notebook'
import type { StepGrade } from './orchestrator-picker'

export interface TriageInput {
  userText: string
  hasProject: boolean
  hasAttachments?: boolean
}

export interface TriageResult {
  mode: 'answer_now' | 'one_step' | 'project'
  needsDesign: boolean
  reason: string
}

export interface PlanInput {
  goal: string
  filesPreview: string[]
  designSummary?: string
  lessons?: string[]
}

export interface PlanStepDraft {
  id: string
  title: string
  kind: NotebookStepKind
  grade: StepGrade
  files: string[]
  skill?: string
  checks: StepCheck[]
}

export interface PlanDraft {
  stage: string
  steps: PlanStepDraft[]
}

export interface FailureInput {
  step: NotebookStep
  evidence: string
  attemptsCount: number
}

export interface FailureDecision {
  action: 'retry' | 'escalate' | 'replan' | 'ask_owner'
  reason: string
  nextHint?: string
}

export interface ReviewInput {
  step: NotebookStep
  evidence: string
  diffSummary: string
}

export interface ReviewVerdict {
  passed: boolean
  reason: string
  evidenceRefs: string[]
}

export interface OrchestratorBrain {
  triage(i: TriageInput): Promise<TriageResult>
  plan(i: PlanInput): Promise<PlanDraft>
  decide(i: FailureInput): Promise<FailureDecision>
  review(i: ReviewInput): Promise<ReviewVerdict>
}

export function parseStrictJson<T>(raw: string, validate: (val: unknown) => val is T): T {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    const firstBrace = cleaned.indexOf('{')
    const lastBrace = cleaned.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1))
    } else {
      throw new Error('Response is not valid JSON.')
    }
  }
  if (!validate(parsed)) {
    throw new Error('JSON response did not match required schema.')
  }
  return parsed
}

const DESTRUCTIVE_OR_SECURITY_RE =
  /\b(delete|drop|remove|purge|auth|oauth|secret|password|token|credential|permission|payment|billing|migrate)\b|حذف|كلمة سر|صلاحيات|دفع|مفاتيح/i

const CODE_VERIFIABLE_TYPES = new Set(['command', 'file_exists', 'doc_valid', 'media_valid', 'web_valid'])

const TEST_FILE_RE = /\.(test|spec)\.(js|mjs|cjs)$/i
/** Only plain names are ever put on a command line; the planner's paths are model output. */
const PLAIN_PATH_RE = /^[\p{L}\p{N}_./ -]+$/u

/** Checks that code can run itself, whatever the planner asked for. */
function addCodeChecks(files: string[], checks: StepCheck[]): void {
  for (const file of files) {
    if (/\.(js|mjs|cjs|json)$/i.test(file) && !checks.some((c) => c.type === 'syntax_valid' && c.path === file)) {
      checks.push({ type: 'syntax_valid', path: file })
    }
  }
  const tests = files.filter((f) => TEST_FILE_RE.test(f) && PLAIN_PATH_RE.test(f) && !f.startsWith('-'))
  if (tests.length > 0 && !checks.some((c) => c.type === 'command')) {
    checks.push({ type: 'command', run: `node --test ${tests.map((f) => `"${f}"`).join(' ')}` })
  }
}

/**
 * Code always has the final say on step grades — can ONLY upgrade, never downgrade!
 */
export function enforceStepGrades(draftSteps: PlanStepDraft[], notebook?: ProjectNotebook | null): NotebookStep[] {
  const freeFailuresByKind = new Map<string, number>()
  if (notebook) {
    for (const st of notebook.steps) {
      for (const att of st.attempts) {
        if (att.result === 'fail' && att.cost === 'free') {
          freeFailuresByKind.set(st.kind, (freeFailuresByKind.get(st.kind) ?? 0) + 1)
        }
      }
    }
  }

  return draftSteps.map((raw, idx) => {
    const id = (raw.id || `s${idx + 1}`).trim()
    const files = Array.isArray(raw.files) ? raw.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0) : []
    const checks: StepCheck[] = Array.isArray(raw.checks) ? [...raw.checks] : []
    if (checks.length === 0) {
      if (files.length > 0) {
        checks.push({ type: 'file_exists', path: files[0] })
      } else {
        throw new HarnessError('BAD_REQUEST', `Step "${id}" (${raw.title}) is missing verification checks.`, {
          retryable: false,
          status: 400
        })
      }
    }

    let grade: StepGrade =
      raw.grade === 1 || raw.grade === 2 || raw.grade === 3 || raw.grade === 4 ? raw.grade : 2

    if (files.length > 3 && grade < 3) grade = 3
    if (DESTRUCTIVE_OR_SECURITY_RE.test(raw.title)) grade = 4
    const hasCodeCheck = checks.some((c) => CODE_VERIFIABLE_TYPES.has(c.type))
    if (!hasCodeCheck && grade < 4) grade = (grade + 1) as StepGrade
    if ((freeFailuresByKind.get(raw.kind) ?? 0) >= 2 && grade < 3) grade = 3
    // Added after grading, so they never change who does the work.
    addCodeChecks(files, checks)

    return {
      id,
      title: raw.title.trim(),
      kind: raw.kind,
      grade,
      status: 'todo',
      files,
      ...(raw.skill ? { skill: raw.skill } : {}),
      checks,
      attempts: []
    }
  })
}

const VALID_KINDS = new Set(['code', 'ui', 'doc', 'image', 'audio', 'video', 'research', 'text'])

function isTriageResult(v: unknown): v is TriageResult {
  if (!v || typeof v !== 'object') return false
  const r = v as Record<string, unknown>
  return (
    (r.mode === 'answer_now' || r.mode === 'one_step' || r.mode === 'project') &&
    typeof r.needsDesign === 'boolean' &&
    typeof r.reason === 'string'
  )
}

function isPlanDraft(v: unknown): v is PlanDraft {
  if (!v || typeof v !== 'object') return false
  const r = v as Record<string, unknown>
  if (typeof r.stage !== 'string' || !Array.isArray(r.steps) || r.steps.length === 0) return false
  return r.steps.every((s) => {
    if (!s || typeof s !== 'object') return false
    const st = s as Record<string, unknown>
    return (
      typeof st.id === 'string' &&
      typeof st.title === 'string' &&
      typeof st.kind === 'string' &&
      VALID_KINDS.has(st.kind) &&
      (st.grade === 1 || st.grade === 2 || st.grade === 3 || st.grade === 4) &&
      Array.isArray(st.files) &&
      Array.isArray(st.checks) &&
      st.checks.length > 0
    )
  })
}

function isFailureDecision(v: unknown): v is FailureDecision {
  if (!v || typeof v !== 'object') return false
  const r = v as Record<string, unknown>
  return (
    (r.action === 'retry' || r.action === 'escalate' || r.action === 'replan' || r.action === 'ask_owner') &&
    typeof r.reason === 'string'
  )
}

function isReviewVerdict(v: unknown): v is ReviewVerdict {
  if (!v || typeof v !== 'object') return false
  const r = v as Record<string, unknown>
  return typeof r.passed === 'boolean' && typeof r.reason === 'string' && Array.isArray(r.evidenceRefs)
}

export class LlmOrchestratorBrain implements OrchestratorBrain {
  private readonly completeJson: (systemPrompt: string, userPrompt: string) => Promise<string>

  constructor(completeJson: (systemPrompt: string, userPrompt: string) => Promise<string>) {
    this.completeJson = completeJson
  }

  private async ask<T>(systemPrompt: string, userPrompt: string, validate: (v: unknown) => v is T): Promise<T> {
    let lastErr: unknown
    for (let attempt = 0; attempt < 2; attempt++) {
      const prompt =
        attempt === 0
          ? userPrompt
          : `${userPrompt}\n\n[FORMAT ERROR] Your previous reply did not match the strict JSON schema (${String(lastErr)}). Reply with ONLY valid JSON.`
      const raw = await this.completeJson(systemPrompt, prompt)
      try {
        return parseStrictJson(raw, validate)
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err)
      }
    }
    throw new HarnessError('BAD_REQUEST', `Orchestrator returned invalid JSON twice: ${String(lastErr)}`, {
      retryable: false,
      status: 502
    })
  }

  triage(i: TriageInput): Promise<TriageResult> {
    return this.ask(
      'Return STRICT JSON ONLY: {"mode":"answer_now"|"one_step"|"project","needsDesign":boolean,"reason":"short string"}.',
      `hasProject=${i.hasProject} hasAttachments=${Boolean(i.hasAttachments)}\nUser request:\n${i.userText}`,
      isTriageResult
    )
  }

  plan(i: PlanInput): Promise<PlanDraft> {
    return this.ask(
      'Return STRICT JSON ONLY: {"stage":"build","steps":[{"id":"s1","title":"...","kind":"code|ui|doc|image|audio|video|research|text","grade":1|2|3|4,"files":["..."],"skill":"optional","checks":[{"type":"command|file_exists|doc_valid|media_valid|web_valid|review","run":"...","path":"..."}]}]}. Every step MUST have at least one check. A check that a file exists proves nothing: for every code step either include a test file in "files" or add a {"type":"command"} check that exercises the code and exits non-zero on failure.',
      `Goal: ${i.goal}\nFiles:\n${i.filesPreview.join('\n')}${i.designSummary ? `\nDesign:\n${i.designSummary}` : ''}${i.lessons?.length ? `\nLessons:\n${i.lessons.join('\n')}` : ''}`,
      isPlanDraft
    )
  }

  decide(i: FailureInput): Promise<FailureDecision> {
    return this.ask(
      'Return STRICT JSON ONLY: {"action":"retry"|"escalate"|"replan"|"ask_owner","reason":"short string","nextHint":"optional"}.',
      `Step ${i.step.id} (${i.step.title}, grade=${i.step.grade}) failed after ${i.attemptsCount} attempts.\nEvidence:\n${i.evidence.slice(0, 4000)}`,
      isFailureDecision
    )
  }

  review(i: ReviewInput): Promise<ReviewVerdict> {
    return this.ask(
      'You are an independent cross-vendor reviewer. Judge ONLY from code-collected evidence, never from prose claims. Return STRICT JSON ONLY: {"passed":boolean,"reason":"short string","evidenceRefs":["..."]}.',
      `Step ${i.step.id}: ${i.step.title}\nDiff summary:\n${i.diffSummary.slice(0, 3000)}\nVerifier evidence:\n${i.evidence.slice(0, 4000)}`,
      isReviewVerdict
    )
  }
}
