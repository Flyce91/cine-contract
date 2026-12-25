'use strict';
/* v0.31.8 推送防刷屏闸 单测（Libin 2026-12-15：影契不停推消息） */
const Memo = require('./notify-memo.js');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' → ' + extra : '')); }
}

console.log('[1] 首次放行，冷却期内同 key 拦下');
Memo.reset();
const t0 = 1000000;
ok('首推放行', Memo.allow('hires|a', 24 * 3600 * 1000, t0) === true);
ok('1 分钟后同 key 拦下', Memo.allow('hires|a', 24 * 3600 * 1000, t0 + 60000) === false);
ok('25 分钟后仍拦下', Memo.allow('hires|a', 24 * 3600 * 1000, t0 + 25 * 60000) === false);
ok('过了 24 小时放行', Memo.allow('hires|a', 24 * 3600 * 1000, t0 + 24 * 3600 * 1000 + 1) === true);

console.log('[2] 指纹变化＝新事件，立刻放行');
Memo.reset();
ok('候选 A 放行', Memo.allow('hires|A', 24 * 3600 * 1000, t0) === true);
ok('候选 A 重推被拦', Memo.allow('hires|A', 24 * 3600 * 1000, t0 + 1000) === false);
ok('候选 A+B（新指纹）放行', Memo.allow('hires|A,B', 24 * 3600 * 1000, t0 + 2000) === true);

console.log('[3] 不同事件互不影响');
ok('夸克超限 key 独立放行', Memo.allow('quarkcut|X:12', 12 * 3600 * 1000, t0 + 3000) === true);
ok('巡检汇总 key 独立放行', Memo.allow('sweep|search-tick|0|0|0|', 6 * 3600 * 1000, t0 + 3000) === true);
ok('巡检汇总重复被拦', Memo.allow('sweep|search-tick|0|0|0|', 6 * 3600 * 1000, t0 + 4000) === false);

console.log('[4] 发送失败退回占坑，下轮可重试');
Memo.reset();
Memo.allow('share|a', 6 * 3600 * 1000, t0);
ok('占坑后拦下', Memo.allow('share|a', 6 * 3600 * 1000, t0 + 1000) === false);
Memo.forget('share|a');
ok('forget 后立刻可重试', Memo.allow('share|a', 6 * 3600 * 1000, t0 + 2000) === true);

console.log('[5] 空 key / 异常冷却值兜底');
ok('空 key 永远放行', Memo.allow('', 3600 * 1000, t0) === true && Memo.allow('   ', 3600 * 1000, t0) === true);
ok('冷却值非法时按 6 小时', Memo.allow('k9', 'abc', t0) === true && Memo.allow('k9', 'abc', t0 + 3600 * 1000) === false
  && Memo.allow('k9', 'abc', t0 + 6 * 3600 * 1000 + 1) === true);

console.log('\nTOTAL PASS=' + pass + ' FAIL=' + fail);
process.exit(fail ? 1 : 0);
