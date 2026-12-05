/**
 * Progressive two-level Speaking Card drawer. It stays collapsed until the
 * reader opens it, so hints never spoil comprehension; opening it is pure local
 * disclosure and cannot touch the drill clock or move the action dock, because
 * it lives entirely inside the scrollable content pane.
 */
import { useState } from 'react'

import type { SpeakingCardView } from '../../shared/contract.js'
import styles from './DrillWorkspace.module.css'
import type { DrillTranslate } from '../remote-port.js'

/** Props of the drawer. */
export interface SpeakingCardDrawerProps {
  cards: readonly SpeakingCardView[]
  t: DrillTranslate
}

/** One card's Level 1 outline plus its optional Level 2 practice script. */
function CardRow({ card, t }: { card: SpeakingCardView; t: DrillTranslate }) {
  const [openSourceIds, setOpenSourceIds] = useState<ReadonlySet<string>>(() => new Set())
  const [scriptOpen, setScriptOpen] = useState(false)
  const lookupRefs = card.sourceRefs.filter(ref => openSourceIds.has(ref.id))

  const toggleSource = (id: string): void => {
    setOpenSourceIds((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <li className={styles.card} data-testid="gd-speaking-card">
      <header className={styles.cardHeader}>
        <span className={styles.moveType}>{card.moveType}</span>
        <ul className={styles.tags}>
          {card.sourceRefs.map(ref => (
            <li key={ref.id}>
              {ref.kind === 'external'
                ? (
                  <button
                    type="button"
                    className={styles.tagButton}
                    data-testid="gd-source-tag"
                    aria-expanded={openSourceIds.has(ref.id)}
                    aria-label={ref.label}
                    onClick={() => { toggleSource(ref.id) }}
                  >
                    {`[${ref.tag}]`}
                  </button>
                )
                : <span className={styles.tag} title={ref.label}>{`[${ref.tag}]`}</span>}
            </li>
          ))}
        </ul>
        {card.includedInA4
          ? <span className={styles.a4Badge} data-testid="gd-a4-badge">{t('detail.a4')}</span>
          : null}
      </header>

      <p className={styles.whenToUse}>{card.whenToUse}</p>

      {lookupRefs.map(ref => (
        <p key={ref.id} className={styles.sourceDetail} data-testid="gd-source-detail">
          <span className={styles.sourceLabel}>{ref.label}</span>
          {ref.spokenCitation === undefined
            ? null
            : <span>{t('cards.citation', { citation: ref.spokenCitation })}</span>}
          {ref.a4Legend === undefined
            ? null
            : <span>{t('cards.legend', { legend: ref.a4Legend })}</span>}
        </p>
      ))}

      <h4 className={styles.cardSubtitle}>{t('detail.outline')}</h4>
      <ul className={styles.outline}>
        {card.examOutline.map((line, index) => (
          <li key={`${String(index)}-${line}`}>{line}</li>
        ))}
      </ul>

      <button
        type="button"
        className={styles.scriptToggle}
        aria-expanded={scriptOpen}
        onClick={() => { setScriptOpen(open => !open) }}
      >
        {t('detail.practiceScript')}
      </button>
      {scriptOpen
        ? (
          <>
            <p className={styles.paragraph}>{card.practiceScript.text}</p>
            <p className={styles.muted}>
              {t('detail.seconds', { seconds: card.practiceScript.estimatedSeconds })}
            </p>
          </>
        )
        : null}
    </li>
  )
}

/**
 * Render the Speaking Card drawer for one scenario card.
 * @param props - the scenario's cards and the translate seat.
 */
export function SpeakingCardDrawer({ cards, t }: SpeakingCardDrawerProps) {
  const [open, setOpen] = useState(false)

  return (
    <section className={styles.drawer} data-testid="gd-cards">
      <button
        type="button"
        className={styles.drawerToggle}
        aria-expanded={open}
        onClick={() => { setOpen(current => !current) }}
      >
        {t('detail.speakingCards')}
        <span className={styles.cardCount}>{cards.length}</span>
      </button>
      {open
        ? (
          <ul className={styles.cardList}>
            {cards.map(card => <CardRow key={card.id} card={card} t={t} />)}
          </ul>
        )
        : null}
    </section>
  )
}
