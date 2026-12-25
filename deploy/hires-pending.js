'use strict';

/* Keep stale resolution-review reminders out of the UI once their episode
 * gaps are already satisfied. Unknown totals and detached legacy entries are
 * kept, because they cannot be safely classified as resolved. */
function num(v) { var n = Number(v); return Number.isFinite(n) ? n : 0; }
function findSubscription(subscriptions, id) {
  var key = String(id == null ? '' : id);
  if (!key) return null;
  return (Array.isArray(subscriptions) ? subscriptions : []).filter(function (s) {
    return s && String(s.id) === key;
  })[0] || null;
}
function relevance(sub, episodes, computeProgress) {
  var eps = (Array.isArray(episodes) ? episodes : []).map(num).filter(function (n) { return n > 0; });
  if (!sub || typeof computeProgress !== 'function') return { known: false, keep: true, episodes: eps };
  var progress;
  try { progress = computeProgress(sub); } catch (e) { return { known: false, keep: true, episodes: eps }; }
  var total = num(progress && progress.total), start = num(progress && progress.effStart) || 1;
  if (total <= 0 || progress && progress.variety) return { known: false, keep: true, episodes: eps };
  var have = Object.create(null), missing = Object.create(null);
  (Array.isArray(sub.collected) ? sub.collected : []).forEach(function (n) { have[num(n)] = true; });
  for (var ep = start; ep <= total; ep++) if (!have[ep]) missing[ep] = true;
  var missingList = Object.keys(missing).map(Number);
  if (!missingList.length) return { known: true, keep: false, episodes: [] };
  if (!eps.length) return { known: true, keep: true, episodes: eps };
  var relevant = eps.filter(function (ep) { return !!missing[ep]; });
  return { known: true, keep: relevant.length > 0, episodes: relevant };
}
function reconcile(map, subscriptions, computeProgress, nowMs, ttlMs) {
  map = map && typeof map === 'object' ? map : {};
  nowMs = num(nowMs) || Date.now();
  ttlMs = num(ttlMs) || 14 * 24 * 3600 * 1000;
  var changed = false, items = [];
  Object.keys(map).forEach(function (key) {
    var item = map[key] || {}, at = num(item.at);
    if (at > 0 && nowMs - at > ttlMs) { delete map[key]; changed = true; return; }
    var sub = findSubscription(subscriptions, item.subId);
    if (!sub) { items.push(item); return; }
    var check = relevance(sub, item.episodes, computeProgress);
    if (!check.keep) { delete map[key]; changed = true; return; }
    var oldEps = Array.isArray(item.episodes) ? item.episodes.map(num).filter(function (n) { return n > 0; }) : [];
    if (check.known && oldEps.length && (oldEps.length !== check.episodes.length || oldEps.some(function (ep, i) { return ep !== check.episodes[i]; }))) {
      item.episodes = check.episodes; map[key] = item; changed = true;
    }
    items.push(item);
  });
  return { changed: changed, items: items };
}
module.exports = { findSubscription: findSubscription, relevance: relevance, reconcile: reconcile };
