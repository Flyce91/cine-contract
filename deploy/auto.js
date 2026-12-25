/**
 * 影契 CineContract · 自动档编排器  v0.1.0
 * ---------------------------------------------------------------------------
 * 对照方案表 P2-⑧：点一下 = 召回 → 选源统筹 → 预检 → 归档 → 落盘 → 通知。
 *
 * 本模块只编排，不自己实现任何能力——每一步都注入现成模块：
 *   recall   → server.js 的 recallFromPansou（盘搜四源 + 品牌成本分）
 *   plan     → orchestrate.js（单盘收齐 / 拆盘补集 / 同集不重复）
 *   precheck → linkcheck.js（死链拦截）
 *   capacity → capacity.js（容量硬拦截）
 *   save     → save/index.js（115/阿里/夸克真实落盘 + 回读）
 *   notify   → notify.js（结果推送）
 *
 * 输入：{ title, type:'movie'|'series', season, targetDir, maxItems }
 * 输出：{ steps:[{name,ok,detail}], saved, blocked, failed, reasoning, ok }
 * ==========================================================================*/
'use strict';

var VERSION = '0.1.0';

function num(v) { var n = Number(v); return isFinite(n) && n > 0 ? n : 0; }
function str(v) { return v == null ? '' : String(v); }

/**
 * 跑一次自动档。
 * deps 必须提供：recall(query), precheck(list), capacity(sink, gb),
 *                save(list, targetDir), notify(title, text), audit(kind, detail, extra)
 *                orchestrate, renderTarget
 */
function run(req, deps) {
  req = req || {};
  deps = deps || {};
  var title = str(req.title).trim();
  var steps = [];
  var result = { ok: false, title: title, steps: steps, saved: 0, pending: 0, blocked: 0, failed: 0,
    assignments: [], reasoning: '', error: '', at: new Date().toISOString() };

  function step(name, ok, detail) {
    steps.push({ name: name, ok: !!ok, detail: str(detail).slice(0, 200) });
    /* v0.28.5（第 5 批 5A）：步骤级心跳。每次推进都回报一次，server.js 用它刷新任务的
     * updatedAt，这样「看门狗」能区分「跑得慢」和「真卡死」，不会误判长任务。 */
    if (typeof deps.onStep === 'function') {
      try { deps.onStep(name, !!ok, str(detail).slice(0, 200)); } catch (eOS) { /* 心跳失败不影响执行 */ }
    }
    return ok;
  }

  if (!title) { result.error = '缺少片名'; step('参数', false, result.error); return Promise.resolve(result); }

  var isSeries = req.type === 'series' || num(req.season) > 0;
  var query = { kw: title, type: req.type || 'auto', limit: num(req.maxItems) || 60 };
  var pickedList = []; /* v0.20.1：统筹选出的候选，预检降级时要排除已试过的 */
  var recallList = []; /* v0.20.1：召回全量候选，降级时从这里找次优活链 */

  // 1) 召回
  return Promise.resolve(deps.recall ? deps.recall(query) : { ok: false, error: '未注入 recall' })
    .then(function (r) {
      if (!r || !r.ok || !Array.isArray(r.candidates) || !r.candidates.length) {
        step('召回', false, (r && r.error) || '盘搜无结果');
        result.error = '没搜到资源：' + str(r && r.error || '盘搜无结果');
        return null;
      }
      step('召回', true, r.candidates.length + ' 条候选');
      result.recallCount = r.candidates.length;
      return r.candidates;
    })
    .then(function (cands) {
      recallList = Array.isArray(cands) ? cands : [];
      if (!cands) return result;
      // 2) 选源统筹
      var plan = deps.orchestrate
        ? deps.orchestrate(cands, { totalEpisodes: num(req.totalEpisodes) || 0,
            principalSink: str(req.principalSink), allowCrossDrive: req.allowCrossDrive !== false })
        : null;
      if (plan && plan.assignments && plan.assignments.length) {
        result.assignments = plan.assignments.map(function (a) {
          return { sink: a.sink, episodes: a.episodes, title: a.candidate && a.candidate.title };
        });
        result.reasoning = plan.reasoning || '';
        step('选源统筹', true, plan.kept + ' 路 / 覆盖 ' + plan.coveredCount + ' 集 · ' + result.reasoning);
        return plan.assignments.map(function (a) { return a.candidate; });
      }
      /* 解析不出具体集号：电影只落最佳 1 条（旧的「按序落 10 条」会把同一部片
         复制到各盘，违反铁律6）。但若是剧集，说明候选是「整季包但标题没写集号」
         （S01.COMPLETE / 全集 / 整季），优先挑带整季标记的那一条，避免误选单集。 */
      if (str(req.type) === 'series') {
        var PACK = /COMPLETE|全集|完整|全季|整季|完结|打包|全\d+集/i;
        var fullPack = cands.filter(function (c) { return c && PACK.test(str(c.title)); })[0];
        var pickSeries = fullPack || cands[0];
        step('选源统筹', true, '剧集无明细集号 → 整季包模式，落 1 条整季源');
        return pickSeries ? [pickSeries] : [];
      }
      step('选源统筹', true, '无集号信息 → 电影模式，只落最佳 1 条');
      return cands.slice(0, 1);
    })
    .then(function (picked) {
      pickedList = picked || [];
      if (!picked || !picked.length) return result;
      /* 2.5) A 方案真实清单核验：只对剧集、且注入了 verifyManifest 时执行。
       * 用真实集号覆盖标题声称，缺口从召回全量按盘优先级补集；电影/未注入则原样放行。 */
      var wantSeries = str(req.type) === 'series' || num(req.season) > 0;
      if (!deps.verifyManifest || !wantSeries) return picked;
      var startEp = num(req.fromEpisode) || 1;
      var total = num(req.totalEpisodes) || 0;
      var covered = {};
      var verified = [];
      var warnings = [];
      var vchain = Promise.resolve();
      picked.forEach(function (c) {
        vchain = vchain.then(function () {
          return Promise.resolve(deps.verifyManifest(c)).then(function (m) {
            if (!m || m.offline) { verified.push(c); return; }
            if (!m.ok) {
              /* 核验失败（分享已取消 / 访问码错 / 读不到清单）= 死源，直接剔除，不浪费一次转存 */
              result.blocked++;
              warnings.push('「' + str(c.title).slice(0, 18) + '」核验失败已剔除：' + m.error);
              return;
            }
            c.episodes = m.episodes.slice();
            c._verified = m;
            m.episodes.forEach(function (ep) { if (ep >= startEp) covered[ep] = 1; });
            if (m.smallFiles.length) warnings.push('「' + str(c.title).slice(0, 18) + '」含偏小4K单集 ' + m.smallFiles.length + ' 个（<2GB，可能低画质）');
            verified.push(c);
          });
        });
      });
      return vchain.then(function () {
        var hi = total || Math.max.apply(null, Object.keys(covered).map(Number).concat([startEp]));
        var want = [];
        for (var e = startEp; e <= hi; e++) want.push(e);
        var gaps = want.filter(function (ep) { return !covered[ep]; });
        step('清单核验', true, '真实覆盖 ' + Object.keys(covered).length + ' 集'
          + (gaps.length ? '，缺口 ' + gaps.length + ' 集，补盘中' : '')
          + (warnings.length ? '；' + warnings.join('；') : ''));
        if (!gaps.length) return verified;
        var used = {};
        verified.forEach(function (c) { used[c.url] = 1; });
        /* v0.27.21.1：补盘顺序与 orchestrate.PRIORITY 对齐（115 > 磁力 > 阿里 > 夸克） */
        var RANK = { '115': 0, magnet: 1, aliyun: 2, quark: 3 };
        function rankOf(c) {
          var k = str(c.drive || c.brand).toLowerCase();
          return RANK[k] != null ? RANK[k] : 9;
        }
        var fillers = (recallList || []).filter(function (c) { return c && c.url && !used[c.url]; })
          .sort(function (a, b) { return rankOf(a) - rankOf(b); });
        var extra = [];
        var fchain = Promise.resolve();
        fillers.forEach(function (c) {
          fchain = fchain.then(function () {
            if (want.every(function (ep) { return covered[ep]; })) return;
            return Promise.resolve(deps.verifyManifest(c)).then(function (m) {
              if (!m || !m.ok || m.offline) return;
              var hits = m.episodes.filter(function (ep) { return gaps.indexOf(ep) >= 0 && !covered[ep]; });
              if (!hits.length) return;
              c.episodes = m.episodes.slice();
              c._verified = m;
              hits.forEach(function (ep) { covered[ep] = 1; });
              if (m.smallFiles.length) warnings.push('补集源「' + str(c.title).slice(0, 16) + '」含偏小4K单集');
              extra.push(c);
              used[c.url] = 1;
            }).catch(function () {});
          });
        });
        return fchain.then(function () {
          var remain = want.filter(function (ep) { return !covered[ep]; });
          step('补集', remain.length === 0, remain.length === 0
            ? '缺口已由其他盘补齐' : '仍缺 ' + remain.length + ' 集：' + remain.slice(0, 10).join(','));
          var finals = verified.concat(extra);
          /* assignments 必须反映真实集号（标题声称的不算数），供前端/通知如实展示 */
          result.assignments = finals.map(function (c) {
            return {
              sink: str(c.drive || c.brand),
              episodes: (Array.isArray(c.episodes) ? c.episodes : []).slice(0, 200),
              title: c.title,
              verified: !!c._verified,
              sourceCount: c._verified ? (c._verified.files || []).length : 0
            };
          });
          result.manifestWarnings = warnings.slice(0, 8);
          return finals;
        });
      });
    })
    .then(function (picked) {
      if (!picked || !picked.length) return result;
      // 3) 预检（死链）
      return Promise.resolve(deps.precheck ? deps.precheck(picked) : null)
        .then(function (checks) {
          var alive = [];
          picked.forEach(function (c, i) {
            var ck = checks && checks[i];
            if (ck && ck.valid === false) { result.blocked++; return; }
            alive.push(c);
          });
          step('链接预检', true, '活链 ' + alive.length + ' / 死链 ' + result.blocked);
          return alive;
        });
    })
    .then(function (alive) {
      if (!alive || !alive.length) {
        if (!alive) return result;
        /* v0.20.1：统筹选出的最优路全死 ≠ 没有活源——从召回候选里降级找次优活链，
         * 只补 1 条覆盖最全的（守住铁律6 不重复存），找不到才认输。 */
        var already = pickedList.map(function (c) { return c && c.url; }).filter(Boolean);
        var rest = (recallList || []).filter(function (c) { return c && c.url && already.indexOf(c.url) < 0; })
          .slice(0, 6);
        if (!rest.length) {
          result.error = '候选全是死链';
          step('落盘', false, result.error);
          return null; /* null = 终止后续环节但保留 error（返回 result 会被下个 then 误当列表） */
        }
        return Promise.resolve(deps.precheck ? deps.precheck(rest) : null)
          .then(function (checks2) {
            var alive2 = rest.filter(function (c, i) {
              var ck = checks2 && checks2[i];
              return !(ck && ck.valid === false);
            });
            if (!alive2.length) {
              result.error = '候选全是死链';
              step('落盘', false, result.error);
              return null;
            }
            /* 覆盖最全优先：有集号的看 to-from 跨度，没集号的按原排序取第一条 */
            var best = alive2.slice().sort(function (a, b) {
              var ea = (a && a.episode && a.episode.to || 0) - (a && a.episode && a.episode.from || 0);
              var eb = (b && b.episode && b.episode.to || 0) - (b && b.episode && b.episode.from || 0);
              return eb - ea;
            })[0];
            step('链接预检', true, '最优路全死 → 降级次优：' + str(best.drive || best.brand) + '「' + str(best.title).slice(0, 30) + '」');
            result.blocked = result.blocked; /* 原死链数已计入 */
            return [best];
          });
      }
      // 4) 容量检查（宽松模式只警告，严格模式拦截）
      var capPromises = alive.map(function (c) {
        return Promise.resolve(deps.capacity ? deps.capacity(str(c.drive || c.brand), num(c.sizeGB)) : { ok: true });
      });
      return Promise.all(capPromises).then(function (caps) {
        var capped = alive.filter(function (c, i) {
          if (!caps[i] || caps[i].ok !== false) return true;
          result.blocked++;
          if (deps.audit) deps.audit('AUTO_CAP_BLOCK', str(caps[i].reason), {});
          return false;
        });
        step('容量检查', true, capped.length + ' 条通过 / ' + (alive.length - capped.length) + ' 条拦截');
        return capped;
      });
    })
    .then(function (finalList) {
      if (!finalList || !finalList.length) {
        if (!finalList) return result;
        result.error = '全部被容量拦截';
        return result;
      }
      // 5) 落盘（归档目录由调用方算好传进来）
      var target = str(req.targetDir) || (deps.renderTarget
        ? deps.renderTarget({ title: title, year: str(req.year), season: num(req.season) || 1 }, 1)
        : '影契');
      return Promise.resolve(deps.save ? deps.save(finalList, target) : { results: [] })
        .then(function (d) {
          var rs = (d && d.results) || [];
          rs.forEach(function (r) {
            if (r && r.ok && !r.pending) result.saved++;
            else if (r && r.ok && r.pending) result.pending++;   /* 离线任务已提交，后台拉取中，不算失败 */
            else result.failed++;
          });
          /* v0.30.1：成功只认「回读到真实文件」。
           * 旧判据 saved>0 || pending>0 会把「已提交离线任务、目录里还没有文件」当成功，
           * 任务于是被标成 succeeded「落盘完成」，用户到 115 里却找不到片子。 */
          result.ok = result.saved > 0;
          result.pendingOnly = (result.saved === 0 && result.pending > 0);
          if (result.pendingOnly) {
            result.error = '已提交 ' + result.pending + ' 条，目标目录还没回读到文件（未确认落盘）';
          }
          var okFiles = 0;
          rs.forEach(function (r) {
            if (r && r.ok) okFiles += (Array.isArray(r.files) ? r.files.length : 0);
          });
          result.filesConfirmed = okFiles;
          /* 虚标全集识别：统筹声称覆盖很多集，但目标目录里实际只有一两个文件——
           * 这类分享标题写「全N集」但只挂了一集（挂羊头卖狗肉）。
           * 如实告知用户「只拿到 N 个文件、可换源」，不假装整季到齐，也不自动狂转触发风控。 */
          var claimedEps = (result.assignments || []).reduce(function (a, x) {
            return a + (Array.isArray(x.episodes) ? x.episodes.length : 0);
          }, 0);
          var thinPack = str(req.type) === 'series' && claimedEps >= 5 && okFiles > 0 && okFiles <= 1;
          result.thinPack = thinPack;
          step('落盘', result.ok, '已确认 ' + result.saved + ' / 离线进行 ' + result.pending
            + ' / 失败 ' + result.failed
            + (thinPack ? ' ⚠ 该源实际只含 ' + okFiles + ' 个文件，与声称 ' + claimedEps + ' 集不符，可换源补集' : '')
            + ' · ' + target);
          if (deps.audit) deps.audit('AUTO_RUN', '自动档 ' + title + '：已确认 ' + result.saved
            + ' / 离线进行 ' + result.pending + ' / 失败 ' + result.failed + ' / 拦截 ' + result.blocked,
            { type: req.type || 'auto' });
          return result;
        });
    })
    .then(function (r) {
      // 6) 通知
      if (deps.notify) {
        var text = r.steps.map(function (s) { return (s.ok ? '✓ ' : '✗ ') + s.name + '：' + s.detail; }).join('\n');
        Promise.resolve(deps.notify('影契自动档 · ' + title, text)).catch(function () {});
      }
      return r;
    })
    .catch(function (e) {
      result.error = str(e && e.message || e).slice(0, 200);
      step('异常', false, result.error);
      if (deps.audit) deps.audit('AUTO_ERR', title + '：' + result.error, {});
      return result;
    });
}

module.exports = { VERSION: VERSION, run: run };
