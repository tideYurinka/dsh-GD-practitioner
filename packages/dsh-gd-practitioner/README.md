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
- Turns the left tree into a readiness dashboard derived in memory from the attempts: practiced / total,
  average wait (<=2 s green, >2 s amber), and the latest five scores; four in-group orders (likelihood,
  weakest, recent, deck order) plus a "hide practiced" switch that keeps the drilled card visible until
  it is left; a 16x16 pie icon per row scaled against the deck's own rubric maximum; reverse-chronological
  attempt rows with timings, score/status badges, and a confirmation-guarded delete; and a collapsible
  archived group for attempts whose scenario YAML left the deck.
- Opens any stored attempt — archived included — as a cold replay in the right pane: its frozen wait
  and speaking times, the answer it kept, its Turn 1 verdict, the prior follow-up conversation, and
  its review note. Selecting an attempt only reads it; the Coach Session resumes on the first
  question the learner actually sends. **Re-drill** starts a fresh drill of that card, and switching
  cards leaves the replay for the live one.
- Keeps concurrent views in step through the `listAttempts` listing and the `followStore` stream (new
  attempts, settled reviews, notes, deletions, deck reloads) while timers, reveal progress, and
  microphone recording stay inside their own tab.
- Runs the keyboard-mode drill loop. `comprehending` hides the latest turn and the Speaking Cards;
  finishing comprehension streams the latest turn word by word at the persisted 120/150/180 WPM
  with punctuation pauses; a 300 ms debounce guards the early jump-in, which freezes the revealed
  prefix and zeroes the wait; `waiting` colour-codes the response latency (<=2 s green, 2–4 s amber,
  >4 s red); `speaking` focuses the response box, times the answer and auto-stops at 120 s.
  `Enter` submits, `Shift+Enter` inserts a newline, `Esc` blurs, and `ArrowLeft`/`ArrowRight`
  navigate the tree except while an attempt is in flight. A browser with no stored pace starts at the
  row's `defaultWpm`.
- Persists every submitted turn as a Drill Attempt in the `gd_practitioner` storage domain (one
  `attempts` table) with an immutable `scenarioSnapshot` and its timings, then streams the Coach
  Agent's review into the pane from a dedicated `origin: 'subagent'` Session — never into the outer
  Chat tab. A trailing fenced `json` block is stripped while it streams, and a missing or malformed
  block still keeps the markdown review. `failed` freezes the attempt with its transcript and timers
  and retries it with one press; a Host restart recovers stale `submitting` attempts the same way.
- Opens the follow-up loop once the review settles. The panel cold-reads the stored frozen timings,
  the learner's answer, the verdict, and the Session's prior follow-up conversation without waking an
  Agent, and keeps an editable review note (at most 4000 characters) in storage. In `follow_up_ready`,
  a `Space` tap shorter than 350 ms moves to the next card, while holding `Space` or the primary
  button records a voice question (60 s cap, automatic language detection, cancelled by `Esc`, page
  blur, or dragging out of the button). The transcript lands in an unfocused `follow_up_draft` where
  `Space` sends immediately, `Enter` in the box sends, `Shift+Enter` adds a line, and `Esc` clears
  back to ready. Replies follow the question's language, stream as short ready-to-speak chunks (at
  most 80 words), never rewrite the locked Turn 1 score, and bump the attempt's follow-up count.
  Leaving the card releases the idle Coach handle, and **Re-drill this scenario** starts a fresh
  `comprehending` cycle that appends a brand-new attempt instead of overwriting history.
- Reveals Speaking Cards in two progressive levels inside the scrolling pane (Level 1: move type,
  trigger cue, source tags with external citation lookup, A4 badge, Exam Outline; Level 2: Practice
  Script and estimated duration) without ever pausing the clocks or moving the dock.
- Adds Push-to-Talk voice through DSH's own `ctx.remote.speech` namespace, so DSH's official voice
  input bundle (SenseVoiceSmall) works out of the box and any other registered `SpeechProvider` can
  be targeted from the top status strip, with `speechProviderId` as the default preference. The
  plugin ships no ASR backend of its own.
- Probes the microphone permission and speech readiness when the view mounts and keeps the result in
  a non-blocking top status strip (allow the microphone, prepare a model, pick a provider, switch to
  keyboard). Missing, unauthorized, or unready voice degrades to the pure keyboard loop without
  changing layout.
  Holding `Space` or the primary button records, releasing freezes the speaking clock and transcribes
  with the deck's card language, and the recognized transcript lands in the response box without
  stealing focus, so one more `Space` submits. Taps under 400 ms never send audio, a failed or empty
  transcription keeps the WAV and both timers for a retry, `Esc` cancels recognition, and losing the
  page focus, hiding the tab, or unmounting the view stops every track and aborts the request.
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
| `speechProviderId` | – | Default speech provider; the strip's own selection wins while set. Otherwise `sensevoice-local`, then DSH's selection. |
| `defaultWpm` | `150` | Default Speaking Card reveal pace (120, 150, or 180); a browser with no stored pace starts here. |

## Development

```bash
pnpm install
pnpm typecheck     # tsc --noEmit
pnpm test          # Vitest: Host loader/service seam and the <ScenarioDrillView /> seam
pnpm build         # emits lib/host.js and lib/client.js, then verifies both artifacts
```

`pnpm build` must run before installing the bundle, because `lib/` is a build artifact.

The Host half exposes `GdPracticeService` (`gdPractice` Remote namespace) with `listDecks`,
`reloadDecks`, `getScenarioDetail`, `getDeckOverview`, `getSourceExcerpt`, `getPreferences`,
`submitDrillAttempt`, `retryDrillAttempt`, `listAttempts`, `deleteDrillAttempt`,
`getAttemptDetail`, `releaseAttemptHandle`, `updateAttemptNote`, and the
`@Remote({ mode: 'stream' })` methods `followAttemptStream`, `followStore`, and `sendFollowUp`. Decks stay read-only on disk; attempts
live in `ctx.storageDomain` and are evaluated by one Coach Session per attempt, disposed as soon as
its turn ends, and deleting an attempt releases that Session without touching its log. A follow-up
replays that Session lazily through `ctx.agents.resume()` and keeps its idle handle until the view
leaves the card. The browser half mounts the matching Remote contribution
(`src/client/gd-practice-contribution.ts`) and registers the view only while `remote.gdPractice` is
available; the descriptors are declared by hand because this bundle lives outside the Harness
workspace that generates them, and they carry the same endpoints, wire names, and argument order
the gateway checks against the Host methods.

`src/host/tool.ts` registers the one Agent-facing tool, `gd_practice`. Its actions call the same
service methods the view calls (one operation, two callers), so an Agent reads the same decks,
excerpts, attempts, overview, and failure reasons the view shows. The notes a caller can write stay
scoped: a Coach Session may update only the attempt it is coaching, and `reload_decks` is reserved
for the outer host Agent, while submitting, retrying, following up, releasing a handle, and deleting
stay user-only and are absent from the tool. `src/host/agent-projection.ts` is what every attempt and
every deck overview crossing that boundary becomes: the learner's wait, speaking, and comprehension
times — including the overview's per-scenario and average wait — are dropped there, so no Agent ever
receives them, while the view's `@Remote` reads keep them.
`src/shared/attempt-history.ts` holds the attempt-derived history and metrics both the tree and the
deck overview read, so their numbers cannot drift.

`src/host/follow-up.ts` owns cold playback, lazy Session resume, the per-attempt re-entry guard, and
the note update; `src/host/session-read.ts` reads a stored Session log without making it live. On the
browser side, `src/client/review/use-follow-up.ts` drives those calls, `FollowUpPanel.tsx` renders
the verdict, conversation, draft, and note, and `AttemptPlaybackPanel.tsx` replays a stored attempt
through that same panel.

`src/client/speech/speech-port.ts` is a narrow view of `ctx.remote.speech` (`follow`, `configure`,
`prepare`, `transcribe`), and `src/client/voice/` holds everything else voice-shaped: the browser
capture and WAV encoder, the readiness decisions, the top status strip, the live waveform, and the
Push-to-Talk controller. The Client seam in `tests/scenario-drill-voice.client.spec.tsx` renders
`<ScenarioDrillView />` against stubbed speech and audio ports, so no test needs a microphone or a
running recognizer.
