# Stage C Single-Card Blind Bidding, Stage D Rubric Red-Team & Pilot Anti-Patterns

Operational prompts and pilot-verified safeguards for **Stage C (Single-Card Cross-Family Blind Bidding)** and **Stage D (Six-Point Rubric Red-Team & Style A/3A Rewrite)**.

---

## Stage C — Single-Card Cross-Family Blind Bidding

### Core Execution Rules
1. **Strictly 1 Request = 1 `SpeakingCard`**: Never batch multiple cards with length targets into one reasoning-model call. Dispatch each `(scenario, moveType, bidderModel)` tuple concurrently (`max_tokens: 16384` for heavy reasoning models, `>= 8192` otherwise).
2. **Heterogeneous Assignment**: Assign sibling cards under the same `ScenarioCard` to **different model families** and **distinct `snake_case` `moveType` slugs**.
3. **Dual-Track External Rule**: Whenever a scenario includes one or more `SpeakingCard`s referencing `kind: external` sources, include at least **1 pure in-packet `SpeakingCard`** (`sourceRefs` restricted to `main` / `assigned_source` / `peer_source`) so exam performance never hinges on recalling outside facts.
4. **Fact-Boundary & Ownership Injection**: Inject the Stage A verification blocks for `card.sourceRefs` plus the user's `focusSourceId` ownership banner into every prompt.

### Stage C Single-Card Prompt Template

```markdown
### System
Keep internal reasoning brief (<400 tokens). Do NOT count words one-by-one inside your reasoning—draft natural spoken sentences directly and output ONLY one fenced ```yaml``` block in pure English.

### User
SPEAKER OWNERSHIP LOCK:
- YOUR ASSIGNED SOURCE IS: [{{focusTag}}] (`{{focusSourceId}}` — {{focusSourceLabel}}).
- Teammates hold the other packet sources ({{peerTagsList}}).
- NEVER ask teammates what [{{focusTag}}] says; speak with first-hand authority on [{{focusTag}}] and ask peers about THEIR sources or views.

STAGE A FACT-CHECK BOUNDARIES (for allowed `sourceRefs` ONLY):
{{injectedStageAFactBlocks}}
- CRITICAL: If `latestTurn` repeats an untested hypothesis, speculation, or misread listed under `unverifiedOrOpinionTraps`, do NOT endorse it as proven fact—even when warmly rescuing a hesitant teammate! Credit their topic focus, then gently separate proven data from untested assumption.

SCENARIO CONTEXT:
- Scenario ID: `{{scenarioId}}` | Stage: `{{stage}}` | Perspective: `{{sourcePerspective}}`
- Background: {{background}}
{{#if priorTurns}}- Prior Turn ({{priorSpeaker}}): "{{priorText}}"{{/if}}
- Latest Turn ({{latestSpeaker}}): "{{latestText}}"

CARD BRIEF:
- Assigned `id`: `{{cardId}}`
- Assigned `moveType`: `{{moveType}}`
- Allowed `sourceRefs`: {{allowedSourceRefsJson}} (use ONLY these IDs; zero invented facts)
- Communicative Goal & Pacing Guidance: {{orchestratorCardBriefAndTargetPacing}}

AUTHORING FORMAT (Style A + Style 3A):
1. `whenToUse`: single-line telegraphic cue `"@ <trigger> → [+]/[?]/[~]/[=] <action>"`, zero first-person pronouns (`I/my/me/we/our` or lowercase `us`).
2. `examOutline`: YAML list of double-quoted telegraphic strings (`>= 1` line) using exact zero-conversion tags (`[M]`, `[A]`..`[E]`, and numeric `[1]`.. if `external` is in `sourceRefs`), operators (`→`, `≠`, `vs`), and optional prefixes (`FACT`, `LIMIT`, `LOOPHOLE`, `TERM`, `OPIN`, `BRIDGE`, `=> Ask:`). Zero first-person pronouns or full conversational sentences.
3. `practiceScript`:
   - `text`: natural B2+/C1 engineering student spoken English in short, single-idea sentences so undergraduate classmates follow on first hearing. Zero em-dashes (`—` or `--`). Explain any technical/semi-technical term in a simple plain-English clause or `"That means..."` follow-up sentence. Explicitly distinguish empirical fact from personal opinion.
   - `estimatedSeconds`: integer `<= 150` matching natural ~125 WPM spoken delivery.

Return YAML with exact keys: `id`, `moveType`, `whenToUse`, `sourceRefs`, `examOutline`, `practiceScript`.
```

---

## Stage D — Six-Point Rubric Red-Team & Orchestrator Polish

Do **not** run multi-round freeform debates between sub-models. Instead, the **Lead Orchestrator** reviews all candidate bids against the 6-point rubric checklist in a single pass, edits/rewrites directly, and runs `scripts/validate_deck.py`:

1. **Direct Turn Engagement**: Does sentence 1 hook onto the exact claim, figure, question, or hesitation in `latestTurn` (rather than delivering a pre-canned monologue)?
2. **Fact vs. Opinion & Premise Accuracy**: Are empirical source facts explicitly separated from author/speaker opinions, and are Stage A `unverifiedOrOpinionTraps` cleanly distinguished rather than echoed as fact?
3. **Listener-Friendly Plain-English Glosses**: Whenever a technical or regulatory term appears, is it explained effortlessly in plain English without nested parenthetical em-dashes (`—` / `--`)?
4. **Authentic Interactive Move & Correct Source Ownership**: Does the turn invite participation, bridge perspectives, or rescue a peer naturally without dominating, while keeping `[<focusTag>]` vs peer source ownership 100% accurate?
5. **Style A Zero-Script Scanability**: Can the speaker glance at `whenToUse` + `examOutline` in `< 2s` and see `[M]`/`[A]`.. + `[1]`/`[2]`.. tags and key numbers immediately, with zero full-sentence scripting?
6. **Style 3A Rhythm & Anti-Cliché Diversification**:
   - Break any dense multi-clause sentence into crisp single-idea spoken sentences;
   - Diversify spoken fact/opinion markers across the deck so adjacent cards never open with identical stock transitions (e.g. `"In terms of hard data..."`);
   - Verify pacing fits the card's communicative role (e.g. `1–2` crisp sentences for a quick `ask_probe` or `time_transition`, `~30–60s` for standard evaluation turns, >60s up to `<= 150s` only when multi-point synthesis genuinely earns the airtime).

---

## Pilot-Validated Multi-Model Defect & Prevention Reference

| Defect Observed in 5-Family Pilot | Root Cause | Built-In Pipeline Guard |
|---|---|---|
| **1. Empty body / exhausted `reasoning_tokens`** | Extended-thinking / heavy reasoning models counted words token-by-token in a loop when batched with tight word windows. | `1 request = 1 card`, `max_tokens: 16384`, explicit system ban on token-by-token word counting, and removal of rigid word-count hard gates. |
| **2. Endorsing unverified premise during peer rescue** | Bidders trying to sound supportive echoed a Band 2 peer's untested speculation as empirical fact without Stage A notes. | Inject Stage A `unverifiedOrOpinionTraps` into every Stage C bid + Stage D item #2 check. |
| **3. Self-source ownership inversion** | Bidder cited data from `focusSourceId` and then asked teammates what that same source said at the end of the turn. | Explicit `YOUR ASSIGNED SOURCE IS: [<focusTag>]` ownership lock in Stage C + Stage D item #4 check. |
| **4. Unquoted `: ` coerced to YAML dict** | Telegraphic prefixes like `FACT [E]: ...` without outer quotes parsed as `{ "FACT [E]": "..." }` instead of `str`. | Require double-quoted strings in YAML output; `validate_deck.py` checks `isinstance(line, str)`. |
| **5. Dropped secondary metadata on single-card retries** | Verbose overlapping schema fields (`angle`, `keywords`, `highlights`) caused partial omissions. | Minimal 6-field `SpeakingCard` contract (`additionalProperties: false`). |
| **6. Repetitive fact/opinion boilerplate** | Independent calls converged on identical stock openers (`"On measured facts..."`) or mislabeled personal proposals as `"untested hypotheses"`. | Stage D holistic pass rotates natural spoken markers across all cards in the deck. |
