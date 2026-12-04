/**
 * Personal review note for one Drill Attempt. Notes live only in the storage
 * domain, so editing them never touches the read-only deck YAML.
 */
import { useCallback, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { MAX_ATTEMPT_NOTE_CHARS } from '../attempt/model'
import type { GdPracticeApi } from './api'
import { NS } from './locale'

/** Save progress surfaced next to the note editor. */
export type NoteStatus = 'idle' | 'saving' | 'saved' | 'error'

export interface AttemptNote {
  note: string
  status: NoteStatus
  error: string | undefined
  /** Replace the editor body with the stored note, e.g. after a cold read. */
  load: (note: string) => void
  setNote: (text: string) => void
  save: () => Promise<void>
}

/**
 * Edit and persist one attempt's review note.
 *
 * @param options - data port, attempt identity, and translator.
 * @returns the note body, its save status, and the editing actions.
 */
export function useAttemptNote({ api, attemptId, t }: {
  api: GdPracticeApi
  attemptId: string | undefined
  t: PropsLocale<typeof NS>['t']
}): AttemptNote {
  const [note, setNote] = useState('')
  const [status, setStatus] = useState<NoteStatus>('idle')
  const [error, setError] = useState<string | undefined>()

  const load = useCallback((value: string): void => {
    setNote(value)
    setStatus('idle')
    setError(undefined)
  }, [])

  const setNoteText = useCallback((text: string): void => {
    setNote(text)
    setStatus('idle')
    setError(undefined)
  }, [])

  const save = useCallback(async (): Promise<void> => {
    if (attemptId === undefined) return
    if (note.length > MAX_ATTEMPT_NOTE_CHARS) {
      setError(t('note.limit', { max: MAX_ATTEMPT_NOTE_CHARS }))
      setStatus('error')
      return
    }
    setStatus('saving')
    setError(undefined)
    try {
      await api.updateAttemptNote(attemptId, note)
      setStatus('saved')
    } catch {
      setStatus('error')
      setError(t('note.failed'))
    }
  }, [api, attemptId, note, t])

  return { note, status, error, load, setNote: setNoteText, save }
}
