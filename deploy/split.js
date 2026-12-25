/* ============================================================================
 * 影契 · 整包拆集计划（纯逻辑，零网络零磁盘）   v0.25.0
 * ----------------------------------------------------------------------------
 * 规格见 02-源码-构建与设计/docs/14-整包拆集规格.md。
 * 本模块只做一件事：给定「包内条目 + 目标目录现有条目」，算出确定性的拆分计划。
 * 不执行任何移动/删除——执行在 server.js 走 OpenList /api/fs/move。
 * ========================================================================== */
'use strict';

var Ledger = require('./ledger.js');
var Probe = require('./probe.js');
var VERSION = require('./version.json').product;

function str(v) { return v === undefined || v === null ? '' : String(v); }

/* v0.27.27（铁律 1 补口）：拆集也是「往目标层落文件」，文件名显式标了非 4K 的一律不搬。
 * 只拦「明确写了非 4K」的条目；没标清晰度的照旧放行（包级由上游 4K 闸把关），不猜。 */
var HIRES_TAG = /(?:^|[^0-9])(?:2160p|4k)(?:[^0-9]|$)/i;
var NONHIRES_TAG = /(?:^|[^0-9])(?:1080p|1080i|720p|576p|540p|480p|360p)(?:[^0-9]|$)/i;

function isExplicitNonHires(name) {
  var n = str(name);
  return NONHIRES_TAG.test(n) && !HIRES_TAG.test(n);
}

/* 同集多版本选一个：2160p/4K 优先，其次体积，相等 mkv 优先（Muse 2026-12-25 auto）。 */
function hiresScore(name) {
  var n = str(name);
  if (/(?:^|[^0-9])(?:2160p|4k|uhd)(?:[^0-9]|$)/i.test(n)) return 2;
  if (NONHIRES_TAG.test(n)) return 0;
  return 1;
}
function betterPick(a, b) {
  var d = hiresScore(b.name) - hiresScore(a.name);
  if (d) return d > 0 ? b : a;
  if (a.size !== b.size) return a.size > b.size ? a : b;
  var aMkv = /\.mkv$/i.test(a.name);
  var bMkv = /\.mkv$/i.test(b.name);
  if (aMkv !== bMkv) return aMkv ? a : b;
  return a;
}

/**
 * @param {object} opts
 *   packageDir  包目录路径（仅用于回执）
 *   targetDir   目标目录路径（仅用于回执）
 *   packageEntries 包内 listDir 条目数组 [{name,is_dir,size}]
 *   targetEntries  目标目录 listDir 条目数组（用于幂等跳过）
 *   season      订阅季号（集号解析用）
 * @returns {{ok:true, packageDir, targetDir, moves, skippedExisting, excluded, leftover}}
 */
function planSplit(opts) {
  opts = opts || {};
  var season = Number(opts.season) || 0; var seasonMap = Array.isArray(opts.seasonMap) ? opts.seasonMap : null; /* Muse 2026-12-25 整剧 season=0 */
  var pkg = Array.isArray(opts.packageEntries) ? opts.packageEntries : [];
  var tgt = Array.isArray(opts.targetEntries) ? opts.targetEntries : [];

  /* 目标目录已有的集号：整集跳过，不覆盖、不重复搬运 */
  var existing = {};
  tgt.forEach(function (c) {
    if (!c || c.is_dir || !c.name) return;
    if (!Ledger.isReconVideo(c)) return;
    var e0 = Probe.episodeFromName(c.name, season, seasonMap);
    if (e0 > 0) existing[e0] = 1;
  });

  var bestByEp = {};
  var excluded = [];
  pkg.forEach(function (c) {
    if (!c || !str(c.name)) return;
    if (c.is_dir) { excluded.push({ name: c.name, reason: 'nested_dir' }); return; }
    if (!Ledger.isReconVideo(c)) { excluded.push({ name: c.name, reason: 'not_valid_video' }); return; }
    if (isExplicitNonHires(c.name)) { excluded.push({ name: c.name, reason: 'non_hires' }); return; }
    var ep = Probe.episodeFromName(c.name, season, seasonMap);
    if (!(ep > 0)) { excluded.push({ name: c.name, reason: 'ambiguous_episode' }); return; }
    if (existing[ep]) { excluded.push({ name: c.name, reason: 'episode_exists' }); return; }
    var cand = { name: c.name, episode: ep, size: Ledger.fileSizeBytes(c) };
    if (!bestByEp[ep]) bestByEp[ep] = cand;
    else {
      var keep = betterPick(bestByEp[ep], cand);
      var drop = keep === bestByEp[ep] ? cand : bestByEp[ep];
      bestByEp[ep] = keep;
      excluded.push({ name: drop.name, reason: 'duplicate_episode' });
    }
  });

  var moves = Object.keys(bestByEp).map(function (k) { return Number(k); })
    .sort(function (a, b) { return a - b; })
    .map(function (ep) { return bestByEp[ep]; });

  var skippedExisting = Object.keys(existing).map(function (k) { return Number(k); })
    .sort(function (a, b) { return a - b; });

  /* 壳内剩余 = 包条目总数 - 计划搬走数 */
  var leftover = pkg.length - moves.length;
  /* Muse 2026-12-25 auto: leftover 逐项分类。
   * 可删：广告/小文件/nfo字幕图片等非正片、与目标层已确认集重复的副本、壳内同集落选副本。
   * 保留审计：嵌套目录、集号不明正片、明确非4K正片（不放宽质量门、也不擅自删用户资源）。
   * 执行层删完可删项后必须回读壳为空才删壳。 */
  var sizeByName = {};
  pkg.forEach(function (c) { if (c && c.name) sizeByName[c.name] = Ledger.fileSizeBytes(c); });
  var JUNK_EXT = /\.(nfo|jpg|jpeg|png|gif|bmp|webp|txt|url|html?|srt|ass|ssa|vtt|md|json|xml|ini|lnk|exe|bat|sh)$/i;
  var VIDEO_EXT = /\.(mp4|mkv|avi|mov|m2ts|mts|ts|flv|wmv|rmvb|webm|m4v|mpg|mpeg|f4v)$/i;
  var leftoverItems = excluded.map(function (x) {
    var size = sizeByName[x.name] || 0, action = 'keep', kind = x.reason;
    if (x.reason === 'duplicate_episode' || x.reason === 'episode_exists') { action = 'delete'; kind = 'duplicate'; }
    else if (x.reason === 'not_valid_video') {
      if (JUNK_EXT.test(x.name)) { action = 'delete'; kind = /\.nfo$/i.test(x.name) ? 'nfo' : 'junk'; }
      else if (VIDEO_EXT.test(x.name) && size > 0 && size < Ledger.MIN_VIDEO_BYTES) { action = 'delete'; kind = 'ad_small_video'; }
      else if (!VIDEO_EXT.test(x.name) && size > 0 && size < 10 * 1024 * 1024) { action = 'delete'; kind = 'small_file'; }
      else kind = 'unknown_file';
    } else if (x.reason === 'nested_dir') kind = 'nested_dir';
    else if (x.reason === 'ambiguous_episode') kind = 'ambiguous';
    else if (x.reason === 'non_hires') kind = 'non4k_episode';
    return { name: x.name, reason: x.reason, kind: kind, action: action, size: size };
  });

  return {
    ok: true,
    packageDir: str(opts.packageDir),
    targetDir: str(opts.targetDir),
    moves: moves,
    skippedExisting: skippedExisting,
    excluded: excluded,
    leftover: leftover,
    leftoverItems: leftoverItems,
    deletableLeftover: leftoverItems.filter(function (x) { return x.action === 'delete'; }),
    keepLeftover: leftoverItems.filter(function (x) { return x.action !== 'delete'; })
  };
}

/**
 * 把待搬清单按每批上限切批（执行层专用）。
 * 原因：115 批量 move 一次几十个会被拖过超时（2026-11-20 实测 46 个 63s 无返回，
 * 6 个/批仅 1.6s），所以执行时按小批逐次下发。纯函数，保持原顺序、不丢条目。
 * size 非正或非法时整单一批（不切）。
 * @param {Array} names 文件名数组
 * @param {number} size 每批上限
 * @returns {Array<Array>}
 */
function planBatches(names, size) {
  var list = Array.isArray(names) ? names : [];
  var cap = Math.floor(Number(size));
  if (!(cap > 0)) return list.length ? [list] : [];
  var out = [];
  for (var i = 0; i < list.length; i += cap) out.push(list.slice(i, i + cap));
  return out;
}

module.exports = {
  VERSION: VERSION,
  planSplit: planSplit,
  planBatches: planBatches,
  isExplicitNonHires: isExplicitNonHires,
  _betterPick: betterPick
};
