# DSH 0.2.1-rc.2 Session、Agent 驱动与插件持久化机制调研

> 调研对象：`/home/v2r/Projects/deepseek-harness-0.2.1-rc.2/packages/`（DSH 0.2.1-rc.2 源码）
> 关联 Issue：[#3](https://github.com/tideYurinka/dsh-GD-practitioner/issues/3)

---

## 1. 驱动老师 / 教练 Agent 与 Session 机制

针对「情景演练（Scenario Drill）」中“初始发言评审 + 多轮追问”的对话需求，DSH 提供了两条底层路径：**原生 Agent/Session 运行时（`ctx.agents`）** 与 **直接 LLM 流式调用（`ctx.llm`）**。

### 1.1 原生 DSH Session / 子会话与 Preset 机制（推荐）

#### (1) 创建与恢复 Agent / Session
- **核心注册表**：`ctx.agents`（`AgentRegistry`，定义于 `packages/core/agent/src/index.ts:27-31`）。
- **程序化创建**：`ctx.agents.create(options: CreateAgentOptions)`（`packages/core/agent/src/index.ts:63-119`），返回 `AgentHandle`（含 `agent` 与 `dispose()` 能力句柄，`packages/core/agent/src/index.ts:147-160`）。
  - 可传入 `sessionId`、`parentAgent`（若为子会话）、`meta`（含 `cwd`、`parentSession`、`isSeeded`、`origin: 'subagent'`、`delegationDepth`、`agentPreset`）、`agentOptions: { provider, model, reasoningEffort, maxTokens }`（`packages/core/agent/src/runtime-types.ts:26-35`），以及 `setup(agentCtx, agent)` 钩子。
  - **关键机制（`setup` 作用域组合）**：`setup` 在 `agentCtx` 创建后、Session 与 Agent 正式发布（`session/created`、`agent/created`）**之前**执行并等待完成，且支持返回 `{ commit() }` 做发布前同步校验（`packages/core/agent/src/index.ts:37-54,101-118`）。在 `setup` 中通过 `agentCtx` 注册的 scoped 工具、系统提示词片段、监听器等仅对该 Agent 生效，并在销毁时自动回滚/卸载。
- **冷恢复（Resume）**：`ctx.agents.resume(options: ResumeAgentOptions)`（`packages/core/agent/src/index.ts:125-144`）从持久化日志重建 Session 并重新挂载 `setup` 作用域。
- **对比 `session-controller`**：`SessionCommandController.create()`（`packages/api/session-controller/src/commands.ts:111-150`）与 `ApiSessionAgentController`（`packages/api/session-controller/src/agent.ts:563-578`）面向通用聊天会话；且 `hasApiSessionSubagentOwner()` 会显式拒绝通用 Session 命令操作 `origin: 'subagent'` 的会话（`packages/api/session-controller/src/agent.ts:110-133`）。因此，插件自建演练会话若使用独立生命周期，应由插件自身通过 `ctx.agents.create/resume` 持有 `AgentHandle` 并通过自定义 `@Remote` 接口驱动；若希望直接复用主聊天列表中的会话，则走 `SessionCommandController.create()`。

#### (2) 自定义 Persona / System Prompt 与模型路由
- **方式 A：声明 `@deepseek-ai/dsh-agent-preset`**：
  - 按 `editing-cordis-compositions/SKILL.md`（lines 14-50），在插件包的 `cordis.patch.yml` 中声明 `preset-<id>`（`name: '@deepseek-ai/dsh-agent-preset'`），并在 `plugins` 列表中挂载 `@deepseek-ai/dsh-persona`（`packages/preset/persona/src/index.ts:30-75`）。
  - `@deepseek-ai/dsh-persona` 是 **scope-only** 插件，支持 `prefix`、`suffix`、`complete`（设为 `true` 可完全替换全局默认 persona 并抑制其他段落）以及 `includeRuntimeContext`（是否注入动态运行时上下文）。
- **方式 B：在 `setup(agentCtx, agent)` 中动态注入**：
  - 按 `practices.md:18`，在 `setup` 中调用 `agentCtx.systemPrompt.section({ name, order, text, complete? })` 注册该演练会话专属的老师人设与评分标准（`persona` 插件内部亦是如此实现，`packages/preset/persona/src/index.ts:62-74`）。
- **模型路由**：通过 `CreateAgentOptions.agentOptions` 指定 `{ provider, model, reasoningEffort, maxTokens }`（`packages/core/agent/src/runtime-types.ts:26-35`），也可参照 `resolveChildAgentOptions()`（`packages/subagent/subagent/src/child-agent.ts:98-119`）继承或覆盖主 Agent 路由；还可在 `agent/request` waterfall 事件中按 step 动态替换 `LlmCallConfig`（`packages/core/agent/src/runtime-types.ts:337`）。

#### (3) 驱动初始评审与多轮追问
- `Agent` 接口（`packages/core/agent/src/runtime-types.ts:164-242`）与 `ReactLoopAgent`（`packages/core/agent-loop/src/agent.ts:98-160`）提供以下核心驱动方法：
  - `agent.followup(message: UserMessage)`：将消息放入 `next-turn` 队列并**唤醒**驱动器开启新 Turn（适用于初始评审提交、用户后续每一轮追问）。
  - `agent.steer(message: UserMessage)`：向最近一次 Step 边界注入引导（若空闲则开启新 Turn；若运行中则在下一步骤边界消费）。
  - `agent.inject(message: UserMessage)`：记录 `agent/inbox/spliced` 事件并排入下一个 `pre-step`，**但不会唤醒空闲的 Agent**（`practices.md:29`，`packages/core/agent/src/runtime-types.ts:233-241`），适合在下一轮发言前静默补充参考卡片或计时上下文。
  - `agent.cancel(cause, options?)`：中断当前 Turn。

### 1.2 直接调用 LLM 服务（`ctx.llm`）对比

- `LlmRuntime.stream(options: GenerateOptions): AsyncIterable<StreamChunk>`（`packages/llm/llm/src/index.ts:1166-1168`）允许插件直接发起一次流式模型调用，支持通过 `options.provider` 选择适配器并经过 `'llm/stream'` waterfall 拦截（`packages/llm/llm/src/index.ts:75,1170-1180`）。
- **对比结论**：
  - `ctx.llm.stream()` 是**无状态单次请求**：没有 Session 事件日志、不支持自动多轮上下文重建（replay/fork/resume）、没有 Tool Loop、也不会自动接入 `sessionProjections` 与 `SessionHistoryController` 的断线重连流式推送。
  - **推荐方案**：情景演练的「老师评审 + 多轮追问」本质上是带人设的多轮有状态对话，应优先采用 **原生 `ctx.agents.create/resume` + `agent.followup()`**；仅当需要无状态后台辅助任务（如一次性提取结构化 JSON 摘要、生成标题等，类似 `session-title-llm`）时，才直接使用 `ctx.llm.stream()`。

### 1.3 流式输出与持久化事件如何到达自定义 Client 插件 UI

DSH 将**瞬态流式帧**与**持久化状态**严格分离（`practices.md:26-28,38`）：

1. **瞬态实时流（`agent/assistant-stream`）**：
   - `ReactLoopAgent` 在推理过程中通过 `this.dispatch.emit('agent/assistant-stream', { frame })` 发送 `AssistantStreamFrame`（含 `start` / `chunk` / `end` 三种帧类型，带 `attemptId`、`revision`、`turn`、`step`、`index`，`packages/core/agent-loop/src/agent.ts:449`，`packages/core/agent/src/runtime-types.ts:128-161`）。
   - `SessionHistoryController`（`packages/api/session-controller/src/history.ts:54-61,120-190`）在 Host 侧全局监听 `agent/assistant-stream`：
     - 使用 `SessionAssistantStreamAccumulator`（`packages/api/session-controller/src/assistant-stream.ts:27-102`）折叠帧以生成断线重连基线（`SessionAssistantStreamBaseline`）。
     - 通过 Remote 流式接口 `follow({ address, assistantStream: true })` 将持久化 `session/event` 与瞬态 `assistant-stream` 帧按序推送给前端。
   - 前端 `ClientAssistantStream`（`packages/api/session-controller/src/client/sessions/assistant-stream.ts:44-150`）接收帧并生成 `assistant/live-chunk` 瞬态条目；当 `assistant/message` 或 `assistant/attempt` 持久化事件落盘并在 `end` 帧确认 `committed` 后，自动将瞬态流切换为持久化条目。
2. **持久化事件与投影（`ctx.sessionProjections` + `wire.view`）**：
   - 不要在前端自己订阅并重扫 `session.events`，也不要轮询 `agent/status` 或依赖 `whenIdle()`（`practices.md:26,28`：`whenIdle()` 仅表示整个驱动进入空闲，不代表单次 `followup` 完成）。
   - 应监听持久化边界事件（如 `turn/end`、`assistant/message`、`tool/result`），并在 Host 侧注册 `ctx.sessionProjections.register(ProjectionDefinition)`（`packages/session/session-projection/src/index.ts:48-93`）：
     - `apply(state, event)` 必须纯函数且同步，忽略无关事件时返回原引用（`Object.is` 相等则零下游开销）。
     - 声明 `wire: { viewSchema, view(state) }`，将计算好的视图直接通过框架推送到 Client，Client 无需自行折叠日志（`practices.md:38`）。
   - 若插件在自定义抽屉/侧边栏展示独立的演练流式输出（不走主聊天流），也可以在自定义 `TypertRemoteService` 中提供 `@Remote` 流式方法（返回 `AsyncIterable<T>`），内部订阅 `agent/assistant-stream` 与 `session/event`（按 `agent.session.id` 过滤）并向 Client 推送。

---

## 2. UI 操作与 Agent 工具共享同一套逻辑（`user-actions.md`）

遵循 `user-actions.md:5-11` 的 **「One operation, two callers」** 原则：业务读写逻辑只在 Host Service 中实现一次，UI 与 Agent Tool 作为两个调用方共同调用该服务方法；涉及授权确认的操作保留为 User-only。

DSH 0.2.1-rc.2 中存在两种标准的 Client 调用 Host 入口模式，具体源码示例如下：

### 2.1 模式一：自定义 Host Service（`TypertRemoteService` + `@Remote`）+ Agent Tool（推荐用于插件自有数据）

以 `packages/goal/goal/src/index.ts`、`packages/goal/tool-goal/src/index.ts` 与 `packages/client/ui-goal/src/client/index.ts` 为标准范式：

1. **Host Service 定义与 `@Remote` 暴露**（`packages/goal/goal/src/index.ts:240-340`）：
   - 服务类继承 `TypertRemoteService`，构造时调用 `super(ctx, '<namespace>')`（如 `'goals'`、`'schedule'`）。
   - 核心业务方法（如 `get`、`edit`、`create` 等）实现在服务类上；需要给 Client UI 调用的方法添加 `@Remote('methodName')` 装饰器。
   - 若参数需要按 `SessionId` 路由到 Live `Agent`，可借助 `TypertLookupMap`（`packages/core/agent/src/types.ts:27-36`）直接接收 `agent: Agent`，框架在跨端调用时自动将客户端传入的 `sessionId` 解析为 Host 侧的 `Agent` 实例；若是 Host 全局数据（如题库卡片、演练记录），方法可直接接收纯 JSON 参数。
2. **Client UI 调用**：
   - 在 Client 插件中直接通过 `ctx.remote.<namespace>.<method>(...)` 调用（如 `ctx.remote.goals.get(sessionId)`、`ctx.remote.goals.edit(sessionId, ref, { objective })`，见 `packages/client/ui-goal/src/client/index.ts:122-150`）。
3. **Agent Tool 注册**（`packages/goal/tool-goal/src/index.ts:195-342`）：
   - 插件声明 `export const inject = ['tools', '<myService>', ...]`，调用 `ctx.tools.register(defineTool({ name, description, parameters, output, execute(args, exec) { ... }, presentCall }))`。
   - `execute` 内部直接调用同一个 Host Service 方法（如 `ctx.goals.get(execution.agent)`、`ctx.goals.edit(...)`），并将结果或失败原因作为 Tool 结果返回。
   - 对于仅限人类触发的操作（如审批、暂停/恢复关键策略），在 Tool 侧通过 `requireDirectHuman()` 拦截或干脆不注册为 Tool。

### 2.2 模式二：Slash Command（`ctx.commands` + `ctx.remote.commands.execute()`）

- 适用于面向当前会话的文本命令式操作（例如 `/plan off`）：
  - Client UI 调用 `await ctx.remote.commands.execute(sessionId, '/plan off', [])`（`packages/client/ui-plan/src/client/index.ts:122`、`packages/client/ui-commands/src/client/service.ts:423`），并对返回的 `{ ok, value, error }` 做错误展示。
  - 若需要 Agent 也能触发同一逻辑，仍应将核心逻辑下沉到 Host Service，由 Command 处理器与 `ctx.tools.register()` 共同调用该 Service。

---

## 3. 插件自有数据持久化与本地文件读取

### 3.1 禁止向 Session 日志写入自定义 Event Type

根据 `practices.md:21`：
- **严禁**调用 `Session.append()` 写入未在 DSH 核心注册的新 `type`。Session 读取器仅在事件信封携带 `ignorable: true` 时才放行未知事件，而运行时的 `Session.append()` 无法设置该标记，会导致 Session 下次无法打开（refuse to reopen）。
- `appendPluginRecord()`（写入 `ignorable` 的 `plugin:` 记录）仅保留给 DSH 内部 `experimental` 包使用，且在 Session 格式迁移时仅做 best-effort 保留，不适合业务数据持久化。

### 3.2 官方结构化持久化服务：`@deepseek-ai/dsh-storage-domain`

DSH 提供了完整的领域 KV 存储栈（`packages/storage/`），插件应统一依赖 **`ctx.storageDomain`**（`@deepseek-ai/dsh-storage-domain`），避免直接耦合底层存储介质（`packages/storage/storage-domain/src/index.ts:2-4`）：

1. **定义 Domain 与 Table**（参考 `packages/schedule/schedule/src/storage.ts:56-60`）：
   - 使用 `defineDomain({ name, version, tables: { ... }, global? })` 与 `domainTable<K, V>(zodSchema)` 声明数据结构。
   - `name` 需满足 `UNIT_NAME_RE`（`packages/storage/storage/src/backend.ts`），`version` 为非负整数，用于介质上的版本校验（版本不匹配会显式抛出 `version-mismatch`）。
   - 每条记录通过 `zod` schema 在打开 Domain 时严格校验（支持可选 `invalidRecords: 'backup-and-skip'` 用于可丢弃缓存，业务数据默认严格报错）。
2. **打开与生命周期管理**（参考 `packages/schedule/schedule/src/index.ts:125-165`）：
   - 插件声明 `static inject = ['storageDomain']`，在启动时调用 `await ctx.storageDomain.open(myDomain)`，并在 `ctx.effect` 清理函数中调用 `await domain.close()`。
3. **读写与并发控制 API**（`packages/storage/storage-domain/src/domain.ts:18-90`）：
   - **同步内存读取**：`table.get(key)`、`table.entries()`、`table.keys()`、`table.size`（Domain 打开时已全量加载并校验到内存，读取零 I/O 延迟）。
   - **串行化持久写入**：`await table.put(key, value)`、`await table.delete(key)`、`await table.update(key, fn)`（内部通过单条 per-domain write chain 串行化，**先落盘再更新内存并触发 `domain/changed` 事件**，写失败不会污染内存状态，`packages/storage/storage-domain/src/domain.ts:2-8,82-89`）。
4. **底层后端与 `$DSH_HOME` 目录约定**：
   - 基础 Bundle（`packages/bundle/base/cordis.patch.yml:179-191`）默认挂载了 `@deepseek-ai/dsh-storage`、`@deepseek-ai/dsh-storage-json` 与 `@deepseek-ai/dsh-storage-domain`：
     - `storage-json` 默认根目录为 `!!js dshHomePath('storages')`（即 `$DSH_HOME/storages/`）。
     - `storage-domain` 默认路由 `backend: json`。
   - **SQLite 后端可选路由**：`@deepseek-ai/dsh-storage-sqlite`（`packages/storage/storage-sqlite/src/index.ts:24-160`）基于 `node:sqlite`（`DatabaseSync`）实现，默认开启 `WAL` 模式与 `STRICT` 表（按 `<unit>__<table>` 建表，存 `key TEXT PRIMARY KEY, value TEXT NOT NULL` JSON）。若演练记录与计时统计数据量较大、写入频繁，可在配置中挂载 `storage-sqlite` 并通过 `storage-domain` 的 `routes: { '<domainName>': 'sqlite' }` 将插件 Domain 单独路由到 SQLite，业务代码无需任何改动。
5. **推荐 Domain 划分**：
   - 可将**情景卡片库（Scenario Cards）**、**发言卡片（Speaking Cards）**、**演练记录（Drill Attempts）** 与 **计时统计（Timing Metrics）** 建模为同一个 versioned `Domain` 下的多张 `domainTable`（或拆分为只读词库 Domain 与高频写入的演练记录 Domain，以便独立路由到 JSON 或 SQLite）。

### 3.3 读取本地 Workspace / Gitignored 目录文件（如 `local-prep/`）

- **Host 侧文件服务**：
  - Host 插件可直接注入 `ctx.fs`（`@deepseek-ai/dsh-fs`）进行受控文件系统读取；或复用 `WorkspaceFiles` 服务（`packages/api/workspace-files/src/index.ts:1-20,225-310`）。
  - `WorkspaceFiles` 基于当前 Session 的 `header.cwd ?? scope.sandboxPolicy.workspaceRoot` 解析相对路径（`packages/api/workspace-files/src/index.ts:216-219`），提供 `@Remote` 方法 `read`（按行分页读取 UTF-8 文本）、`readBytes`、`stat` 与 `list`（列目录）。
  - 该读取走的是组成式文件系统（`ctx.fs`）的读权限边界，**不受 `.gitignore` 过滤影响**，因此可直接用于加载工作区下被 gitignore 的本地准备目录（如 `local-prep/`）中的素材或题卡配置；同时注意 `WorkspaceFiles` 仅暴露只读预览且受 `maxBytes` / `maxFileBytes` 配置上限约束。
