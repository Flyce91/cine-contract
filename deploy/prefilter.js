/* ============================================================================
 * 影契 CineContract · 规则版候选身份预筛  v0.7.0
 * ----------------------------------------------------------------------------
 * 迁移自巡影 JEV 预筛的「能力」，但**不用它的组件**：
 *   巡影 jev-judge.ts / jev-prefilter-provider.ts 调 TypeSafe「System One」语义模型
 *   （境外 API、概率打分、判 identity + NSFW）。影契没有 agent loop，也不接受
 *   境外依赖和非确定性，所以改成一组纯规则，判的是同一件事：
 *   「这条候选到底是不是这部片 / 是不是根本不该进候选池」。
 *
 * 定位（严格早于格式契约）：
 *   召回 → 【本模块：身份预筛】→ 候选注册表 → 格式门禁 → 路由 → 落盘 → 回读
 *   被预筛剔除的是「不是这部片」的噪声，它们**不该**被算进
 *   「有资源但格式不符 NO_CONFORMING_RESOURCE」，也**不该**消耗搜索预算。
 *
 * 三条铁律：
 *   ① 宁可放过，不可误杀：跨语种、标题过短、无年份一律放行；只淘汰高置信噪声。
 *   ② 默认关闭：不传 ctx.prefilter / enabled!==true 时，返回的 ctx 与原对象逐字段等价。
 *   ③ 与格式契约、证据闸完全解耦：本模块不产生任何 accept/fail 结论，
 *      只过滤召回列表；最终状态仍由引擎按老规则决定。
 *
 * 零依赖 UMD：Node require() 与浏览器 script 标签共用同一份逻辑。
 * ==========================================================================*/
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CinePrefilter = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var VERSION = '0.7.1';

  var DEFAULT_CONFIG = {
    enabled: false,             // 默认关；控制台/契约显式开启才生效
    checkTitle: true,           // 片名包含 / 覆盖率（跨语种自动放行）
    minTitleCoverage: 0.6,      // bigram 覆盖率阈值
    yearTolerance: 1,           // 年份容差；候选无年份一律放行
    excludeDerivatives: true,   // 预告 / 花絮 / 原声 / 枪版 / 解说 等衍生内容
    excludeNsfw: true,          // 明显成人内容（JEV 的 NSFW 一半，规则实现）
    checkEpisodeType: true,     // 电影契约遇到「S01E02 / 第N集」判为类型不符
    minPlausibleGB: 0           // >0 才启用体积异常剔除；默认关，避免误杀单集
  };

  /* 规则元数据：控制台直接渲染，避免用户翻文档。order 即判定顺序。 */
  var RULES = [
    { id: 'NSFW', label: '成人内容', confidence: 0.95, desc: '明显成人向关键词，对应 JEV 的 NSFW 判定（规则版）' },
    { id: 'DERIVATIVE', label: '衍生/非正式内容', confidence: 0.9, desc: '预告、花絮、幕后特辑、OST、MV、样片、枪版、解说、混剪、盘点' },
    { id: 'TITLE_MISMATCH', label: '片名不符', confidence: 0.75, desc: '归一化后做包含判定与 bigram 覆盖率；跨语种自动放行' },
    { id: 'YEAR_MISMATCH', label: '年份不符', confidence: 0.8, desc: '候选年份超出契约年份 ±容差；候选无年份则放行' },
    { id: 'EPISODE_TYPE_MISMATCH', label: '集数类型不符', confidence: 0.85, desc: '电影契约遇到单集/全集合集形态' },
    { id: 'SIZE_IMPLAUSIBLE', label: '体积异常', confidence: 0.6, desc: '默认关；开启后剔除明显小于阈值的视频（单集场景请谨慎）' }
  ];

  /* v0.27.24：标题里写明的季号标记。多季剧每一季有各自的首播年份（一念永恒 2020 / 完结季 2026），
   * 契约里的 year 只属于订阅的那一季，拿它去卡「第N季 / 完结季」必误杀——
   * 实测 2026-11-20 14:50 一念永恒 11 条「完结季（2026）」候选全被 YEAR_MISMATCH 剔掉，
   * 集号换算做对了却仍凑不出第 166 集。只在契约给出 seasonMap（确认多季）时才豁免。 */
  var SEASON_MARK_RE = /第\s*\d{1,2}\s*季|完结季|最终季|最后一季|final\s*season|\bS\d{1,2}\s*E\d/i;

  /* 画质/编码/封装词：只用于归一化，绝不参与搜索词拼接（巡影实测加了召回归零） */
  var NOISE_RE = /\b(2160p|1080p|720p|480p|4k|uhd|hdr10\+?|dolby\s*vision|dv|sdr|x26[45]|h\.?26[45]|hevc|avc|remux|bluray|bdrip|blueray|web-?dl|webrip|hdtv|iso|mkv|mp4|ts|avi|rmvb|aac|flac|ddp?5\.?1|atmos|truehd|dts|10bit|8bit|60fps|内封|内嵌|中字|简繁|国粤双语|无字幕|生肉|原盘|蓝光)\b/gi;

  /* 高置信衍生词。刻意不含「字幕」「合集」——前者常是正常资源，后者对剧集合法。 */
  var DERIVATIVE_PATTERNS = [
    { re: /预告片?|trailer|teaser|先行版|先导/i, why: '预告片' },
    { re: /花絮|幕后(?:花絮|特辑)?|制作特辑|deleted\s*scene|删减片段/i, why: '花絮 / 幕后特辑' },
    { re: /\bost\b|原声带|soundtrack|op\b|\bed\b|主题曲/i, why: '原声 / 主题曲' },
    { re: /\bmv\b|音乐视频|sample\b|样片|demo带/i, why: 'MV / 样片' },
    { re: /枪版|抢先版|\bts\b|\btc\b|偷拍版|录像版/i, why: '枪版 / 抢先版' },
    { re: /解说版?|电影解说|几分钟看|混剪|盘点|reaction\b|二创/i, why: '解说 / 二创 / 混剪' }
  ];

  /* 只放明显词；用 \b 避开 AVC 里的 AV */
  var NSFW_PATTERNS = [
    { re: /成人向|三级片?|限制级|里番|\bporn\b|\bxxx\b|18\+|无码|有码/i, why: '成人向内容' }
  ];

  var EPISODE_RE = /\bS\d{1,2}E\d{1,3}\b|\bEP?\d{1,3}\b|第\s*\d{1,3}\s*集|全\s*\d{1,3}\s*集|\bSeason\s*\d+/i;

  /* ------------------------------------------------------------ 归一化 */
  function normalize(s) {
    return String(s == null ? '' : s)
      .replace(/\.[a-z0-9]{2,4}$/i, ' ')                 // 扩展名
      .replace(/\b(19|20)\d{2}\b/g, ' ')                  // 年份（单独判，不进片名比较）
      .replace(NOISE_RE, ' ')
      .replace(/[【\[（(][^】\]）)]{0,24}[】\]）)]/g, ' ') // 括号里的发布组/短说明
      .replace(/[-–—_·.+,，、:：;；!！?？~～]/g, ' ')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  }

  function extractYear(title) {
    var m = String(title || '').match(/\b((?:19|20)\d{2})\b/);
    if (!m) return null;
    var y = Number(m[1]);
    return (y >= 1950 && y <= 2035) ? y : null;
  }

  /* want 的 bigram 在 got 中出现的比例；短串直接返回 1（不判） */
  function coverage(want, got) {
    if (want.length < 2 || got.length < 2) return 1;
    var grams = [], i;
    for (i = 0; i < want.length - 1; i++) grams.push(want.slice(i, i + 2));
    if (!grams.length) return 1;
    var hit = 0;
    grams.forEach(function (g) { if (got.indexOf(g) >= 0) hit++; });
    return hit / grams.length;
  }

  /* Explicit sequel markers override the broad contains/bigram recall check.
   * Without this gate, "流浪地球" also admits "流浪地球2" whenever the candidate
   * has no year. Strip release metadata first, while keeping sequel numbers. */
  /* Keep title identity separate from release metadata.  This intentionally
   * preserves ordinary numbers: a one/two digit suffix is how we detect an
   * explicit sequel (流浪地球2), while four digit years are ignored below. */
  function identityCore(s) {
    return normalize(s).replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
  }

  function titleIdentityConflict(contract, candidateTitle) {
    var names = typeof contract === 'string' ? [contract]
      : [contract && contract.title].concat((contract && contract.aliases) || [],
        (contract && contract.searchAliases) || [], (contract && contract.alternateTitles) || [],
        contract && contract.originalTitle, contract && contract.tmdbName);
    var got = identityCore(candidateTitle);
    if (!got) return false;
    return names.some(function (raw) {
      var want = identityCore(raw);
      if (want.length < 2) return false;
      var at = got.indexOf(want);
      if (at < 0) return false;
      var rest = got.slice(at + want.length);
      /* Ignore a release year immediately after the title.  A one/two digit
       * suffix, Roman sequel marker, or explicit "part/之二" remains a conflict. */
      if (/^\d{4}/.test(rest)) return false;
      return /^(?:\d{1,2}(?!\d)|(?:ii|iii|iv|v)(?:$|[^a-z])|第?[二三四五六七八九十\d]+部|之[二三四五六七八九十\d]+|续集|续篇|续作|part\d+)/i.test(rest);
    });
  }

  function titleIdentityMatch(candidateTitle, contract) {
    if (titleIdentityConflict(contract, candidateTitle)) return false;
    var names = typeof contract === 'string' ? [contract]
      : [contract && contract.title].concat((contract && contract.aliases) || [],
        (contract && contract.searchAliases) || [], (contract && contract.alternateTitles) || [],
        contract && contract.originalTitle, contract && contract.tmdbName);
    var got = identityCore(candidateTitle);
    return !!got && names.some(function (raw) {
      var want = identityCore(raw);
      return want.length >= 2 && got.indexOf(want) >= 0;
    });
  }

  function rulesOf(cfg) {
    return RULES.filter(function (r) {
      if (r.id === 'TITLE_MISMATCH') return cfg.checkTitle !== false;
      if (r.id === 'DERIVATIVE') return cfg.excludeDerivatives !== false;
      if (r.id === 'NSFW') return cfg.excludeNsfw !== false;
      if (r.id === 'EPISODE_TYPE_MISMATCH') return cfg.checkEpisodeType !== false;
      if (r.id === 'YEAR_MISMATCH') return cfg.checkYear !== false;
      if (r.id === 'SIZE_IMPLAUSIBLE') return Number(cfg.minPlausibleGB) > 0;
      return true;
    });
  }

  /* ------------------------------------------------------- 单条候选判定 */
  /**
   * @returns {{keep:boolean, rule:string, reason:string, confidence:number, checks:object}}
   *          keep=true 时 rule=''、reason=''，表示「放行」而非「判定为同一部片」。
   */
  function screenOne(title, contract, cfg) {
    var c = Object.assign({}, DEFAULT_CONFIG, cfg || {});
    var t = String(title || ''), ct = contract || {};
    var checks = {};
    function drop(rule, reason, confidence) {
      return { keep: false, rule: rule, reason: reason, confidence: confidence || 0.8, checks: checks };
    }

    /* ① NSFW */
    if (c.excludeNsfw !== false) {
      for (var i = 0; i < NSFW_PATTERNS.length; i++) {
        if (NSFW_PATTERNS[i].re.test(t)) return drop('NSFW', '命中成人内容：' + NSFW_PATTERNS[i].why, 0.95);
      }
      checks.nsfw = 'clean';
    }

    /* ② 衍生 / 非正式内容 */
    if (c.excludeDerivatives !== false) {
      for (var j = 0; j < DERIVATIVE_PATTERNS.length; j++) {
        if (DERIVATIVE_PATTERNS[j].re.test(t)) {
          return drop('DERIVATIVE', '衍生/非正式内容：' + DERIVATIVE_PATTERNS[j].why, 0.9);
        }
      }
      checks.derivative = 'clean';
    }

    /* ③ 片名包含 / 覆盖率（跨语种、短标题一律放行） */
    if (c.checkTitle !== false) {
      var want = normalize(ct.title), got = normalize(t);
      var wantCJK = /[\u4e00-\u9fa5]/.test(want), gotCJK = /[\u4e00-\u9fa5]/.test(got);
      var wantLatin = /[a-z]/.test(want), gotLatin = /[a-z]/.test(got);
      if (!want || !got) checks.title = 'skipped:标题为空';
      else if (titleIdentityConflict(ct, t)) {
        return drop('TITLE_MISMATCH', '候选标题带有与目标不同的续作编号/标记', 0.95);
      }
      else if ((wantCJK && !gotCJK) || (wantLatin && !gotLatin)) checks.title = 'skipped:跨语种，避免误杀';
      else if (got.indexOf(want) >= 0 || want.indexOf(got) >= 0) checks.title = 'pass:包含';
      else {
        var cov = coverage(want, got);
        checks.title = 'coverage:' + cov.toFixed(2);
        if (cov < Number(c.minTitleCoverage)) {
          return drop('TITLE_MISMATCH', '片名覆盖率 ' + cov.toFixed(2) + ' < 阈值 ' + c.minTitleCoverage, 0.75);
        }
      }
    }

    /* ④ 年份容差（候选无年份放行）
     * v0.27.18：checkYear===false 时整条跳过——「先紧后宽」的宽档只放宽这一条，
     * 因为长番跨年（仙逆年番2 标 2025）本来就该算同一部。分辨率/身份噪声一律不放松。 */
    if (c.checkYear === false) {
      checks.year = 'skipped:宽档关年份';
    } else {
      var cy = extractYear(t), wy = Number(ct.year || 0);
      var multiSeason = Array.isArray(ct.seasonMap) && ct.seasonMap.length > 0;
      if (multiSeason && SEASON_MARK_RE.test(t)) {
        /* 标题自己带季号且契约是多季剧：年份归那一季，与契约年份不可比 */
        checks.year = 'skipped:标题自带季号（多季剧各季首播年不同）';
      } else if (cy && wy && Math.abs(cy - wy) > Number(c.yearTolerance)) {
        checks.year = 'mismatch:' + cy + ' vs ' + wy;
        return drop('YEAR_MISMATCH', '候选年份 ' + cy + ' 与契约 ' + wy + ' 相差超过 ±' + c.yearTolerance, 0.8);
      } else {
        checks.year = cy ? (wy ? 'pass:' + cy : 'no-contract-year') : 'skipped:候选无年份';
      }
    }

    /* ⑤ 电影契约遇到单集形态 */
    if (c.checkEpisodeType !== false && ct.type !== 'tv' && EPISODE_RE.test(t)) {
      return drop('EPISODE_TYPE_MISMATCH', '电影契约，但标题是剧集单集/合集形态', 0.85);
    }
    checks.episodeType = 'pass';

    return { keep: true, rule: '', reason: '', confidence: 1, checks: checks };
  }

  /* --------------------------------------------------- 对整个召回上下文过滤 */
  /**
   * 只动 ctx.resultsDefault 与 ctx.results[k]（浅拷贝，不改原对象）。
   * enabled!==true 时原样返回 {ctx: 原对象, report:{enabled:false,...}}。
   */
  function screenContext(ctx, contract, cfg) {
    var c = Object.assign({}, DEFAULT_CONFIG, cfg || {});
    var report = {
      version: VERSION, enabled: c.enabled === true,
      rules: rulesOf(c), config: c,
      scanned: 0, kept: 0, dropped: [], byRule: {}
    };
    if (!report.enabled) return { ctx: ctx, report: report };

    function filter(list) {
      return (list || []).filter(function (r) {
        report.scanned++;
        var v = screenOne(r && r.title, contract, c);
        /* 体积异常：需要候选自带 sizeGB，且配置显式开启 */
        if (v.keep && Number(c.minPlausibleGB) > 0) {
          var sz = Number(r && r.sizeGB || 0);
          if (sz > 0 && sz < Number(c.minPlausibleGB)) {
            v = { keep: false, rule: 'SIZE_IMPLAUSIBLE', reason: '体积 ' + sz + 'GB < ' + c.minPlausibleGB + 'GB', confidence: 0.6, checks: v.checks };
          }
        }
        if (v.keep) { report.kept++; return true; }
        report.dropped.push({ title: (r && r.title) || '', rule: v.rule, reason: v.reason });
        report.byRule[v.rule] = (report.byRule[v.rule] || 0) + 1;
        return false;
      });
    }

    var out = Object.assign({}, ctx);
    if (ctx.resultsDefault) out.resultsDefault = filter(ctx.resultsDefault);
    if (ctx.results) {
      out.results = {};
      Object.keys(ctx.results).forEach(function (k) { out.results[k] = filter(ctx.results[k]); });
    }
    return { ctx: out, report: report };
  }

  /* ------------------------------------------- 候选数组预筛（v0.27.17） */
  /**
   * 订阅召回链路用的版本：收「候选数组」而不收 engine 的 ctx。
   * screenContext 是给仿真引擎造的上下文形状（resultsDefault/results[k]），
   * 订阅巡检没有那套 ctx——硬套等于为接一条规则再造一份仿真数据，属于双实现。
   * 这里只做同一件事：按同一组 RULES 逐条判，剔除高置信噪声。
   *
   * @param {Array} list  形如 [{title, url, ...}]；原对象引用原样返回（调用方可用它回填）
   * @param {object} contract {title, year, type}
   * @returns {{list:Array, report:object}}
   */
  function screenCandidates(list, contract, cfg) {
    var c = Object.assign({}, DEFAULT_CONFIG, cfg || {});
    var report = {
      version: VERSION, enabled: c.enabled === true,
      rules: rulesOf(c), config: c,
      scanned: 0, kept: 0, dropped: [], byRule: {}
    };
    var src = Array.isArray(list) ? list : [];
    if (!report.enabled) { report.kept = src.length; return { list: src, report: report }; }
    var out = [];
    src.forEach(function (r) {
      report.scanned++;
      var title = String((r && r.title) || '');
      var v = screenOne(title, contract, c);
      if (v.keep && Number(c.minPlausibleGB) > 0) {
        var sz = Number((r && r.sizeGB) || 0);
        if (sz > 0 && sz < Number(c.minPlausibleGB)) {
          v = { keep: false, rule: 'SIZE_IMPLAUSIBLE', confidence: 0.6, checks: v.checks,
            reason: '体积 ' + sz + 'GB < ' + c.minPlausibleGB + 'GB' };
        }
      }
      if (v.keep) { report.kept++; out.push(r); return; }
      report.dropped.push({ title: title, rule: v.rule, reason: v.reason });
      report.byRule[v.rule] = (report.byRule[v.rule] || 0) + 1;
    });
    return { list: out, report: report };
  }

  var api = {
    VERSION: VERSION, DEFAULT_CONFIG: DEFAULT_CONFIG, RULES: RULES,
    normalize: normalize, extractYear: extractYear, coverage: coverage,
    titleIdentityConflict: titleIdentityConflict, titleIdentityMatch: titleIdentityMatch,
    screenOne: screenOne, screenContext: screenContext,
    screenCandidates: screenCandidates
  };
  return api;
});
