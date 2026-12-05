/**
 * Coach Agent configuration, shared by the plugin row and the runner that
 * assembles one Coach Session per Drill Attempt.
 */

/** Explicit model route for the Coach Agent; omitted, it inherits the host route. */
export interface CoachModelConfig {
  provider: string
  model: string
  reasoningEffort?: string
  maxTokens?: number
}

/** Language of Coach Agent commentary. */
export type CoachCommentLanguage = 'zh-en' | 'en'

/** Everything the Coach Agent needs from the plugin row. */
export interface CoachConfig {
  /** Explicit route; omitted means inherit the host's current selection. */
  model?: CoachModelConfig
  /** Language the coach writes commentary in. */
  commentLanguage: CoachCommentLanguage
}
