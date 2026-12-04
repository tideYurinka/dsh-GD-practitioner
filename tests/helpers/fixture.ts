/** Fixture-backed test data: real YAML files, real validation, no DSH runtime. */
import { readFile, readdir, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type {
  AttemptDetail,
  AttemptList,
  AttemptStreamEvent,
  DrillAttempt,
  FollowUpStreamEvent,
  StoreEvent,
  SubmitDrillAttempt,
} from '../../src/attempt/model'
import { createRemoteApi, type GdPracticeApi } from '../../src/client/api'
import { loadDecks, type DeckCatalog, type DeckSource, type DeckSourceEntry } from '../../src/deck/loader'
import { toDeckList, toDeckOverview, toScenarioDetail, toSourceExcerpt } from '../../src/deck/project'
import type { DrillPreferences } from '../../src/settings'

/**
 * A plain Node filesystem source rooted at one directory. It mirrors the
 * `ctx.fs` adapter without loading the DSH runtime into the browser test.
 *
 * @param root - directory relative paths resolve against.
 */
export function nodeDeckSource(root: string): DeckSource {
  const absolute = (path: string): string => isAbsolute(path) ? path : join(root, path)
  return {
    async stat(path) {
      try {
        const info = await stat(absolute(path))
        return {
          type: info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other',
        }
      } catch {
        return undefined
      }
    },
    async listDir(path) {
      const entries = await readdir(absolute(path), { withFileTypes: true })
      return entries.map((entry): DeckSourceEntry => ({
        name: entry.name,
        type: entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
      }))
    },
    async readText(path) {
      return readFile(absolute(path), 'utf8')
    },
  }
}

/**
 * A cached, reloadable API over a real fixture directory. Attempts and their
 * live feed live in memory so two views can share one seam.
 */
export interface FileBackedApi extends GdPracticeApi {
  /** Store one attempt as another tab would, and push the new history to followers. */
  putAttempt(attempt: DrillAttempt): void
}

/**
 * A cached, reloadable API over a real fixture directory.
 *
 * @param root - workspace the deck paths resolve against.
 * @param decksRoot - decks directory inside that workspace.
 * @param preferences - plugin settings the Host would serve; the browser defaults apply without any.
 */
export function fileBackedApi(
  root: string,
  decksRoot: string,
  preferences: DrillPreferences = { defaultWpm: 150 },
): FileBackedApi {
  let catalog: Promise<DeckCatalog> | undefined
  const scan = (): Promise<DeckCatalog> => loadDecks(nodeDeckSource(root), decksRoot)
  const current = (): Promise<DeckCatalog> => {
    catalog ??= scan()
    return catalog
  }
  const attempts = new Map<string, DrillAttempt>()
  const store = new StoreFeed(() => [...attempts.values()])
  const history = (deckId: string): AttemptList => ({
    attempts: store.page().filter(attempt => attempt.deckId === deckId),
  })
  return {
    async getPreferences() {
      return preferences
    },
    async listDecks() {
      return toDeckList(await current())
    },
    async reloadDecks() {
      catalog = scan()
      const list = toDeckList(await catalog)
      store.reload()
      return list
    },
    async getDeckOverview(deckId) {
      const loaded = await current()
      const deck = loaded.decks.find(candidate => candidate.meta.id === deckId)
      if (deck === undefined) throw new Error(`deck "${deckId}" is not loaded`)
      return toDeckOverview(deck)
    },
    async getSourceExcerpt(deckId, sourceId) {
      const loaded = await current()
      const deck = loaded.decks.find(candidate => candidate.meta.id === deckId)
      if (deck === undefined) throw new Error(`deck "${deckId}" is not loaded`)
      const entry = deck.meta.sourceCatalog.find(candidate => candidate.id === sourceId)
      if (entry === undefined) throw new Error(`source "${sourceId}" is not in deck "${deckId}"`)
      return toSourceExcerpt(deck, entry)
    },
    async getScenarioDetail(deckId, scenarioId) {
      const loaded = await current()
      const deck = loaded.decks.find(candidate => candidate.meta.id === deckId)
      if (deck === undefined) throw new Error(`deck "${deckId}" is not loaded`)
      const scenario = deck.scenarios.find(candidate => candidate.card.id === scenarioId)
      if (scenario === undefined) throw new Error(`scenario "${scenarioId}" is not in deck "${deckId}"`)
      return toScenarioDetail(deck, scenario.card)
    },
    async listAttempts(input) {
      const rows = newestFirst([...attempts.values()].filter(attempt => attempt.deckId === input.deckId))
      return { attempts: input.limit === undefined ? rows : rows.slice(0, input.limit) }
    },
    async submitDrillAttempt(input: SubmitDrillAttempt) {
      const attempt = attemptFromSubmission(input, await current())
      attempts.set(attempt.id, attempt)
      store.publish()
      return attempt
    },
    async retryDrillAttempt(attemptId) {
      const currentAttempt = attempts.get(attemptId)
      if (currentAttempt === undefined) throw new Error(`attempt "${attemptId}" is not stored`)
      const next: DrillAttempt = { ...currentAttempt, status: 'submitting', failureReason: undefined }
      attempts.set(attemptId, next)
      store.publish()
      return next
    },
    async releaseAttemptHandle() {
      return false
    },
    async deleteDrillAttempt(attemptId) {
      if (!attempts.delete(attemptId)) throw new Error(`attempt "${attemptId}" is not stored`)
      store.publish()
      return true
    },
    async getAttemptDetail(attemptId: string): Promise<AttemptDetail> {
      const attempt = attempts.get(attemptId)
      if (attempt === undefined) throw new Error(`attempt "${attemptId}" is not stored`)
      return { attempt, followUps: [] }
    },
    async *sendFollowUp(): AsyncIterable<FollowUpStreamEvent> {
      // Follow-up streaming is covered by the Host seam and the scripted view.
      return
    },
    async updateAttemptNote(attemptId: string, note: string): Promise<DrillAttempt> {
      const attempt = attempts.get(attemptId)
      if (attempt === undefined) throw new Error(`attempt "${attemptId}" is not stored`)
      const next: DrillAttempt = { ...attempt }
      if (note.trim() === '') delete next.userNote
      else next.userNote = note
      attempts.set(attemptId, next)
      return next
    },
    async *followAttemptStream(): AsyncIterable<AttemptStreamEvent> {
      // The drill loop tests observe the submission only; streaming is covered
      // by the evaluation seam backed by the real Host service.
      return
    },
    followStore(deckId, signal) {
      return store.follow(deckId, history(deckId), signal)
    },
    putAttempt(attempt) {
      attempts.set(attempt.id, attempt)
      store.publish()
    },
  }
}

/** Newest-first attempt page, matching the Host ordering. */
function newestFirst(rows: readonly DrillAttempt[]): DrillAttempt[] {
  return rows
    .map((attempt, index) => ({ attempt, index }))
    .sort((left, right) => right.attempt.createdAt.localeCompare(left.attempt.createdAt) || right.index - left.index)
    .map(row => row.attempt)
}

/** One live deck feed over the in-memory attempt map, mirroring `followStore`. */
class StoreFeed {
  private readonly followers = new Set<{ deckId: string; listener: (event: StoreEvent) => void }>()

  constructor(private readonly rows: () => readonly DrillAttempt[]) {}

  page(): DrillAttempt[] {
    return newestFirst(this.rows())
  }

  publish(): void {
    for (const follower of [...this.followers]) {
      const attempts = this.page().filter(attempt => attempt.deckId === follower.deckId)
      follower.listener({ type: 'attempts', attempts })
    }
  }

  reload(): void {
    for (const follower of [...this.followers]) follower.listener({ type: 'decks-reloaded' })
  }

  async *follow(deckId: string, initial: AttemptList, signal?: AbortSignal): AsyncIterable<StoreEvent> {
    const queue: StoreEvent[] = [{ type: 'attempts', attempts: initial.attempts }]
    let wake: (() => void) | undefined
    let closed = false
    const listener = (event: StoreEvent): void => {
      queue.push(event)
      wake?.()
      wake = undefined
    }
    const abort = (): void => {
      closed = true
      wake?.()
      wake = undefined
    }
    const follower = { deckId, listener }
    this.followers.add(follower)
    signal?.addEventListener('abort', abort, { once: true })
    try {
      while (!closed) {
        while (queue.length > 0) {
          const next = queue.shift()
          if (next !== undefined) yield next
        }
        if (closed) break
        await new Promise<void>((resolve) => { wake = resolve })
      }
    } finally {
      this.followers.delete(follower)
      signal?.removeEventListener('abort', abort)
    }
  }
}

function attemptFromSubmission(input: SubmitDrillAttempt, catalog: DeckCatalog): DrillAttempt {
  const loaded = catalog.decks.find(deck => deck.meta.id === input.deckId)
  const card = loaded?.scenarios.find(scenario => scenario.card.id === input.scenarioId)?.card
  const now = new Date().toISOString()
  const latestTurnText = card?.latestTurn.text ?? ''
  return {
    id: `attempt-${input.scenarioId}`,
    deckId: input.deckId,
    scenarioId: input.scenarioId,
    parentSessionId: input.parentSessionId,
    scenarioSnapshot: {
      title: card?.title ?? input.scenarioId,
      stage: card?.stage ?? '',
      latestTurnSpeaker: card?.latestTurn.speaker ?? '',
      latestTurnText,
      latestTurnRevealedText: input.interruptedEarly ? input.latestTurnRevealedText : latestTurnText,
      interruptedEarly: input.interruptedEarly,
    },
    status: 'submitting',
    createdAt: now,
    lastActiveAt: now,
    ...input.comprehensionTimeMs === undefined ? {} : { comprehensionTimeMs: input.comprehensionTimeMs },
    waitTimeMs: input.waitTimeMs,
    speakingTimeMs: input.speakingTimeMs,
    inputMode: input.inputMode,
    ...input.rawTranscript === undefined ? {} : { rawTranscript: input.rawTranscript },
    editedTranscript: input.editedTranscript,
    sessionId: `session-${input.scenarioId}`,
    followUpCount: 0,
  }
}

/**
 * Wrap a backing API in the production Remote adapter, with a fake `ctx.remote`
 * that records `$mount` calls. This exercises the same mount-and-unwrap path
 * the browser uses without a carrier.
 *
 * @param backing - data source the fake Host namespace delegates to.
 * @returns the adapter-backed API and its mount count.
 */
export function remoteBackedApi(backing: GdPracticeApi): { api: GdPracticeApi; mountCount: () => number } {
  let mounts = 0
  let mounting: Promise<() => Promise<void>> | undefined
  const ok = async <T,>(call: () => Promise<T>): Promise<RemoteResult<T>> => ({ ok: true, value: await call() })
  const ctx = {
    remote: {
      $mount: async () => {
        mounts += 1
        return async () => {}
      },
      gdPractice: {
        getPreferences: () => ok(() => backing.getPreferences()),
        listDecks: () => ok(() => backing.listDecks()),
        reloadDecks: () => ok(() => backing.reloadDecks()),
        getDeckOverview: (deckId: string) => ok(() => backing.getDeckOverview(deckId)),
        getScenarioDetail: (deckId: string, scenarioId: string) =>
          ok(() => backing.getScenarioDetail(deckId, scenarioId)),
        listAttempts: (input: Parameters<GdPracticeApi['listAttempts']>[0]) => ok(() => backing.listAttempts(input)),
        deleteDrillAttempt: (attemptId: string) => ok(() => backing.deleteDrillAttempt(attemptId)),
        followStore: (deckId: string, signal?: AbortSignal) => {
          const iterable = backing.followStore(deckId, signal)
          return { [Symbol.asyncIterator]: () => iterable[Symbol.asyncIterator](), dispose: () => {} }
        },
      },
    },
  } as unknown as Context
  const api = createRemoteApi(ctx, () => {
    mounting ??= ctx.remote.$mount({ package: '@local/dsh-gd-practitioner', descriptors: [] })
    return mounting
  })
  return { api, mountCount: () => mounts }
}
