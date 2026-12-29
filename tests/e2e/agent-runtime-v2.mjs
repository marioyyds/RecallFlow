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
const bodies = [];
let lastCompactBody = null;
let lastCompactText = '';

function resetCounters() {
  counters = { total: 0, compact: 0, slow: 0, classify: 0, tokens: 0 };
  bodies.length = 0;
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
  req.on('end', () => {
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {
      res.writeHead(400);
      res.end('bad json');
      return;
    }
    counters.total += 1;
    bodies.push(body);
    const messages = Array.isArray(body.messages) ? body.messages : [];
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

  // ---- 新默认路径：无前缀、真实扩展面板输入 ----
  await configureSettings(ctx, { ...baseOverrides, browserRuntimeV2: true });
  {
    const page = await openFixturePage(ctx, '/search');
    resetCounters();
    mode = 'v2';
    const startedAt = Date.now();
    await sendInstruction(page, GOAL);
    await page.waitForFunction(
      () => window.__searched === 1 && window.__renderedCount === 5,
      null,
      { timeout: 20000 }
    );
    await waitForRunEnd(page, 20000);
    const elapsedMs = Date.now() - startedAt;
    const panelText = await page.locator(PANEL + ' .panel').innerText();
    for (const token of EXPECTED) {
      assert.ok(panelText.includes(token), '面板最终回答缺少 ' + token);
    }
    assert.ok(!panelText.includes(AD_TOKEN), '最终回答不应包含被排除的广告');
    assert.equal(await page.evaluate(() => window.__lastQuery), '咖啡');
    assert.equal(counters.compact, 1, '默认路径应只调用一次紧凑模型回答');
    assert.equal(counters.slow, 0, '默认路径不应退回慢模型');
    assert.equal(counters.classify, 0, '关键词高置信度不应调用意图分类模型');
    assert.equal(counters.total, 1, '总模型请求应只有一次');
    assert.equal(lastCompactBody && lastCompactBody.max_tokens, 260);
    assert.equal(lastCompactBody && lastCompactBody.tools, undefined);
    const status = await page.evaluate(() => document.title);
    results.v2 = {
      calls: counters.total,
      compactCalls: counters.compact,
      slowCalls: counters.slow,
      classifyCalls: counters.classify,
      elapsedMs,
      searched: await page.evaluate(() => window.__searched),
      rendered: await page.evaluate(() => window.__renderedCount),
      finalAnswerCorrect: true,
      pageTitle: status,
      snapshotRequests: bodies.filter((b) => JSON.stringify(b).includes('"max_tokens":260')).length,
    };
    console.log('OK 默认路径（无前缀）', JSON.stringify(results.v2));
    await page.close();
  }

  // ---- 旧路径对照（回滚开关）：同一夹具、同一目标与断言，脚本化慢模型 ----
  await configureSettings(ctx, { ...baseOverrides, browserRuntimeV2: false });
  {
    const page = await openFixturePage(ctx, '/search');
    resetCounters();
    mode = 'legacy';
    const startedAt = Date.now();
    await sendInstruction(page, GOAL);
    await page.waitForFunction(
      () => window.__searched === 1 && window.__renderedCount === 5,
      null,
      { timeout: 30000 }
    );
    await waitForRunEnd(page, 30000);
    const elapsedMs = Date.now() - startedAt;
    const panelText = await page.locator(PANEL + ' .panel').innerText();
    for (const token of EXPECTED) {
      assert.ok(panelText.includes(token), '旧路径面板最终回答缺少 ' + token);
    }
    results.legacy = {
      calls: counters.total,
      compactCalls: counters.compact,
      slowCalls: counters.slow,
      classifyCalls: counters.classify,
      elapsedMs,
      searched: await page.evaluate(() => window.__searched),
      rendered: await page.evaluate(() => window.__renderedCount),
      finalAnswerCorrect: true,
    };
    console.log('OK 旧路径对照', JSON.stringify(results.legacy));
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
    samples: 1,
    goals: {
      checked: ['真实 DOM: __searched===1, __renderedCount===5', '最终面板回答含三款标题与价格', '不含被排除广告'],
    },
    results,
  };
  const out = path.resolve('experiments/turn-reduction/results/agent-runtime-v2-ab.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  console.log('A/B 报告已写入', out);
} finally {
  mock.close();
  if (ctx) await closeExtension(ctx);
}
