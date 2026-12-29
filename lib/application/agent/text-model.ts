// 独立的小文本生成通道（P5）。
//
// 只做一件事：给 `type_text` 的 `generate` 指令生成要写入的纯文本值。
// 它不参与决策/规划/校验，不生成工具调用，也不直接碰页面——生成出的文本仍要
// 走 type_text 原来的参数校验、审批、页面写入与回读验证。
//
// 启用条件：settings.textModel.enabled !== false（默认启用，未单独设置时用
// 主聊天模型的 baseUrl/apiKey/model）。用户显式关闭时才禁用。超时、重试、
// maxTokens 使用文本模型自己的设置，互不影响主对话/校验调用。
import { callDeepSeek } from './llm.ts';

export const TEXT_MODEL_SYSTEM_PROMPT =
  '你是网页表单的字段文本生成通道。只输出要写入输入框/文本域的文本本身：' +
  '不要解释、不要 Markdown 代码围栏、不要给文本加引号、不要输出工具调用或多余前缀。' +
  '严格服从用户任务中的事实约束与生成要求；找不到依据的数字、链接、身份信息绝不编造。' +
  '如果要求指定了长度、语言或格式，必须满足；除非明确要求换行，否则输出保持简洁。';

const MAX_SPEC_CHARS = 2000;
const MAX_INSTRUCTION_CHARS = 1500;
const MAX_GENERATED_CHARS = 8000;

function clip(value: unknown, max: number): string {
  const s = String(value == null ? '' : value).replace(/\r\n/g, '\n').trim();
  return s.length > max ? s.slice(0, max) : s;
}

export function textModelEnabled(settings: any): boolean {
  return Boolean(settings && settings.textModel?.enabled !== false);
}

/**
 * 解析出实际调用的模型配置；未启用或缺少地址/模型时返回 null。
 * 这里的 baseUrl/apiKey/model 是独立通道的，留空才继承主配置。
 */
export function resolveTextModelConfig(settings: any): any | null {
  // 旧配置/测试上下文没有 textModel 字段时按默认启用处理：未单独设置 ⇒ 用大模型。
  if (!settings || settings.textModel?.enabled === false) return null;
  const tm = settings.textModel || {};
  const main = settings || {};
  const baseUrl = String(tm.baseUrl || main.baseUrl || '').trim().replace(/\/+$/, '');
  const apiKey = String(tm.apiKey || main.apiKey || '').trim();
  const model = String(tm.model || main.model || '').trim();
  if (!baseUrl || !model) return null;
  const timeout = Number(tm.requestTimeoutMs);
  const retries = Number(tm.maxRetries);
  const maxTokens = Number(tm.maxTokens);
  return {
    baseUrl,
    apiKey,
    model,
    requestTimeoutMs: Number.isFinite(timeout) && timeout >= 1000 ? Math.min(Math.floor(timeout), 60000) : 15000,
    maxRetries: Number.isFinite(retries) && retries >= 0 ? Math.min(Math.floor(retries), 3) : 1,
    maxTokens: Number.isFinite(maxTokens) && maxTokens >= 32 ? Math.min(Math.floor(maxTokens), 8192) : 1200,
    jsonMode: false,
  };
}

export function fieldDescription(args: Record<string, unknown> | null | undefined): string {
  const a = args || {};
  const parts: string[] = [];
  for (const key of ['name', 'text', 'selector', 'ref', 'role', 'testid']) {
    const value = a[key];
    if (typeof value === 'string' && value.trim()) parts.push(key + '=' + clip(value, 80));
  }
  return parts.join(' ');
}

export function buildFieldTextMessages(input: {
  spec: string;
  instruction?: string;
  args?: Record<string, unknown>;
  pageTitle?: string;
  pageUrl?: string;
}): Array<{ role: string; content: string }> {
  const field = fieldDescription(input.args);
  const lines = [
    '【用户任务】' + (clip(input.instruction, MAX_INSTRUCTION_CHARS) || '（未提供）'),
  ];
  if (input.pageTitle) lines.push('【当前页面】' + clip(input.pageTitle, 120));
  if (input.pageUrl) lines.push('【页面地址】' + clip(input.pageUrl, 240));
  if (field) lines.push('【目标字段】' + field);
  lines.push('【生成要求】' + clip(input.spec, MAX_SPEC_CHARS));
  lines.push('请只输出要写入该字段的文本本身。');
  return [
    { role: 'system', content: TEXT_MODEL_SYSTEM_PROMPT },
    { role: 'user', content: lines.join('\n') },
  ];
}

export interface GenerateFieldTextResult {
  ok: boolean;
  text?: string;
  error?: string;
  model?: string;
  ms: number;
}

/**
 * 生成一个字段的纯文本值。
 * @param callImpl 测试可注入；默认走 OpenAI 兼容的 callDeepSeek（一次性请求 + 有界重试）。
 */
export async function generateFieldText(input: {
  settings: any;
  spec: string;
  args?: Record<string, unknown>;
  instruction?: string;
  pageTitle?: string;
  pageUrl?: string;
  signal?: AbortSignal;
  callImpl?: (config: any, messages: any, signal?: AbortSignal) => Promise<string>;
}): Promise<GenerateFieldTextResult> {
  const startedAt = Date.now();
  const spec = clip(input.spec, MAX_SPEC_CHARS);
  if (!spec) {
    return {
      ok: false,
      error: '文本生成要求（generate）为空：请在 type_text 的 generate 中写清要生成什么，或直接给出 value。',
      ms: Date.now() - startedAt,
    };
  }
  const config = resolveTextModelConfig(input.settings);
  if (!config) {
    return {
      ok: false,
      error:
        '独立文本模型未启用或未配置（设置 → 文本生成模型）。请直接在 type_text 的 value 参数给出要写入的文本后重试；不要假设已输入任何内容。',
      ms: Date.now() - startedAt,
    };
  }
  const messages = buildFieldTextMessages({
    spec,
    instruction: input.instruction,
    args: input.args,
    pageTitle: input.pageTitle,
    pageUrl: input.pageUrl,
  });
  try {
    const call = input.callImpl || callDeepSeek;
    const raw = await call(config, messages, input.signal);
    const text = String(raw == null ? '' : raw).trim();
    if (!text) {
      return {
        ok: false,
        error: '文本模型返回了空内容。请在 type_text 的 value 直接给出要写入的文本后重试。',
        model: config.model,
        ms: Date.now() - startedAt,
      };
    }
    if (text.length > MAX_GENERATED_CHARS) {
      return {
        ok: false,
        error: '文本模型返回的内容过长（超过 ' + MAX_GENERATED_CHARS + ' 字符），未写入。请缩短 generate 要求或直接在 value 给出文本。',
        model: config.model,
        ms: Date.now() - startedAt,
      };
    }
    return { ok: true, text, model: config.model, ms: Date.now() - startedAt };
  } catch (error: any) {
    return {
      ok: false,
      error:
        '文本模型调用失败：' +
        String((error && error.message) || error) +
        '。请直接在 type_text 的 value 参数给出文本后重试，不要假设已输入。',
      model: config.model,
      ms: Date.now() - startedAt,
    };
  }
}

/** 设置页/诊断用的可用性摘要（不含密钥）。 */
export function describeTextModel(settings: any): string {
  const cfg = resolveTextModelConfig(settings);
  if (!cfg) return textModelEnabled(settings) ? 'enabled:unconfigured' : 'disabled';
  return 'enabled:' + cfg.model + '@' + cfg.baseUrl;
}