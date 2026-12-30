import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePageScan, runPageScan } from '../lib/application/agent/page-scan.ts';

const goal = '逐页查找「冬季」、「夏季」、「银杏林」，最多4页';
const page = (n, text) => ({
  documentTime: n, url: 'https://fixture.invalid/' + n, text,
  elements: [{ ref: String(n), tag: 'button', type: 'button', label: '下一页' }],
});
function setup(opts = {}) {
  const pages = ['夏季', '银杏林', '冬季'];
  let i = 0;
  return {
    signal: new AbortController().signal, verified: new Set(), tab: () => 1,
    exhausted: () => false, fingerprint: value => String(value.length) + value.charCodeAt(0),
    trace() {}, checkpoint: async () => {},
    observe: async () => page(i+1, pages[i]),
    click: async (_, el) => {
      assert.equal(el.ref, String(i+1));
      i++;
      return {};
    },
    ...opts,
  };
}

test('多目标解析保留请求顺序，重复词合并，拒绝越界或额外动作', () => {
  assert.deepEqual(parsePageScan('逐页查找「云南」和「上海」、「云南」，最多查看8页'),
    { terms: ['云南','上海'], limit: 8 });
  for (const bad of [goal + '，点击保存', goal.replace('4页','9页'), '逐页查找「  」，最多2页',
    '逐页查找' + Array(9).fill('「甲」').join('、') + '，最多2页']) assert.equal(parsePageScan(bad), undefined);
});

test('逐页减少剩余目标，按请求顺序汇总；断点恢复不重读旧页、不保存正文', async () => {
  const remaining = [];
  let saved;
  const ctx = setup({ trace: e => remaining.push(e.remaining), checkpoint: async () => { saved = new Set(ctx.verified); } });
  const result = await runPageScan(goal, ctx);
  assert.equal(result.kind, 'completed');
  assert.deepEqual(remaining,[2,1,0]);
  assert.deepEqual(result.summary.split('\n').map(s => s.split('。')[0]),
    ['在第 3 页找到「冬季」','在第 1 页找到「夏季」','在第 2 页找到「银杏林」']);
  assert.doesNotMatch([...saved].join(''), /夏季|银杏林/);
  const resumed = await runPageScan(goal, setup({verified: saved, observe: async () => page(3,'冬季'),
    click: async () => assert.fail('不应再次翻页')}));
  assert.equal(resumed.kind, 'completed');
  assert.match(resumed.summary,/第 1 页找到「夏季」/);
  assert.match(resumed.summary,/第 2 页找到「银杏林」/);
});

test('长页按剩余词补读，同页命中立即停止；切换文档不采纳新证据', async () => {
  for (const changed of [true,false]) {
    const queries = [];
    const result = await runPageScan(goal, setup({ observe: async q => {
      queries.push(q);
      return q ? page(changed ? 2 : 1,'冬季 银杏林') : {...page(1,'夏季'), textTruncated:true};
    }}));
    assert.deepEqual(queries,[undefined,'冬季 银杏林']);
    assert.equal(result.kind, changed ? 'failed' : 'completed');
    if (changed) assert.doesNotMatch(result.error,/找到「冬季」。页面摘录/);
  }
});

test('部分命中保留证据，达到页数上限不点击；保存进度时取消也不点击', async () => {
  const ctrl = new AbortController();
  let clicks = 0;
  const ctx = setup({ signal:ctrl.signal, checkpoint:async () => ctrl.abort(), click:async () => { clicks++; return {}; } });
  const result = await runPageScan(goal.replace('4页','1页'), ctx);
  assert.match(result.summary,/未找到「冬季」/);
  assert.match(result.summary,/第 1 页找到「夏季」/);
  assert.equal((await runPageScan(goal,ctx)).kind,'cancelled');
  assert.equal(clicks,0);
});
