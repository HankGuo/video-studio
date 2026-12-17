'use strict';

// DAG dependency graph and incremental render planner.
// Computes content-addressed hashes in topological order, detects cycles,
// computes affected downstream cones, and plans exact dirty vs reused nodes.

const { hashGlobalBrief, hashShot } = require('./hash');

const HEX64 = /^[0-9a-f]{64}$/i;
const PLAN_SCHEMA = 'video-studio/diff-plan@1';

function normalizeDeps(shot) {
  const raw = [];
  for (const field of ['dependsOn', 'dependencies', 'upstream']) {
    const val = shot[field];
    if (typeof val === 'string' && val.trim()) {
      raw.push(val.trim());
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim()) raw.push(item.trim());
      }
    }
  }
  const unique = [...new Set(raw)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (unique.includes(shot.id)) {
    throw new Error(`Self-dependency detected on shot "${shot.id}"`);
  }
  return unique;
}

function buildRenderGraph(storyboard) {
  if (!storyboard || typeof storyboard !== 'object') {
    throw new Error('Storyboard must be an object');
  }
  if (!Array.isArray(storyboard.shots)) {
    throw new Error('Storyboard must contain a shots array');
  }

  const shotsById = new Map();
  const indexById = new Map();
  const depsById = new Map();
  const dependentsById = new Map();

  for (let i = 0; i < storyboard.shots.length; i += 1) {
    const shot = storyboard.shots[i];
    if (!shot || typeof shot !== 'object' || typeof shot.id !== 'string' || !shot.id.trim()) {
      throw new Error(`Shot at index ${i} must have a non-empty string id`);
    }
    if (shotsById.has(shot.id)) {
      throw new Error(`Duplicate shot id "${shot.id}"`);
    }
    shotsById.set(shot.id, shot);
    indexById.set(shot.id, i);
    dependentsById.set(shot.id, []);
  }

  const inDegree = new Map();
  for (const [id, shot] of shotsById.entries()) {
    const deps = normalizeDeps(shot);
    for (const depId of deps) {
      if (!shotsById.has(depId)) {
        throw new Error(`Unknown upstream shot dependency "${depId}" referenced by shot "${id}"`);
      }
      dependentsById.get(depId).push(id);
    }
    depsById.set(id, deps);
    inDegree.set(id, deps.length);
  }

  // Deterministic topological sort preserving original shot order for ready nodes.
  const ready = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) ready.push(id);
  }
  ready.sort((a, b) => indexById.get(a) - indexById.get(b));

  const order = [];
  while (ready.length > 0) {
    const current = ready.shift();
    order.push(current);
    for (const next of dependentsById.get(current)) {
      const remaining = inDegree.get(next) - 1;
      inDegree.set(next, remaining);
      if (remaining === 0) {
        ready.push(next);
        ready.sort((a, b) => indexById.get(a) - indexById.get(b));
      }
    }
  }

  if (order.length !== storyboard.shots.length) {
    const remaining = [...inDegree.entries()]
      .filter(([, deg]) => deg > 0)
      .map(([id]) => id);
    throw new Error(`Cycle detected in storyboard dependency graph: ${remaining.join(', ')}`);
  }

  const briefHash = hashGlobalBrief(storyboard);
  const nodes = {};

  for (const id of order) {
    const shot = shotsById.get(id);
    const deps = depsById.get(id);
    const dependsOnBrief = shot.useGlobalBrief !== false;
    const upstreamHashes = {};
    for (const depId of deps) {
      upstreamHashes[depId] = nodes[depId].hash;
    }
    const hash = hashShot(shot, {
      briefHash: dependsOnBrief ? briefHash : null,
      upstreamHashes,
    });
    nodes[id] = {
      id,
      index: indexById.get(id),
      hash,
      briefHash: dependsOnBrief ? briefHash : null,
      dependsOnBrief,
      dependsOn: deps,
      dependents: [...dependentsById.get(id)].sort((a, b) => indexById.get(a) - indexById.get(b)),
      upstreamHashes,
    };
  }

  return { briefHash, order, nodes, shotsById };
}

function downstreamCone(graph, rootId) {
  if (!graph || !graph.nodes || !Array.isArray(graph.order)) {
    throw new Error('Invalid render graph');
  }
  const visited = new Set();
  if (rootId === '__brief__' || rootId === 'brief') {
    for (const id of graph.order) {
      if (graph.nodes[id].dependsOnBrief) visited.add(id);
    }
    return graph.order.filter((id) => visited.has(id));
  }
  if (!graph.nodes[rootId]) {
    throw new Error(`Unknown shot id "${rootId}"`);
  }
  const queue = [rootId];
  visited.add(rootId);
  while (queue.length > 0) {
    const current = queue.shift();
    for (const next of graph.nodes[current].dependents) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return graph.order.filter((id) => visited.has(id));
}

function isCachedEntry(entry) {
  if (entry === false || entry === null || entry === undefined) return false;
  if (typeof entry === 'object' && 'status' in entry) {
    return entry.status === 'cached';
  }
  return true;
}

function normalizeCacheIndex(cacheIndex) {
  const byHash = new Map();
  const byShot = new Map();
  let prevBriefHash = null;

  if (!cacheIndex) {
    return {
      has: () => false,
      get: () => null,
      prevBriefHash: null,
      prevShotHash: () => null,
    };
  }

  if (cacheIndex instanceof Set) {
    for (const hash of cacheIndex) {
      if (typeof hash === 'string' && HEX64.test(hash)) byHash.set(hash.toLowerCase(), true);
    }
  } else if (cacheIndex instanceof Map) {
    for (const [k, v] of cacheIndex.entries()) {
      if (typeof k === 'string' && HEX64.test(k)) {
        if (isCachedEntry(v)) byHash.set(k.toLowerCase(), v);
      } else if (typeof k === 'string' && v) {
        if (typeof v === 'string' && HEX64.test(v)) {
          byShot.set(k, { hash: v.toLowerCase(), status: 'cached', artifact: true });
          byHash.set(v.toLowerCase(), true);
        } else if (typeof v === 'object' && typeof v.hash === 'string') {
          const h = v.hash.toLowerCase();
          byShot.set(k, { hash: h, status: v.status || 'cached', artifact: v.artifact ?? v });
          if (isCachedEntry(v)) byHash.set(h, v.artifact ?? v);
        }
      }
    }
  } else if (typeof cacheIndex === 'object') {
    if (typeof cacheIndex.briefHash === 'string') prevBriefHash = cacheIndex.briefHash.toLowerCase();

    // Explicit hashes container or checkpoint cacheIndex
    const hashSources = [cacheIndex.hashes, cacheIndex.cacheIndex].filter((s) => s && typeof s === 'object');
    for (const src of hashSources) {
      for (const [h, v] of Object.entries(src)) {
        if (HEX64.test(h) && isCachedEntry(v)) byHash.set(h.toLowerCase(), v);
      }
    }

    // Explicit shots or nodes map (supports previous diff-plan or checkpoint objects)
    const nodeSources = [cacheIndex.shots, cacheIndex.nodes].filter((s) => s && typeof s === 'object');
    for (const src of nodeSources) {
      for (const [shotId, entry] of Object.entries(src)) {
        if (typeof entry === 'string' && HEX64.test(entry)) {
          const h = entry.toLowerCase();
          byShot.set(shotId, { hash: h, status: 'cached', artifact: true });
          byHash.set(h, true);
        } else if (entry && typeof entry === 'object' && typeof entry.hash === 'string') {
          const h = entry.hash.toLowerCase();
          const status = entry.status || (entry.dirty === true ? 'dirty' : 'cached');
          byShot.set(shotId, { hash: h, status, artifact: entry.artifact ?? entry.cachedArtifact ?? entry });
          if (status === 'cached') byHash.set(h, entry.artifact ?? entry.cachedArtifact ?? true);
        }
      }
    }

    // Flat dictionary: keys may be 64-char SHA-256 hashes or shot IDs
    const reserved = new Set(['schema', 'briefHash', 'hashes', 'shots', 'nodes', 'cacheIndex', 'order', 'dirtyNodes', 'reusedNodes', 'totalShots', 'dirtyCount', 'reusedCount', 'cacheHitRate', 'jobId', 'projectId', 'format', 'status', 'createdAt', 'updatedAt']);
    for (const [key, val] of Object.entries(cacheIndex)) {
      if (reserved.has(key)) continue;
      if (HEX64.test(key)) {
        if (isCachedEntry(val)) byHash.set(key.toLowerCase(), val);
      } else if (typeof val === 'string' && HEX64.test(val)) {
        const h = val.toLowerCase();
        byShot.set(key, { hash: h, status: 'cached', artifact: true });
        byHash.set(h, true);
      } else if (val && typeof val === 'object' && typeof val.hash === 'string') {
        const h = val.hash.toLowerCase();
        byShot.set(key, { hash: h, status: val.status || 'cached', artifact: val.artifact ?? val });
        if (isCachedEntry(val)) byHash.set(h, val.artifact ?? val);
      }
    }
  }

  return {
    prevBriefHash,
    prevShotHash(shotId) {
      return byShot.has(shotId) ? byShot.get(shotId).hash : null;
    },
    has(hash, shotId) {
      const h = String(hash || '').toLowerCase();
      if (byHash.has(h)) return true;
      const shotEntry = shotId ? byShot.get(shotId) : null;
      return !!(shotEntry && shotEntry.hash === h && shotEntry.status === 'cached');
    },
    get(hash, shotId) {
      const h = String(hash || '').toLowerCase();
      if (byHash.has(h)) return byHash.get(h);
      const shotEntry = shotId ? byShot.get(shotId) : null;
      if (shotEntry && shotEntry.hash === h && shotEntry.status === 'cached') {
        return shotEntry.artifact;
      }
      return null;
    },
  };
}

function planIncrementalRender(storyboard, cacheIndex = {}) {
  const graph = buildRenderGraph(storyboard);
  const cache = normalizeCacheIndex(cacheIndex);

  const nodes = {};
  const dirtyNodes = [];
  const reusedNodes = [];
  const dirtySet = new Set();
  const briefChanged = !!(cache.prevBriefHash && cache.prevBriefHash !== graph.briefHash);

  for (const id of graph.order) {
    const base = graph.nodes[id];
    const hit = cache.has(base.hash, id);
    let reason = 'cache-hit';
    if (!hit) {
      dirtySet.add(id);
      const upstreamDirty = base.dependsOn.some((depId) => dirtySet.has(depId));
      if (briefChanged && base.dependsOnBrief) {
        reason = 'brief-changed';
      } else if (upstreamDirty) {
        reason = 'upstream-changed';
      } else if (cache.prevShotHash(id)) {
        reason = 'shot-changed';
      } else {
        reason = 'cache-miss';
      }
    }

    const planNode = {
      ...base,
      status: hit ? 'cached' : 'dirty',
      dirty: !hit,
      reused: hit,
      cachedArtifact: hit ? cache.get(base.hash, id) : null,
      reason,
    };
    nodes[id] = planNode;
    if (hit) reusedNodes.push(planNode);
    else dirtyNodes.push(planNode);
  }

  const totalShots = graph.order.length;
  const dirtyCount = dirtyNodes.length;
  const reusedCount = reusedNodes.length;
  const cacheHitRate = totalShots === 0 ? 1 : reusedCount / totalShots;

  return {
    schema: PLAN_SCHEMA,
    briefHash: graph.briefHash,
    totalShots,
    dirtyCount,
    reusedCount,
    cacheHitRate,
    order: graph.order,
    dirtyNodes,
    reusedNodes,
    nodes,
  };
}

module.exports = {
  PLAN_SCHEMA,
  buildRenderGraph,
  downstreamCone,
  normalizeCacheIndex,
  planIncrementalRender,
};
