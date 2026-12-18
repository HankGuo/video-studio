'use strict';

// 单元测试公用工具：临时目录、fetch 打桩、流式响应、协议层内部函数加载器。
// 只在测试里用，不改动任何生产文件。

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const { TaskManager } = require('../main/tasks');

function tmpDir(prefix = 'vs-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录，删不掉就算了 */ }
}

// 起一个隔离的 TaskManager：storeFile / videoDir 都落在临时目录里
function makeManager(options = {}) {
  const dir = tmpDir(options.prefix);
  const storeFile = path.join(dir, 'tasks.json');
  const videoDir = path.join(dir, 'videos');
  const settings = { endpoint: 'https://gw.test', apiKey: 'sk-test', profileId: 'synthetic-profile', ...(options.settings || {}) };
  const tm = new TaskManager({ storeFile, videoDir, getSettings: () => ({ ...settings }) });
  const cleanup = () => {
    // 防抖落盘定时器留着会把进程吊住，先摘掉再删目录
    if (tm._saveTimer) { clearTimeout(tm._saveTimer); tm._saveTimer = null; }
    rmDir(dir);
  };
  return { tm, dir, storeFile, videoDir, settings, cleanup };
}

// 替换全局 fetch：router(call) 返回一个 Response 形状的对象
function installFetch(router) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), init, method: String((init && init.method) || 'GET') };
    calls.push(call);
    const res = await router(call);
    if (!res) throw new Error(`fetch 桩没有匹配到 ${call.method} ${call.url}`);
    return res;
  };
  return {
    calls,
    restore() { globalThis.fetch = original; },
  };
}

// 兜底：任何没被 installFetch 拦下的请求都直接失败，测试绝不碰真实网络
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  throw new Error(`测试里不允许真实网络请求: ${url}`);
};

// requestJson 用的响应形状：ok / status / headers.get / text
function jsonResponse(data, { status = 200, headers = {} } = {}) {
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (map.has(String(k).toLowerCase()) ? map.get(String(k).toLowerCase()) : null) },
    text: async () => text,
  };
}

// _download 用的响应形状：body 必须是 WHATWG ReadableStream（Readable.fromWeb 的硬要求）
function videoResponse(bytes, contentType = 'video/mp4') {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes));
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(buf));
      controller.close();
    },
  });
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? contentType : null) },
    body,
    text: async () => '',
  };
}

// 可手动推流的响应：用来卡住「下载进行中」这个时间窗
function controllableStream(contentType = 'video/mp4') {
  let controller = null;
  const body = new ReadableStream({
    start(c) { controller = c; },
  });
  return {
    body,
    response: {
      ok: true,
      status: 200,
      headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? contentType : null) },
      body,
      text: async () => '',
    },
    push(chunk) { controller.enqueue(new Uint8Array(Buffer.from(String(chunk)))); },
    close() { controller.close(); },
  };
}

// 轮询等待条件成立（最多 timeout 毫秒），不用固定 sleep
async function waitFor(fn, { timeout = 3000, interval = 5 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor 超时');
    await new Promise((r) => setTimeout(r, interval));
  }
}

// 拿到 protocols.js 里没有导出的内部函数（joinUrl / promptOf / ...）。
// 做法：在内存里跑同一份源码，末尾追加一行导出；磁盘上的生产文件保持字节不变。
function loadProtocolInternals() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'protocols.js'), 'utf8');
  const oauth = require('../main/oauth');
  const moduleObj = { exports: {} };
  const ctx = vm.createContext({
    module: moduleObj,
    exports: moduleObj.exports,
    require: (id) => (id === './oauth' ? oauth : require(id)),
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    URL,
    URLSearchParams,
    process,
  });
  vm.runInContext(
    `${src}\n;globalThis.__vsInternals = { joinUrl, promptOf, byRole, firstUrl, normalizeDashscope, klingResult };`,
    ctx,
    { filename: 'main/protocols.js' }
  );
  return ctx.__vsInternals;
}

module.exports = {
  tmpDir,
  rmDir,
  makeManager,
  installFetch,
  jsonResponse,
  videoResponse,
  controllableStream,
  waitFor,
  loadProtocolInternals,
  TaskManager,
};
