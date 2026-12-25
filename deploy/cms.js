/* ================= cms.js — 独立 CMS / TVBox 源检索（仅「专用」模式使用） =================
 * 用途：给影契的第三档（专用）单独挂一套用户自填的资源站接口，与盘搜、站点爬虫、
 *      海搜等前台引擎完全隔离；智能 / 手动两档永不调用本模块。
 * 协议：兼容苹果CMS（MacCMS）标准 JSON 接口，也就是 TVBox 里常见的 "CMS 源"：
 *        GET {base}?ac=videolist&wd=<关键词>   （部分站只认 ac=detail）
 *        返回 { list: [ { vod_id, vod_name, vod_pic, vod_remarks, vod_play_url } ] }
 * 产出：影契候选结构，drive 标为 'cms'（在线直链，不落网盘，不进中转）。
 * 设计约束：
 *   - 一个源坏了不影响其它源（并发 + 单源超时 + 全部失败才报错）；
 *   - 不缓存、不落盘、不预置任何源地址，源由用户在设置页自己填。
 */

var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
       + 'Chrome/124.0.0.0 Safari/537.36';
var ONE_SRC_TIMEOUT_MS = 6000;

function str(v) { return v == null ? '' : String(v); }

/* 去掉 HTML 标签与转义，标题里常带 <em> 高亮 */
function plain(s) {
  return str(s)
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

/* 用户填的一坨文本 → 干净 URL 列表（支持换行/逗号/分号分隔，自动补协议） */
function parseSources(text) {
  return str(text)
    .split(/[\r\n,，;；]+/)
    .map(function (s) { return s.trim(); })
    .filter(function (s) { return s && !/^#/.test(s); })
    .map(function (s) { return /^https?:\/\//i.test(s) ? s : 'http://' + s; })
    .filter(function (s, i, arr) { return arr.indexOf(s) === i; });
}

function baseOf(u) {
  try { return new URL(u).host; } catch (e) { return u; }
}

/* vod_play_url 形如 "第01集$https://a.m3u8#第02集$https://b.m3u8"
 * 取第一段可用的直链；有的是 $$ 或直接一条 URL。 */
function firstPlayUrl(v) {
  var raw = str(v).trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw.split('#')[0].split('$').pop();
  var parts = raw.split('#');
  for (var i = 0; i < parts.length; i++) {
    var seg = parts[i];
    var idx = seg.indexOf('$');
    var u = idx >= 0 ? seg.slice(idx + 1) : seg;
    u = u.split('$').pop().trim();
    if (/^https?:\/\//i.test(u)) return u;
  }
  return '';
}

function toCandidate(item, src) {
  var name = plain(item.vod_name || item.name || '');
  if (!name) return null;
  var remarks = plain(item.vod_remarks || item.vod_note || '');
  var playUrl = firstPlayUrl(item.vod_play_url || item.vod_play_url_2 || '');
  if (!playUrl) return null;                       // 没有可播直链的条目直接丢弃
  var title = remarks ? name + ' [' + remarks + ']' : name;
  return {
    title: title,
    url: playUrl,
    drive: 'cms',
    driveLabel: '在线',
    source: baseOf(src),
    srcBase: src,
    password: '',
    postedAt: '',
    sizeBytes: 0,
    sizeGB: 0,
    tags: remarks ? [remarks] : [],
    resolution: (/4K|2160/i.test(name + remarks) ? '2160p'
             : /1080/i.test(name + remarks) ? '1080p' : ''),
    relevance: 1,
    score: 50,
    vodId: str(item.vod_id)
  };
}

async function fetchOne(base, kw) {
  var modes = ['videolist', 'detail'];
  var lastErr = '';
  for (var i = 0; i < modes.length; i++) {
    var sep = base.indexOf('?') >= 0 ? '&' : '?';
    var url = base + sep + 'ac=' + modes[i] + '&wd=' + encodeURIComponent(kw);
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, ONE_SRC_TIMEOUT_MS);
    try {
      var res = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json,text/plain,*/*' },
        signal: ctrl.signal
      });
      clearTimeout(timer);
      if (!res.ok) { lastErr = 'HTTP ' + res.status; continue; }
      var text = await res.text();
      var body = null;
      try { body = JSON.parse(text); } catch (e) { lastErr = '非 JSON 返回'; continue; }
      var list = (body && (body.list || body.data)) || [];
      if (!Array.isArray(list) || !list.length) { lastErr = '返回空列表'; continue; }
      var out = [];
      for (var k = 0; k < list.length; k++) {
        var c = toCandidate(list[k], base);
        if (c) out.push(c);
      }
      if (out.length) return { ok: true, base: base, candidates: out };
      lastErr = '列表里没有可播条目';
    } catch (e) {
      clearTimeout(timer);
      lastErr = (e && e.name === 'AbortError') ? '超时' : str(e && e.message || e);
    }
  }
  return { ok: false, base: base, error: lastErr || '无结果', candidates: [] };
}

/* 主入口：并发打所有源，任一成功即返回结果集 */
async function search(kw, sourcesText, opts) {
  var sources = Array.isArray(sourcesText) ? sourcesText : parseSources(sourcesText);
  kw = str(kw).trim();
  if (!kw) return { ok: false, error: '关键词为空', candidates: [], sourcesUsed: 0 };
  if (!sources.length) {
    return { ok: false, error: '专用模式还没配置搜索源', candidates: [], sourcesUsed: 0, notConfigured: true };
  }
  var settled = await Promise.all(sources.map(function (s) {
    return fetchOne(s, kw).catch(function (e) {
      return { ok: false, base: s, error: str(e && e.message || e), candidates: [] };
    });
  }));
  var cands = [];
  var used = 0;
  var errs = [];
  settled.forEach(function (r) {
    if (r.ok) { used++; cands = cands.concat(r.candidates); }
    else errs.push(baseOf(r.base) + ': ' + r.error);
  });
  var seen = {};
  cands = cands.filter(function (c) {
    var key = c.title + '|' + c.url;
    if (seen[key]) return false;
    seen[key] = true;
    return true;
  });
  return {
    ok: cands.length > 0,
    keyword: kw,
    candidates: cands,
    sourcesUsed: used,
    sourcesTotal: sources.length,
    errors: errs,
    stats: { returned: cands.length, byDrive: { cms: cands.length }, sourcesUsed: used, sourcesTotal: sources.length }
  };
}

module.exports = { search: search, parseSources: parseSources, firstPlayUrl: firstPlayUrl, plain: plain };
