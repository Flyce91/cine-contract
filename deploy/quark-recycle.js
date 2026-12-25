'use strict';
/* 夸克回收站清理 v0.31.4
 * 由来（2026-12-14）：夸克盘 6TB 被吃到 6130GB，剩 14GB，云初令这类「只有夸克有货」的剧
 * 每条落盘都返回 32003 capacity limit。查下来 1606 条回收站记录占 3743GB，其中 1311 条
 * （3599.6GB）是 file_source=UCPRO-PC:SAVE_SHARE —— 也就是影契自己转存后删掉的副本。
 * 影契的删除走 OpenList /api/fs/remove，OpenList 删夸克 = 进回收站，而代码里从来没有
 * 「清空回收站」这一步，于是删得越多占得越满，几个月就堆了 3.6TB。
 * 本模块把「清空夸克普通回收站」做成可复用能力，server 挂成定时任务。
 *
 * 接口形态（2026-12-14 实测）：
 *   GET  /1/clouddrive/file/recycle/list?_page=&_size=1&_fetch_total=1
 *   POST /1/clouddrive/file/recycle/remove   {select_mode:1, record_ids:[...]}   -> code 0 即成功
 *   注意：select_mode:2 会报「record list should not bt null」，只能用 1 + record_ids。
 *   另注：清出普通回收站后文件进「深度回收站」(deep_recycle_stat)，容量要等夸克后台过期才真正释放，
 *        这一点拦不住，只能保证以后不再堆。 */

var https = require('https');

var HOST = 'drive-pc.quark.cn';
var Q = 'pr=ucpro&fr=pc&uc_param_str=';
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

function normCookie(raw) {
  var c = String(raw || '').trim();
  if (c.charAt(0) === '"' && c.charAt(c.length - 1) === '"') c = c.slice(1, -1);
  return c;
}

function call(cookie, method, path, body, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var data = body ? JSON.stringify(body) : null;
    var headers = {
      Cookie: cookie,
      'User-Agent': UA,
      Referer: 'https://pan.quark.cn/',
      Origin: 'https://pan.quark.cn',
      Accept: 'application/json, text/plain, */*'
    };
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(data);
    }
    var req = https.request({
      hostname: HOST, path: path, method: method, headers: headers
    }, function (res) {
      var buf = '';
      res.on('data', function (d) { buf += d; });
      res.on('end', function () {
        try { resolve(JSON.parse(buf)); } catch (e) { resolve({ raw: buf.slice(0, 200) }); }
      });
    });
    req.setTimeout(timeoutMs || 20000, function () { req.destroy(new Error('QUARK_TIMEOUT')); });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/** 拉普通回收站清单（只统计，不删） */
function listRecycle(cookie, opts) {
  opts = opts || {};
  var maxPages = opts.maxPages || 40;
  var out = { count: 0, bytes: 0, items: [], deep: 0 };
  var page = 1;
  function step() {
    if (page > maxPages) return Promise.resolve(out);
    return call(cookie, 'GET', '/1/clouddrive/file/recycle/list?' + Q
      + '&_page=' + page + '&_size=100&_fetch_total=1&_sort=file_type:asc,updated_at:desc')
      .then(function (r) {
        var d = (r && r.data) || {};
        if (page === 1 && d.deep_recycle_stat) out.deep = Number(d.deep_recycle_stat.deep_recycle_count) || 0;
        var list = Array.isArray(d.list) ? d.list : [];
        list.forEach(function (x) {
          out.items.push(x);
          out.count++;
          out.bytes += Number(x.size) || 0;
        });
        if (list.length < 100) return out;
        page++;
        return step();
      });
  }
  return step();
}

/** 清空普通回收站：按批 40 条调 remove */
function purgeRecycle(cookie, items, opts) {
  opts = opts || {};
  var batchSize = opts.batchSize || 40;
  var gapMs = opts.gapMs === undefined ? 350 : opts.gapMs;
  var out = { ok: 0, failed: 0, bytes: 0 };
  var list = Array.isArray(items) ? items : [];
  var i = 0;
  function step() {
    if (i >= list.length) return Promise.resolve(out);
    var batch = list.slice(i, i + batchSize);
    i += batchSize;
    var ids = batch.filter(function (x) { return x && x.record_id; }).map(function (x) { return x.record_id; });
    if (!ids.length) return step();
    var bytes = batch.reduce(function (a, x) { return a + (Number(x.size) || 0); }, 0);
    return call(cookie, 'POST', '/1/clouddrive/file/recycle/remove?' + Q, { select_mode: 1, record_ids: ids })
      .then(function (r) {
        if (r && Number(r.code) === 0) { out.ok += ids.length; out.bytes += bytes; }
        else { out.failed += ids.length; }
      })
      .catch(function () { out.failed += ids.length; })
      .then(function () {
        return new Promise(function (res) { setTimeout(res, gapMs); });
      })
      .then(step);
  }
  return step();
}

/** 一步到位：列 → 清。返回 {count, bytes, purged, freed} */
function purgeAll(cookie, opts) {
  return listRecycle(cookie, opts).then(function (info) {
    if (!info.count) return { count: 0, bytes: 0, purged: 0, freed: 0, deep: info.deep };
    return purgeRecycle(cookie, info.items, opts).then(function (r) {
      return { count: info.count, bytes: info.bytes, purged: r.ok, failed: r.failed, freed: r.bytes, deep: info.deep };
    });
  });
}

/** 夸克容量：{total, used, free}（字节） */
function capacity(cookie) {
  return call(cookie, 'GET', '/1/clouddrive/member?' + Q).then(function (r) {
    var d = (r && r.data) || {};
    var total = Number(d.total_capacity) || 0;
    var used = Number(d.use_capacity) || 0;
    return { total: total, used: used, free: Math.max(0, total - used), raw: r };
  });
}

module.exports = {
  normCookie: normCookie,
  listRecycle: listRecycle,
  purgeRecycle: purgeRecycle,
  purgeAll: purgeAll,
  capacity: capacity
};