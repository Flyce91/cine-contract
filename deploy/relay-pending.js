'use strict';

var DEFAULT_SOURCE_WAIT_MS = 2 * 60 * 60 * 1000;
var EMPTY_AFTER_COMPLETE_GRACE_MS = 10 * 60 * 1000;

function iso(ms) { return new Date(ms).toISOString(); }

/* Persistent intent recorded when Quark accepted a save task but has not
 * finished it yet. The task id is evidence to poll, never evidence of a copy. */
function fromSaveResult(result, nowMs) {
  result = result || {};
  var task = result.relaySourceTask || {};
  var taskId = String(task.taskId || result.sourceTaskId || '');
  if (result.relayDeferred !== true || !taskId || String(task.brand || 'quark') !== 'quark') return {};
  var now = Number(nowMs) || Date.now();
  return {
    sourcePending: true,
    sourceTaskBrand: 'quark',
    sourceTaskId: taskId,
    sourceTaskState: 'pending',
    sourcePendingAt: iso(now),
    sourcePendingDeadline: iso(now + DEFAULT_SOURCE_WAIT_MS),
    sourceCompletedAt: ''
  };
}

/* Build the subscription staging row from the real Save result. This keeps
 * task evidence and its requested final sink together through state persistence. */
function stagingForSaveResult(result, fields, nowMs) {
  var staging = Object.assign({}, fields || {});
  var intent = fromSaveResult(result, nowMs);
  Object.keys(intent).forEach(function (key) { staging[key] = intent[key]; });
  return staging;
}

/* Only a terminal successful Quark task unlocks relay submission. A local
 * deadline is diagnostic only: an unknown or slow upstream task must remain
 * recoverable, since clearing it could cause the source save to be duplicated. */
function advance(staging, status, nowMs) {
  staging = staging || {};
  if (staging.sourcePending !== true) return { action: 'ready', staging: staging };
  var now = Number(nowMs) || Date.now();
  if (Number(status) === 2) {
    staging.sourcePending = false;
    staging.sourceTaskState = 'complete';
    staging.sourceLastStatus = 2;
    staging.sourceCompletedAt = staging.sourceCompletedAt || iso(now);
    return { action: 'ready', staging: staging };
  }
  if (status !== null && status !== undefined && isFinite(Number(status))) {
    staging.sourceLastStatus = Number(status);
  }
  var deadline = Date.parse(String(staging.sourcePendingDeadline || '')) ||
    ((Date.parse(String(staging.sourcePendingAt || '')) || now) + DEFAULT_SOURCE_WAIT_MS);
  if (now >= deadline) {
    staging.sourceTaskState = 'timed_out';
    staging.sourceTimedOutAt = staging.sourceTimedOutAt || iso(now);
    return { action: 'wait', staging: staging, timedOut: true };
  }
  staging.sourceTaskState = status === null || status === undefined ? 'unknown' : 'pending';
  return { action: 'wait', staging: staging };
}

/* Poll a durable Quark task after restart. Query failures and malformed results
 * remain wait states; only status=2 can return ready. */
function pollSourceTask(staging, getStatus, nowMs) {
  staging = staging || {};
  if (staging.sourcePending !== true) return Promise.resolve({ action: 'ready', staging: staging });
  if (staging.sourceTaskBrand !== 'quark' || !String(staging.sourceTaskId || '') || typeof getStatus !== 'function') {
    var invalid = advance(staging, null, nowMs);
    invalid.error = 'invalid_source_task';
    return Promise.resolve(invalid);
  }
  return Promise.resolve().then(function () {
    return getStatus(String(staging.sourceTaskId));
  }).then(function (result) {
    var status = result && typeof result === 'object' ? result.status : result;
    var decision = advance(staging, status, nowMs);
    decision.status = status === null || status === undefined ? null : Number(status);
    return decision;
  }).catch(function (error) {
    var decision = advance(staging, null, nowMs);
    decision.error = String(error && error.message || error || 'source_task_poll_failed').slice(0, 160);
    return decision;
  });
}

function holdEmptyAfterComplete(staging, nowMs) {
  var completed = Date.parse(String(staging && staging.sourceCompletedAt || '')) || 0;
  return completed > 0 && (Number(nowMs) || Date.now()) - completed < EMPTY_AFTER_COMPLETE_GRACE_MS;
}

module.exports = {
  DEFAULT_SOURCE_WAIT_MS: DEFAULT_SOURCE_WAIT_MS,
  EMPTY_AFTER_COMPLETE_GRACE_MS: EMPTY_AFTER_COMPLETE_GRACE_MS,
  fromSaveResult: fromSaveResult,
  stagingForSaveResult: stagingForSaveResult,
  advance: advance,
  pollSourceTask: pollSourceTask,
  holdEmptyAfterComplete: holdEmptyAfterComplete
};
