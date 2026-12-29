// 慢思考流式生成期间的**只读工具提前执行**。
//
// 背景：streamAgentStep 要等整段响应结束才把 tool_calls 交给 ToolCallPipeline。
// 但一个多步回复常常先流出一段只读调用（get_page_snapshot / read_current_page /
// web_search ...），这些调用彼此独立、不需要审批，完全可以在模型还在生成后续
// 内容时先跑掉，等流结束再由正式工具管线按原顺序收结果。这对应外部项目里
// "边生成边执行" 的安全子集：**只读、无审批、参数已闭合、且位于本批开头连续段**。
//
// 安全不变式（任何一条不满足，就整批停止提前执行，后续调用全部回退到原路径）：
//   1. 仅 metadata.parallelSafe && readOnly && !requiresApproval 且参数校验通过的工具；
//   2. 必须工具权限允许、未被 disabled、不需要审批（与 runParallelBatch 同口径）；
//   3. 只能是响应里**从下标 0 开始的连续段**：一旦前面出现不可提前执行的调用，
//      后面的调用不得越过它先跑（例如先写后读的顺序不能颠倒）；
//   4. 不碰 messages；执行结果按键（tool call id）返回，由 ToolCallPipeline 在
//      正式串行处理时复用（并使 runParallelBatch 跳过这些已执行调用）；
//   5. 参数 JSON 一旦可完整解析就视为闭合；之后的增量若再拼接只会使 JSON 非法，
//      因此不会出现"提前执行了半截参数"的情况。
import { executeAnyTool } from './mcp.ts';
import { getToolMetadata, validateToolCall } from './tools.ts';
import { toolNeedsApproval } from './approval-policy.ts';
import { evaluateXhsPublicationGate } from './publication-policy.ts';
import { withTimeout, readLiveApprovalSettings } from './tool-execution.ts';
import { RUN_STATUS } from './agent-state.ts';

export interface EarlyToolCall {
  index: number;
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** 纯判定部分（便于穷举测试）：这次调用能否在流式阶段提前执行。 */
export function earlyToolCallEligible(
  name: string,
  args: Record<string, unknown>,
  options: Record<string, any>
): boolean {
  const metadata = getToolMetadata(name);
  if (metadata.parallelSafe !== true || metadata.readOnly !== true) return false;
  if (metadata.requiresApproval === true) return false;
  if (options.parallelEnabled === false) return false;
  if (!options.isToolAllowed(name)) return false;
  if (options.disabledTools && options.disabledTools.has(name)) return false;
  if (!validateToolCall(name, args).ok) return false;
  if (options.shouldExecuteSerially && options.shouldExecuteSerially(name, args)) return false;
  const approvalSettings = options.approvalSettings || {};
  if (
    approvalSettings.toolApproval !== false &&
    toolNeedsApproval(name, approvalSettings, options.pageUrl) &&
    !(options.sessionApprovedTools && options.sessionApprovedTools.has(name))
  ) {
    return false;
  }
  return true;
}

export interface EarlyToolRunner {
  onToolCallReady(call: EarlyToolCall): void;
  takeResults(): Promise<
    Map<string, { index: number; res: any; ms: number; beforeUrl: string; completedAt: number }>
  >;
  dispose(): void;
}

/**
 * 流式工具调用提前执行器。依赖可注入（测试用假 execute / 假审批读取）。
 */
export function createEarlyToolRunner(input: {
  state: any;
  toolPipeline: any;
  signal?: AbortSignal;
  iter: number;
  execute?: (name: string, args: Record<string, unknown>, ctx: any) => Promise<any>;
  loadApprovalSettings?: (base: any) => Promise<any>;
  timeoutImpl?: typeof withTimeout;
}): EarlyToolRunner {
  const state = input.state;
  const execute = input.execute || executeAnyTool;
  const loadApprovalSettings = input.loadApprovalSettings || readLiveApprovalSettings;
  const timeoutImpl = input.timeoutImpl || withTimeout;
  const outerSignal = input.signal;
  const controller = new AbortController();
  const abortOuter = () => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener('abort', abortOuter, { once: true });
  }
  const approvalSettingsPromise = Promise.resolve()
    .then(() => loadApprovalSettings(state.settings))
    .catch(() => state.settings);

  let nextIndex = 0;
  let blocked = false;
  let queue: Promise<void> = Promise.resolve();
  const started = new Map<
    string,
    Promise<{
      index: number;
      res: any;
      ms: number;
      beforeUrl: string;
      completedAt: number;
    }>
  >();

  const onToolCallReady = (call: EarlyToolCall) => {
    if (!call || typeof call !== 'object') return;
    queue = queue
      .then(async () => {
        if (blocked || controller.signal.aborted) return;
        if (call.index !== nextIndex) {
          blocked = true;
          return;
        }
        nextIndex += 1;
        if (
          typeof call.id !== 'string' ||
          !call.id ||
          typeof call.name !== 'string' ||
          !call.name ||
          !call.args ||
          typeof call.args !== 'object' ||
          Array.isArray(call.args)
        ) {
          blocked = true;
          return;
        }
        const name = call.name;
        const args = call.args;
        const approvalSettings = await approvalSettingsPromise;
        const eligible = earlyToolCallEligible(name, args, {
          parallelEnabled: state.settings.parallelToolCalls !== false,
          isToolAllowed: (candidate: string) => input.toolPipeline.isToolAllowed(candidate),
          disabledTools: state.disabledTools,
          sessionApprovedTools: state.sessionApprovedTools,
          approvalSettings,
          pageUrl: state.ctx && state.ctx.pageUrl,
          shouldExecuteSerially: (candidate: string, candidateArgs: Record<string, unknown>) =>
            evaluateXhsPublicationGate(candidate, candidateArgs, state.ctx).kind !== 'none',
        });
        if (!eligible) {
          blocked = true;
          return;
        }
        const metadata = getToolMetadata(name);
        const callId = call.id;
        state.emit({
          type: 'tool-call',
          callId,
          name,
          args,
          requiresApproval: false,
          risk: metadata.risk,
          lane: 'slow',
        });
        state.emitState(RUN_STATUS.EXECUTING);
        state.trace({ phase: 'early-tool', iter: input.iter, tool: name });
        const startedAt = Date.now();
        const beforeUrl = state.ctx && state.ctx.pageUrl;
        const task = (async () => {
          try {
            const res = await timeoutImpl(
              () => execute(name, args, state.ctx),
              metadata.timeoutMs || state.budget.toolTimeoutMs,
              controller.signal,
              name
            );
            const result = {
              index: call.index,
              res,
              ms: Date.now() - startedAt,
              beforeUrl,
              completedAt: Date.now(),
            };
            state.trace({
              phase: 'early-tool-done',
              iter: input.iter,
              tool: name,
              ok: res && res.ok !== false,
              ms: result.ms,
            });
            return result;
          } catch (error: any) {
            const res = {
              result:
                error && error.name === 'AbortError'
                  ? '任务已取消。'
                  : String((error && error.message) || error),
              ok: false,
            };
            const result = {
              index: call.index,
              res,
              ms: Date.now() - startedAt,
              beforeUrl,
              completedAt: Date.now(),
            };
            state.trace({
              phase: 'early-tool-done',
              iter: input.iter,
              tool: name,
              ok: false,
              ms: result.ms,
            });
            return result;
          }
        })();
        started.set(callId, task);
        // 执行不阻塞资格队列：同批相邻的已闭合安全调用可以并行跑；顺序由
        // eligibility 队列保证（一旦遇到不可提前执行的调用即 blocked）。
        return undefined;
      })
      .catch(() => {});
  };

  return {
    onToolCallReady,
    async takeResults() {
      await queue;
      const out = new Map<
        string,
        { index: number; res: any; ms: number; beforeUrl: string; completedAt: number }
      >();
      for (const [id, task] of started) out.set(id, await task);
      return out;
    },
    dispose() {
      try {
        controller.abort();
      } catch {}
      if (outerSignal) outerSignal.removeEventListener('abort', abortOuter);
    },
  };
}