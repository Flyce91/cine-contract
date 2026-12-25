/* 影契 · 提交浏览页自动重建（v0.30.1）
 * ---------------------------------------------------------------------------
 * 原设计：.git/hooks/post-commit 里调 python3 tools/gitpage.py 渲染 HTML。
 * 问题：能执行提交的容器（alpine/git）里只有 git、没有 python3，钩子末尾 || true
 *       把失败吞了，8300 上的页面自 2025-12-01 起就没再更新，v0.30.0 那次提交
 *       根本没出现在页面上。
 * 现在：钩子只做「纯 git 能做的事」——把最近提交（含 diff）导出成文本、打个标记；
 *       渲染交给本模块（跑在影契 node 服务里，每 60 秒看一次标记）。
 *       不新增容器、不依赖外网、不依赖 python。
 * ---------------------------------------------------------------------------
 * 钩子写出来的两个东西：
 *   <repo>/.git/gitview-new.txt    git log -10 -p --stat 的输出
 *   <repo>/.git/gitview-needed     标记文件，存在就说明有新提交待渲染
 * 本模块产出：
 *   <repo>/../gitview/.manifest.json   已渲染的提交清单（sha/标题/作者/时间）
 *   <repo>/../gitview/commit-<sha7>.html
 *   <repo>/../gitview/index.html
 * ==========================================================================*/
'use strict';

var fs = require('fs');
var path = require('path');

var REPO = __dirname;                              /* 容器内 /app/deploy */
var GITDIR = path.join(REPO, '.git');
var MARKER = path.join(GITDIR, 'gitview-needed');
var DUMP = path.join(GITDIR, 'gitview-new.txt');
var OUT = path.join(REPO, '..', 'gitview');        /* 容器内 /app/gitview */
var MANIFEST = path.join(OUT, '.manifest.json');
var TITLE = '影契 · cine-contract 代码仓库';

var MAX_PATCH_LINES = 3000;
var MAX_PATCH_CHARS = 300 * 1024;
var MAX_MANIFEST = 300;

/* ---------- 小工具 ---------- */

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function readText(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; }
}

function ensureDir(p) {
  try { fs.mkdirSync(p, { recursive: true }); } catch (e) { /* 已存在 */ }
}

function loadManifest() {
  var raw = readText(MANIFEST);
  if (!raw) return [];
  try {
    var arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}

/* git 的日期形如 "Thu Dec 10 14:37:14 2026 +0000"，JS 的 Date.parse 不一定认得，
 * 这里自己拆，换成 UTC 毫秒；认不出就返回 0（排到最后，不丢数据）。 */
var MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

function parseGitDate(s) {
  var m = /^[A-Za-z]{3} ([A-Za-z]{3}) (\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4}) ([+-]\d{4})$/.exec(String(s || '').trim());
  if (!m) return 0;
  var mo = MONTHS[m[1]];
  if (mo === undefined) return 0;
  var t = Date.UTC(Number(m[6]), mo, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
  var sign = m[7].charAt(0) === '-' ? -1 : 1;
  var off = sign * (Number(m[7].slice(1, 3)) * 60 + Number(m[7].slice(3, 5)));
  return t - off * 60000;
}

function saveManifest(list) {
  /* 同一 sha 只留一条；按提交时间倒序（时间认不出时保持原相对顺序） */
  var seen = {}, out = [];
  for (var i = 0; i < list.length; i++) {
    var x = list[i];
    if (!x || !x.sha || seen[x.sha]) continue;
    seen[x.sha] = 1;
    if (!x.ts) x.ts = parseGitDate(x.dt);
    out.push(x);
  }
  for (var j = 0; j < out.length; j++) out[j]._i = j;
  out.sort(function (a, b) {
    var d = (b.ts || 0) - (a.ts || 0);
    return d !== 0 ? d : (a._i - b._i);
  });
  for (var k = 0; k < out.length; k++) delete out[k]._i;
  if (out.length > MAX_MANIFEST) out = out.slice(0, MAX_MANIFEST);
  try { fs.writeFileSync(MANIFEST, JSON.stringify(out, null, 1), 'utf8'); } catch (e) { }
  return out;
}

/* ---------- 解析 git log -10 -p --stat 的输出 ---------- */

function parseDump(text) {
  var out = [];
  if (!text) return out;
  var re = /^commit ([0-9a-f]{40})$/gm;
  var marks = [], m;
  while ((m = re.exec(text)) !== null) marks.push({ sha: m[1], at: m.index, end: m.index + m[0].length });
  for (var i = 0; i < marks.length; i++) {
    var stop = (i + 1 < marks.length) ? marks[i + 1].at : text.length;
    out.push(parseOne(marks[i].sha, text.slice(marks[i].end, stop)));
  }
  return out;
}

function parseOne(sha, block) {
  var lines = String(block).split('\n');
  var author = '', date = '', msg = [], i = 0;
  for (; i < lines.length; i++) {
    var ln = lines[i];
    if (/^Author:\s*/.test(ln)) { author = ln.replace(/^Author:\s*/, '').trim(); continue; }
    if (/^Date:\s*/.test(ln)) { date = ln.replace(/^Date:\s*/, '').trim(); continue; }
    if (/^commit [0-9a-f]{40}$/.test(ln)) break;
    if (!ln.trim()) { if (msg.length) break; else continue; }
    if (/^    /.test(ln)) { msg.push(ln.slice(4)); continue; }
    break;                                   /* 进到 --stat / diff 部分 */
  }
  var body = lines.slice(i).join('\n').replace(/^\s*\n/, '');
  /* 大提交别把页面撑爆：按行数和字符数双限 */
  var bodyLines = body.split('\n');
  var truncated = '';
  if (bodyLines.length > MAX_PATCH_LINES) {
    truncated = '（内容过长，只显示前 ' + MAX_PATCH_LINES + ' 行，共 ' + bodyLines.length + ' 行）';
    body = bodyLines.slice(0, MAX_PATCH_LINES).join('\n');
  }
  if (body.length > MAX_PATCH_CHARS) {
    truncated = '（内容过长，只显示前 ' + Math.round(MAX_PATCH_CHARS / 1024) + 'KB）';
    body = body.slice(0, MAX_PATCH_CHARS);
  }
  return {
    sha: sha,
    short: sha.slice(0, 7),
    author: author,
    date: date,
    subject: msg.length ? msg[0] : '(无提交说明)',
    message: msg.join('\n'),
    body: body,
    truncated: truncated
  };
}

/* ---------- 页面 ---------- */

var CSS = [
  ':root{--bg:#f6f7f9;--card:#fff;--line:#e3e6ea;--txt:#1f2328;--dim:#636c76;--accent:#0969da}',
  '*{box-sizing:border-box}',
  'body{margin:0;background:var(--bg);color:var(--txt);',
  '  font:14px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}',
  '.wrap{max-width:1120px;margin:0 auto;padding:28px 20px 60px}',
  'h1{font-size:20px;margin:0 0 4px}',
  '.sub{color:var(--dim);font-size:13px;margin-bottom:18px}',
  '.card{background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}',
  'table{width:100%;border-collapse:collapse}',
  'th,td{text-align:left;padding:10px 14px;border-bottom:1px solid var(--line);vertical-align:top}',
  'th{font-size:12px;color:var(--dim);font-weight:600;background:#fbfcfd}',
  'tr:last-child td{border-bottom:0}',
  'a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}',
  'code,.mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}',
  '.sha{color:var(--dim)}',
  '.msg{margin:14px 0 18px;padding:12px 14px;background:#fff;border:1px solid var(--line);border-radius:8px;',
  '  white-space:pre-wrap;word-break:break-word}',
  'pre{margin:0;padding:14px;background:#fbfcfd;border:1px solid var(--line);border-radius:8px;',
  '  overflow:auto;max-height:70vh;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;',
  '  font-size:12.5px;line-height:1.5}',
  '.meta{display:flex;flex-wrap:wrap;gap:8px 20px;color:var(--dim);font-size:13px;margin-bottom:6px}',
  '.back{display:inline-block;margin-bottom:16px;font-size:13px}',
  '.hit{color:var(--dim);font-size:12px;margin-top:8px}'
].join('\n');

function head(title) {
  return '<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">\n'
    + '<title>' + esc(title) + '</title>\n<style>\n' + CSS + '\n</style>\n</head>\n<body>\n<div class="wrap">\n';
}

function pageFor(c) {
  var h = head(c.subject + ' · ' + TITLE);
  h += '<a class="back" href="index.html">← 返回提交列表</a>\n';
  h += '<h1>' + esc(c.subject) + '</h1>\n';
  h += '<div class="meta"><span class="mono sha">' + esc(c.sha) + '</span>';
  if (c.author) h += '<span>' + esc(c.author) + '</span>';
  if (c.date) h += '<span>' + esc(c.date) + '</span>';
  h += '</div>\n';
  if (c.message) h += '<div class="msg">' + esc(c.message) + '</div>\n';
  h += '<pre>' + esc(c.body) + (c.truncated ? '\n\n' + esc(c.truncated) : '') + '</pre>\n';
  h += '</div>\n</body>\n</html>\n';
  return h;
}

function renderIndex(list) {
  var h = head(TITLE);
  h += '<h1>' + esc(TITLE) + '</h1>\n';
  h += '<div class="sub">共 ' + list.length + ' 条提交（按时间倒序）。页面由影契服务端在提交后自动重建，'
    + '不依赖 python。</div>\n';
  h += '<div class="card"><table>\n<thead><tr><th style="width:150px">时间</th>'
    + '<th>提交说明</th><th style="width:180px">作者</th><th style="width:90px">提交</th></tr></thead>\n<tbody>\n';
  if (!list.length) {
    h += '<tr><td colspan="4" class="hit">还没有记录。下一次提交后会自动出现在这里。</td></tr>\n';
  }
  for (var i = 0; i < list.length; i++) {
    var x = list[i];
    var short = String(x.sha || '').slice(0, 7);
    h += '<tr><td class="mono" style="color:#636c76;font-size:12px">' + esc(x.dt || '') + '</td>'
      + '<td><a href="commit-' + esc(short) + '.html">' + esc(x.sub || '') + '</a></td>'
      + '<td>' + esc(x.au || '') + '</td>'
      + '<td class="mono sha">' + esc(short) + '</td></tr>\n';
  }
  h += '</tbody></table></div>\n</div>\n</body>\n</html>\n';
  return h;
}

/* ---------- 对外 ---------- */

function tick() {
  var state = { ok: true, skipped: false, added: 0, total: 0, wrote: [] };
  var marked = false;
  try { marked = fs.existsSync(MARKER); } catch (e) { marked = false; }
  if (!marked) { state.skipped = true; state.total = loadManifest().length; return state; }

  ensureDir(OUT);
  var list = loadManifest();
  var have = {};
  list.forEach(function (x) { if (x && x.sha) have[x.sha] = 1; });

  var dump = readText(DUMP);
  var commits = parseDump(dump);
  /* 注意：dump 是「新在前」，追加时不能逐条 unshift（会把整批顺序倒过来），
   * 正确做法是先把本轮新提交按 dump 顺序收集，再整块拼到清单最前面。 */
  var fresh = [];
  for (var i = 0; i < commits.length; i++) {
    var c = commits[i];
    if (have[c.sha]) continue;
    try {
      fs.writeFileSync(path.join(OUT, 'commit-' + c.short + '.html'), pageFor(c), 'utf8');
      state.added++;
      state.wrote.push(c.short);
    } catch (e) { /* 单个失败不影响其它 */ }
    fresh.push({ sha: c.sha, sub: c.subject, au: c.author, dt: c.date });
    have[c.sha] = 1;
  }
  list = fresh.concat(list);

  list = saveManifest(list);
  try {
    fs.writeFileSync(path.join(OUT, 'index.html'), renderIndex(list), 'utf8');
  } catch (e) { state.ok = false; state.error = String(e && e.message || e); }
  state.total = list.length;

  /* 标记必须在渲染之后删：删早了，页面就永远停在旧提交 */
  try { fs.unlinkSync(MARKER); } catch (e) { }
  try { fs.unlinkSync(DUMP); } catch (e) { }
  return state;
}

module.exports = {
  tick: tick,
  parseDump: parseDump,
  renderIndex: renderIndex,
  paths: { REPO: REPO, OUT: OUT, MARKER: MARKER, DUMP: DUMP }
};