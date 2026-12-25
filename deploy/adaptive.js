'use strict';

/*
 * Per-subscription adaptive scheduling primitives.
 * Pure functions only: the caller persists returned patches on each
 * subscription so a restart keeps the same backoff and due times.
 * This module does not search, submit, lower quality, or change a sink.
 */

var VERSION = '0.1.0';
var NO_SOURCE_BACKOFF_MIN = [20, 60, 120, 360];
var DEFAULT_META_MIN = 60;
var DEFAULT_SEARCH_MIN = 20;
var DEFAULT_VERIFY_MIN = 10;
var DEFAULT_PARTIAL_MIN = 20;
var DEFAULT_BATCH_LIMIT = 3;
var MAX_BATCH_LIMIT = 10;
var STALE_AIR_MIN = 48 * 60;

function number(v, fallback) {
  var n = Number(v);
  return isFinite(n) ? n : fallback;
}
function parseAt(v) {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return isFinite(v) && v > 0 ? v : 0;
  var t = Date.parse(String(v || ''));
  return isFinite(t) && t > 0 ? t : 0;
}
function iso(ms) { return ms > 0 ? new Date(ms).toISOString() : ''; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function gapList(sub, opts) {
  if (Array.isArray(opts && opts.missingEpisodes)) return opts.missingEpisodes;
  if (Array.isArray(sub && sub.missingEpisodes)) return sub.missingEpisodes;
  return [];
}
function episodeList(value) {
  return (Array.isArray(value) ? value : []).map(Number).filter(function (n, i, all) {
    return Number.isInteger(n) && n > 0 && all.indexOf(n) === i;
  }).sort(function (a, b) { return a - b; });
}
function normalizeGapKey(value) {
  var key = String(value || '');
  if (/^\d+(?:,\d+)*$/.test(key)) return episodeList(key.split(',')).join(',');
  return key;
}
function gapCount(sub, opts) {
  if (opts && opts.gapCount != null) return Math.max(0, number(opts.gapCount, 0));
  if (Array.isArray(opts && opts.missingEpisodes)) return episodeList(opts.missingEpisodes).length;
  if (Array.isArray(sub && sub.missingEpisodes)) return episodeList(sub.missingEpisodes).length;
  if (sub && sub.progress && sub.progress.gapCount != null) return Math.max(0, number(sub.progress.gapCount, 0));
  return gapList(sub, opts).length;
}
function gapKey(sub, opts) {
  var gaps = episodeList(gapList(sub, opts));
  if (gaps.length) return gaps.join(',');
  return 'count:' + gapCount(sub, opts);
}
function nextAirMs(sub, opts) {
  if (opts && opts.nextAirMs != null) return parseAt(opts.nextAirMs);
  var n = sub && sub.nextAir;
  if (!n) return 0;
  if (typeof n === 'number' || typeof n === 'string' || n instanceof Date) return parseAt(n);
  return parseAt(n.at || n.airAt || n.dateTime || n.airDate || n.date || '');
}
function isEnded(sub) {
  return !!(sub && (sub.tmdbEnded === true || sub.ended === true || sub.status === 'ended'
    || /^(Ended|Canceled)$/i.test(String(sub.tmdbStatus || ''))));
}
function isPaused(sub) { return !!(sub && (sub.status === 'paused' || sub.enabled === false)); }
function eligible(sub, opts) {
  if (!sub || !sub.id || isPaused(sub)) return false;
  var statuses = opts && opts.statuses;
  if (Array.isArray(statuses)) return statuses.indexOf(sub.status) >= 0;
  return ['active', 'standing', 'manual', 'ended'].indexOf(sub.status) >= 0;
}
function backoffMinutes(streak, baseMinutes) {
  var idx = clamp(Math.max(1, number(streak, 1)) - 1, 0, NO_SOURCE_BACKOFF_MIN.length - 1);
  return Math.max(number(baseMinutes, DEFAULT_SEARCH_MIN), NO_SOURCE_BACKOFF_MIN[idx]);
}
function hasOutstanding(sub, opts) {
  if (opts && opts.inFlight === true) return true;
  if (!sub) return false;
  /* relayState is a cached UI label and may remain pending after the remote
   * task failed. The server supplies the authoritative relayJobs inFlight bit;
   * staging itself is held only for the existing short grace window below. */
  if (sub.inFlight === true || sub.relayPending === true || sub.transferPending === true) return true;
  if (sub.staging && sub.relayState !== 'done') {
    var at = parseAt(sub.staging.at);
    var now = parseAt(opts && opts.now) || Date.now();
    var grace = Math.max(0, number(opts && opts.stagingGraceMs, 10 * 60000));
    /* Match the application's existing short hold: stale staging falls back
     * into the missing-gap search rather than blocking forever. */
    return !!at && now - at < grace && (sub.staging.unparsed || Number(sub.staging.files) > 0
      || Array.isArray(sub.staging.episodes) && sub.staging.episodes.length > 0);
  }
  return false;
}

/*
 * Return due times and the durable sub-document patch needed to make the
 * schedule survive restart. nextAirMs should be supplied from Subs.airAtFor()
 * when the integration has that helper available.
 */
function plan(sub, opts) {
  opts = opts || {};
  var now = parseAt(opts.now) || Date.now();
  var gaps = gapCount(sub, opts), key = gapKey(sub, opts), ended = isEnded(sub);
  var configuredMeta = clamp(number(opts.metaIntervalMin, DEFAULT_META_MIN), 5, 1440);
  var savedBase = number(sub && sub.metaAdaptiveBaseMin, 0);
  var metaBase = savedBase === configuredMeta
    ? clamp(number(sub && sub.metaAdaptiveIntervalMin, configuredMeta), 5, 1440)
    : configuredMeta;
  var searchBase = number(opts.searchIntervalMin, DEFAULT_SEARCH_MIN);
  var verifyMin = clamp(number(opts.verifyIntervalMin, DEFAULT_VERIFY_MIN), 5, 60);
  var outstanding = hasOutstanding(sub, opts);
  var verifyAt = parseAt(sub && sub.verifyNextAt);
  var air = nextAirMs(sub, opts);
  var lastMeta = parseAt(sub && sub.lastCheck);
  var metaAt = 0, metaReason = 'not_due';

  if (!eligible(sub, opts)) {
    metaReason = 'ineligible';
  } else if (outstanding) {
    metaAt = verifyAt || (now + verifyMin * 60000);
    metaReason = 'verify_in_flight';
  } else if (ended && gaps === 0) {
    metaReason = 'ended_complete';
  } else if (air > now) {
    /* Muse 2026-12-25：等档期不能无限静默。档期再远，元数据轮最多每 6 小时
     * 也要醒一次（查权威集数+盘上回读），否则 QQ 超前资源/档期变更无人发现，
     * 巡检还会报「几十小时未巡检」自相矛盾。reason 区分 cap，claim 按 lastCheck 走。 */
    var capAt = lastMeta ? lastMeta + 6 * 3600 * 1000 : now;
    if (capAt < air) { metaAt = capAt; metaReason = 'wait_next_air_cap'; }
    else { metaAt = air; metaReason = 'wait_next_air'; }
  } else if (air > 0 && air <= now && (!lastMeta || lastMeta < air) && now - air <= STALE_AIR_MIN * 60000) {
    metaAt = now;
    metaReason = 'air_due';
  } else if ((savedBase === configuredMeta || !savedBase)
    && parseAt(sub && (sub.metaNextAt || sub.adaptiveMetaAt)) > now) {
    metaAt = parseAt(sub.metaNextAt || sub.adaptiveMetaAt);
    metaReason = 'adaptive_meta_interval';
  } else if (gaps > 0) {
    /* Gaps have already been established. Let the resource-search clock
     * control retries instead of re-querying metadata every minute. */
    metaAt = lastMeta ? lastMeta + metaBase * 60000 : now;
    metaReason = 'known_gaps';
  } else {
    metaAt = lastMeta ? lastMeta + metaBase * 60000 : now;
    metaReason = 'metadata_interval';
  }

  var searchAt = 0, searchReason = 'no_gaps';
  var adaptiveAt = parseAt(sub && (sub.searchNextAt || sub.adaptiveSearchAt));
  var savedKey = normalizeGapKey(sub && (sub.searchGapKey || sub.adaptiveSearchGapKey));
  var sameGapSet = savedKey && savedKey === key;
  var changedGapSet = !!savedKey && savedKey !== key;
  var streak = sameGapSet ? Math.max(0, number(sub && (sub.searchBackoffLevel != null
    ? sub.searchBackoffLevel : sub.adaptiveNoSourceStreak), 0)) : 0;
  var lastSearch = parseAt(sub && sub.lastSearchAt);
  var dispatchAt = parseAt(sub && sub.searchDispatchAt);
  var windowOpen = opts.searchWindowOpen !== false;
  var searchEnabled = searchBase > 0;

  if (!eligible(sub, opts)) {
    searchReason = 'ineligible';
  } else if (gaps <= 0) {
    searchReason = ended ? 'ended_complete' : 'no_gaps';
  } else if (!searchEnabled) {
    searchReason = 'search_disabled';
  } else if (outstanding) {
    searchAt = verifyAt || (now + verifyMin * 60000);
    searchReason = 'verify_in_flight';
  } else if (!windowOpen) {
    searchAt = parseAt(opts.nextWindowAt) || 0;
    searchReason = 'outside_search_window';
  } else if (changedGapSet) {
    searchAt = now;
    searchReason = 'new_missing_episode';
  } else if (dispatchAt && now < dispatchAt + verifyMin * 60000) {
    searchAt = dispatchAt + verifyMin * 60000;
    searchReason = 'search_dispatched';
  } else if (sameGapSet && adaptiveAt > 0) {
    searchAt = adaptiveAt;
    searchReason = 'no_source_backoff';
  } else if (sub && sub.searchRetryAt && parseAt(sub.searchRetryAt) > now) {
    searchAt = parseAt(sub.searchRetryAt);
    searchReason = 'new_episode_retry';
  } else {
    searchAt = lastSearch ? lastSearch + searchBase * 60000 : now;
    searchReason = lastSearch ? 'search_interval' : 'new_gap';
  }

  var priority = outstanding ? 100 : (gaps > 0 ? 50 + Math.min(gaps, 20) : (air && air <= now ? 30 : 10));
  return {
    id: String(sub && sub.id || ''),
    metaAt: metaAt,
    searchAt: searchAt,
    metaDue: !!metaAt && metaAt <= now,
    searchDue: !!searchAt && searchAt <= now,
    gapCount: gaps,
    gapKey: key,
    noSourceStreak: streak,
    searchIntervalMin: searchBase > 0 ? Math.max(searchBase, backoffMinutes(streak || 1, searchBase)) : 0,
    outstanding: outstanding,
    priority: priority,
    reason: { meta: metaReason, search: searchReason },
    patch: {
      metaNextAt: iso(metaAt),
      searchNextAt: iso(searchAt),
      searchGapKey: key,
      verifyNextAt: outstanding ? iso(verifyAt || (now + verifyMin * 60000)) : ''
    }
  };
}

/* Apply terminal search knowledge after the full candidate/save/reconcile
 * pass. coveredEpisodes must mean proven final coverage, not merely candidates. */
function recordSearchOutcome(sub, outcome, opts) {
  outcome = outcome || {}; opts = opts || {};
  var now = parseAt(opts.now) || Date.now();
  var key = gapKey(sub, { missingEpisodes: outcome.requestedEpisodes || gapList(sub),
    gapCount: outcome.requestedGapCount != null ? outcome.requestedGapCount : gapCount(sub) });
  var remaining = Array.isArray(outcome.remainingEpisodes)
    ? outcome.remainingEpisodes.length
    : (outcome.remainingEpisodes != null
    ? Math.max(0, number(outcome.remainingEpisodes, 0))
    : Math.max(0, number(outcome.remainingGapCount, gapCount(sub))));
  var covered = Math.max(0, number(outcome.coveredEpisodes, 0));
  var pending = outcome.pending === true || outcome.inFlight === true;
  var patch = { lastSearchAt: iso(now), searchGapKey: key, searchDispatchAt: '' };

  if (remaining === 0) {
    patch.searchBackoffLevel = 0;
    patch.searchNextAt = '';
    patch.verifyNextAt = '';
    patch.lastSearchOutcome = 'complete';
    return patch;
  }
  if (pending) {
    patch.searchNextAt = iso(now + clamp(number(opts.verifyIntervalMin, DEFAULT_VERIFY_MIN), 5, 60) * 60000);
    patch.verifyNextAt = patch.searchNextAt;
    patch.lastSearchOutcome = 'pending_verify';
    return patch;
  }
  if (covered > 0) {
    patch.searchBackoffLevel = 0;
    patch.searchNextAt = iso(now + clamp(number(opts.partialRetryMin, DEFAULT_PARTIAL_MIN), 1, 1440) * 60000);
    patch.searchGapKey = gapKey(sub, { missingEpisodes: outcome.remainingEpisodes,
      gapCount: outcome.remainingGapCount });
    patch.verifyNextAt = '';
    patch.lastSearchOutcome = 'partial_progress';
    return patch;
  }

  var remainingList = Array.isArray(outcome.remainingEpisodes)
    ? episodeList(outcome.remainingEpisodes)
    : null;
  var remainingKey = remainingList ? (remainingList.length ? remainingList.slice().sort(function (a, b) { return a - b; }).join(',') : '') : '';
  if (remainingList && remainingKey && remainingKey !== key) {
    patch.searchBackoffLevel = 0;
    patch.searchGapKey = remainingKey;
    patch.searchNextAt = iso(now);
    patch.verifyNextAt = '';
    patch.lastSearchOutcome = 'new_gap_after_search';
    return patch;
  }
  if (outcome.sourceFound === true) {
    patch.searchBackoffLevel = 0;
    patch.searchNextAt = iso(now + clamp(number(opts.partialRetryMin, DEFAULT_PARTIAL_MIN), 1, 1440) * 60000);
    patch.verifyNextAt = '';
    patch.lastSearchOutcome = 'resource_found_uncovered';
    patch.searchGapKey = remainingKey || gapKey(sub, { missingEpisodes: outcome.remainingEpisodes,
      gapCount: outcome.remainingGapCount });
    return patch;
  }

  var previousKey = normalizeGapKey(sub && (sub.searchGapKey || sub.adaptiveSearchGapKey));
  var previousLevel = sub && sub.searchBackoffLevel != null ? sub.searchBackoffLevel : sub && sub.adaptiveNoSourceStreak;
  var streak = previousKey === key ? Math.max(0, number(previousLevel, 0)) : 0;
  streak += 1;
  var base = number(opts.searchIntervalMin, DEFAULT_SEARCH_MIN);
  var wait = backoffMinutes(streak, base);
  patch.searchBackoffLevel = streak;
  patch.searchNextAt = iso(now + wait * 60000);
  patch.verifyNextAt = '';
  patch.lastSearchOutcome = outcome.error ? 'search_error' : 'no_source';
  patch.searchWaitMin = wait;
  return patch;
}

/*
 * Select only a bounded due batch. `kind` is 'meta' or 'search'. Sorting by
 * oldest due time first prevents starvation; priority breaks equal-time ties.
 */
function selectDue(plans, opts) {
  opts = opts || {};
  var kind = opts.kind === 'meta' ? 'meta' : 'search';
  var now = parseAt(opts.now) || Date.now();
  var field = kind + 'At';
  var limit = clamp(Math.floor(number(opts.limit, DEFAULT_BATCH_LIMIT)), 1, MAX_BATCH_LIMIT);
  return (plans || []).filter(function (p) {
    var due = parseAt(p && p[field]);
    var verifyDue = kind === 'meta' && p && p.outstanding && p.reason && p.reason.meta === 'verify_in_flight';
    return p && p.id && due > 0 && due <= now && (!p.outstanding || verifyDue)
      && p.reason && p.reason[kind] !== 'ineligible'
      && p.reason[kind] !== 'no_gaps' && p.reason[kind] !== 'search_disabled'
      && p.reason[kind] !== 'ended_complete';
  }).sort(function (a, b) {
    var at = parseAt(a[field]), bt = parseAt(b[field]);
    if (at !== bt) return at - bt;
    if (number(a.priority, 0) !== number(b.priority, 0)) return number(b.priority, 0) - number(a.priority, 0);
    return String(a.id).localeCompare(String(b.id));
  }).slice(0, limit).map(function (p) { return p.id; });
}

/*
 * Persist metadata cadence after each metadata result. Stable titles gradually
 * use fewer metadata requests; a newly aired episode snaps back to the user's
 * configured interval. Explicit nextAir dates still take precedence in plan().
 */
function recordMetaOutcome(sub, outcome, opts) {
  outcome = outcome || {}; opts = opts || {};
  var now = parseAt(opts.now) || Date.now();
  var base = clamp(number(opts.metaIntervalMin, DEFAULT_META_MIN), 5, 1440);
  var stable = Math.max(0, number(sub && sub.metaStableCount, 0));
  var errors = Math.max(0, number(sub && sub.metaErrorStreak, 0));
  var patch = { lastCheck: iso(now) };
  var interval;

  if (outcome.error) {
    errors += 1;
    interval = Math.min(Math.max(base, 360), base * Math.pow(2, Math.min(errors, 5)));
    patch.metaErrorStreak = errors;
    patch.metaStableCount = stable;
    patch.lastMetaOutcome = 'error';
  } else if (outcome.newEpisode === true || outcome.broadcastDue === true || number(outcome.newEpisodeCount, 0) > 0) {
    stable = 0; errors = 0; interval = base;
    patch.metaStableCount = 0;
    patch.metaErrorStreak = 0;
    patch.lastMetaOutcome = 'episode_changed';
  } else {
    stable += 1; errors = 0;
    /* 1.0x, 1.5x, 2x, ... up to 6 hours. */
    interval = Math.min(Math.max(base, 360), Math.round(base * Math.min(6, 1 + stable * 0.5)));
    patch.metaStableCount = stable;
    patch.metaErrorStreak = 0;
    patch.lastMetaOutcome = 'stable';
  }
  patch.metaAdaptiveIntervalMin = interval;
  patch.metaAdaptiveBaseMin = base;
  patch.metaNextAt = iso(now + interval * 60000);
  return patch;
}

module.exports = {
  VERSION: VERSION,
  NO_SOURCE_BACKOFF_MIN: NO_SOURCE_BACKOFF_MIN.slice(),
  plan: plan,
  recordSearchOutcome: recordSearchOutcome,
  recordMetaOutcome: recordMetaOutcome,
  selectDue: selectDue,
  backoffMinutes: backoffMinutes
};
