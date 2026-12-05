/**
 * Wake-up signal shared by the Host's stream readers: a change counter and the
 * wait a subscriber parks on between publications.
 *
 * `wait` re-checks the counter before parking, so a change that lands between
 * reading it and waiting still wakes the reader instead of being missed.
 */
export class ChangeSignal {
  private version = 0
  private readonly listeners = new Set<() => void>()

  /** The counter a reader compares against to detect a change it missed. */
  get current(): number {
    return this.version
  }

  /** Publish a change and wake every parked reader. */
  bump(): void {
    this.version += 1
    for (const listener of [...this.listeners]) listener()
  }

  /**
   * Wait for the next change or the subscriber's cancellation.
   * @param since - the counter the caller already rendered.
   * @param signal - subscriber lifetime.
   */
  async wait(since: number, signal: AbortSignal): Promise<void> {
    if (this.version !== since || signal.aborted) return
    await new Promise<void>((resolve) => {
      const done = (): void => {
        this.listeners.delete(done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      this.listeners.add(done)
      signal.addEventListener('abort', done, { once: true })
    })
  }
}
