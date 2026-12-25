'use strict';
/* v0.31.8（Libin 2026-12-15：影契不停推消息 —— 同一条事件反复推）
 * 推送防刷屏闸：同一条事件（按指纹/关键内容生成 key）在冷却期内只推一次。
 * 指纹变化＝真的有新情况，立刻推；指纹不变＝同一件事重复发生，只留审计不打扰。
 * 纯内存，容器重启后清零（重启本身就是一次状态变化，允许再提醒一次）。
 */
var MEMO = new Map();

function norm(k) {
  return String(k == null ? '' : k).trim().slice(0, 400);
}

/* 允许发送返回 true 并记时；冷却中返回 false */
function allow(key, cooldownMs, now) {
  var k = norm(key);
  if (!k) return true;
  var cd = Number(cooldownMs);
  if (!isFinite(cd) || cd < 0) cd = 6 * 3600 * 1000;
  var t = Number(now) || Date.now();
  var last = MEMO.get(k);
  if (last && t - last < cd) return false;
  MEMO.set(k, t);
  return true;
}

/* 发送失败时退回占坑，让下一轮还能再试 */
function forget(key) {
  MEMO.delete(norm(key));
}

function reset() { MEMO.clear(); }
function size() { return MEMO.size; }

module.exports = { allow: allow, forget: forget, reset: reset, size: size };
