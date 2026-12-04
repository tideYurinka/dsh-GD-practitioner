/** CJK detection for the English-only strict exam language gate. */
const CJK_PATTERN = /[\u2E80-\u2FFF\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF]/u

/**
 * Find the first CJK character in a deck file.
 * @param text - raw YAML text.
 * @returns the offending character, or undefined for CJK-free content.
 */
export function findCjkCharacter(text: string): string | undefined {
  return CJK_PATTERN.exec(text)?.[0]
}
