/**
 * Cold read of a Coach Session's follow-up conversation.
 *
 * The stored attempt carries only its Session id, so the conversation is read
 * through DSH's live-preferred session observer: a persisted Session is
 * replayed without being entered into the live store, which is what keeps
 * historical playback from waking an Agent. Turn 1 (the evaluation prompt and
 * its verdict) is skipped because the attempt's own `evaluation` snapshot
 * already holds it.
 */
import type { FollowUpMessage } from '../shared/contract.js'

/** One stored Session event, as much of it as this reader inspects. */
export interface SessionEventLike {
  readonly type: string
  readonly data?: unknown
}

/** One observation lease of `ctx.sessionQuery`. */
export interface SessionObservationLike {
  readonly events: readonly SessionEventLike[]
  [Symbol.dispose]?(): void
}

/** The `ctx.sessionQuery` facet a cold read needs. */
export interface SessionQueryLike {
  observeSession(
    sessionId: string,
    options?: { projectionMode?: 'all' | 'none' },
  ): Promise<SessionObservationLike>
}

/** Text of one model-facing content block; other block kinds carry no speech. */
function blockText(block: unknown): string {
  if (typeof block !== 'object' || block === null) return ''
  const candidate = block as { type?: unknown; text?: unknown }
  return candidate.type === 'text' && typeof candidate.text === 'string' ? candidate.text : ''
}

/** Join the text blocks of one message body. */
function messageText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content.map(blockText).filter(text => text !== '').join('\n')
}

/** One message event's role and text, if it carries any. */
function messageOfEvent(event: SessionEventLike): FollowUpMessage | undefined {
  if (event.type === 'user/message') {
    const text = messageText((event.data as { content?: unknown } | undefined)?.content)
    return text === '' ? undefined : { role: 'user', text }
  }
  if (event.type === 'assistant/message') {
    const text = messageText(
      (event.data as { message?: { content?: unknown } } | undefined)?.message?.content,
    )
    return text === '' ? undefined : { role: 'assistant', text }
  }
  return undefined
}

/**
 * The user and assistant messages of a Session log, Turn 1 excluded.
 *
 * Turn boundaries are what separate the evaluation from the follow-ups, so a
 * tool-bearing Turn 1 reply cannot be mistaken for a follow-up answer.
 * @param events - the Session's raw log.
 * @returns every message after the first turn, oldest first.
 */
export function followUpMessages(events: readonly SessionEventLike[]): FollowUpMessage[] {
  let turn = 0
  const messages: FollowUpMessage[] = []
  for (const event of events) {
    if (event.type === 'turn/start') {
      turn += 1
      continue
    }
    if (turn < 2) continue
    const message = messageOfEvent(event)
    if (message !== undefined) messages.push(message)
  }
  return messages
}

/**
 * Read the follow-up conversation of one Coach Session.
 * @param query - the mounted `ctx.sessionQuery` service.
 * @param sessionId - the attempt's Coach Session.
 * @returns the follow-up messages after Turn 1, oldest first.
 */
export async function readFollowUpMessages(
  query: SessionQueryLike,
  sessionId: string,
): Promise<FollowUpMessage[]> {
  const observation = await query.observeSession(sessionId, { projectionMode: 'none' })
  try {
    return followUpMessages(observation.events)
  } finally {
    observation[Symbol.dispose]?.()
  }
}
