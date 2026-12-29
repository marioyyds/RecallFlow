// L1 受控回放实验：真实 Chromium + 真实 RecallFlow 扩展 + 确定性本地页面，
// 只改变“每次慢模型响应带几个工具调用”（1、2、3、全部），动作序列/页面观察/
// 工具执行/成功校验完全相同；慢模型由本地 HTTP 桩按固定延迟回放。
//
// 运行（不产生任何外部 API 费用）：
//   node experiments/turn-reduction/run.mjs --tasks=checkout --ks=1,6 --delays=0,1000 --reps=1 --out=experiments/turn-reduction/results/smoke.json
//
// 依赖 tests/e2e 的夹具页与扩展启动 helper；本脚本不改产品决策代码。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  launchExtension,
  closeExtension,
  configureSettings,
  openPanel,
  readActivePanelSession,
  panelText,
  PANEL,
} from '../../tests/e2e/helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function arg(name, fallback = '') {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : fallback;
}
const TASK_NAMES = arg('tasks', 'checkout').split(',').map((s) => s.trim()).filter(Boolean);
const K_VALUES = arg('ks', '1,all').split(',').map((s) => s.trim()).filter(Boolean);
const DELAYS = arg('delays', '0,1000').split(',').map(Number).filter(Number.isFinite);
const REPS = Math.max(1, Number(arg('reps', '1')) || 1);
const OUT = arg('out', 'experiments/turn-reduction/results.json');
const SLEEP = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** 自己实现新会话创建，带去抖动等待与重试；E2E 场景积累多了之后原 helper 偶发点不到。 */
async function freshPanelSession(context) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const page = await context.newPage();
    try {
      await page.goto('http://127.0.0.1:7802/', { waitUntil: 'domcontentloaded' });
      await openPanel(page);
      await page.waitForTimeout(250);
      const before = await readActivePanelSession(context);
      const oldId = before && before.active ? String(before.active.id || '') : '';
      await page.locator(PANEL + ' .new-session-btn').click({ timeout: 5000 });
      let createdId = '';
      for (let i = 0; i < 100; i += 1) {
        const state = await readActivePanelSession(context);
        createdId = state && state.active ? String(state.active.id || '') : '';
        if (createdId && createdId !== oldId) break;
        await page.waitForTimeout(50);
      }
      if (!createdId || createdId === oldId) throw new Error('active session did not change');
      await page.close();
      return createdId;
    } catch (error) {
      lastError = error;
      try {
        await page.close();
      } catch {}
      await SLEEP(300);
    }
  }
  throw lastError;
}

const TASKS = {
  checkout: {
    urlPath: '/checkout',
    instruction:
      '点击提交订单按钮，完成这个页面的下单：商品选「埃塞俄比亚 耶加雪菲」，数量 2，收货地址填「上海市浦东新区 1 号」，勾选确认后提交订单。',
    actions: [
      { name: 'select_option', args: { selector: '#product', label: '埃塞俄比亚 耶加雪菲' } },
      { name: 'type_text', args: { role: 'textbox', name: '数量', value: '2', clearFirst: true } },
      {
        name: 'type_text',
        args: { role: 'textbox', name: '收货地址', value: '上海市浦东新区 1 号', clearFirst: true },
      },
      { name: 'check_box', args: { role: 'checkbox', name: '我已确认订单信息', checked: true } },
      { name: 'click_element', args: { role: 'button', name: '提交订单' } },
      { name: 'inspect_element', args: { op: 'text', selector: '#done' } },
    ],
    success: () =>
      window.__order &&
      window.__order.product === 'coffee-b' &&
      window.__order.qty === '2' &&
      window.__order.addr === '上海市浦东新区 1 号' &&
      window.__order.agree === true,
  },
  search: {
    urlPath: '/search',
    instruction: '在这个页面的站内搜索里搜「咖啡」，然后把前三条结果的标题和价格告诉我。',
    actions: [
      { name: 'type_text', args: { selector: '#site-search', value: '咖啡', clearFirst: true } },
      { name: 'click_element', args: { selector: '#go' } },
    ],
    success: () =>
      window.__searched > 0 &&
      window.__renderedCount === 5 &&
      document.getElementById('site-search').value === '咖啡',
  },
};

// ---------- 受控慢模型桩：固定延迟 + 按 k 个工具调用分组的流式响应 ----------
let current = null;
let runSeq = 0;

function sseWrite(res, chunks) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  for (const chunk of chunks) res.write('data: ' + JSON.stringify(chunk) + '\n\n');
  res.write('data: [DONE]\n\n');
  res.end();
}

function batchChunks(actions, start, size, runId) {
  const out = [];
  for (let j = 0; j < size; j += 1) {
    const index = start + j;
    const action = actions[index];
    out.push({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: j,
                id: 'exp_' + runId + '_a' + index,
                type: 'function',
                function: { name: action.name, arguments: JSON.stringify(action.args) },
              },
            ],
          },
        },
      ],
    });
  }
  out.push({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
  return out;
}

function finalChunks(marker) {
  return [
    { choices: [{ delta: { content: '实验回放完成；最终状态已达标（' + marker + '）。' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    { usage: { total_tokens: 24 } },
  ];
}

function textOnlyChunks(content) {
  return [
    { choices: [{ delta: { content } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    { usage: { total_tokens: 16 } },
  ];
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && /\/models$/.test(String(req.url || ''))) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ models: [] }));
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(404);
    res.end();
    return;
  }
  let raw = '';
  req.on('data', (c) => {
    raw += c;
  });
  req.on('end', async () => {
    let payload = {};
    try {
      payload = JSON.parse(raw || '{}');
    } catch {}
    if (!current) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'experiment not configured' } }));
      return;
    }
    const config = current;
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const systemText = messages
      .filter((m) => m && m.role === 'system')
      .map((m) => String(m.content || ''))
      .join('\n');
    const kind = /意图路由器/.test(systemText)
      ? 'intent'
      : /任务校验器/.test(systemText)
        ? 'verifier'
        : 'agent';
    const completedIds = new Set();
    for (const message of messages) {
      if (!message || message.role !== 'tool') continue;
      const id = String(message.tool_call_id || '');
      if (id.startsWith('exp_' + config.runId + '_a')) completedIds.add(id);
    }
    const completed = completedIds.size;
    const startedAt = Date.now();
    const entry = {
      at: startedAt,
      kind,
      completedBefore: completed,
      messageCount: messages.length,
      toolMessageCount: messages.filter((m) => m && m.role === 'tool').length,
      roleTail: messages.slice(-3).map((m) => (m && m.role) || ''),
      delayMs: config.delayMs,
      response: '',
      batchSize: 0,
      systemPreview: systemText.slice(0, 40),
    };
    config.requests.push(entry);
    await SLEEP(config.delayMs);
    let chunks;
    if (kind === 'intent') {
      entry.response = 'intent-json';
      chunks = textOnlyChunks(
        JSON.stringify({ intent: 'browser', confidence: 0.99, reason: 'controlled experiment' })
      );
    } else if (kind === 'verifier') {
      entry.response = 'verifier-json';
      chunks = textOnlyChunks(
        JSON.stringify({ ok: true, confidence: 0.99, reason: 'controlled experiment' })
      );
    } else if (completed >= config.actions.length) {
      entry.response = 'final';
      chunks = finalChunks(config.marker);
    } else {
      const start = completed;
      const size = Math.min(config.k, config.actions.length - start);
      entry.response = 'tools';
      entry.batchSize = size;
      entry.toolStart = start;
      chunks = batchChunks(config.actions, start, size, config.runId);
    }
    entry.respondedAt = Date.now();
    try {
      sseWrite(res, chunks);
    } catch (error) {
      entry.writeError = String((error && error.message) || error);
    }
  });
});

async function httpListen(serverInstance) {
  await new Promise((resolve) => serverInstance.listen(0, '127.0.0.1', resolve));
  const address = serverInstance.address();
  return address.port;
}

async function waitForPage(page, predicate, timeoutMs, interval = 50) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (await page.evaluate(predicate)) return { ok: true, at: Date.now() };
    } catch {}
    await SLEEP(interval);
  }
  return { ok: false, at: Date.now() };
}

async function waitForPanelMarker(page, marker, timeoutMs, interval = 100) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const text = await panelText(page, '.p-body');
      if (String(text || '').includes(marker)) return { ok: true, at: Date.now() };
    } catch {}
    await SLEEP(interval);
  }
  return { ok: false, at: Date.now() };
}

function kLabel(k, n) {
  return k === 'all' ? n : Math.max(1, Math.min(n, Number(k) || 1));
}

async function main() {
  const llmPort = await httpListen(server);
  const absoluteOut = path.isAbsolute(OUT) ? OUT : path.join(ROOT, OUT);
  const writeOut = () => {
    fs.mkdirSync(path.dirname(absoluteOut), { recursive: true });
    fs.writeFileSync(
      absoluteOut,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          tasks: TASK_NAMES,
          delays: DELAYS,
          ks: K_VALUES,
          reps: REPS,
          results,
        },
        null,
        2
      )
    );
  };
  const context = await launchExtension();
  const results = [];
  const settingsBase = {
    baseUrl: 'http://127.0.0.1:' + llmPort + '/v1',
    model: 'mock',
    apiKey: 'test-key',
    ragEnabled: false,
    pageContext: true,
    toolApproval: true,
    toolApprovalPolicy: { read: true, edit: true, commands: true, browser: true, mcp: true },
    cdpEnabled: false,
    verifierEnabled: false,
    siteMemoryEnabled: false,
    quickPrompts: [],
    agentBudget: {},
    traceGraph: { enabled: false, mode: 'live', shadowMode: true, ttlMs: 1_800_000 },
    jev: { enabled: false },
    textModel: { enabled: false },
  };
  try {
    await configureSettings(context, settingsBase);
    // 预热一次浏览器/扩展/面板通道，不计入数据。
    await freshPanelSession(context);

    for (const taskName of TASK_NAMES) {
      const task = TASKS[taskName];
      if (!task) throw new Error('unknown task: ' + taskName);
      for (const delay of DELAYS) {
        for (const kRaw of K_VALUES) {
          const k = kLabel(kRaw, task.actions.length);
          for (let rep = 0; rep < REPS; rep += 1) {
            await freshPanelSession(context);
            const page = await context.newPage();
            await page.goto('http://127.0.0.1:7802' + task.urlPath);
            const runId = 'r' + (++runSeq);
            const marker = 'EXP_DONE_' + runId;
            const requestLog = [];
            current = {
              runId,
              marker,
              actions: task.actions,
              k,
              delayMs: delay,
              requests: requestLog,
            };
            await openPanel(page);
            await page.locator(PANEL + ' .cmd-input').fill(task.instruction);
            const t0 = Date.now();
            await page.locator(PANEL + ' .cmd-send').click();
            const success = await waitForPage(page, task.success, 90_000);
            const final = await waitForPanelMarker(page, marker, 20_000, 100);
            const tEnd = final.ok ? final.at : success.at;
            const result = {
              task: taskName,
              k,
              actionCount: task.actions.length,
              delayMs: delay,
              rep,
              runId,
              success: Boolean(success.ok),
              finalSeen: Boolean(final.ok),
              startAt: t0,
              successAt: success.ok ? success.at : null,
              finalAt: final.ok ? final.at : null,
              timeToSuccessMs: success.ok ? success.at - t0 : null,
              timeToFinalMs: final.ok ? final.at - t0 : null,
              totalMs: tEnd - t0,
              llmRequests: requestLog.length,
              intentRequests: requestLog.filter((r) => r.kind === 'intent').length,
              verifierRequests: requestLog.filter((r) => r.kind === 'verifier').length,
              agentRequests: requestLog.filter((r) => r.kind === 'agent').length,
              completedRequestCounts: requestLog.filter((r) => r.kind === 'agent').map((r) => r.completedBefore),
              responseKinds: requestLog.filter((r) => r.kind === 'agent').map((r) => r.response),
              batchSizes: requestLog.filter((r) => r.kind === 'agent').map((r) => r.batchSize),
              delaySumMs: requestLog.reduce((sum, r) => sum + (r.delayMs || 0), 0),
              intentDelayMs: requestLog.filter((r) => r.kind === 'intent').reduce((sum, r) => sum + (r.delayMs || 0), 0),
              agentDelayMs: requestLog.filter((r) => r.kind === 'agent').reduce((sum, r) => sum + (r.delayMs || 0), 0),
              requestLog,
            };
            results.push(result);
            writeOut();
            console.log(JSON.stringify(result));
            if (!result.success || !result.finalSeen) {
              console.error(
                'RUN INCOMPLETE',
                JSON.stringify({ task: taskName, k, delay, rep, result: { success, final, requestLog } })
              );
            }
            current = null;
            await page.waitForTimeout(200);
            await page.close();
          }
        }
      }
    }
  } finally {
    await closeExtension(context).catch(() => {});
    server.close();
  }
  writeOut();
  console.log('wrote ' + absoluteOut + ' (' + results.length + ' runs)');
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  try {
    server.close();
  } catch {}
  process.exit(1);
});