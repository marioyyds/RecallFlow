type EvidencePlan = { topN: number | null; exclusions: string[] };
/** 目标里的「今天/明天/后天」对应的本地日期（YYYY-MM-DD）。 */
export function relativeDateFromGoal(goal: string, now: Date = new Date()): string | null {
  const match = /(大后天|今天|明天|后天)/.exec(String(goal || ''));
  if (!match) return null;
  const offset = { 今天: 0, 明天: 1, 后天: 2, 大后天: 3 }[match[1]];
  const date = new Date(now.getTime());
  date.setDate(date.getDate() + (offset || 0));
  const pad = (value: number) => String(value).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

/** 从目标里提取给 get_page_snapshot 做相关文本窗口查询的关键词（不发送给模型）。 */
export function extractObservationQuery(goal: string): string {
  const stop = /^(请|帮我|麻烦|查询|查看|看看|一下|今天|明天|后天|大后天|这个|那个|页面|当前|的|吗|呢|吧|查一)$/;
  const out: string[] = [];
  const push = (token: string) => {
    const value = token.trim();
    if (value.length < 2 || stop.test(value) || out.includes(value)) return;
    out.push(value);
  };
  for (const match of String(goal || '').matchAll(/[A-Za-z0-9_]+|[\u3400-\u9fff]+/g)) {
    const run = match[0];
    if (/^[A-Za-z0-9_]+$/.test(run)) {
      push(run);
      continue;
    }
    // 中文没有空格：拆成二元片段，让「成都/上海/机票」这类业务词能命中相关窗口。
    if (run.length <= 4) push(run);
    for (let index = 0; index + 1 < run.length; index += 1) {
      push(run.slice(index, index + 2));
    }
  }
  return out.slice(0, 10).join(' ').slice(0, 80) || String(goal || '').slice(0, 80);
}

/** 业务证据校验：最终回答必须能在最新观察里找到依据，且不包含被排除的内容。 */
export function verifyAnswerEvidence(
  answer: string,
  snapshot: any,
  goal: string,
  plan: EvidencePlan,
  now: Date = new Date()
): { ok: boolean; reason: string } {
  const text = String(answer || '').trim();
  if (!text) return { ok: false, reason: 'empty-answer' };
  const pageText = String(snapshot?.text || '');
  if (!pageText.trim()) return { ok: false, reason: 'no-page-evidence' };
  const normalizedPage = pageText.replace(/\s+/g, '');
  // 0) 相对日期任务：页面/URL 必须真的指向目标日期，避免答成别的日子的结果。
  const wantedDate = relativeDateFromGoal(goal, now);
  if (wantedDate) {
    const [, month, day] = wantedDate.split('-');
    const alt = month + '-' + day;
    const altCn = Number(month) + '月' + Number(day) + '日';
    const haystack = [snapshot?.url, snapshot?.title, pageText].map((v) => String(v || '')).join('\n');
    if (!haystack.includes(wantedDate) && !haystack.includes(alt) && !haystack.includes(altCn)) {
      return { ok: false, reason: 'relative-date-not-in-page:' + wantedDate };
    }
  }
  const expected = orderedPrices(snapshot, goal, plan);
  if (expected) {
    const normalize = (line: string) => line.replace(/\s/g, '').replace(/¥/g, '￥');
    const rows = text.split(/\n+/).map(line => line.replace(/^\s*(?:[-*•]|\d+[.、)])\s*/, ''));
    const ok = rows.length === expected.length && rows.every((row,i) => normalize(row) === normalize(expected[i]));
    return { ok, reason: ok ? 'ordered-price-rows' : 'title-price-order-mismatch' };
  }
  // Compare whole currency amounts, never substrings (￥8 is not evidence for ￥88).
  const prices = [...text.matchAll(/[￥¥]\s*(\d+(?:\.\d+)?)/g)].map((match) => match[1]);
  const amounts = new Set(Array.from(pageText.matchAll(/[￥¥]\s*(\d+(?:\.\d+)?)/g), m => m[1]));
  for (const price of prices) {
    if (!amounts.has(price)) return { ok: false, reason: 'price-not-in-page:' + price };
  }
  if (plan.topN && prices.length < plan.topN) {
    return { ok: false, reason: 'too-few-observed-prices:' + prices.length };
  }
  // 2) 被要求排除的内容（如广告）不能作为结果出现在回答里。
  for (const exclusion of plan.exclusions) {
    const excludedLines = pageText
      .split(/\n+/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter((line) => line && line.includes(exclusion));
    for (const line of excludedLines) {
      const stripped = line
        .replace(new RegExp(exclusion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), ' ')
        .replace(/[￥¥]\s*\d+(?:\.\d+)?/g, ' ')
        .replace(/[【】\[\]()（）【】]/g, ' ')
        .trim();
      const tokens = stripped
        .split(/[\s,，、;；:：|/]+/)
        .map((token) => token.trim())
        .filter((token) => token.length >= 3 && !/广告|推荐|赞助/.test(token));
      for (const token of tokens) {
        if (text.includes(token)) return { ok: false, reason: 'excluded-content-in-answer:' + token };
      }
    }
  }
  // 3) 列表类回答：条目数量与逐条证据都要成立。
  if (plan.topN || /列出|标题|价格/.test(goal)) {
    const lines = text
      .split(/\n+/)
      .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.、)]|第[一二三四五六七八九十\d]+[款项]?[:：]?)\s*/, '').trim())
      .filter((line) => line.length >= 4 && !/^(?:以下|以下为|结果|如下)/.test(line));
    const required = plan.topN || 1;
    if (lines.length < required) return { ok: false, reason: 'too-few-answer-items' };
    const generic = /^(?:商品|标题|价格|结果|如下|前三|以上|完成|搜索|已排除|广告)/;
    for (const line of lines.slice(0, Math.max(required, 1))) {
      const tokens = line
        .split(/[\s,，、;；:：|/【】]+/)
        .map((token) => token.trim())
        .filter((token) => token.length >= 2 && !generic.test(token) && !/^\d+$/.test(token));
      const grounded = tokens.some((token) => normalizedPage.includes(token));
      if (!grounded) return { ok: false, reason: 'answer-item-not-grounded' };
    }
  }
  return { ok: true, reason: 'grounded' };
}



// Only exact, ordered title/price requests can skip generation. Never infer a title
// from a flattened run of prices or silently skip an ambiguous list item.
function orderedPrices(snapshot: any, goal: string, plan: EvidencePlan): string[] | undefined {
  if (!plan.topN || !Array.isArray(snapshot?.priceRows) || snapshot.textTruncated ||
      !/^(?:搜索|搜一下|查找)[^，,。；;\n]+[，,](?:排除广告[，,])?按页面顺序列出前[一二两三四五六七八九十\d]+(?:款|个|条)(?:商品)?的?标题(?:和|与)价格[。！!]?$/.test(goal)) return;
  const source = String(snapshot.text || '').replace(/\s/g, '');
  const rows: string[] = [];
  let cursor = 0;
  for (const row of snapshot.priceRows) {
    if (typeof row !== 'string' || !/^[^￥¥\n]{1,100}\s[￥¥]\s*\d+(?:\.\d{1,2})?$/.test(row)) return;
    const compact = row.replace(/\s/g, '');
    const pos = source.indexOf(compact, cursor);
    if (pos < 0 || /[￥¥]/.test(source.slice(cursor, pos))) return;
    cursor = pos + compact.length;
    if (plan.exclusions.some(term => row.includes(term))) continue;
    if (rows.includes(row)) return;
    rows.push(row);
    if (rows.length === plan.topN) return rows;
  }
}

export function localListAnswer(snapshot: any, goal: string, plan: EvidencePlan) {
  const rows = orderedPrices(snapshot, goal, plan);
  if (!rows) return;
  const answer = rows.map((row, index) => (index + 1) + '. ' + row).join('\n');
  return verifyAnswerEvidence(answer, snapshot, goal, plan).ok ? answer : undefined;
}
