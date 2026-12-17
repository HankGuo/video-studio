'use strict';

const base = require('./base');
const tokendance = require('./tokendance');
const comfyui = require('./comfyui');
const registry = require('./registry');

module.exports = {
  ...base,
  ...tokendance,
  ...comfyui,
  ...registry,
};
