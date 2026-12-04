/** The Zod mirror keeps the JSON Schemas' structural constraints, including `uniqueItems`. */
import { load } from 'js-yaml'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { A4SheetManifestSchema, ScenarioCardSchema } from '../src/deck/schemas'
import { FIXTURE_DECK } from './helpers/workspace'

async function yamlAt(relativePath: string): Promise<Record<string, unknown>> {
  return load(await readFile(join(FIXTURE_DECK, relativePath), 'utf8')) as Record<string, unknown>
}

describe('JSON Schema mirror parity', () => {
  it('accepts the synthetic fixture card and A4 manifest', async () => {
    expect(ScenarioCardSchema.safeParse(await yamlAt('scenarios/sc-01-opening-summary.yaml')).success).toBe(true)
    expect(A4SheetManifestSchema.safeParse(await yamlAt('a4-sheet.yaml')).success).toBe(true)
  })

  it('rejects duplicate Speaking Card sourceRefs (uniqueItems)', async () => {
    const card = structuredClone(await yamlAt('scenarios/sc-01-opening-summary.yaml'))
    const speakingCards = card.speakingCards as Array<{ sourceRefs: string[] }>
    speakingCards[0]!.sourceRefs = ['main-text', 'main-text']
    const parsed = ScenarioCardSchema.safeParse(card)
    expect(parsed.success).toBe(false)
    if (!parsed.success) {
      expect(parsed.error.issues.some(issue => issue.message.includes('unique'))).toBe(true)
    }
  })

  it('rejects duplicate Scenario Card sourceRefs (uniqueItems)', async () => {
    const card = structuredClone(await yamlAt('scenarios/sc-02-challenge-assumption.yaml'))
    card.sourceRefs = ['main-text', 'main-text']
    const parsed = ScenarioCardSchema.safeParse(card)
    expect(parsed.success).toBe(false)
    if (!parsed.success) {
      expect(parsed.error.issues.some(issue => issue.message.includes('unique'))).toBe(true)
    }
  })

  it('rejects duplicate A4 speakingCardIds (uniqueItems)', async () => {
    const manifest = structuredClone(await yamlAt('a4-sheet.yaml'))
    const sections = manifest.sections as Array<{ speakingCardIds: string[] }>
    sections[0]!.speakingCardIds = ['sc-01-open-frame', 'sc-01-open-frame']
    const parsed = A4SheetManifestSchema.safeParse(manifest)
    expect(parsed.success).toBe(false)
    if (!parsed.success) {
      expect(parsed.error.issues.some(issue => issue.message.includes('unique'))).toBe(true)
    }
  })
})
