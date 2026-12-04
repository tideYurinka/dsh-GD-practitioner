/** Browser-side data port for the view; the production implementation calls `ctx.remote`. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { GdPracticeNamespace } from '../remote'

/** Drop the wire envelope while keeping each Remote method's argument list. */
type Unwrapped<Method> = Method extends (...args: infer Args) => Promise<RemoteResult<infer Value>>
  ? (...args: Args) => Promise<Value>
  : never

/** The view's data port: the mounted namespace with results unwrapped. */
export type GdPracticeApi = { [Key in keyof GdPracticeNamespace]: Unwrapped<GdPracticeNamespace[Key]> }

export function createRemoteApi(ctx: Context, ensureMounted: () => Promise<unknown>): GdPracticeApi {
  const unwrap = async <T,>(call: () => Promise<RemoteResult<T>>): Promise<T> => {
    await ensureMounted()
    const result = await call()
    if (!result.ok) throw result.error
    return result.value
  }
  return {
    listDecks: signal => unwrap(() => ctx.remote.gdPractice.listDecks(signal)),
    reloadDecks: signal => unwrap(() => ctx.remote.gdPractice.reloadDecks(signal)),
    getDeckOverview: (deckId, signal) => unwrap(() => ctx.remote.gdPractice.getDeckOverview(deckId, signal)),
    getScenarioDetail: (deckId, scenarioId, signal) =>
      unwrap(() => ctx.remote.gdPractice.getScenarioDetail(deckId, scenarioId, signal)),
  }
}
