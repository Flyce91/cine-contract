/**
 * 影契搜索逻辑 v1 —— 把「用户的成本模型」变成可解释的排序，而不是按清晰度堆在一起。
 *
 * 三条铁律（来自用户明确要求，不许改）：
 *   1. 电影不要夸克：夸克资源再多也不是优点 —— 要转存 + 二次搬运，成本比 115 直存高一个量级。
 *      所以电影场景默认**直接排除夸克**，而不是"降权留在列表里凑数"。
 *   2. 115 直存 > 磁力（走 115 离线）> 夸克。这个顺序是用户的真实搬运成本，不是审美。
 *   3. 电影是一次性任务、剧集是持续任务：同一批候选，两种 kind 用两套规则打分。
 *
 * 这一层只做「判类型 → 过滤 → 打分 → 排序 → 解释」，不做落盘、不发网络请求。
 * 每个被丢掉的候选都必须有理由，UI 要能把"为什么没有夸克"说清楚。
 */
'use strict';

var VERSION = '1.2.0';

function str(v) { return typeof v === 'string' ? v : (typeof v === 'number' && isFinite(v) ? String(v) : ''); }

var BRAND_LABEL = { '115': '115', magnet: '磁力', quark: '夸克' };

/* 来源只在质量档相近时打破平局。旧的几十到上百分差会让来源偏好压过
 * 4K 画质：115 上 1.3GB 的 4K 会因此压过夸克上 5GB 的 4K。 */
var BRAND_BASE = {
  /* 来源只保留小幅成本差。质量档和已验证体积必须能压过来源差，
   * 同档同体积时仍由 115 直存打破平局。 */
  movie: { '115': 3, magnet: 2, quark: 0 },
  series: { '115': 3, magnet: 2, quark: 0 }
};
/* 电驴和磁力都走 115 离线，质量档相同时同级。 */
BRAND_BASE.movie.ed2k = 4;
BRAND_BASE.series.ed2k = 4;
var BRAND_REASON = {
  movie: { '115': '115 直存，零搬运', magnet: '磁力走 115 离线，不占别的盘', quark: '夸克：要转存再搬运（电影不优先）' },
  series: { '115': '115 直存，零搬运', magnet: '磁力走 115 离线，适合整季', quark: '夸克：有合集时可用' }
};
BRAND_REASON.movie.ed2k = '电驴走 115 离线，老片源多';
BRAND_REASON.series.ed2k = '电驴走 115 离线，适合整季';
/* QQ 是辅助召回来源，不代表画质等级；只作极小的同档微调。 */
var QQ_BOOST = 1;
/* v0.27.16（铁律 2 修订：Libin 明确解禁夸克）：夸克恢复为合法源，排在 115/磁力/阿里之后
 * 作兜底（BRAND_BASE 权重不变，自然排最后）。夸克唯一的硬限制是单次任务容量
 * ——超 10GB 不转、换源，见 QUARK_TASK_MAX_GB / TASK_CUT，不存在集数上限。
 * QUARK_BANNED 保留为应急一键关停闸：置 true 即全站不再进夸克候选。 */
var DEFAULT_BRANDS = {
  movie: ['115', 'ed2k', 'magnet', 'quark'],
  series: ['115', 'ed2k', 'magnet', 'quark']
};
var QUARK_BANNED = false;   /* v0.27.16 解禁；要临时关停改回 true */

/* ---------------- 集数解析 ---------------- */
/* Muse 2026-12-25《新聊斋》实测：「已更十六集」115 包内含 1-16 全集 2160p，
 * 旧规则不认中文数字集号，覆盖被判 0，1-6 集明明有 115 直存却看不见。 */
function cnEpisodeNum(s) {
  var d = { '零': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  s = String(s || '');
  if (!s) return 0;
  var n = 0, cur = 0;
  for (var i = 0; i < s.length; i++) {
    var ch = s[i];
    if (d[ch] != null) cur = d[ch];
    else if (ch === '十') { n += (cur || 1) * 10; cur = 0; }
    else if (ch === '百') { n += (cur || 1) * 100; cur = 0; }
    else return 0;
  }
  return n + cur;
}

/** 从标题里抽季/集信息。抽不出来就返回全 0，绝不猜。 */
function parseEpisode(title) {
  var t = str(title);
  var out = { season: 0, from: 0, to: 0, total: 0, ongoing: false, packed: false, finalSeason: false };
  var m;

  if ((m = /^(\d{1,2})[-_](\d{1,3})(?:\([^)]*\)|\.[^.]+)?\.(?:mkv|mp4|avi|mov|ts|m2ts|webm|flv|wmv|rmvb|m4v)$/i.exec(t.trim()))) {
    /* Muse 2026-12-25：「1-02.mkv」=第1季第2集，旧规则全解析成第1集 */
    out.season = +m[1]; out.from = +m[2]; out.to = +m[2];
  } else if ((m = /S(\d{1,2})S?\s*E(\d{1,3})(?:\s*[-~至]\s*E?(\d{1,3}))?/i.exec(t))) {
    out.season = +m[1];
    out.from = +m[2];
    out.to = m[3] ? +m[3] : +m[2];
  } else if ((m = /第\s*(\d{1,3})\s*[-~至到]\s*(\d{1,3})\s*集/.exec(t))) {
    out.from = +m[1]; out.to = +m[2];
  } else if ((m = /(\d{1,3})\s*[-~至到]\s*(\d{1,3})\s*集/.exec(t))) {
    /* v0.22.2：无「第」字数字范围（盘源实测「1-40集」旧规则漏识别）。
     * 1-3 位 + 「集」字锚定，4 位年份自动排除。 */
    out.from = +m[1]; out.to = +m[2];
  } else if ((m = /(?:已更|更新至|更至|更到|更新|更)\s*([一二两三四五六七八九十百]{1,5})\s*集/.exec(t)) && cnEpisodeNum(m[1]) > 0) {
    out.from = 1; out.to = cnEpisodeNum(m[1]); out.ongoing = true;
  } else if ((m = /(?:全|共)\s*([一二两三四五六七八九十百]{1,5})\s*集/.exec(t)) && cnEpisodeNum(m[1]) > 0) {
    out.total = cnEpisodeNum(m[1]); out.from = 1; out.to = out.total;
  } else if ((m = /第\s*([一二两三四五六七八九十百]{1,5})\s*集/.exec(t)) && cnEpisodeNum(m[1]) > 0) {
    out.from = cnEpisodeNum(m[1]); out.to = out.from;
  } else if ((m = /(?:已更|更新至|更至|更到|更新|更)\s*[-—]?\s*第\s*(\d{1,3})\s*集/.exec(t))) {
    out.from = 1; out.to = +m[1]; out.ongoing = true;
  } else if ((m = /(?:已更|更新至|更至|更到|更新|更)\s*EP?\s*(\d{1,3})\b/i.exec(t))) {
    /* 「更新EP22」=更到22集，不是单集22 */
    out.from = 1; out.to = +m[1]; out.ongoing = true;
  } else if ((m = /更新至\s*(\d{1,3})\s*集/.exec(t))) {
    out.from = 1; out.to = +m[1]; out.ongoing = true;
  } else if ((m = /(?:更至|更到)\s*(\d{1,3})\s*集/.exec(t))) {
    /* v0.31.15：「更至24集」「更到24集」——国漫源常用，旧规则只认「更新至」，
       实测 12/15 一念永恒迅雷源「[WEB-4K] [国语中字] [更至24集]」被当成无集号丢掉。 */
    out.from = 1; out.to = +m[1]; out.ongoing = true;
  } else if ((m = /(?:更新|更)\s*(\d{1,3})\s*集/.exec(t))) {
    /* v0.22.2：「更新48集」「更166集」（无「至」字，旧规则只认「更新至」）。
     * 「更新至48集」中「更新」后紧跟「至」不是数字，此规则不匹配，仍走上面的旧规则。 */
    out.from = 1; out.to = +m[1]; out.ongoing = true;
  } else if ((m = /(?:全|共)\s*(\d{1,3})\s*集/.exec(t)) || (m = /(\d{1,3})\s*集全/.exec(t))) {
    out.total = +m[1]; out.from = 1; out.to = +m[1];
  } else if ((m = /(?:更新至|更新|更)\s*第?\s*(\d{1,3})\s*期/.exec(t))) {
    /* v0.28.10：「更新至第7期」「更12期」——综艺的期号当序号用 */
    out.from = 1; out.to = +m[1]; out.ongoing = true;
  } else if ((m = /第\s*(\d{1,3})\s*期/.exec(t))) {
    out.from = +m[1]; out.to = +m[1];
  } else if ((m = /第\s*(\d{1,3})\s*集/.exec(t))) {
    out.from = +m[1]; out.to = +m[1];
  } else if ((m = /单集\s*(\d{1,3})/.exec(t))) {
    /* v0.22.2：「单集124集4k」明确是单集资源 */
    out.from = +m[1]; out.to = +m[1];
  } else if ((m = /\bEP?\s*(\d{1,3})\b/i.exec(t))) {
    out.from = +m[1]; out.to = +m[1];
  } else if ((m = /S(\d{1,2})\s*(?:全|合集|全集)/i.exec(t))) {
    out.season = +m[1];
  } else if ((m = /[【\[]\s*(\d{1,3})\s*[】\]]/.exec(t))) {
    /* v0.22.2：GM-Team 方括号裸集号「...[2025][26][GB]」——
     * 只匹配独立括号内 1-3 位纯数字；4 位年份（[2025]）与「10bit」等带字符串
     * 天然排除，避免把年份/码率误判成集号。 */
    out.from = +m[1]; out.to = +m[1];
  }
  /* v0.22.4：中文季号识别修正。
   * 旧实现把「第三季」「完结季」一律标成 season=1，导致分季候选撞不上盘上的长番编号。
   * 现在：阿拉伯数字或中文数字都转成真实季号；「完结季/最终季/完结篇」单独打 finalSeason 标记，
   * 由订阅侧结合 TMDB 季总数换算（本模块不猜具体是第几季）。 */
  var CN_NUM = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
  var mS = /第\s*([一二三四五六七八九十]|\d{1,2})\s*季/.exec(t);
  if (mS) {
    var sNum = CN_NUM[mS[1]] || Number(mS[1]) || 0;
    out.season = out.season || sNum;
  }
  if (/完结季|最终季|完结篇|最后一季/.test(t)) out.finalSeason = true;
  if (/更新中|更新至|连载中|未完结/.test(t)) out.ongoing = true;
  if (out.to - out.from >= 1) out.packed = true;
  if (out.total > 1) out.packed = true;
  if (/合集|全集|全季|整季|1-\d+季/i.test(t)) out.packed = true;
  return out;
}

/** 去掉季集/清晰度/字幕等噪声，只留片名，用于去重与片名匹配。 */
function titleCore(title) {
  return str(title)
    /* 盘搜标题常带 🎬 📺 这类前缀和零宽字符，不先洗掉会把「片名开头」判成「片名中间」 */
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/[\u2600-\u27BF\u2B00-\u2BFF\uFE0F]/g, ' ')
    .replace(/[\u{1F000}-\u{1FAFF}]/gu, ' ')
    .replace(/\[[^\]]*\]|\([^)]*\)|【[^】]*】/g, ' ')
    .replace(/\b(2160p|1080p|720p|480p|4K|UHD|HDR|DV|Dolby\.?Vision|REMUX|BluRay|WEB-?DL|WEBRip|HEVC|H\.?26[45]|x26[45]|AAC|DTS|TrueHD|Atmos|60fps|10bit)\b/gi, ' ')
    .replace(/S\d{1,2}(E\d{1,3})?(-\s?E?\d{1,3})?/gi, ' ')
    .replace(/第\s*\d{1,3}\s*集|全\s*\d{1,3}\s*集|\d{1,3}\s*集全|更新至\s*\d{1,3}\s*集/g, ' ')
    .replace(/[\.\-_·|/\\]+/g, ' ')
    .replace(/^[^\w\u4e00-\u9fa5]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/* ---------------- 类型判定 ---------------- */
/**
 * 判「电影还是剧集」。优先看用户显式选择，auto 时才自己判。
 * 判据按可信度从高到低：用户选择 > 标题带季集 > 候选里带集号的比例。
 */
function classify(keyword, candidates, wanted) {
  if (wanted === 'movie' || wanted === 'series') {
    return { kind: wanted, confidence: 1, source: 'user', signals: ['用户已选'] };
  }
  var kw = str(keyword);
  var withEp = 0, packed = 0;
  (candidates || []).forEach(function (c) {
    var e = c.episode || parseEpisode(c.title);
    if (e.to || e.total) withEp++;
    if (e.packed) packed++;
  });
  var total = (candidates || []).length || 1;
  var ratio = withEp / total;
  var kwSeries = /(剧|季|全集|全季|更新|连载|S\d{1,2}|第\s*\d{1,3}\s*集)/i.test(kw) && !/剧场版/.test(kw);
  var kwMovie = /(剧场版|电影版|大电影|MOVIE)/i.test(kw);

  var kind = 'movie', conf = 0.55, signals = [];
  if (kwMovie) { kind = 'movie'; conf = 0.9; signals.push('标题带「剧场版/电影」'); }
  else if (kwSeries) { kind = 'series'; conf = 0.85; signals.push('标题带季/集字样'); }
  else if (ratio >= 0.3 || packed >= 3) { kind = 'series'; conf = 0.8; signals.push('候选里 ' + withEp + '/' + total + ' 条带集号'); }
  else { kind = 'movie'; signals.push('候选里几乎不带集号（' + withEp + '/' + total + '）'); }
  if (packed >= 2) signals.push(packed + ' 条是整季/多集包');
  return { kind: kind, confidence: conf, source: 'auto', signals: signals };
}

/* 从单集实测体积/码率，或带明确集数的资源总量推导4K质量档。
 * series 体积档：<=2GB/集、<=4GB/集、<=6.5GB/集、>6.5GB/集。
 * movie 体积档：<=4GB、<=12GB、<=25GB、>25GB。
 * 码率档按 <8 / 8-14 / 14-22 / >22 Mbps。没有足够信息返回 -1，
 * 此时只用来源优先级兜底，不拿未知体积猜画质。
 */
function qualityProfile(c, kind) {
  c = c || {};
  kind = kind === 'series' ? 'series' : 'movie';
  var label = str(c.resolution) + ' ' + str(c.title || c.name);
  if (!/(?:2160\s*p?|4\s*k|uhd)/i.test(label)) {
    return { tier: -1, sizeGB: 0, bitrateMbps: 0, verified: false };
  }
  var size = Number(c.probedPerEpisodeGB || c.perEpisodeGB
    || c.avgEpisodeSizeGB || c.episodeSizeGB || 0) || 0;
  var verified = size > 0;
  if (!size && Number(c.probedGB || c.verifiedSizeGB || 0) > 0) {
    size = Number(c.probedGB || c.verifiedSizeGB);
    verified = true;
    if (kind === 'series') {
      var probedEp = c.episode || parseEpisode(label);
      var probedSpan = Number(probedEp && probedEp.to) && Number(probedEp && probedEp.from)
        ? Math.max(1, Number(probedEp.to) - Number(probedEp.from) + 1) : 0;
      if (probedSpan > 1) size /= probedSpan;
      else if (!probedSpan) size = 0;
    }
  }
  if (!size && Number(c.sizeGB || c.size || 0) > 0) {
    size = Number(c.sizeGB || c.size);
    if (kind === 'series') {
      var ep = c.episode || parseEpisode(label);
      var count = Number(ep && ep.to) && Number(ep && ep.from)
        ? Math.max(1, Number(ep.to) - Number(ep.from) + 1) : 0;
      if (count > 1) size /= count;
      else if (!count && ep && (ep.total || ep.to)) size /= Number(ep.total || ep.to);
      else if (!count) size = 0; // 不把无集数整季包总量误当作单集体积
    }
  }
  var bitrate = Number(c.videoBitrateMbps || c.bitrateMbps
    || c.avgBitrateMbps || c.overallBitrateMbps || 0) || 0;
  if (!bitrate) {
    var rawRate = Number(c.videoBitrate || c.bitRate || c.bit_rate || c.bitrate || 0) || 0;
    if (rawRate > 100000) bitrate = rawRate / 1000000;
    else if (rawRate > 1000) bitrate = rawRate / 1000;
    else if (rawRate > 0 && (c.videoBitrate || c.bitRateMbps || c.bit_rate_mbps)) bitrate = rawRate;
  }
  var tier = -1;
  if (size > 0) {
    tier = kind === 'series'
      ? (size <= 2 ? 0 : size <= 4 ? 1 : size <= 6.5 ? 2 : 3)
      : (size <= 4 ? 0 : size <= 12 ? 1 : size <= 25 ? 2 : 3);
  }
  /* Muse 2026-12-25 傻瓜式默认最高质量：原盘/REMUX 标记抬档，
   * 同档再按单集均体积/码率比大小（80G 原盘 > 20G 原盘 > 2160p 压制）。 */
  if (/(remux|原盘|蓝光原盘|bdremux|uhd\s*blu-?ray)/i.test(label)) {
    tier = Math.max(tier, size > 0 ? 3 : 2);
  }
  if (bitrate > 0) {
    var bitrateTier = bitrate < 8 ? 0 : bitrate <= 14 ? 1 : bitrate <= 22 ? 2 : 3;
    tier = Math.max(tier, bitrateTier);
    verified = true;
  }
  return { tier: tier, sizeGB: size, bitrateMbps: bitrate, verified: verified };
}

/* ---------------- 打分 ---------------- */
function scoreOne(c, ctx) {
  var reasons = [];
  var s = 0;
  var kind = ctx.kind === 'series' ? 'series' : 'movie';
  var bw = (BRAND_BASE[kind][c.drive] !== undefined) ? BRAND_BASE[kind][c.drive] : 15;
  s += bw;
  reasons.push((BRAND_REASON[kind][c.drive] || '其它来源'));

  var quality = qualityProfile(c, kind);
  if (quality.tier >= 0) {
    /* 每个质量档至少差20分，来源差最高6分，只能在相近画质时影响先后。 */
    s += quality.tier * 20;
    /* 同一质量档内继续看已验证单集体积/码率；上限低于跨档差，
     * 但足以让 1.9GB/集的 4K 压过 1.3GB/集的 115。 */
    var detail = quality.sizeGB > 0 ? Math.min(18, quality.sizeGB * 6) : 0;
    if (quality.bitrateMbps > 0) detail = Math.max(detail, Math.min(18, quality.bitrateMbps / 2));
    s += detail;
    if (detail > 0) reasons.push('同档体积微调 +' + detail.toFixed(1));
    if (quality.sizeGB > 0) reasons.push('4K 单集约 ' + quality.sizeGB.toFixed(1) + 'GB'
      + (quality.verified ? '（已验证体积）' : '（标题体积估算）'));
    if (quality.bitrateMbps > 0) reasons.push('实测码率约 ' + quality.bitrateMbps.toFixed(1) + 'Mbps');
    reasons.push('4K 质量档 ' + (quality.tier + 1) + '/4');
  }

  /* v0.28.7 7A（Libin 口径）：人工搜资源时优先看资源站给的东西。
   * 这里只加 8 分做同档微调——不足以压过清晰度（34）或体积档位，但能在
   * 「同样 1080p、同样体积」时把站点直链抬到盘搜结果前面。 */
  if (/^站点[:：]/.test(str(c.source))) { s += 8; reasons.push('资源站直链'); }

  /* QQ 是辅助召回来源，不代表画质等级，不得盖过质量档和来源档。 */
  if (c && (c._qq || c.origin === 'qq' || /^QQ群$/.test(str(c.source)))) {
    s += QQ_BOOST;
    reasons.push('QQ 群直供（最高优先级）');
  }

  /* 片名匹配：必须区分「就是这部片」和「片名里恰好含这几个字」。
   * 典型坑：《北极熊：一个夏天的奥德赛》会命中关键词「奥德赛」，但它不是同一部片。 */
  var kcore = titleCore(ctx.keyword || '');
  var tcore = titleCore(c.title);
  var relW = 0, relWhy = '', exactBonus = 0;
  if (kcore && tcore.indexOf(kcore) === 0) {
    var rest = tcore.slice(kcore.length);
    relW = 46;
    /* v0.27.86：片名后面紧跟空格/结尾才是同一部；「这个杀手不太冷」不能把
     * 「这个杀手不太冷静」也算成开头命中，否则错片会靠 REMUX/杜比标签压过正片。 */
    if (!rest || /^\s/.test(rest)) {
      exactBonus = 30;
      relWhy = '片名精确命中';
    } else {
      relWhy = '片名开头命中';
    }
  }
  else if (kcore && tcore.indexOf(kcore) > 0) { relW = 14; relWhy = '片名中间含关键词（可能是另一部）'; }
  else if (c.relevance === 1) { relW = 6; relWhy = '部分字面匹配'; }
  s += relW + exactBonus;
  if (relWhy) reasons.push(relWhy);

  /* 清晰度 */
  var res = str(c.resolution);
  var tags = c.tags || [];
  if (res === '2160p') { s += 34; reasons.push('2160p'); }
  else if (res === '1080p') { s += 20; reasons.push('1080p'); }
  else if (res === '720p') { s += 4; }
  if (tags.indexOf('REMUX') >= 0) { s += 14; reasons.push('REMUX 原盘'); }
  if (tags.indexOf('BluRay') >= 0) s += 8;
  if (tags.indexOf('DV') >= 0) { s += 5; reasons.push('杜比视界'); }
  if (tags.indexOf('HDR') >= 0) s += 4;
  if (tags.indexOf('中字') >= 0) { s += 7; reasons.push('中字'); }
  if (tags.indexOf('H265') >= 0) s += 2;
  if (tags.indexOf('60fps') >= 0) { s += 2; reasons.push('60fps'); }
  if (tags.indexOf('噪声') >= 0) { s -= 40; reasons.push('预告/枪版，降权'); }

  /* 体积：电影要大，剧集看单集 */
  var gb = Number(c.sizeGB) || 0;
  if (ctx.kind === 'series') {
    var ep = c.episode || parseEpisode(c.title);
    var totalEp = ep.total || ep.to || 0;
    if (gb > 0 && totalEp > 0) {
      var per = gb / totalEp;
      if (per >= 0.8 && per <= 4) reasons.push('单集约 ' + per.toFixed(1) + 'GB');
    }
    /* 剧集看「覆盖到第几集 + 这一段有多长」：
     * 1-19 集这种大段包最实用；只有 27-28 两集的是追更碎片，不适合当起点。 */
    var span = (ep.to && ep.from) ? (ep.to - ep.from + 1) : 0;
    var maxEp = ctx.maxEp || totalEp || ep.to || 0;
    if (span >= 10) { s += 12; reasons.push('覆盖 ' + ep.from + '-' + ep.to + ' 集'); }
    else if (span <= 1 && ep.to) { s -= 24; reasons.push('只有单集，是追更碎片不是合集'); }
    else if (span > 1) { s -= 6; reasons.push('只有 ' + ep.from + '-' + ep.to + ' 集'); }
    if (maxEp && ep.to) {
      var cov = ep.to / maxEp;
      if (cov >= 0.98 && span >= 5) { s += 6; reasons.push('集数最全'); }
      else if (cov < 0.5) { s -= 4; }
    }
    if (ep.packed) s += 4;
    if (ep.ongoing) { s -= 4; reasons.push('更新中，需持续追'); }
  } else {
    if (!gb) { s -= 4; }
    else if (gb < 1.5) { s -= 16; reasons.push('体积偏小，可能低码/枪版'); }
    else if (gb < 4) { s -= 2; }
    else if (gb < 14) { s += 6; reasons.push('体积 ' + gb.toFixed(1) + 'GB'); }
    else if (gb < 40) { s += 10; reasons.push('体积 ' + gb.toFixed(1) + 'GB'); }
    else { s += 12; reasons.push('体积 ' + gb.toFixed(1) + 'GB，符合大电影'); }
  }

  /* 时效：近两个月的新种子优先（老片靠片名命中，不靠时间） */
  var posted = str(c.postedAt);
  if (posted) {
    var days = (Date.now() - Date.parse(posted)) / 86400000;
    if (isFinite(days) && days >= 0 && days <= 60) { s += 5; }
  }
  return { score: s, reasons: reasons };
}

/* ---------------- 主流程 ---------------- */
/**
 * @param {object} normalized Pansou.normalizePayload 的结果
 * @param {{keyword?:string,type?:string,brands?:string[]|null,minGB?:number,maxGB?:number,res?:string,limit?:number}} opts
 */
function rank(normalized, opts) {
  opts = opts || {};
  var all = (normalized && normalized.candidates) || [];
  var keyword = str(opts.keyword || (normalized && normalized.keyword));
  var limit = opts.limit && opts.limit > 0 ? opts.limit : 40;

  var cls = classify(keyword, all, opts.type);
  var kind = cls.kind;

  var allowed = (opts.brands && opts.brands.length) ? opts.brands.slice() : DEFAULT_BRANDS[kind].slice();
  /* v0.27.16：QUARK_BANNED 只是应急关停闸，正常为 false（夸克已解禁）。 */
  if (QUARK_BANNED) allowed = allowed.filter(function (b) { return b !== 'quark'; });
  var minGB = Number(opts.minGB) > 0 ? Number(opts.minGB) : 0;
  var maxGB = Number(opts.maxGB) > 0 ? Number(opts.maxGB) : 0;
  var wantRes = str(opts.res);

  var dropped = { brand: 0, quarkCost: 0, size: 0, res: 0, duplicate: 0 };
  var droppedCandidates = [];
  var seen = Object.create(null);
  var kept = [];
  function explainCandidate(c, reason, code, preview, inputIndex) {
    if (droppedCandidates.length >= 160) return;
    c = c || {};
    droppedCandidates.push({
      title: str(c.title || c.name).slice(0, 180), drive: str(c.drive || c.brand),
      source: str(c.source || c.site).slice(0, 80), origin: str(c.origin),
      resolution: str(c.resolution), sizeGB: Number(c.probedGB || c.sizeGB || c.size || 0) || 0,
      bitrateMbps: Number(c.videoBitrateMbps || c.bitrateMbps || c.avgBitrateMbps || 0) || 0,
      episode: c.episode || parseEpisode(c.title || c.name), score: preview ? preview.score : 0,
      reasons: preview && Array.isArray(preview.reasons) ? preview.reasons.slice(0, 16) : [],
      skipReason: str(reason).slice(0, 180), skipCode: str(code),
      inputRank: Number(inputIndex) + 1
    });
  }

  /* 先整体解析一遍集号，拿到"这批结果里最多到第几集"，用于算覆盖率 */
  var maxEp = 0;
  all.forEach(function (c) {
    var e = c.episode || parseEpisode(c.title);
    c.episode = e;
    var to = e.total || e.to || 0;
    if (to > maxEp) maxEp = to;
  });

  all.forEach(function (c, inputIndex) {
    var e = c.episode || parseEpisode(c.title);
    c.episode = e;
    var preview = scoreOne(c, { kind: kind, maxEp: maxEp, keyword: keyword });

    if (allowed.indexOf(c.drive) < 0) {
      if (c.drive === 'quark' && allowed.indexOf('quark') < 0) {
        dropped.quarkCost++;
        explainCandidate(c, '当前自动模式不启用夸克，需切换手动模式', 'brand-policy', preview, inputIndex);
      } else {
        dropped.brand++;
        explainCandidate(c, '来源不在本轮允许的来源范围', 'brand-policy', preview, inputIndex);
      }
      return;
    }
    var gb = Number(c.sizeGB) || 0;
    /* An active size filter is a constraint, so an unknown size cannot silently
     * pass it. Callers can omit the filter when they want unknown sizes included. */
    if (minGB && (!gb || gb < minGB)) {
      dropped.size++;
      explainCandidate(c, gb ? ('体积 ' + gb + 'GB 低于筛选下限 ' + minGB + 'GB') : '体积未知，不能通过当前体积下限', 'size-filter', preview, inputIndex);
      return;
    }
    if (maxGB && (!gb || gb > maxGB)) {
      dropped.size++;
      explainCandidate(c, gb ? ('体积 ' + gb + 'GB 超过筛选上限 ' + maxGB + 'GB') : '体积未知，不能通过当前体积上限', 'size-filter', preview, inputIndex);
      return;
    }
    if (wantRes === '2160' && c.resolution !== '2160p') {
      dropped.res++;
      explainCandidate(c, '只看 4K，但候选清晰度为 ' + (str(c.resolution) || '未知'), 'resolution-filter', preview, inputIndex);
      return;
    }
    if (wantRes === '1080' && !/2160|1080/.test(str(c.resolution))) {
      dropped.res++;
      explainCandidate(c, '清晰度不符合当前筛选', 'resolution-filter', preview, inputIndex);
      return;
    }

    /* 同标题、同季集、同一来源地址才合并。体积接近不能证明是同一个分享，
     * 不同来源必须留到实时验活和文件画质检查之后再按 115 优先挑选。
     * 季集范围也属于键的一部分，避免单集分享洗掉标题集号后互相顶掉。 */
    var epKey = e ? ((Number(e.season) || 0) + ':' + (Number(e.from) || Number(e.to) || 0)
      + '-' + (Number(e.to) || Number(e.from) || 0)) : 'ep:?';
    /* Matching title, episode and rounded size do not prove identical sources.
     * A preferred 115 share can be dead or contain 1080p files. Preserve every
     * independent share until the live checks and file-quality gates run. */
    var sourceKey = str(c.drive) + ':' + str(c.infoHash || c.shareId || c.url || c.link || '');
    var key = titleCore(c.title) + '|' + epKey + '|' + sourceKey;
    var prev = seen[key];
    if (prev) {
      var order = { '115': 0, magnet: 1, quark: 2 };
      if ((order[c.drive] !== undefined ? order[c.drive] : 9) < (order[prev.drive] !== undefined ? order[prev.drive] : 9)) {
        prev.altDrives = (prev.altDrives || 0) + 1;
        var i = kept.indexOf(prev);
        if (i >= 0) kept.splice(i, 1);
        dropped.duplicate++;
      } else {
        prev.altDrives = (prev.altDrives || 0) + 1;
        dropped.duplicate++;
        explainCandidate(c, '同标题、季集和来源地址重复，保留另一条候选', 'duplicate', preview, inputIndex);
        return;
      }
    }

    var sc = preview;
    c.score = sc.score;
    c.reasons = sc.reasons;
    c.kind = kind;
    c.inputRank = Number(inputIndex) + 1;
    seen[key] = c;
    kept.push(c);
  });

  kept.sort(function (a, b) {
    if (b.score !== a.score) return b.score - a.score;
    if ((b.sizeGB || 0) !== (a.sizeGB || 0)) return (b.sizeGB || 0) - (a.sizeGB || 0);
    return str(b.postedAt) > str(a.postedAt) ? 1 : -1;
  });
  kept.forEach(function (c, i) {
    c.rank = i + 1;
    c.rankDelta = Number(c.inputRank) ? Number(c.inputRank) - c.rank : 0;
  });
  droppedCandidates.sort(function (a, b) {
    if (Number(b.score) !== Number(a.score)) return Number(b.score) - Number(a.score);
    return Number(a.inputRank) - Number(b.inputRank);
  });
  droppedCandidates.forEach(function (c, i) { c.wouldRank = kept.length + i + 1; });

  var byDrive = { '115': 0, magnet: 0, quark: 0 };
  kept.forEach(function (c) { byDrive[c.drive] = (byDrive[c.drive] || 0) + 1; });

  /* 用户选了电影、但候选明显是剧集 → 给一句提示，不擅自改类型 */
  var suggest = '';
  if (cls.source === 'user') {
    var probe = classify(keyword, all, 'auto');
    if (probe.kind !== cls.kind && probe.confidence >= 0.8) {
      suggest = '这批结果看起来是' + (probe.kind === 'series' ? '剧集' : '电影') + '（' + probe.signals.join('，') + '），要不要切一下？';
    }
  }

  return {
    candidates: kept.slice(0, limit),
    droppedCandidates: droppedCandidates.slice(0, 160),
    stats: { byDrive: byDrive, dropped: dropped, keptTotal: kept.length, droppedCandidates: droppedCandidates.length },
    meta: {
      kind: kind,
      confidence: cls.confidence,
      source: cls.source,
      signals: cls.signals,
      brands: allowed,
      brandPolicy: '默认品牌 115 / 磁力 / 夸克（阿里云盘 2026-12-15 已撤除）',
      sortExplain: kind === 'movie'
        ? '按「115 直存 > 磁力离线 > 夸克」+ 清晰度 + 体积匹配排序'
        : '按「115 直存 > 磁力整季 > 夸克」+ 集数完整度排序',
      suggest: suggest,
      version: VERSION
    }
  };
}

/* ---------------- v2 补缺规划（2026-11-17 伟大的长征实战经验固化） ---------------- */
/**
 * 关键词变体：只做「片名」与「片名+年份」两轮。
 * v0.29.11（Libin 决定）：删掉「片名+高码率」「片名+HDR」两轮 ——
 * 画质词、字幕词、编码词不进主搜索词是铁律（实测带画质词反而召回骤降），
 * 画质只在召回后做门禁，不许再从这里偷偷放回主搜索词。
 */
function keywordVariants(title, year) {
  var t = str(title).trim();
  if (!t) return [];
  var out = [t];
  var y = str(year);
  if (y && out[0].indexOf(y) < 0) out.push(t + ' ' + y);
  return out;
}

/* v0.27.25：多季剧的季号识别与偏移，唯一实现（subscriptions 与探盘共用，避免两处各写一套）。
 * 「第N季」→ N；「SxxEyy / Sxx」→ xx；「完结季 / 最终季 / 最后一季」→ -1（= 最后一季，取值见 seasonOffset 调用方）。 */
var SEASON_LAST = -1;
function seasonFromTitle(t) {
  t = str(t || '');
  if (/完结季|最终季|最后一季|Final\s*Season/i.test(t)) return SEASON_LAST;
  var m = /第\s*(\d{1,2})\s*季/.exec(t);
  if (m) return Number(m[1]) || 0;
  m = /\bS(\d{1,2})E\d/i.exec(t) || /\bS(\d{1,2})\b/.exec(t);
  return m ? (Number(m[1]) || 0) : 0;
}

/**
 * 第 season 季的季内编号 → 连续编号要加多少。映射不全一律 {ok:false}，绝不半猜。
 * season 传 -1（完结季）时按 seasonMap 长度当最后一季。
 */
function seasonOffset(seasonMap, season) {
  var smap = Array.isArray(seasonMap) ? seasonMap : null;
  if (!smap || !smap.length) return { ok: false, off: 0 };
  var sea = Number(season);
  if (sea === SEASON_LAST) sea = smap.length;
  if (!(sea > 0)) return { ok: false, off: 0 };
  if (sea === 1) return { ok: true, off: 0 };
  var off = 0;
  for (var i = 1; i < sea; i++) {
    var cnt = Number(smap[i - 1]);
    if (!(cnt > 0)) return { ok: false, off: 0 };
    off += cnt;
  }
  return { ok: true, off: off };
}

/** 正则转义（onlyNames 用全路径正则匹配）。 */
function escapeRe(s) { return str(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/**
 * 从探盘结果里给缺集挑文件。纯函数，不发请求。
 * 规则（实战经验）：
 *   · 只认探盘 epFiles 里能识别集号的文件；
 *   · 同集优先明确 4K 的文件，画质同档时取体积最大的那个；
 *   · 体积下限 50MB（低于这个基本是花絮/图片/坏文件），不设上限；
 *   · 一集只有一个文件也要过窗口，窗口外宁可不选（如实返回 unmatched）。
 *
 * @param {{ok:boolean, epFiles?:Array, files?:Array}} probe probeShare 的结果
 * @param {number[]} missingEps 缺的集号
 * @returns {{picks:{ep,path,sizeBytes,idx}[], unmatched:number[], note:string}}
 */
function pickEpisodes(probe, missingEps, opts) {
  /* v0.27.25：探盘文件名自带季号（S04E20…）时，按订阅的 seasonMap 换算成连续编号再匹配。
   * 现场：一念永恒 完结季分享里 21 个文件全叫 S04E**，缺的是连续 166-171，
   * 老逻辑只比季内编号（20 vs 166）必然零命中，随后整包转存 → 目录里只落进一个文件夹 → VERIFY_FAILED。 */
  var o = opts || {};
  var subSeason = Number(o.season) || 0;
  var smap = Array.isArray(o.seasonMap) && o.seasonMap.length ? o.seasonMap : null;
  var translated = 0;
  var epFiles = (probe && probe.ok && Array.isArray(probe.epFiles)) ? probe.epFiles : [];
  /* v0.27.56：预告/花絮/特典带 S01E 编号时会被当成正片去转存（实机：115 群分享里
   * S01E168 正片 + S01E169_预告，缺集含 169 时就把预告当第 169 集转走）。这里先剔掉。 */
  var PREVIEW_RE = /(?:预告|預告|花絮|特典|先导|片花|PV\d{0,2}|CM\d{0,2}|NCOP|NCED)/i;
  epFiles = epFiles.filter(function (f) {
    return !PREVIEW_RE.test(String((f && (f.name || f.path)) || ''));
  });
  var byEp = Object.create(null);
  function qualityTier(file) {
    var label = str(file && file.resolution) || str(file && (file.name || file.path));
    if (/\b(?:2160p?|4k|uhd)\b/i.test(label)) return 2;
    if (/\b(?:1080p?|720p?|576p?|480p?)\b/i.test(label)) return 0;
    return 1;
  }
  var baseOff = Number(o.seasonBase) || 0;
  var baseAbs = Number(o.seasonAbs) || 0;
  epFiles.forEach(function (f) {
    var g = f;
    if (smap && (!subSeason || subSeason !== (Number(f.season) || seasonFromTitle(String((f && (f.name || f.path)) || ''))))) { /* Muse 2026-12-25：整剧订阅 season=0 也要按 seasonMap 换算 */
      var sea = Number(f.season) || seasonFromTitle(String((f && (f.name || f.path)) || ''));
      if (sea && sea !== subSeason) {
        var r = seasonOffset(smap, sea);
        if (!r.ok) return;                       /* 映射不全：这条文件不参与匹配，绝不猜 */
        g = Object.assign({}, f, { ep: Number(f.ep) + r.off, seasonRaw: sea, seasonOff: r.off });
        translated++;
      }
    }
    /* v0.31.15：没填 seasonMap 但官方排档给了最后一季偏移 base 时，
       只有「季内集号 + base 正好命中本轮缺集」才换算——按缺集反推，绝不整批乱加。 */
    if (!(smap && subSeason) && baseOff > 0 && !g.seasonOff) {
      var g0 = Number(g.ep) || 0;
      if (g0 > 0 && (!baseAbs || g0 + baseOff <= baseAbs + 2)
          && (missingEps || []).indexOf(g0) < 0 && (missingEps || []).indexOf(g0 + baseOff) >= 0) {
        g = Object.assign({}, f, { ep: g0 + baseOff, seasonOff: baseOff });
        translated++;
      }
    }
    var previous = byEp[g.ep];
    if (!previous || qualityTier(g) > qualityTier(previous)
      || (qualityTier(g) === qualityTier(previous) && Number(g.sizeBytes) > Number(previous.sizeBytes))) byEp[g.ep] = g;
  });
  var picks = [], unmatched = [];
  (missingEps || []).forEach(function (ep) {
    var f = byEp[ep];
    var gb = f ? f.sizeBytes / 1073741824 : 0;
    /* v0.22.6 按用户口径：真假只看「是不是视频内容、有没有 50MB 以上」，
     * 不设体积上限。此前自创的 0.3GB 下限会把低码率小集误杀，30GB 上限也会挡掉高码率原盘。 */
    if (f && gb >= 0.05) picks.push(f);
    else unmatched.push(ep);
  });
  var note = picks.length
    ? '探盘命中 ' + picks.length + '/' + (missingEps || []).length + ' 集'
      + '（单集 ' + (picks.reduce(function (a, f) { return a + f.sizeBytes; }, 0) / 1073741824 / picks.length).toFixed(1) + 'GB 均值）'
    : '探盘没有识别到缺集对应的文件';
  if (unmatched.length) note += '，未命中：第 ' + unmatched.join(',') + ' 集';
  if (translated) note += '；' + translated + ' 个文件按 seasonMap 换算季内编号后再匹配';
  return { picks: picks, unmatched: unmatched, note: note, translated: translated };
}

/** 把选中的文件变成 onlyNames 全路径正则（精确锚定，防止 06.mkv 误匹配 16.mkv）。 */
function onlyNamesFor(picks) {
  return (picks || []).map(function (f) { return escapeRe(f.path) + '$'; });
}

module.exports = {
  rank: rank,
  classify: classify,
  parseEpisode: parseEpisode,
  titleCore: titleCore,
  scoreOne: scoreOne,
  qualityProfile: qualityProfile,
  DEFAULT_BRANDS: DEFAULT_BRANDS,
  BRAND_BASE: BRAND_BASE,
  QUARK_BANNED: QUARK_BANNED,
  keywordVariants: keywordVariants,
  pickEpisodes: pickEpisodes,
  onlyNamesFor: onlyNamesFor,
  seasonFromTitle: seasonFromTitle,
  seasonOffset: seasonOffset,
  escapeRe: escapeRe,
  VERSION: VERSION
};
