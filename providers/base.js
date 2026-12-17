'use strict';

// Vendor-neutral VideoProvider interface and runtime contract validator.
// All providers execute strictly via remote HTTP APIs (zero local GPU inference).

const JOB_STATUSES = Object.freeze([
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'expired',
  'unknown',
]);

class VideoProvider {
  constructor({ id, name, capabilities = {} } = {}) {
    if (typeof id !== 'string' || !id.trim()) {
      throw new TypeError('VideoProvider requires a non-empty string id');
    }
    if (typeof name !== 'string' || !name.trim()) {
      throw new TypeError('VideoProvider requires a non-empty string name');
    }
    this.id = id.trim();
    this.name = name.trim();
    this.capabilities = Object.freeze({
      modes: ['text'],
      audio: false,
      asyncPolling: true,
      remoteOnly: true,
      ...capabilities,
    });
  }

  describe() {
    return {
      id: this.id,
      name: this.name,
      capabilities: { ...this.capabilities },
    };
  }

  async submitJob(_req) {
    throw new Error(`Provider "${this.id}" does not implement submitJob(req)`);
  }

  async pollJob(_jobId) {
    throw new Error(`Provider "${this.id}" does not implement pollJob(jobId)`);
  }

  async fetchArtifact(_jobId) {
    throw new Error(`Provider "${this.id}" does not implement fetchArtifact(jobId)`);
  }

  async healthCheck() {
    throw new Error(`Provider "${this.id}" does not implement healthCheck()`);
  }
}

function assertVideoProvider(provider) {
  if (!provider || typeof provider !== 'object') {
    throw new TypeError('VideoProvider must be an object');
  }
  if (typeof provider.id !== 'string' || !provider.id.trim()) {
    throw new TypeError('VideoProvider is missing a valid string "id"');
  }
  if (typeof provider.name !== 'string' || !provider.name.trim()) {
    throw new TypeError(`VideoProvider "${provider.id}" is missing a valid string "name"`);
  }
  if (!provider.capabilities || typeof provider.capabilities !== 'object') {
    throw new TypeError(`VideoProvider "${provider.id}" is missing a "capabilities" object`);
  }
  for (const method of ['submitJob', 'pollJob', 'fetchArtifact', 'healthCheck']) {
    if (typeof provider[method] !== 'function') {
      throw new TypeError(`VideoProvider "${provider.id}" must implement ${method}()`);
    }
  }
  return provider;
}

module.exports = {
  JOB_STATUSES,
  VideoProvider,
  assertVideoProvider,
};
