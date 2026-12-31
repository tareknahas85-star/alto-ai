import { useEffect, useState, type ReactElement } from 'react'
import { harnessClient } from '../lib/harness-client'
import { getUiStrings, type UiLang } from '../lib/i18n'
import { ModelList } from './ModelList'
import { CAPABILITY_ORDER, type Capability, type CapabilityChoice, type CapabilityOption, type CapabilityState } from '../types'

function groupByProvider(options: CapabilityOption[]): Array<{ id: string; label: string; options: CapabilityOption[] }> {
  const groups = new Map<string, { id: string; label: string; options: CapabilityOption[] }>()
  for (const option of options) {
    const group = groups.get(option.profileId) ?? { id: option.profileId, label: option.profileLabel, options: [] }
    group.options.push(option)
    groups.set(option.profileId, group)
  }
  return [...groups.values()]
}

const isSame = (a: CapabilityChoice | undefined, b: CapabilityChoice): boolean =>
  a?.profileId === b.profileId && a.modelId === b.modelId

/** What the owner's models are, and which one does what. */
export function CapabilitiesTab({ lang }: { lang: UiLang }): ReactElement {
  const s = getUiStrings(lang)
  const [view, setView] = useState<'list' | 'pick'>('list')
  return (
    <>
      <div className="cap-tabs">
        <button type="button" className={`tab-btn ${view === 'list' ? 'active' : ''}`} onClick={() => setView('list')}>
          {s.modelListTab}
        </button>
        <button type="button" className={`tab-btn ${view === 'pick' ? 'active' : ''}`} onClick={() => setView('pick')}>
          {s.modelPickTab}
        </button>
      </div>
      {view === 'list' ? <ModelList lang={lang} /> : <CapabilityPicker lang={lang} />}
    </>
  )
}

/** The owner's models sorted by what they can do, each capability automatic or tied to one model. */
function CapabilityPicker({ lang }: { lang: UiLang }): ReactElement {
  const s = getUiStrings(lang)
  const [state, setState] = useState<CapabilityState | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let closed = false
    setError('')
    harnessClient
      .getCapabilities()
      .then((next) => !closed && setState(next))
      .catch((err: unknown) => !closed && setError(err instanceof Error ? err.message : String(err)))
    return () => {
      closed = true
    }
  }, [attempt])

  const choose = async (capability: Capability, choice: CapabilityChoice | null): Promise<void> => {
    setError('')
    try {
      const choices = await harnessClient.setCapability(capability, choice)
      setState((prev) => prev && { ...prev, choices })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  if (!state) {
    return (
      <div className="cap-head">
        <span className="cap-note">{error || s.capLoading}</span>
        {error && (
          <button type="button" className="btn btn-sm" onClick={() => setAttempt((n) => n + 1)}>
            {s.refreshStatus}
          </button>
        )}
      </div>
    )
  }

  return (
    <>
      <div className="cap-note">{s.capIntro}</div>
      {error && <div className="test-err">{error}</div>}
      {CAPABILITY_ORDER.map((capability) => {
        const options = state.options[capability]
        const choice = state.choices[capability]
        const isMissing = choice && !options.some((o) => isSame(choice, o))
        return (
          <section key={capability} className="cap-card" data-capability={capability}>
            <div className="cap-head">
              <strong>{s.capNames[capability]}</strong>
              <button
                type="button"
                className={`tier-pill ${choice ? '' : 'active'}`}
                aria-pressed={!choice}
                onClick={() => void choose(capability, null)}
              >
                {s.capAuto}
              </button>
            </div>
            <div className="cap-note">{s.capDescriptions[capability]}</div>
            {isMissing && <div className="test-err">{s.capMissing(choice.modelId)}</div>}
            {options.length === 0 && <div className="cap-note">{s.capEmpty}</div>}
            {groupByProvider(options).map((group) => (
              <div key={group.id} className="cap-group">
                <span className="cap-provider">
                  {group.label} · {group.options[0].cost === 'free' ? s.capFree : s.capPaid}
                </span>
                <div className="cap-models">
                  {group.options.map((option) => (
                    <button
                      key={option.modelId}
                      type="button"
                      className={`tier-pill ltr ${isSame(choice, option) ? 'active' : ''}`}
                      aria-pressed={isSame(choice, option)}
                      onClick={() => void choose(capability, { profileId: option.profileId, modelId: option.modelId })}
                    >
                      {option.modelId}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </section>
        )
      })}
    </>
  )
}
