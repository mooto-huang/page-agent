# Plan Mode 插件设计方案与需求规格

> **状态**：设计草案（分支：`feat/ext-plan-mode`）  
> **适用范围**：`packages/extension`（参考 `plugins/tab-guard` 低侵入插件模式）

---

## 1. 原始需求与问题背景

### 1.1 问题起源

在 `erp-stress-test` 等多页签、大批量循环长任务场景中（例如在系统 A 读取 50 条产品订单并在系统 B 逐条搜索录入，单条约 7–8 步，累计 300–400 步）：

1. **上下文线性膨胀**：当前 [PageAgentCore](file:///d:/Sources/page-agent-fork/packages/core/src/PageAgentCore.ts) 在单次 `execute()` 循环中，每一步都会把 `this.history` 里从第 1 步开始的所有 `<step_N>` 全量拼入 `<agent_history>`。实测运行到第 158–324 步时，`prompt_tokens` 已达到 `41,000`–`71,000+`。
2. **模型长上下文格式漂移**：在自部署或较轻量的模型（如 `deepseek-v4.1-flash-1017`）上，超大上下文中包含大量已完成记录的噪声，极易诱发模型注意力退化，出现直接复述输入 `<agent_state>/<browser_state>` XML、输出 `<tool_uses>` 等非标准文本而中断的问题，同时带来高昂的 token 成本与延迟。
3. **现有外部批处理的局限**：虽然测试页 `erp-stress-test/page-a.html` 通过外部 JS 循环多次调用 `window.PAGE_AGENT_EXT.execute()` 可以清空历史，但通用业务网页无法要求页面自带外部脚本——用户希望**直接在扩展侧边栏输入一个复杂长任务**，由 Agent 自己完成“拆解 → 逐段隔离执行 → 完成后丢弃子上下文”。

### 1.2 核心想法

引入 **Plan Mode（计划模式）**，采用**主任务（Planner）与子任务（Worker）双层上下文隔离架构**：

- **主任务（Planner）**：只负责理解总目标、查看当前状态、拆解出阶段性子任务或批次、依次派发子任务，并根据子任务返回的结果摘要推进下一步或收尾。主任务上下文中**不包含子任务内部的每一步 DOM 树和微操细节**。
- **子任务（Worker）**：每次接到主任务派发的单个子任务目标后，在**独立的全新上下文**（`history = []`，`step = 0`）中操作页面；完成后通过 `done` 返回简洁的结果摘要给主任务，子上下文随即销毁，避免历史污染后续循环。
- **插件化低侵入**：参考 `packages/extension/src/plugins/tab-guard/` 的实现方式，将计划模式收敛到独立插件目录 `packages/extension/src/plugins/plan-mode/`，可独立开关、几乎不改动 `@page-agent/core`。

### 1.3 前置边界说明

- **Plan Mode 解决的问题**：长任务上下文无限膨胀、已完成循环的历史噪声污染、单次任务触及 `maxSteps` 上限以及高 token 消耗。
- **Plan Mode 不解决的问题**：单个请求层面因 `tool_choice` 被删除或服务端 tool-call parser 异常导致的协议格式错误（即便上下文只有几千 tokens，未开启强制 `tool_choice` 时仍可能发生）。两者为互补关系，建议配合服务端/客户端 `tool_choice` 修复一并使用。

---

## 2. 设计目标与非目标

### 2.1 设计目标

1. **低侵入接入**：复用 `PageAgentCore` 现有的构造注入点（`pageController`、`customTools`、`customSystemPrompt`、`onBeforeStep`、`onDispose`），一期力争 **`@page-agent/core` 零改动**，只在 `MultiPageAgent.ts` 及扩展设置面板做最小挂载。
2. **上下文严格隔离**：每个子任务独立拥有 `history = []` 与独立的 LLM 对话输入，主任务仅记录每次 `run_subtask` 调用入参与返回摘要。
3. **基础设施无感衔接**：子任务运行期间不能破坏主任务建立的 `TabsController` Tab Group、`tab-guard` 后台保活/CDP 调试连接、`SimulatorMask` 页面遮罩以及 `isAgentRunning` 状态心跳。
4. **可中断与可观测**：用户点击停止（`stop()`）时，能通过 `AbortSignal` 立即级联中止正在运行的子任务；提供开关配置和完善的单元测试。

### 2.2 非目标（一期暂不做）

- **不并行执行多个子任务**：浏览器共享登录态、Cookie 与后台焦点约束，一期坚持串行派发子任务，保证确定性与可追溯性。
- **不直接删除/改写 `PageAgentCore` 内核循环**：不为了 Plan Mode 重写 `PageAgentCore` 的单循环状态机。

---

## 3. 总体架构设计

### 3.1 执行模型：动态派发（Planner Tool 模式）

相比“一次性静态生成全部子任务 JSON 再依次跑完”的流水线，采用 **Planner 通过工具动态派发 `run_subtask`** 更适合网页场景（许多列表页存在分页或动态加载，第 1 步无法看到第 2 页以后的数据）：

```mermaid
flowchart TD
    User["用户输入长任务"] --> Planner["主任务 Planner (MultiPageAgent)<br/>维护全局计划与子任务摘要"]
    Planner -->|"调用 update_plan"| PlanState["计划清单<br/>pending / in_progress / completed / failed"]
    Planner -->|"调用 run_subtask(goal, maxSteps)"| Worker["子任务 Worker (独立 PageAgentCore)<br/>全新 history = []，独立上下文"]
    Worker -->|"复用 wrappedPageController + tabTools"| Browser["浏览器多页签<br/>(tab-guard / cdpGuard 保持生效)"]
    Worker -->|"调用 done(text, success)"| Summary["返回精简结果摘要<br/>销毁子上下文"]
    Summary --> Planner
    Planner -->|"全部子任务完成后调用 done"| Finish["任务结束，汇总结果"]
```

### 3.2 主任务与子任务的职责与工具边界

| 维度            | 主任务（Planner）                                                                                                                                              | 子任务（Worker）                                                                                                      |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 运行载体        | `MultiPageAgent`（顶层生命周期管理）                                                                                                                           | 独立 `PageAgentCore` 实例（无顶层 init/dispose）                                                                      |
| 上下文范围      | 总目标 + 计划状态 + 各子任务入参/摘要                                                                                                                          | 仅当前子任务 `goal`（+ 可选 `context`）+ 本次步骤历史                                                                 |
| 工具集          | `update_plan`、`run_subtask`、`done`、`wait`、`ask_user`、`scroll`、`scroll_horizontally`、Tab 工具                                                            | 标准 DOM 操作工具（`click_element_by_index`、`input_text`、`select_dropdown_option`、`scroll` 等）+ Tab 工具 + `done` |
| 被屏蔽的工具    | 默认通过 `customTools` 设为 `null` 屏蔽 `click_element_by_index`、`input_text`、`select_dropdown_option`（可选开关允许），防止主任务直接下场操办导致上下文膨胀 | **不包含** `run_subtask` / `update_plan`，防止递归套娃                                                                |
| `maxSteps` 预算 | 较大（默认如 `100`），足够驱动几十轮子任务                                                                                                                     | 较小（默认如 `25`），约束单个子任务粒度                                                                               |

> 注：主任务保留 `scroll` 与 Tab 工具（或由主任务派发只读采集子任务），使其在面对分页列表（如 Page A 第 2 页）时能够读取下一批条目再继续派发。

---

## 4. 关键工程问题与插件设计细节

### 4.1 插件目录结构（对齐 `packages/extension/src/plugins/tab-guard/`）

```text
packages/extension/src/plugins/plan-mode/
├── index.ts                 # 统一导出
├── storage.ts               # PlanModeConfig 持久化与变更订阅
├── storage.test.ts
├── prompts.ts               # Planner / Worker 系统提示词拼装与语言适配
├── controller.ts            # createPlanMode 插件核心（工具、包装器、子任务执行）
├── controller.test.ts
└── PlanModeSettings.tsx     # 开关与步数参数设置 UI
```

### 4.2 配置定义（`storage.ts`）

```ts
export const PLAN_MODE_STORAGE_KEY = 'planModeConfig'

export interface PlanModeConfig {
    /** 是否启用 Plan 模式（默认 false） */
    enabled: boolean
    /** 主任务最大步数（默认 100） */
    plannerMaxSteps: number
    /** 单个子任务最大步数（默认 25） */
    subtaskMaxSteps: number
    /** 是否允许主任务直接点击/输入（默认 false，强制通过 run_subtask 委派） */
    allowDirectDomActionsInPlanner: boolean
}
```

### 4.3 核心耦合点的低侵入解法（`controller.ts`）

参考 `createTabGuard()` 的接口风格，定义 `createPlanMode(options)` 返回 `PlanModeInstance`：

1. **遮罩防闪烁（`wrapPageController`）**
    - 问题：`PageAgentCore.execute()` 在开始时调用 `showMask()`，在 `finally` 中必然调用 `cleanUpHighlights()` 和 `hideMask()`。若子任务直接共享 `pageController`，每次子任务结束都会把页面遮罩关掉。
    - 解法：在 `planMode.wrapPageController(pageController)` 中维护一个深度计数（或子任务激活标志 `activeSubtaskCount`）。当存在运行中的子任务时：
        - 子任务的 `showMask()` 与 `hideMask()` 转为幂等空操作（由主任务统一开关遮罩）；
        - `cleanUpHighlights()` 照常放行，确保上一个子任务的元素高亮在下一个子任务开始前清理干净。

2. **复用 `TabsController` 与 `tab-guard` 状态（子实例使用 `PageAgentCore`）**
    - 问题：`MultiPageAgent` 构造时会注册 `onBeforeTask: tabsController.init()`（重建 Tab Group、重置 `initialTabId`）、`onDispose: tabsController.dispose()` 以及 `statuschange -> tabGuard.onTaskEnd()` / `isAgentRunning: false`。
    - 解法：在 `run_subtask` 内直接创建 **`new PageAgentCore(...)`**，而不是 `new MultiPageAgent(...)`：
        - 传入同一个经过 `tabGuard` + `planMode` 包装后的 `pageController`；
        - 传入 `createTabTools(tabsController)`；
        - `onBeforeStep` 复用 `tabsController.syncTabs()` 与 `waitUntilTabLoaded(tabsController.currentTabId)`；
        - **不传** `onBeforeTask: tabsController.init()`、**不传** `onDispose`、`tabGuard.onTaskEnd()` 也不受子任务影响。
        - 这样第 1 个子任务切换到 System B 后，第 2 个子任务直接继承该页签与 CDP 保活连接继续执行。

3. **取消信号级联（`AbortSignal`）**
    - 工具 `execute(input, { signal })` 会收到外层 `PageAgentCore` 的 `AbortSignal`。
    - 启动子任务前先 `signal.throwIfAborted()`；随后向 `signal` 注册一次性的 `abort` 监听，触发时调用 `subAgent.stop()` 并同步中止当前子任务（`finally` 中移除监听避免内存泄漏）。

4. **状态与计划维护（`update_plan` + `run_subtask`）**
    - `update_plan`：接收 `{ items: Array<{ id: string; title: string; status: 'pending' | 'in_progress' | 'completed' | 'failed'; note?: string }> }`，更新插件内部的计划状态并格式化为可读文本返回给主任务（同时可供 UI 或日志消费）。
    - `run_subtask`：接收 `{ goal: string; context?: string; maxSteps?: number }`。
        - 拼装给 Worker 的任务文本（明确要求只完成当前 `goal`，遵循给出的 `context` 数据，完成后立即调用 `done` 并在 `text` 中汇总结果与关键状态，如当前停留在哪个页面/tab）。
        - 执行 `await subAgent.execute(subtaskPrompt)`；注意在异常/超时/达到 `subtaskMaxSteps` 时捕获或如实返回失败信息（包含最后状态），交由主任务决定重试或标记失败，不隐藏错误。
        - 执行结束后，显式置空/释放 `subAgent` 引用，子上下文被 GC 回收。

5. **主任务提示词与防膨胀引导（`prompts.ts`）**
    - 在 Planner 的系统提示词中明确：
        - 先读取/确认待处理范围（必要时用 `scroll` 或派发只读子任务探查列表）；
        - 用 `update_plan` 维护计划，对大批量同类条目按合理粒度拆分子任务（如 1–3 条一个子任务，或每阶段一个子任务）；
        - 每次只通过 `run_subtask` 派发一个目标清晰、包含完整必要参数（如商品名、数量、价格、收款方）的独立子任务，**不要把与当前子任务无关的全局数据塞进 `context`**；
        - `memory` 中只维护紧凑的计划进度索引，不要抄录已完成的冗长明细。
    - 在 Worker 的系统提示词中附加约束：
        - 只聚焦本次 `<user_request>` 中的子目标，完成后立刻调用 `done` 汇报客观结果与当前所在页签/URL；遇到缺失信息或阻塞时如实通过 `done(success=false)` 返回原因，由主协调者决策。

### 4.4 对现有文件的低侵入修改点

如果启用了 Plan Mode：

1. [MultiPageAgent.ts](file:///d:/Sources/page-agent-fork/packages/extension/src/agent/MultiPageAgent.ts)：
    - 引入 `createPlanMode()`，在加载配置（或传入选项）启用时：
        - `pageController` 多套一层 `planMode.wrapPageController(...)`；
        - `customTools` 合并 `planMode.getPlannerTools(...)`（含关闭主任务直接操作工具的 `null` 覆盖）；
        - `customSystemPrompt` 使用 `planMode.buildPlannerSystemPrompt(...)`；
        - `maxSteps` 采用 `planModeConfig.plannerMaxSteps`（除非调用方显式传了更大的值）；
        - `onDispose` / `stop()` 中调用 `planMode.onAbort()` / `planMode.onDispose()`。
    - 未启用时完全走原有逻辑。
2. [ConfigPanel.tsx](file:///d:/Sources/page-agent-fork/packages/extension/src/components/ConfigPanel.tsx) 与 [App.tsx](file:///d:/Sources/page-agent-fork/packages/extension/src/entrypoints/hub/App.tsx)：
    - 在 `<TabGuardSettings />` 附近挂载 `<PlanModeSettings />`（与 `TabGuardSettings` 完全相同的模式）。

> **提示**：由于插件配置存储在 `chrome.storage.local` 且 `MultiPageAgent` 构造函数是同步的（`super(...)` 必须在前），建议参考 `tab-guard` 的做法：在 `MultiPageAgent` 内按需异步读取（或在 `useAgent.ts` / `entrypoints/content.ts` 读取配置时随 `config` 一并传入 `planMode` 配置，并在 `storage.ts` 提供默认值兜底），确保构造时序清晰确定。

---

## 5. 分阶段实施路线与验收标准

### Phase 1：插件核心与单元测试

- 实现 `storage.ts`、`prompts.ts`、`controller.ts` 及对应的 Vitest 单元测试：
    - 验证 `storage.ts` 读写、默认值与订阅行为；
    - 验证 `wrapPageController` 在子任务运行期间屏蔽 `hideMask` / `showMask` 并在主任务结束时恢复；
    - 验证 `run_subtask` 使用独立 `PageAgentCore`（mock LLM fetch 验证第 2 个子任务的 prompt 中不包含第 1 个子任务的 `<step_N>` 历史）；
    - 验证外层 `AbortSignal` 能级联中止正在运行的子任务；
    - 验证子任务失败或抛出异常时主任务能收到清晰错误信息。

### Phase 2：扩展接入与 UI 设置

- 实现 `PlanModeSettings.tsx`，接入 `ConfigPanel.tsx` 与 `hub/App.tsx`；
- 接入 `MultiPageAgent.ts`（并视需要在 `useAgent.ts` / `content.ts` 同步加载配置）；
- 运行全量单测、`typecheck`、`eslint` 与 `wxt zip` 构建扩展包。

### Phase 3：真实场景验证（`erp-stress-test`）

- 在 `erp-stress-test` 50 条跨页签录入压测中对比启用 Plan Mode 前后表现：
    - 观察主任务与子任务各自单步 `prompt_tokens` 峰值是否稳定在可控范围内（预期不再出现 40k–70k+ 的线性滚雪球）；
    - 观察长流程的格式漂移报错率与最终 50 条对账完成率。

### Phase 4（可选增强）：UI 子步骤可观测性

- 若一期完成后需要在侧边栏实时查看“当前正在执行第 X 个子任务及其内部动作”，可再评估在 `useAgent` / `cards.tsx` 增加计划进度卡片和子任务 `activity` 转发（此项可独立演进，不阻塞一期可用性）。
