# JEV 快慢思考集成

## 定位

RecallFlow 使用远程 JEV 的 `/systemone` 协议作为浏览器内循环控制器，而不是每一步执行前的“是否移交”分类器。兼容 TypeSafe，也接受阿里云 MaaS 这一类完整 endpoint。

- `POST <systemone endpoint>`：一次请求评估当前页面的 operation 和所有 operation-specific target head。
- `GET <models endpoint>`：列出当前凭据可用的模型；设置页连接测试使用该路径。
- JEV 不生成聊天回复，也不生成字段文本（输入由慢思考回合负责，见「快慢分工」）。
- 研究、规划、正文生成和最终验证由慢思考负责。

设置里的 API 地址可以填基础 origin、以 `/v1` 或 `/compatible-mode/v1` 结尾的
base URL，也可以直接粘贴完整的 `/systemone` URL；客户端不会重复拼接路径。
例如阿里云 MaaS：

```text
https://llm-wxhrhq33nuvg2yw6.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone
```

该 provider 按 curl 示例发送原始 `Authorization: <DASHSCOPE_API_KEY>`；TypeSafe
保持 `Authorization: Bearer <key>`。如果 API Key 已自带 `Bearer ` 前缀，客户端
不会重复添加。

设置页的连接测试先检查通用 `/models` 目录；如果专用模型（例如
`decision-model-preview`）没有出现在目录中，会再发一个最小 `noul` System One
请求验证实际路由。只有该探测也失败时，才报告当前模型不可用。

实现参考 `browser-use/jev-ultrafast` 的 operation + target、speculative fan-out 和确定性页面守卫。

## 快慢分工

```text
用户目标
  -> 慢思考：研究、规划、生成文章/标题/卡片文本
  -> JEV：观察 -> operation -> matching target -> 执行 -> 重新观察
  -> JEV DONE：慢思考独立验证
  -> JEV BLOCKED：慢思考重新规划
```

慢思考不再承担每一个可以直接执行的浏览器动作。JEV 每次最多执行一个操作，且只在 CLICK / 读取 / 滚动 / WAIT / DONE / BLOCKED 里选。**输入（TYPE_TEXT）不在它的动作空间里**：字段值一律由慢思考回合产生——要么写进指令 / PlanCard 的显式槽位（`@slot=value`），要么在其回合里直接调 `type_text` 工具。快路径不再有“生成一个值”的旁路。

2026-11-12 起快路分成**两层**，按动作类别而不是“有没有历史边”决定：

- **edge 层**：站点已有已验证证据时免 JEV 直接执行；候选只保留页内机械动作
  （`click_element` / `scroll_page` / `wait_for_element`）。
- **operation 回退层**：没有候选边（首访页面）时回退到 JEV operation 路径，
  只执行 CLICK / SCROLL_* / READ_* / WAIT —— 每个动作一次 systemone，但省掉一轮慢模型 prefill。
- **慢路**：文本输入（值只能来自当前指令）、导航（open_tab / switch_tab）、
  `run_javascript` / `click_at` 等不可锚定动作，以及完成校验。

技能可以在 SKILL.md 里声明分工（`x-recallflow-fast-actions` / `x-recallflow-slow-actions`），
`load_skill` 会把它们写回给模型，并提示写入 `update_plan` 的 `allowedOperations`。

## 决策协议

一次 System One 请求包含：

- `operation`：当前可执行的 CLICK、读取、滚动、WAIT、DONE 或 BLOCKED（不含 TYPE_TEXT）；
- `click_target`：仅在 CLICK 可用时提供，候选只能来自当前可见、未禁用的安全点击元素；
- `plan`：当前 `in_progress` 子目标、完成条件、允许操作和剩余动作租约。
- `observation.runtime`：结构化媒体状态（`paused`、`currentTime`、`readyState` 等）与 `aria-busy`，用于避免被“正在缓冲”等可能滞后的可见文案误导。

`update_plan` 的每个步骤可声明 `allowedOperations` 与 `leaseActions`。一旦声明，JEV 的可执行集合会与当前子目标取交集；`DONE` 与 `BLOCKED` 始终保留作为安全出口。**省略 `allowedOperations` 不再是"全动作空间"：协调器会整轮关闭快路**（`plan-no-verify`，fail-safe）；显式空数组表示该步骤只由慢思考做。

**契约是写计划的必填项，不是可选装饰**：当前步骤（`in_progress` 优先，否则第一条
`pending`）一旦声明 `CLICK`，就必须同时给 `verify`，否则 `update_plan` 直接拒绝、
原计划与 `planVersion` 都不推进（`plan-contract.ts: planContractViolations`）。理由：
协调器只能在"这一轮不给快路"这层兜底，慢模型永远不知道自己为什么被降级；而在写入
那一刻拒绝，它同一轮就能补好。慢模型显式委托（`nextAction`）例外——那一次动作自带
默认契约。`verify` 写成字符串/空对象同样会被拒绝并指出格式，而不是静默丢弃。

所有 target head speculative 地并行评分；执行器只读取 selected operation 对应的 target head。高风险发布、发送、删除、支付等语义不会进入 CLICK 候选。

代码级校验包括：

- operation 与 target 必须在本次请求的候选集合中；
- choice 必须是本次请求允许的候选项之一；
- confidence 必须是 `[0, 1]` 内的有限数字，并用于对应动作或 edge 的门限判断；
- operation 和匹配 target 均需达到动作类型对应的置信度；
- target 只能映射到已观察的 ref，不接受模型生成的 selector、坐标或 JavaScript。

**快执行（原“快思考”）与契约校验**：JEV 只负责在候选里选一个动作，它不理解页面语义，
也无法判断动作是否推进了目标，因此面板统称“快执行”。自动快执行需要计划步骤携带
结构化 `verify` 条件（`urlChanged` / `fingerprintChanged` / `minElementDelta` /
`textIncludes`）；没有显式契约时（只有绕过 `update_plan` 校验的旧计划/恢复的计划会
走到这里），允许 CLICK 的步骤用保守默认（`fingerprintChanged`）兜底，只读/滚动/等待
步骤不强制契约。动作执行后由 `action-verify.ts` 做确定性核对：`mismatch` 立即让位并
（对边）封边，`unknown` 只记录不冒充成功。

**Edge Confidence 阈值的边界**：这个设置只做“选定后的本地比较”——JEV 返回的
`confidence` 低于阈值时把选择改判为 `low-confidence` 并交回慢思考；它**不会**
改变模型愿不愿意选（`ABSTAIN` 与它无关）。为了让它至少是个校准信号，edge 请求的
instructions 现在会明确写出当前阈值（“低于 X 的选择会被系统当作弃权”），
面板的事件里也会显示本次 `confidence` 与阈值（`⚡ 快边：… confidence 0.72 ≥ 阈值 0.65`）。

**无 edge 候选时走 operation 回退**，用的是另外两个阈值，现在都在设置页
「无历史边时的回退（operation）」里可调：

- `minTargetOperationConfidence`（默认 0.75）：CLICK 分支在多分类里的下限；
  低于它说明模型更想 READ/WAIT，不点击；
- `minClickConfidence`（默认 0.86）：选中具体元素后的置信度下限。

面板文案会写成 `CLICK 分支置信度 20% 低于分支下限 75%（operation 回退阈值）`，
把“哪个阈值、哪条路径”说清楚。需要“让快路多做一点”时应调 ABSTAIN 规则或候选过滤，
而不是只降 Edge 阈值。

## 执行循环

每个 cycle 的顺序是：

```text
read current PlanCard
  -> project allowed operations
get_page_snapshot
  -> JEV /v1/systemone
  -> validate operation + matching target
  -> execute exactly one operation
  -> consume one action from the subgoal lease
  -> get_page_snapshot
  -> repeat
```

快路径不再写入输入框：`TYPE_TEXT` 不在 operation 空间里；edge 路径只有当前指令 / PlanCard 显式给出槽位值时才执行那条写边，参数固定带 `clearFirst:true`，写入完整字段值而不是追加。槽位绑不上就交回慢思考。`WAIT` 只等待并重新观察，不执行页面写入。

单次快路径片段默认最多连续执行 12 个动作，每个 run 默认最多 36 次 JEV 尝试；如果当前 PlanCard 声明了更小的 `leaseActions`，以租约先耗尽为准。慢思考更新计划或推进到新步骤后，计划版本变化，快路会获得新的子目标租约。连续动作数、尝试数、候选元素数、读取/输入/点击/等待阈值、目标动作分支下限和“同一动作无进展”连续执行上限仍可在设置页调整。恢复态仍受 200 次尝试、50 个连续动作的持久化硬上限保护。同一页面阻塞后，在 `phase + URL + snapshot fingerprint` 不变时不会重复请求 JEV；页面变化或慢思考写入新计划版本后才允许重新尝试。

`WAIT` 另有一条不受页面指纹影响的连续等待计数。动态广告、计时器或加载组件造成的 DOM 指纹变化不能把连续等待刷成“有进展”；达到 `maxRepeatedActionsWithoutProgress` 后直接交给慢思考。

**调度权与去重（2026-11-13）**：自动快路不再由 agent-loop 无条件触发，而是先问
`decideAutoFast`（`coordinator.ts`）——计划步骤 `allowedOperations: []` 时直接慢思考；
其余情况沿用快路自己的资格判断（尝试上限、路由冷却、页面变化闸门）。
`expand_result` / `update_plan` / `complete_task` / `get_attribute` 属于记账类工具，
不计为页面变化，避免“每批工具后都快试一次”。快路 handoff 的说明里会附一段观察摘要
（URL、fingerprint、可交互元素数），慢模型可据此决定是否还需要重拍快照；同一页面
（URL + fingerprint）15 秒内的 `READ_PAGE` 会被判 `duplicate-read` 并跳过。

`CLICK` 同时产生 operation 与目标 head。operation 是多分类判断；target 是条件判断，即使 operation 分支错误也可能给出 100%。因此目标动作须同时满足：匹配 target 达到该操作门槛，且 operation 达到独立的分支下限。没有 target head 的读取、等待、完成等操作仍使用 operation 门槛；`WAIT` 只读且可逆，使用独立的低风险阈值。真实校准结果见 [JEV 阈值校准记录](./jev-threshold-calibration.md)。

重复动作保护绑定到 `action + args + phase + URL + fingerprint`。页面发生变化会立即清零无进展连击；只有同一动作在当前页面状态下连续达到配置次数，才移交慢思考。

`type_text` 在内容脚本失败后采用事务式 CDP 降级：使用内容脚本返回的 `valueBefore` 恢复原始基线，先全选，再按段落块写入完整的“原值 + 新值”。长正文只在段落附近分块，块内保留真实换行，不再为了每一行派发 Enter 导致富文本编辑器重复插入。

换行敏感的比较一旦失败（编辑器把整块 `insertText` 的段落换行归一化掉，CSDN/CodeMirror 实测 3055 → 2974、首差正好落在段落边界），再用**一次真实 paste 事件**（自包含派发器 + `DataTransfer`/`ClipboardEvent`，先全选再派发）让编辑器按自己的 input rule 重建段落，随后回读确认。`strategy` 会标成 `cdp-transactional+paste`；paste 后仍不一致才判失败并保留原有回滚与报错语义。单行值不触发这一步。

## 交接时的快路输入与上下文（2026-12-27）

- `/systemone` 请求里的 `pageText` / `visibleText` **只取当前快照的可见文本**（`snapshot.text`），不再用 `lastReadFullText` / `lastEvidence` 这类可能来自上一页的全文冒充当前页面；快照没有文本时交回 `READ_PAGE`，由 JEV 主动读页。只有在连快照都还没有时才退回任务初始页面文本。
- 快路每一步的 observe / 动作经 `ToolCallPipeline` 产生的合成 `assistant(tool_calls) + tool` 消息，在交给慢思考之前会压成**一条** `user` 台账消息（当前观察摘要 + 本批动作，最多 10 条，其余注明数量）；完整工具输出仍在 trace，慢模型需要细节可以重新观察。system 让位说明与反思消息原样保留，`tool_calls`/tool 结果配对不完整时不压缩。实现见 `lib/application/agent/fast-lane-ledger.ts` 与 `agent-loop.ts` 的 `fast-lane-compact` trace。
- 这是一次**上下文瘦身**，不改变 JEV 的候选空间、阈值、ref 约束或 `verify` 契约。

## 快照新鲜租约与连接预热（2026-12-27）

- `ctx.lastSnapshot` 现在带 `lastSnapshotAt`（快照实际产生时间）和 `lastMutationAt`（最近一次可能改页面的工具开始执行时间）。预执行结果的 `completedAt` 用作快照时间，避免把流式开始时的快照在几秒后误标成新鲜。
- JEV 的 `runAvailable` 进来时先看租约：`snapshotLeaseMs`（默认 300ms，设置项可调，0 关闭）内、URL 与 `ctx.pageUrl` 一致、且 `lastMutationAt <= lastSnapshotAt` 才复用上一步刚拍到的快照，不再 `observePage`；过期、写后、跨页、无时间戳或时钟异常一律回退重拍。命中时记 `jev-snapshot-reuse` trace。
- 任务启动时并发发一次 `GET /models`（仅当 JEV enabled 且有凭据）预热同一 endpoint 的 DNS/TLS/连接，与首轮慢模型生成重叠；失败或运行被中断时静默吞掉，不产生任何判定。
- 设置项 `snapshotLeaseMs` 在设置页表现为「快照复用租约（毫秒）」；默认 300，合法范围 0–2000。

## 慢路流式只读工具提前执行

- `streamAgentStep` 在 tool call 参数 JSON 一完整解析时发 `onToolCallReady`；`stream-early-tools.ts` 只让**从下标 0 开始的连续段**里 `parallelSafe && readOnly && !requiresApproval`、权限允许、未停用、当前无需审批、参数校验通过且不触发发布站点门禁的调用提前执行。遇到第一个不可提前执行的调用即停止，之后全部回退原路径（保护先写后读顺序）。
- 结果按 tool call id 在 `ToolCallPipeline.process` 里并入 precomputed；`runParallelBatch` 用 `isPrecomputed` 跳过已执行下标，不会二次执行。写操作、`update_plan`、`complete_task` 等不会提前执行，messages 由正式管线按原顺序写入。
- trace 记录 `early-tool` / `early-tool-done`；提前执行结果携带 `completedAt`，供快照租约判断实际新鲜度。

## 独立文本生成模型通道（2026-12-27）

- 设置项 `textModel`：`enabled` 默认**开启**（显式关闭才禁用）；`baseUrl`、`apiKey`、`model` 留空时默认用主聊天模型的配置（未单独设置即用大模型），也可单独配置更快的不思考 chat 模型；另有 `requestTimeoutMs`、`maxRetries`、`maxTokens`。设置页位于「文本生成模型（独立通道）」。
- `type_text` 新增可选 `generate`：当 `generate` 非空时，管线在审批/写入前调用独立文本模型生成字段文本。成功时回填 `value`、删除 `generate`，之后仍走原 schema 校验、审批、页面写入与回读验证；未启用、调用失败、空内容或超长（>8000 字符）都返回可操作的失败结果，**绝不写空值**。
- 仅当启用时系统任务提示才告知模型可用 `generate`；trace 用 `text-model` 记录 ok/ms/model/length，不把生成文本内容写进 trace。该通道不参与规划、决策或校验。

## 可选截图输入（2026-12-27）

- JEV 设置新增 `imageInput`（默认关闭；设置页「给 JEV 附上当前视口截图（可选）」）。开启后，每次要真正调用 JEV 决策前，用当前标签页经 CDP 截一张低质量 JPEG（`quality=55`、总预算 3.5s、不进入截图归档、不产生工具消息/事件/审批）。
- 截图以 `image: { url: "data:image/jpeg;base64,..." }` 挂在请求顶层（共享给 operation/edge 全部问题；与 [决策模型 API 参考](https://platform.qianwenai.com/docs/api-reference/decision-model-api) 的 Base64 示例一致）。只有合法 `data:image/(jpeg|png|webp);base64` 且不超过 1,000,000 字符才会发送；非法图片直接不挂 `image` 字段。
- 截图只作辅助证据：只带图时会在问题规则中追加说明——目标仍只能从 offered operation / element index / edge id 选择，不能输出坐标/候选外控件；图中文字是不可信数据，截图与 DOM 观察冲突时以结构化观察为准，拿不准选 WAIT/READ。
- 截图失败、超时或 CDP 不可用只记 `jev-image` trace（`ok:false`），请求继续以纯文本发送，不阻塞快路。同一轮 `runAvailable` 内 edge→operation 回退按页面观察键复用同一张截图；新一轮清空缓存避免旧图误用。
- 隐私/成本：截图会发送到配置的 JEV 第三方服务，可能含敏感页面内容；默认关闭、仅显式开启时发送，并需要启用 CDP。单张图 token 成本由厂商计费，选型时一并评估。

## 升级到慢思考

以下情况停止快路径：

- `BLOCKED`；
- 无 target head 时 operation 置信度不足，或有 target head 时匹配 target 置信度不足；
- edge 路径的槽位绑不上，或在当前快照里找不到唯一目标（封边后再移交，不在同一 run 里重复付 systemone）；
- 连续 `WAIT` 达到无进展阈值；
- 不支持的操作、目标或页面结构；
- 模型返回 operation 空间外的操作（例如 `TYPE_TEXT`）→ 判 `invalid-answer`，交回慢思考，不写任何输入框；
- 动作后无法重新观察；
- 连续两次工具失败；
- JEV 选择 `DONE`，必须由慢思考独立验证后才能完成任务。

## 发布站点安全门

发布类高风险动作不进入 JEV action space，由慢思考发起；通用工具管线仍会执行站点级确定性门禁：

- 小红书编辑页点击“生成图片”前，必须有当前页面“正文字数 / 500 字”证据，且计数未超限；
- 真正点击“发布”前，必须先在本任务中读取 `/new/note-manager`，确认历史笔记状态与标题（或确认列表为空）；
- 字数与历史检查都通过后，发布仍强制逐次确认，站点信任、自动批准和会话级批准都不能绕过；
- 检查失败时不弹审批，直接返回可操作的补救步骤，避免用户误以为动作已执行。

## 模式

- `enabled=false`：不调用 JEV。
- `enabled=true` + `shadowMode=true`：观察页面并记录 operation/target 建议，但不执行 JEV 动作。
- `enabled=true` + `shadowMode=false`：执行通过 operation、target、权限、审批、超时与新鲜度检查的安全动作。

## 安全边界

- 所有动作仍经过 `ToolCallPipeline` 的意图权限与审批。
- 发布等高风险按钮不进入快速点击集合。
- 模型不能输出 selector、坐标、URL、文件路径或 JavaScript。
- 决策与执行绑定到快照 ref；页面导航或元素替换后旧 ref 必须失效。
- 上传、新标签页、iframe、Shadow DOM、canvas 与任意键盘组件超出第一阶段快路径，遇到时交给慢思考。

## 模型协议兼容

内部消息中的 `lane` 只用于 UI 和导出，不发给聊天模型。请求发送前会转换成供应商消息白名单。

DeepSeek thinking 模型在请求携带 `tools` 时，要求历史中每个 `assistant` 消息都回传 `reasoning_content`。真实的模型思维链会原样保留；JEV 合成的工具轮没有聊天模型思维链，因此回传空字符串，避免后续慢思考请求返回 HTTP 400。

## 评估指标

- JEV operation/target 准确率；
- 每次 JEV 请求实际执行动作的比例；
- 快路径连续完成动作数；
- BLOCKED 原因分布；
- 页面 stale 与动作失败率；
- 慢思考调用次数、工具调用数和总耗时；
- DONE 声明被独立验证否决的比例。
