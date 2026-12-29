# L1.5 修正实验：skydive 式快循环

日期：2026-12-28
目的：修正上一轮“真实任务实验没有体现减少回合收益”的问题，在**真实慢模型 + 真实浏览器**上复现 dsh-skydive 的核心条件，并分离“减少回合数”的贡献。

关键背景：上一轮真实任务只跑了 **RecallFlow 当前循环的基线**（checkout 10 次慢调用 / 21.2s，search 15 次 / 26.6s），没有减少回合的处理组；直接 k 探针也没有采用 skydive 的条件（关闭思考、输出上限、观察并入每步、紧凑协议）。

## 结论摘要

- **关闭思考 + 260 token 上限 + 紧凑命令协议**下，紧凑探针 k=1/2/3/4 全部正确（16/16），单次延迟中位 **468 / 818 / 495 / 675ms**，reasoning 长度为 0。多动作不再像上一轮完整 JSON 工具调用那样带来 reasoning 膨胀。
- **真实浏览器 checkout**（同一模型、同一页面目标）：
  - 当前 RecallFlow 基线：10 次慢调用，**21.2s**
  - skydive-like 快循环，k=1：6 次，**4.82s**（3/3 成功）
  - skydive-like 快循环，k=4：2 次，**1.65s**（3/3 成功）
  - 从 k=1 到 k=4（只改变每个响应最多 4 个动作）少 4 次调用，节省 **3.17s / 65.7%**；从当前 RecallFlow 基线到 k=4 节省 **92.2%**。
- **真实浏览器 search**：
  - 当前 RecallFlow 基线：15 次慢调用，**26.6s**
  - skydive-like k=1：3 次，**2.32s**（3/3 成功）
  - skydive-like k=4：2 次，**2.40s**（3/3 成功）
  - 只有 2 个动作，批量把 3 次调用压到 2 次，但最终“观察结果并答复”的 done 回合仍在；总时长基本不变（k=4 略慢 3%）。
- **拆解**：checkout 的 19.6s 改进中，只有约 **3.17s** 可归因于“多动作/少回合”；其余主要来自**去掉 snapshot/inspect/update_plan 等独立慢回合、关闭思考、压缩上下文与输出、把观察并入每步**。search 的 24s 改进几乎全部来自后者，回合减少本身没有收益。
- **判定**：dsh-skydive 的快不是“单独减少回合数”。它真正的加速来自“每 step 一次低延迟、低输出、带观察的快调用，最多 4 个动作，边吐边执行”；“减少回合”只在动作密集、步骤可合并的任务（checkout）中有显著收益，在观察/答复占主导的任务（search）中几乎为零。
- 这与此前 JEV 回放不冲突：JEV 当前 operation false accept 仍存在；JEV 不是 dsh-skydive 的加速来源。

## 1. 直接探针：thinking off + max_tokens 260 + 紧凑协议

脚本：[compact-probe.mjs](compact-probe.mjs)。模型 `deepseek-v4.1-flash-1214`，`thinking:{type:'disabled'}` + `enable_thinking:false`，`max_tokens=260`，温度 0；输出为单行紧凑命令（`select|#product|coffee-b`、`fill|#qty|2` 等）。每个 k 请求 4 次。

| k | 动作全对 | 中位总延迟 | 延迟范围 | completion tokens 中位 | reasoning 长度中位 |
| ---: | --- | ---: | --- | ---: | ---: |
| 1 | 4/4 | 468ms | 353–506ms | 9 | 0 |
| 2 | 4/4 | 818ms | 522–1238ms | 17 | 0 |
| 3 | 4/4 | 495ms | 466–1057ms | 30 | 0 |
| 4 | 4/4 | 675ms | 548–986ms | 35 | 0 |

这与上一轮完整 JSON 工具探针形成对照：旧探针 k=3 中位 5.42s、reasoning tokens 中位 618（最大 2641）；本轮 k=4 中位 675ms、reasoning 长度 0。差异同时包含协议、输出上限和思考关闭，不能把它全部归给单一因素，但足以证明：**skydive 式条件下批量动作生成本身很便宜**。

> **260 token 上限是否触发？** 没有。探针的 completion tokens 只有 9–35；浏览器快循环整次任务（2–6 个模型响应合计）的 completion tokens 最高只有 97；没有一次响应接近 260。`max_tokens=260` 在本实验里是防跑飞的护栏，不是已经验证的延迟加速原因。要判断上限本身的作用，必须固定协议与 thinking，再对比 260 与更大/不设上限。

## 2. 真实浏览器快循环

脚本：[skydive-loop.mjs](skydive-loop.mjs)。真实 Chromium + 本地 `/checkout`、`/search` 夹具；步骤结构：

1. 本地读取当前页面 DOM 状态并直接放入本轮 user 消息（观察在模型输入内，不占 snapshot/inspect 工具回合）；
2. 真实模型（同上一轮模型）开启 `thinking off`、`max_tokens=260`、温度 0；
3. 响应中最多 K 个紧凑动作，按行解析、逐行排队执行（边生成边执行）；
4. `done` 作为结束确认；页面业务判据通过才算 success；
5. 无 verifier、无 JEV、无 tracegraph；后台 planner 和终态视觉核验未在本短任务实验里启用（它们不会缩短 2–3 步关键路径）。

对照：k=1（每个响应最多 1 个动作）vs k=4（最多 4 个动作）。每格 3 次运行。

### 2.1 RecallFlow 当前基线（来自上一轮真实扩展运行，n=1）

| 任务 | 成功 | LLM 调用 | 总时长 | prompt tokens | completion tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| checkout | 是 | 10 | 21,225ms | 194,702 | 1,864 |
| search | 是 | 15 | 26,649ms | 294,507 | 3,874 |

### 2.2 skydive-like 快循环

| 任务 | 每响应动作上限 | 成功/结束 | LLM 调用中位 | 成功时间中位 | 总时长中位 | prompt tokens 中位 |
| --- | ---: | --- | ---: | ---: | ---: | ---: |
| checkout | 1 | 3/3 / 3/3 | 6 | 4,150ms | 4,817ms | 2,842 |
| checkout | 4 | 3/3 / 3/3 | 2 | 1,651ms | 1,651ms | 929 |
| search | 1 | 3/3 / 3/3 | 3 | 1,496ms | 2,323ms | 1,008 |
| search | 4 | 3/3 / 3/3 | 2 | 865ms | 2,398ms | 687 |

所有 12 次运行无动作错误。checkout k=4 的两次调用是：

1. `select|#product|coffee-b` → `fill|#qty|2` → `fill|#addr|上海市浦东新区 1 号` → `check|#agree`
2. `click|#submit` + `done`

### 2.3 结果解释

- **checkout**：动作密集且可在初始观察下预先确定前 4 个动作；k=1 → k=4 明显更快，少 4 次慢调用，节省约 3.17s。这确实复现了“减少回合”的收益，但前提是已采用 skydive 式快协议。
- **search**：只有两个动作（输入 + 点击），批量最多省 1 次调用；最终仍需一个“看到结果后 done/回答”的慢回合。k=4 总时间与 k=1 持平，k=4 甚至略慢（测量噪声 + done 响应变长）。
- **当前 RecallFlow 到快循环的巨大差距**（checkout 21.2s→4.8s 即使 k=1）不能归因于减少动作回合：k=1 的调用数仍为 6，但已消除独立的 snapshot/inspect/update_plan/read 慢回合、关闭思考、压缩上下文/输出。**这部分才是 skydive 加速的大头。**

## 3. 与 dsh-skydive 源码的对应

- 每 step 仍调用一次模型（[engine.js:1497](../../../../dsh-skydive/lib/engine.js#L1497)、[engine.js:2229](../../../../dsh-skydive/lib/engine.js#L2229)），不是整任务一次调用。
- 每 step 的输入直接带截图/UIA 观察（[engine.js:1865](../../../../dsh-skydive/lib/engine.js#L1865)），不另开 snapshot 工具回合；本实验用 DOM 文本代替截图。
- 每 step 最多 4 个动作（默认 `maxActionsPerStep=4`，[engine.js:69](../../../../dsh-skydive/lib/engine.js#L69)），并按 token 流逐行执行（[engine.js:1879](../../../../dsh-skydive/lib/engine.js#L1879)）。
- `maxTokens=260`、温度 0（[engine.js:70](../../../../dsh-skydive/lib/engine.js#L70)），外部通道关闭思考（[llm-fast.js:131](../../../../dsh-skydive/lib/llm-fast.js#L131)、[llm-fast.js:229](../../../../dsh-skydive/lib/llm-fast.js#L229)）。
- 长程 planner 在后台异步启动，不阻塞 step 1（[engine.js:1466](../../../../dsh-skydive/lib/engine.js#L1466)）；终态核验在 done 时条件执行（[engine.js:2412](../../../../dsh-skydive/lib/engine.js#L2412)）。
- 主循环默认没有 JEV；可选的 grounder/Dexter 默认关闭。JEV 不是 dsh-skydive 快循环的来源。

## 4. 局限

1. **处理组是 skydive-inspired 的独立 Playwright 循环，不是 RecallFlow 扩展内部改出来的**；它是一个架构原型。与 RecallFlow 的对比包含运行时、提示词、观察方式和工具协议差异，因此只能说明“这种循环形状有效”，不能把全部差值当作某个单变量的因果效应。
2. 基线为上一轮的单次运行（checkout/search 各 1 次）；处理组每格 3 次。基线差距很大，方向清楚，但精确百分比仍应视为估计。
3. 未启用后台 planner、终态视觉核验、截图输入、JEV、tracegraph；观察使用 DOM 文本，和 dsh-skydive 的截图+UIA 不完全相同。
4. search 的成功判定只检查搜索页状态与渲染结果，未严格校验最终回答是否包含所有前三标题/价格；checkout 的成功判定是 `window.__order` 全字段匹配。
5. prompt token 总量下降既来自轮数减少，也来自系统提示/观察格式/输出协议不同；不能单独归因于轮数。
6. k=1 组中模型有时仍在一个响应里输出两个动作（被我们截断到 1 个），说明“每个响应严格 1 个动作”是执行器约束的结果；这正是 skydive 的 step cap 语义。

## 5. 判定与下一步

- **修正后的假设成立**：在 skydive 式条件下，减少慢调用回合对动作密集的 checkout 有显著收益（6→2 次，4.82→1.65s）；但回合数不是全部，**观察并入每步、关闭思考/小输出、消除独立的 snapshot/inspect/update_plan 调用**贡献了更大一部分加速；对 search 这种短动作任务，回合压缩本身几乎无收益。
- **不建议直接把 JEV operation 接成快路**；JEV 的数据（target 强、operation false accept）没有改变。
- **建议的产品化方向（需要产品代码改动，尚未实施）**：在 RecallFlow 中做一个受控的 fast loop 模式：
  1. 每步上下文带最新观察，减少独立的 snapshot/inspect/read 慢调用；
  2. 规划/校验不放在每个动作前；终态校验按需；
  3. 慢模型使用支持关闭思考/小输出的路由和紧凑动作协议；
  4. 每步最多 4 个动作，边吐边执行；JEV 最多做目标/复核。
- 但在写产品代码前，最好再做一次**同一 RecallFlow 运行时内的最小 A/B**：例如只启用“快模型路由（no-think/cap）+ 观察并入 + 动作上限 4”作为 feature flag，保留当前路径作为 control，跑同一批任务；确认不是原型 harness 带来的假阳性。

## 6. 文件

- 探针：[results/compact-probe.json](results/compact-probe.json)
- checkout k=1：[results/skydive-loop-checkout-k1.json](results/skydive-loop-checkout-k1.json)
- checkout k=4：[results/skydive-loop-checkout-k4.json](results/skydive-loop-checkout-k4.json)
- search k=1：[results/skydive-loop-search-k1.json](results/skydive-loop-search-k1.json)
- search k=4：[results/skydive-loop-search-k4.json](results/skydive-loop-search-k4.json)
- 汇总：[summary-skydive.json](summary-skydive.json)
- 脚本：[compact-probe.mjs](compact-probe.mjs)、[skydive-loop.mjs](skydive-loop.mjs)
