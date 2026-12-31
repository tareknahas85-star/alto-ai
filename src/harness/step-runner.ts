import { randomUUID } from 'node:crypto'
import type { CheckpointManager } from './checkpoints'
import { HarnessError } from './errors'
import type { ModelCard } from './model-registry'
import type { NotebookManager, NotebookStep } from './notebook'
import type { OrchestratorBrain } from './orchestrator-brain'
import { pickCrossVendorReviewer, pickStepExecutor, type StepGrade } from './orchestrator-picker'
import type { QuotaLedger, QuotaLimitKind } from './quota-ledger'
import type { SkillStore } from './skills'
import { verifyStep, type VerifyStepResult } from './verifier'

export interface AttemptOutcome {
  ok: boolean
  summary?: string
  diffSummary?: string
  quotaExhausted?: boolean
  limitKind?: QuotaLimitKind
  /** The model could not work at all (its account, network or service), so the step itself was not tried. */
  modelUnavailable?: boolean
  resetsAt?: number
  stoppedAt?: string
  error?: string
  aborted?: boolean
}

export interface StepRunnerEvent {
  type: 'step/start' | 'step/attempt' | 'step/verified' | 'step/escalate' | 'step/handoff' | 'step/review' | 'step/blocked'
  stepId: string
  grade?: StepGrade
  model?: string
  detail?: string
}

export interface StepRunResult {
  outcome: 'verified' | 'unverified' | 'aborted' | 'ask_owner' | 'failed'
  step: NotebookStep
  reason?: string
  resetsAt?: number
  evidencePath?: string
  attempts: number
  /** Files a failed attempt changed that undo could not bring back. */
  notRestored?: string[]
}

export interface StepRunnerDeps {
  notebookManager: NotebookManager
  checkpoints: CheckpointManager
  skills?: SkillStore
  quota: QuotaLedger
  getCards: () => ModelCard[]
  brain?: OrchestratorBrain
  executeAttempt: (input: {
    sessionId: string
    turnId: string
    step: NotebookStep
    card: ModelCard
    brief: string
    skillBody?: string
    cwd: string
  }) => Promise<AttemptOutcome>
  verify?: (step: NotebookStep, cwd: string) => Promise<VerifyStepResult>
  onEvent?: (ev: StepRunnerEvent) => void
  maxTotalFailures?: number
  /** True once the owner pressed Stop; no retry, escalation or next step after that. */
  isAborted?: () => boolean
}

/** Tells a model that could not work from work that went wrong; only the second counts against the step. */
export function failedAttempt(err: unknown): AttemptOutcome {
  const error = err instanceof Error ? err.message : String(err)
  const code = err instanceof HarnessError ? err.code : undefined
  if (code === 'RATE_LIMIT' || code === 'BILLING' || (!code && /429|rate limit|quota|spending cap|billing/i.test(error))) {
    return { ok: false, error, quotaExhausted: true, limitKind: code === 'BILLING' || /spending cap|billing/i.test(error) ? 'credits' : 'minute' }
  }
  return { ok: false, error, modelUnavailable: code === 'AUTH' || code === 'TRANSPORT' || code === 'SERVER' }
}

/** One runner per plan run. */
export class StepRunner {
  private readonly deps: StepRunnerDeps
  /** Every plan numbers its steps s1, s2..., so without this a second plan would reuse, and undo, the first one's checkpoints. */
  private readonly runId = randomUUID()

  constructor(deps: StepRunnerDeps) {
    this.deps = deps
  }

  async runStep(opts: { sessionId: string; cwd: string; stepId: string; confidential?: boolean }): Promise<StepRunResult> {
    const notRestored = new Set<string>()
    const result = await this.attemptStep(opts, notRestored)
    return notRestored.size > 0 ? { ...result, notRestored: [...notRestored] } : result
  }

  private async attemptStep(
    opts: { sessionId: string; cwd: string; stepId: string; confidential?: boolean },
    notRestored: Set<string>
  ): Promise<StepRunResult> {
    const nbInitial = this.deps.notebookManager.load(opts.cwd)
    if (!nbInitial) {
      throw new Error('Project notebook not found.')
    }
    const found = nbInitial.steps.find((s) => s.id === opts.stepId)
    if (!found) {
      throw new Error(`Step "${opts.stepId}" not found in notebook.`)
    }

    const confidential = opts.confidential ?? nbInitial.project.confidential
    const verifyFn = this.deps.verify ?? ((s, c) => verifyStep(s, c))
    const maxFailures = this.deps.maxTotalFailures ?? 3
    let currentGrade: StepGrade = found.grade
    let minGrade: StepGrade = found.grade
    let failuresOnCurrentGrade = 0
    let totalFailures = 0
    const excludedKeys = new Set<string>()
    const attemptTurnIds: string[] = []
    let lastAttemptNum = found.attempts.length
    let lastEvidencePath: string | undefined

    const undoAllAttempts = (): void => {
      for (let i = attemptTurnIds.length - 1; i >= 0; i--) {
        const undone = this.deps.checkpoints.undoTurn(opts.sessionId, attemptTurnIds[i], { force: true })
        for (const file of undone.notRestored) notRestored.add(file)
      }
      attemptTurnIds.length = 0
    }

    const skillBody = found.skill && this.deps.skills
      ? this.deps.skills.getSkill(found.skill, opts.cwd)?.body
      : undefined

    this.deps.notebookManager.updateStep(opts.cwd, opts.stepId, { status: 'running' })
    this.deps.onEvent?.({ type: 'step/start', stepId: opts.stepId, grade: currentGrade })

    const stopped = (): StepRunResult => {
      this.deps.notebookManager.updateStep(opts.cwd, opts.stepId, { status: 'interrupted' })
      const st = this.deps.notebookManager.load(opts.cwd)!.steps.find((s) => s.id === opts.stepId)!
      return { outcome: 'aborted', step: st, reason: 'stopped_by_owner', evidencePath: lastEvidencePath, attempts: lastAttemptNum }
    }

    while (true) {
      if (this.deps.isAborted?.()) return stopped()
      const nb = this.deps.notebookManager.load(opts.cwd)!
      const step = nb.steps.find((s) => s.id === opts.stepId)!

      const card = pickStepExecutor({
        grade: currentGrade,
        kind: step.kind,
        cards: this.deps.getCards(),
        quota: this.deps.quota,
        confidential,
        minGrade,
        excludeKeys: [...excludedKeys],
        allowFree: nb.orchestrator.freeApproved
      })

      if (!card) {
        const resetsAt = this.deps.quota.nextPaidReset(this.deps.getCards())
        this.deps.notebookManager.updateStep(opts.cwd, opts.stepId, { status: 'blocked' })
        const updated = this.deps.notebookManager.load(opts.cwd)!.steps.find((s) => s.id === opts.stepId)!
        this.deps.onEvent?.({
          type: 'step/blocked',
          stepId: opts.stepId,
          grade: currentGrade,
          detail: 'No available model at or above required grade.'
        })
        return {
          outcome: 'ask_owner',
          step: updated,
          reason: 'no_model_at_grade',
          resetsAt,
          evidencePath: lastEvidencePath,
          attempts: lastAttemptNum
        }
      }

      lastAttemptNum += 1
      const attemptTurnId = `step_${this.runId}_${step.id.replace(/[^a-zA-Z0-9_-]/g, '_')}_${lastAttemptNum}`
      attemptTurnIds.push(attemptTurnId)
      const brief = this.deps.notebookManager.buildExecutorBrief(nb, step.id)

      this.deps.onEvent?.({
        type: 'step/attempt',
        stepId: step.id,
        grade: currentGrade,
        model: card.modelId
      })

      let execOut: AttemptOutcome
      try {
        execOut = await this.deps.executeAttempt({
          sessionId: opts.sessionId,
          turnId: attemptTurnId,
          step,
          card,
          brief,
          skillBody,
          cwd: opts.cwd
        })
      } catch (err) {
        execOut = failedAttempt(err)
      }

      if (execOut.aborted || this.deps.isAborted?.()) return stopped()

      // Stage 8: Mid-step quota exhaustion -> save interrupted + stoppedAt + handoff (refuseDowngrade!)
      if (execOut.quotaExhausted || execOut.modelUnavailable) {
        // The router usually recorded it already, with the real reset time.
        if (execOut.quotaExhausted && this.deps.quota.isOpen(card)) this.deps.quota.recordLimit({
          key: card.key,
          accountId: card.accountId,
          modelId: card.modelId,
          kind: execOut.limitKind ?? 'minute',
          resetsAt: execOut.resetsAt,
          source: execOut.resetsAt ? 'provider' : 'estimate',
          reason: execOut.error ?? 'Quota exhausted mid-step'
        })
        excludedKeys.add(card.key)
        this.deps.notebookManager.recordAttempt(opts.cwd, step.id, {
          model: card.modelId,
          account: card.accountId,
          result: 'interrupted',
          why: execOut.error ?? 'Quota exhausted',
          at: new Date().toISOString(),
          cost: card.cost
        })
        const nbAfter = this.deps.notebookManager.load(opts.cwd)!
        nbAfter.stoppedAt = {
          step: step.id,
          reason: `${execOut.quotaExhausted ? 'Quota exhausted' : 'Model unavailable'} on ${card.modelId}`,
          doneSoFar: execOut.stoppedAt ?? execOut.summary ?? 'Partial progress saved in workspace.',
          next: `Resume step ${step.id} at grade >= ${currentGrade} (no downgrade).`
        }
        const stAfter = nbAfter.steps.find((s) => s.id === step.id)!
        stAfter.status = 'interrupted'
        this.deps.notebookManager.save(opts.cwd, nbAfter)
        this.deps.onEvent?.({
          type: 'step/handoff',
          stepId: step.id,
          grade: currentGrade,
          model: card.modelId,
          detail: 'Model unavailable; handing off without downgrade.'
        })
        // Enforce no downgrade on handoff
        minGrade = Math.max(minGrade, currentGrade) as StepGrade
        continue
      }

      // Stage 6: Code-only verification
      const verified = await verifyFn(step, opts.cwd)
      if (this.deps.isAborted?.()) return stopped()
      lastEvidencePath = this.deps.notebookManager.writeEvidence(
        opts.cwd,
        step.id,
        lastAttemptNum,
        [
          `Model: ${card.modelId} (${card.provider}, cost=${card.cost}, grade=${currentGrade})`,
          execOut.error ? `Executor Error: ${execOut.error}` : '',
          `Verifier Passed: ${verified.passed}`,
          verified.evidence
        ]
          .filter(Boolean)
          .join('\n')
      )

      // A refused check must not cost the owner the work, or trigger a stronger-model retry.
      const failures = verified.results.filter((r) => !r.passed)
      const onlyRefused = failures.length > 0 && failures.every((r) => r.denied)

      if (verified.passed || onlyRefused) {
        // Stage 9: Independent cross-vendor review (evidence only, never executor claims)
        if (verified.requiresReview && this.deps.brain) {
          const reviewCards = this.deps.getCards().filter((c) => nb.orchestrator.freeApproved || c.cost !== 'free')
          const reviewer = pickCrossVendorReviewer(card.provider, reviewCards, this.deps.quota, confidential)
          if (reviewer) {
            this.deps.onEvent?.({
              type: 'step/review',
              stepId: step.id,
              grade: currentGrade,
              model: reviewer.modelId
            })
            const verdict = await this.deps.brain.review({
              step,
              evidence: verified.evidence,
              diffSummary: execOut.diffSummary ?? `Evidence file: ${lastEvidencePath}`
            })
            if (this.deps.isAborted?.()) return stopped()
            if (!verdict.passed) {
              totalFailures += 1
              failuresOnCurrentGrade += 1
              this.deps.notebookManager.recordAttempt(opts.cwd, step.id, {
                model: card.modelId,
                account: card.accountId,
                result: 'fail',
                why: `Cross-vendor review rejected: ${verdict.reason}`,
                evidence: lastEvidencePath,
                at: new Date().toISOString(),
                cost: card.cost
              })
              if (totalFailures > maxFailures || currentGrade === 4) {
                undoAllAttempts()
                this.deps.notebookManager.updateStep(opts.cwd, step.id, { status: 'blocked' })
                const blockedStep = this.deps.notebookManager.load(opts.cwd)!.steps.find((s) => s.id === step.id)!
                return {
                  outcome: 'ask_owner',
                  step: blockedStep,
                  reason: `review_rejected: ${verdict.reason}`,
                  evidencePath: lastEvidencePath,
                  attempts: lastAttemptNum
                }
              }
              undoAllAttempts()
              currentGrade = Math.min(4, currentGrade + 1) as StepGrade
              minGrade = Math.max(minGrade, currentGrade) as StepGrade
              this.deps.notebookManager.updateStep(opts.cwd, step.id, { grade: currentGrade })
              continue
            }
          }
        }

        // Only code marks a step verified, and a file merely existing proves nothing about it.
        const proven =
          !onlyRefused && verified.results.some((r) => !r.deferred && r.type !== 'file_exists' && r.type !== 'syntax_valid')
        this.deps.notebookManager.recordAttempt(opts.cwd, step.id, {
          model: card.modelId,
          account: card.accountId,
          result: 'pass',
          evidence: lastEvidencePath,
          at: new Date().toISOString(),
          cost: card.cost
        })
        const nbDone = this.deps.notebookManager.load(opts.cwd)!
        const doneStep = nbDone.steps.find((s) => s.id === step.id)!
        doneStep.status = proven ? 'verified' : 'done_unverified'
        if (nbDone.stoppedAt?.step === step.id) {
          delete nbDone.stoppedAt
        }
        this.deps.notebookManager.save(opts.cwd, nbDone)
        this.deps.onEvent?.({
          type: 'step/verified',
          stepId: step.id,
          grade: currentGrade,
          model: card.modelId
        })
        return {
          outcome: proven ? 'verified' : 'unverified',
          step: doneStep,
          evidencePath: lastEvidencePath,
          attempts: lastAttemptNum
        }
      }

      // Stage 7: Failure handling — retry 1, undo & escalate on fail 2, brain.decide on grade 3, ask_owner on grade 4 or >3 fails
      totalFailures += 1
      failuresOnCurrentGrade += 1
      this.deps.notebookManager.recordAttempt(opts.cwd, step.id, {
        model: card.modelId,
        account: card.accountId,
        result: 'fail',
        why: execOut.error ?? verified.evidence.split('\n')[0] ?? 'Verification failed',
        evidence: lastEvidencePath,
        at: new Date().toISOString(),
        cost: card.cost
      })

      if (totalFailures > maxFailures) {
        undoAllAttempts()
        this.deps.notebookManager.updateStep(opts.cwd, step.id, { status: 'blocked' })
        const blockedStep = this.deps.notebookManager.load(opts.cwd)!.steps.find((s) => s.id === step.id)!
        this.deps.onEvent?.({
          type: 'step/blocked',
          stepId: step.id,
          grade: currentGrade,
          detail: `Exceeded ${maxFailures} total failures.`
        })
        return {
          outcome: 'ask_owner',
          step: blockedStep,
          reason: 'too_many_failures',
          evidencePath: lastEvidencePath,
          attempts: lastAttemptNum
        }
      }

      if (failuresOnCurrentGrade === 1 && currentGrade < 3) {
        // Retry 1 on the same grade
        continue
      }

      // Undo ALL failed attempts in reverse order before escalating or blocking
      undoAllAttempts()

      if (currentGrade === 4) {
        this.deps.notebookManager.updateStep(opts.cwd, step.id, { status: 'blocked' })
        const blockedStep = this.deps.notebookManager.load(opts.cwd)!.steps.find((s) => s.id === step.id)!
        return {
          outcome: 'ask_owner',
          step: blockedStep,
          reason: 'grade_4_failed',
          evidencePath: lastEvidencePath,
          attempts: lastAttemptNum
        }
      }

      if (currentGrade === 3 && this.deps.brain) {
        const decision = await this.deps.brain.decide({
          step,
          evidence: verified.evidence,
          attemptsCount: lastAttemptNum
        })
        if (decision.action === 'ask_owner') {
          this.deps.notebookManager.updateStep(opts.cwd, step.id, { status: 'blocked' })
          const blockedStep = this.deps.notebookManager.load(opts.cwd)!.steps.find((s) => s.id === step.id)!
          return {
            outcome: 'ask_owner',
            step: blockedStep,
            reason: decision.reason,
            evidencePath: lastEvidencePath,
            attempts: lastAttemptNum
          }
        }
      }

      // Escalate grade (code NEVER downgrades)
      currentGrade = Math.min(4, currentGrade + 1) as StepGrade
      minGrade = Math.max(minGrade, currentGrade) as StepGrade
      failuresOnCurrentGrade = 0
      this.deps.notebookManager.updateStep(opts.cwd, step.id, { grade: currentGrade, status: 'failed' })
      this.deps.onEvent?.({
        type: 'step/escalate',
        stepId: step.id,
        grade: currentGrade,
        detail: `Undid failed attempt and escalated to grade ${currentGrade}.`
      })
    }
  }
}
