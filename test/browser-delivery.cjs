'use strict';
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { createStudio } = require('../server');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSources,verify,peak,color,ff } = require('./delivery-fixture.cjs');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'studio-finish-browser-'));
  process.env.VIDEO_STUDIO_USER_DATA = dir;
  let app,browser;
  try {
    const {a,b,c} = createSources(dir);
    app = await createStudio({port:0,openBrowser:false});
    browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
    const page = await browser.newPage({viewport:{width:1380,height:1030},acceptDownloads:true});
    const errors = [];
    page.setDefaultTimeout(15000);
    page.on('pageerror',(err) => errors.push(err.message));
    page.on('dialog',(d) => d.accept());
    await page.route('**/*',(r) => new URL(r.request().url()).origin === app.url ? r.continue() : r.abort());
    const field = (k) => page.locator('#deliver-'+k);
    const click = (k) => field(k).click();
    const download = async (id,path) => {
      const [file] = await Promise.all([page.waitForEvent('download'),click(id)]);
      await file.saveAs(path);
    };
    async function render() {
      await click('render');
      await field('cancel').waitFor({state:'hidden',timeout:60000});
      assert.match(await field('state').textContent(),/通过校验/);
    }
    await page.goto(app.url);
    await page.locator('[data-cut=deliver]').click();
    await field('files').setInputFiles([a,b]);
    await field('strip').locator('button').nth(1).waitFor();
    await field('start').fill('0.5');
    await field('start').blur();
    await field('end').fill('1.5');
    await field('end').blur();
    await field('fit').selectOption('crop');
    await field('caption').fill('One / studio');
    await field('music').setInputFiles(c);
    await page.setViewportSize({width:390,height:844});
    assert.ok(await page.evaluate(() => document.querySelector('#delivery').scrollWidth <= document.querySelector('#delivery').clientWidth+1));
    await page.setViewportSize({width:1380,height:1030});
    if (process.env.DELIVERY_SCREENSHOT) await page.screenshot({path:process.env.DELIVERY_SCREENSHOT});
    await click('next');
    await download('save',dir+'/finish.json');
    const serialized = fs.readFileSync(dir+'/finish.json','utf8');
    assert.doesNotMatch(serialized,/red.webm|blue.webm|tone.wav|127.0.0.1/);
    await click('close');
    await page.locator('[data-cut=deliver]').click();
    await field('files').setInputFiles([a,b]);
    await field('strip').locator('button').nth(1).waitFor();
    await field('music').setInputFiles(c);
    await field('plan').setInputFiles(dir+'/finish.json');
    await field('state').filter({hasText:'原片指纹一致'}).waitFor();
    assert.match(await field('name').textContent(),/blue.webm/);
    await render();
    const first = dir+'/vertical.mp4';
    await download('download',first);
    await download('srt',dir+'/captions.srt');
    const captions = fs.readFileSync(dir+'/captions.srt','utf8');
    assert.match(captions,/00:00:01,000 --> 00:00:02,000\nOne \/ studio/);
    verify(first,720,1280,48);
    assert.ok(color(first,0.25,360,500)[2]>220);
    assert.ok(color(first,1.5,360,500)[0]>220);
    const strip = ff('-ss','1.5','-i',first,'-vf','crop=720:150:0:1000,format=gray',
      '-frames:v','1','-f','rawvideo','-');
    assert.ok(strip.filter((v)=> v>215).length>200,'caption must be visible on the decoded red frame');
    assert.ok(peak(first,0.2)>150,'music bed over silent opening');
    assert.ok(peak(first,1.6)>1200,'second clip retains native audio after bed ends');
    await field('format').selectOption('square');
    assert.ok(await field('result').isHidden());
    await click('reset');
    await render();
    const second = dir+'/square.mp4';
    await download('download',second);
    verify(second,900,900,48);
    assert.ok(peak(second,0.2)<20);
    await click('close');
    assert.deepEqual(errors,[]);
    assert.equal(app.tasks.list().length,0);
    console.log('PASS: local source import, trim + reorder, mobile layout, caption pixels + SRT, audio mix, 9:16 & 1:1 MP4 decoded, zero generation jobs');
  } finally {
    await browser?.close();
    if (app) { app.tasks.stop(); app.server.closeAllConnections(); app.server.close(); }
    fs.rmSync(dir,{recursive:true,force:true});
  }
}
main().catch((e)=> {console.error(e);process.exitCode=1;});
