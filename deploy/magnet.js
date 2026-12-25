/**
 * 磁力体积查询（v0.27.36）
 * ----------------------------------------------------------------------------
 * 站点给的磁力只有 infoHash，没有体积。想显示「这条磁力多大」只能去拿种子文件：
 *   磁力 infoHash → 公开 .torrent 镜像 → bencode 解析 info.files[].length 求和。
 * 实测（2026-11-21）：itorrents.org 会 301 到 itorrents.net，后者对热门种子命中率高，
 * btcache.me 一律 403、torrage.info 已下线，所以只用 itorrents.net 一条链。
 *
 * 三条铁律：
 *   1. 只读体积，不改动候选/不发起下载；
 *   2. 查不到就返回 ok:false，绝不猜、绝不拿标题里的数字冒充实测值；
 *   3. 结果进内存缓存（命中 7 天 / 未命中 6 小时），同一条磁力不重复打镜像。
 */
'use strict';

var http = require('http');
var https = require('https');

var MIRRORS = ['https://itorrents.net/torrent/{hash}.torrent'];
/* itorrents 响应实测 4-12 秒，12 秒上限会把正常请求误杀成超时，放宽到 20 秒。 */
var FETCH_TIMEOUT_MS = 20000;
var HIT_TTL_MS = 7 * 24 * 3600 * 1000;
var MISS_TTL_MS = 6 * 3600 * 1000;      /* 镜像明确说「没这条种子」 */
var TRANSIENT_TTL_MS = 10 * 60 * 1000;  /* 超时/网络错误：只压 10 分钟，别把一次抖动锁 6 小时 */
var MAX_FOLLOW = 4;

var cache = new Map();   /* hash → { at, ok, sizeBytes, name, fileCount } */
var inflight = new Map(); /* hash → Promise */

function str(v) { return v === undefined || v === null ? '' : String(v); }

/** 从磁力链接取 infoHash（40 位 hex 或 32 位 base32，统一成小写 hex）。 */
function hashFrom(url) {
  var m = /xt=urn:btih:([0-9a-z]+)/i.exec(str(url));
  if (!m) return '';
  var raw = m[1];
  if (/^[0-9a-f]{40}$/i.test(raw)) return raw.toLowerCase();
  if (/^[a-z2-7]{32}$/i.test(raw)) return base32ToHex(raw);
  return '';
}

var B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32ToHex(s) {
  var bits = '';
  var up = s.toUpperCase();
  for (var i = 0; i < up.length; i++) {
    var v = B32.indexOf(up.charAt(i));
    if (v < 0) return '';
    bits += ('00000' + v.toString(2)).slice(-5);
  }
  var hex = '';
  for (var j = 0; j + 4 <= bits.length; j += 4) {
    hex += parseInt(bits.slice(j, j + 4), 2).toString(16);
  }
  return hex.length >= 40 ? hex.slice(0, 40) : '';
}

/** 最小 bencode 解码：只认 i / l / d / 字符串，够读种子。 */
function bdecode(buf, pos) {
  var i = pos || 0;
  if (i >= buf.length) throw new Error('bencode 越界');
  var c = buf[i];
  if (c === 0x69) { /* i */
    var e = buf.indexOf(0x65, i);
    if (e < 0) throw new Error('bencode int 未闭合');
    return { value: Number(buf.slice(i + 1, e).toString()), next: e + 1 };
  }
  if (c === 0x6c) { /* l */
    var list = [];
    i += 1;
    while (buf[i] !== 0x65) {
      var it = bdecode(buf, i);
      list.push(it.value);
      i = it.next;
    }
    return { value: list, next: i + 1 };
  }
  if (c === 0x64) { /* d */
    var obj = {};
    i += 1;
    while (buf[i] !== 0x65) {
      var k = bdecode(buf, i);
      var v = bdecode(buf, k.next);
      obj[k.value] = v.value;
      i = v.next;
    }
    return { value: obj, next: i + 1 };
  }
  var colon = buf.indexOf(0x3a, i);
  if (colon < 0) throw new Error('bencode 字符串未闭合');
  var len = Number(buf.slice(i, colon).toString());
  if (!isFinite(len) || len < 0) throw new Error('bencode 长度非法');
  var start = colon + 1;
  if (start + len > buf.length) throw new Error('bencode 字符串越界');
  return { value: buf.slice(start, start + len), next: start + len };
}

/** 种子体积：多文件求和 files[].length，单文件取 length。 */
function torrentSize(torrent) {
  var info = torrent && torrent.info;
  if (!info) return null;
  /* v0.27.51：种子创建时间（torrent 顶层的 creation date，Unix 秒）。站点候选只有 infoHash，
   * 「磁力链接的创建时间」只能从种子元数据里取；没有就留空，绝不猜。 */
  var createdSec = Number(torrent && torrent['creation date']);
  var createdAt = (isFinite(createdSec) && createdSec > 946684800 && createdSec < Date.now() / 1000 + 86400)
    ? new Date(createdSec * 1000).toISOString() : '';
  if (Array.isArray(info.files)) {
    var total = 0;
    info.files.forEach(function (f) { total += Number(f && f.length) || 0; });
    return {
      sizeBytes: total,
      fileCount: info.files.length,
      name: String(info.name || ''),
      createdAt: createdAt
    };
  }
  if (info.length !== undefined) {
    return { sizeBytes: Number(info.length) || 0, fileCount: 1, name: String(info.name || ''), createdAt: createdAt };
  }
  return null;
}

function getBinary(url, redirects) {
  return new Promise(function (resolve, reject) {
    var mod = url.indexOf('https:') === 0 ? https : http;
    var req = mod.get(url, {
      timeout: FETCH_TIMEOUT_MS,
      headers: { 'User-Agent': 'Mozilla/5.0 (CineContract)', Accept: 'application/x-bittorrent,*/*' }
    }, function (r) {
      if ([301, 302, 303, 307, 308].indexOf(r.statusCode) >= 0 && r.headers.location) {
        r.resume();
        if ((redirects || 0) >= MAX_FOLLOW) return reject(new Error('重定向过多'));
        var next;
        try { next = new URL(r.headers.location, url).toString(); } catch (e) { return reject(new Error('重定向地址非法')); }
        return resolve(getBinary(next, (redirects || 0) + 1));
      }
      var chunks = [];
      r.on('data', function (d) { chunks.push(d); });
      r.on('end', function () {
        resolve({ code: r.statusCode, body: Buffer.concat(chunks) });
      });
      r.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', function () { req.destroy(new Error('镜像超时')); });
  });
}

function lookup(hash) {
  if (!hash) return Promise.resolve({ ok: false, hash: '', error: '不是磁力链接' });
  var hit = cache.get(hash);
  var hitTtl = hit && (hit.ok ? HIT_TTL_MS : (hit.transient ? TRANSIENT_TTL_MS : MISS_TTL_MS));
  if (hit && Date.now() - hit.at < hitTtl) {
    return Promise.resolve(Object.assign({ cached: true }, hit, { at: undefined }));
  }
  var running = inflight.get(hash);
  if (running) return running;

  var p = MIRRORS.reduce(function (chain, tpl) {
    return chain.catch(function () {
      return getBinary(tpl.replace('{hash}', hash)).catch(function (e) {
        throw new Error(String(e && e.message || e));
      }).then(function (r) {
        if (r.code !== 200 || !r.body.length || r.body[0] !== 0x64) {
          throw new Error('镜像没有这个种子（HTTP ' + r.code + '）');
        }
        var decoded = bdecode(r.body, 0);
        var size = torrentSize(decoded.value);
        if (!size || !(size.sizeBytes > 0)) throw new Error('种子里读不到体积');
        return size;
      });
    });
  }, Promise.reject(new Error('no mirror')));

  return p.then(function (size) {
    var row = {
      at: Date.now(), ok: true,
      sizeBytes: size.sizeBytes,
      sizeGB: Math.round(size.sizeBytes / 1073741824 * 100) / 100,
      fileCount: size.fileCount,
      name: size.name,
      createdAt: size.createdAt || ''
    };
    cache.set(hash, row);
    return Object.assign({ hash: hash }, row);
  }).catch(function (e) {
    var msg = String(e && e.message || e);
    /* 只有「镜像明确说没有这条种子」才算确定性未命中；超时/网络抖动只压 10 分钟 */
    var row = { at: Date.now(), ok: false, error: msg, transient: !/镜像没有这个种子/.test(msg) };
    cache.set(hash, row);
    return Object.assign({ hash: hash }, row);
  }).then(function (out) {
    inflight.delete(hash);
    return out;
  }, function (e) {
    inflight.delete(hash);
    return { ok: false, hash: hash, error: String(e && e.message || e) };
  });
}

/**
 * 批量查体积：最多 limit 条、并发 concurrency，结果与入参顺序一一对应。
 * @param {string[]} urls 磁力链接或 infoHash 列表
 */
function batch(urls, options) {
  options = options || {};
  var limit = Math.max(1, Math.min(20, Number(options.limit) || 8));
  var concurrency = Math.max(1, Math.min(4, Number(options.concurrency) || 3));
  var list = (Array.isArray(urls) ? urls : []).slice(0, limit).map(function (u) {
    var s = str(u).trim();
    return /^[0-9a-f]{40}$/i.test(s) ? s.toLowerCase() : hashFrom(s);
  });
  var out = new Array(list.length);
  var cursor = 0;
  function worker() {
    var i = cursor++;
    if (i >= list.length) return Promise.resolve();
    return lookup(list[i]).then(function (r) {
      out[i] = r;
      return worker();
    });
  }
  var workers = [];
  for (var w = 0; w < Math.min(concurrency, list.length || 1); w++) workers.push(worker());
  return Promise.all(workers).then(function () {
    return { ok: true, count: list.length, results: out };
  });
}

function resetCache() { cache.clear(); inflight.clear(); }

module.exports = {
  hashFrom: hashFrom,
  base32ToHex: base32ToHex,
  bdecode: bdecode,
  torrentSize: torrentSize,
  lookup: lookup,
  batch: batch,
  resetCache: resetCache,
  VERSION: '0.1.0'
};
