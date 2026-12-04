/** Browser-side data port for the view; the production implementation calls `ctx.remote`. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { AttemptStreamEvent, FollowUpStreamEvent, StoreEvent } from '../attempt/model'
import type { GdPracticeNamespace } from '../remote'

/** Drop the wire envelope while keeping each Remote method's argument list. */
type Unwrapped<Method> = Method extends (...args: infer Args) => Promise<RemoteResult<infer Value>>
  ? (...args: Args) => Promise<Value>
  : never

/** Stream methods that the port flattens into plain async iterables. */
type StreamKey = 'followAttemptStream' | 'followStore' | 'sendFollowUp'

/** Methods that resolve once through the wire envelope. */
type UnaryApi = {
  [Key in Exclude<keyof GdPracticeNamespace, StreamKey>]: Unwrapped<GdPracticeNamespace[Key]>
}

/** The view's data port: deck browsing, attempt lifecycle, and its live streams. */
export type GdPracticeApi = UnaryApi & {
  followAttemptStream(attemptId: string, signal?: AbortSignal): AsyncIterable<AttemptStreamEvent>
  followStore(deckId: string, signal?: AbortSignal): AsyncIterable<StoreEvent>
  sendFollowUp(attemptId: string, text: string, signal?: AbortSignal): AsyncIterable<FollowUpStreamEvent>
}

export function createRemoteApi(ctx: Context, ensureMounted: () => Promise<unknown>): GdPracticeApi {
  const unwrap = async <T,>(call: () => Promise<RemoteResult<T>>): Promise<T> => {
    await ensureMounted()
    const result = await call()
    if (!result.ok) throw result.error
    return result.value
  }
  const followAttemptStream = async function* (
    attemptId: string,
    signal?: AbortSignal,
  ): AsyncIterable<AttemptStreamEvent> {
    await ensureMounted()
    const handle = ctx.remote.gdPractice.followAttemptStream(attemptId, signal)
    try {
      for await (const item of handle) yield item
    } finally {
      handle.dispose()
    }
  }
  const followStore = async function* (
    deckId: string,
    signal?: AbortSignal,
  ): AsyncIterable<StoreEvent> {
    await ensureMounted()
    const handle = ctx.remote.gdPractice.followStore(deckId, signal)
    try {
      for await (const item of handle) yield item
    } finally {
      handle.dispose()
    }
  }
  const sendFollowUp = async function* (
    attemptId: string,
    text: string,
    signal?: AbortSignal,
  ): AsyncIterable<FollowUpStreamEvent> {
    await ensureMounted()
    const handle = ctx.remote.gdPractice.sendFollowUp(attemptId, text, signal)
    try {
      for await (const item of handle) yield item
    } finally {
      handle.dispose()
    }
  }
  return {
    getPreferences: signal => unwrap(() => ctx.remote.gdPractice.getPreferences(signal)),
    listDecks: signal => unwrap(() => ctx.remote.gdPractice.listDecks(signal)),
    reloadDecks: signal => unwrap(() => ctx.remote.gdPractice.reloadDecks(signal)),
    getDeckOverview: (deckId, signal) => unwrap(() => ctx.remote.gdPractice.getDeckOverview(deckId, signal)),
    getScenarioDetail: (deckId, scenarioId, signal) =>
      unwrap(() => ctx.remote.gdPractice.getScenarioDetail(deckId, scenarioId, signal)),
    getSourceExcerpt: (deckId, sourceId, signal) =>
      unwrap(() => ctx.remote.gdPractice.getSourceExcerpt(deckId, sourceId, signal)),
    listAttempts: (input, signal) => unwrap(() => ctx.remote.gdPractice.listAttempts(input, signal)),
    submitDrillAttempt: (input, signal) => unwrap(() => ctx.remote.gdPractice.submitDrillAttempt(input, signal)),
    retryDrillAttempt: (attemptId, signal) => unwrap(() => ctx.remote.gdPractice.retryDrillAttempt(attemptId, signal)),
    releaseAttemptHandle: (attemptId, signal) =>
      unwrap(() => ctx.remote.gdPractice.releaseAttemptHandle(attemptId, signal)),
    getAttemptDetail: (attemptId, signal) => unwrap(() => ctx.remote.gdPractice.getAttemptDetail(attemptId, signal)),
    updateAttemptNote: (attemptId, note, signal) =>
      unwrap(() => ctx.remote.gdPractice.updateAttemptNote(attemptId, note, signal)),
    deleteDrillAttempt: (attemptId, signal) =>
      unwrap(() => ctx.remote.gdPractice.deleteDrillAttempt(attemptId, signal)),
    followAttemptStream,
    followStore,
    sendFollowUp,
  }
}
