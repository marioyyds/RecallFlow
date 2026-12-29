// P3：流式只读工具提前执行的安全边界与接线测试。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createEarlyToolRunner,
  earlyToolCallEligible,
} from '../lib/application/agent/stream-early-tools.ts';
import { streamAgentStep } from '../lib/application/agent/stream-step.ts';

const ORIGINAL_FETCH = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

function makeState(overrides = {}) {
  const emitted = [];
  const states = [];
  const traces = [];
  return Object.assign(
    {
      settings: {
        parallelToolCalls: true,
        toolApproval: true,
        toolApprovalPolicy: {},
        trustedSites: [],
        codeExecutionApproval: 'never',
      },
      disabledTools: new Set(),
      sessionApprovedTools: new Set(),
      ctx: { pageUrl: 'https://example.com/', tabId: 1 },
      budget: { toolTimeoutMs: 2000 },
      emitted,
      states,
      traces,
      emit(event) {
        emitted.push(event);
      },
      emitState(status, meta) {
        states.push([status, meta]);
      },
      trace(entry) {
        traces.push(entry);
      },
    },
    overrides
  );
}

function makePipeline(allowed = () => true) {
  return { isToolAllowed: allowed };
}

function makeRunner(overrides = {}) {
  const calls = [];
  const state = overrides.state || makeState();
  const runner = createEarlyToolRunner({
    state,
    toolPipeline: makePipeline(overrides.allowed),
    iter: 0,
    execute: async (name, args) => {
      calls.push({ name, args });
      return { ok: true, result: 'read-ok:' + name };
    },
    loadApprovalSettings: async () => state.settings,
    ...overrides.runner,
  });
  return { runner, state, calls };
}

test('提前执行资格：只读、parallelSafe、无需审批、参数合法且在允许范围内才通过', () => {
  const base = {
    parallelEnabled: true,
    isToolAllowed: () => true,
    disabledTools: new Set(),
    sessionApprovedTools: new Set(),
    approvalSettings: {
      toolApproval: true,
      toolApprovalPolicy: {},
      trustedSites: [],
      codeExecutionApproval: 'never',
    },
    pageUrl: 'https://example.com/',
  };
  assert.equal(earlyToolCallEligible('get_page_snapshot', { maxText: 600 }, base), true);

  // 写操作 / 需审批 / 权限拒绝 / 停用 / 并行关闭 / 需要串行处理：全部不得提前执行
  assert.equal(earlyToolCallEligible('click_element', { selector: '#x' }, base), false);
  assert.equal(earlyToolCallEligible('fetch_webpage', { url: 'https://example.com' }, base), false);
  assert.equal(
    earlyToolCallEligible('get_page_snapshot', { maxText: 600 }, { ...base, isToolAllowed: () => false }),
    false
  );
  assert.equal(
    earlyToolCallEligible('get_page_snapshot', { maxText: 600 }, {
      ...base,
      disabledTools: new Set(['get_page_snapshot']),
    }),
    false
  );
  assert.equal(
    earlyToolCallEligible('get_page_snapshot', { maxText: 600 }, { ...base, parallelEnabled: false }),
    false
  );
  assert.equal(
    earlyToolCallEligible('get_page_snapshot', { maxText: 600 }, {
      ...base,
      shouldExecuteSerially: () => true,
    }),
    false
  );
  // 参数校验失败（缺少 required 字段）不得提前执行
  assert.equal(earlyToolCallEligible('get_attribute', {}, base), false);
});

test('提前执行器：顺序到达的只读调用会并行启动，应答用 tool call id 索引', async () => {
  const { runner, state, calls } = makeRunner();
  runner.onToolCallReady({ index: 0, id: 'c0', name: 'get_page_snapshot', args: { maxText: 600 } });
  runner.onToolCallReady({ index: 1, id: 'c1', name: 'get_page_snapshot', args: { maxText: 900 } });
  const results = await runner.takeResults();
  runner.dispose();

  assert.equal(calls.length, 2);
  assert.deepEqual(results.get('c0').res, { ok: true, result: 'read-ok:get_page_snapshot' });
  assert.equal(results.get('c0').index, 0);
  assert.equal(results.get('c1').index, 1);
  assert.equal(results.get('c0').beforeUrl, 'https://example.com/');
  assert.equal(state.emitted.filter((e) => e.type === 'tool-call').length, 2);
  assert.ok(state.emitted.filter((e) => e.type === 'tool-call').every((e) => e.lane === 'slow'));
  assert.ok(state.traces.some((t) => t.phase === 'early-tool' && t.tool === 'get_page_snapshot'));
});

test('提前执行器：第一个调用不可提前执行时，后续调用也不得越过它执行（保护先写后读顺序）', async () => {
  const { runner, calls } = makeRunner();
  runner.onToolCallReady({ index: 0, id: 'c0', name: 'click_element', args: { selector: '#save' } });
  runner.onToolCallReady({ index: 1, id: 'c1', name: 'get_page_snapshot', args: { maxText: 600 } });
  runner.onToolCallReady({ index: 2, id: 'c2', name: 'read_current_page', args: {} });
  const results = await runner.takeResults();
  runner.dispose();

  assert.equal(calls.length, 0);
  assert.equal(results.size, 0);
});

test('提前执行器：下标不连续/参数未闭合时保守地不执行', async () => {
  const { runner, calls } = makeRunner();
  runner.onToolCallReady({ index: 1, id: 'c1', name: 'get_page_snapshot', args: { maxText: 600 } });
  runner.onToolCallReady({ index: 2, id: 'c2', name: 'get_page_snapshot', args: { maxText: 600 } });
  const results = await runner.takeResults();
  runner.dispose();

  assert.equal(calls.length, 0);
  assert.equal(results.size, 0);
});

test('提前执行器：提前执行失败也要返回失败结果（由正式管线按原语义处理，不静默丢调用）', async () => {
  const state = makeState();
  const runner = createEarlyToolRunner({
    state,
    toolPipeline: makePipeline(),
    iter: 0,
    execute: async () => {
      throw new Error('boom');
    },
    loadApprovalSettings: async () => state.settings,
  });
  runner.onToolCallReady({ index: 0, id: 'c0', name: 'get_page_snapshot', args: { maxText: 600 } });
  const results = await runner.takeResults();
  runner.dispose();

  assert.equal(results.get('c0').res.ok, false);
  assert.match(results.get('c0').res.result, /boom/);
  assert.ok(state.traces.some((t) => t.phase === 'early-tool-done' && t.ok === false));
});

test('streamAgentStep：参数 JSON 一闭合就在流尚未结束时通知 onToolCallReady（只通知一次）', { timeout: 3000 }, async () => {
  const enc = new TextEncoder();
  let releaseSecondLine;
  const gate = new Promise((resolve) => {
    releaseSecondLine = resolve;
  });
  const lines = [
    'data: ' +
      JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call-1',
                  function: { name: 'get_page_snapshot', arguments: '{"maxText":' },
                },
              ],
            },
          },
        ],
      }),
    'data: ' +
      JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '600}' } }],
            },
          },
        ],
      }),
    'data: ' + JSON.stringify({ choices: [{ delta: { content: '继续生成' } }] }),
    'data: [DONE]',
  ];
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    body: {
      getReader() {
        let i = 0;
        return {
          async read() {
            if (i === 0) {
              i = 1;
              return { done: false, value: enc.encode(lines[0] + '\n') };
            }
            if (i === 1) {
              i = 2;
              return { done: false, value: enc.encode(lines[1] + '\n') };
            }
            if (i === 2) {
              // 后续内容必须等提前执行回调触发后才放行：能完成即证明回调发生在流结束前。
              await gate;
              i = 3;
              return { done: false, value: enc.encode(lines[2] + '\n') };
            }
            if (i === 3) {
              i = 4;
              return { done: false, value: enc.encode(lines[3] + '\n') };
            }
            return { done: true, value: undefined };
          },
        };
      },
    },
    async text() {
      return '';
    },
    async json() {
      return {};
    },
  });
  const reported = [];
  const out = await streamAgentStep(
    null,
    { baseUrl: 'https://api.example.com', model: 'm', apiKey: 'k', requestTimeoutMs: 5000 },
    [],
    undefined,
    [],
    () => {},
    undefined,
    (call) => {
      reported.push(call);
      releaseSecondLine();
    }
  );
  assert.equal(reported.length, 1);
  assert.equal(reported[0].id, 'call-1');
  assert.equal(reported[0].name, 'get_page_snapshot');
  assert.deepEqual(reported[0].args, { maxText: 600 });
  assert.equal(out.toolCalls.length, 1);
  assert.deepEqual(out.toolCalls[0].args, { maxText: 600 });
});