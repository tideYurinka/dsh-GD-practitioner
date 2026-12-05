/**
 * Non-blocking voice status strip: what the drill needs before it can listen,
 * one click away, with the provider roster and a plain keyboard fallback.
 * It lives in the view's top bar so a browser permission prompt never lands in
 * the middle of a timed response.
 */
import type { DrillTranslate } from '../remote-port.js'
import type { VoiceRuntime } from './useVoiceRuntime.js'
import styles from './Voice.module.css'

/** Props of the status strip. */
export interface VoiceStatusBarProps {
  voice: VoiceRuntime
  t: DrillTranslate
}

/** One-line copy per status kind; the buttons below carry the action. */
const MESSAGES: Record<VoiceRuntime['status']['kind'], string> = {
  ready: 'voice.ready',
  'no-speech': 'voice.noSpeech',
  'no-provider': 'voice.noProvider',
  'provider-unready': 'voice.providerUnready',
  'mic-denied': 'voice.micDenied',
  'mic-unsupported': 'voice.micUnsupported',
  'mic-prompt': 'voice.micPrompt',
  'speech-error': 'voice.speechError',
}

/**
 * Render the strip.
 * @param props - the voice runtime and the view's translate seat.
 */
export function VoiceStatusBar({ voice, t }: VoiceStatusBarProps) {
  const { status } = voice
  const provider = status.providers.find(item => item.id === status.providerId)
  const message = status.kind === 'provider-unready' && provider !== undefined
    ? t(MESSAGES[status.kind], { provider: provider.name })
    : t(MESSAGES[status.kind])

  return (
    <div
      className={styles.strip}
      data-testid="gd-voice-status"
      data-kind={status.kind}
      data-mode={status.mode}
      role="status"
    >
      <span className={styles.dot} data-mode={status.mode} aria-hidden="true" />
      <span className={styles.message}>{message}</span>

      {status.providers.length === 0
        ? null
        : (
          <label className={styles.provider}>
            {t('voice.providerLabel')}
            <select
              className={styles.providerSelect}
              aria-label={t('voice.providerLabel')}
              value={status.providerId ?? ''}
              onChange={(event) => { voice.selectProvider(event.target.value) }}
            >
              {status.providers.map(item => (
                <option key={item.id} value={item.id}>
                  {item.usable ? item.name : t('voice.providerNeedsSetup', { provider: item.name })}
                </option>
              ))}
            </select>
          </label>
        )}

      {status.canRequestMic
        ? <button type="button" className={styles.action} onClick={voice.authorizeMic}>{t('voice.allowMic')}</button>
        : null}

      {status.prepareProviderId === null
        ? null
        : <button type="button" className={styles.action} onClick={voice.prepareProvider}>{t('voice.prepareModel')}</button>}

      {status.mode === 'voice'
        ? <button type="button" className={styles.link} onClick={voice.useKeyboardOnly}>{t('voice.keyboardOnly')}</button>
        : status.canUseVoice
          ? <button type="button" className={styles.link} onClick={voice.useVoice}>{t('voice.useVoice')}</button>
          : null}

      <button type="button" className={styles.link} onClick={voice.refresh}>{t('voice.refresh')}</button>
    </div>
  )
}
