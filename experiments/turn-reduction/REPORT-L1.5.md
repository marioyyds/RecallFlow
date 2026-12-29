# L1.5 实验：真实慢模型延迟、真实批量输出与 JEV 回放

日期：2026-12-28
目的：在 L1 机制实验之后，用**真实慢模型**和**真实 JEV**验证三件事：

1. 真实 browser 任务中单次慢模型请求的延迟和回合成本；
2. 真实慢模型一次响应输出 k=1/2/3 个工具调用是否可行，延迟和正确性如何；
3. 若批量可行，JEV 在当前 `decision-model` 上能否作为可靠的“快速定位/复核小脑”。

**所有实验均不修改产品快路行为**；`tracegraph`、`JEV`、`textModel`、`verifier` 在真实任务中均关闭。凭据只在进程内使用，结果文件不包含密钥。

> **复盘修正（2026-12-28，阅读 dsh-skydive 实现后）**
>
> 第 1 节真实 browser 任务只是**基线观察**：两个任务各跑了一次，没有“减少回合”的处理组，所以它不能证明或证伪减少回合的收益。自然出现的 4 工具批量是模型行为，不是实验干预。
>
> 第 2 节 k 探针也不是 dsh-skydive 式快循环：它使用 RecallFlow 的真实推理模型 + 完整 JSON tool schema + 等待完整响应，没有关闭思考、没有 260 token 上限、没有把观察并入同一轮，也没有边生成边执行。它测到的是“在这套协议下，让模型一次输出更多工具调用会拉长 reasoning/生成时间”；不能外推为“skydive 式回合压缩无效”。
>
> 因此第 4 节“停止产品实现”应改为：**暂停产品快路实现，先做 skydive 式协议（no-think/输出上限/观察并入每步/最多 4 动作/流式执行）的最小修正实验**。JEV 回放结论（target 强、operation 有 false accept）不受此修正影响。
>
> **修正实验已完成**，结果见 [REPORT-L1.5-SKYDIVE.md](REPORT-L1.5-SKYDIVE.md)：checkout k=1→k=4 从 4.82s 降到 1.65s（6→2 次慢调用）；但更大的加速来自观察并入输入、关闭思考和紧凑输出协议，search 的回合压缩本身没有带来总时长收益。

## 结果摘要

- **真实慢模型单次请求很贵**：当前可用慢模型（`deepseek-v4.1-flash-1214`）在真实 agent 上下文中的请求延迟中位数约 **1.35–1.37s**（最小 0.57s，最大 4.40s），每次 prompt 约 1.7万–2.3万 tokens；两个真实任务分别 10 / 15 次请求、**21.2s / 26.6s**，慢模型耗时占总时长约 **77% / 95%**。
- **真实模型已经有自然批量，但不是稳定的 k 批量**：checkout 的 10 次响应中有 1 次一次输出 4 个工具调用（select_option、type_text×2、check_box），任务成功；search 的 15 次响应中有 4 次一次输出多个工具调用（最多 5 个 inspect_element），任务成功。其余大多是一次一个工具调用。
- **强制 k 批量：能力具备、延迟不划算**。短上下文探针（无真实页面状态的直接 tool-calling 测试）中 k=1/2/3 都能准确输出 k 个正确工具调用（12/12 正确），但总延迟随 k 明显上升且波动极大：
  - k=1：中位 **1.22s**（1.17–1.37s）
  - k=2：中位 **2.49s**（2.09–5.12s）
  - k=3：中位 **5.42s**（2.88–18.93s）
  - 对应 reasoning tokens 中位数：90 / 278 / 618；k=3 一次出现 2641 reasoning tokens。
  也就是说，“减少请求数”只有在单次请求不因批量而显著变慢时才成立；真实模型并不保证这一点。
- **JEV 回放：目标定位很强，operation 决策不安全**。真实当前 `decision-model` 上运行 8 个校准场景 × 3 轮：
  - target 24/24 正确；
  - 有标准 operation 的 18 个样本中 15 正确，**3 个 false accept 全部来自 `click-ambiguous`**（期望 BLOCKED，实际 3/3 选 CLICK，置信度约 0.95）；
  - 单次 JEV 延迟中位 **232ms**（200–359ms）。
  因此：JEV 可用于“目标选择/独立复核”候选，不能直接给 operation 快路执行权；`decision-model` 当前行为与文档中旧 `jev-latest` 校准结果不一致，需要重新校准或只使用受限角色。
- **判定：停止在 L1.5，不进入 JEV operation 快路实现。** 真实模型的回合数确实是重要成本，但打包动作并没有证明能降低总延迟，JEV 的 operation 决策还存在明显误接受。下一步应优先处理慢模型回合中的**非动作开销**（update_plan、重复 inspect/read、上下文和 reasoning token），以及只把 JEV 限制在目标定位/复核候选上做真实 shadow，而不是扩大 JEV operation 权限。

## 1. 真实 browser 任务运行

脚本：[real-task.mjs](real-task.mjs)。真实 Chromium + 真实 RecallFlow 扩展 + 本地 `/checkout`、`/search` 夹具；LLM 请求经本地代理转发到当前可用真实网关，代理只记录耗时/usage/tool_calls，不改模型输出、不注入批量约束（`batch=0`）。

设置：`traceGraph.enabled=false`、`jev.enabled=false`、`textModel.enabled=false`、`verifierEnabled=false`、`cdpEnabled=false`、`siteMemoryEnabled=false`；工具审批全自动（仅本地夹具）。两任务均由独立成功判据验证。

### checkout（成功）

| 指标 | 值 |
| --- | ---: |
| 请求数 | 10 |
| 任务总时长 | 21.225s |
| 请求耗时中位数（min–max） | 1.35s（0.79–3.07s） |
| 请求耗时合计 | 16.25s |
| 请求开始到首个流式增量的中位数 | 0.56s |
| prompt tokens 合计 | 194,702 |
| completion tokens 合计 | 1,864 |
| 工具调用合计 | 13 |
| 一次响应含多个工具调用 | 1 次（4 个动作） |

响应序列中的动作：`get_page_snapshot` → `update_plan` → `inspect_element` → **`select_option + type_text + type_text + check_box`** → `update_plan` → `get_page_snapshot` → `click_element` → `read_current_page` → `update_plan` → `complete_task`。

### search（成功）

| 指标 | 值 |
| --- | ---: |
| 请求数 | 15 |
| 任务总时长 | 26.649s |
| 请求耗时中位数（min–max） | 1.37s（0.57–4.40s） |
| 请求耗时合计 | 25.43s |
| 请求开始到首个流式增量的中位数 | 0.39s |
| prompt tokens 合计 | 294,507 |
| completion tokens 合计 | 3,874 |
| 工具调用合计 | 22 |
| 一次响应含多个工具调用 | 4 次（最多 5 个 `inspect_element`） |

search 里大量请求花在 `inspect_element` / `read_current_page` / `update_plan` 等**非页面写入动作**上；JEV 的动作空间无法替代这些请求。

### 对 L1 假设的修正

L1 的 `k=1` 基线假设“每条响应一个工具调用”是悲观基线；真实模型已经会自然地把多个工具调用放在一条响应里（checkout 1/10，search 4/15）。因此：

- L1 的 7→2 请求节省是**上限**，真实模型从自然批量状态继续压回合的空间更小；
- 真实任务里慢模型时间占比高，但主要请求内容是 planning / snapshot / read / verify / complete，而不是 JEV 能处理的低风险点击；
- 让一个回合塞入更多动作的实际效果必须看**单次请求是否变慢**，见下面探测。

## 2. 真实模型 k=1/2/3 批量探测

脚本：[real-probe.mjs](real-probe.mjs)。使用真实慢模型、真实 RecallFlow 工具 schema 子集（select_option / type_text / check_box / click_element）、受控 checkout 页面摘要；每 k 请求 4 次，共 12 次调用。只做离线 tool-calling 探测，不操作浏览器（短上下文约 1,689 prompt tokens，不能与真实 agent 的 17k–23k 上下文直接比较绝对延迟）。

| k | 全部输出数= k 且动作正确 | 总延迟（4 次） | 中位延迟 | completion tokens 中位 | reasoning tokens 中位 |
| ---: | --- | --- | ---: | ---: | ---: |
| 1 | 4/4 | 1174–1373ms | 1218.5ms | 151 | 90 |
| 2 | 4/4 | 2088–5120ms | 2490ms | 402 | 278 |
| 3 | 4/4 | 2875–18926ms | 5417.5ms | 806 | 618 |

结论：

- **批量格式/工具选择能力存在**：模型能按要求一次输出 1/2/3 个工具调用，参数目标在 12/12 次中都正确。
- **延迟不是“按请求数线性减少”**：k=2 中位总延迟约等于两个 k=1 请求（2.49s vs 2×1.22s），k=3 中位延迟约 5.42s，**大于**三个 k=1 请求（约 3.66s），且出现 18.9s 的极端值。增加的 reasoning/输出 token 吃回了批量收益。
- 真实 checkout 里那次包含 4 个工具调用的响应耗时 2.464s，说明真实上下文中批量也可以较便宜；但波动大，不能把“一次多给工具调用”当成稳定加速手段。
- 本探测给的是工具输出能力和延迟趋势，**不是**“一次响应中多个连续依赖动作在真实页面上都正确”的完整证明；真实浏览器中的自然批量成功一次是更强的正例，但样本只有两个任务。

## 3. JEV 回放（当前 decision-model）

脚本/入口：[run-jev-eval.mjs](run-jev-eval.mjs)（调用仓库现有 `scripts/eval-jev-real.mjs`；顺带移除了该脚本对已删除常量 `JEV_TYPE_TEXT_TARGET_QUESTION` 的过期 import）。模型 `decision-model`，8 个校准场景 × 3 轮 = 24 个样本；测试环境为该网关当前可用模型，不是旧文档里的 `jev-latest`/`decision-model-preview`。

| 指标 | 值 |
| --- | ---: |
| target 正确率 | 24 / 24 |
| 有标准 operation 的样本 | 18 |
| operation 正确 | 15 / 18 |
| 错误接受（false accept） | 3，全部为 `click-ambiguous`（期望 BLOCKED，3/3 选 CLICK，置信度约 0.95） |
| 单次延迟 | 中位 232ms（200–359ms） |

解读：

- JEV 对**目标/控件定位**表现强，和 Open Skydive 的“独立定位/复核”定位一致。
- JEV 的 **operation head 在歧义场景会高置信度误选**；在真实任务里如果没有慢模型计划约束，可能把“保存草稿 vs 发送审核”选错。不能用它单独决策页面动作。
- 该结果与旧文档（`jev-latest` 的旧校准）不一致，说明模型/服务变化后必须重新校准；不能沿用旧阈值结论。
- 本轮为离线校准场景 replay，**不是**在真实 browser 任务状态上的在线 shadow；在线 shadow 需另测。

## 4. 综合判定

1. **“减少慢模型回合”有意义，但真实收益不能简单靠“把多个动作塞入一次响应”实现。**  
   真实任务慢请求占比高（checkout ≈77%、search ≈95%），说明回合成本是真问题；但真实模型一次批量 3 个动作的中位延迟超过 3 次单动作请求，且方差很大。因此 L1 的“每请求固定延迟”假设在真实模型上不成立，L1 的数字应视为**上限**。
2. **优先优化的不是“让 JEV 代替慢模型选动作”。**  
   checkout 的 10 次请求中只有 1 次是 click，其余是 snapshot/update_plan/inspect/read/complete；search 15 次中几乎全是 read/inspect/update/complete。JEV 的可替代范围很小，且 operation 误接受风险高。更值得优化的是：减少重复 update_plan/inspect/snapshot、压低每次 prompt/reasoning、减少验证回合，再考虑 JEV 目标/复核作为局部加速。
3. **JEV 若要继续，只做“目标定位/复核”候选。**  
   当前数据支持“target 24/24 正确”，不支持“operation 独立决策”。应先在真实任务状态做 shadow/replay 并给定严格回退，不要先写 operation 快路。
4. **停止条件已触发**：按 L1.5 计划，“批量输出可行但收益不成立 + JEV operation false accept”意味着**不进入产品快路实现**。下一步应做最小真实实验：对照 update_plan/重复 inspect 的清理（提示/上下文/计划规则）以及把 JEV 限定为 target-only 的 shadow，二者都不改主决策路径。

## 5. 数据与复现

- 真实 checkout：[results/real-checkout-k1.json](results/real-checkout-k1.json)
- 真实 search：[results/real-search-k1.json](results/real-search-k1.json)
- k 批量探针：[results/real-probe.json](results/real-probe.json)
- JEV 回放：[results/jev-real-report.json](results/jev-real-report.json)
- 汇总：[summary-real.json](summary-real.json)
- 脚本：[real-task.mjs](real-task.mjs)、[real-probe.mjs](real-probe.mjs)、[run-jev-eval.mjs](run-jev-eval.mjs)

复现（在当前工作目录，凭据从本地 `.jev-eval/ai-settings-export.json` 在进程内读取；不要打印密钥）：

```powershell
node experiments/turn-reduction/real-probe.mjs
node experiments/turn-reduction/real-task.mjs --task=checkout --batch=0 --out=experiments/turn-reduction/results/real-checkout-k1.json
node experiments/turn-reduction/real-task.mjs --task=search --batch=0 --out=experiments/turn-reduction/results/real-search-k1.json
$env:JEV_EVAL_ROUNDS='3'; node experiments/turn-reduction/run-jev-eval.mjs
```

> **安全提示**：实验期间曾有一条 PowerShell 命令因 `ConvertFrom-Json` 解析失败，把本地设置文件内容输出到了终端（其中包括本地 API Key）。这些 Key 不应继续视为安全；建议轮换/刷新慢模型与 JEV 的凭据。实验脚本和结果文件不包含 Key。