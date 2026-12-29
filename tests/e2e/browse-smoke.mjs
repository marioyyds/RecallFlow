// Standalone offline smoke test. Never uses a stored model key or an external gateway.
import assert from 'node:assert/strict';
import http from 'node:http';
import { launchExtension, closeExtension, configureSettings, openFixturePage,
  sendInstruction, waitForRunEnd, PANEL } from './helpers.mjs';

let calls = 0;
let observed = '';
let mutate;
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', async () => {
    calls++;
    const payload = JSON.parse(body);
    const input = JSON.parse(payload.messages.at(-1).content);
    observed = input.text;
    const id = op => input.controls.find(c => c[1] === op)?.[0];
    if (mutate) await mutate();
    const lines = mutate ? [['click', id('click')]] : calls === 1
      ? [['fill', id('fill'), '咖啡'], ['click', id('click')]] : [['done', '搜索完成']];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const line of lines) res.write('data: ' + JSON.stringify({ choices: [
      { delta: { content: JSON.stringify(line) + '\n' } },
    ] }) + '\n\n');
    res.end('data: {"choices":[{"finish_reason":"stop","delta":{}}],"usage":{"total_tokens":140}}\n\ndata: [DONE]\n\n');
  });
});
await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
let ctx;
try {
  ctx = await launchExtension();
  await configureSettings(ctx, { baseUrl: 'http://127.0.0.1:' + mock.address().port,
    intentLlmAlways: true, jev: { enabled: false }, verifierEnabled: false });
  for (const [path, command, test] of [
    ['/checkout', '/browse 选 商品=埃塞俄比亚 耶加雪菲；填 收货地址=上海',
      () => document.querySelector('#product').value === 'coffee-b' && document.querySelector('#addr').value === '上海'],
    ['/search', '/browse 搜索 咖啡；读', () => window.__searched === 1 && window.__renderedCount === 5],
    ['/search', '/browse-ai 搜索咖啡', () => window.__searched === 1 && window.__renderedCount === 5],
  ]) {
    const page = await openFixturePage(ctx, path);
    await sendInstruction(page, command);
    try {
      await page.waitForFunction(test, null, { timeout: 12000 });
      await waitForRunEnd(page, 10000);
      assert.equal(calls, command.includes('-ai') ? 2 : 0);
      if (path === '/search') {
        const text = calls ? observed : await page.locator(PANEL + ' .panel').innerText();
        for (const token of ['哥伦比亚', '￥88', '耶加雪菲', '￥108', '云南', '￥68'])
          assert.ok(text.includes(token), '缺少搜索证据 ' + token);
      }
      console.log('OK', command, calls);
    } catch (e) {
      console.log((await page.locator(PANEL + ' .panel').innerText()).slice(-650));
      throw e;
    }
    await page.close();
  }
  const page = await openFixturePage(ctx, '/search');
  mutate = () => page.evaluate(() => {
    const button = document.querySelector('#go');
    button.setAttribute('aria-label', '删除');
    button.setAttribute('aria-label', '搜索');
  });
  await sendInstruction(page, '/browse-ai 点击搜索');
  await page.waitForFunction(() => document.querySelector('#__kb-ai-host')?.shadowRoot?.textContent
    ?.includes('动作未获确认'), null, { timeout: 10000 });
  assert.equal(await page.evaluate(() => window.__searched), 0);
  assert.equal(calls, 3);
  console.log('OK 目标变更又恢复后，过期点击被拒绝');
} finally {
  mock.close();
  if (ctx) await closeExtension(ctx);
}
