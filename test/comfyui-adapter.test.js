'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { VideoProvider, assertVideoProvider } = require('../providers/base');
const { ComfyUIProvider, renderWorkflowTemplate } = require('../providers/comfyui');
const { TokenDanceProvider } = require('../providers/tokendance');
const { ProviderRegistry, createDefaultRegistry } = require('../providers/registry');

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${port}`,
        close: async () => {
          const closed = new Promise((r) => server.close(r));
          server.closeAllConnections?.();
          await closed;
        },
      });
    });
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

test('renderWorkflowTemplate substitutes typed placeholders and inline prompt strings cleanly', () => {
  const template = {
    '1': {
      class_type: 'CLIPTextEncode',
      inputs: {
        text: 'cinematic film, {{prompt}}, ultra detailed',
        raw: '{{prompt}}',
      },
    },
    '2': {
      class_type: 'VideoConfig',
      inputs: {
        seed: '{{seed}}',
        width: '{{width}}',
        height: '{{height}}',
        frames: '{{frames}}',
      },
    },
  };

  const rendered = renderWorkflowTemplate(template, {
    prompt: 'a "red" lantern in rain\nat midnight',
    seed: 42,
    width: 1280,
    height: 720,
    frames: 96,
  });

  assert.equal(rendered['1'].inputs.text, 'cinematic film, a "red" lantern in rain\nat midnight, ultra detailed');
  assert.equal(rendered['1'].inputs.raw, 'a "red" lantern in rain\nat midnight');
  assert.strictEqual(rendered['2'].inputs.seed, 42);
  assert.strictEqual(rendered['2'].inputs.width, 1280);
  assert.strictEqual(rendered['2'].inputs.height, 720);
  assert.strictEqual(rendered['2'].inputs.frames, 96);
  // Original template must not be mutated
  assert.equal(template['2'].inputs.seed, '{{seed}}');
});

test('ComfyUIProvider full remote HTTP contract: healthCheck -> submitJob -> pollJob -> fetchArtifact', async (t) => {
  const fakeVideoBytes = Buffer.from('00000018667479706d703432-comfyui-mock-mp4-data', 'utf8');
  const seenRequests = [];
  let historyPollCount = 0;

  const mock = await startMockServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    seenRequests.push({
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      auth: req.headers.authorization || '',
      apiKey: req.headers['x-api-key'] || '',
    });

    if (req.headers.authorization !== 'Bearer comfy-secret-token') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/system_stats') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ system: { comfyui_version: '0.3.10' }, devices: [{ name: 'Remote GPU 0' }] }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/prompt') {
      const body = await readJsonBody(req);
      seenRequests[seenRequests.length - 1].body = body;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ prompt_id: 'prompt-abc-123', number: 7, node_errors: {} }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/history/prompt-abc-123') {
      historyPollCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (historyPollCount === 1) {
        // Still queued / not in history yet
        res.end(JSON.stringify({}));
        return;
      }
      if (historyPollCount === 2) {
        res.end(JSON.stringify({
          'prompt-abc-123': {
            status: { status_str: 'running', completed: false, messages: [] },
            outputs: {},
          },
        }));
        return;
      }
      res.end(JSON.stringify({
        'prompt-abc-123': {
          status: { status_str: 'success', completed: true, messages: [] },
          outputs: {
            '4': {
              videos: [
                {
                  filename: 'shot_0001.mp4',
                  subfolder: 'renders',
                  type: 'output',
                  format: 'video/h264-mp4',
                },
              ],
            },
          },
        },
      }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/view') {
      assert.equal(url.searchParams.get('filename'), 'shot_0001.mp4');
      assert.equal(url.searchParams.get('subfolder'), 'renders');
      assert.equal(url.searchParams.get('type'), 'output');
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': String(fakeVideoBytes.length),
      });
      res.end(fakeVideoBytes);
      return;
    }

    res.writeHead(404).end('not found');
  });
  t.after(mock.close);

  const provider = new ComfyUIProvider({
    endpoint: mock.url,
    apiKey: 'comfy-secret-token',
    timeoutMs: 3000,
  });
  assertVideoProvider(provider);
  assert.equal(provider.id, 'comfyui');
  assert.equal(provider.capabilities.remoteOnly, true);

  // 1. healthCheck
  const health = await provider.healthCheck();
  assert.equal(health.ok, true);
  assert.equal(health.providerId, 'comfyui');
  assert.equal(health.details.system.comfyui_version, '0.3.10');

  // 2. submitJob with placeholder substitution
  const submitted = await provider.submitJob({
    prompt: 'misty mountain railway at dawn',
    seed: 98765,
    width: 1024,
    height: 576,
    frames: 72,
  });
  assert.equal(submitted.jobId, 'prompt-abc-123');
  assert.equal(submitted.providerId, 'comfyui');
  assert.equal(submitted.status, 'queued');

  const promptReq = seenRequests.find((r) => r.pathname === '/prompt');
  assert.equal(promptReq.body.prompt['1'].inputs.text, 'misty mountain railway at dawn');
  assert.strictEqual(promptReq.body.prompt['2'].inputs.width, 1024);
  assert.strictEqual(promptReq.body.prompt['2'].inputs.height, 576);
  assert.strictEqual(promptReq.body.prompt['2'].inputs.length, 72);
  assert.strictEqual(promptReq.body.prompt['3'].inputs.seed, 98765);

  // 3. pollJob transitions: queued -> running -> succeeded
  const poll1 = await provider.pollJob(submitted.jobId);
  assert.equal(poll1.status, 'queued');
  const poll2 = await provider.pollJob(submitted.jobId);
  assert.equal(poll2.status, 'running');
  const poll3 = await provider.pollJob(submitted.jobId);
  assert.equal(poll3.status, 'succeeded');
  assert.equal(poll3.artifacts.length, 1);
  assert.match(poll3.artifactUrl, /\/view\?filename=shot_0001\.mp4&subfolder=renders&type=output$/);

  // 4. fetchArtifact downloads exact remote bytes via /view
  const artifact = await provider.fetchArtifact(submitted.jobId);
  assert.equal(artifact.filename, 'shot_0001.mp4');
  assert.equal(artifact.contentType, 'video/mp4');
  assert.equal(artifact.size, fakeVideoBytes.length);
  assert.deepEqual(artifact.data, fakeVideoBytes);
});

test('ComfyUIProvider handles node errors, execution errors, HTTP errors, custom API key header, and timeouts', async (t) => {
  const timers = new Set();
  const mock = await startMockServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');

    if (url.pathname === '/prompt' && req.headers['x-api-key'] !== 'custom-key-99') {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'forbidden api key' } }));
      return;
    }

    if (url.pathname === '/prompt') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        prompt_id: 'bad-graph',
        node_errors: { '3': { errors: [{ message: 'Invalid seed' }] } },
      }));
      return;
    }

    if (url.pathname === '/history/failed-job') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        'failed-job': {
          status: {
            status_str: 'error',
            completed: true,
            messages: [
              ['execution_error', { exception_type: 'RuntimeError', exception_message: 'CUDA OOM on remote worker' }],
            ],
          },
          outputs: {},
        },
      }));
      return;
    }

    if (url.pathname === '/history/slow-job') {
      // Intentionally delay longer than client timeoutMs
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
        }
      }, 2000);
      timer.unref?.();
      timers.add(timer);
      return;
    }

    if (url.pathname === '/system_stats') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'maintenance' }));
      return;
    }

    res.writeHead(404).end('not found');
  });
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    await mock.close();
  });

  // Wrong key -> HTTP 403 error
  const unauthProvider = new ComfyUIProvider({
    endpoint: mock.url,
    apiKey: 'wrong-key',
    authHeader: 'X-API-Key',
  });
  await assert.rejects(
    () => unauthProvider.submitJob({ prompt: 'test' }),
    (err) => err.code === 'COMFYUI_HTTP_ERROR' && err.httpStatus === 403 && /forbidden api key/.test(err.message)
  );

  // Valid custom X-API-Key header -> node_errors rejected cleanly
  const provider = new ComfyUIProvider({
    endpoint: mock.url,
    apiKey: 'custom-key-99',
    authHeader: 'X-API-Key',
  });
  await assert.rejects(
    () => provider.submitJob({ prompt: 'test' }),
    (err) => err.code === 'COMFYUI_NODE_ERROR' && /Invalid seed/.test(err.message)
  );

  // Execution error in /history -> status: 'failed' + message, fetchArtifact rejects
  const polledErr = await provider.pollJob('failed-job');
  assert.equal(polledErr.status, 'failed');
  assert.match(polledErr.error, /CUDA OOM on remote worker/);
  await assert.rejects(
    () => provider.fetchArtifact('failed-job'),
    (err) => err.code === 'COMFYUI_JOB_FAILED'
  );

  // Timeout path -> clean COMFYUI_TIMEOUT
  await assert.rejects(
    () => provider.pollJob('slow-job', { timeoutMs: 120 }),
    (err) => err.code === 'COMFYUI_TIMEOUT' && err.httpStatus === 0
  );

  // healthCheck reports unreachable gracefully without throwing
  const health = await provider.healthCheck();
  assert.equal(health.ok, false);
  assert.equal(health.httpStatus, 503);

  // Invalid non-HTTP endpoint rejected
  const badEndpoint = new ComfyUIProvider({ endpoint: 'file:///etc/passwd' });
  await assert.rejects(
    () => badEndpoint.submitJob({ prompt: 'x' }),
    (err) => err.code === 'COMFYUI_CONFIG_ERROR'
  );
});

test('ProviderRegistry registers and resolves tokendance + comfyui and bridges TokenDanceProvider cleanly', async (t) => {
  const mp4Bytes = Buffer.from('tokendance-mock-mp4-payload');
  const mockGateway = await startMockServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/gateway/minimax/v2/query/video_generation/__connection_test__') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/gateway/minimax/v2/video_generation') {
      const body = await readJsonBody(req);
      assert.equal(body.model, 'minimax-h3');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ task_id: 'td-job-77' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/gateway/minimax/v2/query/video_generation/td-job-77') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        task: {
          status: 'succeeded',
          content: { url: `${mockGateway.url}/cdn/td-job-77.mp4` },
        },
      }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/cdn/td-job-77.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.end(mp4Bytes);
      return;
    }
    res.writeHead(404).end('not found');
  });
  t.after(mockGateway.close);

  const registry = createDefaultRegistry({
    getSettings: () => ({ endpoint: mockGateway.url, apiKey: 'sk-td-mock' }),
    comfyui: { endpoint: 'http://127.0.0.1:8188' },
  });

  assert.equal(registry.has('tokendance'), true);
  assert.equal(registry.has('comfyui'), true);
  assert.deepEqual(registry.list().map((p) => p.id).sort(), ['comfyui', 'tokendance']);
  assert.throws(() => registry.get('nonexistent'), /Unknown video provider/);

  const td = registry.get('tokendance');
  assert.ok(td instanceof TokenDanceProvider);
  assertVideoProvider(td);

  const hc = await td.healthCheck();
  assert.equal(hc.ok, true);

  const sub = await td.submitJob({ model: 'minimax-h3', prompt: 'sunset train', duration: 6, ratio: '16:9' });
  assert.equal(sub.jobId, 'td-job-77');
  const polled = await td.pollJob(sub.jobId);
  assert.equal(polled.status, 'succeeded');
  const art = await td.fetchArtifact(sub.jobId);
  assert.deepEqual(art.data, mp4Bytes);

  // Registry enforces VideoProvider contract on custom registrations
  const customReg = new ProviderRegistry();
  assert.throws(() => customReg.register({ id: 'broken' }), TypeError);

  class CustomProvider extends VideoProvider {
    constructor() { super({ id: 'custom-remote', name: 'Custom Remote', capabilities: { modes: ['text'] } }); }
    async submitJob() { return { jobId: '1', providerId: this.id, status: 'queued' }; }
    async pollJob() { return { jobId: '1', providerId: this.id, status: 'succeeded' }; }
    async fetchArtifact() { return { jobId: '1', providerId: this.id, data: Buffer.alloc(0), size: 0 }; }
    async healthCheck() { return { ok: true, providerId: this.id }; }
  }
  customReg.register(new CustomProvider());
  assert.equal(customReg.get('custom-remote').name, 'Custom Remote');
  assert.equal(customReg.findByMode('text').length, 1);
});
