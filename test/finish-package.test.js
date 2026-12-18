'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createHash } = require('node:crypto');
const { create, read } = require('../renderer/finish-package');
const digest = async (blob) => createHash('sha256').update(Buffer.from(await blob.arrayBuffer())).digest('hex');
const raw = (items) => new Blob(items);
async function fixture() {
  const a = raw(['first chosen clip']);
  const b = raw(['second chosen clip']);
  const m = raw(['chosen music']);
  const shot = (asset,caption) => ({asset,first:6,frames:9,fit:'crop',x:50,y:42,volume:80,caption});
  const cut = {schema:'video-studio/finish@1',format:'square',
    shots:[shot(await digest(b),'Two'),shot(await digest(a),'One')],music:{asset:await digest(m),volume:20}};
  const pack = await create(cut,[b,a,m],digest);
  return {cut,pack,a,b,m};
}

test('portable package includes chosen source bytes in timeline order and canonical header only', async () => {
  const {cut,pack,a,b,m} = await fixture();
  const planned = {...cut,apiKey:'NEVER_EXTERNAL',path:'/secret/file',prompt:'internal-draft'};
  const result = await create(planned,[b,a,m],digest);
  const buf = Buffer.from(await result.arrayBuffer());
  const bytes = buf.readUInt32BE(8);
  assert.equal(buf.subarray(0,8).toString(),'VSFIN01\n');
  assert.doesNotMatch(buf.subarray(12,12+bytes).toString(),/NEVER_EXTERNAL|\/secret|internal-draft/);
  const independent = JSON.parse(buf.subarray(12,12+bytes).toString());
  assert.equal(createHash('sha256').update(JSON.stringify(independent.cut)).digest('hex'),independent.cutSha256);
  let pos = 12+bytes;
  for (const [i,len] of independent.sizes.entries()) {
    const expected = i < cut.shots.length ? cut.shots[i].asset : cut.music.asset;
    assert.equal(createHash('sha256').update(buf.subarray(pos,pos+len)).digest('hex'),expected);
    pos += len;
  }
  assert.equal(pos,buf.length);
  const restored = await read(pack,digest);
  assert.deepEqual(restored.cut,cut);
  assert.deepEqual(await Promise.all(restored.clips.map((p) => p.text())),[await b.text(),await a.text()]);
  assert.equal(await restored.music.text(),await m.text());
});

test('rejects truncated, additional, wrong-order, substituted and altered data', async () => {
  const {cut,pack,a,b,m} = await fixture();
  await assert.rejects(read(pack.slice(0,-1),digest),/不完整/);
  await assert.rejects(read(raw([pack,'x']),digest),/多余/);
  await assert.rejects(read(raw([pack.slice(0,-1),'X']),digest),/素材指纹不匹配/);
  const buf = Buffer.from(await pack.arrayBuffer());
  buf[buf.indexOf(Buffer.from('Two'))] = 0x5a;
  await assert.rejects(read(raw([buf]),digest),/剪辑单指纹不匹配/);
  await assert.rejects(create(cut,[a,b,m],digest),/指纹不匹配/);
  await assert.rejects(create(cut,[b,m],digest),/数量/);
  const prefix = Buffer.from(await pack.slice(0,12).arrayBuffer());
  prefix.writeUInt32BE(9999999,8);
  await assert.rejects(read(raw([prefix,pack.slice(12)]),digest),/目录长度/);
});

test('malformed recipes, excess frames, extra sources, and non-v1 bundles fail before hash', async () => {
  const {cut,pack,a,b,m} = await fixture();
  const noHash = () => assert.fail('invalid preflight must not hash media');
  await assert.rejects(create({...cut,shots:[...cut.shots,...cut.shots,...cut.shots,...cut.shots,...cut.shots,...cut.shots,...cut.shots,...cut.shots,...cut.shots]},[],noHash),/剪辑单无效/);
  await assert.rejects(create({...cut,shots:[{...cut.shots[0],frames:7000},{...cut.shots[1],frames:500}]},[b,a,m],noHash),/5 分钟/);
  await assert.rejects(create(cut,[b,a,m,m],noHash),/数量/);
  await assert.rejects(create(cut,[{size:129*1024*1024},a,m],noHash),/单个素材/);
  await assert.rejects(read(raw(['VSFIN02\n',pack.slice(8)]),noHash),/交接包 v1/);
});

test('silent edit does not synthesize an empty soundtrack', async () => {
  const {cut,b,a} = await fixture();
  const result = await read(await create({...cut,music:null},[b,a],digest),digest);
  assert.equal(result.music,null);
  assert.equal(result.clips.length,2);
});
