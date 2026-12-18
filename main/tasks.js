'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { adapterFor } = require('./protocols');
const { findModel, DEFAULT_MODEL } = require('./models');
const { atomicJson, readLedger } = require('./ledger');
const { currentAttempt, makeAttempt, trackAttempt, receiptOf, identifier } = require('./receipt');

const POLL_MS = 4000;
const TICK_MS = 1500;
// Only unambiguous request rejections can be retried without reconciliation.
// A timeout, missing receipt or 5xx may hide an accepted, billable job.
const REJECTED = new Set([400, 401, 402, 403, 404, 405, 413, 415, 422, 429]);
const CHECK_ORDER = '请先在网关控制台核对原单和账单，避免重复计费。';
const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

function now() {
  return Date.now();
}

function clampInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sanitizeOne(m) {
  if (!m) return null;
  if (m.source === 'url' && m.url) return { source: 'url', url: String(m.url).trim() };
  if (m.source === 'local' && m.path) return { source: 'local', path: String(m.path), name: String(m.name || path.basename(m.path)) };
  return null;
}

function sanitizeMedia(media) {
  const clean = {};
  for (const key of ['firstFrame', 'lastFrame', 'refVideo', 'refAudio', 'editVideo']) {
    const m = sanitizeOne(media && media[key]);
    if (m) clean[key] = m;
  }
  const refs = (media && Array.isArray(media.refImages) ? media.refImages : [])
    .map(sanitizeOne)
    .filter(Boolean);
  if (refs.length) clean.refImages = refs;
  return clean;
}

function migrateTask(t) {
  // 只在字段确实缺失时补默认模型（老版本存量数据没有这个字段）。
  // 空串是「新建了片段但还没选模型」的合法状态，这里若用 !t.model 判断，
  // 重启一次就会把空壳草稿悄悄补成默认模型，表单自己长出来。
  if (t.model == null) t.model = DEFAULT_MODEL;
  if (t.media && t.media.refImage && !t.media.refImages) {
    t.media.refImages = [t.media.refImage];
    delete t.media.refImage;
  }
  if (t.audio === undefined) t.audio = false;
  return t;
}

function defaultResolution(model) {
  return model.resolutions.find((r) => /720|768/.test(r)) || model.resolutions[0];
}

// 任务管理器：草稿创建、提交、轮询、视频下载、持久化
class TaskManager extends EventEmitter {
  constructor({ storeFile, videoDir, getSettings }) {
    super();
    this.storeFile = storeFile;
    this.videoDir = videoDir;
    this.getSettings = getSettings;
    this.tasks = [];
    this._saveTimer = null;
    this._tickTimer = null;
    fs.mkdirSync(videoDir, { recursive: true });
    this._load();
  }

  _load() {
    this.tasks = readLedger(this.storeFile).map(migrateTask);
    // 恢复上次退出时仍在进行中的任务
    for (const t of this.tasks) {
      if (t.status === 'submitting') {
        if (t.remoteId && currentAttempt(t)?.order?.profileId) {
          t.status = 'queued';
        } else {
          t.status = 'reconcile';
          t.error = (t.remoteId ? '旧任务需核对原发送账号。' : '应用在提交过程中退出，未收到任务号。') + CHECK_ORDER;
        }
      }
      trackAttempt(t);
      if (t.status === 'succeeded' && !t.videoPath && t.videoUrl) {
        this._download(t, t.videoUrl); // 上次没下完的视频补下（URL 24h 内有效）
      }
    }
  }

  start() {
    this._tickTimer = setInterval(() => this._pollDue(), TICK_MS);
    this._tickTimer.unref?.();
  }

  stop() {
    if (this._tickTimer) clearInterval(this._tickTimer);
    this._tickTimer = null;
  }

  // 退出前把防抖中的落盘立即写掉，避免 Ctrl+C 丢失最后几百毫秒的编辑
  flush() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._persist();
  }

  _find(id) {
    return this.tasks.find((t) => t.id === id);
  }

  _public(t) {
    const out = {};
    for (const [k, v] of Object.entries(t)) if (!k.startsWith('_')) out[k] = v;
    return out;
  }

  list() {
    return this.tasks.map((t) => this._public(t));
  }

  receipt(id) {
    const task = this._find(id);
    return task ? receiptOf(task) : null;
  }

  _persist() {
    atomicJson(this.storeFile, { schema: 1, tasks: this.list() });
  }

  _changed() {
    for (const task of this.tasks) trackAttempt(task);
    this.emit('changed', this.list());
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try { this._persist(); } catch (err) { console.error('任务存档失败：', err.code); }
    }, 300);
  }

  create(config) {
    // 用 findModel 而不是 getModel：后者会静默兜底到 DEFAULT_MODEL，
    // 那样「没传模型」和「传了一个不存在的模型」都会被当成默认模型，未选模型的状态就消失了
    const model = findModel(config.model);
    const task = {
      id: crypto.randomUUID(),
      remoteId: '',
      // 空串 = 尚未选定模型。新建片段默认不带模型：表单要等用户选定后才组装出来，
      // 所以这里只落一张空壳草稿 —— mode/duration/resolution/ratio 等模型相关字段全部留空，
      // 由 update() 里选定模型时的收敛逻辑统一补全，规则只此一份。
      model: '',
      mode: '',
      prompt: String(config.prompt || ''),
      duration: 0,
      resolution: '',
      ratio: '',
      audio: false,
      media: sanitizeMedia(config.media),
      status: 'draft',
      error: '',
      videoPath: '',
      videoUrl: '',
      downloadError: '',
      createdAt: now(),
      updatedAt: now(),
      submittedAt: 0,
    };
    if (model) {
      // 创建时就带模型的场景（复制草稿）：按该模型的能力收敛各项配置
      task.model = model.id;
      task.mode = model.modes.includes(config.mode) ? config.mode : model.modes[0];
      task.duration = clampInt(config.duration, model.duration[0], model.duration[1], Math.min(6, model.duration[1]));
      task.resolution = model.resolutions.includes(config.resolution) ? config.resolution : defaultResolution(model);
      task.ratio = model.ratios.includes(config.ratio) ? config.ratio : (model.ratios.includes('adaptive') ? 'adaptive' : '16:9');
      task.audio = model.audio ? !!config.audio : false;
    }
    this.tasks.unshift(task);
    this._changed();
    return this._public(task);
  }

  update(id, patch) {
    const task = this._find(id);
    if (!task) throw new Error('片段不存在');
    if (task.status !== 'draft' && task.status !== 'failed') throw new Error('已提交的片段不能再修改，可复制为新片段');
    if (patch.model && patch.model !== task.model) {
      // 用 findModel 而不是 getModel：查不到就明确报错，绝不静默换成默认模型 ——
      // 用户明明选了 A、任务却按 B 生成并按 B 计费，这在界面上完全看不出来。
      // create / submit 早就是这个口径，这里与它们保持一致
      const model = findModel(patch.model);
      if (!model) throw new Error(`模型 ${patch.model} 不在当前模型目录中，请先同步模型目录后再选择`);
      task.model = model.id;
      // 切换模型后把各项配置收敛到新模型支持的范围
      if (!model.modes.includes(task.mode)) task.mode = model.modes[0];
      task.duration = clampInt(task.duration, model.duration[0], model.duration[1], model.duration[0]);
      if (!model.resolutions.includes(task.resolution)) task.resolution = defaultResolution(model);
      if (!model.ratios.includes(task.ratio)) task.ratio = model.ratios.includes('adaptive') ? 'adaptive' : model.ratios[0];
      if (!model.audio) task.audio = false;
      task.media = sanitizeMedia(task.media);
    }
    // 提示词与素材跟模型无关，任何时候都改得动
    if (patch.prompt !== undefined) task.prompt = String(patch.prompt);
    if (patch.media !== undefined) task.media = sanitizeMedia(patch.media);
    // 其余字段都得按模型能力校验。模型查不到时（还没选、或已下线）跳过这些校验，
    // 而不是拿默认模型的规则去套一个根本不属于它的任务
    const model = findModel(task.model);
    if (model) {
      if (patch.mode && model.modes.includes(patch.mode)) task.mode = patch.mode;
      if (patch.duration !== undefined) task.duration = clampInt(patch.duration, model.duration[0], model.duration[1], task.duration);
      if (patch.resolution && model.resolutions.includes(patch.resolution)) task.resolution = patch.resolution;
      if (patch.ratio && model.ratios.includes(patch.ratio)) task.ratio = patch.ratio;
      if (patch.audio !== undefined && model.audio) task.audio = !!patch.audio;
    }
    task.updatedAt = now();
    this._changed();
    return this._public(task);
  }

  duplicate(id) {
    const src = this._find(id);
    if (!src) throw new Error('片段不存在');
    return this.create({
      model: src.model,
      mode: src.mode,
      prompt: src.prompt,
      duration: src.duration,
      resolution: src.resolution,
      ratio: src.ratio,
      audio: src.audio,
      media: src.media,
    });
  }

  remove(id) {
    const idx = this.tasks.findIndex((t) => t.id === id);
    if (idx === -1) return;
    if (['submitting', 'queued', 'running', 'reconcile'].includes(this.tasks[idx].status)) {
      throw new Error('进行中或待核账的原单不能删除，请先等待完成或核对。');
    }
    const [task] = this.tasks.splice(idx, 1);
    // 任务已从列表里清掉，但 _download 还在进行中：标记 _aborted，
    // _download 写完时检查这个标志自己删自己 —— 避免下载完才出现的孤儿文件
    if (task._downloading) {
      task._aborted = true;
    } else if (task.videoPath) {
      try { fs.unlinkSync(task.videoPath); } catch { /* 文件可能已不存在 */ }
    }
    this._changed();
  }

  async submit(id) {
    const task = this._find(id);
    if (!task) throw new Error('片段不存在');
    if (task.status !== 'draft' && task.status !== 'failed') return this._public(task);
    // Freeze earlier attempts before edit/retry changes the top-level job.
    if (task.submittedAt && !currentAttempt(task)) task.attempts = [makeAttempt(task)];
    task.status = 'submitting';
    task.error = '';
    task.remoteId = ''; // A retry must never inherit the previous receipt.
    task.submittedAt = 0;
    task.noUrlPolls = 0;
    let dispatched = false;
    task.updatedAt = now();
    this._changed();
    try {
      // 未选模型的空壳草稿没有可提交的内容。放在 try 里走既有错误路径，
      // 这样批量提交遇到它只标记这一段失败，不会中断后面草稿的提交
      if (!task.model) throw new Error('请先为该片段选择模型');
      const model = findModel(task.model);
      if (!model) throw new Error(`模型 ${task.model} 已从目录下线，请复制为新片段后重新选择模型`);
      const adapter = adapterFor(model.protocol);
      const items = await this._buildItems(task);
      const settings = this.getSettings();
      if (!settings.apiKey) throw new Error('请先配置 API Key');
      // The write-ahead marker MUST be persisted before dispatch, not on a
      // debounce timer: a restart may otherwise turn a paid request into a draft.
      const previous = currentAttempt(task);
      task.submittedAt = Math.max(now(), previous ? previous.started + 1 : 0);
      const attempt = makeAttempt(task, model);
      attempt.order = { protocol: model.protocol, profileId: settings.profileId || null, basis: 'captured' };
      (task.attempts ||= []).push(attempt);
      this._persist();
      dispatched = true;
      task.remoteId = await adapter.submit(settings, task, items);
      task.status = 'queued';
      task._nextPoll = 0;
      task._pollErrors = 0;
      trackAttempt(task);
      this._persist(); // Preserve a known remote ID immediately, even on a fast exit.
    } catch (err) {
      if (!dispatched && task.submittedAt) {
        task.attempts.pop();
        task.submittedAt = 0;
      }
      if (dispatched && !REJECTED.has(err.httpStatus)) {
        task.status = 'reconcile';
        task.error = (task.remoteId ? '已收到任务号，但本地存档未完成。' : '未确认网关是否已接单。') + CHECK_ORDER;
      } else {
        task.status = 'failed';
        task.error = err.message;
      }
    }
    task.updatedAt = now();
    this._changed();
    return this._public(task);
  }

  orderContext(task) {
    const settings = this.getSettings();
    const attempt = currentAttempt(task);
    if (!attempt?.order?.profileId || attempt.order.profileId !== settings.profileId || !settings.apiKey) {
      throw Object.assign(new Error('原单的网关账号未确认或已变化。请先核对网关控制台。'), { httpStatus: 410 });
    }
    return { settings, adapter: adapterFor(attempt.order.protocol) };
  }

  async resumeQuery(id, input = {}) {
    if (!input || typeof input !== 'object') throw new Error('原单确认格式无效');
    const task = this._find(id);
    if (!task || task.status !== 'reconcile') throw new Error('没有处于待核账状态的原单');
    if (task._rechecking || task._polling) throw new Error('原单已在查询中');
    if (!currentAttempt(task) && task.submittedAt) task.attempts = [makeAttempt(task)];
    const attempt = currentAttempt(task);
    if (!attempt) throw new Error('没有可查询的提交记录');
    const oldOrder = attempt.order;
    const oldId = task.remoteId;
    // In legacy and changed-profile cases the operator explicitly confirms the
    // current account after checking their vendor dashboard. This is not vendor
    // billing verification and never permits replaying the paid submission.
    const remoteId = oldId || identifier(input.remoteId);
    if (!remoteId || (input.remoteId && input.remoteId !== remoteId)) throw new Error('请填写已核对的原单任务号，不能替换已知原单。');
    task._rechecking = true;
    try {
      const settings = this.getSettings();
      if (!oldId || !oldOrder?.profileId || oldOrder.profileId !== settings.profileId) {
        if (input.confirmed !== true || !settings.profileId || !settings.apiKey) {
          throw new Error('请在供应商后台核对原单任务号、原发送账号和发起时间后，明确确认。');
        }
        const protocol = oldOrder?.protocol || findModel(task.model)?.protocol;
        if (!protocol) throw new Error('旧单缺少原始协议，不能安全自动关联。');
        const candidate = { protocol, profileId: settings.profileId, basis: 'operator-confirmed' };
        // GET only: don't bind a missing or ambiguous order into the ledger.
        const remote = await adapterFor(protocol).query(settings, remoteId, task);
        if (!['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired'].includes(remote.status)) {
          throw new Error('供应商未返回可识别的原单结果，仍保留待核账。');
        }
        if (this.getSettings().profileId !== settings.profileId) throw new Error('原单查询期间账号已变化，请重新核对。');
        const linked = this.tasks.some((other) => other.attempts?.some((a) =>
          a !== attempt && String(a.remoteId) === String(remoteId) && a.order?.protocol === protocol &&
          a.order?.profileId === settings.profileId
        ));
        if (linked) throw new Error('这个原单已经关联到其他提交记录。');
        attempt.order = candidate;
        task.remoteId = remoteId;
        trackAttempt(task);
        try { this._persist(); } catch (err) {
          attempt.order = oldOrder;
          task.remoteId = oldId;
          trackAttempt(task);
          throw err;
        }
      } else {
        this.orderContext(task);
      }
    } finally {
      task._rechecking = false;
    }
    task.status = 'queued';
    task.error = '';
    task._pollErrors = 0;
    task._nextPoll = 0;
    task.noUrlPolls = 0;
    task.updatedAt = now();
    this._changed();
    return this._public(task);
  }

  async submitAll() {
    const drafts = this.tasks.filter((t) => t.status === 'draft');
    for (const t of drafts) {
      await this.submit(t.id); // 串行提交，避免瞬时打满网关
    }
    return this.list();
  }

  // 把任务组装成标准化 items：文本 + 素材（本地图片转 base64 data URI，视频/音频需 URL）
  async _buildItems(task) {
    const items = [];
    const prompt = (task.prompt || '').trim();
    if (task.mode === 'text' && !prompt) throw new Error('文生视频需要填写提示词');
    if (prompt) items.push({ type: 'text', text: prompt });

    const toItem = (m, role, kind) => {
      if (!m) return null;
      if (m.source === 'url' && m.url) return { kind, role, url: m.url };
      if (m.source === 'local' && m.path) {
        if (kind !== 'image') throw new Error('参考视频 / 参考音频请使用可公开访问的 URL');
        const mime = IMAGE_MIME[path.extname(m.path).toLowerCase()] || 'image/png';
        const b64 = fs.readFileSync(m.path).toString('base64');
        return { kind, role, url: `data:${mime};base64,${b64}` };
      }
      return null;
    };
    const push = (m, role, kind) => {
      const item = toItem(m, role, kind);
      if (item) items.push(item);
    };

    if (task.mode === 'image') {
      push(task.media.firstFrame, 'first_frame', 'image');
      push(task.media.lastFrame, 'last_frame', 'image');
      if (!items.some((i) => i.role)) throw new Error('图生视频需要至少一张首帧图片');
    } else if (task.mode === 'reference') {
      for (const m of task.media.refImages || []) push(m, 'reference_image', 'image');
      push(task.media.refVideo, 'reference_video', 'video');
      push(task.media.refAudio, 'reference_audio', 'audio');
      const hasVisual = items.some((i) => i.role === 'reference_image' || i.role === 'reference_video');
      if (!hasVisual) throw new Error('参考生视频至少需要参考图片或参考视频');
    } else if (task.mode === 'edit') {
      push(task.media.editVideo, 'edit_video', 'video');
      for (const m of task.media.refImages || []) push(m, 'reference_image', 'image');
      if (!items.some((i) => i.role === 'edit_video')) throw new Error('视频编辑需要一段源视频（URL）');
      if (!prompt) throw new Error('视频编辑需要填写编辑指令');
    }
    if (!items.length) throw new Error('请至少填写提示词或添加素材');
    return items;
  }

  _pollDue() {
    const t = now();
    for (const task of this.tasks) {
      if (
        (task.status === 'queued' || task.status === 'running') &&
        task.remoteId &&
        !task._polling &&
        (task._nextPoll || 0) <= t
      ) {
        this._poll(task);
      }
    }
  }

  async _poll(task) {
    task._polling = true;
    try {
      const { settings, adapter } = this.orderContext(task);
      const remote = await adapter.query(settings, task.remoteId, task);
      task._pollErrors = 0;
      task._nextPoll = now() + POLL_MS;
      this._applyRemote(task, remote);
    } catch (err) {
      task._pollErrors = (task._pollErrors || 0) + 1;
      task._nextPoll = now() + POLL_MS * 2; // 网络异常时退避
      let terminal = null;
      if (err.httpStatus === 404) {
        terminal = '远端任务不存在或已过期';
      } else if (err.httpStatus === 410) {
        terminal = err.message;
      } else if (err.httpStatus === 401 || err.httpStatus === 403) {
        terminal = `网关鉴权失败，请在设置中检查 API Key：${err.message}`;
      } else if (task._pollErrors >= 10) {
        terminal = `网关持续不可达（已重试 ${task._pollErrors} 次）：${err.message}`;
      }
      if (terminal) {
        task.status = 'reconcile';
        task.error = terminal + '。查询中断不代表生成失败。' + CHECK_ORDER;
        task.updatedAt = now();
        this._changed();
      }
    } finally {
      task._polling = false;
    }
  }

  _applyRemote(task, remote) {
    const status = remote.status;
    let dirty = false;
    if (!['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired'].includes(status)) {
      task.status = 'reconcile';
      task.error = '网关返回了无法判断的任务状态。' + CHECK_ORDER;
      task.updatedAt = now();
      this._changed();
      return;
    }
    if ((status === 'queued' || status === 'running') && task.status !== status) {
      task.status = status;
      dirty = true;
    } else if (status === 'succeeded') {
      // 网关可能先返回 succeeded、稍后才给出视频地址：没有地址时继续轮询几次
      // 计数用 noUrlPolls（无下划线）让它自然进入 tasks.json，重启不丢
      if (!remote.videoUrl && !task.videoUrl) {
        task.noUrlPolls = (task.noUrlPolls || 0) + 1;
        if (task.noUrlPolls <= 6) {
          task._nextPoll = now() + POLL_MS;
          this._changed();
          return;
        }
        task.status = 'reconcile';
        task.error = '网关已标记完成但未返回视频地址。' + CHECK_ORDER;
        task.updatedAt = now();
        this._changed();
        return;
      }
      if (remote.videoUrl && remote.videoUrl !== task.videoUrl) {
        task.videoUrl = remote.videoUrl;
        task.noUrlPolls = 0;
        dirty = true;
      }
      if (task.status !== 'succeeded') {
        task.status = 'succeeded';
        task.updatedAt = now();
        dirty = true;
      }
      if (task.videoUrl && !task.videoPath) this._download(task, task.videoUrl);
    } else if (status === 'failed' || status === 'cancelled' || status === 'expired') {
      if (task.status !== status) {
        task.status = status;
        task.error = remote.error || `任务${status}`;
        task.updatedAt = now();
        dirty = true;
      }
    }
    if (dirty) this._changed();
  }

  async _download(task, url) {
    if (task._downloading) return false;
    task._downloading = true;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5 * 60 * 1000); // 大文件最多下 5 分钟
    // 先写到 .part 临时文件：意外中断 / 取消 / 任务被删时不会留半截在主文件名上
    // rename 是原子的，全部就位才换名
    let partFile = null;
    let finalFile = null;
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`视频下载失败（HTTP ${res.status}）`);
      const ct = String(res.headers.get('content-type') || '').toLowerCase();
      const ext = ct.includes('quicktime') ? '.mov' : ct.includes('webm') ? '.webm' : '.mp4';
      finalFile = path.join(this.videoDir, `${task.id}${ext}`);
      partFile = `${finalFile}.part`;
      // 流式落盘：避免 100MB+ 视频一次性把堆占满
      // 注意 res.body 是 WHATWG ReadableStream（fetch 的标准接口），
      // 没有 Node Readable 的 .on() / .pipe()——必须用 Readable.fromWeb 转一道
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(partFile);
        const onError = (err) => { out.destroy(); reject(err); };
        out.on('error', onError);
        out.on('finish', resolve);
        const src = Readable.fromWeb(res.body);
        src.on('error', onError);
        src.pipe(out);
      });
      clearTimeout(timer);
      // 如果任务在下载过程中被删，自己删 .part —— 写完没机会被 remove() 接住
      if (task._aborted) {
        try { fs.unlinkSync(partFile); } catch { /* 已不存在 */ }
        return false;
      }
      fs.renameSync(partFile, finalFile);
      partFile = null;
      if (task.videoPath && task.videoPath !== finalFile) {
        try { fs.unlinkSync(task.videoPath); } catch { /* 旧文件可能已不存在 */ }
      }
      task.videoPath = finalFile;
      task.downloadError = '';
      return true;
    } catch (err) {
      if (partFile) { try { fs.unlinkSync(partFile); } catch { /* 已不存在 */ } }
      task.downloadError = err && err.name === 'AbortError' ? '视频下载超时（5 分钟），请点击重新下载' : err.message;
      return false;
    } finally {
      clearTimeout(timer);
      task._downloading = false;
      task.updatedAt = now();
      this._changed();
    }
  }

  async redownload(id) {
    const task = this._find(id);
    if (!task || !task.videoUrl) throw new Error('没有可下载的视频地址');
    if (task._downloading) throw new Error('正在下载中，请稍候');
    await this._download(task, task.videoUrl);
    return this._public(task);
  }
}

module.exports = { TaskManager };
