# Stage A & Stage B Orchestration and Prompt Templates

Platform-agnostic instructions and prompt templates for **Stage A (Packet Deconstruction & External Reference Verification)** and **Stage B (Information-Isolated Peer Scenario Generation)**.

---

## Stage A — Packet Deconstruction & External Reference Verification (Lead Orchestrator)

### 1. Read & Map Packet Evidence (`local-prep/<deck-id>/stage-a-matrix.yaml`)
Read the official task sheet, 15-mark rubric (`Content development`, `Interactive skills`, `Language`), `Main Text`, and all packet `Source Texts`. Write `local-prep/<deck-id>/stage-a-matrix.yaml` so Stage B/C agents consume structured fact boundaries without reading leaked cross-sources or guessing:

```yaml
deckId: <deck-id>
focusSourceId: <source-id> # e.g. source-e (matching user's assigned text)
sources:
  main-text:
    tag: "M"
    executiveSummary: "<2-3 sentences summarizing core thesis and section structure>"
    uncitedOrOverstatedClaims:
      - "<claim in Main Text lacking citation or stretching a cited source>"
  source-a:
    tag: "A"
    citationInMainText: "<e.g. cited as [3] in Main Text, if applicable>"
    executiveSummary: "<2-3 sentence neutral summary used ONLY for Band 4-5b cross-packet peers>"
    genreAndScopeLimits:
      - "<genre: empirical survey / secondary review / opinion comment / UN monitor>"
      - "<publication year, geographic scope, sample size n=...>"
    supportedClaims:
      - "<exact empirical numbers/facts genuinely backed by this text>"
    unverifiedOrOpinionTraps:
      - "<author speculation, untested hypothesis, or Main Text misread that bidders MUST NOT endorse as proven fact>"
```

### 2. Web-Verify 5–8 High-Leverage External References
Search authoritative primary/institutional sources (international agency monitors, engineering regulations/directives, documented industrial pilots) that directly update dated packet numbers or ground Stage 2 engineering trade-offs.
- Register every verified item in `deck.yaml.sourceCatalog` (`kind: external`, static `tag: "1".."8"`), filling `spokenCitation`, `a4Legend`, and `verificationNote`.
- **Hard rule**: Sub-models in Stage B/C are strictly forbidden from inventing external statistics or citations outside `deck.yaml.sourceCatalog`.

---

## Stage B — Information-Isolated Peer Scenario Generation (Heterogeneous Models)

### 1. Four-Persona Undergraduate Distribution & Strict Context Isolation
Undergraduate engineering groups are mixed-ability and mixed-preparation. Dispatch **different model families** across four personas, enforcing physical prompt isolation so peers exhibit realistic blind spots:

| Persona Tier | Target Share | Context Fed to Generator | Behavioral Signature |
|---|---|---|---|
| **Band 2 — Hesitant / Vague** | `~25%` | `Main Text` + **peer's single assigned source text ONLY** | Short, halting turn (`~20–40` words); natural hesitation (`"um"`, `"kind of"`); blurs untested speculation with proven fact or trails off into dead air, creating a prime `Interactive skills` rescue & gentle follow-up opportunity. |
| **Band 3 — Fact-Dumping / Note-Reliant** | `~40%` | `Main Text` + **peer's single assigned source text ONLY** | Recites highlighted statistics mechanically; misses denominator/scope definitions (e.g. equating "undocumented" with a single disposal path) or fails to link back to the Main Text's argument. |
| **Band 4–5a — Single-Source Assertive** | `~15%` | `Main Text` + **peer's single assigned source text ONLY** | Fluent, confident B2+/C1 student delivery (never theatrical parliamentary debate); pushes sweeping conclusions from their single source or treats an opinion/commentary piece as indisputable hard science. |
| **Band 4–5b — Cross-Packet Prepared** | `~20%` | `Main Text` + **peer's assigned source text** + **Stage A `executiveSummary` & `genreAndScopeLimits` of all other packet sources** | Diligent classmate who skimmed the entire Moodle packet beforehand; actively cross-compares two sources, flags date/sample contradictions, or challenges the user's assigned source directly. |

### 2. Stage B Prompt Template (Per Persona Job)

```markdown
### System
You simulate a realistic undergraduate engineering classmate in an assessed academic English Group Discussion. Write natural student speech—never theatrical parliamentary-debate clichés ("Honorable colleagues", "I wholeheartedly concur"). Output valid YAML only, strictly in English.

### User
Role & Persona: {{personaLabel}} ({{bandDescriptor}})
Your Preparation Boundary:
- You have read ONLY the materials provided below. Do NOT reference facts outside them.

---
[MAIN TEXT]
{{mainTextContent}}

[YOUR ASSIGNED SOURCE ({{peerTag}})]
{{peerAssignedSourceContent}}

{{#if isCrossPacketPrepared}}
[YOUR SKIMMED NOTES ON OTHER PACKET SOURCES]
{{otherSourcesStageAExecutiveSummaries}}
{{/if}}
---

Task: Generate {{count}} distinct discussion scenario candidates for {{stageLabel}}:
{{scenarioSlotBriefs}}

For each candidate, return YAML with:
- `candidateId`: string
- `stage`: "stage1" | "stage2"
- `suggestedPerspective`: "core" | "peer" | "cross" | "open"
- `title`: concise situation title
- `background`: 1–2 sentences describing current discussion progress
- `priorTurns`: optional 1 turn (`speaker`, `text`) setting context
- `latestTurn`: `{ speaker: "{{personaSpeakerName}}", text: "<realistic spoken turn matching your Band profile>" }`
```

### 3. Functional Scenarios, Stage 2 Archetypes & `likelihood (1–5)` Calibration

When clustering Stage B candidates into `scenarios/<nn>-<id>.yaml`:

1. **Mandatory Stage 1 Coverage**:
   - **Stage 1 Q1 Opening Summary (`core`, `likelihood: 5`)**: Prompt/peer opens discussion asking to summarize the Main Text's thesis and structure concisely before source evaluation;
   - **Assigned Source Core Evaluation & Evidence Strengthening (`core`, `likelihood: 5`)**: Centered on `focusSourceId` (`[M]` + `[<focusTag>]`);
   - **Peer & Cross-Source Interactions (`peer` / `cross`, `likelihood: 3–4`)**: Covering all remaining packet sources across Band 2 rescue, Band 3 misread, Band 4–5a overreach, and Band 4–5b cross-packet synthesis/challenge;
   - **Stage 1 → Stage 2 Time-Check Transition (`cross`, `likelihood: 4`)**: Synthesizing Stage 1 evidence/reliability takeaways when ~6–8 minutes elapse and pivoting smoothly into Stage 2.
2. **Stage 2 Unseen Extension Archetypes (`open`)**:
   - Calibrate question phrasing against `exam sources/past exams/` task sheets across four recurring engineering dimensions:
     1. *Technical & economic feasibility trade-offs* (why ideal solutions struggle on cost or infrastructure);
     2. *Multi-stakeholder responsibility allocation* (governments vs manufacturers/industry vs end-users/communities);
     3. *Local implementation & unintended social/livelihood consequences* (formal mandates vs informal or resource-constrained realities);
     4. *Long-term priority ranking & upstream prevention vs downstream mitigation*.
3. **Deck Sizing Reference Benchmarks** (Orchestrator judgment, non-blocking):
   - **Pilot deck**: `~6` scenarios (`2` Stage 1 `core`, `2` Stage 1 `peer`/`cross`, `2` Stage 2 `open`), `~2–3` cards each.
   - **Full exam deck**: `~12–16` scenarios (`~8–10` Stage 1 + `~4–6` Stage 2), `~2–3` complementary cards each (`~28–40` total `SpeakingCard`s), selecting `~12–16` high-leverage cards into `a4-sheet.yaml`.
4. **Five-Point `likelihood` Scale**:
   - `5`: Mandatory official stage question opening, `focusSourceId` core evaluation, or primary Stage 2 dilemma;
   - `4`: High-probability Band 3 stat misread, assertive peer dominance, or Stage 1→2 time transition;
   - `3`: Fact-vs-opinion confusion, source genre/sample critique, or Band 2 hesitant-peer rescue;
   - `2`: Secondary cross-source comparison or specialized external-evidence exchange;
   - `1`: Off-topic recovery or final 30-second wrap-up fallback.
