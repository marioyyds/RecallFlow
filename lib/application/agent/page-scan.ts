import { operationFor } from './browser-targeting.ts';
import { waitForBusinessCondition } from './browser-observation.ts';

interface Page {
  url: string;
  documentTime: number;
  text?: string;
  textTruncated?: boolean;
  elements: Array<{ tag: string; type?: string; label?: string; href?: string }>;
}

type Outcome = { kind: 'completed'; summary: string } | { kind: 'failed'; error: string } | { kind: 'cancelled' };
interface ScanContext {
  signal: AbortSignal;
  verified: Set<string>;
  tab: () => number | undefined;
  exhausted: () => boolean;
  fingerprint: (input: string) => string;
  observe: (query?: string) => Promise<Page>;
  checkpoint: () => Promise<unknown>;
  click: (page: Page, target: Page['elements'][number]) => Promise<{ error?: string }>;
  trace: (entry: Record<string, unknown>) => void;
}

export function parsePageScan(goal: string) {
  const match = /^逐页查找(「[^「」\r\n]{1,80}」(?:[、，,和]「[^「」\r\n]{1,80}」){0,7})[，,]\s*最多(?:查看|看)?([1-8])页[。！!]?$/.exec(goal);
  if (!match) return;
  const terms = [...new Set(Array.from(match[1].matchAll(/「([^」]+)」/g), m => m[1].trim()))];
  if (terms.every(Boolean)) return { terms, limit: Number(match[2]) };
}

// Never carry a control reference from one document into the next.
function nextControl(page: Page, origin: string) {
  const candidates = page.elements.filter(el => operationFor(el) === 'click' &&
    /^(下一页|next|next page)$/i.test(String(el.label || '').trim()));
  if (candidates.length !== 1) return;
  const target = candidates[0];
  if (target.tag === 'button' && target.type === 'button') return target;
  if (target.tag === 'a' && target.href && target.href.length < 120 &&
      new URL(target.href, page.url).origin === origin) return target;
}

// A page's evidence is scoped to the user's terms. Persist only indices and page numbers.
function evidencePlan(terms: string[], prefix: string, ledger: Set<string>, previousPages: number) {
  const hits = new Map<string, string>();
  const pending = new Set(terms);
  const marker = (term: string, n: number) => 'hit:' + prefix + terms.indexOf(term) + ':' + n;
  function record(term: string, n: number, excerpt = '') {
    pending.delete(term);
    hits.set(term, '在第 ' + n + ' 页找到「' + term + '」。' + (excerpt ? '页面摘录：' + excerpt : ''));
  }
  for (const term of terms) {
    for (let n = 1; n <= previousPages; n++) {
      if (ledger.has(marker(term, n))) { record(term, n); break; }
    }
  }
  return {
    pending,
    collect(text: string, n: number) {
      for (const term of pending) {
        const pos = text.indexOf(term);
        if (pos < 0) continue;
        record(term, n, text.slice(Math.max(0, pos - 45), pos + term.length + 45));
        ledger.add(marker(term, n));
      }
    },
    summary() {
      return terms.map(term => hits.get(term) || '在已读取的正文中未找到「' + term + '」。').join('\n');
    },
  };
}

export async function runPageScan(goal: string, ctx: ScanContext): Promise<Outcome> {
  const request = parsePageScan(goal);
  if (!request) return { kind: 'failed', error: '示例：逐页查找「云南」、「上海」，最多3页。支持1～8个词、1～8页，含当前页。' };
  const { terms, limit } = request;
  const { signal, verified, fingerprint } = ctx;
  const prefix = 'scan:' + fingerprint(goal) + ':';
  const visited = new Set([...verified].filter(k => k.startsWith(prefix)));
  const plan = evidencePlan(terms, prefix, verified, visited.size);
  const fail = (error: string): Outcome => signal.aborted ? { kind: 'cancelled' } : {
    kind: 'failed', error: error + (plan.pending.size < terms.length ? '\n' + plan.summary() : ''),
  };
  try {
    const tab = ctx.tab();
    let current = await ctx.observe();
    const origin = new URL(current.url).origin;
    const originKey = 'scan-origin:' + fingerprint(goal) + ':' + fingerprint(origin);
    if (visited.size && !verified.has(originKey)) return fail('恢复时站点已改变，未继续翻页。');
    for (;;) {
      if (signal.aborted || ctx.exhausted()) return fail('逐页查找预算已耗尽。');
      if (tab !== ctx.tab() || origin === 'null' || new URL(current.url).origin !== origin) {
        return fail('页面已跨站或切换标签，停止查找。');
      }
      const text = String(current.text || '').trim();
      const key = prefix + fingerprint(text);
      if (!text || visited.has(key)) return fail('正文为空或重复，未再次翻页。');
      const number = visited.size + 1;
      if (number > limit) return fail('已达到查找页数上限。');
      plan.collect(text, number);
      // Replan after every observation. Only request a second window for unresolved terms.
      if (plan.pending.size && current.textTruncated) {
        const extra = await ctx.observe([...plan.pending].join(' '));
        if (extra.documentTime !== current.documentTime || extra.url !== current.url || tab !== ctx.tab()) {
          return fail('补读时页面已变更，停止查找。');
        }
        plan.collect(extra.text || '', number);
        // Reacquire controls from an unfiltered snapshot before navigating.
        if (plan.pending.size && number < limit) {
          const fresh = await ctx.observe();
          if (fresh.url !== current.url || fresh.documentTime !== current.documentTime ||
              fresh.text?.trim() !== text || tab !== ctx.tab()) return fail('翻页前正文已变更，停止查找。');
          current = fresh;
        }
      }
      ctx.trace({ phase: 'page-scan', number, limit, found: !plan.pending.size, remaining: plan.pending.size });
      if (!plan.pending.size || number === limit) {
        return { kind: 'completed', summary: (plan.pending.size ? '已查看 ' + number + ' 页。\n' : '') + plan.summary() };
      }
      const target = nextControl(current, origin);
      if (!target) return fail('已查看 ' + number + ' 页，未找到唯一可用的站内下一页，已停止。');
      visited.add(key);
      verified.add(originKey);
      verified.add(key);
      await ctx.checkpoint();
      if (signal.aborted || ctx.exhausted() || tab !== ctx.tab()) return fail('任务状态改变，未继续翻页。');
      const result = await ctx.click(current, target);
      if (result.error === 'cancelled') return { kind: 'cancelled' };
      if (result.error) return fail(result.error);
      const next = await waitForBusinessCondition(
        () => ctx.observe(),
        snapshot => {
          const content = String(snapshot?.text || '').trim();
          return Boolean(content && content !== text && !/^(加载中|loading)[.…\s]*$/i.test(content));
        },
        { timeoutMs: 1200, intervalMs: 150, signal }
      );
      if (!next.ok) return fail('翻页后未读到新正文，已停止，未重复点击。');
      current = next.snapshot;
    }
  } catch {
    return fail('无法确认页面状态，已停止查找。');
  }
}
