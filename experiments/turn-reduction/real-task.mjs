// L1.5-B：真实慢模型 + 真实 RecallFlow 扩展 + 本地夹具页面的单任务运行。
// 代理把扩展请求转发给真实 OpenAI 兼容网关，只做计时与批量约束注入，不改模型输出。
// 运行：node experiments/turn-reduction/real-task.mjs --task=checkout --batch=0 --out=experiments/turn-reduction/results/real-checkout-k1.json
//       （可选 --batch=2 / --batch=3：在 system 末尾追加“一轮最多 k 个工具调用”的实验约束）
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
  waitForRunEnd,
  PANEL,
} from '../../tests/e2e/helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
function arg(name, fallback = '') {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : fallback;
}
const TASK = arg('task', 'checkout');
const BATCH = Number(arg('batch', '0')) || 0;
const OUT = arg('out', 'experiments/turn-reduction/results/real-task.json');
const TIMEOUT_MS = Math.max(30_000, Number(arg('timeout', '240000')) || 240_000);
const SLEEP = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

const cfgRaw = JSON.parse(fs.readFileSync(path.join(ROOT, '.jev-eval/ai-settings-export.json'), 'utf8'));
const exported = cfgRaw.aiSettings || cfgRaw;
const JEV = exported.jev || {};
const REAL_BASE = String(process.env.REAL_BASE || JEV.baseUrl || '').replace(/\/+$/, '');
const REAL_KEY = String(process.env.REAL_API_KEY || JEV.apiKey || '');
const REAL_MODEL = String(process.env.REAL_MODEL || 'deepseek-v4.1-flash-1214');

const TASKS = {
  checkout: {
    urlPath: '/checkout',
    instruction:
      '点击提交订单按钮，完成这个页面的下单：商品选「埃塞俄比亚 耶加雪菲」，数量 2，收货地址填「上海市浦东新区 1 号」，勾选确认后提交订单。',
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
    success: () =>
      window.__searched > 0 &&
      window.__renderedCount === 5 &&
      document.getElementById('site-search').value === '咖啡',
  },
};
const task = TASKS[TASK];
if (!task) throw new Error('unknown task: ' + TASK);
if (!REAL_BASE || !REAL_KEY) throw new Error('missing real provider config');

let current = null;

function processEvent(log, event) {
  if (!event || typeof event !== 'object') return;
  if (event.usage) log.usage = event.usage;
  const choices = Array.isArray(event.choices) ? event.choices : [];
  for (const choice of choices) {
    if (!choice) continue;
    if (choice.finish_reason) log.finishReason = choice.finish_reason;
    const d = choice.delta || choice.message || {};
    const content = typeof d.content === 'string' ? d.content : '';
    const reasoning =
      typeof d.reasoning_content === 'string'
        ? d.reasoning_content
        : typeof d.reasoning === 'string'
          ? d.reasoning
          : '';
    const toolParts = Array.isArray(d.tool_calls) ? d.tool_calls : [];
    if ((content || reasoning || toolParts.length) && !log.firstAnyAt) {
      log.firstAnyAt = log._eventStamp;
    }
    if (content && !log.firstContentAt) log.firstContentAt = log._eventStamp;
    if (reasoning && !log.firstReasoningAt) log.firstReasoningAt = log._eventStamp;
    if (toolParts.length && !log.firstToolAt) log.firstToolAt = log._eventStamp;
    for (const part of toolParts) {
      const index = Number(part.index || 0);
      let acc = log._toolMap.get(index);
      if (!acc) {
        acc = { index, id: '', name: '', arguments: '' };
        log._toolMap.set(index, acc);
      }
      if (part.id) acc.id += part.id;
      if (part.function) {
        if (part.function.name) acc.name += part.function.name;
        if (part.function.arguments) acc.arguments += part.function.arguments;
      }
    }
  }
}

function addBatchConstraint(payload) {
  if (!BATCH || BATCH < 1) return payload;
  const messages = Array.isArray(payload.messages) ? payload.messages.slice() : [];
  const instruction =
    '\n\n【实验批量约束】本次任务中，每轮响应请尽量一次给出接下来最多 ' +
    BATCH +
    ' 个可立即执行、且不依赖中间工具结果的工具调用；' +
    '若后续动作必须等页面变化后才能确定，就只输出当前确定的动作。不要为了凑数猜测目标。';
  const idx = messages.findIndex((m) => m && m.role === 'system');
  if (idx >= 0) {
    messages[idx] = { ...messages[idx], content: String(messages[idx].content || '') + instruction };
  } else {
    messages.unshift({ role: 'system', content: instruction.trim() });
  }
  return { ...payload, messages };
}

const proxy = http.createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(404);
    res.end();
    return;
  }
  let raw = '';
  req.on('data', (chunk) => {
    raw += chunk;
  });
  req.on('end', async () => {
    if (!current) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'run not configured' } }));
      return;
    }
    const log = current;
    let payload;
    try {
      payload = JSON.parse(raw || '{}');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'bad json' } }));
      return;
    }
    const outgoing = addBatchConstraint(payload);
    const entry = {
      startedAt: Date.now(),
      batchK: BATCH,
      model: outgoing.model,
      stream: outgoing.stream === true,
      toolDefs: Array.isArray(outgoing.tools) ? outgoing.tools.length : 0,
      messageCount: Array.isArray(outgoing.messages) ? outgoing.messages.length : 0,
      headersAt: null,
      firstByteAt: null,
      firstAnyAt: null,
      firstContentAt: null,
      firstReasoningAt: null,
      firstToolAt: null,
      endedAt: null,
      status: null,
      error: null,
      finishReason: null,
      usage: null,
      toolCalls: [],
      contentHead: '',
      reasoningLen: 0,
      _toolMap: new Map(),
      _eventStamp: 0,
    };
    log.push(entry);
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 180_000);
      const upstream = await fetch(REAL_BASE + '/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + REAL_KEY,
          'Accept-Encoding': 'identity',
        },
        body: JSON.stringify(outgoing),
        signal: controller.signal,
      });
      clearTimeout(timer);
      entry.status = upstream.status;
      entry.headersAt = Date.now();
      if (!upstream.ok) {
        const errText = await upstream.text();
        entry.error = 'HTTP ' + upstream.status + ': ' + errText.slice(0, 300);
        entry.endedAt = Date.now();
        res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
        res.end(errText);
        return;
      }
      const contentType = upstream.headers.get('content-type') || 'text/event-stream';
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let content = '';
      let reasoningLen = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const now = Date.now();
        if (!entry.firstByteAt) entry.firstByteAt = now;
        const bytes = Buffer.from(value);
        res.write(bytes);
        if (entry.stream) {
          buf += decoder.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (!data || data === '[DONE]') continue;
            let event;
            try {
              event = JSON.parse(data);
            } catch {
              continue;
            }
            entry._eventStamp = now;
            processEvent(entry, event);
            const choice = event.choices && event.choices[0];
            const d = (choice && (choice.delta || choice.message)) || {};
            if (typeof d.content === 'string') content += d.content;
            const rd = d.reasoning_content || d.reasoning || '';
            if (typeof rd === 'string') reasoningLen += rd.length;
          }
        } else {
          buf += decoder.decode(value, { stream: true });
        }
      }
      if (!entry.stream) {
        try {
          const parsed = JSON.parse(buf);
          entry._eventStamp = Date.now();
          processEvent(entry, parsed);
          content = String((parsed.choices && parsed.choices[0] && parsed.choices[0].message && parsed.choices[0].message.content) || '');
          reasoningLen = String((parsed.choices && parsed.choices[0] && parsed.choices[0].message && parsed.choices[0].message.reasoning_content) || '').length;
        } catch {}
      }
      entry.contentHead = content.slice(0, 160);
      entry.reasoningLen = reasoningLen;
      entry.toolCalls = [...entry._toolMap.values()].sort((a, b) => a.index - b.index);
      entry.endedAt = Date.now();
      res.end();
    } catch (e) {
      entry.error = String((e && e.name === 'AbortError' && 'timeout') || (e && e.message) || e);
      entry.endedAt = Date.now();
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: entry.error } }));
    } finally {
      delete entry._toolMap;
    }
  });
});

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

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

async function waitForSuccess(page, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (await page.evaluate(task.success)) return { ok: true, at: Date.now() };
    } catch {}
    await SLEEP(100);
  }
  return { ok: false, at: Date.now() };
}

async function main() {
  if (!REAL_BASE || !REAL_KEY) throw new Error('missing real provider config');
  const port = await listen(proxy);
  const context = await launchExtension();
  let result;
  try {
    await configureSettings(context, {
      baseUrl: 'http://127.0.0.1:' + port + '/v1',
      model: REAL_MODEL,
      apiKey: 'proxy-key',
      ragEnabled: false,
      pageContext: true,
      toolApproval: true,
      toolApprovalPolicy: { read: true, edit: true, commands: true, browser: true, mcp: true },
      codeExecutionApproval: 'auto',
      cdpEnabled: false,
      verifierEnabled: false,
      siteMemoryEnabled: false,
      quickPrompts: [],
      agentBudget: {},
      traceGraph: { enabled: false, mode: 'live', shadowMode: true, ttlMs: 1_800_000 },
      jev: { enabled: false },
      textModel: { enabled: false },
    });
    await freshPanelSession(context);
    const page = await context.newPage();
    await page.goto('http://127.0.0.1:7802' + task.urlPath, { waitUntil: 'domcontentloaded' });
    current = [];
    await openPanel(page);
    await page.locator(PANEL + ' .cmd-input').fill(task.instruction);
    const t0 = Date.now();
    await page.locator(PANEL + ' .cmd-send').click();
    let runEnded = false;
    let runError = null;
    try {
      await waitForRunEnd(page, TIMEOUT_MS);
      runEnded = true;
    } catch (error) {
      runError = String((error && error.message) || error);
    }
    const runEndAt = Date.now();
    const success = await waitForSuccess(page, runEnded ? 5000 : 2000);
    const requests = current.map((entry) => {
      const { _toolMap, _eventStamp, ...rest } = entry;
      return rest;
    });
    result = {
      generatedAt: new Date().toISOString(),
      task: TASK,
      batchK: BATCH,
      model: REAL_MODEL,
      baseHost: new URL(REAL_BASE).host,
      startedAt: t0,
      runEnded,
      runError,
      runEndAt,
      totalMsToRunEnd: runEndAt - t0,
      success: success.ok,
      successAt: success.ok ? success.at : null,
      timeToSuccessMs: success.ok ? success.at - t0 : null,
      requestCount: requests.length,
      requests,
    };
    console.log(
      JSON.stringify({
        task: TASK,
        batchK: BATCH,
        runEnded,
        success: result.success,
        totalMsToRunEnd: result.totalMsToRunEnd,
        timeToSuccessMs: result.timeToSuccessMs,
        requestCount: requests.length,
        perRequest: requests.map((r) => ({
          status: r.status,
          error: r.error,
          ttftAnyMs: r.firstAnyAt && r.headersAt ? r.firstAnyAt - r.headersAt : null,
          totalMs: r.endedAt && r.startedAt ? r.endedAt - r.startedAt : null,
          tools: r.toolCalls.map((t) => t.name),
          reasoningLen: r.reasoningLen,
          usage: r.usage && { prompt: r.usage.prompt_tokens, completion: r.usage.completion_tokens },
        })),
      })
    );
    await page.waitForTimeout(200);
    await page.close();
  } finally {
    await closeExtension(context).catch(() => {});
    proxy.close();
  }
  const absoluteOut = path.isAbsolute(OUT) ? OUT : path.join(ROOT, OUT);
  fs.mkdirSync(path.dirname(absoluteOut), { recursive: true });
  fs.writeFileSync(absoluteOut, JSON.stringify(result, null, 2));
  console.log('wrote ' + path.relative(ROOT, absoluteOut));
}

main().catch((error) => {
  console.error(String((error && error.stack) || error));
  try {
    proxy.close();
  } catch {}
  process.exit(1);
});