'use strict';
var assert = require('assert');
var fs = require('fs');
var path = require('path');
var Policy = require('../notify-policy.js');

assert.strictEqual(Policy.allowed('landed'), true);
assert.strictEqual(Policy.allowed('manual'), true);
assert.strictEqual(Policy.allowed('', 'saved|TV/动漫/光阴之外 (2025)|E54.mkv'), true);
assert.strictEqual(Policy.allowed('', 'human|reconcile|sub1'), true);

[
  'sweep|search-tick|1|0|0', 'air-wait|sub1|54', 'taskcut|quark|12GB',
  'quarkcut|title:12', 'hires|fingerprint', 'share|title:file',
  'sub-watchdog|2026-12-26', 'boot-test-20261225', ''
].forEach(function (key) {
  assert.strictEqual(Policy.allowed('', key), false, key || '(empty)');
});
['digest', 'task', 'auto', 'variety', 'deploy', 'info', 'warning'].forEach(function (category) {
  assert.strictEqual(Policy.allowed(category, 'saved|must-not-override'), false, category);
});

var server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
assert.ok(server.indexOf("sendNotifyOnce('saved|'") >= 0);
assert.ok(server.indexOf("'landed')") >= 0);
assert.ok(server.indexOf("sendNotifyOnce('human|' + key") >= 0);
assert.ok(server.indexOf("'manual')") >= 0);
assert.ok(server.indexOf('NotifyPolicy.allowed(category, key)') >= 0);
assert.ok(server.indexOf('function sendNotify(title, content, category)') >= 0);

console.log('notify_policy: 8 passed, 0 failed');
