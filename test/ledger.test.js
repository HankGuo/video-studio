'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { atomicJson, readLedger } = require('../main/ledger');
const { SettingsStore } = require('../main/settings');

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-ledger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('legacy ledger retains paid receipts; first migration writes explicitly versioned bytes', (t) => {
  const file = path.join(tmp(t), 'tasks.json');
  assert.deepEqual(readLedger(file), []);
  const old = { id: 'paid', status: 'succeeded', remoteId: 'original', opaque: 'keep' };
  fs.writeFileSync(file, JSON.stringify({ tasks: [old] }));
  assert.deepEqual(readLedger(file), [old]);
  atomicJson(file, { schema: 1, tasks: readLedger(file) });
  assert.deepEqual(readLedger(file), [old]);
  assert.equal(JSON.parse(fs.readFileSync(file)).schema, 1);
});

test('invalid data, duplicate order entries, future versions and non-missing I/O errors fail closed', (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'tasks.json');
  const draft = { id: 'x', status: 'draft' };
  for (const data of ['{', '{}', JSON.stringify({ schema: 2, tasks: [] }),
    JSON.stringify({ tasks: [draft, draft] }), JSON.stringify({ tasks: [{ ...draft, attempts: [null] }] })]) {
    fs.writeFileSync(file, data);
    assert.throws(() => readLedger(file), /保留原始文件/);
    assert.equal(fs.readFileSync(file, 'utf8'), data);
  }
  assert.throws(() => readLedger(dir), /保留原始文件/);
});

test('profile is stable across restart and normalized endpoints, but rotates when credentials change', (t) => {
  const file = path.join(tmp(t), 'settings.json');
  fs.writeFileSync(file, JSON.stringify({ endpoint: 'https://example.test', apiKey: 'synthetic' }));
  const first = new SettingsStore(file);
  const originalId = first.get().profileId;
  assert.ok(originalId);
  assert.equal(new SettingsStore(file).get().profileId, originalId);
  assert.equal(first.save({ endpoint: 'https://example.test/' }).profileId, originalId);
  const newProfile = first.save({ apiKey: 'different' }).profileId;
  assert.notEqual(newProfile, originalId);
  assert.notEqual(first.save({ endpoint: 'https://other.example.test/' }).profileId, newProfile);
});
