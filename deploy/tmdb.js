/**
 * 影契 CineContract · TMDB 元数据模块  v0.1.0
 * ---------------------------------------------------------------------------
 * 用途：给「追更订阅」提供完结判断依据，只做元数据，不碰资源与落盘。
 *
 * 设计要点（对照方案表 P1-⑤）：
 *   1. status=Ended / Canceled → 完结，订阅自动停；Returning Series → 在更
 *   2. 「集数追平不算完结」——TMDB status 才是唯一权威，集数只是辅助展示
 *   3. 冷门/新剧 TMDB 匹配不上 → 豆瓣兜底抓「已完结/连载中」字样
 *   4. 两者都失败 → 返回 unknown，订阅标黄等人工确认，绝不瞎猜自动停
 *
 * 网络：Node 原生 fetch 不读 HTTP_PROXY，这里用 node:http 的 CONNECT 隧道
 *       自己实现，零依赖。代理地址从参数/环境变量取，格式 http://host:port。
 *       本机（192.168.0.3）的 7890 已实测可用。
 * 隐私：api_key 只出现在发往 api.tmdb.org 的请求里，任何日志/错误都不回显。
 * ==========================================================================*/
'use strict';

var http = require('http');
var https = require('https');
var URL = require('url').URL;

var VERSION = '0.1.0';
var DEFAULT_PROXY = 'http://192.168.0.3:7890';
var TMDB_HOST = 'api.tmdb.org';
var CACHE_TTL_MS = 24 * 3600 * 1000;   // 元数据一天缓存足够
var REQ_TIMEOUT_MS = 12000;

var cache = new Map();

function str(v) { return v == null ? '' : String(v); }
function now() { return Date.now(); }

/** 解析代理地址，返回 {host, port}；无代理返回 null */
function parseProxy(raw) {
  var s = str(raw || process.env.CINE_TMDB_PROXY || DEFAULT_PROXY).trim();
  if (!s || s === 'none' || s === 'direct') return null;
  try {
    var u = new URL(s);
    if (!u.hostname || !u.port) return null;
    return { host: u.hostname, port: Number(u.port) || 80 };
  } catch (e) { return null; }
}

/**
 * 通过 HTTP CONNECT 隧道发一个 HTTPS GET。
 * 返回 {status, headers, body}；任何错误都抛出，由上层转成 unknown。
 */
function httpsGetViaProxy(host, reqPath, proxy, timeout) {
  return new Promise(function (resolve, reject) {
    if (!proxy) {
      var req = https.get({ host: host, path: reqPath, timeout: timeout,
        headers: { 'User-Agent': 'CineContract/0.16 (metadata)', 'Accept': 'application/json' } },
        function (res) {
          var buf = '';
          res.setEncoding('utf8');
          res.on('data', function (c) { buf += c; });
          res.on('end', function () { resolve({ status: res.statusCode, body: buf }); });
        });
      req.on('error', reject);
      req.on('timeout', function () { req.destroy(new Error('直连超时')); });
      return;
    }

    var connectReq = http.request({
      host: proxy.host, port: proxy.port, method: 'CONNECT',
      path: host + ':443', timeout: timeout,
      headers: { Host: host + ':443' }
    });
    connectReq.on('connect', function (res, socket, head) {
      if (res.statusCode !== 200) {
        socket.destroy();
        return reject(new Error('代理 CONNECT 失败：HTTP ' + res.statusCode));
      }
      var tls = require('tls').connect({ socket: socket, servername: host }, function () {
        var body = 'GET ' + reqPath + ' HTTP/1.1\r\n' +
          'Host: ' + host + '\r\n' +
          'User-Agent: CineContract/0.16 (metadata)\r\n' +
          'Accept: application/json\r\n' +
          'Connection: close\r\n\r\n';
        tls.write(body);
      });
      var chunks = head ? [Buffer.from(head)] : [];
      tls.on('data', function (c) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)); });
      tls.on('error', reject);
      tls.setTimeout(timeout, function () { tls.destroy(new Error('TLS 读取超时')); });
      tls.on('end', function () {
        var buf = Buffer.concat(chunks);
        var headEnd = -1;
        for (var i = 0; i + 3 < buf.length; i++) {
          if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) { headEnd = i; break; }
        }
        if (headEnd < 0) {
          /* v0.27.4：空缓冲通常是代理上游失效后 RST（实测 7890 节点挂掉时正是如此），
           * 给出可定位的原因，不再用笼统的「格式异常」掩盖。 */
          return reject(new Error(buf.length === 0
            ? '代理隧道返回空响应（上游可能已断开或重置）'
            : '代理返回格式异常（找不到响应头）'));
        }
        var headPart = buf.slice(0, headEnd).toString('utf8');
        var bodyBuf = buf.slice(headEnd + 4);
        var m = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(headPart);
        var chunked = /transfer-encoding:\s*chunked/i.test(headPart);
        if (chunked) bodyBuf = dechunkBuffer(bodyBuf);
        resolve({ status: m ? Number(m[1]) : 0, body: bodyBuf.toString('utf8') });
      });
    });
    connectReq.on('error', reject);
    connectReq.on('timeout', function () { connectReq.destroy(new Error('代理连接超时')); });
    connectReq.end();
  });
}

function dechunkBuffer(buf) {
  var parts = [], pos = 0;
  while (pos + 2 <= buf.length) {
    var eol = -1;
    for (var i = pos; i + 1 < buf.length; i++) {
      if (buf[i] === 13 && buf[i + 1] === 10) { eol = i; break; }
    }
    if (eol < 0) break;
    var size = parseInt(buf.slice(pos, eol).toString('ascii').trim(), 16);
    if (!isFinite(size) || size <= 0) break;
    var start = eol + 2;
    if (start + size > buf.length) break;
    parts.push(buf.slice(start, start + size));
    pos = start + size + 2;   // 跳过块尾 CRLF
  }
  return Buffer.concat(parts);
}

function getJson(pathWithQuery, proxy) {
  return httpsGetViaProxy(TMDB_HOST, pathWithQuery, proxy, REQ_TIMEOUT_MS)
    .then(function (r) {
      /* v0.27.4：代理上游失效时隧道里可能是 502 HTML，先按状态码报错，
       * 比「返回非 JSON」更能直接指向代理问题。 */
      if (r.status >= 400) {
        throw new Error('TMDB/代理 HTTP ' + r.status + '（上游或代理异常）');
      }
      var d;
      try { d = JSON.parse(r.body); } catch (e) {
        throw new Error('TMDB 返回非 JSON（HTTP ' + r.status + '）');
      }
      if (r.status !== 200) {
        // 不回显 api_key：只给状态码与 TMDB 的 status_message
        throw new Error('TMDB HTTP ' + r.status + '：' + str(d.status_message).slice(0, 80));
      }
      return d;
    });
}

function cacheGet(key, ttl) {
  var v = cache.get(key);
  if (v && now() - v.at < (ttl || CACHE_TTL_MS)) return v.val;
  return null;
}
function cacheSet(key, val) { cache.set(key, { at: now(), val: val }); }

/**
 * 搜索剧集，返回 TMDB id 与基本信息。找不到返回 null。
 * opts: { apiKey, proxy, year, lang }
 */
function searchSeries(title, opts) {
  opts = opts || {};
  var key = str(opts.apiKey || process.env.CINE_TMDB_KEY).trim();
  if (!key) return Promise.resolve({ found: false, reason: '未配置 TMDB API Key' });

  var lang = str(opts.lang || 'zh-CN');
  var q = 'search/tv?api_key=' + encodeURIComponent(key) +
    '&language=' + encodeURIComponent(lang) +
    '&query=' + encodeURIComponent(str(title).trim());
  if (opts.year) q += '&first_air_date_year=' + encodeURIComponent(String(opts.year));
  var ck = 's:' + lang + ':' + q;
  var hit = cacheGet(ck);
  if (hit) return Promise.resolve(hit);

  var proxy = parseProxy(opts.proxy);
  return getJson('/3/' + q, proxy).then(function (d) {
    var list = Array.isArray(d.results) ? d.results : [];
    var val = list.length ? {
      found: true, id: list[0].id, name: list[0].name,
      originalName: list[0].original_name,
      firstAirDate: str(list[0].first_air_date).slice(0, 4),
      popularity: list[0].popularity || 0
    } : { found: false, reason: 'TMDB 无匹配（民间译名可试英文名）' };
    cacheSet(ck, val);
    return val;
  }).catch(function (err) {
    return { found: false, reason: str(err.message).slice(0, 120), networkError: true };
  });
}

/**
 * 查剧集详情，给出完结判断。
 * 返回 { status, ended, totalEpisodes, lastAirDate, nextEpisode, source, reason }
 * ended 只有 true/false/null（null=未知，绝不瞎猜）
 */
function seriesStatus(tmdbId, opts) {
  opts = opts || {};
  var key = str(opts.apiKey || process.env.CINE_TMDB_KEY).trim();
  if (!key) return Promise.resolve({ ended: null, source: 'tmdb', reason: '未配置 TMDB API Key' });

  var q = 'tv/' + encodeURIComponent(String(tmdbId)) +
    '?api_key=' + encodeURIComponent(key) + '&language=' + encodeURIComponent(str(opts.lang || 'zh-CN'));
  var ck = 'd:' + q;
  var hit = cacheGet(ck);
  if (hit) return Promise.resolve(hit);

  return getJson('/3/' + q, parseProxy(opts.proxy)).then(function (d) {
    var st = str(d.status);
    var ended = null, reason = '';
    if (/^Ended$/i.test(st)) { ended = true; reason = 'TMDB status=Ended'; }
    else if (/^Canceled$/i.test(st)) { ended = true; reason = 'TMDB status=Canceled'; }
    else if (/Returning Series|In Production|Planned/i.test(st)) {
      ended = false; reason = 'TMDB status=' + st;
    } else { ended = null; reason = 'TMDB status 未知：' + (st || '空'); }

    var val = {
      status: st,
      ended: ended,
      totalEpisodes: Array.isArray(d.seasons)
        ? d.seasons.reduce(function (n, s) {
            return n + (s.season_number > 0 ? (Number(s.episode_count) || 0) : 0);
          }, 0)
        : (Number(d.number_of_episodes) || 0),
      /* v0.20.2：每季集数（缺集补追要按 sub.season 对权威集数，多季剧不能拿全剧总数比单季） */
      seasons: Array.isArray(d.seasons)
        ? d.seasons.filter(function (s) { return s.season_number > 0; })
            .map(function (s) { return { season: s.season_number, episodes: Number(s.episode_count) || 0 }; })
        : [],
      lastAirDate: str(d.last_air_date),
      nextEpisode: d.next_episode_to_air ? {
        season: d.next_episode_to_air.season_number,
        episode: d.next_episode_to_air.episode_number,
        airDate: str(d.next_episode_to_air.air_date)
      } : null,
      source: 'tmdb',
      reason: reason,
      name: d.name
    };
    /* v0.27.50：区分「已播」与「已定档未播」。
       totalEpisodes 是 TMDB 的整剧规划集数（含尚未上线的未来集），把它当权威会把没播的集
       算成待补（实测 2026-11-22：仙逆第 168 集、一念永恒第 186 集都没上线，界面却显示「待补 1 集」）。
       airedEpisodes 只统计 air_date 已过的集：以 last_episode_to_air（最新已播）与
       next_episode_to_air（下一集，尚未播）为准，按季集数累加成绝对集号。 */
    (function () {
      var rows = Array.isArray(d.seasons) ? d.seasons.filter(function (s) { return Number(s.season_number) > 0; }) : [];
      var totalRows = 0;
      rows.forEach(function (s) { totalRows += Number(s.episode_count) || 0; });
      function absOf(seasonN, epN, inclusive) {
        var base = 0, e = Number(epN) || 0;
        rows.forEach(function (s) { if (Number(s.season_number) < Number(seasonN)) base += Number(s.episode_count) || 0; });
        if (e <= 0) return 0;
        return base + (inclusive ? e : e - 1);
      }
      var aired = 0;
      if (d.next_episode_to_air) aired = absOf(d.next_episode_to_air.season_number, d.next_episode_to_air.episode_number, false);
      if (d.last_episode_to_air) aired = Math.max(aired, absOf(d.last_episode_to_air.season_number, d.last_episode_to_air.episode_number, true));
      /* v0.27.60（Libin 2026-11-22）：TMDB 回填有滞后——实测第 168 集已上线，last_episode_to_air
         还停在 167，应用就一直不认识新集、也不会触发搜资源。
         现在补一条「按档期判定」：next_episode_to_air 的 air_date 当天起（北京日期）就把它算作已播，
         不再干等 TMDB 回填。提前搜一轮最多是空手而归（下轮继续），但绝不漏集；
         4K 硬闸、集号过滤、预告过滤照旧把关，不会因为提前搜就把假集收进来。 */
      var scheduleAired = false;
      var nxAir = str(d.next_episode_to_air && d.next_episode_to_air.air_date);
      if (nxAir && /^\d{4}-\d{2}-\d{2}$/.test(nxAir)) {
        var todayB = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
        if (todayB >= nxAir) {
          var nxN = absOf(d.next_episode_to_air.season_number, d.next_episode_to_air.episode_number, true);
          if (nxN > aired) { aired = nxN; scheduleAired = true; }
        }
      }
      if (aired > 0 && totalRows > 0) aired = Math.min(aired, totalRows);
      /* 完结剧没有 next/last 记录时，全部规划集数都已播完 */
      if (!aired && ended === true) aired = val.totalEpisodes;
      val.airedEpisodes = aired || 0;
      val.scheduleAired = scheduleAired;
      var per = {}, remain = val.airedEpisodes;
      rows.slice().sort(function (a, b) { return Number(a.season_number) - Number(b.season_number); }).forEach(function (s) {
        var cap = Number(s.episode_count) || 0;
        var got = Math.max(0, Math.min(cap, remain));
        per[Number(s.season_number)] = got; remain -= got;
      });
      val.airedBySeason = per;
    })();
    cacheSet(ck, val);
    return val;
  }).catch(function (err) {
    return { ended: null, source: 'tmdb', reason: str(err.message).slice(0, 120), networkError: true };
  });
}

/**
 * 豆瓣兜底：抓条目页的「已完结 / 连载中 / 集数」字样。
 * 只做关键词判断，不解析复杂结构；失败返回 null 让订阅标黄。
 * 注意：豆瓣可能对高频请求限流，调用方应拉大间隔。
 */
function doubanStatus(doubanId, opts) {
  opts = opts || {};
  var id = str(doubanId).trim();
  if (!/^\d+$/.test(id)) return Promise.resolve({ ended: null, source: 'douban', reason: '豆瓣 ID 非法' });

  return httpsGetViaProxy('movie.douban.com', '/subject/' + id + '/', parseProxy(opts.proxy), REQ_TIMEOUT_MS)
    .then(function (r) {
      var html = r.body || '';
      if (r.status === 403 || r.status === 418) {
        return { ended: null, source: 'douban', reason: '豆瓣限流（HTTP ' + r.status + '）' };
      }
      var ended = null, reason = '';
      if (/已完结|全\d+集|完结/.test(html)) { ended = true; reason = '豆瓣页面含「已完结/全N集」'; }
      else if (/连载中|更新至|未完结/.test(html)) { ended = false; reason = '豆瓣页面含「连载中/更新至」'; }
      else { reason = '豆瓣页面无明确状态字样'; }
      return { ended: ended, source: 'douban', reason: reason };
    }).catch(function (err) {
      return { ended: null, source: 'douban', reason: str(err.message).slice(0, 120), networkError: true };
    });
}

/** 一次决策：TMDB 为主，豆瓣兜底，都没把握就 null */
function resolveEnded(opts) {
  opts = opts || {};
  if (opts.tmdbId) {
    return seriesStatus(opts.tmdbId, opts).then(function (r) {
      if (r.ended !== null) return r;
      if (opts.doubanId) return doubanStatus(opts.doubanId, opts);
      return r;
    });
  }
  if (opts.doubanId) return doubanStatus(opts.doubanId, opts);
  return Promise.resolve({ ended: null, source: 'none', reason: '没有 TMDB ID 也没有豆瓣 ID' });
}

/**
 * v0.21.9 多结果搜索：一次给出作品候选（而不是只取第一条），供前端做「作品卡片」。
 * opts: { apiKey, proxy, type:'auto'|'movie'|'series', year, lang }
 * 归一化为 { ok, count, items:[{tmdbId, mediaType:'movie'|'series', title, originalTitle, year, overview, poster, vote}] }
 */
function searchTitle(title, opts) {
  opts = opts || {};
  var key = str(opts.apiKey || process.env.CINE_TMDB_KEY).trim();
  if (!key) return Promise.resolve({ ok: false, reason: '未配置 TMDB API Key' });
  var t = str(title).trim();
  if (!t) return Promise.resolve({ ok: false, reason: '给个片名' });

  var type = str(opts.type || 'auto');
  var lang = str(opts.lang || 'zh-CN');
  var endpoint = type === 'movie' ? 'search/movie' : (type === 'series' ? 'search/tv' : 'search/multi');
  var q = endpoint + '?api_key=' + encodeURIComponent(key)
    + '&language=' + encodeURIComponent(lang)
    + '&include_adult=false&query=' + encodeURIComponent(t);
  if (opts.year) q += (type === 'movie' ? '&year=' : '&first_air_date_year=') + encodeURIComponent(String(opts.year));

  var ck = 'm:' + lang + ':' + type + ':' + q;
  var hit = cacheGet(ck);
  if (hit) return Promise.resolve(hit);

  return getJson('/3/' + q, parseProxy(opts.proxy)).then(function (d) {
    var list = Array.isArray(d.results) ? d.results : [];
    var out = [];
    list.forEach(function (r) {
      if (!r) return;
      var mt = str(r.media_type || (type === 'movie' ? 'movie' : (type === 'series' ? 'tv' : '')));
      if (mt !== 'movie' && mt !== 'tv') return;      // multi 搜索会混入人物，滤掉
      var date = mt === 'movie' ? str(r.release_date) : str(r.first_air_date);
      out.push({
        tmdbId: r.id,
        mediaType: mt === 'movie' ? 'movie' : 'series',
        title: str(r.title || r.name),
        originalTitle: str(r.original_title || r.original_name),
        year: date.slice(0, 4),
        overview: str(r.overview),
        poster: r.poster_path ? ('https://image.tmdb.org/t/p/w342' + r.poster_path) : '',
        vote: Number(r.vote_average) || 0,
        popularity: Number(r.popularity) || 0
      });
    });
    var val = { ok: true, count: out.length, items: out.slice(0, 12) };
    cacheSet(ck, val);
    return val;
  }).catch(function (err) {
    return { ok: false, reason: str(err.message).slice(0, 120), networkError: true };
  });
}

/**
 * v0.21.9 作品详情：概述 + 季结构 + 状态，供「选了它就开始获取」前确认。
 */
function detail(mediaType, tmdbId, opts) {
  opts = opts || {};
  var key = str(opts.apiKey || process.env.CINE_TMDB_KEY).trim();
  if (!key) return Promise.resolve({ ok: false, reason: '未配置 TMDB API Key' });
  var mid = str(tmdbId).replace(/[^0-9]/g, '');
  if (!mid) return Promise.resolve({ ok: false, reason: 'tmdbId 非法' });
  var isMovie = str(mediaType) === 'movie';
  var lang = str(opts.lang || 'zh-CN');
  var q = (isMovie ? 'movie/' : 'tv/') + mid + '?api_key=' + encodeURIComponent(key)
    + '&language=' + encodeURIComponent(lang);
  var ck = 'd:' + lang + ':' + q;
  var hit = cacheGet(ck);
  if (hit) return Promise.resolve(hit);

  return getJson('/3/' + q, parseProxy(opts.proxy)).then(function (d) {
    var seasons = [];
    if (!isMovie && Array.isArray(d.seasons)) {
      d.seasons.forEach(function (s) {
        seasons.push({ n: s.season_number, name: str(s.name), episodes: Number(s.episode_count) || 0, airDate: str(s.air_date), poster: s.poster_path ? ('https://image.tmdb.org/t/p/w154' + s.poster_path) : '' });
      });
    }
    var val = {
      ok: true,
      tmdbId: d.id, mediaType: isMovie ? 'movie' : 'series',
      title: str(d.title || d.name),
      originalTitle: str(d.original_title || d.original_name),
      year: str(d.release_date || d.first_air_date).slice(0, 4),
      overview: str(d.overview),
      poster: d.poster_path ? ('https://image.tmdb.org/t/p/w500' + d.poster_path) : '',
      vote: Number(d.vote_average) || 0,
      status: str(d.status),
      runtime: Number(d.runtime) || 0,
      totalEpisodes: Number(d.number_of_episodes) || 0,
      totalSeasons: Number(d.number_of_seasons) || 0,
      genres: (d.genres || []).map(function (g) { return str(g.name); }),
      originCountry: (d.origin_country || []).map(str),
      originalLanguage: str(d.original_language),
      seasons: seasons
    };
    cacheSet(ck, val);
    return val;
  }).catch(function (err) {
    return { ok: false, reason: str(err.message).slice(0, 120), networkError: true };
  });
}

/**
 * v0.21.9 豆瓣补层：TMDB 缺中文译名/评分时补一手。
 * 走 /j/subject_suggest（轻量、限流概率低），失败就安静降级，绝不阻塞主流程。
 */
function doubanSuggest(title, opts) {
  opts = opts || {};
  var t = str(title).trim();
  if (!t) return Promise.resolve({ ok: false, reason: '给个片名', items: [] });
  var ck = 'db:' + t;
  var hit = cacheGet(ck);
  if (hit) return Promise.resolve(hit);

  return httpsGetViaProxy('movie.douban.com', '/j/subject_suggest?q=' + encodeURIComponent(t), parseProxy(opts.proxy), REQ_TIMEOUT_MS)
    .then(function (r) {
      if (r.status === 403 || r.status === 418) return { ok: false, reason: '豆瓣限流（HTTP ' + r.status + '）', items: [] };
      var arr;
      try { arr = JSON.parse(r.body); } catch (e) { return { ok: false, reason: '豆瓣返回非 JSON', items: [] }; }
      var items = (Array.isArray(arr) ? arr : []).slice(0, 12).map /* Muse 2026-12-25 auto: 多季剧豆瓣分季条目需 >6 */(function (x) {
        return {
          doubanId: str(x.id), title: str(x.title), year: str(x.year),
          subTitle: str(x.sub_title), poster: str(x.img), type: str(x.type),
          url: str(x.url)
        };
      });
      var val = { ok: true, count: items.length, items: items };
      cacheSet(ck, val);
      return val;
    }).catch(function (err) {
      return { ok: false, reason: str(err.message).slice(0, 100), items: [] };
    });
}

/** 豆瓣评分：单独抓 subject 页，被限流就如实返回失败（前端只做「暂无」展示） */
function doubanRating(doubanId, opts) {
  opts = opts || {};
  var id = str(doubanId).replace(/[^0-9]/g, '');
  if (!id) return Promise.resolve({ ok: false, reason: '豆瓣 ID 非法' });
  var ck = 'dbr:' + id;
  var hit = cacheGet(ck);
  if (hit) return Promise.resolve(hit);
  return httpsGetViaProxy('movie.douban.com', '/subject/' + id + '/', parseProxy(opts.proxy), REQ_TIMEOUT_MS)
    .then(function (r) {
      if (r.status === 403 || r.status === 418) return { ok: false, reason: '豆瓣限流（HTTP ' + r.status + '）' };
      var html = r.body || '';
      var m = /property="v:average"[^>]*>([0-9.]+)</.exec(html) || /rating_num[^>]*>([0-9.]+)</.exec(html);
      var cnt = /property="v:votes"[^>]*>([0-9]+)</.exec(html);
      var val = { ok: !!m, rating: m ? Number(m[1]) : null, votes: cnt ? Number(cnt[1]) : null, reason: m ? '' : '页面无评分字段' };
      cacheSet(ck, val);
      return val;
    }).catch(function (err) {
      return { ok: false, reason: str(err.message).slice(0, 100) };
    });
}

function clearCache() { cache.clear(); }

/* v0.27.38：豆瓣作品详情（/j/subject_abstract）。
 * 起因：综艺《后会友期》豆瓣有收录，但 suggest 里 type 恒为 movie，
 * 前端又只吃 TMDB 结果；TMDB 代理一挂就整条「识别不了」。
 * 这个接口能明确给出 is_tv / subtype / types（真人秀…）/ 集数，是可靠的兜底识别源。 */
var VARIETY_RE = /真人秀|脱口秀|综艺|访谈|观察|竞技|选秀|真人秀|纪录片/;
function doubanSubject(doubanId, opts) {
  opts = opts || {};
  var id = str(doubanId).replace(/[^0-9]/g, '');
  if (!id) return Promise.resolve({ ok: false, reason: '豆瓣 ID 非法' });
  var ck = 'dbabs:' + id;
  var hit = cacheGet(ck, 6 * 3600 * 1000);
  if (hit) return Promise.resolve(hit);
  return httpsGetViaProxy('movie.douban.com', '/j/subject_abstract?subject_id=' + id, parseProxy(opts.proxy), REQ_TIMEOUT_MS)
    .then(function (r) {
      if (r.status === 403 || r.status === 418) return { ok: false, reason: '豆瓣限流（HTTP ' + r.status + '）' };
      var d;
      try { d = JSON.parse(r.body); } catch (e) { return { ok: false, reason: '豆瓣返回非 JSON' }; }
      var sub = (d && d.subject) || null;
      if (!sub) return { ok: false, reason: '豆瓣没有这个条目' };
      var types = Array.isArray(sub.types) ? sub.types.map(str) : [];
      var isTv = sub.is_tv === true || str(sub.subtype).toUpperCase() === 'TV';
      var variety = types.some(function (t) { return VARIETY_RE.test(t); }) || /真人秀|脱口秀|综艺/.test(str(sub.title));
      var val = {
        ok: true, doubanId: id,
        title: str(sub.title).replace(/[\u200e\u200f]/g, '').replace(/\s*\(\d{4}\)\s*$/, '').trim(),
        year: str(sub.release_year),
        isTv: isTv, variety: variety,
        subtypes: types,
        episodes: Number(sub.episodes_count) || 0,
        rating: Number(sub.rate) || 0,
        region: str(sub.region),
        duration: str(sub.duration),
        directors: (sub.directors || []).map(str),
        actors: (sub.actors || []).map(str),
        shortComment: str((sub.short_comment && sub.short_comment.content) || ''),
        url: str(sub.url)
      };
      cacheSet(ck, val);
      return val;
    }).catch(function (err) {
      return { ok: false, reason: str(err.message).slice(0, 100) };
    });
}

/** v0.27.38：豆瓣热门（剧集/电影），给首页「想看什么」下面放真实热门，而不是空壳。 */
function doubanHot(kind, opts) {
  opts = opts || {};
  var type = str(kind) === 'movie' ? 'movie' : 'tv';
  var ck = 'dbhot:' + type;
  var hit = cacheGet(ck, 30 * 60 * 1000);
  if (hit) return Promise.resolve(hit);
  var tag = type === 'movie' ? '热门' : '热门';
  return httpsGetViaProxy('movie.douban.com',
    '/j/search_subjects?type=' + type + '&tag=' + encodeURIComponent(tag) + '&page_limit=12&page_start=0',
    parseProxy(opts.proxy), REQ_TIMEOUT_MS)
    .then(function (r) {
      var d;
      try { d = JSON.parse(r.body); } catch (e) { return { ok: false, reason: '豆瓣热门返回非 JSON', items: [] }; }
      var arr = (d && d.subjects) || [];
      var items = arr.slice(0, 12).map(function (x) {
        return {
          doubanId: str(x.id), title: str(x.title), rate: Number(x.rate) || 0,
          episodes: str(x.episodes_info), poster: str(x.cover), url: str(x.url), type: type
        };
      });
      var val = { ok: items.length > 0, items: items, reason: items.length ? '' : '豆瓣热门为空' };
      if (items.length) cacheSet(ck, val);
      return val;
    }).catch(function (err) {
      return { ok: false, reason: str(err.message).slice(0, 100), items: [] };
    });
}

module.exports = {
  VERSION: VERSION,
  searchSeries: searchSeries,
  seriesStatus: seriesStatus,
  doubanStatus: doubanStatus,
  resolveEnded: resolveEnded,
  searchTitle: searchTitle,
  detail: detail,
  doubanSuggest: doubanSuggest,
  doubanRating: doubanRating,
  doubanSubject: doubanSubject,
  doubanHot: doubanHot,
  clearCache: clearCache,
  DEFAULT_PROXY: DEFAULT_PROXY
};
