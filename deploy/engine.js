/* =============================================================================
 * 影契 CineContract · 获取引擎（Acquisition Engine）
 * -----------------------------------------------------------------------------
 * 设计主轴：把巡影（mediary-scout）「事后由 agent 调整资源状态」前移为
 *          「创建任务时先签订契约，之后一切动作都只是履约」。
 *
 * 迁移自巡影的精髓：
 *   - 状态机建模 / 数据库为持久真相（本引擎为纯函数：input packet → 结构化输出）
 *   - 代码管「不能错」，语义判断留给模型（本引擎只留 format 解析端口）
 *   - Force-reread 回读验证：不信任转存接口的成功回执
 *   - 证据闸：healthy / degraded / unreachable / protocol_error 严格区分
 *   - 候选注册表：决策层只看降维视图，直链旁路隔离
 *   - 搜索词治理：画质词绝不进搜索词、去季号后缀、关键词去重
 *   - asEvidence：拒绝变成可理解的反馈，而不是抛异常中断
 *
 * 四项改善点：
 *   #1 格式契约 formatContract —— 候选进注册表之前的硬门禁
 *   #2 主盘策略 + 跨盘转运 relay —— 夸克兜底，转运到 115
 *   #3 逐任务目标地址 destination —— 路径模板随契约走，不再全局固定
 *   #4 阿里云盘 + 哈希秒传 rapid —— 115 库命中即零字节落盘，miss 弃用该源
 *
 * v0.5 调整（用户 2026-11-14 第 2 轮意见）：
 *   - 阿里无会员 → 只作哈希匹配源；MISS 直接弃用，绝不退化成普通上传/转运
 *   - 夸克为唯一兜底传输源，固定 download→upload，不做哈希投机
 *   - 格式契约两层化：硬门禁(分辨率/片源/封装/体积) + 偏好排序(动态范围/字幕)
 *   - 视频编码 codec 退出契约（仍解析供 {codec} 命名变量使用）
 *
 * v0.6 调整（用户 2026-11-14 第 3 轮「你建议做，我相信你，做」）：
 *   - 作品笔记 ctx.notes：搜索词换词（低召回词 → 别名）、好字幕组偏好加权、
 *     假资源由笔记层预标记 rejected 后复用已有 skip 机制 —— 引擎只加可选钩子，
 *     **不传 ctx.notes 时行为与 v0.5.0 完全一致**（45 项回归不变）。
 *   - 确定性读写：读/写由服务端或浏览器层完成，引擎不持有任何状态。
 *
 * v0.7 调整（用户 2026-11-14 第 5 轮「继续任务」＝认可优先级里的规则预筛）：
 *   - 规则版候选身份预筛 ctx.prefilterReport：过滤发生在召回层（调用方执行），
 *     引擎只消费报告、插一条 PREFILTER 时间线、条件式带出 prefilter 字段。
 *     **不传 ctx.prefilterReport 时结果与时间线与 v0.6.0 逐字段一致**（69 项历史回归不变）。
 *   - 通知主渠道改 Server酱 Turbo（免实名、免费 5 条/天），巡检仍默认停用。
 *
 * v0.10 调整（用户 2026-11-15「按顺序依次执行」· 四步取源链）：
 *   ① 115 直源 → ② 磁力离线（115 几乎免存，但可能卡在 99% 不动，需停滞检测、不死等）
 *   → ③ 阿里【多个合规候选】逐个哈希试探，首个命中即胜出 + 搜索截止（剩余候选与夸克都不再动）
 *   → ④ 全部 MISS 才夸克 download→upload 兜底
 *   「找」与「用」分离：4 类候选由召回层【并发备料、一次性给全】（用户阿里/夸克空间充足），
 *   decideRoute 只在这份全量候选上【按 1→2→3→4 依次判定用哪个】。
 *   夸克兜底按内容类型门控：剧集/动漫自动执行（无需确认）；影片（几十 G）默认不走，
 *   除非 forceRelay（用户「强烈要求」）。类型复用已有 type(movie/tv)，显式声明、不自动猜。
 *   兼容铁律：老契约（无 relayPolicy）保持 v0.9 行为，S1–S7 逐字段不变。
 *
 * 零依赖，UMD：Node require() 与浏览器 script 标签共用同一份逻辑。
 * ========================================================================== */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CineContract = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ------------------------------------------------------------------ 1. 常量 */

  var STATES = {
    DRAFT: 'DRAFT',                                  // 草稿
    CONTRACTED: 'CONTRACTED',                        // 契约已签
    SEARCHING: 'SEARCHING',                          // 召回
    GATED: 'GATED',                                  // 格式门禁
    ROUTING: 'ROUTING',                              // 多盘路由
    TRANSFERRING: 'TRANSFERRING',                    // 落盘中
    VERIFYING: 'VERIFYING',                          // 回读验证
    OBTAINED: 'OBTAINED',                            // ✅ 已落地
    NO_CONFORMING_RESOURCE: 'NO_CONFORMING_RESOURCE',// ⛔ 有资源但无一符合契约（改善点1）
    NO_COVERAGE: 'NO_COVERAGE',                      // ⛔ 健康地确认全网无资源
    DEGRADED_PENDING: 'DEGRADED_PENDING',            // ⚠️ 源不健康，证据不足，挂起待补
    RELAY_HELD: 'RELAY_HELD'                         // ⏸ v0.10 影片类型门控：不走夸克、挂起待人工
  };

  var HEALTH = {
    HEALTHY: 'healthy',
    DEGRADED: 'degraded',
    UNREACHABLE: 'unreachable',
    PROTOCOL_ERROR: 'protocol_error'
  };

  // 落盘动作：direct=源即目标；magnet=115 离线磁力；rapid=哈希秒传；relay=跨盘中转；none=未落盘
  // v0.10 新增 MAGNET：磁力链接由 115 离线拉取，用户免存、零上传，但可能卡 99% 需停滞检测
  var ACTION = { DIRECT: 'direct', MAGNET: 'magnet', RAPID: 'rapid', RELAY: 'relay', NONE: 'none' };

  var DRIVE_LABEL = {
    '115': '115 网盘', 'quark': '夸克网盘',
    '123': '123 云盘', 'tianyi': '天翼云盘', 'uc': 'UC 网盘'
  };

  /* v0.5 契约两层化（用户 2026-11-14 第 2 轮意见）：
   *   ① 硬门禁 HARD_DIMENSIONS —— 不满足就「不添加」，改善点 #1 的承诺仍成立
   *   ② 偏好排序 PREFERENCES   —— 只在合规候选之间排序，绝不淘汰候选
   *   ③ 视频编码 codec 完全退出契约（仍解析，仅供 {codec} 路径变量命名用）
   * 动态范围与字幕由「硬匹配」改为「优先」：优先杜比视界 / 优先 HDR10；
   * 字幕优先中英双字幕、其次中文字幕，没字幕也接受（只是排序靠后）。 */
  var FORMAT_DIMENSIONS = ['resolution', 'source', 'container'];
  var HARD_DIMENSIONS = FORMAT_DIMENSIONS;
  var PARSE_DIMENSIONS = ['resolution', 'source', 'codec', 'hdr', 'container', 'subtitle'];
  var DIM_LABEL = { resolution: '分辨率', source: '来源', container: '封装', sizeGB: '体积' };

  var HDR_PREFERENCE = {
    'prefer-dv':    { label: '优先杜比视界', ladder: ['DV', 'HDR10', 'SDR'] },
    'prefer-hdr10': { label: '优先 HDR10',   ladder: ['HDR10', 'DV', 'SDR'] }
  };
  var SUBTITLE_PREFERENCE = {
    'bilingual-first': { label: '优先中英双字幕 → 其次中文字幕 → 没字幕也行', ladder: ['中英双字', '中文字幕', '无字幕'] },
    'any':             { label: '不参与排序', ladder: [] }
  };
  // 字幕归一化到三档打分：中英双字 3 分 / 中文字幕（含内封）2 分 / 无字幕 0 分（但不拒绝）
  function subtitleTier(v) {
    var s = String(v || '');
    if (s === '中英双字') return 3;
    if (s === '内封中字' || s === '中字') return 2;
    return 0;
  }

  // 清晰度阶梯（从高到低）。改善点 #1 的「达不到就选次一档」只沿此阶梯向下走，
  // 有明确顺序才谈得上「次一档」；不升档、不跳到清晰度以外的维度。
  var RESOLUTION_LADDER = ['4K', '1080p', '720p', '480p'];
  // 违约处置策略：达不到清晰度要求时
  var ON_RESOLUTION_MISS = {
    REJECT: 'reject',       // 默认：什么都不添加（保住改善点 #1 的原始承诺）
    STEPDOWN: 'stepdown'    // 可选：沿阶梯逐级降档，只放宽清晰度
  };
  function resolutionStepdown(res) {
    var i = RESOLUTION_LADDER.indexOf(res);
    return i < 0 ? [] : RESOLUTION_LADDER.slice(i + 1);
  }

  var STATE_LABEL = {
    DRAFT: '草稿', CONTRACTED: '契约已签', SEARCHING: '资源召回', GATED: '格式门禁',
    ROUTING: '多盘路由', TRANSFERRING: '落盘执行', VERIFYING: '回读验证',
    OBTAINED: '✅ 已入库', NO_CONFORMING_RESOURCE: '⛔ 无合规资源（不添加）',
    NO_COVERAGE: '⛔ 确认无资源', DEGRADED_PENDING: '⚠️ 证据不足 · 挂起待补',
    RELAY_HELD: '⏸ 影片不走夸克兜底 · 挂起待人工'
  };

  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function fmtVal(v) { return Array.isArray(v) ? v.join(' / ') : String(v == null ? '未知' : v); }
  function nowSeq() { var s = nowSeq.n = (nowSeq.n || 0) + 1; return s; }

  /* ------------------------------------------------- 2. 搜索词治理（巡影铁律） */

  // 描述性查找第一步：剥掉季号/篇章后缀再查 TMDB，免费且确定
  function stripSeasonSuffix(title) {
    return String(title || '')
      .replace(/\s*第\s*[0-9一二三四五六七八九十]+\s*[季部篇]\s*/gi, ' ')
      .replace(/\s*Season\s*\d+\s*/gi, ' ')
      .replace(/\s*S\d{1,2}\s*$/gi, ' ')
      .replace(/\s*[上中下]\s*篇\s*$/g, ' ')
      .replace(/\s*完结篇\s*$/g, ' ')
      .replace(/\s+/g, ' ').trim();
  }

  // 画质/字幕/年份词绝不进搜索词：巡影实测 +1080p / +中字 会让召回归零
  // 中文词不能套 \b（\b 是 ASCII 单词边界），单独列出；长词在前避免残留
  var QUALITY_TOKEN_RE = /(\b(2160p|1080p|720p|480p|4k|uhd|hdr10\+?|dolby\s*vision|\bdv\b|sdr|x26[45]|h\.?26[45]|hevc|avc|remux|bluray|bdrip|web-?dl|webrip|hdtv|iso|mkv|mp4)\b|中英双字|双语字幕|中英字幕|内封中字|简体中文|国粤双语|内封|内嵌|中字|简繁|原盘|蓝光)/gi;

  function stripQualitySubtitleTokens(kw) {
    return String(kw || '').replace(QUALITY_TOKEN_RE, ' ').replace(/\s+/g, ' ').trim();
  }

  function normalizeKeyword(kw) {
    return String(kw || '').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  // 禁忌词只 WARN 不阻断（巡影：硬拒会误伤老番/罗马音等合法手段）
  function searchTabooWarnings(kw) {
    var w = [];
    if (/\b(19|20)\d{2}\b/.test(kw)) w.push('搜索词含年份，可能压低召回（国产片重名除外）');
    if (/(美剧|番剧|动画|国漫|电视剧|电影)\b/.test(kw)) w.push('搜索词含子类型词，通常砍召回（国漫 +国漫 是唯一例外）');
    if (/^\s*$/.test(stripQualitySubtitleTokens(kw))) w.push('剥离画质词后为空，禁止以画质词作为搜索词');
    return w;
  }

  /* ---------------------------------------- 3. 格式契约（改善点 #1） */

  // 从脏标题里读出格式字段。真实部署时此端口可换成 LLM 语义判断；
  // 引擎只消费结构化结果，不关心它是规则还是模型产出的。
  function parseFormatFromTitle(title) {
    var t = String(title || '');
    var up = t.toUpperCase();
    var out = { resolution: 'unknown', source: [], codec: 'unknown', hdr: 'SDR', container: 'unknown', subtitle: 'unknown' };

    if (/2160P|4K|UHD/i.test(up)) out.resolution = '4K';
    else if (/1080[PI]/i.test(up)) out.resolution = '1080p';
    else if (/720P/i.test(up)) out.resolution = '720p';
    else if (/480P/i.test(up)) out.resolution = '480p';

    if (/REMUX/i.test(up)) out.source.push('REMUX');
    if (/BLURAY|BD[- ]?RIP|BDRIP|原盘|蓝光/i.test(up)) out.source.push('BluRay');
    if (/WEB-?DL|WEBRIP/i.test(up)) out.source.push('WEB-DL');
    if (/HDTV|HDRIP/i.test(up)) out.source.push('HDTV');
    if (/DVDRIP/i.test(up)) out.source.push('DVDRip');

    if (/X265|H\.?265|HEVC|X264|H\.?264|AVC/i.test(up)) {
      out.codec = /X265|H\.?265|HEVC/i.test(up) ? 'H.265' : 'H.264';
    }
    if (/DOLBY.?VISION|\bDV\b|杜比视界/i.test(up)) out.hdr = 'DV';
    else if (/HDR10\+?|HDR/i.test(up)) out.hdr = 'HDR10';
    else out.hdr = 'SDR';

    var m = up.match(/\.(MKV|MP4|ISO|TS|M2TS|AVI)\b/);
    if (m) out.container = m[1].toLowerCase() === 'm2ts' ? 'ts' : m[1].toLowerCase();
    else if (/原盘|\bISO\b/i.test(up)) out.container = 'iso';

    // 中英双字幕优先识别：常见写法「中英双字 / 中英字幕 / 双语 / CHS&ENG / 简英」
    if (/中英双字|中英字幕|双语字幕|双语|简英|双字|CHS.{0,3}ENG|ENG.{0,3}CHS/i.test(up)) out.subtitle = '中英双字';
    else if (/内封|内嵌|CHS|GBK|简体中文/i.test(up)) out.subtitle = '内封中字';
    else if (/中字|简繁|中英|字幕|CHT/i.test(up)) out.subtitle = '中字';
    else if (/无字|生肉|RAW/i.test(up)) out.subtitle = '无字幕';
    return out;
  }

  /* 偏好打分：只用于「合规候选之间」排序，不产生 accept=false。
   * 返回 { total, hdr, subtitle, group, labels }，写进结果时间线以便审计「为什么选它」。
   * v0.6 第三参数 preferredGroups（作品笔记·好字幕组）：命中 +3 分，同样只排序不淘汰。
   * 不传第三参数时输出与 v0.5.0 完全一致（total / labels 都不变）。 */
  var GROUP_BONUS = 3;
  function preferenceScore(parsed, format, preferredGroups) {
    var f = format || {};
    var hp = HDR_PREFERENCE[f.hdrPreference] || HDR_PREFERENCE['prefer-dv'];
    var sp = SUBTITLE_PREFERENCE[f.subtitlePreference] || SUBTITLE_PREFERENCE['bilingual-first'];
    var hv = String((parsed && parsed.hdr) || 'SDR').toUpperCase();
    var hi = hp.ladder.indexOf(hv);
    var hScore = hi < 0 ? 0 : (hp.ladder.length - hi);   // DV/HDR10/SDR → 3/2/1
    var sScore = sp.ladder.length ? subtitleTier(parsed && parsed.subtitle) : 0;
    var groups = preferredGroups || [];
    var got = String((parsed && parsed.releaseGroup) || '');
    var gHit = got && groups.some(function (g) {
      return String(g).trim().toLowerCase() === got.trim().toLowerCase();
    });
    var gScore = gHit ? GROUP_BONUS : 0;
    var labels = [hp.label + '（实际 ' + hv + ' → ' + hScore + ' 分）',
      sp.label + '（实际 ' + ((parsed && parsed.subtitle) || '未知') + ' → ' + sScore + ' 分）'];
    if (groups.length) {
      labels.push('作品笔记·好字幕组（候选 ' + (got || '未识别') + ' → ' + gScore + ' 分，只排序不淘汰）');
    }
    return {
      total: hScore + sScore + gScore,
      hdr: hScore,
      subtitle: sScore,
      group: gScore,
      labels: labels
    };
  }

  function defaultContract() {
    return {
      title: '', year: '', type: 'movie',
      mode: 'strict',
      format: {
        // ── 硬门禁：任一不符即「不添加」（改善点 #1 的承诺不变）
        resolution: 'any', source: [], container: [], sizeGB: { min: 0, max: 0 },
        hardKeys: ['resolution', 'source', 'container'],
        // ── 偏好排序：只在合规候选之间打分，绝不淘汰
        hdrPreference: 'prefer-dv',           // prefer-dv | prefer-hdr10
        subtitlePreference: 'bilingual-first', // bilingual-first | any
        // 达不到清晰度要求时：reject=不添加（默认）；stepdown=逐级降一档
        onResolutionMiss: ON_RESOLUTION_MISS.REJECT
      },
      destination: {
        drive: '115',
        pathTemplate: '/影视/电影/{title} ({year})/',
        fileTemplate: '{title}.{year}.{resolution}.{ext}',
        onConflict: 'skip'
      },
      sourcePolicy: {
        primary: '115',
        /* v0.10 四步取源链：115 直源 → 磁力离线 → 阿里多候选哈希 → 夸克兜底。
         * 老契约（无 relayPolicy）由 decideRoute 自动按 v0.9 兼容处理。 */
        chain: ['115', 'magnet', 'quark'],
        relayToPrimary: true,
        /* 阿里云盘 2026-12-15 整体撤除：不再有哈希匹配源。 */
        /* 夸克是唯一兜底传输源，且固定 download→upload，不做哈希投机。 */
        quarkTransfer: 'download-upload',
        /* ── v0.10 新增（用户「按顺序依次执行」）─────────────────────────
         * concurrentSourcing：4 类候选由召回层并发备料、一次性给全（空间充足），
         *   decideRoute 只按 1→2→3→4 顺序判定「用哪个」，找与用分离。
         * aliCandidatePolicy：阿里多个合规候选按偏好排序后逐个哈希试探，
         *   首个命中即胜出 + searchStopped（剩余候选与夸克都不再动）。
         * magnetStallPolicy：115 离线磁力几乎免存，但可能卡在 99% 不动；
         *   停滞超过阈值即判定 STALLED、不死等，继续降级。
         * relayPolicy='type-gated'：启用内容类型门控（剧集自动 / 影片 hold）。
         *   老契约没有该字段 → 不门控，保持 v0.9 行为（零回归）。
         * movieRelayPolicy='hold'：影片默认不自动走夸克 download→upload。
         * forceRelay：用户「强烈要求」时显式强制，影片也走夸克。 */
        concurrentSourcing: true,
        magnetStallPolicy: { stallPercent: 99, stallTimeoutSec: 1800, stallPollSec: 60 },
        relayPolicy: 'type-gated',
        movieRelayPolicy: 'hold',
        forceRelay: false
      }
    };
  }

  function validateContract(c) {
    var errors = [], warnings = [];
    if (!c || !String(c.title || '').trim()) errors.push('片名不能为空');
    if (!c.destination || !c.destination.drive) errors.push('必须指定目标盘');
    if (!c.destination.pathTemplate || c.destination.pathTemplate.indexOf('{') < 0
      && c.destination.pathTemplate.charAt(0) !== '/') errors.push('目标路径必须是以 / 开头的绝对路径');
    if (/(^|\/)\.\.(\/|$)/.test(c.destination.pathTemplate || '')) errors.push('目标路径禁止包含 .. 穿越');
    if (c.destination && c.destination.drive !== '115' && c.sourcePolicy && c.sourcePolicy.relayToPrimary) {
      warnings.push('目标盘不是 115，但主盘策略仍为 115：以「目标地址」为准，本任务将跨盘转运');
    }
    if (c.mode === 'prefer' && (!c.format.hardKeys || !c.format.hardKeys.length)) {
      warnings.push('prefer 模式未指定硬约束维度，等价于「不限格式」，与改善点 #1 的意图不符');
    }
    if (c.format && c.format.onResolutionMiss === ON_RESOLUTION_MISS.STEPDOWN &&
        (!c.format.resolution || c.format.resolution === 'any')) {
      warnings.push('已开启「达不到就选次一档」，但清晰度为「不限」，降档无标的，选项不会生效');
    }
    if (c.format && c.format.hdrPreference && !HDR_PREFERENCE[c.format.hdrPreference]) {
      warnings.push('动态范围偏好值非法，已回落到「优先杜比视界」');
    }
    if (c.format && c.format.subtitlePreference && !SUBTITLE_PREFERENCE[c.format.subtitlePreference]) {
      warnings.push('字幕偏好值非法，已回落到默认阶梯');
    }
    // v0.5 兼容：旧契约里 codec/hdr/subtitle 曾是硬约束维度，现在明确告知已改为偏好/移除，
    // 绝不静默改变语义（巡影：状态变更必须可追溯）。
    if (c.format && (c.format.codec != null || c.format.subtitle != null || c.format.hdr != null)) {
      warnings.push('检测到旧版契约字段（codec / hdr / subtitle）：v0.5 起编码已移除、动态范围与字幕改为偏好排序，这些值不再作为硬门禁');
    }
    return { ok: errors.length === 0, errors: errors, warnings: warnings };
  }

  // 改善点 #1 的核心：候选进入注册表之前的硬门禁。
  // 返回 accept=false 的候选不写注册表、不消耗搜索预算、不进入路由与 agent 视野。
  function gateCandidate(cand, contract, ctxNotes) {
    var f = (contract && contract.format) || {};
    var hardKeys = contract && contract.mode === 'strict'
      ? HARD_DIMENSIONS.slice()
      : (f.hardKeys || ['resolution']);
    var hard = {}; hardKeys.forEach(function (k) { hard[k] = true; });
    var parsed = parseFormatFromTitle(cand.title);
    // 上游显式给出的结构化 meta 优先（真实对接时由网盘元数据/解析层提供）
    if (cand.meta) PARSE_DIMENSIONS.forEach(function (k) { if (cand.meta[k] != null) parsed[k] = cand.meta[k]; });
    // v0.6 作品笔记层预解析的发布组（语义端口，可插拔；无笔记时为空，不影响打分）
    if (cand.releaseGroup) parsed.releaseGroup = cand.releaseGroup;

    var reasons = [], matched = 0;
    // 只遍历硬门禁维度；动态范围/字幕/编码不参与淘汰
    FORMAT_DIMENSIONS.forEach(function (dim) {
      var want = f[dim];
      if (want == null || want === 'any' || (Array.isArray(want) && want.length === 0)) return;
      var got = parsed[dim];
      var ok = Array.isArray(want)
        ? (Array.isArray(got) ? want.some(function (w) { return got.indexOf(w) >= 0; }) : want.indexOf(got) >= 0)
        : (Array.isArray(got) ? got.indexOf(want) >= 0 : got === want);
      if (ok) matched++;
      else if (hard[dim]) reasons.push(DIM_LABEL[dim] + '：要求 ' + fmtVal(want) + '，实际 ' + fmtVal(got));
    });

    if (f.sizeGB && (f.sizeGB.min > 0 || f.sizeGB.max > 0)) {
      var sz = Number(cand.sizeGB || 0);
      if (f.sizeGB.min > 0 && sz < f.sizeGB.min) reasons.push('体积：要求 ≥' + f.sizeGB.min + 'GB，实际 ' + sz + 'GB');
      if (f.sizeGB.max > 0 && sz > f.sizeGB.max) reasons.push('体积：要求 ≤' + f.sizeGB.max + 'GB，实际 ' + sz + 'GB');
    }
    // 死链不进门禁结论（巡影：死链是常态，作为 evidence 回传而非 abort）
    if (cand.dead) reasons.push('链接已标记死链');
    // 偏好分只影响排序，不写 reasons、不淘汰
    var pref = preferenceScore(parsed, f, ctxNotes && ctxNotes.preferredGroups);
    return { accept: reasons.length === 0, score: matched, pref: pref, reasons: reasons, parsed: parsed };
  }

  // 对「已召回的全部候选」跑一遍门禁。抽成函数是为了降档时能用同一套判定重跑，
  // 避免出现第二份略有不同的门禁逻辑（巡影：一处真相，别复制粘贴判定）。
  function gateAll(view, registry, contract, ctxNotes) {
    var accepted = [], rejected = [], skipped = [];
    view.forEach(function (cv) {
      var raw = registry[cv.id];
      if (raw.rejected) { skipped.push(cv.id); return; }   // 用户/作品笔记明确拒绝过的，降档也不捡回
      var g = gateCandidate(raw, contract, ctxNotes);
      if (g.accept) accepted.push({ id: cv.id, title: cv.title, drive: cv.drive, sizeGB: cv.sizeGB, gate: g, raw: raw });
      else rejected.push({ id: cv.id, title: cv.title, drive: cv.drive, reasons: g.reasons });
    });
    return { accepted: accepted, rejected: rejected, skipped: skipped };
  }

  /**
   * 改善点 #1 的可选策略：达不到清晰度要求时，选次一档。
   *
   * 铁律（保证「可选」不会悄悄推翻「只有有这种资源才添加」）：
   *  1. 仅当「有召回、但零合规」才考虑；零召回必须留给证据闸，不在此处动作。
   *  2. 沿 RESOLUTION_LADDER 逐级向下，命中第一档就停 —— 是「次一档」，不是一路降到底。
   *  3. 重跑门禁时只替换 format.resolution，其余维度 / mode / hardKeys / 候选池全部原样，
   *     所以封装 / 片源 / 体积仍是硬门禁，动态范围与字幕偏好打分规则也不变，不可能被连带放宽。
   *  4. 全过程产出 downgrade 结构，写入时间线、审计与最终结果，可追溯、可否认。
   *
   * @returns {{gate: object, downgrade: object|null}}
   */
  function gateWithStepdown(view, registry, contract, hasAnyResults, ctxNotes) {
    var base = gateAll(view, registry, contract, ctxNotes);
    var f = (contract && contract.format) || {};
    /* v0.27.16（Libin 指令：删除降档策略）：清晰度降档与铁律「非 4K 禁下载」直接冲突，
     * 任何情况下都不再沿 RESOLUTION_LADDER 向下凑一个。函数保留（调用方与报告结构不变），
     * 但恒返回 REJECT 结果，downgrade 恒为 null；契约里写 STEPDOWN 也不再生效。 */
    return { gate: base, downgrade: null };
    if (base.accepted.length) return { gate: base, downgrade: null };   // 原契约已满足，无需降档

    var downgrade = {
      enabled: true, applied: false, from: f.resolution, to: null,
      levels: [],
      keptHard: HARD_DIMENSIONS.filter(function (d) { return d !== 'resolution'; }),
      softPrefs: ['hdrPreference', 'subtitlePreference'],  // 降档不影响偏好排序
      reason: ''
    };
    // 零召回：证据闸的辖区，禁止在此把「没搜到」变成「降低标准凑一个」
    if (!hasAnyResults) {
      downgrade.reason = 'ZERO_RECALL';
      return { gate: base, downgrade: downgrade };
    }
    var levels = resolutionStepdown(f.resolution);
    if (!levels.length) {
      downgrade.reason = 'NO_LOWER_LEVEL';
      return { gate: base, downgrade: downgrade };
    }
    for (var i = 0; i < levels.length; i++) {
      var lvl = levels[i];
      var relaxed = clone(contract);
      relaxed.format.resolution = lvl;              // ← 唯一被改动的字段
      var g = gateAll(view, registry, relaxed, ctxNotes);
      downgrade.levels.push({ level: lvl, accepted: g.accepted.length, rejected: g.rejected.length });
      if (g.accepted.length) {
        downgrade.applied = true;
        downgrade.to = lvl;
        downgrade.reason = 'STEPDOWN_HIT';
        return { gate: g, downgrade: downgrade };
      }
    }
    downgrade.reason = 'STEPDOWN_NO_HIT';
    return { gate: base, downgrade: downgrade };
  }

  /* -------------------------------- 4. 逐任务目标地址（改善点 #3） */

  var VAR_RE = /\{(title|year|resolution|source|codec|hdr|container|subtitle|ext|season|episode)\}/g;

  function safeJoin(dir) {
    var parts = String(dir || '/').split('/').filter(function (p) { return p && p !== '.' && p !== '..'; });
    return '/' + parts.join('/');
  }

  // 每个任务自己的路径模板：一次落到最终位置，避免「固定根目录 → 事后再搬一次」
  function renderDestination(contract, cand, meta) {
    var d = contract.destination;
    var parsed = (meta && meta.parsed) || parseFormatFromTitle(cand ? cand.title : '');
    var vars = {
      title: contract.title, year: contract.year || 'Unknown',
      resolution: Array.isArray(parsed.resolution) ? parsed.resolution[0] : parsed.resolution,
      source: Array.isArray(parsed.source) ? (parsed.source[0] || 'WEB') : parsed.source,
      codec: parsed.codec, hdr: parsed.hdr, container: parsed.container,
      subtitle: parsed.subtitle, season: contract.season || '', episode: contract.episode || '',
      ext: (cand && cand.ext) || (parsed.container !== 'unknown' ? parsed.container : 'mkv')
    };
    function fill(tpl) {
      return String(tpl).replace(VAR_RE, function (_, k) { return String(vars[k] == null ? '' : vars[k]); });
    }
    var dir = safeJoin(fill(d.pathTemplate));
    var filename = fill(d.fileTemplate).replace(/^\/+/, '');
    return {
      drive: d.drive, dir: dir, filename: filename,
      fullPath: (dir === '/' ? '' : dir) + '/' + filename,
      onConflict: d.onConflict || 'skip',
      vars: vars
    };
  }

  /* --------------------------- 5. 候选注册表（巡影：降维 + 旁路隔离） */

  // 按 URL 形态分类，不信任上游 rawType（巡影：误标会让整条链提前返回 null）
  var LINK_PATTERNS = [
    ['115', /(115\.com|115cdn|anxia\.com|^115:\/\/|115:\/\/)/i],
    ['quark', /(pan\.quark\.cn|quark\.cn)/i],
    ['123', /(123pan\.com|123684\.com|123912\.com)/i],
    ['tianyi', /(cloud\.189\.cn)/i],
    ['uc', /(drive\.uc\.cn)/i],
    ['magnet', /^magnet:\?xt=/i],
    ['ed2k', /^ed2k:\/\//i]
  ];

  function classifyLink(url) {
    var u = String(url || '');
    for (var i = 0; i < LINK_PATTERNS.length; i++) {
      if (LINK_PATTERNS[i][1].test(u)) return LINK_PATTERNS[i][0];
    }
    return 'unknown';
  }

  // 注册表：真实 URL / 哈希 / 提取码全部留在旁路，决策层只拿到 {id,title,meta}
  function registerCandidates(rawList) {
    var registry = Object.create(null);
    var view = [];
    (rawList || []).forEach(function (r, i) {
      var id = 'c' + (i + 1);
      var detectedDrive = classifyLink(r.url);
      registry[id] = clone(r);
      registry[id].detectedDrive = detectedDrive;
      registry[id]._id = id;
      // 以 URL 形态为准，不信任上游 rawType/drive 标签（巡影：误标会让链路提前返回 null）
      var effectiveDrive = detectedDrive !== 'unknown' ? detectedDrive : (r.drive || 'unknown');
      view.push({
        id: id,
        title: r.title,
        drive: effectiveDrive,
        declaredDrive: r.drive || '',
        driveConsistent: !r.drive || r.drive === detectedDrive || detectedDrive === 'unknown',
        sizeGB: r.sizeGB || 0,
        postedAt: r.postedAt || '',
        health: r.health || HEALTH.HEALTHY,
        // 哈希只在注册表里，用于秒传；不进 agent 视图
        suspect: !!r.suspect,
        // v0.6 笔记层预解析的发布组（语义端口产物，供作品笔记学习写回）
        releaseGroup: r.releaseGroup || '',
        rejectReason: r.rejectReason || ''
      });
    });
    return { registry: registry, view: view };
  }

  /* ------------------------------------------- 6. 证据闸（巡影一等公民） */

  function assessHealth(sources) {
    var detail = {}, overall = HEALTH.HEALTHY;
    Object.keys(sources || {}).forEach(function (k) {
      var h = (sources[k] && sources[k].health) || HEALTH.HEALTHY;
      detail[k] = h;
      if (h === HEALTH.PROTOCOL_ERROR) overall = HEALTH.PROTOCOL_ERROR;
      else if (h === HEALTH.UNREACHABLE && overall !== HEALTH.PROTOCOL_ERROR) overall = HEALTH.UNREACHABLE;
      else if (h === HEALTH.DEGRADED && overall === HEALTH.HEALTHY) overall = HEALTH.DEGRADED;
    });
    return { overall: overall, detail: detail };
  }

  // 关键：degraded / unreachable / protocol_error 时禁止得出「没有资源」结论。
  // 「没搜到」≠「没有」——这是多数 agent 系统最隐蔽的语义错误。
  function evidenceGate(wantsNoCoverage, health) {
    if (!wantsNoCoverage) return { allowed: true, verdict: 'PROCEED', reason: '' };
    if (health.overall === HEALTH.HEALTHY) {
      return { allowed: true, verdict: 'NO_COVERAGE', reason: '全部源健康，零结果可作为「确实没有」的结论' };
    }
    return {
      allowed: false,
      verdict: 'DEGRADED_PENDING',
      reason: '源健康态为 ' + health.overall + '，这份证据不支持「没有资源」的结论；任务挂起，待源恢复后自动补搜'
    };
  }

  /* ---------------- 7. 哈希秒传判定（改善点 #4；核实结论已落到代码） */
  /*
   * 事实依据（见 docs/02-秒传原理核实报告.md）：
   *  - 115 官方：先算整文件 SHA1 → 查服务端是否已有同哈希 → 有则直接关联副本，跳过上传
   *  - 阿里云盘官方 PDS：size + content_hash(SHA1) + content_hash_name=sha1，命中 rapid_upload
   *  - CloudDrive2 官方：可直接取源盘现成哈希；两家同用 SHA1 时连计算都省；矩阵 阿里→115 = ✓
   *  - 115 upload_init：fileid(整文件 SHA1) / filesize / preid(前 128KB SHA1) / target；
   *    reuse=true 即秒传成功；sign_check 要求读取真实字节指定范围算 sign_val
   *  → 因此「阿里资源秒到 115」= 拿阿里元数据里的 sha1+size，向 115 发起秒传试探，
   *    115 库里已有同哈希即零字节落盘。新剧 115 全网还没人传过 → 必然 MISS → 降级。
   */
  function rapidTransferProbe(cand, ctx) {
    var cap = (ctx.capabilities && ctx.capabilities.rapidTransfer) || {};
    var p115 = (ctx.drives && ctx.drives['115']) || {};
    if (!cap.enabled) return { result: 'MISS', reason: 'CAPABILITY_DISABLED', detail: '秒传通道未启用' };
    if (p115.health !== HEALTH.HEALTHY) {
      return { result: 'DEGRADED', reason: 'TARGET_UNHEALTHY', detail: '115 接口 ' + p115.health + '，秒传试探不可信，交证据闸处理' };
    }
    if (!cand.sha1 || !cand.sizeBytes) {
      return { result: 'MISS', reason: 'NO_HASH', detail: '源盘元数据未提供 (sha1, size)；需挂载层（CloudDrive2/OpenList）读取现成哈希或计算' };
    }
    if (!cap.hasSignRangeReader) {
      return { result: 'MISS', reason: 'NO_RANGE_READER', detail: '115 sign_check 需读取真实文件指定范围计算 sign_val；缺少可从源盘随机读的挂载层' };
    }
    var index = p115.sha1Index || [];
    if (index.indexOf(cand.sha1) < 0) {
      return { result: 'MISS', reason: 'NOT_IN_115_INDEX', detail: '115 库中尚无此 SHA1（新剧常见），reuse=false，秒传不成立' };
    }
    return {
      result: 'HIT', reason: 'REUSE_TRUE',
      detail: 'upload_init 返回 reuse=true：直接在目标目录建立引用，零字节上传，秒级完成',
      request: {
        fileid: cand.sha1, filesize: cand.sizeBytes,
        preid: cand.preSha1 || '(前 128KB SHA1)', sign_val: '(由挂载层读取指定范围计算)'
      }
    };
  }

  /* ---------------------------- 8. 多盘路由（改善点 #2 + #4；v0.10 四步链） */

  var CN_STEP = ['①', '②', '③', '④', '⑤', '⑥'];

  /* v0.10 ② 磁力离线停滞探测。
   * 用户：115 几乎免存磁力，但也可能卡在 99% 不动（罕见）。因此磁力排第 2，
   * 一旦判定停滞就【不死等】、继续降级到阿里哈希。progress/done/stalled 由
   * 召回层（115 离线任务状态）填充；缺失时按「正常离线可用」处理，不伪造停滞。 */
  function magnetProbe(cand, policy) {
    var raw = (cand && cand.raw) || {};
    var p = policy || {};
    var stallPercent = p.stallPercent != null ? Number(p.stallPercent) : 99;
    var stallTimeoutSec = p.stallTimeoutSec != null ? Number(p.stallTimeoutSec) : 1800;
    var m = raw.magnet || {};
    var progress = m.progress != null ? Number(m.progress) : (m.done ? 100 : 100);
    var stalledSec = m.stalledSec != null ? Number(m.stalledSec) : 0;
    var explicitStall = raw.magnetStalled === true || m.stalled === true;
    var stalled = explicitStall || (progress >= stallPercent && progress < 100 && stalledSec >= stallTimeoutSec);
    if (stalled) {
      return {
        result: 'STALLED', progress: progress, stalledSec: stalledSec,
        detail: '115 离线磁力卡在 ' + progress + '%'
          + (stalledSec ? ' 已停滞 ' + stalledSec + 's' : '')
          + '，超过阈值判定停滞，不继续等待'
      };
    }
    return {
      result: 'OK', progress: progress, stalledSec: stalledSec,
      detail: '115 离线磁力可用（' + progress + '%）：几乎免存、用户零上传，由 115 直接拉取'
    };
  }

  /* v0.10 ④ 夸克兜底的内容类型门控。
   * 用户：夸克 download→upload 只用于「最新鲜的剧集/动漫」，电影几乎不用
   * （太慢、且夸克有的 115 一般也有），除非「强烈要求」= forceRelay。
   * 兼容铁律：老契约没有 relayPolicy='type-gated' → 不门控，保持 v0.9 行为，
   * 这样 S1–S7（尤其 S3 走夸克 RELAY）逐字段不变、零回归。 */
  function relayGate(contract) {
    var pol = (contract && contract.sourcePolicy) || {};
    var gated = pol.relayPolicy === 'type-gated';
    var t = String((contract && (contract.contentType || contract.type)) || 'movie').toLowerCase();
    var contentType = (t === 'tv' || t === 'series' || t === 'anime' || t === '剧集' || t === '动漫')
      ? 'series' : 'movie';
    if (!gated) {
      return { allowed: true, gated: false, forced: false, contentType: contentType,
        reason: '老契约未启用类型门控（v0.9 兼容）：夸克照常兜底' };
    }
    if (pol.forceRelay === true) {
      return { allowed: true, gated: true, forced: true, contentType: contentType,
        reason: 'forceRelay：用户强烈要求，影片也放行夸克 download→upload' };
    }
    if (contentType === 'series') {
      return { allowed: true, gated: true, forced: false, contentType: contentType,
        reason: '剧集/动漫：夸克 download→upload 自动兜底，无需确认' };
    }
    return {
      allowed: false, gated: true, forced: false, contentType: contentType,
      reason: '影片默认不走夸克 download→upload（几十 G 上传太慢，且夸克有的 115 一般也有）；'
        + '挂起并提示改用 115 直源 / 磁力，或显式 forceRelay 强制'
    };
  }

  /* 四步取源链（用户 2026-11-15「按顺序依次执行」）：
   *   ① 115 直源 → ② 磁力离线（停滞检测、不死等） → ③ 阿里【多候选】逐个哈希、
   *   首个命中即胜出 + 搜索截止 → ④ 全部 MISS 才夸克 download→upload（类型门控）
   * 「找」与「用」分离：4 类候选已在 byDrive 一次性就绪（并发备料、空间充足），
   * 这里只按 1→2→3→4 顺序判定「用哪个」；命中即停止后续试探 = 搜索截止。
   * 步骤编号固定（①=115 ②=磁力 ③=阿里 ④=夸克），chain 恒为 4 个节点：
   * 无候选或命中截止的步用 SKIP 占位如实标注「跳过 / 未执行」，不伪造、不隐藏。 */
  function decideRoute(accepted, contract, ctx) {
    var target = contract.destination.drive;
    var pol = contract.sourcePolicy || {};
    var byDrive = {};
    accepted.forEach(function (a) { (byDrive[a.drive] = byDrive[a.drive] || []).push(a); });
    Object.keys(byDrive).forEach(function (d) {
      byDrive[d].sort(function (x, y) {
        return (y.gate.pref.total - x.gate.pref.total) || (y.gate.score - x.gate.score);
      });
    });

    var chain = [], chosen = null, action = ACTION.NONE, rapid = null, transferMode = null;
    var aliDropped = false, searchStopped = false, aliProbes = [], magnetProbes = [];
    var magnetStalled = false, relayHeld = false, heldReason = '';
    var stoppedAt = 0;   // 命中截止发生在第几步（>0 时后续步骤都不执行）
    function lbl(n) { return CN_STEP[n - 1] || ('(' + n + ')'); }
    function skip(n, drive, name, why) {
      chain.push({ step: lbl(n) + ' ' + name, order: n, drive: drive, ok: false,
        result: 'SKIP', note: why });
    }
    function held(n, drive, name, why) {
      chain.push({ step: lbl(n) + ' ' + name, order: n, drive: drive, ok: false,
        result: 'STOPPED', note: '第 ' + lbl(stoppedAt) + ' 步已命中，【搜索截止】：' + why });
    }

    /* 找与用分离的证据：3 类候选一次性就绪的快照（并发备料，不表示按序去找） */
    var concurrentReady = ['115', 'magnet', 'quark'].map(function (d) {
      return { drive: d, ready: (byDrive[d] || []).length };
    });

    // ① 115 直源：目标盘自身有合规资源 → 直接转存，零跨盘
    var local = byDrive[target] || [];
    if (local.length) {
      chain.push({ step: lbl(1) + ' 115 直源', order: 1, drive: target, ok: true,
        note: '命中 ' + local.length + ' 条合规 115 直源，无需跨盘；按偏好排序取最优' });
      chosen = local[0]; action = ACTION.DIRECT;
      searchStopped = true; stoppedAt = 1;   // 第 1 步就命中：后面 2 类源都不再试探
    } else {
      chain.push({ step: lbl(1) + ' 115 直源', order: 1, drive: target, ok: false, note: '115 无合规直源' });
    }

    // ② 磁力离线：115 几乎免存，但可能卡 99% → 停滞检测、不死等，继续降级
    var mag = byDrive['magnet'] || [];
    if (stoppedAt) {
      held(2, 'magnet', '磁力离线（115 免存）', '本步未执行');
    } else if (!mag.length) {
      skip(2, 'magnet', '磁力离线（115 免存）', '无磁力候选，跳过本步（3 类候选已并发备料）');
    } else {
      var usable = null;
      for (var mi = 0; mi < mag.length; mi++) {
        var mp = magnetProbe(mag[mi], pol.magnetStallPolicy);
        magnetProbes.push({ id: mag[mi].id, title: mag[mi].title, result: mp.result,
          progress: mp.progress, detail: mp.detail });
        if (mp.result === 'STALLED') { magnetStalled = true; continue; }
        usable = { cand: mag[mi], probe: mp }; break;
      }
      if (usable) {
        chain.push({ step: lbl(2) + ' 磁力离线（115 免存）', order: 2, drive: 'magnet', ok: true,
          result: 'OK', note: usable.probe.detail + '；已做 99% 停滞检测，卡住则降级', probes: magnetProbes });
        chosen = usable.cand; action = ACTION.MAGNET; transferMode = 'offline-115';
        searchStopped = true; stoppedAt = 2;   // 磁力可用即胜出，夸克不再试探
      } else {
        chain.push({ step: lbl(2) + ' 磁力离线（115 免存）', order: 2, drive: 'magnet', ok: false,
          result: 'STALLED', note: '磁力离线卡在 99% 停滞、超过阈值 → 按用户契约不死等，继续降级到夸克兜底',
          probes: magnetProbes });
      }
    }


    // ③ 夸克兜底：仅当 115 直源与磁力都没胜出才轮到，受内容类型门控（四步链里的阿里一步已撤除）
    var gate = relayGate(contract);
    var qu = byDrive['quark'] || [];
    if (stoppedAt) {
      held(4, 'quark', '夸克 download→upload 兜底', '本步未执行（夸克资源保持备料、不动）');
    } else if (!qu.length) {
      chain.push({ step: lbl(3) + ' 夸克 download→upload 兜底', order: 3, drive: 'quark', ok: false,
        note: '夸克盘无合规资源' });
    } else if (!gate.allowed) {
      relayHeld = true; heldReason = gate.reason;
      chain.push({ step: lbl(3) + ' 夸克 download→upload 兜底', order: 3, drive: 'quark', ok: false,
        result: 'HELD', note: '内容类型门控：' + gate.reason, gate: gate });
    } else {
      chain.push({ step: lbl(3) + ' 夸克 download→upload 兜底', order: 3, drive: 'quark', ok: true,
        note: '固定走 download→upload：夸克资源先下载再上传到 ' + target
          + '；不做哈希秒传投机，由 OpenList 的 /api/fs/copy 执行'
          + (gate.gated ? '［' + gate.reason + '］' : ''), gate: gate });
      chosen = qu[0]; action = ACTION.RELAY; transferMode = 'download-upload';
    }

    return {
      action: action, candidate: chosen, chain: chain, rapid: rapid,
      transferMode: transferMode, aliDropped: aliDropped,
      byDrive: byDrive, target: target,
      /* v0.10 四步链诊断字段 */
      concurrentReady: concurrentReady,
      aliProbes: aliProbes, searchStopped: searchStopped,
      magnetProbes: magnetProbes, magnetStalled: magnetStalled,
      relayHeld: relayHeld, heldReason: heldReason,
      contentType: relayGate(contract).contentType,
      gate: relayGate(contract)
    };
  }

  /* ------------------- 9. 落盘执行 + Force-reread 回读验证 */

  function executeTransfer(route, contract, dest, ctx) {
    var cand = route.candidate;
    if (!cand) return null;
    var attempt = {
      id: 'ta-' + nowSeq(), action: route.action,
      candidateId: cand.id, from: cand.drive, to: dest.drive,
      path: dest.fullPath,
      // v0.10：磁力离线由 115 直接拉取，与哈希秒传一样是用户零上传
      bytesUploaded: (route.action === ACTION.RAPID || route.action === ACTION.MAGNET)
        ? 0 : Math.round((cand.raw.sizeBytes || 0)),
      durationSec: route.action === ACTION.DIRECT ? 2 : route.action === ACTION.RAPID ? 1
        : route.action === ACTION.MAGNET ? 3 : 900,
      receipt: 'ok'   // 接口回执——巡影强调：这个不算数
    };
    // 模拟写入网盘真实文件树（真实部署由 StorageExecutor 完成）
    if (ctx._landed) {
      (ctx._landed[dest.drive] = ctx._landed[dest.drive] || []).push({
        path: dest.fullPath, sha1: cand.raw.sha1 || null, sizeBytes: cand.raw.sizeBytes || 0
      });
    }
    return attempt;
  }

  // 不信任转存回执：重新列目录，以网盘真实状态为准
  function verifyLanding(attempt, dest, ctx) {
    var list = (ctx._landed && ctx._landed[dest.drive]) || [];
    var hit = list.filter(function (f) { return f.path === dest.fullPath; });
    return {
      landed: hit.length > 0,
      method: 'listTree(target) 回读',
      evidence: hit.length ? { path: hit[0].path, sha1: hit[0].sha1, sizeBytes: hit[0].sizeBytes } : null,
      note: hit.length ? '文件真实存在于目标目录，标记 OBTAINED' : '回执为 ok 但目录里没有文件 → 不标记成功，交重试'
    };
  }

  /* ---------------------------------------------- 10. 编排（履约主流程） */

  /**
   * 纯函数：给定契约 + 上下文快照，产出完整结构化结果。
   * 同一 input packet 应产出同样输出 —— 可测试、可审计、可恢复（巡影 #5）。
   */
  function runTask(contract, ctx) {
    ctx = ctx || {};
    ctx._landed = ctx._landed || {};
    var c = clone(contract);
    var timeline = [], audit = [];
    function step(stage, label, status, detail, extra) {
      var e = { seq: timeline.length + 1, stage: stage, label: label, status: status, detail: detail };
      if (extra) Object.keys(extra).forEach(function (k) { e[k] = extra[k]; });
      timeline.push(e); audit.push('[' + stage + '] ' + label + ' · ' + detail);
      return e;
    }
    function log(msg) { audit.push('[audit] ' + msg); }

    // ── ① 签约
    var v = validateContract(c);
    step('CONTRACTED', '签订获取契约', v.ok ? 'ok' : 'fail',
      v.ok ? ('格式=' + summarizeFormat(c.format) + '；目标=' + c.destination.drive + ':' + c.destination.pathTemplate + '；模式=' + c.mode)
           : ('契约无效：' + v.errors.join('；')),
      { errors: v.errors, warnings: v.warnings });
    v.warnings.forEach(function (w) { log('契约警告：' + w); });
    if (!v.ok) return finish(STATES.DRAFT);

    // ── ② 召回（搜索词治理：去季号 + 画质词剥离 + 关键词禁忌）
    var bare = stripSeasonSuffix(c.title);
    var kw = stripQualitySubtitleTokens(bare);
    // v0.6 作品笔记：若该词被历史记为「健康源下零召回」，改用别名换词（零境外依赖的本地别名表）
    var noteSwap = null;
    if (ctx.notes && ctx.notes.negativeKeywords && ctx.notes.negativeKeywords.length &&
        ctx.notes.negativeKeywords.indexOf(normalizeKeyword(kw)) >= 0) {
      var alts = ctx.notes.keywordAlternatives || [];
      for (var ai = 0; ai < alts.length; ai++) {
        var alt = stripQualitySubtitleTokens(alts[ai]);
        if (alt && ctx.notes.negativeKeywords.indexOf(normalizeKeyword(alt)) < 0) {
          noteSwap = { from: kw, to: alt }; kw = alt; break;
        }
      }
    }
    var warnings = searchTabooWarnings(bare);
    var health = assessHealth(ctx.drives);
    var rawList = (ctx.results && ctx.results[normalizeKeyword(kw)]) || ctx.resultsDefault || [];
    step('SEARCHING', '资源召回', health.overall === HEALTH.HEALTHY ? 'ok' : 'warn',
      '搜索词「' + kw + '」（裸标题，未附加画质/字幕词）；召回 ' + rawList.length + ' 条；源健康态 ' + health.overall,
      { keyword: kw, health: health, warnings: warnings, rawCount: rawList.length });
    warnings.forEach(function (w) { log('搜索禁忌（仅 WARN 不阻断）：' + w); });
    if (health.overall !== HEALTH.HEALTHY) log('证据闸预警：存在不健康源，最终结论不得判「没有资源」');

    /* ── ②″ 规则版候选身份预筛（v0.7 可选步骤）
     * 过滤已在召回层由调用方完成（ctx.results / resultsDefault 已是被筛后的列表），
     * 引擎只消费报告并留痕：不传报告时时间线与 v0.6.0 逐条一致。 */
    if (ctx.prefilterReport && ctx.prefilterReport.enabled) {
      var pf = ctx.prefilterReport;
      step('PREFILTER', '候选身份预筛', pf.dropped.length ? 'warn' : 'ok',
        '召回 ' + pf.scanned + ' 条 → 保留 ' + pf.kept + ' 条，剔除 ' + pf.dropped.length +
        ' 条「不是这部片」的噪声（纯规则 / 零境外依赖 / 宁可放过不可误杀）',
        { prefilter: pf });
      pf.dropped.forEach(function (d) { log('[prefilter] 剔除 ' + d.title + '：' + d.reason); });
    }

    // ── ②′ 作品笔记（v0.6 可选步骤；无笔记时不插入，时间线与 v0.5.0 完全一致）
    if (ctx.notes) {
      var ap = ctx.notes.applied || {};
      var noteBits = [];
      if (noteSwap) noteBits.push('低召回词「' + noteSwap.from + '」→ 改用别名「' + noteSwap.to + '」');
      if (ap.denied) noteBits.push('假资源 denylist 命中 ' + ap.denied + ' 条，进注册表前直接标 rejected');
      if (ap.preferredGroups) noteBits.push('好字幕组 ' + ap.preferredGroups + ' 个参与偏好加权（只排序不淘汰）');
      if (ap.negativeKeywords) noteBits.push('历史低召回词 ' + ap.negativeKeywords + ' 个');
      step('NOTES', '读取作品笔记', 'ok',
        noteBits.length ? noteBits.join('；') : '本作品暂无历史经验，笔记为空',
        { noteKey: ap.key, applied: ap, keywordSwap: noteSwap });
      log('[notes] 读笔记 ' + (ap.key || '') + '：' + (noteBits.join('；') || '空'));
    }

    // ── ③ 候选注册表（降维 + 直链旁路）
    var reg = registerCandidates(rawList);
    log('候选注册表写入 ' + reg.view.length + ' 条；决策层仅可见 {id,title,drive,size}，直链/哈希旁路隔离');

    // ── ④ 格式门禁（改善点 #1）+ 可选「达不到清晰度就选次一档」
    var gd = gateWithStepdown(reg.view, reg.registry, c, reg.view.length > 0, ctx.notes);
    var accepted = gd.gate.accepted, rejected = gd.gate.rejected;
    var downgrade = gd.downgrade;
    gd.gate.skipped.forEach(function (id) { log('候选 ' + id + ' 命中用户拒绝名单，跳过'); });
    step('GATED', '格式契约门禁', accepted.length ? 'ok' : 'warn',
      accepted.length + ' 条合规入册，' + rejected.length + ' 条被拒（仅硬门禁维度淘汰；动态范围/字幕只排序不淘汰）',
      { accepted: accepted.map(function (a) { return { id: a.id, title: a.title, drive: a.drive, score: a.gate.score, pref: a.gate.pref.total }; }), rejected: rejected });
    rejected.forEach(function (r) { log('门禁拒绝 ' + r.id + '：' + r.reasons.join('；')); });

    // 偏好排序单独留痕：说明「为什么在多条合规候选里选了它」，且不淘汰任何候选
    if (accepted.length > 1) {
      var rank = accepted.slice().sort(function (x, y) {
        return (y.gate.pref.total - x.gate.pref.total) || (y.gate.score - x.gate.score);
      });
      var f0 = c.format;
      step('GATED', '偏好排序（软约束）', 'ok',
        (HDR_PREFERENCE[f0.hdrPreference] || HDR_PREFERENCE['prefer-dv']).label + ' / ' +
        (SUBTITLE_PREFERENCE[f0.subtitlePreference] || SUBTITLE_PREFERENCE['bilingual-first']).label +
        ' → 最优候选 ' + rank[0].id + '（' + rank[0].gate.pref.total + ' 分）；没字幕 / SDR 只降权、不拒绝',
        { ranking: rank.map(function (a) {
            return { id: a.id, drive: a.drive, pref: a.gate.pref.total, hdr: a.gate.pref.hdr, subtitle: a.gate.pref.subtitle, labels: a.gate.pref.labels };
          }) });
      log('[preference] ' + JSON.stringify(rank.map(function (a) { return a.id + ':' + a.gate.pref.total; })));
    }

    // 降档是契约里显式授权的动作：单独一条时间线 + 审计留痕，绝不静默放宽
    if (downgrade) {
      var dgDetail;
      if (downgrade.applied) {
        dgDetail = '原要求 ' + downgrade.from + ' 无合规资源 → 逐级试探 ' +
          downgrade.levels.map(function (l) { return l.level + '（' + l.accepted + ' 条合规）'; }).join(' → ') +
          ' → 采纳次一档 ' + downgrade.to + '；仅放宽清晰度，' +
          downgrade.keptHard.map(function (d) { return DIM_LABEL[d]; }).join(' / ') + ' 仍为硬约束';
      } else {
        var reasonLabel = {
          ZERO_RECALL: '零召回，交证据闸处理，不降档',
          NO_LOWER_LEVEL: '清晰度已是最低档或为「不限」，无档可降',
          STEPDOWN_NO_HIT: '逐级降到底仍无合规资源（其余维度始终未放宽）'
        };
        dgDetail = '降档未生效：' + (reasonLabel[downgrade.reason] || downgrade.reason);
      }
      step('GATED', '清晰度次档策略（可选项）', downgrade.applied ? 'ok' : 'warn', dgDetail, { downgrade: downgrade });
      log('[downgrade] ' + JSON.stringify(downgrade));
    }

    // ── ⑤ 无合规资源分支：区分「有资源但格式不符」与「压根没搜到」
    if (!accepted.length) {
      var hasAny = reg.view.length > 0;
      var eg = evidenceGate(!hasAny, health);   // 只有「零召回」才需要动用证据闸
      if (hasAny) {
        var missNote = downgrade && downgrade.enabled
          ? '网盘里有资源，但即使按授权逐级降清晰度、其余维度仍全不满足 → 不添加、不越权放宽其它条件'
          : '网盘里有资源，但没有任何一条满足格式契约 → 按契约不添加，不自动放宽（可在契约里开启「达不到就选次一档」）';
        step('GATED', '无合规资源', 'fail', missNote, { rejected: rejected });
        log('结论：NO_CONFORMING_RESOURCE（改善点 #1 生效）');
        return finish(STATES.NO_CONFORMING_RESOURCE);
      }
      if (!eg.allowed) {
        step('GATED', '证据闸拦截', 'warn', eg.reason, { health: health });
        log('结论：DEGRADED_PENDING（禁止把「没搜到」说成「没有」）');
        return finish(STATES.DEGRADED_PENDING);
      }
      step('GATED', '确认无资源', 'fail', eg.reason);
      return finish(STATES.NO_COVERAGE);
    }

    // ── ⑥ 逐任务目标地址（改善点 #3）
    var dest = renderDestination(c, accepted[0].raw, { parsed: accepted[0].gate.parsed });
    step('ROUTING', '解析目标地址', 'ok',
      c.destination.drive + ':' + dest.fullPath + '（本任务独立指定，非全局路径）',
      { destination: dest });

    // ── ⑦ 多盘路由（改善点 #2 + #4；v0.10 四步取源链）
    var route = decideRoute(accepted, c, ctx);
    step('ROUTING', '多盘优先级决策', route.action !== ACTION.NONE ? 'ok' : 'fail',
      route.action !== ACTION.NONE
        ? ('选中 ' + route.candidate.id + ' @ ' + route.candidate.drive + ' → 动作 ' + route.action.toUpperCase() +
           (route.transferMode ? '（' + route.transferMode + '）' : '') + ' → 落 ' + dest.drive)
        : '全部源均无可用合规资源',
      { chain: route.chain, action: route.action, transferMode: route.transferMode,
        aliDropped: route.aliDropped, candidateId: route.candidate && route.candidate.id });
    route.chain.forEach(function (n) { log(n.step + ' [' + (n.ok ? '命中' : '未命中') + '] ' + n.note); });
    if (route.transferMode === 'download-upload') log('[policy] 夸克固定 download→upload，由 OpenList /api/fs/copy 执行');

    /* v0.10 条件式时间线：仅当本轮真的出现「四步链新特征」才插入，
     * S1–S7 老场景这些条件全为假 → 时间线与审计逐条不变（零回归）。 */
    if (route.magnetProbes && route.magnetProbes.length) {
      step('ROUTING', '② 磁力离线停滞检测', route.magnetStalled ? 'warn' : 'ok',
        route.magnetStalled
          ? '磁力离线卡在 99% 停滞、超过阈值 → 不死等，按用户契约继续降级到夸克兜底'
          : '115 离线磁力可用（几乎免存、零上传）→ 命中即胜出，夸克不再试探',
        { magnetProbes: route.magnetProbes, magnetStalled: route.magnetStalled });
      route.magnetProbes.forEach(function (p) { log('[magnet] ' + p.result + ' @ ' + p.progress + '%：' + p.detail); });
    }
    if (route.relayHeld) {
      step('ROUTING', '③ 内容类型门控', 'warn', route.heldReason,
        { relayHeld: true, contentType: route.contentType, heldReason: route.heldReason });
      log('[gate] 影片默认不走夸克 download→upload：' + route.heldReason);
    }

    // 影片类型门控：夸克兜底被主动 hold（不是「没有资源」，是「按契约不走这条路」）
    if (route.relayHeld) {
      log('结论：RELAY_HELD（影片默认不走夸克兜底；可改用 115 直源/磁力，或 forceRelay 强制）');
      return finish(STATES.RELAY_HELD);
    }

    // 路由全失败时也走证据闸，不裸报「没有」
    if (route.action === ACTION.NONE) {
      var eg2 = evidenceGate(true, health);
      if (!eg2.allowed) {
        step('ROUTING', '证据闸拦截', 'warn', eg2.reason);
        return finish(STATES.DEGRADED_PENDING);
      }
      return finish(STATES.NO_COVERAGE);
    }

    // ── ⑧ 落盘执行
    var attempt = executeTransfer(route, c, dest, ctx);
    step('TRANSFERRING', '执行落盘', 'ok',
      ACTION_LABEL[route.action] + '；' + attempt.from + ' → ' + attempt.to +
      '；上传字节 ' + attempt.bytesUploaded + '；耗时约 ' + attempt.durationSec + 's（回执 ok 不作为成功依据）',
      { attempt: attempt, rapid: route.rapid });
    log('transfer_attempts 写入：' + JSON.stringify(attempt));

    // ── ⑨ Force-reread 回读验证
    var vr = verifyLanding(attempt, dest, ctx);
    step('VERIFYING', '回读真实文件树', vr.landed ? 'ok' : 'fail', vr.note, { verification: vr });
    if (!vr.landed) { log('回读失败：不标记 OBTAINED，转入重试队列'); return finish(STATES.DEGRADED_PENDING); }

    log('结论：OBTAINED；暂存区清理、持久化、通知（由代码确定性收尾，模型不写结果 JSON）');
    return finish(STATES.OBTAINED);

    function finish(state) {
      var out = {
        taskId: 'task-' + nowSeq(),
        title: c.title, year: c.year,
        state: state, stateLabel: STATE_LABEL[state],
        contract: c,
        search: {
          keyword: (timeline[1] && timeline[1].keyword) || bare,
          health: (typeof health !== 'undefined' ? health : { overall: HEALTH.HEALTHY, detail: {} }),
          warnings: warnings || [],
          rawCount: rawList ? rawList.length : 0,
          // v0.6 作品笔记：无笔记时为 null，不改变历史结果结构
          keywordSwap: typeof noteSwap !== 'undefined' ? noteSwap : null,
          notesApplied: ctx.notes ? (ctx.notes.applied || null) : null
        },
        registryView: (typeof reg !== 'undefined' ? reg.view : []),
        gate: { accepted: typeof accepted !== 'undefined' ? accepted.length : 0, rejected: typeof rejected !== 'undefined' ? rejected : [] },
        downgrade: typeof downgrade !== 'undefined' ? downgrade : null,
        destination: typeof dest !== 'undefined' ? dest : null,
        route: typeof route !== 'undefined' ? {
          action: route.action, chain: route.chain, rapid: route.rapid,
          transferMode: route.transferMode, aliDropped: route.aliDropped,
          candidateId: route.candidate && route.candidate.id
        } : null,
        attempt: typeof attempt !== 'undefined' ? attempt : null,
        verification: typeof vr !== 'undefined' ? vr : null,
        timeline: timeline,
        audit: audit
      };
      /* v0.7：条件式带出预筛报告。不传报告时结果与 v0.6.0 逐字段一致（69 项历史回归不变）。 */
      if (ctx.prefilterReport && ctx.prefilterReport.enabled) out.prefilter = ctx.prefilterReport;
      /* v0.10 四步链诊断字段：契约显式启用 type-gated 时完整带出（供 UI 展示 4 步、
       * 逐个试探、搜索截止、磁力停滞、类型门控），S1–S7 老契约结果对象与 v0.9 逐字段一致
       * （零回归）。老契约即使偶然走过新分支，也不会多出这些字段。 */
      if (out.route && c.sourcePolicy && c.sourcePolicy.relayPolicy === 'type-gated') {
        out.route.concurrentReady = route.concurrentReady;
        out.route.aliProbes = route.aliProbes;
        out.route.searchStopped = route.searchStopped;
        out.route.magnetProbes = route.magnetProbes;
        out.route.magnetStalled = route.magnetStalled;
        out.route.relayHeld = route.relayHeld;
        out.route.heldReason = route.heldReason;
        out.route.contentType = route.contentType;
        out.route.gate = route.gate;
      }
      if (c.sourcePolicy && c.sourcePolicy.relayPolicy === 'type-gated') {
        out.acquisition = {
          chain: ['115', 'magnet', 'aliyun', 'quark'],
          concurrentSourcing: true,
          stepReached: typeof route !== 'undefined' && route.candidate
            ? (route.chain.filter(function (n) { return n.ok; }).slice(-1)[0] || {}).order || null
            : null,
          contentType: typeof route !== 'undefined' ? route.contentType : (c.type || 'movie'),
          searchStopped: typeof route !== 'undefined' ? route.searchStopped : false,
          relayHeld: typeof route !== 'undefined' ? route.relayHeld : false,
          forceRelay: c.sourcePolicy.forceRelay === true
        };
      }
      return out;
    }
  }

  var ACTION_LABEL = {
    direct: 'DIRECT 115 直源（最优，不跨盘、零上传）',
    magnet: 'MAGNET 115 离线磁力（几乎免存、零上传；卡 99% 则停滞降级）',
    rapid: 'RAPID 哈希秒传到 115（阿里源已撤除，当前没有可用秒传源）',
    relay: 'RELAY 夸克跨盘转运（download→upload，真实传输；按内容类型门控）'
  };

  function summarizeFormat(f) {
    var parts = [];
    if (f.resolution && f.resolution !== 'any') parts.push(f.resolution);
    if (f.source && f.source.length) parts.push(f.source.join('/'));
    if (f.container && f.container.length) parts.push(f.container.join('/'));
    if (f.sizeGB && (f.sizeGB.min || f.sizeGB.max)) parts.push(f.sizeGB.min + '-' + f.sizeGB.max + 'GB');
    var hp = HDR_PREFERENCE[f.hdrPreference];
    if (hp) parts.push(hp.label);
    var sp = SUBTITLE_PREFERENCE[f.subtitlePreference];
    if (sp && sp.ladder.length) parts.push(sp.label);
    /* v0.27.16：降档策略已废弃，报告不再声称可降档 */
    return parts.length ? parts.join(' · ') : '不限格式';
  }

  /* ------------------------------------------------------------------ 导出 */
  return {
    STATES: STATES, HEALTH: HEALTH, ACTION: ACTION, DRIVE_LABEL: DRIVE_LABEL,
    STATE_LABEL: STATE_LABEL, DIM_LABEL: DIM_LABEL, FORMAT_DIMENSIONS: FORMAT_DIMENSIONS,
    HARD_DIMENSIONS: HARD_DIMENSIONS, PARSE_DIMENSIONS: PARSE_DIMENSIONS,
    HDR_PREFERENCE: HDR_PREFERENCE, SUBTITLE_PREFERENCE: SUBTITLE_PREFERENCE,
    GROUP_BONUS: GROUP_BONUS,
    RESOLUTION_LADDER: RESOLUTION_LADDER, ON_RESOLUTION_MISS: ON_RESOLUTION_MISS,
    preferenceScore: preferenceScore, subtitleTier: subtitleTier,
    resolutionStepdown: resolutionStepdown, gateAll: gateAll, gateWithStepdown: gateWithStepdown,
    stripSeasonSuffix: stripSeasonSuffix,
    stripQualitySubtitleTokens: stripQualitySubtitleTokens,
    normalizeKeyword: normalizeKeyword,
    searchTabooWarnings: searchTabooWarnings,
    parseFormatFromTitle: parseFormatFromTitle,
    defaultContract: defaultContract,
    validateContract: validateContract,
    gateCandidate: gateCandidate,
    renderDestination: renderDestination,
    safeJoin: safeJoin,
    classifyLink: classifyLink,
    registerCandidates: registerCandidates,
    assessHealth: assessHealth,
    evidenceGate: evidenceGate,
    rapidTransferProbe: rapidTransferProbe,
    magnetProbe: magnetProbe, relayGate: relayGate,
    decideRoute: decideRoute,
    executeTransfer: executeTransfer,
    verifyLanding: verifyLanding,
    summarizeFormat: summarizeFormat,
    runTask: runTask
  };
});
