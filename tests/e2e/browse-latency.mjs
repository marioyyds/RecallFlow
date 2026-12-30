import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { launchExtension, closeExtension, configureSettings, openFixturePage, createFreshPanelSession,
  sendInstruction, waitForRunEnd, PANEL } from './helpers.mjs';

const samples = Number(process.env.RF_BENCH_N || 5);
assert.ok(Number.isInteger(samples) && samples > 0 && samples <= 20);
const runs = [];
let calls = 0;
const server = http.createServer((req, res) => {
  calls++;
  res.writeHead(400);
  res.end('No model expected for deterministic search');
});
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
let ctx;
try {
  ctx = await launchExtension();
  const trace = process.env.RF_BENCH_TRACE === '1';
  const worker = ctx.serviceWorkers()[0];
  if (trace) await worker.evaluate(() => {
    const send = chrome.tabs.sendMessage.bind(chrome.tabs);
    globalThis.benchTimings = [];
    chrome.tabs.sendMessage = (...args) => {
      const name = args[1]?.type;
      const cb = args[3];
      if (!['kbGetPageSnapshot','kbTypeText','kbPageCommand'].includes(name) || typeof cb !== 'function') return send(...args);
      const start = Date.now();
      args[3] = result => {
        globalThis.benchTimings.push([name, start, Date.now()-start]);
        cb(result);
      };
      return send(...args);
    };
  });
  await configureSettings(ctx, {baseUrl:'http://127.0.0.1:' + server.address().port,
    browserRuntimeV2:true, intentLlmAlways:false, browserChecklist:false, jev:{enabled:false},
    traceGraph:{enabled:false}, verifierEnabled:false });
  for (let i=0; i<samples; i++) {
    for (const variant of i%2 ? ['browse','v2'] : ['v2','browse']) {
      await createFreshPanelSession(ctx);
      const page = await openFixturePage(ctx,'/search');
      if (trace) await worker.evaluate(() => { globalThis.benchTimings = []; });
      const explicit = variant === 'browse';
      await page.evaluate((isCommand) => {
        const root = document.querySelector('#__kb-ai-host').shadowRoot;
        const clock = window.__bench = {};
        root.addEventListener('click', e => {
          if (!e.target.closest('.cmd-send') || clock.start) return;
          clock.start = performance.now();
          const observer = new MutationObserver(() => {
            const text = root.querySelector('.panel')?.innerText || '';
            if (!text.includes(isCommand ? '已执行并回读 2 个动作' : '云南 小粒咖啡 ￥68')) return;
            clock.answer = performance.now();
            observer.disconnect();
          });
          observer.observe(root,{childList:true,subtree:true,characterData:true});
        },true);
        document.querySelector('#site-search').addEventListener('input',()=> clock.input ??= performance.now());
        document.querySelector('#go').addEventListener('click',()=> clock.click ??= performance.now(),true);
        new MutationObserver(() => {
          if (window.__renderedCount === 5) clock.results ??= performance.now();
        }).observe(document.querySelector('#results'),{childList:true});
      },explicit);
      const start = performance.now();
      await sendInstruction(page,explicit ? '/browse 搜索 咖啡' : '搜索咖啡，排除广告，按页面顺序列出前三款商品的标题和价格');
      await page.waitForFunction(() => window.__bench.answer && window.__bench.results,null,{timeout:12000})
        .catch(async () => { throw Error((await page.locator(PANEL+' .panel').innerText()).slice(-450)); });
      await waitForRunEnd(page,15000);
      const elapsedMs = Math.round(performance.now()-start);
      const {clock,query,searched} = await page.evaluate(()=>({clock:window.__bench,query:window.__lastQuery,searched:window.__searched}));
      assert.equal(query,'咖啡');
      assert.equal(searched,1);
      assert.equal(calls,0);
      assert.ok(clock.start <= clock.input && clock.input <= clock.click && clock.click <= clock.results && clock.results <= clock.answer);
      if (!explicit) {
        const text = await page.locator(PANEL+' .panel').innerText();
        assert.match(text,/哥伦比亚 慧兰 水洗 ￥88[\s\S]*埃塞俄比亚 耶加雪菲 ￥108[\s\S]*云南 小粒咖啡 ￥68/);
        assert.ok(!text.includes('咖啡器具大促'));
      }
      const row = {variant,elapsedMs,calls,searched};
      if (trace) row.messages = await worker.evaluate(() => globalThis.benchTimings.map(([kind,start,ms]) =>
        [kind, start - globalThis.benchTimings[0][1], ms]));
      for (const k of ['input','click','results','answer']) row[k+'Ms'] = Math.round(clock[k]-clock.start);
      runs.push(row);
      console.log(JSON.stringify(row));
      await page.close();
    }
  }
  const medians = {};
  for (const name of ['v2','browse']) {
    const rows = runs.filter(r=>r.variant===name);
    medians[name] = {};
    for (const k of ['elapsedMs','inputMs','clickMs','resultsMs','answerMs']) {
      const values = rows.map(r=>r[k]).sort((a,b)=>a-b);
      medians[name][k] = (values[Math.floor((samples-1)/2)]+values[Math.floor(samples/2)])/2;
    }
  }
  console.log(JSON.stringify(medians));
  fs.mkdirSync('.e2e-out',{recursive:true});
  fs.writeFileSync('.e2e-out/browse-latency.json',JSON.stringify({samples,medians,runs},null,2)+'\n');
} finally {
  server.close();
  if (ctx) await closeExtension(ctx);
}
