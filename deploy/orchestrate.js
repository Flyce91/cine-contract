/**
 * 影契 CineContract · 多盘统筹决策  v0.2.0
 * ---------------------------------------------------------------------------
 * 对照方案表 P2-⑩ + 巡影七条铁律里可用的四条（质量档优先，盘优先级作同档 tie-break）：
 *   盘优先级 115 > 磁力 > 夸克（阿里云盘 2026-12-15 已撤除）
 *   ※ v0.27.21 修正：v0.1.0 里 PRIORITY 写的是 115>阿里>磁力>夸克，与
 *     同文件 COST（磁力 92 / 阿里 56）以及 searchlogic.DEFAULT_BRANDS 方向相反，
 *     同一份代码两套口径。现统一为 115 > 磁力 > 阿里 > 夸克（唯一来源 PRIORITY），
 *     来源成本只用于「同质量档排序」，不再压过已验证画质。
 *   铁律2 最高优先级盘能收齐整季 → 绝不拆盘
 *   铁律3 拆盘唯一标准 → 高优先级盘缺的集才往下一盘补
 *   铁律6 同一集绝不存两块盘
 *   铁律7 在更剧新集回历史主盘（subscriptions.js 已实现，这里供自动档用）
 *
 * 输入：候选数组，每条 { drive|brand, episodes:[集号] 或 episode 对象, url, sizeGB, rank }
 * 输出：{ assignments:[{candidate, episodes, sink}], kept, dropped, reasoning }
 *
 * 纯逻辑、零 IO、零网络，可离线单测。
 * ==========================================================================*/
'use strict';

var VERSION = '0.2.0';
var SearchLogic = require('./searchlogic.js');

/* ---------------------------------------------------------------------------
 * v0.27.21：全链路唯一盘优先级表（订阅巡检的分配顺序与自动档 plan 共用这一份）。
 *   115 > 磁力 > 阿里 > 夸克
 * 口径来源：用户「磁力可用、阿里非会员要 3 分钟验秒传」，且 searchlogic.DEFAULT_BRANDS 同向。
 * v0.31.0（Libin 2026-12-14 口径）：电驴 ed2k 提为一等通道，与磁力同级（都走 115 离线）。
 * ------------------------------------------------------------------------- */
var PRIORITY = ['115', 'magnet', 'ed2k', 'quark'];
/* 兼容别名：历史别名都归一到主盘代号 */
var DRIVE_ALIAS = { '115open': '115', '115local': '115', 'bt': 'magnet' };

function rankOfDrive(d) {
  var k = canonicalDrive(d);
  var i = PRIORITY.indexOf(k);
  return i < 0 ? PRIORITY.length : i;
}
function canonicalDrive(d) {
  var k = str(d).toLowerCase();
  return DRIVE_ALIAS[k] || k;
}

function num(v) { var n = Number(v); return isFinite(n) && n > 0 ? n : 0; }
function str(v) { return v == null ? '' : String(v); }

/**
 * 标题兜底解析：从标题文字识别集号。
 * 覆盖 S01E05(-E10)、第N集、全/共N集、[01-13] 数字范围、更新至N集。
 */
function titleEpisodes(t) {
  var out = {};
  var m;
  if ((m = /S(\d{1,2})\s*E(\d{1,3})\s*(?:-|~|至|-E)\s*E?(\d{1,3})/i.exec(t))) {
    for (var a = +m[2]; a <= Math.min(+m[3], +m[2] + 300); a++) out[a] = 1;
  } else if ((m = /S\d{1,2}\s*E(\d{1,3})/i.exec(t))) {
    out[+m[1]] = 1;
  } else if ((m = /(?:更新|连载|更至)\s*(?:至)?\s*第?\s*(\d{1,3})\s*集?/.exec(t))) {
    /* 在更剧：更新至第N集 = 覆盖 1..N。必须放在「第N集」前面，
       否则只命中单个第N集 */
    for (var u = 1; u <= Math.min(+m[1], 300); u++) out[u] = 1;
  } else if ((m = /第\s*(\d{1,3})\s*集/.exec(t))) {
    out[+m[1]] = 1;
  } else if ((m = /(?:全|共)\s*(\d{1,3})\s*集/.exec(t))) {
    for (var k = 1; k <= Math.min(+m[1], 300); k++) out[k] = 1;
  } else if ((m = /[\[\(]\s*0?(\d{1,3})\s*[-~～]\s*0?(\d{1,3})\s*[\]\)]/.exec(t))) {
    /* 字幕组常见 [01-13] / (01-13) 数字范围 */
    for (var b = +m[1]; b <= Math.min(+m[2], +m[1] + 300); b++) out[b] = 1;
  }
  return out;
}

/** 从候选里抽出它覆盖的集号集合 */
function episodesOf(c) {
  var out = {};
  if (!c) return out;
  if (Array.isArray(c.episodes)) {
    c.episodes.forEach(function (n) { if (num(n)) out[n] = 1; });
  } else if (c.episode && typeof c.episode === 'object') {
    var from = num(c.episode.from), to = num(c.episode.to || from);
    if (from) for (var i = from; i <= Math.min(to, from + 200); i++) out[i] = 1;
  } else if (num(c.episode)) {
    out[c.episode] = 1;
  }
  /* 修复：上面没解析出集号（含 episode 空对象 from=0 的情况）时，
     统一回退到标题正则兜底，而不是直接返回空导致整剧被误判成电影。 */
  if (Object.keys(out).length === 0) {
    out = titleEpisodes(str(c.title || c.name));
  }
  return out;
}

function driveOf(c) {
  return str((c && (c.drive || c.brand || c.sink))).toLowerCase();
}

/* Quality is the primary selector for 4K candidates.  Source preference is
 * only a tie breaker inside the same known tier (or when both tiers are
 * unknown), so a verified high bitrate share cannot lose to a small 115 share.
 * Keep the tier calculation in searchlogic to avoid a second threshold table. */
function qualityOf(c, kind) {
  c = c || {};
  var explicit = Number(c.qualityTier);
  if (isFinite(explicit) && explicit >= 0) {
    return { tier: explicit, known: true, bitrate: num(c.bitrateMbps || c.videoBitrateMbps),
      size: num(c.probedPerEpisodeGB || c.perEpisodeGB || c.episodeSizeGB),
      verified: c.qualityVerified === true || c.probed === true };
  }
  var q = SearchLogic.qualityProfile(c, kind || 'series') || {};
  var tier = Number(q.tier);
  var bitrate = num(q.bitrateMbps || c.bitrateMbps || c.videoBitrateMbps);
  var size = num(q.sizeGB || c.probedPerEpisodeGB || c.perEpisodeGB || c.episodeSizeGB);
  return { tier: isFinite(tier) ? tier : -1, known: isFinite(tier) && tier >= 0,
    bitrate: bitrate, size: size, verified: q.verified === true || c.qualityVerified === true || c.probed === true };
}

function compareQuality(a, b) {
  a = a || { tier: -1, known: false };
  b = b || { tier: -1, known: false };
  if (a.known !== b.known) return a.known ? -1 : 1;
  if (a.known && b.known && a.tier !== b.tier) return b.tier - a.tier;
  /* Same tier: retain a deterministic preference for measured quality data,
   * then bitrate/size. These are only tie breakers and never cross tiers. */
  if (a.verified !== b.verified) return a.verified ? -1 : 1;
  if (a.bitrate > 0 && b.bitrate > 0 && a.bitrate !== b.bitrate) return b.bitrate - a.bitrate;
  if (a.size > 0 && b.size > 0 && a.size !== b.size) return b.size - a.size;
  return 0;
}

/**
 * 统筹决策：选出一组候选，让覆盖集数最多，且尽量单盘。
 * opts: { totalEpisodes, principalSink, preferSink, allowCrossDrive }
 */
function plan(candidates, opts) {
  opts = opts || {};
  var list = (candidates || []).filter(Boolean);
  var total = num(opts.totalEpisodes) || 0;
  var principal = canonicalDrive(opts.principalSink || opts.preferSink);
  var allowCross = opts.allowCrossDrive !== false;

  // 每条候选展开集号
  var items = list.map(function (c, i) {
    return { c: c, i: i, drive: canonicalDrive(driveOf(c)), eps: episodesOf(c), rank: num(c.rank) || 0,
      quality: qualityOf(c, opts.kind || 'series') };
  }).filter(function (x) { return Object.keys(x.eps).length > 0; });

  if (!items.length) {
    return { assignments: [], kept: 0, dropped: list.length, reasoning: '没有候选能解析出集号' };
  }

  // 质量档优先；仅在同档/未知档时按来源成本排序。
  items.sort(function (a, b) {
    var qc = compareQuality(a.quality, b.quality);
    if (qc) return qc;
    var pa = principal && a.drive === principal ? 1000 : 0;
    var pb = principal && b.drive === principal ? 1000 : 0;
    return (pb - pa) || (rankOfDrive(a.drive) - rankOfDrive(b.drive))
      || (b.rank - a.rank) || (Object.keys(b.eps).length - Object.keys(a.eps).length)
      || (a.i - b.i);
  });

  /* ------------------------------------------------------------------
   * 选源铁律（用户基础逻辑，硬约束，不可被「覆盖集数多」覆盖）：
 *   盘优先级 115 > magnet(磁力) > ed2k(电驴) > quark(夸克)。
   * 做法：按盘优先级「逐盘贪心」——
   *   高优先级盘先收，能收齐就不拆盘（铁律2）；
   *   高优先级盘收不齐的集，才落到下一盘补，最后才轮到夸克。
   * 同一集只在一个盘（铁律6），已覆盖的集绝不再下发。
   * 绝不允许低优先级盘因为候选多/覆盖广就反超高优先级盘。
   * ------------------------------------------------------------------ */
  /* v0.27.21：优先级表已提到模块作用域（唯一一份），这里只做「主盘提前」。 */
  var order = PRIORITY.slice();
  if (principal && order.indexOf(principal) >= 0) {
    order = [principal].concat(order.filter(function (d) { return d !== principal; }));
  }
  var presentDrives = {};
  items.forEach(function (x) { presentDrives[x.drive] = 1; });
  Object.keys(presentDrives).forEach(function (d) {
    if (order.indexOf(d) < 0) order.push(d);   /* 优先级表外的盘，兜底排在最后 */
  });
  if (allowCross === false) order = order.slice(0, 1);  /* 显式禁止跨盘时，只用最高优先级盘 */

  /* 质量档先分组，再在同档内按主盘/来源优先级贪心；高码率夸克
   * 可以胜过低码率 115，但同档仍保持 115 直存优先和整季少拆分。 */
  var orderRank = {};
  order.forEach(function (d, i) { orderRank[d] = i; });
  if (allowCross === false) {
    var top = items.slice().sort(function (a, b) {
      return compareQuality(a.quality, b.quality) || (orderRank[a.drive] - orderRank[b.drive]);
    })[0];
    order = top ? [top.drive] : order.slice(0, 1);
    orderRank = {};
    order.forEach(function (d, i) { orderRank[d] = i; });
  }
  items.sort(function (a, b) {
    var qc = compareQuality(a.quality, b.quality);
    if (qc) return qc;
    return (orderRank[a.drive] - orderRank[b.drive])
      || (Object.keys(b.eps).length - Object.keys(a.eps).length)
      || (b.rank - a.rank) || (a.i - b.i);
  });
  var chosen = [], covered = {}, perDrive = [], perDriveCount = {};
  items.forEach(function (x) {
    var fresh = Object.keys(x.eps).filter(function (n) { return !covered[n]; }).map(Number);
    if (!fresh.length) return;
    fresh.forEach(function (n) { covered[n] = 1; });
    chosen.push({ candidate: x.c, episodes: fresh, sink: x.drive });
    if (!perDriveCount[x.drive]) { perDrive.push(x.drive); perDriveCount[x.drive] = 0; }
    perDriveCount[x.drive] += fresh.length;
  });
  perDrive = perDrive.map(function (d) { return d + '(' + perDriveCount[d] + ')'; });

  var usedDrives = {};
  chosen.forEach(function (a) { usedDrives[a.sink] = 1; });
  var reasoning = [];
  if (Object.keys(usedDrives).length <= 1) {
    reasoning.push('铁律2：最高优先级盘 ' + Object.keys(usedDrives)[0] + ' 单盘收齐，不拆盘');
  } else {
    reasoning.push('按质量档优先、同档 115>磁力>电驴>夸克 逐盘补集：' + perDrive.join(' → '));
  }
  if (total) reasoning.push('已覆盖 ' + Object.keys(covered).length + '/' + total + ' 集');

  return {
    assignments: chosen,
    kept: chosen.length,
    dropped: list.length - chosen.length,
    coveredEpisodes: Object.keys(covered).map(Number).sort(function (a, b) { return a - b; }),
    coveredCount: Object.keys(covered).length,
    reasoning: reasoning.join('；'),
    version: VERSION
  };
}

/* ===========================================================================
 * v0.27.21 · orderForSweep：给「生产主干」（订阅巡检）用的分配顺序
 * ---------------------------------------------------------------------------
 * 只解决一件事：巡检原来按「召回顺序先到先得」，与「质量档优先、同档盘优先」
 * 的选源铁律不一致——同一部剧的缺集可能被低码率 115 先占掉，高码率候选反而没份。
 *
 * 这里只决定「谁先挑」，**不判能不能落**：
 *   4K 硬闸、黑名单、预筛、夸克 10GB 预检、探盘 pickEpisodes、磁力去重、动作上限
 *   全部仍在 subscriptions.js 里逐候选跑。高优先级候选被闸掉时它的集不会被登记，
 *   后面的盘照样能补（保留旧版 rescure 语义，不因排序而少收一集）。
 *
 * items: [{ drive, cover, idx, qualityTier, candidate }]（cover = 该候选能覆盖的缺集数，idx = 原始召回序）。
 * 返回：idx 数组，先按质量档，再按 [115 直存 → provider rank → QQ 标签 → 覆盖集数降序 → 原始召回序] 排序。
 * ==========================================================================*/
function orderForSweep(items) {
  var list = (items || []).map(function (x, i) {
    x = x || {};
    return {
      drive: str(x.drive || x.brand).toLowerCase(),
      cover: num(x.cover),
      idx: (x.idx == null ? i : Number(x.idx)),
      /* QQ remains an auxiliary preference within a provider tier. Direct 115
       * must stay ahead of QQ sourced magnet/ed2k/Quark candidates. */
      qq: x.qq === true || x.qq === 1,
      /* Wrapper fields may carry post-probe quality while candidate is the
       * original immutable share object; let the wrapper override it. */
      quality: qualityOf(Object.assign({}, x.candidate || {}, x), x.kind || 'series'),
      i: i
    };
  });
  list.sort(function (a, b) {
    /* Muse 2026-12-25：已探盘确认的 115 直存整包优先于磁力离线——磁力标题
     * 质量档再高也是未验证的离线任务（实测只下 3.89% 就标成功、反复死循环），
     * 115 同盘秒传且文件清单已验证。115 非 4K（tier<1）不享此优先，4K 闸照旧。 */
    var aMag = a.drive === 'magnet' || a.drive === 'ed2k';
    var bMag = b.drive === 'magnet' || b.drive === 'ed2k';
    var a115h = a.drive === '115' && a.quality.known && a.quality.tier >= 1;
    var b115h = b.drive === '115' && b.quality.known && b.quality.tier >= 1;
    if (a115h && bMag) return -1;
    if (b115h && aMag) return 1;
    var qc = compareQuality(a.quality, b.quality);
    if (qc) return qc;
    var ra = rankOfDrive(a.drive), rb = rankOfDrive(b.drive);
    var aDirect115 = ra === rankOfDrive('115'), bDirect115 = rb === rankOfDrive('115');
    if (aDirect115 !== bDirect115) return aDirect115 ? -1 : 1;
      if (ra !== rb) return ra - rb;                 /* provider 优先级高于 QQ 标签和覆盖数 */
      if (a.qq !== b.qq) return a.qq ? -1 : 1;       /* 同 provider 内 QQ 候选优先 */
    if (a.cover !== b.cover) return b.cover - a.cover;  /* 盘内：整包/覆盖多者先挑 */
    if (a.idx !== b.idx) return a.idx - b.idx;     /* 再按原始召回序，稳定、可复现 */
    return a.i - b.i;
  });
  return list.map(function (x) { return x.idx; });
}

module.exports = { VERSION: VERSION, plan: plan, orderForSweep: orderForSweep,
  PRIORITY: PRIORITY.slice(), rankOfDrive: rankOfDrive, episodesOf: episodesOf, driveOf: driveOf,
  qualityOf: qualityOf, compareQuality: compareQuality };
