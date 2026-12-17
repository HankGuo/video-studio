'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID: uid } = require('node:crypto');

const {
  canonicalStringify,
  sha256,
  hashGlobalBrief,
  hashShot,
  buildRenderGraph,
  downstreamCone,
  planIncrementalRender,
  RenderJobStateMachine,
  NODE_STATUS,
  CHECKPOINT_SCHEMA,
  saveCheckpoint,
  loadCheckpoint,
} = require('../core/diff-engine');
const { createStudio } = require('../server');

function makeTenShotStoryboard(overrides = {}) {
  return {
    id: overrides.id || 'proj-10-shots',
    title: 'Ten Shot Cut',
    format: 'landscape',
    visualBrief: '35mm anamorphic film look, misty mountain dawn, muted slate palette',
    shots: Array.from({ length: 10 }, (_, i) => ({
      id: `shot-${i + 1}`,
      name: `Shot ${i + 1}`,
      dialogue: `Line ${i + 1}: The valley wakes under soft rain.`,
      prompt: `Wide tracking shot ${i + 1} across pine ridge`,
      voice: 'narrator-warm',
      subtitle: `Subtitle ${i + 1}`,
      model: 'minimax-h3',
      provider: 'tokendance',
      providerConfig: { resolution: '768P', ratio: '16:9', duration: 5 },
      trim: { first: 0, frames: 120 },
      crop: { fit: 'crop', x: 50, y: 50 },
    })),
    ...overrides,
  };
}

test('canonicalStringify and content hashing are deterministic and key-order invariant', () => {
  const a = canonicalStringify({ b: 2, a: 1, nested: { z: true, y: [1, -0, undefined] }, skip: undefined });
  const b = canonicalStringify({ a: 1, nested: { y: [1, 0, null], z: true }, b: 2 });
  assert.equal(a, b);
  assert.equal(sha256({ k2: 'v2', k1: 'v1' }), sha256({ k1: 'v1', k2: 'v2' }));

  const cyclic = { name: 'loop' };
  cyclic.self = cyclic;
  assert.throws(() => canonicalStringify(cyclic), /Circular reference/);

  const briefA = hashGlobalBrief({
    visualBrief: { palette: 'warm', lens: '35mm' },
    providerConfig: { fps: 24, quality: 'high' },
    title: 'Draft Title A',
  });
  const briefB = hashGlobalBrief({
    visualBrief: { lens: '35mm', palette: 'warm' },
    providerConfig: { quality: 'high', fps: 24 },
    title: 'Renamed Title B',
  });
  assert.equal(briefA, briefB, 'reordered keys and non-visual title changes preserve brief hash');

  const shotBase = {
    id: 's1',
    dialogue: 'Hello world',
    prompt: 'Sunlit street',
    voice: 'v1',
    subtitle: 'Hello world',
    model: 'minimax-h3',
    providerConfig: { ratio: '16:9', duration: 5 },
    trim: { first: 0, frames: 120 },
    crop: { fit: 'crop', x: 50, y: 50 },
    takes: ['t1'],
    pick: 't1',
  };
  const h1 = hashShot(shotBase, { briefHash: briefA });
  const hSame = hashShot(
    {
      ...shotBase,
      providerConfig: { duration: 5, ratio: '16:9' },
      takes: ['t1', 't2'],
      pick: 't2',
      name: 'Renamed label',
    },
    { briefHash: briefA }
  );
  assert.equal(h1, hSame, 'non-render bookkeeping (takes/pick/name) and key order do not change shot hash');

  // Every render-affecting field must change the hash
  assert.notEqual(h1, hashShot({ ...shotBase, dialogue: 'Hello world!' }, { briefHash: briefA }));
  assert.notEqual(h1, hashShot({ ...shotBase, prompt: 'Rainy street' }, { briefHash: briefA }));
  assert.notEqual(h1, hashShot({ ...shotBase, voice: 'v2' }, { briefHash: briefA }));
  assert.notEqual(h1, hashShot({ ...shotBase, subtitle: 'Updated cap' }, { briefHash: briefA }));
  assert.notEqual(h1, hashShot({ ...shotBase, trim: { first: 12, frames: 108 } }, { briefHash: briefA }));
  assert.notEqual(h1, hashShot({ ...shotBase, crop: { fit: 'crop', x: 30, y: 50 } }, { briefHash: briefA }));
  assert.notEqual(h1, hashShot(shotBase, { briefHash: briefA, upstreamHashes: { s0: 'abc' } }));
});

test('editing 1 line of dialogue in 1 shot of a 10-shot storyboard marks ONLY 1 dirty node (cacheHitRate === 0.9)', () => {
  const board = makeTenShotStoryboard();
  const initialPlan = planIncrementalRender(board);
  assert.equal(initialPlan.totalShots, 10);
  assert.equal(initialPlan.dirtyCount, 10);
  assert.equal(initialPlan.reusedCount, 0);
  assert.equal(initialPlan.cacheHitRate, 0);

  // Cache all 10 rendered shot hashes
  const cacheIndex = {
    briefHash: initialPlan.briefHash,
    hashes: Object.fromEntries(
      initialPlan.order.map((id) => [initialPlan.nodes[id].hash, { asset: initialPlan.nodes[id].hash, shotId: id }])
    ),
    shots: Object.fromEntries(
      initialPlan.order.map((id) => [id, { hash: initialPlan.nodes[id].hash, status: 'cached' }])
    ),
  };

  // Sanity check: unmodified board achieves 100% cache hit
  const cleanPlan = planIncrementalRender(board, cacheIndex);
  assert.equal(cleanPlan.dirtyCount, 0);
  assert.equal(cleanPlan.reusedCount, 10);
  assert.equal(cleanPlan.cacheHitRate, 1);

  // Edit 1 sentence in shot-4 only
  const edited = makeTenShotStoryboard();
  edited.shots[3].dialogue = 'Line 4: A sudden gust bends the tall cedar trees.';

  const diffPlan = planIncrementalRender(edited, cacheIndex);
  assert.equal(diffPlan.totalShots, 10);
  assert.equal(diffPlan.dirtyNodes.length, 1);
  assert.equal(diffPlan.reusedNodes.length, 9);
  assert.equal(diffPlan.cacheHitRate, 0.9);
  assert.equal(diffPlan.dirtyNodes[0].id, 'shot-4');
  assert.equal(diffPlan.dirtyNodes[0].reason, 'shot-changed');
  assert.deepEqual(
    diffPlan.reusedNodes.map((n) => n.id),
    ['shot-1', 'shot-2', 'shot-3', 'shot-5', 'shot-6', 'shot-7', 'shot-8', 'shot-9', 'shot-10']
  );
});

test('changing global visual brief invalidates all dependent shots', () => {
  const board = makeTenShotStoryboard();
  const baseline = planIncrementalRender(board);
  const cachedHashes = new Set(Object.values(baseline.nodes).map((n) => n.hash));

  const restyled = makeTenShotStoryboard({
    visualBrief: 'High-contrast noir lighting, monochrome silver halide grain',
  });
  const replan = planIncrementalRender(restyled, {
    briefHash: baseline.briefHash,
    hashes: Object.fromEntries([...cachedHashes].map((h) => [h, true])),
  });

  assert.equal(replan.dirtyCount, 10);
  assert.equal(replan.reusedCount, 0);
  assert.equal(replan.cacheHitRate, 0);
  assert.ok(replan.dirtyNodes.every((n) => n.reason === 'brief-changed'));

  // A shot explicitly opting out of global brief stays cached when brief changes
  const withOptOut = makeTenShotStoryboard();
  withOptOut.shots[9].useGlobalBrief = false;
  const optOutBase = planIncrementalRender(withOptOut);
  const optOutCache = new Set(Object.values(optOutBase.nodes).map((n) => n.hash));

  const optOutRestyled = makeTenShotStoryboard({
    visualBrief: 'Warm golden hour documentary style',
  });
  optOutRestyled.shots[9].useGlobalBrief = false;
  const optOutReplan = planIncrementalRender(optOutRestyled, optOutCache);
  assert.equal(optOutReplan.dirtyCount, 9);
  assert.equal(optOutReplan.reusedCount, 1);
  assert.equal(optOutReplan.reusedNodes[0].id, 'shot-10');
});

test('DAG upstream dependency invalidates exact downstream cone and rejects cycles', () => {
  const board = makeTenShotStoryboard();
  // Create a dependency chain: shot-2 -> shot-5 -> shot-8, plus branch shot-2 -> shot-6
  board.shots[4].dependsOn = ['shot-2'];
  board.shots[5].dependsOn = ['shot-2'];
  board.shots[7].dependsOn = ['shot-5'];

  const graph = buildRenderGraph(board);
  assert.deepEqual(downstreamCone(graph, 'shot-2'), ['shot-2', 'shot-5', 'shot-6', 'shot-8']);
  assert.deepEqual(downstreamCone(graph, 'shot-5'), ['shot-5', 'shot-8']);
  assert.deepEqual(downstreamCone(graph, 'shot-1'), ['shot-1']);

  const initial = planIncrementalRender(board);
  const cache = new Set(Object.values(initial.nodes).map((n) => n.hash));

  // Edit upstream shot-2 -> invalidates ONLY {shot-2, shot-5, shot-6, shot-8}
  const edited = structuredClone(board);
  edited.shots[1].prompt = 'Close-up of lantern igniting in fog';
  const plan = planIncrementalRender(edited, cache);
  assert.deepEqual(
    plan.dirtyNodes.map((n) => n.id),
    ['shot-2', 'shot-5', 'shot-6', 'shot-8']
  );
  assert.equal(plan.reusedCount, 6);
  assert.equal(plan.cacheHitRate, 0.6);
  assert.equal(plan.nodes['shot-5'].reason, 'upstream-changed');
  assert.equal(plan.nodes['shot-8'].reason, 'upstream-changed');

  // Cycle detection
  const cyclic = makeTenShotStoryboard();
  cyclic.shots[0].dependsOn = ['shot-2'];
  cyclic.shots[1].dependsOn = ['shot-1'];
  assert.throws(() => buildRenderGraph(cyclic), /Cycle detected/);

  // Missing dependency detection
  const broken = makeTenShotStoryboard();
  broken.shots[0].dependsOn = ['shot-999'];
  assert.throws(() => buildRenderGraph(broken), /Unknown upstream shot dependency/);
});

test('resumable render job state machine recovers from mid-run crash/checkpoint and skips cached shots', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-diff-cp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const checkpointFile = path.join(dir, 'render-checkpoint.json');

  const board = makeTenShotStoryboard();
  // Add a dependency so we also verify upstream artifact handoff across resume
  board.shots[6].dependsOn = ['shot-3'];

  const snapshots = [];
  const machine = RenderJobStateMachine.create(board, {
    jobId: 'job-resume-01',
    onCheckpoint: (cp) => {
      snapshots.push(cp);
      saveCheckpoint(checkpointFile, cp);
    },
  });

  // First run: shots 1..4 succeed, shot-5 fails, stopOnError simulates mid-run crash
  const run1Calls = [];
  const run1 = await machine.run(
    async (node) => {
      run1Calls.push(node.id);
      if (node.id === 'shot-5') throw new Error('Transient remote worker crash');
      return { asset: node.hash, videoPath: `/tmp/${node.id}.mp4`, frames: 120 };
    },
    { stopOnError: true }
  );

  assert.deepEqual(run1Calls, ['shot-1', 'shot-2', 'shot-3', 'shot-4', 'shot-5']);
  assert.deepEqual(run1.executed, ['shot-1', 'shot-2', 'shot-3', 'shot-4']);
  assert.equal(run1.failed.length, 1);
  assert.equal(run1.failed[0].id, 'shot-5');
  assert.equal(machine.status, 'partial');
  assert.ok(snapshots.length > 0);
  assert.equal(fs.existsSync(checkpointFile), true);

  // Also simulate a hard process kill while shot-6 was left in `running` state
  const rawCp = JSON.parse(fs.readFileSync(checkpointFile, 'utf8'));
  assert.equal(rawCp.schema, CHECKPOINT_SCHEMA);
  rawCp.nodes['shot-6'].status = NODE_STATUS.RUNNING;
  fs.writeFileSync(checkpointFile, JSON.stringify(rawCp, null, 2));

  // Reload from disk in a brand-new state machine instance
  const restored = loadCheckpoint(checkpointFile, {
    onCheckpoint: (cp) => saveCheckpoint(checkpointFile, cp),
  });
  assert.equal(restored.getNode('shot-1').status, NODE_STATUS.CACHED);
  assert.equal(restored.getNode('shot-4').status, NODE_STATUS.CACHED);
  assert.equal(restored.getNode('shot-5').status, NODE_STATUS.FAILED);
  assert.equal(restored.getNode('shot-6').status, NODE_STATUS.PENDING, 'in-flight running node recovers to pending');

  // Strict state machine guard: cached node cannot transition back to running
  assert.throws(() => restored.markRunning('shot-1'), /Invalid state transition/);

  // Resume: must skip shots 1..4 and execute ONLY shots 5..10
  const run2Calls = [];
  let shot7Upstream = null;
  const run2 = await restored.resume(async (node, ctx) => {
    run2Calls.push(node.id);
    if (node.id === 'shot-7') shot7Upstream = ctx.upstreamArtifacts['shot-3'];
    return { asset: node.hash, videoPath: `/tmp/${node.id}.mp4`, frames: 120 };
  });

  assert.deepEqual(run2Calls, ['shot-5', 'shot-6', 'shot-7', 'shot-8', 'shot-9', 'shot-10']);
  assert.deepEqual(run2.skipped, ['shot-1', 'shot-2', 'shot-3', 'shot-4']);
  assert.deepEqual(run2.executed, ['shot-5', 'shot-6', 'shot-7', 'shot-8', 'shot-9', 'shot-10']);
  assert.equal(run2.failed.length, 0);
  assert.equal(restored.status, 'completed');
  assert.equal(restored.getSummary().cached, 10);
  assert.equal(shot7Upstream.videoPath, '/tmp/shot-3.mp4');

  // Next iteration: edit 1 shot and feed checkpoint into fromCheckpoint(..., { storyboard })
  const nextBoard = structuredClone(board);
  nextBoard.shots[0].dialogue = 'Line 1 updated after director review.';
  const replannedMachine = RenderJobStateMachine.fromCheckpoint(restored.toCheckpoint(), {
    storyboard: nextBoard,
  });
  assert.equal(replannedMachine.getSummary().cached, 9);
  assert.equal(replannedMachine.getSummary().pending, 1);
  assert.equal(replannedMachine.getNode('shot-1').status, NODE_STATUS.PENDING);
});

test('POST /api/storyboard/diff-plan and GET /api/providers work read-only via server.js', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-diff-api-'));
  process.env.VIDEO_STUDIO_USER_DATA = dir;
  const app = await createStudio({ port: 0, openBrowser: false });
  t.after(async () => {
    app.tasks.stop();
    app.tasks.flush();
    const closed = new Promise((resolve) => app.server.close(resolve));
    app.server.closeAllConnections();
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const api = async (endpoint, method = 'GET', body) => {
    const res = await fetch(app.url + endpoint, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res.json();
  };

  // GET /api/providers exposes built-in tokendance + comfyui
  const providersRes = await api('/api/providers');
  assert.equal(providersRes.ok, true);
  const ids = providersRes.data.map((p) => p.id);
  assert.ok(ids.includes('tokendance'));
  assert.ok(ids.includes('comfyui'));

  // Direct stateless storyboard diff-plan preview
  const board = makeTenShotStoryboard();
  const plan1 = await api('/api/storyboard/diff-plan', 'POST', { storyboard: board });
  assert.equal(plan1.ok, true);
  assert.equal(plan1.data.totalShots, 10);
  assert.equal(plan1.data.dirtyCount, 10);

  const cacheIndex = Object.fromEntries(
    plan1.data.order.map((id) => [plan1.data.nodes[id].hash, true])
  );
  const edited = makeTenShotStoryboard();
  edited.shots[7].prompt = 'Aerial crane reveal over sunlit bridge';
  const plan2 = await api('/api/storyboard/diff-plan', 'POST', { storyboard: edited, cacheIndex });
  assert.equal(plan2.ok, true);
  assert.equal(plan2.data.dirtyCount, 1);
  assert.equal(plan2.data.reusedCount, 9);
  assert.equal(plan2.data.cacheHitRate, 0.9);
  assert.equal(plan2.data.dirtyNodes[0].id, 'shot-8');

  // Saved BoardStore project lookup by projectId (read-only)
  const savedProject = {
    id: uid(),
    title: 'Saved Board',
    look: 'dawn mist',
    shots: [
      { id: uid(), name: 'S1', text: 'cedars', seconds: 4, model: 'minimax-h3', takes: [], pick: null },
      { id: uid(), name: 'S2', text: 'river', seconds: 5, model: 'minimax-h3', takes: [], pick: null },
    ],
  };
  const putRes = await api('/api/boards', 'PUT', { revision: 0, projects: [savedProject] });
  assert.equal(putRes.ok, true);

  const byIdRes = await api('/api/storyboard/diff-plan', 'POST', { projectId: savedProject.id });
  assert.equal(byIdRes.ok, true);
  assert.equal(byIdRes.data.totalShots, 2);
  assert.equal(byIdRes.data.dirtyCount, 2);
  // Ensure read-only call did not advance board revision or create tasks
  assert.equal((await api('/api/boards')).data.revision, 1);
  assert.equal((await api('/api/tasks')).data.length, 0);
});
