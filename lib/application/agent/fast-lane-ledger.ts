// 快路（JEV）一轮内部的观察/动作消息 → 慢思考的一条紧凑台账。
//
// 现状：JEV 的 observePage / 动作都经 ToolCallPipeline 执行，管线会往共享
// `messages` 写合成的 assistant(tool_calls) + tool 结果。它们让快路能复用
// 同一条执行/记录管线，但慢模型下一次 prefill 并不需要逐条重放这些机械步骤：
// 连跑几个快动作后，handoff 时会把一大串快照/点击结果全部送进慢模型上下文。
//
// 这里只做一件事：在把这一批快路消息交给慢模型之前，把它们压成一条紧凑的
// 执行台账（当前观察摘要 + 这一批做了什么），完整内容仍留在 trace / 工具事件里。
// 台账用 user 角色追加在末尾——system 会被 provider 归一化到头部，改动它会
// 让整段前缀缓存失效（见 provider-history.normalizeProviderMessages）。
//
// 安全不变式：
//   - assistant 的 tool_calls 与其 tool 结果必须成对存在；出现残缺/孤儿时
//     不做任何压缩（宁可保持原样，也不制造非法会话）。
//   - 只移除本批快路新增的 tool 交换；system 让位说明、反思 user 消息原样保留。

export interface FastLaneObservation {
  url?: string;
  fingerprint?: string;
  elementCount?: number;
}

const OBSERVATION_TOOLS = new Set(['get_page_snapshot']);
const MAX_LEDGER_ACTIONS = 10;

function oneLine(value: unknown, maxChars: number): string {
  const text = String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= maxChars) return text;
  return text.slice(0, Math.max(0, maxChars - 1)) + '…';
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch (e) {
    return {};
  }
}

/** 台账里只留定位用的参数，不带 text/value 等字段内容（体积与敏感输入都不入账）。 */
function summarizeToolArgs(args: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of ['selector', 'ref', 'url', 'option']) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) {
      parts.push(key + '=' + JSON.stringify(oneLine(value, 90)));
    }
  }
  return parts.join(' ');
}

function observationLine(observation: FastLaneObservation): string {
  if (!observation) return '';
  const bits: string[] = [];
  if (observation.url) bits.push(String(observation.url));
  if (observation.fingerprint) bits.push('fp ' + String(observation.fingerprint).slice(0, 8));
  if (Number.isFinite(Number(observation.elementCount))) {
    bits.push('可交互 ' + Math.max(0, Number(observation.elementCount)));
  }
  return bits.length ? '观察：' + bits.join(' · ') : '';
}

interface ToolExchangeStats {
  assistantIndexes: number[];
  toolIndexes: number[];
  lines: string[];
  actionCount: number;
}

function collectToolExchanges(slice: any[]): ToolExchangeStats | null {
  const assistantIndexes: number[] = [];
  const toolByCallId = new Map<string, { index: number; content: unknown }>();
  const toolIndexes: number[] = [];
  for (let i = 0; i < slice.length; i++) {
    const message = slice[i];
    if (!message || typeof message !== 'object') continue;
    if (message.role === 'tool' && typeof message.tool_call_id === 'string') {
      toolByCallId.set(message.tool_call_id, { index: i, content: message.content });
      toolIndexes.push(i);
    }
  }
  // 没有任何 tool 交换（例如只有系统提示）→ 不需要压缩。
  if (!toolIndexes.length) return { assistantIndexes, toolIndexes, lines: [], actionCount: 0 };

  const lines: string[] = [];
  let actionCount = 0;
  const claimed = new Set<string>();
  for (const [i, message] of slice.entries()) {
    if (!message || message.role !== 'assistant' || !Array.isArray(message.tool_calls) || !message.tool_calls.length) {
      continue;
    }
    assistantIndexes.push(i);
    for (const call of message.tool_calls) {
      const id = call && call.id;
      if (typeof id !== 'string' || !id) return null; // 缺少 id：不压缩
      const result = toolByCallId.get(id);
      if (!result) return null; // tool_calls 没有配对结果：不压缩
      claimed.add(id);
      const name = String((call.function && call.function.name) || call.name || '').trim() || 'tool';
      if (OBSERVATION_TOOLS.has(name)) continue;
      const args = summarizeToolArgs(parseArgs(call.function && call.function.arguments));
      const summary = oneLine(result.content, 140) || 'ok';
      actionCount++;
      if (lines.length < MAX_LEDGER_ACTIONS) {
        lines.push('- ' + name + (args ? ' (' + args + ')' : '') + ' → ' + summary);
      }
    }
  }
  // 本批 tool 结果里存在不属于任何 assistant tool_calls 的孤儿：不压缩。
  for (const id of toolByCallId.keys()) {
    if (!claimed.has(id)) return null;
  }
  if (lines.length === MAX_LEDGER_ACTIONS && actionCount > MAX_LEDGER_ACTIONS) {
    lines.push('- … 另有 ' + (actionCount - MAX_LEDGER_ACTIONS) + ' 条动作（完整记录见 trace）');
  }
  return { assistantIndexes, toolIndexes, lines, actionCount };
}

/**
 * 把 `messages[fromIndex..]` 里的快路 tool 交换压缩为一条 user 台账消息。
 * @returns changed=false 时 messages 完全未动。
 */
export function compactFastLaneMessages(
  messages: any[],
  fromIndex: number,
  observation: FastLaneObservation = {}
): { changed: boolean; removed: number; actionCount: number; ledger: string } {
  const list = Array.isArray(messages) ? messages : [];
  const start = Math.max(0, Math.min(Math.floor(Number(fromIndex) || 0), list.length));
  const slice = list.slice(start);
  const exchanges = collectToolExchanges(slice);
  if (!exchanges || (!exchanges.toolIndexes.length && !exchanges.assistantIndexes.length)) {
    return { changed: false, removed: 0, actionCount: 0, ledger: '' };
  }
  const remove = new Set<number>([
    ...exchanges.assistantIndexes,
    ...exchanges.toolIndexes,
  ]);
  const kept = slice.filter((_, index) => !remove.has(index));
  const obs = observationLine(observation);
  const header = '【快路执行台账 · 内部记录，供下一步规划参考】';
  const note =
    '（快路（JEV）本批的机械观察/动作已压缩为台账；完整工具输出在 trace 中，需要细节请重新观察页面。）';
  const body = [
    header,
    obs,
    ...(exchanges.lines.length ? exchanges.lines : []),
    ...(exchanges.actionCount === 0 ? ['- 本批仅做了页面观察，未执行动作。'] : []),
    note,
  ]
    .filter(Boolean)
    .join('\n');
  list.splice(start, slice.length, ...kept, { role: 'user', content: body });
  return {
    changed: true,
    removed: remove.size,
    actionCount: exchanges.actionCount,
    ledger: body,
  };
}