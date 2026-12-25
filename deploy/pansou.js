/**
 * 盘搜（PanSou）召回层的归一化逻辑 —— 纯函数，零依赖，可单测。
 *
 * 这一层只做四件事，别往里塞别的：
 *   1. **只要三源**：夸克 / 磁力链接 / 115（阿里云盘 2026-12-15 已按要求撤除）。其余（UC、天翼、百度、
 *      「others」里的网页链接）一律丢掉 —— 用户的网络只走国内，也用不上。
 *   2. 归一化成影契引擎认得的候选结构 {title,url,drive,sizeGB,postedAt,...}，
 *      并且**以 URL 形态为准**判定 drive（上游标签经常把 aliyundrive 标成 aliyun，
 *      把 115cdn 标成 unknown，信标签会让链路提前返回 null）。
 *   3. 去广告、去重复、按「清晰度 + 关键词相关度 + 时效」排序。
 *   4. 凡是丢掉的都计数并留理由，绝不静默减少 —— 「召回 0 条」必须能解释
 *      是网络问题、还是真的没有。
 *
 * 重要边界：盘搜给的是**分享链接**，不是文件本身。所以这里产出的候选可以喂给
 * 引擎做门禁与路由决策，但「真正落进 115」还需要一步转存（影契的 L3 执行层
 * 走 OpenList，转存分享链接必须由持凭据的一侧完成，见 README 的诚实边界）。
 */
'use strict';

var SOURCES = ['quark', 'magnet', '115'];
var SOURCE_LABELS = { quark: '夸克', magnet: '磁力链接', '115': '115' };

/* 命中的明显广告/引流：这类条目点进去是公众号或拉群，不是资源 */
var AD_PATTERN = /(更多资源|公众号|关注微信|加微信|微信搜|QQ群|企微|加群|免费分享|影视大全|APP下载|app下载|推广|代找|付费|会员群| telegram |t\.me\/)/i;

/* 冒充正片的噪声：枪版 / 预告 / 花絮。只降权不直接删（用户可能就想要预告） */
var NOISE_PATTERN = /(预告|花絮|制作特辑|枪版|CAMRip|TS版|抢先版|解说|影评)/i;

function isRecord(v) { return typeof v === 'object' && v !== null; }
function str(v) { return typeof v === 'string' ? v : (typeof v === 'number' && isFinite(v) ? String(v) : ''); }

/** 以 URL 形态判盘，判不出来才退回上游标签。 */
function driveOf(url, fallback) {
  var u = str(url);
  if (/^magnet:\?xt=urn:btih:/i.test(u)) return 'magnet';
  if (/(115cdn\.com|115\.com|anxia\.com|115:\/\/)/i.test(u)) return '115';
  if (/(pan\.quark\.cn|quark\.cn)/i.test(u)) return 'quark';
  var f = str(fallback).toLowerCase();
  return SOURCES.indexOf(f) >= 0 ? f : 'unknown';
}

/** 体积：盘搜的 note 里偶尔带「62.4GB / 1.2T」，有就抽出来，没有就是 0。 */
function parseSizeBytes(text) {
  var m = /(\d+(?:\.\d+)?)\s*(TB|T|GB|G|MB|M)\b/i.exec(str(text));
  if (!m) return 0;
  var value = parseFloat(m[1]);
  var unit = m[2].toUpperCase();
  var mult = unit.charAt(0) === 'T' ? 1099511627776 : (unit.charAt(0) === 'G' ? 1073741824 : 1048576);
  return Math.round(value * mult);
}

function resolutionOf(title) {
  var t = str(title);
  if (/(2160p|4K|UHD)/i.test(t)) return '2160p';
  if (/1080p/i.test(t)) return '1080p';
  if (/720p/i.test(t)) return '720p';
  if (/(480p|360p)/i.test(t)) return '480p';
  return '';
}

function tagsOf(title) {
  var t = str(title);
  var tags = [];
  if (/REMUX/i.test(t)) tags.push('REMUX');
  if (/BluRay|蓝光/i.test(t)) tags.push('BluRay');
  if (/WEB-?DL/i.test(t)) tags.push('WEB-DL');
  if (/WEBRip/i.test(t)) tags.push('WEBRip');
  if (/H\.?265|HEVC|x265/i.test(t)) tags.push('H265');
  if (/H\.?264|x264/i.test(t)) tags.push('H264');
  if (/(DV|Dolby\.?Vision|杜比视界)/i.test(t)) tags.push('DV');
  if (/HDR/i.test(t)) tags.push('HDR');
  if (/(中字|中文字幕|内封中字|内嵌中字|简中|繁中|双语)/i.test(t)) tags.push('中字');
  if (/60fps/i.test(t)) tags.push('60fps');
  if (/(全季|合集|全集|1-\d+季|S\d{1,2}全集)/i.test(t)) tags.push('合集');
  if (NOISE_PATTERN.test(t)) tags.push('噪声');
  return tags;
}

/** 关键词相关度 0/1/2：2=含完整关键词，1=含一部分，0=完全不含。 */
function relevanceOf(title, keyword) {
  var t = str(title).toLowerCase();
  var k = str(keyword).trim().toLowerCase();
  if (!k) return 1;
  if (t.indexOf(k) >= 0) return 2;
  /* 中文关键词逐字命中（盘搜的 note 常把片名拆开带标点） */
  var chars = k.replace(/\s+/g, '').split('');
  if (chars.length < 2) return 0;
  var hit = 0;
  for (var i = 0; i < chars.length; i++) if (t.indexOf(chars[i]) >= 0) hit++;
  if (hit >= Math.max(2, Math.ceil(chars.length * 0.6))) return 1;
  return 0;
}

function qualityScore(c) {
  var score = 0;
  var res = resolutionOf(c.title);
  if (res === '2160p') score += 40; else if (res === '1080p') score += 26; else if (res === '720p') score += 12; else if (res === '480p') score += 4;
  if (c.tags.indexOf('REMUX') >= 0) score += 10;
  if (c.tags.indexOf('BluRay') >= 0) score += 6;
  if (c.tags.indexOf('WEB-DL') >= 0) score += 4;
  if (c.tags.indexOf('DV') >= 0) score += 5;
  if (c.tags.indexOf('HDR') >= 0) score += 4;
  if (c.tags.indexOf('中字') >= 0) score += 5;
  if (c.tags.indexOf('H265') >= 0) score += 2;
  if (c.tags.indexOf('60fps') >= 0) score += 2;
  if (c.tags.indexOf('噪声') >= 0) score -= 25;
  /* 磁力在影契的取源链里排第二（走 115 离线），同清晰度下略优先于网盘分享 */
  if (c.drive === 'magnet') score += 3;
  /* 115 直源排第一：能直接进目标盘，省一次转存 */
  if (c.drive === '115') score += 6;
  return score;
}

/** 去重键：网盘链接去掉 track/password 参数；磁力只留 info hash。 */
function dedupeKey(url) {
  var u = str(url).trim();
  var magnet = /^magnet:\?xt=urn:btih:([a-z0-9]+)/i.exec(u);
  if (magnet) return 'magnet:' + magnet[1].toLowerCase();
  try {
    var parsed = new URL(u);
    var keep = [];
    parsed.searchParams.forEach(function (value, key) {
      if (/^(password|pwd|_from|spm|share_token)$/i.test(key)) return;
      keep.push(key + '=' + value);
    });
    return (parsed.host + parsed.pathname + (keep.length ? '?' + keep.join('&') : '')).toLowerCase();
  } catch (e) {
    return u.toLowerCase();
  }
}

function datetimeMs(value) {
  var s = typeof value === 'number' && isFinite(value) && Math.floor(value) === value
    ? String(value) : str(value).trim();
  if (!s) return 0;
  if (/^(?:\d{10}|\d{13})$/.test(s)) {
    var n = Number(s), ms = s.length === 10 ? n * 1000 : n;
    return ms >= 946684800000 && ms <= 4102444800000 ? ms : 0;
  }
  if (/^\d+$/.test(s)) return 0;
  var dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (dateOnly) {
    var y = Number(dateOnly[1]), mo = Number(dateOnly[2]), d = Number(dateOnly[3]);
    var check = new Date(Date.UTC(y, mo - 1, d));
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return 0;
    return Date.UTC(y, mo - 1, d) - 8 * 3600000;
  }
  var localCn = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)$/.exec(s);
  var ms = Date.parse(localCn ? localCn[1] + 'T' + localCn[2] + '+08:00' : s);
  return isFinite(ms) ? ms : 0;
}

function toIsoTimestamp(value) {
  var ms = datetimeMs(value);
  if (!ms) return '';
  try { return new Date(ms).toISOString(); } catch (e) { return ''; }
}

function toIsoDate(value) {
  var ms = datetimeMs(value);
  if (!ms) return '';
  try { return new Date(ms + 8 * 3600000).toISOString().slice(0, 10); } catch (e) { return ''; }
}

/**
 * 把盘搜原始响应归一化成候选列表。
 * @param {any} payload 盘搜 /api/search 的原始 JSON
 * @param {{keyword?:string, year?:string, limit?:number, type?:string}} [options]
 */
function normalizePayload(payload, options) {
  options = options || {};
  var keyword = str(options.keyword).trim();
  var year = str(options.year).trim();
  var limit = options.limit && options.limit > 0 ? options.limit : 60;
  var type = str(options.type) === 'tv' ? 'tv' : 'movie';

  if (!isRecord(payload)) {
    return { ok: false, error: '盘搜返回不是 JSON 对象', candidates: [], stats: emptyStats('bad-payload') };
  }
  if (payload.code !== 0 && payload.code !== '0') {
    return {
      ok: false,
      error: '盘搜返回 code=' + str(payload.code) + ' ' + str(payload.message),
      candidates: [],
      stats: emptyStats('upstream-error')
    };
  }
  var data = isRecord(payload.data) ? payload.data : {};
  var merged = isRecord(data.merged_by_type) ? data.merged_by_type : {};

  var dropped = { ad: 0, badUrl: 0, duplicate: 0, notAllowed: 0, irrelevant: 0 };
  var seen = Object.create(null);
  var candidates = [];

  Object.keys(merged).forEach(function (rawType) {
    var type2 = String(rawType).toLowerCase();
    var items = Array.isArray(merged[rawType]) ? merged[rawType] : [];
    /* 不按「桶名」整桶丢弃：上游偶尔把磁力链接塞进 others、把 115 塞进 unknown。
       逐个按 URL 判盘（与引擎 registerCandidates 同一条原则），判不出来才算非四源。 */
    items.forEach(function (item) {
      if (!isRecord(item)) { dropped.badUrl++; return; }
      var url = str(item.url).trim();
      if (!url) { dropped.badUrl++; return; }
      var drive = driveOf(url, type2);
      if (SOURCES.indexOf(drive) < 0) { dropped.notAllowed++; return; }
      var title = (str(item.note) || str(item.title) || '').trim();
      if (!title) { dropped.badUrl++; return; }
      if (AD_PATTERN.test(title)) { dropped.ad++; return; }
      var rel = relevanceOf(title, keyword);
      if (rel === 0 && keyword) { dropped.irrelevant++; return; }
      var key = dedupeKey(url);
      if (seen[key]) { dropped.duplicate++; return; }
      seen[key] = true;

      var sizeBytes = parseSizeBytes(title);
      var tags = tagsOf(title);
      var candidate = {
        title: title,
        url: url,
        drive: drive,
        password: str(item.password),
        source: str(item.source),
        postedAt: toIsoDate(item.datetime),
        publishedAt: toIsoTimestamp(item.datetime),
        postedAtEvidence: toIsoTimestamp(item.datetime) ? 'pansou' : '',
        dateEvidence: toIsoTimestamp(item.datetime) ? 'pansou-published' : '',
        sizeBytes: sizeBytes,
        sizeGB: sizeBytes ? Math.round(sizeBytes / 1073741824 * 10) / 10 : 0,
        tags: tags,
        resolution: resolutionOf(title),
        relevance: rel,
        driveLabel: SOURCE_LABELS[drive]
      };
      candidate.score = qualityScore(candidate) + rel * 20;
      candidates.push(candidate);
    });
  });

  candidates.sort(function (a, b) {
    if (b.score !== a.score) return b.score - a.score;
    if (a.postedAt !== b.postedAt) return a.postedAt < b.postedAt ? 1 : -1;
    return a.title.length - b.title.length;
  });

  var kept = candidates.slice(0, limit);
  var byDrive = {};
  SOURCES.forEach(function (s) { byDrive[s] = 0; });
  candidates.forEach(function (c) { byDrive[c.drive] = (byDrive[c.drive] || 0) + 1; });

  return {
    ok: true,
    keyword: keyword,
    year: year,
    type: type,
    candidates: kept,
    stats: {
      reason: 'ok',
      rawTotal: typeof data.total === 'number' ? data.total : candidates.length,
      normalized: candidates.length,
      returned: kept.length,
      byDrive: byDrive,
      dropped: dropped,
      limit: limit
    }
  };
}

function emptyStats(reason) {
  var byDrive = {};
  SOURCES.forEach(function (s) { byDrive[s] = 0; });
  return {
    reason: reason, rawTotal: 0, normalized: 0, returned: 0, byDrive: byDrive,
    dropped: { ad: 0, badUrl: 0, duplicate: 0, notAllowed: 0, irrelevant: 0 }
  };
}

/** 召回没结果时，必须能说清楚「是没搜到」还是「搜到了但不符合」 */
function explain(result) {
  if (!result || !result.ok) return (result && result.error) || '召回失败';
  var s = result.stats;
  if (s.returned > 0) {
    return '召回 ' + s.returned + ' 条（夸克 ' + s.byDrive.quark +
      ' / 磁力 ' + s.byDrive.magnet + ' / 115 ' + s.byDrive['115'] + '）';
  }
  var bits = [];
  if (s.rawTotal === 0) bits.push('上游零结果');
  if (s.dropped.notAllowed) bits.push('非三源 ' + s.dropped.notAllowed + ' 条');
  if (s.dropped.ad) bits.push('广告 ' + s.dropped.ad + ' 条');
  if (s.dropped.duplicate) bits.push('重复 ' + s.dropped.duplicate + ' 条');
  if (s.dropped.irrelevant) bits.push('与片名无关 ' + s.dropped.irrelevant + ' 条');
  if (s.dropped.badUrl) bits.push('链接无效 ' + s.dropped.badUrl + ' 条');
  return '没有可用候选' + (bits.length ? '（' + bits.join('，') + '）' : '');
}

module.exports = {
  SOURCES: SOURCES,
  SOURCE_LABELS: SOURCE_LABELS,
  normalizePayload: normalizePayload,
  explain: explain,
  driveOf: driveOf,
  parseSizeBytes: parseSizeBytes,
  relevanceOf: relevanceOf,
  dedupeKey: dedupeKey,
  qualityScore: qualityScore,
  resolutionOf: resolutionOf,
  tagsOf: tagsOf,
  toIsoDate: toIsoDate,
  toIsoTimestamp: toIsoTimestamp,
  VERSION: '0.11.0'
};
