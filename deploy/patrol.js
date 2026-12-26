/* ============================================================================
 * 影契 CineContract · 巡检调度器  v0.6.0
 * ----------------------------------------------------------------------------
 * 迁移自巡影 workflow-runtime.ts / daily-sweep-form.tsx / patrol-concurrency-form.tsx，
 * 但实现为**零依赖纯逻辑 + 依赖注入**：所有 IO（读写 state、执行任务、发通知、审计）
 * 由 server.js 注入，因此本模块可在 Node 里直接单测，不需要起定时器或网络。
 *
 * 规格（docs/06 第 4 节）：
 *   · 每日最多 6 个时间点（HH:mm，北京时间，不依赖容器 TZ）
 *   · maxConcurrentRuns 控制「同时处理几部作品」（1–5），保护 OpenList copy 队列
 *   · claim key = YYYY-MM-DD#HH:mm，写进 state.sweepClaims，重启也不重复
 *   · catchUpMissed：当天已过但未认领的时间点补跑一次（合并成一条，不逐个补）
 *   · 巡检对象：DEGRADED_PENDING 重跑 / 剧集输出缺集清单 / OBTAINED 不动
 *   · 结果合并成一条「每日巡检摘要」；任务级事件另由 notifyTaskEvent 逐条推，24h 去重
 *
 * 时区：固定 Asia/Shanghai，用 UTC+8 偏移手算，不依赖 Intl / TZ 环境变量。
 * 诚实边界：巡检触发的重跑仍走 simulation，只生成指令、不真实落盘。
 * ==========================================================================*/
'use strict';

var VERSION = '0.7.0';
var MAX_SWEEP_TIMES = 6;
var MAX_CONCURRENCY = 5;
var CLAIM_TTL_DAYS = 7;
var NOTIFY_TTL_MS = 24 * 3600 * 1000;
var DEFAULT_STATES = ['OBTAINED', 'NO_CONFORMING_RESOURCE', 'DEGRADED_PENDING', 'NO_COVERAGE'];

function clone(o) { return JSON.parse(JSON.stringify(o)); }
function now() { return new Date().toISOString(); }

function defaultPatrol() {
  return {
    enabled: false,                 // 仍默认停用：没填 SendKey 之前不跑、不推、不报错
    dailySweepTimes: ['06:00'],
    maxConcurrentRuns: 1,
    tickSeconds: 30,
    catchUpMissed: true,
    notify: {
      /* v0.7 用户拍板：主渠道 Server酱 Turbo（免实名、免费 5 条/天）。
       * 注意 enabled 仍为 false，且没有 SendKey 时 send() 会明确返回「未配置」而不伪造成功。 */
      channel: 'serverchan',
      token: '', sendKey: '', appToken: '', webhook: '',
      dailyDigest: false,          // v0.31.38：巡检摘要不推送，额度只留落盘成功/需人工干预
      onStates: DEFAULT_STATES.slice(),
      onTaskEvents: false          // 保持关：5 条/天额度下不逐条推，避免超额
    }
  };
}

function mergePatrol(raw) {
  var d = defaultPatrol(), r = raw || {};
  return {
    enabled: r.enabled === true,
    dailySweepTimes: Array.isArray(r.dailySweepTimes) ? r.dailySweepTimes.slice() : d.dailySweepTimes,
    maxConcurrentRuns: Number(r.maxConcurrentRuns) || d.maxConcurrentRuns,
    tickSeconds: Number(r.tickSeconds) || d.tickSeconds,
    catchUpMissed: r.catchUpMissed !== false,
    notify: Object.assign({}, d.notify, r.notify || {})
  };
}

var HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function toMinutes(t) {
  var m = HHMM_RE.exec(String(t || '').trim());
  return m ? (Number(m[1]) * 60 + Number(m[2])) : null;
}

/** 校验并归一化配置；返回 {ok, cfg, errors}。非法值不静默吞掉。 */
function validate(raw) {
  var cfg = mergePatrol(raw), errors = [];
  var times = [];
  cfg.dailySweepTimes.forEach(function (t) {
    var s = String(t || '').trim();
    if (toMinutes(s) == null) { errors.push('时间点「' + s + '」格式非法，应为 HH:mm（00:00–23:59）'); return; }
    if (times.indexOf(s) < 0) times.push(s);
  });
  if (times.length > MAX_SWEEP_TIMES) errors.push('每天最多 ' + MAX_SWEEP_TIMES + ' 个时间点，当前 ' + times.length + ' 个');
  times.sort(function (a, b) { return toMinutes(a) - toMinutes(b); });
  cfg.dailySweepTimes = times.length ? times : defaultPatrol().dailySweepTimes;
  cfg.maxConcurrentRuns = Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(cfg.maxConcurrentRuns)));
  cfg.tickSeconds = Math.min(3600, Math.max(5, Math.floor(cfg.tickSeconds)));
  var ch = cfg.notify.channel;
  if (['none', 'pushplus', 'serverchan', 'wxpusher', 'wecom', 'webhook'].indexOf(ch) < 0) {
    errors.push('未知通知渠道：' + ch);
    cfg.notify.channel = 'none';
  }
  if (!Array.isArray(cfg.notify.onStates)) cfg.notify.onStates = DEFAULT_STATES.slice();
  return { ok: errors.length === 0, cfg: cfg, errors: errors };
}

/* ------------------------------------------------------- 北京时间（UTC+8） */
function beijing(ms) {
  var d = new Date((ms == null ? Date.now() : ms) + 8 * 3600 * 1000);
  var p = function (n) { return String(n).padStart(2, '0'); };
  return {
    date: d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()),
    hhmm: p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()),
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
    weekday: d.getUTCDay()
  };
}

function claimKey(date, time) { return date + '#' + time; }

/**
 * 计算本次 tick 应该触发的时间点。
 * 同一 tick 内多个到期时间点合并返回，由 runOnce 一次性认领，避免重复跑。
 */
function dueSlots(times, nowMs, claims, catchUpMissed) {
  var b = beijing(nowMs), out = [];
  var c = claims || {};
  (times || []).forEach(function (t) {
    var mins = toMinutes(t);
    if (mins == null) return;
    var key = claimKey(b.date, t);
    if (c[key]) return;                                    // 已认领
    if (mins > b.minutes) return;                          // 还没到
    var missed = b.minutes - mins;
    /* 正常触发窗口：时间点后 90 分钟内（tick 可能略晚） */
    if (missed <= 90) out.push({ time: t, key: key, missed: missed > 0, catchUp: false });
    else if (catchUpMissed) out.push({ time: t, key: key, missed: true, catchUp: true });
  });
  return { date: b.date, hhmm: b.hhmm, due: out };
}

function pruneClaims(claims, nowMs) {
  var keep = {}, limit = beijing(nowMs).date;
  var d = new Date(Date.now() - CLAIM_TTL_DAYS * 86400 * 1000 + 8 * 3600 * 1000)
    .toISOString().slice(0, 10);
  Object.keys(claims || {}).forEach(function (k) {
    var day = k.split('#')[0];
    if (day >= d && day <= limit) keep[k] = claims[k];
  });
  return keep;
}

/* ------------------------------------------------------------- 通知去重 */
function shouldNotify(sent, taskId, state, nowMs) {
  var key = String(taskId) + '|' + String(state);
  var last = sent && sent[key];
  if (!last) return true;
  return ((nowMs == null ? Date.now() : nowMs) - new Date(last).getTime()) > NOTIFY_TTL_MS;
}
function pruneSent(sent, nowMs) {
  var keep = {}, t = nowMs == null ? Date.now() : nowMs;
  Object.keys(sent || {}).forEach(function (k) {
    if (t - new Date(sent[k]).getTime() < NOTIFY_TTL_MS * 2) keep[k] = sent[k];
  });
  return keep;
}

/* --------------------------------------------------------------- 内容组装 */
/* 全部脱敏：只推片名 + 状态 + 简短原因 + 数量统计，绝不含路径/凭据/提取码 */
function clip(s, n) { return String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').slice(0, n || 180); }
function listText(v, limit) {
  if (!Array.isArray(v)) return '';
  return v.map(function (x) { return typeof x === 'object' ? (x.episode || x.ep || x.name || '') : x; })
    .filter(function (x) { return x !== '' && x != null; }).slice(0, limit || 12).join(',');
}
function qualityText(v) {
  if (!v) return '';
  if (typeof v === 'string') return clip(v, 100);
  var out = [];
  if (v.resolution) out.push(v.resolution);
  if (v.width && v.height) out.push(v.width + '×' + v.height);
  if (v.bitrateMbps || v.videoBitrateMbps) out.push('码率约 ' + Number(v.bitrateMbps || v.videoBitrateMbps).toFixed(1) + 'Mbps');
  if (v.sizeGB || v.totalGB) out.push('约 ' + Number(v.sizeGB || v.totalGB).toFixed(1) + 'GB');
  return out.join(' · ');
}

function taskEventContent(title, state, action, result) {
  result = result || {};
  var map = {
    OBTAINED: '已入库', NO_CONFORMING_RESOURCE: '有资源但没有一条符合格式契约（按契约不添加）',
    NO_COVERAGE: '健康源下确认暂无资源', DEGRADED_PENDING: '源不健康，证据不足，已挂起待补搜'
  };
  return [
    '**' + String(title || '未命名') + '**', '',
    '- 结果：' + state + '（' + (map[state] || '见控制台') + '）',
    result.trigger ? '- 触发：' + clip(result.trigger, 80) : '',
    action ? '- 动作：' + action : '',
    result.episodes || result.newEpisodes ? '- 新增集：' + (listText(result.episodes || result.newEpisodes) || result.newEpisodes) : '',
    result.source || result.sources ? '- 来源：' + clip(result.source || result.sources, 120) : '',
    result.quality || result.sizeGB || result.totalGB ? '- 质量/体积：' + (qualityText(result.quality) || qualityText(result)) : '',
    result.skipped || result.skipReason ? '- 跳过：' + clip(result.skipReason || result.skipped, 180) : '',
    result.nextAction ? '- 下一步：' + clip(result.nextAction, 180) : '',
    '', '> 只生成指令、未真实落盘。详情见影契控制台。'
  ].filter(function (x) { return x !== ''; }).join('\n');
}

function digestContent(report) {
  var d = report.degraded || {}, s = report.series || {};
  var lines = [
    '**今日巡检 · ' + report.date + '**', '',
    '- 触发：' + (report.trigger === 'manual' ? '手动试跑' : '定时 ' + report.slots.map(function (x) { return x.time; }).join(' / ')),
    '- 任务总数：' + report.tasksTotal + ' ｜ 本次处理：' + report.tasksScanned,
    '- 挂起待补：' + d.total + '（本轮恢复 ' + d.recovered + '、仍挂起 ' + d.stillPending + '）',
    '- 剧集缺集清单：' + s.total + ' 部（只输出清单，不自动补）',
    '- 已入库未动：' + report.obtained
  ];
  if (report.reruns && report.reruns.length) {
    lines.push('', '**本轮重跑**');
    report.reruns.slice(0, 8).forEach(function (x) {
      lines.push('- ' + x.title + '：' + x.before + ' → ' + x.after);
    });
  }
  var details = report.details || report.subs && report.subs.rerun || [];
  if (details.length) {
    lines.push('', '**作品明细**');
    details.slice(0, 8).forEach(function (x) {
      var status = x.status || x.result || (x.error ? '失败' : '已处理');
      var bits = [clip(x.title || x.name || '未命名', 42), status];
      if (x.episodes || x.newEpisodes) bits.push('新增 ' + (listText(x.episodes || x.newEpisodes) || x.newEpisodes) + ' 集');
      if (x.source || x.sources) bits.push('来源 ' + clip(x.source || x.sources, 50));
      if (x.quality || x.sizeGB || x.totalGB) bits.push(qualityText(x.quality) || qualityText(x));
      if (x.skipReason || x.skipped) bits.push('跳过 ' + clip(x.skipReason || x.skipped, 70));
      if (x.nextAction) bits.push('下一步 ' + clip(x.nextAction, 70));
      lines.push('- ' + bits.join(' · '));
    });
  }
  lines.push('', '> 巡检只做判定与指令生成，未产生任何真实落盘动作。');
  return lines.join('\n').slice(0, 1000);
}

/* --------------------------------------------------------------- 单次巡检 */
/**
 * @param deps {loadState, saveState, audit, execute, probe, sendNotify}
 *   execute(contract, scenario) -> {result:{state,...}, record:{...}}
 *   probe() -> Promise<{service:{reachable}, drives:{...}}>  可为空
 *   sendNotify(title, content) -> Promise<{ok,...}>
 */
/* ------------------------------------------------ 订阅侧扫描（v0.22.7）
 * 巡影那套原本只扫模拟任务 tasks，扫不到真实追更的剧。这里补一层：把订阅里
 * 「卡住没走完」的挑出来，并尽量算出缺集清单。
 * 判定卡住的口径（四条，任一命中即列）：
 *   ① status=manual —— 完结状态未知，没人拍板
 *   ② failures>0 —— 连续失败过
 *   ③ missingEpisodes 非空 —— 已知有缺集
 *   ④ lastCheck 超过 48 小时 —— 长久没动，疑似停更
 * 缺集清单只在 authorityTotal 已知时才算得出绝对值；未知就报「已收几集、到第几集」。 */
function scanSubs(subs, opts) {
  var nowMs = (opts && opts.nowMs) || Date.now();
  var idleH = (opts && opts.idleHours) || 48;
  var out = [];
  (subs || []).forEach(function (s) {
    if (!s) return;
    var why = [];
    var col = (s.collected || []).slice().sort(function (a, b) { return a - b; });
    var colN = col.length;
    var maxC = colN ? col[colN - 1] : 0;
    var auth = Number(s.authorityTotal) || 0;

    /* v0.22.8：manual 本身不是卡住。人工确认过的剧（如光阴之外已确认到第 48 集、盘上收齐）
     * 没有缺集、没有失败时不该进清单，否则每次都会报一条「卡住」的噪音。 */
    if (s.status === 'manual') {
      var hasGap = Array.isArray(s.missingEpisodes) && s.missingEpisodes.length > 0;
      var endedByHuman = String(s.endedReason || '').indexOf('手动确认') >= 0;
      if (!hasGap && !endedByHuman && !(Number(s.failures) > 0)) why.push('完结状态未知（manual）');
    }
    if (Number(s.failures) > 0) why.push('连续失败 ' + s.failures + ' 次');
    if (Array.isArray(s.missingEpisodes) && s.missingEpisodes.length) {
      why.push('已知缺集 ' + s.missingEpisodes.length + ' 集');
    }
    var lc = s.lastCheck ? Date.parse(s.lastCheck) : 0;
    var hours = lc ? Math.round((nowMs - lc) / 3600000) : -1;
    if (lc && hours >= idleH) why.push('已 ' + hours + ' 小时未巡检');

    var missing = [], ahead = [];
    if (auth > 0) {
      var set = Object.create(null);
      col.forEach(function (n) { set[n] = 1; });
      /* v0.22.7 分两类：maxCollected 之前缺的算「历史缺口」，按用户口径不补；
       * 之后到 authority 的算「待追」——但只列一个追更窗口（默认 10 集），
       * 不把 165 集的历史差一次性铺出来，否则每轮都会去抓早就播完的集。 */
      var win = Number(opts && opts.window) || 10;
      for (var n = 1; n <= Math.min(auth, maxC); n++) if (!set[n]) missing.push(n);
      for (var m = maxC + 1; m <= Math.min(auth, maxC + win); m++) if (!set[m]) ahead.push(m);
    }
    if (!why.length && !missing.length && !ahead.length) return;
    out.push({
      id: s.id, title: s.title, status: s.status, why: why,
      collected: colN, maxCollected: maxC, authority: auth,
      missing: missing.slice(0, 40), missingCount: missing.length,
      ahead: ahead.slice(0, 40), aheadCount: ahead.length,
      missingNote: auth > 0
        ? ('已收 ' + colN + ' 集（到第 ' + maxC + ' 集）｜权威 ' + auth +
           '｜前面缺 ' + missing.length + ' 集（不补）｜待追 ' + ahead.length + ' 集'
           + (ahead.length ? ('（第 ' + ahead.slice(0, 6).join(',') + (ahead.length > 6 ? '…' : '') + ' 集）') : ''))
        : ('权威集数未知，已收 ' + colN + ' 集，到第 ' + maxC + ' 集'),
      lastCheck: s.lastCheck || '', dir: s.principalDir || ''
    });
  });
  return out;
}

function runOnce(deps, opts) {
  opts = opts || {};
  var trigger = opts.trigger || 'manual';
  var slots = opts.slots || [];
  var nowMs = opts.nowMs || Date.now();
  var started = Date.now();
  var st = deps.loadState();
  var report = {
    id: 'patrol-' + started.toString(36), at: now(), trigger: trigger,
    date: beijing(nowMs).date, slots: slots.slice(),
    tasksTotal: st.tasks.length, tasksScanned: 0,
    degraded: { total: 0, recovered: 0, stillPending: 0 },
    series: { total: 0, missing: [] }, obtained: 0,
    subs: { total: (st.subscriptions || []).length, stuck: [], rerun: [] },
    reruns: [], durationMs: 0, notified: null
  };

  var tasks = st.tasks.slice();
  var degradedTasks = tasks.filter(function (t) {
    return t.lastRun && t.lastRun.finalState === 'DEGRADED_PENDING';
  });
  var seriesTasks = tasks.filter(function (t) {
    return t.contract && t.contract.type === 'tv' && (!t.lastRun || t.lastRun.finalState !== 'OBTAINED');
  });
  tasks.forEach(function (t) {
    if (t.lastRun && t.lastRun.finalState === 'OBTAINED') report.obtained++;
  });
  report.degraded.total = degradedTasks.length;
  report.series.total = seriesTasks.length;

  /* 剧集缺集清单：只输出、不自动补（等你确认） */
  seriesTasks.forEach(function (t) {
    var c = t.contract || {};
    report.series.missing.push({
      id: t.id, title: t.title,
      season: c.season || '未指定', episode: c.episode || '未指定',
      note: '契约只声明了单集/当前集；应有集数需人工或后续元数据补齐，本轮不自动补'
    });
  });

  /* 源健康复探：真实请求 OpenList（若注入了 probe）。失败时不重跑、不误报恢复。 */
  var probePromise = deps.probe ? Promise.resolve().then(function () { return deps.probe(); })
    : Promise.resolve(null);

  return probePromise.then(function (probe) {
    report.probe = probe ? {
      reachable: !!(probe.service && probe.service.reachable),
      drives: Object.keys(probe.drives || {}).map(function (k) { return { drive: k, status: probe.drives[k].status }; })
    } : null;

    /* 并发队列：maxConcurrentRuns 控制同时处理的作品数 */
    var cfg = validate(st.patrol).cfg;
    var limit = cfg.maxConcurrentRuns;
    var queue = degradedTasks.slice();
    var cursor = 0;
    function worker() {
      if (cursor >= queue.length) return Promise.resolve();
      var t = queue[cursor++];
      report.tasksScanned++;
      /* 有 probe 且服务不可达 → 源未恢复，保持挂起，不重跑也不误判 */
      if (probe && !(probe.service && probe.service.reachable)) {
        report.degraded.stillPending++;
        return worker();
      }
      return Promise.resolve().then(function () {
        return deps.execute(t.contract, t.scenario);
      }).then(function (out) {
        var after = out && out.result && out.result.state;
        report.reruns.push({ id: t.id, title: t.title, before: 'DEGRADED_PENDING', after: after });
        if (after === 'DEGRADED_PENDING') report.degraded.stillPending++;
        else report.degraded.recovered++;
        /* 回写任务状态 */
        var s2 = deps.loadState();
        s2.tasks.forEach(function (x) {
          if (x.id === t.id && out && out.record) { x.status = 'ran'; x.lastRun = out.record; }
        });
        deps.saveState(s2);
      }).catch(function (e) {
        report.degraded.stillPending++;
        report.reruns.push({ id: t.id, title: t.title, before: 'DEGRADED_PENDING', after: 'ERROR: ' + (e && e.message) });
      }).then(worker);
    }
    var workers = [];
    for (var i = 0; i < Math.min(limit, queue.length); i++) workers.push(worker());
    return Promise.all(workers);
  }).then(function () {
    /* ---- 订阅侧：发现卡住 → 列缺集清单 → 按需重跑（v0.22.7） ---- */
    var sSub = deps.loadState();
    var stuck = scanSubs(sSub.subscriptions, { nowMs: nowMs, idleHours: 48 });
    report.subs.stuck = stuck;
    report.subs.stuckCount = stuck.length;
    report.subs.missingTotal = stuck.reduce(function (a, x) { return a + (x.aheadCount || 0); }, 0);
    deps.audit('PATROL_SUB', '订阅体检：' + report.subs.total + ' 条中卡住 ' + stuck.length
      + ' 条，待追 ' + report.subs.missingTotal + ' 集', { trigger: trigger });
    stuck.forEach(function (x) {
      deps.audit('PATROL_SUB_ITEM', x.title + '：' + x.why.join('；') + '｜' + x.missingNote, { id: x.id });
    });

    /* 重跑只挑「失败过」或「已知缺集」的，manual 只列单不硬追，避免瞎抓；
     * 每轮最多 maxConcurrentRuns 部，防止把盘和源一起压垮。 */
    if (!deps.rerunSubscription) return null;
    var limitS = validate(deps.loadState().patrol).cfg.maxConcurrentRuns || 1;
    var targets = stuck.filter(function (x) {
      return x.why.some(function (w) { return w.indexOf('连续失败') >= 0 || w.indexOf('已知缺集') >= 0; });
    }).slice(0, limitS);
    var chainS = Promise.resolve();
    targets.forEach(function (x) {
      chainS = chainS.then(function () {
        var before = x.collected;
        return deps.rerunSubscription(x.id).then(function (out) {
          var stA = deps.loadState();
          var cur = (stA.subscriptions || []).filter(function (y) { return y.id === x.id; })[0] || {};
          var after = (cur.collected || []).length;
          report.subs.rerun.push({ id: x.id, title: x.title, before: before, after: after, delta: after - before });
          deps.audit('PATROL_SUB_RERUN', x.title + ' 重跑：' + before + ' → ' + after + ' 集', { id: x.id });
        }).catch(function (e) {
          report.subs.rerun.push({ id: x.id, title: x.title, before: before, after: before, error: e.message });
          deps.audit('PATROL_SUB_RERUN_FAIL', x.title + ' 重跑失败：' + e.message, { id: x.id });
        });
      });
    });
    return chainS;
  }).then(function () {
    /* 认领：一次巡检把本 tick 所有到期时间点一起吃掉 */
    var s3 = deps.loadState();
    s3.sweepClaims = pruneClaims(s3.sweepClaims || {}, nowMs);
    slots.forEach(function (sl) { s3.sweepClaims[sl.key] = now(); });
    report.durationMs = Date.now() - started;
    s3.patrolRuns = s3.patrolRuns || [];
    s3.patrolRuns.unshift(clone(report));
    if (s3.patrolRuns.length > 50) s3.patrolRuns.length = 50;
    deps.saveState(s3);
    deps.audit('PATROL', '巡检完成：' + report.tasksScanned + ' 项重跑 / ' +
      report.degraded.recovered + ' 恢复 / ' + report.degraded.stillPending + ' 仍挂起',
      { id: report.id, trigger: trigger, durationMs: report.durationMs });
    return report;
  }).then(function (rep) {
    var cfg = validate(deps.loadState().patrol).cfg;
    var n = cfg.notify || {};
    if (!cfg.enabled && trigger === 'manual') return rep;   // 手动试跑也发，只是提示未启用
    /* Muse 2026-12-25 用户要求：巡检都不需要推送。dailyDigest=false 时巡检照常运行记账，
     * 但不发 Server酱摘要，notified 明确记 skipped（不记假成功、不留 null 失明）。
     * 事件推送（存成功/失败/卡住/掉线/看门狗）走 server.js sendNotifyOnce，不受此开关影响。
     * 恢复巡检推送：把巡检配置 notify.dailyDigest 改回 true 即可。 */
    if (n.dailyDigest === false) {
      rep.notified = { skipped: true, detail: '巡检推送已关闭（用户要求 2026-12-25）' };
      try {
        var sSkip = deps.loadState();
        var recSkip = (sSkip.patrolRuns || []).filter(function (x) { return x && x.id === rep.id; })[0];
        if (recSkip) { recSkip.notified = rep.notified; deps.saveState(sSkip); }
        deps.audit('NOTIFY_MUTED', '巡检摘要推送已关闭，本轮只记账不推送',
          { id: rep.id, trigger: trigger });
      } catch (eSkip) {}
      return rep;
    }
    if (n.channel === 'none' || !deps.sendNotify) return rep;
    return Promise.resolve().then(function () {
      return deps.sendNotify('影契 · 每日巡检摘要', digestContent(rep));
    }).then(function (r) {
      rep.notified = r && r.skipped
        ? { skipped: true, detail: '推送策略抑制：只推落盘成功/需人工干预' }
        : { ok: !!(r && r.ok), detail: r && r.detail };
      /* Muse 2026-12-25：推送结果回写 patrolRuns 并留审计。
       * 旧逻辑先落盘 clone（notified:null）后发送、结果只进内存，
       * 导致 49 条记录 notified 全 null，系统对自身推送完全失明。 */
      try {
        var sN = deps.loadState();
        var recN = (sN.patrolRuns || []).filter(function (x) { return x && x.id === rep.id; })[0];
        if (recN) { recN.notified = rep.notified; deps.saveState(sN); }
        deps.audit(rep.notified.skipped ? 'NOTIFY_MUTED' : (rep.notified.ok ? 'NOTIFY_SENT' : 'NOTIFY_FAIL'),
          '巡检摘要推送' + (rep.notified.skipped ? '已抑制' : (rep.notified.ok ? '成功' : '失败')) + '：' + String(rep.notified.detail || '').slice(0, 100),
          { id: rep.id, trigger: trigger });
      } catch (eN) {}
      return rep;
    }).catch(function (e) {
      rep.notified = { ok: false, detail: e.message };
      try { deps.audit('NOTIFY_FAIL', '巡检摘要推送异常：' + String(e.message || e).slice(0, 100), { id: rep.id, trigger: trigger }); } catch (eN2) {}
      return rep;
    });
  });
}

/* --------------------------------------------------------- 任务级事件通知 */
function notifyTaskEvent(deps, taskId, title, result) {
  var st = deps.loadState();
  var cfg = validate(st.patrol).cfg;
  var n = cfg.notify || {};
  if (!cfg.enabled || n.channel === 'none' || n.onTaskEvents !== true) {
    return Promise.resolve({ skipped: true, detail: '未启用任务级推送' });
  }
  var state = result && result.state;
  if ((n.onStates || []).indexOf(state) < 0) return Promise.resolve({ skipped: true, detail: '该状态不在推送名单' });
  var nowMs = Date.now();
  if (!shouldNotify(st.notifySent, taskId, state, nowMs)) {
    return Promise.resolve({ skipped: true, detail: '24 小时内已推过，去重跳过' });
  }
  var action = result && result.route && result.route.action;
  return Promise.resolve().then(function () {
    return deps.sendNotify('影契 · ' + title, taskEventContent(title, state, action, result));
  }).then(function (r) {
    if (r && r.skipped) {
      deps.audit('NOTIFY_MUTED', '任务级推送已抑制（只推落盘成功/需人工干预）：' + title + ' → ' + state,
        { channel: n.channel });
      return r;
    }
    var s2 = deps.loadState();
    s2.notifySent = pruneSent(s2.notifySent || {}, nowMs);
    s2.notifySent[String(taskId) + '|' + String(state)] = new Date(nowMs).toISOString();
    deps.saveState(s2);
    deps.audit('NOTIFY', '任务级推送：' + title + ' → ' + state,
      { ok: !!(r && r.ok), channel: n.channel });
    return r;
  });
}

/* --------------------------------------------------------------- 定时器 */
function start(deps) {
  var timer = null, running = false;
  function tick() {
    if (running) return;
    var st = deps.loadState();
    var cfg = validate(st.patrol).cfg;
    if (!cfg.enabled) return;
    var due = dueSlots(cfg.dailySweepTimes, Date.now(), st.sweepClaims || {}, cfg.catchUpMissed);
    if (!due.due.length) return;
    running = true;
    Promise.resolve().then(function () {
      return runOnce(deps, { trigger: 'scheduled', slots: due.due });
    }).catch(function (e) { deps.audit('PATROL_ERROR', '定时巡检失败：' + e.message); })
      .then(function () { running = false; });
  }
  timer = setInterval(tick, Math.max(5, validate(deps.loadState().patrol).cfg.tickSeconds) * 1000);
  if (timer.unref) timer.unref();
  return { stop: function () { clearInterval(timer); }, tick: tick, running: function () { return running; } };
}

module.exports = {
  VERSION: VERSION, MAX_SWEEP_TIMES: MAX_SWEEP_TIMES, MAX_CONCURRENCY: MAX_CONCURRENCY,
  DEFAULT_STATES: DEFAULT_STATES,
  defaultPatrol: defaultPatrol, mergePatrol: mergePatrol, validate: validate,
  toMinutes: toMinutes, beijing: beijing, claimKey: claimKey, dueSlots: dueSlots,
  pruneClaims: pruneClaims, shouldNotify: shouldNotify, pruneSent: pruneSent,
  taskEventContent: taskEventContent, digestContent: digestContent,
  runOnce: runOnce, notifyTaskEvent: notifyTaskEvent, start: start, scanSubs: scanSubs
};
