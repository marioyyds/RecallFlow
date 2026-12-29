// 兼容层：显式 /browse 的定位入口仍然导出这些符号，实现统一在
// browser-targeting.ts（默认运行时、慢模型委托与 /browse 共用同一条链）。
import {
  browseTools,
  exactTargets,
  makeTargetResolver,
  operationFor,
  targetDescriptor,
  type Operation,
} from './browser-targeting.ts';
import {
  candidateEdges,
  evaluatePhiMinus,
  evidenceFromSnapshot,
  matchCandidate,
  resolveEdgeTarget,
} from './trace-graph.ts';
import { loadTraceGraph } from './tracegraph-store.ts';

export { browseTools, operationFor, exactTargets, targetDescriptor };
export type { Operation };

// A historical edge may supply a locator only. Never inherit old arguments or authorization.
export function historicalRef(graph: any, snapshot: any, op: Operation, key: string) {
  if (!graph) return;
  const evidence = evidenceFromSnapshot(snapshot);
  const refs = new Set<string>();
  for (const edge of candidateEdges(graph, {
    siteKey: graph.siteKey,
    atomSignature: evidence.atomSignature,
    blockedEdgeIds: new Set(),
    executedEdges: new Set(),
  })) {
    const proof = edge.provenance;
    if (
      !proof ||
      proof.siteKey !== graph.siteKey ||
      !(proof.verifiedAt + proof.ttlMs > Date.now()) ||
      !evaluatePhiMinus(edge.phiMinus, evidence).ok
    ) {
      continue;
    }
    if (
      edge.action.tool !== browseTools[op] ||
      edge.action.risk !== 'low' ||
      edge.r !== 'low' ||
      matchCandidate(edge, evidence).level === 'name' ||
      !edge.purpose?.includes(key)
    ) {
      continue;
    }
    const resolved = resolveEdgeTarget(edge, evidence);
    if (resolved.ok && resolved.candidates === 1 && resolved.target?.ref) refs.add(resolved.target.ref);
  }
  if (refs.size === 1) return [...refs][0];
}

export function makeGrounder(state: any, signal: AbortSignal, allowJev: boolean) {
  const resolver = makeTargetResolver(state, { allowJev, signal });
  return async (snapshot: any, op: Operation, key: string) => {
    const policy = state.settings?.traceGraph;
    let graph: any = null;
    if (policy?.enabled === true && policy.mode === 'live' && policy.shadowMode === false) {
      graph = await loadTraceGraph(snapshot.url).catch(() => null);
    }
    const result = await resolver.resolveDetailed(snapshot, op, key, graph);
    return result.target;
  };
}
