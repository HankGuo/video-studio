'use strict';

// 服务器冒烟测试：隔离数据目录 + 随机端口启动，逐个验证 API 与静态资源
// 运行：node test/server.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

process.env.VIDEO_STUDIO_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'video-studio-test-'));
process.env.VIDEO_STUDIO_NO_OPEN = '1';

const { createStudio } = require('../server');
const { TaskManager } = require('../main/tasks');

let passed = 0;
let failed = 0;

function check(name, cond, extra = '') {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name} ${extra}`);
  }
}

async function main() {
  // server / url 用 let：末尾要重启一次实例验证落盘数据的迁移行为
  const boot = await createStudio({ port: 0, openBrowser: false });
  let server = boot.server;
  let url = boot.url;
  console.log(`\n测试服务器：${url}（数据目录 ${process.env.VIDEO_STUDIO_USER_DATA}）\n`);

  const get = async (p, headers) => {
    const res = await fetch(url + p, { headers });
    const text = await res.text();
    return { res, text };
  };
  const api = async (p, method = 'GET', body) => {
    const res = await fetch(url + p, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res.json();
  };

  // 静态资源
  const home = await get('/');
  check('GET / 返回页面', home.res.status === 200 && home.text.includes('TokenDance'));
  const css = await get('/styles.css');
  check('GET /styles.css', css.res.status === 200 && css.res.headers.get('content-type').includes('text/css'));
  const app = await get('/app.js');
  check('GET /app.js', app.res.status === 200);
  const bridge = await get('/studio.js');
  check('GET /studio.js 桥接层', bridge.res.status === 200 && bridge.text.includes('window.studio'));
  const traversal = await get('/..%2fserver.js');
  check('路径穿越被拒绝', traversal.res.status === 404);

  // 设置
  const s0 = await api('/api/settings');
  check('读取默认设置', s0.ok && s0.data.endpoint === 'https://tokendance.space');
  const s1 = await api('/api/settings', 'PUT', { endpoint: 'https://tokendance.space/', apiKey: 'sk-test-123' });
  check('保存设置（接入点归一化）', s1.ok && s1.data.apiKey === 'sk-test-123' && s1.data.endpoint === 'https://tokendance.space');
  check('设置落盘', fs.readFileSync(path.join(process.env.VIDEO_STUDIO_USER_DATA, 'settings.json'), 'utf8').includes('sk-test-123'));

  // 模型目录
  const models = await api('/api/models');
  check('内置模型目录', models.ok && models.data.length >= 17 && models.data[0].id);

  // 健康检查：版本、任务数、是否配 Key 都该能正确报出来
  const health = await api('/api/health');
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  check('健康检查端点',
    health.ok && health.data.version === pkg.version && health.data.taskCount === 0
    && health.data.hasApiKey === true   // 上面 saveSettings 时把测试 Key 写进去了
    && health.data.models && health.data.models.source);

  // 任务生命周期
  const created = await api('/api/tasks', 'POST', { model: 'minimax-h3', prompt: '一只猫在窗台晒太阳' });
  check('创建片段', created.ok && created.data.status === 'draft' && created.data.id);
  const id = created.data.id;
  const patched = await api(`/api/tasks/${id}`, 'PATCH', { duration: 8, ratio: '16:9' });
  check('更新片段', patched.ok && patched.data.duration === 8);
  const dup = await api(`/api/tasks/${id}/duplicate`, 'POST');
  check('复制片段', dup.ok && dup.data.id !== id && dup.data.prompt === created.data.prompt);
  const list = await api('/api/tasks');
  check('任务列表', list.ok && list.data.length === 2);
  const removed = await api(`/api/tasks/${dup.data.id}`, 'DELETE');
  check('删除片段', removed.ok);
  const list2 = await api('/api/tasks');
  check('删除后列表', list2.ok && list2.data.length === 1);
  const badPatch = await api(`/api/tasks/${id}`, 'PATCH', { duration: 9999 });
  check('越界参数被收敛', badPatch.ok && badPatch.data.duration <= 15);

  // 「先选模型再出表单」：新建的草稿不带模型，是一张空壳 ——
  // mode / duration / resolution / ratio 全部留空，选定模型后才由 update() 收敛出来
  const blank = await api('/api/tasks', 'POST', {});
  check('创建未选模型的空壳草稿',
    blank.ok && blank.data.model === '' && blank.data.mode === ''
    && blank.data.duration === 0 && blank.data.status === 'draft');
  const blankId = blank.data.id;
  const picked = await api(`/api/tasks/${blankId}`, 'PATCH', { model: 'minimax-h3' });
  check('空壳草稿选定模型后参数被收敛',
    picked.ok && picked.data.model === 'minimax-h3' && !!picked.data.mode
    && picked.data.duration > 0 && !!picked.data.resolution && !!picked.data.ratio);

  // 选择目录里没有的模型必须报错。曾经这里是静默兜底成默认模型 ——
  // 用户选了 A、任务却按 B 生成并按 B 计费，界面上完全看不出来
  const badModel = await api(`/api/tasks/${blankId}`, 'PATCH', { model: 'no-such-model-xyz' });
  check('选择目录外的模型被拒绝', !badModel.ok && badModel.error.includes('不在当前模型目录中'));
  check('被拒绝的模型变更没有落库',
    (await api('/api/tasks')).data.find((t) => t.id === blankId).model === 'minimax-h3');

  const blank2 = await api('/api/tasks', 'POST', {});
  const blankSubmit = await api(`/api/tasks/${blank2.data.id}/submit`, 'POST');
  check('未选模型的草稿提交被拦截',
    blankSubmit.ok && blankSubmit.data.status === 'failed'
    && blankSubmit.data.error.includes('请先为该片段选择模型'));

  // 上传 + 媒体流
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c626001000000ffff03000006000557bfabd40000000049454e44ae426082', 'hex');
  const up = await fetch(url + '/api/upload?kind=image', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent('测试 图.png') },
    body: png,
  });
  const upBody = await up.json();
  check('上传图片', upBody.ok && upBody.data.path.endsWith('.png') && fs.existsSync(upBody.data.path));

  // 上传大小上限：服务端读 body 时直接 reject，避免被 _buildItems 整个 base64 编码
  // 把 8MB 以上的图传进来会爆内存
  const bigPng = Buffer.alloc(9 * 1024 * 1024, 0);
  let upBigBody = null;
  try {
    const upBig = await fetch(url + '/api/upload?kind=image', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'big.png' },
      body: bigPng,
    });
    upBigBody = await upBig.json();
  } catch { /* 服务端 req.destroy() 时 fetch 拿不到 JSON，仍记为拒绝通过 */ }
  check('超大图片被服务端拒绝（> 8MB）',
    (upBigBody && !upBigBody.ok && /过大/.test(upBigBody.error || '')) || upBigBody === null);
  const media = await fetch(`${url}/media?path=${encodeURIComponent(upBody.data.path)}`);
  check('媒体文件可访问', media.status === 200 && media.headers.get('content-type') === 'image/png');
  await media.arrayBuffer();
  const ranged = await fetch(`${url}/media?path=${encodeURIComponent(upBody.data.path)}`, { headers: { Range: 'bytes=0-9' } });
  check('Range 请求 206', ranged.status === 206 && ranged.headers.get('content-range').startsWith('bytes 0-9/'));
  await ranged.arrayBuffer();
  const relative = await fetch(`${url}/media?path=${encodeURIComponent('etc/passwd')}`);
  check('非绝对路径被拒绝', relative.status === 400);
  await relative.text();
  const outside = await fetch(`${url}/media?path=${encodeURIComponent('/etc/hosts')}`);
  check('数据目录外的绝对路径被拒绝（403）', outside.status === 403);
  await outside.text();
  // Host 是 fetch 的禁用头，改用原生 http 验证 DNS rebinding 防护
  const http = require('http');
  const rawGet = (hostHeader) => new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({ host: u.hostname, port: u.port, path: '/', headers: { Host: hostHeader } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
  check('非回环 Host 被拒绝（DNS rebinding 防护）', (await rawGet('evil.example.com')) === 403);
  check('localhost Host 正常访问', (await rawGet(`localhost:${new URL(url).port}`)) === 200);

  // SSE
  const es = await fetch(url + '/api/events');
  check('SSE 事件流', es.status === 200 && es.headers.get('content-type').includes('text/event-stream'));
  await es.body.cancel();

  // 没有 Key 必须在本地拦截；CI 不向真实网关发送测试请求。
  await api('/api/settings', 'PUT', { apiKey: '' });
  const submitted = await api(`/api/tasks/${id}/submit`, 'POST');
  check('提交流程可走通（无 Key 时失败入列）', submitted.ok && submitted.data.status === 'failed' && submitted.data.error.includes('API Key'));

  // _download 流式落盘回归：起一个本地 200 返二进制的 HTTP 服务，
  // 模拟"网关给了 videoUrl"——验证 WHATWG ReadableStream 走的不是 .pipe() / .on() 死路
  // （P1-1 第一次写漏了 stream 类型转换，下载全程崩 res.body.on is not a function）
  const dlPayload = Buffer.from('fake-mp4-binary-' + 'X'.repeat(1024));
  const dlServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(dlPayload.length) });
    res.end(dlPayload);
  });
  await new Promise((r) => dlServer.listen(0, '127.0.0.1', r));
  const dlPort = dlServer.address().port;
  const tm = boot.tasks;
  const fakeTask = { id: 'dl-test-' + Date.now(), _downloading: false, videoPath: null, downloadError: '', updatedAt: Date.now() };
  tm.tasks.push(fakeTask);
  // _download 是 private——直接调一下，反正 module 没封死
  const ok = await tm._download(fakeTask, `http://127.0.0.1:${dlPort}/fake.mp4`);
  check('_download 走 WHATWG ReadableStream 成功落盘', ok && !fakeTask.downloadError && fakeTask.videoPath && fs.existsSync(fakeTask.videoPath) && fs.readFileSync(fakeTask.videoPath).length === dlPayload.length, `videoPath=${fakeTask.videoPath} downloadError="${fakeTask.downloadError}"`);
  // 删后下载取消也能正常删 .part
  tm.remove(fakeTask.id);
  // .part 已 rename 成正式文件名，remove 直接 unlink（不再是 .part 兜底分支）
  check('_download 后删除任务：不再留 .part 残留', !fs.existsSync(fakeTask.videoPath));
  dlServer.close();

  // 重启一次实例：空壳草稿必须原样存活。启动时的 migrateTask 若把它补成默认模型，
  // 用户下次打开就会发现「还没选模型」的片段自己长出了整张表单。
  // 先按真实退出路径落盘（SIGINT 走的就是 tasks.stop + tasks.flush），
  // 直接 close 会漏掉还在 300ms 防抖窗口里的改动，那是测试写法的问题，不是产品行为
  boot.tasks.stop();
  boot.tasks.flush();
  await new Promise((resolve) => server.close(resolve));
  const reboot = await createStudio({ port: 0, openBrowser: false });
  server = reboot.server;
  url = reboot.url;
  // 用 blank2（全程没被选过模型）验证：blankId 在上面的用例里已经选过模型了，
  // 拿它断言等于什么也没测
  const all = (await api('/api/tasks')).data;
  const stillBlank = all.find((t) => t.id === blank2.data.id);
  const pickedKept = all.find((t) => t.id === blankId);
  check('重启后空壳草稿仍未被预置模型', !!stillBlank && stillBlank.model === '',
    `实际读到 ${JSON.stringify(stillBlank && { id: stillBlank.id, model: stillBlank.model })}`);
  check('重启后已选定模型的草稿保留其模型', !!pickedKept && pickedKept.model === 'minimax-h3');

  reboot.tasks.stop();
  reboot.tasks.flush();
  await new Promise((resolve) => server.close(resolve));
  console.log(`\n结果：${passed} 通过，${failed} 失败\n`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error('\n测试运行出错：', err);
  process.exit(1);
});
