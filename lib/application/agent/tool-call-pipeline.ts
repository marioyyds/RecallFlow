import { executeAnyTool } from './mcp.ts';
import {
  getToolMetadata,
  recordTraceStep,
  validateToolCall,
} from './tools.ts';
import { REPLAYABLE_TOOLS } from './macros.ts';
import { toolNeedsApproval } from './approval-policy.ts';
import { generateFieldText } from './text-model.ts';
import { detectAuthChallenge, authChallengeNotice } from './auth-challenge.ts';
import { resolveCodeExecutionApproval } from '../../shared/settings.ts';
import { RUN_STATUS, TOOL_STATUS } from './agent-state.ts';
import { CONTEXT_TUNING } from './context-tuning.ts';
import {
  INTENTS,
  PAGE_INTERACTION_TOOL_NAMES,
  isToolAllowedForIntent,
  resolveIntent,
} from './intent-router.ts';
import { promoteToResearch } from './intent-policy.ts';
import { buildStuckReflection } from './verifier.ts';
import { EVIDENCE_READ_TOOLS, evidenceAfter } from './verification-policy.ts';
import { visionMessagesFor } from './vision.ts';
import { imageCapNote, shouldSendImage } from './vision.ts';
import { sanitizeLoneSurrogates, sliceSafe } from '../../shared/surrogates.ts';
import { isPageActionTool } from './action-lanes.ts';
import { actionMemoryTarget, pushActionMemory } from './jev-loop-state.ts';
import {
  appendMissingToolResults,
  describeToolFailure,
  formatTruncationNotice,
  summarizeToolArgs,
} from './agent-messages.ts';
import { resultProgressByChange, toolResultProgress } from './progress-policy.ts';
import {
  readLiveApprovalSettings,
  runParallelBatch,
  waitForToolApproval,
  withTimeout,
} from './tool-execution.ts';
import { CompletionCoordinator } from './agent-completion.ts';
import type { AgentRunState } from './agent-run-state.ts';
import type { ToolResult } from './types.ts';
import {
  ensureDownloadObservation,
  shouldObserveDownloads,
} from './target-manager.ts';
import { shouldSpillToolResult } from './tool-results.ts';
import {
  captureXhsPublicationEvidence,
  evaluateXhsPublicationGate,
} from './publication-policy.ts';

const RESEARCH_TRIGGER_TOOLS = new Set([
  'fetch_webpage',
  'web_search',
  'open_tab',
  'switch_tab',
  'search_knowledge_base',
  'get_page_snapshot',
  'read_current_page',
  'click_element',
  ...PAGE_INTERACTION_TOOL_NAMES,
]);

/** CHAT 任务的工具调用是否应就地提升为 RESEARCH 画像。 */
export function shouldPromoteToResearchForTool(name: string): boolean {
  return RESEARCH_TRIGGER_TOOLS.has(String(name || ''));
}
const DOWNLOAD_TRIGGER_TOOLS = new Set(['click_element', 'click_at', 'press_key']);

export type ToolBatchOutcome =
  | { kind: 'continue'; toolMs: number }
  | {
      kind: 'complete';
      summary: string;
      toolName: string;
      assistantAlreadySpoke: boolean;
    }
  | { kind: 'cancelled'; reason: string };

/**
 * Executes one assistant tool-call batch and owns every follow-up message.
 * The terminal decision remains explicit so the loop can choose a finalizer.
 */
export class ToolCallPipeline {
  private readonly completion: CompletionCoordinator;
  private readonly state: AgentRunState;
  private readonly port: any;
  private readonly signal: AbortSignal;

  constructor(
    state: AgentRunState,
    port: any,
    signal: AbortSignal
  ) {
    this.state = state;
    this.port = port;
    this.signal = signal;
    this.completion = new CompletionCoordinator(state);
  }

  async process(
    step: any,
    iter: number,
    persist: (extra: Record<string, any>) => Promise<unknown>
  ): Promise<ToolBatchOutcome> {
    const state = this.state;
    const lane = step && step.lane === 'fast' ? 'fast' : 'slow';
    const skipApproval = step && step.skipApproval === true;
    const pendingReflections: string[] = [];
    const downloadTask = shouldObserveDownloads(
      state.detected.sourceText || state.instruction
    );
    if (
      downloadTask &&
      step.toolCalls.some((toolCall: any) => DOWNLOAD_TRIGGER_TOOLS.has(toolCall.name))
    ) {
      const observation = await ensureDownloadObservation(state.ctx.tabId).catch(
        (error) => ({ ok: false, result: String(error?.message || error) })
      );
      state.trace({
        phase: 'download-observer',
        trigger: 'before-click',
        tabId: state.ctx.tabId,
        ok: Boolean(observation.ok),
        result: String(observation.result || ''),
      });
      if (!observation.ok) {
        pendingReflections.push(
          '下载观测未能在点击前开启：' + observation.result +
            ' 可以继续完成用户请求，但不要声称已验证下载成功。'
        );
      }
    }
    let pendingResearchPromotion: (() => void) | null = null;
    let turnToolMs = 0;
    const callIds = step.toolCalls.map(
      (toolCall: any) =>
        toolCall.id ||
        'tool-' + iter + '-' + Math.random().toString(36).slice(2, 8)
    );
    const earlyResults =
      step &&
      step.earlyResults &&
      typeof step.earlyResults.get === 'function'
        ? step.earlyResults
        : null;
    const precomputed = await runParallelBatch(step.toolCalls, {
      enabled: state.settings.parallelToolCalls !== false,
      iter,
      callIds,
      disabledTools: state.disabledTools,
      settings: state.settings,
      ctx: state.ctx,
      sessionApprovedTools: state.sessionApprovedTools,
      skipApproval,
      isToolAllowed: (name: string) => this.isToolAllowed(name),
      isPrecomputed: (index: number, _name: string, _args: Record<string, unknown>) =>
        Boolean(earlyResults && step.toolCalls[index] && earlyResults.has(step.toolCalls[index].id)),
      shouldExecuteSerially: (name: string, args: Record<string, unknown>) =>
        evaluateXhsPublicationGate(name, args, state.ctx).kind !== 'none',
      budget: state.budget,
      signal: this.signal,
      emit: state.emit,
      emitState: state.emitState,
      trace: state.trace,
      lane,
    });
    if (earlyResults) {
      // 流式阶段提前执行过的只读调用：结果按原下标并入 precomputed，后面的
      // 串行循环照常做审批/校验/结果处理，只是不再执行工具本体。
      for (let i = 0; i < step.toolCalls.length; i += 1) {
        const call = step.toolCalls[i];
        if (call && call.id && earlyResults.has(call.id) && !precomputed.has(i)) {
          precomputed.set(i, earlyResults.get(call.id));
        }
      }
    }

    for (let toolIndex = 0; toolIndex < step.toolCalls.length; toolIndex += 1) {
      const toolCall = step.toolCalls[toolIndex];
      const sequence = state.beginToolCall();
      const metadata = getToolMetadata(toolCall.name);

      if (
        shouldPromoteToResearchForTool(toolCall.name) &&
        state.intent === INTENTS.CHAT &&
        !state.promotedToResearch
      ) {
        state.promotedToResearch = true;
        pendingResearchPromotion = () =>
          promoteToResearch(
            state.messages,
            state.detected.sourceText || state.instruction,
            state.promptExtras
          );
        state.emit({
          type: 'intent-upgraded',
          intent: INTENTS.RESEARCH,
          label: resolveIntent(INTENTS.RESEARCH).label,
        });
      }

      const callId = callIds[toolIndex];
      const toolState = {
        callId,
        name: toolCall.name,
        status: TOOL_STATUS.PENDING,
      };
      let result: any;
      // 该调用结果里若带页面快照，这个时间戳表示快照**实际产生**的时刻（预执行为完成时刻），
      // 不是结果被写进 messages/ctx 的时刻——后者在流式提前执行场景下可能晚好几秒。
      let snapshotCapturedAt = 0;
      let authBeforeUrl = state.ctx.pageUrl;
      const traceBeforeSnapshot = state.ctx.lastSnapshot;
      // type_text 的 generate 模式允许省略 value（按空串先过 schema 校验），
      // 真正的 value 会在后面的文本模型生成阶段填上。
      const rawArgs = toolCall.args || {};
      const validationArgs =
        toolCall.name === 'type_text' &&
        rawArgs &&
        typeof (rawArgs as Record<string, unknown>).generate === 'string' &&
        String((rawArgs as Record<string, unknown>).generate).trim() &&
        ((rawArgs as Record<string, unknown>).value === undefined ||
          (rawArgs as Record<string, unknown>).value === null)
          ? { ...rawArgs, value: '' }
          : rawArgs;
      const validation = validateToolCall(toolCall.name, validationArgs);
      if (!validation.ok) {
        result = { ok: false, result: validation.error };
        toolState.status = TOOL_STATUS.FAILED;
        state.emit({
          type: 'tool-result',
          callId,
          name: toolCall.name,
          status: 'failed',
          result: result.result,
          lane,
        });
      }

      if (!result && state.disabledTools.has(toolCall.name)) {
        const blocked = this.disabledMessage(toolCall.name);
        state.emit({
          type: 'tool-result',
          callId,
          name: toolCall.name,
          status: 'failed',
          result: blocked,
          lane,
        });
        state.messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: blocked,
        });
        continue;
      }

      if (!result && !this.isToolAllowed(toolCall.name)) {
        const blocked = this.policyBlockedMessage(toolCall.name);
        toolState.status = TOOL_STATUS.FAILED;
        state.emit({
          type: 'tool-result',
          callId,
          name: toolCall.name,
          status: 'failed',
          result: blocked,
          lane,
        });
        state.messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: blocked,
        });
        continue;
      }

      // 独立小文本模型通道：仅在 type_text + generate 指令时介入。生成值后
      // 恢复成普通 type_text（value=生成文本），后面的审批/写入/回读验证不变；
      // 未启用、失败或空输出时只返回可操作的失败结果，绝不继续写空值。
      if (
        !result &&
        toolCall.name === 'type_text' &&
        toolCall.args &&
        typeof toolCall.args.generate === 'string' &&
        toolCall.args.generate.trim()
      ) {
        const generated = await generateFieldText({
          settings: state.settings,
          spec: toolCall.args.generate,
          args: toolCall.args,
          instruction: state.detected?.sourceText || state.instruction || '',
          pageTitle: state.ctx?.pageTitle,
          pageUrl: state.ctx?.pageUrl,
          signal: this.signal,
        });
        state.trace({
          phase: 'text-model',
          iter,
          ok: generated.ok,
          ms: generated.ms,
          model: generated.model || '',
          length: generated.text ? generated.text.length : 0,
        });
        if (generated.ok) {
          const nextArgs = { ...toolCall.args, value: generated.text };
          delete nextArgs.generate;
          toolCall.args = nextArgs;
        } else {
          result = { ok: false, result: generated.error };
          toolState.status = TOOL_STATUS.FAILED;
          state.emit({
            type: 'tool-result',
            callId,
            name: toolCall.name,
            status: 'failed',
            result: result.result,
            lane,
          });
        }
      }

      let approvalSettings = state.settings;
      if (!skipApproval && metadata.requiresApproval === true) {
        approvalSettings = await readLiveApprovalSettings(state.settings);
      }
      if (!result) {
        const publicationGate = evaluateXhsPublicationGate(
          toolCall.name,
          toolCall.args || {},
          state.ctx
        );
        let approvalRequired = false;
        let allowSession = false;
        let decision: unknown = null;
        if (publicationGate.kind === 'block') {
          result = { ok: false, result: publicationGate.reason };
          state.trace({
            phase: 'publication-gate',
            action: publicationGate.action,
            status: 'blocked',
            reason: publicationGate.reason,
          });
        } else if (!skipApproval && publicationGate.kind === 'confirm') {
          // 发布永远逐次确认：不受 toolApproval=false、站点信任或会话放行影响。
          approvalRequired = true;
          state.trace({
            phase: 'publication-gate',
            action: publicationGate.action,
            status: 'confirmation-required',
            reason: publicationGate.reason,
          });
        } else if (
          !skipApproval &&
          approvalSettings.toolApproval !== false &&
          toolNeedsApproval(toolCall.name, approvalSettings, state.ctx.pageUrl) &&
          !state.sessionApprovedTools.has(toolCall.name)
        ) {
          approvalRequired = true;
          allowSession =
            metadata.alwaysRequireApproval !== true ||
            resolveCodeExecutionApproval(approvalSettings) === 'session';
        }

        if (approvalRequired) {
          toolState.status = TOOL_STATUS.APPROVAL_REQUIRED;
          state.emitState(RUN_STATUS.WAITING_APPROVAL, {
            callId,
            tool: toolCall.name,
          });
          decision = await waitForToolApproval(
            this.port,
            callId,
            toolCall.name,
            toolCall.args,
            this.signal,
            state.runId,
            allowSession,
            state.emit,
            lane
          );
          if (decision === 'session' && allowSession) {
            state.sessionApprovedTools.add(toolCall.name);
          }
          if (decision !== 'once' && decision !== 'session') {
            result = {
              ok: false,
              result:
                '用户未批准执行工具「' +
                toolCall.name +
                '」，请不要执行该操作；可说明原因或给出替代方案。',
            };
            toolState.status = TOOL_STATUS.REJECTED;
            state.emit({
              type: 'tool-result',
              callId,
              name: toolCall.name,
              status: 'rejected',
              result: result.result,
              lane,
            });
            state.emitState(RUN_STATUS.OBSERVING, {
              callId,
              tool: toolCall.name,
              rejected: true,
            });
          }
        }
      }

      if (!result) {
        const precomputedResult = precomputed.get(toolIndex);
        let toolMs = 0;
        if (precomputedResult) {
          result = precomputedResult.res;
          toolMs = precomputedResult.ms;
          authBeforeUrl = precomputedResult.beforeUrl || state.ctx.pageUrl;
          snapshotCapturedAt = Number(precomputedResult.completedAt) || Date.now();
        } else {
          toolState.status = TOOL_STATUS.RUNNING;
          state.emitState(RUN_STATUS.EXECUTING, {
            callId,
            tool: toolCall.name,
          });
          state.emit({
            type: 'tool-call',
            callId,
            name: toolCall.name,
            args: toolCall.args,
            requiresApproval: false,
            risk: metadata.risk,
            lane,
          });
          const startedAt = Date.now();
          authBeforeUrl = state.ctx.pageUrl;
          // 可能改页面的工具：即使它没有返回新快照，也让之前的快照租约作废。
          if (metadata.readOnly !== true) state.ctx.lastMutationAt = startedAt;
          try {
            result = await withTimeout(
              () => executeAnyTool(toolCall.name, toolCall.args, state.ctx),
              metadata.timeoutMs || state.budget.toolTimeoutMs,
              this.signal,
              toolCall.name
            );
          } catch (error) {
            result = {
              result: describeToolFailure(error, toolCall.name),
              ok: false,
            };
          }
          toolMs = Date.now() - startedAt;
          snapshotCapturedAt = Date.now();
        }
        toolState.status =
          result.ok === false ? TOOL_STATUS.FAILED : TOOL_STATUS.SUCCEEDED;
        this.applyAuthChallenge(toolCall.name, result, authBeforeUrl);
        state.recordToolOutcome(toolCall.name, result.ok !== false);
        turnToolMs += toolMs;
        state.trace({
          phase: 'tool',
          name: toolCall.name,
          args: summarizeToolArgs(toolCall.args),
          status: toolState.status,
          ms: toolMs,
          ok: result.ok !== false,
          code: result.code,
          resultLen: String(result.result || '').length,
        });
        state.emit({
          type: 'tool-result',
          callId,
          name: toolCall.name,
          status: result.ok === false ? 'failed' : 'completed',
          result: result.result,
          lane,
          ...(result.authChallenge
            ? {
                needsLogin: true,
                loginUrl: result.authChallenge.loginUrl || '',
                authMessage: result.authChallenge.message || '',
                authChallenge: result.authChallenge,
              }
            : {}),
        });
        if (
          metadata.alwaysAvailable !== true &&
          result.blocked === true &&
          !state.disabledTools.has(toolCall.name)
        ) {
          state.disabledTools.add(toolCall.name);
          state.emit({
            type: 'tool-disabled',
            name: toolCall.name,
            reason: result.blockReason || '已达安全上限，禁止继续调用',
          });
        }
        this.applyPostExecuteEffects(toolCall);
      }

      this.applyCitations(result);
      await this.applyTabTarget(result);
      const rawResult = typeof result.result === 'string' ? result.result : '';
      if (shouldSpillToolResult(metadata, rawResult)) {
        const resultId = 'res-' + sequence;
        try {
          state.ctx.resultStore.set(resultId, result.result);
        } catch {}
        try {
          state.ctx.resultIds.add(resultId);
        } catch {}
        result.result =
          sliceSafe(result.result, 0, CONTEXT_TUNING.spillInlineChars);
        result.result =
          result.result +
          formatTruncationNotice(
            rawResult.length,
            resultId,
            result.result.length
          );
      }
      this.sanitizeResult(toolCall.name, result);
      this.emitScreenshot(result);
      if (result.pageSnapshot || result.snapshot) {
        state.ctx.lastSnapshot = result.pageSnapshot || result.snapshot;
        state.ctx.lastSnapshotAt = snapshotCapturedAt || Date.now();
      }
      state.ctx.lastEvidence = evidenceAfter(
        state.ctx.lastEvidence,
        toolCall,
        result,
        summarizeToolArgs
      );
      try {
        captureXhsPublicationEvidence(
          state.ctx,
          toolCall.name,
          authBeforeUrl,
          result
        );
      } catch {}
      if (EVIDENCE_READ_TOOLS.has(toolCall.name) && rawResult) {
        state.ctx.lastReadFullText = rawResult;
      }
      try {
        let traceAfterSnapshot = state.ctx.lastSnapshot;
        if (
          state.settings?.traceGraph?.enabled === true &&
          REPLAYABLE_TOOLS.has(toolCall.name) &&
          toolCall.name !== 'get_page_snapshot'
        ) {
          const observation = await executeAnyTool(
            'get_page_snapshot',
            { maxText: 1200 },
            state.ctx
          ) as ToolResult | null | undefined;
          const observedSnapshot =
            observation?.pageSnapshot ||
            observation?.snapshot ||
            state.ctx.lastSnapshot;
          if (observedSnapshot) {
            traceAfterSnapshot = observedSnapshot;
            state.ctx.lastSnapshot = observedSnapshot;
            state.ctx.lastSnapshotAt = Date.now();
          }
          state.trace({
            phase: 'tracegraph-observe',
            name: toolCall.name,
            ok: observation?.ok !== false,
          });
        }
        recordTraceStep(state.ctx, toolCall.name, toolCall.args, result, {
          beforeSnapshot: traceBeforeSnapshot,
          afterSnapshot: traceAfterSnapshot,
          browsePurpose: step.browsePurpose,
          lane,
        });
        // JEV 的“最近动作”记忆：两个 lane 都记，只存标签与结果，不存输入值。
        if (isPageActionTool(toolCall.name)) {
          pushActionMemory(state.jevLoop, {
            op: toolCall.name,
            target: actionMemoryTarget(toolCall.args as Record<string, unknown>),
            changed: Boolean(
              traceBeforeSnapshot &&
                state.ctx.lastSnapshot &&
                String(traceBeforeSnapshot.fingerprint || '') !==
                  String(state.ctx.lastSnapshot.fingerprint || '')
            ),
            route: String((traceBeforeSnapshot as any)?.atomSignature || '').split('#')[0] || '',
            lane,
          });
        }
      } catch {}
      state.messages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: result.result,
      });
      this.appendVisionMessage(result);

      const progress =
        toolResultProgress(result) ||
        resultProgressByChange(
          state.resultFingerprints,
          toolCall.name,
          result
        );
      if (progress) state.markProgress(iter);

      if (result.complete === true) {
        const decision = await this.completion.reviewCompleteTask(
          result,
          this.signal,
          iter
        );
        if (decision.kind === 'cancelled') return decision;
        if (decision.kind === 'complete') {
          return {
            ...decision,
            summary: decision.summary,
            assistantAlreadySpoke: Boolean(
              step.assistantMessage.content
            ),
          };
        }
        pendingReflections.push(decision.reflection);
        appendMissingToolResults(
          state.messages,
          step.toolCalls,
          toolIndex + 1,
          '（本轮已转入反思，该调用未纳入结果，请勿假设它已执行。）'
        );
        break;
      }

      const guardDecision = state.guard.observe({
        name: toolCall.name,
        args: toolCall.args,
        result,
        readOnly: metadata.readOnly === true,
        progress,
        validationFailed: !validation.ok,
        rejected: toolState.status === TOOL_STATUS.REJECTED,
      });
      if (guardDecision.level === 'reflect') {
        state.emit({
          type: 'stuck-warning',
          name: toolCall.name,
          message: guardDecision.message,
          repeated: guardDecision.repeated,
          noProgressStreak: guardDecision.noProgressStreak,
        });
        const attempt =
          (Number(state.stuckAttempts.get(toolCall.name)) || 0) + 1;
        pendingReflections.push(
          buildStuckReflection(guardDecision.message, {
            reason: guardDecision.reason,
            attempt,
          })
        );
        state.stuckAttempts.set(toolCall.name, attempt);
        state.trace({
          phase: 'reflect',
          reason: guardDecision.reason,
          tool: toolCall.name,
          repeated: guardDecision.repeated,
          failStreak: guardDecision.failStreak,
        });
      }
      await persist({
        status: state.run.status,
        phase: 'after_tool',
        nextIteration: iter + 1,
      }).catch(() => {});
    }

    if (pendingResearchPromotion) pendingResearchPromotion();
    for (const reflection of pendingReflections) {
      state.messages.push({ role: 'user', content: reflection });
    }
    return { kind: 'continue', toolMs: turnToolMs };
  }

  private disabledMessage(name: string): string {
    return (
      '工具「' +
      name +
      '」已在本任务中停用（连续失败或无进展），请改用其他方式完成目标。'
    );
  }

  private policyBlockedMessage(name: string): string {
    const effectiveIntent =
      this.state.intent === INTENTS.CHAT && this.state.promotedToResearch
        ? INTENTS.RESEARCH
        : this.state.intent;
    const label = resolveIntent(effectiveIntent).label;
    return (
      '工具「' + name + '」不属于当前「' + label + '」任务的执行权限。' +
      '请按当前用户请求改用已允许的工具；不要假设该操作已经执行。'
    );
  }

  isToolAllowed(name: string): boolean {
    const state = this.state;
    const effectiveIntent =
      state.intent === INTENTS.CHAT && state.promotedToResearch
        ? INTENTS.RESEARCH
        : state.intent;
    const loadedTools: string[] = [];
    for (const skillName of state.loadedSkillNames) {
      const skill = state.allSkills.find(
        (candidate: any) =>
          candidate.name === skillName || candidate.id === skillName
      );
      for (const toolName of Array.isArray(skill?.tools) ? skill.tools : []) {
        loadedTools.push(String(toolName));
      }
    }
    return isToolAllowedForIntent(effectiveIntent, name, loadedTools);
  }

  private applyAuthChallenge(name: string, result: any, beforeUrl: string): void {
    const challenge =
      (result.authChallenge && result.authChallenge.required === true
        ? result.authChallenge
        : null) ||
      detectAuthChallenge({
        beforeUrl,
        afterUrl:
          (result.targetTab && result.targetTab.url) ||
          (result.pageSnapshot && result.pageSnapshot.url) ||
          this.state.ctx.pageUrl,
        snapshot: result.pageSnapshot,
        result: result.result,
        ok: result.ok !== false,
        statusCode: result.statusCode || result.httpStatus,
        toolName: name,
      });
    if (!challenge) return;
    result.needsLogin = true;
    result.authChallenge = challenge;
    this.state.ctx.lastAuthChallenge = challenge;
    if (
      typeof result.result === 'string' &&
      !result.result.includes('登录 / 授权入口：')
    ) {
      result.result += authChallengeNotice(challenge);
    }
  }

  private applyPostExecuteEffects(toolCall: any): void {
    const state = this.state;
    if (toolCall.name === 'update_plan') {
      state.emit({
        type: 'plan',
        plan: Array.isArray(state.ctx.plan)
          ? state.ctx.plan.map((item: any) => ({ ...item }))
          : [],
      });
    }
    if (toolCall.name !== 'load_skill') return;
    const loadedName = String(toolCall.args?.name || '').trim();
    const loaded = state.allSkills.find(
      (skill: any) =>
        skill.name === loadedName ||
        skill.title === loadedName ||
        skill.id === loadedName
    );
    if (!loaded) return;
    state.emit({
      type: 'skill',
      skills: [
        {
          name: loaded.name,
          title: loaded.title,
          description: loaded.description,
        },
      ],
    });
    if (!state.loadedSkillNames.includes(loaded.name)) {
      state.loadedSkillNames.push(loaded.name);
    }
    // 技能依赖的工具已经在稳定 capability surface 中下发；加载技能只影响执行期
    // 权限与提示正文，绝不再 push 到 state.tools（那会让请求前缀从 token 0 失配）。
  }

  private applyCitations(result: any): void {
    if (!result.citations) return;
    const citationMap = this.state.recordCitations(result.citations);
    const globalNumbers = Array.from(
      new Set(Object.values(citationMap).filter(Number.isInteger))
    );
    if (typeof result.result !== 'string') return;
    result.result = result.result.replace(
      /(^|\n)([ \t]*)\[(\d{1,2})\]/g,
      (match: string, lead: string, spacing: string, number: string) => {
        const globalIndex = citationMap[parseInt(number, 10)];
        return globalIndex ? lead + spacing + '[' + globalIndex + ']' : match;
      }
    );
    if (globalNumbers.length) {
      result.result +=
        '\n\n（以上内容已登记为参考来源 [' +
        globalNumbers.join(',') +
        ']，回答中引用本页内容时请使用该编号。）';
    }
  }

  private async applyTabTarget(result: any): Promise<void> {
    if (!Number.isInteger(Number(result.targetTabId))) return;
    const state = this.state;
    state.ctx.tabId = Number(result.targetTabId);
    if (result.targetTab) {
      state.ctx.pageUrl = result.targetTab.url || state.ctx.pageUrl;
      state.ctx.pageTitle = result.targetTab.title || state.ctx.pageTitle;
    }
    if (result.noop !== true && result.activated !== false) {
      state.emit({
        type: 'tab-switched',
        tabId: state.ctx.tabId,
        title: state.ctx.pageTitle,
        url: state.ctx.pageUrl,
      });
    }
    if (shouldObserveDownloads(state.detected.sourceText || state.instruction)) {
      const observation = await ensureDownloadObservation(state.ctx.tabId).catch(
        (error) => ({ ok: false, result: String(error?.message || error) })
      );
      state.trace({
        phase: 'download-observer',
        trigger: 'tab-bound',
        tabId: state.ctx.tabId,
        ok: Boolean(observation.ok),
        result: String(observation.result || ''),
      });
    }
  }

  private sanitizeResult(name: string, result: any): void {
    if (typeof result.result !== 'string' || !result.result) return;
    const clean = sanitizeLoneSurrogates(result.result);
    if (clean === result.result) return;
    console.log('[RecallFlow] 工具结果含孤立代理对，已就地清理：' + name);
    result.result = clean;
  }

  private emitScreenshot(result: any): void {
    if (!result?.screenshot?.dataUrl) return;
    this.state.emit({
      type: 'screenshot',
      id: result.screenshot.id,
      dataUrl: result.screenshot.dataUrl,
      label: result.screenshot.label,
      width: result.screenshot.width,
      height: result.screenshot.height,
      bytes: result.screenshot.bytes,
    });
  }

  private appendVisionMessage(result: any): void {
    if (!result?.screenshot?.dataUrl) return;
    const state = this.state;
    const sentImages = Number(state.ctx.visionSentImages) || 0;
    if (shouldSendImage(sentImages)) {
      for (const message of visionMessagesFor([result.screenshot], {
        budget: state.ctx.visionBudget,
      })) {
        state.messages.push(message);
      }
      state.ctx.visionSentImages = sentImages + 1;
    } else {
      state.messages.push({
        role: 'user',
        content: imageCapNote(
          sentImages,
          result.screenshot.label || result.screenshot.name || ''
        ),
      });
    }
  }
}
