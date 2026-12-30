import fs from 'node:fs';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { launchExtension, closeExtension, configureSettings, openFixturePage, sendInstruction, waitForRunEnd, PANEL } from '../../tests/e2e/helpers.mjs';

const goal = '搜索咖啡，排除广告，按页面顺序列出前三款商品的标题和价格';
const expected = ['哥伦比亚', '88', '耶加雪菲', '108', '云南', '68'];
const allowed = new Set(['get_page_snapshot','read_current_page','inspect_element','type_text','click_element','press_key','complete_task','update_plan']);
const live = process.argv.includes('--live-search');
const dry = !live;
const provider = dry ? {apiKey:'mock',baseUrl:'https://mock.invalid',model:'deepseek-flash'} : { apiKey:process.env.REAL_API_KEY, baseUrl:process.env.REAL_BASE };
if (!provider?.apiKey || !provider.baseUrl) throw Error('No configured search benchmark provider. Requests: 0');
if (process.argv.includes('--check-config')) process.exit(0);
const endpoint = new URL(provider.baseUrl.replace(/\/+$/, '') + '/chat/completions');
if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) throw Error('HTTPS required');
const model = process.env.REAL_MODEL || 'deepseek-flash';
const localKey = randomUUID();
const file = 'experiments/turn-reduction/results/search-bounded.json';
const report = !dry && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8'))
  : { model, fixture:'/search', tools:[...allowed], runs:[] };
let active, attempts = report.runs.reduce((sum,r) => sum + r.calls.length, 0);
if (attempts >= 10 || report.model !== model) throw Error('Benchmark closed or model mismatch');
const save = () => { if (!dry) fs.writeFileSync(file, JSON.stringify(report,null,2)+'\n'); };
const proxy = http.createServer(async (req,res) => {
  const run = active;
  const deny = () => { res.writeHead(403); res.end('blocked'); };
  if (!run || req.method !== 'POST' || req.url !== '/v1/chat/completions' ||
      req.headers.authorization !== 'Bearer ' + localKey) return deny();
  try {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (dry) {
      console.log('guard',body.model===model,raw.includes('咖啡'),raw.includes(localKey),body.stream,
        run.page.url()==='http://127.0.0.1:7802/search',body.max_tokens);
      res.writeHead(200, {'Content-Type':'text/event-stream'});
      res.end('data: '+JSON.stringify({choices:[{delta:{content:'["done","哥伦比亚 ￥88，耶加雪菲 ￥108，云南 ￥68"]'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
      return;
    }
    if (run !== active || attempts >= 10 || attempts >= run.limit || body.model !== model ||
        !raw.includes('咖啡') || raw.includes(localKey) || !body.stream ||
        run.page.url() !== 'http://127.0.0.1:7802/search') return deny();
    if (body.tools) body.tools = body.tools.filter(t => allowed.has(t.function.name));
    body.max_tokens = Math.min(body.max_tokens || 1024,1024);
    const start = performance.now();
    const call = { n: ++attempts, compact: body.max_tokens === 260 };
    run.calls.push(call);
    save();
    const upstream = await fetch(endpoint, {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(45000),
      headers:{ 'Content-Type':'application/json', Authorization:'Bearer ' + provider.apiKey },
      body:JSON.stringify(body),
    });
    call.status = upstream.status;
    if (!upstream.ok) {
      run.limit = attempts;
      res.writeHead(400); res.end('provider rejected request'); return;
    }
    res.writeHead(200, {'Content-Type':'text/event-stream'});
    let payload = '';
    const decoder = new TextDecoder();
    for await (const part of upstream.body) {
      payload += decoder.decode(part,{stream:true});
      res.write(part);
    }
    call.ms = Math.round(performance.now()-start);
    for (const line of payload.split('\n')) {
      if (!line.startsWith('data:')) continue;
      try {
        const event = JSON.parse(line.slice(5));
        const u = event.usage;
        const delta = event.choices?.[0]?.delta;
        if (delta?.tool_calls?.[0]?.function?.name) call.tool = delta.tool_calls[0].function.name;
        if (call.compact && delta?.content) call.output = (call.output || '') + delta.content;
        if (u) call.tokens = [u.prompt_tokens,u.completion_tokens];
      } catch {}
    }
    res.end();
  } catch {
    if (run) run.limit = attempts;
    if (!res.headersSent) res.writeHead(400);
    res.end('request unavailable');
  }
});
await new Promise(resolve => proxy.listen(0,'127.0.0.1',resolve));
let ctx;
try {
  for (const variant of ['v2','legacy']) {
    if (attempts >= 10) break;
    ctx = await launchExtension();
    await ctx.route('**/*', route => {
      const url = new URL(route.request().url());
      return url.hostname === '127.0.0.1' ? route.continue() : route.abort();
    });
    await configureSettings(ctx, {
      baseUrl:'http://127.0.0.1:' + proxy.address().port + '/v1', apiKey:localKey, model,
      browserRuntimeV2:variant === 'v2', browserChecklist:false, jev:{ enabled:false },
      verifierEnabled:false, siteMemoryEnabled:false, intentLlmAlways:false, traceGraph:{enabled:false},
    });
    const page = await openFixturePage(ctx,'/search');
    const row = {variant, calls:[], trial:1 + report.runs.filter(r => r.variant === variant).length};
    report.runs.push(row);
    active = {page,calls:row.calls,limit:variant === 'v2' ? attempts + 1 : 10};
    const start = performance.now();
    try {
      await sendInstruction(page,goal);
      await waitForRunEnd(page,120000);
      row.ms = Math.round(performance.now()-start);
      const answer = await page.locator(PANEL + ' .panel').innerText();
      row.dom = await page.evaluate(() => [window.__searched,window.__renderedCount]);
      let pos = 0;
      row.success = await page.evaluate(() => window.__searched === 1 && window.__renderedCount === 5 && window.__lastQuery === '咖啡') &&
        !answer.includes('咖啡器具大促') && expected.every(token => {
          const index = answer.indexOf(token,pos);
          pos = index + token.length;
          return index >= 0;
        });
    } catch { row.success = false; }
    active = null;
    console.log(JSON.stringify(row));
    await closeExtension(ctx);
    ctx = null;
    if (row.calls.some(c => c.status !== 200)) break;
  }
} finally {
  active = null;
  console.log('External attempts:',attempts);
  save();
  proxy.close();
  if (ctx) await closeExtension(ctx);
}
