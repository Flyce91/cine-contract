'use strict';
/* Muse 2026-12-25 二期最小单测：备份轮转/节流、冷却判定、inbox 聚合、凭据损坏停写。
 * 运行：node test_phase2_resilience.js（零依赖，临时目录自清理） */
var fs = require('fs'); var os = require('os'); var path = require('path');
var R = require('./resilience');
var Cred = require('./credential-store');
var pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; console.log('ok - ' + name); } else { fail++; console.log('FAIL - ' + name); } }

var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cine-phase2-'));
try {
  /* 备份：首备、节流、rev 跨阈值、轮转封顶、权限 */
  var stateFile = path.join(dir, 'state.json');
  var bakDir = path.join(dir, 'backups');
  fs.writeFileSync(stateFile, JSON.stringify({ __rev: 1 }));
  var t0 = Date.now();
  var b1 = R.maybeBackupFile({ file: stateFile, backupDir: bakDir, prefix: 'state', rev: 1, lastAt: 0, lastRev: 0, keep: 3, now: t0 });
  ok(b1.made && fs.existsSync(b1.path), 'backup first made');
  ok((fs.statSync(bakDir).mode & 0o777) === 0o700, 'backup dir 0700');
  ok((fs.statSync(b1.path).mode & 0o777) === 0o600, 'backup file 0600');
  var b2 = R.maybeBackupFile({ file: stateFile, backupDir: bakDir, prefix: 'state', rev: 2, lastAt: b1.at, lastRev: 1, keep: 3, now: t0 + 60000 });
  ok(!b2.made, 'backup throttled within 10min');
  var b3 = R.maybeBackupFile({ file: stateFile, backupDir: bakDir, prefix: 'state', rev: 500, lastAt: b1.at, lastRev: 1, keep: 3, now: t0 + 60000 });
  ok(b3.made, 'backup on rev threshold');
  for (var i = 0; i < 5; i++) {
    R.maybeBackupFile({ file: stateFile, backupDir: bakDir, prefix: 'state', rev: 1000 + i, force: true, keep: 3, now: t0 + (i + 2) * 60000 });
  }
  ok(fs.readdirSync(bakDir).filter(function (n) { return n.indexOf('state-') === 0; }).length === 3, 'backup rotation keep=3');
  ok(!R.maybeBackupFile({ file: path.join(dir, 'nope.json'), backupDir: bakDir, prefix: 'x', force: true }).made, 'backup missing source no-op');

  /* fsync 原子写 */
  var wf = path.join(dir, 'w.json');
  R.writeFileAtomicSync(wf, '{"a":1}', 0o600);
  ok(fs.readFileSync(wf, 'utf8') === '{"a":1}' && (fs.statSync(wf).mode & 0o777) === 0o600, 'atomic write + mode');

  /* 冷却判定 */
  ok(R.cooldownMsFor('RATE_LIMITED') === 30 * 60000 && R.cooldownMsFor('AUTH') === 2 * 3600000 && R.cooldownMsFor('EXPIRED') === 0, 'cooldown durations');
  ok(R.shouldCooldown('RATE_LIMITED', '操作太频繁') && !R.shouldCooldown('RATE_LIMITED', '10008 任务已存在') && !R.shouldCooldown('EXPIRED', '分享已失效'), 'shouldCooldown guards 10008');
  var cd = { code: 'AUTH', setAt: t0, until: t0 + 2 * 3600000, reason: 'x' };
  ok(R.cooldownDecision(cd, t0 + 1000, '').active, 'auth cooldown active');
  ok(R.cooldownDecision(cd, t0 + 1000, new Date(t0 + 500).toISOString()).clearedByCredential, 'auth cooldown cleared by newer credential');
  ok(!R.cooldownDecision(cd, t0 + 1000, new Date(t0 - 500).toISOString()).clearedByCredential, 'old credential does not clear');
  var cdR = { code: 'RATE_LIMITED', setAt: t0, until: t0 + 1800000 };
  ok(R.cooldownDecision(cdR, t0 + 1000, new Date(t0 + 500).toISOString()).active, 'rate cooldown not cleared by credential');
  ok(R.cooldownDecision(cdR, t0 + 1800001, '').expired, 'cooldown expires');

  /* inbox 聚合 */
  var now = t0;
  var inbox = R.buildInbox({
    now: now,
    state: {
      subscriptions: [
        { id: 's1', title: '光阴之外', requeueTries: 6, staging: { sink: 'quark', episodes: [54] }, lastCheck: new Date(now - 3600000).toISOString() },
        { id: 's2', title: '仙逆', requeueTries: 0 }
      ],
      qualityPending: [{ key: 'k1', subId: 's1', title: 'x', state: 'missing', attempts: 8, files: [{ name: 'S01E54.mp4' }], at: new Date(now - 2 * 3600000).toISOString() }],
      hiresPending: { fp1: { subTitle: '仙逆', episodes: [173], resolution: '1080p', at: now - 3 * 3600000 } },
      wanted: [{ id: 'w1', title: '某剧', status: 'needs_identity', candidates: [{}, {}], createdAt: new Date(now - 4 * 3600000).toISOString() },
               { id: 'w2', title: '另一部', status: 'active', createdAt: new Date(now).toISOString() }],
      relayJobs: [
        { id: 'r1', name: '173 4K.mkv', dstDir: '/TV', state: 'failed', error: 'boom', at: new Date(now - 5 * 3600000).toISOString() },
        { id: 'r2', name: '173 4K.mkv', dstDir: '/TV', state: 'failed', error: 'boom2', at: new Date(now - 6 * 3600000).toISOString() },
        { id: 'r3', name: 'old.mkv', dstDir: '/TV', state: 'failed', error: 'old', at: new Date(now - 60 * 24 * 3600000).toISOString() }
      ]
    },
    jobs: [
      { id: 'j1', title: '任务A', status: 'interrupted', updatedAt: new Date(now - 3600000).toISOString() },
      { id: 'j2', title: '任务B', status: 'succeeded', updatedAt: new Date(now).toISOString() }
    ]
  });
  var types = inbox.items.map(function (i) { return i.type; });
  ok(types.indexOf('quality_pending') >= 0 && types.indexOf('hires_pending') >= 0
    && types.indexOf('wanted_needs_identity') >= 0 && types.indexOf('relay_failed') >= 0
    && types.indexOf('job_interrupted') >= 0 && types.indexOf('requeue_gaveup') >= 0, 'inbox all types present');
  ok(inbox.counts.relay_failed_total === 3 && inbox.counts.relay_failed === 1, 'inbox relay window+dedupe, total kept');
  ok(inbox.items[0].ageMs >= inbox.items[inbox.items.length - 1].ageMs, 'inbox sorted by age desc');
  var q = inbox.items.filter(function (i) { return i.type === 'quality_pending'; })[0];
  ok(q.title === '光阴之外' && q.episodes[0] === 54 && !!q.action, 'inbox quality title/ep/action');
  ok(!JSON.stringify(inbox).match(/cookie|sendKey|token/i), 'inbox no secret fields');

  /* 凭据损坏停写：不静默清零 */
  var credFile = path.join(dir, 'credentials.json');
  fs.writeFileSync(credFile, '{broken json');
  var store = Cred.createStore({ file: credFile });
  var threw = false;
  try { store.set('115', { kind: 'cookie', secret: { cookie: 'x=1' } }); } catch (e) { threw = e.code === 'CREDENTIAL_STORE_CORRUPT'; }
  ok(threw, 'credential corrupt set throws');
  ok(fs.readFileSync(credFile, 'utf8') === '{broken json', 'credential corrupt file untouched');
  ok(Array.isArray(store.summaries()), 'credential summaries still readable when corrupt');
  fs.writeFileSync(credFile, JSON.stringify({ version: 1, brands: {} }));
  store.set('115', { kind: 'cookie', secret: { cookie: 'x=1' } });
  ok(store.get('115') && (fs.statSync(credFile).mode & 0o777) === 0o600, 'credential normal set + 0600');
} finally {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
}
console.log(pass + '/' + (pass + fail) + ' passed');
process.exit(fail ? 1 : 0);
