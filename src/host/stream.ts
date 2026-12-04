/**
 * One stream-queue shape shared by every Host stream: a producer pushes frames,
 * the consumer drains them in order, and both an abort and a producer-side
 * `done` predicate close the iterator promptly.
 */

/**
 * Turn push-delivered frames into an async iterator.
 *
 * The consumer attaches before the producer starts, so a frame produced during
 * `begin` is queued rather than lost. `done` is only consulted once the queue is
 * empty, which keeps every published frame deliverable.
 *
 * @param signal - cancellation of this subscription; aborting closes the iterator.
 * @param attach - subscribes the consumer and returns the matching detach hook.
 * @param done - whether the producer is finished; a stream that only ends on abort returns `false`.
 * @param begin - optional request that starts the producer, run after attaching.
 * @yields each frame in production order.
 */
export async function* streamFrames<T>(
  signal: AbortSignal,
  attach: (push: (frame: T) => void) => () => void,
  done: () => boolean,
  begin?: () => void,
): AsyncGenerator<T, void, undefined> {
  const queue: T[] = []
  let wake: (() => void) | undefined
  let closed = false
  const push = (frame: T): void => {
    queue.push(frame)
    wake?.()
    wake = undefined
  }
  const abort = (): void => {
    closed = true
    wake?.()
    wake = undefined
  }
  const detach = attach(push)
  signal.addEventListener('abort', abort, { once: true })
  try {
    begin?.()
    while (!closed) {
      while (queue.length > 0) {
        const next = queue.shift()
        if (next !== undefined) yield next
      }
      if (closed || done()) break
      await new Promise<void>((resolve) => { wake = resolve })
    }
  } finally {
    detach()
    signal.removeEventListener('abort', abort)
  }
}
