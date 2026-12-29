// P3：runParallelBatch 必须跳过已在流式阶段提前执行的调用，避免双执行。
import test from 'node:test';
import assert from 'node:assert/strict';

let queryCalls = 0;
globalThis.chrome = {
  tabs: {
    async query() {
      queryCalls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return [{ id: 1, title: 'A', url: 'https://a.example/', active: true }];
    },
  },
  runtime: { lastError: null },
  storage: {
    local: {
      async get() {
        return {};
      },
      async set() {},
      async remove() {},
    },
  },
};

const { runParallelBatch } = await import('../lib/application/agent/agent.ts');

function opts(overrides = {}) {
  return Object.assign(
    {
      enabled: true,
      iter: 0,
      callIds: ['c0', 'c1', 'c2'],
      disabledTools: new Set(),
      settings: { apiKey: 'test' },
      ctx: { pageUrl: 'https://a.example/', tabId: 1 },
      sessionApprovedTools: new Set(),
      budget: { toolTimeoutMs: 5000 },
      emit: () => {},
      emitState: () => {},
      trace: () => {},
    },
    overrides
  );
}

test('runParallelBatch：isPrecomputed 标记的下标不再执行，其余相邻只读调用仍并行', async () => {
  queryCalls = 0;
  const calls = [
    { name: 'list_tabs', args: {} },
    { name: 'list_tabs', args: {} },
    { name: 'list_tabs', args: {} },
  ];
  const got = await runParallelBatch(
    calls,
    opts({
      isPrecomputed: (index) => index === 0,
    })
  );
  assert.equal(queryCalls, 2, '提前执行过的下标不得被并行批次再执行一次');
  assert.equal(got.has(0), false, '已提前执行的调用不该出现在本批结果里');
  assert.equal(got.size, 2, '剩下的两个相邻只读调用仍应被并行预执行');
  assert.ok(got.has(1) && got.has(2));
});