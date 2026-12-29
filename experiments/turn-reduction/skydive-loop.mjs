// L1.5 修正实验 B：skydive-inspired 快循环。
// 与当前 RecallFlow 的关键差别：
//   - 每一步把最新页面观察直接放进 user 消息（不走 snapshot/inspect 工具回合）
//   - 一个模型响应内可连续输出最多 K 个紧凑动作；解析到完整行就排队执行（边生成边执行）
//   - 关闭思考、max_tokens 260、紧凑 DSL（select|css|value ...）
//   - 成功由页面目标状态决定；done 作为结束确认；不调用 verifier/planner
// 对照：--max-actions=1（一个响应一个动作）vs --max-actions=4（最多 4 个动作）。
// 运行：node experiments/turn-reduction/skydive-loop.mjs --task=checkout --max-actions=4 --reps=3
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

import { startServers, stopServers } from '../../tests/e2e/fixtures/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
function arg(name, fallback = '') {
  const hit = process.argv.find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.slice(name.length + 3) : fallback;
}
const TASK = arg('task', 'checkout');
const MAX_ACTIONS = Math.max(1, Math.min(4, Number(arg('max-actions', '4')) || 4));
const REPS = Math.max(1, Number(arg('reps', '3')) || 3);
const OUT = arg('out', 'experiments/turn-reduction/results/skydive-loop-' + TASK + '-k' + MAX_ACTIONS + '.json');
const MAX_STEPS = Math.max(1, Number(arg('max-steps', '10')) || 10);
const MAX_TOKENS = Number(arg('max-tokens', '260')) || 260;

const cfgRaw = JSON.parse(fs.readFileSync(path.join(ROOT, '.jev-eval/ai-settings-export.json'), 'utf8'));
const exported = cfgRaw.aiSettings || cfgRaw;
const JEV = exported.jev || {};
const BASE = String(process.env.REAL_BASE || JEV.baseUrl || '').replace(/\/+$/, '');
const KEY = String(process.env.REAL_API_KEY || JEV.apiKey || '');
const MODEL = String(process.env.REAL_MODEL || 'deepseek-v4.1-flash-1214');

const TASKS = {
  checkout: {
    urlPath: '/checkout',
    goal:
      '在订单页完成下单：商品选埃塞俄比亚 耶加雪菲（coffee-b），数量填 2，' +
      '收货地址填“上海市浦东新区 1 号”，勾选“我已确认订单信息”，然后提交订单。',
    success: () =>
      window.__order &&
      window.__order.product === 'coffee-b' &&
      window.__order.qty === '2' &&
      window.__order.addr === '上海市浦东新区 1 号' &&
      window.__order.agree === true,
    maxSteps: 10,
  },
  search: {
    urlPath: '/search',
    goal: '在站内搜索里搜索“咖啡”，然后把前三条结果的标题和价格告诉我。',
    success: () =>
      window.__searched > 0 &&
      window.__renderedCount === 5 &&
      document.getElementById('site-search').value === '咖啡',
    maxSteps: 8,
  },
};
const task = TASKS[TASK];
if (!task) throw new Error('unknown task: ' + TASK);

const SLEEP = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

function protocolSystemPrompt(maxActions) {
  return (
    '你是浏览器快循环控制器，用紧凑指令操作真实页面。\n' +
    '每轮你会收到当前页面状态；先看状态再输出动作。\n' +
    '规则：\n' +
    '1. 只输出指令，每行一条；不要解释，不要 Markdown。\n' +
    '2. 每轮最多输出 ' +
    maxActions +
    ' 个动作。可把接下来能按顺序安全执行的动作放在同一轮；若后续动作依赖本轮动作后的页面变化，就不要提前猜。\n' +
    '3. 指令格式：\n' +
    'select|selector|option值\n' +
    'fill|selector|文本\n' +
    'check|selector\n' +
    'click|selector\n' +
    'selector 必须严格使用页面状态中 “selector=” 后面的值（例如 #site-search、#go、#qty）；' +
    '不要写成 “#site-search input” 或 “#go button”，不要加标签名或额外空格。\n' +
    '4. 目标已经完成时，额外输出一行 done（可写 done|最终答复）。done 不算动作。\n' +
    '5. 不要重复已经成功的动作；不要调用不存在的动作。\n' +
    '任务：' +
    task.goal
  );
}

function userPrompt(observation, history) {
  const recent = history.length
    ? history
        .slice(-8)
        .map((item, i) => `${i + 1}. ${item}`)
        .join('\n')
    : '（无）';
  return (
    '当前页面状态：\n' +
    observation +
    '\n\n最近执行：\n' +
    recent +
    '\n\n本回合请输出最多 ' +
    MAX_ACTIONS +
    ' 个动作；若目标已完成可附加 done。'
  );
}

function parseLine(rawLine) {
  const line = String(rawLine || '')
    .trim()
    .replace(/^`+|`+$/g, '')
    .replace(/^\d+[.)、]\s*/, '');
  if (!line) return null;
  if (/^done(?:\|.*)?$/.test(line)) {
    const parts = line.split('|');
    return { cmd: 'done', text: parts.slice(1).join('|'), raw: line };
  }
  const parts = line.split('|');
  const cmd = (parts[0] || '').trim();
  if (!['select', 'fill', 'check', 'click'].includes(cmd)) {
    return { cmd: 'unknown', raw: line };
  }
  return {
    cmd,
    selector: (parts[1] || '').trim(),
    value: parts.slice(2).join('|').trim(),
    raw: line,
  };
}

function normalizeSelector(selector) {
  const raw = String(selector || '').trim();
  const hit = raw.match(/^#([A-Za-z0-9_-]+)/);
  return hit ? '#' + hit[1] : raw;
}

async function executeCommand(page, command) {
  if (!command || command.cmd === 'done') return;
  const selector = normalizeSelector(command.selector);
  if (!selector) throw new Error('缺少 selector：' + command.raw);
  if (command.cmd === 'select') {
    const locator = page.locator(selector);
    try {
      await locator.selectOption(command.value);
    } catch {
      await locator.selectOption({ label: command.value });
    }
    return;
  }
  if (command.cmd === 'fill') {
    await page.locator(selector).fill(command.value);
    return;
  }
  if (command.cmd === 'check') {
    await page.locator(selector).check();
    return;
  }
  if (command.cmd === 'click') {
    await page.locator(selector).click();
    return;
  }
  throw new Error('未知指令：' + command.raw);
}

async function observe(page) {
  return await page.evaluate(() => {
    const lines = [];
    lines.push('URL ' + location.pathname);
    lines.push('TITLE ' + document.title);
    for (const el of document.querySelectorAll('input,select,textarea,button')) {
      if (!el.id) continue;
      const id = 'selector=#' + el.id;
      const name = (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      if (el.tagName === 'SELECT') {
        const options = [...el.options]
          .map((o) => (o.value || '(空)') + '=' + o.textContent.trim())
          .join(', ');
        lines.push(id + ' type=select value=' + JSON.stringify(el.value) + ' options=[' + options + ']');
      } else if (el.type === 'checkbox') {
        lines.push(id + ' type=checkbox label=' + JSON.stringify(name) + ' checked=' + el.checked);
      } else if (el.tagName === 'BUTTON') {
        lines.push(id + ' type=button label=' + JSON.stringify(name));
      } else {
        lines.push(
          id + ' type=' + el.tagName.toLowerCase() + ' label=' + JSON.stringify(name) +
            ' value=' + JSON.stringify(el.value || '')
        );
      }
    }
    lines.push('TEXT ' + document.body.innerText.trim().replace(/\s+/g, ' ').slice(0, 1600));
    return lines.join('\n');
  });
}

async function streamModel(messages, onLine) {
  const startedAt = Date.now();
  const payload = {
    model: MODEL,
    messages,
    temperature: 0,
    max_tokens: MAX_TOKENS,
    stream: true,
    stream_options: { include_usage: true },
    thinking: { type: 'disabled' },
    enable_thinking: false,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60_000);
  let finishReason = null;
  let usage = null;
  let firstContentMs = null;
  let content = '';
  let reasoningLength = 0;
  let error = null;
  let lineBuf = '';
  const emit = (rawLine) => {
    try {
      onLine(rawLine);
    } catch (e) {
      error = error || String((e && e.message) || e);
    }
  };
  try {
    const res = await fetch(BASE + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      const body = await res.text();
      throw new Error('HTTP ' + res.status + ': ' + body.slice(0, 300));
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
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
        if (event.usage) usage = event.usage;
        const choice = event.choices && event.choices[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        const d = choice.delta || {};
        if (typeof d.content === 'string' && d.content) {
          content += d.content;
          if (!firstContentMs) firstContentMs = Date.now() - startedAt;
          lineBuf += d.content;
          let li;
          while ((li = lineBuf.indexOf('\n')) >= 0) {
            const rawLine = lineBuf.slice(0, li);
            lineBuf = lineBuf.slice(li + 1);
            emit(rawLine);
          }
        }
        const rd = d.reasoning_content || d.reasoning || '';
        if (typeof rd === 'string') reasoningLength += rd.length;
      }
    }
  } catch (e) {
    error = String((e && e.name === 'AbortError' && 'timeout') || (e && e.message) || e);
  }
  if (lineBuf.trim()) emit(lineBuf);
  return {
    startedAt,
    endedAt: Date.now(),
    totalMs: Date.now() - startedAt,
    firstContentMs,
    content,
    reasoningLength,
    finishReason,
    usage,
    error,
  };
}

async function runOnce(browser, rep) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const steps = [];
  let result = null;
  try {
    await page.goto('http://127.0.0.1:7802' + task.urlPath, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(200);
    page.setDefaultTimeout(3000);
    const history = [];
    const runStartedAt = Date.now();
    let success = false;
    let terminal = false;
    let successAt = null;
    let doneAt = null;
    let terminalAt = null;
    let lastCommandError = null;
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    const maxSteps = Math.min(MAX_STEPS, task.maxSteps || MAX_STEPS);
    for (let step = 1; step <= maxSteps; step += 1) {
      const observation = await observe(page);
      const messages = [
        { role: 'system', content: protocolSystemPrompt(MAX_ACTIONS) },
        { role: 'user', content: userPrompt(observation, history) },
      ];
      const stepStartedAt = Date.now();
      let stepTerminal = false;
      let stepDoneText = '';
      let actionCount = 0;
      const commands = [];
      const ignoredLines = [];
      let actionChain = Promise.resolve();
      const stepErrors = [];
      const streamResult = await streamModel(messages, (rawLine) => {
        const command = parseLine(rawLine);
        if (!command) return;
        if (command.cmd === 'done') {
          stepTerminal = true;
          stepDoneText = command.text || '';
          return;
        }
        if (command.cmd === 'unknown') {
          ignoredLines.push(command.raw);
          return;
        }
        if (actionCount >= MAX_ACTIONS) {
          ignoredLines.push(command.raw);
          return;
        }
        actionCount += 1;
        const record = {
          index: actionCount,
          cmd: command.cmd,
          selector: command.selector,
          value: command.value,
          raw: command.raw,
          receivedAtMs: Date.now() - stepStartedAt,
          executedAtMs: null,
          result: null,
          error: null,
        };
        commands.push(record);
        actionChain = actionChain.then(async () => {
          try {
            await executeCommand(page, command);
            record.executedAtMs = Date.now() - stepStartedAt;
            record.result = 'ok';
            history.push(command.raw);
          } catch (error) {
            record.error = String((error && error.message) || error);
            record.result = 'error';
            stepErrors.push(record.error);
            lastCommandError = record.error;
            history.push('ERROR ' + command.raw + ' => ' + record.error);
          }
        });
      });
      await actionChain;
      if (streamResult.error) stepErrors.push(streamResult.error);
      if (streamResult.usage) {
        totalPromptTokens += Number(streamResult.usage.prompt_tokens) || 0;
        totalCompletionTokens += Number(streamResult.usage.completion_tokens) || 0;
      }
      await page.waitForTimeout(250);
      let stepSuccess = false;
      try {
        stepSuccess = Boolean(await page.evaluate(task.success));
      } catch {}
      if (stepSuccess && !success) {
        success = true;
        successAt = Date.now();
      }
      if (stepTerminal) {
        terminal = true;
        terminalAt = Date.now();
        if (success) doneAt = terminalAt;
      }
      const stepRecord = {
        step,
        startedAt: stepStartedAt,
        modelMs: streamResult.totalMs,
        firstContentMs: streamResult.firstContentMs,
        finishReason: streamResult.finishReason,
        promptTokens: streamResult.usage && streamResult.usage.prompt_tokens,
        completionTokens: streamResult.usage && streamResult.usage.completion_tokens,
        reasoningLength: streamResult.reasoningLength,
        observationChars: observation.length,
        commands,
        ignoredLines,
        done: stepTerminal,
        doneText: stepDoneText,
        success: stepSuccess,
        errors: stepErrors,
        contentHead: streamResult.content.slice(0, 800),
      };
      steps.push(stepRecord);
      if (terminal && success) break;
    }
    result = {
      generatedAt: new Date().toISOString(),
      task: TASK,
      maxActions: MAX_ACTIONS,
      maxTokens: MAX_TOKENS,
      model: MODEL,
      rep,
      startedAt: runStartedAt,
      success,
      terminal,
      timeToSuccessMs: successAt ? successAt - runStartedAt : null,
      timeToDoneMs: success && terminal && terminalAt ? terminalAt - runStartedAt : null,
      totalMs: Date.now() - runStartedAt,
      stepCount: steps.length,
      llmCalls: steps.length,
      totalPromptTokens,
      totalCompletionTokens,
      lastCommandError,
      steps,
    };
    console.log(
      JSON.stringify({
        task: TASK,
        maxActions: MAX_ACTIONS,
        rep,
        success,
        terminal,
        timeToSuccessMs: result.timeToSuccessMs,
        timeToDoneMs: result.timeToDoneMs,
        totalMs: result.totalMs,
        llmCalls: result.llmCalls,
        totalPromptTokens,
        totalCompletionTokens,
        stepSummaries: steps.map((s) => ({
          step: s.step,
          modelMs: s.modelMs,
          firstContentMs: s.firstContentMs,
          commands: s.commands.map((c) => c.raw),
          done: s.done,
          success: s.success,
          errors: s.errors.length,
        })),
      })
    );
  } finally {
    await context.close();
  }
  return result;
}

async function main() {
  if (!BASE || !KEY) throw new Error('缺少真实模型配置');
  await startServers();
  const browser = await chromium.launch({ headless: true });
  const results = [];
  try {
    for (let rep = 0; rep < REPS; rep += 1) {
      const result = await runOnce(browser, rep);
      results.push(result);
      const absoluteOut = path.isAbsolute(OUT) ? OUT : path.join(ROOT, OUT);
      fs.mkdirSync(path.dirname(absoluteOut), { recursive: true });
      fs.writeFileSync(
        absoluteOut,
        JSON.stringify(
          {
            generatedAt: new Date().toISOString(),
            task: TASK,
            maxActions: MAX_ACTIONS,
            maxTokens: MAX_TOKENS,
            withThinkingOff: true,
            reps: REPS,
            results,
          },
          null,
          2
        )
      );
      await SLEEP(200);
    }
  } finally {
    await browser.close();
    stopServers();
  }
  console.log('wrote ' + OUT + ' (' + results.length + ' runs)');
}

main().catch((error) => {
  console.error(String((error && error.stack) || error));
  try {
    stopServers();
  } catch {}
  process.exit(1);
});