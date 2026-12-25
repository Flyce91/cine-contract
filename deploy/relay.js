/**
 * 影契 CineContract · 跨盘中转引擎 (v0.20.0，零依赖 / Node >= 18)
 * ----------------------------------------------------------------------------
 * 目的：把「已落进夸克 / 阿里」的资源搬到 115，不需要人工在两个网页间倒腾。
 *
 * 技术路线（2026-11-17 真机验证）：
 *   OpenList 已挂载三盘（/vol1/1000/Openlist/{115,阿里云盘,夸克}），
 *   影契只下发「从哪个盘哪个目录的哪些文件 → 115 哪个目录」，
 *   秒传还是下载→上传由 OpenList 自行判定：
 *     · 阿里(Open) 与 115 都提供 SHA1 → 同内容秒传命中时秒级完成（15.1GB 实测 <60s）；
 *     · 夸克 → 115 固定 download→upload，小文件十几秒完成（4.4MB 实测 ~15s）。
 *
 * 真机实测记录（2026-11-17）：
 *   夸克→115   第72集.mp4 4.4MB        ✓ 任务 ~15s，字节级一致，115 CDN 生成 raw_url
 *   阿里→115   奥德赛 2.8GB            ✓
 *   阿里→115   樊登对话 3.0GB          ✓（首次被 115 上传并发闸拒绝，重试成功）
 *   阿里→115   狗阵4K 15.1GB           ✓ SHA1 秒传秒级命中
 *
 * 注意：OpenList 阿里挂载的 drive_type 必须与影契落盘的盘一致
 * （2026-11-17 实测影契落的是 backup 盘，挂载已切到 backup —— 挂错盘会
 * 「影契目录在 OpenList 里看不见」，中转自然无从谈起）。
 *
 * 职责边界：本模块只提交 /api/fs/copy + 轮询任务 + 回读验证。
 * 不接管下载流、不读凭据本体（凭据留在 OpenList）、不伪造任何成功。
 */
'use strict';

var OpenList = require('./openlist-adapter');
var fs = require('fs');
var path = require('path');

var VERSION = '0.21.0';
var SOURCE_DRIVES = ['quark', '115'];
var DEFAULT_TARGET_DIR = '/影契/中转';
var MAX_NAMES_PER_RUN = 50;
/* v0.27.6：OpenList 的 copy 任务有「callback admission」并发闸，一批同时起太多
 * 会把后面的直接判 temporary capacity unavailable（2026-11-20 实测：6 个 4.8GB
 * 文件同批下发，E01-E03 成功、E04 挂住、E05/E06 被拒）。
 * 订阅巡检这条链路默认只搬 3 个，剩下的留给下一轮，不再自己把自己挤死。 */
var SUB_BATCH_MAX = 3;
/* v0.27.10：真·并发上限实测 = 1。
 * 2026-11-20 现场实验（E04 正在跑 5.7GB）：只再提交 1 个 S01E05，14:37:59 依旧
 * state=7 temporary capacity unavailable; timed out waiting for callback admission。
 * 结论：115 侧同一时刻只容得下 1 个真传输任务；再提交必被拒，不是「每批几个」的问题，
 * 也不是等几秒就好的问题。SUB_BATCH_MAX 保留为批次切片上限，真正的闸用这个常量。 */
var SUB_CONCURRENT_MAX = 1;
/* v0.27.14（铁律）：跨盘只认「秒传」，不认「慢速搬运」。
 * 立项口径（2026-11-17 真机记录见文件头）：阿里与 115 共用原始哈希池，同内容命中时
 * OpenList 走秒传，15.1GB 实测 <60s 完成；没命中就退化成 download→upload，5.7GB 能磨
 * 十几个小时（2026-11-20 实测 E04 三小时 7%）。这种慢搬运白占带宽、还挡着别的集，
 * 一律不要。判定线：提交后 3 分钟没跑完 → 取消任务 + 标 SRC_NO_RAPID + 该资源拉黑。 */
var RAPID_WAIT_MS = 3 * 60 * 1000;
var TRANSIENT_RE = /temporary capacity unavailable|timed out waiting for callback admission|too many request|rate limit|timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|网络|连接.*超时/i;
var TASK_MISSING_MS = 30 * 60 * 1000;

function isTransient(err) {
  return TRANSIENT_RE.test(String(err || ''));
}

/** 任务提交时刻（毫秒）。历史记录只有 at(ISO)，照样能用。 */
function rapidClock(j) {
  var sn = Number(j && j.submittedAt);
  if (isFinite(sn) && sn > 0) return sn;
  var at = Date.parse(String((j && j.at) || ''));
  return isFinite(at) ? at : 0;
}

/**
 * v0.27.14 立项铁律的判定核心：提交超过 RAPID_WAIT_MS 还没完成 = 不是秒传。
 * 只看「有没有 id」和「提交时刻」两件事，纯函数，便于单测。
 */
function isTooSlow(j, nowMs) {
  if (!j || !j.id) return false;
  var startMs = rapidClock(j);
  if (!startMs) return false;
  var now = Number(nowMs);
  if (!isFinite(now) || now <= 0) now = Date.now();
  return now - startMs > RAPID_WAIT_MS;
}

/**
 * v0.27.9/v0.27.10：本轮「还能再提交几个」——必须扣掉已经在跑的 copy 任务。
 * 旧口径只看「每批几个」，不看盘上还有几个任务活着：
 * 2026-11-20 实测 E04（A6tBQbM…）一直在跑，每轮又整批提交 3 个 →
 * 实际并发 4 个，E05/E06/E07 连续三轮全被 callback admission 拒掉
 * （11:52 两个、12:53 三个，state 全=7），一小时一轮白跑。
 * v0.27.10 进一步把天花板压到实测值 1：有任务在跑就本轮 0 个，等它跑完再下一个。
 */
function batchBudget(inflightCount) {
  var batchCap = SUB_BATCH_MAX > 0 ? SUB_BATCH_MAX : 3;
  var realCap = SUB_CONCURRENT_MAX > 0 ? SUB_CONCURRENT_MAX : 1;
  var cap = Math.min(batchCap, realCap);
  var n = Number(inflightCount);
  if (!isFinite(n) || n < 0) n = 0;
  var left = cap - Math.floor(n);
  return left > 0 ? left : 0;
}

function joinPath(a, b) {
  var l = String(a || '').replace(/\/+$/, '');
  var r = String(b || '').trim();
  if (!r || r === '/') return l || '/';
  return (l || '/') + '/' + r.replace(/^\/+/, '');
}

function relayError(message) {
  var e = new Error(message);
  e.code = 'RELAY_FAILED';
  return e;
}

/** OpenList 任务状态（tache）：2=成功；done 池里其它值=失败；undone 池=进行中。 */
var OL_STATE_SUCCESS = 2;

/**
 * @param {{baseUrl?:string, token?:string, paths?:object}} cfg openlistConfig() 的输出
 */
function createRelay(cfg) {
  cfg = cfg || {};
  var adapter = new OpenList.Adapter(cfg);
  var paths = Object.assign({}, OpenList.DEFAULT_CONFIG.paths, cfg.paths || {});

  /* v0.28.12（Libin 2026-11-28）：夸克 → 115 的跨盘搬运目标统一改走
   * CINE_OPENLIST_VERIFY_115（/115local，CloudDrive2 本地挂载），不再用原生 115 驱动；
   * 阿里 → 115 仍走 paths['115']，保留 SHA1 秒传能力。两条路互不干扰。 */
  var QUARK_TARGET_LOCAL = String(cfg.verify115 || '').replace(/\/+$/, '');
  var LOCAL_115_ROOT = path.resolve(String(cfg.cd2Root || process.env.CINE_CD2_115_PATH || '/115cd2'));

  function checkedRelative(value, label, allowLeadingSlash) {
    var text = String(value || '').trim();
    if ((!allowLeadingSlash && /^\//.test(text)) || /[\\\x00]/.test(text)
        || text.split('/').some(function (part) { return part === '..' || part === '.'; })) {
      throw relayError(label + ' contains an invalid relative path');
    }
    return text.replace(/^\/+|\/+$/g, '');
  }

  function positiveSize(value) {
    var n = Number(value);
    return isFinite(n) && n > 0 ? n : 0;
  }

  function sourceInfo(absPath) {
    return adapter.stat(absPath).then(function (r) {
      var d = r && r.status === 200 && r.data && r.data.code === 200 && r.data.data;
      if (!d || typeof d !== 'object') return null;
      return { isDir: d.is_dir === true, size: positiveSize(d.size) };
    }).catch(function () { return null; });
  }

  function localTarget(j) {
    var abs = joinPath(j.dstDir, String(j.name || '').split('/').pop());
    var roots = [QUARK_TARGET_LOCAL, String(paths['115'] || '').replace(/\/+$/, '')].filter(Boolean);
    for (var i = 0; i < roots.length; i++) {
      if (abs.indexOf(roots[i] + '/') !== 0) continue;
      var rel = checkedRelative(abs.slice(roots[i].length), 'target', true);
      var target = path.resolve(LOCAL_115_ROOT, rel);
      if (target.indexOf(LOCAL_115_ROOT + path.sep) !== 0) return '';
      return target;
    }
    return '';
  }

  // The shared adapter's listDir only reads page one. Directory verification needs every page.
  adapter.listDirPage = function (dir, pageNo) {
    if (pageNo === 1) return adapter.listDir(dir, { perPage: 200, refresh: true });
    var ctrl = new AbortController(), timer = setTimeout(function () { ctrl.abort(); }, 20000);
    return fetch(new URL('/api/fs/list', adapter.baseUrl), {
      method: 'POST', signal: ctrl.signal,
      headers: { Authorization: adapter.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: dir, page: pageNo, per_page: 200, refresh: true })
    }).then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d }; }); })
      .finally(function () { clearTimeout(timer); });
  };

  function directoryManifest(absDir) {
    var entries = [], count = 0;
    function read(dir, prefix, depth) {
      if (depth > 8) return Promise.reject(relayError('directory verification depth exceeded'));
      var rows = [], namesSeen = Object.create(null);
      function page(pageNo) {
        return adapter.listDirPage(dir, pageNo).then(function (r) {
          var d = r && r.status === 200 && r.data && r.data.code === 200 && r.data.data;
          if (!d || !Array.isArray(d.content) || !isFinite(Number(d.total)) || Number(d.total) < 0) {
            throw relayError('source directory verification is unavailable or incomplete');
          }
          d.content.forEach(function (entry) {
            if (!entry || !entry.name || namesSeen[String(entry.name)]) throw relayError('source directory verification has duplicate or invalid entries');
            namesSeen[String(entry.name)] = true; rows.push(entry);
          });
          if (Number(d.total || 0) > rows.length) {
            if (!d.content.length || rows.length > 1000) throw relayError('source directory verification is incomplete');
            return page(pageNo + 1);
          }
        });
      }
      return page(1).then(function () {
        var chain = Promise.resolve();
        rows.forEach(function (entry) {
          chain = chain.then(function () {
            if (!entry || !entry.name) throw relayError('source directory has an invalid entry');
            var name = checkedRelative(entry.name, 'source entry', false);
            if (name.indexOf('/') >= 0) throw relayError('source directory entry is not a basename');
            var rel = prefix ? prefix + '/' + name : name;
            if (++count > 1000) throw relayError('source directory verification file limit exceeded');
            if (entry.is_dir) return read(joinPath(dir, name), rel, depth + 1);
            var size = positiveSize(entry.size);
            if (!size) throw relayError('source file has no positive size for verification');
            entries.push({ name: rel, size: size });
          });
        });
        return chain;
      });
    }
    return read(absDir, '', 0).then(function () {
      if (!entries.length) throw relayError('source directory contains no files to verify');
      return entries;
    });
  }

  function targetFingerprint(j) {
    var target = localTarget(j);
    if (!target) return null;
    try {
      var st = fs.statSync(target);
      return { exists: true, isFile: st.isFile(), isDirectory: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs };
    } catch (e) {
      if (e && e.code === 'ENOENT') return { exists: false };
      return null;
    }
  }

  function targetEvidence(j) {
    var target;
    try { target = localTarget(j); } catch (e) { return Promise.resolve({ ok: false, message: e.message }); }
    if (!target) return Promise.resolve({ ok: false, message: 'target is outside the configured CD2 mount' });
    return Promise.resolve().then(function () {
      var st = fs.statSync(target);
      if (st.isFile()) {
        if (j.expectedIsDir === true) return { ok: false, message: 'CD2 target type differs from the source directory' };
        var size = positiveSize(st.size);
        var before = j.targetBefore || null;
        var changed = !before || before.exists !== true || before.isFile !== true
          || Number(before.size) !== size || Number(before.mtimeMs) !== Number(st.mtimeMs);
        return { ok: !!size && (!j.expectedSize || size === Number(j.expectedSize))
            && (j.copyComplete === true || changed), size: size, changed: changed,
          message: !size ? 'CD2 target file is empty'
            : (j.expectedSize && size !== Number(j.expectedSize) ? 'CD2 target size differs from source'
              : (j.copyComplete === true || changed ? '' : 'CD2 file has not changed since this transfer was submitted')) };
      }
      if (!st.isDirectory()) return { ok: false, message: 'CD2 target is not a file or directory' };
      var beforeDir = j.targetBefore || null;
      var dirChanged = !beforeDir || beforeDir.exists !== true || beforeDir.isDirectory !== true
        || Number(beforeDir.mtimeMs) !== Number(st.mtimeMs);
      var manifest = Array.isArray(j.expectedFiles) && j.expectedFiles.length
        ? Promise.resolve(j.expectedFiles) : directoryManifest(joinPath(j.srcDir, String(j.name || '').split('/').pop()));
      return manifest.then(function (files) {
        var total = 0;
        files.forEach(function (file) {
          var rel = checkedRelative(file.name, 'manifest file', false), size = positiveSize(file.size);
          var actual = fs.statSync(path.join(target, rel));
          if (!actual.isFile() || !size || actual.size !== size) throw relayError('CD2 directory file is missing or has a different size');
          total += size;
        });
        return { ok: j.copyComplete === true || dirChanged, size: total, files: files.length,
          changed: dirChanged, message: j.copyComplete === true || dirChanged ? '' : 'CD2 directory has not changed since this transfer was submitted' };
      });
    }).catch(function (e) { return { ok: false, message: String(e && e.message || e) }; });
  }


  function toAbs(drive, rel) {
    var root = paths[drive];
    if (!root) throw relayError('该盘没有配置 OpenList 挂载路径：' + drive);
    return joinPath(root, rel || '/');
  }

  function jobRecord(name, drive, srcAbs, dstAbs, state, error, link) {
    return {
      id: '',
      name: name,
      from: drive,
      srcDir: srcAbs,
      dstDir: dstAbs,
      state: state,                 /* pending | done | failed */
      error: error || '',
      progress: 0,
      at: new Date().toISOString(),
      /* v0.27.14：提交时刻用于 3 分钟秒传判定；link 是源分享指纹，判死时据此拉黑整份资源。 */
      submittedAt: Date.now(),
      link: link && link.brand ? { brand: String(link.brand), shareId: String(link.shareId || '') } : null
    };
  }

  /**
   * 提交一批跨盘复制。同步参数错误直接抛（调用方 try/catch），
   * 网络错误逐个记成 failed job，不中断整批。
   * @param {{drive:string, path?:string, names:string[], targetDir?:string}} input
   * @returns {Promise<Array<object>>} job 列表（含提交失败的）
   */
  function submit(input) {
    input = input || {};
    var drive = String(input.drive || '');
    if (SOURCE_DRIVES.indexOf(drive) < 0) {
      return Promise.reject(relayError('只能搬 ' + SOURCE_DRIVES.join('/') + ' 里的文件，收到：' + (drive || '(空)')));
    }
    if (drive === '115') {
      return Promise.reject(relayError('115 → 115 的搬运动作没有意义，跳过'));
    }
    if (!QUARK_TARGET_LOCAL) return Promise.reject(relayError('Quark relay requires the configured CD2 verification target'));
    checkedRelative(input.path, 'source directory', true);
    checkedRelative(input.targetDir, 'target directory', true);
    var names = (Array.isArray(input.names) ? input.names : [])
      .map(function (n) { return String(n || '').trim(); })
      .filter(Boolean).map(function (name) { return checkedRelative(name, 'file name', false); })
      .filter(function (name, i, all) { return all.indexOf(name) === i; }).slice(0, MAX_NAMES_PER_RUN);
    if (!names.length) throw relayError('没有要搬的文件名（names 为空）');
    var srcLink = input.link && input.link.brand ? input.link : null;
    var srcAbs = toAbs(drive, input.path);
    /* v0.28.12：夸克搬运固定落到 /115local（verify115），绕开原生 115 驱动；
     * 阿里继续走原生 115 驱动以保留秒传。其它源维持原行为。 */
    var dstAbs = (drive === 'quark' && QUARK_TARGET_LOCAL)
      ? joinPath(QUARK_TARGET_LOCAL, input.targetDir || DEFAULT_TARGET_DIR)
      : toAbs('115', input.targetDir || DEFAULT_TARGET_DIR);

    return adapter.mkdir(dstAbs).catch(function () { return null; }).then(function () {
      var jobs = [];
      return names.reduce(function (chain, name) {
        return chain.then(function () {
          /* 名字可能含子目录（递归回读给出的全路径）：拆出子路径，定位到直接父目录，
             并在目标盘保留同样的相对结构 */
          var parts = String(name).split('/');
          var base = parts.pop();
          var sub = parts.join('/');
          var fileSrc = sub ? joinPath(srcAbs, sub) : srcAbs;
          var fileDst = sub ? joinPath(dstAbs, sub) : dstAbs;
          var expected = null;
          return sourceInfo(joinPath(fileSrc, base)).then(function (info) {
            expected = info;
            var baseline = jobRecord(name, drive, fileSrc, fileDst, 'pending', '', srcLink);
            baseline.expectedIsDir = !!(info && info.isDir);
            baseline.targetBefore = targetFingerprint(baseline);
            expected = { size: info && info.size || 0, isDir: !!(info && info.isDir), targetBefore: baseline.targetBefore };
            return (sub ? adapter.mkdir(fileDst).catch(function () { return null; }) : Promise.resolve());
          }).then(function () { return adapter.copy(fileSrc, fileDst, [base]); })
            .then(function (r) {
              var okSubmit = r.status === 200 && r.data && r.data.code === 200;
              var t = (okSubmit && r.data.data && Array.isArray(r.data.data.tasks) && r.data.data.tasks[0]) || null;
              var rec = jobRecord(name, drive, fileSrc, fileDst, okSubmit && t && t.id ? 'pending' : 'failed', '', srcLink);
              if (expected) { rec.expectedSize = expected.size; rec.expectedIsDir = expected.isDir; rec.targetBefore = expected.targetBefore; }
              if (okSubmit && t && t.id) rec.id = String(t.id);
              else {
                rec.error = String((r.data && r.data.message) || ('HTTP ' + r.status));
                if (okSubmit) rec.error = 'copy response did not include a task id';
                rec.retryable = isTransient(rec.error) || r.status >= 500;
                rec.code = rec.retryable ? 'RELAY_TEMP_CAPACITY' : 'RELAY_SUBMIT_FAILED';
              }
              jobs.push(rec);
            }).catch(function (e) {
              var rec = jobRecord(name, drive, fileSrc, fileDst, 'failed', String((e && e.message) || e), srcLink);
              rec.retryable = isTransient(rec.error);
              rec.code = rec.retryable ? 'RELAY_TEMP_CAPACITY' : 'RELAY_SUBMIT_FAILED';
              jobs.push(rec);
            });
        });
      }, Promise.resolve()).then(function () { return jobs; });
    });
  }

  /**
   * 用 OpenList 任务池刷新 pending 状态的 job。原地修改并返回同一数组。
   * OpenList 临时摸不到时只记 pollError，不改任务状态（下次再试）。
   */
  function refresh(jobs) {
    var list = Array.isArray(jobs) ? jobs : [];
    list.forEach(function (j) {
      if (j && typeof j.progress === 'number' && (!isFinite(j.progress) || j.progress < 0 || j.progress > 1)) {
        j.progress = j.state === 'done' ? 1 : 0;
      }
    });
    var active = list.filter(function (j) { return j && j.state === 'pending' && j.id; });
    if (!active.length) return Promise.resolve(list);
    function poolRows(result, label) {
      if (!result || result.status !== 200 || !result.data || result.data.code !== 200
          || !Array.isArray(result.data.data)) {
        throw relayError(label + ' task pool is unavailable or has an invalid response');
      }
      return result.data.data;
    }
    return Promise.all([adapter.taskList('copy', false), adapter.taskList('copy', true)]).then(function (rs) {
      var undone = poolRows(rs[0], 'active'), done = poolRows(rs[1], 'completed'), byId = Object.create(null);
      function absorb(rows, complete) {
        rows.forEach(function (t) {
          if (!t || !t.id) return;
          if (t.state === null || t.state === undefined || !isFinite(Number(t.state))) throw relayError('task pool contains an invalid task state');
          byId[String(t.id)] = { done: complete, state: Number(t.state), error: t.error,
            progress: typeof t.progress === 'number' && isFinite(t.progress) ? Math.max(0, Math.min(1, t.progress)) : 0 };
        });
      }
      // A task may move between the two requests. Prefer the terminal result.
      absorb(undone, false); absorb(done, true);
      var nowMs = Date.now();
      return active.reduce(function (chain, j) {
        return chain.then(function () {
          var t = byId[j.id];
          j.pollError = '';
          if (t) {
            j.missingSince = '';
            if (!t.done) { j.progress = t.progress; return; }
            if (t.state !== OL_STATE_SUCCESS) {
              j.state = 'failed'; j.progress = 0; j.verified = false;
              j.error = String(t.error || ('copy task failed, state=' + t.state));
              j.retryable = isTransient(j.error);
              j.code = j.retryable ? 'RELAY_TEMP_CAPACITY' : 'RELAY_COPY_FAILED';
              return;
            }
            j.copyComplete = true;
            if (!j.copyCompletedAt) j.copyCompletedAt = new Date(nowMs).toISOString();
          } else if (!(Date.parse(j.missingSince || '') > 0)) {
            // Only a successful, complete pool read starts the missing-task clock.
            j.missingSince = new Date(nowMs).toISOString();
          }
          if (!j.copyComplete && t) return;
          return targetEvidence(j).then(function (evidence) {
            if (evidence.ok && (j.copyComplete || Number(j.expectedSize) > 0)) {
              j.state = 'done'; j.progress = 1; j.error = ''; j.code = ''; j.retryable = false;
              j.verified = true; j.verifiedAt = new Date(nowMs).toISOString();
              j.verifiedSize = evidence.size; j.verifyError = ''; j.noRapid = false;
              return;
            }
            j.verified = false; j.verifyError = evidence.message || 'waiting for fresh CD2 target verification';
            if (j.copyComplete) {
              j.progress = Math.min(Number(j.progress) || 0, 0.99);
              j.code = 'RELAY_PENDING_VERIFY';
              var completedAt = Date.parse(j.copyCompletedAt || '') || nowMs;
              if (nowMs - completedAt >= TASK_MISSING_MS) {
                j.state = 'failed'; j.retryable = true; j.noRapid = false;
                j.code = 'RELAY_VERIFY_TIMEOUT'; j.error = 'copy completed but CD2 target verification has failed for 30 minutes';
              }
              return;
            }
            var absentSince = Date.parse(j.missingSince || '') || nowMs;
            if (nowMs - absentSince >= TASK_MISSING_MS) {
              j.state = 'failed'; j.retryable = true; j.noRapid = false; j.code = 'TASK_LOST';
              j.progress = 0; j.error = 'copy task absent from healthy task pools for 30 minutes and CD2 target is unverified';
            }
          });
        });
      }, Promise.resolve()).then(function () { return list; });
    }).catch(function (e) {
      // An API outage proves neither disappearance nor failure. Restart the absence observation.
      active.forEach(function (j) { j.pollError = String((e && e.message) || e); j.missingSince = ''; });
      return list;
    });
  }

  /** 目标文件回读验证：stat 到真实尺寸 + 115 CDN 的 raw_url 才算落定。 */
  function verify(absPath) {
    return adapter.stat(absPath).then(function (r) {
      var d = (r.status === 200 && r.data && r.data.code === 200 && r.data.data) || null;
      return {
        ok: !!d && d.is_dir !== true && positiveSize(d.size) > 0 && String(d.name || '') === String(absPath || '').split('/').pop(),
        name: (d && d.name) || '',
        size: (d && d.size) || 0,
        rawUrlHost: d && d.raw_url ? String(d.raw_url).split('/')[2] || '' : ''
      };
    });
  }

  /**
   * v0.27.16：轮内等待——把一个批次刷到出结果（或超时）。
   * 「多份阿里候选逐个试探、命中即截止」靠它实现：提交后当场等 3 分钟窗口，
   * 命中就停、MISS 就换下一份，而不是把候选留给一小时后的下一轮巡检。
   * 内部按 intervalMs 反复 refresh（refresh 自身带 3 分钟判死与取消）。
   */
  function waitFor(jobs, timeoutMs, intervalMs) {
    var list = Array.isArray(jobs) ? jobs : [];
    var pend = list.filter(function (j) { return j && j.state === 'pending' && j.id; });
    if (!pend.length) return Promise.resolve(list);
    var budget = Number(timeoutMs) > 0 ? Number(timeoutMs) : RAPID_WAIT_MS;
    var gap = Number(intervalMs) >= 3000 ? Number(intervalMs) : 15000;
    var deadline = Date.now() + budget;
    function step() {
      if (Date.now() >= deadline) return Promise.resolve(list);
      return refresh(list).then(function (out) {
        var still = (out || []).some(function (j) { return j && j.state === 'pending' && j.id; });
        if (!still) return list;
        return new Promise(function (res) { setTimeout(res, gap); }).then(step);
      }).catch(function () { return list; });
    }
    return step();
  }

  function cancel(taskId) {
    return adapter.taskCancel('copy', taskId).then(function (r) {
      return {
        ok: r.status === 200 && r.data && r.data.code === 200,
        message: (r.data && r.data.message) || ('HTTP ' + r.status)
      };
    });
  }

  return {
    VERSION: VERSION,
    submit: submit,
    refresh: refresh,
    verify: verify,
    waitFor: waitFor,
    cancel: cancel,
    adapter: adapter
  };
}

module.exports = {
  VERSION: VERSION,
  SOURCE_DRIVES: SOURCE_DRIVES,
  DEFAULT_TARGET_DIR: DEFAULT_TARGET_DIR,
  MAX_NAMES_PER_RUN: MAX_NAMES_PER_RUN,
  SUB_BATCH_MAX: SUB_BATCH_MAX,
  SUB_CONCURRENT_MAX: SUB_CONCURRENT_MAX,
  isTransient: isTransient,
  TASK_MISSING_MS: TASK_MISSING_MS,
  RAPID_WAIT_MS: RAPID_WAIT_MS,
  rapidClock: rapidClock,
  isTooSlow: isTooSlow,
  batchBudget: batchBudget,
  createRelay: createRelay,
  joinPath: joinPath
};
