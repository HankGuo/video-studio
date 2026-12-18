'use strict';

// main/tasks.js 单元测试：草稿收敛、提交、素材组装、远端状态、持久化迁移、下载
// 覆盖编号：#1 create，#2 update，#3 duplicate/remove，#4 submit，#5 _buildItems，
//           #6 _applyRemote，#7 _load 迁移与持久化，#8 下载中删除不留孤儿文件

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  makeManager,
  installFetch,
  jsonResponse,
  videoResponse,
  controllableStream,
  waitFor,
  tmpDir,
  rmDir,
  TaskManager,
} = require('./helpers');
const { DEFAULT_MODEL, findModel } = require('../main/models');

function bindFixtureOrder(task) {
  task.submittedAt = 1;
  task.attempts = [{ started: 1, status: 'queued', remoteId: task.remoteId,
    order: { profileId: 'synthetic-profile', protocol: findModel(task.model).protocol } }];
}

// ---------------------------------------------------------------- #1 create

test('[#1] create() 没传模型时保持空壳草稿，不静默回落默认模型', (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const task = tm.create({ prompt: '一只猫在窗台晒太阳' });
  assert.equal(task.model, '');
  assert.notEqual(task.model, DEFAULT_MODEL);
  assert.equal(task.mode, '');
  assert.equal(task.duration, 0);
  assert.equal(task.resolution, '');
  assert.equal(task.ratio, '');
  assert.equal(task.audio, false);
  assert.equal(task.status, 'draft');
  assert.equal(task.error, '');
  assert.equal(task.remoteId, '');
  assert.match(task.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  // 列表里也必须还是空壳
  assert.equal(tm.list()[0].model, '');
  assert.equal(tm.list()[0].duration, 0);
});

test('[#1] create() 带模型时把模式 / 时长 / 分辨率 / 宽高比 / 音频收敛到模型能力', (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  // minimax-h3: duration [1,15], resolutions ['768P','2K'], 没有 adaptive, 不支持音频
  const a = tm.create({
    model: 'minimax-h3',
    prompt: 'p',
    mode: 'text',
    duration: 99,
    resolution: '4K',
    ratio: 'adaptive',
    audio: true,
  });
  assert.equal(a.model, 'minimax-h3');
  assert.equal(a.mode, 'text');
  assert.equal(a.duration, 15);        // 收敛到上限
  assert.equal(a.resolution, '768P');  // 不支持 → 默认分辨率
  assert.equal(a.ratio, '16:9');       // 不支持 adaptive → 16:9
  assert.equal(a.audio, false);        // 模型没有音频能力 → 强制关掉

  // wan3.0-video: duration [2,30], resolutions 含 720P, 支持 adaptive, 支持音频
  const b = tm.create({
    model: 'wan3.0-video',
    prompt: 'p',
    mode: '不存在的模式',
    duration: 1,
    resolution: '999P',
    ratio: 'adaptive',
    audio: true,
  });
  assert.equal(b.mode, 'text');       // 不支持的模式 → modes[0]
  assert.equal(b.duration, 2);        // 收敛到下限
  assert.equal(b.resolution, '720P');
  assert.equal(b.ratio, 'adaptive');
  assert.equal(b.audio, true);

  // 没给时长时用兜底值 min(6, 上限)
  const c = tm.create({ model: 'wan3.0-video', prompt: 'p' });
  assert.equal(c.duration, 6);
});

test('[#1] create() 只保留白名单素材字段', (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const task = tm.create({
    model: 'minimax-h3',
    prompt: 'p',
    media: {
      firstFrame: { source: 'url', url: 'https://cdn.test/1.png' },
      unknownKey: { source: 'url', url: 'https://cdn.test/2.png' },
      lastFrame: { source: 'local' }, // 没有 path，视为无效
    },
  });
  assert.deepEqual(Object.keys(task.media), ['firstFrame']);
  assert.equal(task.media.firstFrame.url, 'https://cdn.test/1.png');
});

// ---------------------------------------------------------------- #2 update

test('[#2] update() 切换模型时把模型相关字段重新收敛', (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ prompt: 'p' });
  assert.equal(draft.model, '');

  const picked = tm.update(draft.id, { model: 'wan3.0-video' });
  assert.equal(picked.model, 'wan3.0-video');
  assert.equal(picked.mode, 'text');
  assert.equal(picked.duration, 2);
  assert.equal(picked.resolution, '720P');
  assert.equal(picked.ratio, 'adaptive');

  // 换到时长下限更高、分辨率大小写不同、不支持 adaptive 的模型
  const swapped = tm.update(draft.id, { model: 'kling-3.0' });
  assert.equal(swapped.model, 'kling-3.0');
  assert.equal(swapped.duration, 3);        // 2 → 收敛到 kling 下限 3
  assert.equal(swapped.resolution, '720p');  // '720P' 不在列表 → 默认分辨率
  assert.equal(swapped.ratio, '16:9');       // adaptive 不支持 → ratios[0]
  assert.equal(swapped.audio, false);
});

test('[#2] update() 遇到目录外的模型直接报错并点名，绝不静默换成默认模型', (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ prompt: 'p' });
  assert.throws(
    () => tm.update(draft.id, { model: 'no-such-model-xyz' }),
    (err) => {
      assert.match(err.message, /no-such-model-xyz/);
      assert.match(err.message, /不在当前模型目录中/);
      return true;
    }
  );
  // 被拒绝的模型变更不能写坏任务
  assert.equal(tm._find(draft.id).model, '');
});

test('[#2] update() 拒绝修改非草稿 / 非失败状态的片段', (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  assert.throws(() => tm.update('nope', { prompt: 'x' }), /片段不存在/);

  const draft = tm.create({ prompt: '原始提示词' });
  const task = tm._find(draft.id);
  task.status = 'queued';
  assert.throws(() => tm.update(draft.id, { prompt: '新提示词' }), /已提交的片段不能再修改/);
  assert.equal(tm._find(draft.id).prompt, '原始提示词');

  // failed 状态允许继续改
  task.status = 'failed';
  const fixed = tm.update(draft.id, { prompt: '新提示词' });
  assert.equal(fixed.prompt, '新提示词');
});

// -------------------------------------------------------- #3 duplicate/remove

test('[#3] duplicate() 把模型 / 提示词 / 素材复制成一张新草稿', (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const src = tm.create({
    model: 'minimax-h3',
    prompt: '原始提示词',
    mode: 'text',
    media: { firstFrame: { source: 'url', url: 'https://cdn.test/1.png' } },
  });
  const dup = tm.duplicate(src.id);
  assert.notEqual(dup.id, src.id);
  assert.equal(dup.model, 'minimax-h3');
  assert.equal(dup.prompt, '原始提示词');
  assert.equal(dup.mode, 'text');
  assert.equal(dup.media.firstFrame.url, 'https://cdn.test/1.png');
  assert.equal(dup.status, 'draft');
  assert.equal(dup.remoteId, '');
  assert.equal(dup.videoPath, '');
  assert.equal(tm.list().length, 2);

  assert.throws(() => tm.duplicate('nope'), /片段不存在/);
});

test('[#3] remove() 删除不存在的 id 是空操作', (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  tm.create({ model: 'minimax-h3', prompt: 'p' });
  const before = tm.list().length;
  tm.remove('no-such-id');
  assert.equal(tm.list().length, before);
});

test('[#3] remove() 会删掉已经下载到本地的视频文件', (t) => {
  const { tm, videoDir, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'minimax-h3', prompt: 'p' });
  const file = path.join(videoDir, 'fake.mp4');
  fs.writeFileSync(file, 'fake-video');
  tm._find(draft.id).videoPath = file;

  tm.remove(draft.id);
  assert.equal(fs.existsSync(file), false);
  assert.equal(tm.list().length, 0);
});

// ---------------------------------------------------------------- #4 submit

test('[#4] submit() 没选模型时把片段标成失败，而不是往外抛异常', async (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ prompt: 'p' });
  const res = await tm.submit(draft.id);
  assert.equal(res.status, 'failed');
  assert.match(res.error, /请先为该片段选择模型/);
});

test('[#4] submit() 片段不存在时抛「片段不存在」', async (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  await assert.rejects(() => tm.submit('no-such-id'), /片段不存在/);
});

test('[#4] submit() 走通网关提交并记下远端任务 id', async (t) => {
  const stub = installFetch((call) => {
    assert.equal(call.method, 'POST');
    assert.equal(call.url, 'https://gw.test/gateway/minimax/v2/video_generation');
    return jsonResponse({ task_id: 'remote-xyz' });
  });
  t.after(stub.restore);
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'minimax-h3', prompt: 'p', mode: 'text' });
  const res = await tm.submit(draft.id);
  assert.equal(res.status, 'queued');
  assert.equal(res.remoteId, 'remote-xyz');
  assert.ok(res.submittedAt > 0);
  assert.equal(res.error, '');

  const body = JSON.parse(stub.calls[0].init.body);
  assert.equal(body.model, 'minimax-h3');
  assert.equal(body.resolution, '768P');
  assert.equal(body.duration, 6);
  assert.equal(body.ratio, '16:9');
  assert.deepEqual(body.content, [{ type: 'text', text: 'p' }]);
});

test('[#4] submit() 已提交的片段再次提交是空操作，不会再打网关', async (t) => {
  const stub = installFetch(() => jsonResponse({ task_id: 'remote-1' }));
  t.after(stub.restore);
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'minimax-h3', prompt: 'p', mode: 'text' });
  const first = await tm.submit(draft.id);
  assert.equal(first.status, 'queued');
  const callsBefore = stub.calls.length;

  const again = await tm.submit(draft.id);
  assert.equal(again.status, 'queued');
  assert.equal(again.remoteId, 'remote-1');
  assert.equal(stub.calls.length, callsBefore);
});

test('[#4] submit() 网关报错时把片段标成 failed 并带上网关消息', async (t) => {
  const stub = installFetch(() => jsonResponse({ error: { message: '账户余额不足' } }, { status: 402 }));
  t.after(stub.restore);
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'minimax-h3', prompt: 'p', mode: 'text' });
  const res = await tm.submit(draft.id);
  assert.equal(res.status, 'failed');
  assert.match(res.error, /账户余额不足/);
});

test('[#4] submit() 模型已从目录下线时给出可读错误', async (t) => {
  const stub = installFetch(() => jsonResponse({ task_id: 'remote-1' }));
  t.after(stub.restore);
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'minimax-h3', prompt: 'p', mode: 'text' });
  tm._find(draft.id).model = 'model-gone-from-catalog';
  const res = await tm.submit(draft.id);
  assert.equal(res.status, 'failed');
  assert.match(res.error, /已从目录下线/);
});

// ------------------------------------------------------------ #5 _buildItems

test('[#5] _buildItems() 文生视频必须有提示词', async (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'minimax-h3', prompt: '   ', mode: 'text' });
  await assert.rejects(() => tm._buildItems(tm._find(draft.id)), /文生视频需要填写提示词/);
});

test('[#5] _buildItems() 图生视频至少要一张首帧图片', async (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'minimax-h3', prompt: 'p', mode: 'image' });
  await assert.rejects(() => tm._buildItems(tm._find(draft.id)), /图生视频需要至少一张首帧图片/);
});

test('[#5] _buildItems() 参考生视频至少要参考图或参考视频', async (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'wan3.0-video', prompt: 'p', mode: 'reference' });
  await assert.rejects(() => tm._buildItems(tm._find(draft.id)), /参考生视频至少需要参考图片或参考视频/);
});

test('[#5] _buildItems() 视频编辑需要源视频 URL 和编辑指令', async (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const noVideo = tm.create({ model: 'wan3.0-video', prompt: '把猫换成狗', mode: 'edit' });
  await assert.rejects(() => tm._buildItems(tm._find(noVideo.id)), /视频编辑需要一段源视频/);

  const noPrompt = tm.create({
    model: 'wan3.0-video',
    prompt: '',
    mode: 'edit',
    media: { editVideo: { source: 'url', url: 'https://cdn.test/v.mp4' } },
  });
  await assert.rejects(() => tm._buildItems(tm._find(noPrompt.id)), /视频编辑需要填写编辑指令/);
});

test('[#5] _buildItems() 本地参考视频 / 音频被拒绝，公网 URL 才能过', async (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const localVideo = tm.create({
    model: 'wan3.0-video',
    prompt: 'p',
    mode: 'reference',
    media: { refVideo: { source: 'local', path: '/tmp/ref.mp4', name: 'ref.mp4' } },
  });
  await assert.rejects(() => tm._buildItems(tm._find(localVideo.id)), /请使用可公开访问的 URL/);

  const localAudio = tm.create({
    model: 'wan3.0-video',
    prompt: 'p',
    mode: 'reference',
    media: {
      refVideo: { source: 'url', url: 'https://cdn.test/v.mp4' },
      refAudio: { source: 'local', path: '/tmp/a.mp3', name: 'a.mp3' },
    },
  });
  await assert.rejects(() => tm._buildItems(tm._find(localAudio.id)), /请使用可公开访问的 URL/);

  const publicVideo = tm.create({
    model: 'wan3.0-video',
    prompt: 'p',
    mode: 'reference',
    media: { refVideo: { source: 'url', url: 'https://cdn.test/v.mp4' } },
  });
  const items = await tm._buildItems(tm._find(publicVideo.id));
  assert.deepEqual(items, [
    { type: 'text', text: 'p' },
    { kind: 'video', role: 'reference_video', url: 'https://cdn.test/v.mp4' },
  ]);
});

test('[#5] _buildItems() 本地图片转成 base64 data URI，mime 按扩展名映射', async (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);
  const dir = tmpDir('vs-img-');
  t.after(() => rmDir(dir));

  const cases = [
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.webp', 'image/webp'],
    ['.gif', 'image/gif'],
    ['.PNG', 'image/png'],   // 大写扩展名要归一化
    ['.tiff', 'image/png'],  // 不认识的扩展名兜底成 image/png
  ];
  for (const [ext, mime] of cases) {
    const file = path.join(dir, `frame${ext}`);
    const bytes = `BYTES-${ext}`;
    fs.writeFileSync(file, bytes);
    const draft = tm.create({
      model: 'minimax-h3',
      prompt: 'p',
      mode: 'image',
      media: { firstFrame: { source: 'local', path: file, name: path.basename(file) } },
    });
    const items = await tm._buildItems(tm._find(draft.id));
    const img = items.find((i) => i.role === 'first_frame');
    assert.ok(img, `${ext} 没生成图片项`);
    assert.equal(img.kind, 'image');
    assert.ok(img.url.startsWith(`data:${mime};base64,`), `${ext} 的 mime 不对: ${img.url.slice(0, 40)}`);
    assert.equal(Buffer.from(img.url.split(',')[1], 'base64').toString(), bytes);
  }
});

// ---------------------------------------------------------- #6 _applyRemote

test('[#6] _applyRemote() 把 queued / running 映射到任务状态', (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'minimax-h3', prompt: 'p' });
  const task = tm._find(draft.id);
  task.status = 'queued';

  tm._applyRemote(task, { status: 'running' });
  assert.equal(task.status, 'running');
  tm._applyRemote(task, { status: 'queued' });
  assert.equal(task.status, 'queued');
});

test('[#6] _applyRemote() 网关说完成却没给地址时有限次重试，超限转为待核账', (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'minimax-h3', prompt: 'p' });
  const task = tm._find(draft.id);
  task.status = 'queued';

  for (let i = 0; i < 6; i++) {
    tm._applyRemote(task, { status: 'succeeded' });
    assert.equal(task.status, 'queued', `第 ${i + 1} 次不该判失败`);
  }
  assert.equal(task.noUrlPolls, 6);

  tm._applyRemote(task, { status: 'succeeded' });
  assert.equal(task.status, 'reconcile');
  assert.match(task.error, /未返回视频地址/);
});

test('[#6] _applyRemote() 拿到视频地址时置为 succeeded 并触发下载', async (t) => {
  const stub = installFetch(() => videoResponse(Buffer.from('VIDEO-BYTES')));
  t.after(stub.restore);
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'minimax-h3', prompt: 'p' });
  const task = tm._find(draft.id);
  task.status = 'queued';

  tm._applyRemote(task, { status: 'succeeded', videoUrl: 'https://cdn.test/v.mp4' });
  assert.equal(task.videoUrl, 'https://cdn.test/v.mp4');
  assert.equal(task.status, 'succeeded');
  assert.equal(task.noUrlPolls, 0);

  await waitFor(() => task.videoPath);
  assert.equal(fs.readFileSync(task.videoPath, 'utf8'), 'VIDEO-BYTES');
});

test('[#6] _applyRemote() failed / cancelled / expired 都落到任务状态和错误上', (t) => {
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  for (const remote of ['failed', 'cancelled', 'expired']) {
    const draft = tm.create({ model: 'minimax-h3', prompt: 'p' });
    const task = tm._find(draft.id);
    task.status = 'queued';

    tm._applyRemote(task, { status: remote, error: '网关给的错误' });
    assert.equal(task.status, remote);
    assert.equal(task.error, '网关给的错误');
  }

  // 网关没给错误时用兜底文案
  const draft = tm.create({ model: 'minimax-h3', prompt: 'p' });
  const task = tm._find(draft.id);
  task.status = 'queued';
  tm._applyRemote(task, { status: 'expired' });
  assert.equal(task.status, 'expired');
  assert.equal(task.error, '任务expired');

  // 状态没变化时不会覆盖已经写好的错误文案
  tm._applyRemote(task, { status: 'expired', error: '后来的错误' });
  assert.equal(task.error, '任务expired');
});

test('[#6] _poll() 通过网关查询推进任务状态，网络异常按次数退避', async (t) => {
  const stub = installFetch((call) => {
    assert.equal(call.method, 'GET');
    assert.equal(call.url, 'https://gw.test/gateway/minimax/v2/query/video_generation/remote-1');
    return jsonResponse({ task: { status: 'running', content: {} } });
  });
  t.after(stub.restore);
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'minimax-h3', prompt: 'p' });
  const task = tm._find(draft.id);
  task.status = 'queued';
  task.remoteId = 'remote-1';
  bindFixtureOrder(task);

  await tm._poll(task);
  assert.equal(task.status, 'running');
  assert.equal(task._pollErrors, 0);
  assert.ok(task._nextPoll > Date.now());
});

test('[#6] _poll() 网关返回 404 / 401 时暂停查询并等待核账', async (t) => {
  const stub = installFetch((call) =>
    call.url.includes('404-case')
      ? jsonResponse({ error: { message: 'not found' } }, { status: 404 })
      : jsonResponse({ error: { message: 'bad key' } }, { status: 401 })
  );
  t.after(stub.restore);
  const { tm, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'minimax-h3', prompt: 'p' });
  const task = tm._find(draft.id);
  task.status = 'queued';
  task.remoteId = '404-case';
  bindFixtureOrder(task);

  await tm._poll(task);
  assert.equal(task.status, 'reconcile');
  assert.match(task.error, /远端任务不存在或已过期/);

  const task2 = tm._find(draft.id);
  task2.status = 'queued';
  task2.remoteId = '401-case';
  await tm._poll(task2);
  assert.equal(task2.status, 'reconcile');
  assert.match(task2.error, /网关鉴权失败/);
});

// ------------------------------------------------- #7 迁移 / 持久化 / 重启

test('[#7] 落盘文件缺 model 字段的旧任务补默认模型，model 为空串的原样保留', (t) => {
  const dir = tmpDir('vs-store-');
  t.after(() => rmDir(dir));
  const storeFile = path.join(dir, 'tasks.json');
  fs.writeFileSync(
    storeFile,
    JSON.stringify({
      tasks: [
        { id: 'legacy-1', status: 'draft', prompt: '老版本任务，没有 model 字段' },
        { id: 'legacy-2', status: 'draft', prompt: '空壳任务', model: '' },
      ],
    })
  );

  const tm = new TaskManager({ storeFile, videoDir: path.join(dir, 'videos'), getSettings: () => ({}) });
  t.after(() => { if (tm._saveTimer) { clearTimeout(tm._saveTimer); tm._saveTimer = null; } });

  assert.equal(tm._find('legacy-1').model, DEFAULT_MODEL);
  // 空串是合法的「还没选模型」状态，不能被补成默认模型
  assert.equal(tm._find('legacy-2').model, '');
  assert.equal(tm.list().length, 2);
});

test('[#7] 旧的 media.refImage 迁移成 media.refImages[]', (t) => {
  const dir = tmpDir('vs-store-');
  t.after(() => rmDir(dir));
  const storeFile = path.join(dir, 'tasks.json');
  fs.writeFileSync(
    storeFile,
    JSON.stringify({
      tasks: [
        {
          id: 'legacy-ref',
          status: 'draft',
          model: 'minimax-h3',
          media: { refImage: { source: 'url', url: 'https://cdn.test/old.png' } },
        },
      ],
    })
  );

  const tm = new TaskManager({ storeFile, videoDir: path.join(dir, 'videos'), getSettings: () => ({}) });
  t.after(() => { if (tm._saveTimer) { clearTimeout(tm._saveTimer); tm._saveTimer = null; } });

  const media = tm._find('legacy-ref').media;
  assert.equal(media.refImage, undefined);
  assert.ok(Array.isArray(media.refImages));
  assert.equal(media.refImages.length, 1);
  assert.equal(media.refImages[0].url, 'https://cdn.test/old.png');
});

test('[#7] 退出时停在 submitting 的旧任务要求核对；有原单配置记录才继续排队', (t) => {
  const dir = tmpDir('vs-store-');
  t.after(() => rmDir(dir));
  const storeFile = path.join(dir, 'tasks.json');
  fs.writeFileSync(
    storeFile,
    JSON.stringify({
      tasks: [
        { id: 'sub-no-remote', status: 'submitting', model: 'minimax-h3', remoteId: '' },
        { id: 'sub-with-remote', status: 'submitting', model: 'minimax-h3', remoteId: 'remote-1' },
        { id: 'sub-bound', status: 'submitting', model: 'minimax-h3', remoteId: 'remote-bound',
           submittedAt: 1, attempts: [{ started: 1, status: 'submitting', order: { profileId: 'synthetic' } }] },
      ],
    })
  );

  const tm = new TaskManager({ storeFile, videoDir: path.join(dir, 'videos'), getSettings: () => ({}) });
  t.after(() => { if (tm._saveTimer) { clearTimeout(tm._saveTimer); tm._saveTimer = null; } });

  const lost = tm._find('sub-no-remote');
  assert.equal(lost.status, 'reconcile');
  assert.match(lost.error, /应用在提交过程中退出/);

  const alive = tm._find('sub-with-remote');
  assert.equal(alive.status, 'reconcile');
  assert.equal(tm._find('sub-bound').status, 'queued');
});

test('[#7] 损坏的任务账本阻止启动且保留原始字节', (t) => {
  const dir = tmpDir('vs-store-');
  t.after(() => rmDir(dir));
  const storeFile = path.join(dir, 'tasks.json');
  fs.writeFileSync(storeFile, '{ 这不是 JSON');
  assert.throws(() => new TaskManager({ storeFile, videoDir: path.join(dir, 'videos'), getSettings: () => ({}) }), /保留原始文件/);
  assert.equal(fs.readFileSync(storeFile, 'utf8'), '{ 这不是 JSON');
});

test('[#7] flush() 把任务写进 store 文件，重开能读回来', (t) => {
  const { tm, storeFile, dir, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'minimax-h3', prompt: '持久化测试', mode: 'text' });
  tm._find(draft.id).noUrlPolls = 3; // 这个计数器要能跨重启保留
  tm.flush();

  const raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  assert.equal(raw.tasks.length, 1);
  assert.equal(raw.tasks[0].id, draft.id);
  assert.equal(raw.tasks[0].prompt, '持久化测试');
  assert.equal(raw.tasks[0].model, 'minimax-h3');
  assert.equal(raw.tasks[0].noUrlPolls, 3);
  // 下划线开头的私有字段不落盘
  assert.equal(raw.tasks[0]._nextPoll, undefined);
  assert.equal(raw.tasks[0]._pollErrors, undefined);

  const again = new TaskManager({
    storeFile,
    videoDir: path.join(dir, 'videos2'),
    getSettings: () => ({}),
  });
  t.after(() => { if (again._saveTimer) { clearTimeout(again._saveTimer); again._saveTimer = null; } });
  const loaded = again.list()[0];
  assert.equal(loaded.id, draft.id);
  assert.equal(loaded.prompt, '持久化测试');
  assert.equal(loaded.model, 'minimax-h3');
  assert.equal(loaded.noUrlPolls, 3);
});

// ----------------------------------------------------------------- 下载

test('[#8] _download() 把 WHATWG ReadableStream 流式落盘并改名为正式文件', async (t) => {
  const stub = installFetch(() => videoResponse(Buffer.from('FAKE-MP4-BYTES'), 'video/mp4'));
  t.after(stub.restore);
  const { tm, videoDir, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'minimax-h3', prompt: 'p' });
  const task = tm._find(draft.id);
  const ok = await tm._download(task, 'https://cdn.test/v.mp4');

  assert.equal(ok, true);
  assert.equal(task.downloadError, '');
  assert.equal(path.dirname(task.videoPath), videoDir);
  assert.ok(task.videoPath.endsWith('.mp4'), `文件名不对: ${task.videoPath}`);
  assert.equal(fs.readFileSync(task.videoPath, 'utf8'), 'FAKE-MP4-BYTES');
  // 不能留下 .part 残留
  assert.deepEqual(fs.readdirSync(videoDir), [path.basename(task.videoPath)]);
});

test('[#8] _download() 按 content-type 决定扩展名', async (t) => {
  const { tm, videoDir, cleanup } = makeManager();
  t.after(cleanup);

  for (const [contentType, ext] of [['video/mp4', '.mp4'], ['video/quicktime', '.mov'], ['video/webm', '.webm']]) {
    const stub = installFetch(() => videoResponse(Buffer.from('X'), contentType));
    const draft = tm.create({ model: 'minimax-h3', prompt: 'p' });
    const task = tm._find(draft.id);
    const ok = await tm._download(task, `https://cdn.test/v${ext}`);
    stub.restore();
    assert.equal(ok, true);
    assert.ok(task.videoPath.endsWith(ext), `期望 ${ext}，实际 ${task.videoPath}`);
  }
  assert.equal(fs.readdirSync(videoDir).length, 3);
});

test('[#8] _download() 网关返回非 2xx 时记下载错误且不留文件', async (t) => {
  const stub = installFetch(() => jsonResponse({ error: 'nope' }, { status: 500 }));
  t.after(stub.restore);
  const { tm, videoDir, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'minimax-h3', prompt: 'p' });
  const task = tm._find(draft.id);
  const ok = await tm._download(task, 'https://cdn.test/v.mp4');

  assert.equal(ok, false);
  assert.match(task.downloadError, /视频下载失败（HTTP 500）/);
  assert.equal(task.videoPath, '');
  assert.deepEqual(fs.readdirSync(videoDir), []);
});

test('[#8] 下载进行中删除片段不会留下孤儿文件', async (t) => {
  const stream = controllableStream();
  const stub = installFetch(() => stream.response);
  t.after(stub.restore);
  const { tm, videoDir, cleanup } = makeManager();
  t.after(cleanup);

  const draft = tm.create({ model: 'minimax-h3', prompt: 'p' });
  const task = tm._find(draft.id);

  const downloading = tm._download(task, 'https://cdn.test/v.mp4');
  assert.equal(task._downloading, true, '下载状态应该是进行中');

  // 下载还在跑的时候删任务：remove() 只标记 _aborted，文件由 _download 自己收拾
  tm.remove(draft.id);
  assert.equal(task._aborted, true);
  assert.equal(tm.list().length, 0);

  stream.push('PARTIAL');
  stream.close();
  const ok = await downloading;

  assert.equal(ok, false);
  assert.equal(task.videoPath, '');
  assert.deepEqual(fs.readdirSync(videoDir), [], '不该留下 .part 或正式文件');
});

test('本地无法写入提交标记时不能向网关发单', async (t) => {
  const stub = installFetch(() => jsonResponse({ task_id: 'unexpected' }));
  t.after(stub.restore);
  const { tm, dir, cleanup } = makeManager();
  t.after(cleanup);
  const task = tm.create({ model: 'minimax-h3', prompt: 'test' });
  tm.storeFile = path.join(dir, 'missing-parent', 'tasks.json');
  const result = await tm.submit(task.id);
  assert.equal(result.status, 'failed');
  assert.equal(stub.calls.length, 0);
});

test('不明确的远端状态与连续十次查询失败都不能触发重新生成', async (t) => {
  const stub = installFetch(() => { throw new Error('test offline'); });
  t.after(stub.restore);
  const { tm, cleanup } = makeManager();
  t.after(cleanup);
  const task = tm._find(tm.create({ model: 'minimax-h3', prompt: 'test' }).id);
  task.status = 'queued';
  task.remoteId = 'saved-id';
  bindFixtureOrder(task);
  tm._applyRemote(task, { status: 'unknown' });
  assert.equal(task.status, 'reconcile');
  await tm.resumeQuery(task.id);
  for (let n = 0; n < 10; n++) await tm._poll(task);
  assert.equal(task.status, 'reconcile');
  assert.equal(task.remoteId, 'saved-id');
  assert.equal((await tm.submit(task.id)).status, 'reconcile');
  assert.deepEqual(stub.calls.map(x => x.method), Array(10).fill('GET'));
});
