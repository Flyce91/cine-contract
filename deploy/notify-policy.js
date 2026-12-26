'use strict';
/* v0.31.38（fly 口径）：Server酱只有 5 条/天额度，自动推送只保留两类：
 * 1) landed：资源已核验落盘成功；
 * 2) manual：资源/通道异常且确实需要人工干预。
 * 巡检摘要、等待新源、自动换源、超限跳过、非4K拦截、分享新文件、综艺待补、
 * 看门狗自愈、部署自测等只写审计，不占推送额度。
 * 手动点击的测试推送不走本策略，由用户当场决定是否消耗一条额度。 */
var ALLOWED = { landed: true, manual: true };

function normalizeCategory(category, key) {
  var c = String(category == null ? '' : category).trim().toLowerCase();
  if (c) return c;
  var k = String(key == null ? '' : key).trim().toLowerCase();
  if (k.indexOf('saved|') === 0) return 'landed';
  if (k.indexOf('human|') === 0) return 'manual';
  return '';
}

function allowed(category, key) {
  return ALLOWED[normalizeCategory(category, key)] === true;
}

module.exports = {
  ALLOWED_CATEGORIES: Object.keys(ALLOWED),
  normalizeCategory: normalizeCategory,
  allowed: allowed
};
