/**
 * The one way this bundle turns a thrown value into text a learner or an Agent
 * can read. Both halves of the plugin report failures, and they must phrase the
 * same failure the same way.
 */

/** Message of one thrown value, whatever it is. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
