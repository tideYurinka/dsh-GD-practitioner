# Card Authoring, Zero-Conversion Tags & Single-Sided A4 Specification

Single reference for authoring `deck.yaml`, `scenarios/*.yaml`, and `a4-sheet.yaml` under `local-prep/<deck-id>/`. Structural schemas live in `schemas/deck.schema.json`, `schemas/scenario-card.schema.json`, and `schemas/a4-sheet.schema.json`.

---

## 1. Zero-Conversion Source Tagging (`deck.yaml.sourceCatalog`)

Exam handover sheets often number bibliography citations inside the Main Text (`[1]–[5]`) differently from file names (`Source Text A–E`). Mental conversion under exam pressure causes misattribution. Eliminate conversion completely in `sourceCatalog`:

1. **In-packet sources (`kind: main | assigned_source | peer_source`)**:
   - Assign uppercase letter tags matching packet filenames directly: `"M"` (`Main Text`), `"A"`, `"B"`, `"C"`, `"D"`, `"E"`.
   - When `focusSourceId` is known, mark that entry `kind: assigned_source` and all other peer texts `kind: peer_source`.
2. **Verified External References (`kind: external`)**:
   - Assign static positive integer string tags: `"1"`, `"2"`, `"3"`, ...
   - Every `external` entry requires three distinct strings:
     - `spokenCitation`: natural conversational attribution used inside `practiceScript.text` (never bibliographic prose);
     - `a4Legend`: telegraphic single-line citation + core datum rendered in the A4 footer legend;
     - `verificationNote`: local-only verification source and empirical metrics.
3. **Static Tag Immutability & Filtered A4 Footer**:
   - Once assigned in `deck.yaml`, `tag` values **never renumber**, even if `a4-sheet.yaml` selects only a subset of cards (e.g. cards citing `[2]` and `[5]`).
   - `compile_a4.py` keeps `[2]` and `[5]` unchanged in card bullets and outputs **only** `[2]` and `[5]` in the A4 footer External Reference Legend so visual recall stays identical between DSH Scenario Drill practice and the printed exam sheet.

---

## 2. Scenario Card & Minimal `SpeakingCard` Contract

### `ScenarioCard` (`scenarios/<nn>-<scenario-id>.yaml`)
- `order`: contiguous `1..N` integer governing linear navigation in Scenario Drill.
- `(stage, sourcePerspective)` combinations:
  - `stage1`: `core` (Stage 1 Q1 opening summary + `focusSourceId` deep evaluation/strengthening), `peer` (responding to or rescuing a single peer's source turn), `cross` (multi-source discrepancy check + Stage 1→2 time-check synthesis/transition).
  - `stage2`: `open` (unseen extension prompt stances, trade-offs, feasibility dilemmas), `cross` (connecting packet patterns into Stage 2 synthesis).
- `latestTurn`: `{ speaker, text }` (`speaker: "Prompt"` or `"Host"` for cold-open scenarios where the student speaks first).

### Minimal 6-Field `SpeakingCard`
Legacy fields (`angle`, `topicTags`, `examOutline.hook`, `examOutline.keywords`, `practiceScript.highlights`) are **deprecated and rejected** (`additionalProperties: false`). Both the DSH UI card header and Coach Agent Turn 1 payload identify cards via `moveType + whenToUse`.

| Field | Type | Contract |
|---|---|---|
| `id` | `string` | Unique slug across the entire deck (e.g. `s1-e-grid-gap`, `s1-open-summary-a`). |
| `moveType` | `string` | **Open `snake_case` strategy slug** (`^[a-z][a-z0-9_]{1,31}$`), **distinct across sibling cards** within the same `ScenarioCard`. Recommended slugs: `open_summary`, `agree_extend`, `challenge_politely`, `clarify_term`, `rescue_peer`, `bridge_perspective`, `ask_probe`, `time_transition`. |
| `whenToUse` | `string` | Single-line Style A telegraphic trigger: `@ <situation> → [<sym>] <action>`. Action symbols: `[+]` agree/extend, `[?]` polite challenge/clarify/probe, `[~]` bridge/rescue/balance, `[=]` summarize/time-transition. |
| `sourceRefs` | `string[]` | Non-empty list of `deck.yaml.sourceCatalog[].id` slugs backing this card (pure framing/transition cards reference `["main-text"]`). |
| `examOutline` | `string[]` | Non-empty flat array (`>= 1` explicitly double-quoted strings) in Style A telegraphic notation. |
| `practiceScript` | `{ text, estimatedSeconds }` | Listener-friendly Style 3A spoken response (`estimatedSeconds` integer `1..150`); physically excluded from A4 compilation. |

---

## 3. Style A (Telegraphic Exam Outline) & Style 3A (Listener-Friendly Spoken Script)

### Style A (`whenToUse` + `examOutline`)
Designed for `<= 2s` eye-scan during live turn-taking without triggering script-reading penalties:
- **Explicit double quotes** around every YAML string line so `: ` inside bullets never parses as a YAML mapping.
- **Recommended line prefixes** (flexible, not hard-enforced): `FACT`, `LIMIT`, `LOOPHOLE`, `TERM`, `OPIN`, `BRIDGE`, `=> Ask:`.
- **Compact operators & abbreviations**: `→`, `≠`, `vs`, `↑`/`↓`, `~`, `dom.`, `dev'd`/`dev'g`, `mfg`, `govt`, `ops`, `cap.`.
- **Zero first-person scripting**: Never write `I`, `my`, `me`, `we`, `our`, or standalone lowercase `us` (uppercase `US` is permitted).

### Style 3A (`practiceScript.text`)
Designed so an engineering undergraduate speaks naturally under pressure and fellow B1+/B2+ classmates follow effortlessly on first hearing:
- **Short single-idea sentences**: Prefer crisp, direct spoken clauses rather than nested academic subordination.
- **Zero em-dashes (`—` or `--`)**: Never embed mid-sentence parenthetical appositives; explain technical or semi-technical terms in a natural follow-up clause or short sentence (`"That means..."`, `"In plain terms, ..."`).
- **Varied spoken fact-vs-opinion cues**: Rotate natural transitions (`"Looking at the measured numbers in..."`, `"That part in the paper is actually an untested suggestion..."`, `"From an engineering standpoint, I think..."`, `"To me, the practical takeaway is..."`) instead of repeating one stock phrase across cards.
- **Situational length controlled by Lead Orchestrator**:
  - Quick `ask_probe`, `rescue_peer`, or `time_transition` cards may be **1–2 crisp sentences** (`~10–25s`, `1–2` outline lines);
  - Standard analytical/interactive turns typically run **`~30–60s`** (`~65–120` words, `2–4` outline lines);
  - Deep multi-source syntheses or complex Stage 2 trade-offs may run **over 1 minute** when warranted, subject only to the hard ceiling **`estimatedSeconds <= 150`**.

---

## 4. Deterministic Hard Gates vs. Orchestrator Soft Reference Benchmarks

`scripts/validate_deck.py` enforces **only** structural, language, citation, anti-verbatim, and ceiling rules as blocking errors; all word counts, line counts, and deck ratios are printed as non-blocking reference telemetry for Orchestrator judgment.

| Check | Enforcement | Rule / Reference Value |
|---|---|---|
| JSON Schema & YAML string types | **HARD ERROR** | Exact keys (`additionalProperties: false`), unique IDs, contiguous `ScenarioCard.order` (`1..N`), every `examOutline` item is `str` (`>= 1` line). |
| Deck language purity | **HARD ERROR** | Zero CJK characters anywhere when `cardLanguage: 'en'` and `strictExamLanguage: true`. |
| Source & `[tag]` integrity | **HARD ERROR** | Every `sourceRef` exists in `sourceCatalog` (`tag` unique & immutable); every `[TAG]` in `examOutline` exists in `sourceCatalog`; external numeric `[<num>]` tags match `card.sourceRefs` bidirectionally, and non-`Ask` packet `[LETTER]` citations belong to `card.sourceRefs` (`=> Ask:` lines may reference any peer `[LETTER]` tag). |
| Dual-track external fallback | **HARD ERROR** | Any `ScenarioCard` with >=1 `external`-citing `SpeakingCard` must also include >=1 pure in-packet `SpeakingCard`. |
| Distinct sibling `moveType` | **HARD ERROR** | Cards under the same `ScenarioCard` must have distinct `moveType` slugs (`^[a-z][a-z0-9_]{1,31}$`). |
| Anti-verbatim & em-dash bans | **HARD ERROR** | `whenToUse` matches `@ ... → [...] ...`; zero first-person pronouns (`I/my/me/we/our` + lowercase `\bus\b`) in `whenToUse` and `examOutline`; zero `—` or `--` inside `practiceScript.text`. |
| Spoken duration ceiling | **HARD ERROR** | `practiceScript.estimatedSeconds` is an integer in `1..150` (`<= 150s`). |
| `practiceScript` words & seconds | *Soft reference* | Quick ask/transition `~15–40w` (`10–25s`); standard turn `~65–120w` (`30–55s`); extended synthesis `>120w` (`60–150s`). |
| `whenToUse` & `examOutline` density | *Soft reference* | `whenToUse` `~6–16w`; `examOutline` `~1–5` lines, `~5–18w` per line. |
| Deck & A4 sizing | *Soft reference* | Pilot `~6` scenarios; Full deck `~12–16` scenarios (`~28–40` speaking cards), `~20%–35%` external-ref card share; `a4-sheet.yaml` `~12–16` selected cards (`~600–900` total A4 words). |

---

## 5. Synthetic Desensitized Exemplar (`campus-microgrid-demo`)

> Purely synthetic illustration on campus microgrid thermal storage (unrelated to any exam packet).

### `deck.yaml` (`sourceCatalog` excerpt)
```yaml
id: campus-microgrid-demo
title: "Campus Microgrid & Thermal Storage Discussion Deck"
cardLanguage: en
strictExamLanguage: true
focusSourceId: source-b
sourceCatalog:
  - id: main-text
    tag: "M"
    kind: main
    label: "Main Text — Net-Zero University Microgrids Overview"
    spokenCitation: "In the Main Text..."
  - id: source-a
    tag: "A"
    kind: peer_source
    label: "Source Text A — Nordic District Cooling Pilot (2018)"
    spokenCitation: "In the 2018 Nordic cooling study in Source A..."
  - id: source-b
    tag: "B"
    kind: assigned_source
    label: "Source Text B — Lithium Battery Peak-Shaving Cost Audit (2021)"
    spokenCitation: "In my 2021 battery audit in Source B..."
  - id: ext-irena-2024
    tag: "1"
    kind: external
    label: "IRENA Utility Storage Cost Report 2024"
    spokenCitation: "According to IRENA's 2024 utility storage report..."
    a4Legend: "IRENA Storage Report (2024): chilled-water tanks ~1/6 capex of Li-ion per kWh shifted"
    verificationNote: "Synthetic fixture note illustrating verified external reference metadata."
```

### `scenarios/03-s1-battery-capex-gap.yaml` (illustrating both a standard critique card and a compact 2-sentence `ask_probe` card)
```yaml
id: s1-battery-capex-gap
order: 3
title: "Challenging All-Battery Peak Shaving with Cooling-Load Audit Data"
stage: stage1
sourcePerspective: core
sourceRefs: [main-text, source-b, source-a]
likelihood: 5
likelihoodReason: "Core Stage 1 evaluation of whether battery packs alone justify the Main Text's 5-year payback claim."
background: "Stage 1 evaluation of how strongly the packet texts support the Main Text's 5-year microgrid payback claim."
latestTurn:
  speaker: "Peer A (Band 3 - Fact-dumping)"
  text: "Source A shows campus solar output peaks at noon, so installing lithium battery banks easily pays back within five years just like the Main Text claims."
speakingCards:
  - id: s1-b-capex-challenge
    moveType: challenge_politely
    whenToUse: "@ peer claims 5-yr Li-ion payback → [?] cooling load = 65% + cell replacement"
    sourceRefs: [main-text, source-b, ext-irena-2024]
    examOutline:
      - "FACT [B]: air-con = 65% afternoon peak; Li-ion pack degrades after 3,000 cycles (~7 yrs)"
      - "LIMIT [M]: 5-yr payback omits inverter + fire-bay retrofit (+38% capex) [B]"
      - "BRIDGE [1]: pair small Li-ion w/ chilled-water tank (~1/6 capex/kWh shifted)"
      - "=> Ask: [A] peer — Nordic pipe heat-loss rate in summer?"
    practiceScript:
      text: "I agree solar generation peaks right at noon, Peer A. Still, my 2021 battery audit in Source B points to a big cost gap in the Main Text. On warm campuses, air conditioning drives 65 percent of the afternoon peak, and lithium packs lose capacity after roughly three thousand cycles. The Main Text also leaves out fire-safe housing and power inverters, which convert battery current for campus buildings and add 38 percent to upfront cost. According to IRENA's 2024 storage report, chilled-water tanks shift cooling loads at one-sixth the cost of batteries. Does your Nordic study track summer pipe heat loss?"
      estimatedSeconds: 46

  - id: s1-b-pure-packet-fallback
    moveType: clarify_term
    whenToUse: "@ peer equates gross savings w/ net payback → [?] define net payback + [B] 11-yr figure"
    sourceRefs: [main-text, source-b]
    examOutline:
      - "TERM: net payback = capex ÷ (bill savings − annual maintenance)"
      - "FACT [B]: counting cell cooling + inverter upkeep → real payback stretches to 11 yrs ≠ 5 yrs [M]"
      - "OPIN: [M] overstates speed; hybrid thermal + solar curtailment fits campus budgets better"
    practiceScript:
      text: "Peer A, your noon solar point makes sense, though we should clarify what net payback actually measures. Net payback divides upfront cost by yearly bill savings minus ongoing maintenance. In my 2021 audit in Source B, once we include inverter servicing and battery cooling, actual payback stretches to eleven years rather than the five years claimed in the Main Text. To me, that means the Main Text overstates financial speed, so campuses need cheaper thermal shifting alongside smaller batteries. How do the other sources treat maintenance costs?"
      estimatedSeconds: 40

  - id: s1-b-quick-probe
    moveType: ask_probe
    whenToUse: "@ group stalls on [A] vs [B] climate gap → [?] quick climate-transfer check"
    sourceRefs: [source-a, source-b]
    examOutline:
      - "=> Ask: [A] ambient temp <18°C vs [B] humid 34°C — does [A] payback hold in subtropical summers?"
    practiceScript:
      text: "Before we move on, I noticed Source A tested a cool Nordic campus below 18 degrees Celsius, whereas Source B audited humid 34-degree summers. Peer A, does your text say whether that cooling system still works efficiently in hot climates?"
      estimatedSeconds: 17
```
