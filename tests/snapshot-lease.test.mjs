// P4：快照新鲜租约的护栏与 JEV 复用接线。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_SNAPSHOT_LEASE_MS,
  evaluateSnapshotLease,
  normalizeSnapshotLeaseMs,
} from '../lib/application/agent/snapshot-lease.ts';
import { JevFastController } from '../lib/application/agent/jev-controller.ts';
import { restoreJevLoopState } from '../lib/application/agent/jev-loop-state.ts';

function snapshot(fingerprint = 'fp-1') {
  return {
    version: 2,
    url: 'https://example.com/orders',
    title: 'Orders',
    text: '订单列表',
    fingerprint,
    elements: [
      { ref: 'rf-1', role: 'button', label: 'Export', selector: '#export', inViewport: true },
    ],
  };
}

function makeState() {
  const state = {
    settings: {
      apiKey: 'chat',
      model: 'chat',
      baseUrl: 'https://example.test',
      jev: {
        enabled: true,
        shadowMode: false,
        baseUrl: 'https://jev.test',
        apiKey: 'jev',
        model: 'jev-latest',
        requestTimeoutMs: 1000,
        maxRetries: 0,
        maxAttemptsPerRun: 20,
        maxConsecutiveActions: 1,
        maxRepeatedActionsWithoutProgress: 3,
        snapshotLeaseMs: 300,
      },
      traceGraph: { enabled: false, mode: 'record', shadowMode: true, ttlMs: 1_800_000 },
    },
    intent: 'browser_task',
    instruction: '导出订单',
    selectedText: '',
    detected: { sourceText: '导出订单' },
    ctx: {
      pageUrl: 'https://example.com/orders',
      pageTitle: 'Orders',
      page: '订单列表',
      lastSnapshot: snapshot(),
      lastSnapshotAt: Date.now() - 10,
      lastMutationAt: 0,
      lastEvidence: '',
      lastReadFullText: '',
      plan: [],
      planVersion: 1,
      traceGraphSlots: {},
    },
    ranToolNames: [],
    failedToolNames: [],
    toolCallCount: 0,
    jevLoop: restoreJevLoopState(null),
    messages: [],
    totalTokens: 0,
    traces: [],
    trace(entry) {
      this.traces.push(entry);
    },
    emit() {},
  };
  return state;
}

function blockedResponse() {
  return {
    model: 'jev',
    answers: { operation: { type: 'choice', choice: 'BLOCKED', confidence: 0.9 } },
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

async function runController(state) {
  let observeCalls = 0;
  let jevCalls = 0;
  const controller = new JevFastController(
    state,
    {
      async process(step) {
        for (const call of step.toolCalls) {
          if (call.name === 'get_page_snapshot') observeCalls += 1;
        }
        return { kind: 'continue', toolMs: 1 };
      },
    },
    new AbortController().signal,
    async () => {
      jevCalls += 1;
      return blockedResponse();
    },
    async () => {},
    async () => null
  );
  const outcome = await controller.runAvailable(0, async () => {});
  return { outcome, observeCalls, jevCalls };
}

test('快照租约：新鲜 + URL 一致 + 无新写动作才可用；过期/写后/跨页/异常时间戳一律作废', () => {
  const now = 1_000_000;
  const snap = snapshot();
  const base = {
    snapshot: snap,
    snapshotAt: now - 100,
    mutationAt: now - 500,
    currentUrl: 'https://example.com/orders',
    now,
    leaseMs: 300,
  };
  assert.deepEqual(evaluateSnapshotLease(base), {
    usable: true,
    reason: 'usable',
    ageMs: 100,
    leaseMs: 300,
  });

  assert.equal(evaluateSnapshotLease({ ...base, now: now + 500 }).reason, 'expired');
  assert.equal(evaluateSnapshotLease({ ...base, mutationAt: now - 10 }).reason, 'mutated');
  assert.equal(evaluateSnapshotLease({ ...base, currentUrl: 'https://example.com/other' }).reason, 'url-mismatch');
  assert.equal(evaluateSnapshotLease({ ...base, snapshotAt: undefined }).reason, 'no-timestamp');
  assert.equal(evaluateSnapshotLease({ ...base, snapshot: null }).reason, 'no-snapshot');
  assert.equal(evaluateSnapshotLease({ ...base, snapshotAt: now + 10 }).reason, 'future-timestamp');
  assert.equal(evaluateSnapshotLease({ ...base, leaseMs: 0 }).reason, 'disabled');

  // 0 表示关闭；非法值回默认；超上限收敛到 2000ms（仍是一条有界的硬护栏）
  assert.equal(normalizeSnapshotLeaseMs(0), 0);
  assert.equal(normalizeSnapshotLeaseMs(undefined), DEFAULT_SNAPSHOT_LEASE_MS);
  assert.equal(normalizeSnapshotLeaseMs('oops'), DEFAULT_SNAPSHOT_LEASE_MS);
  assert.equal(normalizeSnapshotLeaseMs(99999), 2000);
  assert.equal(normalizeSnapshotLeaseMs(500), 500);
});

test('JEV runAvailable：新鲜租约命中时不重拍快照（省一次 observe + 消息对）', async () => {
  const state = makeState();
  state.ctx.lastSnapshotAt = Date.now() - 10;
  const { outcome, observeCalls, jevCalls } = await runController(state);
  assert.equal(outcome.kind, 'skipped');
  assert.equal(observeCalls, 0, '租约可用时不应再调 get_page_snapshot');
  assert.equal(jevCalls, 1, '仍然要正常向 JEV 要决策');
  assert.ok(state.traces.some((entry) => entry.phase === 'jev-snapshot-reuse'));
});

test('JEV runAvailable：租约过期/工具改页后必须重新 observe，不得复用旧快照', async () => {
  const stale = makeState();
  stale.ctx.lastSnapshotAt = Date.now() - 5000;
  const staleRun = await runController(stale);
  assert.equal(staleRun.observeCalls, 1, '过期快照必须重拍');
  assert.equal(stale.traces.some((entry) => entry.phase === 'jev-snapshot-reuse'), false);

  const mutated = makeState();
  mutated.ctx.lastSnapshotAt = Date.now() - 10;
  mutated.ctx.lastMutationAt = Date.now() - 5;
  const mutatedRun = await runController(mutated);
  assert.equal(mutatedRun.observeCalls, 1, '快照之后有写动作时必须重拍');
});

test('JEV runAvailable：租约关闭（0）时恢复每次 observe', async () => {
  const state = makeState();
  state.settings.jev.snapshotLeaseMs = 0;
  state.ctx.lastSnapshotAt = Date.now() - 1;
  const { observeCalls } = await runController(state);
  assert.equal(observeCalls, 1);
});