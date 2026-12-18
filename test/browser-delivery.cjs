'use strict';
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { createHash } = require('node:crypto');
const { createStudio } = require('../server');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSources,verify,peak,color,ff } = require('./delivery-fixture.cjs');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'studio-finish-browser-'));
  process.env.VIDEO_STUDIO_USER_DATA = dir;
  let app,recipient,browser;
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
    const portable = dir+'/portable.vsfinish';
    await download('pack',portable);
    // Independent readback: inspect public frame and verify hashes without the renderer parser.
    const bytes = fs.readFileSync(portable);
    assert.equal(bytes.subarray(0,8).toString(),'VSFIN01\n');
    const manifestLength = bytes.readUInt32BE(8);
    const manifest = JSON.parse(bytes.subarray(12,12+manifestLength));
    assert.doesNotMatch(JSON.stringify(manifest),/red.webm|blue.webm|tone.wav|127.0.0.1/);
    let cursor = 12+manifestLength;
    for (const [i,original] of [b,a,c].entries()) {
      const part = bytes.subarray(cursor,cursor+manifest.sizes[i]);
      assert.equal(createHash('sha256').update(part).digest('hex'),createHash('sha256').update(fs.readFileSync(original)).digest('hex'));
      cursor += manifest.sizes[i];
    }
    assert.equal(cursor,bytes.length);

    // New server/data directory and clean browser context: no sender assets imported.
    process.env.VIDEO_STUDIO_USER_DATA = path.join(dir,'receiver');
    recipient = await createStudio({port:0,openBrowser:false});
    const target = await browser.newPage({viewport:{width:1380,height:1030},acceptDownloads:true});
    target.setDefaultTimeout(15000);
    target.on('pageerror',(err) => errors.push(err.message));
    target.on('dialog',(d) => d.accept());
    await target.route('**/*',(r) => new URL(r.request().url()).origin === recipient.url ? r.continue() : r.abort());
    await target.goto(recipient.url);
    await target.locator('[data-cut=deliver]').click();
    await target.locator('#deliver-bundle').setInputFiles(portable);
    await target.getByText('交接包已验证并恢复 2 镜、配乐和剪辑设置。').waitFor();
    const invalid = Buffer.from(bytes);
    invalid[invalid.length-1] ^= 1;
    fs.writeFileSync(dir+'/damaged.vsfinish',invalid);
    await target.locator('#deliver-bundle').setInputFiles(dir+'/damaged.vsfinish');
    await target.getByText(/素材指纹不匹配.*现有剪辑未改动/).waitFor();
    assert.match(await target.locator('#deliver-total').textContent(),/2 镜/);
    await target.locator('#deliver-render').click();
    await target.getByText(/通过校验 · 48 帧/).waitFor({timeout:60000});
    const [recut] = await Promise.all([target.waitForEvent('download'),target.locator('#deliver-download').click()]);
    await recut.saveAs(dir+'/received.mp4');
    verify(dir+'/received.mp4',720,1280,48);
    assert.ok(color(dir+'/received.mp4',0.25,360,500)[2]>220);
    assert.ok(peak(dir+'/received.mp4',0.2)>150);
    assert.equal(recipient.tasks.list().length,0);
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
    console.log('PASS: local source import, trim + reorder, mobile layout, caption pixels + SRT, audio mix, 9:16 & 1:1 MP4 decoded; independently verified handoff restored in clean Studio; damaged pack rejected, zero generation jobs');
  } finally {
    await browser?.close();
    for (const service of [app,recipient]) if (service) { service.tasks.stop(); service.server.closeAllConnections(); service.server.close(); }
    fs.rmSync(dir,{recursive:true,force:true});
  }
}
main().catch((e)=> {console.error(e);process.exitCode=1;});
