'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { specFor, command } = require('../main/delivery');

const shot = { first:0, frames:24, png:0, fit:'fit', x:50, y:50, volume:85, size:4096 };
const spec = (patch={}) => specFor({ format:'portrait',shots:[{...shot,...patch}] });

test('delivery plan uses frames, bounded binary parts and explicit formats', () => {
  const plan = specFor({format:'square',shots:[shot,{...shot,frames:18,png:2048}],music:{size:12000,volume:20}});
  assert.equal(plan.total,22240);
  assert.equal(plan.frames,42);
  assert.deepEqual(plan.size,[900,900]);
  for (const patch of [{frames:0},{first:1.1},{x:101},{volume:-1},{size:0},{pick:'abc'},
    {frames:7201},{png:1024*1024+1},{fit:'stretch'}]) assert.throws(() => spec(patch));
  for (const shots of [[],Array(17).fill(shot),Array(3).fill({...shot,frames:2401}),
    Array(5).fill({...shot,size:128*1024*1024})]) assert.throws(() => specFor({format:'square',shots}));
  assert.throws(() => specFor({format:'constructor',shots:[shot]}));
});

test('file and caption strings in a plan never become graph arguments', () => {
  const plan = spec({file:'private.mov',caption:'private',layer:'private.png',fit:'crop',volume:0});
  const args = command(plan,'deliver.mp4');
  assert.doesNotMatch(JSON.stringify(args),/private/);
  const graph = args[args.indexOf('-filter_complex')+1];
  assert.match(graph,/crop=720:1280/);
  assert.match(graph,/anullsrc/);
  assert.match(graph,/atrim=end_sample=48000/);
});

test('a scene cut can be restored by content, never by name, ordering or an untrusted path', () => {
  const { restore,schema } = require('../renderer/recipe');
  const a = 'f'.repeat(64), b = 'e'.repeat(64);
  const shots = [a,b].map((asset) => ({ ...shot,asset,caption:'ok',file:'untrusted' }));
  const input = { schema,format:'portrait',shots,music:null };
  const available = [{asset:b,length:24,file:'second'},{asset:a,length:24,file:'first'}];
  assert.deepEqual(restore(input,available,null).shots.map((s) => s.file),['first','second']);
  for (const patch of [{asset:b},{frames:25},{caption:'x\ny'},{x:null}]) {
    assert.throws(() => restore({...input,shots:[{...shots[0],...patch},shots[1]]},available,null));
  }
  assert.throws(() => restore(input,available,a));
  assert.deepEqual(available.map((s) => s.file),['second','first']);
});
