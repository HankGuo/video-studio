'use strict';

const { estimateCost } = require('../renderer/cost');

const STATUSES = new Set(['submitting', 'queued', 'running', 'reconcile', 'succeeded', 'failed', 'cancelled', 'expired']);
const MODES = new Set(['text', 'image', 'reference', 'edit']);

function identifier(value) {
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value) ? value : null;
}

function timestamp(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 8.64e15
    ? new Date(value).toISOString() : null;
}

function makeAttempt(task, model) {
  return {
    started: task.submittedAt,
    status: task.status,
    remoteId: identifier(task.remoteId),
    model: identifier(task.model),
    mode: task.mode,
    resolution: task.resolution,
    duration: task.duration,
    ratio: task.ratio,
    audio: task.audio,
    estimateMicros: model ? estimateCost(task, model) : null,
  };
}

function currentAttempt(task) {
  return (task.attempts || []).at(-1);
}

function trackAttempt(task) {
  const a = currentAttempt(task);
  if (!a || a.started !== task.submittedAt) return;
  a.status = task.status;
  a.remoteId = identifier(task.remoteId);
}

function receiptOf(task) {
  const attempts = task.attempts?.length ? task.attempts : (task.submittedAt ? [makeAttempt(task)] : []);
  if (!attempts.length) return null;
  return {
    schema: 'video-studio.job-receipt.v1',
    exported_at: new Date().toISOString(),
    local_job_id: task.id,
    attempts: attempts.map((a, index) => ({
      attempt: index + 1,
      started_at: timestamp(a.started),
      remote_task_id: identifier(a.remoteId),
      status: STATUSES.has(a.status) ? a.status : 'unknown',
      model_id: identifier(a.model),
      mode: MODES.has(a.mode) ? a.mode : null,
      resolution: /^\d{3,4}p$|^\d{1,2}k$/i.test(a.resolution) ? a.resolution : null,
      requested_seconds: Number.isSafeInteger(a.duration) && a.duration > 0 ? a.duration : null,
      aspect_ratio: /^(\d{1,2}:\d{1,2}|adaptive)$/.test(a.ratio) ? a.ratio : null,
      audio_requested: a.audio === true,
      estimated_cost: Number.isSafeInteger(a.estimateMicros) && a.estimateMicros >= 0
        ? { currency: 'CNY', amount_micros: a.estimateMicros, source: 'local_catalog' } : null,
      settled_cost: null,
      settled_cost_status: 'not_verified',
    })),
  };
}

module.exports = { currentAttempt, makeAttempt, trackAttempt, receiptOf, estimateCost, identifier };
