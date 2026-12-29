// 协调器：快慢思考的唯一调度者。
//
// 之前的调度散落在两处：agent-loop 每轮无条件调用 `jevFast.runAvailable`，
// 慢模型又可以通过 nextAction 请求委托。两边都不知道对方什么时候会动，于是
// 出现“每批工具后都快试一次、快路观察完慢模型又重拍”的重复（RF-AJJTSW）。
//
// 这个模块把“这一轮该谁动”收成一个纯函数，agent-loop 只问它。
// 快路内部仍有自己的闸门（attemptGateReason），协调器不重复实现页面逻辑，
// 只额外负责“计划明确只读”这类跨泳道判断。

import { activePlanStep } from './plan-contract.ts';
import { effectivePlanVerify, isSafeFastOperationSet } from './action-verify.ts';
import type { PlanStep } from './types.ts';

export interface AutoFastDecision {
  ok: boolean;
  reason: string;
}

export interface AutoFastInput {
  plan?: PlanStep[];
  eligibility: () => { ok: boolean; reason: string };
}

export type BrowserRoute =
  | 'local'
  | 'trace-path'
  | 'trace-shadow'
  | 'compact-model'
  | 'slow-plan'
  | 'stop';

export interface BrowserStepInput {
  explicitZeroModel?: boolean;
  localPending?: boolean;
  pathReady?: boolean;
  pathShadow?: boolean;
  needsModel?: boolean;
  complex?: boolean;
  modelAllowed?: boolean;
  budgetExhausted?: boolean;
  cancelled?: boolean;
  stalled?: number;
}

export interface BrowserStepDecision {
  route: BrowserRoute;
  reason: string;
}

/**
 * 默认浏览运行时每一步的唯一调度判定（纯函数，便于 trace 解释与穷举测试）。
 *
 * 显式零模型模式永不静默升级到付费模型；本地规则能确定的先本地执行；
 * 有已验证路径就复用；需要语义理解才起紧凑模型；连续无进展或复杂任务
 * 才交回慢模型/规划路径。
 */
export function decideBrowserStep(input: BrowserStepInput): BrowserStepDecision {
  if (input.cancelled) return { route: 'stop', reason: 'cancelled' };
  if (input.budgetExhausted) return { route: 'stop', reason: 'budget-exhausted' };
  const stalled = Number(input.stalled) || 0;
  if (input.complex) {
    return input.explicitZeroModel
      ? { route: 'stop', reason: 'zero-model-complex-unsupported' }
      : { route: 'slow-plan', reason: 'complex-task' };
  }
  if (input.localPending) return { route: 'local', reason: 'local-rule' };
  if (input.pathReady) {
    return input.pathShadow
      ? { route: 'trace-shadow', reason: 'shadow-suggestion-only' }
      : { route: 'trace-path', reason: 'verified-path-match' };
  }
  if (input.needsModel) {
    if (input.explicitZeroModel) return { route: 'stop', reason: 'zero-model-blocked' };
    if (input.modelAllowed === false) return { route: 'stop', reason: 'model-unavailable' };
    if (stalled >= 2) return { route: 'slow-plan', reason: 'no-progress' };
    return { route: 'compact-model', reason: 'semantic-understanding-needed' };
  }
  if (stalled >= 2) return { route: 'slow-plan', reason: 'no-progress' };
  return { route: 'stop', reason: 'goal-satisfied' };
}

/**
 * 慢思考回合里是否还允许旧的 JEV 快路（自动边/操作回退）。
 *
 * 默认浏览器运行时（v2）接管后，整次运行只能有一个调度者：慢模型交回后
 * 不再并发/交替启动旧 JEV 自动快路（否则用户会看到「快执行受阻→慢思考」
 * 的额外 JEV 调用与快照）。慢模型显式委托的 nextAction 与回滚/显式命令/
 * 非浏览器任务仍保留旧快路。
 */
export function shouldRunLegacyJevLane(input: {
  runtimeV2?: boolean;
  explicitBrowser?: boolean;
  hasRuntimeSession?: boolean;
  hasDelegatedAction?: boolean;
}): boolean {
  if (input.hasDelegatedAction) return true;
  const runtimeOwns =
    input.runtimeV2 !== false &&
    input.explicitBrowser !== true &&
    input.hasRuntimeSession === true;
  return !runtimeOwns;
}

export function decideAutoFast(input: AutoFastInput): AutoFastDecision {
  const step = activePlanStep(input.plan);
  // 计划步骤显式写 []：本步只读，快路不得再自行找动作。
  if (step && Array.isArray(step.allowedOperations) && step.allowedOperations.length === 0) {
    return { ok: false, reason: 'plan-slow-only' };
  }
  // 动作契约：点击类没有 verify 时用保守默认（指纹必须变化）；只读/滚动/等待
// 可逆操作不强制契约。慢模型显式委托（nextAction）例外——那是它自己选好的动作。
  if (
    step &&
    !step.nextAction &&
    !effectivePlanVerify(step) &&
    !isSafeFastOperationSet(step.allowedOperations)
  ) {
    return { ok: false, reason: 'plan-no-verify' };
  }
  return input.eligibility();
}