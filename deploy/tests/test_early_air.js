/* Muse 2026-12-25 超前点播档期单测 */
var Subs = require('./subscriptions.js');
var pass = 0, fail = 0;
function eq(name, got, want) {
  if (JSON.stringify(got) === JSON.stringify(want)) { pass++; }
  else { fail++; console.log('FAIL', name, 'got', JSON.stringify(got), 'want', JSON.stringify(want)); }
}
var rule = '每周日10点VIP更新，每周六10点SVIP抢先看';
var ps = { platform: 'youku', rule: rule };

// TMDB 给周日 VIP 日 -> 平移到周六 SVIP
var a = Subs.effectiveNextAir({ nextAir: { season: 1, episode: 54, airDate: '2026-12-27' }, platformSchedule: ps });
eq('sun->sat date', a.airDate, '2026-12-26');
eq('sun->sat time', a.airTime, '10:00');
eq('sun->sat source', a.airSource, 'svip-early');
eq('raw kept', a.airDateRaw, '2026-12-27');

// TMDB 已给周六 -> 不动日期，标超前档
var b = Subs.effectiveNextAir({ nextAir: { season: 1, episode: 54, airDate: '2026-12-26' }, platformSchedule: ps });
eq('sat stays', b.airDate, '2026-12-26');
eq('sat source', b.airSource, 'svip-early');

// 无规则（仙逆/一念永恒腾讯页无 rule）-> 原样
var c = Subs.effectiveNextAir({ nextAir: { season: 1, episode: 173, airDate: '2026-12-27', airTime: '18:00', airTimeEst: true }, platformSchedule: { platform: 'tencent' } });
eq('no rule unchanged', [c.airDate, c.airTime, c.airSource], ['2026-12-27', '18:00', undefined]);

// 手动偏移优先于自动超前
var d = Subs.effectiveNextAir({ nextAir: { season: 1, episode: 54, airDate: '2026-12-27' }, platformSchedule: { rule: rule, airOffsetDays: -2 } });
eq('manual offset', [d.airDate, d.airSource], ['2026-12-25', 'manual-offset']);

// preferEarlyAir=false 关掉自动超前
var e = Subs.effectiveNextAir({ nextAir: { season: 1, episode: 54, airDate: '2026-12-27' }, platformSchedule: { rule: rule, preferEarlyAir: false } });
eq('early off', e.airDate, '2026-12-27');

// TMDB 日期不在任何一档（周三）-> 不乱猜
var f = Subs.effectiveNextAir({ nextAir: { season: 1, episode: 54, airDate: '2026-12-30' }, platformSchedule: ps });
eq('wed no guess', f.airDate, '2026-12-30');

// airAtFor / airTimeInfo 走有效档期：周六 10:00 北京时间 = 02:00 UTC
eq('airAt sat10bj', new Date(Subs.airAtFor({ nextAir: { episode: 54, airDate: '2026-12-27' }, platformSchedule: ps })).toISOString(), '2026-12-26T02:00:00.000Z');
eq('airTimeInfo early', Subs.airTimeInfo({ nextAir: { episode: 54, airDate: '2026-12-27' }, platformSchedule: ps }), { time: '10:00', source: 'svip-early' });

// normalize 白名单保留手动配置
var g = Subs.normalizePlatformSchedule({ platform: 'youku', rule: rule, airOffsetDays: -1, preferEarlyAir: false });
eq('normalize keeps', [g.airOffsetDays, g.preferEarlyAir], [-1, false]);

// dueAirEpisode：周六 10:00 后即到期（TMDB 原始周日也不等）
var due = Subs.effectiveAuthority(
  { nextEpisode: { season: 1, episode: 54, airDate: '2026-12-27' }, airedEpisodes: 53 },
  { platformSchedule: ps, collected: [], authorityTotal: 53 },
  Date.parse('2026-12-26T03:00:00Z'));
eq('due saturday', due, 54);

console.log(pass + '/' + (pass + fail) + ' passed');
process.exit(fail ? 1 : 0);
