// TraceGraph 多步路径复用（有界）：从已验证的边构造候选路径，参数只从本次指令绑定。
//
// 安全约束：
//   - 只用 status=verified、站点匹配、证据未过期、低风险、参数已脱敏的边；
//   - 写入类参数必须是 @slot 模板，由本次指令重新绑定，绝不复用历史值；
//   - 每一步执行前重新核对前置条件与目标唯一性，执行后核对后置条件；
//   - 不跨站（open_tab 目标必须同源），有环路/长度上限；
//   - 影子模式只记录建议，不产生可执行步骤。
import {
  bindSlots,
  evaluatePhiMinus,
  evidenceFromSnapshot,
  extractExplicitSlots,
  groundEdgeAction,
  resolveEdgeTarget,
} from './trace-graph.ts';
import type { Edge, Evidence, TraceGraphV2 } from './trace-graph-types.ts';
import { isHintTargetLabel, isRiskyTargetLabel } from './action-risk.ts';
import { labels } from './fast-fill.ts';
import { operationFor } from './browser-targeting.ts';

const SAFE_PATH_TOOLS = new Set(['type_text', 'select_option', 'click_element']);
const SENSITIVE_ARG_KEY = /value|text|addr|address|date|file|account|user|password|passwd|amount|qty|quantity|title|label|query/i;
const UNRESOLVED_REFERENCE = /我常点的那款|上次的|原来的|刚才那个|the usual|previous one/i;
const SETUP_TOOLS = new Set(['type_text', 'select_option']);

export interface PathStep {
  index: number;
  edge: Edge;
  tool: string;
  purpose: string;
  bound: Record<string, unknown>;
}

export interface PathPlan {
  ok: boolean;
  reason: string;
  siteKey: string;
  steps: PathStep[];
  /** 影子模式：只给出建议，不允许执行。 */
  shadow: boolean;
  skippedExpired: number;
  skippedUnsafe: number;
}

/** 从本次自然语言指令中为边的槽位绑定值；绑定不到就返回 undefined。 */
export function bindInstructionSlots(
  edge: Edge,
  instruction: string
): { slots: Record<string, unknown>; missing: string[] } {
  const explicit = extractExplicitSlots(instruction) as Record<string, unknown>;
  const text = String(instruction || '');
  const slots: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const spec of edge.slots || []) {
    const name = spec.name;
    let value: unknown = explicit[name];
    if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
      value = naturalSlotValue(name, text);
    }
    if (
      value === undefined ||
      value === null ||
      (typeof value === 'string' &&
        (!value.trim() || UNRESOLVED_REFERENCE.test(value)))
    ) {
      missing.push(name);
      continue;
    }
    slots[name] = value;
  }
  return { slots, missing };
}

function naturalSlotValue(name: string, text: string): string | undefined {
  const slot = String(name || '');
  const clip = (value: string) => value.replace(/[。；;，,].*$/, '').trim();
  if (/query|keyword|search|搜索词/i.test(slot)) {
    const match = /搜索\s*([^，,。；;\n]+?)(?:[，,。；;]|$)/.exec(text);
    if (match?.[1]) return clip(match[1]);
  }
  if (/addr|address|地址/i.test(slot)) {
    const match = /(?:收货地址|地址)\s*(?:为|是|[:：=])?\s*([^，,。；;\n]+)/.exec(text);
    if (match?.[1]) return clip(match[1]);
  }
  if (/date|日期|时间/i.test(slot)) {
    const match = /(?:改为|设为|选择|日期\s*[为是:：=]?)\s*([^，,。；;\n]+)/.exec(text);
    if (match?.[1]) return clip(match[1]);
  }
  if (/name|名称|标题/i.test(slot)) {
    const match = /(?:名称|标题)\s*(?:为|是|[:：=])?\s*([^，,。；;\n]+)/.exec(text);
    if (match?.[1]) return clip(match[1]);
  }
  if (/product|商品|选项|option/i.test(slot)) {
    const match = /(?:选择|选|商品)\s*(?:为|是|[:：=])?\s*([^，,。；;\n]+)/.exec(text);
    if (match?.[1]) return clip(match[1]);
  }
  const quoted = /["“]([^"”]{1,80})["”]/.exec(text);
  return quoted?.[1];
}

function containsSensitiveLiteral(edge: Edge): boolean {
  const args = edge.action.argsTemplate || {};
  for (const [key, value] of Object.entries(args)) {
    if (SENSITIVE_ARG_KEY.test(key) && typeof value === 'string') {
      if (!/^@[\p{L}\p{N}_-]+$/u.test(value.trim())) return true;
      if (UNRESOLVED_REFERENCE.test(value)) return true;
    }
  }
  if (edge.action.tool === 'type_text') {
    const value = (args as Record<string, unknown>).value;
    if (typeof value !== 'string' || !/^@[\p{L}\p{N}_-]+$/u.test(value.trim())) return true;
  }
  return false;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export function isReusableEdge(
  edge: Edge,
  siteKey: string,
  now: number
): { ok: boolean; reason: string } {
  if (!edge || edge.status !== 'verified') return { ok: false, reason: 'not-verified' };
  if (!edge.provenance || edge.provenance.siteKey !== siteKey) return { ok: false, reason: 'cross-site' };
  if (!(Number(edge.provenance.verifiedAt) + Number(edge.provenance.ttlMs) > now)) {
    return { ok: false, reason: 'expired' };
  }
  if (edge.action.risk !== 'low' || edge.r !== 'low') return { ok: false, reason: 'risky' };
  if (!SAFE_PATH_TOOLS.has(edge.action.tool)) return { ok: false, reason: 'unsupported-tool' };
  if (containsSensitiveLiteral(edge)) return { ok: false, reason: 'sensitive-literal' };
  const anchorName = String(edge.s?.semanticAnchor?.name || '');
  if (anchorName && (isHintTargetLabel(anchorName) || isRiskyTargetLabel(anchorName))) {
    return { ok: false, reason: 'risky-label' };
  }
  return { ok: true, reason: 'ok' };
}

function goalScore(edge: Edge, goal: string): number {
  const goalText = String(goal || '').toLowerCase();
  if (!goalText) return 0;
  let score = 0;
  const anchor = String(edge.s?.semanticAnchor?.name || '').toLowerCase();
  if (anchor && goalText.includes(anchor)) score += 4;
  for (const purpose of edge.purpose || []) {
    const p = String(purpose || '').toLowerCase();
    if (!p) continue;
    if (goalText.includes(p)) score += 3;
    else if (p.includes(goalText.slice(0, 8)) && goalText.length >= 4) score += 1;
    for (const token of p.split(/[\s/，,、]+/)) {
      if (token.length >= 2 && goalText.includes(token)) score += 1;
    }
    // 中文无空格：用二元片段兜底，让「搜索商品」能匹配「搜索咖啡」。
    let bigrams = 0;
    for (let index = 0; index + 1 < p.length && bigrams < 3; index += 1) {
      const pair = p.slice(index, index + 2);
      if (pair.length === 2 && goalText.includes(pair)) {
        score += 1;
        bigrams += 1;
      }
    }
  }
  return score;
}

/**
 * 规划一条有界复用路径。只在当前观察状态匹配时返回步骤；
 * 参数绑定失败、前置条件不满足、目标不唯一、跨站或有环的边都被跳过。
 */
export function findVerifiedPath(
  graph: TraceGraphV2 | null | undefined,
  input: {
    evidence: Evidence;
    instruction: string;
    maxHops?: number;
    now?: number;
    shadow?: boolean;
  }
): PathPlan {
  const now = Number(input.now ?? Date.now());
  const evidence = input.evidence;
  const shadow = input.shadow === true;
  if (!graph || !graph.siteKey) {
    return { ok: false, reason: 'no-graph', siteKey: '', steps: [], shadow, skippedExpired: 0, skippedUnsafe: 0 };
  }
  const siteKey = graph.siteKey;
  const edges = Array.isArray(graph.l1?.edges) ? graph.l1.edges : [];
  const maxHops = Math.max(1, Math.min(6, Number(input.maxHops ?? 4)));
  let skippedExpired = 0;
  let skippedUnsafe = 0;
  const usable: Array<{ edge: Edge; score: number; bound: Record<string, unknown> }> = [];
  for (const edge of edges) {
    const reusable = isReusableEdge(edge, siteKey, now);
    if (!reusable.ok) {
      if (reusable.reason === 'expired') skippedExpired += 1;
      else skippedUnsafe += 1;
      continue;
    }
    const binding = bindInstructionSlots(edge, input.instruction);
    if (binding.missing.length) {
      skippedUnsafe += 1;
      continue;
    }
    const bound = bindSlots(edge, { slots: binding.slots });
    if (!bound.ok) {
      skippedUnsafe += 1;
      continue;
    }
    const score = goalScore(edge, input.instruction);
    if (score <= 0) {
      skippedUnsafe += 1;
      continue;
    }
    // 站点不一致的 open_tab 目标直接跳过。
    if (edge.action.tool === 'open_tab') {
      const targetUrl = String((bound.args as Record<string, unknown>)?.url || '');
      if (!sameOrigin(evidence.url, targetUrl)) {
        skippedUnsafe += 1;
        continue;
      }
    }
    usable.push({ edge, score, bound: bound.bound });
  }
  if (!usable.length) {
    return { ok: false, reason: 'no-reusable-edge', siteKey, steps: [], shadow, skippedExpired, skippedUnsafe };
  }

  const steps: PathStep[] = [];
  const usedEdges = new Set<string>();
  // 有界贪心：每一步都从当前状态重新挑边。设置类动作优先于提交类动作，
  // 避免把「先填后点」排反；同分时按目标匹配度与 newer 优先。
  let currentEvidence = evidence;
  for (let hop = 0; hop < maxHops; hop += 1) {
    const candidates = usable
      .filter((item) => !usedEdges.has(item.edge.id))
      .filter((item) => {
        const stateName = String(currentEvidence.atomSignature || '').split('#')[0];
        if (item.edge.from && stateName && item.edge.from !== stateName) return false;
        const phi = evaluatePhiMinus(item.edge.phiMinus, currentEvidence, item.bound);
        return phi.ok;
      })
      .filter((item) => {
        const grounding = resolveEdgeTarget(item.edge, currentEvidence);
        return grounding.ok && grounding.candidates === 1;
      });
    if (!candidates.length) break;
    candidates.sort((a, b) => {
      const setupA = SETUP_TOOLS.has(a.edge.action.tool) ? 1 : 0;
      const setupB = SETUP_TOOLS.has(b.edge.action.tool) ? 1 : 0;
      if (setupA !== setupB) return setupB - setupA;
      if (a.score !== b.score) return b.score - a.score;
      const fullA = a.edge.fromSignatures?.includes(currentEvidence.atomSignature || '') ? 1 : 0;
      const fullB = b.edge.fromSignatures?.includes(currentEvidence.atomSignature || '') ? 1 : 0;
      return fullB - fullA;
    });
    const next = candidates[0];
    const grounding = groundEdgeAction(next.edge, currentEvidence, next.bound);
    if (!grounding.ok) continue;
    usedEdges.add(next.edge.id);
    steps.push({
      index: steps.length,
      edge: next.edge,
      tool: next.edge.action.tool,
      purpose: next.edge.purpose?.[0] || next.edge.s?.semanticAnchor?.name || '',
      bound: next.bound,
    });
    // 静态推演：难以为未知的后续状态渲染证据，用本轮已绑定槽位填充的值/勾选状态
    // 近似「执行后」的控件状态，便于让依赖该值的下一步仍能进入候选。
    currentEvidence = applyOptimisticEffect(currentEvidence, next.edge, next.bound);
    // 状态迁移到不同状态名后，后续边必须来自新状态。
    const to = String(next.edge.to || '');
    if (to && to !== next.edge.from && currentEvidence.atomSignature) {
      currentEvidence = {
        ...currentEvidence,
        atomSignature: to + '#' + currentEvidence.atomSignature.split('#').slice(1).join('#'),
      };
    }
  }
  if (!steps.length) {
    return { ok: false, reason: 'no-path', siteKey, steps, shadow, skippedExpired, skippedUnsafe };
  }
  return { ok: true, reason: shadow ? 'shadow-suggestion' : 'path-ready', siteKey, steps, shadow, skippedExpired, skippedUnsafe };
}

function applyOptimisticEffect(evidence: Evidence, edge: Edge, bound: Record<string, unknown>): Evidence {
  const next: Evidence = {
    ...evidence,
    controls: Array.isArray(evidence.controls) ? evidence.controls.map((control) => ({ ...control })) : [],
  };
  if (edge.action.tool === 'type_text') {
    const target = resolveEdgeTarget(edge, evidence);
    const name = target.target?.name || target.target?.role || '';
    const control = next.controls.find((item) => item.name === name);
    if (control) control.valuePresent = true;
  }
  if (edge.action.tool === 'select_option') {
    const target = resolveEdgeTarget(edge, evidence);
    const name = target.target?.name || target.target?.role || '';
    const control = next.controls.find((item) => item.name === name);
    if (control) control.valuePresent = true;
  }
  void bound;
  return next;
}

/** 当前证据下，路径第一步是否仍可执行（每一步执行前都调用）。 */
export function checkPathStep(
  step: PathStep,
  snapshot: any
): { ok: boolean; reason: string; args?: Record<string, unknown> } {
  const evidence =
    snapshot && snapshot.atomSignature && !Array.isArray(snapshot.elements)
      ? snapshot
      : evidenceFromSnapshot(snapshot);
  const phi = evaluatePhiMinus(step.edge.phiMinus, evidence, step.bound);
  if (!phi.ok) return { ok: false, reason: 'precondition-failed:' + phi.failed.join(';') };
  const grounding = groundEdgeAction(step.edge, evidence, step.bound);
  if (!grounding.ok) return { ok: false, reason: 'grounding-failed:' + (grounding.reason || 'unknown') };
  const args = grounding.args ? { ...grounding.args } : {};
  // 把目标 ref 对齐到当前观察里同一个语义目标（若重定位返回了 ref）。
  if (grounding.target?.ref) args.ref = grounding.target.ref;
  return { ok: true, reason: 'ok', args };
}

export function opForPathTool(tool: string): 'fill' | 'select' | 'click' | undefined {
  if (tool === 'type_text') return 'fill';
  if (tool === 'select_option') return 'select';
  if (tool === 'click_element') return 'click';
  return undefined;
}

/** 网站改版后局部修复：按锚点名称在当前快照里重新定位唯一同义目标。 */
export function repairPathTarget(snapshot: any, edge: Edge): any | undefined {
  const op = opForPathTool(edge.action.tool);
  const anchorName = String(edge.s?.semanticAnchor?.name || '').trim();
  if (!op || !anchorName) return;
  const items = (Array.isArray(snapshot?.elements) ? snapshot.elements : []).filter(
    (element: any) => operationFor(element) === op
  );
  const exact = items.filter((element: any) => labels(element).includes(anchorName));
  if (exact.length === 1) return exact[0];
  const partial = items.filter((element: any) => labels(element).some((label) => label.includes(anchorName)));
  if (partial.length === 1) return partial[0];
  return;
}
