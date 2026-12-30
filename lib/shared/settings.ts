// AI 设置：默认值、读取（与存储层解耦，content script 只依赖本模块）

export const AI_SETTINGS_KEY = 'aiSettings';
export const QUICK_PROMPT_LIMIT = 12;
export const SESSION_TO_KB_QUICK_PROMPT = '整理会话到知识库';
export const SESSION_TO_KB_INSTRUCTION =
  '请把当前会话整理成一篇结构清晰、排版美观的 Markdown 文档，并保存到知识库。\n\n' +
  '要求：\n' +
  '1. 先通读整段会话，提炼主线、结论、步骤、代码和注意事项；合并重复内容，不要把聊天记录逐句照抄。\n' +
  '2. 先用 knowledge_read({op:"search",query:"<会话主题>"}) 检查是否已有同主题的“会话整理”；若已有，沿用该条目 id 更新，避免重复新建。\n' +
  '3. 文档标题使用「会话整理：<简明主题>」，标签给出 3-6 个具体主题词，status 设为 2。\n' +
  '4. note 必须是完整、可直接阅读的 Markdown。建议结构：\n' +
  '# 会话整理：<主题>\n\n' +
  '> 用 2-3 句话概括背景、目标和最终结果。\n\n' +
  '## 背景与目标\n\n' +
  '## 关键结论\n\n' +
  '## 实施步骤 / 方案\n\n' +
  '## 代码与配置\n\n' +
  '## 注意事项与坑\n\n' +
  '## 待办与后续\n\n' +
  '## 相关链接\n\n' +
  '5. 按内容实际选择章节；无内容的章节可以省略，不要编造。步骤用有序列表，对比信息用 Markdown 表格，命令和配置用 fenced code block，行内标识用 inline code。\n' +
  '6. 保留会话中出现的具体命令、参数、文件路径、数字和结论，删除寒暄、重复解释与过程性噪声。正文不要出现“用户说 / 助手说”。\n' +
  '7. 调用 add_entry({id?,type:"note",title,note,tags,status:2}) 保存。更新已有条目时传 id；新建时不要传 id。\n' +
  '8. 保存后调用 knowledge_read({op:"get",id}) 读回，确认标题、Markdown 结构和关键内容都在，再向用户报告保存的标题和 id。';

/**
 * JEV 是独立的远程结构化决策模型，不是聊天模型。
 *
 * 这里只保存连接与协议配置；最终自然语言回答仍由 `model` / `baseUrl`
 * 所指向的聊天 LLM 生成。endpoint 使用完整推理地址，避免假设厂商路径。
 */
export const JEV_SETTINGS_DEFAULTS = Object.freeze({
  enabled: false,
  baseUrl: 'https://api.typesafe.ai',
  apiKey: '',
  model: 'jev-latest',
  requestTimeoutMs: 15000,
  maxRetries: 1,
  schemaVersion: 'jev.recallflow.v1',
  shadowMode: true,
  imageInput: false,
  maxAttemptsPerRun: 36,
  maxConsecutiveActions: 12,
  maxRepeatedActionsWithoutProgress: 3,
  maxElementCandidates: 40,
  /** 快路复用刚拍到的页面快照的新鲜租约（毫秒）；0 表示每次进来都重新观察。 */
  snapshotLeaseMs: 300,
  minEdgeConfidence: 0.8,
  // Operation fallback thresholds. They only apply when there is no edge
  // candidate (fresh site): the CLICK branch floor and the selected-target floor
  // are exposed in settings under "无历史边时的回退".
  minReadConfidence: 0.6,
  minActionConfidence: 0.8,
  minClickConfidence: 0.86,
  minWaitConfidence: 0.5,
  minTargetOperationConfidence: 0.75,
});

export interface JevSettings {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  requestTimeoutMs: number;
  maxRetries: number;
  schemaVersion: string;
  shadowMode: boolean;
  /** 可选：决策时附加当前视口截图（数据只发给 JEV 端点，失败自动回退纯文本）。 */
  imageInput: boolean;
  maxAttemptsPerRun: number;
  maxConsecutiveActions: number;
  maxRepeatedActionsWithoutProgress: number;
  maxElementCandidates: number;
  /** 快路复用刚拍到的页面快照的新鲜租约（毫秒）；0 关闭复用。 */
  snapshotLeaseMs: number;
  /** TraceGraph edge 选择的唯一 confidence 门限。 */
  minEdgeConfidence: number;
  /** @deprecated 非 TraceGraph 兼容 operation head 使用，设置页不展示。 */
  minReadConfidence: number;
  /** @deprecated 非 TraceGraph 兼容 operation head 使用，设置页不展示。 */
  minActionConfidence: number;
  /** operation 回退（无 edge 候选）时的目标置信度下限；设置页可调。 */
  minClickConfidence: number;
  /** @deprecated 非 TraceGraph 兼容 operation head 使用，设置页不展示。 */
  minWaitConfidence: number;
  /** operation 回退时 CLICK 分支（多分类）下限；设置页可调。 */
  minTargetOperationConfidence: number;
}

/**
 * tracegraph.v2 的回滚开关。默认关闭；record 档只录制，live 档才允许 JEV
 * 在确定性守卫之后执行证据边。shadowMode 只做安全对照，不产生收益数字。
 */
export interface TraceGraphSettings {
  enabled: boolean;
  mode: 'record' | 'live';
  shadowMode: boolean;
  ttlMs: number;
}

export const TRACE_GRAPH_SETTINGS_DEFAULTS: Readonly<TraceGraphSettings> = Object.freeze({
  enabled: false,
  mode: 'record',
  shadowMode: true,
  ttlMs: 30 * 60 * 1000,
});

/**
 * 独立的小文本生成模型通道：只用于 type_text 的 generate 指令生成写入值，
 * 不参与决策、规划、校验。enabled 默认启用且地址/Key/模型留空时在运行时
 * 沿用主聊天模型配置（见 text-model.ts 的 resolveTextModelConfig）；用户显式
 * 关闭（enabled=false）时才禁用 generate。这样未单独设置时默认用大模型。
 */
export const TEXT_MODEL_SETTINGS_DEFAULTS = Object.freeze({
  enabled: true,
  baseUrl: '',
  apiKey: '',
  model: '',
  requestTimeoutMs: 15000,
  maxRetries: 1,
  maxTokens: 1200,
});

export interface TextModelSettings {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  requestTimeoutMs: number;
  maxRetries: number;
  maxTokens: number;
}

export const AI_SETTINGS_DEFAULTS = {
  apiKey: '',
  model: 'deepseek-flash',
  baseUrl: 'https://api.deepseek.com',
  requestTimeoutMs: 60000,
  ragEnabled: true,
  targetLang: '中文',
  pageContext: true,
  // Cline 风格：可能改变数据、浏览器状态或调用外部 MCP 的工具必须先由用户确认。
  toolApproval: true,
  // Cline 风格：按能力类别配置自动批准，而不是只有一个总开关。
  toolApprovalPolicy: { read: true, edit: false, commands: false, browser: false, mcp: false },
  quickPrompts: [
    SESSION_TO_KB_QUICK_PROMPT,
    '划出页面关键信息',
    '检索一些好用的技能',
    '分析这个网页/项目',
  ],
  mcpServers: [],
  // Agent 预算：**没有工具调用次数与推理轮数上限**（对齐 DSH）；
  // 这里只放成本兜底 maxTotalTokens（留空 = 用默认值），留空/0 表示不限制。
  agentBudget: {},
  // 浏览器级输入层（chrome.debugger/CDP）：可信事件、跨域 iframe、canvas、富文本、
  // 页面世界执行。默认开启；内容脚本合成事件失败时作为降级通道。
  cdpEnabled: true,
  // 默认浏览器运行时 v2：普通自然语言浏览器任务走统一调度器（本地规则 →
  // 已验证路径 → 紧凑模型 → 必要时慢模型）。设为 false 回滚到原慢循环。
  browserRuntimeV2: true,
  browserChecklist: false,
  browserFastModel: '',
  browserPlannerModel: '',
  // 站点记忆：按域名记住可用的元素选择器与成功动作，减少重复探索。
  siteMemoryEnabled: true,
  // 站点信任：这些 origin 上的写操作不再逐次确认（用户脚本/技能写入等高风险工具仍逐次确认）。
  trustedSites: [],
  // 完成前独立校验：声称完成时用一次轻量 LLM 调用核对是否真的达成，未达成则反思重试。
  verifierEnabled: true,
  // 并行工具调用：同一轮里相邻的、标记为 parallelSafe 的只读调用并发执行。
  // 系统提示本来就要求模型「一轮可以发出多个工具调用，不要一次一个地串行调用」，
  // 这里让执行层真正兑现它。设为 false 退回严格串行（出问题时的一键回退开关）。
  parallelToolCalls: true,
  // 仍有独立"任意代码执行/持久化写入"审批档的工具策略：
  //   'each' 每次都要 / 'session' 本任务内允许一次（默认） / 'auto' 自动批准。
  // 适用范围：用户脚本（run_userscript / install_userscript）与 save_skill。
  // run_javascript 已归入「页面命令」，由 toolApprovalPolicy.commands 控制。
  // 原先这个键叫 runJavascriptApproval，UI 标签也只写「运行 JavaScript」——
  // 于是把它设为 'auto' 会在用户以为只放开 JavaScript 的情况下，一并放开第三方脚本。
  codeExecutionApproval: 'session',
  // 本机 MCP 桥接的共享 token。默认值与 recallflow-mcp 内置默认值一致，
  // 开箱即用（用户明确要求先用默认 token 跑通，见 integrations/opencode/recallflow-mcp/index.js）。
  // 安全性取舍：默认值是公开的，本机任何进程都能用它冒充扩展、伪造证据快照；
  // 要收紧就在「设置页 → 桥接 Token」和 server 的 RECALLFLOW_BRIDGE_TOKEN 里同时换成长随机串。
  bridgeToken: 'recallflow-local-bridge-v1',
  jev: JEV_SETTINGS_DEFAULTS as JevSettings,
  textModel: TEXT_MODEL_SETTINGS_DEFAULTS as TextModelSettings,
  traceGraph: TRACE_GRAPH_SETTINGS_DEFAULTS as TraceGraphSettings,
};

/**
 * AI 设置。存储里的内容来自旧版本用户（字段可能缺失、可能多出未知键），
 * 因此用「默认值的形状 ∩ 任意额外键」描述，而不是一个封闭接口。
 */
export type AISettings = typeof AI_SETTINGS_DEFAULTS & Record<string, unknown>;

/**
 * 聊天模型是否具备发起请求所需的最小配置。
 *
 * API Key 不参与这个判断：本地 OpenAI 兼容服务（如 Ollama / vLLM / llama.cpp）
 * 可以完全不需要鉴权。远程服务缺密钥时，让真实请求返回 401/403，比在客户端
 * 把"空 API Key"误判成"模型未配置"更准确。
 */
export function hasChatModelConfig(settings?: Record<string, unknown> | null): boolean {
  return Boolean(
    String(settings && settings.baseUrl || '').trim() &&
    String(settings && settings.model || '').trim()
  );
}

/** OpenAI 兼容请求头；空 API Key 时不发送 Authorization，而不是发送 "Bearer "。 */
export function chatRequestHeaders(settings?: Record<string, unknown> | null): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const apiKey = String(settings && settings.apiKey || '').trim();
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
  return headers;
}

/** 已有用户补齐新增默认项；新增项优先，确保 12 条已满时也不会被静默挤掉。 */
export function mergeQuickPrompts(
  saved: unknown,
  defaults: string[] = AI_SETTINGS_DEFAULTS.quickPrompts,
  limit = QUICK_PROMPT_LIMIT
): string[] {
  const list = Array.isArray(saved)
    ? saved.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  const legacyDefaults = new Set([
    '整理会话到知识库',
    '提炼关键要点',
    '解释这段内容',
    '划出页面关键信息',
    '检索一些好用的技能',
  ]);
  // 旧版本没有自定义过快捷语句时，升级后直接采用新的默认列表，
  // 不要把已被移除的旧默认项重新带回来。
  if (list.length && list.every((item) => legacyDefaults.has(item))) {
    return defaults.slice(0, limit);
  }
  const missing = defaults.filter((item) => !list.includes(item));
  return [...new Set([...missing, ...list])].slice(0, limit);
}

/** 快捷指令只显示短标签；发送时展开为完整任务规范。 */
export function expandQuickPrompt(text: unknown): string {
  return String(text || '').trim() === SESSION_TO_KB_QUICK_PROMPT
    ? SESSION_TO_KB_INSTRUCTION
    : String(text || '');
}

/** 合并旧版本缺失的 JEV 配置，并把数值限制在可安全请求的范围内。 */
export function mergeJevSettings(saved: unknown): JevSettings {
  const raw = saved && typeof saved === 'object' && !Array.isArray(saved)
    ? saved as Record<string, unknown>
    : {};
  const stringValue = (key: keyof JevSettings, fallback: string) => {
    const value = raw[key];
    return typeof value === 'string' && value.trim() ? value.trim() : fallback;
  };
  const timeout = Number(raw.requestTimeoutMs);
  const retries = Number(raw.maxRetries);
  const boundedInteger = (key: keyof JevSettings, min: number, max: number) => {
    const value = Number(raw[key]);
    return Number.isFinite(value)
      ? Math.max(min, Math.min(max, Math.floor(value)))
      : Number(JEV_SETTINGS_DEFAULTS[key]);
  };
  const boundedProbability = (key: keyof JevSettings) => {
    const value = Number(raw[key]);
    return Number.isFinite(value)
      ? Math.max(0, Math.min(1, value))
      : Number(JEV_SETTINGS_DEFAULTS[key]);
  };
  const legacyEdgeThreshold = Math.max(
    Number.isFinite(Number(raw.minActionConfidence))
      ? Math.max(0, Math.min(1, Number(raw.minActionConfidence)))
      : JEV_SETTINGS_DEFAULTS.minActionConfidence,
    Number.isFinite(Number(raw.minTargetOperationConfidence))
      ? Math.max(0, Math.min(1, Number(raw.minTargetOperationConfidence)))
      : JEV_SETTINGS_DEFAULTS.minTargetOperationConfidence
  );
  const minEdgeConfidence = Number.isFinite(Number(raw.minEdgeConfidence))
    ? boundedProbability('minEdgeConfidence')
    : legacyEdgeThreshold;
  return {
    enabled: raw.enabled === true,
    baseUrl: stringValue('baseUrl', JEV_SETTINGS_DEFAULTS.baseUrl).replace(/\/+$/, ''),
    apiKey: stringValue('apiKey', JEV_SETTINGS_DEFAULTS.apiKey),
    model: stringValue('model', JEV_SETTINGS_DEFAULTS.model),
    requestTimeoutMs: Number.isFinite(timeout) && timeout >= 1000
      ? Math.min(Math.floor(timeout), 120000)
      : JEV_SETTINGS_DEFAULTS.requestTimeoutMs,
    maxRetries: Number.isFinite(retries) && retries >= 0
      ? Math.min(Math.floor(retries), 3)
      : JEV_SETTINGS_DEFAULTS.maxRetries,
    schemaVersion: stringValue('schemaVersion', JEV_SETTINGS_DEFAULTS.schemaVersion),
    shadowMode: raw.shadowMode !== false,
    imageInput: raw.imageInput === true,
    maxAttemptsPerRun: boundedInteger('maxAttemptsPerRun', 1, 200),
    maxConsecutiveActions: boundedInteger('maxConsecutiveActions', 1, 50),
    maxRepeatedActionsWithoutProgress: boundedInteger(
      'maxRepeatedActionsWithoutProgress',
      1,
      10
    ),
    maxElementCandidates: boundedInteger('maxElementCandidates', 5, 100),
    snapshotLeaseMs: boundedInteger('snapshotLeaseMs', 0, 2000),
    minEdgeConfidence,
    minReadConfidence: boundedProbability('minReadConfidence'),
    minActionConfidence: boundedProbability('minActionConfidence'),
    minClickConfidence: boundedProbability('minClickConfidence'),
    minWaitConfidence: boundedProbability('minWaitConfidence'),
    minTargetOperationConfidence: boundedProbability('minTargetOperationConfidence'),
  };
}

/** 合并/归一化独立文本模型配置；数值与字符串输入都按安全范围收敛。 */
export function mergeTextModelSettings(saved: unknown): TextModelSettings {
  const raw = saved && typeof saved === 'object' && !Array.isArray(saved)
    ? saved as Record<string, unknown>
    : {};
  const str = (key: keyof TextModelSettings, fallback: string) => {
    const value = raw[key];
    return typeof value === 'string' ? value.trim() : fallback;
  };
  const timeout = Number(raw.requestTimeoutMs);
  const retries = Number(raw.maxRetries);
  const maxTokens = Number(raw.maxTokens);
  return {
    enabled: raw.enabled !== false,
    baseUrl: str('baseUrl', TEXT_MODEL_SETTINGS_DEFAULTS.baseUrl).replace(/\/+$/, ''),
    apiKey: str('apiKey', TEXT_MODEL_SETTINGS_DEFAULTS.apiKey),
    model: str('model', TEXT_MODEL_SETTINGS_DEFAULTS.model),
    requestTimeoutMs: Number.isFinite(timeout) && timeout >= 1000
      ? Math.min(Math.floor(timeout), 60000)
      : TEXT_MODEL_SETTINGS_DEFAULTS.requestTimeoutMs,
    maxRetries: Number.isFinite(retries) && retries >= 0
      ? Math.min(Math.floor(retries), 3)
      : TEXT_MODEL_SETTINGS_DEFAULTS.maxRetries,
    maxTokens: Number.isFinite(maxTokens) && maxTokens >= 32
      ? Math.min(Math.floor(maxTokens), 8192)
      : TEXT_MODEL_SETTINGS_DEFAULTS.maxTokens,
  };
}

export function mergeTraceGraphSettings(saved: unknown): TraceGraphSettings {
  const raw = saved && typeof saved === 'object' && !Array.isArray(saved)
    ? saved as Record<string, unknown>
    : {};
  const ttl = Number(raw.ttlMs);
  return {
    enabled: raw.enabled === true,
    mode: raw.mode === 'live' ? 'live' : 'record',
    shadowMode: raw.shadowMode !== false,
    ttlMs:
      Number.isFinite(ttl) && ttl > 0
        ? Math.min(Math.floor(ttl), 24 * 60 * 60 * 1000)
        : TRACE_GRAPH_SETTINGS_DEFAULTS.ttlMs,
  };
}

/**
 * 解析「任意代码执行」的审批模式，兼容旧设置键名。
 *
 * 为什么要有这层：新键 codeExecutionApproval 是权威；旧用户的存储里只有
 * runJavascriptApproval。若不回退，老用户升级后设置会被静默重置为默认值 ——
 * 而对一个审批开关来说，「静默变回默认」比「读到一个旧值」更危险。
 */
export function resolveCodeExecutionApproval(settings?: Record<string, unknown> | null): string {
  const s = settings || {};
  const v = s.codeExecutionApproval !== undefined && s.codeExecutionApproval !== null && s.codeExecutionApproval !== ''
    ? s.codeExecutionApproval
    : s.runJavascriptApproval;
  return v === 'each' || v === 'auto' || v === 'session' ? v : 'session';
}

/**
 * 局部更新设置：**现读基底 → 合并 → 写回**，只覆盖传入的字段。
 *
 * 为什么必须现读基底：面板此前是「打开面板时读到的 `s`」当基底做 `{...s, 改动}`，
 * 而 `chrome.storage.local.set({ aiSettings })` 是**整对象替换** ——
 * 于是保存一个开关会把其它字段一起回写成**那一刻的旧值**。
 * 真实后果：用户在设置页改了模型，再在面板上勾一下自动批准，模型就被悄悄改回去了；
 * 两个标签页各开一个面板时更明显（互相覆盖对方的改动）。
 *
 * 合并的基底是**存储里的原值**（不是与默认值合并后的结果）——
 * 这样不会把一堆默认值顺便写进存储，保持"存储里只放用户真正设过的东西"。
 */
export async function updateAISettings(patch?: Record<string, unknown>): Promise<AISettings> {
  const d = await chrome.storage.local.get(AI_SETTINGS_KEY);
  const saved = (d[AI_SETTINGS_KEY] || {}) as Record<string, unknown>;
  const next = Object.assign({}, saved, patch || {});
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'jev')) {
    const current = saved && typeof saved === 'object' && saved.jev && typeof saved.jev === 'object'
      ? saved.jev
      : {};
    const incoming = patch.jev && typeof patch.jev === 'object' && !Array.isArray(patch.jev)
      ? patch.jev
      : {};
    next.jev = mergeJevSettings(Object.assign({}, current, incoming));
  }
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'textModel')) {
    const current = saved && typeof saved === 'object' && saved.textModel && typeof saved.textModel === 'object'
      ? saved.textModel
      : {};
    const incoming = patch.textModel && typeof patch.textModel === 'object' && !Array.isArray(patch.textModel)
      ? patch.textModel
      : {};
    next.textModel = mergeTextModelSettings(Object.assign({}, current, incoming));
  }
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'traceGraph')) {
    const current = saved && typeof saved === 'object' && saved.traceGraph && typeof saved.traceGraph === 'object'
      ? saved.traceGraph
      : {};
    const incoming = patch.traceGraph && typeof patch.traceGraph === 'object' && !Array.isArray(patch.traceGraph)
      ? patch.traceGraph
      : {};
    next.traceGraph = mergeTraceGraphSettings(Object.assign({}, current, incoming));
  }
  await chrome.storage.local.set({ [AI_SETTINGS_KEY]: next });
  return Object.assign({}, AI_SETTINGS_DEFAULTS, next) as AISettings;
}

export async function getAISettings(): Promise<AISettings> {
  const d = await chrome.storage.local.get(AI_SETTINGS_KEY);
  const saved = (d[AI_SETTINGS_KEY] || {}) as Record<string, unknown>;
  const merged = Object.assign({}, AI_SETTINGS_DEFAULTS, saved) as AISettings;
  merged.jev = mergeJevSettings(saved.jev);
  merged.textModel = mergeTextModelSettings(saved.textModel);
  merged.traceGraph = mergeTraceGraphSettings(saved.traceGraph);
  // 新版本新增的默认快捷指令会合并进已有用户设置：保留用户自定义项与顺序，去重后补齐新增项。
  if (Array.isArray(saved.quickPrompts)) {
    merged.quickPrompts = mergeQuickPrompts(saved.quickPrompts);
  }
  return merged;
}
