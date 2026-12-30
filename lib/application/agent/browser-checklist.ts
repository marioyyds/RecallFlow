import { streamAgentStep } from './stream-step.ts';
import { estimateMessagesTokens } from './context.ts';
import { tokenBudgetExceeded } from './budget.ts';
import type { AgentRunState } from './agent-run-state.ts';

// An advisory checklist, never tool calls. Only indices into the original goal cross the boundary.
export function startChecklist(state: AgentRunState, goal: string, page: any, signal: AbortSignal) {
  const clauses = goal.split(/[，,。；;\n]/).map(s => s.trim()).filter(Boolean);
  if (signal.aborted || clauses.length < 3 || clauses.length > 12 || goal.length > 800 ||
      !page.documentTime || !state.settings.model || !state.settings.baseUrl) return;
  const messages = [
    { role: 'system', content: '你是只读规划器。分析目标子句依赖，按核验顺序列出筛选、排序、数量和输出要求的子句下标。只返回从0开始的整数JSON数组，不执行操作。' },
    { role: 'user', content: JSON.stringify(clauses) },
  ];
  const reserve = estimateMessagesTokens(messages) + 128;
  if (tokenBudgetExceeded(state.totalTokens + reserve + 2048, state.budget)) return;
  const version = (p: any) => JSON.stringify([state.instruction, state.ctx.tabId, p.documentTime, p.url]);
  const key = version(page);
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  signal.addEventListener('abort', abort, { once: true });
  let checklist: string[] | undefined;
  let closed = false;
  state.totalTokens += reserve;
  state.trace({ phase: 'planner', status: 'started', reserve });
  void streamAgentStep(null, { ...state.settings, model: state.settings.browserPlannerModel?.trim() || state.settings.model },
    messages, ctrl.signal, [], () => {}, undefined, undefined, 'checklist')
    .then(response => {
      if (closed || ctrl.signal.aborted) return;
      const used = Number(response?.usage?.total_tokens);
      if (used > 0) state.totalTokens += used - reserve;
      state.emit({ type: 'usage', totalTokens: state.totalTokens });
      const indices = JSON.parse(String(response?.assistantMessage?.content));
      if (!Array.isArray(indices) || !indices.length || indices.length > clauses.length ||
          !indices.every(i => Number.isInteger(i) && i >= 0 && i < clauses.length) ||
          new Set(indices).size !== indices.length) throw Error('invalid checklist');
      checklist = indices.map(i => clauses[i]);
      state.trace({ phase: 'planner', status: 'ready' });
    }).catch(() => {
      if (!closed && !ctrl.signal.aborted) state.trace({ phase: 'planner', status: 'unavailable' });
    }).finally(() => signal.removeEventListener('abort', abort));
  return {
    read(current: any) {
      if (closed || signal.aborted) return;
      // No DOM hints: same-document mutations cannot invalidate user constraints.
      if (key !== version(current)) {
        this.close();
        state.trace({ phase: 'planner', status: 'stale' });
        return;
      }
      if (checklist) state.trace({ phase: 'planner', status: 'used' });
      return checklist;
    },
    close() {
      closed = true;
      signal.removeEventListener('abort', abort);
      abort();
    },
  };
}
