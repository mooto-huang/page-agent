# Plan Mode 插件设计方案与需求规格

> **状态**：设计定稿（分支：`feat/ext-plan-mode`）  
> **适用范围**：`packages/extension`（参考 `plugins/tab-guard` 低侵入插件模式，`@page-agent/core` 零改动）

---

## 1. 原始需求与问题背景

### 1.1 问题起源

在 `erp-stress-test` 等多页签、大批量循环长任务场景中（例如在系统 A 读取 50 条产品订单并在系统 B 逐条搜索录入，单条约 7–8 步，累计 300–400 步）：

1. **上下文线性膨胀**：当前 [PageAgentCore](../../core/src/PageAgentCore.ts) 在单次 `execute()` 循环中，每一步都会把 `this.history` 里从第 1 步开始的所有 `<step_N>` 全量拼入 `<agent_history>`。实测运行到第 158–324 步时，`prompt_tokens` 已达到 `41,000`–`71,000+`。
2. **模型长上下文格式漂移**：在自部署或较轻量的模型（如 `deepseek-v4.1-flash-1017`）上，超大上下文中包含大量已完成记录的噪声，极易诱发模型注意力退化，出现直接复述输入 `<agent_state>/<browser_state>` XML、输出 `<tool_uses>` 等非标准文本而中断的问题，同时带来高昂的 token 成本与延迟。
3. **现有外部批处理的局限**：虽然测试页 `erp-stress-test/page-a.html` 通过外部 JS 循环多次调用 `window.PAGE_AGENT_EXT.execute()` 可以清空历史，但通用业务网页无法要求页面自带外部脚本——用户希望**直接在扩展侧边栏输入一个复杂长任务**，由 Agent 自己完成“拆解 → 逐段隔离执行 → 完成后丢弃子上下文”。

### 1.2 核心想法

引入 **Plan Mode（计划模式）**，采用**主任务（Planner）与子任务（Worker）双层上下文隔离架构**：

- **主任务（Planner）**：只负责理解总目标、查看当前状态、拆解出阶段性子任务或批次、依次派发子任务，并根据子任务返回的结果摘要推进下一步或收尾。主任务上下文中**不包含子任务内部的每一步 DOM 树和微操细节**。
- **子任务（Worker）**：每次接到主任务派发的单个子任务目标后，在**独立的全新上下文**（`history = []`，`step = 0`）中操作页面；完成后通过 `done` 返回简洁的结果摘要给主任务，子上下文随即销毁，避免历史污染后续循环。
- **插件化低侵入**：参考 `packages/extension/src/plugins/tab-guard/` 的实现方式，将计划模式收敛到独立插件目录 `packages/extension/src/plugins/plan-mode/`，可独立开关、不改动 `@page-agent/core`。

### 1.3 前置边界说明

- **Plan Mode 解决的问题**：长任务上下文无限膨胀、已完成循环的历史噪声污染、单次任务触及 `maxSteps` 上限以及高 token 消耗。
- **Plan Mode 不解决的问题**：单个请求层面因 `tool_choice` 被删除或服务端 tool-call parser 异常导致的协议格式错误（即便上下文只有几千 tokens，未开启强制 `tool_choice` 时仍可能发生）。两者为互补关系，建议配合服务端/客户端 `tool_choice` 修复一并使用。

---

## 2. 设计目标与非目标

### 2.1 设计目标

1. **低侵入接入**：复用 `PageAgentCore` 现有的构造注入点（`pageController`、`customTools`、`customSystemPrompt`、`onBeforeStep`、`onDispose`）与 `MultiPageAgent.execute()` 异步前置钩子，**`@page-agent/core` 零改动**，也不改 `useAgent.ts` / `hub-ws.ts` / `content.ts`，只在 `MultiPageAgent.ts`、`main-world.ts` 及设置面板做最小挂载。
2. **上下文严格隔离**：每个子任务独立拥有 `history = []` 与独立的 LLM 对话输入，主任务仅记录每次 `run_subtask` 调用入参与精简摘要，且最新计划表仅在当前步 `<browser_state>` 中展示，避免写入 `<agent_history>` 造成二次膨胀。
3. **基础设施无感衔接**：子任务运行期间不破坏主任务建立的 `TabsController` Tab Group、`tab-guard` 后台保活/CDP 调试连接、`tab-guard/content.ts` 遮罩同步以及 `isAgentRunning` 状态心跳。
4. **可中断、可观测与防重录**：用户点击停止（`stop()`）时，通过 `AbortSignal` 级联中止正在运行的子任务并等待其安全退出；子任务超步数或异常时提取最后状态避免重复录入；侧边栏转发子任务实时活动状态。

### 2.2 非目标（一期暂不做）

- **不并行执行多个子任务**：浏览器共享登录态、Cookie 与后台焦点约束，一期坚持串行派发子任务，保证确定性与可追溯性。
- **不直接改写 `PageAgentCore` 内核循环**：不为了 Plan Mode 修改 `PageAgentCore` 的单循环状态机或扩展核心事件协议。

---

## 3. 总体架构设计

### 3.1 执行模型：动态派发（Planner Tool 模式）

相比“一次性静态生成全部子任务 JSON 再依次跑完”的流水线，采用 **Planner 通过工具动态派发 `run_subtask`** 更适合网页场景（许多列表页存在分页或动态加载，第 1 步无法看到第 2 页以后的数据）：

```mermaid
flowchart TD
    User["用户输入长任务"] --> Planner["主任务 Planner (MultiPageAgent)<br/>维护全局计划与子任务摘要"]
    Planner -->|"调用 update_plan"| PlanState["计划清单<br/>通过 browserState.header 注入最新视图"]
    Planner -->|"调用 run_subtask(goal, plan_item_id)"| Worker["子任务 Worker (独立 PageAgentCore)<br/>全新 history = []，独立上下文"]
    Worker -->|"复用 subtaskPageController + tabTools"| Browser["浏览器多页签<br/>(tab-guard / cdpGuard 保持生效)"]
    Worker -->|"调用 done(text, success)"| Summary["返回精简结果摘要 + 客观页签状态<br/>dispose 并销毁子上下文"]
    Summary --> Planner
    Planner -->|"全部子任务完成后调用 done"| Finish["任务结束，汇总结果"]
```

### 3.2 主任务与子任务的职责与工具边界

| 维度            | 主任务（Planner）                                                                                                                 | 子任务（Worker）                                                                                                      |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 运行载体        | `MultiPageAgent`（顶层生命周期管理）                                                                                              | 独立 `PageAgentCore` 实例（无顶层 `init`/`dispose` 对共享资源的影响）                                                 |
| 上下文范围      | 总目标 + 最新 `<current_plan>`（观测期注入）+ 各子任务入参/摘要                                                                   | 仅当前子任务 `goal`（+ 可选 `context`）+ 本次步骤历史                                                                 |
| 工具集          | `update_plan`、`run_subtask`、`done`、`wait`、`ask_user`、`scroll`、`scroll_horizontally`、Tab 工具                               | 标准 DOM 操作工具（`click_element_by_index`、`input_text`、`select_dropdown_option`、`scroll` 等）+ Tab 工具 + `done` |
| 被屏蔽的工具    | 默认屏蔽 `click_element_by_index`、`input_text`、`select_dropdown_option`（可通过配置开启），防止主任务直接下场操办导致上下文膨胀 | **不包含** `run_subtask` / `update_plan` / `ask_user` / `execute_javascript`，防止递归套娃与生命周期冲突              |
| `maxSteps` 预算 | 启用 Plan Mode 时直接采用 `plannerMaxSteps`（默认 `100`）；关闭时回退常规 `Advanced -> Max Steps`（默认 `40`）                    | 受 `subtaskMaxSteps`（默认 `25`）封顶钳制                                                                             |

> 注：主任务保留 `scroll` 与 Tab 工具，并可在遇到分页/筛选列表时派发只读采集子任务（或在当前页直接滚动读取），获取下一批条目后继续派发录入子任务。

---

## 4. 关键工程问题与插件设计细节

### 4.1 插件目录结构（对齐 `packages/extension/src/plugins/tab-guard/`）

```text
packages/extension/src/plugins/plan-mode/
├── index.ts                 # 统一导出
├── storage.ts               # PlanModeConfig 持久化、数值边界校验与变更订阅
├── storage.test.ts
├── prompts.ts               # Planner / Worker 系统提示词拼装与 <current_plan> 格式化
├── prompts.test.ts
├── controller.ts            # createPlanMode 插件核心（工具、双层代理、生命周期、指标与活动转发）
├── controller.test.ts
└── PlanModeSettings.tsx     # 开关与步数参数设置 UI
```

### 4.2 配置定义与覆盖机制（`storage.ts`）

```ts
export const PLAN_MODE_STORAGE_KEY = 'planModeConfig'

export const PLAN_MODE_LIMITS = {
    plannerMaxSteps: { min: 5, max: 500 },
    subtaskMaxSteps: { min: 3, max: 100 },
} as const

export interface PlanModeConfig {
    /** 是否启用 Plan 模式（默认 false） */
    enabled: boolean
    /** 主任务最大步数（默认 100，钳制范围 [5, 500]） */
    plannerMaxSteps: number
    /** 单个子任务最大步数（默认 25，钳制范围 [3, 100]） */
    subtaskMaxSteps: number
    /** 是否允许主任务直接点击/输入（默认 false，强制通过 run_subtask 委派） */
    allowDirectDomActionsInPlanner: boolean
}
```

- **`maxSteps` 优先级**：启用 Plan Mode 时直接采用 `plannerMaxSteps`（用户调小同样生效）；未启用 Plan Mode 时回退到常规 `Advanced -> Max Steps`（默认 `40`）。
- **数值归一化与写入串行化**：`normalizePlanModeConfig()` 对布尔值做类型校验，对数值字段校验 `Number.isFinite` 后四舍五入并按 `PLAN_MODE_LIMITS` 钳制；`savePlanModeConfig()` 采用与 `tab-guard/storage.ts` 相同的 `saveQueue` 串行队列，避免并发更新覆盖及存储异常破坏队列。
- **调用侧覆盖（Programmatic Override）**：`MultiPageAgentConfig` 与 `main-world.ts` 的 `ExecuteConfig` 支持可选 `planMode?: Partial<PlanModeConfig> | false` 覆盖，允许外部批处理脚本（如 `erp-stress-test/page-a.html` 自带分批驱动）显式禁用或按任务定制参数，避免与外层循环套娃。
- **单次任务临时触发（`/plan` 斜杠命令）**：即使全局开关处于关闭状态，在任务开头输入 `/plan <任务内容>`（支持空白/换行分隔，不区分大小写）也可临时仅为当前任务开启 Plan Mode，不修改 `chrome.storage.local` 持久化配置；下一次不带 `/plan` 的任务自动从基线还原。若调用侧显式传入 `planMode: false`，则忽略 `/plan` 命令以保持硬禁用优先级。

### 4.3 核心耦合点的低侵入解法（`controller.ts`）

参考 `createTabGuard()` 的接口风格，定义 `createPlanMode(options)` 返回 `PlanModeInstance`：

1. **异步配置加载与生命周期同步（覆写 `MultiPageAgent.execute()`）**
    - **原因**：[PageAgentCore.execute()](../../core/src/PageAgentCore.ts) 在进入 `await onBeforeTask?.(this)` 之前就缓存了 `const maxSteps = this.config.maxSteps`；同时 `useAgent.ts` 会在多轮任务间**复用同一个 `MultiPageAgent` 实例**，而 `<PlanModeSettings />` 直接将开关持久化到 `chrome.storage.local`，切换开关并不会重建 Agent 实例。
    - **解法**：
        - 在 `MultiPageAgent` 构造函数执行 `super(...)` 后立即快照基线：`baseline = { tools: new Map(this.tools), systemPrompt: this.config.customSystemPrompt, maxSteps: this.config.maxSteps }`。
        - 覆写 `MultiPageAgent.execute(task)`：先做非侵入前置守卫（若 `this.disposed || this.status === 'running' || !task` 直接走 `super.execute(task)` 避免并发请求篡改正在运行的工具集）；当 `configOverride !== false` 时通过 `parsePlanModeCommand(task)` 解析开头 `/plan` 命令（仅匹配消息起始的 `/plan` + 空白/换行，避免误伤 URL 路径中的 `/plan`），剥离前缀得到干净的 `effectiveTask` 与单次覆盖 `taskOverride = { enabled: true }`（若剥离后为空字符串直接由 `super.execute('')` 抛出校验错误）；随后调用 `await this.#planMode.prepareForTask(this, this.#baseline, taskOverride)` 读取并锁定本次任务的配置快照（合并 `configOverride` 与 `taskOverride`），清理上次任务的 `planItems` 与计数；若启用则注入 Planner 工具集/提示词/`plannerMaxSteps`（默认移除直操 DOM 工具），若关闭则从基线干净还原，再调用 `super.execute(effectiveTask)`。
        - 这样 SidePanel、Hub、`window.PAGE_AGENT_EXT` 三处入口均自然支持 `/plan`，且 `useAgent` / 历史数据库保留原始 `/plan ...` 文本使得 History 中的 **Run again** 重跑可自动沿用 Plan Mode，同时底层 `<user_request>` 与 Chrome Tab Group 标题保持干净无前缀；支持同一实例上“开启 → 关闭 → 再开启”及“单次 `/plan` → 普通任务”无缝切换。

2. **双层控制器代理（`wrapPageController` + `createSubtaskPageController`）**
    - **勘误说明**：扩展中 [RemotePageController](../src/agent/RemotePageController.ts) 的 `showMask()`、`hideMask()`、`dispose()` 本身均为空实现，页面遮罩实际上由 `tab-guard/content.ts` 轮询 `isAgentRunning` / `agentHeartbeat` / `currentTabId` 驱动，独立 `PageAgentCore` 子实例不会干扰该心跳。
    - **代理职责**：
        - **Worker 专用代理（`createSubtaskPageController`）**：包装底层（经 `tab-guard` 包装后的）`pageController`，始终将 `showMask`、`hideMask`、`dispose` 拦截为空操作，`cleanUpHighlights` 与所有读取/DOM 方法照常透传。这样子任务结束时即可安全调用 `subAgent.dispose()` 释放监听器与引用，且即使在单测或真实 `PageController` 场景下也不会误关闭遮罩或销毁共享控制器。
        - **Planner 外层代理（`wrapPageController`）**：当 `activeSubtaskCount > 0` 时同样对 `showMask`/`hideMask`/`dispose` 做兜底屏蔽；当处于 Planner 观测阶段（`taskConfig.enabled && activeSubtaskCount === 0 && planItems.length > 0`）时，拦截 `getBrowserState()` 返回一个浅拷贝并在 `header` 末尾追加当前最新的 `<current_plan>...</current_plan>`。这样计划表永远只以**最新单份**出现在当前步的 `<browser_state>` 中，完全不写入 `<agent_history>`，彻底杜绝历史滚雪球。

3. **工具契约与步数压缩（`update_plan` + `run_subtask`）**
    - **`update_plan`**：接收 `{ items: Array<{ id, title, status, note? }> }`（上限 `50` 项，按 `id` 去重保序更新，`note` 截断至 `160` 字符）。因为最新清单已通过 `<browser_state>` 注入，工具返回值只需返回**单行紧凑确认**（如 `✅ Plan updated (3/10 completed, 1 in_progress, 6 pending). Next: ...`），避免历史步骤里重复粘贴整张计划表。
    - **`run_subtask`**：参数统一采用与核心工具一致的 snake_case 命名：`{ goal: string, context?: string, plan_item_id?: string, max_steps?: number }`。
        - **`plan_item_id` 自动联动**：若指定了已存在的计划项 ID，启动子任务前自动置为 `in_progress`，结束后按成败自动置为 `completed` / `failed` 并写入截断备注，省去 Planner 每批前后额外花 1–2 步手工调用 `update_plan`。
        - **`max_steps` 封顶钳制**：`clamp(input.max_steps ?? config.subtaskMaxSteps, 1, config.subtaskMaxSteps)`。
        - **返回值限长**：对 Worker `done.text` 设置 `3000` 字符上限（超出部分截断提示），既允许只读采集子任务回传结构化批量数据，又防止异常长文本污染主任务上下文。

4. **复用 `TabsController`、失败防重录、客观回执与取消级联**
    - **共享多页签与 `tab-guard`**：`run_subtask` 内直接创建 `new PageAgentCore(...)`，复用共享的 `tabsController`（通过 `createTabTools(tabsController)`）与 `subtaskPageController`；`onBeforeStep` 调用 `tabsController.syncTabs()` 与 `tabsController.waitUntilTabLoaded(tabId, { signal })`；**不传** `onBeforeTask`（避免重置 Tab Group）、**不传** `onAfterTask` / `onDispose` / `onAskUser`。
    - **Worker 内部失败与超步数防重录**：当 Worker 未经 `done` 退出（例如达到 `subtaskMaxSteps` 被强行截断或内部 LLM 报错）时，从 `subResult.history` 末尾提取最后 1–2 步的非空 `reflection.memory` 与最后一个 `action` 结果（截断至 `300` 字符）拼入返回摘要，让 Planner 明确知道前几条已处理到哪里，避免整批重跑导致重复录入。
    - **`onBeforeStep` 等外层抛错捕获**：`PageAgentCore` 的 `onBeforeStep` 位于内层 `try/catch` 之外，一旦 `waitUntilTabLoaded` 抛出页面未加载等错误会直接 reject `subAgent.execute()`。`run_subtask` 对其做捕获：若属于取消信号中止则重抛 `AbortError`，否则结构化返回失败文本交由 Planner 决定切换页签或重试，不击穿主循环。
    - **取消信号严格级联**：
        - 启动前检查 `signal.throwIfAborted()`；向 `signal` 注册一次性 `abort` 监听触发 `subAgent.stop()`，并等待 `subAgent.execute()` settle 后再在 `finally` 中 `subAgent.dispose()`；
        - 由于 `PageAgentCore.execute()` 内部会捕获 `AbortError` 并返回 `{ success: false, data: 'Task aborted' }`，`subAgent.execute()` 返回后必须立即再次执行 `signal.throwIfAborted()`，确保外层任务正确转入 `stopped` 状态，且不会把被用户主动停止的 `plan_item_id` 误标为 `failed`。
        - `MultiPageAgent.stop()` 中同步调用 `this.#planMode.onAbort()`（作为双保险）。
    - **客观回执与 Token 指标记录**：无论成败，代码层在 `run_subtask` 返回末尾自动追加客观后置状态（`Active tab: [Tab #<id>] <title> (<url>)` 与 `Steps: used/max`），不依赖模型自觉汇报；同时统计子任务的 `stepsUsed`、`maxPromptTokens`、`totalTokens`、`durationMs` 并通过 `console.info('[PlanMode]', ...)` 输出，保持 LLM 返回文本干净。

5. **Prompt 隔离与 Worker 配置继承矩阵（`prompts.ts`）**
    - **Planner 独立系统提示词**：不直接沿用包含大量点击与购物示例的 `extension/src/agent/system_prompt.md`，而是使用保留 `PageAgentCore` 必需协议标签的 Planner 专用系统提示词——当 `allowDirectDomActionsInPlanner === false` 时明确声明无点击/输入工具、所有点击/翻页/筛选/跨页采集都必须委派给 `run_subtask`，且 `<examples>` 只包含 `update_plan` / `run_subtask` / `switch_to_tab` / `done` 范例，减少弱模型（如 `deepseek-v4.1-flash`）产生工具名幻觉；指示 `memory` 只保留紧凑进度游标。
    - **Worker 系统提示词**：基于 `extension/src/agent/system_prompt.md` 替换目标语言后追加 `<subtask_rules>`，约束 Worker 仅完成 `<subtask_goal>`，充分利用 `<subtask_context>`，完成后立即调用 `done` 汇报客观结果与当前页签状态；阻塞或缺少必要信息时如实 `done(success=false)` 返回。
    - **Worker 配置继承矩阵**：
        - **继承**：`baseURL`、`model`、`apiKey`、`temperature`、`maxRetries`、`transformRequestBody`、`disableNamedToolChoice`、`customFetch`、`language`、`stepDelay`、`transformPageContent`、`experimentalLlmsTxt`、`instructions`（保留用户自定义的 `System Instruction`）。
        - **禁止继承 / 强制覆盖**：`experimentalScriptExecutionTool: false`、`onBeforeTask`、`onAfterStep`、`onAfterTask`、`onDispose`、`onAskUser`、`planMode`、`includeInitialTab`、`experimentalIncludeAllTabs`；`maxSteps` 使用钳制后的子任务步数上限。

6. **轻量实时活动转发**
    - 子任务运行期间监听 `subAgent` 的 `activity` 事件，将 `thinking` / `executing` / `retrying` 映射并派发到外层 `MultiPageAgent` 上（tool 名称带 `[Subtask #N · step/max]` 前缀），零改动 `cards.tsx` 与 `useAgent.ts` 即可在侧边栏和 Hub 实时看到子任务当前动作。

### 4.4 对现有文件的低侵入修改点

1. [MultiPageAgent.ts](../src/agent/MultiPageAgent.ts)：
    - 在 `MultiPageAgentConfig` 新增 `planMode?: Partial<PlanModeConfig> | false`；
    - 构造期挂载 `createPlanMode()`、`planMode.wrapPageController(...)` 并记录基线快照；
    - 覆写 `execute(task)` 解析 `/plan` 单次命令并在进入 `super.execute(...)` 前执行 `await this.#planMode.prepareForTask(this, this.#baseline, taskOverride)`；
    - 在 `stop()` 与 `onDispose` 中分别调用 `planMode.onAbort()` 与 `planMode.onDispose()`。
2. [main-world.ts](../src/entrypoints/main-world.ts)：
    - 在 `ExecuteConfig` 新增可选 `planMode?: Partial<PlanModeConfig> | false` 并在 `postMessage` 中透传。
3. [ConfigPanel.tsx](../src/components/ConfigPanel.tsx)、[sidepanel/App.tsx](../src/entrypoints/sidepanel/App.tsx) 与 [hub/App.tsx](../src/entrypoints/hub/App.tsx)：
    - 在 `<TabGuardSettings />` 下方挂载 `<PlanModeSettings />`（沿用 `TabGuardSettings` 相同的并发安全读写模式；步数输入框采用本地草稿态 + `onBlur`/回车提交校验，避免键入过程被中途钳制）；
    - 在 SidePanel 输入框检测到 `/plan` 前缀时显示紧凑模式提示条并拦截空 `/plan` 提交。

---

## 5. 分阶段实施路线与验收标准

### Phase 1：插件核心与单元测试

- 实现 `storage.ts`、`prompts.ts`、`controller.ts` 及对应的 Vitest 单元测试（`storage.test.ts`、`prompts.test.ts`、`controller.test.ts`）：
    - 验证 `storage.ts` 读写、默认值、边界钳制、并发写入串行化、错误恢复与订阅行为；
    - 验证 `prompts.ts` 在中英文及 `allowDirectDomActions` 开关下的提示词隔离与 `<current_plan>` 格式化；
    - 验证 `wrapPageController` 在子任务运行期间屏蔽 `showMask` / `hideMask` / `dispose`（同时放行 `cleanUpHighlights`）并仅在 Planner 观测期向 `header` 注入 `<current_plan>`；
    - 验证 `run_subtask` 使用独立 `PageAgentCore`（mock LLM fetch 验证第 2 个子任务的 prompt 中不包含第 1 个子任务的 `<step_N>` 历史，Worker 不含规划工具且正确继承用户 `instructions`）；
    - 验证 `plan_item_id` 自动状态流转与同一实例开/关/开热切换基线还原；
    - 验证外层 `AbortSignal` 能级联中止正在运行的子任务、等待 settle 且不误标计划项为失败；
    - 验证子任务超步数时返回末尾 `memory` / `action` 诊断信息、`onBeforeStep` 非取消异常被结构化捕获、以及子任务实时 `activity` 转发。

### Phase 2：扩展接入与 UI 设置

- 实现 `PlanModeSettings.tsx` 与 `index.ts`，接入 `ConfigPanel.tsx` 与 `hub/App.tsx`；
- 接入 `MultiPageAgent.ts` 与 `main-world.ts`；
- 运行全量单测、`prettier --check`、`typecheck`、`eslint` 与 `npm run build:ext` 构建扩展包。

### Phase 3：真实场景验证（`erp-stress-test`）

- 在 `erp-stress-test` 50 条跨页签录入压测中对比启用 Plan Mode 前后表现：
    - 通过 `[PlanMode]` 日志观察主任务与子任务各自单步 `prompt_tokens` 峰值是否稳定在可控范围内（预期不再出现 40k–70k+ 的线性滚雪球）；
    - 观察长流程的格式漂移报错率与最终 50 条对账完成率。

### Phase 4：UI 计划进度专卡与子任务明细折叠卡（已实现）

- 在 `controller.ts` 维护 `SubtaskRecord`（含实时 `history`）并通过 `planmodechange` 事件推送 `PlanModeSnapshot`，`MultiPageAgent` 暴露 `planModeSnapshot` 只读属性；
- 在 `useAgent.ts` 订阅 `planmodechange`，并在 `PlanProgressCard.tsx` 实现顶部可折叠计划进度看板（完成度进度条 + 各计划项状态/备注）与运行中子任务实时折叠卡（`LiveSubtaskCard`）；
- 在 `cards.tsx` 为 `run_subtask` 步骤增加可折叠子任务明细抽屉（`SubtaskDetailsSection`），展示子任务步数、峰值 tokens、耗时与内部每一步详情。
