'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID: uid } = require('node:crypto');
const Story = require('../renderer/story');
const { findModel } = require('../main/models');

function sample() {
  const id = uid();
  return { id: uid(), title: 'A test', look: 'wide', shots: [
    { id: uid(), name: 'A', seconds: 4, text: 'pines', model: 'minimax-h3', takes: [id], pick: id },
    { id: uid(), name: 'B', seconds: 3, text: 'sunrise', model: 'minimax-h3', takes: [], pick: null },
  ] };
}

test('plans travel without file paths, credentials, local job identities or executable state', () => {
  const p = sample();
  const plan = Story.portable({ ...p, apiKey: 'PRIVATE', path: '/home/PRIVATE' });
  assert.doesNotMatch(JSON.stringify(plan), /PRIVATE|pick|takes|[0-9a-f]{8}-/);
  plan.shots[0].takes = ['BAD'];
  const clone = Story.readPlan(plan, uid);
  assert.notEqual(clone.shots[0].id, p.shots[0].id);
  assert.deepEqual(clone.shots[0].takes, []);
  assert.deepEqual(Story.portable(clone), Story.portable(p));
});

test('invalid documents fail closed instead of falling back to arbitrary defaults', () => {
  const p = sample();
  for (const seconds of [null,0,-1,1.2,31,'5']) {
    const plan = Story.portable(p);
    plan.shots[0].seconds = seconds;
    assert.throws(() => Story.readPlan(plan,uid), /秒/);
  }
  assert.throws(() => Story.readPlan({ schema:'wrong',shots:[] },uid),/v1/);
  p.shots.push(p.shots[0]);
  assert.throws(() => Story.normalize([p]),/重复/);
});

test('one shot compiles to one editable task; no locked shot or silent model fallback', () => {
  const p = sample();
  const [a,b] = p.shots;
  const model = findModel(b.model);
  assert.deepEqual(Story.config(p,b,model), { mode:'text', model:b.model, prompt:'wide\nsunrise', duration:3 });
  assert.throws(() => Story.config(p,a,model),/锁定/);
  assert.throws(() => Story.config(p,b,undefined),/模型/);
  assert.throws(() => Story.config(p,{...b,seconds:30},model),/秒/);
  assert.throws(() => Story.config(p,{...b,text:'  '},model),/描述/);
});

test('cut uses actual duration, picture track and selected basenames only', () => {
  const p = sample();
  p.shots[1].pick = uid();
  const media = p.shots.map((s) => ({ file:s.pick+'.webm', seconds:2.63 }));
  const result = Story.timeline(p, media);
  const clips = result.tracks.children[0].children;
  assert.equal(clips.length,2);
  assert.equal(clips[0].source_range.duration.value,63);
  assert.equal(clips[1].media_references.DEFAULT_MEDIA.target_url,media[1].file);
  assert.doesNotMatch(JSON.stringify(result),/sunrise|wide|minimax|pines/);
  assert.throws(() => Story.timeline(p,media.slice(1)),/全部/);
  assert.throws(() => Story.timeline(p,[media[0],{...media[1],seconds:Infinity}]),/时长/);
  assert.throws(() => Story.timeline(p,[media[0],{...media[1],file:'../'+media[1].file}]),/媒体/);
});
