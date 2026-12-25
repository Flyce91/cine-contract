/* Muse 2026-12-25 落盘死循环修复回归测试（梦魇绝镇自测） */
'use strict';
var assert = require('assert');
var Orch = require('./orchestrate.js');
var Subs = require('./subscriptions.js');
var pass = 0, fail = 0;
function T(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' → ' + (e && e.message || e)); }
}

T('已探盘 115 整包优先于高质量档磁力', function () {
  var order = Orch.orderForSweep([
    { drive: 'magnet', cover: 6, qualityTier: 3 },
    { drive: '115', cover: 10, qualityTier: 2 }
  ]);
  assert.deepStrictEqual(order, [1, 0]);
});

T('115 非4K档不越过磁力（质量门不放宽）', function () {
  var order = Orch.orderForSweep([
    { drive: '115', cover: 10, qualityTier: 0 },
    { drive: 'magnet', cover: 6, qualityTier: 2 }
  ]);
  assert.deepStrictEqual(order, [1, 0]);
});

T('连续3轮零进展进 humanNeeded（待办+推送）', function () {
  var v = Subs.threeWayVerdict({
    authorityTotal: 40, collected: [], diskEps: [], seasonMap: [10, 10, 10, 10],
    noProgressRounds: 3, now: Date.now()
  });
  assert.strictEqual(v.humanNeeded, true);
  assert.ok(v.reasons.some(function (r) { return r.indexOf('landing_no_progress') === 0; }));
});

T('零进展未满3轮不打扰', function () {
  var v = Subs.threeWayVerdict({
    authorityTotal: 40, collected: [], diskEps: [], seasonMap: [10, 10, 10, 10],
    noProgressRounds: 2, now: Date.now()
  });
  assert.strictEqual(v.humanNeeded, false);
});

if (fail) { console.log('FAILED ' + fail + ' / ' + (pass + fail)); process.exit(1); }
console.log('PASS ' + pass + ' cases');
