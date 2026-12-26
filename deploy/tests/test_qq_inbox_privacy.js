'use strict';
var assert = require('assert');
var fs = require('fs');
var path = require('path');
var vm = require('vm');
var source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
function sliceFn(name, nextName) {
  return source.slice(source.indexOf('function ' + name), source.indexOf('function ' + nextName));
}
var code = [
  sliceFn('napcatPasscode(text)', 'qqTitleFromText(text)'),
  sliceFn('qqTitleFromText(text)', 'napcatLinkHint(text, url)'),
  sliceFn('napcatLinkHint(text, url)', 'qqMatchSubs(text)'),
  sliceFn('napcatSanitizeRecord(rec)', 'napcatInboxRead(limit)'),
  sliceFn('napcatInboxRead(limit)', 'napcatInboxAppend(rec)'),
  sliceFn('napcatInboxAppend(rec)', 'napcatInboxTrim()'),
  sliceFn('napcatInboxTrim()', 'napcatInboxHtml()')
].join('\n');
var saved = {};
var c = {
  console: console, Date: Date, JSON: JSON, Math: Math, Number: Number, String: String,
  str: function (v) { return v == null ? '' : String(v); },
  ensureData: function () {},
  napcatInboxPath: function () { return '/data/napcat-inbox.jsonl'; },
  NAPCAT_INBOX_DAYS: 30, NAPCAT_INBOX_MAX: 3000, NAPCAT_INBOX_KEEP: 500,
  fs: {
    readFileSync: function (p) { if (!(p in saved)) throw Error('missing'); return saved[p]; },
    appendFileSync: function (p, text) { saved[p] = (saved[p] || '') + text; },
    statSync: function (p) { return { size: Buffer.byteLength(saved[p] || '') }; },
    writeFileSync: function (p, text) { saved[p] = text; },
    renameSync: function (a, b) { saved[b] = saved[a]; delete saved[a]; }
  },
  Buffer: Buffer
};
vm.createContext(c);
vm.runInContext(code, c);

var nowIso = new Date().toISOString();
var old = {
  id: 'nc1', url: 'https://115cdn.com/s/abc123', kind: '115', passcode: '',
  group_id: 123456, sender_id: 999, sender_name: '某人',
  text: '光阴之外 第54集 4K https://115cdn.com/s/abc123 提取码 ab12 这是聊天内容',
  hint: '光阴之外 第54集 4K', t: nowIso, src: 'qq'
};
var clean = c.napcatSanitizeRecord(old);
assert.deepStrictEqual(Object.keys(clean).sort(), ['hint', 'id', 'kind', 'passcode', 'src', 't', 'title', 'url']);
assert.strictEqual(clean.passcode, 'ab12');
assert.ok(clean.title.indexOf('光阴之外') >= 0);
assert.ok(!/某人|999|123456|聊天内容/.test(JSON.stringify(clean)));

saved['/data/napcat-inbox.jsonl'] = JSON.stringify(old) + '\n';
var read = c.napcatInboxRead(10);
assert.strictEqual(read.length, 1);
assert.ok(!('text' in read[0]) && !('sender_id' in read[0]) && !('group_id' in read[0]));

var trim = c.napcatInboxTrim();
assert.strictEqual(trim.changed, true);
assert.ok(!/某人|999|123456|聊天内容|"text"|sender|group_id/.test(saved['/data/napcat-inbox.jsonl']));

c.napcatInboxAppend(Object.assign({}, old, { id: 'nc2', url: 'https://pan.quark.cn/s/def456', kind: 'quark' }));
var lines = saved['/data/napcat-inbox.jsonl'].trim().split('\n').map(JSON.parse);
assert.strictEqual(lines.length, 2);
lines.forEach(function (r) {
  assert.ok(!('text' in r) && !('sender_name' in r) && !('sender_id' in r) && !('group_id' in r));
});
assert.ok(source.indexOf('sender_name:') < 0 && source.indexOf('group_id: ev.group_id') < 0);
console.log('qq_inbox_privacy: 5 passed, 0 failed');
