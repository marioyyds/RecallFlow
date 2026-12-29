import test from 'node:test';
import assert from 'node:assert/strict';
import { planFill, runFastFill } from '../lib/application/agent/fast-fill.ts';

const field = { tag: 'input', label: '姓名', ref: 'rf-1', valuePresent: false };
const fields = [field, { ...field, label: '城市', ref: 'rf-2' }];
const command = '/fast 姓名=张三；城市=上海';

test('模拟 SSE 字段匹配，限制请求、复查快照、拒绝无效结果', async t => {
  let response;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    requests.push(JSON.parse(init.body));
    if (response === '429') return new Response('quota', { status: 429 });
    const choice = { delta: { content: response }, finish_reason: response === '[0,1] ' ? 'length' : 'stop' };
    return new Response('data: ' + JSON.stringify({ choices: [choice], usage: { total_tokens: 97 } }) + '\n\ndata: [DONE]\n\n');
  });
  async function simulate(output, changed = false, instruction = '/fast-ai 姓名=张三；所在地=上海') {
    response = output;
    requests.length = 0;
    const writes = [];
    const state = { instruction, messages: [], ctx: {}, succeededToolNames: [], totalTokens: 0,
      settings: { baseUrl: 'https://mock.invalid', model: 'deepseek-chat', apiKey: 'mock' },
      emit() {}, trace() {}, tools: ['get_page_snapshot', 'type_text'].map(name => ({ function: { name } })) };
    const pipeline = { async process({ toolCalls: [call] }) {
      if (call.name === 'get_page_snapshot') {
        const elements = changed && state.ctx.lastSnapshot ? fields.slice(1) : fields;
        state.ctx.lastSnapshot = { elements };
      } else writes.push(call.args.value);
      state.succeededToolNames.push(call.name);
      return { kind: 'continue' };
    } };
    await runFastFill(state, pipeline, async () => {}, new AbortController().signal);
    return writes;
  }
  assert.deepEqual(await simulate('[0,1]'), ['张三', '上海']);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].max_tokens, 64);
  assert.doesNotMatch(JSON.stringify(requests[0]), /张三|上海|rf-1|tools/);
  for (const output of ['[0,0]', '[1,0]', '[0,1] ', '[0,99]', '429', 'oops']) {
    assert.deepEqual(await simulate(output), []);
    assert.equal(requests.length, 1);
  }
  assert.deepEqual(await simulate('[0,1]', true), []);
  assert.deepEqual(await simulate('', false, command.replace('/fast', '/fast-ai')), ['张三', '上海']);
  assert.equal(requests.length, 0);
});
test('快填只允许唯一空字段，整批预检', () => {
  assert.deepEqual(planFill(command, fields).map(a => a.value), ['张三', '上海']);
  for (const bad of [fields.slice(0, 1), [...fields, field],
    ...[{ valuePresent: true }, { disabled: true }, { type: 'password' }]
      .map(change => [{ ...field, ...change }, fields[1]])]) {
    assert.deepEqual(planFill(command, bad), []);
  }
  assert.deepEqual(planFill('/fast 姓名=a;姓名=b', fields), []);
});

test('快填复用工具管线，失败停止，不再写下一个字段', async () => {
  for (const fail of [true, false]) {
    const calls = [];
    const state = { instruction: command, messages: [], ctx: {}, succeededToolNames: [],
      tools: ['get_page_snapshot', 'type_text'].map(name => ({ function: { name } })) };
    const pipeline = { async process({ toolCalls: [call] }) {
      calls.push(call.name);
      if (call.name === 'get_page_snapshot') state.ctx.lastSnapshot = { elements: fields };
      else {
        assert.equal(call.args.fastEmptyOnly, true);
        if (fail) return { kind: 'continue' };
      }
      state.succeededToolNames.push(call.name);
      return { kind: 'continue' };
    } };
    const result = await runFastFill(state, pipeline, async () => {}, new AbortController().signal);
    if (fail) assert.match(result, /已确认写入 0/);
    else assert.equal(result, 2);
    assert.equal(calls.length, fail ? 2 : 3);
  }
});
