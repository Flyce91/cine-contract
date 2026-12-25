/**
 * 影契 · 低码率版本升级替换（P1/P2）
 *
 * 这个模块只负责升级判定和替换事务编排。它不会因为文件体积大就把文件
 * 当成高画质：候选必须带真实探测证据（is4K=true，且有视频码率或体积/时长）。
 * 真实盘操作通过 adapter 注入，方便 115/CD2、OpenList 和单测共用同一套安全
 * 顺序。
 */
'use strict';

var fs = require('fs');
var path = require('path');

var VERSION = '0.31.29';
var VIDEO_RE = /\.(mp4|mkv|avi|mov|m2ts|mts|ts|flv|wmv|rmvb|webm|m4v|mpg|mpeg|f4v)$/i;

function str(v) { return v == null ? '' : String(v); }
function num(v) { var n = Number(v); return isFinite(n) && n > 0 ? n : 0; }
function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
function round(n, d) { var p = Math.pow(10, d || 2); return Math.round(Number(n || 0) * p) / p; }

function episodeOf(x) {
  if (!x) return 0;
  var n = Number(x.episode || x.ep || x.episodeNumber || 0);
  if (n > 0) return n;
  var s = str(x.name || x.path || x.title);
  var m = /(?:S\d{1,2}\s*)?E(\d{1,4})(?:\D|$)/i.exec(s)
    || /(?:第|Ep?\.?\s*)(\d{1,4})\s*(?:集|话)?/i.exec(s);
  return m ? Number(m[1]) || 0 : 0;
}

function identityKey(sub, ep) {
  sub = sub || {};
  var id = str(sub.id || sub.tmdbId || sub.doubanId || sub.title).trim().toLowerCase();
  var year = str(sub.year || '').slice(0, 4);
  var season = Number(sub.season || 0) || 0;
  return [id, year, 's' + season, 'e' + (Number(ep) || 0)].join('|');
}

function qualityTier(x) {
  x = x || {};
  var res = str(x.resolution || x.quality || '').toLowerCase();
  if (x.is4K === true || x.is4k === true || /2160|4k|uhd/.test(res)) return 4;
  if (/1440|2k/.test(res)) return 3;
  if (/1080|fhd/.test(res)) return 2;
  if (/720|hd/.test(res)) return 1;
  return 0;
}

function metricOf(x) {
  x = x || {};
  var probe = x.probe || x.media || {};
  var sizeBytes = num(x.sizeBytes || x.size || x.bytes || probe.sizeBytes || probe.size);
  var bitrateBps = num(x.videoBitrateBps || x.videoBitrate || x.bitrateBps || x.bitrate
    || probe.videoBitrateBps || probe.videoBitrate || probe.bit_rate);
  var durationSec = num(x.durationSec || x.duration || probe.durationSec || probe.duration);
  var effectiveBitrate = bitrateBps || (durationSec > 0 && sizeBytes > 0 ? sizeBytes * 8 / durationSec : 0);
  /* Only a successful media probe is authoritative.  A filename, a claimed
   * resolution, or a large byte count cannot satisfy the 4K hard gate. */
  var probeFailed = x.probeOk === false || (probe && probe.ok === false);
  var probeAuthoritative = !!(probe && probe.ok === true
    && (probe.method === 'ffprobe' || num(probe.videoBitrate) > 0 || num(probe.videoBitrateBps) > 0
      || num(probe.bitrate) > 0 || num(probe.durationSec) > 0));
  var probeOk = !probeFailed && probeAuthoritative;
  var degradedProbe = x.degraded === true || x.method === 'header'
    || (probe && (probe.degraded === true || probe.method === 'header'));
  var measuredFlag = !probeFailed && !degradedProbe && (x.probeOk === true || x.probed === true || x.qualityVerified === true
    || (x.measured === true && (x.width || x.height || x.is4K === true)));
  var verified = probeOk || measuredFlag;
  var trusted4k = probeOk
    ? (probe.is4K === true || (num(probe.width) >= 3600 && num(probe.height) >= 1200)
      || (num(probe.height) >= 2000 && num(probe.width) >= 2400))
    : (measuredFlag && x.is4K === true);
  var tier = verified ? qualityTier(Object.assign({}, x, probe, { is4K: trusted4k })) : 0;
  return {
    sizeBytes: sizeBytes, durationSec: durationSec, bitrateBps: bitrateBps,
    effectiveBitrate: effectiveBitrate, tier: tier, is4K: trusted4k === true,
    verified: verified,
    codec: str(x.videoCodec || x.codec || probe.videoCodec || probe.codec),
    resolution: str(x.resolution || probe.resolution || (probe.width && probe.height ? probe.width + 'x' + probe.height : ''))
  };
}

function metricLabel(m) {
  m = m || {};
  var bits = [];
  if (m.resolution) bits.push(m.resolution);
  if (m.bitrateBps) bits.push(round(m.bitrateBps / 1000000, 1) + 'Mbps');
  if (m.sizeBytes) bits.push(round(m.sizeBytes / 1073741824, 2) + 'GB');
  if (m.codec) bits.push(m.codec);
  return bits.join(' · ') || '无真实质量数据';
}

function compareQuality(oldItem, newItem, opts) {
  opts = opts || {};
  var minRatio = num(opts.minRatio) || 1.2;
  var sizeRatio = num(opts.sizeRatio) || 1.25;
  var oldM = metricOf(oldItem), newM = metricOf(newItem);
  var out = { ok: false, old: oldM, next: newM, reason: '', reasonCode: '' };
  if (!newM.verified) { out.reasonCode = 'NEW_UNVERIFIED'; out.reason = '候选没有真实媒体探测证据'; return out; }
  if (!newM.is4K) { out.reasonCode = 'NEW_NOT_4K'; out.reason = '候选真实分辨率未达到 4K'; return out; }
  if (!oldM.verified) { out.reasonCode = 'OLD_UNVERIFIED'; out.reason = '旧文件没有可用的真实媒体探测证据，先探测旧文件'; return out; }
  if (oldM.tier > newM.tier) { out.reasonCode = 'LOWER_TIER'; out.reason = '候选画质档低于现有文件'; return out; }
  if (!oldM.sizeBytes && !oldM.bitrateBps) { out.reasonCode = 'OLD_UNMEASURED'; out.reason = '旧文件缺少可比质量数据，先探测旧文件'; return out; }
  var ratio = 0, basis = '';
  if (oldM.effectiveBitrate > 0 && newM.effectiveBitrate > 0) { ratio = newM.effectiveBitrate / oldM.effectiveBitrate; basis = 'bitrate'; }
  else if (oldM.sizeBytes > 0 && newM.sizeBytes > 0) { ratio = newM.sizeBytes / oldM.sizeBytes; basis = 'size'; }
  if (!ratio || ratio < (basis === 'bitrate' ? minRatio : sizeRatio)) {
    out.reasonCode = 'NOT_SIGNIFICANTLY_BETTER'; out.reason = '质量提升不足（' + (basis || '无可比指标') + ' 比例 ' + (ratio ? round(ratio, 2) : '未知') + '）'; return out;
  }
  out.ok = true; out.reasonCode = 'BETTER_4K'; out.basis = basis; out.ratio = round(ratio, 3);
  out.reason = '真实 4K 且 ' + (basis === 'bitrate' ? '有效码率' : '文件体积') + '提升 ' + round((ratio - 1) * 100, 1) + '%';
  return out;
}

function bestCandidate(candidates, oldItem, opts) {
  var rows = (Array.isArray(candidates) ? candidates : []).map(function (c) {
    var cmp = compareQuality(oldItem, c, opts); return { candidate: c, compare: cmp, metric: cmp.next };
  }).filter(function (x) { return x.compare.ok; });
  rows.sort(function (a, b) {
    return (Number(b.compare.ratio) || 0) - (Number(a.compare.ratio) || 0)
      || (Number(b.metric.bitrateBps) || 0) - (Number(a.metric.bitrateBps) || 0)
      || (Number(b.metric.sizeBytes) || 0) - (Number(a.metric.sizeBytes) || 0);
  });
  return rows[0] || null;
}

function buildReport(opts) {
  opts = opts || {};
  var sub = opts.subscription || {};
  var oldFiles = Array.isArray(opts.existingFiles) ? opts.existingFiles : [];
  var candidates = Array.isArray(opts.candidates) ? opts.candidates : [];
  var oldByEp = {}, candByEp = {};
  oldFiles.forEach(function (f) { var ep = episodeOf(f); if (ep > 0) (oldByEp[ep] = oldByEp[ep] || []).push(f); });
  candidates.forEach(function (f) { var ep = episodeOf(f); if (ep > 0) (candByEp[ep] = candByEp[ep] || []).push(f); });
  var eps = Object.keys(oldByEp).concat(Object.keys(candByEp)).map(Number).filter(function (x, i, a) { return x > 0 && a.indexOf(x) === i; }).sort(function (a, b) { return a - b; });
  var rows = eps.map(function (ep) {
    var olds = oldByEp[ep] || [], oldItem = olds.slice().sort(function (a, b) { return metricOf(b).sizeBytes - metricOf(a).sizeBytes; })[0] || null;
    var cs = candByEp[ep] || [], best = oldItem ? bestCandidate(cs, oldItem, opts) : null, reasons = [];
    cs.forEach(function (c) { var cmp = oldItem ? compareQuality(oldItem, c, opts) : { ok: false, reason: '缺少旧文件，无法确认升级收益', reasonCode: 'NO_OLD' }; if (!cmp.ok) reasons.push({ name: str(c.name || c.path), reason: cmp.reason, reasonCode: cmp.reasonCode, quality: metricLabel(cmp.next) }); });
    return { episode: ep, identity: identityKey(sub, ep), current: oldItem ? { name: str(oldItem.name || oldItem.path), quality: metricLabel(metricOf(oldItem)) } : null,
      candidate: best ? { name: str(best.candidate.name || best.candidate.path), quality: metricLabel(best.metric), ratio: best.compare.ratio, item: clone(best.candidate) } : null,
      canUpgrade: !!best, reasons: reasons };
  });
  return { ok: true, version: VERSION, subscriptionId: str(sub.id), title: str(sub.title), season: Number(sub.season) || 0,
    generatedAt: new Date().toISOString(), totalEpisodes: rows.length, upgradeable: rows.filter(function (r) { return r.canUpgrade; }).length, rows: rows };
}

function capacityCheck(opts) {
  opts = opts || {};
  var need = num(opts.needBytes), free = num(opts.freeBytes), used = num(opts.usedBytes), cap = num(opts.capBytes);
  if (free > 0) return { ok: need <= free, source: 'platform', needBytes: need, freeBytes: free, reason: need <= free ? '平台剩余容量足够' : '平台剩余容量不足' };
  if (cap > 0) { var ok = used + need <= cap; return { ok: ok || opts.strict !== true, source: 'ledger', needBytes: need, usedBytes: used, capBytes: cap, warning: !ok, reason: ok ? '账本安全上限足够' : (opts.strict === true ? '超过账本安全上限' : '超过账本安全上限，按非严格模式放行') }; }
  return { ok: opts.allowUnknown !== false, source: 'unknown', needBytes: need, reason: '平台与账本均未提供容量数据，保守提示后继续' };
}

function safeName(s) { return str(s).replace(/[<>:"/\\|?*]/g, '_').slice(0, 180) || ('upgrade-' + Date.now()); }

async function replaceOne(opts) {
  opts = opts || {};
  var a = opts.adapter || {}, oldPath = str(opts.oldPath), candidatePath = str(opts.candidatePath), targetPath = str(opts.targetPath || oldPath);
  if (!oldPath || !candidatePath || !targetPath) throw new Error('缺少旧文件、候选文件或目标路径');
  if (typeof a.stat !== 'function' || typeof a.move !== 'function' || typeof a.verify !== 'function') throw new Error('替换适配器缺少 stat/move/verify');
  var old = await a.stat(oldPath), cand = await a.stat(candidatePath);
  if (!old || !old.ok) throw new Error('旧文件回读失败，停止替换');
  if (!cand || !cand.ok) throw new Error('候选文件回读失败，停止替换');
  var cmp = compareQuality(Object.assign({}, old, opts.oldQuality || {}), Object.assign({}, cand, opts.newQuality || opts.candidate || {}), opts);
  if (!cmp.ok) return { ok: false, skipped: true, reason: cmp.reason, reasonCode: cmp.reasonCode, compare: cmp };
  var cap = capacityCheck({ needBytes: cand.sizeBytes || cand.size, freeBytes: opts.freeBytes, usedBytes: opts.usedBytes, capBytes: opts.capBytes, strict: opts.strictCapacity, allowUnknown: true });
  if (!cap.ok) return { ok: false, skipped: true, reason: cap.reason, reasonCode: 'CAPACITY', capacity: cap };
  var dir = str(opts.targetDir || path.posix.dirname(targetPath)), stem = safeName(path.posix.basename(targetPath)), token = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  var staged = dir.replace(/\/$/, '') + '/.__cine_upgrade_' + token + '__' + stem, backup = oldPath + '.__cine_old_' + token;
  var journal = { state: 'preparing', oldPath: oldPath, candidatePath: candidatePath, targetPath: targetPath, staged: staged, backup: backup, startedAt: new Date().toISOString() };
  if (typeof a.saveJournal === 'function') await a.saveJournal(journal);
  var oldMoved = false, promoted = false;
  try {
    await a.move(candidatePath, staged);
    if (!(await a.verify(staged, Object.assign({}, cand, opts.newQuality || opts.candidate || {})))) throw new Error('候选临时文件回读/质量验证失败');
    journal.state = 'staged'; if (typeof a.saveJournal === 'function') await a.saveJournal(journal);
    await a.move(oldPath, backup); oldMoved = true; journal.state = 'backed-up'; if (typeof a.saveJournal === 'function') await a.saveJournal(journal);
    await a.move(staged, targetPath); promoted = true; journal.state = 'promoted'; if (typeof a.saveJournal === 'function') await a.saveJournal(journal);
    if (!(await a.verify(targetPath, Object.assign({}, cand, opts.newQuality || opts.candidate || {})))) throw new Error('新文件目标路径回读/质量验证失败');
    await a.remove(backup); journal.state = 'committed'; journal.committedAt = new Date().toISOString(); if (typeof a.saveJournal === 'function') await a.saveJournal(journal);
    return { ok: true, committed: true, compare: cmp, capacity: cap, journal: journal };
  } catch (e) {
    var rollback = { attempted: false, ok: false };
    try {
      rollback.attempted = true;
      /* Before the old file is moved, the target is still the user's good
       * file and must never be removed during rollback. */
      if (promoted && typeof a.exists === 'function' && await a.exists(targetPath)) await a.remove(targetPath);
      if (oldMoved && typeof a.exists === 'function' && await a.exists(backup)) { await a.move(backup, oldPath); rollback.ok = true; }
      if (typeof a.exists === 'function' && await a.exists(staged)) await a.remove(staged);
      if (!oldMoved) rollback.ok = true;
    } catch (re) { rollback.error = str(re && re.message || re); }
    journal.state = rollback.ok ? 'rolled-back' : 'rollback-pending'; journal.error = str(e && e.message || e); journal.rollback = rollback; if (typeof a.saveJournal === 'function') await a.saveJournal(journal);
    return { ok: false, committed: false, error: str(e && e.message || e), rollback: rollback, journal: journal };
  }
}

function createLocalAdapter() {
  function stat(p) { try { var s = fs.statSync(p); return { ok: s.isFile(), sizeBytes: s.size, path: p }; } catch (e) { return { ok: false, error: str(e && e.message || e) }; } }
  function exists(p) { try { return fs.existsSync(p); } catch (e) { return false; } }
  return { stat: async function (p) { return stat(p); }, exists: async function (p) { return exists(p); }, move: async function (a, b) { fs.mkdirSync(path.dirname(b), { recursive: true }); fs.renameSync(a, b); return true; }, remove: async function (p) { try { fs.unlinkSync(p); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; } return true; }, verify: async function (p, expected) { var s = stat(p); return !!(s.ok && (!expected || !expected.sizeBytes || s.sizeBytes >= Number(expected.sizeBytes))); } };
}

/* Recover an interrupted replacement after a service restart.  Recovery is
 * deliberately conservative: it never deletes the old backup until the
 * promoted target passes the same verification used by replaceOne.  Calling
 * it repeatedly is safe; a committed journal is treated as a no-op and an
 * already verified target is simply finalized. */
async function recoverOne(opts) {
  opts = opts || {};
  var j = opts.journal || {}, a = opts.adapter || {};
  if (!j || !j.state || j.state === 'committed' || j.state === 'rolled-back') {
    return { ok: true, state: j.state || 'none', action: 'noop', journal: j };
  }
  if (typeof a.stat !== 'function' || typeof a.exists !== 'function' || typeof a.move !== 'function' || typeof a.verify !== 'function') {
    throw new Error('恢复适配器缺少 stat/exists/move/verify');
  }
  var oldPath = str(j.oldPath), staged = str(j.staged), backup = str(j.backup), target = str(j.targetPath || oldPath);
  if (!oldPath || !staged || !backup || !target) return { ok: false, pending: true, reason: 'journal 路径不完整', journal: j };
  if (j.oldQuality && j.newQuality) {
    var journalCompare = compareQuality(j.oldQuality, j.newQuality, opts);
    if (!journalCompare.ok) return { ok: false, pending: true, action: 'quality-review', reason: journalCompare.reason || 'journal 中的升级证据已不满足', journal: j, compare: journalCompare };
  }
  var expected = opts.expected || j.newQuality || j.candidate || {};
  var hasTarget = await a.exists(target), hasOld = await a.exists(oldPath), hasStaged = await a.exists(staged), hasBackup = await a.exists(backup);
  var verifyTarget = hasTarget ? await a.verify(target, expected) : false;
  var verifyStaged = hasStaged ? await a.verify(staged, expected) : false;

  /* If promotion completed before the crash, finalizing the verified target
   * is safe.  The backup is the old file and can be removed only now. */
  if (verifyTarget && hasBackup && j.state === 'promoted') {
    await a.remove(backup);
    j.state = 'committed'; j.committedAt = new Date().toISOString();
    if (typeof a.saveJournal === 'function') await a.saveJournal(j);
    return { ok: true, committed: true, action: 'finalized', journal: j };
  }
  if (verifyTarget && !hasBackup && j.state === 'promoted') {
    j.state = 'committed'; j.committedAt = new Date().toISOString();
    if (typeof a.saveJournal === 'function') await a.saveJournal(j);
    return { ok: true, committed: true, action: 'already-promoted', journal: j };
  }

  /* A staged candidate plus an old backup is the only state we resume
   * automatically.  Without an explicit resume flag we only report the
   * pending journal so the UI can ask the user. */
  if (hasStaged && hasBackup) {
    if (hasTarget && !verifyTarget) return { ok: false, pending: true, action: 'manual-review', reason: '目标路径已有未通过验证的文件，未覆盖', journal: j };
    if (opts.action === 'rollback') {
      if (hasOld) return { ok: false, pending: true, action: 'manual-review', reason: '旧文件仍在目标路径，未自动移动备份', journal: j };
      await a.move(backup, oldPath);
      j.state = 'rolled-back'; j.rolledBackAt = new Date().toISOString();
      if (typeof a.saveJournal === 'function') await a.saveJournal(j);
      return { ok: true, rolledBack: true, action: 'rolled-back', journal: j };
    }
    if (opts.action !== 'resume') return { ok: false, pending: true, action: 'awaiting-confirmation', reason: '候选已暂存，等待确认继续或回滚', journal: j };
    if (!verifyStaged) return { ok: false, pending: true, action: 'unsafe-candidate', reason: '暂存候选回读验证失败，保留旧备份', journal: j };
    await a.move(staged, target);
    if (!(await a.verify(target, expected))) {
      /* Do not remove the target or backup here.  Keeping both gives the
       * operator a safe manual recovery path and avoids destructive guesses. */
      j.state = 'rollback-pending'; j.error = '恢复后目标回读验证失败';
      if (typeof a.saveJournal === 'function') await a.saveJournal(j);
      return { ok: false, pending: true, action: 'rollback-pending', reason: j.error, journal: j };
    }
    await a.remove(backup);
    j.state = 'committed'; j.committedAt = new Date().toISOString();
    if (typeof a.saveJournal === 'function') await a.saveJournal(j);
    return { ok: true, committed: true, action: 'resumed', journal: j };
  }

  /* A crash in the staged state leaves the good old file at oldPath and the
   * candidate under staged, with no backup yet. Never call that committed
   * merely because the old file happens to satisfy a size check. */
  if (hasStaged && hasOld && !hasBackup) {
    if (opts.action === 'rollback') {
      await a.remove(staged);
      j.state = 'rolled-back'; j.rolledBackAt = new Date().toISOString();
      if (typeof a.saveJournal === 'function') await a.saveJournal(j);
      return { ok: true, rolledBack: true, action: 'discarded-staged', journal: j };
    }
    return { ok: false, pending: true, action: 'awaiting-confirmation', reason: '候选已暂存但旧文件尚未备份，等待继续或回滚', journal: j };
  }

  /* If the old backup exists but the staged file vanished, restoring the old
   * file is safe and idempotent.  Never delete a target that failed verify. */
  if (hasBackup && !hasStaged && !hasTarget) {
    if (opts.action !== 'rollback') return { ok: false, pending: true, action: 'awaiting-rollback', reason: '旧文件备份仍在，等待确认回滚', journal: j };
    if (!hasOld) await a.move(backup, oldPath);
    j.state = 'rolled-back'; j.rolledBackAt = new Date().toISOString();
    if (typeof a.saveJournal === 'function') await a.saveJournal(j);
    return { ok: true, rolledBack: true, action: 'rolled-back', journal: j };
  }
  return { ok: false, pending: true, action: 'manual-review', reason: 'journal 与盘上文件状态不一致，未做破坏性操作', journal: j,
    files: { target: hasTarget, old: hasOld, staged: hasStaged, backup: hasBackup } };
}

module.exports = { VERSION: VERSION, VIDEO_RE: VIDEO_RE, episodeOf: episodeOf, identityKey: identityKey, qualityTier: qualityTier, metricOf: metricOf, metricLabel: metricLabel, compareQuality: compareQuality, bestCandidate: bestCandidate, buildReport: buildReport, capacityCheck: capacityCheck, replaceOne: replaceOne, recoverOne: recoverOne, createLocalAdapter: createLocalAdapter };
