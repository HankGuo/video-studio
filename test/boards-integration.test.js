'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID: uid } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStudio } = require('../server');

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'studio-boards-'));
  process.env.VIDEO_STUDIO_USER_DATA = dir;
  let app;
  async function stop() {
    if (!app) return;
    app.tasks.stop();
    app.tasks.flush();
    const closed = new Promise((resolve) => app.server.close(resolve));
    app.server.closeAllConnections();
    await closed;
    app = null;
  }
  async function restart() {
    await stop();
    app = await createStudio({port:0,openBrowser:false});
  }
  t.after(async () => { await stop(); fs.rmSync(dir,{recursive:true,force:true}); });
  await restart();
  const api = async (endpoint = '/boards', method = 'GET', body) => {
    const response = await fetch(app.url + '/api' + endpoint, { method,
      headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) });
    const result = await response.json();
    if (!result.ok) throw new Error(result.error);
    return result.data;
  };
  return { api, restart, dir };
}

const project = () => ({ id:uid(),title:'A',look:'fog',shots:Array.from({length:3},(_,i) =>
  ({ id:uid(),model:'minimax-h3',name:'Shot',text:'test '+i,seconds:4,takes:[],pick:null })) });

test('revision conflict, durable one-shot draft, no submit, no silent deletion', async (t) => {
  const { api,restart } = await fixture(t);
  const p = project();
  const put = (value) => api('/boards','PUT',value);
  const data = { revision:0,projects:[p] };
  const shelf = await put(data);
  await assert.rejects(put(data),/其他窗口/);
  const draft = (revision) => api('/boards/draft','POST',{revision,projectId:p.id,shotId:p.shots[1].id});
  await assert.rejects(draft(0),/其他窗口/);
  const { task,shelf:updated } = await draft(shelf.revision);
  assert.equal(task.status,'draft');
  assert.equal(task.prompt,'fog\ntest 1');
  assert.deepEqual(updated.projects[0].shots.map((s) => s.takes),[[],[task.id],[]]);
  await assert.rejects(draft(updated.revision),/原单/);
  await restart();
  assert.deepEqual(await api(),updated);
  assert.equal((await api('/tasks')).length,1);
  await assert.rejects(api('/tasks/'+task.id,'DELETE'),/解绑/);
  const shot = updated.projects[0].shots[1];
  shot.pick = task.id;
  await assert.rejects(put(updated),/成功版本/);
  shot.pick = null;
  shot.takes = [];
  await put(updated);
  await api('/tasks/'+task.id,'DELETE');
  assert.deepEqual(await api('/tasks'),[]);
});

test('unreadable board cannot be overwritten; task editor remains usable', async (t) => {
  const { dir,api,restart } = await fixture(t);
  const file = path.join(dir,'boards.json');
  fs.writeFileSync(file,'{broken');
  await restart();
  await assert.rejects(api(),/禁止覆盖/);
  await assert.rejects(api('/boards','PUT',{revision:0,projects:[project()]}),/禁止覆盖/);
  assert.equal(fs.readFileSync(file,'utf8'),'{broken');
  assert.equal((await api('/tasks','POST',{})).status,'draft');
});
