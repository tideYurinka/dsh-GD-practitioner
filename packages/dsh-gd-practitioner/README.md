# @local/dsh-gd-practitioner

Scenario Drill plugin bundle for DeepSeek Harness 0.2.1-rc.2. It adds a **Scenario Drill**
tab beside Chat and Trajectory in the conversation view and browses the local Scenario Decks
under `<decksRoot>/<deck-id>/` exactly as they are authored on disk.

## What it does

- Reads `deck.yaml`, `scenarios/<scenario-id>.yaml`, and the optional `a4-sheet.yaml` with
  `ctx.fs`, so decks work even though `local-prep/` is gitignored.
- Validates every file against Zod schemas mirroring `schemas/*.schema.json` with zero format conversion.
- Keeps one broken file from blocking the rest: a malformed, schema-invalid, or CJK-in-an-English-deck
  scenario becomes a per-file load warning while the valid cards stay browsable, and a missing A4
  manifest simply yields no A4 badges.
- Shows a top control bar (active Scenario Drill, disabled Mock Discussion placeholder, deck switcher,
  reload button, load-warning indicator), a stage-grouped scenario tree, and a three-zone drill
  workspace: a centred monospace timer bar, an independently scrolling content pane, and a
  fixed-height action dock whose primary button keeps one screen position in every state.
- Runs the keyboard-mode drill loop. `comprehending` hides the latest turn and the Speaking Cards;
  finishing comprehension streams the latest turn word by word at the persisted 120/150/180 WPM
  with punctuation pauses; a 300 ms debounce guards the early jump-in, which freezes the revealed
  prefix and zeroes the wait; `waiting` colour-codes the response latency (<=2 s green, 2–4 s amber,
  >4 s red); `speaking` focuses the response box, times the answer and auto-stops at 120 s.
  `Enter` submits, `Shift+Enter` inserts a newline, `Esc` blurs, and `ArrowLeft`/`ArrowRight`
  navigate the tree except while an attempt is in flight.
- Reveals Speaking Cards in two progressive levels inside the scrolling pane (Level 1: move type,
  trigger cue, source tags with external citation lookup, A4 badge, Exam Outline; Level 2: Practice
  Script and estimated duration) without ever pausing the clocks or moving the dock.
- Styles everything from `--dsw-*` design tokens, so light and dark follow DSH, and speaks both
  English and Chinese through the client locale service.

## Deck layout

```
<decksRoot>/
  <deck-id>/
    deck.yaml
    scenarios/
      <scenario-id>.yaml
    a4-sheet.yaml          # optional
```

`schemas/fixtures/sample-deck` in this repository is a complete desensitized example.

## Configuration

The bundle inserts one plugin row, `gd-practitioner`. Its validated `Config`:

| Key | Default | Meaning |
| --- | --- | --- |
| `decksRoot` | `local-prep` | Decks root, relative to the Host working directory or absolute. |
| `coachModel` | – | Explicit Coach Agent model route; omitted, the Coach inherits the host session route. |
| `coachCommentLanguage` | `zh-en` | Language of Coach Agent commentary. |
| `speechProviderId` | – | Speech provider used for Push-to-Talk; omitted, the user's selected provider applies. |
| `defaultWpm` | `150` | Default Speaking Card reveal pace (120, 150, or 180). |

## Development

```bash
pnpm install
pnpm typecheck     # tsc --noEmit
pnpm test          # Vitest: Host loader/service seam and the <ScenarioDrillView /> seam
pnpm build         # emits lib/host.js and lib/client.js, then verifies both artifacts
```

`pnpm build` must run before installing the bundle, because `lib/` is a build artifact.

The Host half exposes `GdPracticeService` (`gdPractice` Remote namespace) with `listDecks`,
`reloadDecks`, and `getScenarioDetail`. The browser half mounts the matching Remote contribution
(`src/client/gd-practice-contribution.ts`) and registers the view only while `remote.gdPractice` is
available; the descriptors are declared by hand because this bundle lives outside the Harness
workspace that generates them, and they carry the same endpoints, wire names, and argument order
the gateway checks against the Host methods.
