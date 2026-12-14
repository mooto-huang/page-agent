# Page Scripts 插件设计方案与需求规格

> **状态**：设计定稿 / 待实现（分支：`feat/ext-page-scripts`）
> **适用范围**：`packages/extension`（参考 `plugins/tab-guard` 低侵入插件模式）

---

## 1. 需求背景与目标

### 1.1 需求背景

在浏览器扩展中使用 PageAgent 执行业务操作时，仅依赖通用 DOM 观察与点击/输入交互往往存在以下局限：

1. **业务数据提取低效**：页面中存在表格分页、隐藏属性、复杂前端状态（如 React/Vue 内存状态、图表数据）或长列表时，仅靠逐屏滚动和阅读简化 HTML 耗时且容易遗漏。
2. **直连业务接口受限**：很多企业系统、ERP、后台管理台已自带完善的同源 REST / GraphQL 接口与登录态；如果能直接调用当前页面上下文的 API 或封装好的页面函数，一次调用即可获取完整结构化数据，再交由 PageAgent 决策后续 UI 操作，能大幅缩短任务步数并提升准确率。
3. **脚本需要用户可维护与按页面隔离**：不同站点/页面需要不同的辅助脚本，脚本必须支持由用户在扩展内独立增删改查、配置 URL 匹配规则，并仅在匹配到的页面上对 PageAgent 暴露为可用工具。

### 1.2 与现有架构的契合点

经过对现有代码的调研，本需求无需改动 `@page-agent/core` 即可自然融入现有扩展体系：

1. **按步骤动态切换工具已具备基础**：[PageAgentCore](file:///d:/Sources/page-agent-fork/packages/core/src/PageAgentCore.ts) 的 `this.tools` 为公开 `Map`，且每一步在向 LLM 发起请求前都会调用 `this.#packMacroTool()` 重新打包工具 Schema。[MultiPageAgent](file:///d:/Sources/page-agent-fork/packages/extension/src/agent/MultiPageAgent.ts) 已有 `onBeforeStep` 生命周期用于同步当前 Tab 状态，可在每步动态增删当前 URL 匹配的脚本工具，无缝适配多标签页切换和 SPA 路由跳转。
2. **Zod Schema 与校验链路已打通**：`@page-agent/llms` 基于 `zod/v4` 原生 `z.toJSONSchema()` 生成 OpenAI Function Calling Schema。用户声明的参数元信息可在运行时构造成 Zod Schema，直接复用 `autoFixer.ts` 的参数校验/自动修复与历史事件展示能力。
3. **三端入口一次覆盖**：当前扩展的 SidePanel、Hub 以及网页直连入口（`content.ts`）均基于 `MultiPageAgent`，插件挂载在 `MultiPageAgent` 上即可自动覆盖全部入口。

---

## 2. 核心设计决策记录

| 决策项             | 选定方案                                                  | 放弃方案及原因                                                                                                                                                                                                                                                                | 关键理由                                                                                                                                                                                                                            |
| ------------------ | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **执行引擎**       | **Chrome MV3 `chrome.userScripts.execute()`**             | 1. `chrome.debugger`（`Runtime.evaluate`）：会出现“正在调试此浏览器”黄色横幅，与用户打开 DevTools 冲突，且受 `DISABLE_CDP_GUARD=1` 构建限制。<br>2. `chrome.scripting.executeScript` + `new Function`：在启用严格 CSP（禁用 `unsafe-eval`/`unsafe-inline`）的企业网站会失败。 | Chrome 135+ 原生支持，支持直接传入代码字符串并等待 Promise 返回值，可按脚本选择 `MAIN` 或隔离 `USER_SCRIPT` world。用户接受在 `chrome://extensions` 手动开启一次「允许运行用户脚本」（Chrome 138+）或开发者模式（Chrome 135–137）。 |
| **工具暴露方式**   | **一脚本一独立 Tool**                                     | 统一分发器 Tool（如 `run_page_script({ name, args })`）+ Prompt 清单：参数退化为自由对象，缺少强 Schema 约束，LLM 更容易传错字段。                                                                                                                                            | 每个匹配脚本拥有独立的工具名、描述与强类型 Zod 参数 Schema，LLM 可直接从 `AgentOutput` 选择并享受参数校验与修复，与现有日志/历史展示完全一致。                                                                                      |
| **脚本维护格式**   | **单文件油猴风格**（`// ==UserScript==` 头 + 异步函数体） | 分散表单配置（名称、描述、匹配规则、参数表、代码体分栏录入）：不利于跨项目复制、团队分享或直接由 AI 生成整份脚本。                                                                                                                                                            | 单文件即可自描述全部元信息、参数定义与执行逻辑；采用内置 `args` 传参 + 顶层 `await` / `return` 的函数体约定，避免 `export default` 在 classic script 模式下报语法错误。                                                             |
| **触发与注入时机** | **仅在 PageAgent 调用工具或用户试跑时按需运行**           | 页面加载自动预注入（`chrome.userScripts.register`）：会增加常驻脚本生命周期管理复杂度与非预期副作用。                                                                                                                                                                         | 职责清晰、无驻留污染，且与 `PageAgentTool` 的按需调用模型完全一致。                                                                                                                                                                 |

---

## 3. 单文件油猴风格脚本规范

### 3.1 示例脚本

脚本顶部使用 `// ==UserScript==` 与 `// ==/UserScript==` 包裹元数据头，下方直接编写函数体；执行器内置入参对象 `args`，支持顶层 `await` 与 `return`：

```js
// ==UserScript==
// @name         erp_get_order_detail
// @description  调用页面接口查询指定订单的完整明细数据
// @match        https://erp.example.com/orders/*
// @exclude      https://erp.example.com/orders/settings*
// @param        orderId  string   required  订单编号，如 SO-2026001
// @param        withLog  boolean  optional  是否包含操作日志
// @world        MAIN
// @timeout      15000
// ==/UserScript==

const res = await fetch(`/api/orders/${encodeURIComponent(args.orderId)}`)
if (!res.ok) throw new Error(`HTTP ${res.status}`)
return await res.json()
```

### 3.2 元数据指令规范

| 元数据指令     | 必填 | 多行支持 | 语法与约束说明                                                                                                                                                                                                                                                                                                                              |
| -------------- | ---- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@name`        | 是   | 否       | 注册给 PageAgent 的 Tool 名称，需匹配正则 `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$`；保存和加载时校验不得与内置工具（如 `done`、`wait`、`ask_user`、`click_element_by_index`、`input_text`、`select_dropdown_option`、`scroll`、`scroll_horizontally`、`execute_javascript`、`open_new_tab`、`switch_to_tab`、`close_tab`）以及已启用的其他脚本重名。 |
| `@description` | 是   | 否       | 展示给 LLM 的工具用途说明，指导模型何时调用该工具。                                                                                                                                                                                                                                                                                         |
| `@match`       | 是   | 是       | URL 匹配规则；支持 `<all_urls>`、Chrome Match Pattern、带端口地址（如 `http://localhost:3000/*`）以及通配符 `*`。                                                                                                                                                                                                                           |
| `@exclude`     | 否   | 是       | 排除的 URL 规则，格式同 `@match`，**优先级高于 `@match`**。                                                                                                                                                                                                                                                                                 |
| `@param`       | 否   | 是       | 格式：`<name> <type> [required                                                                                                                                                                                                                                                                                                              | optional] <description>`。<br>支持类型：`string`、`number`、`integer`、`boolean`、`string[]`；省略必选标记时默认按 `required`处理。运行时动态编译为对应的`zod/v4` Schema。 |
| `@world`       | 否   | 否       | 执行环境：`MAIN`（默认，可访问页面全局变量与同源业务 API）或 `USER_SCRIPT`（隔离环境，共享 DOM 与同源 Cookie `fetch`，且完全免受页面 CSP 限制）。                                                                                                                                                                                           |
| `@timeout`     | 否   | 否       | 单次执行超时毫秒数，默认 `15000`，允许范围 `1000`–`60000`。                                                                                                                                                                                                                                                                                 |

### 3.3 代码包装与执行约定

Background 执行器在调用 `chrome.userScripts.execute()` 时，将 `args` 安全序列化（`JSON.stringify(args ?? {})`）后包装为立即执行异步函数：

```js
;(async (args) => {
    // 用户脚本正文
})(/* serialized args */)
```

- Chrome 135+ `chrome.userScripts.execute()` 会自动等待最终 Promise settle，并通过 `InjectionResult.result` 回传 JSON 可序列化结果。
- 包装为局部异步函数体可隔离作用域，避免用户变量泄漏污染目标页面的全局 `window` 命名空间。

---

## 4. 总体架构与模块设计

### 4.1 执行流程

```mermaid
flowchart TD
    Entry["SidePanel / Hub / Content Script"] --> Agent["MultiPageAgent"]
    Agent -->|"每步 getBrowserState()"| Plugin["pageScriptsPlugin"]
    Plugin -->|"读取当前 Tab URL 并匹配脚本"| Tools["动态同步 agent.tools<br/>(保留内置工具，增删脚本工具)"]
    Tools -->|"packMacroTool()"| LLM["LLM 决策调用脚本工具(args)"]
    LLM -->|"发送 PAGE_SCRIPTS 消息"| BG["Background Service Worker"]
    BG -->|"chrome.userScripts.execute<br/>(MAIN / USER_SCRIPT)"| Page["目标 Tab 页面上下文"]
    Page -->|"Promise 返回数据 / 异常"| BG
    BG -->|"JSON 序列化 + 16KB 截断 + 超时控制"| Agent
```

### 4.2 模块与文件规划

插件整体收敛在 `packages/extension/src/plugins/page-scripts/` 目录下，并接入扩展配置与后台消息路由：

| 模块 / 文件路径                                             | 职责与改动内容                                                                                                                                                                                                                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/extension/wxt.config.js`                          | 在 `manifest.permissions` 中新增 `'userScripts'`。                                                                                                                                                                                          |
| `packages/extension/src/plugins/page-scripts/types.ts`      | 定义单文件脚本记录（`PageScriptRecord`）、解析后元数据（`ParsedPageScript`）、参数类型枚举、校验错误结构及 `PAGE_SCRIPTS` 消息协议类型。                                                                                                    |
| `packages/extension/src/plugins/page-scripts/parser.ts`     | 解析 `// ==UserScript==` 元数据块与正文代码、将 `@param` 列表转换为 `zod/v4` `ZodObject` Schema、校验 `@name` 合法性与内置/重名冲突、基础语法预校验。                                                                                       |
| `packages/extension/src/plugins/page-scripts/matcher.ts`    | URL `@match` / `@exclude` 匹配引擎；自动跳过 `chrome://`、`chrome-extension://`、`about:` 等受限页面。                                                                                                                                      |
| `packages/extension/src/plugins/page-scripts/storage.ts`    | 基于 `chrome.storage.local` 实现脚本存储、CRUD、启用状态切换及 `.user.js` / JSON 导入导出。                                                                                                                                                 |
| `packages/extension/src/plugins/page-scripts/background.ts` | 处理 `PAGE_SCRIPTS` 消息：检测 `chrome.userScripts` API 可用性（识别未开启「允许用户脚本」状态）、包装并执行脚本、执行超时控制（默认 15s）、返回值 JSON 序列化及长度截断（默认上限 16KB）。                                                 |
| `packages/extension/src/entrypoints/background.ts`          | 注册 `PAGE_SCRIPTS` 消息分支并转发至 `handlePageScriptsMessage`。                                                                                                                                                                           |
| `packages/extension/src/plugins/page-scripts/controller.ts` | 实现 `createPageScriptsPlugin()`：包装 `pageController.getBrowserState()`，在每步获取最新 `browserState.url` 后动态同步 `agent.tools` 中的脚本工具（绝不覆盖内置工具，离开匹配页自动移除）；在 `execute` 中响应 `ToolContext.signal` 取消。 |
| `packages/extension/src/agent/MultiPageAgent.ts`            | 接入 `pageScriptsPlugin`，使 SidePanel / Hub / Content Script 三端自动具备页面脚本工具能力；并在 `onDispose` 时清理状态。                                                                                                                   |
| `packages/extension/src/entrypoints/sidepanel/App.tsx`      | 顶部新增「Scripts」入口视图：展示当前 Tab 命中的脚本列表与快捷启停开关、权限未开启时的引导提示与设置页指引、跳转独立脚本管理页的入口按钮。                                                                                                  |
| `packages/extension/src/entrypoints/scripts/`               | 新增独立宽屏脚本管理页（参考 `entrypoints/hub`）：支持脚本列表管理、单文件等宽代码编辑与实时元信息/错误预览、选择目标 Tab + 填参**一键试跑（Test Run）**、导入/导出。                                                                       |
| `packages/extension/src/plugins/page-scripts/*.test.ts`     | 单元测试覆盖元信息解析、URL 匹配与排除优先级、动态 Tool 注册/卸载、超时与 16KB 截断、权限未开启报错处理。                                                                                                                                   |

---

## 5. UI 与维护体验设计

1. **SidePanel 轻量面板**
    - 保持 SidePanel 紧凑布局，顶部提供「Scripts」切换入口。
    - 展示**当前活动标签页命中的脚本**及总启用数，支持快速开关启用状态。
    - 检测到 `chrome.userScripts` 不可用时，展示清晰的开启指引（引导前往 `chrome://extensions/?id=<扩展ID>` 开启「允许运行用户脚本」）。
    - 提供「Manage Scripts」按钮，新标签页打开独立管理页面。
2. **独立宽屏脚本管理页（`scripts.html`）**
    - **左侧栏**：脚本列表、当前状态标记（启用/禁用、解析错误红点）、新建脚本（预置模板）、`.user.js` 与 JSON 导入/导出。
    - **主编辑区**：轻量等宽代码编辑器（不引入重型编辑器依赖），下方/侧边实时展示解析出的 `@name`、`@description`、`@match`、`@param` Schema 与校验报错。
    - **试跑调试区（Test Run）**：允许选择浏览器当前已打开的任一标签页，自动根据 `@param` 渲染参数表单，点击「运行」直接通过 `PAGE_SCRIPTS` 在目标页试跑并展示格式化返回值或异常堆栈。

---

## 6. 明确不改动范围（Scope Boundaries）

- **不修改核心与通用包**：`@page-agent/core`、`@page-agent/llms`、`@page-agent/page-controller`、`@page-agent/ui` 保持零改动，全部功能收敛在 `packages/extension`。
- **不做页面加载自动预注入**：不使用 `chrome.userScripts.register()`，仅在 PageAgent 调用工具或用户点击「试跑」时按需执行。
- **不引入重型编辑器依赖**：首版不引入 Monaco / CodeMirror 等大型包体，控制扩展构建体积。

---

## 7. 已知风险、安全护栏与验证计划

### 7.1 已知风险与应对

| 风险项                             | 表现与影响                                                                                                                                             | 应对措施                                                                                                                                                      |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **用户未开启扩展权限**             | Chrome 138+ 需在 `chrome://extensions/?id=<id>` 手动开启「允许运行用户脚本」（135–137 需开启开发者模式）；未开启时调用 `chrome.userScripts` 会抛异常。 | Background 与 UI 启动时显式检测 `chrome.userScripts?.execute` 可用性；失败时向用户及 LLM 返回明确、可操作的提示信息，不静默吞错。                             |
| **`MAIN` world 下的二次 CSP 限制** | `chrome.userScripts.execute` 本身由浏览器注入，但如果用户脚本内部在 `MAIN` world 调用 `eval()` 或 `new Function()`，仍会受网页自身 CSP 拦截。          | 在文档与编辑器提示中说明该边界；遇到严格 CSP 且无需读取页面私有全局变量时，建议在脚本头切换 `@world USER_SCRIPT`。                                            |
| **步内重定向导致 URL 变化**        | 若前一步点击后 Tab 发生重定向，`getBrowserState()` 拿到的 URL 才是当前页面最新 URL。                                                                   | `controller.ts` 在 `getBrowserState()` 返回最新 `browserState.url` 之后同步 `agent.tools`，保证与 `PageAgentCore` 本步 `#packMacroTool()` 所见 URL 严格一致。 |

### 7.2 安全与稳定性护栏

1. **工具名保护**：严格禁止脚本 `@name` 覆盖内置核心工具及 `tabTools`，防止误替换核心动作。
2. **超时与取消**：单次执行受 `@timeout`（默认 15s）限制，并透传 `ToolContext.signal`，用户点击停止任务时立即中止等待并向 Agent 抛出中止状态。
3. **返回值截断**：对脚本返回值做 JSON 序列化并限制最大字符数（默认 16KB）；超限时截断并附带提示，引导脚本在页面侧先做字段裁剪，防止单次响应撑爆 LLM 上下文。

### 7.3 验证计划

1. **自动化验证**：
    - 运行 `npm run typecheck` 验证全仓库与扩展类型检查通过。
    - 运行 `npm test` 验证 `parser.test.ts`、`matcher.test.ts`、`controller.test.ts`、`background.test.ts` 等单元测试全绿。
    - 运行 `npm run build:ext` 验证扩展打包与 `manifest.json` 权限输出正确。
2. **人工实机验证**：
    - 在 Chrome 135+ 加载扩展并开启「允许运行用户脚本」。
    - 新增一条包含 `@param` 与异步 `fetch` 的业务脚本，先通过管理页「试跑」验证返回数据，再在 SidePanel 触发 PageAgent 任务，验证其根据当前页 URL 自动识别工具、传参调用并基于返回数据继续下一步操作，切换至不匹配 Tab 后工具自动不可见。
