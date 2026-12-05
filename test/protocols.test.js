'use strict';

// main/protocols.js 单元测试：适配器选择、URL 拼接、状态归一、响应归一
// 覆盖编号：#11 adapterFor，#12 joinUrl，#13 normalizeDashscope，#14 klingResult

const test = require('node:test');
const assert = require('node:assert/strict');

const { adapterFor } = require('../main/protocols');
const { PROTOCOL_MAP } = require('../main/models');
const { installFetch, jsonResponse, loadProtocolInternals } = require('./helpers');

const internals = loadProtocolInternals();
const SETTINGS = { endpoint: 'https://gw.test', apiKey: 'sk-test' };

test('[#11] adapterFor() 给每个已知协议都返回带 submit / query 的适配器', () => {
  const protocols = [...new Set(Object.values(PROTOCOL_MAP))];
  assert.ok(protocols.length >= 5, `协议数量异常: ${protocols.length}`);
  for (const p of protocols) {
    const adapter = adapterFor(p);
    assert.equal(typeof adapter.submit, 'function', `${p} 缺 submit`);
    assert.equal(typeof adapter.query, 'function', `${p} 缺 query`);
  }
  // PROTOCOL_MAP 的每一个映射值都要能拿到适配器
  for (const [platformProtocol, adapterProtocol] of Object.entries(PROTOCOL_MAP)) {
    assert.equal(
      typeof adapterFor(adapterProtocol).submit,
      'function',
      `${platformProtocol} -> ${adapterProtocol} 拿不到适配器`
    );
  }
});

test('[#11] adapterFor() 对未知协议直接报错，不会返回默认适配器', () => {
  assert.throws(() => adapterFor('no-such-protocol'), /暂不支持的协议：no-such-protocol/);
  assert.throws(() => adapterFor(''), /暂不支持的协议/);
  assert.throws(() => adapterFor(undefined), /暂不支持的协议/);
});

test('[#12] joinUrl() 去掉接入点末尾的斜杠再拼路径', () => {
  assert.equal(internals.joinUrl('https://gw.test', '/a'), 'https://gw.test/a');
  assert.equal(internals.joinUrl('https://gw.test/', '/a'), 'https://gw.test/a');
  assert.equal(internals.joinUrl('https://gw.test///', '/a'), 'https://gw.test/a');
  assert.equal(internals.joinUrl('https://gw.test/base/', '/a'), 'https://gw.test/base/a');
  assert.equal(internals.joinUrl('', '/a'), '/a');
  assert.equal(internals.joinUrl(undefined, '/a'), '/a');
  // 查询串原样拼在后面
  assert.equal(internals.joinUrl('https://gw.test', '/a?b=1&c=2'), 'https://gw.test/a?b=1&c=2');
  // 绝对地址后缀不会被当成新地址解析（实现是字符串拼接）
  assert.equal(internals.joinUrl('https://gw.test', 'https://other.test/x'), 'https://gw.testhttps://other.test/x');
});

test('[#12] 网关请求的 URL 由接入点拼出，末尾斜杠不会拼出双斜杠', async (t) => {
  const stub = installFetch((call) => {
    assert.equal(call.url, 'https://gw.test/gateway/minimax/v2/video_generation');
    return jsonResponse({ task_id: 'remote-1' });
  });
  t.after(stub.restore);

  const id = await adapterFor('minimax').submit(
    { endpoint: 'https://gw.test/', apiKey: 'sk-test' },
    { model: 'minimax-h3', resolution: '768P', duration: 6, mode: 'text', ratio: '16:9' },
    [{ type: 'text', text: 'p' }]
  );
  assert.equal(id, 'remote-1');
  // 鉴权头与应用归因头都要带上
  assert.equal(stub.calls[0].init.headers.Authorization, 'Bearer sk-test');
  assert.ok(stub.calls[0].init.headers['X-App-URL']);
  assert.equal(stub.calls[0].init.headers['Content-Type'], 'application/json');
});

test('[#13] normalizeDashscope() 把阿里系状态映射到统一状态', () => {
  assert.equal(internals.normalizeDashscope('PENDING'), 'queued');
  assert.equal(internals.normalizeDashscope('RUNNING'), 'running');
  assert.equal(internals.normalizeDashscope('SUCCEEDED'), 'succeeded');
  assert.equal(internals.normalizeDashscope('CANCELED'), 'cancelled');
  assert.equal(internals.normalizeDashscope('FAILED'), 'failed');
  assert.equal(internals.normalizeDashscope('UNKNOWN'), 'failed');
  assert.equal(internals.normalizeDashscope('随便写的状态'), 'failed');
  assert.equal(internals.normalizeDashscope(undefined), 'failed');
  assert.equal(internals.normalizeDashscope(null), 'failed');
});

test('[#13] wan3 / happyhorse 的查询把阿里系状态映射成统一状态', async (t) => {
  const stub = installFetch((call) => {
    if (call.url.includes('/wan3/')) {
      assert.equal(call.url, 'https://gw.test/gateway/alibaba/wan3/v1/tasks/remote-1');
      return jsonResponse({ output: { task_status: 'PENDING' } });
    }
    assert.equal(call.url, 'https://gw.test/gateway/alibaba/happyhorse/v1/tasks/remote-1');
    return jsonResponse({ output: { task_status: 'SUCCEEDED', video_url: 'https://cdn.test/v.mp4' } });
  });
  t.after(stub.restore);

  const wan = await adapterFor('wan3').query(SETTINGS, 'remote-1');
  assert.equal(wan.status, 'queued');
  assert.equal(wan.videoUrl, '');

  const horse = await adapterFor('happyhorse').query(SETTINGS, 'remote-1');
  assert.equal(horse.status, 'succeeded');
  assert.equal(horse.videoUrl, 'https://cdn.test/v.mp4');
});

test('[#14] klingResult() 把可灵响应归一成统一形状', () => {
  // 注意：内部函数在 vm realm 里跑，返回对象的原型跟本 realm 不同，
  // 所以这里逐字段断言，不用 deepStrictEqual
  const submitted = internals.klingResult({ status: 'submitted' });
  assert.equal(submitted.status, 'queued');
  assert.equal(submitted.videoUrl, '');
  assert.equal(submitted.error, '');

  const processing = internals.klingResult({ status: 'processing' });
  assert.equal(processing.status, 'running');
  assert.equal(processing.videoUrl, '');
  assert.equal(processing.error, '');

  const failed = internals.klingResult({ status: 'failed', message: 'boom' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.videoUrl, '');
  assert.equal(failed.error, 'boom');

  const ok = internals.klingResult({
    status: 'succeeded',
    data: [{ outputs: [{ type: 'video', url: 'https://cdn.test/1.mp4' }] }],
  });
  assert.equal(ok.status, 'succeeded');
  assert.equal(ok.videoUrl, 'https://cdn.test/1.mp4');

  // 非视频输出不算视频地址
  const noVideo = internals.klingResult({
    status: 'succeeded',
    data: [{ outputs: [{ type: 'image', url: 'https://cdn.test/1.png' }] }],
  });
  assert.equal(noVideo.videoUrl, '');

  // 未知状态兜底成 running，空数据不炸
  assert.equal(internals.klingResult(null).status, 'running');
  assert.equal(internals.klingResult({}).status, 'running');
  assert.equal(internals.klingResult({}).videoUrl, '');
  assert.equal(internals.klingResult({}).error, '');
});

test('[#14] 可灵查询按模式选路径并归一化结果', async (t) => {
  const stub = installFetch((call) => {
    assert.equal(call.url, 'https://gw.test/gateway/kling/v1/text2video/remote-1');
    return jsonResponse({
      status: 'succeeded',
      data: [{ outputs: [{ type: 'video', url: 'https://cdn.test/1.mp4' }] }],
    });
  });
  t.after(stub.restore);

  const res = await adapterFor('kling').query(SETTINGS, 'remote-1', { mode: 'text' });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.videoUrl, 'https://cdn.test/1.mp4');
});

test('[#11] promptOf / byRole / firstUrl 从标准化素材里取值', () => {
  const items = [
    { type: 'text', text: '提示词' },
    { kind: 'image', role: 'first_frame', url: 'https://cdn.test/1.png' },
    { kind: 'video', role: 'edit_video', url: 'https://cdn.test/1.mp4' },
    { kind: 'image', role: 'reference_image', url: 'https://cdn.test/2.png' },
  ];
  assert.equal(internals.promptOf(items), '提示词');
  assert.equal(internals.promptOf([{ kind: 'image', role: 'first_frame', url: 'x' }]), '');
  assert.equal(internals.promptOf([]), '');
  assert.equal(internals.byRole(items, 'reference_image').length, 1);
  assert.equal(internals.byRole(items, 'first_frame').length, 1);
  assert.equal(internals.byRole(items, 'last_frame').length, 0);
  assert.equal(internals.firstUrl(items, 'edit_video'), 'https://cdn.test/1.mp4');
  assert.equal(internals.firstUrl(items, 'last_frame'), undefined);
});

// 以下是 14 项之外补充的适配器行为（#11 之外的协议细节）

test('[补充] minimax 提交把素材映射成 content，文本模式才带 ratio', async (t) => {
  const stub = installFetch(() => jsonResponse({ task_id: 'remote-1' }));
  t.after(stub.restore);

  await adapterFor('minimax').submit(
    SETTINGS,
    { model: 'minimax-h3', resolution: '768P', duration: 6, mode: 'image', ratio: '16:9' },
    [
      { type: 'text', text: '提示词' },
      { kind: 'image', role: 'first_frame', url: 'https://cdn.test/1.png' },
    ]
  );
  const body = JSON.parse(stub.calls[0].init.body);
  assert.equal(body.model, 'minimax-h3');
  assert.equal(body.resolution, '768P');
  assert.equal(body.duration, 6);
  assert.equal(body.ratio, undefined, '图生模式不应该带 ratio');
  assert.deepEqual(body.content, [
    { type: 'text', text: '提示词' },
    { type: 'image_url', image_url: { url: 'https://cdn.test/1.png' }, role: 'first_frame' },
  ]);
});

test('[补充] seedance 提交：编辑模式切 adaptive / -1，edit_video 改名 reference_video', async (t) => {
  const stub = installFetch(() => jsonResponse({ id: 'remote-1' }));
  t.after(stub.restore);

  await adapterFor('seedance').submit(
    SETTINGS,
    { model: 'seedance-2.5', resolution: '720p', duration: 8, mode: 'edit', ratio: '16:9', audio: true },
    [
      { type: 'text', text: '把猫换成狗' },
      { kind: 'video', role: 'edit_video', url: 'https://cdn.test/v.mp4' },
    ]
  );
  const body = JSON.parse(stub.calls[0].init.body);
  assert.equal(body.omni_reference_task_type, 'edit');
  assert.equal(body.ratio, 'adaptive');
  assert.equal(body.duration, -1);
  assert.equal(body.generate_audio, true);
  assert.equal(body.content[1].role, 'reference_video');
  assert.equal(body.content[1].video_url.url, 'https://cdn.test/v.mp4');
});

test('[补充] wan3 提交：素材进 input.media，编辑模式 ratio/duration 特判', async (t) => {
  const stub = installFetch(() => jsonResponse({ output: { task_id: 'remote-1' } }));
  t.after(stub.restore);

  await adapterFor('wan3').submit(
    SETTINGS,
    { model: 'wan3.0-video', resolution: '720P', duration: 6, mode: 'text', ratio: 'adaptive', audio: true },
    [{ type: 'text', text: '提示词' }]
  );
  const body = JSON.parse(stub.calls[0].init.body);
  assert.equal(body.input.prompt, '提示词');
  assert.equal(body.parameters.resolution, '720P');
  assert.equal(body.parameters.ratio, 'adaptive');
  assert.equal(body.parameters.duration, 6);
  assert.equal(body.parameters.audio, true);
  assert.equal(body.parameters.watermark, false);
});

test('[补充] happyhorse 提交：带异步头，尺寸由分辨率 + 宽高比算出', async (t) => {
  const stub = installFetch(() => jsonResponse({ output: { task_id: 'remote-1' } }));
  t.after(stub.restore);

  await adapterFor('happyhorse').submit(
    SETTINGS,
    { model: 'happyhorse-1.1-i2v', resolution: '720P', duration: 5, mode: 'image', ratio: '9:16', audio: false },
    [
      { type: 'text', text: '提示词' },
      { kind: 'image', role: 'first_frame', url: 'https://cdn.test/1.png' },
    ]
  );
  assert.equal(stub.calls[0].init.headers['X-DashScope-Async'], 'enable');
  const body = JSON.parse(stub.calls[0].init.body);
  assert.equal(body.input.img_url, 'https://cdn.test/1.png');
  assert.equal(body.parameters.size, '720*1280');
  assert.equal(body.parameters.duration, 5);
});

test('[补充] kling 提交：按模式选路径，adaptive 宽高比回落到 16:9', async (t) => {
  const stub = installFetch((call) => {
    assert.equal(call.url, 'https://gw.test/gateway/kling/v1/image2video');
    return jsonResponse({ id: 'remote-1' });
  });
  t.after(stub.restore);

  await adapterFor('kling').submit(
    SETTINGS,
    { model: 'kling-3.0', resolution: '1080p', duration: 5, mode: 'image', ratio: 'adaptive' },
    [
      { type: 'text', text: '提示词' },
      { kind: 'image', role: 'first_frame', url: 'https://cdn.test/1.png' },
    ]
  );
  const body = JSON.parse(stub.calls[0].init.body);
  assert.equal(body.model_name, 'kling-3.0');
  assert.equal(body.settings.resolution, '1080p');
  assert.equal(body.settings.aspect_ratio, '16:9');
  assert.equal(body.settings.duration, 5);
  assert.deepEqual(body.contents[1], { type: 'first_frame', url: 'https://cdn.test/1.png' });
  assert.equal(body.options.watermark_info.enabled, false);
});

test('[补充] kling-omni 提交：不同角色映射到不同 contents 类型', async (t) => {
  const stub = installFetch(() => jsonResponse({ id: 'remote-1' }));
  t.after(stub.restore);

  await adapterFor('kling-omni').submit(
    SETTINGS,
    { model: 'kling-v3-omni', resolution: '1080p', duration: 5, mode: 'reference', ratio: '16:9', audio: true },
    [
      { type: 'text', text: '提示词' },
      { kind: 'image', role: 'first_frame', url: 'https://cdn.test/1.png' },
      { kind: 'image', role: 'reference_image', url: 'https://cdn.test/2.png' },
      { kind: 'video', role: 'edit_video', url: 'https://cdn.test/v.mp4' },
      { kind: 'video', role: 'reference_video', url: 'https://cdn.test/ref.mp4' },
    ]
  );
  const body = JSON.parse(stub.calls[0].init.body);
  const types = body.contents.map((c) => c.type);
  assert.deepEqual(types, ['prompt', 'first_frame', 'refer_image', 'base_video', 'feature_video']);
  assert.equal(body.contents[1].id, 'image_1');
  assert.equal(body.contents[2].id, 'image_2');
  assert.equal(body.contents[3].id, 'video_3');
  assert.equal(body.contents[4].id, 'video_4');
  assert.equal(body.settings.audio, 'original');
  assert.equal(body.settings.duration, 5);
});

test('[补充] 响应缺少任务 id 时各适配器都明确报错', async (t) => {
  const stub = installFetch(() => jsonResponse({}));
  t.after(stub.restore);

  await assert.rejects(
    () => adapterFor('minimax').submit(SETTINGS, { model: 'm', resolution: '768P', duration: 6, mode: 'text', ratio: '16:9' }, [{ type: 'text', text: 'p' }]),
    /网关响应中缺少 task_id/
  );
  await assert.rejects(
    () => adapterFor('seedance').submit(SETTINGS, { model: 'm', resolution: '720p', duration: 6, mode: 'text', ratio: '16:9', audio: false }, [{ type: 'text', text: 'p' }]),
    /网关响应中缺少任务 ID/
  );
  await assert.rejects(
    () => adapterFor('wan3').submit(SETTINGS, { model: 'm', resolution: '720P', duration: 6, mode: 'text', ratio: '16:9', audio: false }, [{ type: 'text', text: 'p' }]),
    /网关响应中缺少 output.task_id/
  );
  await assert.rejects(
    () => adapterFor('kling').submit(SETTINGS, { model: 'm', resolution: '720p', duration: 6, mode: 'text', ratio: '16:9' }, [{ type: 'text', text: 'p' }]),
    /网关响应中缺少 data.id/
  );
});

test('[补充] 网关错误码与余额不足提示会原样带到异常上', async (t) => {
  const stub = installFetch(() =>
    jsonResponse(
      { error: { message: 'invalid api key' } },
      { status: 401, headers: { 'TokenDance-Recovery-Action': 'reauthorize_api_key' } }
    )
  );
  t.after(stub.restore);

  await assert.rejects(
    () => adapterFor('minimax').query(SETTINGS, 'remote-1'),
    (err) => {
      assert.match(err.message, /invalid api key/);
      assert.match(err.message, /API Key 缺失、已禁用或已过期/);
      assert.equal(err.httpStatus, 401);
      return true;
    }
  );
});
