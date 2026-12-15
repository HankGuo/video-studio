'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStudio } = require('../server');
const {createSources,verify,color,peak} = require('./delivery-fixture.cjs');

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'vs-finish-test-'));
  process.env.VIDEO_STUDIO_USER_DATA = dir;
  const app = await createStudio({port:0,openBrowser:false});
  t.after(async () => {
    app.tasks.stop();
    await new Promise((resolve) => { app.server.close(resolve); app.server.closeAllConnections(); });
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const send = (shots,bytes,extra={}) => {
    const header = Buffer.from(JSON.stringify({format:'landscape',shots,...extra}));
    return fetch(app.url+'/api/delivery',{method:'POST',body:Buffer.concat([header,...bytes]),
      headers:{'X-Studio-Plan':String(header.length),'Content-Type':'application/octet-stream'}});
  };
  return {send,app,dir};
}

const shot = { first:0,frames:24,png:0,fit:'crop',x:50,y:0,volume:100 };
test('rejected partial media, stale lock and cross-site form never create a job',async (t) => {
  const {app,send} = await fixture(t);
  const body = Buffer.from('x');
  assert.equal((await send([{...shot,size:2}],[body])).status,400);
  assert.equal((await send([{...shot,size:1}],[body])).status,400);
  const stale = await send([{...shot,pick:'a'.repeat(36)}],[],{revision:42});
  assert.match((await stale.json()).error,/其他窗口/);
  assert.equal((await fetch(app.url+'/api/delivery',{method:'POST',body:'invalid'})).status,403);
  assert.equal(app.tasks.list().length,0);
});

if (process.env.STUDIO_MEDIA_TEST === '1') test('real mixed-rate MP4, trimmed native audio followed by silence, crop and recovery', async (t) => {
  const {send,app,dir} = await fixture(t);
  const {a,b} = createSources(dir);
  const inputs = [a,b].map((name) => fs.readFileSync(name));
  const shots = inputs.map((v,i) => ({...shot,size:v.length,first:i?0:12}));
  const bad = await send([{...shots[0],frames:400}],[inputs[0]]);
  assert.match((await bad.json()).error,/时长/);
  const res = await send(shots,inputs);
  assert.equal(res.status,200,res.ok?'':await res.text());
  const file = path.join(dir,'out.mp4');
  fs.writeFileSync(file,Buffer.from(await res.arrayBuffer()));
  verify(file,1280,720,48);
  assert.ok(color(file,0.3,640,360)[0]>220);
  assert.ok(color(file,1.3,640,360)[1]>100);
  assert.ok(peak(file,0.2)>1000);
  assert.ok(peak(file,1.2)<20);
  assert.equal(app.tasks.list().length,0);
  assert.deepEqual(fs.readdirSync(path.join(dir,'videos')),[]);
});
