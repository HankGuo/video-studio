'use strict';

const fs = require('fs');
const { randomUUID } = require('crypto');

function readLedger(file) {
  let bytes;
  try {
    bytes = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new Error('无法读取任务账本，已停止启动并保留原始文件。', { cause: err });
  }
  try {
    const data = JSON.parse(bytes);
    if (!data || (data.schema !== undefined && data.schema !== 1) || !Array.isArray(data.tasks)) {
      throw new Error('Unknown ledger schema');
    }
    const ids = new Set();
    const statuses = new Set(['draft', 'submitting', 'queued', 'running', 'reconcile', 'succeeded', 'failed', 'cancelled', 'expired']);
    for (const t of data.tasks) {
      if (!t || typeof t.id !== 'string' || !t.id || ids.has(t.id) || !statuses.has(t.status) ||
          (t.attempts !== undefined && (!Array.isArray(t.attempts) || t.attempts.some((a) =>
            !a || typeof a !== 'object' || !Number.isSafeInteger(a.started) || !statuses.has(a.status))))) {
        throw new Error('Invalid or duplicate ledger entry');
      }
      ids.add(t.id);
    }
    return data.tasks;
  } catch (err) {
    throw new Error('任务账本不完整或版本不兼容，已停止启动并保留原始文件。', { cause: err });
  }
}

function atomicJson(file, value) {
  const temp = file + '.' + randomUUID() + '.tmp';
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(value, null, 2));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* retain original error */ }
    }
    try { fs.unlinkSync(temp); } catch { /* already renamed */ }
  }
}

module.exports = { readLedger, atomicJson };
