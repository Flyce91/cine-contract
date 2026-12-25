'use strict';
var fs = require('fs'), path = require('path');
var Subs = require('./subscriptions'), Quality = require('./quality');
var Logic = require('./searchlogic');
var ACTIVE_MS = 15 * 60000, ENDED_MS = 6 * 3600000, RETRY_MS = 5 * 60000;
function at(v) { return Date.parse(String(v || '')) || 0; }
function copy(v) { return JSON.parse(JSON.stringify(v)); }
function targetKey(s) { return String(s.principalSink || '115') + '|' + Subs.renderTarget(s, 1); }
function missing(s) {
  var p = Subs.computeProgress(s), have = new Set((s.collected || []).map(Number)), out = [];
  if (!(p.total > 0)) return null;
  for (var n = Number(p.effStart) || 1; n <= p.total; n++) if (!have.has(n)) out.push(n);
  return out;
}
/* Read the actual CD2 mount. New episodes require measured quality. A failed
 * mount read is distinct from a successful empty target. No file is changed. */
async function readNative(sub, opts) {
  opts = opts || {};
  var root = path.resolve(opts.root || '/115cd2');
  var rel = Subs.renderTarget(sub, 1), dir = path.resolve(root, rel);
  if (!rel || dir === root || !dir.startsWith(root + path.sep)) return { ok: false, error: 'invalid-target' };
  try {
    var roots = await fs.promises.readdir(root);
    if (!roots.length) return { ok: false, error: 'cd2-root-empty' };
    var entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
    catch (e) { return e.code === 'ENOENT' ? { ok: false, error: 'target-missing' } : { ok: false, error: e.code || String(e) }; }
    var names = entries.filter(function (e) { return e.isFile(); }).map(function (e) { return e.name; });
    var content = [];
    for (var n of names) {
      var stat = await fs.promises.stat(path.join(dir, n));
      content.push({ name: n, is_dir: false, size: stat.size });
    }
    var baseParseEp = typeof opts.parseEp === 'function' ? opts.parseEp : function () { return 0; };
    var seasonMap = Array.isArray(sub.seasonMap) ? sub.seasonMap : [];
    var allSeries = !(Number(sub.season) > 0);
    var parseProblem = '';
    function parseNativeEpisode(name, season) {
      var parsed = Logic.parseEpisode(String(name || ''));
      if (!parsed || !(Number(parsed.from) > 0)) return baseParseEp(name, season);
      var sourceSeason = Number(parsed.season) || 0;
      var localEpisode = Number(parsed.from) || 0;
      if (!sourceSeason) return baseParseEp(name, season);
      if (!allSeries) return sourceSeason === Number(sub.season) ? localEpisode : 0;
      if (sourceSeason <= 1) return localEpisode;
      var offset = 0;
      for (var si = 1; si < sourceSeason; si++) {
        var count = Number(seasonMap[si - 1]);
        if (!(count > 0)) {
          parseProblem = 'season-map-required:S' + String(sourceSeason).padStart(2, '0');
          return 0;
        }
        offset += count;
      }
      return offset + localEpisode;
    }
    var lv = await Subs.readTopLevel(async function () {
      return { code: 200, data: { content: content } };
    }, dir, { season: sub.season, excludeTitles: opts.excludeTitles || [], parseEp: parseNativeEpisode });
    if (!lv || !lv.ok) return { ok: false, error: 'episode-read-failed' };
    /* An all-seasons subscription cannot safely credit S02E01 as episode 1.
     * Require an explicit prior-season map rather than risking a false empty
     * ledger and later destructive gap calculation. */
    if (parseProblem) return { ok: false, error: parseProblem };
    var existing = new Set((sub.collected || []).map(Number)), accepted = [], anchors = [], rejected = [], examined = 0;
    var anchored = new Set((Array.isArray(sub.qualityAnchors) ? sub.qualityAnchors : []).map(function (a) { return Number(a && a.ep); }));
    var newEpisodes = lv.eps.filter(function (ep) { return !existing.has(ep); });
    var auditExisting = lv.eps.filter(function (ep) { return existing.has(ep) && !anchored.has(Number(ep)); });
    var verifyEpisodes = newEpisodes.concat(auditExisting);
    /* A newly added latest episode can sit behind a long quality-audit queue.
     * Give the highest unanchored collected episode one early probe opportunity,
     * then advance the ordinary round-robin cursor only for non-priority probes. */
    var highestToVerify = verifyEpisodes.reduce(function (max, ep) { return Number(ep) > max ? Number(ep) : max; }, 0);
    var priorPriority = Number(sub.libraryPriorityQualityEp) || 0;
    var priorityEp = highestToVerify > priorPriority ? highestToVerify : 0;
    var cursor = verifyEpisodes.length ? (Number(sub.libraryQualityCursor) || 0) % verifyEpisodes.length : 0;
    var ordered = verifyEpisodes.slice(cursor).concat(verifyEpisodes.slice(0, cursor));
    if (priorityEp > 0) ordered = [priorityEp].concat(ordered.filter(function (ep) { return Number(ep) !== priorityEp; }));
    lv.eps.forEach(function (ep) { if (existing.has(ep) && anchored.has(Number(ep))) accepted.push(ep); });
    var fileCursors = Object.assign({}, sub.libraryQualityFileCursor || {});
    for (var ep of ordered) {
      var wasExisting = existing.has(ep);
      if (sub.allowNon4k === true && !wasExisting) { accepted.push(ep); continue; }
      var candidates = names.filter(function (name) {
        var entry = content.find(function (c) { return c.name === name; });
        return Subs.scanLevel([entry], { season: sub.season, excludeTitles: opts.excludeTitles || [], parseEp: parseNativeEpisode }).eps.indexOf(Number(ep)) >= 0;
      });
      candidates.sort(function (a, b) {
        var explicit = function (n) { return /2160|4k|uhd/i.test(n) ? 1 : 0; };
        if (explicit(a) !== explicit(b)) return explicit(b) - explicit(a);
        return Number((content.find(function (c) { return c.name === b; }) || {}).size || 0)
          - Number((content.find(function (c) { return c.name === a; }) || {}).size || 0);
      });
      var proven = false;
      var fileStart = candidates.length ? (Number(fileCursors[ep]) || 0) % candidates.length : 0;
      var fileBudget = Math.min(candidates.length, 5 - examined), checked = 0;
      for (var offset = 0; offset < fileBudget; offset++) {
        var name = candidates[(fileStart + offset) % candidates.length];
        examined++; checked++;
        var file = path.join(dir, name), before = await fs.promises.stat(file), q = Quality.probeLocal(file);
        var after = await fs.promises.stat(file);
        if (before.size > 0 && before.size === after.size && before.mtimeMs === after.mtimeMs && q.ok && q.is4K) {
          anchors.push({ ep: Number(ep), name: name, sizeBytes: after.size, width: q.width, height: q.height,
            resolution: q.resolution, method: q.method || '', degraded: !!q.degraded,
            videoCodec: q.videoCodec || '', videoBitrate: Number(q.videoBitrate) || 0,
            durationSec: Number(q.durationSec) || 0, audio: Array.isArray(q.audio) ? q.audio.slice(0, 8) : [],
            at: new Date().toISOString() });
          proven = true; delete fileCursors[ep]; break;
        }
      }
      if (!proven && checked < candidates.length) fileCursors[ep] = fileStart + checked;
      if (proven || wasExisting || sub.allowNon4k === true) accepted.push(ep);
      if (!proven && !wasExisting && sub.allowNon4k !== true) rejected.push(ep);
    }
    var priorityProbes = priorityEp > 0 && ordered.length && Number(ordered[0]) === priorityEp
      ? Math.min(examined, Math.min(candidates.length, 5)) : 0;
    return { ok: true, eps: accepted, anchors: anchors,
      qualityCursor: verifyEpisodes.length ? (cursor + Math.max(0, examined - priorityProbes)) % verifyEpisodes.length : 0,
      priorityQualityEp: priorityEp,
      qualityFileCursor: fileCursors, qualityUnverified: rejected, path: dir, files: names.length };
  } catch (e) { return { ok: false, error: e.code || String(e.message || e) }; }
}
function create(deps) {
  var busy = false;
  async function tick(opts) {
    opts = opts || {};
    if (busy) return { skipped: 'busy' };
    busy = true;
    var clock = deps.now || Date.now, now = clock(), report = { checked: 0, changed: 0, errors: 0, heldEmpty: 0 };
    try {
      var st = deps.loadState();
      if (st.subscriptionConfig && st.subscriptionConfig.enabled === false) return { skipped: 'disabled' };
      var list = (st.subscriptions || []).filter(function (s) {
        if (!s || ['active', 'standing', 'ended', 'manual'].indexOf(s.status) < 0 || s.verifyByFilename === false) return false;
        if (s.kind === 'movie' || s.mediaType === 'movie' || s.platformSchedule && s.platformSchedule.varietyMode) return false;
        if (String(s.principalSink || '115') !== '115' || !Subs.renderTarget(s, 1)) return false;
        return opts.force || now >= (at(s.libraryNextAt) || at(s.libraryCheckedAt) + (s.status === 'ended' ? ENDED_MS : ACTIVE_MS));
      }).sort(function (a, b) { return at(a.libraryCheckedAt) - at(b.libraryCheckedAt); }).slice(0, 3);
      for (var original of list) {
        var snapshot = copy(original), key = targetKey(snapshot), started = clock(), read;
        var readTimer;
        try { read = await Promise.race([Promise.resolve().then(function () { return deps.read(snapshot); }),
          new Promise(function (_, reject) { readTimer = setTimeout(function () { reject(new Error('cd2-read-timeout')); }, deps.readTimeoutMs || 60000); })]);
        } catch (e) { read = { ok: false, error: String(e.message || e) }; }
        clearTimeout(readTimer);
        report.checked++;
        var result = await deps.mutateState(function (fresh) {
          var s = (fresh.subscriptions || []).find(function (s) { return s.id === snapshot.id; });
          if (!s || s.status === 'paused' || targetKey(s) !== key || at(s.collectedAt) > started) return { skipped: 'stale' };
          s.libraryCheckedAt = new Date(now).toISOString();
          s.libraryNextAt = new Date(now + (s.status === 'ended' ? ENDED_MS : ACTIVE_MS)).toISOString();
          if (!read || !read.ok || !Array.isArray(read.eps)) {
            s.libraryLastError = String(read && read.error || 'read-failed').slice(0, 160);
            delete s.libraryEmptyTarget; delete s.libraryEmptyAt;
            s.libraryNextAt = new Date(now + RETRY_MS).toISOString();
            return { error: true };
          }
          s.libraryLastError = '';
          if (!read.eps.length && (s.collected || []).length) {
            var confirmed = s.libraryEmptyTarget === key && at(s.libraryEmptyAt) && now - at(s.libraryEmptyAt) >= 120000;
            if (!confirmed) {
              s.libraryEmptyTarget = key; s.libraryEmptyAt = new Date(now).toISOString();
              s.libraryNextAt = new Date(now + RETRY_MS).toISOString();
              return { heldEmpty: true };
            }
          }
          delete s.libraryEmptyTarget; delete s.libraryEmptyAt;
          var before = JSON.stringify([s.collected, s.missingEpisodes, s.status]), oldGaps = JSON.stringify((s.missingEpisodes || []).map(Number).sort(function (a, b) { return a - b; }));
          var plan = Subs.applyReconcile(s, read.eps);
          s.collected = plan.after; s.progress = Subs.computeProgress(s);
          var gaps = missing(s);
          if (gaps !== null) s.missingEpisodes = gaps;
          if (gaps && gaps.length) s.status = 'active';
          else if (gaps && ['active', 'standing', 'ended'].indexOf(s.status) >= 0) s.status = s.tmdbEnded === true ? 'ended' : 'standing';
          s.collectedAt = new Date(now).toISOString(); s.collectedFrom = 'CD2 实际文件定时核验';
          s.libraryQualityUnverified = (read.qualityUnverified || []).slice(0, 30);
          s.libraryQualityCursor = Number(read.qualityCursor) || 0;
          if (Number(read.priorityQualityEp) > 0) s.libraryPriorityQualityEp = Number(read.priorityQualityEp);
          s.libraryQualityFileCursor = read.qualityFileCursor || {}; 
          if (read.anchors && read.anchors.length) s.qualityAnchors = (s.qualityAnchors || []).concat(read.anchors).slice(-30);
          if (gaps && !gaps.length) {
            s.searchBackoffLevel = 0; s.searchGapKey = 'count:0'; s.searchNextAt = ''; s.verifyNextAt = '';
            s.searchDispatchAt = ''; s.searchRetryAt = ''; s.searchExpansionRound = 0; s.searchExpansionSeenQueries = [];
            s.searchExpansionContinue = false; s.lastSearchOutcome = 'complete';
            s.nextCheck = s.metaNextAt || ''; s.endedReason = s.status === 'ended' ? '已完结且目标区间实收齐全' : '目标区间已齐，监听更新';
            if (s.staging) {
              var staged = Array.isArray(s.staging.episodes) ? s.staging.episodes.map(Number) : [];
              var collectedSet = new Set(s.collected.map(Number));
              s.staging.episodes = staged.filter(function (ep) { return !collectedSet.has(ep); });
              if (!s.staging.episodes.length && !s.staging.unparsed) {
                s.relayState = 'done'; s.staging.verifiedLandedAt = new Date(now).toISOString();
              }
            }
          } else if (gaps && oldGaps !== JSON.stringify(gaps)) {
            s.searchNextAt = ''; s.searchBackoffLevel = 0; s.searchDispatchAt = '';
          }
          s.libraryNextAt = new Date(now + ((read.qualityUnverified || []).length ? RETRY_MS : (s.status === 'ended' ? ENDED_MS : ACTIVE_MS))).toISOString();
          return { changed: before !== JSON.stringify([s.collected, s.missingEpisodes, s.status]),
            newGaps: gaps && gaps.length && oldGaps !== JSON.stringify(gaps), id: s.id, title: s.title,
            collected: s.collected.length, gaps: gaps ? gaps.length : null };
        });
        if (result && result.error) report.errors++;
        if (result && result.heldEmpty) report.heldEmpty++;
        if (result && result.changed) {
          report.changed++;
          if (deps.audit) deps.audit('SUB_CD2_WATCH', result.title + ' 实际文件核验，实收 ' + result.collected + ' 集，缺集 ' + result.gaps, { id: result.id });
        }
        if (result && result.newGaps && deps.onGap) deps.onGap(result.id);
      }
      return report;
    } finally { busy = false; }
  }
  return { tick: tick };
}
module.exports = { create: create, readNative: readNative, targetKey: targetKey, ACTIVE_MS: ACTIVE_MS, ENDED_MS: ENDED_MS };
