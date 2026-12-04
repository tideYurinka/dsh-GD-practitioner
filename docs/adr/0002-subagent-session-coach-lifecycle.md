# Subagent-origin Session per Drill Attempt with internal Coach Agent setup

Each submitted **Drill Attempt** owns one dedicated DSH Session created via `ctx.agents.create({ meta: { cwd, parentSession, origin: 'subagent' }, setup })` rather than sharing the outer host chat Session or registering a global `@deepseek-ai/dsh-agent-preset`. The **Coach Agent** is assembled idempotently inside `setup(agentCtx, agent)` (complete system prompt, `suppressRuntimeContext()`, and whitelisted read-only/note tools), inherits the outer host model and reasoning effort unless `coachModel` is explicitly configured, keeps timing metrics physically isolated from the prompt, and disposes its live `AgentHandle` once evaluation finishes or the user navigates away while remaining cold-readable and resumable via `ctx.agents.resume()` across any outer host Session.

## Considered Options

- **Reuse the outer host Session ("Chat" tab) for drill evaluation and follow-ups**: rejected because rapid Scenario Drill loops would flood the main conversation log, mix coding/general tools with speaking coaching, and break per-attempt isolation when switching between Scenario Cards.
- **Register a global `@deepseek-ai/dsh-agent-preset` for the Coach Agent**: rejected because a single-turn practice evaluator is an internal plugin role that should not appear in the user's general new-chat preset picker.
- **Call raw `ctx.llm.stream()` without a DSH Session**: rejected because follow-up Q&A would require re-implementing multi-turn message persistence, tool calling (on-demand source/history retrieval), and resume/replay logic that DSH Sessions already provide.

## Consequences

- High-frequency practice runs never pollute DSH's main sidebar session list (`origin: 'subagent'`), and DSH's generic `session.prompt` automatically defers session ownership to the plugin's Host Service (`@Remote`).
- Navigating to the next Scenario Card while Turn 1 evaluation is still streaming does not abort the evaluation; the Host lets `turn/end` commit `status: 'completed'` in `storageDomain` and immediately calls `handle.dispose()` to prevent idle Agent handle buildup.
- Opening a historical `DrillAttempt` reads its `evaluation` snapshot and native Session history cold without waking an Agent; `ctx.agents.resume()` runs lazily only if the user sends a new follow-up message.
