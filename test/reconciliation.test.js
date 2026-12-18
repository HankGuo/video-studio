'use strict';

// Real studio process + loopback gateway. No production API key or paid calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');

async function start(store) {
  const child = spawn(process.execPath, [path.resolve(__dirname, '../server.js'), '--no-open'], {
    env: { ...process.env, VIDEO_STUDIO_PORT: '0', VIDEO_STUDIO_USER_DATA: store },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let log = '';
  for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
    log += chunk;
    const url = log.match(/http:\/\/127\.0\.0\.1:\d+/);
    if (!url) continue;
    return {
      async request(route, method = 'GET', body) {
        const response = await fetch(url[0] + '/api' + route, {
          method, headers: { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        });
        return response.json();
      },
      async stop() {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, 'exit');
        child.kill('SIGKILL'); // no graceful shutdown: exercise the write-ahead marker
        await exited;
      },
    };
  }
  throw new Error('Studio failed to start: ' + log);
}

test('lost receipt, restart and original-order recovery never generate a second POST', { timeout: 30000 }, async (t) => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-reconcile-'));
  let posts = 0;
  let recovered = false;
  let lookupCount = 0;
  let signalAccepted;
  const accepted = new Promise((resolve) => { signalAccepted = resolve; });
  const gateway = http.createServer((req, res) => {
    req.resume();
    if (req.method === 'POST' && req.url === '/gateway/minimax/v2/video_generation') {
      posts++;
      if (posts === 1) return signalAccepted(); // Accepted but no response yet.
      if (posts === 2) return res.end('{}'); // 200 without a receipt.
      if (posts === 3) { res.statusCode = 503; return res.end('{}'); }
      return res.end(JSON.stringify({ task_id: 'receipt' }));
    }
    if (req.url.endsWith('/manual-accepted')) {
      lookupCount++;
      return res.end(JSON.stringify({ task: { status: 'succeeded', content: { url: endpoint + '/clip' } } }));
    }
    if (req.url.endsWith('/receipt')) {
      if (!recovered) { res.statusCode = 401; return res.end('{}'); }
      return res.end(JSON.stringify({ task: { status: 'succeeded', content: { url: endpoint + '/clip' } } }));
    }
    if (req.url === '/clip') { res.setHeader('Content-Type', 'video/mp4'); return res.end('fixture bytes'); }
    res.writeHead(404).end();
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const endpoint = 'http://127.0.0.1:' + gateway.address().port;
  let app;
  t.after(async () => {
    if (app) await app.stop();
    gateway.closeAllConnections();
    gateway.close();
    fs.rmSync(store, { recursive: true, force: true });
  });
  app = await start(store);
  const api = async (...args) => {
    const response = await app.request(...args);
    assert.equal(response.ok, true, response.error);
    return response.data;
  };
  const create = () => api('/tasks', 'POST', { model: 'minimax-h3', prompt: 'loopback test' });
  const lookup = async (id) => (await api('/tasks')).find(task => task.id === id);
  const wait = async (id, predicate) => {
    for (let n = 0; n < 80; n++) {
      const task = await lookup(id);
      if (predicate(task)) return task;
      await sleep(100);
    }
    assert.fail('Timed out waiting for task transition');
  };

  await api('/settings', 'PUT', { endpoint, apiKey: 'local-fixture' });
  const first = await create();
  const pending = api('/tasks/' + first.id + '/submit', 'POST').catch(() => {});
  await accepted;
  const snapshot = JSON.parse(fs.readFileSync(path.join(store, 'tasks.json'), 'utf8'));
  assert.equal(snapshot.tasks[0].status, 'submitting');
  await app.stop();
  await pending;
  app = await start(store);
  assert.equal((await lookup(first.id)).status, 'reconcile');
  assert.equal((await app.request('/tasks/' + first.id + '/resume-query', 'POST')).ok, false);
  assert.equal((await api('/tasks/' + first.id + '/submit', 'POST')).status, 'reconcile');
  await api('/tasks/submit-all', 'POST');
  assert.equal(posts, 1);

  assert.equal((await app.request('/tasks/' + first.id, 'DELETE')).ok, false);
  assert.equal((await app.request('/tasks/' + first.id + '/resume-query', 'POST', { remoteId: 'manual-accepted' })).ok, false);
  assert.equal(lookupCount, 0);
  assert.equal((await app.request('/tasks/' + first.id + '/resume-query', 'POST', { confirmed: true, remoteId: 'not-found' })).ok, false);
  assert.equal((await lookup(first.id)).remoteId, '');
  await api('/tasks/' + first.id + '/resume-query', 'POST', { confirmed: true, remoteId: 'manual-accepted' });
  const reconciled = await wait(first.id, (x) => x.status === 'succeeded' && x.videoPath);
  assert.equal(reconciled.remoteId, 'manual-accepted');
  assert.ok(lookupCount >= 2);
  assert.equal(posts, 1);

  for (const attempt of [2, 3]) {
    const task = await create();
    assert.equal((await api('/tasks/' + task.id + '/submit', 'POST')).status, 'reconcile');
    assert.equal(posts, attempt);
  }
  const known = await create();
  const route = '/tasks/' + known.id;
  assert.equal((await api(route + '/submit', 'POST')).remoteId, 'receipt');
  await app.stop();
  app = await start(store);
  const interrupted = await wait(known.id, (x) => x.status === 'reconcile');
  assert.equal(interrupted.remoteId, 'receipt');
  await api(route + '/submit', 'POST');
  recovered = true;
  await api('/settings', 'PUT', { endpoint, apiKey: 'synthetic-rotated-profile' });
  assert.equal((await app.request(route + '/resume-query', 'POST')).ok, false);
  assert.equal((await app.request(route + '/resume-query', 'POST', { confirmed: true, remoteId: 'substitution' })).ok, false);
  await api(route + '/resume-query', 'POST', { confirmed: true, remoteId: 'receipt' });
  const result = await wait(known.id, (x) => x.status === 'succeeded' && x.videoPath);
  assert.equal(fs.readFileSync(result.videoPath, 'utf8'), 'fixture bytes');
  assert.equal(posts, 4);
});
