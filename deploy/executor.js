/* ============================================================================
 * 影契 CineContract · L3 真实执行器  (零依赖 / Node >= 18)   v0.10.0
 * ----------------------------------------------------------------------------
 * 从 v0.7 的 simulation 跨到真实下发。沿用巡影「证据闸」原则：
 *
 *   不信任任何复制回执。只有 POST /api/fs/get 在目标目录回读到文件，
 *   才允许宣称「已落盘」。回读不到 → pending_verify（挂起），绝不报成功。
 *
 * ★ v0.10.0 四步取源链（用户 2026-11-15「按顺序依次执行」）：
 *   ① 115 直源 ② 磁力离线 ③ 阿里【多个合规候选】逐个哈希试探（首个命中即
 *   searchStopped、剩余候选与夸克都不再动） ④ 全部 MISS 才夸克 download→upload。
 *
 *   L3 真实下发层聚焦可执行的跨盘复制链（③ 阿里多候选 + ④ 夸克兜底）：
 *     · 阿里多候选队列 aliCandidates[]：按序逐个 /api/fs/copy + 秒传观察窗，
 *       首个 HIT 即【命中截止】—— 剩余阿里候选与夸克都不下发（对齐 L2 S8）。
 *     · 全部 MISS 才轮到夸克兜底；按内容类型门控：
 *         剧集/动漫 type=tv/anime → 自动 download→upload，无需确认；
 *         影片 type=movie → 默认 hold（不自动夸克，status=relay_held），
 *         forceRelay=true（用户「强烈要求」）才放行。
 *     · 4 类源并发做存在性预检（找与用分离），判定与下发严格按 1→2→3→4。
 *
 *   【诚实边界】① 115 直存（同盘整理）与 ② 磁力离线（115 免存、
 *   卡 99% 需停滞检测）在真实层属于「115 直接拥有资源」，不走 /api/fs/copy：
 *   115 离线磁力需要 OpenList 的 add_offline_download API，本执行器【未接线】，
 *   会在报告 phases 里如实标注，绝不伪造下发、绝不假装已完成离线。
 *   真实召回（盘搜/海搜/TMDB）同样未接入，真实文件名由调用方从 OpenList 浏览选择。
 *
 *   HIT/MISS 判据不变：基于【可观测落盘时间的行为推断】（秒传零字节秒级 /
 *   普通上传分钟级），不是读到了 OpenList 的 reuse 标志，判据全部留痕。
 *
 * 兼容：v0.9 两段式（单 primary + fallback）与 v0.8 单源直通保持不变，
 *   仅当请求显式携带 aliCandidates[] 时启用四步多候选链（零回归）。
 * ==========================================================================*/
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CineExecutor = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var crypto = null;
  try { crypto = require('crypto'); } catch (e) {}

  var VERSION = '0.10.0';
  var CONTENT_TYPES = ['movie', 'tv', 'anime'];
  var DEFAULTS = {
    verifyTimeoutMs: 180000,
    pollMs: [1500, 2000, 3000, 5000, 8000, 13000, 20000],
    maxAttempts: 40,
    maxNames: 20,
    /* 秒传观察窗：秒传零字节秒级落盘，普通上传分钟级，短窗足以区分 */
    rapidWindowMs: 15000,
    rapidPollMs: [800, 800, 1200, 1500, 2000, 2500, 3000],
    rapidMaxProbes: 30,
    /* v0.10 四步链：阿里多候选队列上限、磁力停滞阈值 */
    maxAliCandidates: 10,
    magnetStallPercent: 99,
    magnetStallTimeoutSec: 1800
  };
  /* 文件名里不允许占位符、路径分隔符、上级目录 */
  var BAD_NAME_RE = /[<>]|\.\.|[\/\\]/;

  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function id() {
    if (crypto) return 'ex-' + crypto.randomBytes(6).toString('hex');
    return 'ex-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }
  function sha(s) {
    if (crypto) return crypto.createHash('sha256').update(s).digest('hex').slice(0, 24);
    var h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return 'h' + Math.abs(h).toString(16);
  }
  /* OpenList/AList 成功约定：HTTP 200 且 body.code === 200 */
  function isOk(r) { return !!(r && r.status === 200 && r.data && r.data.code === 200); }
  function detailOf(r) {
    if (!r) return '无响应';
    if (r.data && r.data.message) return String(r.data.message).slice(0, 160);
    if (r.raw) return String(r.raw).slice(0, 160);
    return 'HTTP ' + r.status;
  }
  function joinPath(dir, name) {
    return String(dir).replace(/\/+$/, '') + '/' + String(name);
  }
  function isUnder(p, rootDir) {
    var a = String(p || '').replace(/\/+$/, '');
    var b = String(rootDir || '').replace(/\/+$/, '');
    if (!b) return a.charAt(0) === '/';
    return a === b || a.indexOf(b + '/') === 0;
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /* --------------------------------------------------------- 入参校验 */
  /* 校验一个「源描述」：盘根、目录越权、文件名合法性、数量上限 */
  function checkSourceDesc(d, tag, paths, errors) {
    var drive = String(d.srcDrive || '');
    var dir = String(d.srcDir || '');
    var names = (Array.isArray(d.names) ? d.names : []).map(function (n) { return String(n); });
    if (!paths[drive]) errors.push(tag + '未知源盘：' + (drive || '(空)'));
    if (!dir) errors.push(tag + '缺少源目录');
    if (paths[drive] && !isUnder(dir, paths[drive])) {
      errors.push(tag + '源目录必须位于 ' + drive + ' 的挂载根下：' + paths[drive]);
    }
    if (!names.length) errors.push(tag + '至少选择一个真实文件名');
    if (names.length > DEFAULTS.maxNames) errors.push(tag + '单次最多 ' + DEFAULTS.maxNames + ' 个文件');
    names.forEach(function (n) {
      if (!n || BAD_NAME_RE.test(n)) errors.push(tag + '非法或占位文件名：' + n);
    });
    return { srcDrive: drive, srcDir: dir, names: names };
  }

  /* ------------------------------------------------------------------------
   * v0.10 四步链请求校验（独立分支）：仅当请求显式带 aliCandidates[] 时启用。
   * 与下面 v0.9 的 validateRequest 完全隔离，老请求（单源 / 两段式）逐字段不变。
   *   aliCandidates[] 多个阿里合规候选，按序逐个哈希试探，首个 HIT 即截止；
   *   fallback     夸克兜底源（可选）；全 MISS 且类型允许才用它；
   *   type         movie/tv/anime；影片默认 hold 不自动夸克，forceRelay 才放行；
   *   magnet       磁力候选描述（真实层未接线，仅如实记录，不伪造下发）。
   * ---------------------------------------------------------------------- */
  function validateFourStep(r, config) {
    var paths = config.paths || {};
    var errors = [], blockedBy = null;

    var dstDrive = String(r.dstDrive || '115');
    var dstDir = String(r.dstDir || '');
    if (!paths[dstDrive]) errors.push('未知目标盘：' + (dstDrive || '(空)'));
    if (!dstDir) errors.push('缺少目标目录 dstDir');
    if (paths[dstDrive] && !isUnder(dstDir, paths[dstDrive])) {
      errors.push('目标目录必须位于 ' + dstDrive + ' 的挂载根下：' + paths[dstDrive]);
    }
    var topNames = (Array.isArray(r.names) ? r.names : []).map(function (n) { return String(n); });
    if (!topNames.length) errors.push('至少提供一个目标文件名 names');
    if (topNames.length > DEFAULTS.maxNames) errors.push('单次最多 ' + DEFAULTS.maxNames + ' 个文件');
    topNames.forEach(function (n) { if (!n || BAD_NAME_RE.test(n)) errors.push('非法或占位文件名：' + n); });

    var list = r.aliCandidates;
    if (!Array.isArray(list) || !list.length) {
      errors.push('aliCandidates 必须是非空数组');
    } else if (list.length > DEFAULTS.maxAliCandidates) {
      errors.push('阿里候选最多 ' + DEFAULTS.maxAliCandidates + ' 个');
    }
    var aliCandidates = (Array.isArray(list) ? list : []).map(function (c, i) {
      var tag = '阿里候选#' + (i + 1) + '：';
      return checkSourceDesc({
        srcDrive: 'aliyun', srcDir: (c && c.srcDir) || '',
        names: (c && c.names) || topNames
      }, tag, paths, errors);
    });
    /* 每个候选的文件数必须与顶层目标名一一对应（回读证据闸按目标名校验） */
    aliCandidates.forEach(function (c, i) {
      if (c.names.length !== topNames.length) {
        errors.push('阿里候选#' + (i + 1) + ' 文件数必须与 names 一致（目标文件名一一对应）');
      }
    });

    var fbRaw = r.fallback;
    var fallback = null;
    if (fbRaw && typeof fbRaw === 'object') {
      fallback = checkSourceDesc({
        srcDrive: fbRaw.srcDrive || 'quark', srcDir: fbRaw.srcDir,
        names: fbRaw.names || topNames
      }, '夸克兜底源：', paths, errors);
      if (fallback.names.length !== topNames.length) {
        errors.push('夸克兜底源文件数必须与 names 一致（目标文件名一一对应）');
      }
    }

    var type = String(r.type || 'tv').toLowerCase();
    if (CONTENT_TYPES.indexOf(type) < 0) type = 'tv';
    var contentType = type === 'movie' ? 'movie' : 'series';
    var forceRelay = r.forceRelay === true;

    var request = {
      fourStep: true, mode: 'four-step',
      chain: ['115', 'magnet', 'quark'],
      aliCandidates: aliCandidates, fallback: fallback,
      dstDrive: dstDrive, dstDir: dstDir, names: topNames,
      type: type, contentType: contentType, forceRelay: forceRelay,
      magnetStallPolicy: {
        stallPercent: DEFAULTS.magnetStallPercent,
        stallTimeoutSec: DEFAULTS.magnetStallTimeoutSec
      },
      title: String(r.title || ''), filename: String(r.filename || ''),
      twoStage: false
    };
    if (r.rapidWindowMs != null) {
      var rw = Number(r.rapidWindowMs);
      if (rw >= 2000 && rw <= 120000) request.rapidWindowMs = rw;
    }
    return { ok: errors.length === 0, errors: errors, blockedBy: blockedBy, request: request };
  }

  function validateRequest(req, config) {
    config = config || {};
    /* v0.31.14（Libin 2026-12-15）：阿里云盘整体撤除，四步链里的阿里多候选队列一并停用。
     * 调用方若还带 aliCandidates[]，直接如实报错，绝不再走阿里那条链。 */
    if (req && Array.isArray(req.aliCandidates) && req.aliCandidates.length) {
      return { ok: false, blockedBy: 'ALIYUN_REMOVED',
        errors: ['阿里云盘已于 2026-12-15 撤除：不再接受 aliCandidates[]（阿里多候选队列）'],
        request: null };
    }
    var paths = config.paths || {};
    var errors = [], blockedBy = null;
    var r = req || {};

    var primary = checkSourceDesc({
      srcDrive: r.srcDrive, srcDir: r.srcDir, names: r.names
    }, '主源：', paths, errors);

    var dstDrive = String(r.dstDrive || '115');
    var dstDir = String(r.dstDir || '');
    if (!paths[dstDrive]) errors.push('未知目标盘：' + (dstDrive || '(空)'));
    if (!dstDir) errors.push('缺少目标目录 dstDir');
    if (paths[dstDrive] && !isUnder(dstDir, paths[dstDrive])) {
      errors.push('目标目录必须位于 ' + dstDrive + ' 的挂载根下：' + paths[dstDrive]);
    }

    /* fallback（兜底源）：两段式执行的核心。提供即启用「阿里先对哈希，MISS 夸克兜底」 */
    var fbRaw = r.fallback;
    var hasFb = !!(fbRaw && typeof fbRaw === 'object');
    var fallback = null;
    if (hasFb) {
      fallback = checkSourceDesc({
        srcDrive: fbRaw.srcDrive || 'quark',
        srcDir: fbRaw.srcDir,
        names: fbRaw.names || r.names
      }, '兜底源：', paths, errors);
      /* 兜底源与目标目录同名文件名必须能落到同一目标：names 应一一对应。
         允许 fallback 自带 names，但长度必须与主源一致，否则回读证据闸无法确定目标。 */
      if (fallback.names.length !== primary.names.length) {
        errors.push('兜底源文件数必须与主源一致（目标文件名一一对应）');
      }
    }

    /* v0.9 契约：阿里作主源时【必须】有兜底源。
       否则哈希 MISS 后没有夸克接管，会退化成"阿里独自慢速上传"，违背用户设计。
       非阿里主源（夸克/115）无兜底 = 单源直通，合法。 */
    if (false) {   // 阿里已撤除，此契约校验不再触发
      blockedBy = 'ali-requires-fallback';
      errors.push('阿里主源必须同时提供夸克兜底源（fallback）：'
        + '阿里先对哈希，一旦 MISS 要立刻由夸克 download→upload 接管；'
        + '不提供兜底源会退化成阿里无会员慢速上传，违背契约');
    }

    var request = {
      srcDrive: primary.srcDrive, srcDir: primary.srcDir, names: primary.names,
      dstDrive: dstDrive, dstDir: dstDir,
      title: String(r.title || ''), filename: String(r.filename || ''),
      fallback: fallback,
      twoStage: !!(hasFb && fallback)
    };
    /* 请求级观察窗：限定 2s~120s，越界忽略（回落配置级 / 默认），防误填超大值卡死调度 */
    if (r.rapidWindowMs != null) {
      var rw = Number(r.rapidWindowMs);
      if (rw >= 2000 && rw <= 120000) request.rapidWindowMs = rw;
    }
    return { ok: errors.length === 0, errors: errors, blockedBy: blockedBy, request: request };
  }

  function executionKey(r) {
    /* v0.10 四步链：候选队列 + 类型 + forceRelay 都参与幂等键 */
    if (r && r.fourStep) {
      var fp = ['four-step', r.dstDrive, r.dstDir, r.names.slice().sort(), r.type, !!r.forceRelay];
      (r.aliCandidates || []).forEach(function (c) {
        fp.push('ali', c.srcDrive, c.srcDir, c.names.slice().sort());
      });
      if (r.fallback) fp.push('fb', r.fallback.srcDrive, r.fallback.srcDir, r.fallback.names.slice().sort());
      return sha(JSON.stringify(fp));
    }
    var parts = [r.srcDrive, r.srcDir, r.names.slice().sort(), r.dstDrive, r.dstDir];
    if (r.fallback) parts.push('fb', r.fallback.srcDrive, r.fallback.srcDir, r.fallback.names.slice().sort());
    return sha(JSON.stringify(parts));
  }

  /* ------------------------------------------------- 源文件存在性（证据闸 1） */
  function checkSources(adapter, r) {
    return Promise.all(r.names.map(function (n) {
      var p = joinPath(r.srcDir, n);
      return Promise.resolve().then(function () { return adapter.stat(p); })
        .then(function (res) {
          return { name: n, path: p, exists: isOk(res), httpStatus: res && res.status, detail: isOk(res) ? 'ok' : detailOf(res) };
        })
        .catch(function (e) { return { name: n, path: p, exists: false, detail: e.message }; });
    }));
  }

  /* ------------------------------------------------- 目标目录（证据闸 2） */
  function ensureDest(adapter, r) {
    return Promise.resolve().then(function () { return adapter.listDir(r.dstDir); })
      .then(function (lr) {
        if (isOk(lr)) return { ok: true, created: false, detail: '目录已存在' };
        if (!adapter.mkdir) return { ok: false, created: false, detail: '目录不可访问且适配器不支持 mkdir：' + detailOf(lr) };
        return Promise.resolve().then(function () { return adapter.mkdir(r.dstDir); })
          .then(function (mr) {
            return { ok: isOk(mr), created: isOk(mr), detail: isOk(mr) ? '已新建目录' : detailOf(mr) };
          });
      })
      .catch(function (e) { return { ok: false, created: false, detail: e.message }; });
  }

  /* ------------------------------------------------- 目标文件回读（一次） */
  function readTargets(adapter, r) {
    return Promise.all(r.names.map(function (n) {
      var p = joinPath(r.dstDir, n);
      return Promise.resolve().then(function () { return adapter.stat(p); })
        .then(function (res) {
          return { name: n, path: p, exists: isOk(res), detail: isOk(res) ? 'ok' : detailOf(res) };
        })
        .catch(function (e) { return { name: n, path: p, exists: false, detail: e.message }; });
    }));
  }
  function allPresent(checks) { return checks.every(function (c) { return c.exists; }); }

  /* ------------------------------------------------- 单源回读轮询（证据闸 3） */
  function verifyLanded(adapter, r, opts, report) {
    var t0 = Date.now();
    var deadline = t0 + (opts.verifyTimeoutMs || DEFAULTS.verifyTimeoutMs);
    var pollMs = opts.pollMs || DEFAULTS.pollMs;
    var maxAttempts = opts.maxAttempts || DEFAULTS.maxAttempts;
    var doSleep = opts.sleep || sleep;
    var attempt = 0;

    function once() {
      attempt++;
      return readTargets(adapter, r).then(function (checks) {
        var all = allPresent(checks);
        report.verifyAttempts.push({
          at: new Date().toISOString(), attempt: attempt, allPresent: all,
          phase: report._verifyPhase || 'verify', checks: checks
        });
        if (all) return true;
        if (attempt >= maxAttempts || Date.now() >= deadline) return false;
        var wait = pollMs[Math.min(attempt - 1, pollMs.length - 1)];
        return Promise.resolve().then(function () { return doSleep(Math.min(wait, Math.max(0, deadline - Date.now()))); })
          .then(once);
      });
    }
    return Promise.resolve().then(once);
  }

  /* ------------------------------------- 秒传观察窗：判定 HIT / MISS（两段式专用）
   * 秒传零字节 → 秒级落盘；普通上传 → 分钟级。短窗内目标是否出现即可区分。
   * 这是行为推断，不冒充"读到了 OpenList 的 reuse 标志"，判据全部留痕。 */
  function observeRapidWindow(adapter, r, opts, report) {
    /* report.rapidWindowMs 已是「请求级 > 配置级 > 默认」合并后的最终值 */
    var windowMs = report.rapidWindowMs || opts.rapidWindowMs || DEFAULTS.rapidWindowMs;
    var pollMs = opts.rapidPollMs || DEFAULTS.rapidPollMs;
    var maxProbes = opts.rapidMaxProbes || DEFAULTS.rapidMaxProbes;
    var doSleep = opts.rapidSleep || opts.sleep || sleep;
    var t0 = Date.now();
    var deadline = t0 + windowMs;
    var probe = 0;
    var out = { result: 'MISS', probes: 0, elapsedMs: 0, windowMs: windowMs, samples: [] };

    function once() {
      probe++;
      return readTargets(adapter, r).then(function (checks) {
        var hit = allPresent(checks);
        out.samples.push({ at: new Date().toISOString(), probe: probe, allPresent: hit });
        if (hit) { out.result = 'HIT'; return out; }
        if (probe >= maxProbes || Date.now() >= deadline) return out;
        var wait = pollMs[Math.min(probe - 1, pollMs.length - 1)];
        return Promise.resolve().then(function () { return doSleep(Math.min(wait, Math.max(0, deadline - Date.now()))); })
          .then(once);
      });
    }
    return Promise.resolve().then(once).then(function (o) {
      o.probes = probe;
      o.elapsedMs = Date.now() - t0;
      return o;
    });
  }

  /* 下发一条复制指令，留痕到 commands 数组 */
  function submitCopy(adapter, cmd) {
    var body = cmd.body;
    return Promise.resolve().then(function () {
      return adapter.copy(body.src_dir, body.dst_dir, body.names.slice());
    }).then(function (res) {
      cmd.executed = true;
      cmd.httpStatus = res && res.status;
      cmd.responseCode = res && res.data && res.data.code;
      cmd.responseDetail = isOk(res) ? 'success' : detailOf(res);
      cmd.ok = isOk(res);
      /* v0.27.27：留下 OpenList 任务 id，MISS 时才能精确取消，不用整池猜 */
      var t0 = res && res.data && res.data.data && Array.isArray(res.data.data.tasks) && res.data.data.tasks[0];
      cmd.taskId = t0 && t0.id ? String(t0.id) : '';
      return cmd;
    }).catch(function (e) {
      cmd.executed = true;
      cmd.ok = false;
      cmd.responseDetail = '下发异常：' + e.message;
      return cmd;
    });
  }

  function makeCmd(r, src, tag) {
    return {
      tag: tag,
      api: 'POST /api/fs/copy', endpoint: '/api/fs/copy', method: 'POST',
      body: { src_dir: src.srcDir, dst_dir: r.dstDir, names: src.names.slice() },
      srcDrive: src.srcDrive, executed: false, submittedAt: new Date().toISOString()
    };
  }

  function phase(report, name, action, detail, extra) {
    var p = { at: new Date().toISOString(), phase: name, action: action, detail: detail };
    if (extra) Object.keys(extra).forEach(function (k) { p[k] = extra[k]; });
    report.phases.push(p);
  }

  /* ------------------------------------------------------------- 两段式主流程
   * 控制流约定：任何「提前结束」都用 stop() 抛出哨兵，直接跳到末尾 catch，
   * 绝不把 null / report 对象混进 HIT/MISS 判定，避免误触发夸克兜底。 */
  function runTwoStage(adapter, r, opts, report) {
    var primary = { srcDrive: r.srcDrive, srcDir: r.srcDir, names: r.names };
    var fallback = r.fallback;

    report.strategy = {
      from: r.srcDrive, fallbackFrom: fallback.srcDrive, to: r.dstDrive,
      decidedBy: 'OpenList', policy: 'ali-rapid-then-quark-relay',
      note: '两段式：阿里先对哈希（秒传命中即零字节）；MISS 立即取消阿里任务（不陪它走普通上传）'
        + '并按铁律弃源，夸克 download→upload 兜底。底层秒传/上传方式仍由 OpenList 判定。'
    };

    function stop() { return Promise.reject({ __cineStop: true }); }
    function fail(msg, tag) {
      report.status = 'failed';
      report.error = msg;
      phase(report, tag || 'error', 'abort', msg);
      return stop();
    }

    /* 幂等：已验证成功的同一组合（含兜底源）不重复提交 */
    if (opts.findExisting) {
      var prev = opts.findExisting(report.key);
      if (prev && prev.status === 'verified') {
        report.status = 'verified';
        report.deduplicated = true;
        report.executed = false;
        report.evidence = { dedupOf: prev.id, note: '相同主源+兜底源+目标已验证落盘，跳过重复提交' };
        phase(report, 'dedup', 'skip', '幂等命中，跳过重复下发');
        report.finishedAt = new Date().toISOString();
        return Promise.resolve(report);
      }
    }

    return Promise.resolve()
      /* 证据闸 1：两个源的源文件都要真实存在 */
      .then(function () { return checkSources(adapter, primary); })
      .then(function (primChecks) {
        report.evidence.primarySources = primChecks;
        if (primChecks.some(function (c) { return !c.exists; })) {
          return fail('阿里主源源文件存在性校验未通过，未下发任何复制指令', 'primary-check');
        }
        return checkSources(adapter, fallback);
      })
      .then(function (fbChecks) {
        report.evidence.fallbackSources = fbChecks;
        if (fbChecks.some(function (c) { return !c.exists; })) {
          return fail('夸克兜底源源文件存在性校验未通过，未下发任何复制指令', 'fallback-check');
        }
        return ensureDest(adapter, r);
      })
      .then(function (dest) {
        report.evidence.destination = dest;
        if (!dest.ok) return fail('目标目录不可用：' + dest.detail, 'dest');
        /* ① 阿里先发：对哈希 */
        var pc = makeCmd(r, primary, 'primary');
        report.commands.push(pc);
        report.command = pc;                    // 兼容旧字段：主指令
        phase(report, 'primary-submit', 'copy',
          '阿里主源先下发 /api/fs/copy（对哈希）；不预知命中，交给 OpenList 判定');
        return submitCopy(adapter, pc);
      })
      .then(function (primCmd) {
        report.executed = true;
        if (!primCmd.ok) {
          /* 主源指令被 OpenList 直接拒绝：立即判 MISS，不空等观察窗，直接走兜底 */
          phase(report, 'primary-submit', 'rejected',
            '阿里主源 copy 被拒绝：' + primCmd.responseDetail + '；视同未命中，转夸克兜底');
          return { result: 'MISS', reason: 'PRIMARY_REJECTED', probes: 0, elapsedMs: 0,
            windowMs: report.rapidWindowMs, samples: [] };
        }
        phase(report, 'primary-submit', 'accepted', '阿里主源 copy 已提交（HTTP ' + primCmd.httpStatus + '）');
        report.primaryTaskId = primCmd.taskId || '';
        /* ② 秒传观察窗：判定 HIT / MISS */
        phase(report, 'rapid-observe', 'probe',
          '进入秒传观察窗（' + report.rapidWindowMs + ' ms）：秒级落盘=HIT，超时=MISS');
        return observeRapidWindow(adapter, r, opts, report);
      })
      .then(function (obs) {
        report.rapid = obs;
        if (obs.result === 'HIT') {
          /* HIT：秒传成功，夸克不动，观察窗回读已构成落盘证据 */
          report.aliDropped = false;
          report.fallbackTriggered = false;
          report.primaryLinger = false;
          report.evidence.landed = true;
          report.status = 'verified';
          phase(report, 'rapid-observe', 'HIT',
            '观察窗内目标文件秒级出现（' + obs.probes + ' 次探测 / ' + obs.elapsedMs + ' ms）'
            + '→ 判定哈希秒传命中；夸克不启动',
            { probes: obs.probes, elapsedMs: obs.elapsedMs });
          return stop();   // 完成，跳过兜底
        }
        /* MISS：未秒中 → 铁律 3：立即取消阿里任务，绝不让它转普通上传吃带宽；
         * 取消后仍按契约下发夸克 download→upload 兜底。 */
        report.aliDropped = true;
        report.fallbackTriggered = true;
        report.primaryLinger = false;
        phase(report, 'rapid-observe', 'MISS',
          '观察窗内目标文件未出现（' + obs.probes + ' 次探测 / ' + obs.elapsedMs + ' ms）'
          + '→ 判定哈希未命中，阿里未秒传，按铁律弃源',
          { probes: obs.probes, elapsedMs: obs.elapsedMs });
        var cancelP = report.primaryTaskId
          ? adapter.taskCancel('copy', report.primaryTaskId)
              .then(function (cr) { return !!(cr && cr.status === 200); })
              .catch(function () { return false; })
          : Promise.resolve(false);
        return cancelP.then(function (cancelled) {
          phase(report, 'primary-cancel', cancelled ? 'cancelled' : 'cancel-failed',
            cancelled
              ? '已取消阿里 copy 任务（taskId ' + report.primaryTaskId + '），不让它在后台走普通上传'
              : '阿里 copy 取消未确认（' + (report.primaryTaskId ? 'taskId ' + report.primaryTaskId : '未拿到 taskId') + '），仍按铁律弃源');
          /* ③ MISS：立即夸克兜底下发 */
          var fc = makeCmd(r, { srcDrive: fallback.srcDrive, srcDir: fallback.srcDir, names: fallback.names }, 'fallback');
          report.commands.push(fc);
          phase(report, 'fallback-submit', 'copy',
            '立即下发夸克 /api/fs/copy（download→upload）到同一 115 目标目录，作为兜底');
          return submitCopy(adapter, fc).then(function (fbCmd) {
            if (!fbCmd.ok) return fail('夸克兜底 copy 指令被拒绝：' + fbCmd.responseDetail, 'fallback-submit');
            phase(report, 'fallback-submit', 'accepted',
              '夸克兜底 copy 已提交（HTTP ' + fbCmd.httpStatus + '），进入长回读证据闸');
            /* ④ 最终证据闸：长回读，只看 115 目标目录 */
            report._verifyPhase = 'verify';
            return verifyLanded(adapter, { dstDir: r.dstDir, names: r.names }, opts, report)
              .then(function (landed) {
                report.evidence.landed = landed;
                report.status = landed ? 'verified' : 'pending_verify';
                if (!landed) {
                  report.error = '两段式均已下发，但回读超时未在 115 目标目录确认文件；'
                    + '按证据闸不宣称落盘成功，任务保持挂起待复核';
                }
                phase(report, 'verify', landed ? 'verified' : 'pending_verify',
                  landed ? '目标目录回读确认文件，落盘成立' : report.error,
                  { verifyAttempts: report.verifyAttempts.length });
                return stop();   // 结束
              });
          });
        });
      })
      .catch(function (e) {
        if (e && e.__cineStop) {
          report.finishedAt = new Date().toISOString();
          return report;
        }
        report.status = 'failed';
        report.error = '两段式执行链异常：' + (e && e.message || e);
        phase(report, 'error', 'abort', report.error);
        report.finishedAt = new Date().toISOString();
        return report;
      });
  }

  /* ------------------------------------------------------------- v0.10 四步链主流程
   * 用户「按顺序依次执行」：① 115 直源 ② 磁力离线 ③ 阿里多候选逐个哈希
   * ④ 全部 MISS 才夸克兜底（类型门控）。
   * 【找与用分离】4 类源并发做存在性预检，但下发严格按 3→4 顺序。
   * 【搜索截止】阿里候选逐个 copy + 观察窗，首个 HIT 即停（剩余候选与夸克都不下发）。
   * 【类型门控】全 MISS：剧集/动漫自动夸克；影片默认 hold（relay_held），forceRelay 才放行。
   * 【诚实边界】① ② 属「115 直接拥有」：真实层不走 /api/fs/copy，磁力 add_offline_download
   *   未接线 → 只在 phases 如实标注，绝不伪造下发。 */
  function runFourStep(adapter, r, opts, report) {
    var cands = r.aliCandidates;
    var fb = r.fallback;
    var verifyReq = { dstDir: r.dstDir, names: r.names.slice() };

    report.strategy = {
      mode: 'four-step', chain: r.chain,
      decidedBy: 'OpenList',
      from: 'aliyun(multi:' + cands.length + ')', fallbackFrom: fb ? fb.srcDrive : null,
      to: r.dstDrive, contentType: r.contentType, type: r.type, forceRelay: r.forceRelay,
      note: '四步取源链：① 115 直源 / ② 磁力离线真实层未接线（如实标注）→ '
        + '③ 阿里 ' + cands.length + ' 个合规候选按序逐个对哈希，首个命中即【搜索截止】→ '
        + '④ 全部 MISS 才夸克 download→upload（'
        + (r.contentType === 'movie' && !r.forceRelay ? '影片默认不走、挂起' : '剧集自动 / forceRelay 强制') + '）'
    };

    function stop() { return Promise.reject({ __cineStop: true }); }
    function fail(msg, tag) {
      report.status = 'failed'; report.error = msg;
      phase(report, tag || 'error', 'abort', msg);
      return stop();
    }

    /* 幂等：同四步组合已 verified 则跳过 */
    if (opts.findExisting) {
      var prev = opts.findExisting(report.key);
      if (prev && prev.status === 'verified') {
        report.status = 'verified'; report.deduplicated = true; report.executed = false;
        report.evidence = { dedupOf: prev.id, note: '相同四步链组合已验证落盘，跳过重复提交' };
        phase(report, 'dedup', 'skip', '幂等命中');
        report.finishedAt = new Date().toISOString();
        return Promise.resolve(report);
      }
    }

    /* ① ② 真实层如实标注（不伪造下发） */
    phase(report, 'step1-115', 'no-cross-drive',
      '① 115 直源：资源本就在 115，无需 /api/fs/copy；本执行器只处理跨盘复制链');
    phase(report, 'step2-magnet', 'not-wired',
      '② 磁力离线（115 免存、卡 99% 需停滞检测）：真实下发需 OpenList add_offline_download API，'
      + '本执行器【未接线】，不伪造离线下发；停滞策略 stallPercent=' + r.magnetStallPolicy.stallPercent
      + '% / stallTimeoutSec=' + r.magnetStallPolicy.stallTimeoutSec + 's 仅作记录');

    /* 【找与用分离】4 类源并发存在性预检：3 类可复制源一次性并行 stat */
    var precheck = cands.map(function (c, i) {
      return { tag: '阿里候选#' + (i + 1), req: c };
    });
    if (fb) precheck.push({ tag: '夸克兜底', req: fb });

    return Promise.resolve()
      .then(function () {
        return Promise.all(precheck.map(function (pc) {
          return checkSources(adapter, pc.req).then(function (checks) {
            return { tag: pc.tag, checks: checks, exists: checks.every(function (c) { return c.exists; }) };
          });
        }));
      })
      .then(function (pres) {
        report.evidence.concurrentPrecheck = pres.map(function (p) {
          return { tag: p.tag, exists: p.exists, checks: p.checks };
        });
        phase(report, 'concurrent-precheck', 'probe',
          '4 类源并发存在性预检完成（找与用分离）：'
          + pres.map(function (p) { return p.tag + (p.exists ? '✓' : '✗'); }).join(' · '));
        /* 阿里候选逐个必须都存在；夸克兜底存在性在其真正被启用时才要求 */
        var aliMissing = pres.slice(0, cands.length).filter(function (p) { return !p.exists; });
        if (aliMissing.length) {
          return fail('阿里候选源文件存在性校验未通过（' + aliMissing.map(function (p) { return p.tag; }).join('、')
            + '），未下发任何复制指令', 'ali-check');
        }
        return ensureDest(adapter, r);
      })
      .then(function (dest) {
        report.evidence.destination = dest;
        if (!dest.ok) return fail('目标目录不可用：' + dest.detail, 'dest');
        return null;
      })
      /* ③ 阿里候选队列：逐个 copy + 观察窗，首个 HIT 即截止（递归串行） */
      .then(function () {
        function probeAli(i) {
          if (i >= cands.length) return Promise.resolve(null);  // 全 MISS
          var c = cands[i];
          var cmd = makeCmd(r, { srcDrive: 'aliyun', srcDir: c.srcDir, names: c.names }, 'ali#' + (i + 1));
          report.commands.push(cmd);
          if (!report.command) report.command = cmd;
          phase(report, 'ali-probe', 'copy',
            '试探阿里候选#' + (i + 1) + '/' + cands.length + '：下发 /api/fs/copy 对哈希（不预知命中）');
          return submitCopy(adapter, cmd).then(function (c2) {
            if (!c2.ok) {
              report.aliProbes.push({ index: i + 1, result: 'MISS', reason: 'COPY_REJECTED',
                detail: '阿里候选#' + (i + 1) + ' copy 被拒绝：' + c2.responseDetail });
              phase(report, 'ali-probe', 'rejected', '候选#' + (i + 1) + ' copy 被拒绝，视同未命中，继续下一个');
              return probeAli(i + 1);
            }
            phase(report, 'ali-observe', 'probe',
              '候选#' + (i + 1) + ' 进入秒传观察窗（' + report.rapidWindowMs + ' ms）');
            return observeRapidWindow(adapter, verifyReq, opts, report).then(function (obs) {
              var hit = obs.result === 'HIT';
              report.aliProbes.push({ index: i + 1, result: hit ? 'HIT' : 'MISS',
                reason: hit ? 'RAPID_LANDED' : 'RAPID_TIMEOUT',
                probes: obs.probes, elapsedMs: obs.elapsedMs });
              if (hit) {
                phase(report, 'ali-observe', 'HIT',
                  '候选#' + (i + 1) + ' 观察窗内秒级落盘 → 判定哈希命中；【搜索截止】：'
                  + '剩余 ' + (cands.length - i - 1) + ' 个阿里候选与夸克都不再试探',
                  { probes: obs.probes, elapsedMs: obs.elapsedMs });
                return { hit: true, index: i + 1, obs: obs };
              }
              phase(report, 'ali-observe', 'MISS',
                '候选#' + (i + 1) + ' 观察窗未落盘 → 未命中（OpenList 已自动转普通上传、不中断），继续下一个',
                { probes: obs.probes, elapsedMs: obs.elapsedMs });
              return probeAli(i + 1);
            });
          });
        }
        return probeAli(0);
      })
      .then(function (aliResult) {
        /* 命中即截止：报告落盘证据，夸克不动 */
        if (aliResult && aliResult.hit) {
          report.searchStopped = true;
          report.status = 'verified';
          report.executed = true;
          report.evidence.landed = true;
          report.rapid = { result: 'HIT', reason: 'RAPID_LANDED', hitIndex: aliResult.index,
            probes: aliResult.obs.probes, elapsedMs: aliResult.obs.elapsedMs };
          phase(report, 'search-stop', 'HIT',
            '阿里候选#' + aliResult.index + ' 首个命中 → 搜索截止，夸克兜底不下发');
          return stop();
        }
        /* 全部 MISS：类型门控 */
        report.aliDropped = true;
        report.rapid = { result: 'MISS', reason: 'ALL_MISS', hitIndex: null };
        phase(report, 'ali-all-miss', 'MISS',
          '逐个试探 ' + cands.length + ' 个阿里候选全部未命中 → 弃用阿里源；进入 ④ 夸克门控');

        var movieHold = r.contentType === 'movie' && !r.forceRelay;
        if (movieHold) {
          report.relayHeld = true;
          report.heldReason = '影片默认不走夸克 download→upload（几十 G 太慢、且夸克有的 115 一般也有）；'
            + '挂起并提示改用 115 直源/磁力/阿里，或显式 forceRelay 强制';
          report.status = 'relay_held';
          phase(report, 'step4-gate', 'HELD', '内容类型门控：' + report.heldReason);
          return stop();
        }
        if (!fb) {
          report.relayHeld = true;
          report.heldReason = '阿里全 MISS 且未提供夸克兜底源(fallback)：无人接管，挂起，不伪造落盘';
          report.status = 'relay_held';
          phase(report, 'step4-gate', 'HELD', report.heldReason);
          return stop();
        }
        /* ④ 夸克兜底：剧集自动 或 forceRelay 强制 */
        var fbp = report.evidence.concurrentPrecheck[cands.length];
        if (!fbp || !fbp.exists) {
          return fail('夸克兜底源源文件存在性校验未通过，未下发夸克复制指令', 'fallback-check');
        }
        var fc = makeCmd(r, { srcDrive: fb.srcDrive, srcDir: fb.srcDir, names: fb.names }, 'fallback');
        report.commands.push(fc);
        report.fallbackTriggered = true;
        phase(report, 'step4-fallback', 'copy',
          '④ 下发夸克 /api/fs/copy（download→upload）到 115：'
          + (r.forceRelay ? 'forceRelay 强制' : '剧集/动漫自动兜底，无需确认'));
        return submitCopy(adapter, fc).then(function (c3) {
          if (!c3.ok) return fail('夸克兜底 copy 指令被拒绝：' + c3.responseDetail, 'step4-fallback');
          phase(report, 'step4-fallback', 'accepted', '夸克兜底 copy 已提交，进入长回读证据闸');
          report._verifyPhase = 'verify';
          return verifyLanded(adapter, verifyReq, opts, report).then(function (landed) {
            report.evidence.landed = landed;
            report.status = landed ? 'verified' : 'pending_verify';
            report.executed = true;
            if (!landed) {
              report.error = '四步链已下发但回读超时未在 115 确认文件；按证据闸不宣称落盘，挂起待复核';
            }
            phase(report, 'verify', landed ? 'verified' : 'pending_verify',
              landed ? '目标目录回读确认文件，落盘成立' : report.error,
              { verifyAttempts: report.verifyAttempts.length });
            return stop();
          });
        });
      })
      .catch(function (e) {
        if (e && e.__cineStop) {
          report.finishedAt = new Date().toISOString();
          return report;
        }
        report.status = 'failed';
        report.error = '四步链执行异常：' + (e && e.message || e);
        phase(report, 'error', 'abort', report.error);
        report.finishedAt = new Date().toISOString();
        return report;
      });
  }

  /* ------------------------------------------------------------- 单源主流程（v0.8 兼容） */
  function runSingle(adapter, r, opts, report) {
    report.strategy = {
      from: r.srcDrive, to: r.dstDrive,
      decidedBy: 'OpenList',
      policy: r.srcDrive === r.dstDrive ? 'direct' : 'download-upload',
      note: r.srcDrive === r.dstDrive
        ? '同盘整理：不产生跨盘复制，仅按目标目录归置。'
        : '应用只下发「从哪个盘到哪个盘」，秒传 / 下载上传由 OpenList 自行判定。'
    };
    if (opts.findExisting) {
      var prev = opts.findExisting(report.key);
      if (prev && prev.status === 'verified') {
        report.status = 'verified';
        report.deduplicated = true;
        report.evidence = { dedupOf: prev.id, note: '相同源目录 + 文件 + 目标目录已验证落盘，跳过重复提交' };
        report.finishedAt = new Date().toISOString();
        return Promise.resolve(report);
      }
    }
    return Promise.resolve().then(function () { return checkSources(adapter, r); })
      .then(function (srcChecks) {
        report.evidence.sources = srcChecks;
        if (srcChecks.some(function (c) { return !c.exists; })) {
          report.status = 'failed';
          report.error = '源文件存在性校验未通过，未下发任何复制指令';
          return null;
        }
        return ensureDest(adapter, r);
      })
      .then(function (dest) {
        if (!dest) return null;
        report.evidence.destination = dest;
        if (!dest.ok) {
          report.status = 'failed';
          report.error = '目标目录不可用：' + dest.detail;
          return null;
        }
        if (r.srcDrive === r.dstDrive && r.srcDir === r.dstDir) {
          report.command = { endpoint: null, note: '源目录与目标目录相同，无需复制', executed: false };
          return { skipped: true };
        }
        var cmd = makeCmd(r, { srcDrive: r.srcDrive, srcDir: r.srcDir, names: r.names }, 'single');
        report.commands.push(cmd);
        report.command = cmd;
        return submitCopy(adapter, cmd).then(function (c) {
          report.executed = true;
          if (!c.ok) {
            report.status = 'failed';
            report.error = 'OpenList 拒绝复制指令：' + c.responseDetail;
            return { failed: true };
          }
          return { failed: false };
        });
      })
      .then(function (outcome) {
        if (!outcome || outcome.failed) { report.finishedAt = new Date().toISOString(); return report; }
        return verifyLanded(adapter, r, opts, report).then(function (landed) {
          report.evidence.landed = landed;
          report.status = landed ? 'verified' : 'pending_verify';
          if (!landed) {
            report.error = '复制指令已提交，但回读超时未在目标目录确认文件；'
              + '按证据闸不宣称落盘成功，任务保持挂起待复核';
          }
          report.finishedAt = new Date().toISOString();
          return report;
        });
      })
      .catch(function (e) {
        report.status = 'failed';
        report.error = '执行链异常：' + e.message;
        report.finishedAt = new Date().toISOString();
        return report;
      });
  }

  /* ------------------------------------------------------------- run 入口 */
  function run(adapter, req, opts) {
    opts = opts || {};
    var config = opts.config || {};
    var v = validateRequest(req, config);
    var isFour = !!(v.request && v.request.fourStep);
    var report = {
      id: id(), at: new Date().toISOString(), mode: 'real', version: VERSION,
      status: 'rejected', executed: false, deduplicated: false,
      request: v.request, key: v.ok ? executionKey(v.request) : null,
      errors: v.errors.slice(), blockedBy: v.blockedBy,
      strategy: null, evidence: {}, command: null, commands: [], verifyAttempts: [],
      phases: [],
      /* 两段式结果字段 */
      twoStage: v.request && v.request.twoStage,
      rapidWindowMs: (v.request && v.request.rapidWindowMs) || opts.rapidWindowMs || DEFAULTS.rapidWindowMs,
      rapid: null, aliDropped: false, fallbackTriggered: false, primaryLinger: false,
      /* v0.10 四步链结果字段 */
      fourStep: isFour,
      chain: isFour ? v.request.chain.slice() : null,
      aliCandidates: isFour ? (v.request.aliCandidates || []).length : 0,
      aliProbes: [], searchStopped: false,
      contentType: isFour ? v.request.contentType : null,
      type: isFour ? v.request.type : null,
      forceRelay: isFour ? v.request.forceRelay : false,
      relayHeld: false, heldReason: '',
      concurrentPrecheck: isFour,
      error: null, finishedAt: null
    };
    if (!v.ok) { report.finishedAt = new Date().toISOString(); return Promise.resolve(report); }

    if (isFour) return runFourStep(adapter, v.request, opts, report);
    if (report.twoStage) return runTwoStage(adapter, v.request, opts, report);
    return runSingle(adapter, v.request, opts, report);
  }

  /* 对 pending_verify 的记录重新回读（不重新下发复制） */
  function recheck(adapter, record, opts) {
    opts = opts || {};
    var v = validateRequest(record && record.request, opts.config || {});
    if (!v.ok) return Promise.resolve({ ok: false, errors: v.errors });
    var r = v.request;
    return readTargets(adapter, r).then(function (checks) {
      var all = allPresent(checks);
      return {
        ok: true, verified: all, status: all ? 'verified' : 'pending_verify',
        at: new Date().toISOString(), checks: checks,
        note: all ? '回读确认文件已存在，可解除挂起' : '目标目录仍未见文件，保持挂起'
      };
    });
  }

  function summary(rec) {
    return {
      id: rec.id, at: rec.at, mode: rec.mode, status: rec.status,
      key: rec.key, title: rec.request && rec.request.title,
      srcDrive: rec.request && rec.request.srcDrive,
      dstDrive: rec.request && rec.request.dstDrive,
      dstDir: rec.request && rec.request.dstDir,
      names: rec.request && rec.request.names,
      executed: rec.executed, deduplicated: rec.deduplicated,
      verifyAttempts: (rec.verifyAttempts || []).length,
      blockedBy: rec.blockedBy, error: rec.error, finishedAt: rec.finishedAt,
      /* 两段式摘要 */
      twoStage: !!rec.twoStage,
      rapid: rec.rapid ? rec.rapid.result : null,
      aliDropped: !!rec.aliDropped,
      fallbackTriggered: !!rec.fallbackTriggered,
      primaryLinger: !!rec.primaryLinger,
      phases: (rec.phases || []).length,
      /* v0.10 四步链摘要 */
      fourStep: !!rec.fourStep,
      aliCandidates: rec.aliCandidates || 0,
      aliProbes: (rec.aliProbes || []).length,
      searchStopped: !!rec.searchStopped,
      contentType: rec.contentType || null,
      relayHeld: !!rec.relayHeld,
      forceRelay: !!rec.forceRelay
    };
  }

  return {
    VERSION: VERSION, DEFAULTS: DEFAULTS,
    validateRequest: validateRequest, executionKey: executionKey,
    run: run, recheck: recheck, summary: summary,
    observeRapidWindow: observeRapidWindow,
    isOk: isOk, joinPath: joinPath, isUnder: isUnder
  };
});
