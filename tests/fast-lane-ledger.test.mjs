import test from 'node:test';
import assert from 'node:assert/strict';

import { compactFastLaneMessages } from '../lib/application/agent/fast-lane-ledger.ts';
import { jevDecisionPageText } from '../lib/application/agent/jev-controller.ts';

const observation = {
  url: 'https://example.com/orders?page=2',
  fingerprint: '12ab34cd99ee',
  elementCount: 7,
};

function syntheticExchange(id, name, args, result) {
  return [
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id,
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    { role: 'tool', tool_call_id: id, content: result },
  ];
}

test('快路台账：合成的 assistant/tool 交换被压成一条 user 消息，其余消息原样保留', () => {
  const messages = [
    { role: 'system', content: '初始系统提示' },
    { role: 'user', content: '帮我把订单导出' },
    ...syntheticExchange('jev-observe-1', 'get_page_snapshot', { maxText: 1200 }, '当前页面 DOM 快照：{"elements":[...]}'),
    ...syntheticExchange('jev-action-2', 'click_element', { selector: 'button.export' }, '已点击元素 button；点击后状态：disabled=false'),
    ...syntheticExchange('jev-observe-3', 'get_page_snapshot', { maxText: 1200 }, '当前页面 DOM 快照：{"elements":[...]}'),
    { role: 'system', content: '【内部提示】快路径让位给慢思考：edge-abstain' },
    { role: 'user', content: '反思提示：不要重复点击同一个坐标' },
  ];

  const result = compactFastLaneMessages(messages, 2, observation);

  assert.equal(result.changed, true);
  assert.equal(result.actionCount, 1);
  assert.equal(result.removed, 6);
  assert.equal(messages.length, 5);
  assert.equal(messages[0].content, '初始系统提示');
  assert.equal(messages[1].content, '帮我把订单导出');
  assert.equal(messages[2].role, 'system');
  assert.equal(messages[2].content, '【内部提示】快路径让位给慢思考：edge-abstain');
  assert.equal(messages[3].role, 'user');
  assert.equal(messages[3].content, '反思提示：不要重复点击同一个坐标');
  assert.equal(messages[4].role, 'user');
  const ledger = messages[4].content;
  assert.match(ledger, /快路执行台账/);
  assert.match(ledger, /观察：https:\/\/example\.com\/orders\?page=2 · fp 12ab34cd · 可交互 7/);
  assert.match(ledger, /click_element \(selector="button\.export"\) → 已点击元素 button/);
  assert.doesNotMatch(ledger, /get_page_snapshot/);
  assert.match(ledger, /完整工具输出在 trace/);
  assert.equal(messages.some((m) => m.role === 'tool'), false);
});

test('快路台账：只有观察时也压成一条台账并说明未执行动作', () => {
  const messages = [
    { role: 'user', content: '目标' },
    ...syntheticExchange('jev-observe-1', 'get_page_snapshot', { maxText: 1200 }, '快照内容'),
  ];
  const result = compactFastLaneMessages(messages, 1, observation);
  assert.equal(result.changed, true);
  assert.equal(result.actionCount, 0);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].content, '目标');
  const ledger = messages[1].content;
  assert.match(ledger, /本批仅做了页面观察，未执行动作/);
});

test('快路台账：tool_calls 缺少配对结果或存在孤儿 tool 结果时不压缩（会话不变非法）', () => {
  const dangling = [
    { role: 'user', content: 'x' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'get_page_snapshot', arguments: '{}' } }],
    },
  ];
  const before = JSON.stringify(dangling);
  const r1 = compactFastLaneMessages(dangling, 1, observation);
  assert.equal(r1.changed, false);
  assert.equal(JSON.stringify(dangling), before);

  const orphan = [
    { role: 'user', content: 'x' },
    { role: 'tool', tool_call_id: 'unknown-call', content: '旧结果' },
  ];
  const before2 = JSON.stringify(orphan);
  const r2 = compactFastLaneMessages(orphan, 1, observation);
  assert.equal(r2.changed, false);
  assert.equal(JSON.stringify(orphan), before2);
});

test('快路台账：超过 10 条动作只保留前 10 条并注明剩余数量；长参数值不进入台账', () => {
  const messages = [{ role: 'user', content: '目标' }];
  for (let i = 0; i < 12; i++) {
    messages.push(
      ...syntheticExchange(
        'call-' + i,
        'click_element',
        { selector: 'button.item-' + i, text: '这一段很长很长的输入值不应进入台账' },
        '结果' + i + '\n第二行'
      )
    );
  }
  const result = compactFastLaneMessages(messages, 1, observation);
  assert.equal(result.changed, true);
  assert.equal(result.actionCount, 12);
  assert.equal(messages.length, 2);
  const ledger = messages[1].content;
  assert.equal((ledger.match(/^- click_element /gm) || []).length, 10);
  assert.match(ledger, /另有 2 条动作/);
  assert.match(ledger, /button\.item-0/);
  assert.doesNotMatch(ledger, /不应进入台账/);
  // 结果里的换行被压成单行，不会在台账里产生多行/伪造的新条目。
  assert.ok(!ledger.includes('\n结果0') && ledger.includes('结果0 第二行'));
});

test('快路台账：没有 tool 交换时 messages 完全不变', () => {
  const messages = [{ role: 'user', content: 'a' }, { role: 'system', content: 'b' }];
  const before = JSON.stringify(messages);
  const result = compactFastLaneMessages(messages, 0, observation);
  assert.equal(result.changed, false);
  assert.equal(JSON.stringify(messages), before);
});

test('JEV 输入文本只取当前快照可见文本，不用跨页面的 lastReadFullText', () => {
  const ctx = {
    lastSnapshot: { text: '当前页面的可见文本', fingerprint: 'abc' },
    lastReadFullText: '上一页读过的很长很长的正文，可能已经过期',
    lastEvidence: '上一次动作的回执',
    page: '任务初始页面文本',
  };
  assert.equal(jevDecisionPageText(ctx), '当前页面的可见文本');

  // 当前快照存在但没有文本：返回空串，让 JEV 通过 READ_PAGE 主动读页，而不是喂旧全文。
  assert.equal(
    jevDecisionPageText({
      lastSnapshot: { text: '', fingerprint: 'def' },
      lastReadFullText: '上一页旧全文',
      page: '初始页',
    }),
    ''
  );

  // 还没有任何快照时才退回任务初始文本。
  assert.equal(
    jevDecisionPageText({ lastSnapshot: null, lastReadFullText: '旧全文', page: '初始页' }),
    '初始页'
  );
  assert.equal(jevDecisionPageText({}), '');
});