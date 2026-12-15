'use strict';

// Estimate conservatively from a simple, unambiguous built-in price table.
// The current gateway protocols do not expose a contracted job-to-charge ID
// join. Never infer a charge, including zero, from status or model rates.
function estimateCost(task, model) {
  const pricing = model.pricing || '';
  if (!['text', 'image'].includes(task.mode) || !Number.isSafeInteger(task.duration) || task.duration <= 0 ||
      !/\/秒\s*$/.test(pricing)) return null;
  const rows = pricing.split('·').map((part) => /^\s*(?:(\d{3,4}P|\d{1,2}K)\s+)?¥(\d{1,6})(?:\.(\d{1,6}))?\s*(?:\/秒)?\s*$/i.exec(part));
  if (rows.some((row) => !row)) return null; // Token/output/audio fees or notes are not flat rates.
  const target = String(task.resolution).toUpperCase();
  const rates = rows.filter((row) => (row[1] || model.resolutions[0]).toUpperCase() === target);
  if (rates.length !== 1) return null;
  const [, , units, fractional] = rates[0];
  const rate = Number(units) * 1_000_000 + Number((fractional || '').padEnd(6, '0'));
  const amount = rate * task.duration;
  return Number.isSafeInteger(amount) ? amount : null;
}

if (typeof module === 'object' && module.exports) module.exports = { estimateCost };
else window.studioEstimateCost = estimateCost;
