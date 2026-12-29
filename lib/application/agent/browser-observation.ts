// 共享增量页面观察 + 目标状态核对 + 业务条件等待。
//
// 默认浏览器运行时、紧凑模型路径、TraceGraph 路径复用与验证器共用同一份观察：
// 动作后的有效快照直接复用，不再由每个组件各自重拍一次。这里只放纯逻辑，
// 页面侧的实时修订号由 page-text 的快照 `watchRevision` 提供；丢失事件或跨
// 文档时由调用方重新同步（`shouldResync`）。
import { targetIdentity } from '../../shared/browse-target.ts';

export interface ObservationMeta {
  tabId?: number;
  frameId?: number;
  documentTime?: number;
  url?: string;
}

export interface ObservationEntry {
  /** tab 流键：tabId:frameId */
  streamKey: string;
  /** 文档键：tabId:frameId:documentTime:url */
  documentKey: string;
  tabId: number;
  frameId: number;
  documentTime: number;
  url: string;
  revision: number;
  full: boolean;
  merged: boolean;
  snapshot: any;
  receivedAt: number;
}

function streamKeyOf(meta: ObservationMeta): string {
  return String(Number(meta.tabId) || 0) + ':' + String(Number(meta.frameId) || 0);
}

function documentKeyOf(meta: ObservationMeta): string {
  return streamKeyOf(meta) + ':' + String(Number(meta.documentTime) || 0) + ':' + String(meta.url || '');
}

/** 同一文档的两次快照合并：本次快照的 ref 覆盖旧值，其余保留。</br>
 *  `full` 为 true（cursor=0 且没有下一页）时缺失的旧元素视为已从页面移除。 */
export function mergeObservationSnapshots(previous: any, next: any, full: boolean): any {
  if (!previous || !next) return next;
  const sameDocument =
    Number(previous.documentTime) === Number(next.documentTime) &&
    String(previous.url || '') === String(next.url || '');
  if (!sameDocument) return { ...next };
  if (next.fingerprint && previous.fingerprint && next.fingerprint === previous.fingerprint) {
    return { ...next };
  }
  const byRef = new Map<string, any>();
  for (const element of Array.isArray(next.elements) ? next.elements : []) {
    if (element && element.ref) byRef.set(String(element.ref), element);
  }
  if (!full) {
    for (const element of Array.isArray(previous.elements) ? previous.elements : []) {
      if (element && element.ref && !byRef.has(String(element.ref))) {
        byRef.set(String(element.ref), element);
      }
    }
  }
  return { ...next, elements: [...byRef.values()] };
}

export class ObservationStore {
  private readonly entries = new Map<string, ObservationEntry>();
  private lastMutationAt = 0;
  private readonly clock: () => number;

  constructor(clock: () => number = () => Date.now()) {
    this.clock = clock;
  }

  markMutation(at: number = this.clock()): void {
    if (Number.isFinite(at)) this.lastMutationAt = Math.max(this.lastMutationAt, at);
  }

  mutationAt(): number {
    return this.lastMutationAt;
  }

  /** 记录一次快照；同一文档返回递增的 revision，新文档重置为 1。 */
  ingest(meta: ObservationMeta, snapshot: any): {
    entry: ObservationEntry;
    documentChanged: boolean;
    revisionChanged: boolean;
  } {
    const streamKey = streamKeyOf(meta);
    const documentKey = documentKeyOf(meta);
    const previous = this.entries.get(streamKey);
    const sameDocument = Boolean(previous && previous.documentKey === documentKey);
    const receivedAt = this.clock();
    const full =
      Number(snapshot?.cursor || 0) === 0 &&
      (snapshot?.nextCursor === undefined || snapshot?.nextCursor === null);
    const merged = sameDocument
      ? mergeObservationSnapshots(previous!.snapshot, snapshot, full)
      : snapshot;
    const contentChanged =
      !previous ||
      previous.documentKey !== documentKey ||
      String(previous.snapshot?.fingerprint || '') !== String(snapshot?.fingerprint || '') ||
      String(previous.snapshot?.text || '') !== String(snapshot?.text || '') ||
      Number(previous.snapshot?.watchRevision ?? -1) !== Number(snapshot?.watchRevision ?? -1);
    const revision = sameDocument
      ? contentChanged
        ? previous!.revision + 1
        : previous!.revision
      : 1;
    const entry: ObservationEntry = {
      streamKey,
      documentKey,
      tabId: Number(meta.tabId) || 0,
      frameId: Number(meta.frameId) || 0,
      documentTime: Number(meta.documentTime) || Number(snapshot?.documentTime) || 0,
      url: String(meta.url ?? snapshot?.url ?? ''),
      revision,
      full,
      merged: Boolean(sameDocument && merged !== snapshot),
      snapshot: merged,
      receivedAt,
    };
    this.entries.set(streamKey, entry);
    return {
      entry,
      documentChanged: !sameDocument,
      revisionChanged: !sameDocument || revision !== previous?.revision,
    };
  }

  current(tabId: number, frameId = 0): ObservationEntry | undefined {
    return this.entries.get(String(Number(tabId) || 0) + ':' + String(Number(frameId) || 0));
  }

  /** 快照能否直接复用（不重拍）：同文档、URL 未变、无更新写入、租约未过期。 */
  checkFresh(
    entry: ObservationEntry | undefined,
    options: { leaseMs?: number; now?: number; mutationAt?: number; currentUrl?: string } = {}
  ): { usable: boolean; reason: string; ageMs: number } {
    const leaseMs = Number(options.leaseMs ?? 300);
    const now = Number(options.now ?? this.clock());
    if (!entry) return { usable: false, reason: 'no-snapshot', ageMs: 0 };
    if (!(leaseMs > 0)) return { usable: false, reason: 'disabled', ageMs: 0 };
    const ageMs = now - entry.receivedAt;
    if (ageMs < 0) return { usable: false, reason: 'future-timestamp', ageMs };
    if (ageMs > leaseMs) return { usable: false, reason: 'expired', ageMs };
    const mutationAt = Number(options.mutationAt ?? this.lastMutationAt);
    if (mutationAt > entry.receivedAt) return { usable: false, reason: 'mutated', ageMs };
    const currentUrl = String(options.currentUrl ?? '');
    if (currentUrl && entry.url && currentUrl !== entry.url) {
      return { usable: false, reason: 'url-mismatch', ageMs };
    }
    return { usable: true, reason: 'usable', ageMs };
  }

  /** 事件丢失 / 快照缺字段 / 跨文档 / 标签切换后的重同步判定。 */
  shouldResync(
    entry: ObservationEntry | undefined,
    meta: ObservationMeta,
    snapshot: any
  ): { resync: boolean; reason: string } {
    if (!entry) return { resync: true, reason: 'no-entry' };
    if (entry.documentKey !== documentKeyOf(meta)) return { resync: true, reason: 'document-changed' };
    if (entry.tabId !== (Number(meta.tabId) || 0) || entry.frameId !== (Number(meta.frameId) || 0)) {
      return { resync: true, reason: 'stream-changed' };
    }
    if (
      snapshot &&
      (Number(snapshot.documentTime) !== entry.documentTime ||
        String(snapshot.url || '') !== entry.url)
    ) {
      return { resync: true, reason: 'document-changed' };
    }
    const pageRevision = snapshot?.watchRevision;
    if (pageRevision !== undefined && pageRevision !== null && entry.snapshot?.watchRevision !== undefined) {
      if (Number(pageRevision) < Number(entry.snapshot.watchRevision)) {
        return { resync: true, reason: 'revision-regressed' };
      }
    }
    if (!Array.isArray(snapshot?.elements) || !snapshot?.documentTime) {
      return { resync: true, reason: 'missing-fields' };
    }
    return { resync: false, reason: 'fresh' };
  }
}

/** 执行前核对目标：存在、身份一致、可操作、未禁用、尺寸有效。 */
export function checkTargetState(
  snapshot: any,
  target: any,
  expectedIdentity?: string
): { ok: boolean; reason: string } {
  if (!snapshot || !Array.isArray(snapshot.elements)) return { ok: false, reason: 'no-snapshot' };
  if (!target || !target.ref) return { ok: false, reason: 'missing-target' };
  const current = snapshot.elements.find((element: any) => element && element.ref === target.ref);
  if (!current) return { ok: false, reason: 'ref-missing' };
  const identity = targetIdentity(snapshot.documentTime, snapshot.url, current);
  if (expectedIdentity) {
    const expected = expectedIdentity === identity
      ? identity
      : targetIdentity(snapshot.documentTime, snapshot.url, target);
    if (expected !== identity) return { ok: false, reason: 'identity-changed' };
  } else if (targetIdentity(snapshot.documentTime, snapshot.url, target) !== identity) {
    return { ok: false, reason: 'identity-changed' };
  }
  if (current.disabled || target.disabled) return { ok: false, reason: 'disabled' };
  const rect = current.rect;
  if (rect && (!(Number(rect.width) > 0) || !(Number(rect.height) > 0))) {
    return { ok: false, reason: 'not-visible' };
  }
  if (current.covered === true) return { ok: false, reason: 'covered' };
  return { ok: true, reason: 'ok' };
}

/** 轮询等待某个业务条件成立（上限内）；读不到新观察时返回 false，交给调用方重新同步。 */
export async function waitForBusinessCondition(
  read: () => Promise<any>,
  predicate: (snapshot: any) => boolean,
  options: {
    timeoutMs?: number;
    intervalMs?: number;
    signal?: AbortSignal;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<{ ok: boolean; reason: string; snapshot?: any }> {
  const timeoutMs = Math.max(0, Number(options.timeoutMs ?? 1200));
  const intervalMs = Math.max(1, Number(options.intervalMs ?? 80));
  const now = options.now || (() => Date.now());
  const sleep = options.sleep || ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const startedAt = now();
  let last: any;
  for (;;) {
    if (options.signal?.aborted) return { ok: false, reason: 'cancelled' };
    try {
      last = await read();
      if (predicate(last)) return { ok: true, reason: 'satisfied', snapshot: last };
    } catch (error) {
      last = undefined;
    }
    if (now() - startedAt >= timeoutMs) return { ok: false, reason: 'timeout', snapshot: last };
    await sleep(intervalMs);
  }
}

export function findInSnapshot(snapshot: any, ref: string): any {
  return (Array.isArray(snapshot?.elements) ? snapshot.elements : []).find((element: any) => element?.ref === ref);
}

export function fillApplied(snapshot: any, ref: string): boolean {
  const element = findInSnapshot(snapshot, ref);
  return Boolean(element && element.valuePresent === true);
}

export function selectApplied(snapshot: any, ref: string, label: string): boolean {
  const element = findInSnapshot(snapshot, ref);
  return Boolean(element && element.selectedLabel === label);
}

export function checkApplied(snapshot: any, ref: string, checked: boolean): boolean {
  const element = findInSnapshot(snapshot, ref);
  return Boolean(element && element.checked === checked);
}

export function documentChanged(before: any, after: any): boolean {
  if (!before || !after) return true;
  return (
    String(before.url || '') !== String(after.url || '') ||
    Number(before.documentTime || 0) !== Number(after.documentTime || 0) ||
    String(before.fingerprint || '') !== String(after.fingerprint || '') ||
    String(before.text || '') !== String(after.text || '')
  );
}

/** 结果区域是否真的更新（与输入框本身的值变化不同）。 */
export function resultRegionUpdated(before: any, after: any): boolean {
  if (!before || !after) return false;
  if (documentChanged(before, after)) return true;
  const beforeCount = Number(before.counts?.interactive || 0);
  const afterCount = Number(after.counts?.interactive || 0);
  return beforeCount !== afterCount;
}
