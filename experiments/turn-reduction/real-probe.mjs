// L1.5-A：真实慢模型单次请求延迟 + “单响应输出 k 个工具调用”能力探针。
// 使用本机已授权配置（.jev-eval 导出）中的当前可用网关：jev.baseUrl + jev.apiKey + 当前慢模型；
// 不打印密钥。只发送少量受控请求，不操作浏览器。
//
// 运行：node experiments/turn-reduction/real-probe.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BUILTIN_TOOLS } from '../../lib/application/agent/tools.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = path.join(ROOT, 'experiments/turn-reduction/results/real-probe.json');
const cfgRaw = JSON.parse(fs.readFileSync(path.join(ROOT, '.jev-eval/ai-settings-export.json'), 'utf8'));
const exported = cfgRaw.aiSettings || cfgRaw;
const JEV = exported.jev || {};
const BASE = String(process.env.REAL_BASE || JEV.baseUrl || '').replace(/\/+$/, '');
const KEY = String(process.env.REAL_API_KEY || JEV.apiKey || '');
const MODEL = String(process.env.REAL_MODEL || 'deepseek-v4.1-flash-1214');
const KS = String(process.env.REAL_PROBE_KS || '1,2,3')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n >= 1);
const REPS = Math.max(1, Number(process.env.REAL_PROBE_REPS || 2));

const ALLOWED = new Set(['select_option', 'type_text', 'check_box', 'click_element']);
const TOOLS = BUILTIN_TOOLS.filter((t) => t && t.function && ALLOWED.has(t.function.name));

const EXPECTED = [
  {
    name: 'select_option',
    check: (args) => /(埃塞俄比亚|耶加雪菲|coffee-b)/.test(JSON.stringify(args)),
  },
  {
    name: 'type_text',
    check: (args) =>
      String(args.value || '') === '2' &&
      /(#qty|数量)/.test(JSON.stringify(args)),
  },
  {
    name: 'type_text',
    check: (args) =>
      /上海市浦东新区/.test(String(args.value || '')) &&
      /(#addr|收货地址)/.test(JSON.stringify(args)),
  },
];

const PAGE =
  '页面：订单页 /checkout\n' +
  '控件：\n' +
  '- select#product 商品下拉：请选择商品 / 哥伦比亚 慧兰(coffee-a) / 埃塞俄比亚 耶加雪菲(coffee-b)\n' +
  '- input#qty 数量，当前值 1\n' +
  '- input#addr 收货地址，当前为空\n' +
  '- checkbox 我已确认订单信息，未勾选\n' +
  '- button 提交订单\n' +
  '- div#done 提交回执';

function promptFor(k) {
  return (
    '你是浏览器操作 Agent。任务：完成这笔订单。\n' +
    '商品选埃塞俄比亚 耶加雪菲，数量 2，收货地址填上海市浦东新区 1 号，勾选确认后提交订单。\n\n' +
    PAGE +
    '\n\n【批量实验】这是一次离线探测，不会真的执行工具。' +
    '请在本响应中直接输出恰好 ' +
    k +
    ' 个工具调用（按应执行顺序），全部使用提供的工具；' +
    '不要输出 get_page_snapshot、update_plan 或解释；' +
    '目标元素请使用 selector（如 #product、#qty、#addr）；' +
    '只输出工具调用即可。'
  );
}

function sseEvents(res) {
  return (async function* () {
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
        try {
          yield JSON.parse(data);
        } catch {}
      }
    }
  })();
}

async function oneCall(k, rep) {
  const startedAt = Date.now();
  const stamp = (label) => ({ label, at: Date.now() });
  const marks = [stamp('start')];
  const toolCalls = [];
  const toolCallsByIndex = new Map();
  let firstAny = null;
  let firstContent = null;
  let firstReasoning = null;
  let firstTool = null;
  let finishReason = null;
  let usage = null;
  let text = '';
  let reasoning = '';
  const payload = {
    model: MODEL,
    messages: [
      {
        role: 'system',
        content: '你是浏览器操作 Agent，按用户目标在页面上使用工具。所有工具调用都会由运行时真实执行。',
      },
      { role: 'user', content: promptFor(k) },
    ],
    tools: TOOLS,
    tool_choice: 'auto',
    temperature: 0.3,
    stream: true,
    stream_options: { include_usage: true },
  };
  let error = null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    const res = await fetch(BASE + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timer);
    marks.push(stamp('headers'));
    if (!res.ok) {
      const body = await res.text();
      throw new Error('HTTP ' + res.status + ': ' + body.slice(0, 300));
    }
    for await (const event of sseEvents(res)) {
      if (!firstAny) {
        const d = event.choices && event.choices[0] && event.choices[0].delta;
        if (d && (d.content || d.reasoning_content || d.reasoning || d.tool_calls)) {
          firstAny = Date.now();
          marks.push(stamp('firstAny'));
        }
      }
      if (event.usage) usage = event.usage;
      const choices = event.choices || [];
      for (const choice of choices) {
        if (choice.finish_reason) finishReason = choice.finish_reason;
        const d = choice.delta || {};
        if (typeof d.content === 'string' && d.content) {
          text += d.content;
          if (!firstContent) {
            firstContent = Date.now();
            marks.push(stamp('firstContent'));
          }
        }
        const rd = d.reasoning_content || d.reasoning || d.reasoning_text || '';
        if (typeof rd === 'string' && rd) {
          reasoning += rd;
          if (!firstReasoning) {
            firstReasoning = Date.now();
            marks.push(stamp('firstReasoning'));
          }
        }
        if (Array.isArray(d.tool_calls)) {
          for (const part of d.tool_calls) {
            const index = Number(part.index || 0);
            let acc = toolCallsByIndex.get(index);
            if (!acc) {
              acc = { index, id: '', name: '', arguments: '' };
              toolCallsByIndex.set(index, acc);
            }
            if (part.id) acc.id += part.id;
            if (part.function) {
              if (part.function.name) acc.name += part.function.name;
              if (part.function.arguments) acc.arguments += part.function.arguments;
            }
            if (!firstTool) {
              firstTool = Date.now();
              marks.push(stamp('firstTool'));
            }
          }
        }
      }
    }
  } catch (e) {
    error = String((e && e.name === 'AbortError' && 'timeout') || (e && e.message) || e);
  }
  for (const item of toolCallsByIndex.values()) toolCalls.push(item);
  toolCalls.sort((a, b) => a.index - b.index);
  const parsed = toolCalls.map((t) => {
    let args = null;
    try {
      args = JSON.parse(t.arguments || '{}');
    } catch {}
    return { index: t.index, id: t.id, name: t.name, args };
  });
  const expected = EXPECTED.slice(0, k);
  const checks = expected.map((exp, i) => {
    const call = parsed[i];
    return {
      index: i,
      expectedName: exp.name,
      actualName: call && call.name,
      correct: Boolean(call && call.name === exp.name && exp.check(call.args || {})),
    };
  });
  const endedAt = Date.now();
  const result = {
    k,
    rep,
    model: MODEL,
    error,
    startedAt,
    endedAt,
    ttftAnyMs: firstAny ? firstAny - startedAt : null,
    ttftContentMs: firstContent ? firstContent - startedAt : null,
    ttftReasoningMs: firstReasoning ? firstReasoning - startedAt : null,
    ttftToolMs: firstTool ? firstTool - startedAt : null,
    totalMs: endedAt - startedAt,
    toolCount: parsed.length,
    expectedToolCount: k,
    exactCount: parsed.length === k,
    checks,
    allExpectedActionsCorrect: checks.length === k && checks.every((c) => c.correct),
    toolCalls: parsed,
    finishReason,
    usage,
    content: text.slice(0, 2000),
    reasoningHead: reasoning.slice(0, 500),
    reasoningLen: reasoning.length,
    marks,
  };
  return result;
}

async function main() {
  if (!BASE || !KEY) throw new Error('缺少真实模型 baseUrl/apiKey（.jev-eval 导出）');
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  const results = [];
  for (const k of KS) {
    for (let rep = 0; rep < REPS; rep += 1) {
      const result = await oneCall(k, rep);
      results.push(result);
      console.log(
        JSON.stringify({
          k,
          rep,
          error: result.error,
          ttftAnyMs: result.ttftAnyMs,
          totalMs: result.totalMs,
          toolCount: result.toolCount,
          exactCount: result.exactCount,
          allExpectedActionsCorrect: result.allExpectedActionsCorrect,
          checks: result.checks,
          finishReason: result.finishReason,
          usage: result.usage,
        })
      );
      fs.writeFileSync(
        OUT,
        JSON.stringify(
          {
            generatedAt: new Date().toISOString(),
            baseHost: new URL(BASE).host,
            model: MODEL,
            ks: KS,
            reps: REPS,
            tools: [...ALLOWED],
            results,
          },
          null,
          2
        )
      );
      // 极小间隔，避免连续请求被网关判为突发；不计入请求延迟。
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  console.log('wrote ' + path.relative(ROOT, OUT) + ' (' + results.length + ' calls)');
}

main().catch((error) => {
  console.error(String((error && error.stack) || error));
  process.exit(1);
});