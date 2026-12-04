/** Browser-side data port for the view; the production implementation calls `ctx.remote`. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { AttemptStreamEvent } from '../attempt/model'
import type { GdPracticeNamespace } from '../remote'

/** Drop the wire envelope while keeping each Remote method's argument list. */
type Unwrapped<Method> = Method extends (...args: infer Args) => Promise<RemoteResult<infer Value>>
  ? (...args: Args) => Promise<Value>
  : never

/** Methods that resolve once through the wire envelope. */
type UnaryApi = {
  [Key in Exclude<keyof GdPracticeNamespace, 'followAttemptStream'>]: Unwrapped<GdPracticeNamespace[Key]>
}

/** The view's data port: deck browsing, attempt lifecycle, and its live stream. */
export type GdPracticeApi = UnaryApi & {
  followAttemptStream(attemptId: string, signal?: AbortSignal): AsyncIterable<AttemptStreamEvent>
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
  return {
    listDecks: signal => unwrap(() => ctx.remote.gdPractice.listDecks(signal)),
    reloadDecks: signal => unwrap(() => ctx.remote.gdPractice.reloadDecks(signal)),
    getDeckOverview: (deckId, signal) => unwrap(() => ctx.remote.gdPractice.getDeckOverview(deckId, signal)),
    getScenarioDetail: (deckId, scenarioId, signal) =>
      unwrap(() => ctx.remote.gdPractice.getScenarioDetail(deckId, scenarioId, signal)),
    submitDrillAttempt: (input, signal) => unwrap(() => ctx.remote.gdPractice.submitDrillAttempt(input, signal)),
    retryDrillAttempt: (attemptId, signal) => unwrap(() => ctx.remote.gdPractice.retryDrillAttempt(attemptId, signal)),
    releaseAttemptHandle: (attemptId, signal) =>
      unwrap(() => ctx.remote.gdPractice.releaseAttemptHandle(attemptId, signal)),
    followAttemptStream,
  }
}
