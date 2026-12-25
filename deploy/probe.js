/**
 * 影契 CineContract · 分享探盘层 v1.0.0（2026-11-17）
 * ----------------------------------------------------------------------------
 * 把「AI 现场侦察」固化成代码：匿名列出一个分享里的**全部文件**（含子目录），
 * 供订阅补缺时按集选文件、按码率挑版本，而不是拿到整包就闷头转存。
 *
 * 三个品牌全部用**匿名**接口（不需要用户凭据）：
 *   · 阿里：/v2/share_link/get_share_token → /adrive/v3/file/list（x-share-token）
 *   · 夸克：/share/sharepage/token → /share/sharepage/detail（pdir_fid 递归）
 *   · 115 ：webapi.115.com/share/snap（仅根目录，115 分享接口限制）
 *
 * 侦察经验（2026-11-17 伟大的长征补缺实测，固化成规则）：
 *   · 发布站标题会虚标（「60集全」实际 48 集）——必须列文件才算数；
 *   · 正片常藏在乱码防爬目录里（W）亻韦丨D丨白勺丨C丨彳正…），必须递归；
 *   · 同一分享里 HDR/SDR 两个目录会有同名文件——匹配必须用**全路径**；
 *   · 集号命名五花八门：S01E05 / 05.mkv / 11 4K.mp4 / 第5集——全部要认。
 */
'use strict';

var https = require('https');
/* v0.27.25：季号识别复用 searchlogic 的唯一实现（探盘与候选解析口径必须一致） */
var Logic = require('./searchlogic.js');
var http = require('http');

var VERSION = '1.0.0';
var UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
var QUARK_API = 'https://drive-pc.quark.cn';
var QUARK_QUERY = 'pr=ucpro&fr=pc';

function str(v) { return typeof v === 'string' ? v : (typeof v === 'number' && isFinite(v) ? String(v) : ''); }
function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }

/* 夸克 detail 的文件条目在确实返回 updated_at 时才保留文件更新时间。
 * 不从 QQ 消息时间、分享保存时间或无明确语义的创建字段推断文件时间。 */
function quarkFileUpdateEvidence(file) {
  var value = file && file.updated_at;
  var timestamp = value;
  if (typeof value === 'string') {
    var textValue = value.trim();
    if (!/^\d{10}(?:\d{3})?$/.test(textValue)) return {};
    timestamp = Number(textValue);
  }
  var timestampMs = typeof timestamp === 'number' && isFinite(timestamp)
    ? (timestamp < 100000000000 ? timestamp * 1000 : timestamp) : 0;
  /* 只收合理的 Unix 秒/毫秒范围，避免 11、12 位异常数字被误认成未来文件时间。 */
  var valid = timestampMs >= 946684800000 && timestampMs <= 4102444800000;
  return valid ? { sourceUpdatedAt: timestamp, sourceUpdatedAtEvidence: 'quark-file-updated-at' } : {};
}

function post(urlStr, body, headers, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var u;
    try { u = new URL(urlStr); } catch (e) { return reject(new Error('URL 无效')); }
    var mod = u.protocol === 'https:' ? https : http;
    var payload = Buffer.from(JSON.stringify(body || {}), 'utf8');
    var h = Object.assign({
      'Content-Type': 'application/json', 'Content-Length': payload.length,
      'User-Agent': UA, Accept: 'application/json'
    }, headers || {});
    var req = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'POST', headers: h, timeout: timeoutMs || 12000
    }, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        var raw = Buffer.concat(chunks).toString('utf8');
        var parsed = null;
        try { parsed = JSON.parse(raw); } catch (e) {}
        resolve({ status: res.statusCode, data: parsed, raw: raw.slice(0, 300) });
      });
    });
    req.on('timeout', function () { req.destroy(new Error('探盘请求超时')); });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function get(urlStr, headers, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var u;
    try { u = new URL(urlStr); } catch (e) { return reject(new Error('URL 无效')); }
    var mod = u.protocol === 'https:' ? https : http;
    var req = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'GET',
      headers: Object.assign({ 'User-Agent': UA, Accept: 'application/json', Referer: 'https://pan.quark.cn/' }, headers || {}),
      timeout: timeoutMs || 12000
    }, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        var raw = Buffer.concat(chunks).toString('utf8');
        var parsed = null;
        try { parsed = JSON.parse(raw); } catch (e) {}
        resolve({ status: res.statusCode, data: parsed, raw: raw.slice(0, 300) });
      });
    });
    req.on('timeout', function () { req.destroy(new Error('探盘请求超时')); });
    req.on('error', reject);
    req.end();
  });
}

/* ------------------------------------------------------------ 集号识别 */
/** 与 server.js episodeFromName 同族：S01E05 / 第5集 / EP5 / 裸数字开头（含 01~4K 这类「集数~画质」命名）。 */
function episodeFromName(name, season, seasonMap) {
  var s = str(name);
  /* v0.24.0：压缩包是整包不是单集，任何分支都不得把 001-007.zip 解析成第1集 */
  if (/\.(zip|rar|7z|tar|gz)$/i.test(s)) return 0;
  var m = /^(\d{1,2})[-_](\d{1,3})(?:\([^)]*\)|\.[^.]+)?\.(?:mkv|mp4|avi|mov|ts|m2ts|webm|flv|wmv|rmvb|m4v)$/i.exec(s.trim());
  if (!m) m = /S(\d{1,2})S?\s*E(\d{1,4})/i.exec(s);
  if (m) {
    /* Muse 2026-12-25：整剧订阅 season=0+seasonMap 时换算连续集号（S02E01=11） */
    var sN = Number(m[1]), eN = Number(m[2]);
    if (season && sN !== Number(season)) return 0;
    if (!season && sN > 1 && Array.isArray(seasonMap) && seasonMap.length >= sN - 1) {
      var off = 0;
      for (var i = 0; i < sN - 1; i++) { var c = Number(seasonMap[i]); if (!(c > 0)) return 0; off += c; }
      return off + eN;
    }
    return eN;
  }
  m = /第(\d{1,4})[集話话]/.exec(s);
  if (m) return Number(m[1]);
  /* v0.28.10：综艺「第N期」与 server.js 同步（探盘/分享文件清单也要能认出期号） */
  m = /第\s*(\d{1,4})\s*期/.exec(s);
  if (m) return Number(m[1]);
  m = /(?:^|[.\s_\-[(])(\d{1,3})\s*期(?=$|[.\s_\-)\]]|结)/.exec(s);
  if (m) return Number(m[1]);
  m = /(?:^|[.\s_\-[Ee])[Ee][Pp]?(\d{1,4})(?=$|[.\s_\-])/.exec(s);
  if (m) return Number(m[1]);
  /* v0.28.11：补括号分隔符——「17(31).mkv」「20(2).mkv」这类同名冲突副本，
   * 括号里是发布方的副本序号、不是集号。旧字符组缺 ()，导致漏过本分支掉进下面的兜底，
   * 把括号里的 31/2 当成集号（实测 S01E17 被记成第 31 集、S01E20 变成第 2 集）。
   * server.js 同名函数早有 ()，两处必须保持一致。 */
  m = /^(\d{1,3})(?=$|[ ._()（）\[\]【】~-]|集|～)/.exec(s);
  if (m && !/^20\d{2}\b/.test(s)) return Number(m[1]);
  /* v0.28.11：带前缀的副本命名「[组名]17(31).mkv」——取括号前那个数字，绝不取括号内的。
   * 前置 [^\d] 约束 + 「数字紧贴括号」两条同时成立才算，避免误吃年份/分辨率里的数字。 */
  m = /(?:^|[^\d])(\d{1,3})\s*[（(]\s*\d{1,3}\s*[)）]/.exec(s);
  if (m) return Number(m[1]);
  /* v0.23.9（裁决7 光阴漏斗）：中文名与集号直接以点/横线相连（光阴之外.01.mp4 / 光阴之外-24.mp4）
   * 一律 0 识别，探盘 64 文件被塌缩成 1 集。这里做保守兜底：剥掉扩展名/分辨率/年份/码率词后，
   * 取最后一个 1-4 位、<=300 的独立数字当集号（避免误吃 2160p/2025/x265/60fps）。 */
  var t = s.replace(/^\s*\S{1,3}?(?=[\u4e00-\u9fa5])/,'')
    .replace(/\.(mp4|mkv|avi|ts|m2ts|rmvb|flv|mov|wmv)$/i, ' ')
    .replace(/(8|10|12)[- ]?bit/gi, ' ')
    .replace(/[48]K\b/g, ' ')
    .replace(/(2160|1080|720|480)\s*[pP]/g, ' ')
    /* v0.28.11：「1920x1080」「1280x720」这种不带 p 的分辨率写法，旧清洗抹不掉，
     * 1080 又大于 300 被跳过，于是「X 1920x1080(2).mkv」最后取成第 2 集。整段抹掉。 */
    .replace(/\d{3,4}\s*[xX×]\s*\d{3,4}/g, ' ')
    /* v0.28.11：圆括号里的纯数字是副本号/版本号，不是集号（「17(31)」「X 1920x1080(2)」）。
     * 只抹圆括号、保留方括号——方括号里可能是 GM-Team 式的裸集号「[26]」。 */
    .replace(/[（(]\s*\d{1,3}\s*[)）]/g, ' ')
    .replace(/[xXhH]\.?(26[45]|264)/g, ' ')
    .replace(/(19|20)\d{2}/g, ' ')
    .replace(/(60|50|30|25|24)fps/gi, ' ')
    .replace(/[\[\]【】()（）]/g, ' ');
  var tail = t.match(/(\d{1,4})(?![0-9])/g);
  if (tail) {
    for (var i = tail.length - 1; i >= 0; i--) {
      var v = Number(tail[i]);
      if (v >= 1 && v <= 300) return v;
    }
  }
  return 0;
}

/* v0.29.22（仙逆 170 事故）：预告/花絮/特辑/片花/先导/彩蛋/番外都不是正片。
 * 旧版只看集号，`仙逆.2023.S01E171_预告.mp4` 会被解析成「第 171 集」并被当成缺集转存进正片目录。
 * 中文按词判、英文按独立词判（避免 OPEN 里的 OP、MEDIA 里的 ED 被误伤）。 */
var NON_FEATURE_CN = /(预告|花絮|特辑|片花|先导|彩蛋|番外|访谈|发布会|制作特辑|预告片|花絮片)/;
var NON_FEATURE_EN = /(?:^|[^A-Za-z])(PV|CM|OP|ED|MV|NCOP|NCED|Trailer|Teaser|Preview)(?:[^A-Za-z]|$)/i;
function isNonFeatureName(name) {
  var s = str(name);
  if (!s) return false;
  var base = s.replace(/\.(mp4|mkv|avi|mov|ts|m2ts|flv|wmv|rmvb|webm|m4v|mpg|mpeg)$/i, '');
  return NON_FEATURE_CN.test(base) || NON_FEATURE_EN.test(base);
}

/* ------------------------------------------------------------ 夸克 */
function probeQuark(shareId, passcode) {
  var stoken;
  return post(QUARK_API + '/1/clouddrive/share/sharepage/token?' + QUARK_QUERY,
    passcode ? { pwd_id: shareId, passcode: passcode } : { pwd_id: shareId })
    .then(function (r) {
      /* 夸克信封：{status,code,message,data:{stoken}}；token 在 data.data 里 */
      var envelope = r.data || {};
      stoken = str(envelope.stoken) || str((envelope.data || {}).stoken);
      if (!stoken) throw new Error('夸克 stoken 拿不到（' + (str(envelope.message) || ('HTTP ' + r.status)) + '）');
      var files = [];
      function walk(pdirFid, depth, prefix) {
        if (depth > 4) return Promise.resolve();
        var q = '?pr=ucpro&fr=pc&pwd_id=' + encodeURIComponent(shareId) +
          '&stoken=' + encodeURIComponent(stoken) + '&pdir_fid=' + encodeURIComponent(pdirFid) +
          '&_page=1&_size=200&_fetch_banner=0&_fetch_share=0&_fetch_total=1&_sort=file_type:asc,file_name:asc';
        return get(QUARK_API + '/1/clouddrive/share/sharepage/detail' + q).then(function (r2) {
          var body2 = r2.data || {};
          var items = body2.list || (body2.data && body2.data.list) || [];
          return items.reduce(function (chain, f) {
            return chain.then(function () {
              var name = str(f.file_name);
              if (f.dir === true) return walk(str(f.fid), depth + 1, prefix + name + '/');
              files.push(Object.assign({
                path: prefix + name, name: name, sizeBytes: num(f.size),
                fid: str(f.fid), shareFidToken: str(f.share_fid_token)
              }, quarkFileUpdateEvidence(f)));
            });
          }, Promise.resolve());
        });
      }
      return walk('0', 0, '').then(function () { return files; });
    });
}

/* ------------------------------------------------------------ 115 */
/**
 * v0.21.4：115 探盘——对齐 OpenList 115driver.GetShareSnap 的姿势：
 * 参数名是 receive_code（不是 password）+ Referer 必须是分享页本身
 * （https://115cdn.com/s/{code}?password={码}&），带已登录 Cookie。
 * 匿名请求会被 115 拒（「请输入访问码」），授权通道才是唯一稳定路径。
 * v0.21.4+：递归列目录（fc==='0' 是文件夹），分页 offset，深度上限 4。
 */
function probe115(shareId, passcode, cookie115) {
  var headers = {
    Referer: 'https://115cdn.com/s/' + shareId + '?password=' + encodeURIComponent(passcode || '') + '&'
  };
  if (cookie115) headers.Cookie = cookie115;

  function listPage(cid, offset) {
    var qs = 'share_code=' + encodeURIComponent(shareId) +
      '&receive_code=' + encodeURIComponent(passcode || '') +
      '&cid=' + encodeURIComponent(cid || '') +
      '&limit=1150&asc=0&offset=' + (offset || 0) + '&format=json';
    return get('https://webapi.115.com/share/snap?' + qs, headers).then(function (r) {
      var b = r.data || {};
      if (b.state === false || (b.error && !b.data)) {
        var err = new Error(str(b.error) || '115 分享打不开（115 未登录？）');
        err.errno = num(b.errno);
        throw err;
      }
      var d = b.data || b;
      var list = d.list || d.file_list || d.files || [];
      var count = num(d.count) || list.length;
      return { list: list, count: count };
    });
  }

  function listAll(cid) {
    var out = [];
    function page(offset) {
      return listPage(cid, offset).then(function (r) {
        out = out.concat(r.list);
        /* Muse 2026-12-25 二期：只读翻页最小间隔 300ms，防叠加触发 115 限流 */
        if (r.list.length >= 1150 && out.length < r.count) {
          return new Promise(function (res) { setTimeout(res, 300); })
            .then(function () { return page(offset + r.list.length); });
        }
        return out;
      });
    }
    return page(0);
  }

  function mapItem(f, prefix) {
    var name = str(f.file_name) || str(f.n) || '';
    return {
      path: prefix + name,
      name: name,
      sizeBytes: num(f.file_size) || num(f.s),
      fileId: str(f.fid) || str(f.cid),
      isDir: str(f.fc) === '0' || f.fc === 0 || num(f.fc) === 0
    };
  }

  function walk(cid, depth, prefix) {
    if (depth > 4) return Promise.resolve([]);
    return listAll(cid).then(function (items) {
      var files = [];
      var dirs = [];
      items.forEach(function (f) {
        var m = mapItem(f, prefix);
        if (!m.name) return;
        if (m.isDir && m.fileId) dirs.push(m);
        else files.push(m);
      });
      return dirs.reduce(function (chain, dirM) {
        return chain.then(function () {
          /* Muse 2026-12-25 二期：递归进子目录前间隔 300ms（同上） */
          return new Promise(function (res) { setTimeout(res, 300); });
        }).then(function () {
          return walk(dirM.fileId, depth + 1, dirM.path + '/').then(function (sub) {
            files = files.concat(sub);
          });
        });
      }, Promise.resolve()).then(function () { return files; });
    });
  }

  return walk('', 0, '');
}

/* ------------------------------------------------------------ 主入口 */
/** 解析分享链 → {shareId, passcode, brand}。 */
function parseShareLink(raw, passcode) {
  var s = str(raw).trim();
  var out = { shareId: '', passcode: str(passcode || ''), brand: '' };
  var m;
  if ((m = /(pan\.quark\.cn|drive\.uc\.cn)\/s\/([a-z0-9]+)/i.exec(s))) { out.brand = 'quark'; out.shareId = m[2]; }
  else if ((m = /(115\.com|115cdn\.com)\/s\/([a-z0-9]+)/i.exec(s))) {
    out.brand = '115'; out.shareId = m[2];
    var pm = /[?&]password=([a-z0-9]+)/i.exec(s);
    if (pm && !out.passcode) out.passcode = pm[1];
  }
  return out.shareId ? out : null;
}

/**
 * 探一个分享：返回 {ok, brand, shareId, files, totalGB, epFiles, sampled}。
 * epFiles = files 里能识别出集号的（ep/path/sizeBytes），供按集补缺用。
 */
function probeShare(url, passcode, opts) {
  opts = opts || {};
  var parsed = parseShareLink(url, passcode);
  if (!parsed) return Promise.resolve({ ok: false, error: '不是可识别的 115/夸克分享链（阿里已撤除）' });
  var fn;
if (parsed.brand === 'quark') fn = function () { return probeQuark(parsed.shareId, parsed.passcode); };
  else fn = function () { return probe115(parsed.shareId, parsed.passcode, str(opts.cookie115)); };
  return fn(parsed.shareId, parsed.passcode).then(function (files) {
    var epFiles = [];
    var nonFeature = [];
    var total = 0;
    (files || []).forEach(function (f, i) {
      f.idx = i;
      total += f.sizeBytes;
      var ep = episodeFromName(f.name);
      /* v0.27.25：epFiles 带季号——多季剧分享里的文件名是 S04E20 这种季内编号，
       * 不带季号就没法按 seasonMap 换算成订阅的连续编号。 */
      var sea = Logic.seasonFromTitle(f.name);
      if (sea === -1) sea = 0;
      /* v0.29.22：预告/花絮先剔出去，别当正片集号（仙逆 171_预告 被记成第 171 集）。 */
      if (ep > 0 && isNonFeatureName(f.name)) {
        nonFeature.push({ ep: ep, name: f.name, sizeBytes: f.sizeBytes });
        return;
      }
      if (ep > 0) epFiles.push({ ep: ep, season: sea, path: f.path, sizeBytes: f.sizeBytes, idx: i,
        fileId: f.fileId || '', driveId: f.driveId || '', name: f.name || '',
        sourceUpdatedAt: f.sourceUpdatedAt, sourceUpdatedAtEvidence: f.sourceUpdatedAtEvidence || '' });
    });
    return {
      ok: true, brand: parsed.brand, shareId: parsed.shareId,
      files: files, totalGB: Math.round(total / 1073741824 * 10) / 10,
      epFiles: epFiles, nonFeature: nonFeature, sampled: (files || []).length
    };
  }).catch(function (e) {
    return { ok: false, brand: parsed.brand, shareId: parsed.shareId, error: str(e && e.message || e) };
  });
}

probe115.__debug = false;
module.exports = {
  VERSION: VERSION,
  probeShare: probeShare,
  probe115: probe115,
  parseShareLink: parseShareLink,
  episodeFromName: episodeFromName,
  isNonFeatureName: isNonFeatureName,
  _internals: { probeQuark: probeQuark, probe115: probe115, quarkFileUpdateEvidence: quarkFileUpdateEvidence }
};
