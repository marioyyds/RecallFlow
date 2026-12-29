// JEV 模拟器前端：收集参数、发起 /api/run、把每一步的输入/输出摊开。
// 业务判据全部在 ../server.mjs（import lib 真实函数），这里不复制任何一条。

const el = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const pretty = (v) => JSON.stringify(v, null, 2);
const hasValue = (v) => v !== null && v !== undefined && !(typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);

const PRESETS = {
  pr: {
    label: 'PR 创建页（PRFormPage）',
    page: {
      url: 'https://example.test/pull/compare',
      title: 'Create Pull Request',
      text: '填写标题 描述 创建 PR 提交列表',
      elements: [
        { ref: 'rf-1', tag: 'input', role: 'textbox', type: 'text', label: '填写标题', placeholder: '请输入标题', valuePresent: false, inViewport: true, selector: 'input#title' },
        { ref: 'rf-2', tag: 'div', role: 'textbox', label: '描述', valuePresent: false, inViewport: true, selector: 'div.editor__body' },
        { ref: 'rf-3', tag: 'button', role: 'button', label: '创建 PR', inViewport: true, selector: 'button#create' },
        { ref: 'rf-4', tag: 'div', role: 'button', label: '提交列表', inViewport: true, selector: 'div.commit-list' }
      ]
    },
    task: {
      intent: 'browser_task',
      goal: '在这个仓库创建成本域 PR，标题与描述按我给的写',
      slots: { title: '【成本域】拆分成本中心与分摊规则', description: '把成本域页面拆成三层：成本中心、成本项、分摊规则。\n\n- 迁移旧数据\n- 补单测' },
      planStep: '填好标题与描述后点创建',
      successPredicate: 'PR 详情页出现且标题与描述一致'
    }
  },
  md: {
    label: 'CSDN 编辑器（MdPage）',
    page: {
      url: 'https://editor.csdn.net/md/',
      title: '写文章-CSDN博客',
      text: '请输入文章标题（5~100个字） 保存草稿 发布文章',
      elements: [
        { ref: 'rf-1', tag: 'pre', role: '', label: '', inViewport: true, selector: 'pre.editor__inner:nth-of-type(1)' },
        { ref: 'rf-2', tag: 'input', role: '', type: 'text', label: '请输入文章标题（5~100个字）', placeholder: '请输入文章标题（5~100个字）', valuePresent: false, inViewport: true, selector: 'input.article-title' },
        { ref: 'rf-3', tag: 'button', role: 'button', label: '保存草稿', inViewport: true, selector: 'button.save' },
        { ref: 'rf-4', tag: 'button', role: 'button', label: '发布文章', inViewport: true, selector: 'button.publish' }
      ]
    },
    task: {
      intent: 'browser_task',
      goal: '写一篇 GraphRAG 的调研文章并发到 CSDN',
      slots: { body: '## 一、GraphRAG 是什么\n\nGraphRAG = Graph + RAG……' },
      planStep: '把正文写进 Markdown 编辑器',
      successPredicate: '编辑器正文含二级标题与代码块'
    }
  }
};

const state = { mode: 'edge', edges: [], result: null, overrides: {}, editingIndex: null, editingSlots: [] };

/* ---------- 场景 ---------- */
function loadPreset(key) {
  const p = PRESETS[key];
  if (!p) return;
  el('pageUrl').value = p.page.url;
  el('pageTitle').value = p.page.title;
  el('pageText').value = p.page.text;
  el('elements').value = pretty(p.page.elements);
  el('intent').value = p.task.intent;
  el('goal').value = p.task.goal;
  el('slots').value = pretty(p.task.slots);
  el('planStep').value = p.task.planStep;
  el('successPredicate').value = p.task.successPredicate;
  el('preset').value = key;
}

/* ---------- 状态条 ---------- */
function renderStatus() {
  const host = (() => {
    try {
      return new URL(el('baseUrl').value.trim()).host || '未配置 baseUrl';
    } catch (e) {
      return '未配置 baseUrl';
    }
  })();
  const dry = el('dryRun').checked;
  const hasKey = Boolean(el('apiKey').value.trim());
  el('statusline').innerHTML = [
    '<span class="pill">' + esc(el('model').value.trim() || 'no-model') + '</span>',
    '<span class="pill">' + esc(host) + '</span>',
    '<span class="pill">minEdge ' + esc(el('minEdgeConfidence').value) + '</span>'
  ].join('');
  el('dryLabel').textContent = dry ? 'dry-run（不发请求）' : hasKey ? '真实调用' : '真实调用 · 缺 apiKey';
  el('dryLabel').className = 'switch-label ' + (dry ? 'warn' : hasKey ? 'ok' : 'warn');
}

/* ---------- 证据边 ---------- */
// 本次运行里每条边的处境：提名 / 被排除（原因）/ 槽位缺失
function runDiagnosis() {
  const nominee = new Set();
  const excluded = new Map();
  const missing = new Map();
  for (const stage of (state.result && state.result.stages) || []) {
    if (stage.stage === 'nominate') {
      (stage.output?.candidates || []).forEach((id) => nominee.add(id));
      (stage.output?.excluded || []).forEach((x) => excluded.set(x.id, x.why));
    }
    if (stage.stage === 'bind') {
      for (const b of stage.output?.bindings || []) if (!b.ok) missing.set(b.id, b.missing || []);
    }
  }
  return { nominee, excluded, missing };
}

function edgeBadge(edge, diag) {
  if (diag.excluded.has(edge.id)) {
    const why = diag.excluded.get(edge.id);
    return '<span class="badge off" title="' + esc(why) + '">排除 · ' + esc(why.slice(0, 28)) + '</span>';
  }
  if (!diag.nominee.has(edge.id)) return '<span class="badge muted">未参与本次运行</span>';
  const miss = diag.missing.get(edge.id);
  if (miss && miss.length) return '<span class="badge warn" title="缺 ' + esc(miss.join(',')) + '">提名 · 缺 ' + esc(miss.map((m) => '@' + m).join(' ')) + '</span>';
  return '<span class="badge on">提名 · 可绑定</span>';
}

function renderEdges() {
  el('edgeCount').textContent = String(state.edges.length);
  const diag = runDiagnosis();
  const box = el('edgeList');
  box.innerHTML = '';
  state.edges.forEach((edge, index) => {
    const card = document.createElement('div');
    card.className = 'edge';
    const risky = edge.r === 'high';
    card.innerHTML =
      '<div class="edge-head">' +
      '<span class="id">' + esc(edge.id) + '</span>' +
      '<span class="badge-slot">' + edgeBadge(edge, diag) + '</span>' +
      '<span class="meta">' + esc(edge.from) + ' → ' + esc(edge.to) + ' · ' + esc(edge.action?.tool || '?') +
      ' · <span class="' + (risky ? 'risk-high' : '') + '">' + esc(edge.r || '-') + '</span>' +
      ' · ' + ((edge.slots || []).length ? esc(edge.slots.map((s) => '@' + s.name).join(' ')) : '无槽位') +
      '</span>' +
      '</div>' +
      '<div class="edge-actions">' +
      '<button class="mini" data-edit="' + index + '">编辑</button>' +
      '<button class="mini" data-dup="' + index + '">复制</button>' +
      '<button class="mini" data-del="' + index + '">删除</button>' +
      '<button class="mini" data-json="' + index + '">JSON</button>' +
      '</div>' +
      '<textarea data-edge="' + index + '" rows="8" spellcheck="false" hidden></textarea>';
    box.appendChild(card);
    card.querySelector('textarea').value = pretty(edge);
  });
  box.querySelectorAll('[data-edit]').forEach((btn) => (btn.onclick = () => openEditor(Number(btn.dataset.edit))));
  box.querySelectorAll('[data-dup]').forEach((btn) => (btn.onclick = () => duplicateEdge(Number(btn.dataset.dup))));
  box.querySelectorAll('[data-del]').forEach((btn) => {
    btn.onclick = () => {
      state.edges.splice(Number(btn.dataset.del), 1);
      renderEdges();
      run();
    };
  });
  box.querySelectorAll('[data-json]').forEach((btn) => {
    btn.onclick = () => {
      const area = btn.closest('.edge').querySelector('textarea');
      area.hidden = !area.hidden;
    };
  });
  box.querySelectorAll('[data-edge]').forEach((area) => {
    area.onchange = () => {
      try {
        state.edges[Number(area.dataset.edge)] = JSON.parse(area.value);
        area.classList.remove('bad');
        renderEdges();
        run();
      } catch (e) {
        area.classList.add('bad');
      }
    };
  });
}

/* ---------- 边编辑器 ---------- */
const TOOL_SLOT_HINT = { type_text: 'string', select_option: 'string', press_key: 'string' };

function blankEdge() {
  return {
    id: 'e.new-' + (state.edges.length + 1),
    identityVersion: 4,
    from: 'PRFormPage',
    to: 'PRFormPage',
    g: 'click_element「新的目标」',
    action: { tool: 'click_element', argsTemplate: { selector: 'button#new' }, risk: 'low' },
    slots: [],
    s: { selector: 'button#new', semanticAnchor: { role: 'button', name: '新的目标', kind: 'content' } },
    r: 'low',
    phiMinus: [],
    phiPlus: { kind: 'url_pattern', expr: '/', source: 'structured' },
    provenance: { recordIds: ['sim-new'], verifiedAt: 0, siteKey: 'sim', ttlMs: 0 },
    status: 'verified'
  };
}

function openEditor(index) {
  state.editingIndex = index;
  const edge = index == null ? blankEdge() : state.edges[index];
  state.editingBase = JSON.parse(JSON.stringify(edge));
  el('edgeDialogTitle').textContent = index == null ? '新增证据边' : '编辑 ' + edge.id;
  el('fId').value = edge.id || '';
  el('fStatus').value = edge.status || 'verified';
  el('fFrom').value = edge.from || '';
  el('fTo').value = edge.to || '';
  el('fGoal').value = edge.g || '';
  el('fTool').value = edge.action?.tool || 'click_element';
  el('fRisk').value = edge.action?.risk || 'low';
  el('fArgs').value = pretty(edge.action?.argsTemplate || {});
  el('fSelector').value = edge.s?.selector || '';
  el('fRole').value = edge.s?.semanticAnchor?.role || '';
  el('fName').value = edge.s?.semanticAnchor?.name || '';
  el('fKind').value = edge.s?.semanticAnchor?.kind || '';
  el('fR').value = edge.r || 'low';
  const advanced = { ...edge };
  delete advanced.id; delete advanced.status; delete advanced.from; delete advanced.to; delete advanced.g;
  delete advanced.action; delete advanced.slots; delete advanced.s; delete advanced.r;
  el('fAdvanced').value = pretty(advanced);
  renderSlots(edge.slots || []);
  el('edgeErr').textContent = '';
  updateAnchorHint();
  el('edgeDialog').showModal();
}

function renderSlots(slots) {
  el('slotRows').innerHTML = slots
    .map(
      (slot, i) =>
        '<div class="slot-row">' +
        '<input data-slot="name" data-i="' + i + '" value="' + esc(slot.name || '') + '" placeholder="name" />' +
        '<input data-slot="type" data-i="' + i + '" value="' + esc(slot.type || '') + '" placeholder="type" />' +
        '<select data-slot="source" data-i="' + i + '">' +
        '<option value="current_instruction"' + (slot.source === 'current_instruction' ? ' selected' : '') + '>current_instruction</option>' +
        '<option value="plan"' + (slot.source === 'plan' ? ' selected' : '') + '>plan</option>' +
        '<option value="fenced"' + (slot.source === 'fenced' ? ' selected' : '') + '>fenced</option>' +
        '</select>' +
        '<label class="check inline"><input type="checkbox" data-slot="highRisk" data-i="' + i + '"' + (slot.highRisk ? ' checked' : '') + ' />高风险</label>' +
        '<button type="button" class="mini" data-slot-del="' + i + '">−</button>' +
        '</div>'
    )
    .join('');
  el('slotRows').querySelectorAll('[data-slot-del]').forEach((btn) => {
    btn.onclick = () => {
      state.editingSlots.splice(Number(btn.dataset.slotDel), 1);
      renderSlots(state.editingSlots);
    };
  });
  el('slotRows').querySelectorAll('[data-slot]').forEach((input) => {
    input.onchange = () => {
      const i = Number(input.dataset.i);
      const key = input.dataset.slot;
      if (!state.editingSlots[i]) state.editingSlots[i] = {};
      state.editingSlots[i][key] = key === 'highRisk' ? input.checked : input.value;
    };
  });
  state.editingSlots = slots.map((s) => ({ ...s }));
}

function readEditor() {
  let args;
  let advanced;
  try {
    args = JSON.parse(el('fArgs').value || '{}');
  } catch (e) {
    throw new Error('argsTemplate 不是合法 JSON');
  }
  try {
    advanced = JSON.parse(el('fAdvanced').value || '{}');
  } catch (e) {
    throw new Error('高级 JSON 不是合法对象');
  }
  const base = state.editingBase || {};
  const anchor = {
    ...(base.s?.semanticAnchor || {}),
    role: el('fRole').value.trim() || undefined,
    name: el('fName').value.trim() || undefined,
    kind: el('fKind').value || undefined
  };
  Object.keys(anchor).forEach((k) => anchor[k] === undefined && delete anchor[k]);
  return {
    ...base,
    ...advanced,
    id: el('fId').value.trim() || 'e.untitled',
    status: el('fStatus').value,
    from: el('fFrom').value.trim(),
    to: el('fTo').value.trim(),
    g: el('fGoal').value.trim(),
    action: { ...(base.action || {}), tool: el('fTool').value, risk: el('fRisk').value, argsTemplate: args },
    slots: (state.editingSlots || []).filter((s) => s && s.name),
    s: { ...(base.s || {}), selector: el('fSelector').value.trim() || undefined, semanticAnchor: anchor },
    r: el('fR').value
  };
}

function saveEditor() {
  let edge;
  try {
    edge = readEditor();
  } catch (e) {
    el('edgeErr').textContent = String(e.message || e);
    return;
  }
  if (state.editingIndex == null) state.edges.push(edge);
  else state.edges[state.editingIndex] = edge;
  el('edgeDialog').close();
  renderEdges();
  run();
}

function duplicateEdge(index) {
  const copy = JSON.parse(JSON.stringify(state.edges[index]));
  copy.id = copy.id + '-copy';
  state.edges.splice(index + 1, 0, copy);
  renderEdges();
  run();
}

/* 锚点命中预测：直接对着当前页面 elements 算一遍，省得反复跑 */
function updateAnchorHint() {
  let elements = [];
  try {
    elements = JSON.parse(el('elements').value || '[]');
  } catch (e) {
    el('anchorHint').textContent = '页面 elements 不是合法 JSON，无法预测锚点';
    return;
  }
  const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const selector = el('fSelector').value.trim();
  const role = norm(el('fRole').value);
  const name = norm(el('fName').value);
  const kind = el('fKind').value;
  // 先判「这条边属于哪个状态」：跨状态的边根本不会参与本次运行，别让人以为是锚点写错了。
  const currentState = state.result?.steps?.[0]?.output?.stateName;
  const edgeFrom = el('fFrom').value.trim();
  if (currentState && edgeFrom && edgeFrom !== currentState) {
    el('anchorHint').className = 'span2 anchor-hint bad';
    el('anchorHint').innerHTML =
      '这条边属于 <b>' + esc(edgeFrom) + '</b>，当前运行的状态是 <b>' + esc(currentState) + '</b> —— 它不会被提名。切到对应预设，或把 from 改成当前状态。';
    return;
  }
  const nameOf = (e) => norm(e.label || e.name || e.placeholder || e.href || e.ref);
  const selHits = selector ? elements.filter((e) => String(e.selector || '') === selector) : [];
  const nameHits = elements.filter(
    (e) => (!role || norm(e.role || e.tag) === role) && (!name || nameOf(e) === name)
  );
  const effective = kind === 'selector' ? 'selector' : name || role ? 'name+role' : 'selector';
  const hit = effective === 'selector' ? selHits : nameHits;
  const bad = hit.length !== 1;
  el('anchorHint').className = 'span2 anchor-hint ' + (bad ? 'bad' : 'ok');
  el('anchorHint').innerHTML =
    '当前页面预测（按 <b>' + effective + '</b>）：命中 <b>' + hit.length + '</b> 个' +
    (hit.length === 1 ? ' ✓ 可唯一重定位' : hit.length === 0 ? ' ✗ 会 target-missing' : ' ✗ 会 target-ambiguous') +
    '　·　selector 命中 ' + selHits.length + '　·　name+role 命中 ' + nameHits.length;
  if (kind === 'selector' && !selector) el('anchorHint').innerHTML += '　·　⚠ kind=selector 但没有 selector';
}
['fSelector', 'fRole', 'fName', 'fKind'].forEach((id) => {
  el(id).oninput = updateAnchorHint;
  el(id).onchange = updateAnchorHint;
});
el('elements').onchange = updateAnchorHint;
function payload() {
  let slots = {};
  let elements = [];
  try {
    slots = JSON.parse(el('slots').value || '{}');
  } catch (e) {
    throw new Error('slots 不是合法 JSON');
  }
  try {
    elements = JSON.parse(el('elements').value || '[]');
  } catch (e) {
    throw new Error('elements 不是合法 JSON');
  }
  return {
    mode: state.mode,
    dryRun: el('dryRun').checked,
    jev: {
      baseUrl: el('baseUrl').value.trim(),
      apiKey: el('apiKey').value.trim(),
      model: el('model').value.trim(),
      minEdgeConfidence: Number(el('minEdgeConfidence').value),
      minClickConfidence: Number(el('minClickConfidence').value)
    },
    page: {
      url: el('pageUrl').value.trim(),
      title: el('pageTitle').value.trim(),
      text: el('pageText').value,
      elements
    },
    task: {
      intent: el('intent').value.trim(),
      goal: el('goal').value,
      instruction: el('goal').value,
      slots,
      planStep: el('planStep').value,
      successPredicate: el('successPredicate').value
    },
    simulatedAnswer: {
      choice: el('simChoice').value.trim(),
      confidence: Number(el('simConfidence').value),
      operation: el('simOperation').value.trim(),
      targetKey: el('simTarget').value.trim() || undefined
    },
    edges: state.edges,
    overrides: state.overrides,
    liveCall: !el('dryRun').checked
  };
}

function renderVerdict(result) {
  const v = el('verdict');
  if (!result) return void (v.innerHTML = '');
  const fail = (cls, html) => {
    v.className = 'verdict ' + cls;
    v.innerHTML = html;
  };
  if (result.ok === false) return fail('bad', '<div class="big">运行失败</div><div class="meta">' + esc(result.error || '未知错误') + '</div>');

  const d = result.decision || {};
  if (!d.kind) {
    const stopped = (result.stages || []).find((s) => s.error);
    return fail('warn', '<div class="big">提前停止</div><div class="meta">' + esc(stopped ? stopped.stage + '：' + stopped.error : '没有裁决（interpret 未执行）') + '</div>');
  }
  const accepted = d.kind === 'edge' || d.kind === 'act';
  const reason =
    d.kind === 'edge' ? 'edge:' + d.edgeId : d.kind === 'act' ? 'act:' + d.operation : d.kind === 'done' ? 'done' : 'blocked:' + d.reason;
  const next = result.branch || {};
  const nextText = next.handoffReason
    ? '移交给慢思考：<code>' + esc(next.handoffReason) + '</code>'
    : next.toolName
      ? '执行 <code>' + esc(next.toolName) + '</code> ' + esc(JSON.stringify(next.args || {})) + (next.skipApproval ? ' · skipApproval' : '')
      : '';

  v.className = 'verdict ' + (accepted ? 'ok' : 'bad');
  v.innerHTML =
    '<div class="big">' + esc(reason) + '</div>' +
    '<div class="meta">confidence ' + (Number(d.confidence) || 0).toFixed(3) + (d.description ? ' · ' + esc(d.description) : '') + '</div>' +
    (result.grounded && d.kind === 'edge'
      ? '<div class="next">grounding：' +
        (result.grounded.ok
          ? '<code>' + esc(result.grounded.target?.basis || '') + '</code> → ' + esc(JSON.stringify(result.grounded.args))
          : '<span class="bad">失败 ' + esc(result.grounded.reason) + '（candidates=' + esc(result.grounded.candidates) + '）</span>') +
        '</div>'
      : '') +
    (nextText ? '<div class="next">下一步：' + nextText + '</div>' : '');
}

/* ---------- 可干预的阶段时间线 ---------- */
// 每个阶段的输入与输出都是可编辑的 textarea：改完点「应用」只重算下游，
// 改过的值原样作为下游输入（不重新计算），这就是"在逻辑中间插手"。
function renderStages(result) {
  const box = el('steps');
  box.innerHTML = '';
  (result.stages || []).forEach((stage, i) => {
    const li = document.createElement('li');
    const o = stage.output && typeof stage.output === 'object' ? stage.output : {};
    const badStep = stage.error || o.error !== undefined || o.ok === false || o.kind === 'blocked' || Boolean(o.handoffReason);
    li.className = 'step ' + (badStep ? 'bad' : 'ok') + (stage.editedInput || stage.editedOutput ? ' edited' : '');
    const dirty =
      (stage.editedInput ? '<span class="badge warn">输入已改</span>' : '') +
      (stage.editedOutput ? '<span class="badge warn">输出已改</span>' : '');
    const rowsFor = (value) => Math.max(6, Math.min(16, pretty(value ?? null).split('\n').length + 1));
    li.innerHTML =
      '<div class="step-head">' +
      '<span class="idx">' + String(i + 1).padStart(2, '0') + '</span>' +
      '<b>' + esc(stage.label || stage.stage) + '</b>' +
      '<span class="detail">' + esc(stage.detail || '') + '</span>' +
      dirty +
      '<button class="mini copy" title="复制">复制</button>' +
      '</div>' +
      '<div class="step-body">' +
      '<div><h5>输入（可改）</h5>' +
      '<textarea class="stage-io" data-stage="' + esc(stage.stage) + '" data-kind="input" rows="' + rowsFor(stage.input) + '" spellcheck="false">' + esc(pretty(stage.input ?? null)) + '</textarea>' +
      '<div class="io-actions">' +
      '<button class="mini" data-apply="input" data-stage="' + esc(stage.stage) + '">用这个输入重跑下游</button>' +
      '<button class="mini" data-reset="' + esc(stage.stage) + '"' + (stage.editedInput || stage.editedOutput ? '' : ' disabled') + '>还原</button>' +
      '</div></div>' +
      '<div><h5>输出（可改）</h5>' +
      '<textarea class="stage-io" data-stage="' + esc(stage.stage) + '" data-kind="output" rows="' + rowsFor(stage.output) + '" spellcheck="false">' + esc(pretty(stage.output ?? null)) + '</textarea>' +
      '<div class="io-actions">' +
      '<button class="mini" data-apply="output" data-stage="' + esc(stage.stage) + '">用这个输出继续</button>' +
      (stage.stage === 'callJev' ? '<button class="mini" data-recall="1">重新调用</button>' : '') +
      '</div></div>' +
      '</div>' +
      (stage.error ? '<div class="stage-err">' + esc(stage.error) + '</div>' : '');
    li.querySelector('.copy').onclick = async () => {
      try {
        await navigator.clipboard.writeText(pretty({ stage: stage.stage, input: stage.input ?? null, output: stage.output ?? null }));
        li.querySelector('.copy').textContent = '已复制';
        setTimeout(() => (li.querySelector('.copy').textContent = '复制'), 1200);
      } catch (e) {
        li.querySelector('.copy').textContent = '复制失败';
      }
    };
    li.querySelectorAll('[data-apply]').forEach((btn) => {
      btn.onclick = () => applyStageOverride(btn.dataset.stage, btn.dataset.apply, li);
    });
    const recall = li.querySelector('[data-recall]');
    if (recall) {
      recall.onclick = () => {
        delete state.overrides.callJev;
        run();
      };
    }
    const reset = li.querySelector('[data-reset]');
    if (reset) {
      reset.onclick = () => {
        delete state.overrides[stage.stage];
        run();
      };
    }
    box.appendChild(li);
  });
}

// 把某个 textarea 的内容写成覆盖项；输入覆盖 → 只重算该阶段及下游，输出覆盖 → 直接跳过该阶段计算
function applyStageOverride(stageName, kind, li) {
  const area = li.querySelector('textarea[data-stage="' + stageName + '"][data-kind="' + kind + '"]');
  let value;
  try {
    value = JSON.parse(area.value);
  } catch (e) {
    area.classList.add('bad');
    return;
  }
  area.classList.remove('bad');
  const patch = { ...(state.overrides[stageName] || {}) };
  patch[kind] = value;
  // 用输入重跑时，把该阶段旧输出作废；用输出继续时，保留输入
  if (kind === 'input') delete patch.output;
  state.overrides[stageName] = patch;
  run();
}

async function run() {
  const btn = el('run');
  btn.disabled = true;
  btn.textContent = '运行中…';
  el('verdict').className = 'verdict';
  el('verdict').innerHTML = '<div class="big">运行中…</div>';
  try {
    const resp = await fetch('/api/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload())
    });
    const result = await resp.json();
    // 真实调用成功后把响应钉成覆盖项：之后改下游不会重复打 API；要重调点「重新调用」
    const call = (result.stages || []).find((s) => s.stage === 'callJev');
    if (call && call.computed && call.output && call.output.simulated === false && !state.overrides.callJev) {
      state.overrides.callJev = { output: call.output };
    }
    state.result = result;
    renderVerdict(result);
    renderStages(result);
    renderEdges();
    renderStatus();
  } catch (e) {
    el('verdict').className = 'verdict bad';
    el('verdict').innerHTML = '<div class="big">请求失败</div><div class="meta">' + esc(String(e.message || e)) + '</div>';
  } finally {
    btn.disabled = false;
    btn.textContent = '运行';
  }
}

/* ---------- 事件 ---------- */
el('preset').innerHTML = Object.entries(PRESETS)
  .map(([key, p]) => '<option value="' + key + '">' + esc(p.label) + '</option>')
  .join('');
el('preset').onchange = () => {
  state.overrides = {};
  loadPreset(el('preset').value);
  run();
};
el('reloadPreset').onclick = () => {
  state.overrides = {};
  loadPreset(el('preset').value);
  run();
};
document.querySelectorAll('.tab').forEach((tab) => {
  tab.onclick = () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    state.mode = tab.dataset.mode;
    state.overrides = {}; // 换 head 时旧覆盖项会串味，直接清掉
    run();
  };
});
document.querySelectorAll('.segbtn').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('.segbtn').forEach((b) => b.classList.toggle('active', b === btn));
    el('paneScenario').classList.toggle('hidden', btn.dataset.tab !== 'scenario');
    el('paneEdges').classList.toggle('hidden', btn.dataset.tab !== 'edges');
  };
});
el('run').onclick = run;
el('clearOverrides').onclick = () => {
  state.overrides = {};
  run();
};
// 把当前干预编码进 URL，方便复现/贴给别人
el('shareOverrides').onclick = async () => {
  const bytes = new TextEncoder().encode(JSON.stringify(state.overrides || {}));
  const b64 = btoa(String.fromCharCode(...bytes));
  const url = location.origin + location.pathname + '#ov=' + b64;
  try {
    await navigator.clipboard.writeText(url);
    el('shareOverrides').textContent = '已复制';
  } catch (e) {
    el('shareOverrides').textContent = '复制失败';
  }
  setTimeout(() => (el('shareOverrides').textContent = '复制干预链接'), 1400);
};

function overridesFromHash() {
  if (!location.hash.startsWith('#ov=')) return null;
  try {
    const raw = atob(location.hash.slice(4));
    const json = new TextDecoder().decode(Uint8Array.from(raw, (c) => c.charCodeAt(0)));
    return JSON.parse(json);
  } catch (e) {
    return null;
  }
}
el('dryRun').onchange = renderStatus;
['baseUrl', 'model', 'apiKey', 'minEdgeConfidence'].forEach((id) => (el(id).onchange = renderStatus));
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    run();
  }
});

el('cfgBtn').onclick = () => {
  const panel = el('cfgPanel');
  const hidden = panel.classList.toggle('hidden');
  panel.setAttribute('aria-hidden', String(hidden));
  el('cfgBtn').setAttribute('aria-expanded', String(!hidden));
  document.body.classList.toggle('cfg-open', !hidden);
};
el('cfgClose').onclick = () => el('cfgBtn').click();

el('reloadEdges').onclick = () => loadEdges().then(() => run());
el('saveEdges').onclick = async () => {
  const resp = await fetch('/api/edges', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ edges: state.edges })
  });
  const data = await resp.json();
  el('verdict').className = 'verdict ' + (data.ok ? 'ok' : 'bad');
  el('verdict').innerHTML = '<div class="big">' + (data.ok ? '已保存 ' + data.count + ' 条 edge' : '保存失败') + '</div><div class="meta">tools/jev-sim/edges.json</div>';
};
el('addEdge').onclick = () => openEditor(null);

el('edgeSave').onclick = saveEditor;
el('edgeCancel').onclick = () => el('edgeDialog').close();
el('edgeCancel2').onclick = () => el('edgeDialog').close();
el('edgeDuplicate').onclick = () => {
  const edge = readEditor();
  const copy = JSON.parse(JSON.stringify(edge));
  copy.id = copy.id + '-copy';
  const at = state.editingIndex == null ? state.edges.length : state.editingIndex + 1;
  state.edges.splice(at, 0, copy);
  el('edgeDialog').close();
  renderEdges();
  run();
};
el('edgeDelete').onclick = () => {
  if (state.editingIndex != null) state.edges.splice(state.editingIndex, 1);
  el('edgeDialog').close();
  renderEdges();
  run();
};
el('addSlot').onclick = () => {
  state.editingSlots.push({ name: '', type: TOOL_SLOT_HINT[el('fTool').value] || 'string', source: 'current_instruction', highRisk: false });
  renderSlots(state.editingSlots);
};
el('fTool').onchange = () => {
  const hint = TOOL_SLOT_HINT[el('fTool').value];
  if (hint) state.editingSlots.forEach((s) => (s.type = s.type || hint));
};

el('probe').onclick = async () => {
  const out = el('probeOut');
  out.className = 'probe';
  out.textContent = '探测中…';
  const resp = await fetch('/api/probe', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jev: { baseUrl: el('baseUrl').value.trim(), apiKey: el('apiKey').value.trim(), model: el('model').value.trim() } })
  });
  const data = await resp.json();
  out.className = 'probe ' + (data.ok ? 'ok' : 'bad');
  out.textContent = data.ok
    ? '可用模型：' + (data.models || []).join('、') + ' · System One 探测：' + (data.systemOneVerified ? '通过' : '未触发（模型已在目录中）')
    : '失败：' + (data.error || '');
};

async function loadEdges() {
  const resp = await fetch('/api/edges');
  const data = await resp.json();
  state.edges = Array.isArray(data.edges) ? data.edges : [];
  renderEdges();
}

loadPreset('pr');
renderStatus();
loadEdges().then(async () => {
  const fromHash = overridesFromHash();
  if (fromHash) state.overrides = fromHash;
  await run();
  // 深链：#edges 打开边列表；#edge=<index|id> 直接打开编辑器（调试时贴给同事用）
  if (location.hash === '#edges' || location.hash.startsWith('#edge=')) {
    document.querySelector('.segbtn[data-tab="edges"]').click();
  }
  if (location.hash.startsWith('#edge=')) {
    const key = decodeURIComponent(location.hash.split('=')[1]);
    const index = /^\d+$/.test(key) ? Number(key) : state.edges.findIndex((e) => e.id === key);
    if (index >= 0 && state.edges[index]) openEditor(index);
  }
});
if (location.hash === '#cfg') el('cfgBtn').click();