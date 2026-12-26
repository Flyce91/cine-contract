/**
 * 影契 CineContract · 追更订阅引擎  v0.1.0
 * ---------------------------------------------------------------------------
 * 对照方案表 P1 四条：
 *   ④ 剧集「追」按钮 → 建订阅 → 每日巡检 → 新集自动落盘 → 全收齐自动停
 *   ⑥ 一条链接若是「持续更新的目录型分享」→ 订阅此分享 → diff 新文件
 *   ⑤ TMDB status=Ended/Canceled 自动停（由 server.js 注入 Tmdb.resolveEnded）
 *   ⑦ 按季归档「剧名 (年份)/Season NN/」（由 server.js 落盘时算 targetDir）
 *
 * 设计原则（沿用 patrol.js 的零依赖 + 依赖注入）：
 *   · 本模块不碰 IO、不碰网络、不碰 state 文件；全部由调用方注入
 *   · 主盘粘性：订阅记住 principalSink + principalDir，新集优先回原盘原目录
 *   · 集号去重：collected[] 存已收集集号，绝不重复下发同一集
 *   · 完结判断：只有 Tmdb 明确返回 ended===true 才停；unknown 标黄人工确认
 *   · 傻瓜式：巡检一次产出「该落什么」的指令列表，server.js 调 Save.saveBatch
 *
 * 订阅数据结构：
 * {
 *   id, title, year, tmdbId, doubanId, kind:'series'|'share',
 *   season, status:'active'|'paused'|'ended'|'manual',
 *   principalSink, principalDir, targetTemplate,
 *   collected:[1,2,3], lastCheck, lastNew, createdAt,
 *   shareUrl, sharePasscode, shareFiles:[...],   // kind=share 时用
 *   note, autoStopOnEnded:true
 * }
 * ==========================================================================*/
'use strict';

var VERSION = require('./version.json').product;
/* v0.27.25：季号识别/偏移的唯一实现住在 searchlogic（与探盘共用一套） */
var Logic = require('./searchlogic.js');
var Prefilter = require('./prefilter.js');
/* v0.31.36：夸克搬运中 QQ 115 并行抢占的纯判定层（只放行 QQ 的 115，其余照旧） */
var Qq115Preempt = require('./qq115-preempt.js');
/* v0.22.1：按用户明确规则——115 直存 / 磁力离线 / 阿里哈希匹配均不经过真实下载流量，
 * 不设任何转存数量上限（此前自创的 10/100 上限全部撤销）。
 * v0.22.6：用户从未定过「夸克 10 集上限」，此前的按集数拦截属实现误会，已删除。
 * 夸克唯一限制是容量：无论电影还是剧集，单次暂存需要的容量超过 10GB 就跳过换源。 */
var MAX_SUBS = 200;

function now() { return new Date().toISOString(); }
function clone(o) { return JSON.parse(JSON.stringify(o)); }
function str(v) { return v == null ? '' : String(v); }

/* v0.27.4：manual 订阅有两种语义，必须分开——
 * ①「非4K拦截」：铁律1 要求暂停工作等 Libin 拍板，不自动巡检；
 * ②「完结状态未知」：仅 TMDB/代理不可用，追更跟踪不能停，每小时照常搜索/硬闸/落盘。 */
function isHiresHold(sub) {
  return !!sub && sub.status === 'manual' &&
    str(sub.endedReason).indexOf('非4K拦截') === 0;
}
/* v0.27.41：订阅策略选「等你提供资源」也曾是主动暂停；v0.27.42 起三档策略都保留自动链路，
 * 不再因策略值把整条订阅停下（停下只由 4K 闸/HOLD 决定）。 */
function isIntentHold(sub) {
  return isHiresHold(sub);
}
function uid() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function newId() { return uid(); }

/* ---- 每剧独立调度（最多 6 个时间点） ---- */
var MAX_TIME_SLOTS = 6;
/* 追平后的元数据轮间隔：由设置页的全局档期检查间隔传入，默认 60 分钟。 */
/* v0.27.70（Libin 2026-11-24 口径）：TMDB 的「已播数」在国漫上常常慢半拍
 *（SVIP 提前看、TMDB 隔天才记账），导致明明已经出了新集，影契还判「已追平」。
 * 解决：以 TMDB 自己给的 nextEpisode.airDate 为准——到了播出日、且过了当天
 * AIR_READY_HOUR（北京时间，默认 18 点，覆盖 SVIP 晚间提前看），就把这一集
 * 当成「应该已经出了」，临时抬到终点去搜；搜到并落盘后由盘上最大集自然接管。
 * 只允许越过 TMDB 已播数最多 2 集，且只在播出日之后 5 天内生效，避免长期试探。 */
var AIR_READY_HOUR = (function () {
  var n = Number(process.env.CINE_AIR_READY_HOUR);
  return (isFinite(n) && n >= 0 && n <= 23) ? n : 18;
})();
var AIR_PROBE_MAX_LEAD = 2;
var AIR_PROBE_STALE_MS = 5 * 24 * 3600 * 1000;
var HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
var WEEK_CHARS = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 0, '天': 0 };
var DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function datePartsOf(iso) {
  var m = DATE_RE.exec(str(iso).trim());
  if (!m) return null;
  var y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (!(y > 2000 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null;
  var check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  return { y: y, mo: mo, d: d };
}

/* 新排播集的来源日期按北京时间比较。盘搜给出的纯日期也按北京时间 00:00 解释，
 * 含时区的时间保留其绝对时刻；缺失/不可信证据不会被本模块猜成今天。 */
function sourceTimeMs(value) {
  var s = typeof value === 'number' && isFinite(value) && Math.floor(value) === value
    ? String(value) : str(value).trim();
  if (!s) return 0;
  if (/^(?:\d{10}|\d{13})$/.test(s)) {
    var numeric = Number(s), numericMs = s.length === 10 ? numeric * 1000 : numeric;
    return numericMs >= 946684800000 && numericMs <= 4102444800000 ? numericMs : 0;
  }
  if (/^\d+$/.test(s)) return 0;
  var dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (dateOnly) {
    var dp = datePartsOf(s);
    return dp ? Date.UTC(dp.y, dp.mo - 1, dp.d) - 8 * 3600000 : 0;
  }
  /* 盘搜有些版本返回不带时区的 ISO/SQL 时间；其来源站按北京时间展示，按 +08 解释。 */
  var localCn = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)$/.exec(s);
  var parsed = Date.parse(localCn ? localCn[1] + 'T' + localCn[2] + '+08:00' : s);
  return isFinite(parsed) ? parsed : 0;
}

function beijingDateOf(value) {
  var ms = sourceTimeMs(value);
  if (!ms) return '';
  try { return new Date(ms + 8 * 3600000).toISOString().slice(0, 10); } catch (e) { return ''; }
}

function pendingAirFloors(sub, nowValue) {
  sub = sub || {};
  var nowMs = typeof nowValue === 'number' ? nowValue : (sourceTimeMs(nowValue) || Date.now());
  var today = beijingDateOf(nowMs), missing = Array.isArray(sub.missingEpisodes) ? sub.missingEpisodes : [];
  if (!today) return [];
  var missingMap = Object.create(null), seen = Object.create(null);
  missing.forEach(function (n) { n = Number(n); if (n > 0) missingMap[n] = 1; });
  return (Array.isArray(sub.airDateFloors) ? sub.airDateFloors : []).filter(function (item) {
    var ep = Number(item && item.episode), airDate = str(item && item.airDate);
    if (!(ep > 0) || !missingMap[ep] || !datePartsOf(airDate) || airDate > today || seen[ep]) return false;
    seen[ep] = 1;
    return true;
  }).map(function (item) {
    return { episode: Number(item.episode), airDate: str(item.airDate) };
  });
}

function mergeAirDateFloors(existing, currentFloor, collected, nowValue) {
  var nowMs = typeof nowValue === 'number' ? nowValue : (sourceTimeMs(nowValue) || Date.now());
  var today = beijingDateOf(nowMs), have = Object.create(null), byEpisode = Object.create(null);
  (Array.isArray(collected) ? collected : []).forEach(function (n) {
    n = Number(n); if (n > 0) have[n] = 1;
  });
  (Array.isArray(existing) ? existing : []).forEach(function (f) {
    var ep = Number(f && f.episode), date = str(f && f.airDate);
    if (ep > 0 && !have[ep] && datePartsOf(date)) byEpisode[ep] = { episode: ep, airDate: date, source: str(f.source) };
  });
  var currentEpisode = Number(currentFloor && currentFloor.episode), currentDate = str(currentFloor && currentFloor.airDate);
  if (today && currentEpisode > 0 && !have[currentEpisode] && datePartsOf(currentDate) && currentDate <= today) {
    byEpisode[currentEpisode] = { episode: currentEpisode, airDate: currentDate,
      source: str(currentFloor.source) || 'tmdb-next-episode' };
  }
  return Object.keys(byEpisode).map(function (ep) { return byEpisode[ep]; })
    .sort(function (a, b) { return Number(a.episode) - Number(b.episode); });
}

function todayAirTargets(sub, nowValue) {
  var today = beijingDateOf(typeof nowValue === 'number' ? nowValue : (sourceTimeMs(nowValue) || Date.now()));
  if (!today) return [];
  return pendingAirFloors(sub, nowValue).filter(function (item) { return item.airDate === today; });
}

function candidateDateEvidence(candidate) {
  var c = candidate || {}, kind = '', value = '';
  if (c.dateEvidence === 'pansou-published' || c.postedAtEvidence === 'pansou') {
    kind = '盘搜来源时间'; value = c.publishedAt || c.postedAt;
  }
  var ms = sourceTimeMs(value);
  return ms ? { at: ms, date: beijingDateOf(ms), kind: kind } : null;
}

function candidateShareEvidence(candidate) {
  var c = candidate || {};
  if (c._qq !== true || c.shareAtEvidence !== 'qq-message') return null;
  var ms = sourceTimeMs(c.shareAt);
  return ms ? { at: ms, date: beijingDateOf(ms), kind: 'QQ群分享时间', qualifies: false } : null;
}

function candidateMeetsAirDate(candidate, airDate) {
  var evidence = candidateDateEvidence(candidate);
  return !!(evidence && evidence.date && evidence.date >= str(airDate));
}

function fileUpdateDateEvidence(file) {
  var f = file || {};
  if (f.sourceUpdatedAtEvidence !== 'quark-file-updated-at') return null;
  var ms = sourceTimeMs(f.sourceUpdatedAt);
  return ms ? { at: ms, date: beijingDateOf(ms), kind: '夸克文件更新时间' } : null;
}

function airWaitKey(subId, episode, airDate) {
  return 'wait-air-source|' + str(subId) + '|' + Number(episode) + '|' + str(airDate);
}

/* 官方排档期里的「周六十点 / 每周日10:00 / 14点20」这类文案，按 nextAir 的日期取对应星期的时刻。
 * 取不到就返回空串，交给 AIR_READY_HOUR 兜底；不拿别的星期的更新时间硬套。 */
function ruleAirTime(rule, dateIso) {
  var dp = datePartsOf(dateIso);
  if (!dp) return '';
  var weekday = new Date(Date.UTC(dp.y, dp.mo - 1, dp.d)).getUTCDay();
  var text = str(rule);
  var re = /周([一二三四五六日天])\s*(\d{1,2})(?:\s*[:：点时分]\s*(\d{1,2}))?/g, m;
  while ((m = re.exec(text)) !== null) {
    var want = WEEK_CHARS[m[1]];
    if (want !== weekday) continue;
    var hh = Number(m[2]), mm = m[3] === undefined ? 0 : Number(m[3]);
    if (hh <= 23 && mm <= 59) return ('0' + hh).slice(-2) + ':' + ('0' + mm).slice(-2);
  }
  /* 官方页只写「14点20更新」、没有星期时，才按这个时刻；有多组时刻则视为不明确，仍回退 18:00。 */
  if (text.indexOf('周') < 0) {
    var times = [], reTime = /(\d{1,2})\s*(?:[:：点时分])\s*(\d{1,2})/g, tm;
    while ((tm = reTime.exec(text)) !== null) {
      var h2 = Number(tm[1]), m2 = Number(tm[2]);
      if (h2 <= 23 && m2 <= 59) times.push(('0' + h2).slice(-2) + ':' + ('0' + m2).slice(-2));
    }
    if (times.length === 1) return times[0];
  }
  return '';
}

/* Muse 2026-12-25（超前点播档期）：官方规则常是双档，如优酷
 * 「每周日10点VIP更新，每周六10点SVIP抢先看」。TMDB next_episode_to_air
 * 只给一个日期（可能是 VIP 日、也可能已是 SVIP 日），界面旧逻辑又只认
 * 规则里第一个「每周X」，于是显示周日、调度却按周六，三部剧标准不一。
 * 统一口径：只要规则里有 SVIP/抢先/超前/提前 子句，档期一律以超前档为准；
 * 每部剧可用 platformSchedule.airOffsetDays 手动偏移（-7..7，手动优先），
 * platformSchedule.preferEarlyAir=false 可关掉自动超前。 */
function ruleClauses(rule) {
  var text = str(rule), out = [];
  var re = /每周([一二三四五六日天])\s*(\d{1,2})(?:\s*[:：点时分]\s*(\d{1,2}))?/g, m;
  while ((m = re.exec(text)) !== null) {
    var hh = Number(m[2]), mm = m[3] === undefined ? 0 : Number(m[3]);
    if (hh > 23 || mm > 59) continue;
    /* 子句尾巴：到下一个「每周」或句末为止，用来判断这档是不是超前档 */
    var tail = text.slice(re.lastIndex, re.lastIndex + 24);
    var cut = tail.indexOf('每周');
    if (cut >= 0) tail = tail.slice(0, cut);
    out.push({
      weekday: WEEK_CHARS[m[1]],
      time: ('0' + hh).slice(-2) + ':' + ('0' + mm).slice(-2),
      early: /SVIP|抢先|超前|提前/i.test(tail)
    });
  }
  return out;
}

function earlyAirRule(rule) {
  var clauses = ruleClauses(rule);
  for (var i = 0; i < clauses.length; i++) if (clauses[i].early) return clauses[i];
  return null;
}

function shiftDateIso(dateIso, days) {
  var dp = datePartsOf(dateIso);
  if (!dp || !days) return str(dateIso);
  var d = new Date(Date.UTC(dp.y, dp.mo - 1, dp.d + days));
  return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2)
    + '-' + ('0' + d.getUTCDate()).slice(-2);
}

/* 有效下一集档期：TMDB 原始 nextAir + 官方规则超前档/手动偏移。
 * 返回新对象（不改入参）；airSource 标明口径，airDateRaw 保留 TMDB 原日期备查。 */
function effectiveNextAir(sub) {
  var n = sub && sub.nextAir;
  if (!n || !datePartsOf(n.airDate)) return n || null;
  var ps = (sub && sub.platformSchedule) || {};
  var out = {
    season: Number(n.season) || 0,
    episode: Number(n.episode) || 0,
    airDate: str(n.airDate),
    airTime: str(n.airTime),
    airTimeEst: n.airTimeEst === true
  };
  var offset = Number(ps.airOffsetDays);
  if (isFinite(offset) && offset !== 0 && Math.abs(offset) <= 7) {
    out.airDateRaw = out.airDate;
    out.airDate = shiftDateIso(out.airDate, Math.round(offset));
    out.airSource = 'manual-offset';
    out.airOffsetDays = Math.round(offset);
    return out;
  }
  if (ps.preferEarlyAir === false) return out;
  var clauses = ruleClauses(ps.rule);
  var early = null;
  clauses.forEach(function (c) { if (c.early && !early) early = c; });
  if (!early) return out;
  var dp = datePartsOf(out.airDate);
  var weekday = new Date(Date.UTC(dp.y, dp.mo - 1, dp.d)).getUTCDay();
  if (weekday !== early.weekday) {
    /* 只在 TMDB 日期正好落在规则的另一档（如周日 VIP）时才平移到超前档，
       避免拿无关日期乱猜；平移取同周内最近的超前星期（周日→周六 = -1）。 */
    var onOtherClause = clauses.some(function (c) { return !c.early && c.weekday === weekday; });
    if (!onOtherClause) return out;
    var delta = (early.weekday - weekday + 7) % 7;
    if (delta > 3) delta -= 7;
    out.airDateRaw = out.airDate;
    out.airDate = shiftDateIso(out.airDate, delta);
    out.airOffsetDays = delta;
  }
  out.airTime = early.time;
  out.airTimeEst = false;
  out.airSource = 'svip-early';
  return out;
}

/* v0.29.6：时刻要能说清「这是真的还是兜底估的」。
   来源优先级不变（下一集自带 > 官方页「周X几点」 > AIR_READY_HOUR 兜底），
   但把来源一起返回，界面才知道要不要标「预估」。 */
function airTimeInfo(sub) {
  var n = effectiveNextAir(sub);
  if (n && n.airSource === 'svip-early') return { time: str(n.airTime), source: 'svip-early' };
  if (n && HHMM_RE.test(str(n.airTime))) return { time: str(n.airTime), source: 'nextAir' };
  var t = ruleAirTime(sub && sub.platformSchedule && sub.platformSchedule.rule, n && n.airDate);
  if (t) return { time: t, source: 'rule' };
  return { time: ('0' + AIR_READY_HOUR).slice(-2) + ':00', source: 'default' };
}

function airTimeFor(sub) {
  return airTimeInfo(sub).time;
}

/* 下一集的北京时间戳（UTC 毫秒）。日期无效返回 0；时刻优先 nextAir.airTime，
 * 其次官方页的「周X几点」，最后按 AIR_READY_HOUR（默认 18:00）兜底。 */
function airAtFor(sub) {
  var n = effectiveNextAir(sub);
  var dp = datePartsOf(n && n.airDate);
  if (!dp) return 0;
  var t = airTimeFor(sub);
  var tm = /^(\d{2}):(\d{2})$/.exec(t);
  if (!tm) return 0;
  return Date.UTC(dp.y, dp.mo - 1, dp.d, Number(tm[1]) - 8, Number(tm[2]), 0);
}

/* 下一次元数据检查时间：有未到点的明确档期就等档期；无档期/档期已过则从 lastCheck 起算日检间隔。 */
function nextCheckAt(sub, nowMs, dailyMs) {
  var now = Number(nowMs) || Date.now();
  /* v0.27.92：已经播出的缺口优先于下一集档期——有缺口时不能因为“下一集还没播”就等到那天，
     否则界面写「现在继续搜」，调度却在等更新。 */
  var gaps = Array.isArray(sub && sub.missingEpisodes) ? sub.missingEpisodes.length : 0;
  if (!gaps && sub && sub.progress && Number(sub.progress.gapCount) >= 0) {
    gaps = Number(sub.progress.gapCount) || 0;
  }
  if (gaps > 0) return now;
  var airAt = airAtFor(sub);
  if (airAt && airAt > now) return airAt;
  var last = Date.parse(str(sub && sub.lastCheck)) || 0;
  var gap = Number(dailyMs) > 0 ? Number(dailyMs) : 24 * 3600 * 1000;
  var next = last + gap;
  if (!last || next <= now) return now;
  return next;
}

/* P1: bounded search expansion. Search terms carry identity/context only;
 * image quality remains a downstream hard gate after link probing. */
function planExpansionQueries(sub, opts) {
  sub = sub || {}; opts = opts || {};
  var limit = opts.limit == null ? 16 : Math.max(0, Math.min(24, Number(opts.limit) || 0));
  var maxEpisodes = opts.maxEpisodeQueries == null ? 4 : Math.max(0, Math.min(8, Number(opts.maxEpisodeQueries) || 0));
  var title = str(sub.title || sub.name).trim();
  if (!title || !limit) return [];
  var names = [title, sub.originalTitle, sub.tmdbName].concat(sub.aliases || [], sub.searchAliases || [], sub.alternateTitles || [])
    .map(function (x) { return str(x).replace(/\s+/g, ' ').trim(); }).filter(Boolean);
  var normalizedNames = Object.create(null), uniqueNames = [];
  names.forEach(function (name) {
    var key = name.toLocaleLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
    if (!key || normalizedNames[key]) return;
    normalizedNames[key] = true; uniqueNames.push(name);
  });
  var season = Math.max(0, Number(sub.season) || 0);
  var year = str(sub.year).trim();
  var missing = (opts.missingEpisodes || sub.missingEpisodes || [])
    .map(Number).filter(function (n, i, a) { return Number.isInteger(n) && n > 0 && a.indexOf(n) === i; })
    .sort(function (a, b) { return a - b; });
  var terms = [], seen = Object.create(null);
  function add(query, kind, episode) {
    query = str(query).replace(/\s+/g, ' ').trim();
    var key = query.toLocaleLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
    if (!key || seen[key]) return;
    seen[key] = true;
    terms.push({ query: query, kind: kind, episode: episode || 0 });
  }
  (opts.excludeQueries || []).forEach(function (q) {
    var key = str(q).toLocaleLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
    if (key) seen[key] = true;
  });
  var episodeOffset = Math.max(0, Number(opts.episodeOffset) || 0);
  function addMissingEpisodeTerms() {
    var freshEpisodes = 0;
    if (!maxEpisodes) return;
    missing.slice(episodeOffset).some(function (ep) {
      var before = terms.length;
      uniqueNames.slice(0, 4).forEach(function (name) {
        if (season > 0) add(name + ' S' + pad2(season) + 'E' + pad2(ep), 'missing-episode', ep);
        add(name + ' 第' + ep + '集', 'missing-episode', ep);
      });
      add(title + ' ' + ep, 'missing-episode', ep);
      /* Exhausted earlier episodes must not consume this round's budget.
       * Otherwise a large missing set can never reach its ninth episode after
       * every form for the first eight has already been searched. */
      if (terms.length > before) freshEpisodes++;
      return freshEpisodes >= maxEpisodes;
    });
  }
  /* The first round broadens identity (aliases/year/season) before episode terms.
   * A continuation round gives its bounded query budget to the next still-missing
   * episodes first; otherwise a small limit can be consumed by repeated metadata
   * forms and never reach the later gap that triggered the round. */
  if (episodeOffset > 0 || opts.prioritizeEpisodes === true) addMissingEpisodeTerms();
  uniqueNames.slice(1).forEach(function (name) { add(name, 'alias'); });
  uniqueNames.forEach(function (name) {
    if (year && name.indexOf(year) < 0) add(name + ' ' + year, 'year');
  });
  if (season > 0) {
    add(title + ' S' + pad2(season), 'season');
    add(title + ' 第' + season + '季', 'season');
  }
  if (episodeOffset <= 0 && opts.prioritizeEpisodes !== true) addMissingEpisodeTerms();
  return terms.slice(0, limit);
}

/* Previously successful links are useful only as candidate sources. They must be
 * rechecked and probed this round; a historic success never counts as landed now.
 * The caller must provide these as ordinary candidates to the existing LinkCheck,
 * drive-health, magnet-health, 4K, and CD2 save/reconcile pipeline. */
function historicalShareCandidates(saves, sub, opts) {
  sub = sub || {}; opts = opts || {};
  var nowMs = opts.nowMs == null ? Date.now() : Number(opts.nowMs);
  var maxAgeMs = Number(opts.maxAgeMs) > 0 ? Number(opts.maxAgeMs) : 90 * 86400000;
  var limit = opts.limit == null ? 5 : Math.max(0, Math.min(20, Number(opts.limit) || 0));
  var gaps = (opts.missingEpisodes || sub.missingEpisodes || []).map(Number)
    .filter(function (n, i, a) { return Number.isInteger(n) && n > 0 && a.indexOf(n) === i; })
    .sort(function (a, b) { return a - b; });
  var targetDirs = Array.isArray(opts.targetDirs) ? opts.targetDirs.slice()
    : (opts.targetDir ? [opts.targetDir] : gaps.map(function (ep) { return renderTarget(sub, ep); }));
  var targetSet = Object.create(null);
  targetDirs.map(cleanDirInput).filter(Boolean)
    .forEach(function (d) { targetSet[d] = true; });
  if (!Object.keys(targetSet).length || !gaps.length || !limit) return [];
  var minEp = gaps[0], maxEp = gaps[gaps.length - 1], seen = Object.create(null), out = [];
  var supported = { '115': true, magnet: true, ed2k: true, quark: true };
  (Array.isArray(saves) ? saves : []).slice().reverse().forEach(function (row) {
    if (out.length >= limit || !row || row.ok !== true || row.pending === true) return;
    if (row.verification && row.verification.ok === false) return;
    if (/quality_pending|pending_verify|verify_failed|relay_pending/i.test(str(row.code))) return;
    /* persistSaves intentionally stores only a subset of a result and omits its
     * `pending` boolean. Use durable text as a second guard against reusing a
     * cross-drive transfer that was accepted but has not finished landing. */
    if (/(?:等待|稍后|未完成|待回读|正在搬到\s*115|后台进行|任务进行中|pending|转存任务.*提交|提交.*后台)/i
      .test(str(row.message) + ' ' + str(row.verification && row.verification.detail))) return;
    if (!targetSet[cleanDirInput(row.targetDir)]) return;
    var at = Date.parse(row.at || '');
    if (!isFinite(at) || at <= 0 || at > nowMs || nowMs - at > maxAgeMs) return;
    var link = row.link || {};
    var drive = str(link.brand || row.source).toLowerCase();
    var id = str(link.shareId || link.infoHash).trim();
    var url = str(link.url || '').trim();
    if (!supported[drive] || !id || !url) return;
    var key = drive + ':' + id.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    var passcode = typeof link.passcode === 'string' ? link.passcode : '';
    out.push({
      title: str(sub.title) + ' ' + (seasonLabel(sub.season) || '') + ' ' + minEp + '-' + maxEp + '（历史成功分享复查）',
      url: url, passcode: passcode, password: passcode,
      drive: drive, brand: drive, infoHash: drive === 'magnet' || drive === 'ed2k' ? id : '',
      shareId: id, episode: { from: minEp, to: maxEp, season: Number(sub.season) || 0 },
      source: '历史成功分享复查', _historicalReview: true, _historyAt: row.at,
      _historyProbeRequired: true
    });
  });
  return out;
}

function seasonLabel(season) {
  var n = Number(season) || 0;
  return n > 0 ? 'S' + pad2(n) : '';
}

/* Decide the next expansion only from a fresh post-save CD2 reconcile. Candidate
 * counts and optimistic actions are deliberately ignored. */
function shouldExpandAfterReconcile(input) {
  input = input || {};
  if (input.reconciled !== true || !Array.isArray(input.missingAfter)) {
    return { continue: false, reason: 'awaiting-cd2-reconcile', addedEpisodes: 0 };
  }
  var before = Array.isArray(input.missingBefore) ? input.missingBefore.map(Number) : [];
  var after = input.missingAfter.map(Number).filter(function (n, i, a) {
    return Number.isInteger(n) && n > 0 && a.indexOf(n) === i;
  }).sort(function (a, b) { return a - b; });
  var afterSet = Object.create(null); after.forEach(function (n) { afterSet[n] = true; });
  var added = before.filter(function (n, i, a) { return Number.isInteger(n) && n > 0 && a.indexOf(n) === i && !afterSet[n]; });
  if (!after.length) return { continue: false, reason: 'all-gaps-reconciled', addedEpisodes: added.length };
  if (input.transferInFlight === true) return { continue: false, reason: 'wait-for-existing-transfer', addedEpisodes: added.length };
  var remaining = Math.max(0, Number(input.remainingQueries) || 0);
  var maxRounds = Math.max(1, Number(input.maxRounds) || 3);
  var round = Math.max(0, Number(input.round) || 0);
  if (!remaining || round >= maxRounds) return { continue: false, reason: 'expansion-budget-exhausted', addedEpisodes: added.length };
  return { continue: true, reason: added.length ? 'some-gaps-filled-continue-with-reconciled-gaps' : 'gaps-remain-try-next-query',
    addedEpisodes: added.length, missingEpisodes: after };
}

/* v0.27.71（Libin 2026-11-24 场景）：QQ 群里一条消息可能带两个转存链接，或一个链接里
 * 有两部不同的剧（例如「一念永恒」和「遮天」）。探盘拿到文件清单后，先按订阅剧名过滤：
 * 文件名/路径里有本剧连续两字重合的才参与挑集；一条都不重合（分享里只有 01.mp4 这种
 * 纯集号命名）才退回全量，避免把「遮天」的文件当「一念永恒」转走。 */
function fileHasTitle(name, identity) {
  /* A share may put the work title in its folder while files are bare S04E01.
   * Keep the full relative path as evidence; dropping the parent folder would
   * reject valid season packs before the episode mapper can inspect them. */
  return Prefilter.titleIdentityMatch(str(name), identity);
}
function probeScopedToTitle(pr, identity, candTitle) {
  if (!pr || !pr.ok || !Array.isArray(pr.epFiles) || !pr.epFiles.length) return pr;
  var title = str(typeof identity === 'string' ? identity : (identity && identity.title));
  if (!title) return pr;
  var keep = pr.epFiles.filter(function (f) {
    return fileHasTitle(str(f && (f.path || f.name)), identity);
  });
  /* v0.29.22（仙逆 170 事故，P0）：整条分享里一个文件都不带本剧标题 → 判外来源，整条拒收。
   * 旧逻辑「一条都不重合就退回全量」，本意是兼容 01.mp4 这种纯集号命名，
   * 实际后果是一部《凡人修仙传》分享（171-第171话…重返天南19…）被按集号当成本剧第 171 集转走，
   * 落进仙逆目录、被对账计成已收，把「盘上最大集」顶到 175，缺口 170 从此永远补不上。 */
  if (!keep.length) {
    /* v0.31.10（Libin 2026-12-15：115 上明明有 4K 整包却被判外来源）：
     * 国内剧的 115 整包常用英文名/纯集号命名文件（实测云初令：Yunchu's Vengeance.2026.S01E01…，
     * 另一包直接是 01.mkv / 02.mkv），逐文件匹配中文剧名必然全灭，导致整条分享被当外来源丢掉。
     * 现在：分享内文件「一个中文都没有」，而候选标题里明确写了本剧名 → 认这个整包属于本剧。
     * 仙逆 170 事故那种（《凡人修仙传》分享混进仙逆）不受影响：文件名带中文且不是本剧，照旧拒收。 */
    var hasCnName = (pr.epFiles || []).some(function (f) {
      return /[\u4e00-\u9fff]/.test(str(f && (f.name || f.path)));
    });
    if (!hasCnName && fileHasTitle(str(candTitle), identity)) {
      keep = pr.epFiles.slice();
    }
    /* v0.31.12（Libin 2026-12-15：115 上的 110GB 整包还是被当外来源杀了）：
     * 盘搜站会把标题截断成一个字（实测云初令那条 42 文件 / 110.2GB 的 115 包，标题就一个字「提」），
     * 标题里判不出剧名 → 上面那条兜底也救不回来，可探盘已经拿到 42 个连续集号。
     * 现在：分享里一个中文都没有，且文件名是**纯集号**（01.mkv 这种，主干里没有字母/汉字）
     * + 探盘认出 ≥3 个集号 → 认可归属。
     * 依据：候选本来就是按本剧名搜出来的，纯集号文件不携带任何别的剧信息，没有「串剧」证据；
     * 而带英文剧名的包（Yunchu's Vengeance…）不在放宽范围——那种该用英文名去对，判不了就不猜。 */
    var pureEpNames = (pr.epFiles || []).length >= 3 && (pr.epFiles || []).every(function (f) {
      var b = str(f && (f.name || f.path)).replace(/\.[A-Za-z0-9]{2,4}$/, '');
      return !/[A-Za-z\u4e00-\u9fff]/.test(b);
    });
    if (!keep.length && !hasCnName && pureEpNames) {
      keep = pr.epFiles.slice();
      pr.weakScope = true;
    }
  }
  if (!keep.length) {
    return Object.assign({}, pr, {
      epFiles: [], files: [], foreignAll: true, titleScoped: true,
      foreignSample: (pr.epFiles || []).slice(0, 3).map(function (f) { return str(f && (f.name || f.path)); })
    });
  }
  if (keep.length === pr.epFiles.length) return pr;
  return Object.assign({}, pr, {
    epFiles: keep,
    files: Array.isArray(pr.files) ? pr.files.filter(function (f) {
      return fileHasTitle(str(f && (f.path || f.name)), title);
    }) : pr.files,
    titleScoped: true
  });
}

/* v0.29.22（仙逆 170 事故）：集号天花板。
 * 追更窗口原本是「盘上最大集 + window」，而盘上最大集会被别剧文件顶高
 * （凡人修仙传 171-175 混进仙逆目录后 maxC=175，窗口随之抬到 185），
 * 结果 171-175 反而成了「窗口内的缺集」，每轮继续收。
 * 天花板取「官方档期已播集 / authorityTotal」的较大值：既守住已播上限，
 * 又不怕 TMDB 慢一天把真更新挡在外面。 */
function episodeCeiling(sub) {
  var auth = Number(sub && sub.authorityTotal) || 0;
  var ps = (sub && sub.platformSchedule) || {};
  var abs = Number(ps.absLatest) || 0;
  var lat = Number(ps.latest) || 0;
  var base = Number(ps.base);
  if (!isFinite(base)) base = 0;
  var plat = abs > 0 ? abs : (lat > 0 ? base + lat : 0);
  return Math.max(auth, plat);
}

function normalizeSchedule(input) {
  input = input || {};
  var mode = input.mode === 'custom' ? 'custom' : 'global';
  var times = [];
  if (Array.isArray(input.times)) {
    input.times.forEach(function (t) {
      t = str(t).trim();
      if (HHMM_RE.test(t) && times.indexOf(t) < 0) times.push(t);
    });
  }
  times.sort();
  return { mode: mode, times: times.slice(0, MAX_TIME_SLOTS) };
}

/* v0.27.71：官方排档期来源（与上面的 schedule=巡检时间表 分开，别混）。
 * url 是官方专辑页；base 是「本季第 1 集 = 全系列第 base+1 集」的偏移。
 * 例如一念永恒 完结季 第21集 = 52+54+59+21 = 186，base=165。
 * 没有 base 时只能按 1:1，遇到季号对不上就拒绝，不猜。 */
function normalizePlatformSchedule(input) {
  input = input || {};
  var out = {};
  var url = str(input.url).trim();
  if (/^https?:\/\//i.test(url)) out.url = url.slice(0, 300);
  var platform = str(input.platform).trim().toLowerCase();
  if (['tencent', 'youku', 'bilibili', 'iqiyi', 'mgtv'].indexOf(platform) >= 0) out.platform = platform;
  var base = Number(input.base);
  if (isFinite(base) && base >= 0) out.base = Math.round(base);
  var latest = Number(input.latest);
  if (isFinite(latest) && latest > 0) out.latest = Math.round(latest);
  var total = Number(input.total);
  if (isFinite(total) && total > 0) out.total = Math.round(total);
  if (input.rule) out.rule = str(input.rule).slice(0, 80);
  if (input.label) out.label = str(input.label).slice(0, 120);
  if (input.at) out.at = str(input.at).slice(0, 40);
  if (input.okAt) out.okAt = str(input.okAt).slice(0, 40);
  var absLatest = Number(input.absLatest);
  if (isFinite(absLatest) && absLatest > 0) out.absLatest = Math.round(absLatest);
  /* v0.29.5：爱奇艺分集接口给的「最新一集真实上线时刻」，白名单里必须有，否则 normalize 一次就丢 */
  var latestAt = str(input.latestAt).trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(latestAt)) out.latestAt = latestAt.slice(0, 40);
  /* v0.28.8（B 批）：综艺按期对账的字段必须在白名单里，否则 normalize 一次就丢干净，
     订阅又退回「把期当集」的老口径。 */
  if (input.varietyMode === true) out.varietyMode = true;
  var periodLatest = Number(input.periodLatest);
  if (isFinite(periodLatest) && periodLatest > 0) out.periodLatest = Math.round(periodLatest);
  var periodItems = Number(input.periodItems);
  if (isFinite(periodItems) && periodItems > 0) out.periodItems = Math.round(periodItems);
  if (input.unit) out.unit = str(input.unit).slice(0, 8);
  if (Array.isArray(input.periods)) {
    out.periods = input.periods.filter(function (x) {
      return x && Number(x.n) > 0 && /^\d{4}-\d{2}-\d{2}$/.test(str(x.date));
    }).map(function (x) {
      return { n: Number(x.n), date: str(x.date), time: str(x.time).slice(0, 5),
        items: Math.max(1, Math.min(Number(x.items) || 1, 9)) };
    }).slice(-80);
  }
  if (input.lastError) out.lastError = str(input.lastError).slice(0, 120);
  /* Muse 2026-12-25：每剧档期手动偏移/超前档开关，白名单外会被 normalize 丢掉 */
  var airOffsetDays = Number(input.airOffsetDays);
  if (isFinite(airOffsetDays) && airOffsetDays !== 0 && Math.abs(airOffsetDays) <= 7) {
    out.airOffsetDays = Math.round(airOffsetDays);
  }
  if (input.preferEarlyAir === false) out.preferEarlyAir = false;
  return out;
}

/* 自定义模式：当前时间点是否在本剧时间表里；global 模式返回 null 交给调用方 */
function shouldCheckAt(sub, hhmm) {
  if (!sub || !sub.schedule) return null;
  if (sub.schedule.mode === 'custom') return sub.schedule.times.indexOf(hhmm) >= 0;
  return null;
}

/** 规范化订阅输入，返回 {ok, sub, errors} */
function create(input) {
  input = input || {};
  var errors = [];
  var title = str(input.title).trim();
  if (!title) errors.push('剧名不能为空');
  var kind = input.kind === 'share' ? 'share' : 'series';
  if (kind === 'share' && !str(input.shareUrl).trim()) errors.push('分享型订阅必须给 shareUrl');
  if (kind === 'series' && !title) errors.push('剧集型订阅必须给剧名');

  var season = parseInt(input.season, 10);
  if (!isFinite(season) || season < 0) season = 1;

  var sub = {
    id: str(input.id).trim() || newId(),
    title: title,
    originalTitle: str(input.originalTitle).trim().slice(0, 160),
    tmdbName: str(input.tmdbName).trim().slice(0, 160),
    aliases: normalizeSearchNames(input.aliases),
    searchAliases: normalizeSearchNames(input.searchAliases),
    year: str(input.year).trim() || '',
    tmdbId: input.tmdbId ? String(input.tmdbId) : '',
    doubanId: str(input.doubanId).trim(),
    kind: kind,
    season: season,
    status: 'active',
    principalSink: str(input.principalSink).trim(),
    principalDir: cleanDirInput(input.principalDir),
    /* v0.27.54：可显式钉住「最终落盘目录」。用于同一部剧共用已有文件夹的场景
       （如 后会友期 沉浸版 与 后会友期 同目录），钉住后不再按片名追加一层。 */
    pinDir: cleanDirInput(input.pinDir),
    targetTemplate: str(input.targetTemplate).trim(),
    collected: Array.isArray(input.collected)
      ? input.collected.map(Number).filter(function (n) { return isFinite(n) && n > 0; })
      : [],
    lastCheck: '', lastNew: '', createdAt: now(),
    shareUrl: str(input.shareUrl).trim(),
    sharePasscode: str(input.sharePasscode || input.password).trim(),
    shareFiles: [],
    note: str(input.note).trim(),
    autoStopOnEnded: input.autoStopOnEnded !== false,
    /* v0.22.9：起点集号。0/空=从第 1 集开始追到最新；填了就从该集号开始往后追，不回头补。 */
    startEpisode: input.startEpisode ? (Number(input.startEpisode) || 0) : 0,
    /* v0.27.90：剧集计划总集数（TMDB 规划），用于界面区分「计划 / 已播 / 已收」。 */
    plannedTotal: Number(input.plannedTotal) || Number(input.totalEpisodes) || 0,
    seasonMap: cleanSeasonMap(input.seasonMap),
    /* Muse 2026-12-25 auto: allowNon4k 显式落账，缺省 false（非4K铁律），不再靠 undefined 猜 */
    allowNon4k: input.allowNon4k === true,
    /* v0.27.71：官方排档期（专辑页 / 平台 / 季偏移），缺省为空，不影响旧订阅 */
    platformSchedule: normalizePlatformSchedule(input.platformSchedule),
    endedReason: '',
    failures: 0,
    /* v0.27.18（先紧后宽）：缺口起始时间。有缺口首轮记 now，补平即清空；
     * 只用来决定预筛走紧档还是宽档，与清晰度无关。 */
    gapSince: '',
    /* v0.27.42（用户口径）：三档策略都只是「加权/放权」，不关掉任何盘——
     *   chain = 原搜索逻辑：115 直存 → 磁力 → 阿里 → 夸克，限额照常；
     *   quark = 夸克补充：在 chain 之上给夸克两处特权（单次容量闸豁免、补位顺序提前）；
     *   manual = 手动补充：在 chain 之上开放最高权限补资源入口（任意盘链接、跳过预筛/容量/清晰度闸）。 */
    fallback: (function () {
      var fb = str(input.fallback);
      if (fb === 'relay' || fb === 'search' || !fb) fb = 'chain';
      return ['chain', 'quark', 'manual'].indexOf(fb) >= 0 ? fb : 'chain';
    })(),
    /* 每剧独立调度：mode=global 跟随全局巡检时间；mode=custom 用本剧最多 6 个时间点 */
    schedule: normalizeSchedule(input.schedule),
    /* v0.31.0（Libin 口径）：校验文件名。开=刷新订阅信息时按盘上真实文件名核对集数，
       关=只信账面、不回读。缺省开。 */
    verifyByFilename: input.verifyByFilename !== false
  };
  if (!sub.plannedTotal && sub.seasonMap.length) {
    sub.plannedTotal = sub.seasonMap.reduce(function (a, n) { return a + n; }, 0);
  }
  sub.collected = uniq(sub.collected).sort(function (a, b) { return a - b; });
  return { ok: errors.length === 0, sub: sub, errors: errors };
}

function uniq(arr) {
  var seen = {}, out = [];
  (arr || []).forEach(function (v) { if (!seen[v]) { seen[v] = 1; out.push(v); } });
  return out;
}

/** 更新订阅：只合并白名单字段，状态和 collected 由引擎自己维护 */
var EDITABLE = ['title', 'year', 'tmdbId', 'doubanId', 'season', 'status',
  'principalSink', 'principalDir', 'pinDir', 'targetTemplate', 'shareUrl', 'sharePasscode',
  'note', 'autoStopOnEnded',
  /* v0.22.9：起点集号。0/空=从第 1 集开始；填了就从该集号开始往后追。
   * 旧的 numbering/seasonOffsets（长番自动换算）和 followFrom 已删除——
   * 番号完全跟随用户选定的 TMDB 版本，代码不做长版/短版自动换算。 */
  'startEpisode',
  /* v0.27.23：每季集数表（累积编号换算用），形如 [52,54,59,35]。
   * 只在该剧「订阅按连续编号、源按第N季另起编号」时才需要填；不填则行为与旧版完全一致。 */
  'seasonMap',
  /* v0.27.71：官方排档期专辑页与季偏移 */
  'platformSchedule',
  /* v0.27.41：用户可改的来源策略 */
  'allowNon4k', 'fallback',
  /* v0.27.42：待确认时用户点「放行」的回执——一次性 4K 放行 + 明确「接着追」的确认 */
  'allowNon4KOnce', 'manualAck', 'manualEnd',
  /* v0.31.0：校验文件名（刷新订阅信息时按真实文件名核对集数） */
  'verifyByFilename', 'originalTitle', 'aliases', 'searchAliases'];

function normalizeSearchNames(value) {
  var out = [], seen = Object.create(null);
  (Array.isArray(value) ? value : (value ? [value] : [])).forEach(function (item) {
    var name = str(item).replace(/\s+/g, ' ').trim().slice(0, 160);
    var key = name.toLocaleLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
    if (!key || seen[key]) return;
    seen[key] = true;
    out.push(name);
  });
  return out.slice(0, 20);
}

function update(sub, patch) {
  if (!sub) return null;
  var out = clone(sub);
  Object.keys(patch || {}).forEach(function (k) {
    if (EDITABLE.indexOf(k) < 0) return;
    out[k] = patch[k];
  });
  if (patch.schedule) out.schedule = normalizeSchedule(patch.schedule);
  if (patch.platformSchedule) out.platformSchedule = normalizePlatformSchedule(patch.platformSchedule);
  if (Array.isArray(patch.aliases)) out.aliases = normalizeSearchNames(patch.aliases);
  if (Array.isArray(patch.searchAliases)) out.searchAliases = normalizeSearchNames(patch.searchAliases);
  if (patch.originalTitle !== undefined) out.originalTitle = str(patch.originalTitle).trim().slice(0, 160);
  /* v0.27.49：principalDir 一律存「纯父目录」——剥 115:/ 这类盘别名前缀、去首尾斜杠。
   * 旧版原样存过 115:/影契，落盘层会把 115: 当成一层真实目录名。 */
  if (typeof out.principalDir === 'string') out.principalDir = cleanDirInput(out.principalDir);
  if (typeof patch.principalDir === 'string') out.principalDir = cleanDirInput(patch.principalDir);
  if (typeof out.pinDir === 'string') out.pinDir = cleanDirInput(out.pinDir);
  if (Array.isArray(patch.collected)) {
    out.collected = uniq(patch.collected.map(Number).filter(function (n) { return isFinite(n) && n > 0; }))
      .sort(function (a, b) { return a - b; });
  }
  if (['active', 'paused', 'standing', 'ended', 'manual'].indexOf(out.status) < 0) out.status = 'active';
  /* v0.27.42：用户点过「放行」= 已人工确认过这部，写死一句标记，
   * 后面每轮巡检看到它就不再因为「完结状态未知」把订阅翻回待确认。 */
  if (patch && patch.manualAck === true) {
    out.status = 'active';
    out.nextCheck = '';
    out.manualAck = true;
    out.endedReason = '手动确认：完结状态待定，继续追更';
    out.endedNote = '';
  }
  /* v0.27.43：用户点「按已完结停掉」= 人工确认完结，直接落 ended 并写明来源。 */
  if (patch && patch.manualEnd === true) {
    out.status = 'ended';
    out.nextCheck = '';
    out.endedReason = '用户确认已完结';
    out.endedNote = '';
  }
  return out;
}

/**
 * 核心：巡检一条订阅，产出「待落盘指令」与新状态。
 *
 * 注入依赖 deps：
 *   search(keyword, sub)      → Promise<候选数组>（复用 /api/recall 的 rank 结果）
 *   listShare(sub)            → Promise<文件数组>，分享型用（115 snap）
 *   precheck(candidates)      → Promise<检查数组>（复用 LinkCheck.checkMany）
 *   checkEnded(sub)           → Promise<{ended, source, reason}>（复用 Tmdb.resolveEnded）
 *   nowMs                     → 可选，便于单测
 */
/**
 * v0.22.9：权威集数的唯一出处（v0.27.50 起口径改为「已播集数」）。
 * 规则：以用户选定的 TMDB 版本为准，但只取 air_date 已过的集——没播的集不是缺口，不进待补。
 * 不做长版/短版的自动判断，也不根据盘上集号反向纠偏：用户选哪个版本就用哪个，代码不猜。
 */
function resolveAuthority(endInfo, sub) {
  var season = Number((sub || {}).season || 0);
  var e = endInfo || {};
  var hasAired = (typeof e.airedEpisodes === 'number');
  /* season=0：用户显式选「全剧/长番」，权威取该 TMDB 条目的已播总集数。 */
  if (season <= 0) {
    if (hasAired) return e.airedEpisodes;
    return Number(e.totalEpisodes) || 0;
  }
  /* season=N：用户显式选某一季，只取该季已播集数；TMDB 没给逐季已播时回退到该季规划集数。 */
  if (hasAired && e.airedBySeason && typeof e.airedBySeason[season] === 'number') return e.airedBySeason[season];
  var t = 0;
  if (Array.isArray(e.seasons)) {
    var mine = e.seasons.filter(function (s) { return Number(s.season) === season; })[0];
    if (mine) t = Number(mine.episodes) || 0;
  }
  if (!t) t = Number(e.totalEpisodes) || 0;
  return t;
}

/** 计划总集数（TMDB 的整季/整剧规划），与「已播集数」分开。
 *  season=0 取整剧规划；season=N 取该季 episode_count。 */
function plannedTotalOf(endInfo, sub) {
  var season = Number((sub || {}).season || 0);
  var e = endInfo || {};
  var t = 0;
  if (season > 0 && Array.isArray(e.seasons)) {
    var mine = e.seasons.filter(function (s) { return Number(s.season) === season; })[0];
    if (mine) t = Number(mine.episodes) || 0;
  }
  if (!t) t = Number(e.totalEpisodes) || 0;
  return t;
}

/** 把「第 s 季第 ep 集」换算成订阅用的连续编号；换不出就返回 0（绝不猜）。 */
function absEpOf(season, episode, sub) {
  var s = Number(season) || 1, e = Number(episode) || 0;
  if (!(e > 0)) return 0;
  var subSeason = Number((sub || {}).season) || 0;
  if (subSeason > 0) return s === subSeason ? e : 0;
  if (s === 1) return e;
  var smap = Array.isArray((sub || {}).seasonMap) ? sub.seasonMap : [];
  if (smap.length < s - 1) return 0;
  var off = 0;
  for (var i = 0; i < s - 1; i++) {
    var c = Number(smap[i]);
    if (!(c > 0)) return 0;
    off += c;
  }
  return off + e;
}

/** TMDB 说的下一集，到了播出日（北京时间 AIR_READY_HOUR 之后）就算「应该已出」。
 *  返回连续集号；未到点/日期无效/太旧/换不出编号 → 0。 */
function dueAirEpisode(endInfo, sub, nowMs) {
  var n = endInfo && endInfo.nextEpisode;
  /* v0.27.83：TMDB 本轮没给 nextEpisode 时，沿用上一轮落盘的 nextAir；
   * 但 TMDB 已明确完结就不沿用，避免完结后还拿旧档期去搜。 */
  if (!n && (!endInfo || endInfo.ended !== true)) n = sub && sub.nextAir;
  if (!n) return 0;
  var dueMs = airAtFor({ nextAir: n, platformSchedule: sub && sub.platformSchedule });
  var nowMs2 = Number(nowMs) || Date.now();
  if (!dueMs) return 0;
  if (nowMs2 < dueMs) return 0;
  if (nowMs2 > dueMs + AIR_PROBE_STALE_MS) return 0;
  return absEpOf(n.season, n.episode, sub);
}

/** 对外统一的「有效终点」：已播数 + 播出日推算（最多 +2）。
 *  元数据轮与完整巡检都用它，避免「元数据轮判追平、巡检根本没跑」的断层。 */
/* v0.27.78（跨轮 +5）：官方页一次放出 10 集时，单轮只放 5 集，但下一轮必须从
 * 「上一轮实际放到的那一集」继续 +5，而不是每次从 TMDB 已播数重新算——否则会卡在
 * 第一档 5 集，永远走不到第 6-10 集。上一轮值 48 小时内有效，页面缺数据也不退回。
 * 只抬不压；页面给出的确切集数高于当前终点时才继续放。 */
function officialAuthorityFloor(totalA, sub, nowMs) {
  var ps = normalizePlatformSchedule((sub && sub.platformSchedule) || {});
  var keep = Number(sub && sub.officialApplied) || 0;
  var ageMs = nowMs - (Date.parse(str(ps.okAt || ps.at)) || 0);
  var fresh = (ageMs >= 0 && ageMs < 48 * 3600 * 1000);
  var t = Number(totalA) || 0;
  var applied = fresh ? keep : 0;
  var used = false;
  if (fresh && keep > t) { t = keep; applied = keep; used = true; }
  if (Number(ps.absLatest) > 0 && Number(ps.absLatest) > t) {
    t = t > 0 ? Math.min(Number(ps.absLatest), t + 5) : Number(ps.absLatest);
    applied = t;
    used = true;
  }
  return { total: t, applied: applied, used: used, absLatest: Number(ps.absLatest) || 0, fresh: fresh };
}

function effectiveAuthority(endInfo, sub, nowMs) {
  var base = resolveAuthority(endInfo, sub);
  var air = dueAirEpisode(endInfo, sub, nowMs || Date.now());
  if (air > base && (base <= 0 || air <= base + AIR_PROBE_MAX_LEAD)) return air;
  return base;
}

function inspectOne(sub, deps) {
  deps = deps || {};
  if (!sub || (sub.status !== 'active' && sub.status !== 'standing' && sub.status !== 'manual')) {
    /* v0.20.2 留存：ended 每轮对账，盘上缺集自动复活；paused 不自动复活。 */
    if (!sub || sub.status !== 'ended' || !deps.reconcile || !deps.checkEnded) {
      return Promise.resolve({ id: sub && sub.id, title: sub && sub.title, skipped: true,
        reason: '订阅非 active', actions: [] });
    }
      return Promise.all([
      Promise.resolve(deps.reconcile(sub)).catch(function () { return null; }),
      Promise.resolve(deps.checkEnded(sub)).catch(function () { return null; })
    ]).then(function (rs) {
      var didReconcile = Array.isArray(rs[0]);
      var eps = didReconcile ? rs[0] : [];
      var endInfo = rs[1];
      var seasonTotal = effectiveAuthority(endInfo, sub, Date.now());
      var gapsNow = [];
      if (seasonTotal > 0) {
        var haveNow = {};
        eps.forEach(function (n) { if (Number(n) >= (Number(sub.startEpisode) || 1) && Number(n) <= seasonTotal) haveNow[Number(n)] = 1; });
        for (var g = Number(sub.startEpisode) || 1; g <= seasonTotal; g++) if (!haveNow[g]) gapsNow.push(g);
      }
      if (didReconcile && endInfo && endInfo.ended === true && seasonTotal > 0 &&
          gapsNow.length && sub.autoStopOnEnded !== false) {
        var revived = Object.assign({}, sub, {
          status: 'active', collected: eps.slice().sort(function (a, b) { return a - b; }),
          collectedFrom: '盘上实际文件回读',
          missingEpisodes: gapsNow,
          endedNote: '盘上对账发现缺 ' + gapsNow.length + ' 集，恢复追更'
        });
        return inspectOne(revived, deps);
      }
      return { id: sub.id, title: sub.title, skipped: true, reason: '订阅非 active', actions: [] };
    });
  }

  var collected = uniq((sub.collected || []).slice());
  /* v0.27.68：临时盘里 10 分钟内已在等搬的集，选源时先不重复下发。
   * 与 server 侧 heldStagedEpMap 同一口径（那边判断「要不要搜」，这里判断「要不要下」）。 */
  var stgHold = {};
  (function () {
    var sg = sub && sub.staging;
    if (!sg || sub.relayState === 'done') return;
    var at = Date.parse(String(sg.at || '')) || 0;
    if (!at || (Date.now() - at) >= 10 * 60 * 1000) return;
    (Array.isArray(sg.episodes) ? sg.episodes : []).forEach(function (n) {
      n = Number(n);
      if (n > 0) stgHold[n] = 1;
    });
  })();
  /* v0.31.36：夸克搬运中的暂存集。仅 QQ 群 115 候选可绕过上面的 10 分钟保护期
   * 并行转存（夸克不停作保险，115 确认落盘后 server 侧才取消夸克）；
   * 非 QQ / 非 115 候选对这些集的判定与旧版完全一致。 */
  var preemptEps = Qq115Preempt.preemptEpisodes(sub);
  var preemptSet = {};
  preemptEps.forEach(function (n) { preemptSet[n] = 1; });
  function candidatePreempts(c) {
    return preemptEps.length > 0 && Qq115Preempt.isQq115Candidate(c);
  }
  /* v0.27.0（P0-1）：Libin 明确允许「这一次」下非 4K 的一次性豁免；本轮用完即清，不会长期生效。 */
  var allowNon4KOnce = sub.allowNon4KOnce === true;
  var wantFn = deps.parseEpisode || function (x) { return null; };
  var nowIso = deps.nowIso || now();

  /* v0.20.2：巡检先对账——回读主盘目录里实际收到的文件，盘上有货以盘为准。
     标题写「全60集」不算数，TMDB 权威集数才是标尺；回读失败保留原账。 */
  var reconciled = false;
  var recP = deps.reconcile
    ? Promise.resolve(deps.reconcile(sub)).then(function (eps) {
        /* v0.23.6：回读成功但一集都没有 = 盘上真空，必须把旧账清掉；
           旧写法只在 eps.length>0 时覆盖，导致共享目录排他后旧账 40 永远赖着不走。 */
        if (eps) {
          collected = eps.slice().sort(function (a, b) { return a - b; });
          reconciled = true;
        }
      }).catch(function () {})
    : Promise.resolve();

  /* v0.27.22：解析失败要说清原因（SEASON_MISMATCH / BEFORE_START / NO_EP），
     否则「候选 68 条、一条都没进选源」在外层完全看不出是死在哪一类上。 */
  var lastEpReason = '';
  var seasonTranslated = 0, seasonMapSample = '';
  function parseEpOf(c) {
    lastEpReason = '';
    var title = c && (c.title || c.name || c.note || '');
    var directEp = 0;
    if (c && c.episode && typeof c.episode === 'object') directEp = c.episode;
    else if (c && typeof c.episode === 'number' && c.episode > 0) directEp = c.episode;
    else if (c && typeof c.episode === 'string' && /^\d+$/.test(c.episode)) directEp = Number(c.episode);
    var ep = directEp && typeof directEp === 'object'
      ? directEp
      : (directEp ? { from: directEp, to: directEp, season: Number(c.season) || 0 } : wantFn(title));
    if (!ep) { lastEpReason = 'NO_EP'; return null; }
    var from = Number(ep.from || ep.episode || 0), to = Number(ep.to || from);
    if (!from || !to) { lastEpReason = 'NO_EP'; return null; }

    /* 同剧不同季不混进来（parseEpisode 没给季号时视为默认季）。
     * v0.27.23：订阅填了 seasonMap（每季集数）时，把「第N季第e集」换算成连续编号再比对——
     * 实测 一念永恒 订阅按 TMDB 连续编号（起点 166），源全部按「第N季」另起编号，
     * 第一季52 + 第二季54 + 第三季59 = 165，所以连续第 166 集 = 第4季(完结季) 第1 集。
     * 换算只做加法偏移，映射缺失就照旧拒收，绝不猜。 */
    /* v0.27.23.1：候选没有标季号时，从标题里认季——「第N季」直接取 N，
     * 「完结季 / 最终季 / 最后一季」视为最后一季（= seasonMap 的长度）。
     * 现场：一念永恒「完结季（2026）4K 更新至20集」这类标题不带数字季号，
     * 被当成第一季第 1-20 集，换算全白做，第 166 集依旧补不上。 */
    /* 标题里写明的季号优先于解析器的默认季号（pansou 对没季号的标题常给 season=1，
     * 会把「完结季」误当成第一季，换算直接失效）。 */
    var tSeaTitle = Logic.seasonFromTitle(title);
    var mapLen = (Array.isArray(sub.seasonMap) && sub.seasonMap.length) || 0;
    var tSeasonRaw;
    if (tSeaTitle === -1) {
      /* 完结季 → 最后一季；没填 seasonMap 时退回解析器给的季号，让下面的冲突判定照旧拒收 */
      tSeasonRaw = mapLen || (ep.season ? Number(ep.season) : 0);
    } else {
      tSeasonRaw = tSeaTitle || (ep.season ? Number(ep.season) : 0);
    }
    /* v0.31.9（Libin 2026-12-15「除了夸克，没资源了？」）：订阅没指定季（season 空/0）时，
     * 标题里的「第 1 季 / S01」就是默认季，不能当成「季号与订阅不同」整批拒收。
     * 实测云初令：聚影在 115 上给出了一整排 4K 单集分享（S01E01…S01E15，逐条可访问），
     * 每一条都被判成「第1季 ≠ 订阅第0季」静默丢掉，最后只剩磁力坏种和被拦的 1080，
     * 看起来就像「除了夸克没资源」。第 2 季及以上照样拒（那是真跨季，得填 seasonMap）。 */
    var subSea = Number(sub.season) || 0;
    /* v0.31.15：官方排档给过的「最后一季偏移」——seasonMap 没填时的兜底依据。
       base = absLatest - latest（前面几季总集数），只跟季结构有关，不随集数走。 */
    var platBase = Number((sub.platformSchedule && sub.platformSchedule.base) || 0);
    var platAbs = Number((sub.platformSchedule && sub.platformSchedule.absLatest) || 0);
    var baseOff = 0;
    if (tSeasonRaw && (subSea ? tSeasonRaw !== subSea : tSeasonRaw > 1)) {
      var tgtSeason = Number(tSeasonRaw);
      var smap = Array.isArray(sub.seasonMap) ? sub.seasonMap : null;
      var off = 0, mapOk = !!(smap && tgtSeason > 1);
      if (mapOk) {
        for (var si = 1; si < tgtSeason; si++) {
          var cntS = Number(smap[si - 1]);
          if (!(cntS > 0)) { mapOk = false; break; }
          off += cntS;
        }
      }
      if (!mapOk) {
        /* v0.31.15（Libin 2026-12-15「一念永恒今天又没更新」）：
           标题写明「完结季/最终季」就是最后一季，seasonMap 没填也能用官方排档的 base 换算，
           不能因为映射缺失就整批拒收——实测就是这条让第 189 集在盘搜里躺了一整天。 */
        if (tSeaTitle === -1 && platBase > 0 && (!platAbs || to + platBase <= platAbs + 2)) {
          off = platBase; mapOk = true; baseOff = platBase;
        }
      }
      if (!mapOk) {
        lastEpReason = 'SEASON_MISMATCH:' + tgtSeason;
        return null;
      }
      from += off; to += off;
      seasonTranslated++;
      if (seasonTranslated === 1 || !seasonMapSample) {
        seasonMapSample = '第' + tgtSeason + '季 第' + Number(ep.from || ep.episode || 0) + '-' + Number(ep.to || ep.from || 0)
          + ' 集 → 连续第 ' + from + '-' + to + ' 集'
          + (baseOff ? '（实测无 seasonMap，用官方排档 base=' + baseOff + '）' : '');
      }
    }

    /* v0.31.15：标题没写数字季号（「完结季 更新至24集」「完结季 更24集」），
       seasonMap 也没填，但官方排档已知最后一季偏移 base，且集号明显早于起点
       → 按 base 换算成连续集号。只在这种「季内编号」特征明确时动手，绝不猜。 */
    if (!baseOff && tSeaTitle === -1 && !mapLen && platBase > 0) {
      var startTmp = Number(sub.startEpisode) || 0;
      if (to > 0 && startTmp > 0 && to < startTmp && (!platAbs || to + platBase <= platAbs + 2)) {
        from += platBase; to += platBase;
        seasonTranslated++;
        if (!seasonMapSample) {
          seasonMapSample = '完结季 第' + Number(ep.from || 0) + '-' + Number(ep.to || 0)
            + ' 集 → 连续第 ' + from + '-' + to + ' 集（官方排档 base=' + platBase + '）';
        }
      }
    }

    /* v0.22.9 起点钳制（唯一规则）：
     * startEpisode 为空/0 → 从第 1 集开始，一直追到最新；
     * startEpisode 填了 → 只认这个集号及之后的。整段都早于起点就丢弃，
     * 候选段跨过起点的把起点钳到 startEpisode。番号按所选 TMDB 版本，不做任何换算。 */
    var start = Number(sub.startEpisode) || 0;
    if (start > 0) {
      if (to < start) { lastEpReason = 'BEFORE_START'; return null; }
      if (from < start) from = start;
    }
    return { from: from, to: to };
  }

  return recP.then(function () {
  /* Search planning must see the same fresh CD2 ledger used by allocation.
   * The previous eager call started network recall before this reconciliation
   * settled, so missing-episode query terms could be based on stale state. */
  if (reconciled) {
    sub.collected = collected.slice();
    var authForQuery = Number(sub.authorityTotal) || 0;
    if (authForQuery > 0) {
      var haveForQuery = Object.create(null), gapsForQuery = [];
      collected.forEach(function (n) { haveForQuery[Number(n)] = 1; });
      for (var qep = Number(sub.startEpisode) || 1; qep <= authForQuery; qep++) {
        if (!haveForQuery[qep]) gapsForQuery.push(qep);
      }
      sub.missingEpisodes = gapsForQuery;
    }
  }
  sub.searchQueryMissingEpisodes = (Array.isArray(sub.missingEpisodes) ? sub.missingEpisodes : [])
    .filter(function (ep) { return !stgHold[Number(ep)]; });
  var airFloorTargets = pendingAirFloors(sub, nowIso).filter(function (item) { return !stgHold[item.episode] || preemptSet[item.episode]; }); /* v0.31.36：抢占集保留排播日期门，不因放行而绕过 */
  var airFloorByEpisode = Object.create(null), airMetrics = Object.create(null);
  airFloorTargets.forEach(function (item) {
    airFloorByEpisode[item.episode] = item;
    airMetrics[item.episode] = { episode: item.episode, airDate: item.airDate,
      oldSourceSkipped: 0, unknownDateSkipped: 0, qqShareTimeEvidence: 0,
      dateQualifiedCandidates: 0, targetCandidateHits: 0, oldFileTimeSkipped: 0,
        manifestRequiredSkipped: 0, currentDay: item.airDate === beijingDateOf(nowIso),
        _oldFileKeys: Object.create(null), _manifestMissKeys: Object.create(null),
      _hitKeys: Object.create(null) };
  });
  function waitForAirInfo() {
    return Object.keys(airMetrics).map(function (ep) {
      var m = airMetrics[ep];
      return { episode: m.episode, airDate: m.airDate, oldSourceSkipped: m.oldSourceSkipped,
        unknownDateSkipped: m.unknownDateSkipped, qqShareTimeEvidence: m.qqShareTimeEvidence,
        dateQualifiedCandidates: m.dateQualifiedCandidates, targetCandidateHits: m.targetCandidateHits,
        oldFileTimeSkipped: m.oldFileTimeSkipped, manifestRequiredSkipped: m.manifestRequiredSkipped,
        currentDay: m.currentDay, waiting: m.targetCandidateHits === 0 };
    });
  }
  function markAirHits(candidateIndex, episodes) {
    (Array.isArray(episodes) ? episodes : []).forEach(function (ep0) {
      var ep = Number(ep0), m = airMetrics[ep];
      if (!m || m._hitKeys[candidateIndex]) return;
      m._hitKeys[candidateIndex] = true;
      m.targetCandidateHits++;
    });
  }
  function markManifestMiss(candidateIndex, episode) {
    var ep = Number(episode), m = airMetrics[ep];
    if (!m || m._manifestMissKeys[candidateIndex]) return;
    m._manifestMissKeys[candidateIndex] = true;
    m.manifestRequiredSkipped++;
  }
  function sourceTargetEpisodes(range, probeForEpisodes, c, targets) {
    var possible = [];
    targets.forEach(function (ep) {
      if (probeForEpisodes || !range || !(Number(range.from) > 0)) possible.push(ep);
      else if (ep >= Number(range.from) && ep <= Number(range.to)) possible.push(ep);
    });
    if (!possible.length && range && Number(range.from) > 0 && Number(range.from) === Number(range.to)) {
      var b = str(c && (c.drive || c.brand)).toLowerCase();
      if (b === '115open' || b === '115local') b = '115';
      var maxCollected = collected.reduce(function (a, n) { return Number(n) > a ? Number(n) : a; }, 0);
      var win = Number(sub.window); if (!(win > 0)) win = 10;
      var cap = maxCollected > 0 ? maxCollected + win : 0;
      var ceil = episodeCeiling(sub); if (ceil > 0) cap = ceil; else if (cap > 0 && ceil > 0 && cap > ceil) cap = ceil;
      if (cap > 0 && Number(range.from) > cap && (b === '115' || b === 'quark') && deps.probeShare) possible = targets.slice();
    }
    return possible;
  }
  function requiresManifestForAir(c, range, probeForEpisodes) {
    if (probeForEpisodes || !range) return true;
    var title = str(c && (c.title || c.name));
    return Number(range.from) !== Number(range.to)
      || /(更新至|更新到|更至|更到|全\s*\d{1,3}\s*[集話话]?|全集|整季|合集|完结|完結|最终季|最後一季)/i.test(title);
  }
  function filterProbeByAirDate(pr, targets, candidateIndex) {
    if (!pr || !Array.isArray(pr.epFiles) || !pr.epFiles.length) return pr;
    var targetSet = Object.create(null);
    (Array.isArray(targets) ? targets : []).forEach(function (ep) { targetSet[Number(ep)] = 1; });
    var kept = [], rejected = 0, filtered = false;
    pr.epFiles.forEach(function (f) {
      var ep = Number(f && f.ep), air = airFloorByEpisode[ep];
      if (!air || !targetSet[ep]) { kept.push(f); return; }
      var sourceEvidence = fileUpdateDateEvidence(f);
      if (sourceEvidence && sourceEvidence.date < air.airDate) {
        filtered = true;
        var fileKey = String(candidateIndex) + '|' + str(f && (f.path || f.name || f.fileId || f.idx));
        if (!airMetrics[ep]._oldFileKeys[fileKey]) {
          airMetrics[ep]._oldFileKeys[fileKey] = true;
          rejected++;
          airMetrics[ep].oldFileTimeSkipped++;
        }
        return;
      }
      kept.push(f);
    });
    if (!filtered) return pr;
    return Object.assign({}, pr, { epFiles: kept, oldAirFileCount: rejected });
  }
  var listPromise = sub.kind === 'share'
    ? Promise.resolve(deps.listShare ? deps.listShare(sub) : [])
    : Promise.resolve(deps.search ? deps.search(sub.title + (sub.season > 1 ? ' S' + pad2(sub.season) : ''), sub) : []);
  return listPromise.then(function (rawList) {
    var list = Array.isArray(rawList) ? rawList : [];
    /* v0.20.2 两阶段分配：先验活、后按召回顺序把缺集分给活链候选。
       旧实现「先登记后验活」：死链一占号，活链被跳过、账本虚标，
       TMDB 一判完结就误停追（伟大的长征 48/60 实测翻车）。死链全程不碰账本。 */
    var cands = [];
    var droppedLinks = 0, droppedQuark = 0, droppedSample = '';
    /* v0.27.22（P1 死结可观测）：把「一条候选都没能落」的原因从最外层就拆开计数，
       覆盖 集号解析不出 / 季号不同 / 早于起点 / 链接不合格 四类。 */
    var stat = { raw: Math.min(60, list.length), noLink: 0, noEp: 0, seasonMiss: 0, beforeStart: 0,
      dead: 0, noCover: 0, seasonOther: 0, airDateSkipped: 0, airDateUnknown: 0, channels: [], seasonSamples: [], samples: [] };
    var episodeTargets = [];
    var restrictToMissingEpisodes = Array.isArray(sub.missingEpisodes);
    if (restrictToMissingEpisodes) {
      sub.missingEpisodes.forEach(function (n) {
        n = Number(n); if (n > 0 && !stgHold[n] && episodeTargets.indexOf(n) < 0) episodeTargets.push(n);
      });
    } else {
      var targetStart = Number(sub.startEpisode) || 1;
      var targetEnd = episodeCeiling(sub) || Number(sub.authorityTotal) || (targetStart + 18);
      for (var et = targetStart; et <= targetEnd && episodeTargets.length < 60; et++) {
        if (!stgHold[et] && collected.indexOf(et) < 0) episodeTargets.push(et);
      }
    }
    function noteChannel(str) { if (stat.channels.indexOf(str) < 0) stat.channels.push(str); }
      /* v0.27.22：统一出口——零动作时必须说清「候选去哪了」。 */
      function reportNoSource(statOnly) {
        if (!deps.audit) return;
        if (!stat.raw) return;
        /* v0.31.9：statOnly=true 时只是「本轮零动作、候选去哪了」的统计，
         * 不宣称「无源」——同轮已有非4K拦截/容量拦截明细时，两种说法并存会自相矛盾。 */
        deps.audit(statOnly ? 'SUB_CAND_STAT' : 'SUB_NO_SOURCE', (statOnly ? '本轮零动作，候选去向：原始 ' : '本轮无可用源：原始 ') + stat.raw + ' 条 → 链接不合格 ' + stat.noLink
          + ' / 无集号 ' + stat.noEp + ' / 季号与订阅不同 ' + stat.seasonMiss
          + ' / 早于起点 ' + stat.beforeStart
          + (stat.airDateSkipped ? ' / 早于排播日 ' + stat.airDateSkipped : '')
          + (stat.airDateUnknown ? ' / 发布时间不可信 ' + stat.airDateUnknown : '')
          + (stat.dead ? ' / 死链 ' + stat.dead : '')
          + (stat.noCover ? ' / 覆盖不到缺集 ' + stat.noCover : '')
          + (stat.channels.length ? '（' + stat.channels.join('、') + '）' : '')
          + (stat.samples.length ? '；样例 ' + stat.samples.join('、') : ''),
          { id: sub.id, raw: stat.raw, noLink: stat.noLink, noEp: stat.noEp, seasonMiss: stat.seasonMiss,
            beforeStart: stat.beforeStart, dead: stat.dead, noCover: stat.noCover,
            airDateSkipped: stat.airDateSkipped, airDateUnknown: stat.airDateUnknown });
        /* v0.27.22.1：判定改成「季号不符是最大的一类拒收原因」。
     * 旧写法要求 季号不符 >= 原始条数 - 其他各类之和（等价于「除它以外只剩链接不合格」），
     * 实测 一念永恒 seasonMiss 23 / noEp 16 / beforeStart 20，23 < 24 恰好差一条不触发。 */
    if (stat.seasonMiss > 0 && stat.seasonMiss >= stat.noEp && stat.seasonMiss >= stat.beforeStart) {
          deps.audit('SUB_SEASON_MISMATCH', '编号口径冲突：订阅按第 ' + (Number(sub.season) || 1)
            + ' 季编号（起点第 ' + (Number(sub.startEpisode) || 1) + ' 集），'
            + '但 ' + stat.seasonMiss + ' 条候选按「第N季」另起编号，番号无法对应（样例 '
            + stat.seasonSamples.join('、') + '）——不改编号规则就永远补不上',
            { id: sub.id, season: Number(sub.season) || 1, seasonMiss: stat.seasonMiss });
        }
      }
    list.slice(0, 60).forEach(function (c, k) {
      var range = parseEpOf(c);
      /* v0.31.25：整季分享标题常只有「4K 60FPS S01」/「全30集」而没有可解析集号。
       * 115/夸克分享不能因为标题无集号直接 NO_EP：先保留为 probe-only 候选，
       * 后面用真实文件名挑缺集、读取体积/清晰度，再决定是否落盘。
       * 磁力没有可复用的分享清单，不在这里放宽。 */
      var brand0 = String((c && (c.drive || c.brand)) || '').toLowerCase();
      var canProbeNoEp = !range && lastEpReason === 'NO_EP' && !!deps.probeShare
        && (brand0 === '115' || brand0 === '115open' || brand0 === '115local' || brand0 === 'quark')
        && /^https?:\/\/(?:115cdn\.com|(?:www\.)?115\.com|pan\.quark\.cn)\/s\//i.test(String((c && c.url) || ''));
      if (canProbeNoEp) {
        range = { from: 0, to: 0 };
      }
      /* v0.31.13：115 候选在「进候选表之前」被丢也要留痕——否则只看链内 skip 会以为 115 没掉队。 */
      function drop115(why) {
        if (String((c && (c.drive || c.brand)) || '').toLowerCase() !== '115') return;
        stat.drop115 = stat.drop115 || [];
        if (stat.drop115.length < 4) stat.drop115.push(why + ':' + str((c && (c.title || c.name)) || '').slice(0, 22));
      }
      if (!range) {
        drop115(lastEpReason || 'NO_EP');
        var t0 = String((c && (c.title || c.name)) || '').slice(0, 26);
        if (lastEpReason.indexOf('SEASON_MISMATCH') === 0) {
          stat.seasonMiss++;
          noteChannel('季号不同');
          if (stat.seasonSamples.length < 2) stat.seasonSamples.push('第' + lastEpReason.split(':')[1] + '季:' + t0);
        } else if (lastEpReason === 'BEFORE_START') {
          stat.beforeStart++; noteChannel('早于起点');
        } else {
          stat.noEp++; noteChannel('无集号');
          if (stat.samples.length < 2) stat.samples.push(t0);
        }
        return;
      }
      /* v0.23.9（裁决7 第三条）：不可转存链接在选源层就滤掉——ed2k/普通 http/其他站外链
       * 交到落盘层只会变成 BAD_LINK 空跑一次。这里只放行 115/夸克分享链与磁力（阿里已撤除）。
       * v0.27.16：夸克已解禁（铁律 2 修订），pan.quark.cn 重新进白名单。
       * v0.31.14（Libin 2026-12-15）：阿里云盘整体撤除，链接白名单只留 115 / 夸克 / 磁力。 */
      var u = String((c && c.url) || '');
      var okLink = /^https?:\/\/(?:115cdn\.com|(?:www\.)?115\.com)\/s\//i.test(u)
        || /^https?:\/\/pan\.quark\.cn\/s\//i.test(u)
        || /^magnet:/i.test(u);
      if (!okLink) {
        drop115('BAD_LINK');
        /* 各盘单独计数，便于审计区分「被某盘策略挡」与「本来就不支持」 */
        if (/^https?:\/\/pan\.quark\.cn\//i.test(u)) droppedQuark++;
        droppedLinks++;
        stat.noLink++; noteChannel('链接不合格');
        if (!droppedSample) droppedSample = (String((c && (c.title || c.name)) || '?')) + ' → ' + u.slice(0, 24);
        return;
      }
      /* v0.31.36：只有 QQ115 候选的目标集才包含夸克暂存集，其他候选仍被保护期挡住。 */
      var candTargets = restrictToMissingEpisodes
        ? (candidatePreempts(c) ? episodeTargets.concat(preemptEps.filter(function (n) { return episodeTargets.indexOf(n) < 0; })) : episodeTargets)
        : [];
      var possibleEpisodes = sourceTargetEpisodes(range, canProbeNoEp, c, candTargets);
      var eligibleEpisodes = [], airEligibleEpisodes = [], requiredManifestAirEpisodes = [];
      var evidence = candidateDateEvidence(c);
      var shareEvidence = candidateShareEvidence(c);
      possibleEpisodes.forEach(function (ep) {
        var air = airFloorByEpisode[Number(ep)];
        if (!air) { eligibleEpisodes.push(Number(ep)); return; }
        if (evidence && evidence.date >= air.airDate) {
          eligibleEpisodes.push(Number(ep)); airEligibleEpisodes.push(Number(ep));
          airMetrics[ep].dateQualifiedCandidates++;
        } else {
          if (evidence) { stat.airDateSkipped++; airMetrics[ep].oldSourceSkipped++; }
          else {
            stat.airDateUnknown++; airMetrics[ep].unknownDateSkipped++;
            if (shareEvidence) airMetrics[ep].qqShareTimeEvidence++;
          }
        }
      });
      if (airEligibleEpisodes.length && requiresManifestForAir(c, range, canProbeNoEp)) {
        requiredManifestAirEpisodes = airEligibleEpisodes.slice();
      }
      if (!eligibleEpisodes.length) {
        if (possibleEpisodes.some(function (ep) { return !!airFloorByEpisode[Number(ep)]; })) {
          noteChannel('新排播集日期门');
          return;
        }
      }
      cands.push({ c: c, k: k, range: range, probeForEpisodes: canProbeNoEp,
        eligibleEpisodes: eligibleEpisodes, airEligibleEpisodes: airEligibleEpisodes,
        requiredManifestAirEpisodes: requiredManifestAirEpisodes });
    });
    /* v0.27.23：换算过的候选必须留痕——写清用哪张映射、把哪段季内编号折算到哪段连续编号。 */
    if (seasonTranslated && deps.audit) {
      deps.audit('SUB_SEASON_MAP', '按每季集数换算季内编号 → 连续编号：' + seasonTranslated
        + ' 条已换算（映射 [' + (sub.seasonMap || []).join(',') + ']；样例 ' + seasonMapSample + '）',
        { id: sub.id, translated: seasonTranslated, seasonMap: sub.seasonMap || [] });
    }
    if (droppedLinks && deps.audit) {
      deps.audit('SUB_LINK_DROP', '选源层过滤不可转存链接 ' + droppedLinks + ' 条'
        + (droppedQuark ? '（其中夸克 ' + droppedQuark + ' 条）' : '')
        + '（样例：' + droppedSample + '）',
        { id: sub.id, droppedQuark: droppedQuark });
    }
    if (!cands.length) {
      reportNoSource();
      return { list: list, fresh: [], actions: [], noSource: true, waitForAir: waitForAirInfo() };
    }

    /* v0.27.17（审计第 7 处 + 第 2 处）：候选入口的两道闸。
     * 此前黑名单 filterRejected 只在 /api/auto 生效、预筛只在仿真引擎生效，
     * 订阅召回一条候选都不过——同一份阿里分享 08:55 被 SRC_NO_RAPID 拉黑，
     * 10:23 又被原样选中再跑一遍 3 分钟。这里补上，且只筛「能不能进落盘」，
     * 不产生任何 accept/fail 结论，也不碰账本。宁可放过，不可误杀。 */
    var droppedBlack = 0, blackSample = '';
    if (deps.isRejected) {
      cands = cands.filter(function (x) {
        var u = String((x.c && x.c.url) || '');
        if (!u || !deps.isRejected(u)) return true;
        droppedBlack++;
        if (!blackSample) {
          var tail = u.replace(/\/+$/, '').split('/').pop().slice(0, 24);
          var br = String((x.c && (x.c.drive || x.c.brand)) || '').toLowerCase() || 'share';
          blackSample = br + ':' + tail;
        }
        return false;
      });
      if (droppedBlack && deps.audit) {
        deps.audit('SUB_BLACK_SKIP', '候选被黑名单挡掉 ' + droppedBlack + ' 条（样例：' + blackSample + '）',
          { id: sub.id, droppedBlack: droppedBlack });
      }
    }
    var droppedPf = 0, pfSample = '', pfTier = '';
    if (deps.prefilter && cands.length) {
      /* v0.27.18（先紧后宽）：缺口熬了多久交给预筛决定「紧档还是宽档」。
       * 缺口持续超阈值（默认 6 小时）才放宽候选身份判定，分辨率永不参与——4K 硬闸在
       * hiresVerdict 单独跑，与本模块完全解耦，宽档也照拦 1080p。 */
      var gapAgeH = 0;
      if (sub.gapSince) {
        var gapT0 = Date.parse(sub.gapSince);
        var nowMs = deps.nowIso ? Date.parse(deps.nowIso) : Date.now();
        if (isFinite(gapT0) && isFinite(nowMs)) gapAgeH = Math.max(0, (nowMs - gapT0) / 3600000);
      }
      var pIn = cands.map(function (x) {
        return { title: String((x.c && (x.c.title || x.c.name)) || ''), url: String((x.c && x.c.url) || ''), ref: x };
      });
      var pfRes = deps.prefilter(pIn, { title: sub.title, year: Number(sub.year) || 0, type: 'tv', gapAgeHours: gapAgeH,
        /* v0.27.24：把 seasonMap 交给预筛——只有确认是多季剧，标题自带的季号才豁免年份对比 */
        seasonMap: Array.isArray(sub.seasonMap) ? sub.seasonMap : [] });
      if (pfRes && Array.isArray(pfRes.list)) {
        var kept = pfRes.list.length;
        droppedPf = cands.length - kept;
        cands = pfRes.list.map(function (r) { return r.ref; }).filter(Boolean);
        var pfDropped = (pfRes.report && pfRes.report.dropped) || [];
        pfTier = (pfRes.report && pfRes.report.tier) || '';
        if (droppedPf && pfDropped.length) pfSample = String(pfDropped[0].title || '').slice(0, 24) + '（' + pfDropped[0].rule + '）';
        if (droppedPf && deps.audit) {
          deps.audit('SUB_PREFILTER', '预筛剔除 ' + droppedPf + ' 条噪声候选（样例：' + pfSample + '；档位 '
            + (pfTier === 'wide' ? '宽，缺口 ' + gapAgeH.toFixed(1) + 'h' : '紧') + '）',
            { id: sub.id, dropped: droppedPf, tier: pfTier || 'tight', byRule: (pfRes.report && pfRes.report.byRule) || null });
        }
      }
    }
    if (!cands.length) {
      reportNoSource();
      return { list: list, fresh: [], actions: [], noSource: true, waitForAir: waitForAirInfo() };
    }
    var pc = deps.precheck
      ? Promise.resolve(deps.precheck(cands.map(function (x) {
          return { url: (x.c && x.c.url) || '', passcode: (x.c && (x.c.passcode || x.c.password)) || '' };
        })))
      : Promise.resolve(null);
    return pc.then(function (checks) {
      var fresh = [], actions = [], pending = [], cuts = [];
      /* v0.27.0：非 4K 拦截/豁免明细，供上层审计与弹窗 */
      var hiresBlocked = [], hiresGranted = [];
      /* v0.27.57：QQ 群 115 直存、文件名未标清晰度而放行的明细（供上层审计/界面展示） */
      var qqDirectPassed = [];
      /* v0.21.0 探盘补缺：每轮最多探 3 条活链的文件清单（防爬乱码目录里翻正片），
       * 探得到就 onlyNames 只转缺的集——整包标题「60集全」实收 48 集的教训固化成逻辑。 */
      var probeBudget = 8; /* Muse 2026-12-25：多季整包需逐季探盘，3 条不够四季 */
      var quarkBudget = 3;   // v0.22.6：夸克单独给探盘预算，保证 10GB 预检不被前面的候选吃掉
      /* v0.27.6：单轮下发动作上限，防止「历史大缺口」一次性打包成几十条转存把带宽/配额打穿。
       * 实测 2026-11-20：光阴之外 壳内 1-46 是 1080p 旧包（不计入账），4K 只到 48，
       * 缺口 46 集；阿里 4K 分享里有全量，旧逻辑一轮就会提交 46 个 3.2GB 文件（约 147GB）。
       * 现在每部订阅每轮最多 6 集，超出的留给后面几轮按序补，追更新集不受影响（新集本来就只有 1-2 集）。 */
      var actionBudget = deps.maxActionsPerRound > 0 ? Number(deps.maxActionsPerRound) : 6;
      var epsAssigned = 0, capAudited = false;
      /* Muse 2026-12-25：115 直存是同盘秒传、无带宽成本，单轮额度单独给足
       * （覆盖全部缺集，上限 60）；磁力/夸克仍受 actionBudget 约束。
       * 旧逻辑磁力先占满 6 集额度，115 整季包全被「单轮额度已满」挡住。 */
      var epsAssigned115 = 0, epsAssignedOther = 0;
      var budget115 = Math.max(actionBudget, Math.min(60, (Array.isArray(sub.missingEpisodes) ? sub.missingEpisodes.length : 0) || 60));
      /* v0.31.25：质量优先选源需要先知道分享里的真实文件大小。旧链路边探边占
       * 缺集，第一条 115 小包一旦占号，后面的高码率整季包永远没有比较机会。
       * 生产依赖显式打开有界预探盘；单测和外部调用未注入时保持旧行为。
       * 预探盘只缓存文件清单/集号/体积，后面的落盘流程仍复用同一份硬闸。 */
      var preProbeEnabled = deps.preProbeSelection === true;
      var preProbePerDrive = Number(deps.preProbePerDrive) > 0 ? Number(deps.preProbePerDrive) : 3;
      var preProbeTarget = [];
      (Array.isArray(sub.missingEpisodes) ? sub.missingEpisodes : []).forEach(function (n) {
        n = Number(n);
        if (n > 0 && preProbeTarget.indexOf(n) < 0 && (!stgHold[n] || preemptSet[n])) preProbeTarget.push(n);
      });
      if (!preProbeTarget.length) {
        var ppStart = Number(sub.startEpisode) || 1;
        var ppCeil = episodeCeiling(sub) || Number(sub.authorityTotal) || (ppStart + actionBudget * 3);
        for (var pp = ppStart; pp <= ppCeil && preProbeTarget.length < actionBudget * 3; pp++) {
          if (!stgHold[pp] && collected.indexOf(pp) < 0) preProbeTarget.push(pp);
        }
      }
      preProbeTarget = preProbeTarget.slice(0, Math.max(actionBudget * 10, 60)); /* Muse 2026-12-25：预探盘目标覆盖全部缺集，否则后几季整包预探零命中 */
      function preProbePlan(x) {
        var c0 = x && x.c;
        var b0 = str(c0 && (c0.drive || c0.brand)).toLowerCase();
        if (b0 === '115open' || b0 === '115local') b0 = '115';
        if (!preProbeEnabled || !deps.probeShare || (b0 !== '115' && b0 !== 'quark')) return Promise.resolve(null);
        if (restrictToMissingEpisodes && Array.isArray(x.eligibleEpisodes) && !x.eligibleEpisodes.length) return Promise.resolve(null);
        var u0 = str(c0 && c0.url);
        if (!/^https?:\/\/(?:115cdn\.com|(?:www\.)?115\.com|pan\.quark\.cn)\/s\//i.test(u0)) return Promise.resolve(null);
        return Promise.resolve(deps.probeShare(u0, str(c0 && (c0.passcode || c0.password))))
          .then(function (pr) {
            if (!pr || !pr.ok || !deps.pickEpisodes || !deps.onlyNamesFor) return null;
            var scoped = probeScopedToTitle(pr, sub, str(c0 && (c0.title || c0.name)));
            scoped = filterProbeByAirDate(scoped, x.airEligibleEpisodes, x.k);
            var probeTargets = restrictToMissingEpisodes ? x.eligibleEpisodes
              : (candidatePreempts(c0) ? preProbeTarget
                : preProbeTarget.filter(function (n) { return !stgHold[n]; })); /* v0.31.36：非 QQ115 预探盘不许挑暂存集 */
            if (!probeTargets.length) return null;
            var picked = deps.pickEpisodes(scoped, probeTargets, {
              season: Number(sub.season) || 0,
              seasonMap: Array.isArray(sub.seasonMap) ? sub.seasonMap : [],
              seasonBase: Number((sub.platformSchedule && sub.platformSchedule.base) || 0),
              seasonAbs: Number((sub.platformSchedule && sub.platformSchedule.absLatest) || 0)
            });
            if (!picked || !Array.isArray(picked.picks)) return null;
            (x.requiredManifestAirEpisodes || []).forEach(function (ep) {
              if (!picked.picks.some(function (f) { return Number(f && f.ep) === Number(ep); })) markManifestMiss(x.k, ep);
            });
            if (!picked.picks.length) return { skip: true, reason: 'probeNomatch', probed: true, picks: [], eps: [] };
            markAirHits(x.k, picked.picks.map(function (f) { return Number(f && f.ep) || 0; }));
            var cnt = {}, allHires = true, totalBytes = 0, countBytes = 0, res0 = '';
            picked.picks.forEach(function (f) {
              var rr = deps.resolutionOf ? deps.resolutionOf(str(f && (f.name || f.path))) : '';
              if (rr) cnt[rr] = (Number(cnt[rr]) || 0) + 1;
              if (!/2160|4k|uhd/i.test(rr)) allHires = false;
              var sz = Number(f && (f.sizeBytes || f.size || 0)) || 0;
              if (sz > 0) { totalBytes += sz; countBytes++; }
            });
            res0 = Object.keys(cnt).sort(function (a, b) { return cnt[b] - cnt[a]; })[0] || '';
            var avgGB = countBytes ? totalBytes / countBytes / 1073741824 : 0;
            var probePlan = {
              eps: picked.picks.map(function (f) { return f.ep; }),
              onlyNames: deps.onlyNamesFor(picked.picks),
              onlyEpisodes: picked.picks.map(function (f) { return f.ep; }),
              picks: picked.picks, note: picked.note, resolution: res0, allHires: allHires, probed: true,
              probedPerEpisodeGB: avgGB, qualityVerified: countBytes > 0,
              qualityTier: Logic.qualityProfile({ resolution: res0 || c0.resolution, title: c0.title, probedPerEpisodeGB: avgGB }, sub.kind === 'movie' ? 'movie' : 'series').tier
            };
            if (deps.qualityPlan) probePlan.quality = deps.qualityPlan(pr.files || [], picked.picks, sub, c0);
            return probePlan;
          }).catch(function () { return null; });
      }
      function runPreProbes() {
        if (!preProbeEnabled || !preProbeTarget.length) return Promise.resolve();
        var byDrive = { '115': 0, quark: 0 };
        var candidates = cands.map(function (x, i) { return { x: x, i: i, score: Number(x.c && x.c.score) || 0 }; })
          .filter(function (v) {
            var b = str(v.x.c && (v.x.c.drive || v.x.c.brand)).toLowerCase();
            if (!(b === '115' || b === '115open' || b === '115local' || b === 'quark')) return false;
            if (restrictToMissingEpisodes && Array.isArray(v.x.eligibleEpisodes) && !v.x.eligibleEpisodes.length) return false;
            return !(checks && checks[v.i] && checks[v.i].valid === false);
          })
          .sort(function (a, b) { return b.score - a.score || a.i - b.i; });
        var chainPP = Promise.resolve();
        candidates.forEach(function (v) {
          chainPP = chainPP.then(function () {
            var b = str(v.x.c && (v.x.c.drive || v.x.c.brand)).toLowerCase();
            if (b === '115open' || b === '115local') b = '115';
            if (byDrive[b] >= preProbePerDrive) return;
            byDrive[b]++;
            return preProbePlan(v.x).then(function (plan0) {
              if (!plan0) return;
              if (plan0.skip) {
                v.x.c._preProbeResult = plan0;
                if (deps.audit) deps.audit('SUB_PREPROBE', '预探盘未命中本轮任何缺集，缓存清单并跳过重复探盘：'
                  + str(v.x.c.title || v.x.c.name).slice(0, 40), { id: sub.id, drive: b });
                return;
              }
              v.x.c._preProbeResult = plan0;
              v.x.c.probedPerEpisodeGB = plan0.probedPerEpisodeGB;
              v.x.c.qualityTier = plan0.qualityTier;
              v.x.c.qualityVerified = plan0.qualityVerified;
              v.x.c.probed = true;
              if (plan0.resolution) v.x.c.resolution = plan0.resolution;
              if (deps.audit) deps.audit('SUB_PREPROBE', '预探盘用于选源排序：' + str(v.x.c.title || v.x.c.name).slice(0, 40)
                + '，单集约 ' + (plan0.probedPerEpisodeGB || 0).toFixed(2) + 'GB，质量档 ' + plan0.qualityTier, { id: sub.id, drive: b });
            });
          });
        });
        return chainPP;
      }
      /* v0.27.21（审计第 3 处 · 选源双轨归一，方案 A）：
       * 旧逻辑按「召回顺序先到先得」，与选源铁律（115 > 磁力 > 阿里 > 夸克、单盘优先、
       * 盘内整包优先）不一致——后面的夸克候选可能先占掉某集，高优先级盘反而没份。
       * 现在只把「谁先挑」交给 orchestrate.orderForSweep（纯函数，零 IO）；
       * 4K 硬闸 / 黑名单 / 预筛 / 夸克 10GB / 探盘 / 磁力去重 / 动作上限一律不动，
       * 高优先级候选被闸掉时它的集不登记，后面的盘照旧能补（不因排序而少收集）。 */
      return runPreProbes().then(function () {
      var maxC0 = collected.reduce(function (a, b) { return b > a ? b : a; }, 0);
      var win0 = Number(sub.window);
      if (!isFinite(win0) || win0 <= 0) win0 = 10;
      var capEp0 = maxC0 > 0 ? maxC0 + win0 : 0;
      /* v0.29.22：窗口再大也不许越过已播上限（仙逆：maxC 被顶到 175 → 窗口 185）。
       * Muse 2026-12-25 落盘修复：权威集数已知时天花板就是权威集数本身，
       * 追更窗口（maxCollected+10）只用于权威未知时防追远期集；否则多季完结剧
       * 在途集把 maxC 顶到 16 后窗口=26，21-30/31-40 整季包被误判超上限。 */
      var ceil0 = episodeCeiling(sub);
      if (ceil0 > 0) capEp0 = ceil0;
      else if (capEp0 > 0 && ceil0 > 0 && capEp0 > ceil0) capEp0 = ceil0;
      var allocItems = cands.map(function (x, k) {
        var cover = 0;
        for (var n0 = x.range.from; n0 <= x.range.to; n0++) {
          if (collected.indexOf(n0) >= 0) continue;
          if (capEp0 > 0 && n0 > capEp0) break;
          cover++;
        }
        /* probe-only 整季包没有标题集号；给它一个可排序的缺口覆盖估计，
         * 真正的集数仍由后面的 probe/pickEpisodes 决定。 */
        if (x.probeForEpisodes && cover === 0) {
          var missEstimate = 0;
          for (var me = Number(sub.startEpisode) || 1; ; me++) {
            if (capEp0 > 0 && me > capEp0) break;
            if (collected.indexOf(me) < 0) missEstimate++;
            if (missEstimate >= actionBudget) break;
            if (episodeCeiling(sub) > 0 && me >= episodeCeiling(sub)) break;
          }
          cover = missEstimate;
        }
        return { drive: str((x.c && (x.c.drive || x.c.brand)) || ''),
          cover: restrictToMissingEpisodes && (x.eligibleEpisodes || []).length ? x.eligibleEpisodes.length : cover, idx: k,
          candidate: x.c, kind: sub.kind === 'movie' ? 'movie' : 'series',
          /* v0.27.30：QQ 群消息命中标记，交给 orderForSweep 置顶 */
          qq: !!(x.c && x.c._qq) };
      });
      /* v0.27.22（P1 死结可观测）：把「本轮一条候选都没能落」的原因拆开计数。
       * 起因：一念永恒 in 2020 每轮 SUB_SEARCH 68-70 条、黑名单只挡 1 条，之后审计里
       * 一条相关记录都没有，订阅只写「无源：30 分钟后重试」，看不出到底死在哪一步。
       * 这里统计：死链 / 集号解析不出 / 覆盖不到缺集 / 季号与订阅不一致，零动作时统一落 SUB_NO_SOURCE。 */
      var missSet = {};
      (function () {
        var tot = Number(sub.authorityTotal) || 0, st0 = Number(sub.startEpisode) || 1;
        for (var m0 = st0; m0 <= tot; m0++) if (collected.indexOf(m0) < 0) missSet[m0] = 1;
      })();
      var orderIdx = cands.map(function (_, k) { return k; });
      if (typeof deps.allocateOrder === 'function') {
        var ao = deps.allocateOrder(allocItems);
        if (Array.isArray(ao) && ao.length === allocItems.length) orderIdx = ao;
      }
      var reordered = orderIdx.some(function (k, i) { return k !== i; });
      var chain = Promise.resolve();
      /* v0.31.13：115 候选的落选原因要能看见。以前 115 全被闸掉时审计里一条记录都没有，
       * 只剩「6 集 → quark(6)」这一行，完全看不出 115 的死活。这里只记录 115（每轮最多 8 条）。 */
      var skipLog = 0;
      var chainBrand = '';
      var chainLabel = '';
      function skipIt(why) {
        if (String(chainBrand) !== '115') return;
        if (!deps.audit || skipLog >= 8) return;
        skipLog++;
        deps.audit('SUB_SKIP_115', '115 候选未采用：' + why + '（' + String(chainLabel || '').slice(0, 26) + '）', { id: sub.id });
      }
      orderIdx.forEach(function (k) {
        var x = cands[k];
        chain = chain.then(function () {
          var c = x.c, range = x.range;
          var probeOnly = !!x.probeForEpisodes;
          var brand = String((c && (c.drive || c.brand)) || '').toLowerCase();
          if (brand === '115open' || brand === '115local') brand = '115';
          chainBrand = brand;
          chainLabel = str((c && (c.title || c.name)) || '');
          /* v0.27.42（用户口径）：三档策略都不排除任何盘，这里不再按策略跳过夸克/阿里。
           * 低优先级只是排序靠后，落不落仍由 4K 闸、黑名单、预筛、探盘逐候选决定。 */
          var ck = checks && checks[k];
          if (ck && ck.valid === false) {          // 死链不分配、不登记、下次换源再试
            stat.dead++;
            skipIt('死链：' + str(ck.reason));
            /* v0.31.13：死链必须带原因——不写原因就分不清「真失效」和「接口限流被误判」。 */
            stat.deadWhy = stat.deadWhy || {};
            var whyD = str(ck.reason).slice(0, 40) || '未知';
            stat.deadWhy[whyD] = (Number(stat.deadWhy[whyD]) || 0) + 1;
            if (stat.samples.length < 2) stat.samples.push('死链:' + str((c && (c.title || c.name)) || '').slice(0, 24));
            return;
          }
          /* v0.27.6（混乱逻辑②-补）：磁力/ed2k 离线不能每轮重复投保。
           * 实测 03:42 与 03:45 两轮各把同样两条磁力提交一次 115 离线，落盘记录 files 为空
           * （只等 115 后台拉），重复提交只堆任务、不推进缺口。
           * v0.31.2：本闸原来排在下面「覆盖不了任何缺集就剔掉」之后，而 cover=0 会先 return，
           * 于是 `!stillNeeded` 永远进不去 —— 闸成了死代码，磁力每轮重复投保的问题照样存在。
           * 现把闸提到 cover 判断之前：只有「该磁力覆盖的集已经全部在盘上」才拦，其余一律放行重试。 */
          var cbD = str(c && (c.drive || c.brand)).toLowerCase();
          var ihD = '';
          if (cbD === 'magnet' || cbD === 'ed2k') {
            ihD = str(c && (c.infoHash || c.shareId)).toLowerCase();
            if (!ihD) {
              var mmD = /btih:([0-9a-z]+)/i.exec(str(c && c.url));
              ihD = mmD ? mmD[1].toLowerCase() : '';
            }
          }
          /* v0.31.6：死通道不投。探针说该盘不是 ready，就别再往下走一遍探盘/落盘流程。
           * 云初令：OpenList 夸克挂载 500，系统每 25 分钟往夸克投一次、每次 32003，空转一夜无告警。 */
          if (cbD && typeof deps.driveDown === 'function' && deps.driveDown(cbD)) {
            stat.dead++;
            if (deps.audit) deps.audit('SUB_DRIVE_DOWN', '通道不可用，本轮跳过该盘候选：' + cbD
              + '（' + str((c && (c.title || c.name)) || '').slice(0, 30) + '）',
              { id: sub.id, drive: cbD });
            return;
          }
          /* v0.31.5：坏种子拉黑（云初令实测）。
           * 同一对磁力 20cdb8b7… / c0d6fc41… 每 25 分钟提交一次 115 离线，115 每次都回 ok，
           * 但 files 里永远只有第 7 集——种子本身是残缺包，标题却写「更新至 15 集」。
           * 这种源重投一万次也生不出新集，只能记进 badSeeds 直接换源，不能让它在缺口上无限循环。 */
          if (ihD && typeof deps.badSeed === 'function' && deps.badSeed({ drive: cbD, infoHash: ihD })) {
            stat.dead++;
            if (deps.audit) deps.audit('SUB_BAD_SEED', '同一磁力提交过但零新增（残缺包），本轮直接换源（'
              + str((c && (c.title || c.name)) || '').slice(0, 34) + '）', { id: sub.id, infoHash: ihD });
            return;
          }
          if (ihD && typeof deps.alreadySubmitted === 'function' && deps.alreadySubmitted({ drive: cbD, infoHash: ihD })) {
            /* v0.31.0：去重不能挡住「提交过但没落地」的源。
             * 旧逻辑只要 6 小时内提交过就跳过，可 v0.30.1 之前 pending 也被当成成功，
             * 于是「提交过、盘上却没有」的磁力被永久挡住（云初令第4/8集就是这样黑的）。
             * 现在：候选覆盖的集只要还有没落地的，就允许再下发一次——115 对同 hash 会复用任务，
             * 不会重复堆一份。 */
            var rgD = null;
            var eD = c && c.episode;
            if (eD) {
              var fD = Number(eD.from || eD.to || 0), tD = Number(eD.to || eD.from || 0);
              if (fD || tD) rgD = { from: fD || tD, to: tD || fD };
            }
            var stillNeeded = false;
            if (rgD) {
              for (var qD = rgD.from; qD <= rgD.to; qD++) {
                if (collected.indexOf(qD) < 0) { stillNeeded = true; break; }
              }
            } else {
              stillNeeded = true;   /* 没写集号的磁力：缺口还没补平就别挡 */
            }
            if (!stillNeeded) {
              if (deps.audit) deps.audit('SUB_DUP_SKIP', '同一磁力近 6 小时已提交过，且覆盖的集都已在盘上，本轮不重复下发（'
                + str((c && (c.title || c.name)) || '').slice(0, 34) + '）', { id: sub.id, infoHash: ihD });
              return;
            }
          }
          /* v0.27.66：覆盖不了任何缺集的候选（全在追更窗口外 / 已收齐），
           * 在探盘之前就剔掉——否则它们会白吃每轮 3 条探盘预算，把真候选挤掉。 */
          /* v0.31.11（Libin 2026-12-15：115 上有整包却一条都没用上）：
           * 站点常把整季整包标成「S01E15（最新一集）」，于是 range 是 15:15，
           * 集号已超天花板（已播 14 集）→ cover=0 → 在探盘之前就被剔掉。
           * 可这恰恰是 115 上最完整的一份（实测云初令 42 个文件 110GB 整包）。
           * 现在：单集标记 + 集号超天花板 + 115/夸克分享 → 给一次探盘机会，
           * 用探盘里的真实集号重新挑缺集；探盘没命中照样 skip。 */
          var packTrial = probeOnly;
          if (probeOnly && deps.audit) {
            deps.audit('SUB_PACK_TRIAL', '候选标题没有可解析集号，先探盘确认是否整季包：'
              + str((c && (c.title || c.name)) || '').slice(0, 32), { id: sub.id });
          }
          if (!probeOnly && allocItems[k] && Number(allocItems[k].cover) === 0) {
            var mayBePack = range.from === range.to && capEp0 > 0 && range.from > capEp0
              && !!deps.probeShare && (brand === '115' || brand === 'quark');
            if (!mayBePack) { stat.noCover++; skipIt('覆盖不到缺集（已收或超窗口）range=' + range.from + '-' + range.to + ' capEp=' + capEp0); return; }
            packTrial = true;
            if (deps.audit) deps.audit('SUB_PACK_TRIAL', '候选标题只写最新一集（第' + range.from
              + '集，超已播上限 ' + capEp0 + '），先探盘确认是不是整包：'
              + str((c && (c.title || c.name)) || '').slice(0, 32), { id: sub.id });
          }
          var packed = range.to > range.from;
          /* v0.22.6 纠正：用户从未定过「夸克 10 集上限」。真实规则是——
           * 夸克无论电影还是剧集，单次暂存所需容量超过 10GB 就不转（容易限流），
           * 继续发掘其他源。容量判断在下方探盘后按实际要转的文件字节计算。 */
          /* 该候选能覆盖的缺集（先到先得，不动账本）。
           * v0.22.1：115/磁力/阿里不设数量上限，候选覆盖多少缺集就下发多少。
           * v0.22.6 追更窗口：只追「已收最新集之后的一小段」，不跟着候选标题里的总集数跳。
           * 实测 一念永恒：盘上 166-185、候选标题写「350 集」，旧逻辑每轮都去找不存在的
           * 第 350 集，空跑一整轮。现在缺集上限钳在 maxCollected + window（默认 10），
           * 超出窗口的候选段直接丢弃；首次订阅（collected 为空）不受此限。 */
          var tryEps = [];
          var maxC = collected.reduce(function (a, b) { return b > a ? b : a; }, 0);
          var win = Number(sub.window);
          if (!isFinite(win) || win <= 0) win = 10;
          var capEp = maxC > 0 ? maxC + win : 0;
          /* v0.29.22：同一条天花板，作用在真正挑集的 tryEps 上。
           * Muse 2026-12-25：权威已知时 cap=权威集数（seasonMap 换算后的连续编号），
           * 窗口不再误伤后面的整季包。 */
          var ceilEp = episodeCeiling(sub);
          if (ceilEp > 0) capEp = ceilEp;
          else if (capEp > 0 && ceilEp > 0 && capEp > ceilEp) capEp = ceilEp;
          var cutByCeil = 0;
          if (!probeOnly) {
            for (var n = range.from; n <= range.to; n++) {
              if (collected.indexOf(n) >= 0) continue;
              if (pending.indexOf(n) >= 0) continue;
              /* v0.27.68（Libin 口径）：临时盘里已有且还不满 10 分钟的集，先不动；
               * 满了 10 分钟还没搬进 115，就允许这里的候选顶上（候补资源）。
               * 保护期避免了「刚好在搬时又下一份」，10 分钟后又保证不会无限期干等。 */
              if (stgHold[n] && !(candidatePreempts(c) && preemptSet[n])) continue; /* v0.31.36：QQ115 并行抢占放行 */
              if (capEp > 0 && n > capEp) { cutByCeil++; break; }   // 越过追更窗口，剩下的是历史/远期，不追
              tryEps.push(n);
            }
          }
          /* v0.31.11：整包试探时，标题给不出可用集号，就按「本订阅当前还缺的集」去探盘挑，
           * 挑出来是什么就是什么（探盘没命中会在下面 skip）。 */
          if (!tryEps.length && packTrial) {
            var pStart = Number(sub.startEpisode) || 1;
            var pCeil = capEp > 0 ? capEp : (episodeCeiling(sub) || 0);
            for (var np = pStart; pCeil > 0 && np <= pCeil; np++) {
              if (collected.indexOf(np) >= 0) continue;
              if (pending.indexOf(np) >= 0) continue;
              if (stgHold[np] && !(candidatePreempts(c) && preemptSet[np])) continue; /* v0.31.36：整包试探同样只放行 QQ115 */
              if (restrictToMissingEpisodes && episodeTargets.length && x.eligibleEpisodes.indexOf(np) < 0) continue;
              tryEps.push(np);
            }
          }
          if (restrictToMissingEpisodes && episodeTargets.length) {
            tryEps = tryEps.filter(function (ep) { return x.eligibleEpisodes.indexOf(Number(ep)) >= 0; });
          }
          if (cutByCeil && deps.audit) {
            deps.audit('SUB_EP_CEIL', '候选覆盖到已播上限之外（天花板 ' + ceilEp + ' 集），'
              + (range.from + '~' + range.to) + ' 里超出部分一律不收（' + sub.title + '）', { id: sub.id, ceil: ceilEp });
          }
          if (!tryEps.length && !packTrial) {
            /* 候选解析出了集号，但与订阅的缺集区间零交集（典型：订阅是单季连续编号、
               源标题按「第N季」另起编号）——这一类的数量决定「无源」是不是编号口径问题。 */
            var overlap = false;
            for (var nOv = range.from; nOv <= range.to; nOv++) { if (missSet[nOv]) { overlap = true; break; } }
            if (!overlap) stat.noCover++;
            else stat.noEp++;
            skipIt(!overlap ? ('覆盖不到缺集，range=' + range.from + '-' + range.to
              + '，capEp=' + capEp + '，collected=' + collected.join('/')) : ('集号与缺集口径不匹配，range='
              + range.from + '-' + range.to));
            return;
          }
          /* v0.27.6：本轮剩余预算不够就截断——按集号从小到大，剩下的交给下一轮。
             一个候选探盘后常常一次带回整段缺集（如 46 集整批 3.2GB 文件），不截断就是一次性打穿带宽。 */
          var remain = brand === '115' ? (budget115 - epsAssigned115) : (actionBudget - epsAssignedOther);
          if (remain <= 0) {
            skipIt('单轮额度已满');
            if (deps.audit && !capAudited) {
              capAudited = true;
              deps.audit('SUB_ACTION_CAP', '单轮动作已达上限（115 ' + budget115 + ' 集 / 其他 ' + actionBudget + ' 集），其余缺集留待下一轮（'
                + sub.title + '）', { id: sub.id });
            }
            return;
          }
          if (tryEps.length > remain) tryEps = tryEps.slice(0, remain);

          var eps = tryEps;
          var probeP = Promise.resolve(null);
          var isQ = brand === 'quark';
          var cachedProbe = c && c._preProbeResult;
          if (cachedProbe) {
            /* 预探盘已经拿到真实文件清单；按本轮动作额度重新裁剪，
             * 不重复请求分享接口，也不绕过下面的夸克容量/4K/落盘硬闸。 */
            probeP = Promise.resolve(cachedProbe);
          } else if (((isQ ? quarkBudget : probeBudget) > 0) && deps.probeShare && (brand === 'quark' || brand === '115')) {
            if (isQ) quarkBudget--; else probeBudget--;
            probeP = Promise.resolve(deps.probeShare((c && c.url) || '', (c && (c.passcode || c.password)) || ''))
              .then(function (pr) {
                if (deps.audit) deps.audit('SUB_PROBE', '探盘 ' + (pr && pr.ok
                  ? ('成功：' + pr.sampled + ' 个文件 / ' + pr.totalGB + 'GB / 可识别集号 '
                    + (pr.epFiles || []).length + ' 个；样例：'
                    + (pr.files || []).slice(0, 6).map(function (f) { return f.name; }).join(' / '))
                  : ('失败：' + (pr && pr.error || '?'))), { id: sub.id });
                /* v0.22.6 夸克容量规则；v0.27.42：用户选「夸克补充 / 手动补充」时按最高权限豁免。 */
                if (isQ && sub.fallback !== 'quark' && sub.fallback !== 'manual' && deps.quarkMaxGB > 0 && !(pr && pr.ok)) {
                  if (deps.audit) deps.audit('SUB_QUARK_CUT', '夸克候选探盘失败，无法确认单次容量低于 '
                    + deps.quarkMaxGB + 'GB，跳过换源', { id: sub.id });
                  return { skip: true, reason: 'probeFail' };
                }
                if (pr && pr.ok && deps.pickEpisodes && deps.onlyNamesFor) {
                  /* v0.27.71：先按剧名把分享里别的剧剔掉，再挑缺集 */
                  var prScoped = probeScopedToTitle(pr, sub, str(c && (c.title || c.name)));
                  prScoped = filterProbeByAirDate(prScoped, x.airEligibleEpisodes, x.k);
                  if (prScoped && prScoped.foreignAll && deps.audit) {
                    deps.audit('SUB_PROBE', '分享内没有本剧标题的文件，判外来源整条跳过（样例：'
                      + (prScoped.foreignSample || []).join(' / ') + '）', { id: sub.id });
                  }
                  /* v0.27.25：把订阅的季号口径交给探盘匹配——分享里叫 S04E20，缺的是连续 166-171 */
                  var plan = deps.pickEpisodes(prScoped, tryEps, {
                    season: Number(sub.season) || 0,
                    seasonMap: Array.isArray(sub.seasonMap) ? sub.seasonMap : [],
                    /* v0.31.15：seasonMap 没填时，把官方排档的最后一季偏移交给探盘匹配——
                       实测完结季分享里文件叫 S04E23/S04E24，缺的是连续第 189 集，
                       不给 base 就永远「认出集号但对不上」，只能退化成整包转存 → VERIFY_FAILED。 */
                    seasonBase: Number((sub.platformSchedule && sub.platformSchedule.base) || 0),
                    seasonAbs: Number((sub.platformSchedule && sub.platformSchedule.absLatest) || 0)
                  });
                  if (deps.audit) deps.audit('SUB_PROBE', '按集匹配：' + plan.note, { id: sub.id });
                  if (plan.picks.length) {
                    /* v0.27.30 / v0.27.66：标题常常只写剧名+集号，没有清晰度字样。
                     * 探盘已经拿到真实文件名，就从这些文件名里抽清晰度交给 4K 硬闸——
                     * 不是为了放宽，而是让真 4K 不被「标题没标」误杀；文件名写 1080p 的照样拦。
                     * v0.27.66：改为对**所有盘**回填（阿里/夸克/115 同理），且以探盘事实
                     * 覆盖标题猜测——标题写 4K、文件是 1080p 的，按文件判拦。 */
                    var resQ = '';
                    var allHires = true;
                    try {
                      var cntR = {};
                      plan.picks.forEach(function (f) {
                        var rr = deps.resolutionOf ? deps.resolutionOf(str(f && (f.name || f.path))) : '';
                        if (rr) cntR[rr] = (Number(cntR[rr]) || 0) + 1;
                        if (!/2160|4k|uhd/i.test(rr)) allHires = allHires && false;
                      });
                      resQ = Object.keys(cntR).sort(function (a, b) { return cntR[b] - cntR[a]; })[0] || '';
                    } catch (eR) { resQ = ''; allHires = false; }
                    return { eps: plan.picks.map(function (f) { return f.ep; }), onlyNames: deps.onlyNamesFor(plan.picks), onlyEpisodes: plan.picks.map(function (f) { return f.ep; }), picks: plan.picks, note: plan.note,
                      resolution: resQ, allHires: allHires, probed: true,
                      /* v0.27.72：Libin 的“同剧 4K 体积基线 → 先存 → 查真实属性”。
                       * 这里只做“能不能先按 4K 放行”的判断；真实宽高复核在落盘后由 qualityGuard 做。 */
                      quality: deps.qualityPlan ? deps.qualityPlan(pr.files || [], plan.picks, sub, c) : null };
                  }
                  /* v0.27.25：探盘成功、文件里集号也认得出，但一条都不对应本轮缺集 →
                   * 这条分享喂不出要的集，直接换源。此前会掉进「整包转存」，
                   * 结果目标目录只落进一个文件夹、回读零命中（实机 14:59 VERIFY_FAILED）。 */
                  if (pr && pr.ok && (pr.epFiles || []).length) {
                    skipIt('探盘零命中：' + (plan && plan.note) + '｜files=' + pr.epFiles.length);
                    if (deps.audit) deps.audit('SUB_PROBE', '探盘认出 ' + pr.epFiles.length
                      + ' 个集号但没有一条对上本轮缺集，跳过该候选换源', { id: sub.id });
                    return { skip: true, reason: 'probeNomatch' };
                  }
                  /* v0.26.0（P0）：探盘成功但零命中，且分享内是压缩包——
                   * OpenList 无服务端解压，本轮不解压，显式判 BAD_SOURCE 换源，不静默。 */
                  if (pr && pr.ok) {
                    var archiveCount = (pr.files || []).filter(function (f) {
                      return /\.(zip|rar|7z|tar|gz)$/i.test(String((f && (f.name || f.path)) || ''));
                    }).length;
                    if (archiveCount > 0 && deps.audit) {
                      deps.audit('SUB_LINK_DROP', '候选含 ' + archiveCount
                        + ' 个压缩包（无服务端解压、本轮不解压），判 BAD_SOURCE 换源', { id: sub.id });
                    }
                  }
                }
                return null;
              }).catch(function () { return null; });
          }
          return probeP.then(function (plan) {
            if (plan && cachedProbe && Array.isArray(plan.picks)) {
              var allowedProbeEp = {};
              tryEps.forEach(function (n) { allowedProbeEp[Number(n)] = 1; });
              var trimPicks = plan.picks.filter(function (f) { return allowedProbeEp[Number(f && f.ep)] === 1; });
              if (trimPicks.length) {
                plan.picks = trimPicks;
                plan.eps = trimPicks.map(function (f) { return f.ep; });
                plan.onlyEpisodes = plan.eps.slice();
                if (deps.onlyNamesFor) plan.onlyNames = deps.onlyNamesFor(trimPicks);
              } else {
                plan = { skip: true, reason: 'probeNomatch' };
              }
            }
            if (plan && Array.isArray(plan.picks)) {
              markAirHits(x.k, plan.picks.map(function (f) { return Number(f && f.ep) || 0; }));
            }
            if (plan && plan.skip) {
              (x.requiredManifestAirEpisodes || []).forEach(function (ep) { markManifestMiss(x.k, ep); });
            }
            /* v0.21.3：预检超限 → 该候选本轮不用，缺集继续找后面的其他源候选 */
            if (plan && plan.skip) {
              /* v0.27.25：probeNomatch 是「这条分享喂不出缺集」，只跳过本候选，
               * 不进夸克超限明细（否则会被算成一次容量拦截）。 */
              if (plan.reason !== 'probeNomatch') {
                cuts.push({
                  brand: 'quark', gb: plan.gb, maxGB: plan.maxGB, reason: plan.reason || 'capacity',
                  url: (c && c.url) || '', title: (c && (c.title || c.name)) || ''
                });
              }
              return;
            }
            if (plan && plan.eps && plan.eps.length) {
              eps = plan.eps;
            }
            var isShareLink = (brand === '115' || brand === 'quark')
              && /^https?:\/\/(?:115cdn\.com|(?:www\.)?115\.com|pan\.quark\.cn)\/s\//i.test(str(c && c.url));
            var targetAirEps = eps.filter(function (ep) { return !!airFloorByEpisode[Number(ep)]; });
            var manifestAirEps = plan && Array.isArray(plan.picks)
              ? plan.picks.map(function (f) { return Number(f && f.ep) || 0; }) : [];
            (x.requiredManifestAirEpisodes || []).forEach(function (ep) {
              if (manifestAirEps.indexOf(Number(ep)) < 0) markManifestMiss(x.k, ep);
            });
            var unverifiedAir = (x.airEligibleEpisodes || []).filter(function (ep) {
              var requiresManifest = (x.requiredManifestAirEpisodes || []).indexOf(Number(ep)) >= 0
                || (isShareLink && !!(plan && plan.probed));
              return requiresManifest && manifestAirEps.indexOf(Number(ep)) < 0;
            });
            var verifiedAir = targetAirEps.filter(function (ep) {
              var requiresManifest = (x.requiredManifestAirEpisodes || []).indexOf(Number(ep)) >= 0
                || (isShareLink && !!(plan && plan.probed));
              return !requiresManifest || manifestAirEps.indexOf(Number(ep)) >= 0;
            });
            markAirHits(x.k, verifiedAir);
            eps = eps.filter(function (ep) {
              return !airFloorByEpisode[Number(ep)] || verifiedAir.indexOf(Number(ep)) >= 0;
            });
            if (unverifiedAir.length) {
              skipIt('排播集未在实际文件清单命中');
              if (deps.audit) deps.audit('SUB_AIR_PACK_MISS', '排播集第 ' + unverifiedAir.join('/')
                + ' 集未在来源实际文件清单命中，跳过该源', { id: sub.id, episodes: unverifiedAir, airDateFloors: unverifiedAir.map(function (ep) { return airFloorByEpisode[Number(ep)].airDate; }) });
            }
            if (!eps.length) {
              return;
            }
            /* v0.27.66：探盘拿到真实文件名后，对**所有盘**回填清晰度，并以文件事实覆盖标题。
             * 标题写 4K、文件是 1080p → 按 1080p 拦；标题没标、文件是 2160p → 按 4K 放行。
             * 文件名本身认不出清晰度（如 115 的 E168.mp4）时不动标题判断——
             * 既不放宽，也不拿“没标”当“非 4K”去冤枉真 4K。 */
            var qp = (plan && plan.quality) || null;
            if (c && qp && qp.resolution) {
              c.resolution = qp.resolution;
              c.resolutionInferred = !!qp.inferred;
              c.qualityPlan = qp;
              if (qp.provisional) c.qualityProvisional = true;
            }
            /* v0.27.82：混包里明确 1080p 的集在 qualityPlan 里已排除；
             * 这里把本轮 eps/onlyNames/onlyFiles 收窄到 qp.picks，确保落盘只挑 4K/未标集。 */
            if (qp && Array.isArray(qp.picks) && qp.picks.length && plan && Array.isArray(plan.picks)
              && qp.picks.length < plan.picks.length) {
              var epsQ = qp.picks.map(function (f) { return Number(f.ep) || 0; }).filter(function (n) { return n > 0; });
              if (epsQ.length) {
                eps = epsQ;
                plan.eps = epsQ;
                plan.picks = qp.picks;
                if (deps.onlyNamesFor) plan.onlyNames = deps.onlyNamesFor(qp.picks);
              }
            }
            if (c && plan && plan.probed && plan.resolution && !(qp && qp.ok === true)) {
              c.resolution = plan.resolution;
              c.resolutionInferred = false;
              c.qualityPlan = null;
            }
            /* v0.27.0（P0-1 · Libin 铁律1「非 4K 禁下载」）：生成落盘动作前的最后一道硬闸。
             * 判定优先级：候选自带 resolution > deps.resolutionOf(标题) 抽取。
             * 只有明确 2160p 才放行；1080p/720p/无法确认一律拦下，**不记 collected、不生成 action**，
             * 并把拦截明细带回上层——由 server 侧审计 + 弹窗让 Libin 看见，绝不静默降级。
             * allowNon4KOnce 是 Libin 明确允许的一次性豁免，用完即清，不会长期生效。 */
            /* v0.31.2：调用方没注入裁决器时，走本模块自带的同一份规则（hiresVerdict），
             * 不再默认放行——历史上「不注入就一律通过」等于把铁律1 的 4K 硬闸静默关掉了。 */
            var verdict = deps.hiresVerdict
              ? deps.hiresVerdict(c, deps.resolutionOf)
              : hiresVerdict(c, deps.resolutionOf);
            var non4kGranted = false;
            var qqDirect = false;
            /* v0.27.60：被 4K 闸拦下的候选要有身份，才能进「待确认」列表并被单条放行。
               fingerprint 统一走 server 的 rejectFingerprint（盘+分享ID），与坏源黑名单同口径。 */
            var fpV = deps.fpOf ? str(deps.fpOf(c)) : '';
            if (!verdict.ok) {
              /* v0.27.57：QQ 群分享 → 115 同盘直存（不下载、不中转、服务端秒存）时，
               * 文件名常常不带 2160p（群里就写「仙逆168」）。这种候选此前被 4K 闸静默拦下，
               * Libin 看到的现象就是「群里发了 115 直存，影契没转」。
               * 现在只对这一种组合放行：QQ 群来源 + 115 盘 + 清晰度「不明」（明确标了 1080p 的照拦）。
               * 理由：同盘直存没有带宽成本，也不存在降档下载；放行后写审计与动作标记，可事后核对。 */
              var brV = String((c && (c.drive || c.brand)) || '').toLowerCase();
              if (!verdict.resolution && brV === '115' && c && c._qq) {
                qqDirect = true;
                non4kGranted = true;
              } else if (fpV && deps.hiresAllowed && deps.hiresAllowed(fpV)) {
                /* v0.27.60：Libin 在「待确认」列表上点了「允许这次转存」——只放这一条，用完即清。 */
                non4kGranted = true;
                if (deps.hiresAllowConsume) deps.hiresAllowConsume(fpV);
                hiresGranted.push({ title: (c && (c.title || c.name)) || '', url: (c && c.url) || '',
                  resolution: verdict.resolution, episodes: eps.slice(),
                  reason: '待确认放行（单条允许，用一次即清）', fingerprint: fpV });
              } else if (allowNon4KOnce || sub.allowNon4k) {
                /* v0.27.41：订阅级「允许非4K」长期开关，与一次性豁免同路——仍优先 4K，
                 * 只有没有 4K 可落时才会走到这里；落盘时显式标记 non4kGranted 放行。 */
                non4kGranted = true;
                hiresGranted.push({ title: (c && (c.title || c.name)) || '', url: (c && c.url) || '',
                  resolution: verdict.resolution, episodes: eps.slice(), reason: verdict.reason, fingerprint: fpV });
              } else {
                hiresBlocked.push({ title: (c && (c.title || c.name)) || '', url: (c && c.url) || '',
                  fingerprint: fpV, resolution: verdict.resolution, episodes: eps.slice(), reason: verdict.reason });
                return;   /* 拦下：既不 push pending/collected，也不生成 action */
              }
            }
            eps.forEach(function (n) { pending.push(n); collected.push(n); });
            epsAssigned += eps.length;
            if (brand === '115') epsAssigned115 += eps.length; else epsAssignedOther += eps.length;
            fresh.push({ episode: eps[0], candidate: c, index: x.k, packed: packed, episodes: eps });
            var action = {
              subscriptionId: sub.id,
              episode: eps[0],
              episodes: eps,
              candidate: c,
              /* v0.27.39：主盘默认 115。此前为空时落盘层把夸克/阿里当终点，压根不建中转任务，
               * 于是文件停在临时盘还被报成功——这就是「停在夸克、没建过中转」的根因。 */
              sink: sub.principalSink || '115',
              targetDir: renderTarget(sub, eps[0]),
              reason: plan && plan.onlyNames ? '探盘补缺：只转缺集（' + plan.note + '）' : '主盘粘性：回历史主盘同目录'
            };
            if (plan && plan.onlyNames) action.onlyNames = plan.onlyNames;
            /* v0.27.26：探盘已经拿到 file_id，直接把它交给落盘层，不再让落盘层重新列一遍分享。
             * 实机 15:07 阿里转存重新递归列清单时拿到 0 个文件（45 秒前探盘明明列出 21 个），
             * 二次列清单既慢又会被上游限流/风控，纯属多余动作。 */
            if (plan && Array.isArray(plan.picks) && plan.picks.length
              && plan.picks.every(function (f) { return f && f.fileId; })) {
              action.onlyFiles = plan.picks.map(function (f) {
                return { fileId: f.fileId, driveId: f.driveId || '', path: f.path, sizeBytes: f.sizeBytes || 0, name: f.name || '' };
              });
            }
            if (plan && plan.onlyEpisodes) action.onlyEpisodes = plan.onlyEpisodes;
            /* Muse 2026-12-25：onlyEpisodes 是连续编号，落盘层选集必须拿到 seasonMap
             * 才能把 S03E09 换算成 29；不传就 ONLY_NOMATCH 整季包转不进去。 */
            if (Array.isArray(sub.seasonMap) && sub.seasonMap.length) action.seasonMap = sub.seasonMap.slice();
            /* 一次性豁免标记：落到 save 层时显式放行（save 层兜底闸默认拦非4K） */
            if (non4kGranted) action.non4kGranted = true;
            if (qqDirect) {
              action.qqDirect = true;
              action.resolutionUnknown = true;
              qqDirectPassed.push({ title: (c && (c.title || c.name)) || '', url: (c && c.url) || '',
                episodes: eps.slice(), sizeBytes: (plan && plan.picks && plan.picks[0] && plan.picks[0].sizeBytes) || 0,
                reason: 'QQ群 115 直存·文件名未标清晰度' });
            }
            /* v0.31.36：标记抢占动作，server 侧据此做 claim 去重、保护期复核与落盘后取消夸克。 */
            var preemptHitEps = Qq115Preempt.bypassEpisodes(sub, c, eps);
            if (preemptHitEps.length) {
              action.qq115Preempt = true;
              action.qq115PreemptEpisodes = preemptHitEps;
              if (deps.audit) deps.audit('QQ115_PREEMPT_ALLOC',
                'QQ 115 并行抢占：' + str(sub.title) + ' 第 ' + preemptHitEps.join('/') + ' 集夸克搬运中，'
                + '绕过 10 分钟保护期并行转存 115（夸克不停，115 确认落盘后才取消）', { id: sub.id, episodes: preemptHitEps });
            }
            actions.push(action);
            if (deps.audit) {
              /* Muse 2026-12-25：所有盘动作都留审计（此前只有 115），
               * 分配与落盘条数才能对账，不再出现动作静默消失查无记录。 */
              deps.audit('SUB_ACT_' + String(brand).toUpperCase(), String(brand) + ' 候选入选：第 ' + eps.join('/') + ' 集 → ' + str(action.sink)
                + (action.onlyNames ? '（只转缺集）' : '') + '（' + str((c && (c.title || c.name)) || '').slice(0, 24) + '）', { id: sub.id });
            }
          });
        });
      });
      return chain.then(function () {
        /* v0.27.22：零动作且零拦截明细 → 说明「本轮根本没走到闸」，必须把原因落下来，
         * 不许只留一句「无源：30 分钟后重试」。统计口径与候选入口那一处共用同一个 reportNoSource，
         * 避免两处写法漂移（死链 / 覆盖不到缺集由本段补上计数）。 */
        /* v0.31.9：本轮零动作就必须把「候选去哪了」落审计——以前有非4K拦截明细就跳过统计，
         * 于是「115 单集全被季号规则丢掉」这种情况一条记录都没有，只能靠人猜。 */
        if (!actions.length) reportNoSource(hiresBlocked.length > 0 || cuts.length > 0);
        /* v0.27.21：分配结果留痕——各盘各得几集、是否拆盘、有没有被优先级重排。 */
        if (deps.audit && actions.length) {
          var perD = {};
          actions.forEach(function (a) {
            var d = str((a.candidate && (a.candidate.drive || a.candidate.brand)) || '').toLowerCase() || 'unknown';
            perD[d] = (Number(perD[d]) || 0) + (Array.isArray(a.episodes) ? a.episodes.length : 1);
          });
          var parts = Object.keys(perD).sort(function (a, b) { return perD[b] - perD[a]; })
            .map(function (d) { return d + '(' + perD[d] + ')'; });
          var totalEps = Object.keys(perD).reduce(function (t, d) { return t + perD[d]; }, 0);
          deps.audit('SUB_ALLOC', '选源分配（盘优先级 115 > 磁力 > 夸克）：' + totalEps + ' 集 → '
            + parts.join(' ') + '；动作 ' + actions.length + ' 条'
            + (Object.keys(perD).length > 1 ? '（跨盘补集）' : '（单盘收齐，未拆盘）')
            + (reordered ? '；已按优先级重排候选' : '；召回序即优先级序')
            + '；候选去向：死链 ' + (Number(stat.dead) || 0) + ' / 无可用缺集 ' + (Number(stat.noCover) || 0)
            + ' / 集号不对 ' + (Number(stat.noEp) || 0)
            + (stat.deadWhy ? ('；死链原因 ' + Object.keys(stat.deadWhy).map(function (r) {
              return r + '×' + stat.deadWhy[r];
            }).join('、')) : '')
            + (stat.samples && stat.samples.length ? ('（' + stat.samples.join('｜') + '）') : '')
            + (stat.drop115 && stat.drop115.length ? ('；115 进候选表前被丢 ' + stat.drop115.join('、')) : ''),
            { id: sub.id, totalEps: totalEps, perDrive: perD, reordered: reordered,
              actions: actions.length, candidates: cands.length, stat: stat });
        }
        return { list: list, fresh: fresh, actions: actions, cuts: cuts,
          hiresBlocked: hiresBlocked, hiresGranted: hiresGranted, qqDirectPassed: qqDirectPassed,
          waitForAir: waitForAirInfo() };
      });
      });
    });
  }).then(function (r) {
    // 完结判断：无论有没有新集都查，查到 Ended 立即停
    var endP = deps.checkEnded ? Promise.resolve(deps.checkEnded(sub)) : Promise.resolve(null);
    return endP.then(function (endInfo) {
      var next = clone(sub);
      next.collected = collected.sort(function (a, b) { return a - b; });
      next.lastCheck = nowIso;
      next.shareFiles = sub.kind === 'share' ? (r.list || []) : (sub.shareFiles || []);

      /* v0.23.8（WorkBuddy 裁决 P-A）：追更终点＝本轮实测能拿到的最新集，TMDB 只做身份/上限。
         实测来源按优先级取候选标题里的集号段（含 115 盘搜包），每轮重取、不建库写死；
         这样站点今天 146、明天 147，终点跟着走，不会去补还没播的 147-200。 */
      var siteLatest = 0, packLatest = 0;
      function epToOf(c) {
        var ep = null;
        if (c && typeof c.episode === 'number' && c.episode > 0) ep = { from: c.episode, to: c.episode };
        else if (c && c.episode && typeof c.episode === 'object') ep = c.episode;
        else ep = wantFn(c && (c.title || c.name || '') || '');
        return ep ? Number(ep.to || ep.from || 0) : 0;
      }
      (r.list || []).forEach(function (c) {
        var toN = epToOf(c);
        if (!toN) return;
        /* 「站点最新」优先取资源站自己给的候选（source=站点:xx）；盘搜包只做兜底，
           避免包标题虚标把终点抬到还没播的集。 */
        if (/^站点:/.test(str(c && c.source))) { if (toN > siteLatest) siteLatest = toN; }
        else if (toN > packLatest) packLatest = toN;
      });
      if (!siteLatest) siteLatest = packLatest;
      /* 站点候选给出的集号若早于本订阅起点（如错条/别的季），视为无效，回落到 TMDB 上限。 */
      var startE0 = Number(sub.startEpisode) || 1;
      if (siteLatest > 0 && siteLatest < startE0) siteLatest = 0;
      /* v0.27.50：权威口径从「已定档总量」改成「已播集数」。没播的集既不算缺口、也不触发补集；
         只有「已经出了、盘上没有」才叫待补（Libin 2026-11-22 口径）。 */
      var tmdbAired = resolveAuthority(endInfo, sub);
      /* v0.27.70：TMDB 的 nextEpisode 到了播出日（北京时间 18 点后）就当作「应该已出」，
       * 允许临时越过已播数最多 2 集去搜。这是治「TMDB 慢半拍导致误判追平」的正解。 */
      var airDue = dueAirEpisode(endInfo, sub, Date.now());
      var authSource = '';
      var prevAuth = Number(sub.authorityTotal) || 0;
      var maxNow = 0;
      (next.collected || []).forEach(function (n) { if (Number(n) > maxNow) maxNow = Number(n); });
      var totalA = tmdbAired;
      if (siteLatest > 0) {
        /* 站点实测有片的集号也要封顶在「已播」以内，避免标题虚标把终点抬到还没播的集。 */
        totalA = tmdbAired > 0 ? Math.min(tmdbAired, siteLatest) : siteLatest;
      } else if (!tmdbAired) {
        /* 既无实测、也无 TMDB 已播数据（如 TMDB 不可用）→ 终点等于起点，等新集。 */
        totalA = startE0;
      }
      if (airDue > totalA && (tmdbAired <= 0 || airDue <= tmdbAired + AIR_PROBE_MAX_LEAD)) {
        totalA = airDue;
        authSource = 'air-date';
      }
      /* v0.27.5：终点绝不低于「盘上已收最大集」和「上一轮已定终点」。
         实测 0 只说明本轮没有带集号的候选，不代表这部剧退了集数。
         实测事故（2026-11-20）：仙逆 已收 146-162、上轮终点 166，本轮站点给 0 条 →
         旧逻辑把终点压回 146，于是 147-162 全被算成区间外、gapCount=0、complete=true；
         一旦 TMDB 判完结，缺 163-166 的剧会被标成「零缺口完结」并停追。
         v0.27.50：上一轮终点只在「没超过已播」时才允许抬（旧的 168 是未播虚高，不得继承）。 */
      /* v0.27.54：钉住共用目录（pinDir）时，盘上最大集号不能拿来抬终点——同目录里另一个变体的集
         （后会友期 1-16 与沉浸版 1-6）会把沉浸版终点从 6 抬到 16，界面就写「第 1-16 集已齐」。 */
      /* v0.27.70：盘上最大集也能抬终点，但同样受「TMDB 已播数 +2」封顶——
         否则一个把别的剧集号带进来的合包（实测「一念永恒186+遮天191」）会把终点
         直接抬到 191，凭空多出 187-191 五个缺口，去追根本不存在的集。 */
      if (maxNow >= startE0 && maxNow > totalA && !sub.pinDir
        && (tmdbAired <= 0 || maxNow <= tmdbAired + AIR_PROBE_MAX_LEAD)) totalA = maxNow;
      if (prevAuth >= startE0 && prevAuth > totalA && !sub.pinDir &&
          (prevAuth <= (tmdbAired || prevAuth) ||
           (str(sub.authoritySource) === 'air-date' && prevAuth <= (tmdbAired || 0) + AIR_PROBE_MAX_LEAD))) {
        totalA = prevAuth;
      }
      /* v0.27.71：官方专辑页的确切集数压过 TMDB；单轮最多 +5 集（同一个账号一次放 10 集也不全撕开）。
       * v0.27.78：跨轮接着放——上一轮已放到的集数 48 小时内作为下一轮起点，再 +5，直到追上官方页。
       * 页面只给前 30 集的腾讯长番会得到偏小的值，这里只抬不压，所以不会把已定终点弄低。 */
      var ofA = officialAuthorityFloor(totalA, sub, Date.now());
      if (ofA.total > totalA && ofA.used) { totalA = ofA.total; authSource = 'platform'; }
      next.officialApplied = ofA.applied;
      if (totalA > 0) next.authorityTotal = totalA;
      /* v0.27.90：计划总集数单独落账；已播数可能因特别篇/平台加更超过 TMDB 规划，
       * 两者都保留原值，界面按「计划 / 已播」分栏展示，不做互相覆盖。 */
      var plannedA = plannedTotalOf(endInfo, sub);
      if (plannedA > 0) next.plannedTotal = Math.max(plannedA, totalA);
      if (authSource) { next.authoritySource = authSource; next.authorityAt = nowIso; }
      if (deps.audit) deps.audit('SUB_AUTH', '终点集数 ' + sub.title + '：' + totalA
        + ' 集（已播 ' + tmdbAired + ' / 实测最新 ' + (siteLatest || 0) + '，盘上到第 ' + maxNow + ' 集，TMDB '
        + ((endInfo && endInfo.status) || '未查')
        + (airDue ? ('，播出日推算第 ' + airDue + ' 集可搜') : '')
        + (authSource ? ('，终点来源=' + authSource) : '')
        + (endInfo && endInfo.nextEpisode ? ('，下集 S' + endInfo.nextEpisode.season + 'E' + endInfo.nextEpisode.episode + ' @' + endInfo.nextEpisode.airDate
          + (authSource === 'air-date' ? '（播出日已到，本集计入终点去搜）' : '（未播，不计待补）')) : '')
        + '）', { id: sub.id });

      /* v0.23.3：有效集口径按 WorkBuddy 审查裁决——目标区间内按集号去重，
         每个集号必须有真实视频文件；reconcile 已在回读时过滤扩展名与 ≥50MB。
         「最大集号」只做进度指示，不参与完成态判定。 */
      var startE = Number(sub.startEpisode) || 0;
      var effStart = startE > 0 ? startE : 1;
      var inRange = 0, early = 0, haveMap = {};
      (next.collected || []).forEach(function (n) {
        n = Number(n);
        if (totalA > 0 && n <= totalA && n >= effStart) { inRange++; haveMap[n] = 1; }
        else if (effStart > 1 && n < effStart) early++;
      });
      var gaps = [];
      if (totalA > 0) { for (var gi = effStart; gi <= totalA; gi++) { if (!haveMap[gi]) gaps.push(gi); } }
      var complete = !!(totalA > 0 && gaps.length === 0 && (next.collected || []).length > 0);
      /* v0.27.50：nextEp = 下一件该做的事（有缺口是缺口集号，区间已齐是待播集号），供界面显示「第 N 集待播」。 */
      var nextEp = gaps.length ? gaps[0] : (totalA >= effStart ? 0 : effStart);
      next.progress = {
        effStart: effStart,
        total: totalA || 0,
        collected: (next.collected || []).length,
        inRange: inRange,
        early: early,
        gapCount: gaps.length,
        gapHead: gaps.slice(0, 12),
        gapTail: gaps.length > 12 ? gaps.slice(-3) : [],
        nextEp: nextEp,
        complete: complete
      };

      var actionsN = (r.actions || []).length;
      var foundN = (r.fresh || []).length;
      var standRound = Math.max(0, Number(sub.standingRounds) || 0);
      /* v0.23.3 WorkBuddy 裁决：连续 3 轮找到源才重置退避档位；单轮有源不清零，
       * 防止「偶发一轮有源→退避归零→下轮无源又从 30m 起」的抖动。 */
      var streak = (actionsN > 0 || foundN > 0) ? (Math.max(0, Number(sub.sourceStreak) || 0) + 1) : 0;
      next.sourceStreak = streak;
      /* v0.27.55（Libin 2026-11-22 口径）：已追平不再做 30m/2h/6h/12h 递增退避。
       * 统一改成 60 分钟一个「元数据轮」：只查 TMDB/豆瓣 + 回读盘上实收，
       * 有缺口才进资源搜索；零缺口不发召回（由 server 侧 metaTick 执行）。 */
      var backoffMs = (Number(deps.metaIntervalMin) > 0 ? Number(deps.metaIntervalMin) : 60) * 60000;
      var nextAt = new Date((Date.parse(nowIso) || Date.now()) + backoffMs).toISOString();
      function stand(reason, note) {
        next.status = 'standing';
        next.endedReason = reason || '监听中';
        next.endedNote = note || '';
        next.standingRounds = standRound + 1;
        next.nextCheck = nextAt;
        next.missingEpisodes = gaps.slice();
      }
      function goActive() {
        next.status = 'active';
        next.endedReason = '';
        next.endedNote = '';
        next.standingRounds = streak >= 3 ? 0 : standRound;
        next.nextCheck = '';
        next.missingEpisodes = gaps.slice();
      }

      if (actionsN) { next.lastNew = nowIso; if (streak >= 3) next.standingRounds = 0; }
      /* v0.27.71（Libin 口径）：新集第一次搜不到 → 20 分钟后重试一次；这一次再搜不到，
       * 回到该剧正常的 60 分钟节奏。重试只给一次，不会 20 分钟无限循环。 */
      if (actionsN > 0 || foundN > 0) {
        next.searchRetryAt = '';
        next.searchRetriedAt = '';
      } else if (gaps.length && !next.searchRetriedAt && !next.searchRetryAt) {
        next.searchRetryAt = new Date((Date.parse(nowIso) || Date.now()) + 20 * 60000).toISOString();
        next.searchRetriedAt = nowIso;
      }
      next.failures = 0;

      if (endInfo && endInfo.ended === true && sub.autoStopOnEnded !== false) {
        if (complete) {
          /* v0.23.3：只有目标区间内零缺口才允许 ended；有中间洞绝不标完结。 */
          next.status = 'ended';
          next.endedReason = endInfo.reason || 'TMDB 判定完结';
          next.lastNew = next.lastNew || nowIso;
          next.authorityTotal = totalA || 0;
          next.missingEpisodes = [];
          next.endedNote = '';
          next.nextCheck = '';
          next.standingRounds = 0;
        } else {
          next.status = 'active';
          next.endedReason = '';
          next.endedNote = totalA > 0
            ? ('TMDB 完结但目标区间还缺 ' + gaps.length + ' 集（到第 ' + maxNow + '/' + totalA + '），继续补：第 ' + gaps.slice(0, 8).join(',') + (gaps.length > 8 ? '…' : ''))
            : 'TMDB 完结但权威集数未知，继续补';
          next.missingEpisodes = gaps.slice();
          next.nextCheck = '';
          next.standingRounds = 0;
        }
      } else if (endInfo && endInfo.ended === false) {
        /* v0.23.3 第三态：TMDB 仍在连载。区间已齐 → standing（监听中），永不 ended；
           不再因为「齐了」反复 ended→active。 */
        if (complete) stand('TMDB 仍在连载，目标区间已齐，监听新集',
          '监听中：' + (totalA >= effStart
            ? (Number(effStart) === Number(totalA) ? ('第 ' + totalA + ' 集已齐') : ('第 ' + effStart + '-' + totalA + ' 集已齐'))
            : ('已播 ' + totalA + ' 集已收齐，第 ' + effStart + ' 集待播')) + '，下次巡检 ' + nextAt);
        else if (gaps.length && actionsN === 0 && foundN === 0) {
          /* v0.23.8（WorkBuddy 裁决 B）：有缺口就不能 standing——standing 只表示「区间齐了等新集」。
             无源但有缺口：状态留 active，用 nextCheck 做退避控制频率。 */
          goActive();
          next.endedNote = '无源：' + Math.round(backoffMs / 60000) + ' 分钟后重试';
          next.nextCheck = nextAt;
        } else goActive();
      } else if (endInfo && endInfo.ended === null && sub.tmdbId) {
        /* 未知 → 标黄人工确认，不自动停；已经人工确认过的不要被这条冲掉
         * v0.27.42：用户点过「放行」或已写过「手动确认」，就不再翻回待确认——否则放行只管一轮。 */
        var acked = (sub.manualAck === true) || (str(sub.endedReason).indexOf('手动确认') >= 0);
        if (acked) {
          goActive();
          next.endedReason = '手动确认：完结状态待定，继续追更';
        } else {
          next.status = 'manual';
          next.nextCheck = '';
          next.standingRounds = 0;
          if (!next.endedReason || next.endedReason.indexOf('手动确认') < 0) {
            next.endedReason = '完结状态未知：' + str(endInfo.reason).slice(0, 60);
          }
        }
      } else {
        /* 完结状态未绑定/未查：能补就补；本轮无源且还有缺口 → 监听中 + 退避，
           不记 failures（无源不是失败）。 */
        if (gaps.length && actionsN === 0 && foundN === 0) {
          /* v0.23.8 同上：缺口未齐不进 standing，active + nextCheck 退避。 */
          goActive();
          next.endedNote = '无源：' + Math.round(backoffMs / 60000) + ' 分钟后重试';
          next.nextCheck = nextAt;
        } else {
          goActive();
        }
      }
      /* v0.27.42：策略不再造成「停下等资源」——手动补充只是多开一个高权限入口，
       * 自动链路照跑；真正需要人拍板的只有 4K 闸（下面的 hiresHold）。 */
      if (reconciled) next.collectedFrom = '盘上实际文件回读';
      next._p1Reconciled = reconciled === true;
      /* v0.27.0（P0-1）：一次性豁免用掉即清，绝不留存到下一轮。 */
      if (allowNon4KOnce) next.allowNon4KOnce = false;

      /* v0.27.0（铁律1落地）/ v0.27.8（修混乱逻辑）：本轮存在被拦下的非 4K /
       * 清晰度不明候选时，低清候选本身照拦不误（SUB_HIRES_BLOCK 已审计、绝不下载），
       * 但只有当「合规 4K 工作一条都没有」时才暂停整个订阅等 Libin 拍板——
       * 旧逻辑哪怕同轮有 4K 动作、或已有中转任务在跑，也会把整条订阅转 manual，
       * 实测光阴之外的 4K 中转链路就这样被一个 1080p 壳候选连带停掉。 */
      var blockedN = (r.hiresBlocked || []).length;
      var inflightRelay = false;
      if (blockedN > 0 && typeof deps.relayInflightFor === 'function') {
        inflightRelay = !!deps.relayInflightFor(renderTarget(sub, Number(sub.startEpisode) || 1));
      }
      var compliantWork = (r.actions || []).length > 0
        || (r.hiresGranted || []).length > 0 || inflightRelay;
      /* v0.31.7（Libin 2026-12-15「未完结剧全程自动」）：清晰度不明 / 非 4K 的候选一律不进下载，
       * 但绝不因此把整条订阅转 manual —— 旧行为会让整部剧停摆、必须人工点一次才继续，
       * 与「不需要我操心」直接冲突。现在：候选进「待确认」清单（可单条放行、用一次即清），
       * 订阅保持 active，按退避继续追别的集。 */
      if (blockedN > 0) {
        var pendTxt = (r.hiresBlocked || []).slice(0, 3).map(function (b) {
          return (b.title || '?').slice(0, 24) + (b.resolution ? '[' + b.resolution + ']' : '[清晰度不明]');
        }).join('；') + (blockedN > 3 ? ' 等' : '');
        goActive();
        next.endedNote = (compliantWork ? '本轮拦下 ' : '无合规 4K、本轮拦下 ')
          + blockedN + ' 条待确认候选（未下载，可在待确认里单条放行）：' + pendTxt;
        /* 没有合规 4K 工作时，用一次退避（默认 60 分钟）再搜，不空转、也不停下来等人 */
        if (!compliantWork) next.nextCheck = nextAt;
        next.missingEpisodes = gaps.slice();
      }

      return {
        id: sub.id, title: sub.title, skipped: false,
        actions: r.actions || [],
        cuts: r.cuts || [],
        hiresBlocked: r.hiresBlocked || [],
        hiresGranted: r.hiresGranted || [],
        waitForAir: r.waitForAir || [],
        /* v0.27.58：这一层原来漏传，导致 QQ 115 直存放行只在选源层发生、上层审计看不到 */
        qqDirectPassed: r.qqDirectPassed || [],
        found: (r.fresh || []).length,
        ended: endInfo ? endInfo.ended : null,
        endSource: endInfo && endInfo.source,
        endReason: endInfo && endInfo.reason,
        sub: next
      };
    });
  }).catch(function (err) {
    var next = clone(sub);
    next.failures = (Number(next.failures) || 0) + 1;
    next.lastCheck = nowIso;
    return {
      id: sub.id, title: sub.title, skipped: false,
      actions: [], found: 0, error: str(err && err.message || err).slice(0, 160),
      sub: next
    };
  });
  });
}

function pad2(n) { return String(n).padStart(2, '0'); }

/* v0.27.49：落盘目录的唯一出口（治「有时建片名文件夹、有时不建、有时嵌两层」）。
 *
 * 事故现场（2026-11-21 实测）：
 *   · 前端 app.html dirWithTitle 用「末段 === 片名」严格相等，选中 仙逆 (2023) {tmdb-223911}
 *     会被再追加一层 → …/仙逆 (2023) {tmdb-223911}/仙逆；
 *   · 本函数旧实现用 indexOf 包含匹配（方向还反着写），末段 后会友期 对片名 后会友期 沉浸版
 *     判不中 → 又追加一次 → 后会友期 沉浸版/Season 01/后会友期/后会友期 沉浸版（盘上根本不存在，对账恒 0）；
 *   · 首次「获取并追更」落盘直接拿用户选的父目录，压根不拼片名层，下一轮巡检却拼 → 同一部剧分两处。
 *
 * 现在的口径（唯一）：parentDir 语义固定为「父目录」，片名层由本函数补；每部剧一个文件夹，
 * 不启用 Season 子层；片名层已在末段就不再追加；末段是片名的前缀（选错层）就退回上一级。
 */
function cleanDirInput(dir) {
  return String(dir || '')
    .replace(/^(115|quark|夸克|magnet)\s*:\s*/i, '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\/{2,}/g, '/')
    .trim();
}

/* 末段去装饰：年份 / (年份) / {tmdb-223911} / Season NN / S01 */
function plainDirName(seg) {
  var s = String(seg || '').trim();
  s = s.replace(/\s*\{[^{}]*\}\s*$/g, '');
  s = s.replace(/\s*[\(（]\s*(19|20)\d{2}\s*[\)）]\s*$/g, '');
  s = s.replace(/\s*[\.\-]\s*(19|20)\d{2}\s*$/g, '');
  s = s.replace(/\s*\b(19|20)\d{2}\b\s*$/g, '');
  s = s.replace(/\s*[Ss]\d{1,2}\s*$/g, '');
  return s.replace(/\s+/g, ' ').trim();
}

function isSeasonSeg(seg) {
  return /^season\s*\d{1,2}$/i.test(String(seg || '').trim());
}

function safeTitleSeg(title) {
  var t = String(title || '').replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim();
  return t.slice(0, 60);
}

function renderTarget(sub, episode) {
  sub = sub || {};
  /* v0.27.54：显式钉住的最终目录优先——同一部剧共用已有文件夹（后会友期 沉浸版 ↔ 后会友期）
     就不再按片名追加一层，落盘/对账都直接看这一层。 */
  var pin = cleanDirInput(sub.pinDir);
  if (pin) return pin;
  var pd = cleanDirInput(sub.principalDir);
  var t = safeTitleSeg(sub.title);
  if (pd) {
    var parts = pd.split('/').filter(function (x) { return x; });
    if (!t) return parts.join('/') || '/';
    /* 从尾部剥掉「季层」与「片名碎片层」：旧 bug 留下的 …/后会友期 沉浸版/Season 01/后会友期 */
    while (parts.length > 1) {
      var last0 = parts[parts.length - 1];
      if (isSeasonSeg(last0)) { parts.pop(); continue; }
      if (last0 !== t && t.indexOf(last0) === 0) { parts.pop(); continue; }
      break;
    }
    var last = parts[parts.length - 1] || '';
    if (last === t || plainDirName(last) === t) return parts.join('/');
    if (parts.length === 1 && t.indexOf(last) === 0) return t;  /* 父目录本身是片名前缀 → 直接建片名层 */
    return parts.join('/') + '/' + t;
  }
  if (sub.targetTemplate) {
    return cleanDirInput(String(sub.targetTemplate)
      .replace(/\{title\}/g, t)
      .replace(/\{year\}/g, sub.year || '')
      .replace(/\{season\}/g, pad2(sub.season))
      .replace(/\{episode\}/g, pad2(episode || 0)));
  }
  /* 兜底：每部剧一个文件夹（不再拼 Season 层，与 principalDir 分支同口径）。
   * 年份两侧不用括号——夸克 create_folder 拒绝括号（实测 code=14012 bad file name）。 */
  if (!t) return '';
  return sub.year ? (t + ' ' + sub.year) : t;
}

/** 批量巡检：串行，避免把盘搜/代理打爆 */
function inspectAll(subs, deps) {
  /* v0.27.4：manual 不再被静默丢弃——完结状态未知的 manual 要继续跟踪，
   * 非4K拦截的 manual 由 inspectOne 返回显式 skipped，details 不再出现空数组。 */
  var list = (subs || []).filter(function (s) { return s && (s.status === 'active'
    || s.status === 'standing' || s.status === 'ended' || s.status === 'manual'); });
  var results = [];
  var i = 0;
  function step() {
    if (i >= list.length) return Promise.resolve(results);
    var s = list[i++];
    return inspectOne(s, deps).then(function (r) { results.push(r); return step(); });
  }
  return step();
}

/** 从分享文件列表里 diff 出新增（按文件名+大小判重） */
function diffShareFiles(oldFiles, newFiles) {
  var key = function (f) { return str(f && (f.name || f.file_name || f.path)) + ':' + Number(f && (f.size || f.sha1) || 0); };
  var seen = {};
  (oldFiles || []).forEach(function (f) { seen[key(f)] = 1; });
  return (newFiles || []).filter(function (f) { return !seen[key(f)]; });
}

/** 状态文案，给前端显示 */
function statusLabel(s) {
  /* v0.27.52：active 与 standing 对内是两个阶段（补缺口 / 等价新集），对用户都是「还在追更」，
     界面统一叫「追更中」，区别写在状态说明里（Libin 2026-11-22 口径）。 */
  return { active: '追更中', standing: '追更中', paused: '已暂停', ended: '已完结', manual: '待确认' }[s] || s;
}

/* v0.27.54：同一部剧的两个订阅变体（后会友期 / 后会友期 沉浸版）共用同一落盘目录时，
   盘上文件属于彼此，就不能把对方多出来的集算进自己的「已收」。 */
function sharesTarget(sub, all) {
  var t = renderTarget(sub, 1);
  if (!t) return false;
  return (all || []).some(function (o) {
    if (!o || o.id === (sub && sub.id)) return false;
    if (o.status === 'paused') return false;
    return renderTarget(o, 1) === t;
  });
}

/* v0.23：纯函数——按「起点→权威」算真实进度，供接口层即时调用。
   不改补集触发口径：早于起点的集只计数、不列为待补。 */
function computeProgress(s) {
  s = s || {};
  /* v0.28.8（B 批）：综艺按期算进度——期数才是它的「集数」。
     已落期数来自巡检按期对账（盘上文件 mtime ≥ 该期首播日），不参与剧集集号体系。 */
  var psV = s.platformSchedule || {};
  if (psV.varietyMode && Number(psV.periodLatest) > 0) {
    var PV = Number(psV.periodLatest) || 0;
    var landedV = Math.min(Number(s.varietyLanded) || 0, PV);
    var gapsV = [];
    for (var iv = landedV + 1; iv <= PV; iv++) gapsV.push(iv);
    return {
      effStart: 1, total: PV, collected: landedV,
      plannedTotal: Number(s.plannedTotal) || 0,
      inRange: landedV, early: 0, gapCount: gapsV.length,
      gapHead: gapsV.slice(0, 12), gapTail: gapsV.length > 12 ? gapsV.slice(-3) : [],
      nextEp: gapsV.length ? gapsV[0] : 0,
      complete: false,
      variety: true, unit: String(psV.unit || '期'), landed: landedV
    };
  }
  var totalA = Number(s.authorityTotal) || 0;
  var startE = Number(s.startEpisode) || 0;
  var effStart = startE > 0 ? startE : 1;
  var have = {}, inRange = 0, early = 0;
  (s.collected || []).forEach(function (n) {
    n = Number(n);
    if (totalA > 0 && n >= effStart && n <= totalA) { inRange++; have[n] = 1; }
    else if (effStart > 1 && n < effStart) { early++; }
  });
  var gaps = [];
  if (totalA > 0) { for (var i = effStart; i <= totalA; i++) { if (!have[i]) { gaps.push(i); } } }
  /* v0.27.50：接口即时算进度时也带上「下一步该等哪一集」，界面才能把未播集显示成「待播」而不是「待补」。 */
  var nextEp = gaps.length ? gaps[0] : (totalA >= effStart ? 0 : effStart);
  return {
    effStart: effStart, total: totalA, collected: (s.collected || []).length,
    plannedTotal: Number(s.plannedTotal) || 0,
    inRange: inRange, early: early, gapCount: gaps.length,
    gapHead: gaps.slice(0, 12), gapTail: gaps.length > 12 ? gaps.slice(-3) : [],
    nextEp: nextEp,
    complete: !!(totalA > 0 && gaps.length === 0 && (s.collected || []).length > 0)
  };
}

/* v0.26.1（裁决27 阻塞项）：只读对账专用扫描——**只认目标层散集，绝不钻整包壳**。
 * 巡检 reconcileCollected 的「本层无集号就钻子目录」逻辑是历史兼容（防重复下载），保持不动；
 * 但清账端点必须走这条口径，否则壳内整包（46 个 S01E01..E46）会被回填成已收，
 * 「账 46 / 盘 0 散集」的清账会静默失效（裁决27 实测确认 episodeFromName 能解析壳内文件名）。
 * parseEp 由调用方注入（server 传 episodeFromName），避免两份解析规则漂移。
 * 返回 {eps, dirs, fileCount, videoCount, ambiguous}：eps 只含本层视频的集号。
 */
var SCAN_VIDEO_RE = /\.(mp4|mkv|avi|mov|m2ts|mts|ts|flv|wmv|rmvb|webm|m4v|mpg|mpeg|f4v)$/i;
var SCAN_MIN_BYTES = 50 * 1024 * 1024;

function normTitleKey(t) {
  return String(t || '').replace(/[^0-9A-Za-z\u4e00-\u9fa5]/g, '').toLowerCase();
}

function scanLevel(content, opts) {
  opts = opts || {};
  var parseEp = typeof opts.parseEp === 'function' ? opts.parseEp : function () { return 0; };
  var season = opts.season;
  var excludeTitles = opts.excludeTitles || [];
  var eps = [], dirs = [], ambiguous = [], fileCount = 0, videoCount = 0, epCounts = {};
  (Array.isArray(content) ? content : []).forEach(function (c) {
    if (!c || !c.name) return;
    if (c.is_dir) { dirs.push(c.name); return; }
    fileCount++;
    if (!SCAN_VIDEO_RE.test(String(c.name))) return;
    var sz = Number(c.size || c.sizeBytes || c.size_bytes || 0) || 0;
    if (sz < SCAN_MIN_BYTES) return;   /* 广告小文件不计数，与 ledger 同阈值 */
    videoCount++;
    if (excludeTitles.length) {
      var nk = normTitleKey(c.name);
      var hitOther = excludeTitles.some(function (t) { return t && nk.indexOf(t) >= 0; });
      if (hitOther) return;            /* 共享目录里他剧的文件不算本剧 */
    }
    if (opts.title && latinTitleMismatch(c.name, [opts.title].concat(opts.aliases || []))) {
      ambiguous.push(c.name); return;
    }
    var e = Number(parseEp(c.name, season)) || 0;
    if (e > 0) { epCounts[e] = (epCounts[e] || 0) + 1; if (eps.indexOf(e) < 0) eps.push(e); }
    else ambiguous.push(c.name);
  });
  eps.sort(function (a, b) { return a - b; });
  var duplicateEps = Object.keys(epCounts).filter(function (k) { return epCounts[k] > 1; })
    .map(Number).sort(function (a, b) { return a - b; });
  return { eps: eps, dirs: dirs, fileCount: fileCount, videoCount: videoCount, ambiguous: ambiguous,
    duplicateEps: duplicateEps, epCounts: epCounts };
}

/* 只读一层目录（不递归）。listDirFn 注入，便于单测 mock。
 * ok=false 时带 code/message，由调用方判断「目录不存在=空账」还是「真失败」。 */
function readTopLevel(listDirFn, absPath, opts) {
  return Promise.resolve().then(function () {
    return listDirFn(absPath);
  }).then(function (d) {
    if (!d || Number(d.code) !== 200) {
      return { ok: false, code: Number(d && d.code), message: str(d && d.message) };
    }
    var content = (d.data && d.data.content) || [];
    var lv = scanLevel(content, opts);
    lv.ok = true;
    lv.path = absPath;
    return lv;
  }).catch(function (e) {
    return { ok: false, code: 0, message: str(e && e.message || e) };
  });
}

/* 壳内摘要：只统计、绝不进账。用于让「账 0 集」与「盘上 94 个整包视频」同时在报告里自证。 */
function summarizeShells(listDirFn, baseAbs, dirs, opts) {
  opts = opts || {};
  var parseEp = typeof opts.parseEp === 'function' ? opts.parseEp : function () { return 0; };
  var list = (dirs || []).slice(0, 6);
  return Promise.all(list.map(function (d) {
    var p = String(baseAbs || '').replace(/\/+$/, '') + '/' + d;
    return Promise.resolve().then(function () { return listDirFn(p); }).then(function (r) {
      if (!r || Number(r.code) !== 200) return { name: d, ok: false };
      var lv = scanLevel((r.data && r.data.content) || [], opts);
      return {
        name: d, ok: true, entries: lv.fileCount + lv.dirs.length,
        videos: lv.videoCount, episodes: lv.eps.length, eps: lv.eps,
        duplicateEps: lv.duplicateEps || [],
        epRange: lv.eps.length ? [lv.eps[0], lv.eps[lv.eps.length - 1]] : []
      };
    }).catch(function () { return { name: d, ok: false }; });
  })).then(function (arr) {
    return arr.filter(function (x) { return x && x.ok; });
  });
}

/**
 * 只读对账的纯计算（v0.26.0，裁决26 b）。
 * 输入「账面 collected」与「盘上回读 eps」，算出 after/added/removed、缺口与状态流转。
 * 不写盘、不发请求——所有 I/O 留给 server.js。供 /reconcile 端点与单测共用。
 */
function applyReconcile(sub, eps) {
  sub = sub || {};
  var before = (sub.collected || []).slice().sort(function (a, b) { return a - b; });
  var after = (Array.isArray(eps) ? eps : []).slice().sort(function (a, b) { return a - b; });
  var added = after.filter(function (n) { return before.indexOf(n) < 0; });
  var removed = before.filter(function (n) { return after.indexOf(n) < 0; });
  var progress = computeProgress({
    collected: after, authorityTotal: sub.authorityTotal, startEpisode: sub.startEpisode
  });
  var status = str(sub.status) || 'active';
  var statusChange = '';
  /* v0.31.7（Libin 2026-12-15）：manual 不再有「非4K拦截暂停」这一档。
   * 有缺口就一律回 active 继续追——清晰度不明的候选只待在待确认清单里，不挂整条订阅。
   * 旧版留下的 manual + 「非4K拦截」旧账也在这里自动复活，不需要人工点。 */
  /* 完结剧也以本次真实文件为准，有缺口就恢复补集，盘上全空同样适用。 */
  if ((status === 'manual' || status === 'ended') && progress.gapCount > 0) {
    var previousStatus = status;
    status = 'active';
    statusChange = previousStatus + '→active';
  }
  return {
    before: before, after: after, added: added, removed: removed,
    progress: progress, status: status, statusChange: statusChange
  };
}

/**
 * v0.27.0（P0-1 · 铁律1「非 4K 禁下载」）：落盘前清晰度判定。纯函数，规则只这一份。
 * 只有明确 4K（2160p / 4K / UHD）放行；低清与「无法确认」都拦。
 * 「无法确认」也算拦，因为铁律要求「遇低清必须停下问 Libin」，宁停不猜。
 * @param {object} candidate 候选（可带 resolution / title）
 * @param {function} resolutionOf 标题→清晰度，由 server 注入 Pansou.resolutionOf（不复制第二份规则）
 * @returns {{ok:boolean, resolution:string, reason:string}}
 */
function hiresVerdict(candidate, resolutionOf) {
  var c = candidate || {};
  var res = str(c.resolution);
  var titleTxt = str(c.title || c.name || '');
  if (!res && typeof resolutionOf === 'function') {
    try { res = str(resolutionOf(titleTxt)); } catch (e) { res = ''; }
  }
  /* 没注入解析器时，用极简正则兜底（与 save 层兜底闸同口径），避免「不注入就一律拦」的误伤 */
  if (!res && /2160|4k|uhd/i.test(titleTxt)) res = '2160p';
  if (/2160|4k|uhd/i.test(res)) return { ok: true, resolution: res, reason: '' };
  if (!res) return { ok: false, resolution: '', reason: '标题未标清晰度，无法确认是 4K' };
  return { ok: false, resolution: res, reason: '清晰度为 ' + res + '，非 4K（铁律1 禁下载）' };
}

/* ================= Muse 2026-12-25 自动化整改：纯函数层 =================
 * 订阅规范化 / 元数据折叠 / 三方对账裁决 / 去重保留判据。
 * 全部零网络零磁盘，server.js 只做 I/O 编排，规则在此单测钉死。 */

var CN_SEASON_NUM = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
function parseSeasonTitle(title) {
  var t = str(title).replace(/[‎‏]/g, '').trim();
  var season = 0, m = /第\s*([0-9]+|[一二三四五六七八九十]+)\s*季/.exec(t);
  if (m) {
    if (/^[0-9]+$/.test(m[1])) season = Number(m[1]);
    else if (m[1] === '十') season = 10;
    else if (m[1].length === 2 && m[1][0] === '十') season = 10 + (CN_SEASON_NUM[m[1][1]] || 0);
    else if (m[1].length === 2 && m[1][1] === '十') season = (CN_SEASON_NUM[m[1][0]] || 0) * 10;
    else if (m[1].length === 3 && m[1][1] === '十') season = (CN_SEASON_NUM[m[1][0]] || 0) * 10 + (CN_SEASON_NUM[m[1][2]] || 0);
    else season = CN_SEASON_NUM[m[1]] || 0;
  } else {
    m = /\bseason\s*([0-9]+)\b/i.exec(t) || /\bS(\d{1,2})\b(?!\s*E\d)/i.exec(t);
    if (m) season = Number(m[1]) || 0;
  }
  var base = t
    .replace(/第\s*([0-9]+|[一二三四五六七八九十]+)\s*季/g, ' ')
    .replace(/\bseason\s*[0-9]+\b/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  /* 基础名中文部分：去掉尾部英文原名（梦魇绝镇 From -> 梦魇绝镇） */
  var baseCn = /[\u4e00-\u9fa5]/.test(base)
    ? (base.replace(/\s+[A-Za-z][A-Za-z0-9 '&:.-]*$/, '').trim() || base) : base;
  return { season: season, baseTitle: base, baseCn: baseCn, title: t };
}
function cleanSeasonMap(v) {
  if (!Array.isArray(v)) return [];
  var out = [];
  for (var i = 0; i < v.length; i++) {
    var n = Math.floor(Number(v[i]) || 0);
    if (!(n > 0) || n > 500) break; /* 季号连续截断：中间断档后面的偏移不可信 */
    out.push(n);
  }
  return out;
}
/* 从 TMDB detail.seasons[{n,episodes,airDate}] 或 seriesStatus.seasons[{season,episodes}]
 * 派生 seasonMap：n>0、episodes>0、已开播（airDate<=今天 / airedBySeason>0）、季号从1连续。
 * 未播季排除；当前季已开播但未播完也纳入（集数是规划值，偏移换算需要它）。 */
function deriveSeasonMap(seasons, opts) {
  opts = opts || {};
  var today = str(opts.today) || new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  var airedBy = opts.airedBySeason || null;
  var byN = {};
  (Array.isArray(seasons) ? seasons : []).forEach(function (s) {
    if (!s) return;
    var n = Number(s.n != null ? s.n : s.season) || 0;
    var eps = Number(s.episodes) || 0;
    if (n > 0 && eps > 0) byN[n] = { episodes: eps, airDate: str(s.airDate || s.air_date) };
  });
  var out = [];
  for (var n = 1; byN[n]; n++) {
    var row = byN[n];
    if (row.airDate && row.airDate > today) break;
    if (!row.airDate && airedBy && !(Number(airedBy[n]) > 0)) break;
    out.push(row.episodes);
  }
  return out;
}
function seasonOffset(seasonMap, season) {
  var sm = cleanSeasonMap(seasonMap), s = Number(season) || 0, off = 0;
  if (s <= 1) return 0;
  if (sm.length < s - 1) return -1;
  for (var i = 0; i < s - 1; i++) off += sm[i];
  return off;
}
function titleKeyOf(t) { return normTitleKey(parseSeasonTitle(t).baseCn); }

/* 元数据折叠：TMDB 整剧 + 豆瓣分季 -> 一条整剧（doubanSeasons 挂载）；
 * 无 TMDB 时同基础名豆瓣各季聚合为整剧。保留原字段，只增 season/baseTitle/isWhole/doubanSeasons。 */
function foldMetadataItems(tmdbItems, doubanItems) {
  var tmdb = (Array.isArray(tmdbItems) ? tmdbItems : []).map(function (it) {
    var o = Object.assign({}, it);
    var parsed = parseSeasonTitle(o.title);
    o.baseTitle = parsed.baseCn;
    if (o.mediaType === 'series') { o.season = 0; o.isWhole = true; o.doubanSeasons = []; }
    else { o.season = parsed.season; }
    return o;
  });
  function tmdbMatch(d) {
    var keys = [normTitleKey(d.baseCn), normTitleKey(d.baseTitle)];
    var cands = tmdb.filter(function (t) {
      if (t.mediaType !== 'series' || d.mediaType !== 'series') return false;
      var tk = [normTitleKey(t.title), normTitleKey(t.originalTitle), normTitleKey(parseSeasonTitle(t.title).baseCn)];
      return keys.some(function (k) { return k && tk.indexOf(k) >= 0; });
    });
    if (!cands.length) return null;
    var dy = Number(d.year) || 0;
    cands.sort(function (a, b) {
      var ay = Number(a.year) || 0, by = Number(b.year) || 0;
      /* 第一季按年份贴合；后续季选首播年<=该季年份且最接近的整剧 */
      var da = dy && ay ? Math.abs(dy - ay) + (ay > dy ? 100 : 0) : 50;
      var db = dy && by ? Math.abs(dy - by) + (by > dy ? 100 : 0) : 50;
      return da - db;
    });
    var hit = cands[0];
    if ((d.season || 0) <= 1 && dy && Number(hit.year) && Math.abs(dy - Number(hit.year)) > 1) return null;
    return hit;
  }
  var groups = {}, groupOrder = [], singles = [];
  (Array.isArray(doubanItems) ? doubanItems : []).forEach(function (raw) {
    var d = Object.assign({}, raw);
    var parsed = parseSeasonTitle(d.title);
    d.season = parsed.season; d.baseTitle = parsed.baseCn; d.baseCn = parsed.baseCn;
    var hit = tmdbMatch(d);
    if (hit) {
      var sn = d.season || 1;
      if (!hit.doubanSeasons.some(function (x) { return x.season === sn; })) {
        hit.doubanSeasons.push({ season: sn, doubanId: str(d.doubanId), title: d.title,
          year: str(d.year), totalEpisodes: Number(d.totalEpisodes) || 0 });
        hit.doubanSeasons.sort(function (a, b) { return a.season - b.season; });
      }
      if (sn === 1) hit.doubanId = str(d.doubanId); /* 第一季 doubanId 为整剧代表，后到也覆盖 */
      if (!hit.doubanId) hit.doubanId = str(d.doubanId);
      return;
    }
    if (d.mediaType === 'series' && (d.season > 0)) {
      var gk = normTitleKey(d.baseCn);
      if (!groups[gk]) { groups[gk] = []; groupOrder.push(gk); }
      groups[gk].push(d);
      return;
    }
    /* 无季号豆瓣条目与已有 TMDB 同名同年（电影等）去重补 id */
    var dup = tmdb.filter(function (t) {
      return normTitleKey(t.title) === normTitleKey(d.title)
        && (!d.year || !t.year || str(d.year) === str(t.year));
    })[0];
    if (dup) { if (!dup.doubanId) dup.doubanId = str(d.doubanId); return; }
    singles.push(d);
  });
  var aggregated = groupOrder.map(function (gk) {
    var rows = groups[gk].slice().sort(function (a, b) { return (a.season || 1) - (b.season || 1); });
    var first = rows[0];
    var whole = Object.assign({}, first, {
      title: first.baseCn, season: 0, isWhole: true, baseTitle: first.baseCn,
      doubanId: str(first.doubanId), year: str(first.year),
      totalEpisodes: rows.reduce(function (a, r) { return a + (Number(r.totalEpisodes) || 0); }, 0),
      doubanSeasons: rows.map(function (r) {
        return { season: r.season || 1, doubanId: str(r.doubanId), title: r.title,
          year: str(r.year), totalEpisodes: Number(r.totalEpisodes) || 0 };
      })
    });
    return whole;
  });
  /* 单季豆瓣聚合也保留整剧形态（season:0），创建规范化会按 TMDB/季数决定 */
  return tmdb.concat(aggregated).concat(singles);
}

/* 去重保留判据：2160p/真实宽高 > 本剧标题 > 体积。返回可比较分数。 */
function dedupeKeepScore(f, title) {
  f = f || {};
  var name = str(f.name);
  var w = Number(f.width) || 0, h = Number(f.height) || 0;
  var dim = /(\d{3,4})\s*[x×]\s*(\d{3,4})/i.exec(name);
  if (!w && dim) { w = Number(dim[1]); h = Number(dim[2]); }
  var score = 0;
  if (w >= 3000 || h >= 1600) score += 400;
  else if (/(?:^|[^0-9])(?:2160p|4k|uhd)(?:[^0-9]|$)/i.test(name)) score += 300;
  else if (w >= 1900 || h >= 1000 || /(?:^|[^0-9])1080[pi](?:[^0-9]|$)/i.test(name)) score += 100;
  else if (/(?:^|[^0-9])(?:720p|576p|480p)(?:[^0-9]|$)/i.test(name)) score -= 100;
  if (w && h) score += Math.min(50, Math.round(w * h / 500000));
  var tk = str(title).replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
  if (tk && name.indexOf(tk) >= 0) score += 40;
  else if (tk && /[\u4e00-\u9fa5]/.test(tk)) {
    for (var i = 0; i + 1 < tk.length; i++) if (name.indexOf(tk.slice(i, i + 2)) >= 0) { score += 20; break; }
  }
  return score;
}
function pickDedupeKeep(files, title) {
  var arr = (Array.isArray(files) ? files : []).filter(function (f) { return f && f.name; });
  if (!arr.length) return null;
  return arr.slice().sort(function (a, b) {
    var d = dedupeKeepScore(b, title) - dedupeKeepScore(a, title);
    if (d) return d;
    return (Number(b.size) || 0) - (Number(a.size) || 0);
  })[0];
}

/* 英文别剧文件误入目录识别：SxxExx 前的英文词组若不属于本剧原名/别名，判别剧。
 * 例：黑镜(Black Mirror)目录里的 Black.Sails.S01E04 -> sails 不在别名集 -> 别剧。
 * 无英文前缀/只有集号的文件不判（宁可放过）。 */
function latinTitleMismatch(name, titles) {
  var n = str(name);
  var m = /^(.+?)[.\s_-]+S\d{1,2}\s*E\d{1,4}/i.exec(n);
  if (!m) return false;
  var prefix = m[1].replace(/[\u4e00-\u9fa5]+/g, ' ');
  var words = prefix.toLowerCase().split(/[^a-z0-9]+/).filter(function (w) {
    return w && !/^\d+$/.test(w) && w !== 'tmdb';
  });
  if (words.length < 2) return false;
  var aliasWords = {};
  (Array.isArray(titles) ? titles : [titles]).forEach(function (t) {
    str(t).toLowerCase().split(/[^a-z0-9]+/).forEach(function (w) { if (w && !/^\d+$/.test(w)) aliasWords[w] = 1; });
  });
  /* v0.31.40：订阅没有英文原名/别名时，带完整英文剧名的文件也不能放行。
     实测《凡人修仙传》A.Record.of.a.Mortals...S01E55-57 混入《光阴之外》目录，
     因 aliasWords 为空旧逻辑直接 return false，账本误计 55-57 集。
     无英文别名 + 文件名带 >=2 个英文剧名词 = 别剧文件，只不计数、不删文件。 */
  if (!Object.keys(aliasWords).length) return true;
  var foreign = words.filter(function (w) { return !aliasWords[w]; });
  return foreign.length > 0 && foreign.length >= Math.ceil(words.length / 2);
}

/* 三方对账裁决（纯函数）：权威(TMDB已播) × 账面(collected) × 盘面(顶层散集+壳+重复)。
 * 只出结论与建议动作，不做 I/O。humanNeeded 只在自动手段用尽/持续异常时为 true。 */
function threeWayVerdict(input) {
  input = input || {};
  var nowMs = Number(input.now) || Date.now();
  var auth = Number(input.authorityTotal) || 0;
  var startE = Number(input.startEpisode) || 1;
  var collected = uniq((input.collected || []).map(Number).filter(function (n) { return n > 0; })).sort(function (a, b) { return a - b; });
  var disk = uniq((input.diskEps || []).map(Number).filter(function (n) { return n > 0; })).sort(function (a, b) { return a - b; });
  var shellEps = uniq((input.shellEps || []).map(Number).filter(function (n) { return n > 0; }));
  var dupEps = uniq((input.duplicateEps || []).map(Number).filter(function (n) { return n > 0; }));
  var ambiguous = Array.isArray(input.ambiguous) ? input.ambiguous : [];
  var diskSet = {}; disk.forEach(function (n) { diskSet[n] = 1; });
  var shellOnly = shellEps.filter(function (n) { return !diskSet[n]; }).sort(function (a, b) { return a - b; });
  var gaps = [];
  if (auth > 0) for (var g = startE; g <= auth; g++) if (!diskSet[g]) gaps.push(g);
  var gapsNotInShell = gaps.filter(function (n) { return shellOnly.indexOf(n) < 0; });
  var sm = cleanSeasonMap(input.seasonMap);
  var expected = cleanSeasonMap(input.expectedSeasonMap);
  var smMismatch = !!(expected.length && sm.length
    && JSON.stringify(sm.slice(0, expected.length)) !== JSON.stringify(expected.slice(0, sm.length))
    && JSON.stringify(sm) !== JSON.stringify(expected));
  var actions = [], reasons = [];
  if (input.readOk === false) {
    actions.push('retry_read');
    if ((Number(input.readFailStreak) || 0) >= 3) reasons.push('read_failed_3');
    return { status: 'read_failed', consistent: false, gaps: gaps, shellOnly: shellOnly,
      duplicateEps: dupEps, ambiguousCount: ambiguous.length, actions: actions,
      humanNeeded: reasons.length > 0, reasons: reasons,
      authorityTotal: auth, collectedCount: collected.length, diskCount: disk.length };
  }
  if (!auth) {
    actions.push('derive_authority');
    var unknownSince = Number(input.authorityUnknownSince) || 0;
    if (unknownSince && nowMs - unknownSince > 24 * 3600 * 1000) reasons.push('authority_unknown_24h');
    return { status: 'authority_unknown', consistent: false, gaps: gaps, shellOnly: shellOnly,
      duplicateEps: dupEps, ambiguousCount: ambiguous.length, actions: actions,
      humanNeeded: reasons.length > 0, reasons: reasons,
      authorityTotal: auth, collectedCount: collected.length, diskCount: disk.length };
  }
  if (!sm.length && expected.length > 1) actions.push('backfill_seasonmap'); /* 单季无需偏移表 */
  if (smMismatch) { actions.push('report_seasonmap_mismatch'); reasons.push('seasonmap_mismatch'); }
  if (shellOnly.length) actions.push('auto_split');
  if (dupEps.length) actions.push('auto_dedupe');
  if (gapsNotInShell.length) actions.push('search_gaps');
  if (ambiguous.length && (Number(input.ambiguousStreak) || 0) >= 3) reasons.push('ambiguous_persistent');
  if (input.splitFailed) reasons.push('split_failed');
  var gapSince = Number(input.gapSinceMs) || 0;
  if (gapsNotInShell.length && gapSince && nowMs - gapSince > 72 * 3600 * 1000 && input.noSource) {
    reasons.push('gap_no_source_72h');
  }
  /* Muse 2026-12-25：连续多轮有缺口且盘面零进展（落盘死循环）必须进待办+推送，
   * 不能像梦魇绝镇自测那样 4 轮 0 落盘还无声无息。 */
  if (gapsNotInShell.length && (Number(input.noProgressRounds) || 0) >= 3) {
    reasons.push('landing_no_progress_' + Number(input.noProgressRounds));
  }
  var status = 'consistent';
  if (smMismatch) status = 'seasonmap_mismatch';
  else if (shellOnly.length && !gapsNotInShell.length) status = 'shell_only';
  else if (gaps.length) status = 'gaps';
  else if (dupEps.length) status = 'duplicates';
  else if (ambiguous.length) status = 'ambiguous';
  var ledgerMatchesDisk = JSON.stringify(collected.filter(function (n) { return n >= startE && n <= auth; }))
    === JSON.stringify(disk.filter(function (n) { return n >= startE && n <= auth; }));
  return {
    status: status,
    consistent: status === 'consistent' && ledgerMatchesDisk,
    ledgerMatchesDisk: ledgerMatchesDisk,
    gaps: gaps, gapsNotInShell: gapsNotInShell, shellOnly: shellOnly,
    duplicateEps: dupEps, ambiguousCount: ambiguous.length,
    actions: actions, humanNeeded: reasons.length > 0, reasons: reasons,
    authorityTotal: auth, collectedCount: collected.length, diskCount: disk.length,
    seasonMap: sm, expectedSeasonMap: expected
  };
}


module.exports = {
  VERSION: VERSION,
  resolveAuthority: resolveAuthority,
  plannedTotalOf: plannedTotalOf,
  effectiveAuthority: effectiveAuthority,
  officialAuthorityFloor: officialAuthorityFloor,
  absEpOf: absEpOf,
  normalizePlatformSchedule: normalizePlatformSchedule,
  sourceTimeMs: sourceTimeMs,
  beijingDateOf: beijingDateOf,
  candidateDateEvidence: candidateDateEvidence,
  candidateShareEvidence: candidateShareEvidence,
  candidateMeetsAirDate: candidateMeetsAirDate,
  mergeAirDateFloors: mergeAirDateFloors,
  pendingAirFloors: pendingAirFloors,
  todayAirTargets: todayAirTargets,
  airWaitKey: airWaitKey,
  airAtFor: airAtFor,
  nextCheckAt: nextCheckAt,
  planExpansionQueries: planExpansionQueries,
  historicalShareCandidates: historicalShareCandidates,
  shouldExpandAfterReconcile: shouldExpandAfterReconcile,
  airTimeFor: airTimeFor,
  airTimeInfo: airTimeInfo,
  ruleAirTime: ruleAirTime,
  ruleClauses: ruleClauses,
  earlyAirRule: earlyAirRule,
  effectiveNextAir: effectiveNextAir,
  probeScopedToTitle: probeScopedToTitle,
  create: create,
  update: update,
  inspectOne: inspectOne,
  inspectAll: inspectAll,
  renderTarget: renderTarget,
  cleanDirInput: cleanDirInput,
  diffShareFiles: diffShareFiles,
  statusLabel: statusLabel,
  newId: newId,
  normalizeSchedule: normalizeSchedule,
  shouldCheckAt: shouldCheckAt,
  computeProgress: computeProgress,
  sharesTarget: sharesTarget,
  applyReconcile: applyReconcile,
  scanLevel: scanLevel,
  readTopLevel: readTopLevel,
  summarizeShells: summarizeShells,
  hiresVerdict: hiresVerdict,
  isHiresHold: isHiresHold,
  MAX_TIME_SLOTS: MAX_TIME_SLOTS,
  parseSeasonTitle: parseSeasonTitle,
  cleanSeasonMap: cleanSeasonMap,
  deriveSeasonMap: deriveSeasonMap,
  seasonOffset: seasonOffset,
  titleKeyOf: titleKeyOf,
  foldMetadataItems: foldMetadataItems,
  dedupeKeepScore: dedupeKeepScore,
  pickDedupeKeep: pickDedupeKeep,
  threeWayVerdict: threeWayVerdict,
  latinTitleMismatch: latinTitleMismatch
};
