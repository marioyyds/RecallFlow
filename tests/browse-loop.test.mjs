import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBrowse, runBrowse } from '../lib/application/agent/browse-loop.ts';
import { historicalRef, makeGrounder, operationFor } from '../lib/application/agent/browse-grounding.ts';
import { evidenceFromSnapshot } from '../lib/application/agent/trace-graph.ts';
import { JEV_SETTINGS_DEFAULTS } from '../lib/shared/settings.ts';
import { targetIdentity } from '../lib/shared/browse-target.ts';

const button = { ref: 'rf-2', tag: 'button', label: '搜索', targetRevision: 0 };
const field = { ref: 'rf-1', tag: 'input', label: '搜索', valuePresent: false, targetRevision: 0 };
const page = { documentTime: 12, url: 'https://example.org/list', elements: [field, button], text: '商城' };
const signal = new AbortController().signal;
const stateFor = instruction => ({ instruction, ctx: {}, trace() {}, emit() {}, totalTokens: 0,
  settings: { baseUrl: 'https://mock.invalid', model: 'deepseek-chat', apiKey: 'mock' } });

test('本地协议拒绝多余动作、危险按钮和空指令', () => {
  assert.equal(parseBrowse('搜索 咖啡；选 类别=饮品').length, 3);
  assert.deepEqual(parseBrowse('搜索 a；搜索 b；点 查询'), []);
  assert.deepEqual(parseBrowse('填 地址='), []);
  for (const label of ['提交订单', 'Delete', '发布']) assert.equal(operationFor({ ...button, label }), undefined);
  assert.notEqual(targetIdentity(12, page.url, button), targetIdentity(12, page.url, { ...button, targetRevision: 2 }));
});

test('TraceGraph 只使用已验证且低风险、目标唯一的当前页面边', () => {
  const { atomSignature } = evidenceFromSnapshot(page);
  const edge = { id: '1', status: 'verified', from: atomSignature.split('#')[0],
    provenance: { verifiedAt: Date.now(), ttlMs: 60000, siteKey: 'example.org' }, phiMinus: [],
    fromSignatures: [atomSignature], r: 'low', action: { tool: 'click_element', risk: 'low' },
    s: { semanticAnchor: { name: '搜索', role: 'button' } }, purpose: ['查商品'] };
  const graph = { siteKey: 'example.org', l1: { edges: [edge] } };
  assert.equal(historicalRef(graph, page, 'click', '查商品'), button.ref);
  assert.equal(historicalRef(graph, page, 'click', '退货'), undefined);
  edge.provenance.ttlMs = 0;
  assert.equal(historicalRef(graph, page, 'click', '查商品'), undefined);
  edge.provenance.ttlMs = 60000;
  edge.r = 'high';
  assert.equal(historicalRef(graph, page, 'click', '查商品'), undefined);
  edge.r = 'low';
  edge.status = 'candidate';
  assert.equal(historicalRef(graph, page, 'click', '查商品'), undefined);
});

test('JEV 只接收目标问题，单次调用，歧义和低分拒绝', async t => {
  const s = stateFor('/browse-jev 点 查找');
  s.settings.jev = { ...JEV_SETTINGS_DEFAULTS, enabled: true, shadowMode: false, apiKey: 'mock', baseUrl: 'https://mock.invalid' };
  let calls = 0, confidence = .96;
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    calls++;
    const body = JSON.parse(init.body);
    assert.deepEqual(Object.keys(body.questions), ['target']);
    assert.equal(body.state.operation, 'click');
    return Response.json({ model: 'mock', answers: { target: { type: 'choice', choice: 'T0', confidence } },
      usage: { input_tokens: 5, output_tokens: 1 } });
  });
  const resolve = makeGrounder(s, signal, true);
  assert.equal(await resolve({ ...page, elements: [button, button] }, 'click', '搜索'), undefined);
  assert.equal(calls, 0);
  assert.equal(await resolve(page, 'click', '查找'), button);
  assert.equal(await resolve(page, 'click', '查找'), undefined);
  assert.equal(calls, 1);
  confidence = .4;
  assert.equal(await makeGrounder(s, signal, true)(page, 'click', '查找'), undefined);
  assert.equal(s.totalTokens, 12);
});

test('流式填入先于响应结束，目标变化后不得执行过期点击', async t => {
  const state = stateFor('/browse-ai 搜索咖啡');
  const calls = [];
  let controller;
  const chunk = (content, finish_reason = null) => new TextEncoder().encode(
    'data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason }] }) + '\n\n');
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    assert.equal(JSON.parse(init.body).max_tokens, 260);
    return new Response(new ReadableStream({ start(c) {
      controller = c;
      c.enqueue(chunk('["fill",0,'));
      c.enqueue(chunk('"咖啡"]\n'));
    } }));
  });
  const result = await runBrowse(state, async name => {
    calls.push(name);
    if (name === 'get_page_snapshot') state.ctx.lastSnapshot = page;
    if (name === 'type_text') {
      state.ctx.lastSnapshot = { ...page, elements: [{ ...field, valuePresent: true }, { ...button, targetRevision: 1 }] };
      controller.enqueue(chunk('["click",1]', 'stop'));
      controller.close();
    }
    return 'ok';
  }, signal);
  assert.match(result.error, /目标已变化/);
  assert.deepEqual(calls, ['get_page_snapshot', 'type_text']);
});
