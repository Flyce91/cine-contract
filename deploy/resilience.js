'use strict';
/* Muse 2026-12-25 二期：状态备份/fsync、115 熔断冷却判定、统一待办收件箱聚合。
 * 纯函数 + 同步文件小工具，零依赖，可单测（test_phase2_resilience.js）。
 * 设计边界：只做兜底与只读聚合，不改各队列处置逻辑、不放宽非 4K 铁律。 */
var fs = require('fs');
var path = require('path');

function str(v) { return v == null ? '' : String(v); }
function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }

/* ---------- fsync 原子写 ---------- */
function fsyncDir(dir) {
  try {
    var fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return true;
  } catch (e) { return false; } /* 某些 FS/平台不支持目录 fsync，尽力而为 */
}
function writeFileAtomicSync(file, content, mode) {
  var dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  var tmp = file + '.tmp-' + process.pid;
  var fd = fs.openSync(tmp, 'w', mode || 0o600);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd); /* tmp 内容先落盘，再 rename，防掉电后 rename 指向空文件 */
  } finally { fs.closeSync(fd); }
  if (mode) { try { fs.chmodSync(tmp, mode); } catch (e) {} }
  fs.renameSync(tmp, file);
  if (mode) { try { fs.chmodSync(file, mode); } catch (e) {} }
  fsyncDir(dir);
}

/* ---------- 备份轮转（节流） ---------- */
function stampOf(ms) {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
}
/* 是否该备份：强制 / 从未备过 / 距上次 > minIntervalMs / rev 跨 revStep 阈值。 */
function backupDue(opts, nowMs) {
  opts = opts || {};
  if (opts.force) return true;
  var lastAt = num(opts.lastAt), lastRev = num(opts.lastRev), rev = num(opts.rev);
  if (!lastAt) return true;
  if (nowMs - lastAt >= (num(opts.minIntervalMs) || 10 * 60 * 1000)) return true;
  var step = num(opts.revStep) || 200;
  if (rev > 0 && rev - lastRev >= step) return true;
  return false;
}
/* 写前把现行文件复制一份到 backupDir（0700/0600），只保留最近 keep 份同前缀备份。
 * 返回 {made, path, pruned, at, rev}；源文件不存在时 made=false，不报错。 */
function maybeBackupFile(opts) {
  opts = opts || {};
  var nowMs = num(opts.now) || Date.now();
  var out = { made: false, path: '', pruned: 0, at: num(opts.lastAt), rev: num(opts.lastRev) };
  if (!opts.file || !opts.backupDir) return out;
  if (!backupDue(opts, nowMs)) return out;
  var srcStat;
  try { srcStat = fs.statSync(opts.file); } catch (e) { return out; }
  if (!srcStat.isFile() || srcStat.size === 0) return out;
  fs.mkdirSync(opts.backupDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(opts.backupDir, 0o700); } catch (e) {}
  var prefix = str(opts.prefix || path.basename(opts.file).replace(/\.json$/, ''));
  var name = prefix + '-' + stampOf(nowMs) + '-rev' + (num(opts.rev) || 0) + '.json';
  var dest = path.join(opts.backupDir, name);
  if (fs.existsSync(dest)) dest = path.join(opts.backupDir,
    prefix + '-' + stampOf(nowMs) + '-' + nowMs + '-rev' + (num(opts.rev) || 0) + '.json');
  fs.copyFileSync(opts.file, dest);
  try { fs.chmodSync(dest, 0o600); } catch (e) {}
  try { var fd = fs.openSync(dest, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch (e) {}
  fsyncDir(opts.backupDir);
  /* 轮转：同前缀、按文件名（时间戳）排序，只留最近 keep 份 */
  var keep = Math.max(1, num(opts.keep) || 10);
  var mine = fs.readdirSync(opts.backupDir).filter(function (n) {
    return n.indexOf(prefix + '-') === 0 && /\.json$/.test(n);
  }).sort();
  while (mine.length > keep) {
    var old = mine.shift();
    try { fs.unlinkSync(path.join(opts.backupDir, old)); out.pruned++; } catch (e) {}
  }
  out.made = true; out.path = dest; out.at = nowMs; out.rev = num(opts.rev);
  return out;
}

/* ---------- 115 熔断冷却判定 ---------- */
var COOLDOWN_MS = { RATE_LIMITED: 30 * 60 * 1000, AUTH: 2 * 3600 * 1000 };
function cooldownMsFor(code) { return COOLDOWN_MS[str(code)] || 0; }
/* 是否应触发冷却：只认 RATE_LIMITED/AUTH；「任务已存在/已经转存过」(10008) 是已接收，
 * classifyFailure 会把 10008 归到 RATE_LIMITED，这里防误伤挡掉。 */
function shouldCooldown(code, message) {
  if (!cooldownMsFor(code)) return false;
  if (/10008|任务已存在|已经转存|已转存过/.test(str(message))) return false;
  return true;
}
/* cd: {code, reason, setAt, until}；credUpdatedAt: 115 凭据 updatedAt（ISO 或 ms）。
 * AUTH 冷却可被「冷却设置之后更新的凭据」解除；RATE_LIMITED 不受凭据更新影响。 */
function cooldownDecision(cd, nowMs, credUpdatedAt) {
  nowMs = num(nowMs) || Date.now();
  if (!cd || !num(cd.until)) return { active: false, expired: false, clearedByCredential: false };
  var credMs = typeof credUpdatedAt === 'number' ? credUpdatedAt : (Date.parse(str(credUpdatedAt)) || 0);
  if (str(cd.code) === 'AUTH' && credMs > num(cd.setAt)) {
    return { active: false, expired: false, clearedByCredential: true, until: num(cd.until), code: str(cd.code) };
  }
  if (nowMs >= num(cd.until)) {
    return { active: false, expired: true, clearedByCredential: false, until: num(cd.until), code: str(cd.code) };
  }
  return {
    active: true, expired: false, clearedByCredential: false,
    until: num(cd.until), code: str(cd.code), reason: str(cd.reason),
    remainingMs: num(cd.until) - nowMs
  };
}

/* ---------- 统一待办收件箱（只读聚合） ---------- */
function epFromName(name) {
  var m = /S\d{1,2}\s*E(\d{1,3})/i.exec(str(name)) || /第\s*(\d{1,3})\s*集/.exec(str(name));
  return m ? Number(m[1]) : 0;
}
function ageFields(atMs, nowMs) {
  var at = num(atMs);
  return {
    at: at ? new Date(at).toISOString() : '',
    ageMs: at ? Math.max(0, nowMs - at) : null,
    ageHours: at ? Math.round((nowMs - at) / 360000) / 10 : null
  };
}
function parseAt(v) {
  if (typeof v === 'number') return v > 0 ? v : 0;
  return Date.parse(str(v)) || 0;
}
/* input: {state, jobs, now, relayWindowMs, jobWindowMs, perTypeCap}
 * relay failed / jobs 历史量大，只收最近窗口内（默认 14 天）且按名去重保留最新；
 * 全量计数放在 counts 里，不丢信息。items 按等待时长降序（最久没人管的在前）。 */
function buildInbox(input) {
  input = input || {};
  var st = input.state || {};
  var nowMs = num(input.now) || Date.now();
  var relayWindow = num(input.relayWindowMs) || 14 * 24 * 3600 * 1000;
  var jobWindow = num(input.jobWindowMs) || 14 * 24 * 3600 * 1000;
  var cap = Math.max(1, num(input.perTypeCap) || 50);
  var items = [];
  var counts = {};
  function push(type, it) {
    counts[type] = (counts[type] || 0) + 1;
    items.push(Object.assign({ type: type }, it, ageFields(it._atMs, nowMs)));
    delete items[items.length - 1]._atMs;
  }
  var subTitle = {};
  (Array.isArray(st.subscriptions) ? st.subscriptions : []).forEach(function (s) {
    if (s && s.id != null) subTitle[str(s.id)] = str(s.title);
  });

  (Array.isArray(st.qualityPending) ? st.qualityPending : []).forEach(function (q) {
    if (!q) return;
    var eps = (Array.isArray(q.files) ? q.files : []).map(function (f) {
      return num(f && f.ep) || epFromName(f && f.name);
    }).filter(function (n) { return n > 0; });
    push('quality_pending', {
      id: str(q.key), title: subTitle[str(q.subId)] || str(q.title), episodes: eps.slice(0, 8),
      state: str(q.state || 'waiting'), attempts: num(q.attempts),
      detail: str(q.lastError).slice(0, 160),
      action: 'POST /api/quality/pending {key, action: recheck|confirm|refind|drop}',
      _atMs: parseAt(q.at) || parseAt(q.lastAt)
    });
  });

  var hires = (st.hiresPending && typeof st.hiresPending === 'object') ? st.hiresPending : {};
  Object.keys(hires).forEach(function (fp) {
    var h = hires[fp] || {};
    push('hires_pending', {
      id: fp, title: str(h.subTitle) || str(h.title),
      episodes: (Array.isArray(h.episodes) ? h.episodes : []).slice(0, 8),
      state: str(h.resolution || 'non4k'), detail: str(h.reason).slice(0, 160),
      action: 'POST /api/hires/pending {fingerprint, action: allow|dismiss}（allow 只放行一次）',
      _atMs: parseAt(h.at)
    });
  });

  (Array.isArray(st.wanted) ? st.wanted : []).forEach(function (w) {
    if (!w || (w.status !== 'needs_identity' && w.status !== 'waiting_identity')) return;
    push('wanted_' + w.status, {
      id: str(w.id), title: str(w.title || w.query), episodes: [],
      state: str(w.status), detail: str(w.lastError).slice(0, 160),
      candidates: Array.isArray(w.candidates) ? w.candidates.length : 0,
      action: '在 wanted 界面确认作品身份（同名候选不会自动选第一个）',
      _atMs: parseAt(w.createdAt) || parseAt(w.updatedAt)
    });
  });

  var relayAll = (Array.isArray(st.relayJobs) ? st.relayJobs : []).filter(function (j) {
    return j && j.state === 'failed';
  });
  counts.relay_failed_total = relayAll.length;
  var relayByName = {};
  relayAll.forEach(function (j) {
    var at = parseAt(j.at);
    if (!at || nowMs - at > relayWindow) return;
    var k = str(j.name) + '|' + str(j.dstDir);
    if (!relayByName[k] || at > relayByName[k]._atMs) {
      relayByName[k] = {
        id: str(j.id), title: str(j.name), episodes: [epFromName(j.name)].filter(Boolean),
        state: 'failed', detail: str(j.error).slice(0, 160),
        action: '查中转任务失败原因后重试补搬或手动处理（GET /api/relay/jobs）',
        _atMs: at
      };
    }
  });
  Object.keys(relayByName).forEach(function (k) { push('relay_failed', relayByName[k]); });

  (Array.isArray(input.jobs) ? input.jobs : []).forEach(function (j) {
    if (!j || (j.status !== 'interrupted' && j.status !== 'stalled')) return;
    var at = parseAt(j.updatedAt) || parseAt(j.createdAt);
    if (at && nowMs - at > jobWindow) { counts['job_' + j.status + '_old'] = (counts['job_' + j.status + '_old'] || 0) + 1; return; }
    push('job_' + j.status, {
      id: str(j.id), title: str(j.title), episodes: [],
      state: str(j.status), detail: str(j.error || j.detail).slice(0, 160),
      action: '凭原 req 重新提交该任务（任务中心）',
      _atMs: at
    });
  });

  (Array.isArray(st.subscriptions) ? st.subscriptions : []).forEach(function (s) {
    if (!s || num(s.requeueTries) < 6) return;
    if (!s.staging || !s.staging.sink || s.staging.sink === '115') return;
    push('requeue_gaveup', {
      id: str(s.id), title: str(s.title),
      episodes: (Array.isArray(s.staging.episodes) ? s.staging.episodes : []).slice(0, 8),
      state: 'gaveup', attempts: num(s.requeueTries),
      detail: '补搬连续失败 ' + num(s.requeueTries) + ' 次，临时副本保留在 ' + str(s.staging.sink),
      action: '人工检查 OpenList 中转任务或手动补搬，处理后重置 requeueTries',
      _atMs: parseAt(s.lastCheck) || parseAt(s.createdAt)
    });
  });

  /* Muse 2026-12-25 auto: 三方对账问题进收件箱（reconcile_*）。
   * 只收 humanNeeded 或持续异常，避免正常补搜中的缺口刷屏。 */
  (Array.isArray(st.subscriptions) ? st.subscriptions : []).forEach(function (s) {
    if (!s || !s.reconcileAudit) return;
    var ra = s.reconcileAudit;
    var reasons = Array.isArray(ra.reasons) ? ra.reasons : [];
    if (!ra.humanNeeded && !reasons.length) return;
    reasons.forEach(function (reason) {
      push('reconcile_' + str(reason || ra.status || 'unknown'), {
        id: str(s.id), title: str(s.title),
        episodes: (Array.isArray(ra.gaps) ? ra.gaps : []).slice(0, 8),
        state: str(ra.status), detail: ('权威 ' + (Number(ra.authorityTotal) || 0)
          + ' / 账面 ' + (Number(ra.collectedCount) || 0)
          + ' / 盘面 ' + (Number(ra.diskCount) || 0)
          + ' / 壳内独有 ' + ((ra.shellOnly || []).length)
          + ' / 重复 ' + ((ra.duplicateEps || []).length)).slice(0, 160),
        action: '影契已自动尝试修复仍未解决，请人工核对该订阅目录/权威集数',
        _atMs: parseAt(ra.at) || parseAt(s.lastCheck)
      });
    });
  });

  /* 每类封顶（保留等最久的），再全局按年龄降序 */
  var byType = {};
  items.forEach(function (it) { (byType[it.type] = byType[it.type] || []).push(it); });
  var capped = [];
  Object.keys(byType).forEach(function (t) {
    byType[t].sort(function (a, b) { return (b.ageMs || 0) - (a.ageMs || 0); });
    capped = capped.concat(byType[t].slice(0, cap));
  });
  capped.sort(function (a, b) { return (b.ageMs || 0) - (a.ageMs || 0); });
  return { generatedAt: new Date(nowMs).toISOString(), total: capped.length, counts: counts, items: capped };
}

module.exports = {
  writeFileAtomicSync: writeFileAtomicSync,
  fsyncDir: fsyncDir,
  backupDue: backupDue,
  maybeBackupFile: maybeBackupFile,
  cooldownMsFor: cooldownMsFor,
  shouldCooldown: shouldCooldown,
  cooldownDecision: cooldownDecision,
  buildInbox: buildInbox,
  COOLDOWN_MS: COOLDOWN_MS
};
