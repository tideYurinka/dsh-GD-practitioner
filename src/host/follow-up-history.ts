/**
 * Cold extraction of follow-up exchanges from an attempt's native Session log.
 * Follow-up messages stay in the DSH Session (ADR-0001), so playback reads
 * them without resuming the Coach Agent.
 */
import type { FollowUpMessage } from '../attempt/model'

/** The subset of a persisted Session event this module needs. */
export interface SessionLogEvent {
  readonly type: string
  readonly data: unknown
}

/** Read the joined text blocks of one model-visible message payload. */
function textOf(message: unknown): string {
  if (typeof message !== 'object' || message === null) return ''
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (typeof block !== 'object' || block === null) return ''
      const typed = block as { type?: unknown; text?: unknown }
      return typed.type === 'text' && typeof typed.text === 'string' ? typed.text : ''
    })
    .join('')
    .trim()
}

function sourceKind(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) return undefined
  const source = (message as { source?: unknown }).source
  if (typeof source !== 'object' || source === null) return undefined
  const kind = (source as { kind?: unknown }).kind
  return typeof kind === 'string' ? kind : undefined
}

function turnOf(data: unknown): number | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const turn = (data as { turn?: unknown }).turn
  return typeof turn === 'number' && Number.isInteger(turn) ? turn : undefined
}

/**
 * Extract the follow-up exchanges of one attempt Session.
 *
 * Turn 1 is the submitted transcript review, already represented by the stored
 * `evaluation`; only turns after it form the follow-up history. Synthetic
 * context injections carry a non-`user` source and stay out of the transcript.
 *
 * @param events - the Session's persisted events in log order.
 * @returns the follow-up messages in conversation order.
 */
export function followUpMessages(events: readonly SessionLogEvent[]): FollowUpMessage[] {
  const messages: FollowUpMessage[] = []
  let turn = 0
  for (const event of events) {
    if (event.type === 'turn/start') {
      turn = turnOf(event.data) ?? turn
      continue
    }
    if (turn < 2) continue
    if (event.type === 'user/message') {
      if (sourceKind(event.data) !== 'user') continue
      const text = textOf(event.data)
      if (text !== '') messages.push({ role: 'user', text })
      continue
    }
    if (event.type === 'assistant/message') {
      const payload = event.data as { message?: unknown }
      const text = textOf(payload.message)
      if (text !== '') messages.push({ role: 'assistant', text })
    }
  }
  return messages
}
