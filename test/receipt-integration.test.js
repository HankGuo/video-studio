'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const { createStudio } = require('../server');

test('HTTP receipt preserves first attempt after an edited retry and does not invent actual costs', { timeout: 25000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-studio-receipt-'));
  process.env.VIDEO_STUDIO_USER_DATA = dir;
  let app, posts = 0;
  const gateway = http.createServer((req, res) => {
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && req.url === '/gateway/minimax/v2/video_generation') {
      return res.end(JSON.stringify({ task_id: 'fixture-' + ++posts }));
    }
    if (req.url.endsWith('/fixture-1')) {
      return res.end(JSON.stringify({ task: { status: 'failed', error: 'PRIVATE-ERROR' } }));
    }
    if (req.url.endsWith('/fixture-2')) {
      return res.end(JSON.stringify({ task: { status: 'succeeded', content: { url: endpoint + '/signed-clip' }, usage: { cost: 0 } } }));
    }
    if (req.url === '/signed-clip') { res.setHeader('Content-Type', 'video/mp4'); return res.end('fixture'); }
    res.writeHead(404).end();
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const endpoint = 'http://127.0.0.1:' + gateway.address().port;
  async function stop() {
    if (!app) return;
    const studio = app;
    app = undefined;
    studio.tasks.stop();
    try {
      // Wait for any work already started by the poll timer, including the
      // media write it can start. Do not flush or remove an active data dir.
      for (let i = 0; studio.tasks.tasks.some((a) => a._polling || a._downloading); ++i) {
        if (i >= 100) assert.fail('Studio did not finish in-flight requests during shutdown');
        await sleep(25);
      }
      studio.tasks.flush();
    } finally {
      const closed = new Promise((resolve, reject) => studio.server.close((err) => err ? reject(err) : resolve()));
      studio.server.closeAllConnections();
      await closed;
    }
  }
  t.after(async () => {
    try {
      await stop();
    } finally {
      const closed = new Promise((resolve, reject) => gateway.close((err) => err ? reject(err) : resolve()));
      gateway.closeAllConnections();
      await closed;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  app = await createStudio({ port: 0, openBrowser: false });
  const api = async (url, method = 'GET', body) => {
    const response = await fetch(app.url + '/api' + url, {
      method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = await response.json();
    assert.equal(payload.ok, true, payload.error);
    return payload.data;
  };
  await api('/settings', 'PUT', { endpoint, apiKey: 'PRIVATE-APIKEY' });
  const task = await api('/tasks', 'POST', { model: 'minimax-h3', prompt: 'PRIVATE-PROMPT', duration: 5 });
  const base = '/tasks/' + task.id;
  const getReceipt = () => fetch(app.url + '/api' + base + '/receipt');
  assert.equal((await getReceipt()).status, 404);
  async function expectStatus(status, requireVideo = false) {
    for (let i = 0; i < 120; ++i) {
      const current = (await api('/tasks')).find((a) => a.id === task.id);
      if (requireVideo && current.downloadError) assert.fail(current.downloadError);
      if (current.status === status && (!requireVideo || current.videoPath)) return current;
      await sleep(100);
    }
    assert.fail('Expected status: ' + status + (requireVideo ? ' with downloaded video' : ''));
  }
  await api(base + '/submit', 'POST');
  await expectStatus('failed');
  await api(base, 'PATCH', { duration: 7, prompt: 'PRIVATE-EDITED' });
  await api(base + '/submit', 'POST');
  const completed = await expectStatus('succeeded', true);
  assert.equal(fs.readFileSync(completed.videoPath, 'utf8'), 'fixture');
  await stop();
  app = await createStudio({ port: 0, openBrowser: false });
  const reloaded = await expectStatus('succeeded', true);
  assert.equal(reloaded.videoPath, completed.videoPath);
  const response = await getReceipt();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /attachment.*receipt\.json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const text = await response.text();
  assert.doesNotMatch(text, /PRIVATE-|signed-clip|127\.0\.0\.1|localhost/);
  const receipt = JSON.parse(text);
  assert.equal(receipt.local_job_id, task.id);
  assert.deepEqual(receipt.attempts.map((a) => [a.remote_task_id, a.status, a.requested_seconds,
    a.estimated_cost.amount_micros, a.settled_cost, a.settled_cost_status]), [
    ['fixture-1', 'failed', 5, 2250000, null, 'not_verified'],
    ['fixture-2', 'succeeded', 7, 3150000, null, 'not_verified'],
  ]);
  assert.equal(posts, 2);
});
