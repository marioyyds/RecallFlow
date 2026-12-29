// L1.5 修正实验 A：skydive 式条件（thinking off + max_tokens 260 + 紧凑命令协议）
// 的直接模型探针。测 k=1/2/3/4 时，单次响应的延迟与动作正确性。
// 运行：node experiments/turn-reduction/compact-probe.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = path.join(ROOT, 'experiments/turn-reduction/results/compact-probe.json');
const cfgRaw = JSON.parse(fs.readFileSync(path.join(ROOT, '.jev-eval/ai-settings-export.json'), 'utf8'));
const exported = cfgRaw.aiSettings || cfgRaw;
const JEV = exported.jev || {};
const BASE = String(process.env.REAL_BASE || JEV.baseUrl || '').replace(/\/+$/, '');
const KEY = String(process.env.REAL_API_KEY || JEV.apiKey || '');
const MODEL = String(process.env.REAL_MODEL || 'deepseek-v4.1-flash-1214');
const KS = String(process.env.COMPACT_PROBE_KS || '1,2,3,4')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n >= 1 && n <= 4);
const REPS = Math.max(1, Number(process.env.COMPACT_PROBE_REPS || 4));
const MAX_TOKENS = Number(process.env.COMPACT_MAX_TOKENS || 260);
const THINKING = process.env.COMPACT_THINKING === 'on' ? 'on' : 'off';

// 紧凑 DSL（与 dsh-skydive 的“单行指令、流式解析”同形，但为本次实验独立定义）
// select|css|value / fill|css|text / check|css / click|css / done
const EXPECTED = [
  {
    cmd: 'select',
    selector: '#product',
    checkValue: (v) => /^(coffee-b|埃塞俄比亚 耶加雪菲)$/.test(String(v).trim()),
  },
  { cmd: 'fill', selector: '#qty', checkValue: (v) => String(v).trim() === '2' },
  { cmd: 'fill', selector: '#addr', checkValue: (v) => String(v).trim() === '上海市浦东新区 1 号' },
  { cmd: 'check', selector: '#agree', checkValue: () => true },
];

const PAGE =
  '页面 /checkout\n' +
  '商品下拉 #product：可选 coffee-a=哥伦比亚 慧兰，coffee-b=埃塞俄比亚 耶加雪菲\n' +
  '数量输入 #qty：当前 1\n' +
  '收货地址输入 #addr：当前为空\n' +
  '确认勾选 #agree：当前未勾选\n' +
  '提交按钮 #submit\n';

function systemPrompt() {
  return (
    '你是浏览器快循环控制器。只输出紧凑指令，每行一条；不要解释，不要 Markdown 代码块。\n' +
    '指令格式：\n' +
    'select|css选择器|option值\n' +
    'fill|css选择器|文本\n' +
    'check|css选择器\n' +
    'click|css选择器\n' +
    'done\n' +
    '每次响应的指令数不得超过用户指定的上限；顺序就是执行顺序。'
  );
}

function userPrompt(k) {
  return (
    '目标：在 /checkout 完成下单：商品选埃塞俄比亚 耶加雪菲（coffee-b），数量 2，' +
    '收货地址填“上海市浦东新区 1 号”，勾选“我已确认订单信息”，最后提交订单。\n\n' +
    PAGE +
    '\n【本回合】从当前页面开始，请在本响应中直接输出恰好 ' +
    k +
    ' 行指令，代表接下来按顺序执行的 ' +
    k +
    ' 个动作。这些动作会由执行器真实执行；所有目标元素和输入值当前都已知。' +
    '不要输出解释或额外内容。'
  );
}

function parseCommands(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^```/.test(line))
    .map((line) => line.replace(/^\d+[.)、]\s*/, ''));
  return lines.map((line) => {
    if (/^done\b/.test(line)) return { cmd: 'done', raw: line };
    const parts = line.split('|');
    return {
      cmd: (parts[0] || '').trim(),
      selector: (parts[1] || '').trim(),
      value: parts.slice(2).join('|').trim(),
      raw: line,
    };
  });
}

function validate(commands, k) {
  const checks = [];
  for (let i = 0; i < k; i += 1) {
    const expected = EXPECTED[i];
    const actual = commands[i];
    const correct = Boolean(
      actual &&
        actual.cmd === expected.cmd &&
        actual.selector === expected.selector &&
        expected.checkValue(actual.value || '')
    );
    checks.push({
      index: i,
      expected: expected.cmd + '|' + expected.selector,
      actual: actual ? actual.raw : null,
      correct,
    });
  }
  return checks;
}

async function oneCall(k, rep) {
  const startedAt = Date.now();
  const payload = {
    model: MODEL,
    messages: [
      { role: 'system', content: systemPrompt() },
      { role: 'user', content: userPrompt(k) },
    ],
    temperature: 0,
    max_tokens: MAX_TOKENS,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (THINKING === 'off') {
    payload.thinking = { type: 'disabled' };
    payload.enable_thinking = false;
  }
  let content = '';
  let reasoning = '';
  let firstAnyMs = null;
  let firstContentMs = null;
  let firstLineMs = null;
  let finishReason = null;
  let usage = null;
  let error = null;
  const seenLineCount = { value: 0 };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90_000);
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
          if (!firstAnyMs) firstAnyMs = Date.now() - startedAt;
          if (!firstContentMs) firstContentMs = Date.now() - startedAt;
          const completeLines = content.split(/\r?\n/).slice(0, -1).length;
          if (completeLines > seenLineCount.value) {
            seenLineCount.value = completeLines;
            if (!firstLineMs) firstLineMs = Date.now() - startedAt;
          }
        }
        const rd = d.reasoning_content || d.reasoning || '';
        if (typeof rd === 'string' && rd) {
          reasoning += rd;
          if (!firstAnyMs) firstAnyMs = Date.now() - startedAt;
        }
      }
    }
  } catch (e) {
    error = String((e && e.name === 'AbortError' && 'timeout') || (e && e.message) || e);
  }
  const commands = parseCommands(content);
  const checks = validate(commands, k);
  const result = {
    k,
    rep,
    thinking: THINKING,
    maxTokens: MAX_TOKENS,
    model: MODEL,
    error,
    startedAt,
    totalMs: Date.now() - startedAt,
    firstAnyMs,
    firstContentMs,
    firstCommandLineMs: firstLineMs,
    commandCount: commands.length,
    exactlyK: commands.length === k,
    checks,
    allExpectedCorrect: commands.length === k && checks.every((c) => c.correct),
    commands,
    content: content.slice(0, 1000),
    reasoningHead: reasoning.slice(0, 300),
    reasoningLength: reasoning.length,
    finishReason,
    usage,
  };
  return result;
}

async function main() {
  if (!BASE || !KEY) throw new Error('缺少真实模型配置');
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
          totalMs: result.totalMs,
          firstContentMs: result.firstContentMs,
          firstCommandLineMs: result.firstCommandLineMs,
          commandCount: result.commandCount,
          allExpectedCorrect: result.allExpectedCorrect,
          checks: result.checks,
          usage: result.usage,
        })
      );
      fs.writeFileSync(
        OUT,
        JSON.stringify(
          {
            generatedAt: new Date().toISOString(),
            protocol: 'select|css|value / fill|css|text / check|css / click|css / done',
            withThinkingOff: THINKING === 'off',
            maxTokens: MAX_TOKENS,
            ks: KS,
            reps: REPS,
            results,
          },
          null,
          2
        )
      );
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  console.log('wrote ' + path.relative(ROOT, OUT) + ' (' + results.length + ' calls)');
}

main().catch((error) => {
  console.error(String((error && error.stack) || error));
  process.exit(1);
});