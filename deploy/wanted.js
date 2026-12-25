'use strict';

/* Persistent user intent. Child Jobs and subscriptions are execution details.
 * All writes go through the host's queued mutateState; this module never owns
 * or rewrites the state file. See createService() for the adapter contract. */
var crypto = require('crypto');

function copy(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
function text(v) { return v == null ? '' : String(v).trim(); }
function norm(v) { return text(v).normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ''); }
function mediaType(v) {
  v = text(v).toLowerCase();
  return v === 'tv' || v === 'series' ? 'series' : (v === 'movie' ? 'movie' : 'unknown');
}
function validYear(v) { return /^(18|19|20|21)\d{2}$/.test(text(v)) ? text(v) : ''; }
function nowId(prefix) { return prefix + crypto.randomBytes(10).toString('hex'); }
function identityOf(v, fallback) {
  v = v || {}; fallback = fallback || {};
  var type = mediaType(v.mediaType || v.type);
  var title = text(v.title || v.name);
  var tmdb = text(v.tmdbId), douban = text(v.doubanId);
  if (!tmdb && v.source === 'tmdb') tmdb = text(v.id);
  if (!douban && v.source === 'douban') douban = text(v.id);
  if (!title || type === 'unknown' || (!tmdb && !douban && v.identityConfirmed !== true && v.manual !== true)) return null;
  return { title: title, year: validYear(v.year || fallback.year), mediaType: type,
    tmdbId: tmdb, doubanId: douban,
    season: type === 'series' ? Math.max(0, Number(v.season != null ? v.season : fallback.season) || 0) : 0,
    aliases: Array.isArray(v.aliases) ? v.aliases.map(text).filter(Boolean).slice(0, 15) : [],
    manual: !tmdb && !douban };
}
function identityKey(v) {
  if (!v) return '';
  var base = v.tmdbId ? 'tmdb:' + v.tmdbId : (v.doubanId ? 'douban:' + v.doubanId
    : 'manual:' + norm(v.title) + ':' + validYear(v.year));
  return v.mediaType + ':' + base + ':s' + (v.mediaType === 'series' ? Number(v.season) || 0 : 0);
}
function sameIdentity(a, b) {
  if (!a || !b || a.mediaType !== b.mediaType || Number(a.season) !== Number(b.season)) return false;
  if (a.tmdbId && b.tmdbId) return a.tmdbId === b.tmdbId;
  if (a.doubanId && b.doubanId) return a.doubanId === b.doubanId;
  return a.manual && b.manual && identityKey(a) === identityKey(b);
}
function requestKey(b) {
  return [norm(b.query || b.title), mediaType(b.mediaType || b.type), validYear(b.year), Number(b.season) || 0].join('|');
}
function errorText(e) { return text(e && e.message || e).slice(0, 500); }
function jobState(j) { return text(j && (j.status || j.state)).toLowerCase(); }
var ACTIVE_JOB = /^(new|queued|running|pending|pending_verify|waiting|accepted|submitted|verifying)$/;

/**
 * Required dependencies:
 *   loadState() -> state; mutateState(fn) -> Promise<fn return value>.
 * Optional I/O adapters, all receive immutable snapshots:
 *   resolve(query, wanted) -> {candidates:[{title,year,mediaType,tmdbId,doubanId}]}.
 *   ensureSubscription(wanted) -> {id} (must be idempotent by wanted identity).
 *   startAcquire(wanted, {wantedId,attemptId}) -> {id,status}; starts asynchronously.
 *     Must persist wantedId/attemptId in job.req before starting side effects and
 *     return/reuse a job with these markers if called again after a crash.
 *   findJob({wantedId,attemptId,jobId}) -> job|null (search markers, not just id).
 *   verify(wanted) -> {
 *     verified:true, sink:'115', identityVerified:true, qualityVerified:true,
 *     files:[{name,sizeBytes}], ended?:true, complete?:true,
 *     safeToRetry?:true, activeTransfer?:true, reason?:string
 *   }. verified must mean a fresh read of the configured CD2 115 destination,
 *   with actual media/quality validation; a completed child job is not evidence.
 *   safeToRetry:true may only be returned after checking no in-flight transfer
 *   and no qualifying destination file. Missing/errored evidence fails closed.
 * now() is optional for deterministic tests; times are ISO strings in state.
 */
function createService(deps) {
  if (!deps || typeof deps.loadState !== 'function' || typeof deps.mutateState !== 'function') {
    throw new Error('Wanted requires loadState and mutateState');
  }
  var clock = typeof deps.now === 'function' ? deps.now : Date.now;
  var queue = Promise.resolve();
  var retryBaseMs = Math.max(1000, Number(deps.retryBaseMs) || 15 * 60000);
  var verifyEveryMs = Math.max(1000, Number(deps.verifyEveryMs) || 60000);
  var maxRetryMs = Math.max(retryBaseMs, Number(deps.maxRetryMs) || 6 * 3600000);
  function serial(fn) { var p = queue.then(fn); queue = p.catch(function () {}); return p; }
  function at() { return new Date(clock()).toISOString(); }
  function delay(w, verification) {
    return new Date(clock() + (verification ? verifyEveryMs
      : Math.min(maxRetryMs, retryBaseMs * Math.pow(2, Math.min(6, Math.max(0, Number(w.attempts) - 1) || 0))))).toISOString();
  }
  function rows(st) { if (!Array.isArray(st.wanted)) st.wanted = []; return st.wanted; }
  function get(id) { return copy((deps.loadState().wanted || []).filter(function (w) { return w.id === id; })[0] || null); }
  function change(id, fn) {
    return deps.mutateState(function (st) {
      var w = rows(st).filter(function (x) { return x.id === id; })[0];
      if (!w) return null;
      fn(w, st); w.updatedAt = at(); w.revision = (Number(w.revision) || 0) + 1;
      return copy(w);
    });
  }
  function due(w) { return !w.nextAttemptAt || Date.parse(w.nextAttemptAt) <= clock(); }
  function list() { return copy(deps.loadState().wanted || []); }
  function attachIdentity(id, identity) {
    return deps.mutateState(function (st) {
      var all = rows(st), w = all.filter(function (x) { return x.id === id; })[0];
      if (!w) return null;
      var existing = all.filter(function (x) { return x.id !== id && sameIdentity(x.identity, identity); })[0];
      if (existing) {
        existing.requestKeys = Array.from(new Set((existing.requestKeys || []).concat(w.requestKeys || [])));
        existing.queries = Array.from(new Set((existing.queries || [existing.query]).concat(w.queries || [w.query]))).slice(-20);
        existing.updatedAt = at();
        st.wanted = all.filter(function (x) { return x.id !== id; });
        return copy(existing);
      }
      w.identity = copy(identity); w.identityKey = identityKey(identity);
      w.title = identity.title; w.year = identity.year; w.mediaType = identity.mediaType; w.season = identity.season;
      w.status = identity.mediaType === 'series' ? 'tracking' : 'waiting_resource';
      w.candidates = []; w.lastError = ''; w.nextAttemptAt = at(); w.updatedAt = at();
      w.revision = (Number(w.revision) || 0) + 1;
      return copy(w);
    });
  }
  async function resolveQuery(id) {
    var w = get(id);
    if (!w || w.enabled === false || w.identity) return w;
    if (typeof deps.resolve !== 'function') {
      return change(id, function (x) { x.status = 'waiting_identity'; x.lastError = '作品识别暂不可用'; x.nextAttemptAt = delay(x); });
    }
    var result;
    try { result = await deps.resolve(w.query, w); }
    catch (e) {
      return change(id, function (x) { x.status = 'waiting_identity'; x.lastError = errorText(e); x.nextAttemptAt = delay(x); });
    }
    var raw = Array.isArray(result) ? result : ((result && (result.candidates || result.items || result.results)) || []);
    var candidates = [], seen = {};
    raw.forEach(function (c) {
      var ident = identityOf(c, { season: w.season }), k = ident ? identityKey(ident)
        : [norm(c && (c.title || c.name)), validYear(c && c.year), mediaType(c && (c.mediaType || c.type))].join('|');
      if (!seen[k]) { seen[k] = true; candidates.push(ident || {
        title: text(c && (c.title || c.name)), year: validYear(c && c.year), mediaType: mediaType(c && (c.mediaType || c.type)),
        tmdbId: text(c && c.tmdbId), doubanId: text(c && c.doubanId) }); }
    });
    candidates = candidates.filter(function (c) { return c.title; }).slice(0, 30);
    var relevant = candidates.filter(function (c) {
      return (!w.year || c.year === w.year || !c.year)
        && (w.typeHint === 'unknown' || c.mediaType === w.typeHint || c.mediaType === 'unknown')
        && ([c.title].concat(c.aliases || []).some(function (t) { return norm(t) === norm(w.query) || norm(t) === norm(w.title); }));
    });
    var eligible = relevant.filter(function (c) {
      return identityOf(c, w) && (!w.year || c.year === w.year)
        && (w.typeHint === 'unknown' || c.mediaType === w.typeHint)
        && ([c.title].concat(c.aliases || []).some(function (t) { return norm(t) === norm(w.query) || norm(t) === norm(w.title); }));
    });
    /* Never infer movie from an absent TV flag, nor choose the first same-name hit. */
    if (eligible.length === 1 && relevant.length === 1) return attachIdentity(id, eligible[0]);
    return change(id, function (x) {
      x.candidates = candidates;
      x.status = candidates.length ? 'needs_identity' : 'waiting_identity';
      x.lastError = candidates.length ? '请确认作品、年份和影视类型' : '暂未识别到作品，任务已保留';
      x.nextAttemptAt = candidates.length ? '' : delay(x);
    });
  }
  async function submitInner(b) {
    b = b || {};
    var query = text(b.query || b.title);
    if (!query) throw new Error('缺作品名');
    if (query.length > 200) throw new Error('作品名过长');
    if (b.principalSink && b.principalSink !== '115') throw new Error('Wanted 最终目标必须为 115');
    if (b.quality && !/^(4k|2160p)$/i.test(text(b.quality)) && b.allowNon4k !== true) throw new Error('降低 4K 要求需要显式 allowNon4k:true');
    var identity = identityOf(b.identity || b, b), key = requestKey(b);
    var made = await deps.mutateState(function (st) {
      var all = rows(st);
      var existing = all.filter(function (w) { return identity ? sameIdentity(w.identity, identity)
        : (w.requestKeys || []).indexOf(key) >= 0; })[0];
      if (existing) return { wanted: copy(existing), created: false };
      if (all.length >= 500) throw new Error('长期任务上限 500 条');
      var w = { id: nowId('want_'), query: query, queries: [query], requestKeys: [key],
        title: text(b.title || query), year: validYear(b.year), mediaType: 'unknown',
        typeHint: mediaType(b.mediaType || b.type), season: Math.max(0, Number(b.season) || 0),
        identity: null, identityKey: '', candidates: [],
        quality: /^(4k|2160p)$/i.test(text(b.quality || '4k')) ? '4k'
          : (b.allowNon4k === true ? text(b.quality || 'any').toLowerCase() : '4k'),
        allowNon4k: b.allowNon4k === true,
        principalSink: '115', targetDir: text(b.targetDir), targetCid: text(b.targetCid),
        fromEpisode: Math.max(1, Number(b.fromEpisode) || 1), totalEpisodes: Math.max(0, Number(b.totalEpisodes) || 0),
        allowCrossDrive: b.allowCrossDrive !== false, maxItems: Math.max(0, Number(b.maxItems) || 0),
        enabled: true, status: 'resolving', attempts: 0, attemptId: '', activeJobId: '', linkedSubscriptionId: '',
        nextAttemptAt: at(), createdAt: at(), updatedAt: at(), revision: 1, lastError: '', evidence: null };
      all.push(w); return { wanted: copy(w), created: true };
    });
    if (!made.created) return made;
    var initialId = made.wanted.id;
    made.wanted = identity ? await attachIdentity(initialId, identity) : await resolveQuery(initialId);
    /* Resolution can merge two formerly unrecognized requests. */
    made.created = made.wanted.id === initialId;
    return made;
  }
  function goodEvidence(w, e) {
    return !!(e && e.verified === true && e.sink === '115' && e.identityVerified === true
      && (w.quality !== '4k' || e.qualityVerified === true)
      && Array.isArray(e.files) && e.files.length && e.files.every(function (f) {
        return f && text(f.name || f.path) && Number(f.sizeBytes || f.size) > 0;
      }));
  }
  async function evidenceFor(w) {
    if (typeof deps.verify !== 'function') return { reason: '115 目标回读未就绪' };
    try { return (await deps.verify(copy(w))) || { reason: '115 目标回读未返回证据' }; }
    catch (e) { return { reason: errorText(e) }; }
  }
  async function tickOne(w) {
    if (!w || w.enabled === false) return w;
    /* 关联订阅已经结束时，同步关闭长期意图，避免列表仍显示“持续追更”。
     * 完结且账本确认齐全后标记完成；用户手动结束但仍有缺集时保留为可恢复的暂停态。 */
    if (w.linkedSubscriptionId) {
      var linkedSub = (deps.loadState().subscriptions || []).filter(function (s) {
        return s && s.id === w.linkedSubscriptionId && s.wantedId === w.id;
      })[0];
      if (linkedSub && linkedSub.status === 'ended') {
        var progress = linkedSub.progress || {};
        var complete = progress.complete === true && Number(progress.gapCount || 0) === 0;
        return change(w.id, function (x) {
          x.enabled = false;
          x.status = complete ? 'satisfied' : 'paused';
          x.lastError = '';
          x.nextAttemptAt = '';
          if (complete) x.evidence = {
            at: at(), sink: '115', identityVerified: true,
            qualityVerified: !!(x.evidence && x.evidence.qualityVerified),
            files: copy((x.evidence && x.evidence.files) || []),
            ended: true, complete: true, source: 'linked-subscription-reconcile'
          };
        });
      }
    }
    if (!due(w) || w.status === 'needs_identity') return w;
    if (!w.identity) return resolveQuery(w.id);
    if (w.mediaType === 'series' && !w.linkedSubscriptionId) {
      if (typeof deps.ensureSubscription !== 'function') return change(w.id, function (x) {
        x.status = 'tracking'; x.lastError = '订阅关联暂不可用'; x.nextAttemptAt = delay(x);
      });
      try {
        var sub = await deps.ensureSubscription(copy(w));
        var subId = text(sub && (sub.id || sub.subscription && sub.subscription.id));
        if (!subId) throw new Error('订阅关联未返回 id');
        w = await change(w.id, function (x) { x.linkedSubscriptionId = subId; x.lastError = ''; });
      } catch (e) { return change(w.id, function (x) { x.status = 'tracking'; x.lastError = errorText(e); x.nextAttemptAt = delay(x); }); }
    }
    var evidence = await evidenceFor(w);
    if (goodEvidence(w, evidence)) {
      return change(w.id, function (x) {
        x.status = x.mediaType === 'series' && !(evidence.ended === true && evidence.complete === true) ? 'tracking' : 'satisfied';
        x.evidence = { at: at(), sink: '115', identityVerified: true,
          qualityVerified: evidence.qualityVerified === true, files: copy(evidence.files),
          ended: evidence.ended === true, complete: evidence.complete === true };
        x.lastError = ''; x.nextAttemptAt = delay(x, x.status === 'tracking');
      });
    }
    if (w.mediaType === 'series') return change(w.id, function (x) {
      x.status = 'tracking'; x.evidence = null; x.lastError = text(evidence.reason || evidence.error); x.nextAttemptAt = delay(x, true);
    });
    /* Previously satisfied files can disappear or fail a fresh quality check. */
    if (w.status === 'satisfied') w = await change(w.id, function (x) { x.status = 'waiting_resource'; x.evidence = null; });
    var job = null;
    if (w.attemptId || w.activeJobId) {
      if (typeof deps.findJob !== 'function') return change(w.id, function (x) {
        x.status = 'recovering'; x.lastError = '缺少子任务恢复查询，未重复下发'; x.nextAttemptAt = delay(x, true);
      });
      try { job = await deps.findJob({ wantedId: w.id, attemptId: w.attemptId, jobId: w.activeJobId }); }
      catch (e) { return change(w.id, function (x) { x.status = 'recovering'; x.lastError = errorText(e); x.nextAttemptAt = delay(x, true); }); }
      if (job && job.id && w.activeJobId !== text(job.id)) w = await change(w.id, function (x) { x.activeJobId = text(job.id); });
      if (job && ACTIVE_JOB.test(jobState(job))) return change(w.id, function (x) {
        x.status = 'acquiring'; x.lastError = text(evidence.reason || evidence.error); x.nextAttemptAt = delay(x, true);
      });
      /* A crash may occur after remote submission but before the child is linked.
       * Neither a missing job nor interrupted status proves a safe resubmission. */
      if (evidence.safeToRetry !== true || evidence.activeTransfer === true) return change(w.id, function (x) {
        x.status = 'recovering'; x.lastError = text(evidence.reason || evidence.error || '等待核实 115 目标和在途任务，未重复下发');
        x.nextAttemptAt = delay(x, true);
      });
      if (job) return change(w.id, function (x) {
        x.status = 'waiting_resource'; x.lastError = text(job.error || job.detail || evidence.reason || '本轮未落盘，将继续寻找');
        x.lastJobId = x.activeJobId; x.activeJobId = ''; x.lastAttemptId = x.attemptId; x.attemptId = '';
        x.nextAttemptAt = delay(x);
      });
      /* No child was created before the crash. Reuse the durable attempt token;
       * the host's start adapter must find-or-create using this exact token. */
    } else {
      if (evidence.activeTransfer === true || evidence.safeToRetry !== true) return change(w.id, function (x) {
        x.status = 'waiting_verify'; x.lastError = text(evidence.reason || evidence.error || '等待 115 目标和在途任务核验');
        x.nextAttemptAt = delay(x, true);
      });
      w = await change(w.id, function (x) { x.attemptId = nowId('try_'); x.attempts++; x.status = 'acquiring';
        x.lastAttemptAt = at(); x.nextAttemptAt = delay(x, true); x.lastError = ''; });
    }
    if (typeof deps.startAcquire !== 'function') return change(w.id, function (x) {
      x.status = 'recovering'; x.lastError = '获取执行器暂不可用'; x.nextAttemptAt = delay(x);
    });
    try {
      var child = await deps.startAcquire(copy(w), { wantedId: w.id, attemptId: w.attemptId });
      if (!child || !child.id) throw new Error('获取执行器未返回持久子任务 id');
      return change(w.id, function (x) { x.activeJobId = text(child.id); x.status = 'acquiring'; x.lastError = ''; x.nextAttemptAt = delay(x, true); });
    } catch (e) {
      /* Keep attemptId: the exception may have happened after creating a job. */
      return change(w.id, function (x) { x.status = 'recovering'; x.lastError = errorText(e); x.nextAttemptAt = delay(x, true); });
    }
  }
  return {
    submit: function (b) { return serial(function () { return submitInner(b); }); },
    list: list,
    resolve: function (id, selection) { return serial(async function () {
      var w = get(id); if (!w) throw new Error('长期任务不存在');
      var candidate = typeof selection === 'number' ? (w.candidates || [])[selection] : selection;
      var identity = identityOf(candidate, w); if (!identity) throw new Error('必须确认影视类型和稳定作品身份');
      /* Check inside this serialized operation. The HTTP handler's snapshot
       * may precede a queued tick which has already started a real child. */
      if (w.identity && sameIdentity(w.identity, identity)) return w;
      if (w.attemptId || w.activeJobId || w.linkedSubscriptionId || w.lastAttemptId
          || Number(w.attempts) > 0 || w.evidence) {
        var identityError = new Error('已执行的任务身份不能更换，请新建长期任务');
        identityError.statusCode = 409;
        throw identityError;
      }
      return attachIdentity(id, identity);
    }); },
    retry: function (id) { return serial(function () { return change(id, function (w) {
      w.enabled = true; w.status = !w.identity ? 'resolving' : (w.mediaType === 'series' ? 'tracking' : 'recovering');
      w.nextAttemptAt = at(); w.lastError = '';
    }); }); },
    pause: function (id, paused) { return serial(function () { return change(id, function (w) {
      var stop = paused !== false; w.enabled = !stop; w.status = stop ? 'paused'
        : (!w.identity ? 'resolving' : (w.mediaType === 'series' ? 'tracking' : 'recovering'));
      if (!stop) w.nextAttemptAt = at();
    }); }); },
    tick: function (options) { return serial(async function () {
      options = options || {};
      var selected = list().filter(function (w) {
        if (w.enabled === false || w.status === 'needs_identity' || (options.id && w.id !== options.id)) return false;
        var endedSub = w.linkedSubscriptionId && (deps.loadState().subscriptions || []).some(function (sub) {
          return sub && sub.id === w.linkedSubscriptionId && sub.wantedId === w.id && sub.status === 'ended';
        });
        return due(w) || !!endedSub;
      });
      selected.sort(function (a, b) { return text(a.nextAttemptAt).localeCompare(text(b.nextAttemptAt)); });
      selected = selected.slice(0, Math.max(1, Math.min(20, Number(options.limit) || 5)));
      var items = [];
      for (var i = 0; i < selected.length; i++) {
        try { items.push(await tickOne(get(selected[i].id))); }
        catch (e) {
          /* Persistence failures propagate: never acknowledge a state change
           * which the host could not commit. Individual I/O errors are handled above. */
          throw e;
        }
      }
      return { processed: items.length, items: items };
    }); }
  };
}

module.exports = { VERSION: '1.0.0', createService: createService, identityKey: identityKey,
  identityOf: identityOf, sameIdentity: sameIdentity };
