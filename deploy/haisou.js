/**
 * 影契 CineContract · 海搜（haisou.cc / iDataRiver）补漏源  v0.1.0
 * ---------------------------------------------------------------------------
 * 定位：盘搜（PanSou）为主的补充。只在盘搜结果不足时兜底，省配额。
 * 计费：每天 rpd<100 次为 0 USD，100~10000 次 0.0001 USD/次。
 *
 * 接入要点（实测）：
 *   1) 认证走 URL query `?apikey=<key>`，放 Header 会被当成没传（apikey required）。
 *   2) 必须带浏览器 UA，否则 Cloudflare 直接 403 `error code: 1010`。
 *   3) 端点 POST https://apiok.us/api/b9d1/search，另有 /validate 可判分享是否有效。
 *
 * 产物刻意对齐 Pansou.normalizePayload 的候选字段，让引擎/统筹/落盘层零改动。
 * ==========================================================================*/
'use strict';

var https = require('https');

var VERSION = '0.1.0';
var HOST = 'apiok.us';
var SEARCH_PATH = '/api/b9d1/search';
var VALIDATE_PATH = '/api/b9d1/validate';
var TIMEOUT_MS = 15000;
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
       + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/* 海搜平台名 → 影契盘名 */
var PLATFORM_MAP = {
  quark: 'quark', ali: 'aliyun', aliyun: 'aliyun', baidu: 'baidu',
  xunlei: 'xunlei', tianyi: 'tianyi', yidong: 'yidong', '115': '115',
  '123': '123', uc: 'uc', guangya: 'guangya', lanzou: 'lanzou',
  weiyun: 'weiyun', ctfile: 'ctfile', wo: 'wo'
};

function str(v) { return v == null ? '' : String(v); }
function num(v) { var n = Number(v); return isFinite(n) && n > 0 ? n : 0; }

function sizeGB(bytes) {
  var b = num(bytes);
  return b ? Math.round(b / 1073741824 * 10) / 10 : 0;
}

function resolutionOf(title) {
  var t = str(title);
  if (/\b(4k|2160p|uhd)\b/i.test(t)) return '4K';
  if (/\b1080p\b|1080/i.test(t)) return '1080P';
  if (/\b720p\b/i.test(t)) return '720P';
  return '';
}

/** 发一次 JSON POST，返回解析后的 body；错误一律抛给上层转成「补漏失败」 */
function postJson(pathWithQuery, bodyObj) {
  return new Promise(function (resolve, reject) {
    var payload = JSON.stringify(bodyObj);
    var req = https.request({
      host: HOST,
      path: pathWithQuery,
      method: 'POST',
      timeout: TIMEOUT_MS,
      family: 4,
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'User-Agent': UA,
        'Content-Length': Buffer.byteLength(payload)
      }
    }, function (res) {
      var buf = '';
      res.setEncoding('utf8');
      res.on('data', function (c) { buf += c; });
      res.on('end', function () {
        if (res.statusCode === 403 && /1010/.test(buf)) {
          return reject(new Error('Cloudflare 拦截（UA 被拒，HTTP 403 code 1010）'));
        }
        if (res.statusCode !== 200) {
          return reject(new Error('海搜 HTTP ' + res.statusCode + '：' + buf.slice(0, 120)));
        }
        var parsed;
        try { parsed = JSON.parse(buf); } catch (e) {
          return reject(new Error('海搜返回非 JSON：' + buf.slice(0, 80)));
        }
        if (!parsed || Number(parsed.code) !== 0) {
          return reject(new Error('海搜 code=' + str(parsed && parsed.code) + ' ' + str(parsed && parsed.msg)));
        }
        resolve(parsed.result || {});
      });
    });
    req.on('timeout', function () { req.destroy(new Error('海搜请求超时 ' + TIMEOUT_MS + 'ms')); });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

/** 原始 items → 影契候选（字段对齐 Pansou，含 score 供排序） */
function toCandidates(items, keyword) {
  var out = [];
  (items || []).forEach(function (it) {
    if (!it) return;
    var url = str(it.shareUrl).trim();
    if (!url) return;
    var platform = str(it.platform).toLowerCase();
    var drive = PLATFORM_MAP[platform] || platform;
    var bytes = num(it.sizeBytes);
    var title = str(it.title).trim() || str(keyword);
    var cand = {
      title: title,
      url: url,
      drive: drive,
      password: str(it.sharePwd),
      source: 'haisou',
      postedAt: '',
      sizeBytes: bytes,
      sizeGB: sizeGB(bytes),
      tags: [],
      resolution: resolutionOf(title),
      relevance: 1,
      driveLabel: str(it.platformName) || drive,
      fileCount: num(it.fileCount),
      hsid: str(it.hsid)
    };
    /* 排序分：体积优先、命中 4K 加分、115 略加分（搬运成本低） */
    cand.score = (cand.sizeGB || 0) * 2
      + (cand.resolution === '4K' ? 30 : (cand.resolution === '1080P' ? 12 : 0))
      + (drive === '115' ? 8 : 0)
      + (cand.fileCount ? 4 : 0);
    out.push(cand);
  });
  return out;
}

/**
 * 搜索：返回 {ok, candidates, items, count}
 * @param key    海搜 apikey（idr_ 开头）
 * @param query  关键词
 * @param opts   {pageSize, platforms, searchIn}
 */
function search(key, query, opts) {
  opts = opts || {};
  var q = str(query).trim();
  if (!q) return Promise.resolve({ ok: false, error: '缺少搜索词', candidates: [] });
  if (!key) return Promise.resolve({ ok: false, error: '没有配置海搜 key', candidates: [] });
  var body = {
    query: q.slice(0, 100),
    page: num(opts.page) || 1,
    pageSize: Math.min(num(opts.pageSize) || 20, 100),
    searchIn: opts.searchIn || 'title'
  };
  if (Array.isArray(opts.platforms) && opts.platforms.length) body.platforms = opts.platforms;
  return postJson(SEARCH_PATH + '?apikey=' + encodeURIComponent(key), body)
    .then(function (result) {
      var items = Array.isArray(result.items) ? result.items : [];
      return {
        ok: true,
        items: items,
        count: items.length,
        candidates: toCandidates(items, q),
        pagination: result.pagination || null
      };
    })
    .catch(function (e) {
      return { ok: false, error: str(e && e.message || e).slice(0, 160), candidates: [] };
    });
}

/** 检测分享是否还有效（海搜官方校验，比本地探活便宜） */
function validate(key, shareUrl) {
  if (!key || !shareUrl) return Promise.resolve({ ok: false, error: '缺 key 或 url' });
  return postJson(VALIDATE_PATH + '?apikey=' + encodeURIComponent(key), { url: shareUrl })
    .then(function (r) { return { ok: true, result: r }; })
    .catch(function (e) { return { ok: false, error: str(e && e.message || e).slice(0, 160) }; });
}

module.exports = {
  VERSION: VERSION,
  search: search,
  validate: validate,
  toCandidates: toCandidates
};
