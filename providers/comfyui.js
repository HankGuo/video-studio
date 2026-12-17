'use strict';

// Minimal ComfyUI Remote Headless API adapter implementing VideoProvider.
// Strictly remote HTTP (POST /prompt, GET /history/{id}, GET /view, GET /system_stats).
// Zero local GPU execution and zero third-party dependencies.

const crypto = require('node:crypto');
const { VideoProvider } = require('./base');

const EXACT_PLACEHOLDER = /^\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}$/;
const INLINE_PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

// Minimal API-format ComfyUI workflow template used when no custom template is provided.
const DEFAULT_WORKFLOW_TEMPLATE = Object.freeze({
  '1': {
    class_type: 'CLIPTextEncode',
    inputs: {
      text: '{{prompt}}',
    },
  },
  '2': {
    class_type: 'EmptyLatentVideo',
    inputs: {
      width: '{{width}}',
      height: '{{height}}',
      length: '{{frames}}',
      batch_size: 1,
    },
  },
  '3': {
    class_type: 'KSampler',
    inputs: {
      seed: '{{seed}}',
      positive: ['1', 0],
      latent_image: ['2', 0],
    },
  },
  '4': {
    class_type: 'SaveVideo',
    inputs: {
      filename_prefix: 'video_studio',
      samples: ['3', 0],
    },
  },
});

function substituteNode(node, vars) {
  if (typeof node === 'string') {
    const exact = EXACT_PLACEHOLDER.exec(node);
    if (exact && Object.prototype.hasOwnProperty.call(vars, exact[1]) && vars[exact[1]] !== undefined) {
      return vars[exact[1]];
    }
    return node.replace(INLINE_PLACEHOLDER, (match, key) => {
      if (Object.prototype.hasOwnProperty.call(vars, key) && vars[key] !== undefined) {
        return String(vars[key]);
      }
      return match;
    });
  }
  if (Array.isArray(node)) {
    return node.map((item) => substituteNode(item, vars));
  }
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = substituteNode(v, vars);
    }
    return out;
  }
  return node;
}

function renderWorkflowTemplate(template, variables = {}) {
  const source = typeof template === 'string' ? JSON.parse(template) : template;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('ComfyUI workflow template must be a JSON object');
  }
  return substituteNode(source, variables);
}

function normalizeEndpoint(endpoint) {
  const raw = String(endpoint || '').trim().replace(/\/+$/, '');
  if (!raw || !/^https?:\/\//i.test(raw)) {
    const err = new Error('ComfyUI endpoint must be an http:// or https:// URL');
    err.code = 'COMFYUI_CONFIG_ERROR';
    throw err;
  }
  return raw;
}

function buildViewUrl(endpoint, { filename, subfolder = '', type = 'output' }) {
  const params = new URLSearchParams({ filename: String(filename) });
  if (subfolder) params.set('subfolder', String(subfolder));
  if (type) params.set('type', String(type));
  return `${endpoint}/view?${params.toString()}`;
}

function extractHistoryError(entry) {
  const messages = entry && entry.status && Array.isArray(entry.status.messages)
    ? entry.status.messages
    : [];
  for (const msg of messages) {
    if (Array.isArray(msg) && msg[0] === 'execution_error' && msg[1] && typeof msg[1] === 'object') {
      const detail = msg[1];
      const text = detail.exception_message || detail.message || detail.exception_type;
      if (text) return String(text);
    }
  }
  if (entry && entry.error) return typeof entry.error === 'string' ? entry.error : JSON.stringify(entry.error);
  return 'ComfyUI execution failed';
}

function extractArtifacts(endpoint, outputs) {
  if (!outputs || typeof outputs !== 'object') return [];
  const prioritized = [];
  const buckets = ['videos', 'gifs', 'images'];
  for (const bucket of buckets) {
    for (const [nodeId, nodeOut] of Object.entries(outputs)) {
      const list = nodeOut && Array.isArray(nodeOut[bucket]) ? nodeOut[bucket] : [];
      for (const item of list) {
        if (!item || typeof item.filename !== 'string' || !item.filename) continue;
        const descriptor = {
          nodeId,
          kind: bucket,
          filename: item.filename,
          subfolder: item.subfolder || '',
          type: item.type || 'output',
          format: item.format || '',
        };
        descriptor.url = buildViewUrl(endpoint, descriptor);
        prioritized.push(descriptor);
      }
    }
  }
  return prioritized;
}

class ComfyUIProvider extends VideoProvider {
  constructor(options = {}) {
    super({
      id: options.id || 'comfyui',
      name: options.name || 'ComfyUI Remote API',
      capabilities: {
        modes: ['text', 'image', 'workflow'],
        audio: false,
        asyncPolling: true,
        remoteOnly: true,
        customWorkflow: true,
      },
    });
    this.endpoint = options.endpoint ? String(options.endpoint).trim().replace(/\/+$/, '') : '';
    this._apiKey = options.apiKey ? String(options.apiKey).trim() : '';
    this._authHeader = options.authHeader || 'Authorization';
    this._extraHeaders = options.headers && typeof options.headers === 'object' ? { ...options.headers } : {};
    this._timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 30000;
    this._clientId = options.clientId || `video-studio-${crypto.randomUUID().slice(0, 8)}`;
    this._workflowTemplate = options.workflowTemplate || DEFAULT_WORKFLOW_TEMPLATE;
    this._fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : null;
    this._artifacts = new Map();
  }

  _endpoint(override) {
    return normalizeEndpoint(override !== undefined ? override : this.endpoint);
  }

  _headers(extra = {}) {
    const headers = { ...this._extraHeaders, ...extra };
    if (this._apiKey) {
      if (this._authHeader.toLowerCase() === 'authorization') {
        headers.Authorization = /^(Bearer|Basic)\s+/i.test(this._apiKey)
          ? this._apiKey
          : `Bearer ${this._apiKey}`;
      } else {
        headers[this._authHeader] = this._apiKey;
      }
    }
    return headers;
  }

  async _request(pathAndQuery, { method = 'GET', body, headers = {}, timeoutMs, expectBinary = false, endpoint } = {}) {
    const base = this._endpoint(endpoint);
    const url = `${base}${pathAndQuery}`;
    const effectiveTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : this._timeoutMs;
    const reqHeaders = this._headers(headers);
    let payload;
    if (body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    const fetchFn = this._fetchImpl || globalThis.fetch;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), effectiveTimeout);

    try {
      const res = await fetchFn(url, {
        method,
        headers: reqHeaders,
        body: payload,
        signal: ctrl.signal,
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        let detail = text;
        try {
          const parsed = text ? JSON.parse(text) : null;
          detail = (parsed && (parsed.error?.message || parsed.error || parsed.message)) || text;
        } catch { /* non-JSON error body */ }
        const err = new Error(`ComfyUI API error (HTTP ${res.status})${detail ? `: ${String(detail).slice(0, 300)}` : ''}`);
        err.code = 'COMFYUI_HTTP_ERROR';
        err.httpStatus = res.status;
        err.providerId = this.id;
        throw err;
      }

      if (expectBinary) {
        const data = Buffer.from(await res.arrayBuffer());
        return {
          url,
          contentType: res.headers.get('content-type') || 'application/octet-stream',
          data,
        };
      }

      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        const err = new Error('ComfyUI API returned non-JSON response');
        err.code = 'COMFYUI_INVALID_RESPONSE';
        err.httpStatus = res.status;
        err.providerId = this.id;
        throw err;
      }
      return { url, data };
    } catch (err) {
      if (err && err.code && err.providerId === this.id) throw err;
      if (err && err.name === 'AbortError') {
        const e = new Error(`ComfyUI request timed out after ${effectiveTimeout}ms`);
        e.code = 'COMFYUI_TIMEOUT';
        e.httpStatus = 0;
        e.providerId = this.id;
        throw e;
      }
      const e = new Error(`ComfyUI network error: ${err && err.message ? err.message : String(err)}`);
      e.code = 'COMFYUI_NETWORK_ERROR';
      e.httpStatus = 0;
      e.providerId = this.id;
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  async submitJob(req = {}) {
    const fps = req.fps !== undefined ? Number(req.fps) : 24;
    const derivedFrames = req.frames !== undefined
      ? Number(req.frames)
      : req.duration !== undefined
        ? Math.max(1, Math.round(Number(req.duration) * fps))
        : 49;

    const variables = {
      prompt: req.prompt ?? '',
      negative_prompt: req.negativePrompt ?? req.negative_prompt ?? '',
      seed: req.seed !== undefined ? Number(req.seed) : 0,
      width: req.width !== undefined ? Number(req.width) : 1280,
      height: req.height !== undefined ? Number(req.height) : 720,
      frames: derivedFrames,
      fps,
      ...(req.variables && typeof req.variables === 'object' ? req.variables : {}),
    };

    const template = req.workflow || req.workflowTemplate || this._workflowTemplate;
    const graph = renderWorkflowTemplate(template, variables);

    const { data } = await this._request('/prompt', {
      method: 'POST',
      body: {
        prompt: graph,
        client_id: req.clientId || this._clientId,
      },
      timeoutMs: req.timeoutMs,
      endpoint: req.endpoint,
    });

    if (data && data.node_errors && typeof data.node_errors === 'object' && Object.keys(data.node_errors).length > 0) {
      const err = new Error(`ComfyUI workflow validation failed: ${JSON.stringify(data.node_errors)}`);
      err.code = 'COMFYUI_NODE_ERROR';
      err.nodeErrors = data.node_errors;
      err.providerId = this.id;
      throw err;
    }
    if (data && data.error) {
      const msg = typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error));
      const err = new Error(`ComfyUI rejected prompt: ${msg}`);
      err.code = 'COMFYUI_API_ERROR';
      err.providerId = this.id;
      throw err;
    }
    if (!data || !data.prompt_id) {
      const err = new Error('ComfyUI /prompt response missing prompt_id');
      err.code = 'COMFYUI_INVALID_RESPONSE';
      err.providerId = this.id;
      throw err;
    }

    return {
      jobId: String(data.prompt_id),
      providerId: this.id,
      status: 'queued',
      number: data.number ?? null,
      graph,
    };
  }

  async pollJob(jobId, options = {}) {
    if (!jobId) throw new Error('pollJob requires a non-empty jobId');
    const base = this._endpoint(options.endpoint);
    const { data } = await this._request(`/history/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      timeoutMs: options.timeoutMs,
      endpoint: base,
    });

    const entry = data && typeof data === 'object' ? data[jobId] : null;
    if (!entry) {
      return {
        jobId,
        providerId: this.id,
        status: 'queued',
        artifactUrl: '',
        artifacts: [],
        error: '',
      };
    }

    const statusInfo = entry.status && typeof entry.status === 'object' ? entry.status : {};
    const statusStr = String(statusInfo.status_str || '').toLowerCase();
    if (statusStr === 'error') {
      return {
        jobId,
        providerId: this.id,
        status: 'failed',
        artifactUrl: '',
        artifacts: [],
        error: extractHistoryError(entry),
      };
    }

    const artifacts = extractArtifacts(base, entry.outputs);
    if (statusStr === 'success' || statusInfo.completed === true || artifacts.length > 0) {
      if (artifacts.length > 0) this._artifacts.set(jobId, artifacts);
      return {
        jobId,
        providerId: this.id,
        status: 'succeeded',
        artifactUrl: artifacts[0] ? artifacts[0].url : '',
        artifacts,
        error: '',
      };
    }

    return {
      jobId,
      providerId: this.id,
      status: 'running',
      artifactUrl: '',
      artifacts: [],
      error: '',
    };
  }

  async fetchArtifact(jobId, options = {}) {
    if (!jobId) throw new Error('fetchArtifact requires a non-empty jobId');
    const index = Number.isInteger(options.index) && options.index >= 0 ? options.index : 0;
    let artifact = options.artifact || (this._artifacts.get(jobId) && this._artifacts.get(jobId)[index]) || null;

    if (!artifact) {
      const polled = await this.pollJob(jobId, options);
      if (polled.status === 'failed') {
        const err = new Error(`ComfyUI job "${jobId}" failed: ${polled.error}`);
        err.code = 'COMFYUI_JOB_FAILED';
        err.providerId = this.id;
        throw err;
      }
      artifact = polled.artifacts[index] || null;
    }

    if (!artifact || !artifact.filename) {
      const err = new Error(`No output artifact available for ComfyUI job "${jobId}"`);
      err.code = 'COMFYUI_NO_ARTIFACT';
      err.providerId = this.id;
      throw err;
    }

    const params = new URLSearchParams({ filename: String(artifact.filename) });
    if (artifact.subfolder) params.set('subfolder', String(artifact.subfolder));
    if (artifact.type) params.set('type', String(artifact.type));

    const { url, contentType, data } = await this._request(`/view?${params.toString()}`, {
      method: 'GET',
      expectBinary: true,
      timeoutMs: options.timeoutMs,
      endpoint: options.endpoint,
    });

    return {
      jobId,
      providerId: this.id,
      filename: artifact.filename,
      subfolder: artifact.subfolder || '',
      type: artifact.type || 'output',
      url,
      contentType,
      data,
      size: data.length,
    };
  }

  async healthCheck(options = {}) {
    const start = Date.now();
    try {
      const { data } = await this._request('/system_stats', {
        method: 'GET',
        timeoutMs: options.timeoutMs || Math.min(this._timeoutMs, 5000),
        endpoint: options.endpoint,
      });
      return {
        ok: true,
        providerId: this.id,
        message: 'ComfyUI remote API reachable',
        latencyMs: Date.now() - start,
        details: data || {},
      };
    } catch (err) {
      return {
        ok: false,
        providerId: this.id,
        message: err && err.message ? err.message : String(err),
        code: (err && err.code) || 'COMFYUI_UNREACHABLE',
        httpStatus: (err && err.httpStatus) || 0,
        latencyMs: Date.now() - start,
      };
    }
  }
}

module.exports = {
  DEFAULT_WORKFLOW_TEMPLATE,
  renderWorkflowTemplate,
  ComfyUIProvider,
};
