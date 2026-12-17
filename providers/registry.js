'use strict';

// Pluggable VideoProvider registry with built-in TokenDance and ComfyUI adapters.

const { assertVideoProvider } = require('./base');
const { TokenDanceProvider } = require('./tokendance');
const { ComfyUIProvider } = require('./comfyui');

class ProviderRegistry {
  constructor() {
    this._providers = new Map();
  }

  register(provider) {
    assertVideoProvider(provider);
    this._providers.set(provider.id, provider);
    return provider;
  }

  unregister(id) {
    return this._providers.delete(id);
  }

  has(id) {
    return this._providers.has(id);
  }

  get(id) {
    const provider = this._providers.get(id);
    if (!provider) {
      throw new Error(`Unknown video provider: "${id}"`);
    }
    return provider;
  }

  list() {
    return [...this._providers.values()].map((p) => (
      typeof p.describe === 'function'
        ? p.describe()
        : { id: p.id, name: p.name, capabilities: { ...p.capabilities } }
    ));
  }

  listProviders() {
    return [...this._providers.values()];
  }

  findByMode(mode) {
    return [...this._providers.values()].filter(
      (p) => Array.isArray(p.capabilities?.modes) && p.capabilities.modes.includes(mode)
    );
  }
}

function createDefaultRegistry({ getSettings, tokendance, comfyui } = {}) {
  const registry = new ProviderRegistry();
  registry.register(new TokenDanceProvider({
    getSettings,
    ...(tokendance || {}),
  }));
  registry.register(new ComfyUIProvider({
    endpoint: (comfyui && comfyui.endpoint) || process.env.VIDEO_STUDIO_COMFYUI_ENDPOINT || 'http://127.0.0.1:8188',
    ...(comfyui || {}),
  }));
  return registry;
}

module.exports = {
  ProviderRegistry,
  createDefaultRegistry,
};
