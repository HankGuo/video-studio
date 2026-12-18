'use strict';

const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { createStudio } = require('../server');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-studio-browser-'));
  process.env.VIDEO_STUDIO_USER_DATA = dir;
  let app, browser, endpoint, posts = 0;
  const gateway = http.createServer((req, res) => {
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && req.url === '/gateway/minimax/v2/video_generation') {
      posts++;
      return res.end(JSON.stringify(posts === 1 ? {} : { task_id: 'fixture-receipt' }));
    }
    if (req.url.endsWith('/fixture-receipt') || req.url.endsWith('/original-accepted')) {
      return res.end(JSON.stringify({ task: { status: 'succeeded', content: { url: endpoint + '/signed-video' } } }));
    }
    if (req.url === '/signed-video') {
      res.setHeader('Content-Type', 'video/mp4');
      return res.end('clip fixture');
    }
    res.writeHead(404).end();
  });
  try {
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    endpoint = 'http://127.0.0.1:' + gateway.address().port;
    app = await createStudio({ port: 0, openBrowser: false });
    app.settings.save({ apiKey: 'PRIVATE-KEY', endpoint });
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    const page = await browser.newPage({ viewport: { width: 1400, height: 1040 }, acceptDownloads: true });
    page.setDefaultTimeout(9000);
    page.on('pageerror', (err) => console.error('Browser error:', err));
    await page.route('**/*', (route) => new URL(route.request().url()).origin === app.url ? route.continue() : route.abort());
    await page.addInitScript(() => localStorage.setItem('td-onboarded-v1', '1'));
    await page.goto(app.url);
    const click = (selector) => page.locator(selector).first().click();
    async function create(label) {
      await click('#btn-new');
      await click('[data-model-pick="minimax-h3"]');
      await page.locator('#f-prompt').fill('PRIVATE-PROMPT-' + label);
      assert.match(await page.locator('#cost-estimate').innerText(), /目录预估/);
      await click('[data-action="submit"]');
    }
    async function download(card) {
      await card.locator('.work-cover').click();
      const modal = page.locator('#work-modal');
      assert.match(await modal.innerText(), /实扣未核验/);
      const [file] = await Promise.all([
        page.waitForEvent('download'), modal.getByRole('link', { name: '下载生成回执' }).click(),
      ]);
      assert.match(file.suggestedFilename(), /^video-studio-[\w-]+-receipt\.json$/);
      const text = fs.readFileSync(await file.path(), 'utf8');
      assert.doesNotMatch(text, /PRIVATE-|signed-video|127\.0\.0\.1|localhost/);
      await page.keyboard.press('Escape');
      return JSON.parse(text);
    }
    await create('ambiguous');
    await page.locator('[data-filter="all"]').click();
    const uncertain = page.locator('.work-card').filter({ hasText: 'PRIVATE-PROMPT-ambiguous' });
    await uncertain.locator('.badge-reconcile').waitFor();
    const first = await download(uncertain);
    assert.equal(first.attempts[0].status, 'reconcile');
    assert.equal(first.attempts[0].remote_task_id, null);
    assert.equal(first.attempts[0].settled_cost, null);
    assert.ok(first.attempts[0].estimated_cost.amount_micros > 0);
    assert.equal(posts, 1);
    await uncertain.locator('.work-cover').click();
    const dialogTypes = [];
    const confirmOriginal = async (dialog) => {
      dialogTypes.push(dialog.type());
      if (dialog.type() === 'prompt') await dialog.accept('original-accepted');
      else await dialog.accept();
    };
    page.on('dialog', confirmOriginal);
    await page.getByRole('button', { name: '核对并关联原单' }).click();
    await page.getByText('已恢复原单查询，未重新提交').waitFor();
    page.off('dialog', confirmOriginal);
    assert.deepEqual(dialogTypes, ['prompt', 'confirm']);
    await page.keyboard.press('Escape');
    await uncertain.locator('.badge-succeeded').waitFor();
    const recovered = await download(uncertain);
    assert.equal(recovered.attempts[0].remote_task_id, 'original-accepted');
    assert.equal(recovered.attempts[0].settled_cost_status, 'not_verified');
    assert.equal(posts, 1); // Even an operator-confirmed recovery never resubmits.
    await create('known');
    await page.locator('[data-filter="all"]').click();
    const completed = page.locator('.work-card').filter({ hasText: 'PRIVATE-PROMPT-known' });
    await completed.locator('.badge-succeeded').waitFor();
    await completed.locator('video').waitFor({ state: 'attached' });
    const second = await download(completed);
    assert.equal(second.attempts[0].status, 'succeeded');
    assert.equal(second.attempts[0].remote_task_id, 'fixture-receipt');
    assert.equal(second.attempts[0].settled_cost_status, 'not_verified');
    assert.equal(posts, 2); // Receipt downloads were read-only.
    console.log('PASS: real Chromium -> Studio submit -> ambiguity and success -> privacy-safe receipt downloads');
  } finally {
    await browser?.close();
    if (app) {
      app.tasks.stop();
      app.tasks.flush();
      app.server.closeAllConnections();
      app.server.close();
    }
    gateway.closeAllConnections();
    gateway.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
