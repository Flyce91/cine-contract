/**
 * 影契 CineContract · 追更订阅引擎  v0.1.0
 * ---------------------------------------------------------------------------
 * 对照方案表 P1 四条：
 *   ④ 剧集「追」按钮 → 建订阅 → 每日巡检 → 新集自动落盘 → 全收齐自动停
 *   ⑥ 一条链接若是「持续更新的目录型分享」→ 订阅此分享 → diff 新文件
 *   ⑤ TMDB status=Ended/Canceled 自动停（由 server.js 注入 Tmdb.resolveEnded）
 *   ⑦ 按季归档「剧名 (年份)/Season NN/」（由 server.js 落盘时算 targetDir）
 *
 * 设计原则（沿用 patrol.js 的零依赖 + 依赖注入）：
 *   · 本模块不碰 IO、不碰网络、不碰 state 文件；全部由调用方注入
 *   · 主盘粘性：订阅记住 principalSink + principalDir，新集优先回原盘原目录
 *   · 集号去重：collected[] 存已收集集号，绝不重复下发同一集
 *   · 完结判断：只有 Tmdb 明确返回 ended===true 才停；unknown 标黄人工确认
 *   · 傻瓜式：巡检一次产出「该落什么」的指令列表，server.js 调 Save.saveBatch
 *
 * 订阅数据结构：
 * {
 *   id, title, year, tmdbId, doubanId, kind:'series'|'share',
 *   season, status:'active'|'paused'|'ended'|'manual',
 *   principalSink, principalDir, targetTemplate,
 *   collected:[1,2,3], lastCheck, lastNew, createdAt,
 *   shareUrl, sharePasscode, shareFiles:[...],   // kind=share 时用
 *   note, autoStopOnEnded:true
 * }
 * ==========================================================================*/
'use strict';

var VERSION = '0.1.0';
var MAX_BATCH_PER_RUN = 10;        // 单次巡检最多下发 10 集，防风控
var MAX_SUBS = 200;

function now() { return new Date().toISOString(); }
function clone(o) { return JSON.parse(JSON.stringify(o)); }
function str(v) { return v == null ? '' : String(v); }
function uid() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}

function newId() { return uid(); }

/** 规范化订阅输入，返回 {ok, sub, errors} */
function create(input) {
  input = input || {};
  var errors = [];
  var title = str(input.title).trim();
  if (!title) errors.push('剧名不能为空');
  var kind = input.kind === 'share' ? 'share' : 'series';
  if (kind === 'share' && !str(input.shareUrl).trim()) errors.push('分享型订阅必须给 shareUrl');
  if (kind === 'series' && !title) errors.push('剧集型订阅必须给剧名');

  var season = parseInt(input.season, 10);
  if (!isFinite(season) || season < 0) season = 1;

  var sub = {
    id: str(input.id).trim() || newId(),
    title: title,
    year: str(input.year).trim() || '',
    tmdbId: input.tmdbId ? String(input.tmdbId) : '',
    doubanId: str(input.doubanId).trim(),
    kind: kind,
    season: season,
    status: 'active',
    principalSink: str(input.principalSink).trim(),
    principalDir: str(input.principalDir).trim(),
    targetTemplate: str(input.targetTemplate).trim(),
    collected: Array.isArray(input.collected)
      ? input.collected.map(Number).filter(function (n) { return isFinite(n) && n > 0; })
      : [],
    lastCheck: '', lastNew: '', createdAt: now(),
    shareUrl: str(input.shareUrl).trim(),
    sharePasscode: str(input.sharePasscode || input.password).trim(),
    shareFiles: [],
    note: str(input.note).trim(),
    autoStopOnEnded: input.autoStopOnEnded !== false,
    endedReason: '',
    failures: 0
  };
  sub.collected = uniq(sub.collected).sort(function (a, b) { return a - b; });
  return { ok: errors.length === 0, sub: sub, errors: errors };
}

function uniq(arr) {
  var seen = {}, out = [];
  (arr || []).forEach(function (v) { if (!seen[v]) { seen[v] = 1; out.push(v); } });
  return out;
}

/** 更新订阅：只合并白名单字段，状态和 collected 由引擎自己维护 */
var EDITABLE = ['title', 'year', 'tmdbId', 'doubanId', 'season', 'status',
  'principalSink', 'principalDir', 'targetTemplate', 'shareUrl', 'sharePasscode',
  'note', 'autoStopOnEnded'];

function update(sub, patch) {
  if (!sub) return null;
  var out = clone(sub);
  Object.keys(patch || {}).forEach(function (k) {
    if (EDITABLE.indexOf(k) < 0) return;
    out[k] = patch[k];
  });
  if (Array.isArray(patch.collected)) {
    out.collected = uniq(patch.collected.map(Number).filter(function (n) { return isFinite(n) && n > 0; }))
      .sort(function (a, b) { return a - b; });
  }
  if (['active', 'paused', 'ended', 'manual'].indexOf(out.status) < 0) out.status = 'active';
  return out;
}

/**
 * 核心：巡检一条订阅，产出「待落盘指令」与新状态。
 *
 * 注入依赖 deps：
 *   search(keyword, sub)      → Promise<候选数组>（复用 /api/recall 的 rank 结果）
 *   listShare(sub)            → Promise<文件数组>，分享型用（115 snap）
 *   precheck(candidates)      → Promise<检查数组>（复用 LinkCheck.checkMany）
 *   checkEnded(sub)           → Promise<{ended, source, reason}>（复用 Tmdb.resolveEnded）
 *   nowMs                     → 可选，便于单测
 */
function inspectOne(sub, deps) {
  deps = deps || {};
  if (!sub || sub.status !== 'active') {
    return Promise.resolve({ id: sub && sub.id, skipped: true, reason: '订阅非 active', actions: [] });
  }

  var collected = uniq((sub.collected || []).slice());
  var wantFn = deps.parseEpisode || function (x) { return null; };
  var nowIso = deps.nowIso || now();

  function collectNew(list) {
    var fresh = [];
    (list || []).forEach(function (c, i) {
      if (fresh.length >= MAX_BATCH_PER_RUN) return;
      var title = c && (c.title || c.name || c.note || '');
      // 盘搜候选自带 episode 对象（Logic.rank 解析好的），优先直接用；
      // 只有字符串/数字形式才需要自己转换。绝不把对象塞进 Number()（会得到 NaN）。
      var directEp = 0;
      if (c && c.episode && typeof c.episode === 'object') directEp = c.episode;
      else if (c && typeof c.episode === 'number' && c.episode > 0) directEp = c.episode;
      else if (c && typeof c.episode === 'string' && /^\d+$/.test(c.episode)) directEp = Number(c.episode);
      var ep = directEp && typeof directEp === 'object'
        ? directEp
        : (directEp ? { from: directEp, to: directEp, season: Number(c.season) || 0 } : wantFn(title));
      if (!ep) return;
      var from = Number(ep.from || ep.episode || 0), to = Number(ep.to || from);
      if (!from || !to) return;
      // 同剧不同季不混进来（parseEpisode 没给季号时视为默认季）
      if (ep.season && Number(ep.season) !== Number(sub.season)) return;
      // 整季打包（如「更新至 26 集」）展开成逐集，只取还没收集的
      var max = Math.min(to, from + MAX_BATCH_PER_RUN);
      for (var n = from; n <= max; n++) {
        if (collected.indexOf(n) >= 0) continue;
        collected.push(n);
        fresh.push({ episode: n, candidate: c, index: i, packed: n !== from || to > from });
        if (fresh.length >= MAX_BATCH_PER_RUN) break;
      }
    });
    return fresh;
  }

  var listPromise = sub.kind === 'share'
    ? Promise.resolve(deps.listShare ? deps.listShare(sub) : [])
    : Promise.resolve(deps.search ? deps.search(sub.title + (sub.season > 1 ? ' S' + pad2(sub.season) : ''), sub) : []);

  return listPromise.then(function (rawList) {
    var list = Array.isArray(rawList) ? rawList : [];
    var fresh = collectNew(list);
    if (!fresh.length) return { list: list, fresh: [], checks: [] };
    var pc = deps.precheck
      ? Promise.resolve(deps.precheck(fresh.map(function (f) { return f.candidate; })))
      : Promise.resolve(null);
    return pc.then(function (checks) {
      var actions = [];
      var usedLinks = {};
      fresh.forEach(function (f, k) {
        var ck = checks && checks[k];
        if (ck && ck.valid === false) return;   // 死链不下发，下次巡检还会再试
        /* 整季包（一个链接含多集）只落一次：同一条分享链重复调 receive 会被平台判重复，
         * 且 save 层有 1 小时去重。集号已经在 collected 里全部登记，不会漏追。 */
        var lk = f.candidate && (f.candidate.url || f.candidate.shareId) || ('idx' + f.index);
        if (usedLinks[lk]) return;
        usedLinks[lk] = true;
        actions.push({
          subscriptionId: sub.id,
          episode: f.episode,
          episodes: fresh.filter(function (x) { return x.candidate === f.candidate; })
            .map(function (x) { return x.episode; }),
          candidate: f.candidate,
          sink: sub.principalSink || '',
          targetDir: renderTarget(sub, f.episode),
          reason: '主盘粘性：回历史主盘同目录'
        });
      });
      return { list: list, fresh: fresh, actions: actions };
    });
  }).then(function (r) {
    // 完结判断：无论有没有新集都查，查到 Ended 立即停
    var endP = deps.checkEnded ? Promise.resolve(deps.checkEnded(sub)) : Promise.resolve(null);
    return endP.then(function (endInfo) {
      var next = clone(sub);
      next.collected = collected.sort(function (a, b) { return a - b; });
      next.lastCheck = nowIso;
      next.shareFiles = sub.kind === 'share' ? (r.list || []) : (sub.shareFiles || []);

      if (endInfo && endInfo.ended === true && sub.autoStopOnEnded !== false) {
        next.status = 'ended';
        next.endedReason = endInfo.reason || 'TMDB 判定完结';
        next.lastNew = nowIso;
      } else if (endInfo && endInfo.ended === null && sub.tmdbId) {
        // 未知 → 标黄人工确认，不自动停
        next.status = 'manual';
        next.endedReason = '完结状态未知：' + str(endInfo.reason).slice(0, 60);
      }
      if (r.actions && r.actions.length) next.lastNew = nowIso;
      next.failures = 0;

      return {
        id: sub.id, title: sub.title, skipped: false,
        actions: r.actions || [],
        found: (r.fresh || []).length,
        ended: endInfo ? endInfo.ended : null,
        endSource: endInfo && endInfo.source,
        endReason: endInfo && endInfo.reason,
        sub: next
      };
    });
  }).catch(function (err) {
    var next = clone(sub);
    next.failures = (Number(next.failures) || 0) + 1;
    next.lastCheck = nowIso;
    return {
      id: sub.id, title: sub.title, skipped: false,
      actions: [], found: 0, error: str(err && err.message || err).slice(0, 160),
      sub: next
    };
  });
}

function pad2(n) { return String(n).padStart(2, '0'); }

/** 按季归档目录：剧名 (年份)/Season NN；只生成路径，真正建目录由落盘层做（懒创建） */
function renderTarget(sub, episode) {
  if (sub.targetTemplate) {
    return String(sub.targetTemplate)
      .replace(/\{title\}/g, sub.title)
      .replace(/\{year\}/g, sub.year || '')
      .replace(/\{season\}/g, pad2(sub.season))
      .replace(/\{episode\}/g, pad2(episode || 0));
  }
  /* 按方案表 P1-⑦ 归档为「剧名 年份/Season NN」两层。
   * save/index.js v0.17 的 resolveTargetDir 已支持逐层 find-or-create；
   * 年份两侧不用括号——夸克 create_folder 拒绝括号（实测 code=14012 bad file name）。 */
  var base = sub.year ? sub.title + ' ' + sub.year : sub.title;
  return base + '/Season ' + pad2(sub.season);
}

/** 批量巡检：串行，避免把盘搜/代理打爆 */
function inspectAll(subs, deps) {
  var list = (subs || []).filter(function (s) { return s && s.status === 'active'; });
  var results = [];
  var i = 0;
  function step() {
    if (i >= list.length) return Promise.resolve(results);
    var s = list[i++];
    return inspectOne(s, deps).then(function (r) { results.push(r); return step(); });
  }
  return step();
}

/** 从分享文件列表里 diff 出新增（按文件名+大小判重） */
function diffShareFiles(oldFiles, newFiles) {
  var key = function (f) { return str(f && (f.name || f.file_name || f.path)) + ':' + Number(f && (f.size || f.sha1) || 0); };
  var seen = {};
  (oldFiles || []).forEach(function (f) { seen[key(f)] = 1; });
  return (newFiles || []).filter(function (f) { return !seen[key(f)]; });
}

/** 状态文案，给前端显示 */
function statusLabel(s) {
  return { active: '追更中', paused: '已暂停', ended: '已完结', manual: '待确认' }[s] || s;
}

module.exports = {
  VERSION: VERSION,
  create: create,
  update: update,
  inspectOne: inspectOne,
  inspectAll: inspectAll,
  renderTarget: renderTarget,
  diffShareFiles: diffShareFiles,
  statusLabel: statusLabel,
  newId: newId,
  MAX_BATCH_PER_RUN: MAX_BATCH_PER_RUN
};
