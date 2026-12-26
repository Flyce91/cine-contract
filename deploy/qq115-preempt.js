'use strict';
/**
 * v0.31.36：夸克搬运中 QQ 115 并行抢占（纯逻辑层，不碰 IO / 网络 / state 文件）。
 *
 * 用户口径：夸克先到、正在往 115 搬时，QQ 群若出现同一集的 115 资源，只监听
 * QQ 的 115，立即并行转存；夸克不停作保险，等 115 回读确认落盘后才取消夸克。
 * 本模块只做判定与状态迁移，真正的转存/取消由 server.js 走现有链路执行。
 * 失败即回退旧行为：任何判定不满足都返回空/假，上层照旧走 10 分钟保护期。
 */

var VERSION = '0.31.36';
/* 同一 QQ 115 链接抢占失败后 24 小时内不再重试，避免每轮 sweep 反复投同一条。 */
var CLAIM_TTL_MS = 24 * 3600 * 1000;

function str(v) { return v == null ? '' : String(v); }
function uniqEps(list) {
  var out = [], seen = {};
  (Array.isArray(list) ? list : []).forEach(function (n) {
    n = Number(n);
    if (n > 0 && !seen[n]) { seen[n] = 1; out.push(n); }
  });
  return out.sort(function (a, b) { return a - b; });
}

/** 候选是不是「QQ 群来的 115」——抢占只认这一种，资源站/盘搜/磁力/夸克一律不算。 */
function isQq115Candidate(c) {
  if (!c || c._qq !== true) return false;
  return str(c.drive || c.brand).toLowerCase() === '115';
}

/**
 * 当前订阅可被抢占的集：夸克临时盘 + 搬运 pending 时 staging 里记的集号。
 * relayState 不是 pending（done/failed/空）或暂存盘不是夸克 → 空数组，行为与旧版一致。
 * 不看 10 分钟保护期：保护期内的放行与保护期后的收尾都走同一套判定。
 */
function preemptEpisodes(sub) {
  if (!sub || !sub.staging) return [];
  if (str(sub.staging.sink).toLowerCase() !== 'quark') return [];
  if (str(sub.relayState) !== 'pending') return [];
  return uniqEps(sub.staging.episodes);
}

/** 候选能否绕过 10 分钟保护期拿下这些集：QQ115 + 目标集与暂存集有交集。 */
function bypassEpisodes(sub, candidate, eps) {
  if (!isQq115Candidate(candidate)) return [];
  var held = {};
  preemptEpisodes(sub).forEach(function (n) { held[n] = 1; });
  return uniqEps(eps).filter(function (n) { return !!held[n]; });
}

/** 从文件名认集号（与 relay job.name / staging.fileNames 对齐用，认不出返回 0，不猜）。 */
function episodeFromName(name) {
  var s = str(name);
  var m = /[Ss]\d{1,2}[Ee](\d{1,4})/.exec(s);
  if (m) return Number(m[1]) || 0;
  m = /第\s*(\d{1,4})\s*[集話话]/.exec(s);
  if (m) return Number(m[1]) || 0;
  m = /(?:^|[^A-Za-z0-9])(?:EP|E)\s*(\d{1,4})(?![0-9])/i.exec(s);
  if (m) return Number(m[1]) || 0;
  m = /\[(\d{1,4})\]/.exec(s);
  if (m) return Number(m[1]) || 0;
  m = /^(\d{1,4})(?:\(\d+\))?\.[A-Za-z0-9]{2,5}$/.exec(s.trim());
  if (m) return Number(m[1]) || 0;
  return 0;
}

/**
 * 找该取消的夸克 relay 任务。匹配从严，匹配不到返回空（上层只记录、不乱取消）：
 *  - 任务必须 pending 且源盘夸克（from 缺失的老记录按 staging 口径放行到下一层判）；
 *  - 归属必须对得上：_subId 等于订阅 id，或 dstDir 与订阅目标目录后缀一致；
 *  - 集号必须对得上：文件名认出的集在目标集里，或文件名在 staging.fileNames 里
 *    且（认不出集号时目标集覆盖全部暂存集——整批顶替才敢按文件名取消）。
 */
function matchRelayJobs(jobs, opts) {
  opts = opts || {};
  var subId = str(opts.subId);
  var targets = uniqEps(opts.episodes);
  if (!targets.length) return [];
  var targetSet = {};
  targets.forEach(function (n) { targetSet[n] = 1; });
  var stagingEps = uniqEps(opts.stagingEpisodes);
  var coversAllStaging = stagingEps.length > 0
    && stagingEps.every(function (n) { return !!targetSet[n]; });
  var fileNames = {};
  (Array.isArray(opts.stagingFileNames) ? opts.stagingFileNames : []).forEach(function (n) {
    if (str(n)) fileNames[str(n)] = 1;
  });
  var relDir = str(opts.targetDir).replace(/^\/+|\/+$/g, '');
  return (Array.isArray(jobs) ? jobs : []).filter(function (j) {
    if (!j || j.state !== 'pending' || !j.id) return false;
    if (j.from && str(j.from).toLowerCase() !== 'quark') return false;
    var ownById = subId && str(j._subId) === subId;
    var dst = str(j.dstDir).replace(/\/+$/g, '');
    var ownByDir = !!relDir && (dst === relDir || dst.slice(-relDir.length - 1) === '/' + relDir);
    if (!ownById && !ownByDir) return false;
    var ep = episodeFromName(j.name);
    if (ep && targetSet[ep]) return true;
    if (j.name && fileNames[str(j.name)] && (!ep || targetSet[ep]) && coversAllStaging) return true;
    return false;
  });
}

/**
 * 115 是否已确认落盘（复用现有 save 口径，不发明新标准）：
 * ok 且非 pending、非 needsRelay、sink 为 115、verification.ok 且回读到真实文件。
 * 返回确认落盘的目标集；QUALITY_PARTIAL 时只认保留下来的文件集号。
 * 文件名认不出集号但回读确认有文件时，按动作的 onlyNames 约束认整批目标集。
 */
function confirmedEpisodes(result, planEps) {
  var targets = uniqEps(planEps);
  if (!targets.length || !result || !result.ok) return [];
  if (result.pending || result.needsRelay) return [];
  var sink = str(result.sink && (result.sink.brand || result.sink)).toLowerCase();
  if (sink && sink !== '115') return [];
  var ver = result.verification || null;
  if (ver && ver.ok !== true) return [];
  var files = (Array.isArray(result.files) && result.files.length)
    ? result.files
    : ((ver && Array.isArray(ver.matched)) ? ver.matched : []);
  if (!files.length) return [];
  if (result.quality && result.quality.code === 'QUALITY_PARTIAL') {
    var keptEps = {};
    files.forEach(function (f) {
      var ep = episodeFromName(f && (f.name || f));
      if (ep) keptEps[ep] = 1;
    });
    return targets.filter(function (n) { return !!keptEps[n]; });
  }
  var fileEps = {};
  var parsed = 0;
  files.forEach(function (f) {
    var ep = episodeFromName(f && (f.name || f));
    if (ep) { fileEps[ep] = 1; parsed++; }
  });
  if (!parsed) return targets.slice();
  return targets.filter(function (n) { return !!fileEps[n]; });
}

/** claim 键：订阅 + 集号 + 链接指纹（不存链接明文）。 */
function claimKey(subId, episodes, url) {
  var s = str(url);
  var h1 = 0x811c9dc5, h2 = 0x01000193;
  for (var i = 0; i < s.length; i++) {
    h1 = Math.imul(h1 ^ s.charCodeAt(i), 0x01000193) >>> 0;
    h2 = Math.imul(h2 + s.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  return str(subId) + '|' + uniqEps(episodes).join(',')
    + '|' + h1.toString(36) + h2.toString(36);
}

/** claim 是否还挡着重试（24 小时内尝试过同一链接就不再投，重启后靠持久化 claim 生效）。 */
function claimBlocks(claims, key, nowMs) {
  var rec = claims && key ? claims[key] : null;
  if (!rec) return false;
  var at = Date.parse(str(rec.at)) || Number(rec.atMs) || 0;
  if (!at) return false;
  return (Number(nowMs) || Date.now()) - at < CLAIM_TTL_MS;
}

/** 清掉过期 claim，防止 state 无限长；返回是否动过。 */
function pruneClaims(claims, nowMs) {
  if (!claims || typeof claims !== 'object') return false;
  var changed = false;
  var now = Number(nowMs) || Date.now();
  Object.keys(claims).forEach(function (k) {
    var rec = claims[k] || {};
    var at = Date.parse(str(rec.at)) || Number(rec.atMs) || 0;
    if (!at || now - at >= CLAIM_TTL_MS) { delete claims[k]; changed = true; }
  });
  return changed;
}

/**
 * 115 确认后把夸克任务标 superseded 并更新 staging（纯状态迁移，上层负责先调 cancel）。
 *  - 只标 cancelOkIds 里的 pending 任务为 superseded（终态：不算 pending、不算 failed）；
 *  - staging 只摘掉已确认且已取消（或本就没有任务在跑）的集，还有其他集未落盘绝不整清；
 *  - 全部摘完 → relayState='done' 并挂 cleanAt（48 小时后由既有清理删夸克副本，不立刻删）；
 *  - 取消失败的集保留在 staging、relayState 保持 pending，夸克照旧搬，重复落盘只记录不删。
 * opts: { episodes, cancelOkIds, cancelFailedIds, matchedIds, cleanAt }
 * 返回 { superseded:[ids], remainingEpisodes:[], relayState }
 */
function applySupersede(sub, jobs, opts) {
  opts = opts || {};
  var out = { superseded: [], remainingEpisodes: [], relayState: str(sub && sub.relayState) };
  if (!sub) return out;
  var okIds = {};
  (Array.isArray(opts.cancelOkIds) ? opts.cancelOkIds : []).forEach(function (id) { okIds[str(id)] = 1; });
  var failedIds = {};
  (Array.isArray(opts.cancelFailedIds) ? opts.cancelFailedIds : []).forEach(function (id) { failedIds[str(id)] = 1; });
  var matchedIds = {};
  (Array.isArray(opts.matchedIds) ? opts.matchedIds : []).forEach(function (id) { matchedIds[str(id)] = 1; });
  var confirmed = {};
  uniqEps(opts.episodes).forEach(function (n) { confirmed[n] = 1; });

  var cancelledEps = {};
  (Array.isArray(jobs) ? jobs : []).forEach(function (j) {
    if (!j || !okIds[str(j.id)] || j.state !== 'pending') return;
    j.state = 'superseded';
    j.error = '';
    j.supersededAt = str(opts.at) || new Date().toISOString();
    j.supersededBy = 'qq115-preempt';
    out.superseded.push(str(j.id));
    var ep = episodeFromName(j.name);
    if (ep) cancelledEps[ep] = 1;
  });

  if (sub.staging && str(sub.staging.sink).toLowerCase() === 'quark') {
    var before = uniqEps(sub.staging.episodes);
    /* 摘集条件：已确认落盘，且这一集的夸克任务已取消成功；
       整批匹配且全部取消成功时，文件名认不出集号的也一并摘。
       没有匹配到任何任务时不摘（源任务可能还没提交 copy，留给补搬对账收尾）。 */
    var allMatchedCancelled = Object.keys(matchedIds).length > 0
      && Object.keys(failedIds).length === 0
      && out.superseded.length >= Object.keys(matchedIds).length;
    var remaining = before.filter(function (n) {
      if (!confirmed[n]) return true;
      if (cancelledEps[n]) return false;
      if (allMatchedCancelled) return false;
      return true;
    });
    sub.staging.episodes = remaining;
    out.remainingEpisodes = remaining;
    if (!remaining.length && before.length) {
      sub.relayState = 'done';
      if (opts.cleanAt) sub.staging.cleanAt = str(opts.cleanAt);
    } else if (remaining.length) {
      sub.relayState = 'pending';
    }
    out.relayState = str(sub.relayState);
  }
  return out;
}

module.exports = {
  VERSION: VERSION,
  CLAIM_TTL_MS: CLAIM_TTL_MS,
  isQq115Candidate: isQq115Candidate,
  preemptEpisodes: preemptEpisodes,
  bypassEpisodes: bypassEpisodes,
  episodeFromName: episodeFromName,
  matchRelayJobs: matchRelayJobs,
  confirmedEpisodes: confirmedEpisodes,
  claimKey: claimKey,
  claimBlocks: claimBlocks,
  pruneClaims: pruneClaims,
  applySupersede: applySupersede
};
