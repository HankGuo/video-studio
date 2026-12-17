'use strict';

// Resumable render job state machine:
//   pending -> running -> cached | failed
//   failed -> pending (on resume/retry)
//   running -> pending (on crash recovery from persisted checkpoint)
//
// Checkpoints serialize cleanly to JSON and align with storyboard / finish.json
// asset-hash concepts so restarted or incremental jobs never re-render cached shots.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { planIncrementalRender } = require('./dag');

const CHECKPOINT_SCHEMA = 'video-studio/render-checkpoint@1';

const NODE_STATUS = Object.freeze({
  PENDING: 'pending',
  RUNNING: 'running',
  CACHED: 'cached',
  FAILED: 'failed',
});

const ALLOWED_TRANSITIONS = Object.freeze({
  [NODE_STATUS.PENDING]: new Set([NODE_STATUS.RUNNING, NODE_STATUS.CACHED]),
  [NODE_STATUS.RUNNING]: new Set([NODE_STATUS.CACHED, NODE_STATUS.FAILED, NODE_STATUS.PENDING]),
  [NODE_STATUS.FAILED]: new Set([NODE_STATUS.PENDING, NODE_STATUS.RUNNING]),
  [NODE_STATUS.CACHED]: new Set([]),
});

function nowIso() {
  return new Date().toISOString();
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function deriveJobStatus(nodes) {
  const list = Object.values(nodes);
  if (list.length === 0) return 'completed';
  if (list.some((n) => n.status === NODE_STATUS.RUNNING)) return 'running';
  if (list.every((n) => n.status === NODE_STATUS.CACHED)) return 'completed';
  if (list.some((n) => n.status === NODE_STATUS.FAILED)) {
    return list.some((n) => n.status === NODE_STATUS.CACHED) ? 'partial' : 'failed';
  }
  return list.some((n) => n.status === NODE_STATUS.CACHED) ? 'partial' : 'pending';
}

class RenderJobStateMachine {
  constructor(state, { onCheckpoint } = {}) {
    this._state = state;
    this._onCheckpoint = typeof onCheckpoint === 'function' ? onCheckpoint : null;
  }

  static create(storyboard, { jobId, cacheIndex = {}, onCheckpoint } = {}) {
    const plan = planIncrementalRender(storyboard, cacheIndex);
    const createdAt = nowIso();
    const nodes = {};
    const resolvedCache = {};

    for (const id of plan.order) {
      const pNode = plan.nodes[id];
      const isCached = pNode.reused;
      const artifact = isCached ? cloneJson(pNode.cachedArtifact) : null;
      nodes[id] = {
        id: pNode.id,
        index: pNode.index,
        hash: pNode.hash,
        briefHash: pNode.briefHash,
        dependsOn: [...pNode.dependsOn],
        dependents: [...pNode.dependents],
        status: isCached ? NODE_STATUS.CACHED : NODE_STATUS.PENDING,
        attempts: 0,
        startedAt: null,
        finishedAt: isCached ? createdAt : null,
        error: null,
        artifact,
      };
      if (isCached) {
        resolvedCache[pNode.hash] = artifact ?? true;
      }
    }

    const state = {
      schema: CHECKPOINT_SCHEMA,
      jobId: jobId || crypto.randomUUID(),
      projectId: storyboard.id || null,
      format: storyboard.format || null,
      briefHash: plan.briefHash,
      createdAt,
      updatedAt: createdAt,
      status: deriveJobStatus(nodes),
      order: [...plan.order],
      nodes,
      cacheIndex: resolvedCache,
    };
    return new RenderJobStateMachine(state, { onCheckpoint });
  }

  static fromCheckpoint(input, { storyboard = null, onCheckpoint } = {}) {
    const parsed = typeof input === 'string' ? JSON.parse(input) : cloneJson(input);
    if (!parsed || parsed.schema !== CHECKPOINT_SCHEMA) {
      throw new Error(`Unsupported render checkpoint schema: ${parsed && parsed.schema}`);
    }
    if (!Array.isArray(parsed.order) || !parsed.nodes || typeof parsed.nodes !== 'object') {
      throw new Error('Malformed render checkpoint: missing order or nodes');
    }

    // Crash recovery: any node left in `running` never finalized its artifact,
    // so reset it to `pending` while keeping all `cached` nodes untouched.
    const cacheIndex = { ...(parsed.cacheIndex || {}) };
    const recoveredNodes = {};
    for (const id of parsed.order) {
      const raw = parsed.nodes[id];
      if (!raw || typeof raw.hash !== 'string') {
        throw new Error(`Malformed checkpoint node "${id}"`);
      }
      const node = {
        id: raw.id || id,
        index: Number.isInteger(raw.index) ? raw.index : 0,
        hash: raw.hash,
        briefHash: raw.briefHash ?? null,
        dependsOn: Array.isArray(raw.dependsOn) ? [...raw.dependsOn] : [],
        dependents: Array.isArray(raw.dependents) ? [...raw.dependents] : [],
        status: raw.status,
        attempts: Number.isInteger(raw.attempts) ? raw.attempts : 0,
        startedAt: raw.startedAt || null,
        finishedAt: raw.finishedAt || null,
        error: raw.error || null,
        artifact: raw.artifact ?? null,
      };
      if (node.status === NODE_STATUS.RUNNING) {
        node.status = NODE_STATUS.PENDING;
        node.error = 'Recovered after interrupted run';
      } else if (node.status === NODE_STATUS.CACHED) {
        cacheIndex[node.hash] = node.artifact ?? true;
      } else if (!Object.values(NODE_STATUS).includes(node.status)) {
        throw new Error(`Invalid checkpoint node status "${node.status}" for shot "${id}"`);
      }
      recoveredNodes[id] = node;
    }

    if (storyboard) {
      return RenderJobStateMachine.create(storyboard, {
        jobId: parsed.jobId,
        cacheIndex: {
          schema: CHECKPOINT_SCHEMA,
          briefHash: parsed.briefHash,
          cacheIndex,
          nodes: recoveredNodes,
        },
        onCheckpoint,
      });
    }

    const state = {
      schema: CHECKPOINT_SCHEMA,
      jobId: parsed.jobId || crypto.randomUUID(),
      projectId: parsed.projectId || null,
      format: parsed.format || null,
      briefHash: parsed.briefHash || null,
      createdAt: parsed.createdAt || nowIso(),
      updatedAt: nowIso(),
      status: deriveJobStatus(recoveredNodes),
      order: [...parsed.order],
      nodes: recoveredNodes,
      cacheIndex,
    };
    return new RenderJobStateMachine(state, { onCheckpoint });
  }

  get jobId() {
    return this._state.jobId;
  }

  get status() {
    return this._state.status;
  }

  getNode(shotId) {
    const node = this._state.nodes[shotId];
    return node ? cloneJson(node) : null;
  }

  getNodes() {
    return this._state.order.map((id) => cloneJson(this._state.nodes[id]));
  }

  getRunnableNodes() {
    const runnable = [];
    for (const id of this._state.order) {
      const node = this._state.nodes[id];
      if (node.status !== NODE_STATUS.PENDING) continue;
      const depsReady = node.dependsOn.every((depId) => this._state.nodes[depId]?.status === NODE_STATUS.CACHED);
      if (depsReady) runnable.push(cloneJson(node));
    }
    return runnable;
  }

  getSummary() {
    let cached = 0;
    let pending = 0;
    let running = 0;
    let failed = 0;
    for (const id of this._state.order) {
      const s = this._state.nodes[id].status;
      if (s === NODE_STATUS.CACHED) cached += 1;
      else if (s === NODE_STATUS.PENDING) pending += 1;
      else if (s === NODE_STATUS.RUNNING) running += 1;
      else if (s === NODE_STATUS.FAILED) failed += 1;
    }
    const total = this._state.order.length;
    return {
      jobId: this._state.jobId,
      status: this._state.status,
      total,
      cached,
      pending,
      running,
      failed,
      cacheHitRate: total === 0 ? 1 : cached / total,
    };
  }

  toCheckpoint() {
    return cloneJson(this._state);
  }

  toJSON() {
    return this.toCheckpoint();
  }

  toCacheIndex() {
    const hashes = { ...cloneJson(this._state.cacheIndex) };
    const shots = {};
    for (const id of this._state.order) {
      const node = this._state.nodes[id];
      shots[id] = {
        hash: node.hash,
        status: node.status,
        artifact: cloneJson(node.artifact),
      };
      if (node.status === NODE_STATUS.CACHED) {
        hashes[node.hash] = cloneJson(node.artifact) ?? true;
      }
    }
    return {
      schema: CHECKPOINT_SCHEMA,
      briefHash: this._state.briefHash,
      hashes,
      shots,
    };
  }

  _emitCheckpoint() {
    if (this._onCheckpoint) {
      this._onCheckpoint(this.toCheckpoint());
    }
  }

  transition(shotId, nextStatus, meta = {}) {
    const node = this._state.nodes[shotId];
    if (!node) throw new Error(`Unknown shot "${shotId}" in render job`);
    const allowed = ALLOWED_TRANSITIONS[node.status];
    if (!allowed || !allowed.has(nextStatus)) {
      throw new Error(`Invalid state transition for shot "${shotId}": ${node.status} -> ${nextStatus}`);
    }

    const ts = nowIso();
    node.status = nextStatus;
    if (nextStatus === NODE_STATUS.RUNNING) {
      node.attempts += 1;
      node.startedAt = ts;
      node.finishedAt = null;
      node.error = null;
    } else if (nextStatus === NODE_STATUS.CACHED) {
      node.finishedAt = ts;
      node.error = null;
      if (meta.artifact !== undefined) {
        node.artifact = cloneJson(meta.artifact);
      }
      this._state.cacheIndex[node.hash] = cloneJson(node.artifact) ?? true;
    } else if (nextStatus === NODE_STATUS.FAILED) {
      node.finishedAt = ts;
      node.error = meta.error ? String(meta.error instanceof Error ? meta.error.message : meta.error) : 'Render failed';
    } else if (nextStatus === NODE_STATUS.PENDING) {
      node.error = meta.error !== undefined ? meta.error : null;
    }

    this._state.updatedAt = ts;
    this._state.status = deriveJobStatus(this._state.nodes);
    this._emitCheckpoint();
    return cloneJson(node);
  }

  markRunning(shotId) {
    return this.transition(shotId, NODE_STATUS.RUNNING);
  }

  markCached(shotId, artifact = null) {
    return this.transition(shotId, NODE_STATUS.CACHED, { artifact });
  }

  markFailed(shotId, error) {
    return this.transition(shotId, NODE_STATUS.FAILED, { error });
  }

  async _executeLoop(executor, { stopOnError = false } = {}) {
    if (typeof executor !== 'function') {
      throw new Error('Executor must be a function');
    }

    const executed = [];
    const skipped = [];
    const failed = [];
    const blocked = [];

    for (const id of this._state.order) {
      const node = this._state.nodes[id];

      if (node.status === NODE_STATUS.CACHED) {
        skipped.push(id);
        continue;
      }

      if (node.status !== NODE_STATUS.PENDING) {
        continue;
      }

      // Deduplicate against an identical hash cached by an earlier node in the same run
      if (Object.prototype.hasOwnProperty.call(this._state.cacheIndex, node.hash)) {
        this.transition(id, NODE_STATUS.CACHED, { artifact: this._state.cacheIndex[node.hash] });
        skipped.push(id);
        continue;
      }

      const depsReady = node.dependsOn.every((depId) => this._state.nodes[depId]?.status === NODE_STATUS.CACHED);
      if (!depsReady) {
        blocked.push(id);
        continue;
      }

      const upstreamArtifacts = {};
      for (const depId of node.dependsOn) {
        upstreamArtifacts[depId] = cloneJson(this._state.nodes[depId].artifact);
      }

      const runningNode = this.markRunning(id);
      try {
        const artifact = await executor(runningNode, { upstreamArtifacts, machine: this });
        this.markCached(id, artifact ?? { asset: node.hash });
        executed.push(id);
      } catch (err) {
        this.markFailed(id, err);
        failed.push({ id, error: err instanceof Error ? err.message : String(err) });
        if (stopOnError) break;
      }
    }

    return {
      executed,
      skipped,
      failed,
      blocked,
      summary: this.getSummary(),
      checkpoint: this.toCheckpoint(),
    };
  }

  async run(executor, options = {}) {
    return this._executeLoop(executor, options);
  }

  async resume(executor, options = {}) {
    // Re-queue failed or interrupted running nodes; cached nodes are never invalidated.
    for (const id of this._state.order) {
      const node = this._state.nodes[id];
      if (node.status === NODE_STATUS.FAILED || node.status === NODE_STATUS.RUNNING) {
        this.transition(id, NODE_STATUS.PENDING, { error: null });
      }
    }
    return this._executeLoop(executor, options);
  }
}

function saveCheckpoint(filePath, machineOrCheckpoint) {
  const checkpoint = typeof machineOrCheckpoint?.toCheckpoint === 'function'
    ? machineOrCheckpoint.toCheckpoint()
    : machineOrCheckpoint;
  const payload = JSON.stringify(checkpoint, null, 2) + '\n';
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, payload, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already renamed */ }
  }
  return checkpoint;
}

function loadCheckpoint(filePath, options = {}) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return RenderJobStateMachine.fromCheckpoint(raw, options);
}

module.exports = {
  CHECKPOINT_SCHEMA,
  NODE_STATUS,
  ALLOWED_TRANSITIONS,
  RenderJobStateMachine,
  saveCheckpoint,
  loadCheckpoint,
};
