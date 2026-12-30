// 默认浏览器运行时 v2 的离线 Chromium 验收 + 同运行时 A/B。
// 所有请求只连本地回环模拟模型；不读取真实密钥，不访问外部服务。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  launchExtension,
  closeExtension,
  configureSettings,
  createFreshPanelSession,
  openFixturePage,
  sendInstruction,
  waitForRunEnd,
  PANEL,
} from './helpers.mjs';

const GOAL = '搜索咖啡，排除广告，按页面顺序列出前三款商品的标题和价格';
const EXPECTED = ['哥伦比亚', '￥88', '耶加雪菲', '￥108', '云南', '￥68'];
const AD_TOKEN = '咖啡器具大促';

let mode = 'v2';
let counters = { total: 0, compact: 0, slow: 0, classify: 0, tokens: 0 };
const samples = Number(process.env.RF_AB_SAMPLES ?? 1);
const delayMs = Number(process.env.RF_AB_DELAY_MS ?? 0);
assert.ok(Number.isInteger(samples) && samples >= 1 && samples <= 50);
assert.ok(Number.isInteger(delayMs) && delayMs >= 0 && delayMs <= 3000);
const runs = { v2: [], legacy: [] };
function summarize(rows) {
  const sorted = rows.map(r => r.elapsedMs).sort((a,b) => a-b);
  const percentile = p => sorted[Math.ceil(p * sorted.length)-1];
  return {
    p50Ms: percentile(0.5), p95Ms: percentile(0.95),
    meanCalls: rows.reduce((n,r) => n + r.calls, 0) / rows.length,
    runs: rows,
  };
}
let lastCompactBody = null;
let lastCompactText = '';

function resetCounters() {
  counters = { total: 0, compact: 0, slow: 0, classify: 0, tokens: 0 };

  lastCompactBody = null;
  lastCompactText = '';
}

function answerFromText(text) {
  // 夹具页的快照正文可能把列表内部元素拼成一行；逐段取「价格前的标题/航班信息」。
  const raw = String(text || '');
  const items = [];
  let cursor = 0;
  for (const match of raw.matchAll(/[￥¥]\s*\d+(?:\.\d+)?/g)) {
    const index = match.index ?? 0;
    const before = raw.slice(cursor, index);
    cursor = index + match[0].length;
    const price = match[0].replace(/\s+/g, '');
    const tail = before.slice(-60).replace(/\s+/g, ' ').trim();
    if (!tail || tail.includes('广告')) continue;
    let title = '';
    const flight = /(\d{1,2}:\d{2}\s*起飞[^￥¥]*)$/.exec(tail);
    if (flight) {
      title = '航班 ' + flight[1].trim();
    } else {
      title = tail
        .replace(/^.*?(?:尚未检索。|站内搜索|搜索)\s*/, '')
        .replace(/^[\s:：,，]+/, '')
        .trim();
    }
    if (!title) continue;
    const line = title + ' ' + price;
    if (!items.includes(line)) items.push(line);
  }
  const answer = items
    .slice(0, 3)
    .map((line, index) => index + 1 + '. ' + line)
    .join('\n');
  return answer || '当前观察中没有可列出的结果。';
}

function sseContent(res, lines, totalTokens = 120) {
  const chunks = lines.map((line) => ({
    choices: [{ delta: { content: line + '\n' } }],
  }));
  chunks.push({
    choices: [{ finish_reason: 'stop', delta: {} }],
    usage: { total_tokens: totalTokens },
  });
  for (const chunk of chunks) res.write('data: ' + JSON.stringify(chunk) + '\n\n');
  res.end('data: [DONE]\n\n');
}

function sseToolCall(res, name, args) {
  res.write(
    'data: ' +
      JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_' + Math.random().toString(36).slice(2, 8),
                  type: 'function',
                  function: { name, arguments: JSON.stringify(args) },
                },
              ],
            },
          },
        ],
      }) +
      '\n\n'
  );
  res.write(
    'data: ' +
      JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { total_tokens: 100 } }) +
      '\n\n'
  );
  res.end('data: [DONE]\n\n');
}

function toolResults(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => m && m.role === 'tool' && typeof m.content === 'string')
    .map((m) => m.content);
}

function assistantToolSteps(messages) {
  return (Array.isArray(messages) ? messages : []).filter(
    (m) => m && m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length
  ).length;
}

function localDateOffset(days) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  const pad = (value) => String(value).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

function flightPage(depdate) {
  const filler = '筛选条件 价格区间 航空公司 起飞时段 中转次数 舱位等级 机型大小 退改签规则 '.repeat(70);
  return (
    '<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>成都到上海机票</title></head><body>' +
    '<header>航班查询 首页 订单 客服</header>' +
    '<main id="content">' +
    '<div class="filters">' + filler + '</div>' +
    '<section class="flights">' +
    '<div class="flight">成都 上海 航班 08:00 起飞 10:20 到达 经济舱 ￥880</div>' +
    '<div class="flight">成都 上海 航班 12:30 起飞 15:00 到达 经济舱 ￥960</div>' +
    '<div class="flight">成都 上海 航班 19:00 起飞 21:30 到达 经济舱 ￥1020</div>' +
    '</section>' +
    '<div class="date">查询日期 ' + depdate + ' 成都飞上海 机票</div>' +
    '</main></body></html>'
  );
}

const mock = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/long-page') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>长页补读</title><main><p>春季 票号 A17</p>
      ${'<p>展览介绍与开放时间，参观路线见入口标牌。</p>'.repeat(280)}
      <p>银杏林 票号 Z94</p></main><button type="button" onclick="window.clicked=true">下一页</button>`);
    return;
  }
  if (req.method === 'GET' && req.url === '/pages') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>分页测试</title><main>第1页 春季</main>
      <button type="button">下一页</button><script>
        window.moves = 0;
        document.querySelector('button').onclick = () => {
          const n = ++window.moves;
          history.pushState(null, '', '?page=' + (n+1));
          setTimeout(() => {
            document.querySelector('main').textContent = ['第2页 夏季','第3页 银杏林','第4页 冬季'][n-1];
          }, 350);
        };
      </script>`);
    return;
  }
  if (req.method === 'GET' && String(req.url || '').startsWith('/flights')) {
    const depdate = new URL(req.url, 'http://127.0.0.1').searchParams.get('depdate') || '';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(flightPage(depdate));
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  let raw = '';
  req.on('data', (chunk) => {
    raw += chunk;
  });
  req.on('end', async () => {
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {
      res.writeHead(400);
      res.end('bad json');
      return;
    }
    counters.total += 1;
    if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (body.model === 'mock-checklist' && body.max_tokens === 128 && !body.tools) {
      sseContent(res, ['[1,2]']);
      return;
    }
    const lastUser = [...messages].reverse().find((m) => m && m.role === 'user');
    const lastContent = lastUser && typeof lastUser.content === 'string' ? lastUser.content : '';
    let parsedCompact = null;
    if (lastContent.startsWith('{')) {
      try {
        const candidate = JSON.parse(lastContent);
        if (candidate && candidate.goal && Array.isArray(candidate.controls)) parsedCompact = candidate;
      } catch {}
    }
    // 1) 紧凑模型请求
    if (parsedCompact) {
      counters.compact += 1;
      lastCompactBody = body;
      lastCompactText = String(parsedCompact.text || '');
      const answer = answerFromText(parsedCompact.text);
      sseContent(res, [JSON.stringify(['done', answer])], 90);
      return;
    }
    // 2) 慢模型（legacy 对照：脚本化 tool calls）
    if (Array.isArray(body.tools) && body.tools.length && mode === 'legacy') {
      counters.slow += 1;
      const step = assistantToolSteps(messages);
      if (step === 0) {
        sseToolCall(res, 'type_text', { role: 'textbox', name: '站内搜索', value: '咖啡' });
      } else if (step === 1) {
        sseToolCall(res, 'click_element', { role: 'button', name: '搜索' });
      } else if (step === 2) {
        sseToolCall(res, 'read_current_page', {});
      } else {
        const results = toolResults(messages);
        const last = results[results.length - 1] || '';
        sseToolCall(res, 'complete_task', { summary: answerFromText(last) || '搜索完成' });
      }
      return;
    }
    // 3) 意图分类（测试里默认关闭 force，但保持兼容）
    counters.classify += 1;
    sseContent(res, ['{"intent":"browser","confidence":0.96,"reason":"本地模拟分类"}'], 40);
  });
});
await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
const baseUrl = 'http://127.0.0.1:' + mock.address().port;

const results = {};
let ctx;
try {
  ctx = await launchExtension();
  const baseOverrides = {
    baseUrl,
    intentLlmAlways: false,
    jev: { enabled: false },
    verifierEnabled: false,
  };

  // Alternate order to distribute warm-up effects across both paths.
  for (let i = 0; i < samples; i++) {
    for (const variant of i % 2 ? ['legacy', 'v2'] : ['v2', 'legacy']) {
      await createFreshPanelSession(ctx);
      mode = variant;
      await configureSettings(ctx, { ...baseOverrides, browserRuntimeV2: mode === 'v2' });
      const page = await openFixturePage(ctx, '/search');
      resetCounters();
      await page.evaluate(() => {
        window.__inputStart = performance.now();
        document.addEventListener('input', e => {
          if (e.target.value === '咖啡') window.__queryMs ??= performance.now() - window.__inputStart;
        }, true);
      });
      const startedAt = performance.now();
      await sendInstruction(page, GOAL);
      await page.waitForFunction(() => window.__searched === 1 && window.__renderedCount === 5,
        null, { timeout: 30000 });
      await waitForRunEnd(page, 30000);
      const elapsedMs = Math.round(performance.now() - startedAt);
      const panelText = await page.locator(PANEL + ' .panel').innerText();
      let offset = 0;
      for (const token of EXPECTED) {
        const index = panelText.indexOf(token, offset);
        assert.ok(index >= 0, mode + ' 回答缺少或顺序错误 ' + token);
        offset = index + token.length;
      }
      assert.ok(!panelText.includes(AD_TOKEN), '最终回答不应包含被排除的广告');
      const dom = await page.evaluate(() => ({
        searched: window.__searched, rendered: window.__renderedCount,
        query: window.__lastQuery, queryInputMs: window.__queryMs,
      }));
      assert.equal(dom.query, '咖啡');
      assert.equal(dom.searched, 1);
      assert.equal(dom.rendered, 5);
      assert.ok(Number.isFinite(dom.queryInputMs));
      if (mode === 'v2') {
        assert.equal(counters.total, 0, '结构显式的有序列表应从当前页面直接作答');
      } else {
        assert.equal(counters.slow, 4);
        assert.equal(counters.total, 4);
      }
      const row = {
        calls: counters.total, compactCalls: counters.compact, slowCalls: counters.slow,
        classifyCalls: counters.classify, elapsedMs, ...dom, finalAnswerCorrect: true,
      };
      runs[mode].push(row);
      results[mode] = row;
      console.log('OK', mode, i + 1, JSON.stringify(row));
      await page.close();
    }
  }

  // Same content and goal without the list role: the compact fallback must still work.
  await createFreshPanelSession(ctx);
  await configureSettings(ctx, { ...baseOverrides, browserRuntimeV2: true });
  {
    const page = await openFixturePage(ctx, '/search');
    await page.evaluate(() => document.querySelector('#results').removeAttribute('role'));
    resetCounters();
    mode = 'v2';
    const start = performance.now();
    await sendInstruction(page, GOAL);
    await page.waitForFunction(() => document.querySelector('#__kb-ai-host')?.shadowRoot?.textContent?.includes('￥68'));
    await waitForRunEnd(page, 30000);
    const elapsedMs = Math.round(performance.now() - start);
    const answer = await page.locator(PANEL + ' .panel').innerText();
    assert.ok(EXPECTED.every((term) => answer.includes(term)) && !answer.includes(AD_TOKEN));
    assert.equal(counters.total, 1);
    assert.equal(counters.compact, 1);
    assert.equal(await page.evaluate(() => window.__searched), 1);
    results.unstructured = { calls: counters.total, elapsedMs, finalAnswerCorrect: true };
    console.log('OK 非结构化搜索回退', JSON.stringify(results.unstructured));
    await page.close();
  }

  // Exercise the opt-in planner separately so it cannot affect the A/B baseline.
  await createFreshPanelSession(ctx);
  await configureSettings(ctx, {
    ...baseOverrides, browserRuntimeV2: true, browserChecklist: true,
    browserFastModel: 'mock-fast', browserPlannerModel: 'mock-checklist',
  });
  {
    const page = await openFixturePage(ctx, '/search');
    // Removing the semantic list structure must keep the model fallback available.
    await page.evaluate(() => document.querySelector('#results').removeAttribute('role'));
    resetCounters();
    mode = 'v2';
    await sendInstruction(page, GOAL);
    await page.waitForFunction(() => window.__searched === 1 && window.__renderedCount === 5);
    await waitForRunEnd(page, 30000);
    assert.equal(lastCompactBody.model, 'mock-fast');
    assert.equal(lastCompactBody.max_tokens, 260);
    assert.equal(lastCompactBody.tools, undefined);
    assert.equal(counters.total, 2);
    assert.equal(counters.classify, 0);
    const checklist = JSON.parse(lastCompactBody.messages.at(-1).content).verificationChecklist;
    results.planner = { calls: counters.total, used: Boolean(checklist) };
    if (checklist) assert.deepEqual(checklist, GOAL.split('，').slice(1));
    console.log('OK 后台只读规划与独立模型配置', JSON.stringify(results.planner));
    await page.close();
  }

  // ---- 默认路径多字段表单：本地零模型、只改指定字段、不提交 ----
  await configureSettings(ctx, { ...baseOverrides, browserRuntimeV2: true });
  {
    const page = await openFixturePage(ctx, '/checkout');
    resetCounters();
    mode = 'v2';
    const formGoal = '选择商品为埃塞俄比亚 耶加雪菲，填写收货地址=上海';
    await sendInstruction(page, formGoal);
    await page.waitForFunction(
      () =>
        document.querySelector('#product').value === 'coffee-b' &&
        document.querySelector('#addr').value === '上海',
      null,
      { timeout: 15000 }
    );
    await waitForRunEnd(page, 15000);
    assert.equal(await page.evaluate(() => document.querySelector('#qty').value), '1', '未授权的数量不得改动');
    assert.equal(await page.evaluate(() => window.__submits), 0, '未授权不得提交');
    assert.equal(counters.total, 0, '确定性表单任务不应调用模型');
    results.formV2 = {
      calls: counters.total,
      quantityUnchanged: true,
      submitted: false,
      product: await page.evaluate(() => document.querySelector('#product').value),
      address: await page.evaluate(() => document.querySelector('#addr').value),
    };
    console.log('OK 默认路径表单（零模型、未授权不提交）', JSON.stringify(results.formV2));
    await page.close();
  }

  // ---- 动态页面：输入后按钮改名，过期点击不得执行 ----
  {
    const page = await openFixturePage(ctx, '/search');
    resetCounters();
    mode = 'v2';
    await page.evaluate(() => {
      document.querySelector('#site-search').addEventListener('input', () => {
        document.querySelector('#go').setAttribute('aria-label', '删除');
      });
    });
    await sendInstruction(page, GOAL);
    await page.waitForFunction(
      () => document.querySelector('#__kb-ai-host')?.shadowRoot?.textContent?.includes('未自动重试'),
      null,
      { timeout: 15000 }
    );
    await waitForRunEnd(page, 15000);
    assert.equal(await page.evaluate(() => window.__searched), 0, '改名后的按钮不得被过期动作点击');
    results.staleTargetV2 = { searched: 0, blocked: true };
    console.log('OK 动态页面：按钮改名后过期点击被拒绝');
    await page.close();
  }

  {
    const targets = [['冬季', 4], ['夏季', 2], ['银杏林', 3]];
    async function measureScan(items) {
      await createFreshPanelSession(ctx);
      const page = await ctx.newPage();
      await page.goto(baseUrl + '/pages');
      resetCounters();
      const start = performance.now();
      await sendInstruction(page, '逐页查找' + items.map(([word]) => '「' + word + '」').join('、') + '，最多4页');
      await page.waitForFunction(
        count => window.moves === count && document.querySelector('#__kb-ai-host')?.shadowRoot?.textContent?.includes('页面摘录'),
        Math.max(...items.map(([,n]) => n)) - 1, { timeout: 15000 }
      );
      await waitForRunEnd(page, 20000);
      const elapsedMs = Math.round(performance.now() - start);
      const panel = await page.locator(PANEL + ' .panel').innerText();
      let offset = 0;
      for (const [word, number] of items) {
        const pos = panel.indexOf('在第 ' + number + ' 页找到「' + word + '」', offset);
        assert.ok(pos >= offset, panel.slice(-400));
        offset = pos + 1;
      }
      const moves = await page.evaluate(() => window.moves);
      assert.equal(moves, Math.max(...items.map(([,n]) => n)) - 1);
      assert.equal(counters.total, 0);
      await page.close();
      return { moves, elapsedMs, calls: counters.total };
    }
    const separate = [];
    for (const item of targets) separate.push(await measureScan([item]));
    const combined = await measureScan(targets);
    results.pageScan = { targets, separate, combined };
    console.log('OK 多目标逐页查找', JSON.stringify(results.pageScan));
    await createFreshPanelSession(ctx);
    const page = await ctx.newPage();
    await page.goto(baseUrl + '/long-page');
    resetCounters();
    await sendInstruction(page, '逐页查找「春季」、「银杏林」，最多2页');
    await page.waitForFunction(() => {
      const panel = document.querySelector('#__kb-ai-host')?.shadowRoot?.textContent || '';
      return panel.includes('Z94') || panel.includes('未找到') || panel.includes('已停止');
    }, null, { timeout: 15000 });
    await waitForRunEnd(page, 20000);
    const answer = await page.locator(PANEL + ' .panel').innerText();
    assert.ok(answer.includes('在第 1 页找到「春季」') && answer.includes('A17') &&
      answer.includes('在第 1 页找到「银杏林」') && answer.includes('Z94'), answer.slice(-500));
    assert.equal(await page.evaluate(() => Boolean(window.clicked)), false);
    assert.equal(counters.total, 0);
    results.pageScan.longPage = { found: 2, moves: 0, calls: 0 };
    console.log('OK 长页首尾证据完整，零翻页');
    await page.close();
  }

  // ---- 密集页面行程查询：明天成都飞上海机票（真实轨迹中曾落到 chat_task） ----
  {
    const depdate = localDateOffset(1);
    const page = await ctx.newPage();
    await page.goto(baseUrl + '/flights?depdate=' + depdate);
    resetCounters();
    mode = 'v2';
    await sendInstruction(page, '查询明天成都飞上海的机票');
    await page.waitForFunction(
      () => document.querySelector('#__kb-ai-host')?.shadowRoot?.textContent?.includes('08:00'),
      null,
      { timeout: 20000 }
    );
    await waitForRunEnd(page, 20000);
    const panelText = await page.locator(PANEL + ' .panel').innerText();
    assert.ok(panelText.includes('08:00') && panelText.includes('￥880'), '航班查询回答缺少页面航班证据');
    assert.equal(counters.classify, 0, '票务自然语言应直接进入浏览器意图，不调用意图模型');
    assert.equal(counters.compact, 1, '密集页面行程查询应只有一次紧凑模型回答');
    assert.ok(lastCompactText.includes('￥880'), '相关文本窗口观察应包含航班列表内容');
    results.flightQueryV2 = {
      calls: counters.total,
      compactCalls: counters.compact,
      classifyCalls: counters.classify,
      depdate,
      observationHasFlights: lastCompactText.includes('￥880'),
      finalAnswerHasEvidence: true,
    };
    console.log('OK 密集页面行程查询（明天成都飞上海）', JSON.stringify(results.flightQueryV2));
    await page.close();
  }

  // ---- 显式零模型命令回归：intent 强制分类也不触发模型分类 ----
  await configureSettings(ctx, { ...baseOverrides, intentLlmAlways: true, browserRuntimeV2: true });
  {
    const page = await openFixturePage(ctx, '/search');
    resetCounters();
    mode = 'v2';
    await sendInstruction(page, '/browse 搜索 咖啡');
    await page.waitForFunction(
      () => window.__searched === 1 && window.__renderedCount === 5,
      null,
      { timeout: 15000 }
    );
    await waitForRunEnd(page, 15000);
    assert.equal(counters.total, 0, '显式 /browse 在 intentLlmAlways=true 时仍必须零模型调用');
    console.log('OK 显式 /browse 零模型调用（intent 强制开启）');
    await page.close();
  }

  const report = {
    generatedAt: new Date().toISOString(),
    fixture: '/search',
    instruction: GOAL,
    mock: 'local HTTP/SSE scripted model (no external requests)',
    samples, delayMs,
    summary: { v2: summarize(runs.v2), legacy: summarize(runs.legacy) },
    goals: {
      checked: ['真实 DOM: __searched===1, __renderedCount===5', '最终面板回答含三款标题与价格', '不含被排除广告'],
    },
    results,
  };
  const suffix = process.env.RF_AB_SMOKE ? '-smoke' : delayMs ? '-' + delayMs + 'ms' : '';
  const out = path.resolve(process.env.RF_AB_SMOKE ? '.e2e-out' : 'experiments/turn-reduction/results', 'agent-runtime-v2-ab' + suffix + '.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  console.log('A/B 报告已写入', out);
} finally {
  mock.close();
  if (ctx) await closeExtension(ctx);
}
