# 默认浏览器 Agent 运行时 v2 交付报告

日期：2026-12-28　范围：`docs/agent-runtime-v2-handoff.zh-CN.md` 阶段 0～6

> 结论先说清楚：**默认路径已实现并在真实扩展面板 + 本地模拟模型下离线验收通过**；
> 真实模型、真实外网站点与真实 JEV 的准确率/提速**未验证**（本次外部模型请求数为 **0**）。
> 所有对照数据来自本地 HTTP/SSE 模拟模型，延迟只能说明调度开销，不能外推真实速度。

## 1. 默认路径、兼容路径与回滚

### 默认路径（新增）

普通自然语言浏览器任务（无 `/` 前缀）由 `agent-loop.ts` 进入
`lib/application/agent/browser-runtime.ts`，每一步由 `coordinator.decideBrowserStep` 决策并写入
trace 的 `scheduler` 事件：

1. 本地确定性规则（`parseLocalBrowserPlan`）：站内搜索、填写字段、选择选项、勾选、明确点击；
   目标本地唯一定位时零模型调用，动作仍只经 `fastTools` → `ToolCallPipeline`（权限、审批、取消、
   证据、轨迹、持久化全部保留）。
2. 已获允许的 JEV 目标定位（`browser-targeting.ts`）：唯一目标零请求；候选带角色/名称/行级上下文；
   同名且无区分信息的歧义、影子模式、无凭据、禁用、低分、BLOCKED、非法索引均不执行。
3. TraceGraph 已验证多步路径复用（`trace-path.ts`）：参数每次从当前指令重新绑定；执行前核对
   前置条件与唯一目标，执行后核对后置条件；拒绝过期、高风险、跨站、含历史字面量值的边；
   影子模式只记建议；支持按锚点名称局部重定位。
4. 紧凑模型（流式动作队列）：最多 4 个独立动作、点击最后、完整 JSON 行在流结束前执行、
   半截 JSON 不执行；点击/导航/审批/取消是队列边界；移动端/视觉/复杂工具交回慢模型。
5. 最终回答证据核对：价格与条目必须来自当前观察，且不能包含指令要求排除的内容；不合格先
   重试一次，仍不合格交回慢模型。相对日期目标（今天/明天/后天）还要求 URL/标题/页面证据
   含目标日期；票务/行程类查询（机票、航班、火车票、酒店等）与「查询……」类目标必须给出
   有页面依据的回答。
6. 紧凑观察针对密集页面（机票/商品/资讯列表）：首次快照若被预算截短或主内容远大于正文窗口，
   只补一次 `get_page_snapshot(query, textMode:"relevant", maxText:3600)` 相关文本窗口观察，
   让模型看到业务行而不是导航/筛选噪声。
7. 慢模型交回与回到快路径：复杂任务（如删除仓库）在首次拍快照前直接交回慢模型/规划，附
   压缩台账（目标、当前页面、已完成动作、最近失败），已有动作不重复；慢模型做过工具调用后
   可再次进入快路径（最多两次交接）；显式零模型模式永不静默升级收费。
8. 单一调度者：默认运行时接管后，慢模型回合默认不再启动旧 JEV 自动快路（避免真实轨迹里
   「⚡ 快执行受阻 → 🧠 慢思考」的额外 JEV 调用与快照）；慢模型显式 `nextAction` 委托、
   回滚开关、显式命令与非浏览器任务仍保留旧快路。

共享观察（`browser-observation.ts`）：按 tab/frame 维护文档键、修订号与元素映射，动作结果快照
被运行时/模型/验证共用；页面侧新增 `watchRevision`（目标、路由、焦点、滚动/视口事件）与
`rowContext`；缺字段、修订号回退、跨文档、URL 变化时重同步；执行前核对身份、禁用、尺寸、遮挡。

### 兼容路径

- 非浏览器意图（chat / knowledge / research / 代码 / 技能 / 宏）仍走原流程，不触发页面写入。
- 显式 `/fast`、`/browse`、`/browse-ai`、`/browse-jev`、`/fast-ai` 仍走原有实现与费用上限；
  `/browse`、`/fast` 仍为零模型；`intentLlmAlways=true` 时也不调用意图模型（已回归验证）。
- 原慢 Agent、JEV 控制器、计划契约、审批、恢复与最终校验未被移除。

### 开关与回滚

- 设置项 `browserRuntimeV2`（默认 `true`；选项页「浏览器运行时 v2（默认）」）。
- 设为 `false` 即回到原慢循环（同一扩展运行时内已用 A/B 开关验证旧路径仍可完成任务）。
- 无数据迁移；任务账本 `browserLedger` 只存动作类别/标签/哈希与计数，不存输入值。

## 2. 一条无前缀面板任务的脱敏执行轨迹

输入（经真实扩展面板 `.cmd-input` 发送，无前缀）：

```
搜索咖啡，排除广告，按页面顺序列出前三款商品的标题和价格
```

`tests/e2e/agent-runtime-v2.mjs` 中观察到的路线（模拟模型、临时 Chromium 配置）：

1. 意图：关键词规则高置信度命中 browser，跳过意图分类模型（分类请求 0 次）。
2. `scheduler route=local reason=local-rule`：本地解析出填「搜索」=咖啡、点「搜索」；
   `get_page_snapshot`（首次观察，带 watchTargets）。
3. `runtime-action op=fill ok=true`：`type_text` 经工具管线（保留权限/审批/记录），动作后快照
   被共享观察复用（未再拍一张），回读 `valuePresent=true`。
4. `scheduler route=local reason=local-rule`：点击「搜索」（文档、URL、ref、targetRevision、
   语义标签一致性核对通过）；`runtime-action op=click ok=true`，回读结果区域更新；
   真实 DOM 断言 `window.__searched===1 && window.__renderedCount===5`。
5. `scheduler route=compact-model reason=semantic-understanding-needed`：携带当前观察
   （正文 + 控件）发起 1 次紧凑请求（`max_tokens=260`、无 tools、不重试）。
6. 模型返回 `["done", "...三款标题与价格..."]`；`runtime-verify ok=true`（价格与条目均在页面
   观察内，且不含被排除广告）；`complete_task` 收尾，面板最终回答包含
   哥伦比亚 ￥88 / 埃塞俄比亚 耶加雪菲 ￥108 / 云南 小粒咖啡 ￥68。
7. 全程无重试、无重复写入、无自动审批绕过；实际模型请求 1 次。

另两条离线面板轨迹：默认路径多字段表单（本地 select + fill，模型 0 次，数量未改、未提交）；
输入后按钮改名场景（过期点击被拒绝，`window.__searched===0`）。

## 3. 离线 A/B 数据（同一扩展运行时、同一夹具与断言）

数据文件：`experiments/turn-reduction/results/agent-runtime-v2-ab.json`
（`node tests/e2e/agent-runtime-v2.mjs` 生成；本地 HTTP/SSE 模拟模型；`/search` 夹具；n=1；
`intentLlmAlways=false`、JEV 关闭、verifier 关闭、临时 Chromium 配置、假密钥）。

| 路径 | 样本 | 模型调用 | 其中紧凑/慢/分类 | 耗时(模拟) | 搜索次数 | 渲染条数 | 最终回答正确 |
|---|---:|---:|---|---:|---:|---:|---|
| v2 默认路径 | 1 | **1** | 1 / 0 / 0 | 1918 ms | 1 | 5 | 是（真实面板+DOM 核对） |
| 旧慢路径（`browserRuntimeV2=false`，脚本化工具调用） | 1 | 4 | 0 / 4 / 0 | 1554 ms | 1 | 5 | 是 |

后续按真实轨迹补充的回归：指令「查询明天成都飞上海的机票」（密集列表页 + 相对日期 + 已带
`depdate` 的 URL）此前会落到 `chat_task` 低置信度，被模型分类或旧流程处理。已修正意图规则
（票务/行程关键词进入浏览器意图）、密集页相关文本窗口观察与相对日期证据核对；离线夹具
（本地模拟模型 + 固定延迟）结果为 `flightQueryV2`: calls=1（仅一次紧凑模型）、classify=0、
观察文本含航班列表与价格、最终回答含 08:00 与 ￥880。真实携程页面仍需在获得额度授权后实测。

说明与局限：

- 旧路径基线是在改造后用回滚开关在同一运行时内补采的（改造前未单独保存完整扩展基线），
  不是交接书历史上 10/15 次真实慢调用的复现。
- 模拟模型响应耗时固定/接近于零，因此耗时列**不能**用于宣称提速；模型往返数 4 → 1
  是调度层面的确定变化，达到「简单任务模型往返至少减半」的初始目标（n=1）。
- 没有硬编码夹具答案：模型回答由模拟模型根据请求中的观察文本生成，运行时随后用
  `verifyAnswerEvidence` 核对。

阶段 0 说明：先在完整扩展中采集改造前的独立基线这一步未在改造前单独落盘；这里用同一扩展
运行时内的回滚开关（`browserRuntimeV2=false` + 脚本化慢模型）采到旧路径对照，并在同一夹具、
同一目标与同一业务断言下与 v2 比较。模拟模型固定延迟之外没有引入真实网络时间。日志只记录
计数与路线，不记录密钥、表单原值或完整页面。

其他离线场景结果：默认路径表单 0 次模型调用且未提交；动态按钮改名后 0 次过期点击；
显式 `/browse` 在 `intentLlmAlways=true` 下 0 次模型调用。

## 4. 测试与构建结果

已执行（Windows，Node 24，本地临时 Chromium；全部离线）：

- `npm run check:types`：通过。
- `node --test tests/fast-fill.test.mjs tests/browse-loop.test.mjs tests/page-input-tools.test.mjs tests/cdp-input-tools.test.mjs tests/intent.test.mjs tests/stream-step.test.mjs tests/approval-policy.test.mjs tests/snapshot-interactive.test.mjs tests/snapshot-outline.test.mjs tests/agent-runtime-v2.test.mjs`：
  **141 项通过，0 失败**（含新增 runtime v2 单元测试 17 项：本地解析、证据核对、相对日期、
  调度矩阵与单一调度者闸门、观察合并/租约/重同步、目标状态核对、业务等待、JEV 零请求/歧义/
  低分/非法索引、TraceGraph 多步绑定与拒绝、流式早执行与半截 JSON、审批/失败不重试、取消/
  预算、默认搜索与表单路径、票务意图）。
- `node scripts/check-architecture.mjs`、`check-const-assign.mjs`、`check-prefix-stability.mjs`：通过。
- `npm run build:entries`、`npm run build:content`：通过（background.js 1256 KB / 预算 1258 KB；
  content.js 544 KB / 预算 546 KB；预算因新增运行时模块与页面观察字段显式上调并在脚本注释
  说明，未压缩或删除测试）。
- `node tests/e2e/browse-smoke.mjs`：4 个既有起 Chromium 场景全部通过。
- `node tests/e2e/agent-runtime-v2.mjs`：通过（默认路径、旧路径对照、默认表单、动态过期目标、
  显式零模型回归）。
- 全量单测（`node --test "tests/*.test.mjs" "integrations/opencode/recallflow-mcp/test/*.test.mjs"`）：
  2434 项，2416 通过，**18 项失败为既有环境/仓库问题**（`integrations/webarena/*.mjs` 缺失导致
  `action-observer`/`agent-trace` 等导入失败，MCP HTTP 测试依赖的子进程在受限环境无法启动），
  失败数在改造前后快照中均为 18，均不涉及本次修改的模块；`tests/.test-count.json` 已刷新。

**实际外部模型/服务请求数：0**（只访问 `127.0.0.1` 的模拟 HTTP/SSE 与夹具服务；未读取 `.jev-eval`
或任何真实密钥，未运行 `real-task.mjs`/`skydive-loop.mjs`/`compact-probe.mjs` 等真实服务脚本）。

未覆盖 / 已知局限：

- 未用真实聊天模型/真实 JEV/真实站点验证准确率与速度；真实延迟、真实模型是否遵守紧凑协议
  仍需获得额度授权后另行评测。
- 本地自然语言解析是有意收窄的子集（搜索、字段=值、选择为、勾选、点击）；其他任务交给紧凑
  模型或慢模型，不做猜测性写入。
- 紧凑协议目前覆盖 fill/select/check/click；滚动/表格/翻页/标签页/iframe/上传/拖拽/视觉
  定位仍交回原完整工具链（慢模型/规划），尚未在默认路径逐一接入。
- 共享观察复用与重同步已实现并单测，但页面侧是「修订号 + 事件标记 + 按需快照」，不是每次
  变更的增量推送 diff；大规模动态列表下的快照次数仍需真实页面测量。
- TraceGraph 多步复用当前只执行 type_text/select_option/click_element 边，且前置条件按当前
  证据静态筛选；更复杂跨页路径仍依赖慢模型。
- 后台只读规划与原规划重叠未新增独立实现（复杂任务直接交回原规划/慢路径），属于未完成项。
- 密集页相关文本窗口是等一次补充观察，不是持续增量推送；查询词由目标二元片段组成，若页面
  业务词与目标用词差异很大（例如「特价」vs「促销」）仍可能需要慢模型换查询重读。
- 相对日期校验按浏览器本地时区计算，并要求日期出现在 URL/标题/正文；跨时区或页面只显示
  「明天」而不显示具体日期的站点会被判证据不足交回慢模型。
- 真实轨迹中的「删除这个项目」被判定为复杂任务交回慢模型（需要 sudo 二次验证的不可逆操作），
  默认运行时不会代填密码/验证码；本次仅保证不再叠加旧 JEV 快路噪声。
- 业务验证为确定性证据核对（价格/条目落地、排除项、答案条目可溯源），不替代真实模型语义
  正确性的全面验证；未启用视觉终态核验。

## 5. 修改文件与用户已有改动

新增：

- `lib/application/agent/browser-runtime.ts`（统一默认运行时、本地解析、流式动作队列、证据核对）
- `lib/application/agent/browser-targeting.ts`（统一目标定位、候选上下文、JEV 选候选）
- `lib/application/agent/browser-observation.ts`（共享观察存储、目标核对、业务条件等待）
- `lib/application/agent/trace-path.ts`（TraceGraph 有界多步路径复用与局部重定位）
- `tests/agent-runtime-v2.test.mjs`、`tests/e2e/agent-runtime-v2.mjs`
- `docs/agent-runtime-v2-report.zh-CN.md`（本报告）
- `experiments/turn-reduction/results/agent-runtime-v2-ab.json`（离线 A/B 数据）

修改：

- `lib/application/agent/agent-loop.ts`（默认运行时接入、交接台账/慢↔快重入、回滚开关、单一调度者闸门）
- `lib/application/agent/coordinator.ts`（`decideBrowserStep` 唯一调度判定、`shouldRunLegacyJevLane`）
- `lib/application/agent/intent-router.ts`（票务/行程自然语言进入浏览器意图，避免低置信度分类）
- `lib/application/agent/browse-grounding.ts`（委托统一目标定位，保留旧导出兼容）
- `lib/application/page/page-text.ts`（`watchRevision`、`rowContext`、页面事件修订号）
- `lib/application/agent/agent-run-state.ts`、`session-persistence.ts`（`browserLedger` 持久化）
- `lib/shared/settings.ts`、`entries/options.ts`、`options.html`（`browserRuntimeV2` 开关，默认开）
- `scripts/build-entries.mjs`、`scripts/build-content.mjs`（显式上调体积预算并写明原因）
- `docs/fast-slow-architecture.md`、`README.zh-CN.md`（默认路径、开关与回滚说明）
- 构建产物：`background.js`、`options.js`、`content.js`

用户已有改动保留：开始时工作区已有大量未提交修改（含 `browse-loop.ts`、`browse-grounding.ts`、
`fast-fill.ts`、`browse-target.ts`、`tests/e2e/browse-smoke.mjs` 等新增文件与多处已改源码），
本次未执行 `git reset`/`git checkout`/清理，未覆盖这些改动；仅在其上增量修改上述文件并重建产物。
