/**
 * 影契 CineContract · Assrt（伪射手 / assrt.net）字幕源  v0.1.0
 * ---------------------------------------------------------------------------
 * 定位：作品落盘后，若视频本身无中文字幕，按 TMDB/标题补一份外挂字幕。
 *
 * 接入要点（2026-11-18 实测，未带真实 token）：
 *   · API 根：https://api.assrt.net，全部 JSON（旧 /xml/* 已 404）。
 *   · 已确认端点：GET /api/v1/sub/search（搜索）、/api/v1/sub/detail（详情）、
 *     /api/v1/user/quota（配额）；无 token 统一回 {"status":20001,"errmsg":"invalid token"}。
 *   · 鉴权：32 位 Token。这里同时带 Authorization: Bearer 与 query token，
 *     真实 token 到位后以实测为准，若平台只认一种再删另一种。
 *
 * 诚实边界：响应里的具体字段名（字幕列表/下载链接）在拿到真实 token 前无法确认，
 *   下面做了多字段兼容解析；本模块不接入主落盘链路，待真实搜索+下载测试通过后再启用。
 * ==========================================================================*/
'use strict';

var https = require('https');
var dns = require('dns');

var VERSION = '0.1.0';
var HOST = 'api.assrt.net';
var SEARCH_PATH = '/api/v1/sub/search';
var DETAIL_PATH = '/api/v1/sub/detail';
var QUOTA_PATH = '/api/v1/user/quota';
var TIMEOUT_MS = 15000;

function str(v) { return v == null ? '' : String(v); }
function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }

/** 解析主机 IPv4（SNI 回退用） */
function resolveIp4(host) {
  return new Promise(function (resolve, reject) {
    dns.lookup(host, { family: 4 }, function (e, addr) { e ? reject(e) : resolve(addr); });
  });
}

/** 解析响应：统一处理 20001/非200/JSON 解析 */
function parseResponse(statusCode, buf, resolve, reject) {
  var parsed;
  try { parsed = JSON.parse(buf); } catch (e) {
    return reject(new Error('Assrt 返回非 JSON（HTTP ' + statusCode + '）：' + buf.slice(0, 80)));
  }
  if (Number(parsed.status) === 20001) return reject(new Error('ASSRT_TOKEN_INVALID: token 无效或未配置'));
  if (statusCode !== 200) {
    return reject(new Error('Assrt HTTP ' + statusCode + '：' + str(parsed.errmsg).slice(0, 100)));
  }
  resolve(parsed);
}

/**
 * 单次 HTTPS 请求。
 *   netHost=HOST + servername=HOST → 正常带 SNI；
 *   netHost=IP + servername=''     → 无 SNI（Host 头仍带域名，服务器按 Host 路由）。
 */
function requestOnce(netHost, servername, fullPath, token) {
  return new Promise(function (resolve, reject) {
    var req = https.request({
      host: netHost,
      path: fullPath,
      method: 'GET',
      family: 4,
      servername: servername,
      rejectUnauthorized: false,
      timeout: TIMEOUT_MS,
      headers: {
        'Accept': 'application/json',
        'Authorization': 'Bearer ' + token,
        'Host': HOST
      }
    }, function (res) {
      var buf = '';
      res.setEncoding('utf8');
      res.on('data', function (c) { buf += c; });
      res.on('end', function () { parseResponse(res.statusCode, buf, resolve, reject); });
    });
    req.on('timeout', function () { req.destroy(new Error('Assrt 请求超时 ' + TIMEOUT_MS + 'ms')); });
    req.on('error', reject);
    req.end();
  });
}

/**
 * 通用 GET：Bearer + query token 双带。先正常带 SNI；
 * 若连接被重置（实测该网络路径对 SNI=api.assrt.net 会 RST），自动解析 IP、无 SNI 重试一次。
 */
function getJson(pathname, query, token) {
  var q = Object.keys(query || {}).reduce(function (arr, k) {
    if (query[k] !== '' && query[k] != null) arr.push(encodeURIComponent(k) + '=' + encodeURIComponent(query[k]));
    return arr;
  }, []);
  q.push('token=' + encodeURIComponent(token));
  var fullPath = pathname + '?' + q.join('&');
  return requestOnce(HOST, HOST, fullPath, token).catch(function (e) {
    if (!/ECONNRESET/.test(String(e && e.message))) throw e;
    return resolveIp4(HOST).then(function (ip) { return requestOnce(ip, '', fullPath, token); });
  });
}

/* 多字段兼容：从响应里取字幕数组（真实字段名待 token 验证） */
function pickArray(body) {
  if (Array.isArray(body)) return body;
  return body.subs || body.subtitles || body.results || body.data
    || (body.data && body.data.list) || body.list || [];
}

/** 归一化一条字幕，字段名做兼容 */
function normalize(raw) {
  var it = raw || {};
  return {
    id: str(it.id || it.sub_id || it.subId),
    nativeName: str(it.native_name || it.nativeName || it.title || it.name),
    videoName: str(it.videoname || it.video_name || it.videoName || it.filename),
    lang: str(it.lang || it.language || it.langdesc),
    uploadTime: str(it.upload_time || it.uploadTime || it.addtime),
    downloadUrl: str(it.url || it.download_url || it.downloadUrl || it.file_url || it.link),
    score: num(it.rate || it.score || it.vote)
  };
}

/**
 * 搜索字幕：返回 {configured, ok, count, subtitles}
 * @param token 32 位 Assrt token
 * @param title 作品名（裸标题，不带画质词）
 * @param opts  {season, episode, year, tmdbId}
 */
function search(token, title, opts) {
  opts = opts || {};
  var q = str(title).trim();
  if (!token) return Promise.resolve({ configured: false, ok: false, error: '未配置 Assrt token', subtitles: [] });
  if (!q) return Promise.resolve({ configured: true, ok: false, error: '缺少作品名', subtitles: [] });
  var query = { q: q.slice(0, 100), searchstr: q.slice(0, 100) };
  if (opts.season) query.season = num(opts.season);
  if (opts.episode) query.episode = num(opts.episode);
  if (opts.year) query.year = num(opts.year);
  if (opts.tmdbId) query.tmdbid = str(opts.tmdbId);
  return getJson(SEARCH_PATH, query, token)
    .then(function (body) {
      var subs = pickArray(body).map(normalize).filter(function (s) { return s.id || s.nativeName; });
      return { configured: true, ok: true, count: subs.length, subtitles: subs, raw: body };
    })
    .catch(function (e) {
      return { configured: true, ok: false, error: str(e && e.message || e).slice(0, 160), subtitles: [] };
    });
}

/** 详情：取字幕包下载链接（字幕通常打包为 zip，下载后由上层解包） */
function detail(token, subId) {
  if (!token) return Promise.resolve({ configured: false, ok: false, error: '未配置 Assrt token' });
  if (!subId) return Promise.resolve({ configured: true, ok: false, error: '缺少字幕 id' });
  return getJson(DETAIL_PATH, { id: str(subId), sub_id: str(subId) }, token)
    .then(function (body) {
      var n = normalize(body.sub || body.detail || body);
      return { configured: true, ok: true, subtitle: n, raw: body };
    })
    .catch(function (e) {
      return { configured: true, ok: false, error: str(e && e.message || e).slice(0, 160) };
    });
}

/** 配额：确认 token 有效性 + 剩余下载额度 */
function quota(token) {
  if (!token) return Promise.resolve({ configured: false, ok: false, error: '未配置 Assrt token' });
  return getJson(QUOTA_PATH, {}, token)
    .then(function (body) { return { configured: true, ok: true, quota: body.quota || body.data || body }; })
    .catch(function (e) {
      return { configured: true, ok: false, error: str(e && e.message || e).slice(0, 160) };
    });
}

module.exports = {
  VERSION: VERSION,
  search: search,
  detail: detail,
  quota: quota,
  normalize: normalize
};
