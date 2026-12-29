# 快慢思考系统架构（当前实现）

## 默认浏览器运行时 v2（2026-12-28）

普通自然语言浏览器任务（不带 `/` 前缀，例如「搜索咖啡，排除广告，按页面顺序列出前三款商品的标题和价格」）
在 `agent-loop.ts` 中进入统一运行时 `lib/application/agent/browser-runtime.ts`，不再必须先输入
`/browse-ai` 或手工选模型。每一步由 `coordinator.ts` 的 `decideBrowserStep` 唯一裁决，trace 的
`scheduler` 事件记录 `route`（`local` / `trace-path` / `trace-shadow` / `compact-model` /
`slow-plan` / `stop`）与原因：

1. **本地确定性规则**（`parseLocalBrowserPlan`）：站内搜索、`填写字段=值`、`选择字段为选项`、
   勾选与明确点击。可唯一定位时零模型调用直接执行；动作只经 `fastTools` → `ToolCallPipeline`，
   保留权限、审批、取消、证据与记录。纯动作任务完成后不额外调用模型。
2. **已授权且唯一的 JEV 定位**（`browser-targeting.ts`）：本地唯一目标零请求；候选按
   角色、名称与快照里的行级上下文（`element.rowContext`）区分。完全同名且上下文也无差异的
   歧义直接停止；JEV 只返回候选或 BLOCKED，不能改动作、输入值、风险或权限。禁用、无凭据、
   影子模式、低置信度、非法索引与预算不足都不写入。
3. **已验证路径复用**（`trace-path.ts`）：TraceGraph 从单目标匹配扩展到有界多步路径。只使用
   verified、站点匹配、证据未过期、低风险、参数为 `@slot` 的边；参数每次从当前指令重新绑定，
   执行前核对前置条件与目标唯一性，执行后核对 φ⁺；影子模式只记建议；支持按锚点名称局部重定位。
4. **紧凑模型**（流式动作队列，协议与 `/browse-ai` 同族）：每步携带当前观察（正文 1800 字、
   最多 40 个控件），单次输出上限 260 tokens，最多 4 个独立动作，点击必须最后；完整 JSON 行
   在流结束前即可执行，半截 JSON 不执行。导航/点击/审批/取消形成队列边界；动作失败或审批
   拒绝立即停止，不切换模型重试，也不自动重放。最终回答必须通过业务证据核对
   （`verifyAnswerEvidence`：价格/条目必须来自当前观察，且不能包含被要求排除的广告内容）。
5. **交回原慢模型/规划**：复杂任务（跨标签、上传、拖拽、画布、导出、支付/提交/删除等）或
   连续两次无进展时交回原慢循环；把已执行动作压缩成一条台账并附「目标 / 当前页面 / 已完成
   动作 / 最近失败」，不做重复写入。慢模型做过工具调用后，调度器允许再次回到快路径（最多
   两次交接），显式命令与显式零模型模式永不静默升级收费。
   **单一调度者**：默认运行时接管后，慢模型回合不再启动旧 JEV 自动快路（`shouldRunLegacyJevLane`），
   避免真实轨迹里多出的 JEV 调用/快照；显式 `nextAction` 委托、回滚开关、显式命令与非浏览器
   任务仍保留旧快路。票务/行程类自然语言（机票、航班、火车票、酒店等）与「查询……」目标在
   `intent-router.ts` 直接进入浏览器意图，避免被当成低置信度对话交给模型分类。
   密集页面（主内容远大于正文窗口，或快照被预算截短）在首次回答前补一次相关文本窗口观察
   （`get_page_snapshot(query,textMode:"relevant",maxText:3600)`）；「今天/明天/后天」目标要求
   URL/标题/正文含对应本地日期，回答否则不通过证据核对。

共用观察 `browser-observation.ts` 按 tab/frame 维护文档键、修订号与元素映射，动作结果快照直接
供执行器、模型、验证器复用；页面侧 `page-text.ts` 的 `watchRevision` 汇聚目标变更、路由、
焦点、滚动/视口与可见性事件，缺失字段/修订号回退/跨文档/URL 变化时重新同步；执行前用
`checkTargetState` 核对身份（含 `targetRevision`）、禁用与可见性。任务账本（已验证动作签名，
不含输入值）写入会话 `browserLedger`，恢复时跳过已成功动作。

**开关与回滚**：设置项 `browserRuntimeV2`（默认 `true`，选项页「浏览器运行时 v2」）。设为
`false` 即回到原慢循环；显式 `/fast`、`/browse`、`/browse-ai`、`/fast-ai` 始终保留原有语义与
费用上限。离线 A/B 数据与限制见 [agent-runtime-v2-report.zh-CN.md](agent-runtime-v2-report.zh-CN.md)。

---

在新 Agent 任务中输入 `/fast 姓名=张三；城市=上海` 可显式使用本地快填。
按快照中的标签、name 或 placeholder 精确匹配 1～4 个空白文本字段。
先整批检查，再通过原工具管线顺序填写，保留权限及审批。失败即停，已写入的内容不会回滚。
此分支不调用决策模型或 JEV，也不点击提交。普通指令在开启 `browserRuntimeV2` 时走上节运行时，
关闭后仍走下述调度流程。

如需同义字段匹配，可用 `/fast-ai 联系电话=13800000000；城市=上海`。
本地完全匹配时仍为零请求。缺少精确匹配时最多向已配置的聊天模型发送一次字段名和候选别名，
可能产生费用。匹配请求不包含待填值、页面正文或工具定义，输出上限 64 tokens，不重试。
模型仅返回索引。写入前重新读取表单，候选变化、索引冲突、响应截断或预算不足时停止。
模型可能误判同义词，填写敏感信息时请使用精确匹配。此模式不启用 JEV。

## 显式浏览器快循环

显式指令跳过模型意图分类与 JEV 预热。入口在 `agent-loop.ts`，动作通过 `fastTools`
逐条进入原有 ToolCallPipeline，保留权限、审批、取消和工具记录。新任务以外的恢复请求不重复执行。

- `/browse` 使用本地语法，支持 `填 字段=值`、`选 下拉框=选项文字`、`点 按钮`、`搜索 关键词`。
  以分号或换行分隔，最多四个动作，最后可加 `读` 获取正文。输入值中含分号或换行时请使用普通 Agent。
- `/browse-jev` 使用同一语法。先匹配名称，再尝试已启用的 TraceGraph。
  未找到目标时，仅当 JEV 已启用且非影子模式，至多请求一次 target 选择题。
  它不能改变动作类型或生成参数，匹配阈值取 0.9 与用户点击阈值的较大值。完全同名的歧义目标直接停止。
- `/browse-ai` 使用配置的聊天模型，适合短自然语言任务。单次输出上限 260 tokens，最多三轮，
  最后一轮仅收尾。每轮最多四个动作。模型输入包含目标、已执行动作、最多 40 个控件和最多 1800 字正文。
  支持 DeepSeek 关闭思考参数。聊天和 JEV 快请求均不自动重试，也不自动回退到普通付费 Agent。
  JSON 行完整后即可顺序执行填入和下拉选择，值必须是用户原指令的子串。点击必须排在最后且等待响应正常结束。
  流中断或后续指令有误时，已执行的操作可能保留。模型答复仍需按实际网页核对。

页面端对候选控件监听局部属性和子树变化，单次观察持续最多 60 秒。派发前核对文档、URL、控件引用、
语义信息和局部修订号。快点击禁止遮挡强点和失败后坐标重试。动作后优先使用工具返回的新快照，
缺少可用观察时重新读取。页面变化仅说明点击有可观察结果，不能证明业务提交成功。

本地语法使用 TraceGraph 的条件是已开启、live 模式且关闭影子模式。仅在当前页面状态匹配、
步骤目的完全相同、前置条件通过、证据未过期且低风险时复用唯一定位。输入值来自本次指令，
历史权限不复用。已有的普通 Agent 及其 JEV 操作模式不受这些显式指令影响。

离线验证可运行 `node --test tests/fast-fill.test.mjs tests/browse-loop.test.mjs`。
装有 Playwright Chromium 时运行 `node tests/e2e/browse-smoke.mjs`，使用临时配置和本地模拟模型。

> 一句话：**慢思考决定「做什么」，快思考决定「在哪做、并执行」；谁先动由协调器唯一裁决。**
> 本文是当前代码的事实对照，改实现时先改这里。

## 1. 分层组件图

```mermaid
flowchart TB
  subgraph ENTRY["入口与编排（agent-loop）"]
    A["每轮迭代<br/>预算 / liveness 检查"] --> B{"decideAutoFast<br/>协调器"}
    B -- "计划只读 / 无契约" --> S["慢泳道<br/>streamAgentStep"]
    B -- "eligible" --> F["快泳道<br/>JevFastController.runAvailable"]
  end

  subgraph GATE["快路闸门（顺序即优先级）"]
    F --> G1["canAttempt<br/>开关 / 凭据 / 预算 / 租约"]
    G1 --> G2["handoffStreak ≥ 2<br/>同站点空转封顶"]
    G2 --> G3["routeCooldown<br/>同路由同原因冷却"]
    G3 --> G4["attemptGate<br/>页面是否真的变过"]
  end

  subgraph FAST["快路决策（runOnce，最多 maxActions 次）"]
    G4 --> H{"traceGraph<br/>enabled + live?"}
    H -- "是" --> E["边路径：loadGraph → 候选<br/>过滤 → 绑定 → 分级 → grounding"]
    H -- "否" --> OP["operation 路径<br/>CLICK / READ / SCROLL / WAIT"]
    E -- "候选为空" --> D["委托 nextAction<br/>慢模型点好名字的动作"]
    E -- "abstain / 低置信（每路由一次）" --> OP
    E -- "JEV 选中边" --> EX["processTool<br/>skipApproval"]
    D --> EX
    OP -- "JEV 选中操作" --> EX
  end

  subgraph SUP["执行后监督"]
    EX --> V["observeAfterAction<br/>+ verifyContract"]
    V -- "mismatch" --> X["封边 / 让位<br/>handoffExplanation 写回"]
    V -- "verified / unknown" --> P["noteActionProgress<br/>清零 handoffStreak"]
  end

  S --> T["工具批：审批 → 执行 → 结果入会话<br/>update_plan 触发 planVersion++"]
  X --> T
  P --> T
  T --> A
```

## 2. 边路径的候选漏斗

```mermaid
flowchart LR
  A["observePage<br/>快照 = 证据"] --> B["candidateEdges<br/>同状态签名 / 排除 blocked+executed"]
  B --> C["① 工具过滤<br/>只留 click / scroll / wait"]
  C --> D["② 风险过滤<br/>r=high 或发布/删除/支付语义"]
  D --> E["③ 提示文案过滤<br/>isHintTargetLabel"]
  E --> F["④ 绑定槽位<br/>bindSlots（缺值即出局）"]
  F --> G["⑤ 分级选代表<br/>full > partial > weak"]
  G --> H["⑥ grounding<br/>目标在当前 DOM 可定位？"]
  H -- "否" --> H1["拒绝该候选<br/>不封边，下轮可再试"]
  H -- "是" --> I["JEV 选边<br/>阈值 minEdgeConfidence"]
  I -- "EDGE" --> J["白名单 → 高风险复核 → 环路检测"]
  I -- "BLOCKED abstain" --> K["operation 回退<br/>同一路由只补一次"]
  J --> L["执行 + 观察 + 契约核对"]
  K --> M["operation 决策<br/>阈值 minTargetOperationConfidence"]
```

漏斗每一段都有 trace 计数（`tracegraph-candidates`：`nominated / filteredSlowTools /
filteredRiskyEdges / filteredHintEdges / filteredUnbound / prunedByFull /
filteredTargetMissing / filteredNoopNavigation / prunedNavigation`），排查时直接看这一段。

## 3. 一轮的时序

```mermaid
sequenceDiagram
  participant L as agent-loop
  participant C as 协调器
  participant J as JevFastController
  participant G as tracegraph
  participant S1 as systemone
  participant P as 页面工具
  participant M as 慢模型

  L->>C: decideAutoFast(plan, eligibility)
  C-->>L: plan-slow-only / plan-no-verify / ready
  alt ready
    L->>J: runAvailable(iter)
    J->>P: observePage（快照）
    J->>G: loadGraph + candidates
    J->>S1: 边决策（带阈值）
    S1-->>J: EDGE / BLOCKED(abstain)
    J->>P: processTool(skipApproval)
    J->>P: observeAfterAction
    J->>J: verifyContract（advisory）
    J-->>L: act / skipped(reason)
  end
  L->>M: streamAgentStep（拿计划与工具调用）
  M-->>L: tool calls
  L->>P: 工具批（含审批）
  P-->>L: 结果写回会话
  Note over L: update_plan → planVersion++ → 租约与计数重置
```

### 快路输入与交接压缩（2026-12-27）

- JEV 请求里的页面文本只取**当前快照的可见文本**（`snapshot.text`），不再把 `lastReadFullText` 等旧全文送进去；快照没有文本时由 JEV 选择 `READ_PAGE`。
- 快路一批 synthetic `assistant(tool_calls) + tool` 交换在交给慢思考前压成一条 `user` 台账（当前观察摘要 + 本批动作，最多 10 条；完整输出留在 trace）。system 让位说明与反思消息不变，配对不完整时不压缩。
- 不改变 JEV 的候选空间、阈值、`verify` 契约与 `ToolCallPipeline` 审批路径。

### 快照新鲜租约与预热（2026-12-27）

- `ctx.lastSnapshotAt` / `ctx.lastMutationAt` 维护快照产生时间与最近写时间；JEV 的初始 observe 在 `snapshotLeaseMs`（默认 300ms、可关）内且 URL 一致、无新写动作时直接复用上一份快照，否则照旧重拍。护栏与失败回退见 `snapshot-lease.ts`；命中记 `jev-snapshot-reuse`。
- 流式提前执行/并行预执行的结果携带 `completedAt`，作为快照实际产生时刻，不会因为流式晚结束而被误判为新鲜。
- 任务启动时并发 `GET /models` 预热 JEV endpoint 连接（失败静默，不消耗判定）。

### 慢路流式只读工具提前执行（2026-12-27）

- `streamAgentStep` 在某个 tool call 的参数 JSON 已完整解析时发 `onToolCallReady`（流尚未结束）。
- `stream-early-tools.ts` 只对响应里**从下标 0 开始的连续段**中满足 `parallelSafe && readOnly && !requiresApproval`、工具权限允许、未停用、当前无需审批、参数校验通过、不触发发布站点门禁的调用提前执行；一旦遇到第一个不可提前执行的调用，整批后续全部回退原路径（保护“先写后读”的顺序）。
- 提前执行不碰 `messages`，结果按 tool call id 交给 `ToolCallPipeline.process` 并入 precomputed；`runParallelBatch` 通过 `isPrecomputed` 跳过已提前执行的下标，避免二次执行。写操作、需要审批的调用、`update_plan` / `complete_task` 等均不会提前执行。
- trace 里有 `early-tool` / `early-tool-done` 记录；面板先收到 `tool-call` 事件，正式结果仍由原串行路径处理。

### 独立文本生成模型通道（2026-12-27）

- 慢路 `type_text` 可选 `generate` 指令：`textModel` 通道默认开启，未单独配置地址/Key/模型时默认用主聊天模型（大模型）；显式关闭才禁用。该通道在审批前生成纯文本字段值，成功后回填 `value` 并继续走原审批/回读验证；失败/未启用/空内容/超长均返回可操作失败、绝不写空值。实现见 `text-model.ts`、`tool-call-pipeline.ts` 的 `text-model` trace。
- 文本模型不参与 JEV/规划/校验；`generate` 不进入快路动作空间。

### 可选截图输入（2026-12-27）

- JEV `imageInput` 默认关闭；开启时在每次实际决策前经 CDP 采集当前视口 JPEG（低质量、短预算、不归档），以顶层 `image: {url: dataUrl}` 共享给全部问题，并追加「仅作辅助证据、目标仍只能从候选 ref 选择」的规则。采集失败/超时/非法图片自动退回纯文本且不阻塞决策；`jev-image` trace 记录结果（不记录图像内容）。
- 同一 `runAvailable` 内 edge→operation 回退按页面观察键复用截图；新一轮清空。截图可能含敏感内容，仅在用户显式开启并信任 JEV 服务时发送。

## 4. 闸门与计数

| 闸门 | 判定位置 | 作用 | 默认/取值 |
|---|---|---|---|
| 计划只读 | `coordinator.decideAutoFast` | `allowedOperations: []` 时快路整轮不启动 | 计划字段 |
| 无动作契约 | 同上 | 有可变动作但 `effectivePlanVerify` 与只读集合都不成立 → 不给快路 | `plan-no-verify` |
| 契约必填 | `planContractViolations`（update_plan） | 当前步骤声明 CLICK 却没有 verify → 整条计划被拒绝，原计划不动 | 见 §6 |
| 开关/凭据 | `canAttempt` | enabled、非 CHAT、apiKey/model/baseUrl | 设置 |
| 计划租约 | `canAttempt` | `leaseActions` 用尽即停 | 计划字段 |
| 尝试上限 | `canAttempt` | 每 run 快路尝试次数 | 36 |
| 连续动作 | `canAttempt` | 快路连续执行数 | 12 |
| 连续失败 | `canAttempt` | ≥2 次失败即停 | 2 |
| 工具推进 | `canAttempt` | 上轮之后工具数没涨就不再试 | 防止空转 |
| 站点空转 | `autoFastEligibility` / `runAvailable` | 同 host 连续 2 次无动作 → `handoff-streak` | 2 |
| 路由冷却 | 同上 | 同 url+fingerprint 同原因的失败在冷却内不再试 | 见 `ROUTE_COOLDOWN_REASONS` |
| 页面变化 | `attemptGateReason` | 上次让位后只做了只读工具 → `no-page-change` | — |
| 动作环路 | `wouldCycle` / `noteActionProgress` | 最近动作序列回环、同签名无进展 | 2 次 |

## 5. 让位原因与用户可见解释

`handoffExplanation` 负责把 trace 里的原因翻译成人话（面板与诊断日志都引用它）：

| reason | 含义 |
|---|---|
| `edge-no-candidates` | 该状态下没有可复用的边 |
| `edge-target-missing` | 目标元素当前不在快照里 |
| `edge-abstain` / `edge-low-confidence` | 模型没把握，主动让位 |
| `edge-hint-label` | 命中的是提示/前置条件文案，不是可点按钮 |
| `edge-high-risk` | 发布/删除/支付类动作，必须慢思考确认 |
| `duplicate-read` | 同一页刚读过，再读没有新信息 |
| `action-mismatch` | 动作执行了，但契约核对不通过 |
| `no-page-change` | 页面没变，再试只会付一次 observe + systemone |
| `handoff-streak` | 本站点已经连续空转 2 次 |

## 6. 动作契约（verify）

| 契约 | 通过条件 |
|---|---|
| `urlChanged` | URL 变化 |
| `fingerprintChanged` | 页面指纹变化（点击类默认） |
| `minElementDelta` | 元素数变化 ≥ N |
| `textIncludes` | 页面文本包含目标串 |

写契约是**必填**的：`update_plan` 里当前步骤（`in_progress` 优先，否则第一条 `pending`）
声明 `CLICK` 就必须给 `verify`，否则整条计划被拒绝、`planVersion` 不推进
（`planContractViolations`）。这样快路拿到的判据来自本意，而不是“保守默认猜一下”。
`verify` 写成字符串或空对象同样会被拒绝并说明格式，避免静默丢弃。
慢模型显式委托（`nextAction`）例外；它的默认契约是 `click_element`/`press_key` 看指纹、
`open_tab` 看 URL。

校验失败的处理是**劝告式**的：记为 `verify` 警告，不撤回动作、不阻断
`complete_task`；快路的 `mismatch` 才会封边/让位（因为那是快路自己的动作）。

## 7. 已知边界

- 快路不判断「任务是否完成」：`DONE` 只作让位信号，收尾永远由慢思考 + verifier 决定。
- 快路不做跨页战略：`open_tab` / `switch_tab` 仅接受慢模型显式委托，且受导航预算约束。
- 快路不生成字段值：`TYPE_TEXT` 不在 operation 空间，写入只来自慢思考回合或计划槽位。
- 阈值是 JEV 自报置信度的**后置过滤**，不是授权；提高阈值只会更少动作，不会更准。
- 组织/统计口径：`tracegraph-metrics` 与 `jev-decision` 是唯一可信计数来源。
