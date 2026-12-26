'use strict';
/**
 * v0.31.36：夸克搬运中 QQ 115 并行抢占单测。
 * 口径：只监听 QQ 的 115；夸克不停作保险，115 回读确认落盘后才取消夸克
 * （终态 superseded，不算失败）；115 失败/取消失败都不删文件、夸克照旧搬；
 * 同一链接 claim 去重，重复触发不重复转存。
 */
var assert = require('assert');
function req(name) {
  try { return require('./' + name); } catch (e) { return require('../' + name); }
}
var Preempt = req('qq115-preempt.js');
var Subs = req('subscriptions.js');
var Logic = req('searchlogic.js');

var pass = 0, fail = 0;
function T(name, fn) {
  return Promise.resolve().then(fn).then(function () {
    pass++; console.log('  ok  ' + name);
  }).catch(function (e) {
    fail++; console.log('  FAIL ' + name + ' → ' + (e && e.stack || e));
  });
}

function stagingSub(over) {
  var sub = {
    id: 'sub1', title: '光阴之外', kind: 'series', season: 1, status: 'active',
    principalSink: '115', principalDir: 'TV/动漫/光阴之外 (2025)',
    collected: Array.from({ length: 53 }, function (_, i) { return i + 1; }),
    missingEpisodes: [54], authorityTotal: 54, startEpisode: 1,
    staging: { sink: 'quark', dir: 'TV/动漫/光阴之外 (2025)', at: new Date().toISOString(),
      files: 1, episodes: [54], fileNames: ['S01E54.4K.HQ.mp4'] },
    relayState: 'pending'
  };
  return Object.assign(sub, over || {});
}
function qq115(over) {
  return Object.assign({
    title: '光阴之外 S01E54 2160p', drive: '115', brand: '115', _qq: true,
    source: 'QQ群', url: 'https://115.com/s/qq115ep54', passcode: '',
    resolution: '2160p'
  }, over || {});
}
function inspectDeps(candidates) {
  return {
    parseEpisode: Logic.parseEpisode,
    search: function () { return Promise.resolve(candidates); },
    probeShare: function () {
      return Promise.resolve({ ok: true, sampled: 1, totalGB: 3,
        files: [{ name: 'S01E54.2160p.mp4', sizeBytes: 3200000000 }],
        epFiles: [{ name: 'S01E54.2160p.mp4', ep: 54, sizeBytes: 3200000000 }] });
    },
    pickEpisodes: function (pr, targets) {
      var picks = (pr.epFiles || []).filter(function (f) { return targets.indexOf(f.ep) >= 0; });
      return { picks: picks, note: 'test picks ' + picks.length };
    },
    onlyNamesFor: function (picks) { return picks.map(function (f) { return f.name; }); },
    resolutionOf: function (name) { return /2160|4k/i.test(String(name)) ? '2160p' : ''; },
    audit: function () {}
  };
}

var chain = Promise.resolve();
function queue(name, fn) { chain = chain.then(function () { return T(name, fn); }); }

queue('QQ115 绕过 10 分钟保护期生成抢占动作', function () {
  return Subs.inspectOne(stagingSub(), inspectDeps([qq115()])).then(function (r) {
    assert.strictEqual(r.actions.length, 1, JSON.stringify(r.actions));
    assert.strictEqual(r.actions[0].qq115Preempt, true);
    assert.deepStrictEqual(r.actions[0].qq115PreemptEpisodes, [54]);
    assert.deepStrictEqual(r.actions[0].episodes, [54]);
  });
});

queue('非 QQ 的 115 不绕过保护期', function () {
  var c = qq115(); delete c._qq; c.source = '站点:教父';
  return Subs.inspectOne(stagingSub(), inspectDeps([c])).then(function (r) {
    assert.strictEqual(r.actions.length, 0);
  });
});

queue('QQ 夸克/磁力不绕过保护期（只监听 QQ 的 115）', function () {
  var c = qq115({ drive: 'quark', brand: 'quark', url: 'https://pan.quark.cn/s/qqquark54' });
  return Subs.inspectOne(stagingSub(), inspectDeps([c])).then(function (r) {
    assert.strictEqual(r.actions.length, 0);
  });
});

queue('暂存盘不是夸克或搬运已结束时不标记抢占', function () {
  assert.deepStrictEqual(Preempt.preemptEpisodes(stagingSub({ relayState: 'done' })), []);
  var sub = stagingSub();
  sub.staging = Object.assign({}, sub.staging, { sink: '115' });
  assert.deepStrictEqual(Preempt.preemptEpisodes(sub), []);
  assert.deepStrictEqual(Preempt.bypassEpisodes(stagingSub(), qq115(), [54]), [54]);
  assert.deepStrictEqual(Preempt.bypassEpisodes(stagingSub(), qq115({ _qq: false }), [54]), []);
});

queue('115 确认落盘判据复用 save 口径，失败/pending 不算确认', function () {
  var okRes = { ok: true, sink: '115', needsRelay: false,
    verification: { ok: true, matched: [{ name: 'S01E54.2160p.mp4' }] },
    files: [{ name: 'S01E54.2160p.mp4' }] };
  assert.deepStrictEqual(Preempt.confirmedEpisodes(okRes, [54]), [54]);
  assert.deepStrictEqual(Preempt.confirmedEpisodes(
    Object.assign({}, okRes, { ok: false, code: 'VERIFY_FAILED' }), [54]), []);
  assert.deepStrictEqual(Preempt.confirmedEpisodes(
    Object.assign({}, okRes, { pending: true }), [54]), []);
  assert.deepStrictEqual(Preempt.confirmedEpisodes(
    Object.assign({}, okRes, { verification: { ok: false }, files: [] }), [54]), []);
  assert.deepStrictEqual(Preempt.confirmedEpisodes(
    Object.assign({}, okRes, { sink: 'quark', needsRelay: true }), [54]), []);
});

queue('115 确认后取消夸克并标 superseded，staging 摘集收尾', function () {
  var sub = stagingSub();
  var jobs = [{ id: 'job54', name: 'S01E54.4K.HQ.mp4', from: 'quark',
    _subId: 'sub1', dstDir: '/115local/TV/动漫/光阴之外 (2025)', state: 'pending' }];
  var matched = Preempt.matchRelayJobs(jobs, { subId: 'sub1', episodes: [54],
    stagingEpisodes: [54], stagingFileNames: ['S01E54.4K.HQ.mp4'],
    targetDir: 'TV/动漫/光阴之外 (2025)' });
  assert.strictEqual(matched.length, 1);
  var out = Preempt.applySupersede(sub, jobs, { episodes: [54],
    cancelOkIds: ['job54'], cancelFailedIds: [], matchedIds: ['job54'],
    cleanAt: '2026-12-28T00:00:00.000Z', at: '2026-12-26T00:00:00.000Z' });
  assert.strictEqual(jobs[0].state, 'superseded');
  assert.deepStrictEqual(out.superseded, ['job54']);
  assert.deepStrictEqual(sub.staging.episodes, []);
  assert.strictEqual(sub.relayState, 'done');
  assert.strictEqual(sub.staging.cleanAt, '2026-12-28T00:00:00.000Z');
});

queue('staging 还有其他集时只摘抢占集，不整清', function () {
  var sub = stagingSub();
  sub.staging.episodes = [54, 55];
  sub.staging.fileNames = ['S01E54.4K.HQ.mp4', 'S01E55.4K.HQ.mp4'];
  var jobs = [
    { id: 'job54', name: 'S01E54.4K.HQ.mp4', from: 'quark', _subId: 'sub1', state: 'pending' },
    { id: 'job55', name: 'S01E55.4K.HQ.mp4', from: 'quark', _subId: 'sub1', state: 'pending' }
  ];
  var out = Preempt.applySupersede(sub, jobs, { episodes: [54],
    cancelOkIds: ['job54'], cancelFailedIds: [], matchedIds: ['job54'] });
  assert.strictEqual(jobs[0].state, 'superseded');
  assert.strictEqual(jobs[1].state, 'pending');
  assert.deepStrictEqual(sub.staging.episodes, [55]);
  assert.strictEqual(sub.relayState, 'pending');
  assert.deepStrictEqual(out.remainingEpisodes, [55]);
});

queue('115 失败不动夸克：不确认就不取消、不改 staging', function () {
  var sub = stagingSub();
  var jobs = [{ id: 'job54', name: 'S01E54.4K.HQ.mp4', from: 'quark',
    _subId: 'sub1', state: 'pending' }];
  var confirmed = Preempt.confirmedEpisodes(
    { ok: false, sink: '115', code: 'VERIFY_FAILED', files: [] }, [54]);
  assert.deepStrictEqual(confirmed, []);
  /* 上层只在 confirmed 非空时才 settle；这里验证状态原样保留 */
  assert.strictEqual(jobs[0].state, 'pending');
  assert.deepStrictEqual(sub.staging.episodes, [54]);
  assert.strictEqual(sub.relayState, 'pending');
});

queue('取消失败不删文件：任务保持 pending，staging 保留待补搬对账', function () {
  var sub = stagingSub();
  var jobs = [{ id: 'job54', name: 'S01E54.4K.HQ.mp4', from: 'quark',
    _subId: 'sub1', state: 'pending' }];
  var out = Preempt.applySupersede(sub, jobs, { episodes: [54],
    cancelOkIds: [], cancelFailedIds: ['job54'], matchedIds: ['job54'] });
  assert.strictEqual(jobs[0].state, 'pending');
  assert.deepStrictEqual(out.superseded, []);
  assert.deepStrictEqual(sub.staging.episodes, [54]);
  assert.strictEqual(sub.relayState, 'pending');
  assert.deepStrictEqual(sub.staging.fileNames, ['S01E54.4K.HQ.mp4']);
});

queue('匹配不到任务不乱取消（归属/集号对不上）', function () {
  var jobs = [
    { id: 'other', name: 'S01E54.4K.HQ.mp4', from: 'quark', _subId: 'subX', state: 'pending' },
    { id: 'wrongep', name: 'S01E53.4K.HQ.mp4', from: 'quark', _subId: 'sub1', state: 'pending' },
    { id: 'done54', name: 'S01E54.4K.HQ.mp4', from: 'quark', _subId: 'sub1', state: 'done' }
  ];
  var matched = Preempt.matchRelayJobs(jobs, { subId: 'sub1', episodes: [54],
    stagingEpisodes: [54], stagingFileNames: ['S01E54.4K.HQ.mp4'],
    targetDir: 'TV/动漫/光阴之外 (2025)' });
  assert.deepStrictEqual(matched, []);
});

queue('重复触发幂等：同一链接 claim 24 小时内挡住，过期放行', function () {
  var key = Preempt.claimKey('sub1', [54], 'https://115.com/s/qq115ep54');
  var claims = {};
  claims[key] = { at: new Date(1000000).toISOString(), status: 'attempted',
    subId: 'sub1', episodes: [54] };
  assert.strictEqual(Preempt.claimBlocks(claims, key, 1000000 + 3600000), true);
  assert.strictEqual(Preempt.claimBlocks(claims, key, 1000000 + 25 * 3600000), false);
  assert.strictEqual(Preempt.pruneClaims(claims, 1000000 + 25 * 3600000), true);
  assert.deepStrictEqual(claims, {});
  /* 不同链接不互挡 */
  var key2 = Preempt.claimKey('sub1', [54], 'https://115.com/s/other54');
  assert.notStrictEqual(key, key2);
});

queue('文件名集号识别不误判年份/分辨率', function () {
  assert.strictEqual(Preempt.episodeFromName('S01E54.4K.HQ.mp4'), 54);
  assert.strictEqual(Preempt.episodeFromName('光阴之外 第54集 2160p.mkv'), 54);
  assert.strictEqual(Preempt.episodeFromName('01.mkv'), 1);
  assert.strictEqual(Preempt.episodeFromName('movie.2026.2160p.mkv'), 0);
});

chain.then(function () {
  console.log('\nqq115-preempt: ' + pass + ' passed, ' + fail + ' failed');
  if (fail) process.exit(1);
});
