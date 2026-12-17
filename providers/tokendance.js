'use strict';

// TokenDance Gateway provider wrapping existing main/protocols.js and main/models.js
// with 100% backward compatibility.

const { VideoProvider } = require('./base');
const { adapterFor, testConnection } = require('../main/protocols');
const { findModel, DEFAULT_MODEL } = require('../main/models');

function buildDefaultItems(req) {
  if (Array.isArray(req.items) && req.items.length > 0) return req.items;
  const items = [];
  const prompt = String(req.prompt || '').trim();
  if (prompt) items.push({ type: 'text', text: prompt });
  const media = req.media || {};
  const roleMap = [
    ['firstFrame', 'first_frame', 'image'],
    ['lastFrame', 'last_frame', 'image'],
    ['refVideo', 'reference_video', 'video'],
    ['refAudio', 'reference_audio', 'audio'],
    ['editVideo', 'edit_video', 'video'],
  ];
  for (const [key, role, kind] of roleMap) {
    const entry = media[key];
    const url = typeof entry === 'string' ? entry : entry && entry.url;
    if (url) items.push({ kind, role, url });
  }
  if (Array.isArray(media.refImages)) {
    for (const entry of media.refImages) {
      const url = typeof entry === 'string' ? entry : entry && entry.url;
      if (url) items.push({ kind: 'image', role: 'reference_image', url });
    }
  }
  return items;
}

class TokenDanceProvider extends VideoProvider {
  constructor(options = {}) {
    super({
      id: options.id || 'tokendance',
      name: options.name || 'TokenDance Gateway',
      capabilities: {
        modes: ['text', 'image', 'reference', 'edit'],
        audio: true,
        asyncPolling: true,
        remoteOnly: true,
        multiModel: true,
      },
    });
    this._getSettings = typeof options.getSettings === 'function'
      ? options.getSettings
      : () => ({
          endpoint: options.endpoint || 'https://tokendance.space',
          apiKey: options.apiKey || '',
        });
    this._timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 30000;
    this._fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : null;
    this._jobs = new Map();
  }

  _settings(overrides = {}) {
    return { ...this._getSettings(), ...(overrides || {}) };
  }

  async submitJob(req = {}) {
    const settings = this._settings(req.settings);
    const modelId = req.model || DEFAULT_MODEL;
    const model = findModel(modelId);
    const protocol = req.protocol || (model && model.protocol);
    if (!protocol) {
      throw new Error(`TokenDance model "${modelId}" has no mapped protocol`);
    }
    const task = {
      model: modelId,
      mode: req.mode || (model && model.modes[0]) || 'text',
      resolution: req.resolution || (model && model.resolutions[0]) || '768P',
      duration: Number(req.duration ?? req.seconds ?? 5),
      ratio: req.ratio || '16:9',
      audio: !!req.audio,
    };
    const items = buildDefaultItems(req);
    const adapter = adapterFor(protocol);
    const jobId = await adapter.submit(settings, task, items);
    this._jobs.set(jobId, { protocol, task, artifactUrl: '' });
    return {
      jobId,
      providerId: this.id,
      status: 'queued',
      protocol,
      model: task.model,
    };
  }

  async pollJob(jobId, context = {}) {
    if (!jobId) throw new Error('pollJob requires a non-empty jobId');
    const settings = this._settings(context.settings);
    const tracked = this._jobs.get(jobId) || {};
    const protocol = context.protocol || tracked.protocol;
    if (!protocol) {
      throw new Error(`Unknown protocol for TokenDance job "${jobId}"; pass context.protocol or submit via this provider`);
    }
    const task = context.task || tracked.task;
    const remote = await adapterFor(protocol).query(settings, jobId, task);
    const artifactUrl = remote.videoUrl || tracked.artifactUrl || '';
    this._jobs.set(jobId, { protocol, task, artifactUrl });
    return {
      jobId,
      providerId: this.id,
      status: remote.status || 'unknown',
      artifactUrl,
      artifacts: artifactUrl ? [{ url: artifactUrl }] : [],
      error: remote.error || '',
    };
  }

  async fetchArtifact(jobId, options = {}) {
    if (!jobId) throw new Error('fetchArtifact requires a non-empty jobId');
    let url = options.artifactUrl || (this._jobs.get(jobId) && this._jobs.get(jobId).artifactUrl) || '';
    if (!url) {
      const polled = await this.pollJob(jobId, options);
      url = polled.artifactUrl;
    }
    if (!url) {
      throw new Error(`No artifact URL available for TokenDance job "${jobId}"`);
    }
    const fetchFn = this._fetchImpl || globalThis.fetch;
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : this._timeoutMs;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, { signal: ctrl.signal });
      if (!res.ok) {
        const err = new Error(`TokenDance artifact download failed (HTTP ${res.status})`);
        err.httpStatus = res.status;
        throw err;
      }
      const data = Buffer.from(await res.arrayBuffer());
      const contentType = res.headers.get('content-type') || 'video/mp4';
      return {
        jobId,
        providerId: this.id,
        url,
        contentType,
        data,
        size: data.length,
      };
    } catch (err) {
      if (err && err.name === 'AbortError') {
        const e = new Error(`TokenDance artifact download timed out after ${timeoutMs}ms`);
        e.httpStatus = 0;
        e.code = 'TOKENDANCE_TIMEOUT';
        throw e;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async healthCheck(overrides = {}) {
    const start = Date.now();
    const result = await testConnection(this._settings(overrides));
    return {
      ok: !!result.ok,
      providerId: this.id,
      message: result.message || '',
      latencyMs: Date.now() - start,
    };
  }
}

module.exports = { TokenDanceProvider };
