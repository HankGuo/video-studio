'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { estimateCost, receiptOf } = require('../main/receipt');

test('estimates only unambiguous flat catalog rates at requested size and duration', () => {
  const model = { resolutions: ['480P', '1080P'], pricing: '480P ¥0.21 · 1080P ¥0.84/秒' };
  const task = { mode: 'text', duration: 7, resolution: '1080p' };
  assert.equal(estimateCost(task, model), 5_880_000);
  for (const patch of [{ duration: -1 }, { mode: 'reference' }, { mode: 'edit' }, { resolution: '1440p' }]) {
    assert.equal(estimateCost({ ...task, ...patch }, model), null);
  }
  for (const pricing of ['1080P ¥55.44/百万 tokens', '1080P 有声 ¥0.96/秒', '¥0.6/秒',
    '1080P ¥0.21 · 1080P ¥0.96/秒', '1080P ¥0.1/秒 · 另收费']) {
    assert.equal(estimateCost(task, { ...model, pricing }), null, pricing);
  }
  assert.equal(estimateCost({ ...task, resolution: '480P' }, { ...model, pricing: '¥0.198/秒' }), 1_386_000);
});

test('legacy receipt omits creative content, suspect task identifiers, and fabricated charges', () => {
  const task = {
    id: 'job', submittedAt: 123456789, status: 'reconcile', model: 'wan3.0-video', mode: 'text',
    prompt: 'private prompt', remoteId: 'https://example.test/path?private=url', billing: { cost: 1 },
    resolution: '720P', duration: -1, error: 'private diagnostic', videoPath: '/private/path',
    videoUrl: 'https://example.test/signed', media: [{ name: 'private image' }],
  };
  const receipt = receiptOf(task);
  assert.equal(receipt.attempts[0].remote_task_id, null);
  assert.equal(receipt.attempts[0].estimated_cost, null);
  assert.equal(receipt.attempts[0].settled_cost, null);
  assert.equal(receipt.attempts[0].settled_cost_status, 'not_verified');
  assert.doesNotMatch(JSON.stringify(receipt), /private|example\.test/);
  assert.equal(receiptOf({ ...task, submittedAt: 0 }), null);
});
