/* ============================================================================
 * 影契 · 账本规则（Ledger Rules）   v0.24.3
 * ----------------------------------------------------------------------------
 * 这个模块只放「纯判断」，不碰网络、不碰磁盘，唯一目的是让规范里的判定条目
 * 可以被单测钉死（test_ledger_rules.js），而不是散落在 server.js 里靠人肉记。
 *
 * 现有条目：
 *   L2  有效集硬条件：真实视频扩展名 + ≥50MB（判空目录、jpg/nfo 引流文件不算）
 *   G3  一剧一目录：目录由 subscriptions.renderTarget 单源派生（不在本模块）
 *   L13 目录不存在 ≠ 回读失败：404 / "object not found" 判空账 0 集
 *       只有超时 / 网络类错误才允许保留原账。
 * ============================================================================ */
'use strict';

var VERSION = require('./version.json').product;

function str(v) { return v === undefined || v === null ? '' : String(v); }
function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }

/* ---- L2：有效集首关（视频白名单 + 体积门槛） ---- */
var VIDEO_RE = /\.(mp4|mkv|avi|mov|m2ts|mts|ts|flv|wmv|rmvb|webm|m4v|mpg|mpeg|f4v)$/i;
var MIN_VIDEO_BYTES = 50 * 1024 * 1024;

/**
 * 盘上文件是否算「有效集候选」。
 * @param {object} c OpenList listDir 的条目 { name, is_dir, size }
 * @returns {boolean}
 */
function isReconVideo(c) {
  if (!c) return false;
  if (c.is_dir) return false;
  if (!VIDEO_RE.test(str(c.name))) return false;
  var size = num(c.size) || num(c.sizeBytes) || num(c.size_bytes);
  return size >= MIN_VIDEO_BYTES;
}

function fileSizeBytes(c) {
  if (!c) return 0;
  return num(c.size) || num(c.sizeBytes) || num(c.size_bytes);
}

/* ---- L13：目录不存在类错误的统一判定 ---- */
var MISSING_PATTERNS = [
  /object not found/i,
  /\bnot found\b/i,
  /does not exist/i,
  /no such (file|directory|object)/i,
  /对象不存在/,
  /不存在/
];

/**
 * @param {object|null} payload  OpenList listDir 的返回体 { code, message, data }
 * @returns {boolean} true = 目录不存在（判空账）；false = 其它错误（可保留原账）
 */
function isMissingDir(payload) {
  if (!payload) return false;
  var code = Number(payload.code);
  if (code === 404) return true;
  var msg = str(payload.message);
  if (!msg) return false;
  for (var i = 0; i < MISSING_PATTERNS.length; i++) {
    if (MISSING_PATTERNS[i].test(msg)) return true;
  }
  return false;
}

/** L2 去重：同集多版本（4K + 1080p）只算 1 个集号，顺序按首次出现 */
function dedupeNumbers(arr) {
  var seen = {}, out = [];
  (arr || []).forEach(function (v) { var n = num(v); if (n > 0 && !seen[n]) { seen[n] = 1; out.push(n); } });
  return out;
}

/** 体积摘要：给审计用，回答「这 N 集到底多大」 */
function sizeSummary(sizes) {
  var arr = (sizes || []).filter(function (x) { return num(x) > 0; }).sort(function (a, b) { return a - b; });
  if (!arr.length) return null;
  return {
    count: arr.length,
    minBytes: arr[0],
    maxBytes: arr[arr.length - 1],
    medianBytes: arr[Math.floor(arr.length / 2)]
  };
}

function mb(bytes) { return Math.round(num(bytes) / 1048576 * 10) / 10; }

module.exports = {
  VERSION: VERSION,
  VIDEO_RE: VIDEO_RE,
  MIN_VIDEO_BYTES: MIN_VIDEO_BYTES,
  isReconVideo: isReconVideo,
  fileSizeBytes: fileSizeBytes,
  isMissingDir: isMissingDir,
  dedupeNumbers: dedupeNumbers,
  sizeSummary: sizeSummary,
  mb: mb
};
