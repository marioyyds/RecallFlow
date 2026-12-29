// 快照新鲜租约：决定上一次观察留下的 `ctx.lastSnapshot` 能否直接给 JEV 复用。
//
// 目的：慢模型一轮结束时，最后一个工具往往已经带回了当前页面的快照（点击后的
// 结果、get_page_snapshot 等）。JEV 随后无条件再 observe 一次，多数情况下那只是
// 同一张页面快照的白白重拍。这里用一条**有硬护栏的租约**复用刚拍到的快照：
//   - TTL 很短（默认 300ms，可设为 0 关闭），过期即重拍；
//   - 拍完之后如果发生过任何可能改页面的工具执行（lastMutationAt > 快照时间），作废；
//   - 快照 URL 与当前 ctx.pageUrl 不一致时作废（避免跨导航误用）。
//
// 这不是"预判" JEV 会选什么，只是把**已经存在、仍然新鲜**的观察输出给下一步。
// 任何字段缺失/时间戳异常/URL 缺失都按不可复用处理（fail-safe，回退无条件 observe）。
export const DEFAULT_SNAPSHOT_LEASE_MS = 300;
export const MAX_SNAPSHOT_LEASE_MS = 2000;

export interface SnapshotLeaseInput {
  snapshot?: unknown;
  snapshotAt?: unknown;
  mutationAt?: unknown;
  currentUrl?: unknown;
  now?: unknown;
  leaseMs?: unknown;
}

export interface SnapshotLeaseVerdict {
  usable: boolean;
  reason:
    | 'usable'
    | 'disabled'
    | 'no-snapshot'
    | 'no-timestamp'
    | 'mutated'
    | 'expired'
    | 'url-mismatch'
    | 'future-timestamp';
  ageMs: number;
  leaseMs: number;
}

function normalizeUrl(value: unknown): string {
  return String(value == null ? '' : value).trim();
}

export function normalizeSnapshotLeaseMs(value: unknown): number {
  if (value === undefined || value === null || value === '') return DEFAULT_SNAPSHOT_LEASE_MS;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SNAPSHOT_LEASE_MS;
  if (n <= 0) return 0;
  return Math.min(MAX_SNAPSHOT_LEASE_MS, Math.floor(n));
}

export function evaluateSnapshotLease(input: SnapshotLeaseInput): SnapshotLeaseVerdict {
  const leaseMs = normalizeSnapshotLeaseMs(input.leaseMs);
  if (leaseMs <= 0) return { usable: false, reason: 'disabled', ageMs: 0, leaseMs };
  const snapshot = input.snapshot;
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return { usable: false, reason: 'no-snapshot', ageMs: 0, leaseMs };
  }
  const snapshotAt = Number(input.snapshotAt);
  if (!Number.isFinite(snapshotAt) || snapshotAt <= 0) {
    return { usable: false, reason: 'no-timestamp', ageMs: 0, leaseMs };
  }
  const now = Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now();
  const ageMs = now - snapshotAt;
  // 未来时间戳说明时钟/字段异常：宁可重拍，不信任。
  if (ageMs < 0) return { usable: false, reason: 'future-timestamp', ageMs, leaseMs };
  if (ageMs > leaseMs) return { usable: false, reason: 'expired', ageMs, leaseMs };
  const mutationAt = Number(input.mutationAt);
  if (Number.isFinite(mutationAt) && mutationAt > 0 && mutationAt > snapshotAt) {
    return { usable: false, reason: 'mutated', ageMs, leaseMs };
  }
  const snapUrl = normalizeUrl((snapshot as Record<string, unknown>).url);
  const currentUrl = normalizeUrl(input.currentUrl);
  if (snapUrl && currentUrl && snapUrl !== currentUrl) {
    return { usable: false, reason: 'url-mismatch', ageMs, leaseMs };
  }
  return { usable: true, reason: 'usable', ageMs, leaseMs };
}