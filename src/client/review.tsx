/**
 * Block renderer for the Coach review. The stream publishes plain Markdown
 * without a fence after each delta, so rendering the already-accumulated text
 * in stable blocks is what keeps the panel from flickering between frames.
 */
import type { ReactNode } from 'react'
import styles from './ScenarioDrillView.module.css'

export type ReviewBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'bullet'; text: string }
  | { kind: 'paragraph'; text: string }

const HEADING = /^(#{1,6})\s+(.*)$/
const BULLET = /^\s*[-*]\s+(.*)$/
const FENCE = /^\s*```/

/** Split review Markdown into the blocks the panel renders. */
export function reviewBlocks(markdown: string): ReviewBlock[] {
  const blocks: ReviewBlock[] = []
  let paragraph: string[] = []
  const flush = (): void => {
    if (paragraph.length === 0) return
    blocks.push({ kind: 'paragraph', text: paragraph.join(' ') })
    paragraph = []
  }
  for (const raw of markdown.split('\n')) {
    const line = raw.trimEnd()
    if (line.trim() === '') {
      flush()
      continue
    }
    if (FENCE.test(line)) {
      flush()
      continue
    }
    const heading = HEADING.exec(line)
    if (heading !== null) {
      flush()
      blocks.push({ kind: 'heading', level: (heading[1] ?? '').length, text: (heading[2] ?? '').trim() })
      continue
    }
    const bullet = BULLET.exec(line)
    if (bullet !== null) {
      flush()
      blocks.push({ kind: 'bullet', text: (bullet[1] ?? '').trim() })
      continue
    }
    paragraph.push(line.trim())
  }
  flush()
  return blocks
}

const INLINE_TOKEN = /(\*\*[^*]+\*\*|`[^`]+`)/g

function inline(text: string): ReactNode[] {
  return text
    .split(INLINE_TOKEN)
    .filter(part => part !== '')
    .map((part, index) => {
      if (part.startsWith('**') && part.endsWith('**')) {
        return <strong key={index}>{part.slice(2, -2)}</strong>
      }
      if (part.startsWith('`') && part.endsWith('`')) {
        return <code key={index} className={styles.reviewCode}>{part.slice(1, -1)}</code>
      }
      return <span key={index}>{part}</span>
    })
}

export function ReviewMarkdown({ markdown }: { markdown: string }): ReactNode {
  return (
    <div className={styles.reviewBody} data-testid="gd-review">
      {reviewBlocks(markdown).map((block, index) => {
        switch (block.kind) {
          case 'heading':
            return block.level <= 2
              ? <h4 key={index} className={styles.reviewHeading}>{inline(block.text)}</h4>
              : <h5 key={index} className={styles.reviewHeading}>{inline(block.text)}</h5>
          case 'bullet':
            return (
              <ul key={index} className={styles.reviewList}>
                <li>{inline(block.text)}</li>
              </ul>
            )
          case 'paragraph':
            return <p key={index} className={styles.paragraph}>{inline(block.text)}</p>
        }
      })}
    </div>
  )
}
