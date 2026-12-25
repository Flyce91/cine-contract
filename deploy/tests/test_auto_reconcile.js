'use strict';
/* Muse 2026-12-25 自动化整改单测：canonicalize 纯件/折叠/threeWayVerdict/split leftover/inbox。
 * 运行：node test_auto_reconcile.js */
var Subs = require('./subscriptions');
var Split = require('./split');
var R = require('./resilience');
var pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; console.log('ok - ' + name); } else { fail++; console.log('FAIL - ' + name); } }
function eq(a, b, name) { ok(JSON.stringify(a) === JSON.stringify(b), name + ' got=' + JSON.stringify(a)); }

/* parseSeasonTitle */
eq(Subs.parseSeasonTitle('梦魇绝镇 第四季 From Season 4').season, 4, 'parse season cn');
eq(Subs.parseSeasonTitle('梦魇绝镇 第四季 From Season 4').baseCn, '梦魇绝镇', 'parse baseCn');
eq(Subs.parseSeasonTitle('绝命毒师 第五季').season, 5, 'parse season 5');
eq(Subs.parseSeasonTitle('某剧 第十二季').season, 12, 'parse season 12');
eq(Subs.parseSeasonTitle('Breaking Bad Season 2').baseCn, 'Breaking Bad', 'parse en base');

/* deriveSeasonMap: 未播季排除、连续截断 */
eq(Subs.deriveSeasonMap([
  { n: 0, episodes: 5, airDate: '2020-01-01' },
  { n: 1, episodes: 10, airDate: '2022-02-20' },
  { n: 2, episodes: 10, airDate: '2023-04-23' },
  { n: 3, episodes: 10, airDate: '2099-01-01' },
  { n: 4, episodes: 10, airDate: '2024-01-01' }
], { today: '2026-12-25' }), [10, 10], 'derive excludes unaired + truncates');
eq(Subs.deriveSeasonMap([
  { season: 1, episodes: 7 }, { season: 2, episodes: 13 }, { season: 3, episodes: 13 }
], { airedBySeason: { 1: 7, 2: 13, 3: 0 } }), [7, 13], 'derive airedBySeason caps');
eq(Subs.cleanSeasonMap([10, 0, 10]), [10], 'cleanSeasonMap truncates at gap');
eq(Subs.seasonOffset([7, 13, 13], 3), 20, 'seasonOffset s3');
eq(Subs.seasonOffset([7], 3), -1, 'seasonOffset unknown -1');

/* create: allowNon4k/seasonMap/plannedTotal */
var c1 = Subs.create({ title: 'x', season: 0, seasonMap: [10, 10] }).sub;
ok(c1.allowNon4k === false && c1.plannedTotal === 20, 'create allowNon4k explicit + planned=sum');
ok(Subs.create({ title: 'x', allowNon4k: true }).sub.allowNon4k === true, 'create allowNon4k true');

/* foldMetadataItems: TMDB整剧 + 豆瓣各季 */
var folded = Subs.foldMetadataItems(
  [{ tmdbId: 124364, mediaType: 'series', title: '梦魇绝镇', originalTitle: 'FROM', year: '2022' }],
  [
    { doubanId: 's4', mediaType: 'series', title: '梦魇绝镇 第四季 From Season 4', year: '2026', totalEpisodes: 10 },
    { doubanId: 's1', mediaType: 'series', title: '梦魇绝镇 第一季 From Season 1', year: '2022', totalEpisodes: 10 },
    { doubanId: 's2', mediaType: 'series', title: '梦魇绝镇 第二季 From Season 2', year: '2023', totalEpisodes: 10 }
  ]);
eq(folded.length, 1, 'fold to one whole item');
ok(folded[0].season === 0 && folded[0].isWhole === true, 'fold whole season0');
eq(folded[0].doubanSeasons.map(function (d) { return d.season; }), [1, 2, 4], 'fold doubanSeasons sorted');
eq(folded[0].doubanId, 's1', 'fold doubanId first season');

/* 无TMDB聚合 */
var agg = Subs.foldMetadataItems([], [
  { doubanId: 'a2', mediaType: 'series', title: '某剧 第二季', year: '2021', totalEpisodes: 8 },
  { doubanId: 'a1', mediaType: 'series', title: '某剧 第一季', year: '2020', totalEpisodes: 8 }
]);
eq(agg.length, 1, 'aggregate douban seasons');
ok(agg[0].title === '某剧' && agg[0].year === '2020' && agg[0].totalEpisodes === 16, 'aggregate fields');

/* dedupe keep判据 */
var keep = Subs.pickDedupeKeep([
  { name: 'Show.S01E01.1080p.mkv', size: 2000 },
  { name: 'Show.S01E01.2160p.mkv', size: 1000 }
], 'Show');
ok(keep.name.indexOf('2160p') > 0, 'dedupe keep 2160p over size');
var keep2 = Subs.pickDedupeKeep([
  { name: '别剧.S01E01.2160p.mkv', size: 1000 },
  { name: '梦魇绝镇.S01E01.2160p.mkv', size: 900 }
], '梦魇绝镇');
ok(keep2.name.indexOf('梦魇绝镇') === 0, 'dedupe keep title within same quality');

/* threeWayVerdict */
var v1 = Subs.threeWayVerdict({ authorityTotal: 3, collected: [1, 2, 3], diskEps: [1, 2, 3] });
ok(v1.consistent && v1.status === 'consistent', 'verdict consistent');
var v2 = Subs.threeWayVerdict({ authorityTotal: 4, collected: [1, 2], diskEps: [1, 2], shellEps: [3, 4] });
ok(v2.status === 'shell_only' && v2.actions.indexOf('auto_split') >= 0 && !v2.humanNeeded, 'verdict shell_only auto_split');
var v3 = Subs.threeWayVerdict({ authorityTotal: 4, collected: [1], diskEps: [1], duplicateEps: [1] });
ok(v3.actions.indexOf('auto_dedupe') >= 0 && v3.actions.indexOf('search_gaps') >= 0, 'verdict dedupe+search');
var v4 = Subs.threeWayVerdict({ authorityTotal: 4, diskEps: [1, 2, 3, 4], seasonMap: [], expectedSeasonMap: [2, 2] });
ok(v4.actions.indexOf('backfill_seasonmap') >= 0, 'verdict backfill seasonmap');
var v5 = Subs.threeWayVerdict({ authorityTotal: 0, diskEps: [], authorityUnknownSince: Date.now() - 25 * 3600e3 });
ok(v5.humanNeeded && v5.reasons.indexOf('authority_unknown_24h') >= 0, 'verdict authority unknown human');
var v6 = Subs.threeWayVerdict({ authorityTotal: 4, diskEps: [], readOk: false, readFailStreak: 3 });
ok(v6.humanNeeded && v6.status === 'read_failed', 'verdict read fail 3 human');
var v7 = Subs.threeWayVerdict({ authorityTotal: 4, diskEps: [1], gapSinceMs: Date.now() - 73 * 3600e3, noSource: true });
ok(v7.humanNeeded && v7.reasons.indexOf('gap_no_source_72h') >= 0, 'verdict gap 72h no source human');
var v8 = Subs.threeWayVerdict({ authorityTotal: 4, diskEps: [1, 2, 3, 4], seasonMap: [3, 1], expectedSeasonMap: [2, 2] });
ok(v8.status === 'seasonmap_mismatch' && v8.humanNeeded, 'verdict seasonmap mismatch human');

/* split leftover */
var MB = 1048576;
var plan = Split.planSplit({ season: 0, seasonMap: [10, 10],
  packageEntries: [
    { name: 'Show.S02E01.2160p.mkv', size: 900 * MB },
    { name: 'Show.S02E01.1080p.mkv', size: 1500 * MB },
    { name: '广告.mp4', size: 5 * MB },
    { name: 'info.nfo', size: 1000 },
    { name: 'poster.jpg', size: 200000 },
    { name: 'Show.S01E01.2160p.mkv', size: 900 * MB },
    { name: 'mystery.2160p.mkv', size: 900 * MB },
    { name: 'nested', is_dir: true }
  ],
  targetEntries: [{ name: 'Show.S01E01.2160p.mkv', size: 900 * MB }] });
eq(plan.moves.map(function (m) { return m.episode; }), [11], 'split moves s2e1=11 (2160p kept)');
var kinds = {};
plan.leftoverItems.forEach(function (x) { kinds[x.name] = x.kind + ':' + x.action; });
eq(kinds['广告.mp4'], 'ad_small_video:delete', 'leftover ad delete');
eq(kinds['info.nfo'], 'nfo:delete', 'leftover nfo delete');
eq(kinds['Show.S01E01.1080p.mkv'] || kinds['Show.S01E01.2160p.mkv'], 'duplicate:delete', 'leftover episode_exists delete');
eq(kinds['mystery.2160p.mkv'], 'ambiguous:keep', 'leftover ambiguous keep');
eq(kinds['nested'], 'nested_dir:keep', 'leftover nested keep');
ok(plan.keepLeftover.some(function (x) { return x.kind === 'non4k_episode'; }), 'leftover non4k keep');

/* inbox reconcile_* */
var inbox = R.buildInbox({ state: { subscriptions: [
  { id: 's1', title: '某剧', reconcileAudit: { status: 'gaps', humanNeeded: true,
    reasons: ['gap_no_source_72h'], gaps: [5], authorityTotal: 10, collectedCount: 4, diskCount: 4,
    shellOnly: [], duplicateEps: [], at: new Date().toISOString() } },
  { id: 's2', title: '正常剧', reconcileAudit: { status: 'consistent', humanNeeded: false, reasons: [] } }
] }, jobs: [], now: Date.now() });
ok(inbox.items.some(function (i) { return i.type === 'reconcile_gap_no_source_72h'; }), 'inbox reconcile type');
ok(!inbox.items.some(function (i) { return i.title === '正常剧'; }), 'inbox consistent not shown');

ok(Subs.latinTitleMismatch('Black.Sails.S01E04.1080p.mkv', ['黑镜', 'Black Mirror']), 'latin mismatch Black Sails in Black Mirror');
ok(!Subs.latinTitleMismatch('Breaking.Bad.S01E01.2160p.mkv', ['绝命毒师', 'Breaking Bad']), 'latin match Breaking Bad');
ok(!Subs.latinTitleMismatch('From.S02E10.2160p.mkv', ['梦魇绝镇', 'FROM']), 'latin single word pass');
ok(!Subs.latinTitleMismatch('01.mkv', ['黑镜', 'Black Mirror']), 'latin no prefix pass');
console.log(pass + '/' + (pass + fail) + ' passed');
process.exit(fail ? 1 : 0);
