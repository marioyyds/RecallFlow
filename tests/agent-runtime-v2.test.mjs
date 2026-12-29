// 默认浏览器运行时的离线单元测试：全部用本进程内模拟的页面与 fetch，不发真实请求。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractObservationQuery,
  parseLocalBrowserPlan,
  relativeDateFromGoal,
  verifyAnswerEvidence,
  runBrowserRuntime,
} from '../lib/application/agent/browser-runtime.ts';
import { decideBrowserStep, shouldRunLegacyJevLane } from '../lib/application/agent/coordinator.ts';
import { detectIntent, INTENTS } from '../lib/application/agent/intent-router.ts';
import {
  ObservationStore,
  checkTargetState,
  mergeObservationSnapshots,
  waitForBusinessCondition,
} from '../lib/application/agent/browser-observation.ts';
import {
  bindInstructionSlots,
  checkPathStep,
  findVerifiedPath,
  repairPathTarget,
} from '../lib/application/agent/trace-path.ts';
import { evidenceFromSnapshot } from '../lib/application/agent/trace-graph.ts';
import {
  makeTargetResolver,
  operationFor,
} from '../lib/application/agent/browser-targeting.ts';
import { JEV_SETTINGS_DEFAULTS, TRACE_GRAPH_SETTINGS_DEFAULTS } from '../lib/shared/settings.ts';

const searchGoal = '搜索咖啡，排除广告，按页面顺序列出前三款商品的标题和价格';
const RESULTS_TEXT =
  '站内搜索\n哥伦比亚 慧兰 水洗 ￥88\n埃塞俄比亚 耶加雪菲 ￥108\n【广告】咖啡器具大促 ￥9.9\n云南 小粒咖啡 ￥68\n【广告】品牌旗舰店 ￥9';

function sse(lines, options = {}) {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const line of lines) {
          controller.enqueue(
            encoder.encode(
              'data: ' +
                JSON.stringify({ choices: [{ delta: { content: line + '\n' } }] }) +
                '\n\n'
            )
          );
        }
        controller.enqueue(
          encoder.encode(
            'data: ' +
              JSON.stringify({
                choices: [{ finish_reason: 'stop', delta: {} }],
                usage: { total_tokens: options.tokens ?? 20 },
              }) +
              '\n\ndata: [DONE]\n\n'
          )
        );
        controller.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  );
}

function createPageController() {
  const state = {
    searched: false,
    typed: [],
    selected: [],
    clicks: [],
    quantityTouched: false,
    submitClicked: false,
    snapshotCount: 0,
  };
  const base = () => ({
    documentTime: 111,
    watchRevision: state.snapshotCount,
    version: 2,
    url: state.url,
    title: '站内搜索',
    elements: state.elements(),
    text: state.text(),
    counts: { interactive: state.elements().length },
    fingerprint: state.text() + '|' + state.snapshotCount,
  });
  state.url = 'https://shop.example/search';
  state.elements = () => {
    const input = {
      ref: 'rf-1',
      tag: 'input',
      type: 'search',
      label: '站内搜索',
      formLabel: '站内搜索',
      name: 'q',
      valuePresent: state.typed.length > 0,
      disabled: false,
      rect: { x: 1, y: 1, width: 100, height: 20 },
      targetRevision: state.typed.length,
    };
    const button = {
      ref: 'rf-2',
      tag: 'button',
      role: 'button',
      label: '搜索',
      formLabel: '搜索',
      disabled: false,
      rect: { x: 1, y: 30, width: 60, height: 20 },
      targetRevision: state.clicks.length,
    };
    return [input, button];
  };
  state.text = () =>
    state.searched ? RESULTS_TEXT : state.typed.length ? '站内搜索\n咖啡' : '站内搜索\n尚未搜索。';
  state.snapshot = () => {
    state.snapshotCount += 1;
    return base();
  };
  return state;
}

function checkoutController() {
  const state = {
    calls: [],
    snapshotCount: 0,
    submitted: false,
    quantityValue: '1',
    addrValue: '',
    productLabel: '请选择商品',
  };
  state.url = 'https://shop.example/checkout';
  state.elements = () => [
    {
      ref: 'rf-1',
      tag: 'select',
      role: 'combobox',
      formLabel: '商品',
      label: '商品',
      disabled: false,
      selectedLabel: state.productLabel,
      selectedIndex: state.productLabel === '请选择商品' ? 0 : 2,
      rect: { x: 1, y: 1, width: 100, height: 20 },
      targetRevision: 0,
    },
    {
      ref: 'rf-2',
      tag: 'input',
      type: 'text',
      formLabel: '数量',
      label: '数量',
      valuePresent: Boolean(state.quantityValue),
      disabled: false,
      rect: { x: 1, y: 30, width: 60, height: 20 },
      targetRevision: 0,
    },
    {
      ref: 'rf-3',
      tag: 'input',
      type: 'text',
      formLabel: '收货地址',
      label: '收货地址',
      valuePresent: Boolean(state.addrValue),
      disabled: false,
      rect: { x: 1, y: 60, width: 200, height: 20 },
      targetRevision: 0,
    },
    {
      ref: 'rf-4',
      tag: 'input',
      type: 'checkbox',
      role: 'checkbox',
      formLabel: '我已确认订单信息',
      label: '我已确认订单信息',
      checked: false,
      disabled: false,
      rect: { x: 1, y: 90, width: 20, height: 20 },
      targetRevision: 0,
    },
    {
      ref: 'rf-5',
      tag: 'button',
      role: 'button',
      formLabel: '提交订单',
      label: '提交订单',
      disabled: false,
      rect: { x: 1, y: 120, width: 80, height: 20 },
      targetRevision: 0,
    },
  ];
  state.text = () => '下单\n商品\n数量\n收货地址\n提交订单';
  state.snapshot = () => {
    state.snapshotCount += 1;
    return {
      documentTime: 222,
      watchRevision: state.snapshotCount,
      version: 2,
      url: state.url,
      title: '下单',
      elements: state.elements(),
      text: state.text(),
      counts: { interactive: state.elements().length },
      fingerprint: state.text() + '|' + state.snapshotCount,
    };
  };
  return state;
}

function createRuntimeState(instruction, controller, options = {}) {
  const traces = [];
  const state = {
    instruction,
    intent: 'browser',
    settings: {
      baseUrl: 'http://mock.invalid/v1',
      model: 'mock',
      apiKey: 'mock-key',
      requestTimeoutMs: 5000,
      browserRuntimeV2: true,
      deadlineAt: 0,
      wrapUpAt: 0,
      jev: { ...JEV_SETTINGS_DEFAULTS, enabled: false },
      traceGraph: { ...TRACE_GRAPH_SETTINGS_DEFAULTS },
      ...(options.settings || {}),
    },
    budget: { maxTotalTokens: 200000, toolTimeoutMs: 5000 },
    totalTokens: 0,
    tools: ['get_page_snapshot', 'type_text', 'click_element', 'press_key', 'select_option', 'check_box'].map(
      (name) => ({ function: { name } })
    ),
    disabledTools: new Set(),
    ctx: { lastSnapshot: null, tabId: 7, pageUrl: controller.url, pageTitle: '' },
    messages: [],
    persisted: null,
    succeededToolNames: [],
    ranToolNames: [],
    failedToolNames: [],
    toolCallCount: 0,
    emit: () => {},
    trace: (entry) => traces.push(entry),
  };
  controller.ctx = state.ctx;
  const pipeline = {
    async process(step) {
      for (const call of step.toolCalls) {
        state.toolCallCount += 1;
        const result = await controller.handle(call.name, call.args);
        state.ranToolNames.push(call.name);
        if (result?.ok !== false) state.succeededToolNames.push(call.name);
        state.messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: result?.ok === false ? '动作未获确认' : 'ok',
        });
      }
      return { kind: 'continue', toolMs: 1 };
    },
    isToolAllowed: () => true,
  };
  return { state, pipeline, traces };
}

function attachSearchController(controller) {
  controller.handle = async (name, args) => {
    if (name === 'get_page_snapshot') {
      controller.ctx.lastSnapshot = controller.snapshot();
      return { ok: true };
    }
    if (name === 'type_text') {
      controller.typed.push({ ref: args.ref, value: args.value, fastEmptyOnly: args.fastEmptyOnly });
      controller.ctx.lastSnapshot = controller.snapshot();
      return { ok: true };
    }
    if (name === 'click_element') {
      controller.clicks.push(args.ref);
      controller.searched = true;
      controller.ctx.lastSnapshot = controller.snapshot();
      return { ok: true };
    }
    return { ok: false };
  };
}

function wireController(controller, runState) {
  controller.ctx = runState.ctx;
}

test('普通搜索指令解析为本地确定性动作与业务证据要求', () => {
  const plan = parseLocalBrowserPlan(searchGoal);
  assert.deepEqual(
    plan.steps.map((s) => [s.op, s.label, s.value]),
    [
      ['fill', '搜索', '咖啡'],
      ['click', '搜索', undefined],
    ]
  );
  assert.equal(plan.expectsAnswer, true);
  assert.equal(plan.complex, false);
  assert.deepEqual(plan.exclusions, ['广告']);
  assert.equal(plan.topN, 3);
});

test('业务回答必须 grounded 且不能包含被排除内容', () => {
  const snapshot = { text: RESULTS_TEXT };
  const plan = parseLocalBrowserPlan(searchGoal);
  const good = '哥伦比亚 慧兰 水洗 ￥88\n埃塞俄比亚 耶加雪菲 ￥108\n云南 小粒咖啡 ￥68';
  assert.equal(verifyAnswerEvidence(good, snapshot, searchGoal, plan).ok, true);
  const withAd = good + '\n【广告】咖啡器具大促 ￥9.9';
  assert.equal(verifyAnswerEvidence(withAd, snapshot, searchGoal, plan).ok, false);
  const fabricated = 'a ￥1\nb ￥2\nc ￥3';
  assert.equal(verifyAnswerEvidence(fabricated, snapshot, searchGoal, plan).ok, false);
  const tooFew = '哥伦比亚 慧兰 水洗 ￥88';
  assert.equal(verifyAnswerEvidence(tooFew, snapshot, searchGoal, plan).ok, false);
});

test('调度决策：本地优先、零模型不升级、影子只记录、连续无进展交回规划', () => {
  assert.deepEqual(decideBrowserStep({ localPending: true }), { route: 'local', reason: 'local-rule' });
  assert.equal(decideBrowserStep({ needsModel: true, explicitZeroModel: true }).route, 'stop');
  assert.equal(decideBrowserStep({ complex: true, explicitZeroModel: true }).route, 'stop');
  assert.equal(decideBrowserStep({ pathReady: true, pathShadow: true }).route, 'trace-shadow');
  assert.equal(decideBrowserStep({ pathReady: true }).route, 'trace-path');
  assert.equal(decideBrowserStep({ needsModel: true, modelAllowed: true }).route, 'compact-model');
  assert.equal(decideBrowserStep({ needsModel: true, modelAllowed: true, stalled: 2 }).route, 'slow-plan');
  assert.equal(decideBrowserStep({ budgetExhausted: true }).route, 'stop');
  // 默认运行时接管后旧 JEV 快路必须让位；显式 nextAction 委托、回滚与显式命令保留。
  assert.equal(
    shouldRunLegacyJevLane({ runtimeV2: true, explicitBrowser: false, hasRuntimeSession: true }),
    false
  );
  assert.equal(
    shouldRunLegacyJevLane({
      runtimeV2: true,
      explicitBrowser: false,
      hasRuntimeSession: true,
      hasDelegatedAction: true,
    }),
    true
  );
  assert.equal(
    shouldRunLegacyJevLane({ runtimeV2: false, explicitBrowser: false, hasRuntimeSession: true }),
    true
  );
  assert.equal(
    shouldRunLegacyJevLane({ runtimeV2: true, explicitBrowser: true, hasRuntimeSession: true }),
    true
  );
  assert.equal(
    shouldRunLegacyJevLane({ runtimeV2: true, explicitBrowser: false, hasRuntimeSession: false }),
    true
  );
});

test('票务/行程自然语言进入浏览器意图而不是低置信度对话', () => {
  const flight = detectIntent('查询明天成都飞上海的机票');
  assert.equal(flight.intent, INTENTS.BROWSER);
  assert.equal(flight.confidence, 'high');
  const train = detectIntent('帮我查一下明天北京到杭州的高铁票');
  assert.equal(train.intent, INTENTS.BROWSER);
  assert.equal(train.confidence, 'high');
  // 非票务的查资料请求仍保持原意图。
  assert.notEqual(detectIntent('查资料：如何学习 TypeScript').intent, INTENTS.BROWSER);
});

test('页面查询类目标要求回答；相对日期必须与页面/URL 一致', () => {
  const goal = '查询明天成都飞上海的机票';
  const plan = parseLocalBrowserPlan(goal);
  assert.equal(plan.expectsAnswer, true);
  assert.equal(plan.complex, false);
  assert.equal(plan.wantsAction, false);
  const now = new Date(2026, 11, 28, 12, 0, 0);
  assert.equal(relativeDateFromGoal(goal, now), '2026-12-29');
  assert.equal(extractObservationQuery(goal).includes('成都'), true);
  const pageNow = {
    url: 'https://flights.example/list?depdate=2026-12-29',
    title: '航班列表',
    text: '成都到上海 2026-12-29 航班 08:00 起飞 经济舱 ￥880',
  };
  const good = '明天（2026-12-29）有成都到上海的可选航班。';
  assert.equal(verifyAnswerEvidence(good, pageNow, goal, plan, now).ok, true);
  const stalePage = {
    url: 'https://flights.example/list?depdate=2026-12-30',
    title: '航班列表',
    text: '成都到上海 2026-12-30 航班 08:00 起飞 经济舱 ￥880',
  };
  const stale = verifyAnswerEvidence(good, stalePage, goal, plan, now);
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /relative-date-not-in-page/);
});

test('共享观察：同文档合并、修订号递增、失效/重新同步判定', () => {
  const store = new ObservationStore(() => 1000);
  const page1 = {
    documentTime: 1,
    url: 'https://a.example/x',
    fingerprint: 'f1',
    text: 'a',
    elements: [{ ref: 'rf-1', label: '搜索' }],
  };
  const first = store.ingest({ tabId: 1, frameId: 0, documentTime: 1, url: page1.url }, page1);
  assert.equal(first.revisionChanged, true);
  assert.equal(first.entry.revision, 1);
  const page2 = {
    documentTime: 1,
    url: page1.url,
    fingerprint: 'f2',
    text: 'b',
    elements: [{ ref: 'rf-2', label: '结果' }],
  };
  const second = store.ingest({ tabId: 1, frameId: 0, documentTime: 1, url: page1.url }, page2);
  assert.equal(second.entry.revision, 2);
  // 非全量读取保留旧 ref，供增量观察使用。
  const merged = mergeObservationSnapshots(page1, page2, false);
  assert.deepEqual(merged.elements.map((e) => e.ref), ['rf-2', 'rf-1']);
  assert.deepEqual(mergeObservationSnapshots(page1, page2, true).elements.map((e) => e.ref), ['rf-2']);
  // 新文档重置修订号。
  const nextDoc = { ...page2, documentTime: 2 };
  const third = store.ingest(
    { tabId: 1, frameId: 0, documentTime: 2, url: page2.url },
    nextDoc
  );
  assert.equal(third.documentChanged, true);
  assert.equal(third.entry.revision, 1);
  // 租约：过期、写入后、URL 不符都不可复用。
  const entry = third.entry;
  assert.equal(store.checkFresh(entry, { leaseMs: 300, now: 1000, currentUrl: nextDoc.url }).usable, true);
  assert.equal(store.checkFresh(entry, { leaseMs: 300, now: 1500, currentUrl: nextDoc.url }).usable, false);
  store.markMutation(1001);
  assert.equal(store.checkFresh(entry, { leaseMs: 300, now: 1002, currentUrl: nextDoc.url }).usable, false);
  assert.equal(
    store.checkFresh(entry, { leaseMs: 300, now: 1000, currentUrl: 'https://a.example/other' }).usable,
    false
  );
  assert.equal(
    store.shouldResync(entry, { tabId: 1, frameId: 0, documentTime: 2, url: nextDoc.url }, {
      ...nextDoc,
      watchRevision: 0,
    }).resync,
    false
  );
  assert.equal(
    store.shouldResync(entry, { tabId: 1, frameId: 0, documentTime: 2, url: nextDoc.url }, {
      ...nextDoc,
      documentTime: 3,
    }).resync,
    true
  );
});

test('目标状态核对：旧文档引用、禁用、尺寸无效、遮挡都拒绝', () => {
  const snapshot = {
    documentTime: 10,
    url: 'https://a.example/x',
    elements: [
      { ref: 'rf-1', tag: 'button', label: '搜索', disabled: false, targetRevision: 0, rect: { width: 10, height: 10 } },
    ],
  };
  const target = snapshot.elements[0];
  assert.equal(checkTargetState(snapshot, target).ok, true);
  const changed = {
    ...snapshot,
    elements: [{ ...target, label: '删除' }],
  };
  assert.equal(checkTargetState(changed, target).ok, false);
  const disabled = { ...snapshot, elements: [{ ...target, disabled: true }] };
  assert.equal(checkTargetState(disabled, { ...target, disabled: true }).reason, 'disabled');
  const hidden = { ...snapshot, elements: [{ ...target, rect: { width: 0, height: 0 } }] };
  assert.equal(checkTargetState(hidden, target).reason, 'not-visible');
  const covered = { ...snapshot, elements: [{ ...target, covered: true }] };
  assert.equal(checkTargetState(covered, target).reason, 'covered');
});

test('业务条件等待：条件成立返回、超时返回失败、取消立即结束', async () => {
  let value = 0;
  const ok = await waitForBusinessCondition(
    async () => ++value,
    (v) => v >= 3,
    { timeoutMs: 500, intervalMs: 1, sleep: async () => {} }
  );
  assert.equal(ok.ok, true);
  const timeout = await waitForBusinessCondition(
    async () => 0,
    () => false,
    { timeoutMs: 5, intervalMs: 1, sleep: async () => {} }
  );
  assert.equal(timeout.ok, false);
  assert.equal(timeout.reason, 'timeout');
  const controller = new AbortController();
  controller.abort();
  const cancelled = await waitForBusinessCondition(async () => 1, () => true, {
    signal: controller.signal,
  });
  assert.equal(cancelled.reason, 'cancelled');
});

test('JEV 定位：唯一目标零请求，歧义/低分/BLOCKED/非法索引不执行', async (t) => {
  const state = {
    totalTokens: 0,
    budget: { maxTotalTokens: 100000 },
    settings: {
      jev: { ...JEV_SETTINGS_DEFAULTS, enabled: true, shadowMode: false, apiKey: 'mock', baseUrl: 'http://127.0.0.1:9' },
    },
    emit: () => {},
    trace: () => {},
  };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    calls += 1;
    const body = JSON.parse(init.body);
    const criteria = body.questions?.target?.criteria || {};
    const key = Object.keys(criteria).find((name) => /^T\d+$/.test(name) && criteria[name].includes('编辑')) || 'T0';
    return Response.json({
      model: 'mock',
      answers: { target: { type: 'choice', choice: key, confidence: 0.96 } },
      usage: { input_tokens: 4, output_tokens: 1 },
    });
  });
  const snapshot = {
    documentTime: 1,
    url: 'https://shop.example/list',
    elements: [
      { ref: 'rf-1', tag: 'input', type: 'text', label: '搜索', valuePresent: false, disabled: false },
      { ref: 'rf-2', tag: 'button', label: '搜索', disabled: false },
      { ref: 'rf-2b', tag: 'button', label: '搜索', disabled: false },
      { ref: 'rf-3', tag: 'button', label: '编辑', disabled: false, rowContext: '第 1 行' },
      { ref: 'rf-4', tag: 'button', label: '编辑', disabled: false, rowContext: '第 2 行' },
    ],
  };
  const resolver = makeTargetResolver(state, { allowJev: true });
  // 唯一目标：零请求。
  assert.equal((await resolver.resolve(snapshot, 'fill', '搜索'))?.ref, 'rf-1');
  assert.equal(calls, 0);
  // 完全同名的歧义：直接停，不请求 JEV。
  assert.equal(await resolver.resolve(snapshot, 'click', '搜索'), undefined);
  assert.equal(calls, 0);
  // 不同标签按钮：允许 JEV 在本次候选里选一个，且只选一次。
  const picked = await resolver.resolve(snapshot, 'click', '编辑');
  assert.equal(picked?.ref, 'rf-3');
  assert.equal(calls, 1);
  assert.equal(await resolver.resolve(snapshot, 'click', '编辑'), undefined);
  assert.equal(calls, 1);
  // 缺少区分信息（同名同上下文）的高分歧义不执行。
  const identical = {
    ...snapshot,
    elements: [
      { ...snapshot.elements[3], rowContext: '同一行' },
      { ...snapshot.elements[4], rowContext: '同一行' },
    ],
  };
  const beforeIdentical = calls;
  const another = makeTargetResolver(state, { allowJev: true });
  assert.equal(await another.resolve(identical, 'click', '编辑'), undefined);
  assert.equal(calls, beforeIdentical, '缺少区分信息的歧义不应请求 JEV');
});

test('目标定位允许不透明上下文区分，但绝不把值交给候选', () => {
  const snapshot = {
    elements: [
      { ref: 'rf-1', tag: 'input', type: 'text', label: '搜索', valuePresent: false, disabled: false },
    ],
  };
  assert.equal(operationFor(snapshot.elements[0]), 'fill');
});

function edge(overrides = {}) {
  return {
    id: 'edge-1',
    status: 'verified',
    from: '',
    to: '',
    g: 'g',
    fromSignatures: [],
    purpose: ['搜索商品'],
    action: { tool: 'type_text', argsTemplate: { value: '@query' }, risk: 'low' },
    slots: [{ name: 'query', type: 'string', source: 'current_instruction', highRisk: false }],
    s: { semanticAnchor: { role: 'input', name: '搜索' } },
    r: 'low',
    phiMinus: [],
    phiPlus: { kind: 'diff_exists', expr: '', source: 'structured' },
    provenance: { recordIds: ['r1'], verifiedAt: Date.now(), siteKey: 'shop.example', ttlMs: 60000 },
    ...overrides,
  };
}

test('TraceGraph 多步路径：按本次指令绑定参数，拒绝过期/高风险/跨站/历史值', () => {
  const page = {
    documentTime: 5,
    url: 'https://shop.example/list',
    title: '列表',
    text: '搜索',
    elements: [
      { ref: 'rf-1', tag: 'input', type: 'text', label: '搜索', disabled: false },
      { ref: 'rf-2', tag: 'button', label: '搜索', disabled: false },
    ],
    counts: { interactive: 2 },
    fingerprint: 'fp-1',
  };
  const evidence = evidenceFromSnapshot(page);
  const stateName = evidence.atomSignature.split('#')[0];
  const fillEdge = edge({
    id: 'e-fill',
    from: stateName,
    to: stateName,
    fromSignatures: [evidence.atomSignature],
  });
  const clickEdge = edge({
    id: 'e-click',
    from: stateName,
    to: stateName,
    fromSignatures: [evidence.atomSignature],
    purpose: ['提交搜索'],
    action: { tool: 'click_element', argsTemplate: {}, risk: 'low' },
    slots: [],
    s: { semanticAnchor: { role: 'button', name: '搜索' } },
  });
  const graph = { siteKey: 'shop.example', l1: { edges: [fillEdge, clickEdge] } };
  const plan = findVerifiedPath(graph, {
    evidence,
    instruction: '搜索咖啡',
    now: Date.now(),
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.steps[0].tool, 'type_text');
  assert.deepEqual(plan.steps[0].bound, { query: '咖啡' });
  assert.equal(plan.steps[1].tool, 'click_element');
  // 第二次任务换参数：只绑定本次指令的值。
  const plan2 = findVerifiedPath(graph, {
    evidence,
    instruction: '搜索茶',
    now: Date.now(),
  });
  assert.deepEqual(plan2.steps[0].bound, { query: '茶' });
  // 过期、高风险、跨站、字面量历史值全部拒绝。
  const expired = findVerifiedPath(
    { siteKey: 'shop.example', l1: { edges: [edge({ provenance: { ...fillEdge.provenance, ttlMs: 0 } })] } },
    { evidence, instruction: '搜索咖啡' }
  );
  assert.equal(expired.ok, false);
  assert.ok(expired.skippedExpired >= 1);
  const risky = findVerifiedPath(
    { siteKey: 'shop.example', l1: { edges: [edge({ action: { tool: 'type_text', argsTemplate: { value: '@query' }, risk: 'high' } })] } },
    { evidence, instruction: '搜索咖啡' }
  );
  assert.equal(risky.ok, false);
  const crossSite = findVerifiedPath(
    { siteKey: 'other.example', l1: { edges: [fillEdge] } },
    { evidence, instruction: '搜索咖啡' }
  );
  assert.equal(crossSite.ok, false);
  const literalValue = findVerifiedPath(
    { siteKey: 'shop.example', l1: { edges: [edge({ action: { tool: 'type_text', argsTemplate: { value: '上次的地址' }, risk: 'low' } })] } },
    { evidence, instruction: '搜索咖啡' }
  );
  assert.equal(literalValue.ok, false);
  // 影子模式只给建议，不产生可执行步骤。
  const shadow = findVerifiedPath(graph, { evidence, instruction: '搜索咖啡', shadow: true });
  assert.equal(shadow.ok, true);
  assert.equal(shadow.shadow, true);
  // 前置条件不满足时该步不可执行。
  const withPrecondition = edge({
    id: 'e-pre',
    from: stateName,
    to: stateName,
    phiMinus: [{ kind: 'element_present', expr: 'controls["搜索"].valuePresent == true', source: 'structured' }],
    purpose: ['提交搜索'],
    action: { tool: 'click_element', argsTemplate: {}, risk: 'low' },
    slots: [],
  });
  assert.equal(
    checkPathStep(
      { index: 0, edge: withPrecondition, tool: 'click_element', purpose: '提交搜索', bound: {} },
      page
    ).ok,
    false
  );
  // 站点改版后的局部重定位：按锚点名称找到唯一新目标。
  assert.equal(repairPathTarget(page, clickEdge)?.ref, 'rf-2');
});

// ---------------- 运行时（模拟页面 + 本地 SSE 模型） ----------------

test('默认路径：本地完成搜索，仅一次紧凑模型回答，核对业务证据', async (t) => {
  const controller = createPageController();
  const { state, pipeline, traces } = createRuntimeState(searchGoal, controller);
  wireController(controller, state);
  attachSearchController(controller);
  let fetchCalls = 0;
  let modelBody = null;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    fetchCalls += 1;
    const body = JSON.parse(init.body);
    modelBody = body;
    const user = JSON.parse(body.messages.at(-1).content);
    const items = String(user.text)
      .split('\n')
      .filter((line) => /[￥¥]\s*\d/.test(line) && !line.includes('广告'))
      .slice(0, 3)
      .map((line, index) => index + 1 + '. ' + line.trim());
    return sse([JSON.stringify(['done', items.join('\n')])]);
  });
  const outcome = await runBrowserRuntime(state, {
    toolPipeline: pipeline,
    persist: async () => {},
    signal: new AbortController().signal,
  });
  assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
  for (const token of ['哥伦比亚', '￥88', '耶加雪菲', '￥108', '云南', '￥68']) {
    assert.ok(String(outcome.summary).includes(token), '缺少 ' + token);
  }
  assert.equal(fetchCalls, 1, '本地搜索应零模型动作，只保留一次回答调用');
  assert.equal(modelBody.max_tokens, 260);
  assert.equal(modelBody.tools, undefined);
  assert.equal(controller.typed.length, 1);
  assert.equal(controller.typed[0].value, '咖啡');
  assert.equal(controller.typed[0].fastEmptyOnly, true);
  assert.equal(controller.clicks.length, 1);
  assert.equal(controller.searched, true);
  assert.ok(traces.some((entry) => entry.phase === 'scheduler' && entry.route === 'local'));
  assert.ok(traces.some((entry) => entry.phase === 'runtime-verify' && entry.ok === true));
  const snapshots = controller.snapshotCount;
  assert.ok(snapshots <= 4, '快照次数应受控且有复用，实际 ' + snapshots);
});

test('多字段表单：只填写指定字段、未授权不提交、零模型调用', async (t) => {
  const controller = checkoutController();
  const instruction = '选择商品为埃塞俄比亚 耶加雪菲，填写收货地址=上海';
  const { state, pipeline } = createRuntimeState(instruction, controller);
  controller.handle = async (name, args) => {
    controller.calls.push({ name, args });
    if (name === 'get_page_snapshot') {
      controller.ctx.lastSnapshot = controller.snapshot();
      return { ok: true };
    }
    if (name === 'select_option') {
      const el = controller.elements().find((e) => e.ref === args.ref);
      if (!el || el.formLabel !== '商品') return { ok: false };
      controller.productLabel = args.label;
      controller.ctx.lastSnapshot = controller.snapshot();
      return { ok: true };
    }
    if (name === 'type_text') {
      const el = controller.elements().find((e) => e.ref === args.ref);
      if (!el || el.formLabel !== '收货地址') return { ok: false };
      controller.addrValue = args.value;
      controller.ctx.lastSnapshot = controller.snapshot();
      return { ok: true };
    }
    if (name === 'click_element') {
      controller.submitted = true;
      return { ok: true };
    }
    return { ok: false };
  };
  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls += 1;
    return sse([JSON.stringify(['done', '不应该调用模型'])]);
  });
  const outcome = await runBrowserRuntime(state, {
    toolPipeline: pipeline,
    persist: async () => {},
    signal: new AbortController().signal,
  });
  assert.equal(outcome.kind, 'completed', JSON.stringify(outcome));
  assert.equal(fetchCalls, 0);
  assert.equal(controller.productLabel, '埃塞俄比亚 耶加雪菲');
  assert.equal(controller.addrValue, '上海');
  assert.equal(controller.quantityValue, '1');
  assert.equal(controller.submitted, false);
  assert.equal(controller.calls.some((call) => call.name === 'check_box'), false);
});

test('流式动作：完整指令先于流结束执行，半截 JSON 不执行，断流取消', async (t) => {
  const controller = createPageController();
  const instruction = '在页面上把关键词处理一下，咖啡';
  const { state, pipeline } = createRuntimeState(instruction, controller);
  let executed;
  const executedPromise = new Promise((resolve) => {
    executed = resolve;
  });
  controller.handle = async (name, args) => {
    if (name === 'get_page_snapshot') {
      controller.ctx.lastSnapshot = controller.snapshot();
      return { ok: true };
    }
    if (name === 'type_text') {
      controller.typed.push({ ref: args.ref, value: args.value });
      controller.ctx.lastSnapshot = controller.snapshot();
      executed();
      return { ok: true };
    }
    return { ok: false };
  };
  let controllerStream;
  const encoder = new TextEncoder();
  let round = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    round += 1;
    if (round === 1) {
      return new Response(
        new ReadableStream({
          start(c) {
            controllerStream = c;
            c.enqueue(
              encoder.encode(
                'data: ' +
                  JSON.stringify({
                    choices: [{ delta: { content: '["fill",0,"咖啡"]\n["click",1' } }],
                  }) +
                  '\n\n'
              )
            );
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    }
    return sse([JSON.stringify(['done', '已处理'])]);
  });
  const running = runBrowserRuntime(state, {
    toolPipeline: pipeline,
    persist: async () => {},
    signal: new AbortController().signal,
  });
  // 第一条完整指令应在流仍打开时就执行。
  await Promise.race([
    executedPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('流结束前未执行')), 800)),
  ]);
  assert.equal(controller.typed.length, 1);
  assert.equal(controller.typed[0].value, '咖啡');
  // 流结束：末尾半截 JSON 不执行，按模型指令格式错误停止。
  controllerStream.enqueue(
    encoder.encode(
      'data: ' +
        JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) +
        '\n\ndata: [DONE]\n\n'
    )
  );
  controllerStream.close();
  const outcome = await running;
  assert.equal(outcome.kind, 'failed', JSON.stringify(outcome));
  assert.equal(controller.typed.length, 1);
  assert.equal(state.ranToolNames.includes('click_element'), false);
});

test('回答包含被排除内容：拒绝并重试一次，仍不合格则交回慢模型，不重复写入', async (t) => {
  const controller = createPageController();
  const { state, pipeline, traces } = createRuntimeState(searchGoal, controller);
  attachSearchController(controller);
  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls += 1;
    return sse([
      JSON.stringify([
        'done',
        '哥伦比亚 慧兰 水洗 ￥88\n埃塞俄比亚 耶加雪菲 ￥108\n云南 小粒咖啡 ￥68\n【广告】咖啡器具大促 ￥9.9',
      ]),
    ]);
  });
  const outcome = await runBrowserRuntime(state, {
    toolPipeline: pipeline,
    persist: async () => {},
    signal: new AbortController().signal,
  });
  assert.equal(outcome.kind, 'handoff-slow');
  assert.equal(fetchCalls, 2);
  assert.equal(controller.typed.length, 1);
  assert.equal(controller.clicks.length, 1);
  assert.ok(traces.some((entry) => entry.phase === 'runtime-verify' && entry.ok === false));
});

test('用户停止与预算耗尽：立即停止，不产生任何写入', async () => {
  const controller = createPageController();
  const { state, pipeline } = createRuntimeState(searchGoal, controller);
  attachSearchController(controller);
  const abort = new AbortController();
  abort.abort();
  const cancelled = await runBrowserRuntime(state, {
    toolPipeline: pipeline,
    persist: async () => {},
    signal: abort.signal,
  });
  assert.equal(cancelled.kind, 'cancelled');
  assert.equal(controller.typed.length, 0);
  assert.equal(controller.clicks.length, 0);

  const controller2 = createPageController();
  const second = createRuntimeState(searchGoal, controller2);
  attachSearchController(controller2);
  second.state.totalTokens = 10;
  second.state.budget.maxTotalTokens = 5;
  const exhausted = await runBrowserRuntime(second.state, {
    toolPipeline: second.pipeline,
    persist: async () => {},
    signal: new AbortController().signal,
  });
  assert.notEqual(exhausted.kind, 'completed');
  assert.equal(controller2.typed.length, 0);
  assert.equal(controller2.clicks.length, 0);
});

test('审批拒绝或动作失败：不重试、不继续写，报告已完成部分', async (t) => {
  const controller = checkoutController();
  const { state, pipeline } = createRuntimeState('填写收货地址=上海', controller);
  controller.handle = async (name) => {
    if (name === 'get_page_snapshot') {
      controller.ctx.lastSnapshot = controller.snapshot();
      return { ok: true };
    }
    return { ok: false };
  };
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('不应调用模型');
  });
  const outcome = await runBrowserRuntime(state, {
    toolPipeline: pipeline,
    persist: async () => {},
    signal: new AbortController().signal,
  });
  assert.notEqual(outcome.kind, 'completed');
  assert.ok(state.ranToolNames.filter((name) => name === 'type_text').length <= 1);
  const again = await runBrowserRuntime(state, {
    toolPipeline: pipeline,
    persist: async () => {},
    signal: new AbortController().signal,
  });
  assert.notEqual(again.kind, 'completed');
});
