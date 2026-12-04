/**
 * Pre-flight voice readiness for the Scenario Drill view: microphone
 * permission, DSH's official speech provider roster, preparation guidance, and
 * the automatic keyboard fallback. Keeping this in one module leaves the view
 * itself focused on deck browsing and the drill hand-off.
 */
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { SpeechCatalog } from '@deepseek-ai/dsh-experimental-api-speech-to-text/types'
import type {
  SpeechPreparationState,
  SpeechProviderId,
  SpeechProviderView,
} from '@deepseek-ai/dsh-experimental-speech-to-text/types'
import type { AudioCapturePort, MicStatus } from './audio'
import type { DrillVoice } from './DrillWorkspace'
import { NS } from './locale'
import type { SpeechPort } from './speech'
import styles from './ScenarioDrillView.module.css'

/** Coarse resource state; one map keeps readiness, actions, and copy aligned. */
type PreparationState =
  | { kind: 'ready' }
  | { kind: 'idle' }
  | { kind: 'working'; percent?: number }
  | { kind: 'failed' }

function preparationStateOf(preparation: SpeechPreparationState | undefined): PreparationState {
  if (preparation === undefined) return { kind: 'idle' }
  switch (preparation.phase) {
    case 'ready':
    case 'standby':
    case 'waking':
      return { kind: 'ready' }
    case 'downloading': {
      const percent = preparation.totalBytes !== undefined && preparation.totalBytes > 0
        ? Math.min(100, Math.round((preparation.completedBytes / preparation.totalBytes) * 100))
        : undefined
      return percent === undefined ? { kind: 'working' } : { kind: 'working', percent }
    }
    case 'checking':
    case 'loading':
    case 'cancelling':
      return { kind: 'working' }
    case 'failed':
      return { kind: 'failed' }
    case 'unprepared':
    case 'cancelled':
      return { kind: 'idle' }
  }
}

/** Everything the view needs to render the status bar and pick a drill voice. */
export interface VoiceInputController {
  providers: readonly SpeechProviderView[]
  providerId: string | undefined
  mode: 'voice' | 'keyboard'
  status: string
  /** Voice ports for the active drill, or undefined in pure-keyboard mode. */
  active: DrillVoice | undefined
  showAllowMicrophone: boolean
  showPrepare: boolean
  showCancelPreparation: boolean
  showModeToggle: boolean
  selectProvider: (providerId: string) => void
  allowMicrophone: () => void
  prepare: () => void
  cancelPreparation: () => void
  toggleMode: () => void
  degrade: (reason: 'permission' | 'unavailable') => void
}

export interface UseVoiceInputOptions {
  speech?: SpeechPort
  audio?: AudioCapturePort
  preferredProviderId?: string
  t: PropsLocale<typeof NS>['t']
}

/**
 * Probe the microphone and the official speech stack once, then keep the
 * provider roster fresh through `ctx.remote.speech.follow`.
 *
 * @param options - speech/audio ports, the plugin's provider preference, and translator.
 * @returns readiness state plus the callbacks the status bar invokes.
 */
export function useVoiceInput({
  speech,
  audio,
  preferredProviderId,
  t,
}: UseVoiceInputOptions): VoiceInputController {
  const [micStatus, setMicStatus] = useState<MicStatus | undefined>()
  const [catalog, setCatalog] = useState<SpeechCatalog | undefined>()
  const [speechUnavailable, setSpeechUnavailable] = useState(false)
  const [selectedProviderId, setSelectedProviderId] = useState<string | undefined>()
  const [keyboardOnly, setKeyboardOnly] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (audio === undefined) {
      setMicStatus('unavailable')
      return
    }
    let live = true
    setMicStatus(undefined)
    audio.probe()
      .then((status) => { if (live) setMicStatus(status) })
      .catch(() => { if (live) setMicStatus('unavailable') })
    return () => { live = false }
  }, [audio])

  useEffect(() => {
    if (speech === undefined) {
      setSpeechUnavailable(true)
      return
    }
    let live = true
    speech.catalog()
      .then((next) => {
        if (!live) return
        setCatalog(next)
        setSpeechUnavailable(false)
      })
      .catch(() => {
        if (live) setSpeechUnavailable(true)
      })
    const dispose = speech.follow((next) => {
      if (!live) return
      setCatalog(next)
      setSpeechUnavailable(false)
    })
    return () => {
      live = false
      dispose()
    }
  }, [speech])

  const providers = catalog?.providers ?? []
  const preferred = selectedProviderId ?? preferredProviderId
  const provider = providers.find(candidate => candidate.id === preferred)
    ?? providers.find(candidate => candidate.id === catalog?.selection.providerId)
    ?? providers[0]
  const preparation = preparationStateOf(provider?.preparation)
  const providerReady = preparation.kind === 'ready'
  const voiceAvailable = speech !== undefined
    && !speechUnavailable
    && provider !== undefined
    && providerReady
    && micStatus === 'ready'
  const mode: 'voice' | 'keyboard' = voiceAvailable && !keyboardOnly ? 'voice' : 'keyboard'
  const preparing = busy || preparation.kind === 'working'

  const selectProvider = (providerId: string): void => {
    setSelectedProviderId(providerId)
    if (speech === undefined) return
    void speech.configure({ providerId: providerId as SpeechProviderId }).catch(() => undefined)
  }

  const requestMicrophone = async (): Promise<void> => {
    if (audio === undefined) return
    setBusy(true)
    try {
      setMicStatus(await audio.request())
    } catch {
      setMicStatus('unavailable')
    } finally {
      setBusy(false)
    }
  }

  const refreshCatalog = async (): Promise<void> => {
    if (speech === undefined) return
    try {
      setCatalog(await speech.catalog())
      setSpeechUnavailable(false)
    } catch {
      setSpeechUnavailable(true)
    }
  }

  const prepareProvider = async (): Promise<void> => {
    if (speech === undefined || provider === undefined) return
    setBusy(true)
    try {
      await speech.prepare(provider.id)
      await refreshCatalog()
    } catch {
      setSpeechUnavailable(true)
    } finally {
      setBusy(false)
    }
  }

  const cancelPreparation = async (): Promise<void> => {
    if (speech === undefined || provider === undefined) return
    setBusy(true)
    try {
      await speech.cancelPreparation(provider.id)
      await refreshCatalog()
    } catch {
      setSpeechUnavailable(true)
    } finally {
      setBusy(false)
    }
  }

  const degrade = (reason: 'permission' | 'unavailable'): void => {
    // The mic state alone falls back to keyboard and recovers automatically
    // after a successful re-authorization; the explicit toggle stays separate.
    setMicStatus(reason === 'permission' ? 'denied' : 'unavailable')
  }

  let status: string
  if (speech === undefined || speechUnavailable) status = t('voice.unavailable')
  else if (catalog === undefined || micStatus === undefined) status = t('voice.probing')
  else if (providers.length === 0) status = t('voice.unavailable')
  else if (micStatus === 'unavailable') status = t('voice.micUnavailable')
  else if (micStatus === 'denied') status = t('voice.micDenied')
  else if (micStatus === 'prompt') status = t('voice.micPrompt')
  else if (!providerReady) {
    if (preparation.kind === 'working') {
      status = preparation.percent === undefined
        ? t('voice.preparing')
        : t('voice.downloading', { percent: preparation.percent })
    } else if (preparation.kind === 'failed') {
      status = t('voice.prepareFailed')
    } else {
      status = t('voice.notPrepared')
    }
  } else if (keyboardOnly) status = t('voice.keyboard')
  else status = t('voice.ready')

  const speechReady = speech !== undefined && !speechUnavailable && providers.length > 0
  const active = mode === 'voice' && speech !== undefined && audio !== undefined && provider !== undefined
    ? { speech, audio, providerId: provider.id, maxDurationSeconds: catalog?.maxDurationSeconds }
    : undefined

  return {
    providers,
    providerId: provider?.id,
    mode,
    status,
    active,
    showAllowMicrophone: speechReady && (micStatus === 'prompt' || micStatus === 'denied'),
    showPrepare: speechReady && !providerReady && !preparing,
    showCancelPreparation: speechReady && !providerReady && preparing,
    showModeToggle: speechReady && providerReady && voiceAvailable,
    allowMicrophone: () => { void requestMicrophone() },
    prepare: () => { void prepareProvider() },
    cancelPreparation: () => { void cancelPreparation() },
    toggleMode: () => { setKeyboardOnly(current => !current) },
    degrade,
    selectProvider,
  }
}

/**
 * The non-blocking top strip: provider selection plus whichever recovery the
 * current readiness state needs (allow mic, prepare model, or keyboard mode).
 */
export function VoiceStatusBar({
  controller,
  t,
}: {
  controller: VoiceInputController
  t: PropsLocale<typeof NS>['t']
}): ReactNode {
  const selectable = controller.providers.length > 0
  return (
    <div className={styles.voiceBar} data-testid="gd-voice-status" data-mode={controller.mode}>
      <span className={styles.voiceLabel}>{t('voice.label')}</span>
      {selectable
        ? (
          <>
            <label className={styles.voiceLabel} htmlFor="gd-voice-provider">{t('voice.provider')}</label>
            <select
              id="gd-voice-provider"
              className={styles.deckSelect}
              value={controller.providerId ?? ''}
              onChange={(event) => { controller.selectProvider(event.target.value) }}
            >
              {controller.providers.map(candidate => (
                <option key={candidate.id} value={candidate.id}>{candidate.name}</option>
              ))}
            </select>
          </>
        )
        : null}
      <span className={styles.voiceState} role="status">{controller.status}</span>
      {controller.showAllowMicrophone
        ? (
          <button
            type="button"
            className={styles.voiceAction}
            data-testid="gd-mic-allow"
            onClick={controller.allowMicrophone}
          >
            {t('voice.allow')}
          </button>
        )
        : null}
      {controller.showPrepare
        ? (
          <button
            type="button"
            className={styles.voiceAction}
            data-testid="gd-voice-prepare"
            onClick={controller.prepare}
          >
            {t('voice.prepare')}
          </button>
        )
        : null}
      {controller.showCancelPreparation
        ? (
          <button
            type="button"
            className={styles.voiceAction}
            data-testid="gd-voice-cancel"
            onClick={controller.cancelPreparation}
          >
            {t('voice.cancelPrepare')}
          </button>
        )
        : null}
      {controller.showModeToggle
        ? (
          <button
            type="button"
            className={styles.voiceAction}
            data-testid="gd-voice-toggle"
            onClick={controller.toggleMode}
          >
            {controller.mode === 'voice' ? t('voice.useKeyboard') : t('voice.useVoice')}
          </button>
        )
        : null}
    </div>
  )
}
