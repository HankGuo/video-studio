'use strict';

// main/models.js 单元测试：模型目录、默认模型兜底、远端目录合并
// 覆盖编号：#9 findModel / getModel 的口径差异，#10 目录合并

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MODELS,
  FAMILIES,
  DEFAULT_MODEL,
  PROTOCOL_MAP,
  listModels,
  getModel,
  findModel,
  mergeRemote,
  setRemoteCache,
} = require('../main/models');

test('[#9] findModel() 对未知 id 返回 null，getModel() 回落到默认模型', () => {
  // 严格查找：不静默兜底
  assert.equal(findModel('no-such-model-xyz'), null);
  assert.equal(findModel(undefined), null);
  assert.equal(findModel(null), null);
  assert.equal(findModel(''), null);

  // 宽松查找：找不到就用默认模型
  assert.equal(getModel('no-such-model-xyz').id, DEFAULT_MODEL);
  assert.equal(getModel(undefined).id, DEFAULT_MODEL);
  assert.equal(getModel('').id, DEFAULT_MODEL);

  // 两个函数的结论必须不一样，否则「传了不存在的模型」会被悄悄当成默认模型
  assert.notEqual(findModel('no-such-model-xyz'), getModel('no-such-model-xyz'));
  assert.equal(findModel('no-such-model-xyz'), null);

  // 目录里真实存在的模型：两者一致
  assert.equal(findModel(DEFAULT_MODEL).id, DEFAULT_MODEL);
  assert.equal(getModel(DEFAULT_MODEL).id, DEFAULT_MODEL);
  assert.equal(findModel('wan3.0-video').id, 'wan3.0-video');
  assert.equal(getModel('wan3.0-video').id, 'wan3.0-video');
});

test('[#10] MODELS 里确实存在 DEFAULT_MODEL，目录条目字段完整', () => {
  const def = MODELS.find((m) => m.id === DEFAULT_MODEL);
  assert.ok(def, `默认模型 ${DEFAULT_MODEL} 不在 MODELS 里`);
  assert.equal(def.family, 'minimax');
  assert.equal(def.protocol, 'minimax');
  assert.ok(Array.isArray(def.modes) && def.modes.length > 0);
  assert.ok(Array.isArray(def.resolutions) && def.resolutions.length > 0);
  assert.equal(def.duration.length, 2);
  assert.ok(def.duration[0] <= def.duration[1]);
  assert.ok(Array.isArray(def.ratios) && def.ratios.length > 0);
  assert.equal(typeof def.audio, 'boolean');

  // 每条模型都要有家族，家族表要能查到
  for (const m of MODELS) {
    assert.ok(m.id && m.name && m.protocol, `模型条目不完整: ${JSON.stringify(m.id)}`);
    assert.ok(FAMILIES[m.family], `模型 ${m.id} 的 family ${m.family} 不在 FAMILIES 里`);
  }
  // 协议名都要在 PROTOCOL_MAP 的取值范围里
  const known = new Set(Object.values(PROTOCOL_MAP));
  for (const m of MODELS) {
    assert.ok(known.has(m.protocol), `模型 ${m.id} 的协议 ${m.protocol} 不在 PROTOCOL_MAP 取值里`);
  }
});

test('[#10] mergeRemote() 追加远端新模型，且不改动本地目录', () => {
  const before = JSON.stringify(MODELS);
  const beforeLen = MODELS.length;
  const merged = mergeRemote([
    {
      id: 'remote-new-1',
      name: 'tokendance:Remote New 1',
      description: '网关新上架的模型',
      supported_protocols: ['minimax:video_generation_v2'],
    },
  ]);

  assert.equal(merged.length, MODELS.length + 1);
  // 本地条目原样保留、顺序不变
  for (let i = 0; i < MODELS.length; i++) {
    assert.deepEqual(merged[i], MODELS[i]);
  }
  // MODELS 本身没有被就地修改
  assert.equal(JSON.stringify(MODELS), before);
  assert.equal(MODELS.length, beforeLen);

  const added = merged[merged.length - 1];
  assert.equal(added.id, 'remote-new-1');
  assert.equal(added.name, 'Remote New 1');       // 冒号后的短名
  assert.equal(added.protocol, 'minimax');
  assert.equal(added.family, 'minimax');
  assert.equal(added.badge, '新上架');
  assert.equal(added.isRemote, true);
  // 未知模型按协议给保守默认值
  assert.deepEqual(added.duration, [1, 15]);
  assert.deepEqual(added.resolutions, ['768P']);
  assert.equal(added.audio, false);
  assert.ok(added.modes.includes('text'));
});

test('[#10] mergeRemote() 跳过目录里已有的 id 和协议不认识的远端模型', () => {
  const same = mergeRemote([
    { id: DEFAULT_MODEL, name: 'dup', supported_protocols: ['minimax:video_generation_v2'] },
  ]);
  assert.equal(same.length, MODELS.length);
  assert.equal(same.find((m) => m.id === DEFAULT_MODEL).name, MODELS.find((m) => m.id === DEFAULT_MODEL).name);

  const unknownProto = mergeRemote([
    { id: 'remote-weird-1', name: 'weird', supported_protocols: ['somevendor:unknown'] },
  ]);
  assert.equal(unknownProto.length, MODELS.length);
  assert.equal(unknownProto.find((m) => m.id === 'remote-weird-1'), undefined);

  // 空目录 / 非数组都不该炸
  assert.equal(mergeRemote(null).length, MODELS.length);
  assert.equal(mergeRemote([]).length, MODELS.length);
  assert.equal(mergeRemote([null, { id: '' }]).length, MODELS.length);
});

test('[#10] listModels() 合并远端目录并补上 familyName', () => {
  const list = listModels([
    { id: 'remote-list-1', name: 'Seedance Remote', supported_protocols: ['seedance:generations'] },
  ]);
  assert.equal(list.length, MODELS.length + 1);
  assert.equal(list.find((m) => m.id === 'remote-list-1').familyName, 'Seedance 字节');
  // 每条都带 familyName
  for (const m of list) {
    assert.equal(typeof m.familyName, 'string');
    assert.ok(m.familyName.length > 0);
  }
  // 不传远端目录时返回本地目录
  assert.equal(listModels().length, MODELS.length);
  assert.equal(listModels([]).length, MODELS.length);
});

test('[#10] setRemoteCache() 让 findModel / getModel / listModels 都看到远端目录', () => {
  try {
    setRemoteCache([
      { id: 'remote-cache-1', name: 'Cached', supported_protocols: ['kling:text2video'] },
    ]);
    // 缓存生效后，严格查找也能命中远端模型
    const found = findModel('remote-cache-1');
    assert.ok(found);
    assert.equal(found.id, 'remote-cache-1');
    assert.equal(found.protocol, 'kling');
    assert.equal(getModel('remote-cache-1').id, 'remote-cache-1');
    assert.ok(listModels().some((m) => m.id === 'remote-cache-1'));
    // 未知 id 依旧要严格区分
    assert.equal(findModel('no-such-model-xyz'), null);
    assert.equal(getModel('no-such-model-xyz').id, DEFAULT_MODEL);
  } finally {
    setRemoteCache(null);
  }
  // 清掉缓存后回到本地目录
  assert.equal(findModel('remote-cache-1'), null);
  assert.equal(listModels().length, MODELS.length);
});
