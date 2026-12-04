/** One place to render an unknown thrown value as user- or log-facing text. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
