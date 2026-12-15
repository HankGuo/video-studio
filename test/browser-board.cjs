'use strict';

// Optional E2E: uses Playwright + Chromium and ffmpeg for disposable test
// clips. All generation operations terminate on an in-process fake gateway.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { createStudio } = require('../server');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-board-browser-'));
  process.env.VIDEO_STUDIO_USER_DATA = dir;
  let app, browser, endpoint;
  const errors = [], submissions = [];
  const gateway = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.setHeader('Content-Type','application/json');
    if (req.method === 'POST' && req.url === '/gateway/minimax/v2/video_generation') {
      submissions.push(body);
      return res.end(JSON.stringify({ task_id:'cut-' + submissions.length }));
    }
    const id = req.url.match(/\/cut-(\d+)$/);
    if (id) return res.end(JSON.stringify({ task: { status:'succeeded', content:{url:endpoint + '/fixture-' + id[1]} } }));
    const file = req.url.match(/^\/fixture-(\d+)$/);
    if (file) {
      res.setHeader('Content-Type','video/webm');
      return res.end(fs.readFileSync(path.join(dir, file[1] + '.webm')));
    }
    res.writeHead(404).end();
  });
  try {
    for (const [i,color] of ['navy','coral','teal','gold'].entries()) {
      execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','color=c='+color+':s=256x144:r=24',
        '-frames:v','24','-c:v','libvpx','-threads','1',path.join(dir,(i+1)+'.webm')]);
    }
    gateway.listen(0,'127.0.0.1');
    await once(gateway,'listening');
    endpoint = 'http://127.0.0.1:' + gateway.address().port;
    app = await createStudio({port:0,openBrowser:false});
    browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
    const page = await browser.newPage({viewport:{width:1440,height:1040},acceptDownloads:true});
    page.setDefaultTimeout(12000);
    page.on('pageerror',(err) => { console.error(err); errors.push(err.message); });
    page.on('dialog',(dialog) => dialog.accept());
    await page.route('**/*',(r) => new URL(r.request().url()).origin === app.url ? r.continue() : r.abort());
    const action = (key) => page.locator('[data-cut="'+key+'"]');
    const select = async (i) => {
      await action('shot').nth(i).click();
      await page.locator('.cut-tile[aria-pressed=true]').filter({hasText:'0'+(i+1)}).waitFor();
    };
    const getShelf = async () => (await (await fetch(app.url+'/api/boards')).json()).data;
    const save = async () => {
      await page.waitForFunction(() => document.querySelector('#cut-status')?.textContent === '已存本机' &&
        !document.querySelector('#panel-board').inert);
    };
    await page.goto(app.url);
    await action('draft').waitFor();
    assert.equal(await action('shot').count(),3);
    assert.ok(await action('otio').isDisabled());
    assert.equal(app.tasks.list().length,0);
    if (process.env.BOARD_SCREENSHOT) await page.screenshot({path:process.env.BOARD_SCREENSHOT});
    await page.setViewportSize({width:390,height:830});
    assert.ok(await page.evaluate(() => document.querySelector('#panel-board').scrollWidth <= innerWidth));
    await page.setViewportSize({width:1440,height:1040});
    await page.locator('#cut-title').fill('PRIVATE-<b>test</b>');
    await page.locator('#cut-look').fill('PRIVATE-sky');
    assert.equal(await page.locator('#cut-look').inputValue(),'PRIVATE-sky');
    await action('right').click();
    await save();
    await action('left').click();
    await save();
    const [plan] = await Promise.all([page.waitForEvent('download'),action('export').click()]);
    const text = fs.readFileSync(await plan.path(),'utf8');
    assert.match(text,/PRIVATE-sky/);
    assert.doesNotMatch(text,/takes|apiKey|videoPath/);
    assert.equal(submissions.length,0);
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'),action('import').click()]);
    await chooser.setFiles({name:'roundtrip.json',mimeType:'application/json',buffer:Buffer.from(text)});
    await save();
    assert.equal((await getShelf()).projects.length,2);
    assert.equal(await page.locator('.cut-title b').count(),0);
    app.settings.save({endpoint,apiKey:'PRIVATE-key'});
    await page.reload();
    await action('draft').waitFor();
    async function generate(i,n) {
      await select(i);
      await action('draft').click();
      await page.locator('#f-prompt').waitFor();
      assert.match(await page.locator('#f-prompt').inputValue(),/^PRIVATE-sky\n/);
      assert.equal(submissions.length,n-1);
      await page.locator('#tab-board').click();
      await page.keyboard.press('Control+Enter');
      assert.equal(submissions.length,n-1);
      await action('edit').click();
      await page.locator('#panel-studio [data-action="submit"]').click();
      await page.locator('#panel-wall').waitFor();
      await page.locator('#tab-board').click();
      await page.waitForFunction(() => !document.querySelector('[data-cut=pick]')?.disabled);
      assert.equal(submissions.length,n);
      await action('pick').click();
      await save();
      assert.ok(await page.locator('#cut-text').isDisabled());
      console.log('Locked shot',i+1,'request',n);
    }
    for (let i=0;i<3;i++) await generate(i,i+1);
    const initial = (await getShelf()).projects[0].shots;
    await select(1);
    await action('unpick').click();
    await save();
    await page.locator('#cut-text').fill('PRIVATE-single-retake');
    await generate(1,4);
    const final = (await getShelf()).projects[0].shots;
    assert.deepEqual(final[0],initial[0]);
    assert.deepEqual(final[2],initial[2]);
    assert.notEqual(final[1].pick,initial[1].pick);
    assert.deepEqual(final[1].takes,[initial[1].pick,final[1].pick]);
    assert.match(submissions[3],/PRIVATE-single-retake/);
    await action('play').click();
    await page.locator('#cut-player[open] strong').filter({hasText:'03 / 3'}).waitFor();
    await page.locator('#cut-player').waitFor({state:'hidden'});
    const [otio] = await Promise.all([page.waitForEvent('download'),action('otio').click()]);
    const data = fs.readFileSync(await otio.path(),'utf8');
    assert.doesNotMatch(data,/PRIVATE|127\.0\.0\.1|fixture-|apiKey|videos\//);
    const clips = JSON.parse(data).tracks.children[0].children;
    assert.deepEqual(clips.map((c) => c.media_references.DEFAULT_MEDIA.target_url),final.map((s) => s.pick+'.webm'));
    assert.deepEqual(clips.map((c) => c.source_range.duration.value),[24,24,24]);
    if (process.env.BOARD_OTIO) fs.writeFileSync(process.env.BOARD_OTIO,data);
    await page.reload();
    await action('otio').waitFor();
    assert.ok(await action('otio').isEnabled());
    await action('deliver').click();
    await page.locator('#deliver-strip button').nth(2).waitFor();
    await page.locator('#deliver-format').selectOption('landscape');
    await page.locator('#deliver-render').click();
    await page.locator('#deliver-cancel').waitFor({state:'hidden',timeout:60000});
    assert.match(await page.locator('#deliver-state').textContent(),/72 帧/);
    const [render] = await Promise.all([page.waitForEvent('download'),page.locator('#deliver-download').click()]);
    await render.saveAs(path.join(dir,'selected.mp4'));
    require('./delivery-fixture.cjs').verify(path.join(dir,'selected.mp4'),1280,720,72);
    assert.deepEqual((await getShelf()).projects[0].shots,final);
    await page.locator('#deliver-close').click();
    console.log('PASS: locked board → real MP4, 72 frames, no new jobs');
    assert.deepEqual(errors,[]);
    assert.equal(submissions.length,4);
    console.log('PASS: keyless plan, import, 3 picks + 1 isolated retake, 3-clip preview, OTIO export, reload');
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
    fs.rmSync(dir,{recursive:true,force:true});
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
