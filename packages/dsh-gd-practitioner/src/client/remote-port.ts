/**
 * The view's only outer dependency: the `gdPractice` Remote namespace the Host
 * service exposes. Keeping it behind this port lets the component be rendered
 * against a fake in tests, and lets the Host wire change without touching the view.
 */
import type {
  AttemptDetail,
  AttemptStreamEvent,
  DeckCatalog,
  DrillAttempt,
  DrillAttemptSummary,
  DrillStoreEvent,
  DrillSubmissionInput,
  FollowUpStreamEvent,
  PracticePreferences,
  ScenarioDetail,
} from '../shared/contract.js'

/** Failure a Remote call settles with. */
export interface RemoteFailureLike {
  readonly message: string
}

/** Result shape of one Remote call, as the DSH Remote carrier reports it. */
export type RemoteResultLike<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: RemoteFailureLike }

/** Operations the Scenario Drill view consumes. */
export interface GdPracticePort {
  /** Decks under the Session's workspace root; a relative decks root anchors there. */
  listDecks(sessionId?: string): Promise<RemoteResultLike<DeckCatalog>>
  reloadDecks(sessionId?: string): Promise<RemoteResultLike<DeckCatalog>>
  getScenarioDetail(
    deckId: string,
    scenarioId: string,
    sessionId?: string,
  ): Promise<RemoteResultLike<ScenarioDetail | null>>
  getPreferences(): Promise<RemoteResultLike<PracticePreferences>>
  submitDrillAttempt(
    deckId: string,
    submission: DrillSubmissionInput,
    parentSessionId: string | undefined,
  ): Promise<RemoteResultLike<DrillAttempt>>
  retryDrillAttempt(attemptId: string, sessionId?: string): Promise<RemoteResultLike<DrillAttempt>>
  /** Follow one attempt's review; dropping the signal never stops the Host's evaluation. */
  followAttemptStream(attemptId: string, signal: AbortSignal): AsyncIterable<AttemptStreamEvent>
  /** One deck's attempt history, newest first and bounded by the Host. */
  listAttempts(deckId: string, limit?: number): Promise<RemoteResultLike<DrillAttemptSummary[]>>
  /** Remove one attempt record. User-only: the Agent tool never exposes it. */
  deleteDrillAttempt(attemptId: string): Promise<RemoteResultLike<boolean>>
  /** Follow one deck's tree state across every open view. */
  followStore(deckId: string, signal: AbortSignal): AsyncIterable<DrillStoreEvent>
  /** Cold-read one stored attempt with its verdict and prior follow-up conversation. */
  getAttemptDetail(attemptId: string): Promise<RemoteResultLike<AttemptDetail | null>>
  /** Ask one completed attempt a follow-up; dropping the signal never stops the turn. */
  sendFollowUp(attemptId: string, question: string, signal: AbortSignal): AsyncIterable<FollowUpStreamEvent>
  /** Dispose the idle Coach handle of one attempt when its card is left. */
  releaseAttemptHandle(attemptId: string): Promise<RemoteResultLike<void>>
  /** Store one personal review note; the Host caps it at 4000 characters. */
  updateAttemptNote(attemptId: string, note: string): Promise<RemoteResultLike<DrillAttempt>>
}

/**
 * Pick the `gdPractice` namespace off the Client Remote service.
 * @param remote - `ctx.remote`; the namespace exists only while its Host methods are mounted.
 * @returns the namespace, or `undefined` when it is not mounted in this window.
 */
export function resolveGdPracticePort(remote: unknown): GdPracticePort | undefined {
  if (typeof remote !== 'object' || remote === null) return undefined
  const namespace = (remote as Record<string, unknown>)['gdPractice']
  if (typeof namespace !== 'object' || namespace === null) return undefined
  const candidate = namespace as Partial<GdPracticePort>
  const complete = typeof candidate.listDecks === 'function'
    && typeof candidate.reloadDecks === 'function'
    && typeof candidate.getScenarioDetail === 'function'
    && typeof candidate.getPreferences === 'function'
    && typeof candidate.submitDrillAttempt === 'function'
    && typeof candidate.retryDrillAttempt === 'function'
    && typeof candidate.followAttemptStream === 'function'
    && typeof candidate.listAttempts === 'function'
    && typeof candidate.deleteDrillAttempt === 'function'
    && typeof candidate.followStore === 'function'
    && typeof candidate.getAttemptDetail === 'function'
    && typeof candidate.sendFollowUp === 'function'
    && typeof candidate.releaseAttemptHandle === 'function'
    && typeof candidate.updateAttemptNote === 'function'
  return complete ? candidate as GdPracticePort : undefined
}

/** Translate one dictionary key of the `gd` locale namespace. */
export type DrillTranslate = (key: string, params?: Record<string, unknown>) => string
