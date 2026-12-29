// P5：独立文本生成模型通道的配置、回退、生成与接线测试。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildFieldTextMessages,
  generateFieldText,
  resolveTextModelConfig,
  textModelEnabled,
} from '../lib/application/agent/text-model.ts';
import {
  TEXT_MODEL_SETTINGS_DEFAULTS,
  mergeTextModelSettings,
} from '../lib/shared/settings.ts';

function mainSettings(extra = {}) {
  return Object.assign(
    {
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'main-key',
      model: 'deepseek-flash',
      requestTimeoutMs: 60000,
    },
    extra
  );
}

test('文本模型配置：默认开启、留空字段归一化、数值边界收敛', () => {
  const defaults = mergeTextModelSettings(undefined);
  assert.deepEqual(defaults, TEXT_MODEL_SETTINGS_DEFAULTS);
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.maxTokens, 1200);
  // 显式 false 才关闭；旧配置没有 enabled 字段按默认开启处理
  assert.equal(mergeTextModelSettings({ enabled: false }).enabled, false);
  assert.equal(mergeTextModelSettings({}).enabled, true);

  const normalized = mergeTextModelSettings({
    enabled: true,
    baseUrl: ' https://text.example/v1/// ',
    apiKey: ' key ',
    model: ' fast-chat ',
    requestTimeoutMs: 1,
    maxRetries: 99,
    maxTokens: 999999,
  });
  assert.equal(normalized.enabled, true);
  assert.equal(normalized.baseUrl, 'https://text.example/v1');
  assert.equal(normalized.apiKey, 'key');
  assert.equal(normalized.model, 'fast-chat');
  assert.equal(normalized.requestTimeoutMs, 15000);
  assert.equal(normalized.maxRetries, 3);
  assert.equal(normalized.maxTokens, 8192);
});

test('文本模型解析：未单独设置默认用主聊天模型；显式关闭才禁用；显式配置优先', () => {
  // 没有 textModel 字段（旧配置/未设置）：默认启用并回落到主聊天模型
  const implicit = resolveTextModelConfig(mainSettings());
  assert.equal(implicit.baseUrl, 'https://api.deepseek.com');
  assert.equal(implicit.apiKey, 'main-key');
  assert.equal(implicit.model, 'deepseek-flash');
  assert.equal(textModelEnabled(mainSettings()), true);
  assert.equal(resolveTextModelConfig(mainSettings({ textModel: { enabled: false } })), null);
  assert.equal(textModelEnabled(mainSettings({ textModel: { enabled: false } })), false);

  const fallback = resolveTextModelConfig(
    mainSettings({ textModel: { enabled: true, baseUrl: '', apiKey: '', model: '' } })
  );
  assert.equal(fallback.baseUrl, 'https://api.deepseek.com');
  assert.equal(fallback.apiKey, 'main-key');
  assert.equal(fallback.model, 'deepseek-flash');
  assert.equal(fallback.maxTokens, 1200);

  const explicit = resolveTextModelConfig(
    mainSettings({
      textModel: {
        enabled: true,
        baseUrl: 'https://fast.example',
        apiKey: 'fast-key',
        model: 'fast-chat',
        requestTimeoutMs: 5000,
        maxRetries: 0,
        maxTokens: 512,
      },
    })
  );
  assert.equal(explicit.baseUrl, 'https://fast.example');
  assert.equal(explicit.apiKey, 'fast-key');
  assert.equal(explicit.model, 'fast-chat');
  assert.equal(explicit.requestTimeoutMs, 5000);
  assert.equal(explicit.maxRetries, 0);
  assert.equal(explicit.maxTokens, 512);

  // 主配置也缺地址/模型时，启用也没法调用
  assert.equal(
    resolveTextModelConfig({ textModel: { enabled: true, baseUrl: '', apiKey: '', model: '' } }),
    null
  );
});

test('字段文本提示：带上任务、字段、生成要求，并要求只输出字段文本', () => {
  const messages = buildFieldTextMessages({
    spec: '写一句不超过 20 字的邮件主题',
    instruction: '给客户发一封确认预约的邮件',
    args: { name: '主题', selector: '#subject' },
    pageTitle: '写邮件',
    pageUrl: 'https://mail.example/compose',
  });
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /只输出/);
  assert.match(messages[1].content, /给客户发一封确认预约的邮件/);
  assert.match(messages[1].content, /写一句不超过 20 字的邮件主题/);
  assert.match(messages[1].content, /name=主题/);
  assert.match(messages[1].content, /selector=#subject/);
});

test('生成字段文本：显式关闭/空输出/调用失败都返回可操作失败，不静默写空值', async () => {
  const disabled = await generateFieldText({
    settings: mainSettings({ textModel: { enabled: false } }),
    spec: '写一个标题',
  });
  assert.equal(disabled.ok, false);
  assert.match(disabled.error, /未启用/);
  assert.match(disabled.error, /value/);

  const enabled = mainSettings({
    textModel: {
      enabled: true,
      baseUrl: '',
      apiKey: '',
      model: '',
      requestTimeoutMs: 5000,
      maxRetries: 0,
      maxTokens: 200,
    },
  });

  const empty = await generateFieldText({
    settings: enabled,
    spec: '写一个标题',
    callImpl: async () => '   ',
  });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /空内容/);

  const failed = await generateFieldText({
    settings: enabled,
    spec: '写一个标题',
    callImpl: async () => {
      throw new Error('HTTP 500');
    },
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /文本模型调用失败/);
  assert.match(failed.error, /value/);
});

test('生成字段文本：未单独配置时默认用主聊天模型（大模型）调用', async () => {
  const settings = mainSettings();
  let seenConfig;
  const result = await generateFieldText({
    settings,
    spec: '写一句预约确认邮件主题',
    callImpl: async (config) => {
      seenConfig = config;
      return '预约确认：周五下午 3 点';
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.model, 'deepseek-flash');
  assert.equal(seenConfig.baseUrl, 'https://api.deepseek.com');
  assert.equal(seenConfig.apiKey, 'main-key');
  assert.equal(seenConfig.model, 'deepseek-flash');
});

test('生成字段文本：使用独立模型配置，裁剪首尾空白，并把提示传给注入的 callImpl', async () => {
  const settings = mainSettings({
    textModel: {
      enabled: true,
      baseUrl: 'https://fast.example/v1',
      apiKey: 'fast-key',
      model: 'fast-chat',
      requestTimeoutMs: 5000,
      maxRetries: 0,
      maxTokens: 321,
    },
  });
  let seenConfig;
  let seenMessages;
  const result = await generateFieldText({
    settings,
    spec: '写一句确认邮件主题',
    instruction: '给客户发预约确认邮件',
    args: { name: '主题' },
    callImpl: async (config, messages) => {
      seenConfig = config;
      seenMessages = messages;
      return '  预约确认：周五下午 3 点  ';
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.text, '预约确认：周五下午 3 点');
  assert.equal(result.model, 'fast-chat');
  assert.equal(seenConfig.model, 'fast-chat');
  assert.equal(seenConfig.baseUrl, 'https://fast.example/v1');
  assert.equal(seenConfig.maxTokens, 321);
  assert.equal(seenMessages.length, 2);
  assert.match(seenMessages[1].content, /预约确认/);
});

