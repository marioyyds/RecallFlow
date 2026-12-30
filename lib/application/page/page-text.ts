// 页面正文提取 + Agent 感知快照：
// - extractPageText：去噪后的纯文本（供 read_current_page 与 AI 上下文）。
// - extractPageSnapshot：给模型观察/动作验证用的「可交互元素 + 正文」快照。
//   改进点：更全的可交互选择器、视口优先排序、稳定 ref（跨快照复用）、更丰富的状态字段。
import { PAGE_TEXT_EXCLUDE, isPageContentExcluded, isElementCollectExcluded } from './citation.ts';
import {
  queryTerms,
  selectRelevantTextWindows,
  trimSnapshotElementsToBudget,
} from '../../shared/format/page-results.ts';
import { sliceSafe } from '../../shared/surrogates.ts';

export function extractPageText(options: ExtractPageTextOptions = {}): string {
  // visibleOnly：按真实可见性过滤（见 collectVisibleText 的说明）。
  // 需要判断「某内容是否还看得见」时必须用这个模式。
  if (options && options.visibleOnly) {
    try {
      return collectVisibleText(document.body, { maxChars: 12000 });
    } catch (e) {
      return '';
    }
  }
  try {
    const doc = document.body;
    if (!doc) return '';
    // cloneNode 的静态类型是 Node，这里一定是元素：断言后才有 querySelectorAll / innerText。
    const clone = doc.cloneNode(true) as HTMLElement;
    clone
      .querySelectorAll(PAGE_TEXT_EXCLUDE)
      .forEach((el) => el.remove());
    let text = clone.innerText || '';
    text = text
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (text.length > 12000) text = text.slice(0, 12000) + '……（页面内容过长，已截断）';
    return text;
  } catch (e) {
    return '';
  }
}

/** extractPageText 的开关：按真实可见性过滤时才打开（默认读 clone.innerText）。 */
export interface ExtractPageTextOptions {
  visibleOnly?: boolean;
}

/** collectVisibleText 的选项。 */
export interface CollectVisibleTextOptions {
  /** 文本长度上限，默认 12000 */
  maxChars?: number;
}

/** checkTextVisibility 的单条结果。 */
export interface TextVisibilityEntry {
  text: string;
  /** 在可见文本里的出现次数 */
  visible: number;
  /** 在 DOM 文本里的出现次数（含不可见） */
  dom: number;
  context: string;
}

/** 快照里的一条元素描述。 */
export interface SnapshotElement {
  targetRevision?: number;
  /** 行级上下文（最近的行/列表项文本），供目标消歧与 JEV 候选使用。 */
  rowContext?: string;
  formLabel?: string;
  ref: string;
  index: number;
  tag: string;
  role: string;
  type: string;
  label: string;
  name: string;
  placeholder: string;
  href?: string;
  selector: string;
  disabled: boolean;
  checked?: boolean;
  expanded?: boolean;
  hasPopup?: string;
  valuePresent?: boolean;
  selectedIndex?: number;
  selectedLabel?: string;
  rect: { x: number; y: number; width: number; height: number };
  center: { x: number; y: number };
  inViewport: boolean;
}

/** 一类页面能力的计数与少量样本。 */
export interface CapabilityBucket {
  count: number;
  samples: unknown[];
}

/** 页面能力侦察的四类结果。 */
export interface PageCapabilities {
  customElements: CapabilityBucket;
  shadowHosts: CapabilityBucket;
  editables: CapabilityBucket;
  scrollContainers: CapabilityBucket;
}

/** findMainContent 的结果：给 Agent 的「别整体隐藏它」提示。 */
export interface MainContentHint {
  selector: string;
  tag: string;
  textLength: number;
  note: string;
}

/** 页面轮廓中的一个语义区域。只用于导航，不包含区域内的完整元素列表。 */
export interface PageRegionHint {
  selector: string;
  tag: string;
  role?: string;
  label: string;
  interactive: number;
  inViewport: number;
  textLength: number;
}

export interface PageOutline {
  regions: PageRegionHint[];
  totalRegions: number;
  omittedRegions: number;
}

/** extractPageSnapshot 的产物。**坐标与 ref 都不进指纹**，见 snapshot.fingerprint 的说明。 */
export interface PageSnapshot {
  documentTime?: number;
  version: number;
  url: string;
  title: string;
  text: string;
  elements: SnapshotElement[];
  /** 首轮导航用的区域轮廓；完整元素通过 query + cursor 增量读取 */
  outline?: PageOutline;
  query?: string;
  cursor?: number;
  nextCursor?: number | null;
  mainContent?: MainContentHint | null;
  /** 只含命中的类别，空则整个字段不给 */
  capabilities?: Record<string, { count: number; samples: unknown[] }>;
  runtime?: PageRuntimeState;
  counts?: {
    interactive: number;
    shown: number;
    omittedBySize: number;
    omittedByLimit: number;
    inViewport: number;
    forms: number;
    headings: number;
  };
  /** `2078/65535` 等结构化计数证据；供动作后置断言使用。 */
  counters?: Record<string, number>;
  scroll?: { x: number; y: number; height: number; viewport: number };
  /** 页面级观察修订号：动作目标变更、路由、焦点/视口等事件都会推进它。 */
  watchRevision?: number;
  /** 由 hashSnapshot 事后补上（构造时先不给，避免多出一个空串字段） */
  fingerprint?: string;
  textMode?: 'start' | 'relevant' | 'none';
  textTruncated?: boolean;
  priceRows?: string[];
  error?: string;
}

export interface RuntimeMediaState {
  kind: 'video' | 'audio';
  selector?: string;
  paused: boolean | null;
  ended: boolean | null;
  muted: boolean | null;
  currentTime: number | null;
  duration: number | null;
  readyState: number | null;
  networkState: number | null;
  error: number | null;
}

export interface PageRuntimeState {
  ariaBusy: boolean;
  media: RuntimeMediaState[];
}

// 不需要走入文本的标签。
const TEXT_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'SVG', 'CANVAS']);
const BLOCKISH_DISPLAY = /^(block|flex|grid|list-item|table|table-row|table-cell|table-caption|flow-root)$/;

function extractSnapshotCounters(text: string): Record<string, number> | undefined {
  const out: Record<string, number> = {};
  for (const match of String(text || '').matchAll(/(?:^|[\s(（])([^\s:：/]{1,40})\s*[:：]?\s*(\d+)\s*\/\s*(\d+)/g)) {
    const name = String(match[1] || '')
      .replace(/[^\p{L}\p{N}_-]+/gu, '')
      .toLowerCase();
    if (!name) continue;
    out[name] = Number(match[2]);
    out[name + 'Max'] = Number(match[3]);
  }
  return Object.keys(out).length ? out : undefined;
}

function isHiddenForText(el: Element, computedStyle: CSSStyleDeclaration | null): boolean {
  try {
    // 复用调用方已经取到的计算样式：getComputedStyle 会强制样式解析，
    // 大页面上每个元素取两次是实打实的开销。
    const cs = computedStyle || window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;
    if (Number(cs.opacity) === 0) return true;
  } catch (e) {
    /* 计算样式取不到时按可见处理，避免整页文本丢失 */
  }
  return false;
}

/**
 * 真正按可见性过滤的文本。
 *
 * 与 extractPageText 的**关键区别**：后者克隆 body 后读 `clone.innerText`，而游离节点没有布局，
 * innerText 会退化成 textContent —— 因此它**包含隐藏节点的文字**。用它判断「广告文案是否还在
 * 屏幕上」必然得出错误结论（这正是此前完成前校验反复误判、并让 Agent 反复返工的根因）。
 *
 * 本函数自上而下遍历，遇到隐藏的祖先即剪掉整棵子树（因此 display:none 的继承能被正确处理），
 * 并穿透开放 shadow root（MSN 等站点的广告常藏在那里）。
 */
export function collectVisibleText(root: Node | null, options: CollectVisibleTextOptions = {}): string {
  const parts: string[] = [];
  const maxChars = Math.max(200, Number(options.maxChars) || 12000);
  let len = 0;
  let truncated = false;
  const push = (s: string): void => {
    if (!s || truncated) return;
    parts.push(s);
    len += s.length;
    if (len > maxChars) truncated = true;
  };
  const walk = (node: Node | null): void => {
    if (!node || truncated) return;
    if (node.nodeType === 3) {
      const v = String(node.nodeValue || '');
      if (v.trim()) push(v);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (TEXT_SKIP_TAGS.has(el.tagName)) return;
    // 必须走穿透 shadow 的判断：closest() 到 ShadowRoot 就停，永远到不了
    // `#__kb-ai-host` 这个宿主，于是本扩展自己的面板会被当成页面正文。
    if (isPageContentExcluded(el)) return;
    let cs = null;
    try {
      cs = window.getComputedStyle(el);
    } catch (e) {}
    if (isHiddenForText(el, cs)) return;
    const display = cs ? cs.display || '' : '';
    const isBlock = BLOCKISH_DISPLAY.test(display);
    // 只在块级边界插入分隔，避免把同一段内的行内文本拆开导致关键词匹配失败。
    if (isBlock) push(' ');
    if (el.shadowRoot) {
      for (const c of el.shadowRoot.childNodes) walk(c);
    }
    for (const c of el.childNodes) walk(c);
    if (isBlock) push(' ');
  };

  const start = root && (root.nodeType === 1 || root.nodeType === 11) ? root : document.body;
  if (start) {
    if (start.nodeType === 1 && start !== document.body) walk(start);
    else for (const c of start.childNodes) walk(c);
  }

  let text = parts
    .join('')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (truncated || text.length > maxChars) text = text.slice(0, maxChars) + '……（可见内容过长，已截断）';
  return text;
}

/**
 * 关键词可见性核查：分别统计「可见文本中出现次数」与「DOM 中出现次数」。
 * 两者不一致即说明该文案仍在 DOM 里但已不可见 —— 这是判断「广告是否真的清干净」的唯一可靠依据。
 * @param {string[]} texts
 * @returns {Array<{text:string, visible:number, dom:number, context:string}>}
 */
export function checkTextVisibility(
  texts: unknown,
  shared?: { visibleText?: unknown; allText?: unknown } | null
): TextVisibilityEntry[] {
  const list = (Array.isArray(texts) ? texts : [])
    .map((t) => String(t === undefined || t === null ? '' : t).trim())
    .filter(Boolean)
    .slice(0, 20);
  if (!list.length) return [];

  // 允许调用方传入已经遍历好的文本，避免同一请求里重复走两遍 DOM。
  let visibleText = shared && typeof shared.visibleText === 'string' ? shared.visibleText : '';
  let allText = shared && typeof shared.allText === 'string' ? shared.allText : '';
  if (!visibleText && !allText) {
    try {
      visibleText = collectVisibleText(document.body, { maxChars: 40000 });
    } catch (e) {
      visibleText = '';
    }
    try {
      allText = document.body ? String(document.body.textContent || '') : '';
    } catch (e) {
      allText = '';
    }
  }

  const countOf = (hay: string, needle: string): number => {
    if (!hay || !needle) return 0;
    let n = 0;
    let i = 0;
    for (;;) {
      i = hay.indexOf(needle, i);
      if (i === -1) break;
      n += 1;
      i += needle.length;
    }
    return n;
  };

  return list.map((kw) => {
    const visible = countOf(visibleText, kw);
    const dom = countOf(allText, kw);
    let context = '';
    if (visible > 0) {
      const at = visibleText.indexOf(kw);
      context = visibleText.slice(Math.max(0, at - 30), at + kw.length + 30);
    }
    return { text: kw, visible, dom, context };
  });
}

// 可交互元素：原生控件 + 常见 ARIA role + tabindex + contenteditable + 带 onclick/href 的元素。
// 覆盖复杂组件（下拉菜单项、日期选择器、开关、滑块、树节点、标签页等）。
export const INTERACTIVE_SELECTOR = [
  'a[href]', 'button', 'input', 'textarea', 'select', 'summary', 'details > summary',
  'label', 'option',
  '[contenteditable=""]', '[contenteditable="true"]', '[contenteditable="plaintext-only"]',
  '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]', '[role="switch"]',
  '[role="tab"]', '[role="menuitem"]', '[role="menuitemcheckbox"]', '[role="menuitemradio"]',
  '[role="option"]', '[role="combobox"]', '[role="listbox"]', '[role="textbox"]',
  '[role="searchbox"]', '[role="spinbutton"]', '[role="slider"]', '[role="treeitem"]',
  '[role="gridcell"]', '[role="row"]', '[role="columnheader"]',
  '[aria-haspopup]', '[aria-expanded]', '[aria-pressed]',
  '[tabindex]:not([tabindex="-1"])',
  '[onclick]',
].join(',');

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'option', 'combobox', 'listbox', 'textbox', 'searchbox', 'spinbutton',
  'slider', 'treeitem', 'gridcell', 'row', 'columnheader',
]);

function normalizeSnapshotText(value: unknown, max: number = 160): string {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function priceRows(text: string): string[] | undefined {
  if (!/[￥¥]/.test(text)) return;
  const lists = document.querySelectorAll('[role="list"],main ul,main ol');
  if (lists.length !== 1) return;
  const list = lists[0];
  if (!list.children.length || list.children.length > 30 || isPageContentExcluded(list) ||
      list.closest('[aria-busy="true"],[aria-hidden="true"]')) return;
  const rows: string[] = [];
  for (const item of Array.from(list.children)) {
    // Use the same exclusions as extractPageText (e.g. ad containers).
    if (isPageContentExcluded(item)) continue;
    if (!item.matches('li,[role="listitem"]') || !isVisibleElement(item) ||
        item.matches('[aria-hidden="true"]') || item.children.length !== 2) return;
    const [title, price] = Array.from(item.children);
    if (!isVisibleElement(title) || !isVisibleElement(price)) return;
    const label = (title as HTMLElement).innerText?.trim();
    const amount = (price as HTMLElement).innerText?.trim();
    if (!label || label.length > 100 || /[\n￥¥]/.test(label) ||
        !/^[￥¥]\s*\d+(?:\.\d{1,2})?$/.test(amount)) return;
    const row = label + ' ' + amount;
    if ((item as HTMLElement).innerText.replace(/\s/g, '') !== row.replace(/\s/g, '')) return;
    rows.push(row);
  }
  return rows;
}

function isVisibleElement(el: Element): boolean {
  // 注意这里用的是**元素收集**的排除名单，不是正文抽取那份。
  // 后者含 button/input/select/textarea/form，用在这里会把所有交互控件全部过滤掉 ——
  // 实测后果是 get_page_snapshot 的元素列表里永远没有任何按钮或输入框
  //（`counts.interactive` 恒为 0），click_element({role:'button'}) 只会报"未找到"。
  // 详见 citation.js 的 ELEMENT_COLLECT_EXCLUDE 说明。
  if (!el || !el.isConnected || isElementCollectExcluded(el)) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

const OUTLINE_REGION_SELECTOR =
  'main,article,section,nav,aside,header,footer,form,table,' +
  '[role="main"],[role="navigation"],[role="search"],[role="region"]';
const OUTLINE_REGION_LIMIT = 8;

function elementLabelForRanking(el: Element) {
  const ctl = el as MaybeFormControl;
  return normalizeSnapshotText(
    el.getAttribute('aria-label') ||
      el.getAttribute('title') ||
      el.getAttribute('placeholder') ||
      el.getAttribute('alt') ||
      ctl.innerText ||
      el.textContent ||
      el.getAttribute('name') ||
      '',
    180
  );
}

/** 找最近的语义区域；Shadow DOM 中继续沿 host 向上找。 */
function nearestOutlineRegion(el: Element): Element | null {
  let node: Element | null = el;
  while (node) {
    try {
      const region = node.closest(OUTLINE_REGION_SELECTOR);
      if (region) return region;
    } catch {}
    try {
      let root: Node | null = null;
      root = node.getRootNode();
      const host: Element | null =
        root && 'host' in root ? (root as ShadowRoot).host : null;
      node = host || null;
    } catch {
      node = null;
    }
  }
  return el.ownerDocument && el.ownerDocument.body ? el.ownerDocument.body : null;
}

function regionLabel(region: Element) {
  const explicit = normalizeSnapshotText(
    region.getAttribute('aria-label') || region.getAttribute('data-label') || '',
    80
  );
  if (explicit) return explicit;
  let heading = '';
  try {
    const h = region.querySelector('h1,h2,h3,[role="heading"]');
    heading = normalizeSnapshotText(h && (h as HTMLElement).innerText, 80);
  } catch {}
  if (heading) return heading;
  const id = String(region.id || '').trim();
  if (id) return id.slice(0, 80);
  const role = String(region.getAttribute('role') || '').trim();
  const tag = String(region.tagName || '').toLowerCase();
  return role ? role + ' · ' + tag : tag;
}

/** 生成低体积页面轮廓：只报区域、控件数和大致文本量，不发送区域内部 DOM。 */
function buildPageOutline(nodes: Element[]): PageOutline | undefined {
  if (!nodes.length) return undefined;
  const buckets = new Map<Element, PageRegionHint>();
  for (const el of nodes) {
    const region = nearestOutlineRegion(el);
    if (!region) continue;
    let item = buckets.get(region);
    if (!item) {
      item = {
        selector: (() => {
          try {
            return elementSelector(region);
          } catch {
            return String(region.tagName || '').toLowerCase();
          }
        })(),
        tag: String(region.tagName || '').toLowerCase(),
        role: String(region.getAttribute('role') || '').trim() || undefined,
        label: regionLabel(region),
        interactive: 0,
        inViewport: 0,
        textLength: String(region.textContent || '').length,
      };
      buckets.set(region, item);
    }
    item.interactive += 1;
    try {
      if (inViewport(el.getBoundingClientRect())) item.inViewport += 1;
    } catch {}
  }
  const all = Array.from(buckets.values()).sort(
    (a, b) =>
      b.interactive - a.interactive ||
      b.inViewport - a.inViewport ||
      a.selector.localeCompare(b.selector)
  );
  const regions = all.slice(0, OUTLINE_REGION_LIMIT);
  return {
    regions,
    totalRegions: all.length,
    omittedRegions: Math.max(0, all.length - regions.length),
  };
}

function snapshotRelevance(el: Element, terms: string[]) {
  if (!terms.length) return 0;
  const label = elementLabelForRanking(el).toLowerCase();
  const role = String(el.getAttribute('role') || '').toLowerCase();
  const tag = String(el.tagName || '').toLowerCase();
  const body = normalizeSnapshotText(el.textContent, 240).toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (label === term) score += 6_000_000;
    else if (label.startsWith(term)) score += 4_000_000;
    else if (label.includes(term)) score += 3_000_000;
    if (role.includes(term) || tag.includes(term)) score += 2_000_000;
    else if (body.includes(term)) score += 1_500_000;
  }
  return score;
}

/**
 * 视口只决定“默认先看哪里”，显式 query 则优先；重复控件会轻微降权，
 * 避免一屏几十个同名“加入购物车”挤掉导航、筛选和结果摘要。
 */
function rankSnapshotNodes(nodes: Element[], query = '') {
  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;
  const cx = vw / 2;
  const cy = vh / 2;
  const q = normalizeSnapshotText(query, 200).toLowerCase();
  const terms = queryTerms(q);
  const repetitions = new Map<string, number>();
  return nodes
    .map((el, order) => {
      const rect = el.getBoundingClientRect();
      const visible = inViewport(rect);
      const dx = Math.max(0, Math.max(rect.left - vw, -rect.right));
      const dy = Math.max(0, Math.max(rect.top - vh, -rect.bottom));
      const dist = Math.hypot(dx, dy);
      const inViewDist = Math.hypot(rect.x + rect.width / 2 - cx, rect.y + rect.height / 2 - cy);
      const label = elementLabelForRanking(el);
      const role = String(el.getAttribute('role') || '');
      const signature = el.tagName.toLowerCase() + '|' + role + '|' + label.slice(0, 60);
      const repeatIndex = repetitions.get(signature) || 0;
      repetitions.set(signature, repeatIndex + 1);
      const repeatPenalty = repeatIndex < 2 ? 0 : Math.min(240_000, repeatIndex * 6_000);
      const visual = visible ? inViewDist : 1_000_000 + dist;
      return {
        el,
        order,
        sortKey: visual + repeatPenalty - snapshotRelevance(el, terms),
      };
    })
    .sort((a, b) => a.sortKey - b.sortKey || a.order - b.order);
}

function cssEscape(value: unknown): string {
  const text = String(value || '');
  if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(text);
  return text.replace(/[^a-zA-Z0-9_-]/g, (c) => '\\' + c);
}

function selectorUnique(selector: string): boolean {
  try {
    return document.querySelectorAll(selector).length === 1;
  } catch (e) {
    return false;
  }
}

function attributeSelector(el: Element, attr: string, withTag: boolean): string | null {
  const value = el.getAttribute(attr);
  if (!value) return null;
  const escaped = String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const tag = withTag ? el.tagName.toLowerCase() : '*';
  return tag + '[' + attr + '="' + escaped + '"]';
}

// 生成尽量短且唯一的 CSS 选择器：唯一 id → 测试/数据属性 → name → 带 class/nth 的路径。
export function elementSelector(el: Element): string {
  if (el.id) {
    const byId = '#' + cssEscape(el.id);
    if (selectorUnique(byId)) return byId;
  }
  for (const attr of ['data-testid', 'data-test-id', 'data-test', 'data-cy', 'data-name', 'name', 'aria-label']) {
    const byAttr = attributeSelector(el, attr, false);
    if (byAttr && selectorUnique(byAttr)) return byAttr;
  }
  const parts: string[] = [];
  let node: Element | null = el;
  let depth = 0;
  while (node && node.nodeType === 1 && node !== document.body && node !== document.documentElement && depth < 8) {
    let part = node.tagName.toLowerCase();
    if (node.classList && node.classList.length) {
      const stableClass = Array.from(node.classList).find((c) => /^[a-zA-Z][a-zA-Z0-9_-]{1,30}$/.test(c));
      if (stableClass) part += '.' + cssEscape(stableClass);
    }
    let index = 1;
    let sibling: Element | null = node;
    while ((sibling = sibling.previousElementSibling)) {
      if (sibling.tagName === node.tagName) index += 1;
    }
    part += ':nth-of-type(' + index + ')';
    parts.unshift(part);
    depth += 1;
    const candidate = parts.join(' > ');
    if (selectorUnique(candidate)) return candidate;
    node = node.parentElement;
  }
  return parts.join(' > ');
}

// 递归收集可交互元素：穿透同源 iframe 与开放 shadow DOM（跨源 iframe 不可达）。
// ---------------- 页面能力侦察 ----------------
// 目的：让**第一次** get_page_snapshot 就能回答「这页该用哪个工具」——
// 有没有自定义元素、开放 shadow root、富文本编辑器、内部滚动容器。
//
// 为什么并进 collectInteractiveInFrames：它本来就要对每个 root 做一次
// querySelectorAll('*') 来递归 shadow/iframe。再单独扫一遍等于把最贵的那步做两次，
// 而这里只是顺手在同一趟里记计数与少量样本。样本上限刻意很小（各 4 条）：
// 模型需要的是"有这类东西、选择器是什么"，不需要全量清单。
const CAPABILITY_SAMPLE_LIMIT = 4;
const SCROLL_CONTAINER_TAGS = new Set([
  // 刻意**不含 BODY / HTML**：窗口滚动已由 snapshot.scroll 表达，
  // 把它们算成「内部滚动容器」会让模型对 body 调 scroll_page({selector:"body"})，
  // 而正确做法是不带目标直接滚窗口。
  'DIV', 'MAIN', 'SECTION', 'ARTICLE', 'ASIDE', 'NAV',
  'FORM', 'DIALOG', 'TABLE', 'TBODY', 'UL', 'OL', 'PRE',
]);

function createCapabilityBucket(): CapabilityBucket {
  return { count: 0, samples: [] };
}

function createPageCapabilities(): PageCapabilities {
  return {
    customElements: createCapabilityBucket(),
    shadowHosts: createCapabilityBucket(),
    editables: createCapabilityBucket(),
    scrollContainers: createCapabilityBucket(),
  };
}

function pushCapabilitySample(bucket: CapabilityBucket, sample: unknown): void {
  bucket.count += 1;
  if (bucket.samples.length < CAPABILITY_SAMPLE_LIMIT) bucket.samples.push(sample);
}

function shortSelector(el: Element): string {
  try {
    return sliceSafe(elementSelector(el), 0, 120);
  } catch (e) {
    return '';
  }
}

function finiteRuntimeNumber(value: unknown): number | null {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.round(numeric * 100) / 100 : null;
}

/**
 * Capture structured live-media state because rendered text such as
 * "buffering" can remain visible after playback has already started.
 */
function createPageRuntimeState(): PageRuntimeState | undefined {
  const media: RuntimeMediaState[] = [];
  const nodes = Array.from(document.querySelectorAll('video,audio')).slice(0, 3);
  for (const node of nodes) {
    const el = node as HTMLMediaElement;
    media.push({
      kind: node.tagName.toLowerCase() === 'audio' ? 'audio' : 'video',
      selector: shortSelector(node),
      paused: typeof el.paused === 'boolean' ? el.paused : null,
      ended: typeof el.ended === 'boolean' ? el.ended : null,
      muted: typeof el.muted === 'boolean' ? el.muted : null,
      currentTime: finiteRuntimeNumber(el.currentTime),
      duration: finiteRuntimeNumber(el.duration),
      readyState: finiteRuntimeNumber(el.readyState),
      networkState: finiteRuntimeNumber(el.networkState),
      error: finiteRuntimeNumber(el.error?.code),
    });
  }
  let ariaBusy = false;
  try {
    ariaBusy = Boolean(document.querySelector('[aria-busy="true"]'));
  } catch {}
  return media.length || ariaBusy ? { ariaBusy, media } : undefined;
}

// 富文本编辑器识别：类名比 contenteditable 更能说明"该怎么输入"。
// ProseMirror/Slate 之类会接管按键与选区，直接写 textContent 必坏。
function editorKind(el: Element): string {
  let cls = String(el.getAttribute('class') || '');
  try {
    if (el.parentElement) cls += ' ' + String(el.parentElement.getAttribute('class') || '');
  } catch (e) {}
  if (/ProseMirror/.test(cls)) return 'prosemirror';
  if (/\bql-editor\b/.test(cls)) return 'quill';
  if (/\bcm-editor\b|CodeMirror/.test(cls)) return 'codemirror';
  if (/slate-editor|data-slate-editor/.test(cls) || el.hasAttribute('data-slate-editor')) return 'slate';
  return 'contenteditable';
}

function scrollContainerInfo(el: Element): Record<string, unknown> | null {
  if (!SCROLL_CONTAINER_TAGS.has(String(el.tagName || '').toUpperCase())) {
    // 自定义元素也可能是滚动容器 —— tag 里有连字符时继续检查。
    if (!String(el.tagName || '').toLowerCase().includes('-')) return null;
  }
  let scrollHeight = 0;
  let clientHeight = 0;
  let scrollWidth = 0;
  let clientWidth = 0;
  try {
    scrollHeight = Number(el.scrollHeight) || 0;
    clientHeight = Number(el.clientHeight) || 0;
    scrollWidth = Number(el.scrollWidth) || 0;
    clientWidth = Number(el.clientWidth) || 0;
  } catch (e) {
    return null;
  }
  const vertical = scrollHeight > clientHeight + 4;
  const horizontal = scrollWidth > clientWidth + 4;
  if (!vertical && !horizontal) return null;
  // 只有上面这一条"尺寸差"命中时才读计算样式：在几千个节点上逐个 getComputedStyle
  // 才是真正的性能坑，而 overflow:hidden 的容器本来也不该建议模型去滚。
  let overflowY = '';
  let overflowX = '';
  try {
    const cs = window.getComputedStyle(el);
    overflowY = String(cs.overflowY || '');
    overflowX = String(cs.overflowX || '');
  } catch (e) {
    return null;
  }
  const scrollableY = vertical && /^(auto|scroll|overlay)$/.test(overflowY);
  const scrollableX = horizontal && /^(auto|scroll|overlay)$/.test(overflowX);
  if (!scrollableY && !scrollableX) return null;
  return {
    selector: shortSelector(el),
    tag: String(el.tagName || '').toLowerCase(),
    vertical: scrollableY || undefined,
    horizontal: scrollableX || undefined,
    scrollTop: Math.round(Number(el.scrollTop) || 0),
    scrollHeight: Math.round(scrollHeight),
    clientHeight: Math.round(clientHeight),
  };
}

function noteCapabilities(el: Element, caps: PageCapabilities | null): void {
  if (!caps) return;
  const tag = String(el.tagName || '').toLowerCase();
  // 只在本扩展自己注入的 UI 真的命中某个类别时才做排除判断：
  // isElementCollectExcluded 要向上走 composed 祖先链，逐节点调用并不便宜。
  const isCustom = tag.includes('-');
  const hasOpenShadow = Boolean(el.shadowRoot);
  const ce = el.getAttribute('contenteditable');
  const isEditable = ce === '' || ce === 'true' || ce === 'plaintext-only';
  const scroll = scrollContainerInfo(el);
  if (!isCustom && !hasOpenShadow && !isEditable && !scroll) return;
  if (isElementCollectExcluded(el)) return;
  if (isCustom) {
    // 只有自定义元素才需要这一步：getBoundingClientRect 会触发 layout，
    // 对每个节点无条件调用在长页面上是纯浪费。
    let inView = false;
    try {
      inView = inViewport(el.getBoundingClientRect());
    } catch (e) {}
    pushCapabilitySample(caps.customElements, { tag, selector: shortSelector(el), inViewport: inView || undefined });
  }
  if (hasOpenShadow) {
    pushCapabilitySample(caps.shadowHosts, { tag, selector: shortSelector(el) });
  }
  if (isEditable) {
    pushCapabilitySample(caps.editables, { selector: shortSelector(el), kind: editorKind(el) });
  }
  if (scroll) pushCapabilitySample(caps.scrollContainers, scroll);
}

function collectInteractiveInFrames(
  root: Document | ShadowRoot | Element,
  into: Element[] = [],
  caps: PageCapabilities | null = null
): Element[] {
  try {
    root.querySelectorAll(INTERACTIVE_SELECTOR).forEach((el) => {
      if (isVisibleElement(el)) into.push(el);
    });
  } catch (e) {}
  try {
    root.querySelectorAll('*').forEach((el) => {
      noteCapabilities(el, caps);
      // 本扩展自己的面板：里面的按钮/滚动区都不是页面能力，别让它把自己的 UI
      // 报成「自定义元素 12 个」。宿主在页面 DOM 里，这一处排除判断是廉价的。
      const shadowCaps = el.shadowRoot && !isElementCollectExcluded(el) ? caps : null;
      if (el.shadowRoot) collectInteractiveInFrames(el.shadowRoot, into, shadowCaps);
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        // 只有 iframe / frame 才有 contentDocument，这里靠上面的 tagName 判断收窄。
        const doc = (el as HTMLIFrameElement).contentDocument;
        if (doc && doc !== root) collectInteractiveInFrames(doc, into, caps);
      }
    });
  } catch (e) {}
  return into;
}

// ---------------- 稳定 ref 注册表 ----------------
// 同一元素在多次快照间复用同一个 ref，动作时按 ref 取回元素并校验身份；
// 元素被重新渲染（脱离文档）后校验失败，返回 null 让 Agent 重新快照，避免「静默点错」。
let refSeq = 0;
/** WeakRef 与旧浏览器的退化实现 `{ deref: () => el }` 的共同形状。 */
interface RefHolder {
  deref: () => Element | undefined;
}
const refToEl = new Map<string, RefHolder>(); // ref -> 元素持有者
const elToRef = new WeakMap<Element, string>(); // Element -> ref
const refFingerprint = new Map<string, string>(); // ref -> 指纹字符串

// 身份指纹：只用稳定属性（不用 textContent，避免计时器等动态文本导致 ref 频繁失效）。
// ref 本身已由 WeakRef 绑定到具体元素对象，这里再校验属性结构，防虚拟列表复用节点。
function fingerprintEl(el: Element): string {
  return [
    el.tagName,
    el.getAttribute('role') || '',
    el.getAttribute('type') || '',
    el.id || '',
    el.getAttribute('name') || '',
    el.getAttribute('aria-label') || '',
  ].join('|');
}

function refFor(el: Element): string {
  let ref = elToRef.get(el);
  const fp = fingerprintEl(el);
  if (ref && refToEl.has(ref)) {
    const holder = refToEl.get(ref) as RefHolder;
    const cur = holder.deref ? holder.deref() : null;
    if (cur === el) {
      refFingerprint.set(ref, fp);
      return ref;
    }
  }
  ref = 'rf-' + (++refSeq);
  elToRef.set(el, ref);
  try {
    refToEl.set(ref, new WeakRef(el));
  } catch (e) {
    // 不支持 WeakRef 时退化为强引用（旧浏览器）。
    refToEl.set(ref, { deref: () => el });
  }
  refFingerprint.set(ref, fp);
  return ref;
}

function pruneRefs() {
  for (const [ref, holder] of refToEl) {
    const el = holder && holder.deref ? holder.deref() : null;
    if (!el || !el.isConnected) {
      refToEl.delete(ref);
      refFingerprint.delete(ref);
    }
  }
}

// 同一元素的绝对视口坐标（含同源 iframe 偏移），供 CDP 按坐标点击。
export function absoluteRect(el: Element): Record<string, number> {
  const r = el.getBoundingClientRect();
  let x = r.x;
  let y = r.y;
  try {
    let win: Window | null = el.ownerDocument && el.ownerDocument.defaultView;
    while (win && win !== (window as Window) && win.frameElement) {
      const fr = win.frameElement.getBoundingClientRect();
      x += fr.x;
      y += fr.y;
      win = win.parent;
    }
  } catch (e) {}
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(r.width),
    height: Math.round(r.height),
    centerX: Math.round(x + r.width / 2),
    centerY: Math.round(y + r.height / 2),
  };
}

function inViewport(rect: DOMRect): boolean {
  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;
  return rect.bottom > 0 && rect.top < vh && rect.right > 0 && rect.left < vw;
}

function hashSnapshot(value: unknown): string {
  let hash = 2166136261;
  const text = String(value || '');
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

// 只有部分 element 是表单控件；这里用一个交叉类型表达「可能有这些属性」，
// 避免把每个 el 都断言成 HTMLInputElement（它们也可能是 div[contenteditable]）。
type MaybeFormControl = Element & {
  disabled?: boolean;
  checked?: boolean;
  value?: string;
  innerText?: string;
  selectedIndex?: number;
  selectedOptions?: HTMLCollectionOf<HTMLOptionElement>;
};

// Keep only a short-lived watch on the controls offered to the fast loop.
// Reverting an attribute after swapping targets still invalidates a pending action.
const targetVersions = new WeakMap<Element, number>();
let targetWatcher: MutationObserver | undefined;
let stopWatch: ReturnType<typeof setTimeout> | undefined;
// 共享的页面观察修订号：让动作执行器、模型、验证器与 TraceGraph 判定同一份观察
// 是否已过期。只记「发生了什么」，不因此触发全页扫描。
let watchRevision = 0;
let watchCleanup: (() => void) | undefined;
function bumpWatchRevision() {
  watchRevision += 1;
}
function watchTargets(nodes: Element[]) {
  if (typeof MutationObserver === 'undefined') return;
  targetWatcher?.disconnect();
  clearTimeout(stopWatch);
  targetWatcher = new MutationObserver(records => {
    bumpWatchRevision();
    for (const record of records) {
      for (let node: Node | null = record.target; node; node = node.parentNode) {
        const version = targetVersions.get(node as Element);
        if (version !== undefined) targetVersions.set(node as Element, version + 1);
      }
    }
  });
  for (const el of nodes) {
    if (!targetVersions.has(el)) targetVersions.set(el, 0);
    targetWatcher.observe(el, { subtree: true, childList: true, characterData: true,
      attributeFilter: ['name', 'aria-label', 'href', 'role', 'disabled', 'type', 'data-id'] });
  }
  if (!watchCleanup && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const events = ['popstate', 'hashchange', 'focusin', 'scroll', 'resize'];
    const onEvent = () => bumpWatchRevision();
    events.forEach(event => {
      const options = event === 'scroll' ? { passive: true } : undefined;
      window.addEventListener(event, onEvent, options);
    });
    const doc = typeof document !== 'undefined' ? document : null;
    if (doc && typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', onEvent);
    watchCleanup = () => {
      events.forEach(event => window.removeEventListener(event, onEvent));
      if (doc) doc.removeEventListener('visibilitychange', onEvent);
    };
  }
  stopWatch = setTimeout(() => {
    targetWatcher?.disconnect();
    targetWatcher = undefined;
    watchCleanup?.();
    watchCleanup = undefined;
  }, 60000);
}

// 行级上下文：用于区分「同名编辑按钮」。最多向上找 4 层，取最近的行/列表项容器；
// 不包含表单原值，只取可见文本并截断，避免把敏感值带进观察或模型请求。
function rowContextFor(el: Element): string | undefined {
  let node: Element | null = el.parentElement;
  let depth = 0;
  let fallback: Element | null = null;
  while (node && depth < 4) {
    try {
      const row = node.closest('tr,li,[role="listitem"],[role="row"],article,.result,[data-id]');
      if (row) {
        const text = normalizeSnapshotText(
          (row as HTMLElement).innerText || row.textContent || '',
          100
        );
        if (text) return text;
      }
      if (!fallback) fallback = node;
    } catch (e) {}
    node = node.parentElement;
    depth += 1;
  }
  const text = fallback ? normalizeSnapshotText((fallback as HTMLElement).innerText || '', 80) : '';
  return text || undefined;
}

export function describeElement(el: Element, index: number): SnapshotElement {
  const rect = el.getBoundingClientRect();
  const ctl = el as MaybeFormControl;
  const abs = absoluteRect(el);
  const label = normalizeSnapshotText(
    el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') ||
    el.getAttribute('alt') || ctl.innerText || el.textContent || el.getAttribute('name') || '',
    180
  );
  return {
    ref: refFor(el),
    targetRevision: targetVersions.get(el),
    rowContext: rowContextFor(el),
    formLabel: ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)
      ? normalizeSnapshotText((el as HTMLInputElement).labels?.[0]?.textContent || '', 100) || undefined
      : undefined,
    index: index + 1,
    tag: el.tagName.toLowerCase(),
    role: el.getAttribute('role') || '',
    type: el.getAttribute('type') || '',
    label,
    name: el.getAttribute('name') || '',
    placeholder: el.getAttribute('placeholder') || '',
    href: el.tagName === 'A' ? normalizeSnapshotText(el.getAttribute('href'), 120) : undefined,
    selector: elementSelector(el),
    disabled: Boolean(ctl.disabled || el.getAttribute('aria-disabled') === 'true'),
    checked: typeof ctl.checked === 'boolean' ? ctl.checked : undefined,
    expanded: el.hasAttribute('aria-expanded') ? el.getAttribute('aria-expanded') === 'true' : undefined,
    hasPopup: el.getAttribute('aria-haspopup') || undefined,
    valuePresent: ['INPUT', 'TEXTAREA'].includes(el.tagName) ? Boolean(ctl.value) : undefined,
    selectedIndex: el.tagName === 'SELECT' ? ctl.selectedIndex : undefined,
    selectedLabel: el.tagName === 'SELECT' && ctl.selectedOptions && ctl.selectedOptions[0]
      ? normalizeSnapshotText(ctl.selectedOptions[0].textContent, 120)
      : undefined,
    rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
    center: { x: abs.centerX, y: abs.centerY },
    inViewport: inViewport(rect),
  };
}

/**
 * 生成供 Agent 观察和动作验证使用的轻量 DOM 快照。
 * 视口内的元素优先展示（不再从 DOM 头部截断），并给出绝对坐标供 CDP 按坐标操作。
 * 不包含 input.value / textarea.value，避免把密码和用户输入带回模型。
 */
// 推断「正文容器」：用于提醒 Agent 不要整体隐藏它。
// 背景：曾出现把同时包含推荐流与文章正文的容器整体 display:none，结果连正文一起隐藏，
// 只能事后恢复。给出正文容器的选择器与字数，能让 Agent 在动手前避开它。
export function findMainContent(): MainContentHint | null {
  const candidates: Element[] = [];
  try {
    document
      .querySelectorAll('article,main,[role="main"],#content,.article-body,.post-content,.entry-content,.content')
      .forEach((el) => candidates.push(el));
  } catch (e) {}
  if (!candidates.length) {
    try {
      const kids = document.body ? Array.from(document.body.children) : [];
      let best = null;
      let bestLen = 0;
      for (const k of kids) {
        const len = String(k.textContent || '').length;
        if (len > bestLen) {
          bestLen = len;
          best = k;
        }
      }
      if (best) candidates.push(best);
    } catch (e) {}
  }
  let winner = null;
  for (const el of candidates) {
    const len = String(el.textContent || '').length;
    if (!winner || len > winner.len) winner = { el, len };
  }
  // 字数太少说明没抓到真正的正文，宁可不报也不要误报。
  if (!winner || winner.len < 300) return null;
  let selector = '';
  try {
    selector = elementSelector(winner.el);
  } catch (e) {
    selector = '';
  }
  return {
    selector,
    tag: winner.el.tagName.toLowerCase(),
    textLength: winner.len,
    note: '疑似正文容器。隐藏广告/推广时不要整体隐藏它或它的祖先，否则会连正文一起隐藏。',
  };
}

/**
 * 一次性读出「正文文本」与「关键词可见性」，DOM 只遍历一遍。
 * 分开调用 extractPageText({visibleOnly}) 与 checkTextVisibility() 会走两遍全树，
 * 而每一遍都要对每个元素取计算样式 —— 大页面上这是明显的浪费。
 * @param texts 要核查的关键词（空数组表示不核查）
 * @param options
 * @returns 正文文本 + 可见性核查结果
 */
export function readTextWithVisibility(
  texts: unknown,
  options: { visibleOnly?: boolean } = {}
): { text: string; visibility: TextVisibilityEntry[] | null } {
  const wantCheck = Array.isArray(texts) && texts.length > 0;
  const wantVisible = options.visibleOnly === true;
  let visibleText = '';
  if (wantCheck || wantVisible) {
    try {
      visibleText = collectVisibleText(document.body, { maxChars: 40000 });
    } catch (e) {
      visibleText = '';
    }
  }
  let visibility = null;
  if (wantCheck) {
    let allText = '';
    try {
      allText = document.body ? String(document.body.textContent || '') : '';
    } catch (e) {
      allText = '';
    }
    visibility = checkTextVisibility(texts, { visibleText, allText });
  }
  const text = wantVisible ? visibleText.slice(0, 12000) : extractPageText();
  return { text, visibility };
}

// 跨 shadow 边界的父节点：parentElement 在 shadow root 边界处会返回 null。
export function parentCrossingShadow(el: Element | null): Element | null {
  if (!el) return null;
  if (el.parentElement) return el.parentElement;
  try {
    const root = el.getRootNode() as ShadowRoot | null;
    if (root && root.host) return root.host;
  } catch (e) {}
  return null;
}

function segmentOf(el: Element, maxSegLen: number): string {
  const tag = String(el.tagName || '').toLowerCase();
  const id = el.id ? '#' + String(el.id).slice(0, 24) : '';
  let cls = '';
  try {
    const list = Array.from(el.classList || []).filter(Boolean).slice(0, 2);
    cls = list.length ? '.' + list.join('.') : '';
  } catch (e) {}
  const seg = tag + id + cls;
  return seg.length > maxSegLen ? seg.slice(0, maxSegLen) : seg;
}

// 紧凑祖先链（跨 shadow 边界）。让模型直接看出「这些元素共同属于哪个容器」，
// 不必再写 run_javascript 逐层查 parentElement —— 那类探查一次就能多出十几轮往返。
export function ancestorPath(el: Element, maxLevels: number = 4, maxSegLen: number = 32): string {
  const segs = [];
  let cur = parentCrossingShadow(el);
  let guard = 0;
  while (cur && cur !== document.body && cur !== document.documentElement && guard < 12) {
    segs.unshift(segmentOf(cur, maxSegLen));
    if (segs.length >= maxLevels) break;
    cur = parentCrossingShadow(cur);
    guard += 1;
  }
  return segs.join(' > ');
}

// 元素处在第几层 shadow root 内（0 = 不在 shadow 内）。MSN 这类站点的广告常藏在这里。
export function shadowDepth(el: Element): number {
  let depth = 0;
  let cur: Element | null = el;
  let guard = 0;
  while (cur && guard < 20) {
    let root: ShadowRoot | null = null;
    try {
      root = cur.getRootNode() as ShadowRoot | null;
    } catch (e) {}
    if (root && root.host) {
      depth += 1;
      cur = root.host;
    } else break;
    guard += 1;
  }
  return depth;
}

/**
 * 元素是否真的渲染出来了（含被隐藏祖先的情况 —— 靠 rect 为 0 兜住）。
 * 与 isVisibleElement 的区别：这里不看 PAGE_TEXT_EXCLUDE（那是「是否参与正文抽取」的语义），
 * 专门用来回答「这个广告位到底还看不看得见」。
 */
export function isElementRendered(el: Element | null): boolean {
  if (!el || !el.isConnected) return false;
  try {
    const cs = window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    if (Number(cs.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  } catch (e) {
    return true;
  }
}

export function extractPageSnapshot(
  options: {
    watchTargets?: boolean;
    maxElements?: number;
    maxText?: number;
    query?: string;
    cursor?: number;
    textMode?: 'auto' | 'start' | 'relevant' | 'none';
  } = {}
): PageSnapshot {
  try {
    const body = document.body;
    if (!body) return { version: 2, url: location.href, title: document.title || '', elements: [], text: '', fingerprint: 'empty' };
    pruneRefs();
    const maxElements = Math.min(120, Math.max(1, Number(options.maxElements) || 40));
    const cursor = Math.max(0, Math.floor(Number(options.cursor) || 0));
    const requestedText =
      options.maxText === undefined ? (cursor > 0 ? 0 : 3000) : Number(options.maxText);
    const maxText = Math.min(8000, Math.max(0, Number.isFinite(requestedText) ? requestedText : 3000));
    const query = normalizeSnapshotText(options.query, 200);
    const textMode: 'start' | 'relevant' | 'none' =
      maxText === 0
        ? 'none'
        : options.textMode === 'none'
          ? 'none'
          : options.textMode === 'start' || options.textMode === 'relevant'
            ? options.textMode
            : query
              ? 'relevant'
              : 'start';
    const capabilities = createPageCapabilities();
    const nodes = collectInteractiveInFrames(document, [], capabilities);
    const runtime = createPageRuntimeState();
    // 只挂**确实存在**的类别：绝大多数页面这几项都是空的，全量输出等于每份快照
    // 白花几百个字符，还会稀释真正要看的内容。
    const capabilitySummary: Record<string, { count: number; samples: unknown[] }> = {};
    for (const [kind, bucket] of Object.entries(capabilities)) {
      if (bucket.count > 0) {
        capabilitySummary[kind] = {
          count: bucket.count,
          samples: bucket.samples,
        };
      }
    }
    const capabilityChars = JSON.stringify(capabilitySummary).length + (runtime ? JSON.stringify(runtime).length : 0);
    const outline = buildPageOutline(nodes);
    const outlineChars = outline ? JSON.stringify(outline).length : 0;
    // query 优先于视口距离；cursor 在排序结果上稳定翻页。
    const ranked = rankSnapshotNodes(nodes, query);
    const windowed = ranked.slice(cursor, cursor + maxElements).map((x) => x.el);
    if (options.watchTargets) watchTargets(windowed);
    const describedAll = windowed.map((el, index) => describeElement(el, cursor + index));
    // cursor 翻页默认 maxText=0：不要再克隆整页正文，也不要让子框架为未使用的文本
    // 做一轮抽取。动作校验路径会显式传 maxText，因此不影响变化检测。
    let fullText = '';
    if (textMode === 'start') fullText = extractPageText();
    else if (textMode === 'relevant') {
      const main = findMainContent();
      let root: Element = document.body;
      try {
        const found = main && main.selector ? document.querySelector(main.selector) : null;
        if (found) root = found;
      } catch {}
      fullText =
        collectVisibleText(root, { maxChars: Math.min(40000, Math.max(12000, maxText * 8)) }) ||
        extractPageText();
    }
    const text =
      textMode === 'relevant'
        ? selectRelevantTextWindows(fullText, query, maxText)
        : textMode === 'start'
          ? fullText.slice(0, maxText)
          : '';
    // 体积预算：见 SNAPSHOT_CHAR_BUDGET 与 trimElementsToBudget 的说明。
    // capabilities / outline 也要计入同一个体积预算：它们和 elements 一样随快照发给模型。
    // 不把这一项算进去，元素列表就会以为自己还有整整一份预算而膨胀。
    const { elements, omittedBySize } = trimSnapshotElementsToBudget(
      describedAll,
      text.length + capabilityChars + outlineChars
    );
    const nextCursor =
      cursor + elements.length < nodes.length ? cursor + elements.length : null;
    const omittedByLimit = Math.max(0, nodes.length - cursor - windowed.length);
    const fingerprintElements = nodes.map((el) => {
      const rect = el.getBoundingClientRect();
      const ctl = el as MaybeFormControl;
      let selector = '';
      try {
        selector = elementSelector(el);
      } catch {}
      return [
        el.tagName.toLowerCase(),
        el.getAttribute('role') || '',
        el.getAttribute('type') || '',
        elementLabelForRanking(el),
        selector,
        Boolean(ctl.disabled || el.getAttribute('aria-disabled') === 'true'),
        typeof ctl.checked === 'boolean' ? ctl.checked : undefined,
        ['INPUT', 'TEXTAREA'].includes(el.tagName) ? Boolean(ctl.value) : undefined,
        rect.width > 0 && rect.height > 0,
      ];
    });
    const snapshot: PageSnapshot = {
      documentTime: performance.timeOrigin,
      watchRevision,
      version: 2,
      url: location.href,
      title: document.title || '',
      text,
      elements,
      outline,
      query: query || undefined,
      cursor,
      nextCursor,
      mainContent: findMainContent(),
      capabilities: Object.keys(capabilitySummary).length ? capabilitySummary : undefined,
      runtime,
      textMode,
      textTruncated: textMode === 'start' && fullText.length > text.length,
      priceRows: priceRows(text),
      counts: {
        interactive: nodes.length,
        shown: elements.length,
        omittedBySize,
        omittedByLimit,
        inViewport: elements.filter((e) => e.inViewport).length,
        forms: document.forms ? document.forms.length : 0,
        headings: document.querySelectorAll('h1,h2,h3,h4,h5,h6').length,
      },
      counters: extractSnapshotCounters(fullText),
      scroll: {
        x: Math.round(window.scrollX || 0),
        y: Math.round(window.scrollY || 0),
        height: Math.round(document.documentElement.scrollHeight || 0),
        viewport: Math.round(window.innerHeight || 0),
      },
    };
    // 指纹忽略坐标和动态 ref，只关注页面可观察内容及元素结构。
    // 刻意覆盖**全部**元素且不把 query / cursor / 体积裁剪算进去：
    // 否则同一次动作前后两次快照的裁剪边界一旦不同，指纹就会因为「省略了几个」
    // 而变化，被 verifyPageAction 误判成页面内容变了。
    snapshot.fingerprint = hashSnapshot(JSON.stringify({
      url: snapshot.url,
      title: snapshot.title,
      textLength: fullText.length,
      textSample: fullText.slice(0, 4000),
      elements: fingerprintElements,
      counts: {
        interactive: nodes.length,
        inViewport: fingerprintElements.filter((e) => e[8] === true).length,
        forms: document.forms ? document.forms.length : 0,
        headings: document.querySelectorAll('h1,h2,h3,h4,h5,h6').length,
      },
    }));
    return snapshot;
  } catch (e) {
    return {
      version: 2,
      url: location.href,
      title: document.title || '',
      elements: [],
      text: '',
      fingerprint: 'error',
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// 按 ref 取回元素：校验元素仍在文档且指纹未变，否则返回 null（让 Agent 重新快照）。
export function getInteractiveElementByRef(ref: unknown): Element | null {
  const key = String(ref || '').trim();
  const holder = refToEl.get(key);
  const el = holder && holder.deref ? holder.deref() : null;
  if (el && el.isConnected && refFingerprint.get(key) === fingerprintEl(el)) return el;
  return null;
}

export function getRefFingerprint(ref: unknown): string | null {
  return refFingerprint.get(String(ref || '').trim()) || null;
}

export function resolveElementRef(el: Element | null): string | null {
  return el ? refFor(el) : null;
}
