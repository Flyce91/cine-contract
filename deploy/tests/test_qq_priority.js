/**
 * QQ 群候选辅助排序单测：同画质档内 115 直存优先，QQ 加成只排同优先级候选。
 *
 * 口径：115 直存优先于磁力、电驴、夸克。QQ 消息是辅助来源，在盘优先级相同时加权；
 * 落盘仍按链接本身的盘走——115 链接仍 115 直存、磁力仍走 115 离线，
 * 4K 硬闸 / 黑名单 / 预筛 / 探盘 / 夸克 10GB 全部照旧逐候选跑，一条都不绕过。
 */
'use strict';

var assert = require('assert');
var Orch = require('./orchestrate.js');
var Save = require('./save/index.js');

var pass = 0, fail = 0;
function T(name, fn) {
  try { fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' → ' + (e && e.message || e)); }
}

T('同画质档 115 直存先于 QQ 磁力/夸克，QQ 加成不能越过主盘', function () {
  var order = Orch.orderForSweep([
    { drive: '115', cover: 20, qualityTier: 1 },
    { drive: 'quark', cover: 30, qualityTier: 1, qq: true },
    { drive: 'magnet', cover: 2, qualityTier: 1, qq: true }
  ]);
  assert.deepStrictEqual(order, [0, 2, 1]);
});

T('高质量档优先于 115 来源偏好', function () {
  var order = Orch.orderForSweep([
    { drive: '115', cover: 20, qualityTier: 0 },
    { drive: 'quark', cover: 1, qualityTier: 3, qq: true },
    { drive: 'magnet', cover: 2, qualityTier: 2 }
  ]);
  assert.deepStrictEqual(order, [1, 2, 0]);
});

T('普通磁力排在 QQ 夸克之前，QQ 标签不能越过 provider rank', function () {
  var order = Orch.orderForSweep([
    { drive: 'quark', cover: 20, qq: true },
    { drive: 'magnet', cover: 1 }
  ]);
  assert.deepStrictEqual(order, [1, 0]);
});

T('多个同档 QQ 候选内部仍按盘优先级/覆盖数排', function () {
  var order = Orch.orderForSweep([
    { drive: 'quark', cover: 5, qq: true, qualityTier: 1 },
    { drive: '115', cover: 2, qq: true, qualityTier: 1 }
  ]);
  assert.deepStrictEqual(order, [1, 0]);
});

T('同档没有 QQ 候选时顺序与旧版一致（零回归）', function () {
  var order = Orch.orderForSweep([
    { drive: 'quark', cover: 30, qualityTier: 1 },
    { drive: '115', cover: 1, qualityTier: 1 }
  ]);
  assert.deepStrictEqual(order, [1, 0]);
});

T('同盘内 QQ 候选仍排在普通候选之前', function () {
  var order = Orch.orderForSweep([
    { drive: 'magnet', cover: 8 },
    { drive: 'magnet', cover: 1, qq: true }
  ]);
  assert.deepStrictEqual(order, [1, 0]);
});

T('落盘层普通 115 先于 QQ 夸克', function () {
  var ranked = Save.rankCandidates([
    { url: 'https://pan.quark.cn/s/aaa', title: 'X', _qq: true },
    { url: 'https://115cdn.com/s/bbb', title: 'Y 4K' }
  ], { quark: {}, '115': {} });
  assert.strictEqual(ranked[0].url, 'https://115cdn.com/s/bbb');
});

T('落盘层普通磁力先于 QQ 夸克', function () {
  var magnet = 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567';
  var ranked = Save.rankCandidates([
    { url: 'https://pan.quark.cn/s/aaa', _qq: true },
    { url: magnet }
  ], { quark: {}, '115': {} });
  assert.strictEqual(ranked[0].url, magnet);
});

T('落盘层同 115 内 QQ 优先，其余保留原序', function () {
  var candidates = [
    { url: 'https://115cdn.com/s/aaa' },
    { url: 'https://115cdn.com/s/bbb', _qq: true },
    { url: 'https://115cdn.com/s/ccc' },
    { url: 'https://115cdn.com/s/ddd', _qq: true }
  ];
  assert.deepStrictEqual(Save.rankCandidates(candidates, { '115': {} }),
    [candidates[1], candidates[3], candidates[0], candidates[2]]);
});

T('落盘层离线链仍按磁力、电驴、夸克排序，QQ 电驴不能越过磁力', function () {
  var candidates = [
    { url: 'https://pan.quark.cn/s/aaa', _qq: true },
    { url: 'ed2k://|file|video.mkv|123456|0123456789abcdef0123456789abcdef|/', _qq: true },
    { url: 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567' },
    { url: 'https://115cdn.com/s/bbb' }
  ];
  assert.deepStrictEqual(Save.rankCandidates(candidates, { quark: {}, '115': {} }),
    [candidates[3], candidates[2], candidates[1], candidates[0]]);
});

if (fail) { console.log('FAILED ' + fail + ' / ' + (pass + fail)); process.exit(1); }
console.log('PASS ' + pass + ' cases');
