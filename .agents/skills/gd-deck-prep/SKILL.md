---
name: gd-deck-prep
description: Prepare, expand, revise, validate, or A4-compile a Group Discussion Scenario Deck and Speaking Cards in local-prep/<deck-id>/. Use when bootstrapping a pilot or full Scenario Deck from exam materials, adding or rewriting Scenario Cards or Speaking Cards, changing focusSourceId, or curating and compiling a single-sided A4 Exam Outline sheet.
---

# Group Discussion Scenario Deck Preparation

Orchestrates heterogeneous models to build or incrementally update a static **Scenario Deck** (`local-prep/<deck-id>/`) conforming to `GLOSSARY.md` and `schemas/*.schema.json`.

## Hard Guardrails

1. **Zero exam leakage**: Write all exam-derived matrices, YAML cards, previews, and scratch files exclusively inside gitignored `local-prep/<deck-id>/`. Keep tracked repository files, commits, and GitHub issues 100% free of exam text, topic nouns, source titles, and author names. Run `python3 .agents/skills/gd-deck-prep/scripts/check_desensitization.py` after any tracked file change.
2. **Single data contract**: Author `deck.yaml`, `scenarios/*.yaml`, and `a4-sheet.yaml` strictly against `schemas/*.schema.json` and `references/card-and-a4-spec.md` so the DSH Scenario Drill plugin loads them with zero conversion.

## Step 0 — Preflight State & Model-Pool Scan (Run Every Time)

Before generating or editing anything, inspect the workspace and live model channels:

1. **Scan exam inputs & existing deck state**:
   - Inspect `exam sources/` for current instructions, rubric, and reading packet. Read `exam sources/past exams/` task sheets **solely** for official Stage 2 question phrasing—never simulate past-exam topics unless asked.
   - Inspect `local-prep/` for existing `<deck-id>/` folders, handoff notes (e.g. `local-prep/pilot/qa-notes.md`), `deck.yaml` (`focusSourceId`, `sourceCatalog[].tag`), `stage-a-matrix.*`, `scenarios/*.yaml`, and `a4-sheet.yaml`.
2. **Probe available heterogeneous models & channels**:
   - Dynamically discover **all** live model-dispatch channels in the current environment (without hardcoding model IDs or echoing secrets) and combine them rather than stopping at the first channel found:
     - Host multi-agent or model-pinned subagent tools (such as an active swarm roster or model-selectable subagents);
     - Connected MCP model-runner tools;
     - Configured OpenAI-compatible or provider HTTP endpoints in local environment configs.
   - **Judge–generator separation**: Keep the Lead Orchestrator's own model **out of the Stage B/C pool** whenever `>= 3` other model families are reachable to avoid Stage D self-preference bias (include it only when `< 3` families exist, or fall back to persona-isolated subagents when single-model).
   - **Shared-board isolation**: On channels where briefs or replies share a public board/thread, pass isolated file-path pointers under `local-prep/<deck-id>/.work/` rather than posting source texts or card drafts on the board, and clean up spawned agents once outputs land.
3. **Select workflow branch**:
   - `local-prep/<deck-id>/deck.yaml` absent → **Branch A (Bootstrap Pilot or Full Deck)**.
   - `local-prep/<deck-id>/deck.yaml` present → **Branch B (Incremental Revise, Add Cards, or Re-compile A4)**.

**Completion criterion**: Report active branch (`A` or `B`), target `local-prep/<deck-id>/`, resolved `focusSourceId`, existing card/tag counts, and the discovered model roster in 5–8 lines before dispatching generation.

## Branch A — Bootstrap Pilot or Full Deck

1. **Stage A — Packet Deconstruction & External References** (`references/prompts-stage-a-b.md`):
   - Write `local-prep/<deck-id>/stage-a-matrix.yaml` mapping each packet text (`[M]`, `[A]`..`[E]`) to `supportedClaims`, `unverifiedOrOpinionTraps`, and `genreAndScopeLimits`.
   - Web-verify `5–8` authoritative `External Reference` items; write `deck.yaml` with static zero-conversion `sourceCatalog[].tag` (`"M"`, `"A"`..`"E"` matching packet filenames; `"1"`..`"8"` for external refs with `spokenCitation`, `a4Legend`, `verificationNote`).
2. **Stage B — Information-Isolated Peer Scenarios** (`references/prompts-stage-a-b.md`):
   - Dispatch heterogeneous models across the **4 Peer Personas**: Band 2 hesitant/vague (`~25%`), Band 3 fact-dumping/misreading (`~40%`), Band 4–5a single-source assertive (`~15%`)—each fed `Main Text` + single assigned source only—and Band 4–5b cross-packet prepared (`~20%`, fed `Main Text` + assigned source + Stage A executive summaries of remaining packet texts).
   - Deduplicate candidates, include Stage 1 opening summary (`core`), `focusSourceId` core evaluations, peer/cross turns, Stage 1→2 time transition (`cross`), and Stage 2 unseen extension archetypes (`open`), and calibrate `likelihood (1–5)`.
3. **Stage C — Single-Card Cross-Family Blind Bidding** (`references/prompts-stage-c-d.md`):
   - Dispatch **1 request = 1 `SpeakingCard`** (`1 scenario × 1 distinct snake_case moveType × 1 model family`) in parallel (`max_tokens >= 8192`, `16384` for heavy reasoning models).
   - Inject: (a) ban on token-by-token word counting in reasoning, (b) `YOUR ASSIGNED SOURCE: [<focusTag>]` lock, and (c) Stage A fact boundaries for `card.sourceRefs`. Pair every scenario citing an `external` source with ≥1 pure in-packet fallback card.
4. **Stage D — Rubric Red-Team, Validation & A4 Compilation** (`references/prompts-stage-c-d.md`, `references/card-and-a4-spec.md`):
   - Rewrite winning bids in one Orchestrator pass into **Style A** (`@ <trigger> → [<sym>] <action>` + flat `examOutline: string[]`) and **Style 3A** (short single-idea spoken sentences, zero em-dashes, varied fact/opinion cues, Orchestrator-judged pacing `estimatedSeconds <= 150`).
   - Run `python3 .agents/skills/gd-deck-prep/scripts/validate_deck.py local-prep/<deck-id>` until `0 hard errors`, curate `a4-sheet.yaml` with the user, and run `python3 .agents/skills/gd-deck-prep/scripts/compile_a4.py local-prep/<deck-id>`.

**Completion criterion**: `validate_deck.py` exits `0`, `a4-preview.md` is compiled with its filtered static external-reference legend, and all outputs reside inside `local-prep/<deck-id>/`.

## Branch B — Incremental Revise, Add Cards, or Re-compile A4

1. **Preserve static tags & scenario IDs**:
   - Keep every existing `deck.yaml.sourceCatalog[].tag` unchanged so `[A]`..`[E]` and `[1]`..`[k]` references never shift; assign new external refs `max(existing numeric tags) + 1`.
   - Keep existing `ScenarioCard.id` slugs unchanged so DSH `storageDomain` `DrillAttempt` records keyed by `(deckId, scenarioId)` remain linked. If `focusSourceId` changes, update `assigned_source` / `peer_source` in `deck.yaml` without altering letter tags.
2. **Run targeted stages only**:
   - Reuse `stage-a-matrix.yaml`; run Stage B/C/D exclusively on added or revised scenarios/cards while keeping sibling `moveType` slugs distinct.
3. **Re-sequence, validate & re-compile**:
   - Ensure `ScenarioCard.order` forms `1..N`, run `validate_deck.py local-prep/<deck-id>` to `0 hard errors`, update `a4-sheet.yaml` if needed, and re-run `compile_a4.py`.

**Completion criterion**: Existing `sourceCatalog[].tag` codes and `ScenarioCard.id` slugs preserved, `validate_deck.py` exits `0`, and `a4-preview.md` updated.

## Read Next

| Task | File |
|---|---|
| YAML contract, `[M]`/`[A]`.. + `[1]`/`[2]`.. tags, Style A & Style 3A rules, hard vs soft gates, synthetic exemplar | `references/card-and-a4-spec.md` |
| Stage A matrix schema, external reference verification, Stage B 4-persona prompts, deck sizing benchmarks | `references/prompts-stage-a-b.md` |
| Stage C single-card blind-bid prompt, Stage D 6-point red-team prompt, 6 pilot anti-pattern fixes | `references/prompts-stage-c-d.md` |
| Shared JSON Schemas | `schemas/deck.schema.json`, `schemas/scenario-card.schema.json`, `schemas/a4-sheet.schema.json` |
| Validator, A4 compiler, and git desensitization check | `scripts/validate_deck.py`, `scripts/compile_a4.py`, `scripts/check_desensitization.py` |
