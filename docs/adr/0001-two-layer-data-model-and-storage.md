# Two-layer data model: read-only per-scenario YAML and DSH storageDomain

We split exam preparation content and runtime practice state into two storage layers: static **Scenario Decks** live as gitignored YAML files under `local-prep/<deck-id>/` (`deck.yaml`, one `scenarios/<scenario-id>.yaml` per Scenario Card embedding its Speaking Cards, and an optional `a4-sheet.yaml` manifest for single-sided A4 layout), while runtime **Drill Attempts** live in DSH's `ctx.storageDomain` keyed by `(deckId, scenarioId)`. Follow-up Q&A messages remain in the DSH native Session referenced by `sessionId` rather than being duplicated in `DrillAttempt`, and scenario-level summary statistics are derived in memory from `DrillAttempt` records rather than persisted in a separate table.

## Considered Options

- **Store Scenario Cards inside DSH `storageDomain`**: rejected because multi-model preparation agents and human reviewers need to generate, diff, and hand-edit cards directly on disk before the plugin even exists, and exam materials must stay strictly inside gitignored `local-prep/`.
- **Multi-to-many Speaking Card pool + per-card `selectedForA4` booleans**: rejected because Speaking Cards are tailored to a scenario's latest turn, cross-file IDs increase agent authoring errors, and iterating on a single-sided A4 sheet is far easier when ordering and sectioning live in one `a4-sheet.yaml` file.
- **Duplicate follow-up messages and aggregated stats in `DrillAttempt` tables**: rejected to avoid dual-write drift against DSH's native Session log and already-in-memory `storageDomain` tables.

## Consequences

- Multi-agent preparation runs can write `scenarios/<scenario-id>.yaml` files in parallel without merge conflicts, and the DSH plugin loads the exact same YAML files via `ctx.fs` against a shared Zod/JSON Schema with zero format conversion.
- Because users may edit or delete local YAML cards between practice runs, each `DrillAttempt` captures a lightweight immutable `scenarioSnapshot` (`title`, `stage`, `latestTurnText`) so historical attempts remain legible and orphaned attempts never break the UI.
- `SpeakingCard.practiceScript` stays physically isolated from A4 export, while `SpeakingCard.whenToUse` and `SpeakingCard.examOutline` compile together onto the A4 sheet via `a4-sheet.yaml`.
