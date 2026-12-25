'use strict';
var assert = require('assert');
var fs = require('fs');
var path = require('path');
var vm = require('vm');
var source = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
var snapshotCode = source.slice(source.indexOf('function qqLoginSnapshot()'), source.indexOf('function napcatMessageText(ev)'));
var autoCode = source.slice(source.indexOf('var qqAutoState = '), source.indexOf('setTimeout(function () { qqAutoRelogin();'));
var routeStart = source.indexOf("  if (p === '/api/qq/quick-login' && method === 'POST')");
var routeEnd = source.indexOf('  /* 二维码渲染库', routeStart);
var routeCode = 'async function quickRoute(req) { var p="/api/qq/quick-login", method="POST", res={};\n'
  + source.slice(routeStart, routeEnd) + '\n}';
var eventStart = source.indexOf("  if (p === '/api/napcat/event' && method === 'POST')", source.indexOf('function route('));
var eventEnd = source.indexOf("  if (p === '/api/napcat/inbox'", eventStart);
var eventCode = 'async function eventRoute(req) { var p="/api/napcat/event", method="POST", res={};\n'
  + source.slice(eventStart, eventEnd) + '\n}';
var passed = 0;
function harness() {
  var saved = {}, logs = [], online = false, calls = 0, loginCalls = 0;
  var c = {
    Promise: Promise, Date: Date, Object: Object, Math: Math, Number: Number, JSON: JSON,
    str: function (s) { return String(s || ''); }, now: function () { return '2026-12-20T03:00:00.000Z'; },
    napcatLoginState: function () { return Promise.resolve({ reachable: true, loggedIn: true }); },
    napcatStatus: function () { calls++; return Promise.resolve({ reachable: true, online: online, userId: '123' }); },
    napcatQuickLoginAccounts: function () { return Promise.resolve(['123']); },
    napcatWebuiApi: function () { loginCalls++; return Promise.resolve({ code: 0 }); },
    qqHealthSnapshot: function () { return { count: 0, today: 0 }; },
    cfgGet: function (k, d) { return d; }, ensureData: function () {}, DATA_DIR: '/data', path: path,
    audit: function (kind, detail, meta) { logs.push({ kind: kind, detail: detail, meta: meta }); },
    notifyHumanNeeded: function () { return Promise.resolve(); }, /* Muse 2026-12-25 二期：扫码推送桩 */
    clientIp: function () { return '127.0.0.1'; }, isPrivateIp: function () { return true; },
    readBody: function () { return Promise.resolve({ uin: '123' }); },
    napcatMessageText: function () { return 'no-share'; }, napcatExtractLinks: function () { return []; },
    json: function (res, status, obj) { return obj; }, setTimeout: function (fn) { fn(); },
    fs: {
      readFileSync: function (p) { if (!saved[p]) throw Error('missing'); return saved[p]; },
      writeFileSync: function (p, text) { saved[p] = text; },
      renameSync: function (a, b) { saved[b] = saved[a]; delete saved[a]; }
    }
  };
  vm.createContext(c); vm.runInContext(snapshotCode + '\n' + autoCode + '\n' + routeCode + '\n' + eventCode, c);
  return { c: c, logs: logs, saved: saved, setOnline: function (v) { online = v; },
    statusCalls: function () { return calls; }, loginCalls: function () { return loginCalls; } };
}
async function test(name, fn) { await fn(); passed++; console.log('  ok ' + passed + '. ' + name); }
(async function () {
  await test('WebUI 残留登录态不把离线接收端标成正常', async function () {
    var h = harness(), r = await h.c.qqLoginSnapshot();
    assert.strictEqual(r.loggedIn, true); assert.strictEqual(r.level, 'warn');
    assert.strictEqual(r.onebot.receiveState, 'offline');
  });
  await test('OneBot 真实在线时登录与接收状态一致', async function () {
    var h = harness(); h.setOnline(true);
    h.c.napcatLoginState = function () { return Promise.resolve({ reachable: true, loggedIn: false }); };
    var r = await h.c.qqLoginSnapshot();
    assert.strictEqual(r.loggedIn, true); assert.strictEqual(r.level, 'ok');
  });
  await test('快捷登录返回 Success 但接收离线时仍然失败', async function () {
    var h = harness(), r = await h.c.quickRoute({});
    assert.strictEqual(r.ok, false); assert.match(r.error, /接收端仍未上线/);
    assert.strictEqual(h.statusCalls(), 12, '11 次轮询 + 1 次最终快照');
  });
  await test('QQ Is Logined 不能掩盖接收离线', async function () {
    var h = harness(); h.c.napcatWebuiApi = function () { return Promise.reject(Error('QQ Is Logined')); };
    var r = await h.c.quickRoute({});
    assert.strictEqual(r.ok, false); assert.match(r.error, /登录标志.*接收端离线/);
    assert.strictEqual(h.logs[0].meta.ok, false);
  });
  await test('快捷登录需要真实接收上线才报成功', async function () {
    var h = harness(); h.setOnline(true); var r = await h.c.quickRoute({});
    assert.strictEqual(r.ok, true); assert.strictEqual(r.error, '');
    assert.match(h.logs[0].detail, /接收端已恢复在线/);
  });
  await test('自动恢复不会被 WebUI 旧登录态跳过且单次断线最多尝试三次', async function () {
    var h = harness();
    for (var i = 0; i < 5; i++) { h.c.qqAutoState.lastAt = 0; await h.c.qqAutoRelogin(); }
    assert.strictEqual(h.loginCalls(), 3); assert.strictEqual(h.c.qqAutoState.tries, 3);
    assert.strictEqual(h.c.qqAutoState.busy, false);
    assert.strictEqual(h.logs.filter(function (l) { return /自动恢复已尝试 3 次/.test(l.detail); }).length, 1);
    assert.ok(h.logs.every(function (l) { return l.meta.ok === false; }));
  });
  await test('接收恢复后清除重试次数，下一次掉线可重试', async function () {
    var h = harness(); h.c.qqAutoState.tries = 3; h.setOnline(true); await h.c.qqAutoRelogin();
    assert.strictEqual(h.c.qqAutoState.tries, 0);
    h.setOnline(false); h.c.qqAutoState.lastAt = 0; await h.c.qqAutoRelogin();
    assert.strictEqual(h.loginCalls(), 1);
  });
  await test('没有快捷账号时记录扫码原因且不反复刷审计', async function () {
    var h = harness(); h.c.napcatQuickLoginAccounts = function () { return Promise.resolve([]); };
    await h.c.qqAutoRelogin(); h.c.qqAutoState.lastAt = 0; await h.c.qqAutoRelogin();
    assert.strictEqual(h.loginCalls(), 0); assert.strictEqual(h.logs.length, 1);
    assert.match(h.logs[0].detail, /需要扫码登录/);
  });
  await test('普通消息和心跳持久化接收证据，诊断文件不包含消息或账号', async function () {
    var h = harness();
    h.c.qqReceiveRecord({ post_type: 'message', raw_message: 'private-content', user_id: '999' });
    h.c.qqReceiveRecord({ post_type: 'message' }, 0);
    h.c.qqReceiveRecord({ post_type: 'meta_event', meta_event_type: 'heartbeat' });
    h.c.qqReceiveRecord({ post_type: 'message' }, 2);
    var st = h.c.qqReceiveSnapshot();
    assert.strictEqual(st.events, 2); assert.strictEqual(st.messages, 1);
    assert.strictEqual(st.heartbeats, 1); assert.strictEqual(st.linkedMessages, 1);
    assert.strictEqual(st.lastMessageAt, '2026-12-20T03:00:00.000Z');
    var text = h.saved[path.join('/data', 'qq-receive.json')];
    assert.ok(!/private-content|999|raw_message|user_id/.test(text));
    h.c.qqReceiveState = null;
    assert.strictEqual(h.c.qqReceiveSnapshot().events, 2, '重启后保留接收证据');
    var r = await h.c.qqLoginSnapshot(); assert.strictEqual(r.receive.heartbeats, 1);
  });
  await test('真实 webhook 的非链接消息与心跳在返回 ignored 前记录接收', async function () {
    var h = harness();
    h.c.readBody = function () { return Promise.resolve({ post_type: 'message', raw_message: 'ordinary-message' }); };
    var r = await h.c.eventRoute({}); assert.strictEqual(r.ignored, 'no-link');
    assert.strictEqual(h.c.qqReceiveSnapshot().messages, 1);
    h.c.readBody = function () { return Promise.resolve({ post_type: 'meta_event', meta_event_type: 'heartbeat' }); };
    r = await h.c.eventRoute({}); assert.strictEqual(r.ignored, 'non-message');
    assert.strictEqual(h.c.qqReceiveSnapshot().heartbeats, 1);
    assert.strictEqual(h.c.qqReceiveSnapshot().events, 2);
  });
  console.log('qq_receive: ' + passed + ' passed, 0 failed');
})().catch(function (e) { console.error(e && e.stack || e); process.exit(1); });
