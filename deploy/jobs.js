/**
 * 影契 CineContract · 异步任务中心  v0.1.0
 * ---------------------------------------------------------------------------
 * 解决「提交后必须盯着等结果」的问题：作品获取/订阅提交后立即返回任务 id，
 * 后台执行召回→选源→落盘，用户可直接退出，稍后用任务 id 查进度与结果。
 *
 * 任务态：queued → running → succeeded / failed（partial 表示部分成功）。
 * 内存表 + jobs.json 持久化：重启后 running 任务如实标记 interrupted，不伪造结果。
 *
 * v0.28.5（第 5 批 5A/5C）：
 *   ① stalled 态：running/queued 超过阈值没有进度更新，由 server.js 看门狗标记为「疑似卡死」，
 *      不再永远挂在 running 上；任务若其实还在跑，完成时会自动改回 succeeded。
 *   ② req 字段：把提交参数（片名/类型/季/tmdbId/父目录/起始集…）随任务一起落盘，
 *      任务失败或中断后可直接重提，不用重新搜一遍。老任务没有该字段，前端只是不显示重试按钮。
 *
 * v0.28.6（第 6 批 6A/6B）：修「任务被重启掐死、磁盘却说还在跑」——
 *   ① init 把 running/queued 改 interrupted 后【立刻落盘】。旧版只改内存不落盘，
 *      jobs.json 上永远留着 running，重启多少次都是同一份假象，磁盘/内存两套说法。
 *   ② 新增 markRunningInterrupted(reason)：进程收到 SIGTERM/SIGINT（docker stop/restart/
 *      compose 重建）时主动收尾，如实标记中断并落盘，不再等下次启动去猜。
 *   ③ 新增 initInterrupted()：把本次启动被判定中断的任务明细（标题/中断时进度/已跑分钟）
 *      交给 server.js，启动审计里能点名到具体是哪个任务白跑了。
 * ==========================================================================*/
'use strict';

var fs = require('fs');
var path = require('path');

var VERSION = '0.1.0';
var MAX_JOBS_KEEP = 200;

var Jobs = {
  dataFile: '',
  store: new Map(),
  seq: 0,
  initialized: false,
  initInterrupted: []   /* v0.28.6：本次启动被判定中断的任务明细，供启动审计点名 */
};

function ts() { return new Date().toISOString(); }
function genId() {
  Jobs.seq += 1;
  return 'job-' + Date.now().toString(36) + '-' + Jobs.seq;
}

function sorted(store) {
  return Array.from(store.values()).sort(function (a, b) {
    if (a.createdAt === b.createdAt) return String(b.id).localeCompare(String(a.id));
    return a.createdAt < b.createdAt ? 1 : -1;
  });
}
function snapshotObject(obj) {
  var before = {};
  Object.keys(obj).forEach(function (k) { before[k] = obj[k]; });
  return before;
}
function restoreObject(obj, before) {
  Object.keys(obj).forEach(function (k) { delete obj[k]; });
  Object.keys(before).forEach(function (k) { obj[k] = before[k]; });
}
function cloneValue(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
/* Muse 2026-12-25 二期（轻量版）：jobs.json 写前节流备份到同目录 backups/（0700/0600，
 * 保留 5 份，距上次 >10 分钟才备）+ tmp fsync + rename 后目录 fsync。备份失败不阻断写账。 */
var lastJobsBackupAt = 0;
function maybeBackupJobs(dataFile) {
  try {
    if (Date.now() - lastJobsBackupAt < 10 * 60 * 1000 && lastJobsBackupAt) return;
    var st = fs.statSync(dataFile);
    if (!st.isFile() || !st.size) return;
    var dir = path.join(path.dirname(dataFile), 'backups');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch (e) {}
    var stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
    var dest = path.join(dir, 'jobs-' + stamp + '.json');
    if (!fs.existsSync(dest)) {
      fs.copyFileSync(dataFile, dest);
      try { fs.chmodSync(dest, 0o600); } catch (e) {}
    }
    var mine = fs.readdirSync(dir).filter(function (n) { return n.indexOf('jobs-') === 0; }).sort();
    while (mine.length > 5) { try { fs.unlinkSync(path.join(dir, mine.shift())); } catch (e) { break; } }
    lastJobsBackupAt = Date.now();
  } catch (e) { /* 备份是兜底，失败不阻断任务账本写入 */ }
}
function persist(store, dataFile) {
  if (!store) {
    if (!Jobs.initialized || !Jobs.dataFile) {
      var initErr = new Error('Jobs.init 必须成功后才能写任务账本');
      initErr.code = 'JOBS_NOT_INITIALIZED'; throw initErr;
    }
    store = Jobs.store; dataFile = Jobs.dataFile;
  }
  try {
    var all = sorted(store);
    var keep = all.filter(function (j) { return (j.req && j.req.wantedId)
      || ['new', 'queued', 'running', 'interrupted', 'stalled', 'partial', 'accepted',
        'pending', 'pending_verify', 'waiting', 'submitted', 'verifying'].indexOf(j.status) >= 0; });
    var kept = new Set(keep.map(function (j) { return j.id; }));
    var arr = keep.concat(all.filter(function (j) { return !kept.has(j.id); }).slice(0, MAX_JOBS_KEEP));
    maybeBackupJobs(dataFile); /* Muse 2026-12-25 二期 */
    var tmp = dataFile + '.tmp';
    var fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(arr, null, 1)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(tmp, dataFile);
    try { fs.chmodSync(dataFile, 0o600); } catch (e) {}
    try {
      var dfd = fs.openSync(path.dirname(dataFile), 'r');
      try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
    } catch (e) { /* 目录 fsync 不支持时忽略 */ }
  } catch (e) { e.code = e.code || 'JOBS_PERSIST_FAILED'; throw e; }
}

function init(dataDir) {
  var dataFile = path.resolve(dataDir || '.', 'jobs.json');
  if (Jobs.initialized) {
    if (Jobs.dataFile !== dataFile) {
      var pathErr = new Error('任务账本已经初始化，不能切换 dataDir');
      pathErr.code = 'JOBS_ALREADY_INITIALIZED'; throw pathErr;
    }
    return;
  }
  var changed = false, raw = [], store = new Map(), seq = 0, interrupted = [];
  try {
    raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
  if (!Array.isArray(raw)) {
    var shapeErr = new Error('jobs.json 结构无效：预期任务数组，已停止写入以保护原账本');
    shapeErr.code = 'JOBS_SHAPE_INVALID'; throw shapeErr;
  }
  raw.forEach(function (j) {
      if (!j || typeof j !== 'object' || Array.isArray(j) || !j.id || store.has(j.id)) {
        var entryErr = new Error('jobs.json 包含无效任务或重复 id，已停止写入以保护原账本');
        entryErr.code = 'JOBS_SHAPE_INVALID'; throw entryErr;
      }
        if (j.status === 'queued' || j.status === 'running') {
          /* v0.28.6：旧版只改内存、不落盘 —— jobs.json 上永远残留 running，
           * 磁盘与内存两套说法，外部工具/备份看到的就是「还在跑」的假象。 */
          var tLast = Date.parse(j.updatedAt || j.createdAt || '') || 0;
          var mins = tLast ? Math.max(0, Math.round((Date.now() - tLast) / 60000)) : null;
          j.status = 'interrupted';
          j.error = j.error || '服务重启，任务中断（未完成落盘，可重新提交）';
          j.updatedAt = ts();
          interrupted.push({
            id: j.id, title: j.title || '', detail: j.detail || '',
            elapsedMin: mins, createdAt: j.createdAt || ''
          });
          changed = true;
        }
        store.set(j.id, j);
        var m = /-(\d+)$/.exec(j.id);
        if (m) seq = Math.max(seq, Number(m[1]));
  });
  /* Stage all startup changes: failed recovery persistence must not leave a
   * falsely initialized singleton or duplicate interrupted-history entries. */
  if (changed) persist(store, dataFile);
  Jobs.store = store; Jobs.seq = seq; Jobs.initInterrupted = interrupted;
  Jobs.dataFile = dataFile; Jobs.initialized = true;
}

/* v0.28.6：进程要退出时主动收尾。
 * docker stop / restart / compose 重建时 node 默认直接死掉，在跑任务连一句「我中断了」都留不下；
 * 收尾必须是同步写盘（docker stop 只给 10 秒，异步可能来不及，随后就被 SIGKILL）。 */
function markRunningInterrupted(reason) {
  var arr = [], before = [], nowIso = ts();
    Jobs.store.forEach(function (j) {
      if (!j || (j.status !== 'running' && j.status !== 'queued')) return;
      before.push({ job: j, state: snapshotObject(j) });
      var tLast = Date.parse(j.updatedAt || j.createdAt || '') || 0;
      var mins = tLast ? Math.max(0, Math.round((Date.now() - tLast) / 60000)) : null;
      j.status = 'interrupted';
      j.error = reason || '服务停止，任务中断（未完成落盘，可重新提交）';
      j.updatedAt = nowIso;
      arr.push({ id: j.id, title: j.title || '', detail: j.detail || '', elapsedMin: mins });
    });
  if (before.length) {
    try { persist(); }
    catch (e) { before.forEach(function (b) { restoreObject(b.job, b.state); }); throw e; }
  }
  return arr;
}

function initInterrupted() { return Jobs.initInterrupted.slice(); }

function create(meta) {
  meta = meta || {};
  var job = {
    id: genId(),
    type: meta.type || 'acquire',
    title: meta.title || '',
    req: meta.req ? cloneValue(meta.req) : null,   /* 提交后不持有调用方可变参数引用 */
    status: 'queued',
    detail: '',
    steps: [],
    result: null,
    error: '',
    createdAt: ts(),
    updatedAt: ts()
  };
  Jobs.store.set(job.id, job);
  try { persist(); } catch (e) { Jobs.store.delete(job.id); throw e; }
  return job;
}

function get(id) { return Jobs.store.get(id) || null; }

function list(limit) {
  var arr = sorted(Jobs.store);
  return arr.slice(0, limit || MAX_JOBS_KEEP);
}

function update(id, patch) {
  var job = Jobs.store.get(id);
  if (!job) return null;
  var before = snapshotObject(job), prepared = {};
  Object.keys(patch || {}).forEach(function (k) { prepared[k] = cloneValue(patch[k]); });
  Object.keys(prepared).forEach(function (k) { job[k] = prepared[k]; });
  job.updatedAt = ts();
  try { persist(); } catch (e) { restoreObject(job, before); throw e; }
  return job;
}

function remove(id) {
  var before = Jobs.store.get(id);
  var ok = Jobs.store.delete(id);
  try { persist(); } catch (e) { if (before) Jobs.store.set(id, before); throw e; }
  return ok;
}

module.exports = {
  VERSION: VERSION,
  init: init,
  initInterrupted: initInterrupted,
  markRunningInterrupted: markRunningInterrupted,
  create: create,
  get: get,
  list: list,
  update: update,
  remove: remove
};
