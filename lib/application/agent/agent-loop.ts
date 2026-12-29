import {
  collapseOldToolResults,
  estimateMessagesTokens,
  estimateTokens,
} from './context.ts';
import { CONTEXT_TUNING } from './context-tuning.ts';
import {
  diagnoseConversation,
  formatProblems,
  repairConversation,
} from './conversation-guard.ts';
import {
  diffSnapshots,
  formatPrefixReport,
  snapshotMessages,
} from './prefix-watch.ts';
import { RUN_STATUS } from './agent-state.ts';
import {
  evaluateLiveness,
} from './verification-policy.ts';
import { deadlineDecision, tokenBudgetExceeded } from './budget.ts';
import { streamAgentStep } from './stream-step.ts';
import { prepareAgentRun } from './agent-bootstrap.ts';
import { AgentRunState } from './agent-run-state.ts';
import { AgentRunFinalizer } from './agent-finalizer.ts';
import { CompletionCoordinator } from './agent-completion.ts';
import { ToolCallPipeline } from './tool-call-pipeline.ts';
import { JevFastController } from './jev-controller.ts';
import { compactFastLaneMessages } from './fast-lane-ledger.ts';
import { createEarlyToolRunner } from './stream-early-tools.ts';
import { listJevModels } from './jev-client.ts';
import { decideAutoFast, shouldRunLegacyJevLane } from './coordinator.ts';
import { activePlanStep } from './plan-contract.ts';
import { fastTools, runFastFill } from './fast-fill.ts';
import { runBrowse } from './browse-loop.ts';
import { runBrowserRuntime } from './browser-runtime.ts';
import { INTENTS } from './intent-router.ts';
import type { JevFastDecision } from './jev-action-space.ts';

const CONTEXT_COLLAPSE_TOKENS = CONTEXT_TUNING.collapseTokens;

/**
 * Agent orchestration only: model turns, budget/liveness gates, context
 * integrity, and delegation to tool/completion/finalization collaborators.
 */
export async function runAgentLoop(
  port: any,
  payload: any,
  settings: any,
  book: any,
  signal: AbortSignal,
  tabId: number | undefined,
  observeEvent: any
): Promise<void> {
  const prepared = await prepareAgentRun({
    port,
    payload,
    settings,
    book,
    signal,
    tabId,
    observeEvent,
  });
  const state = new AgentRunState(prepared, payload, settings);
  const finalizer = new AgentRunFinalizer(state, port, settings, signal);
  const toolPipeline = new ToolCallPipeline(state, port, signal);
  const jevFast = new JevFastController(state, toolPipeline, signal);
  const completion = new CompletionCoordinator(state);
  const fastFill = /^\/fast(?:-ai)?(?:\s|$)/.test(state.instruction.trim());
  const browse = /^\/browse(?:-ai|-jev)?(?:\s|$)/.test(state.instruction.trim());
  // 默认浏览器运行时（v2）开关：显式 /fast、/browse 始终保留零模型语义，
  // 普通浏览器任务走统一调度器；可设 browserRuntimeV2=false 回滚到原慢循环。
  const runtimeV2 = settings?.browserRuntimeV2 !== false;
  const explicitBrowser = fastFill || browse;
  // 预热：任务开头就用与 JEV 相同的端点做一次轻量 GET /models，把 DNS/TLS/连接
  // 建好，与首轮慢模型生成重叠；失败/被中断都吞掉，绝不影响任务本身。
  // 用列表请求而不是提前跑一次 systemone，既没有判定成本，也不会浪费决策。
  const jevForWarm = settings && settings.jev;
  if (
    !fastFill && !browse && jevForWarm &&
    jevForWarm.enabled === true &&
    jevForWarm.baseUrl &&
    jevForWarm.apiKey
  ) {
    listJevModels(jevForWarm, { signal }).catch(() => {});
  }
  const resumeIteration = state.resumeIteration;
  const persist = (extra: Record<string, any> = {}) =>
    finalizer.persist(extra);

  await persist({
    status: RUN_STATUS.CREATED,
    phase: 'created',
    nextIteration: resumeIteration,
  }).catch(() => {});

  let deadlineWrapUpSent = false;
  let pendingJevShadow: JevFastDecision | null = null;
  for (let iter = resumeIteration; ; iter++) {
    const deadline = deadlineDecision({
      now: Date.now(),
      deadlineAt: settings && settings.deadlineAt,
      wrapUpAt: settings && settings.wrapUpAt,
      wrapUpSent: deadlineWrapUpSent,
    });
    if (deadline === 'stop') {
      state.emitState(RUN_STATUS.TIMEOUT, { reason: 'timeBudget' });
      state.trace({
        phase: 'timeout',
        reason: 'timeBudget',
        toolCalls: state.toolCallCount,
        totalTokens: state.totalTokens,
      });
      state.emit({
        type: 'budget-exceeded',
        reason: 'timeBudget',
        message:
          '本任务的实际耗时已到外部评测给的墙钟上限，已停止；已完成的工具结果仍会保留。',
      });
      await finalizer.timeBudgetExceeded();
      return;
    }
    if (deadline === 'wrap-up') {
      deadlineWrapUpSent = true;
      state.trace({
        phase: 'budget-warning',
        reason: 'timeBudget',
        toolCalls: state.toolCallCount,
        totalTokens: state.totalTokens,
      });
      state.emit({
        type: 'budget-warning',
        reason: 'timeBudget',
        message: '时间预算快到了：立即收尾，不再开始新的流程或新的搜索。',
      });
      state.messages.push({
        role: 'user',
        content:
          '时间预算快到了。**不要开始新的流程或新的搜索**；基于已有证据立即收尾：' +
          '有把握就按终态契约输出最终 JSON；确实查不到就返回 NOT_FOUND_ERROR；没完成就返回 UNKNOWN_ERROR。' +
          '不要再反复核验或重读页面。',
      });
    }

    if (tokenBudgetExceeded(state.totalTokens, state.budget)) {
      state.emitState(RUN_STATUS.TIMEOUT, { reason: 'maxTotalTokens' });
      state.trace({
        phase: 'timeout',
        reason: 'maxTotalTokens',
        toolCalls: state.toolCallCount,
        totalTokens: state.totalTokens,
      });
      state.emit({
        type: 'budget-exceeded',
        reason: 'maxTotalTokens',
        message:
          '本任务的累计 token 已达成本上限（约 ' +
          state.totalTokens +
          '），已停止。这与「做了多少事」无关 —— 它是花费兜底。',
        totalTokens: state.totalTokens,
      });
      await finalizer.timeout('maxTotalTokens', {
        totalTokens: state.totalTokens,
      });
      return;
    }

    const liveness = evaluateLiveness({
      iter,
      lastProgressIter: state.lastProgressIter,
      maxNoProgressRounds: state.budget.maxNoProgressRounds,
    });
    if (liveness.stalled) {
      state.emitState(RUN_STATUS.TIMEOUT, { reason: 'noProgress' });
      state.trace({
        phase: 'timeout',
        reason: 'noProgress',
        iter,
        noProgressRounds: liveness.noProgressRounds,
        toolCalls: state.toolCallCount,
      });
      state.emit({
        type: 'budget-exceeded',
        reason: 'noProgress',
        message:
          '连续 ' +
          liveness.noProgressRounds +
          ' 轮没有产生任何可观察进展，已停止。' +
          '这不是“做了多少事”的限制 —— 只要还在推进就不会触发；通常是卡在某个反复失败的动作上。',
      });
      await finalizer.timeout('noProgress');
      return;
    }

    state.run.currentStep = iter + 1;
    state.emitState(
      iter === resumeIteration
        ? RUN_STATUS.PLANNING
        : RUN_STATUS.OBSERVING
    );
    await persist({
      status: state.run.status,
      phase: 'model',
      nextIteration: iter,
    }).catch(() => {});

    if (fastFill || browse) {
      if (prepared.canResume || deadlineWrapUpSent || state.ctx.plan?.length) {
        await finalizer.failed('快速操作仅支持新任务，已停止以避免重复写入。');
        return;
      }
      if (browse) {
        const outcome = await runBrowse(state, fastTools(state, toolPipeline, persist, signal), signal);
        if (outcome.cancelled) await finalizer.cancelled('interrupted', 'interrupted');
        else if (outcome.summary) await finalizer.completeTask('complete_task', outcome.summary, false);
        else await finalizer.failed(outcome.error || '快速操作未完成');
        return;
      }
      const result = await runFastFill(state, toolPipeline, persist, signal);
      if (result === 'cancelled') await finalizer.cancelled('interrupted', 'interrupted');
      else if (typeof result === 'string') await finalizer.failed(result);
      else await finalizer.completeTask('type_text', '已填写 ' + result + ' 项，未点击提交。', false);
      return;
    }

    // 默认路径：普通自然语言浏览器任务进入统一运行时（本地 → 已验证路径 →
    // 紧凑模型 → 必要时交回慢模型）。显式命令/非浏览器任务不进入这里。
    if (runtimeV2 && state.intent === INTENTS.BROWSER && !explicitBrowser) {
      const active = (state as any).browserSession;
      const canEnter =
        !active ||
        (active.handoffCount > 0 &&
          active.handoffCount < 2 &&
          iter > Number(active.lastHandoffIter ?? -1) &&
          !(state.ctx.plan && state.ctx.plan.length));
      if (canEnter) {
        const messagesBeforeRuntime = state.messages.length;
        if (active) active.lastHandoffIter = iter;
        const runtimeOutcome = await runBrowserRuntime(state, {
          toolPipeline,
          persist,
          signal,
          iter,
        });
        if (runtimeOutcome.kind === 'completed') {
          await finalizer.completeTask('browser_runtime', runtimeOutcome.summary || '', false);
          return;
        }
        if (runtimeOutcome.kind === 'cancelled') {
          await finalizer.cancelled('interrupted', 'interrupted');
          return;
        }
        if (runtimeOutcome.kind === 'failed') {
          await finalizer.failed(runtimeOutcome.error || '浏览器任务未完成');
          return;
        }
        // 交回慢模型/规划路径：保留已完成动作与观察，压缩成一条紧凑台账，不重复执行。
        const session = (state as any).browserSession;
        if (session) {
          session.handoffCount = Number(session.handoffCount || 0) + 1;
          session.lastHandoffIter = iter;
          state.trace({
            phase: 'runtime-handoff',
            iter,
            reason: runtimeOutcome.reason || 'handoff',
            actions: Array.isArray(session.actions) ? session.actions.length : 0,
          });
        }
        if (state.messages.length > messagesBeforeRuntime) {
          const snap = state.ctx.lastSnapshot as any;
          const compacted = compactFastLaneMessages(state.messages, messagesBeforeRuntime, {
            url: String(snap?.url || state.ctx.pageUrl || ''),
            fingerprint: String(snap?.fingerprint || ''),
            elementCount: Array.isArray(snap?.elements) ? snap.elements.length : undefined,
          });
          if (compacted.changed) {
            state.trace({
              phase: 'fast-lane-compact',
              iter,
              removed: compacted.removed,
              actionCount: compacted.actionCount,
              source: 'browser-runtime',
            });
          }
        }
        state.messages.push({
          role: 'user',
          content:
            '【浏览器运行时交接】任务尚未完成，已交回慢模型/规划路径继续。\n' +
            '用户目标：' + String(state.instruction || '').slice(0, 400) + '\n' +
            '当前页面：' + String(state.ctx.pageUrl || state.ctx.lastSnapshot?.url || '') + '\n' +
            '当前观察摘要：' +
            String(state.ctx.lastSnapshot?.text || '').replace(/\s+/g, ' ').slice(0, 400) + '\n' +
            '已成功动作数：' + (Array.isArray(session?.actions) ? session.actions.length : 0) + '\n' +
            '最近失败：' + String(session?.lastFailure || runtimeOutcome.reason || '无').slice(0, 200) + '\n' +
            '要求：已有动作不要重复执行；先观察再继续，保留原审批与验证；完成后自然回答或调用 complete_task。',
        });
      }
    }

    // 唯一调度者：默认运行时接管过的任务不再启动旧 JEV 自动快路（避免两个
    // 调度器交替驱动页面与额外 JEV 调用）；慢模型显式 nextAction 委托与回滚/
    // 显式命令/非浏览器任务仍保留旧快路。
    const legacyLane = shouldRunLegacyJevLane({
      runtimeV2,
      explicitBrowser,
      hasRuntimeSession: Boolean((state as any).browserSession),
      hasDelegatedAction: Boolean(activePlanStep(state.ctx.plan)?.nextAction),
    });
    const autoFast = legacyLane
      ? decideAutoFast({
          plan: state.ctx.plan,
          eligibility: () => jevFast.autoFastEligibility(),
        })
      : { ok: false, reason: 'runtime-v2-owned' };
    if (!autoFast.ok) {
      state.trace({
        phase: 'coordinator',
        iter,
        actor: 'slow',
        reason: autoFast.reason,
      });
    }
    const messagesBeforeJev = state.messages.length;
    const jevOutcome = autoFast.ok
      ? await jevFast.runAvailable(iter, persist)
      : ({ kind: 'skipped', reason: autoFast.reason } as const);
    if (jevOutcome.kind === 'cancelled') {
      await finalizer.cancelled(jevOutcome.reason, 'interrupted');
      return;
    }
    if (jevOutcome.kind === 'shadow') {
      pendingJevShadow = jevOutcome.decision;
    }
    if (autoFast.ok && state.messages.length > messagesBeforeJev) {
      // 快路这一批的合成 tool 交换只服务于执行/记录管线；慢模型只需要一份
      // 紧凑台账（当前观察摘要 + 本批动作），完整内容仍在 trace 里。
      const snap = state.ctx.lastSnapshot as any;
      const compacted = compactFastLaneMessages(state.messages, messagesBeforeJev, {
        url: String(snap?.url || state.ctx.pageUrl || ''),
        fingerprint: String(snap?.fingerprint || ''),
        elementCount: Array.isArray(snap?.elements) ? snap.elements.length : undefined,
      });
      if (compacted.changed) {
        state.trace({
          phase: 'fast-lane-compact',
          iter,
          removed: compacted.removed,
          actionCount: compacted.actionCount,
        });
      }
    }

    const historyTokens = estimateMessagesTokens(state.messages);
    let collapsedNow = 0;
    if (historyTokens > CONTEXT_COLLAPSE_TOKENS) {
      collapsedNow = collapseOldToolResults(
        state.messages,
        CONTEXT_TUNING.collapseKeepFull,
        CONTEXT_TUNING.collapseHeadChars
      );
      if (collapsedNow) {
        console.log(
          '[RecallFlow] collapsed ' +
            collapsedNow +
            ' old tool results (iter=' +
            iter +
            ', ~' +
            historyTokens +
            ' tokens)'
        );
        state.trace({
          phase: 'collapse',
          iter,
          collapsed: collapsedNow,
          historyTokens,
        });
      }
    }

    let safeMessageLength = state.messages.length;
    const prefixSnapshot = snapshotMessages(state.messages);
    if (state.prevPrefixSnapshot) {
      const diff = diffSnapshots(
        state.prevPrefixSnapshot,
        prefixSnapshot
      );
      if (!diff.stable) {
        const hint = collapsedNow
          ? '（本次折叠所致，属预期的一次性改写）'
          : '';
        console.log('[RecallFlow] ' + formatPrefixReport(diff) + hint);
        state.trace({
          phase: 'prefix-change',
          divergeAt: diff.divergeAt,
          reason: diff.reason,
          prevLength: diff.prevLength,
          nextLength: diff.nextLength,
          expected: Boolean(collapsedNow),
        });
      }
    }
    state.prevPrefixSnapshot = prefixSnapshot;

    const conversationProblems = diagnoseConversation(state.messages);
    if (conversationProblems.length) {
      const repaired = repairConversation(state.messages);
      console.log(
        '[RecallFlow] 出站会话结构非法，已修复：' +
          formatProblems(conversationProblems) +
          '（' +
          state.messages.length +
          ' → ' +
          repaired.length +
          ' 条）'
      );
      state.trace({
        phase: 'conversation-repair',
        iter,
        problems: conversationProblems,
        before: state.messages.length,
        after: repaired.length,
      });
      state.messages.length = 0;
      for (const message of repaired) state.messages.push(message);
      safeMessageLength = Math.min(
        safeMessageLength,
        state.messages.length
      );
    }

    let step: any;
    const earlyRunner = createEarlyToolRunner({
      state,
      toolPipeline,
      signal,
      iter,
    });
    try {
      step = await streamAgentStep(
        port,
        settings,
        state.messages,
        signal,
        state.tools,
        state.emit,
        undefined,
        (call: any) => earlyRunner.onToolCallReady(call)
      );
      if (!step.error) {
        const earlyResults = await earlyRunner.takeResults();
        if (earlyResults.size) step.earlyResults = earlyResults;
      }
      earlyRunner.dispose();
    } catch (error: any) {
      earlyRunner.dispose();
      if (error?.name === 'AbortError') {
        state.messages.length = safeMessageLength;
        const partial = error.partial || null;
        if (partial?.assistantMessage) {
          state.messages.push(partial.assistantMessage);
        }
        await persist({
          status: state.run.status,
          phase: 'interrupted',
          reason: 'port-disconnected',
          nextIteration: iter,
        }).catch(() => {});
        return;
      }
      const message = error?.message ? error.message : String(error);
      await finalizer.failed(message);
      return;
    }
    if (step.error) {
      await finalizer.failed(step.error);
      return;
    }

    step.lane = 'slow';
    state.messages.push(step.assistantMessage);
    if (pendingJevShadow) {
      jevFast.traceShadowComparison(pendingJevShadow, step);
      pendingJevShadow = null;
    }
    state.jevLoop.slowTurns += 1;
    state.trace({
      phase: 'tracegraph-slow-turn',
      iter,
      count: state.jevLoop.slowTurns,
    });
    recordUsage(state, step, iter);
    state.emit({ type: 'usage', totalTokens: state.totalTokens });

    if (step.toolCalls.length) {
      const outcome = await toolPipeline.process(step, iter, persist);
      if (outcome.kind === 'cancelled') {
        await finalizer.cancelled(outcome.reason, 'interrupted');
        return;
      }
      if (outcome.kind === 'complete') {
        await finalizer.completeTask(
          outcome.toolName,
          outcome.summary,
          outcome.assistantAlreadySpoke
        );
        return;
      }
      jevFast.noteSlowTurn();
      state.reportTurnTiming(iter, step, outcome.toolMs);
      continue;
    }

    const finalReflection = completion.reviewFinalAnswer(
      String(step.assistantMessage.content || '')
    );
    if (finalReflection) {
      state.messages.push({ role: 'user', content: finalReflection });
      state.reportTurnTiming(iter, step, 0);
      continue;
    }

    state.reportTurnTiming(iter, step, 0);
    await finalizer.completeFinalAnswer();
    return;
  }
}

function recordUsage(state: AgentRunState, step: any, iter: number): void {
  if (step.usage && (step.usage.total_tokens || step.usage.prompt_tokens)) {
    const usage = step.usage;
    const hit = Number(usage.prompt_cache_hit_tokens) || 0;
    const miss = Number(usage.prompt_cache_miss_tokens) || 0;
    const promptTokens = Number(usage.prompt_tokens) || hit + miss;
    if (promptTokens > 0 && (hit > 0 || miss > 0)) {
      const ratio = Math.round((hit / promptTokens) * 100);
      console.log(
        '[RecallFlow] cache iter=' +
          iter +
          ' hit=' +
          hit +
          ' miss=' +
          miss +
          ' (' +
          ratio +
          '%)'
      );
      state.trace({
        phase: 'cache',
        iter,
        hit,
        miss,
        promptTokens,
        ratio,
      });
    }
    state.totalTokens +=
      Number(usage.total_tokens) ||
      (Number(usage.prompt_tokens) || 0) +
        (Number(usage.completion_tokens) || 0);
    return;
  }
  state.totalTokens +=
    estimateMessagesTokens(state.messages) +
    estimateTokens(JSON.stringify(state.tools));
}
