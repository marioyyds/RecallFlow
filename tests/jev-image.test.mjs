// JEV 可选截图输入：请求挂载、规则、采集与失败回退。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  JEV_IMAGE_MAX_DATA_URL_CHARS,
  JEV_IMAGE_SUPPLEMENT_RULES,
  attachJevImage,
  toJevImageInput,
} from '../lib/application/agent/jev-image.ts';
import {
  buildJevEdgeRequest,
  buildJevFastRequest,
} from '../lib/application/agent/jev-action-space.ts';
import { JevFastController } from '../lib/application/agent/jev-controller.ts';
import { restoreJevLoopState } from '../lib/application/agent/jev-loop-state.ts';
import { captureJevDecisionImage } from '../lib/application/agent/tools.ts';

const DATA_URL = 'data:image/jpeg;base64,AAAA';

function snapshot() {
  return {
    version: 2,
    url: 'https://example.com/orders',
    title: 'Orders',
    text: '订单列表',
    fingerprint: 'fp-1',
    elements: [
      { ref: 'rf-1', role: 'button', label: 'Create', selector: '#create', inViewport: true },
    ],
  };
}

function makeState() {
  const state = {
    settings: {
      apiKey: 'chat',
      model: 'chat',
      baseUrl: 'https://example.test',
      jev: {
        enabled: true,
        shadowMode: false,
        imageInput: true,
        baseUrl: 'https://jev.test',
        apiKey: 'jev',
        model: 'jev-latest',
        requestTimeoutMs: 1000,
        maxRetries: 0,
        maxAttemptsPerRun: 20,
        maxConsecutiveActions: 1,
        maxRepeatedActionsWithoutProgress: 3,
        snapshotLeaseMs: 300,
      },
      traceGraph: { enabled: false, mode: 'record', shadowMode: true, ttlMs: 1_800_000 },
    },
    intent: 'browser_task',
    instruction: '创建订单',
    selectedText: '',
    detected: { sourceText: '创建订单' },
    ctx: {
      pageUrl: 'https://example.com/orders',
      pageTitle: 'Orders',
      page: '订单列表',
      tabId: 7,
      lastSnapshot: snapshot(),
      lastSnapshotAt: Date.now() - 10,
      lastMutationAt: 0,
      lastEvidence: '',
      lastReadFullText: '',
      plan: [],
      planVersion: 1,
      traceGraphSlots: {},
    },
    ranToolNames: [],
    failedToolNames: [],
    toolCallCount: 0,
    jevLoop: restoreJevLoopState(null),
    messages: [],
    totalTokens: 0,
    traces: [],
    trace(entry) {
      this.traces.push(entry);
    },
    emit() {},
  };
  return state;
}

function blockedResponse() {
  return {
    model: 'jev',
    answers: { operation: { type: 'choice', choice: 'BLOCKED', confidence: 0.9 } },
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

async function runController(state, captureImage) {
  let requests = [];
  let captureCalls = 0;
  const controller = new JevFastController(
    state,
    { async process() { return { kind: 'continue', toolMs: 1 }; } },
    new AbortController().signal,
    async (_settings, request) => {
      requests.push(request);
      return blockedResponse();
    },
    async () => {},
    async () => null,
    async () => {
      captureCalls += 1;
      return captureImage();
    }
  );
  const outcome = await controller.runAvailable(0, async () => {});
  return { outcome, requests, captureCalls };
}

test('图片 data URL 护栏：只接受受支持的 JPEG/PNG/WebP base64，大小有界；缺失/非法不挂 image 字段', () => {
  assert.deepEqual(toJevImageInput(DATA_URL), { url: DATA_URL });
  assert.deepEqual(
    toJevImageInput('data:image/png;base64,AAAA'),
    { url: 'data:image/png;base64,AAAA' }
  );
  assert.deepEqual(
    toJevImageInput(' data:image/webp;base64,AAAA '),
    { url: 'data:image/webp;base64,AAAA' }
  );
  assert.equal(toJevImageInput('https://example.com/a.jpg'), null);
  assert.equal(toJevImageInput('data:image/svg+xml;base64,AAAA'), null);
  assert.equal(toJevImageInput('data:image/jpeg;base64,<script>'), null);
  assert.equal(toJevImageInput(''), null);
  assert.equal(toJevImageInput(null), null);
  assert.equal(toJevImageInput(DATA_URL + 'A'.repeat(JEV_IMAGE_MAX_DATA_URL_CHARS)), null);

  const request = {};
  assert.equal(attachJevImage(request, DATA_URL), true);
  assert.deepEqual(request.image, { url: DATA_URL });
  const noImage = {};
  assert.equal(attachJevImage(noImage, 'not-an-image'), false);
  assert.equal('image' in noImage, false);
});

test('operation 请求：仅当 image data URL 合法时附 image 字段并追加截图规则；不带图时请求形状不变', () => {
  const baseContext = {
    intent: 'browser_task',
    phase: 'list',
    instruction: '创建订单',
    pageUrl: 'https://example.com/orders',
    pageTitle: 'Orders',
    pageText: '订单列表',
    snapshot: snapshot(),
  };
  const withoutImage = buildJevFastRequest({ model: 'jev-latest' }, baseContext);
  assert.equal('image' in withoutImage.request, false);
  assert.equal(
    withoutImage.request.questions.operation.instructions.rules.includes('current viewport screenshot'),
    false
  );

  const withImage = buildJevFastRequest(
    { model: 'jev-latest' },
    { ...baseContext, image: DATA_URL }
  );
  assert.deepEqual(withImage.request.image, { url: DATA_URL });
  assert.equal(
    withImage.request.questions.operation.instructions.rules.includes(JEV_IMAGE_SUPPLEMENT_RULES),
    true
  );
  // 只把 image 作为补充证据；快路动作空间本身不变（仍只允许 ref 目标）
  assert.equal(withImage.operations.TYPE_TEXT, undefined);
});

test('edge 请求：合法截图挂 image 字段并追加规则；非法截图会被丢弃', () => {
  const context = {
    intent: 'browser_task',
    goal: '创建订单',
    phase: 'list',
    pageUrl: 'https://example.com/orders',
    pageTitle: 'Orders',
    candidates: [],
    slots: {},
  };
  const withoutImage = buildJevEdgeRequest({ model: 'jev-latest' }, context);
  assert.equal('image' in withoutImage.request, false);

  const withImage = buildJevEdgeRequest({ model: 'jev-latest' }, { ...context, image: DATA_URL });
  assert.deepEqual(withImage.request.image, { url: DATA_URL });
  assert.equal(
    withImage.request.questions.edge.instructions.rules.includes(JEV_IMAGE_SUPPLEMENT_RULES),
    true
  );

  const invalidImage = buildJevEdgeRequest(
    { model: 'jev-latest' },
    { ...context, image: 'data:text/html;base64,AAAA' }
  );
  assert.equal('image' in invalidImage.request, false);
});

test('控制器：imageInput 开启时把截图 data URL 挂到 JEV 请求，并记 jev-image trace', async () => {
  const state = makeState();
  const { requests, captureCalls, outcome } = await runController(state, async () => ({
    ok: true,
    dataUrl: DATA_URL,
    bytes: 3,
    ms: 4,
    format: 'jpeg',
  }));
  assert.equal(outcome.kind, 'skipped');
  assert.equal(captureCalls, 1);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].image, { url: DATA_URL });
  assert.ok(state.traces.some((entry) => entry.phase === 'jev-image' && entry.ok === true));
});

test('控制器：截图失败/超时不会阻塞决策，请求退回纯文本并留下失败 trace', async () => {
  const state = makeState();
  const { requests, captureCalls } = await runController(state, async () => ({
    ok: false,
    reason: '截图超时',
    timedOut: true,
    ms: 15,
  }));
  assert.equal(captureCalls, 1);
  assert.equal(requests.length, 1, '截图失败仍然要调 JEV 决策');
  assert.equal('image' in requests[0], false);
  assert.ok(
    state.traces.some(
      (entry) =>
        entry.phase === 'jev-image' &&
        entry.ok === false &&
        entry.reason === '截图超时' &&
        entry.timedOut === true
    )
  );
});

test('控制器：imageInput 关闭时不截图、不传 image', async () => {
  const state = makeState();
  state.settings.jev.imageInput = false;
  const { requests, captureCalls } = await runController(state, async () => {
    throw new Error('不应调用截图');
  });
  assert.equal(captureCalls, 0);
  assert.equal(requests.length, 1);
  assert.equal('image' in requests[0], false);
});

test('截图采集：用注入的 CDP 产出 JPEG data URL；CDP 不可用返回 ok:false', async () => {
  const ctx = { settings: { cdpEnabled: true }, tabId: 3 };
  let seen;
  const ok = await captureJevDecisionImage(ctx, {
    cdpAllowed: () => true,
    screenshotAttempts: (_kind, _quality) => [{ format: 'jpeg', quality: 55 }],
    cdp: {
      async screenshot(tabId, options) {
        seen = { tabId, options };
        return 'AAAA';
      },
    },
    budgetMs: 200,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.dataUrl, 'data:image/jpeg;base64,AAAA');
  assert.equal(ok.format, 'jpeg');
  assert.equal(seen.tabId, 3);
  assert.equal(seen.options.format, 'jpeg');
  assert.equal(seen.options.fullPage, false);

  const noCdp = await captureJevDecisionImage(ctx, {
    cdpAllowed: () => false,
    screenshotAttempts: () => [{ format: 'jpeg', quality: 55 }],
    cdp: { async screenshot() { throw new Error('不应调用'); } },
  });
  assert.equal(noCdp.ok, false);
  assert.match(noCdp.reason, /CDP/);
});