/**
 * Test support for the cold-read Session seam: a `ctx.sessionQuery` stand-in
 * that serves scripted raw Session events for one Session id, so follow-up
 * playback runs against the same event shapes the Host persists.
 */
import type { SessionEventLike } from '../../src/host/session-read.js'

/** One scripted Session log plus the reads it served. */
export interface SessionLogs {
  /** The `ctx.sessionQuery` facet. */
  query: {
    observeSession(
      sessionId: string,
      options?: { projectionMode?: 'all' | 'none' },
    ): Promise<{ events: readonly SessionEventLike[]; [Symbol.dispose](): void }>
  }
  /** Raw events per Session id. */
  events: Map<string, SessionEventLike[]>
  /** Session ids observed, in read order. */
  observed: string[]
  /** How many observation leases the reader disposed. */
  disposals: number
}

/** Build an empty session-log stub. */
export function sessionLogs(): SessionLogs {
  const logs: SessionLogs = {
    events: new Map(),
    observed: [],
    disposals: 0,
    query: {
      async observeSession(sessionId) {
        logs.observed.push(sessionId)
        const events = logs.events.get(sessionId)
        if (events === undefined) throw new Error(`unknown session ${sessionId}`)
        return {
          events,
          [Symbol.dispose]() {
            logs.disposals += 1
          },
        }
      },
    },
  }
  return logs
}

/** One user-role message event, shaped like the Host's durable log. */
export function userMessageEvent(text: string): SessionEventLike {
  return { type: 'user/message', data: { id: `user-${String(text.length)}`, content: [{ type: 'text', text }] } }
}

/** One assistant message event, shaped like the Host's durable log. */
export function assistantMessageEvent(text: string): SessionEventLike {
  return { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } }
}

/** One completed turn boundary. */
export function turnEndEvent(): SessionEventLike {
  return { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }
}

/** One turn opening boundary, which separates Turn 1 from follow-ups. */
export function turnStartEvent(): SessionEventLike {
  return { type: 'turn/start', data: { turn: 1 } }
}
