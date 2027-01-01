/** Google's music API: Lyria through the Interactions endpoint. Sold on paid keys only. */
export const LYRIA_MODEL = 'lyria-4'
export const SONG_COST = '$0.10'

const CREATE_TIMEOUT_MS = 300_000

export interface SongRequest {
  apiKey: string
  model: string
  prompt: string
  /** The song to change, by the id its own request returned. */
  editOf?: string
  fetchImpl: typeof fetch
  signal?: AbortSignal
}

export interface Song {
  mp3: Buffer
  id?: string
  lyrics: string
}

interface Interaction {
  id?: string
  status?: string
  steps?: Array<{ type?: string; content?: Array<{ type?: string; data?: string; text?: string }> }>
  errors?: Array<{ message?: string }>
}

/** Sends one paid request; a failure is reported, never retried, so the owner is not billed twice. */
export async function generateSong(req: SongRequest): Promise<Song> {
  const timeout = AbortSignal.timeout(CREATE_TIMEOUT_MS)
  const res = await req.fetchImpl('https://generativelanguage.googleapis.com/v1beta/interactions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': req.apiKey },
    body: JSON.stringify({
      model: req.model,
      input: req.prompt,
      ...(req.editOf ? { previous_interaction_id: req.editOf } : {})
    }),
    signal: req.signal ? AbortSignal.any([req.signal, timeout]) : timeout
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new Error(`${req.model} (HTTP ${res.status}): ${body?.error?.message ?? ''}`.slice(0, 400))
  }
  const interaction = (await res.json()) as Interaction
  const content = (interaction.steps ?? []).filter((s) => s.type === 'model_output').flatMap((s) => s.content ?? [])
  const text = content.map((c) => c.text ?? '').join('\n').trim()
  const audio = content.find((c) => c.type === 'audio')?.data
  if (!audio) {
    const why = [...(interaction.errors ?? []).map((e) => e.message ?? ''), text].join(' ').trim()
    throw new Error(`${req.model} returned no music (${interaction.status ?? 'no status'}). ${why}`.trim().slice(0, 400))
  }
  return { mp3: Buffer.from(audio, 'base64'), id: interaction.id, lyrics: text }
}
