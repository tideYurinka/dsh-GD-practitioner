# 本地/Web 语音输入（ASR）与多模型调用通道方案调研

> 对应 Wayfinder Research Ticket: [#4](https://github.com/tideYurinka/dsh-GD-practitioner/issues/4)
> 调研基线：DeepSeek Harness (`dsh`) `0.2.1-rc.2` 源码与本机 Linux 环境实测

---

## 第一部分：Scenario Drill 语音输入（ASR）方案调研

场景需求：支持 30 秒至 1 分钟的英文学术/工程口语采集、按住说话（hold-to-speak）追问交互，以及转写后的快速键盘微调。

### 1.1 DSH 0.2.1-rc.2 现有语音能力盘点

通过检索 DSH 0.2.1-rc.2 源码，**DSH 已内置一套完整的实验性语音输入子系统**，但默认未在 `web-app` 预设中启用，需在插件管理中显式开启 `@deepseek-ai/dsh-experimental-voice-input-bundle`：

1. **核心服务注册表** (`packages/experimental/speech-to-text/src/index.ts`):
   - `SpeechToText` (`ctx.speechToText`, `L35-210`) 管理具名 `SpeechProvider` 注册（`register()`）、`listProviders()`、`snapshot()`、`follow()`、`configure()` 与 `transcribe()`。
   - `validateWave()` (`packages/experimental/speech-to-text/src/wave.ts:9-23`) 强制校验浏览器传入的音频为 **16 kHz 单声道 PCM16 标准 WAV**（32,000 bytes/s），60 秒音频约 1.92 MB。
2. **Remote 通信控制器** (`packages/experimental/api-speech-to-text/src/index.ts`):
   - `SpeechController` (`ctx.speechController`, `L28-111`) 基于 `TypertRemoteService` 暴露 `'speech'` 命名空间（`catalog`、`follow`、`configure`、`prepare`、`cancelPreparation`、`transcribe`）。
   - 默认限制：`maxAudioBytes = 4 * 1024 * 1024`（4 MiB）、`maxDurationSeconds = 120`（120 秒），完全覆盖 30s–1min 口语作答。
   - 明确设计约束：语音识别不写入 Session 事件，由普通用户提交拥有最终文本（`docs/subsystems/voice-input.zh.md:17`）。
3. **内置本地识别 Provider** (`packages/experimental/speech-to-text-sensevoice/`):
   - `experimental-speech-to-text-sensevoice` (`src/index.ts:12-42`) 基于 `sherpa-onnx-node` (`1.13.8`, `package.json:41`) + Silero VAD 在子进程执行 **SenseVoiceSmall**（支持 `int8` ~1GB / `fp32` ~2GB，CPU `threads: 2`）。
   - 支持从 `https://huggingface.co` 或 `https://hf-mirror.com` 延迟下载模型（`src/config.ts:64`），注册为 `host-local` Provider (`sensevoice-local`)。
4. **浏览器端录音 UI** (`packages/experimental/client-ui-voice-input/src/client/`):
   - `Recording` (`audio.ts:41-120`) 使用标准 Web API：`navigator.mediaDevices.getUserMedia` + `MediaRecorder` + `AudioContext` + `AnalyserNode`（实时波形），重采样为 16 kHz PCM16 WAV（`encodeWave()`）后经 `ctx.remote.speech.transcribe()` 发往 Host。
   - 挂载在 `conversation.input.activity` 插槽（`mount.ts:45-47`），并支持设备选择（`MicrophonePicker.tsx`）与权限/中断错误分类（`RecordingError`）。
5. **扩展性**：`voice-input-bundle/README.zh.md:64` 明确指出，`ctx.speechToText.register()` 支持注册**额外自定义 Provider**（如本地 GPU Whisper 或云端 STT API）。

---

### 1.2 本机 Linux 运行环境探测（只读）

| 探测项 | 实测结果 | 对 ASR 方案的影响 |
|---|---|---|
| OS / 内核 | Ubuntu 22.04 (`Linux 6.8.0-149-generic x86_64`) | 需关注 Linux 浏览器麦克风权限与 Speech API 后端限制 |
| 内存 | 62 GiB RAM | 充足，可无压力常驻本地 ASR 模型 |
| GPU / VRAM | **NVIDIA GeForce RTX 4060 Laptop GPU, 8188 MiB** | **极佳**：8 GB VRAM 足以全量加载 `whisper-large-v3-turbo` (FP16/GGML) 实现毫秒级转写 |
| 系统媒体工具 | `ffmpeg` (`/usr/bin/ffmpeg`), `arecord` (`/usr/bin/arecord`), `python3` | 具备音频转换与 Python 宿主条件（`sox` 未安装） |
| 浏览器 | **Google Chrome `156.0.8078.47`**, **Mozilla Firefox `161.0`** | Chrome 存在专有 Google Speech key；纯 Chromium 未安装 |
| 本地 ML 包 | `torch` / `whisper` / `faster_whisper` / `funasr` / `sherpa_onnx` / `whisper-cpp` 均未安装 | 若选用本地 Whisper GPU 服务，需独立安装运行时；DSH 自带 `sherpa-onnx-node`（随 dsh 依赖安装） |

---

### 1.3 主流 ASR 候选方案对比

#### 1. 浏览器原生 Web Speech API (`SpeechRecognition` / `webkitSpeechRecognition`)
- **文档**：[MDN SpeechRecognition](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition)
- **Linux 浏览器兼容性与可靠性**：
  - **Mozilla Firefox**：标准版默认**不支持** `SpeechRecognition`（需手动开启 `about:config` 实验标志且缺乏稳定后端）。
  - **Linux 开源 Chromium / Electron**：**不可用**。Web Speech API 规范本身不含识别引擎；开源 Chromium 缺少 Google 专有 API 密钥，调用 `recognition.start()` 会直接抛出 `network` 错误（即使通过环境变量注入 Google Cloud Speech key，在新版 Chromium 上也常受端点校验限制）。
  - **官方 Google Chrome**：可用（带 `webkitSpeechRecognition` 前缀），但音频仍强制上传至 Google 闭源服务器，无法离线，且在国内网络环境下连接 Google Speech 后端极不稳定。
- **结论**：不适合作为 DSH Web 插件的可靠主通道。

#### 2. 本地 Whisper (`whisper.cpp` Server / `faster-whisper`) + 浏览器 `MediaRecorder`
- **官方仓库**：
  - [`ggml-org/whisper.cpp`](https://github.com/ggml-org/whisper.cpp)（内置 `whisper-server` HTTP 服务，支持 OpenAI `/inference` 或 `/v1/audio/transcriptions` 接口）
  - [`SYSTRAN/faster-whisper`](https://github.com/SYSTRAN/faster-whisper)（基于 CTranslate2 CUDA 引擎）
- **本机 RTX 4060 (8GB VRAM) 表现**：
  - 模型推荐 **`large-v3-turbo`**（~809M 参数，4 层 decoder，英文学术/工程专有名词识别率接近 `large-v3`，速度提升 2–4x）。
  - `whisper.cpp` (CUDA, F16 GGML)：约占用 **2.4–2.8 GB VRAM**，冷启动极快，单二进制零 Python 依赖。
  - `faster-whisper` (CUDA, `float16` / `int8`)：约占用 **3.5–6.0 GB VRAM**，适合 Python/FastAPI 服务。
- **DSH 集成**：极其契合 DSH 现有 `SpeechToText` 架构——只需在 Host 插件中通过 `ctx.speechToText.register()` 注册一个 `whisper-local` Provider，将 `SpeechInput.audio` (16kHz WAV) POST 至本地 `whisper-server` (`127.0.0.1`) 即可复用 `client-ui-voice-input` 或自定义按键录音 UI。

#### 3. 本地轻量级模型（SenseVoiceSmall / Moonshine / Sherpa-ONNX）
- **官方仓库**：
  - [`FunAudioLLM/SenseVoice`](https://github.com/FunAudioLLM/SenseVoice)
  - [`k2-fsa/sherpa-onnx`](https://k2-fsa.github.io/sherpa/onnx/)
- **性能与精度**：
  - **SenseVoiceSmall (ONNX INT8)**：DSH 0.2.1-rc.2 **已原生内置**（`speech-to-text-sensevoice`），非自回归架构，10s 音频推理仅 ~70 ms，RTF ~0.05，支持中/英/日/韩/粤 5 语种。但作为多语种轻量模型，其在**纯英文复杂工程术语、连读口语**上的词错率（WER）通常高于 `whisper-large-v3-turbo`。
  - **Moonshine**（Useful Sensors）：专为端侧英文低延迟设计，但 DSH 未内置，需自行桥接 Python/ONNX Runtime。

#### 4. 云端 STT API（Groq / OpenAI / Deepgram / SiliconFlow）
- **官方定价与模型**：
  - **Groq Speech-to-Text** ([Groq Docs](https://console.groq.com/docs/speech-to-text))：`whisper-large-v3-turbo` **$0.04 / 小时**（~$0.00067/分钟），`whisper-large-v3` **$0.111 / 小时**，LPU 推理极快，兼容 OpenAI `/v1/audio/transcriptions`，提供免费开发者额度。
  - **OpenAI Speech-to-Text** ([OpenAI Guide](https://platform.openai.com/docs/guides/speech-to-text))：`gpt-transcribe` **$0.0045 / 分钟**（~$0.27/小时），`whisper-1` / `gpt-4o-transcribe` **$0.006 / 分钟**（注：`whisper-1` 等旧接口已标注于 2027-02-26 退役）。
  - **Deepgram Nova-3** ([Deepgram Pricing](https://deepgram.com/pricing))：批处理单语 **$0.0043 / 分钟**，流式单语 **$0.0077 / 分钟**，英文工程/学术准确率极高，支持流式 WebSocket。
  - **SiliconFlow (`FunAudioLLM/SenseVoiceSmall`)** ([SiliconFlow Docs](https://docs.siliconflow.cn/))：在线 `SenseVoiceSmall` API 目前提供免费调用，国内直连无需代理。

---

### 1.4 对比矩阵

| 方案 | 首字/整段延迟 (1min 音频) | 英文工程术语准确率 | Linux 浏览器可靠性 | 成本与离线能力 | DSH 插件集成复杂度 |
|---|---|---|---|---|---|
| **DSH 内置 `SenseVoiceSmall` (`sherpa-onnx-node`)** | 极低 (~0.3–1s, CPU) | 中等（中英混合好，生僻英文略逊 Whisper） | **高**（标准 `getUserMedia` + `MediaRecorder`） | **免费 / 完全离线** | **零开发**（启用内置 Bundle 即可） |
| **本地 `whisper.cpp` (`large-v3-turbo`, RTX 4060 CUDA)** | 极低 (~0.5–1.5s, GPU) | **极高**（接近 `large-v3`） | **高**（Host 转发 WAV） | **免费 / 完全离线**（占 ~2.6GB VRAM） | **低**（注册自定义 `SpeechProvider` 调用本地 HTTP） |
| **云端 Groq (`whisper-large-v3-turbo`) / Deepgram (`nova-3`)** | 低 (~0.5–2s，取决于网络) | **极高** | **高**（Host 转发） | 按量极低（~$0.0007–$0.004/min），需联网 | **低**（注册云端 `SpeechProvider` + `ctx.credentials`） |
| **浏览器 Web Speech API (`SpeechRecognition`)** | 实时流式 | 高（Google 后端） | **极差**（Firefox 不支持、Chromium 报错、Chrome 依赖 Google 连接） | 免费但强联网且受限 | 不推荐 |

**Part 1 推荐结论**：
1. **零配置起步（MVP）**：直接启用 DSH 内置的 `@deepseek-ai/dsh-experimental-voice-input-bundle`（SenseVoiceSmall INT8），即可在浏览器安全上下文（`localhost` / HTTPS）下获得稳定的 16kHz WAV 采集、实时波形与转写插入能力。
2. **高精度进阶（推荐）**：基于本机 **RTX 4060 8GB**，部署 `whisper.cpp` (`whisper-server` + `ggml-large-v3-turbo.bin` CUDA) 或接入 Groq `whisper-large-v3-turbo`，通过 DSH 的 `ctx.speechToText.register()` 注册为第二 `SpeechProvider`，兼顾英文工程词汇高准确率与按住说话（hold-to-speak）低延迟。

---

## 第二部分：多模型调用通道方案调研（DSH vs Antigravity）

用户现状：主要通过 API 使用 DSH，同时拥有 **OpenCode-Go 订阅** 与 **DeepSeek 官方 API Key**，希望评估在准备/练习工作流中将它们作为异构 Subagent 接入 DSH 或 Antigravity 的可行性与最低摩擦方案。

### 2.1 DSH 0.2.1-rc.2 原生异构多模型编排机制

通过检查 DSH 源码，**DSH 原生完整支持多 Provider 路由与异构 Subagent 调度**，且已内置 DeepSeek 与 OpenCode-Go 的目录定义：

1. **多 Provider 适配器 (`@deepseek-ai/dsh-llm-pi-ai`)**：
   - `packages/bundle/base/cordis.patch.yml:128-136` 默认以“休眠态”挂载了 `llm-pi-ai`，一旦用户在 Web 设置（Models 页面）或配置中填入 `providers` 字典，对应路由立即生效，无需重启。
   - `packages/llm/llm-pi-ai/src/provider-data.generated.ts` 已原生收录：
     - `'deepseek'`: `{ env: ['DEEPSEEK_API_KEY'], defaultBaseURL: 'https://api.deepseek.com' }` (`L18`)
     - `'opencode'`: `{ env: ['OPENCODE_API_KEY'] }` (`L35`)
     - `'opencode-go'`: `{ env: ['OPENCODE_API_KEY'] }` (`L36`)
   - 同时支持任意自定义 OpenAI 兼容网关（`packages/llm/llm-pi-ai/src/config.ts:92-150` 与 `README.zh.md:59-72`）：通过 `api: 'openai-completions'`、`baseURL`（如 OpenCode Go 端点 `https://opencode.ai/zen/go/v1`）、`apiKeyEnv`（经 `ctx.credentials` 安全解析，不将密钥明文写入配置文件）及 `models` 列表声明即可接入。
2. **Subagent 异构模型选择 (`tool-subagent` + `subagent-model-selection-settings`)**：
   - 在 `packages/bundle/web-app/presets/cordis.patch.yml:92-102` 中，`tool-subagent` 已配置 `modelSelectionSettings: true`。
   - `packages/bundle/web-app/cordis.patch.yml:66` 挂载了 `@deepseek-ai/dsh-tool-subagent/model-selection-settings`，配合设置界面 `packages/client/ui-settings-subagent/src/client/subagent-model-selection-card-controller.ts`（`SUBAGENT_MODEL_SELECTION_NS = 'subagent-model-selection-settings'`），用户可在 Web 设置中开启 **Subagent Model Selection** 并勾选允许的子模型白名单（`AllowedSubagentModel: { provider, model }`）。
   - 开启后，主 Agent 会获得 `list_subagent_models` 工具，且 `subagent` 工具开放 `provider`、`model`、`reasoning_effort` 参数（`packages/subagent/tool-subagent/src/index.ts:242-261`、`model-selection.ts:99-150`），支持在每次委派时指定不同模型，并通过 `assertAllowedModelSelection` 与 `preflightChildLlmRoute` 校验路由合法性。
3. **PTC 工作流异构路由 (`@deepseek-ai/dsh-workflow-ptc`)**：
   - `packages/bundle/web-app/presets/cordis.patch.yml:103-108` 同时启用了 `workflow-ptc`。
   - 在 `packages/workflow/workflow-ptc/src/host.ts:48-59, 213-216` 中，工作流脚本发起每个子任务时可直接传入 `provider` 与 `model`（覆盖 `agentOptions`），实现单次编排内多模型并发/流水线协作。
4. **插件直调**：自定义 Host 插件亦可直接注入 `ctx.llm` 或创建子 `Session` 并传入 `agentOptions: { provider, model }`。

---

### 2.2 Antigravity CLI (`agy`) 外部模型调用能力核实

依据本机 `agy` CLI 实测输出与内置定制化文档（`/home/v2r/.gemini/antigravity-cli/builtin/skills/agy-customizations/SKILL.md`、`docs/mcp_servers.md`、`antigravity_guide/references/cli.md`、`sdk.md`）：

1. **原生模型与 Subagent 限制**：
   - 执行 `agy models` 实测可见，Antigravity CLI 原生仅提供平台托管模型（`gemini-4-neon-*`、`gemini-4-carbon-*`、`gemini-4-hydrogen-*`、`gemini-pro-orchestrator-*`、`claude-opus-5-5-*`、`claude-sonnet-5-5-*`）。
   - `agy --help`、`~/.gemini/antigravity-cli/settings.json` 及 [Antigravity CLI 文档](https://antigravity.google/docs/cli/reference.md) **均不支持**在交互式 CLI 会话中将外部 OpenAI 兼容端点（DeepSeek 官方 API / OpenCode-Go）配置为原生 `invoke_subagent` 的模型路由。
2. **Antigravity 调用外部 API 的合法可行通道**：
   - **通道 A：MCP Server（Stdio / Streamable HTTP）**（`agy-customizations/docs/mcp_servers.md:12-71`）：通过 `~/.gemini/config/mcp_config.json` 或 `agy mcp add` 注册一个本地 MCP Server，封装 DeepSeek / OpenCode-Go 的 Chat Completions 调用并暴露为 MCP Tool，供 Antigravity Agent 调用。
   - **通道 B：Skill / CLI 脚本 (`run_command`)**：编写轻量脚本（Python/Node）读取环境变量中的 API Key 发起请求，由 Agent 按需执行。
   - **通道 C：Antigravity Python SDK (`google-antigravity`)**（`antigravity_guide/references/sdk.md` & [官方 SDK 文档](https://antigravity.google/docs/sdk)）：在独立 Python 自动化脚本中使用 `LocalOpenAIAgentConfig` 对接 OpenAI 兼容服务端（但不作用于 `agy` CLI 交互式主会话）。

---

### 2.3 最低摩擦异构多模型架构建议

| 维度 | 方案 1：以 **DSH 0.2.1-rc.2** 为统一异构编排底座（**推荐**） | 方案 2：在 **Antigravity CLI (`agy`)** 中通过 MCP 桥接外部 API |
|---|---|---|
| **DeepSeek 官方 + OpenCode-Go 接入** | **原生支持**：在 DSH Web Models 设置中配置 `llm-pi-ai` 的 `deepseek` 与 `opencode-go`（或自定义 `openai-completions` + `https://opencode.ai/zen/go/v1`），凭据经 `apiKeyEnv` / `ctx.credentials` 管理 | **需自建桥接**：编写 MCP Server 包装 OpenAI-compatible HTTP 调用，维护工具 schema 与鉴权 |
| **Subagent / 角色分工** | **原生支持**：开启 `subagent-model-selection-settings` 后，主 Agent / `workflow-ptc` / Scenario Drill 插件均可按任务动态切换 `{ provider, model }` | 仅能作为普通 MCP 工具调用单轮/无状态请求，无法共享原生 `invoke_subagent` 的工作区隔离与流式面板 |
| **练习工作流契合度** | **最高**：语音输入（`speechToText`）+ 练习卡片持久化 + 多模型 Coach/Evaluator 全部收敛在同一个 DSH Host/Client 插件中 | 适合作为仓库开发期编码助手（如当前 Swarm 研发），不适合作为练习运行时本身 |

**Part 2 推荐结论**：
- **开发期**：继续使用 Antigravity (`agy`) 原生模型进行代码研发与评审。
- **练习运行时 & 异构多模型编排**：以 **DSH (`llm-pi-ai` + `subagent-model-selection-settings`)** 作为唯一运行时底座——在 DSH 中同时配置 `deepseek`（官方 API）与 `opencode-go`（OpenCode-Go API），由主 Agent 或 Scenario Drill 插件按角色路由模型（例如：主控/快速追问用低延迟模型，深度评估/出题用推理模型），实现零额外代理、零 MCP 胶水代码的最低摩擦多模型协作。
