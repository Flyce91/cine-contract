/**
 * 影契订阅巡检调度规则（纯函数，零 I/O，可单测）
 *
 * v0.27.2：旧调度只认「当前分钟 === 巡检点」这一帧，服务在巡检点之后才启动就整天不巡，
 * 且没有任何解释。先补了「错过即补」。
 *
 * v0.27.3（Libin 口径修正）：用户要的不是「每天一个固定点」，是时时刻刻跟着、每小时跟一次。
 * 所以默认改成 hourly：按每部订阅的 lastCheck 算，距今满 sweepIntervalMin（默认 60 分钟）就到期，
 * 与「当前是不是 07:00」彻底解耦——重启、断电、错过整点都不会整天停摆。
 * daily 模式保留（老配置兼容），custom 自建时间表仍按精确命中。
 */
var VERSION = '0.2.1';

/**
 * 老口径（daily）：是否到了巡检点。
 * @param decide  Subs.shouldCheckAt 的返回值：true=自定义时间点命中 / false=没命中 / null=跟随全局
 * @param hhmm    当前北京时间 HH:MM
 * @param globalHour 全局巡检点（默认 07:00）
 */
function sweepDueNow(decide, hhmm, globalHour) {
  if (decide === true) return true;
  if (decide === false) return false;
  if (!globalHour) return false;
  /* 字符串比较对 HH:MM 是安全的（等长、补零） */
  return String(hhmm) >= String(globalHour);
}

/**
 * 新口径（hourly，默认）：距上次巡检满间隔即到期。
 * 从未巡检（lastCheck 空/无法解析）→ 立刻到期，不等整点。
 */
function hourlyDueNow(lastCheckIso, nowTs, intervalMin) {
  var iv = Number(intervalMin) > 0 ? Number(intervalMin) : 60;
  var last = Date.parse(lastCheckIso || '');
  if (!isFinite(last) || last <= 0) return true;
  return (nowTs || Date.now()) - last >= iv * 60000;
}

/** 下一次巡检时间（北京时间文本），给界面展示：今天这点没到就算今天，过了算明天 */
function nextSweepLocal(hhmm, nowTs) {
  var nowBj = new Date((nowTs || Date.now()) + 8 * 3600 * 1000);
  var today = nowBj.toISOString().slice(0, 10);
  var cur = nowBj.toISOString().slice(11, 16);
  var day = String(hhmm) > cur
    ? today
    : new Date(nowBj.getTime() + 24 * 3600 * 1000).toISOString().slice(0, 10);
  return day + ' ' + String(hhmm) + '（北京）';
}

/** hourly 模式下的下一次巡检时间：lastCheck + 间隔（已过期就「现在」） */
function nextHourlyLocal(lastCheckIso, intervalMin, nowTs) {
  var iv = Number(intervalMin) > 0 ? Number(intervalMin) : 60;
  var now = nowTs || Date.now();
  var last = Date.parse(lastCheckIso || '');
  var at = (!isFinite(last) || last <= 0) ? now : (last + iv * 60000);
  if (at <= now) return '现在（已到期）';
  var bj = new Date(at + 8 * 3600 * 1000).toISOString();
  return bj.slice(0, 10) + ' ' + bj.slice(11, 16) + '（北京）';
}


/**
 * v0.27.79（调度可靠性缺口1）：巡检锁看门狗。
 * runSubscriptionSweep 加锁后的同步段（loadState / verifyStagingDirs / subs filter 等）
 * 若抛错，解锁代码在 Promise 链里根本跑不到，SWEEP_LOCK 会永久卡 true，
 * 服务活着但所有后续巡检被静默跳过。给锁记时间戳，超过阈值即视为泄漏、强制接管。
 * 正常一轮上限 6 分钟（sweepSiteDeadline），阈值默认 12 分钟留足冗余。
 * @param locked    当前锁状态
 * @param lockedAt  加锁时刻(ms epoch)，0/无效表示未知
 * @param nowTs     现在时刻(ms epoch)
 * @param timeoutMs 超时阈值(ms)，默认 12 分钟
 * @return true=锁已泄漏应强制解锁
 */
function lockStale(locked, lockedAt, nowTs, timeoutMs) {
  if (!locked) return false;
  var at = Number(lockedAt) || 0;
  if (at <= 0) return true;                       // 锁着却没有时间戳 -> 按泄漏处理
  var to = Number(timeoutMs) > 0 ? Number(timeoutMs) : 12 * 60 * 1000;
  return ((Number(nowTs) || Date.now()) - at) >= to;
}

/**
 * v0.27.79（调度可靠性缺口2）：claim 先写后调的回滚判定。
 * 定时器先把 subscriptionClaims[claimKey] 落盘、再调 runSubscriptionSweep；
 * 若巡检因上一轮未结束返回 skipped，本轮 claim 已占位，下一轮同一时间点会被挡掉，
 * 静默漏搜一整轮。skipped 时必须回滚刚写的 claim。
 * @param rep runSubscriptionSweep 的返回值
 * @return true=需要回滚 claim
 */
function claimRollbackNeeded(rep) {
  return !!(rep && rep.skipped === true);
}

module.exports = {
  VERSION: VERSION,
  sweepDueNow: sweepDueNow,
  hourlyDueNow: hourlyDueNow,
  nextSweepLocal: nextSweepLocal,
  nextHourlyLocal: nextHourlyLocal,
  lockStale: lockStale,
  claimRollbackNeeded: claimRollbackNeeded
};
