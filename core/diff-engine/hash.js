'use strict';

// Canonical JSON serialization and deterministic SHA-256 content-addressable
// hashing for storyboards (global visual brief + per-shot render inputs).
// Zero third-party dependencies; strictly UI-free.

const crypto = require('node:crypto');

function compareKeys(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalize(value, seen) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (type === 'string') return JSON.stringify(value);
  if (type === 'bigint') return JSON.stringify(value.toString());
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined;

  if (value instanceof Date) {
    return JSON.stringify(Number.isNaN(value.getTime()) ? null : value.toISOString());
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return JSON.stringify({ __bytes__: Buffer.from(value).toString('base64') });
  }

  if (seen.has(value)) {
    throw new Error('Circular reference detected in canonicalStringify');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value.map((item) => {
        const serialized = canonicalize(item, seen);
        return serialized === undefined ? 'null' : serialized;
      });
      return `[${items.join(',')}]`;
    }
    const obj = typeof value.toJSON === 'function' ? value.toJSON() : value;
    if (obj !== value) {
      seen.delete(value);
      return canonicalize(obj, seen);
    }
    const keys = Object.keys(obj).sort(compareKeys);
    const parts = [];
    for (const key of keys) {
      const serialized = canonicalize(obj[key], seen);
      if (serialized !== undefined) {
        parts.push(`${JSON.stringify(key)}:${serialized}`);
      }
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

function canonicalStringify(value) {
  const result = canonicalize(value, new Set());
  return result === undefined ? 'null' : result;
}

function sha256(value) {
  const payload = typeof value === 'string' || Buffer.isBuffer(value)
    ? value
    : canonicalStringify(value);
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function omitUndefined(obj) {
  const out = {};
  for (const [key, val] of Object.entries(obj)) {
    if (val !== undefined) out[key] = val;
  }
  return out;
}

function extractGlobalBrief(storyboard) {
  if (!storyboard || typeof storyboard !== 'object') {
    throw new Error('Storyboard must be an object');
  }
  const primaryBrief =
    storyboard.visualBrief !== undefined
      ? storyboard.visualBrief
      : storyboard.brief !== undefined
        ? storyboard.brief
        : storyboard.globalBrief !== undefined
          ? storyboard.globalBrief
          : storyboard.look !== undefined
            ? storyboard.look
            : '';

  // Keep distinct brief aliases if a caller specifies more than one simultaneously
  const extraBriefs = omitUndefined({
    brief: storyboard.visualBrief !== undefined ? storyboard.brief : undefined,
    globalBrief: (storyboard.visualBrief !== undefined || storyboard.brief !== undefined) ? storyboard.globalBrief : undefined,
    look: (storyboard.visualBrief !== undefined || storyboard.brief !== undefined || storyboard.globalBrief !== undefined)
      ? storyboard.look
      : undefined,
  });

  return omitUndefined({
    visualBrief: primaryBrief,
    ...(Object.keys(extraBriefs).length ? { extraBriefs } : {}),
    style: storyboard.style,
    format: storyboard.format,
    fps: storyboard.fps,
    resolution: storyboard.resolution,
    ratio: storyboard.ratio,
    model: storyboard.model,
    provider: storyboard.provider,
    providerConfig: storyboard.providerConfig,
    voice: storyboard.voice,
    audio: storyboard.audio,
    subtitleStyle: storyboard.subtitleStyle,
    music: storyboard.music,
    characters: storyboard.characters,
    assets: storyboard.assets,
    globalParams: storyboard.globalParams,
  });
}

function hashGlobalBrief(storyboard) {
  return sha256({
    schema: 'video-studio/brief-hash@1',
    brief: extractGlobalBrief(storyboard),
  });
}

function normalizeTrim(shot) {
  if (shot.trim !== undefined) return shot.trim;
  const trim = omitUndefined({
    first: shot.first,
    frames: shot.frames,
    in: shot.in,
    out: shot.out,
  });
  return Object.keys(trim).length ? trim : undefined;
}

function normalizeCrop(shot) {
  if (shot.crop !== undefined) return shot.crop;
  const crop = omitUndefined({
    fit: shot.fit,
    x: shot.x,
    y: shot.y,
  });
  return Object.keys(crop).length ? crop : undefined;
}

function normalizeUpstreamHashes(upstreamHashes) {
  if (!upstreamHashes || typeof upstreamHashes !== 'object') return {};
  const sorted = {};
  for (const key of Object.keys(upstreamHashes).sort(compareKeys)) {
    if (upstreamHashes[key] !== undefined) sorted[key] = String(upstreamHashes[key]);
  }
  return sorted;
}

function extractShotInput(shot, { briefHash = null, upstreamHashes = {} } = {}) {
  if (!shot || typeof shot !== 'object') {
    throw new Error('Shot must be an object');
  }
  return omitUndefined({
    script: shot.script,
    dialogue: shot.dialogue,
    narration: shot.narration,
    prompt: shot.prompt !== undefined ? shot.prompt : shot.text,
    negativePrompt: shot.negativePrompt,
    voice: shot.voice,
    audio: shot.audio,
    volume: shot.volume,
    subtitle: shot.subtitle !== undefined ? shot.subtitle : shot.caption,
    model: shot.model,
    mode: shot.mode,
    provider: shot.provider,
    providerConfig: shot.providerConfig,
    duration: shot.duration !== undefined ? shot.duration : shot.seconds,
    resolution: shot.resolution,
    ratio: shot.ratio,
    fps: shot.fps,
    seed: shot.seed,
    trim: normalizeTrim(shot),
    crop: normalizeCrop(shot),
    asset: shot.asset,
    media: shot.media,
    params: shot.params,
    briefHash: shot.useGlobalBrief === false ? null : briefHash,
    upstreamHashes: normalizeUpstreamHashes(upstreamHashes),
  });
}

function hashShot(shot, options = {}) {
  return sha256({
    schema: 'video-studio/shot-hash@1',
    input: extractShotInput(shot, options),
  });
}

module.exports = {
  canonicalStringify,
  sha256,
  extractGlobalBrief,
  hashGlobalBrief,
  extractShotInput,
  hashShot,
};
