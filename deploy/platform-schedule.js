/* v0.27.71 平台排档期探针（Libin 方案一）
 * 目标：官方专辑页是「应该已出」的第一权威，比 TMDB 快。
 * 只做两件事：拿到该剧在哪个平台、官方专辑页当前更新到第几集。
 * 不负责找片、不负责落盘；找不到/页面不确定一律返回 ok:false，绝不猜。
 *
 * 已支持：
 *   tencent  —— 用 Baiduspider UA 取 SEO 版专辑页，解析 episodeList 里正片标题的最大集号
 *   youku    —— 专辑页 JSON 的 episodeLast / episodeTotal，外加「更新至 49/78话」文案
 *   bilibili —— 公开 season 接口，取分集列表最后一项
 *   iqiyi    —— 页面「更新至第N集」文案兜底
 *   mgtv     —— 芒果免签名接口 pcweb.api.mgtv.com/episode/list，total + 正片最大集号
 * 自动找专辑页：腾讯从动漫频道卡的 cutJumpUrl 取 cid；优酷从动漫首页取 video?s= 链接。
 * 找不到就 ok:false + reason，由调用方标「平台未识别」，不参与判定。
 */
var https = require('https');
var http = require('http');
var zlib = require('zlib');

var UA_NORMAL = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
var UA_SEO = 'Baiduspider/2.0';
var TIMEOUT = 15000;

function str(v) { return v === null || v === undefined ? '' : String(v); }

function getText(url, ua, depth) {
  depth = depth || 0;
  return new Promise(function (resolve, reject) {
    var u;
    try { u = new URL(url); } catch (e) { return reject(new Error('URL 非法')); }
    var mod = u.protocol === 'https:' ? https : http;
    var req = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'GET',
      headers: {
        'User-Agent': ua || UA_NORMAL,
        'Accept': 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        'Accept-Encoding': 'gzip, deflate',
        'Referer': u.protocol + '//' + u.hostname + '/'
      },
      timeout: TIMEOUT
    }, function (res) {
      if ([301, 302, 303, 307, 308].indexOf(res.statusCode) >= 0 && res.headers.location && depth < 3) {
        var next = new URL(res.headers.location, url).toString();
        res.resume();
        return resolve(getText(next, ua, depth + 1));
      }
      var chunks = [];
      var stream = res;
      var enc = str(res.headers['content-encoding']).toLowerCase();
      if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
      stream.on('data', function (c) { chunks.push(c); });
      stream.on('end', function () {
        resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), url: url });
      });
      stream.on('error', reject);
    });
    req.on('timeout', function () { req.destroy(new Error('请求超时')); });
    req.on('error', reject);
    req.end();
  });
}

function platformOf(url) {
  var s = str(url);
  if (/v\.qq\.com/.test(s)) return 'tencent';
  if (/youku\.com/.test(s)) return 'youku';
  if (/bilibili\.com|b23\.tv/.test(s)) return 'bilibili';
  if (/iqiyi\.com/.test(s)) return 'iqiyi';
  if (/mgtv\.com/.test(s)) return 'mgtv';
  return '';
}

function titleKey(title) {
  return str(title).replace(/[^\u4e00-\u9fff0-9A-Za-z]/g, '');
}

function hasTitle(fullTitle, title) {
  var ft = str(fullTitle), tk = titleKey(title);
  if (!tk) return true;
  if (ft.indexOf(tk) >= 0) return true;
  /* 繁简/异体常见差异：用连续两字做重合判断（一念永恒 vs 一念永恆） */
  for (var i = 0; i + 1 < tk.length; i++) {
    if (ft.indexOf(tk.slice(i, i + 2)) >= 0) return true;
  }
  return false;
}

/* ---------- 腾讯 ---------- */
function parseTencent(html, title) {
  var start = html.indexOf('"episodeList":[');
  var end = html.indexOf('"episodeGroupTabs"', start);
  if (start < 0) return { ok: false, reason: '腾讯页没有分集 JSON' };
  var seg = html.slice(start, end > start ? end : start + 200000);
  var re = /\{"title":"(\d{1,4})","fullTitle":"([^"]+)"/g;
  var m, latest = 0, latestTitle = '', count = 0;
  while ((m = re.exec(seg))) {
    var n = Number(m[1]), ft = m[2];
    if (!n) continue;
    if (/预告|花絮|片段|特辑|解说|方言|吐槽|回顾|PV|MV/i.test(ft)) continue;
    if (!hasTitle(ft, title)) continue;
    count++;
    if (n > latest) { latest = n; latestTitle = ft; }
  }
  var totalM = /"episode_all":(\d+)/.exec(html);
  var total = totalM ? Number(totalM[1]) : 0;
  if (!latest) return { ok: false, reason: '腾讯分集列表里没找到正片集号' };
  return { ok: true, latest: latest, total: total, label: latestTitle,
    note: '腾讯 SEO 分集列表，正片最大第 ' + latest + ' 集' + (total ? '，全 ' + total + ' 集' : '') };
}

function resolveTencent(title) {
  return getText('https://v.qq.com/channel/cartoon', UA_NORMAL).then(function (r) {
    var html = r.body || '';
    var i = html.indexOf('mzTitle:"' + str(title));
    if (i < 0) i = html.indexOf(str(title));
    if (i < 0) return { ok: false, reason: '腾讯动漫频道页没有这部剧' };
    var seg = html.slice(Math.max(0, i - 3000), i + 1200);
    var m = /cutJumpUrl:"(https:\/\/v\.qq\.com\/x\/cover\/[^"]+\.html)"/.exec(seg);
    if (!m) return { ok: false, reason: '腾讯频道卡没有专辑链接' };
    return { ok: true, url: m[1], platform: 'tencent' };
  });
}

/* ---------- 优酷 ---------- */
function parseYouku(html, title) {
  var nameM = /"showName":"([^"]+)"/.exec(html);
  var name = nameM ? nameM[1] : '';
  if (name && !hasTitle(name, title)) {
    /* 页面可能是别的剧：宁可不认 */
    return { ok: false, reason: '优酷页剧名不符：' + name.slice(0, 20) };
  }
  var lastM = /"episodeLast":(\d+)/.exec(html);
  var totalM = /"episodeTotal":(\d+)/.exec(html);
  var textM = /更新至\s*(\d+)\s*\/\s*(\d+)\s*[话集]/.exec(html);
  var latest = lastM ? Number(lastM[1]) : (textM ? Number(textM[1]) : 0);
  var total = totalM ? Number(totalM[1]) : (textM ? Number(textM[2]) : 0);
  var ruleM = /(每周[一二三四五六日天][^"<]{0,40}更新[^"<]{0,60})/.exec(html);
  if (!latest) return { ok: false, reason: '优酷页没有 episodeLast/更新至文案' };
  return { ok: true, latest: latest, total: total, label: '优酷选集 更新至 ' + latest + (total ? '/' + total : '') + ' 话',
    rule: ruleM ? ruleM[1] : '', note: '优酷专辑页 episodeLast=' + latest };
}

function resolveYouku(title) {
  return getText('https://comic.youku.com', UA_NORMAL).then(function (r) {
    var html = r.body || '';
    var i = html.indexOf(str(title));
    if (i < 0) return { ok: false, reason: '优酷动漫首页没有这部剧' };
    var seg = html.slice(Math.max(0, i - 1200), i + 200);
    var m = /href="\/\/v\.youku\.com\/video\?s=([a-z0-9]+)/.exec(seg);
    if (!m) return { ok: false, reason: '优酷首页卡没有专辑链接' };
    return { ok: true, url: 'https://v.youku.com/video?s=' + m[1], platform: 'youku' };
  });
}

/* ---------- B 站 ---------- */
function parseBilibiliSeason(json, title) {
  var d = json && json.result;
  if (!d) return { ok: false, reason: 'B站 season 接口无 result' };
  var eps = Array.isArray(d.episodes) ? d.episodes : [];
  if (!eps.length) return { ok: false, reason: 'B站分集列表为空' };
  var latest = eps.length, label = str(eps[eps.length - 1].title || eps[eps.length - 1].long_title || '');
  return { ok: true, latest: latest, total: Number(d.total) || eps.length, label: label,
    note: 'B站 season 接口共 ' + eps.length + ' 个分集' };
}

function resolveBilibili(title) {
  var u = 'https://api.bilibili.com/x/web-interface/search/type?search_type=media_bangumi&keyword=' + encodeURIComponent(title);
  return getText(u, UA_NORMAL).then(function (r) {
    var j;
    try { j = JSON.parse(r.body); } catch (e) { return { ok: false, reason: 'B站搜索非 JSON' }; }
    var items = (j.data && j.data.result) || [];
    if (!items.length) return { ok: false, reason: 'B站搜索无结果' };
    var best = items[0];
    var sid = Number(best.season_id) || 0;
    if (!sid) return { ok: false, reason: 'B站结果没有 season_id' };
    return { ok: true, url: 'https://www.bilibili.com/bangumi/play/ss' + sid, seasonId: sid, platform: 'bilibili' };
  });
}

/* ---------- 爱奇艺（兜底文案） ---------- */
function parseIqiyi(html, title) {
  var m = /更新至\s*(?:第)?\s*(\d+)\s*[集话]/.exec(html);
  if (!m) return { ok: false, reason: '爱奇艺页没有「更新至N集」文案' };
  return { ok: true, latest: Number(m[1]), total: 0, label: '爱奇艺 更新至 ' + m[1] + ' 集', note: '爱奇艺页面文案' };
}

/* ---------- 爱奇艺分集接口（v0.29.5） ----------
 * 专辑页的「更新至N集」是静态文案，实测比真实上线晚（18:37 才放 19/20 集）。
 * 分集接口 avlistinfo 的 publishTime 是该集真实上线时刻（毫秒），
 * 用它挑出「已开播」的最大集号，并把这一集的北京时间（月日+时分）带回给界面。
 */
function bjOf(ms) {
  var d = new Date(Number(ms) + 8 * 3600 * 1000);
  if (isNaN(d.getTime())) return { date: '', time: '' };
  var p = function (x) { return (x < 10 ? '0' : '') + x; };
  return {
    date: d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()),
    time: p(d.getUTCHours()) + ':' + p(d.getUTCMinutes())
  };
}

function iqiyiAlbumId(html, url) {
  var s = str(html);
  var m = /"albumId"\s*:\s*"(\d{6,})"/.exec(s)
    || /"albumId"\s*:\s*(\d{6,})/.exec(s)
    || /"album_id"\s*:\s*"?(\d{6,})/.exec(s)
    || /[?&](?:albumId|aid)=(\d{6,})/.exec(str(url));
  return m ? m[1] : '';
}

function parseIqiyiApi(j, title, nowMs) {
  var d = j && j.data;
  if (!d || !Array.isArray(d.epsodelist)) return { ok: false, reason: '爱奇艺分集接口没有 epsodelist' };
  var now = (Number(nowMs) || Date.now()) + 5 * 60 * 1000;
  var latest = 0, latestMs = 0, earliestMs = 0, periods = [];
  for (var i = 0; i < d.epsodelist.length; i++) {
    var it = d.epsodelist[i] || {};
    var n = Number(it.order) || 0;
    var pt = Number(it.publishTime) || Number(it.issueTime) || 0;
    if (!n || !pt) continue;
    if (/预告|花絮|特辑|看点|幕后|纯享|抢先|抢鲜|会员版|彩排|回顾|合辑|未播|首映|发布会|特辑/i.test(str(it.name))) continue;
    if (pt > now) continue;
    var bj = bjOf(pt);
    if (!bj.date) continue;
    periods.push({ n: n, date: bj.date, time: bj.time });
    if (n > latest) { latest = n; latestMs = pt; }
    if (!earliestMs || pt < earliestMs) earliestMs = pt;
  }
  if (!latest) return { ok: false, reason: '爱奇艺分集接口里没有已开播的正片集号' };
  var total = Number(d.total) || Number(d.videoCount) || 0;
  var bjLatest = bjOf(latestMs);
  return {
    ok: true,
    latest: latest,
    total: total > 0 ? total : 0,
    latestAt: new Date(latestMs).toISOString(),
    latestDate: bjLatest.date,
    latestTime: bjLatest.time,
    periods: periods.slice(-80),
    label: '爱奇艺 更新至 ' + latest + ' 集',
    note: '爱奇艺分集接口 publishTime：最新第 ' + latest + ' 集 ' + bjLatest.date + ' ' + bjLatest.time + ' 上线'
      + (total ? ('，全 ' + total + ' 集') : '')
  };
}

/* ---------- 芒果 TV ----------
 * 免签名接口：https://pcweb.api.mgtv.com/episode/list?video_id=<任意一集 video_id>
 *   data.total          → 总集数
 *   data.info.title     → 剧名（可用于核对是否填错链接）
 *   data.list[].t3/t2   → 「剧名 第N集」，含看点/预告条目需剔除
 * 拿 video_id：/b/{collectionId}/{videoId}.html 直接有；
 *             /h/{collectionId}.html 页面里会带 /b/{cid}/{vid}.html，抓一次页面即可。
 * 芒果没有免签名搜索接口（2026-11 实测：pcweb search 需签名、榜单接口 code=10004），
 * 所以不会按剧名自动找专辑页，必须由用户在订阅里填链接。
 */
function mgtvIds(u) {
  var s = str(u);
  var m = /\/b\/(\d+)\/(\d+)\.html/.exec(s);
  if (m) return { cid: m[1], vid: m[2] };
  m = /\/h\/(\d+)/.exec(s);
  if (m) return { cid: m[1], vid: '' };
  m = /[?&]video_id=(\d+)/.exec(s);
  if (m) return { cid: '', vid: m[1] };
  return null;
}

function parseMgtv(json, title) {
  var d = json && json.data;
  if (!d || typeof d !== 'object') return { ok: false, reason: '芒果接口没有 data' };
  var total = Number(d.total) || 0;
  var name = str(d.info && d.info.title);
  var list = Array.isArray(d.list) ? d.list : [];
  if (!list.length) return { ok: false, reason: '芒果分集列表为空' };
  var reEp = /第\s*(\d+)\s*([集期话])/;
  var latest = 0, label = '', seen = {}, unit = '', cnt = 0;
  /* v0.28.8（B 批）：综艺要能“按期对账”，就必须知道每期什么时候播。
     这里把正片条目按期号归组，记下每期的首播日期（t4/ts）与正片条目数，
     供订阅侧用「盘上文件 mtime ≥ 该期首播日」判断这一期到底落没落。 */
  var periodMap = {};
  for (var i = 0; i < list.length; i++) {
    var it = list[i] || {};
    var t2 = str(it.t2), t3 = str(it.t3), txt = t2 + ' ' + t3;
    /* 加更/抢鲜/看点/花絮等衍生条目不算正片 */
    if (/看点|预告|花絮|片花|特辑|彩蛋|采访|幕后|纯享|直拍|抢先|抢鲜|加更|回顾|合辑|未播|彩排|会员版|plus|PLUS/i.test(txt)) continue;
    var m = reEp.exec(t3) || reEp.exec(t2);
    if (!m) continue;
    var n = Number(m[1]);
    if (!n) continue;
    cnt++;                       /* 正片条目数：上/下集各算一条 */
    var dRaw = str(it.t4) || str(it.ts).slice(0, 10);
    var pm = periodMap[n] || (periodMap[n] = { n: n, date: '', items: 0 });
    pm.items++;
    if (!pm.date && /^\d{4}-\d{2}-\d{2}$/.test(dRaw)) pm.date = dRaw;
    if (seen[n]) continue;
    seen[n] = 1;
    if (!unit) unit = m[2];
    if (n > latest) { latest = n; label = t3 || t2; }
  }
  if (!latest) return { ok: false, reason: '芒果分集列表里没找到正片集号' };
  var warn = '';
  if (name && str(title) && !hasTitle(name, title)) warn = '页面剧名是「' + name.slice(0, 20) + '」，与订阅名不一致';
  var periods = Object.keys(periodMap).map(function (k) { return periodMap[k]; })
    .sort(function (a, b) { return a.n - b.n; });
  if (unit !== '集') {
    /* 综艺按「第N期」更新，一期常分上/下、还有加更版/抢鲜版，
       与剧集的「集」不是同一量纲，硬套会误抬终点，故不产出 latest，只给播出进度。 */
    return { ok: true, latest: 0, total: 0, count: cnt, periodLatest: latest, label: label, name: name,
      warn: warn, unit: unit, isVariety: true, periods: periods,
      note: '芒果综艺按「' + unit + '」更新：正片最新第 ' + latest + ' ' + unit + '，接口可见正片 ' + cnt + ' 条；不参与终点判定' };
  }
  if (total && (total < latest || total > latest * 3)) total = 0;
  return { ok: true, latest: latest, total: total, count: cnt, label: label, name: name, warn: warn, unit: '集',
    note: '芒果 episode/list，正片最大第 ' + latest + ' 集' + (total ? '，全 ' + total + ' 集' : '') };
}

/* ---------- 对外 ---------- */
function probe(sub) {
  sub = sub || {};
  var cfg = sub.platformSchedule || {};
  var url = str(cfg.url);
  var platform = str(cfg.platform) || platformOf(url);
  var title = str(sub.title);

  var resolveP = Promise.resolve({ ok: true, url: url, platform: platform });
  if (!url) {
    if (platform === 'tencent') resolveP = resolveTencent(title);
    else if (platform === 'youku') resolveP = resolveYouku(title);
    else if (platform === 'bilibili') resolveP = resolveBilibili(title);
    else if (platform === 'mgtv') resolveP = Promise.resolve({ ok: false, reason: '芒果没有免签名搜索接口，需在订阅里填剧集页链接（/h/ 或 /b/ 开头）' });
    else resolveP = Promise.resolve({ ok: false, reason: '没有专辑页，且平台未识别' });
  }

  return resolveP.then(function (rr) {
    if (!rr || !rr.ok) return { ok: false, platform: platform, reason: (rr && rr.reason) || '专辑页解析失败' };
    var u = rr.url, p = rr.platform || platformOf(u);
    if (p === 'tencent') {
      return getText(u, UA_SEO).then(function (r) {
        return Object.assign(parseTencent(r.body || '', title), { url: u, platform: p, at: new Date().toISOString() });
      });
    }
    if (p === 'youku') {
      return getText(u, UA_NORMAL).then(function (r) {
        return Object.assign(parseYouku(r.body || '', title), { url: u, platform: p, at: new Date().toISOString() });
      });
    }
    if (p === 'bilibili') {
      var sid = Number(rr.seasonId) || (/(?:ss|season_id=)(\d+)/.exec(u) || [])[1];
      return getText('https://api.bilibili.com/pgc/view/web/season?season_id=' + sid, UA_NORMAL).then(function (r) {
        var j;
        try { j = JSON.parse(r.body); } catch (e) { return { ok: false, reason: 'B站 season 非 JSON' }; }
        return Object.assign(parseBilibiliSeason(j, title), { url: u, platform: p, at: new Date().toISOString() });
      });
    }
    if (p === 'iqiyi') {
      /* v0.29.5：SEO 版页面（Baiduspider）只有「更新至N集」文案、没有 albumId；
         完整页面才有 albumId。所以先用普通 UA 取完整页拿 albumId，拿不到再退回 SEO 页解文案。 */
      return getText(u, UA_NORMAL).then(function (r) {
        var html = r.body || '';
        var aid = iqiyiAlbumId(html, u);
        if (!aid) {
          return getText(u, UA_SEO).then(function (rs) {
            return Object.assign(parseIqiyi(rs.body || '', title),
              { url: u, platform: p, at: new Date().toISOString(), fallback: 'seo-text' });
          }).catch(function () {
            return Object.assign(parseIqiyi(html, title),
              { url: u, platform: p, at: new Date().toISOString(), fallback: 'text' });
          });
        }
        /* v0.29.5：专辑页只写「更新至N集」且常滞后（实测 18:37 才放 19/20 集，18:00 抓就是 18）。
           改走官方分集接口，每集带 publishTime（真实上线时刻，精确到分）。 */
        return getText('https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid=' + aid + '&page=1&size=200', UA_NORMAL)
          .then(function (r2) {
            var j = null;
            try { j = JSON.parse(r2.body || ''); } catch (e) { j = null; }
            var outApi = j ? parseIqiyiApi(j, title, Date.now()) : { ok: false, reason: '爱奇艺分集接口不是 JSON' };
            var out = outApi.ok ? outApi : parseIqiyi(html, title);
            return Object.assign(out, { url: u, platform: p, at: new Date().toISOString(), albumId: aid });
          }).catch(function () {
            return Object.assign(parseIqiyi(html, title), { url: u, platform: p, at: new Date().toISOString(), albumId: aid });
          });
      });
    }
    if (p === 'mgtv') {
      var ids = mgtvIds(u);
      if (!ids) return { ok: false, reason: '芒果链接格式不认识（要 /h/数字.html 或 /b/数字/数字.html）', url: u, platform: p };
      var pageP = ids.vid ? Promise.resolve('') : getText(u, UA_NORMAL).then(function (r) { return r.body || ''; });
      return pageP.then(function (pageHtml) {
        var vid = ids.vid || ((/\/b\/(\d+)\/(\d+)\.html/.exec(pageHtml || '') || [])[2] || '');
        if (!vid) return { ok: false, reason: '芒果页面里没找到分集 video_id', url: u, platform: p };
        /* 官方「更新至 X」文案：综艺常是日期口径（更新至2026-11-26期），作附加信息 */
        var upd = (/更新至\s*([0-9]{4}-[0-9]{2}-[0-9]{2}(?:期)?)/.exec(pageHtml || '') || [])[1] || '';
        var needPage = !upd && ids.cid;
        return (needPage ? getText('https://www.mgtv.com/h/' + ids.cid + '.html', UA_NORMAL).then(function (r2) {
          return (/更新至\s*([0-9]{4}-[0-9]{2}-[0-9]{2}(?:期)?)/.exec(r2.body || '') || [])[1] || '';
        }) : Promise.resolve(upd)).then(function (updTxt) {
          return getText('https://pcweb.api.mgtv.com/episode/list?video_id=' + vid + '&page=1&size=200', UA_NORMAL).then(function (r) {
            var j;
            try { j = JSON.parse(r.body || ''); } catch (e) { return { ok: false, reason: '芒果接口返回非 JSON', url: u, platform: p }; }
            var out = parseMgtv(j, title);
            out.url = u; out.platform = p; out.at = new Date().toISOString(); out.vid = vid;
            if (updTxt) { out.updateText = updTxt; out.note = str(out.note) + '；官方页标注「更新至 ' + updTxt + '」'; }
            return out;
          });
        });
      });
    }
    return { ok: false, reason: '未知平台', url: u, platform: p };
  }).catch(function (e) {
    return { ok: false, platform: platform, reason: str(e && e.message || e).slice(0, 120) };
  });
}

module.exports = {
  probe: probe,
  parseIqiyiApi: parseIqiyiApi,
  iqiyiAlbumId: iqiyiAlbumId,
  platformOf: platformOf,
  parseTencent: parseTencent,
  parseYouku: parseYouku,
  parseBilibiliSeason: parseBilibiliSeason,
  parseMgtv: parseMgtv
};
