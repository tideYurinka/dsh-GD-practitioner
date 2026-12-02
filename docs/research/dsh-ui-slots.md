# DSH Web UI 扩展点、导航 Tab 槽位与主题规范调研

> 调研基准源码：`/home/v2r/Projects/deepseek-harness-0.2.1-rc.2/`（DSH `0.2.1-rc.2`）  
> 关联 Issue：[`tideYurinka/dsh-GD-practitioner#2`](https://github.com/tideYurinka/dsh-GD-practitioner/issues/2)

---

## 1. 「对话」「轨迹」同级顶层 Tab 扩展点（`conversation.view`）

### 1.1 「对话」与「轨迹」的定义位置

「对话」与「轨迹」是注册在会话级 list slot `conversation.view` 中的两个视图条目，而非全局侧栏面板：

- **「对话」（`chat`）**：在 `packages/client/ui-chat/src/client/apply.ts:227-237` 中通过 `ctx.slots.inject('conversation.view', ...)` 注册，`id: 'chat'`、`order: 0`、`label: () => t('view.chat')`。
- **「轨迹」（`trajectory`）**：在 `packages/client/ui-trajectory/src/client/index.ts:79-110` 中通过 `ctx.slots.inject('conversation.view', ...)` 注册，`id: 'trajectory'`、`order: 10`、`label: () => t('view.trajectory')`（中文翻译见 `packages/client/ui-trajectory/locale/zh.json` / `src/client/locales.ts:8`）。
- **槽位声明**：`conversation.view` 由 `ui-conversation` 在 `packages/client/ui-conversation/src/client/contract/slots.ts:258` 声明为：
  ```ts
  'conversation.view': { kind: 'list'; scope: 'session'; owner: ConvViewOwnerProps }
  ```
  并在 `ConversationSession` 注册表的 `children` 中挂接（`packages/client/ui-conversation/src/client/apply.ts:384-386`）。

> 区分参考：全局侧栏导航（如插件管理页 `ui-plugin-manager`）使用 root-scoped 的 `sidebar.panellist` + `main` keyed slot（`packages/client/ui-sidebar/README.md:36-38`、`packages/client/ui-plugin-manager/src/client/index.ts:12-16`），与会话内的「对话」「轨迹」Tab 属于不同层级。要在「对话」「轨迹」旁新增「小组讨论练习」Tab，目标槽位应为 `conversation.view`。

### 1.2 注册选项（`SlotRegisterOptions`）与注入 Props（`ConvViewProps`）

- **注册选项**（`packages/client/ui-slots/src/index.ts:1207-1290`、`ui-trajectory/src/client/index.ts:79-110`）：
  - `name: 'conversation.view'`
  - `id: string`（必填，`list` 类型槽位强校验 `id`，同一 `priority` 下不可重复；作为 Tab 标识与 `only` 过滤键）
  - `order?: number`（同 `priority` 下按 `order` 升序排列：`chat` 为 `0`，`trajectory` 为 `10`，建议新 Tab 使用如 `20` 或 `5`）
  - `label?: string | (() => string)`（强烈建议使用函数形式 `() => t('view.xxx')`，使语言切换时无需重注册即可刷新标题，见 `ui-trajectory/src/client/index.ts:63-66,84`）
  - `locale?: string`（绑定命名空间，使组件获得框架注入的 `t` prop）
  - `store?: StoreDecl`（可选，声明会话级持久/内存 store）
  - `children?: ChildrenDecl`（可选，声明子槽位）
  - `inject?: (sessionId: SessionId, actions?) => I`（可选，按 `sessionId` 注入业务回调与 `hooks`）
- **组件 Props（`ConvViewProps`）**（`packages/client/ui-conversation/src/client/contract/slots.ts:390-402`）：
  - 框架标准件：`sessionId`、`useSession`、`useSessions`、`useSessionStatus` 等（由 `PropsRuntime<'conversation.view'>` 提供）与 `t`（由 `PropsLocale` 提供，当配置了 `locale` 时）
  - 槽位 Owner Props（`ConvViewOwnerProps`）：
    - `inspectCall: ((callId: string) => void) | undefined`
    - `viewRequest: ConversationViewRequest | null`（包含 `{ view, focus }`，用于一次性聚焦跳转）
    - `openView: (view: string, focus: string) => void`
    - `completeViewRequest: () => void`

### 1.3 路由、激活与持久化机制

- **Tab 列表生成**：`ui-conversation/src/client/apply.ts:207-219` 的 `viewTabs()` 遍历 `slots.entries('conversation.view')`，跳过无 `id` 项，并仅对 `TRAJECTORY_VIEW_ID`（`'trajectory'`）检查 `ctx.configForms.developerTools.enabled.getSnapshot()`；**第三方注册的 Tab 不受 `developerTools` 开关限制**。当 `slots.subscribe('conversation.view', refreshViews)`、`ctx.locale.subscribe(refreshViews)` 或 `developerTools` 变化时自动刷新。
- **Tab 栏渲染与切换**：`ConversationSessionHeader`（`packages/client/ui-conversation/src/client/skeleton/ConversationSession.tsx:58-160`）在 `!hideChrome && tabs.length > 1` 时渲染 `role="tablist"`（`data-conversation-tabs=""`），点击 Tab 调用 `selectView(viewTab.id)`。
- **持久化**：`selectView` 调用 `activateView(sessionId, view)` 与 `actions.setView(view)`（`ui-conversation/src/client/apply.ts:441-444`），写入 `createConversationStore()`（`packages/client/ui-conversation/src/client/stores.ts:8,22-35`），以 `dsh.conversation.<sessionId>` 键持久化到 `localStorage`，刷新或切换会话后由 `readConversationViewPreference(sessionId)` 恢复；若目标未注册则 `resolveActiveView` 回退到 `DEFAULT_VIEW_ID`（`'chat'`，`packages/client/ui-conversation/src/client/view-selection.ts:4,15-21`）。
- **视图渲染**：`DefaultConversationViews`（`packages/client/ui-conversation/src/client/skeleton/DefaultConversationViews.tsx:33-42`）以 `renderSlot('conversation.view', ..., { only: viewId })` 单选渲染当前激活的 Tab。

### 1.4 新增「小组讨论练习」Tab 的关键约束

1. **空白会话（Blank Session）不显示 Tab 与 View**：当无会话（`sessionId === undefined`）或 `session.blank && conversationPhase(session, conversation) === 'blank'` 时，`ConversationHeader` 向 `conversation.session.header` 传入 `hideChrome: true`（`ConversationHeader.tsx:15-24`），隐藏 Tab 栏；同时 `DefaultConversationViews.tsx:32` 直接 `return null`，不渲染 `conversation.view`。即新 Tab 仅在**已有至少一轮对话内容的非空白会话**中可见并可切换。
2. **底部 Composer 栏默认常驻**：在 `ConversationContent.tsx:198-201` 中，`.scrollBody` 内依次渲染 `<Views />` 与 `composerSeat`（输入框底座），因此切到自定义 `conversation.view` 后底部的 Composer 仍保留，且容器会通过 `ResizeObserver` 在 `scroller` 上写入 `--dsh-composer-height` 与 `--dsh-conversation-viewport-height`（`ConversationContent.tsx:53-67`）。多窗格布局需预留或适配该底部高度（或视情况利用高度变量做全高布局）。
3. **`tabs.length > 1` 门限**：只要已注册 `'chat'` 与新 Tab（2 个条目），即使关闭了开发者工具（隐藏 `'trajectory'`），Tab 栏依然会显示。

---

## 2. 多窗格布局、主题 Token 与国际化规范

### 2.1 禁止直接导入 Harness Client UI 包

根据 `packages/preset/agent-preset/skills/cordis-plugin-development/references/practices.md:33-35`：
- **禁止** `require('@deepseek-ai/dsh-client-ui-primitives')` 或以模块形式导入其他 Harness Client 包（`dsh.client.inject` 仅用于排序激活，不暴露内部 UI 包）。
- **禁止**使用 `iframe` 托管独立 HTML 页面（`iframe` 无法继承宿主 `--dsw-alias-*` 主题 Token、亮暗切换和 `ctx.locale`）。
- **正确做法**：用 React 组件 + CSS Modules（不引入 Tailwind 或第三方组件库，`docs/web-styling.md:17`）在插件内自写控件，需要对齐宿主控件外观/行为时，从 `packages/client/ui-primitives/src/` 复制对应标记、CSS（将类名改写为插件前缀）及无障碍/交互逻辑（如 `SegmentedTabs.tsx` / `SegmentedControl.tsx`、`Modal` 焦点与 `Escape`、`role="switch"` + `aria-checked`），样式仅保留 `--dsw-alias-*` 引用。

### 2.2 核心 `--dsw-alias-*` 主题 Token 与样式规则

Token 权威定义位于 `packages/client/ui-theme/src/styles/design-platform.css:167-256`、`base.css:6-34` 及 `docs/web-styling.md:14-30`：

- **背景与层级**：
  - `--dsw-alias-bg-base`（主画布底色）
  - `--dsw-alias-bg-layer-1` / `--dsw-alias-bg-layer-2` / `--dsw-alias-bg-layer-3`（分层容器底色）
  - `--dsw-alias-bg-overlay`、`--dsw-alias-bg-multi-select`
- **文字与图标层级**：
  - `--dsw-alias-label-primary`、`--dsw-alias-label-secondary`、`--dsw-alias-label-tertiary`、`--dsw-alias-label-caption`、`--dsw-alias-label-dimmed`
  - `--dsw-alias-link`（链接色，`font-weight: 500`）
- **边框与分割线**：
  - `--dsw-alias-border-l1` / `l2` / `l3` / `l4`
  - **规范要求**（`docs/web-styling.md:29`）：中性实线边框与分割线统一使用 `0.5px` 细线；浮层（`Menu` / `Popover` / `Modal`）设 `border: 0` 并改用 `box-shadow: var(--dsw-elevation-panel)` 或 `var(--dsw-elevation-prominent)`，不可同时叠加 `--dsw-alias-border-*` 边框（`docs/web-styling.md:25`）。
- **交互与按钮**：
  - `--dsw-alias-interactive-bg-hover`、`--dsw-alias-interactive-bg-active`、`--dsw-alias-interactive-bg-hover-solid`
  - `--dsw-alias-button-primary-fill` / `hover`、`--dsw-alias-button-ghost-active-fill` / `border`
- **状态与强调色**：
  - `--dsw-alias-state-business-primary`（主强调蓝，同时作为 `:focus-visible` 默认聚焦环颜色 `ui-theme/README.md:66`）
  - `--dsw-alias-state-success-primary`、`--dsw-alias-state-warn-label`、`--dsw-alias-state-error-primary`
  - 注意：`--dsw-alias-brand-primary` 在浅色下近黑、深色下近白，高亮指示条/落点应使用 `--dsw-alias-brand-primary-new-colorprimary-new-color` 或 `--dsw-alias-state-business-primary`（`packages/client/ui-dockkit/README.zh.md:78`）。
- **圆角与字体**：
  - 圆角使用 `--dsw-radius-xs`（4px）、`--dsw-radius-sm`（8px）、`--dsw-radius-md`（12px）、`--dsw-radius-lg`（16px）；全圆/胶囊圆角需配 `corner-shape: round`（`base.css:18-23`、`docs/web-styling.md:24`）。
  - 字体使用 `--dsw-font-family`（正文）与 `--ds-font-family-code`（等宽/计时器数字，`base.css:9-13,29-31`）。

### 2.3 `ctx.locale` API 规范

定义于 `packages/client/locale/src/client/index.ts:399-474`（文档 `packages/client/locale/README.md:36-42`）：

- **注入声明**：插件 `inject` 数组包含 `'locale'`。
- **注册词典**：`ctx.effect(() => ctx.locale.register(NS, { zh, en }), '<plugin>: dictionaries')`
  - `register(ns, { zh, en })` 返回幂等销毁函数（卸载时自动清理）。
  - 支持 `{param}` 占位符插值。
- **绑定翻译函数**：`const t = ctx.locale.bind(NS)`
  - 返回按命名空间缓存的稳定引用 `t(key, params?)`，在当前激活语言缺失时沿 fallback 链回退，最终回退至 `'common'` 命名空间与 key 本身。
  - 注册 `conversation.view` 时传入 `locale: NS`，组件 props 也会自动获得响应式的 `t`。

### 2.4 宿主参考页面模式

针对「顶部模式切换器 + 左侧树形边栏 + 中央秒表/卡片视图」的多窗格布局，可参考以下宿主实现：
- **管理页与顶部切换器参考**：`packages/client/ui-plugin-manager/src/client/PluginManagerPage.tsx` & `PluginManagerPage.module.css`（`practices.md:34` 明确指定其为列表/管理页排版、字号、间距基准）；顶部切换器可参考 `packages/client/ui-primitives/src/SegmentedTabs.tsx`（含 `role="tablist"`、滑块指示器与 `ArrowLeft`/`ArrowRight`/`Home`/`End` 键盘导航）或 `SegmentedControl.tsx`。
- **左侧栏与滚动条契约参考**：`packages/client/ui-sidebar/README.md:54-56`、`packages/client/ui-sidebar-files/src/client/index.ts`（`--dsh-scrollbar-thumb` 悬停显现与固定滚动条预留，避免列表抖动）以及 `packages/client/ui-theme/README.md:90-92`。

---

## 3. 键盘快捷键与焦点隔离机制

### 3.1 DSH 全局快捷键分发与仲裁机制

核心实现位于 `packages/client/shortcuts/src/client/dom.ts:31-116`（说明见 `packages/client/shortcuts/README.md:30-54`）：

1. **局部优先原则（Web / Linux）**：
   - `installKeyboard` 在 `window` 捕获阶段仅做定时器重置与模态记录刷新，真正的快捷键分发 `shortcuts.dispatch(...)` 挂载在 **`window` 冒泡阶段**（`dom.ts:99-100`）。
   - 因此，组件内的 React `onKeyDown` 只要处理了按键并调用 **`event.preventDefault()`**（和/或 `event.stopPropagation()`），`dom.ts:85,92` 会将 `defaultPrevented` 传入，或在冒泡前被拦截，从而**先于宿主命令仲裁**。
2. **桌面端原生优先（macOS / Windows Desktop）**：
   - 在 macOS/Windows Desktop 上，已注册的全局可配置快捷键由原生层在 DOM 之前拦截（`shortcuts/README.md:50`）；但 `Space`、`ArrowLeft`、`ArrowRight` 属于普通导航/操作键，并非宿主全局默认快捷键，可安全在局部视图内使用。
3. **输入区域与模态识别**：
   - `dom.ts:68-76` 自动识别 `region`：`.xterm` 为 `'terminal'`，`input, textarea, select, [contenteditable="true"], [contenteditable=""]` 为 `'editable'`，其余为 `'page'`；同时通过 `modalSelector` 检测前台模态框。

### 3.2 插件安全绑定 `Space`、`ArrowLeft`、`ArrowRight` 的实践规范

1. **避免无条件挂载 `window`/`document` 全局监听**：
   - 优先将 `onKeyDown` 绑定在**插件视图的根容器或聚焦区域**（配合 `tabIndex={0}` 或内部交互元素），参考 `packages/client/ui-trajectory/src/client/TrajectoryTimeline.tsx:571-595`。
   - 仅当当前视图处于激活态且焦点在视图容器内（或容器为可见激活视图且无模态遮挡）时响应；组件卸载或切走 Tab 时（`conversation.view` 的 `{ only: viewId }` 会卸载非激活视图）自动解除监听。
2. **必须执行的四项前置守卫**（对齐 `dom.ts:70-85` 与 `ui-dockkit/README.md:42`）：
   - **输入法合成保护**：`if (event.nativeEvent.isComposing || event.keyCode === 229) return`
   - **修饰键与长按过滤**：若快捷键不带修饰键，需排除 `event.ctrlKey || event.metaKey || event.altKey`；秒表启停（`Space`）建议额外过滤 `if (event.repeat) return`，防止长按空格连续触发启停。
   - **可编辑控件与原生交互控件隔离**：
     ```ts
     const target = event.target instanceof Element ? event.target : null
     if (target?.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""], .xterm')) return
     ```
     对于 `Space`，还需注意若焦点在 `<button>` / `<a href>` / `[role="button"]` / `[role="tab"]` 上，浏览器原生 `Space` 会触发点击，应避免重复触发或明确由焦点控件自身处理。
   - **模态弹窗与已消费事件隔离**：
     ```ts
     if (event.defaultPrevented) return
     if (document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')) return
     ```
3. **消费按键**：确认处理 `Space`（防止页面滚动）、`ArrowLeft` / `ArrowRight` 后调用 `event.preventDefault()`（必要时 `event.stopPropagation()`），阻止事件冒泡触发外层滚动或宿主默认行为。

---

## 4. Client 模块格式与生命周期清理要求

### 4.1 `package.json` 规范（`dsh.client`、`exports`、`files`）

参考 `packages/util/package-manifest/src/types.ts:81-94`、`packages/client/ui-trajectory/package.json` 及技能模板 `templates/decoration/package.json`：

```json
{
  "name": "@local/my-plugin",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "exports": {
    ".": "./index.js",
    "./client": "./client.js",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg"
  },
  "files": [
    "index.js",
    "client.js",
    "cordis.patch.yml",
    "locale/*.json",
    "icon.svg"
  ],
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "immediately": true,
      "inject": [
        "@deepseek-ai/dsh-client-locale",
        "@deepseek-ai/dsh-client-ui-conversation",
        "@deepseek-ai/dsh-client-ui-renderer"
      ]
    }
  }
}
```

关键字段说明：
- `exports["./client"]`：指向浏览器 Client 入口（纯 JS 插件为 `./client.js`，编译型 TS 包为 `./lib/client.js`）。
- `dsh.client.platform`：Web 端固定为 `"web"`。
- `dsh.client.immediately`：设为 `true` 时在模块阶段预取注册（`immediately` 批次，见 `modules/src/client/manifest.ts:64-65`）。
- `dsh.client.inject`：声明需要先行到达并激活的客户端包名（**仅影响模块到达与包激活顺序，不等于允许运行时 `require` 这些包**）。
- `dsh.client.external`：仅当需要引入**非基线平台模块**时声明；基线模块表（`PLATFORM_MODULES`，见 `packages/client/web/src/platform.ts:8-15`）已内置 `react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@deepseek-ai/cordis`、`zod`、`@tanstack/react-virtual`、`@deepseek-ai/dsh-client-store`、`@deepseek-ai/dsh-client-ui-slots` 等，可直接 `require('react')` 无需额外声明。

### 4.2 浏览器 Lazy-Factory 模块格式（纯 JS vs 编译 TS）

定义于 `packages/client/modules/src/client/manifest.ts:9-17` 与 `packages/client/tsdown.client.ts:1-12,664-669`：

- 无论是纯 JS 手写还是 TS 编译产物，浏览器加载的 `./client` 文件都必须通过 `window.__ModuleLoader__.load({ id, factory })` 注册**无副作用的惰性工厂**：
  - `id` 必须与 `package.json` 的 `name` 完全一致。
  - `factory(require)` 仅在首次被 Cordis Loader 物化时执行，**禁止在工厂外部（顶层作用域）执行任何副作用**（如创建 DOM、注入 `<style>`、启动定时器）。
  - 工厂返回值导出 Cordis 插件契约：`{ inject: [...], apply(ctx) { ... } }`。
- **纯 JS vs 编译 TS**：
  - **纯 JS**（如模板 `templates/decoration/client.js`）：无需构建步骤，直接手写 `window.__ModuleLoader__.load({ id, factory(require) { ... } })`，使用 `require('react').createElement` 与组件内 `<style>` 或 `ctx.effect` 注入样式，适合轻量/零构建插件。
  - **编译 TS（TSX + CSS Modules）**：DSH 内部包使用 `packages/client/tsdown.client.ts`（基于 `tsdown` + `lightningcss`），自动将 TSX、`.module.css`（哈希类名 + `style[data-plugin-css]` 注入）与图片资源打包为单个 `window.__ModuleLoader__.load(...)` 闭包产物；外部插件若使用 TS/JSX，需自行通过打包器输出同等 `window.__ModuleLoader__.load({ id, factory })` IIFE/CJS 包装格式，并确保不打包 `react` 等基线外部依赖。

### 4.3 `ctx.effect` / `ctx.on` / `ctx.slots.inject` 清理要求

1. **`ctx.slots.inject(key, callback)`**：
   - 底层已在 `ui-renderer/src/client/registry.ts:209-271` 中用 `ctx.effect` 包装，并在槽位声明周期（`declarationEpoch`）变化或插件卸载时自动执行前一次回调返回的 disposer（`ui-slots` 的 `register()` 返回的清理函数）。
   - 回调内只需返回 `ctx.slots.register(...)` 的返回值（或 disposer 数组）。
2. **`ctx.effect` 与 `ctx.on`**：
   - 所有非槽位注册的副作用——包括 `ctx.locale.register(...)`、`ctx.shortcuts.register(...)`、自定义 `<style>` 注入、定时器、`window`/`document` 事件监听——**必须**包裹在 `ctx.effect(() => { ...; return cleanup }, 'label')` 中，或使用 `ctx.on(...)`（`ui-plugin.md:13`、`practices.md:8`）。
   - 若在组件内部动态注入局部样式，可直接渲染 React `<style>` 元素，随组件卸载自动移除（`ui-plugin.md:13`）。
   - 若涉及跨上下文注册（如在子上下文或 session 上下文注册），需同时将 disposer 挂在插件自身的 `ctx.effect` 下，确保插件单独卸载时也能完整清理（`practices.md:8`）。
