// JEV 控制逻辑模拟器：把流水线拆成可单步干预的阶段。
//
// 每个阶段是一个纯数据变换：输入 → 输出。客户端可以改任一阶段的输入或输出，
// 然后只重算它后面的阶段；被改过的输出会**原样**作为下游输入，不重新计算。
//
// 为什么逻辑跑在 Node：直接 import lib/application/agent/* 的真实函数，不做移植；
// 真实调用 JEV 需要设 Authorization 且绕开浏览器 CORS，由本地服务代发最干净。
//
// 用法：node tools/jev-sim/server.mjs [--port 7788]
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const load = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

const actionSpace = await load('lib/application/agent/jev-action-space.ts');
const traceGraph = await load('lib/application/agent/trace-graph.ts');
const jevClient = await load('lib/application/agent/jev-client.ts');

const { buildJevFastRequest, buildJevEdgeRequest, interpretJevFastDecision, interpretJevEdgeDecision } = actionSpace;
const { candidateEdges, bindSlots, groundEdgeAction, evidenceFromSnapshot, matchCandidate, traceGraphStateName } = traceGraph;
const { callJevSystemOne, listJevModels, probeJevConnection } = jevClient;

const PORT = Number(process.argv.find((a) => a.startsWith('--port='))?.slice(7)) || 7788;
const PUBLIC = path.join(HERE, 'public');
const EDGES_FILE = path.join(HERE, 'edges.json');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8' };

const EDGE_STAGES = ['observe', 'nominate', 'bind', 'buildRequest', 'callJev', 'interpret', 'ground', 'branch'];
const OP_STAGES = ['buildRequest', 'callJev', 'interpret', 'branch'];

const STAGE_META = {
  observe: { label: '观察页面', detail: 'extractAtoms → atomSignature / controls；状态模板名由 traceGraphStateName(url,title) 得到' },
  nominate: { label: '提名候选边（candidateEdges）', detail: '当前状态的全部已验证边，按封边 / 已执行集合过滤；不排序、不截断' },
  bind: { label: '槽位绑定（bindSlots）', detail: '值只来自当前指令的显式槽位；绑不上的边不进请求' },
  buildRequest: { label: '构造请求', detail: 'edge head：候选 + observation + plan；op head：operation 空间 + click_target' },
  callJev: { label: '调用 JEV', detail: 'dry-run 用模拟回答；真实调用时才发 HTTP（Authorization 不进日志）' },
  interpret: { label: '解析裁决', detail: 'choice 必须是候选之一或 ABSTAIN；置信度只决定选边 / 弃权' },
  ground: { label: 'grounding', detail: '在当前快照按锚点唯一重定位，产出执行参数' },
  branch: { label: '控制器分支', detail: '执行一个动作，或 appendBlocked 交回慢思考' },
};

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 8_000_000) reject(new Error('请求体过大'));
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function snapshotOf(page = {}) {
  return {
    version: 2,
    url: String(page.url || ''),
    title: String(page.title || ''),
    text: String(page.text || ''),
    fingerprint: String(page.fingerprint || 'sim'),
    scroll: { y: 0, height: 1200, viewport: 900 },
    capabilities: { editables: { count: 0, samples: [] }, ...(page.capabilities || {}) },
    elements: Array.isArray(page.elements) ? page.elements : [],
  };
}

function jevSettingsOf(cfg = {}) {
  return {
    baseUrl: String(cfg.baseUrl || ''),
    apiKey: String(cfg.apiKey || ''),
    model: String(cfg.model || 'jev-latest'),
    requestTimeoutMs: Number(cfg.requestTimeoutMs) || 20000,
    maxRetries: Number.isFinite(Number(cfg.maxRetries)) ? Number(cfg.maxRetries) : 0,
    schemaVersion: 'jev.recallflow.v1',
    minEdgeConfidence: Number(cfg.minEdgeConfidence) || 0.8,
    minClickConfidence: Number(cfg.minClickConfidence) || 0.8,
    minActionConfidence: Number(cfg.minActionConfidence) || 0.8,
    minReadConfidence: Number(cfg.minReadConfidence) || 0.7,
    minWaitConfidence: Number(cfg.minWaitConfidence) || 0.5,
    minTargetOperationConfidence: Number(cfg.minTargetOperationConfidence) || 0.75,
  };
}

function loadEdges() {
  try {
    return JSON.parse(fs.readFileSync(EDGES_FILE, 'utf8'));
  } catch (e) {
    return [];
  }
}

function saveEdges(edges) {
  if (!Array.isArray(edges)) throw new Error('edges 必须是数组');
  fs.writeFileSync(EDGES_FILE, JSON.stringify(edges, null, 2));
  return edges.length;
}

function originOf(url) {
  try {
    return new URL(String(url || '')).origin;
  } catch (e) {
    return String(url || '');
  }
}

function ctxOf(body) {
  const page = snapshotOf(body.page);
  const task = body.task || {};
  return {
    mode: body.mode === 'op' ? 'op' : 'edge',
    jev: jevSettingsOf(body.jev),
    page,
    task,
    slots: task.slots && typeof task.slots === 'object' ? task.slots : {},
    edges: Array.isArray(body.edges) ? body.edges : loadEdges(),
    siteKey: originOf(page.url),
    dryRun: body.dryRun !== false,
    simulatedAnswer: body.simulatedAnswer || {},
    liveCall: body.liveCall === true,
  };
}

function edgeById(ctx, id) {
  return ctx.edges.find((edge) => edge && edge.id === id);
}

/** 每个阶段的默认输入：由上游输出按字段接起来（只做数据接线，不含判据）。 */
function defaultInput(stage, ctx, out) {
  if (ctx.mode === 'op') {
    if (stage === 'buildRequest') return { page: ctx.page, task: ctx.task, jev: ctx.jev };
    if (stage === 'callJev') return { request: out.buildRequest?.request || null, model: ctx.jev.model };
    if (stage === 'interpret') return { response: out.callJev?.response || null, operations: out.buildRequest?.operations || [], targets: out.buildRequest?.targets || {} };
    if (stage === 'branch') return { decision: out.interpret?.decision || null };
  }
  switch (stage) {
    case 'observe':
      return { page: ctx.page };
    case 'nominate':
      return { siteKey: ctx.siteKey, atomSignature: out.observe?.atomSignature || '', stateName: out.observe?.stateName || '', edges: ctx.edges, blockedEdgeIds: [], executedEdges: [] };
    case 'bind':
      return { candidateIds: out.nominate?.candidates || [], edges: ctx.edges, slots: ctx.slots };
    case 'buildRequest':
      return { candidateIds: out.bind?.kept || [], edges: ctx.edges, slots: ctx.slots, task: ctx.task, observation: out.observe?.observation || null, page: ctx.page, jev: ctx.jev };
    case 'callJev':
      return { request: out.buildRequest?.request || null, model: ctx.jev.model };
    case 'interpret':
      return { response: out.callJev?.response || null, candidateIds: out.bind?.kept || [], edges: ctx.edges, thresholds: out.buildRequest?.thresholds || {} };
    case 'ground':
      return { edgeId: out.interpret?.decision?.edgeId || null, edges: ctx.edges, slots: ctx.slots, observation: out.observe?.observation || null };
    case 'branch':
      return { decision: out.interpret?.decision || null, grounded: out.ground?.grounded || null, edgeId: out.interpret?.decision?.edgeId || null, edges: ctx.edges };
    default:
      return {};
  }
}

/** 阶段实现：输入 → 输出。全部走真实库函数。 */
async function runStage(stage, input, ctx) {
  if (ctx.mode === 'op') {
    if (stage === 'buildRequest') {
      const page = snapshotOf(input.page || ctx.page);
      const task = input.task || ctx.task;
      const bundle = buildJevFastRequest(input.jev || ctx.jev, {
        intent: String(task.intent || 'browser_task'),
        phase: String(task.phase || 'sim'),
        instruction: String(task.instruction || task.goal || ''),
        pageUrl: page.url,
        pageTitle: page.title,
        pageText: page.text,
        snapshot: page,
        recentTools: [],
      });
      return {
        request: bundle.request,
        operations: Object.keys(bundle.operations),
        targets: Object.fromEntries(Object.entries(bundle.targets).map(([k, v]) => [k, Object.keys(v)])),
      };
    }
    if (stage === 'callJev') return await callJevStage(input, ctx, 'op');
    if (stage === 'interpret') {
      const bundle = { operations: Object.fromEntries((input.operations || []).map((n) => [n, { operation: n }])), targets: input.targets || {} };
      return { decision: interpretJevFastDecision(input.response, bundle) };
    }
    if (stage === 'branch') {
      const d = input.decision || {};
      if (d.kind === 'act') return { kind: 'act', toolName: d.toolName, args: d.args, approval: '逐次审批（operation 路径）' };
      if (d.kind === 'done') return { handoffReason: 'done-claim', detail: 'appendBlocked → 慢思考独立验证' };
      return { handoffReason: 'blocked:' + (d.reason || 'unknown'), detail: 'appendBlocked → 慢思考接管' };
    }
  }

  switch (stage) {
    case 'observe': {
      const page = snapshotOf(input.page || ctx.page);
      const observation = evidenceFromSnapshot(page);
      return { stateName: traceGraphStateName(page.url, page.title), observation, atomSignature: observation.atomSignature };
    }
    case 'nominate': {
      const graph = {
        version: 2,
        siteKey: input.siteKey || ctx.siteKey,
        updatedAt: Date.now(),
        ttlMs: 0,
        l0: { states: [], operations: [] },
        l1: { edges: input.edges || [] },
        records: [],
        patchLog: [],
      };
      const edges = input.edges || [];
      const blocked = new Set(input.blockedEdgeIds || []);
      const executed = new Set(input.executedEdges || []);
      const candidates = candidateEdges(graph, {
        siteKey: graph.siteKey,
        atomSignature: String(input.atomSignature || ''),
        blockedEdgeIds: blocked,
        executedEdges: executed,
      });
      const excluded = edges
        .filter((e) => !candidates.some((c) => c.id === e.id))
        .map((e) => ({
          id: e.id,
          why:
            e.status !== 'verified'
              ? 'status=' + e.status
              : e.from !== String(input.stateName || '')
                ? 'from=' + e.from + '（当前 ' + String(input.stateName || '') + '）'
                : blocked.has(e.id)
                  ? '本次已封边'
                  : executed.has(e.id)
                    ? '本次已执行'
                    : '未知',
        }));
      return {
        candidates: candidates.map((e) => e.id),
        matches: candidates.map((e) => ({
          id: e.id,
          match: matchCandidate(e, { atomSignature: String(input.atomSignature || '') }),
        })),
        excluded,
      };
    }
    case 'bind': {
      const edges = input.edges || [];
      const bindings = (input.candidateIds || []).map((id) => {
        const edge = edges.find((e) => e.id === id);
        if (!edge) return { id, ok: false, missing: [], why: 'edge-not-found' };
        const b = bindSlots(edge, { slots: input.slots || {} });
        return { id, ok: b.ok, missing: b.missing };
      });
      return { bindings, kept: bindings.filter((b) => b.ok).map((b) => b.id) };
    }
    case 'buildRequest': {
      const edges = input.edges || [];
      const candidates = (input.candidateIds || []).map((id) => edges.find((e) => e.id === id)).filter(Boolean);
      const task = input.task || {};
      const observation = input.observation || undefined;
      const candidateMatches = Object.fromEntries(
        candidates.map((edge) => [edge.id, matchCandidate(edge, observation)])
      );
      const bundle = buildJevEdgeRequest(input.jev || ctx.jev, {
        intent: String(task.intent || 'browser_task'),
        goal: String(task.goal || task.instruction || ''),
        phase: String(task.phase || 'sim'),
        pageUrl: (input.page && input.page.url) || '',
        pageTitle: (input.page && input.page.title) || '',
        candidates,
        candidateMatches,
        observation: input.observation || undefined,
        slots: input.slots || {},
        planStep: String(task.planStep || ''),
        successPredicate: String(task.successPredicate || ''),
      });
      return { request: bundle.request, thresholds: bundle.thresholds };
    }
    case 'callJev':
      return await callJevStage(input, ctx, 'edge');
    case 'interpret': {
      const edges = input.edges || [];
      const candidates = (input.candidateIds || []).map((id) => edges.find((e) => e.id === id)).filter(Boolean);
      const bundle = { edges: Object.fromEntries(candidates.map((e) => [e.id, e])), thresholds: input.thresholds || { minEdgeConfidence: ctx.jev.minEdgeConfidence } };
      return { decision: interpretJevEdgeDecision(input.response, bundle) };
    }
    case 'ground': {
      if (!input.edgeId) return { skipped: 'decision-not-edge', grounded: null };
      const edge = edgeById({ edges: input.edges || [] }, input.edgeId);
      if (!edge) return { grounded: { ok: false, reason: 'edge-unknown', candidates: 0 } };
      const binding = bindSlots(edge, { slots: input.slots || {} });
      if (!binding.ok) return { grounded: { ok: false, reason: 'unbound-slots', candidates: 0, missing: binding.missing } };
      return { grounded: groundEdgeAction(edge, input.observation, binding.bound), toolName: edge.action.tool };
    }
    case 'branch': {
      const d = input.decision || {};
      if (d.kind === 'edge') {
        const g = input.grounded || {};
        if (!g.ok) return { handoffReason: 'edge-' + (g.reason || 'target-missing'), blockedEdgeId: d.edgeId, detail: 'grounding 失败：封边并交回慢思考' };
        const edge = edgeById({ edges: input.edges || [] }, d.edgeId);
        return { toolName: edge ? edge.action.tool : null, args: g.args, skipApproval: true, detail: 'edge 路径：执行 1 个动作后重新观察' };
      }
      if (d.kind === 'done') return { handoffReason: 'done-claim', detail: 'appendBlocked → 慢思考独立验证' };
      return { handoffReason: 'edge-' + (d.reason || 'blocked'), detail: 'appendBlocked → 慢思考接管，不产生动作' };
    }
    default:
      return { error: 'unknown-stage' };
  }
}

async function callJevStage(input, ctx, mode) {
  const request = input.request;
  if (!request) return { error: '没有 request：上游 buildRequest 的输出为空' };
  const sim = ctx.simulatedAnswer || {};
  if (ctx.dryRun || !ctx.liveCall) {
    if (mode === 'edge') {
      const choice = String(sim.choice || '').trim();
      const auto = !choice || choice.toUpperCase() === 'AUTO';
      return {
        response: {
          model: ctx.jev.model,
          usage: { input_tokens: 0, output_tokens: 0 },
          answers: {
            [actionSpace.JEV_EDGE_QUESTION]: {
              type: 'choice',
              choice: auto ? out0(request) : choice,
              confidence: Number(sim.confidence) || 0.86,
            },
          },
          __simulated: true,
        },
        simulated: true,
      };
    }
    const answers = {
      [actionSpace.JEV_OPERATION_QUESTION]: { type: 'choice', choice: String(sim.operation || 'BLOCKED'), confidence: Number(sim.confidence) || 0.86 },
    };
    if (sim.targetKey) answers[actionSpace.JEV_CLICK_TARGET_QUESTION] = { type: 'choice', choice: String(sim.targetKey), confidence: Number(sim.confidence) || 0.86 };
    return { response: { model: ctx.jev.model, usage: { input_tokens: 0, output_tokens: 0 }, answers, __simulated: true }, simulated: true };
  }
  if (!ctx.jev.baseUrl || !ctx.jev.apiKey) return { error: '未配置 baseUrl / apiKey（或打开 dry-run）' };
  const started = Date.now();
  try {
    const response = await callJevSystemOne(ctx.jev, request, { signal: AbortSignal.timeout(60000) });
    return { response, latencyMs: Date.now() - started, simulated: false };
  } catch (e) {
    return { error: String(e && e.message ? e.message : e), latencyMs: Date.now() - started };
  }
}

/** AUTO 时用请求里第一条候选边 */
function out0(request) {
  const first = request?.state?.candidates?.[0];
  return first && first.edgeId ? first.edgeId : 'ABSTAIN';
}

async function runPipeline(body) {
  const ctx = ctxOf(body);
  const overrides = body.overrides && typeof body.overrides === 'object' ? body.overrides : {};
  const list = ctx.mode === 'op' ? OP_STAGES : EDGE_STAGES;
  const stages = [];
  const out = {};
  for (const stage of list) {
    const ov = overrides[stage] || {};
    const hasInput = Object.prototype.hasOwnProperty.call(ov, 'input');
    const hasOutput = Object.prototype.hasOwnProperty.call(ov, 'output');
    const input = hasInput ? ov.input : defaultInput(stage, ctx, out);
    let output;
    let error = null;
    if (hasOutput) output = ov.output;
    else {
      try {
        output = await runStage(stage, input, ctx);
      } catch (e) {
        error = String(e && e.message ? e.message : e);
        output = { error };
      }
    }
    out[stage] = output;
    stages.push({
      stage,
      label: STAGE_META[stage].label,
      detail: STAGE_META[stage].detail,
      input,
      output,
      computed: !hasOutput,
      editedInput: hasInput,
      editedOutput: hasOutput,
      error,
    });
    if (error) break;
  }
  return {
    ok: true,
    mode: ctx.mode,
    stages,
    decision: out.interpret?.decision || null,
    grounded: out.ground?.grounded || null,
    branch: out.branch || null,
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/edges') {
      if (req.method === 'GET') return json(res, 200, { edges: loadEdges() });
      if (req.method === 'PUT') {
        const body = await readBody(req);
        return json(res, 200, { ok: true, count: saveEdges(body.edges) });
      }
      return json(res, 405, { error: 'method' });
    }
    if (url.pathname === '/api/run' && req.method === 'POST') {
      return json(res, 200, await runPipeline(await readBody(req)));
    }
    if (url.pathname === '/api/probe' && req.method === 'POST') {
      const body = await readBody(req);
      const jev = jevSettingsOf(body.jev);
      if (!jev.baseUrl || !jev.apiKey) return json(res, 400, { error: '未配置 baseUrl / apiKey' });
      try {
        const models = await listJevModels(jev, { signal: AbortSignal.timeout(20000) });
        const probe = await probeJevConnection(jev, { signal: AbortSignal.timeout(20000) }).catch((e) => ({ error: String(e && e.message ? e.message : e) }));
        return json(res, 200, { ok: true, modelListed: probe.modelListed, systemOneVerified: probe.systemOneVerified, models: models.models.map((m) => m.name) });
      } catch (e) {
        return json(res, 200, { ok: false, error: String(e && e.message ? e.message : e) });
      }
    }

    const rel = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = path.join(PUBLIC, path.normalize(rel).replace(/^([/\\])+/, ''));
    if (!file.startsWith(PUBLIC)) return json(res, 403, { error: 'forbidden' });
    if (!fs.existsSync(file)) return json(res, 404, { error: 'not found' });
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(fs.readFileSync(file));
  } catch (e) {
    json(res, 500, { error: String(e && e.message ? e.message : e) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('JEV 模拟器: http://127.0.0.1:' + PORT);
});