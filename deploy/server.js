#!/usr/bin/env node
'use strict';
/* ============================================================================
 * 影契 CineContract · 服务端  (零依赖 / Node >= 18)   v0.10.0
 * ----------------------------------------------------------------------------
 *   GET  /                    静态托管单文件 Web 应用（浏览器内跑引擎）
 *   GET  /console             服务端控制台
 *   GET  /api/health          健康检查
 *   GET  /api/state           全量状态（配置已脱敏）
 *   GET  /api/adapters        OpenList 执行层配置与最近一次真实探测
 *   GET  /api/openlist/matrix OpenList 跨盘方式说明（谁判定秒传）
 *   POST /api/openlist/test   真实连接 OpenList：探活 + 列三个盘（不伪造）
 *   GET  /api/openlist/storages  OpenList 实际挂载的存储（管理 API，只读名称）
 *   GET  /api/audit           审计日志尾部
 *   POST /api/tasks           新建任务
 *   POST /api/tasks/:id/run   执行该任务
 *   DELETE /api/tasks/:id     删除任务
 *   POST /api/run             试跑一份契约（不入库）
 *   GET|POST /api/config      OpenList 服务配置（键名白名单；GET 脱敏）
 *   GET  /api/mounts          容器内可见路径（仅诊断，已不再依赖）
 *   GET|POST|DELETE /api/notes   作品笔记（读 / 人工编辑 / 删除）
 *   GET|POST /api/patrol     巡检配置（读 / 写，GET 脱敏）
 *   POST /api/patrol/run     立即试跑一次巡检
 *   GET  /api/patrol/runs    最近巡检记录
 *   GET  /api/channels       通知渠道清单 + 注册指引 + 额度
 *   GET  /api/prefilter      规则版候选身份预筛：规则清单 + 当前开关（只读）
 *   POST /api/notify/test    发一条测试消息（不落库、不写审计正文）
 *
 * 执行层选型（v0.4.0 用户建议，v0.5.0 收紧策略，经官方文档核实）：
 *   跨盘移动统一交给 **OpenList** —— 它自己判定哈希秒传还是下载→上传。
 *   v0.5.0：阿里无会员，只用于哈希匹配，MISS 即弃用该源（应用层拦截，
 *   不让 OpenList 自动降级成上传）；夸克为唯一兜底，固定 download→upload。
 *   应用只做决策/编排，不接管 LitePan、不接管 CloudDrive2、
 *   不把网盘映射成本地文件夹、不持有网盘账号凭据。
 *
 * v0.6.0 新增（用户「你建议做，我相信你，做」）：
 *   · 作品笔记：每次试跑前读笔记注入 ctx、跑完确定性写回 state.notes
 *   · 巡检调度：每日最多 6 个时间点、并发控制、claim 去重、补跑
 *   · 微信通知：PushPlus 主推（无企业微信也可），渠道可插拔
 *   · 凭据脱敏：/api/config、/api/state、/api/patrol 的 GET 一律不回显密钥
 *
 * v0.8.0 · L3 真实执行（用户「开始做L3吧」）：
 *   · 管理口令：首次启动自动生成随机口令并持久化；所有写接口强制鉴权
 *   · L3 总开关默认关闭，POST /api/l3 开启后 /api/execute 才允许真实下发
 *   · 执行器 executor.js：源存在性 → /api/fs/copy → /api/fs/get 回读轮询（证据闸）
 *
 * v0.9.0 · L3 两段式兜底（用户 2026-11-15 纠正「一定要阿里先去对哈希」）：
 *   · 改回最初优先级链：115 直存 → 阿里先对哈希 → MISS 立刻夸克 download→upload 兜底
 *   · 移除 v0.8「阿里源一律禁真实下发」的过度收紧（那是偷换概念、丢了效率优化）
 *   · 阿里主源必带 fallback(夸克) 源；先发阿里 /api/fs/copy，秒传观察窗判 HIT/MISS：
 *       HIT=秒级落盘→verified、夸克不动；MISS=立即夸克兜底、阿里那条不中断(primaryLinger)
 *   · HIT/MISS 是基于「可观测落盘时间」的行为推断，不冒充读到了 reuse 标志
 *   · 单源请求（夸克→115 等）走原单源链，向前兼容 v0.8
 *
 * v0.10.0 · 四步取源链（用户 2026-11-15「按顺序依次执行」）：
 *   · L2 decideRoute 四步：① 115 直源 ② 磁力离线（卡 99% 停滞检测、不死等）
 *     → ③ 阿里【多个合规候选】逐个哈希试探、首个命中即【搜索截止】
 *     → ④ 全 MISS 才夸克 download→upload
 *   · 「找」与「用」分离：4 类候选并发备料一次性给全，取源判定严格按 1→2→3→4
 *   · 夸克兜底按内容类型门控：剧集/动漫自动（无需确认）；影片默认 hold（RELAY_HELD），
 *     forceRelay（用户「强烈要求」）才放行；type 复用契约已有 movie/tv，显式不猜
 *   · L3 executor 新增 aliCandidates[] 四步链分支：候选队列逐个 copy+观察窗、命中即停、
 *     类型门控、①② 真实层如实标注未接线（115 离线磁力 add_offline_download 未接）
 *     v0.27.16 校正：这句只对 L3 执行器成立（它只走 OpenList 的 /api/fs/copy，不碰离线下发）。
 *     生产落盘链路走的是 save/pan115.js 的 115 web 签名离线通道（?ct=offline&ac=space → add_task），
 *     磁力/ed2k 在生产链路里能正常落盘，别被这句老注释误导。
 *   · 老契约（无 relayPolicy）/ 老请求（无 aliCandidates）逐字段零回归
 *
 * 诚实边界（沿用巡影「证据闸」）：
 *   simulation（/api/run、巡检重跑）仍只生成指令、绝不执行、不伪造落盘。
 *   real（/api/execute）才真实调用 OpenList /api/fs/copy；且只有回读到目标
 *   文件才标 verified，否则 pending_verify 挂起，绝不宣称成功。
 *   真实召回（盘搜/海搜/TMDB）仍未接入：真实文件名由调用方从 OpenList 浏览选择。
 *
 * 认证：CINE_TOKEN 环境变量优先；否则用 state.config.CINE_ADMIN_TOKEN
 *   （首次启动自动生成）。写接口一律校验；静态页与只读 GET 放行。
 * ==========================================================================*/
var http = require('http');
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

var ROOT = __dirname;
var PORT = Number(process.env.CINE_PORT || 8008);
var HOST = process.env.CINE_HOST || '0.0.0.0';
var DATA_DIR = process.env.CINE_DATA_DIR || path.join(ROOT, 'data');
var TOKEN = process.env.CINE_TOKEN || '';
var VERSION = require('./version.json').product; /* v0.23.9：站点预算改「订阅预留底+整轮随订阅数放大」——修帧影/SeedHub 被前面订阅吃光预算导致的 1000ms 超时；v0.23.6：盘上对账加「他剧标题排他」——共享落盘目录下不再把别的剧文件算进本订阅的实收（仙逆/一念永恒被光阴之外E40串账）；v0.23.5：帧影 ed2k 丢弃留审计 ED2K_DROP（WorkBuddy 裁决补充项），过滤仍只在帧影；v0.23.4：WorkBuddy复审P1-P3——长预算无条件绕站点缓存(防部分站点超时污染)、ended终态非手动不陪跑、recall API透传siteBudgetMs；v0.23.3：有效集硬校验+零缺口完成态+standing+分级预算退避 */
var STARTED = Date.now();

/* v0.22.11 海报代理缓存与取图（经本地代理，手机端不用自己翻墙） */
var IMG_CACHE = new Map();
/* v0.31.42：海报代理地址不能默认 127.0.0.1——容器里那是影契自己，
   mihomo 在宿主机上。未配置时按 NapCat WebUI 同宿主推导 7890。 */
function imgProxy() {
  var v = '';
  try { v = str(cfgGet('CINE_IMG_PROXY', '')).trim(); } catch (e) {}
  if (v) return v.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  try {
    var w = new URL(napcatWebuiBase());
    return w.hostname + ':7890';
  } catch (e2) { return '127.0.0.1:7890'; }
}
function proxyImage(imgUrl, res) {
  var hit = IMG_CACHE.get(imgUrl);
  if (hit) {
    res.writeHead(200, {
      'Content-Type': hit.type || 'image/jpeg',
      'Content-Length': hit.body.length,
      'Cache-Control': 'public, max-age=604800'
    });
    return res.end(hit.body);
  }
  var hp = String(imgProxy()).split(':');
  var hostP = hp[0], portP = Number(hp[1]) || 7890;
  try {
    var uu = new URL(imgUrl);
    var rq = http.request({
      host: hostP, port: portP, path: imgUrl, method: 'GET',
      timeout: 20000, headers: { Host: uu.hostname }
    }, function (ir) {
      if (ir.statusCode !== 200) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        ir.resume();
        return res.end('图源返回 ' + ir.statusCode);
      }
      var chunks = [];
      ir.on('data', function (c) { chunks.push(c); });
      ir.on('end', function () {
        var body = Buffer.concat(chunks);
        IMG_CACHE.set(imgUrl, { body: body, type: ir.headers['content-type'] || 'image/jpeg' });
        res.writeHead(200, {
          'Content-Type': ir.headers['content-type'] || 'image/jpeg',
          'Content-Length': body.length,
          'Cache-Control': 'public, max-age=604800'
        });
        res.end(body);
      });
    });
    rq.on('error', function (e) {
      /* 代理不通时直连兜底一次，避免海报整片空白 */
      try {
        var dq = require('https').get(imgUrl, { timeout: 15000 }, function (dr) {
          if (dr.statusCode !== 200) {
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
            dr.resume();
            return res.end('取图失败：' + String((e && e.code) || e));
          }
          var chunks2 = [];
          dr.on('data', function (c) { chunks2.push(c); });
          dr.on('end', function () {
            var body2 = Buffer.concat(chunks2);
            IMG_CACHE.set(imgUrl, { body: body2, type: dr.headers['content-type'] || 'image/jpeg' });
            res.writeHead(200, {
              'Content-Type': dr.headers['content-type'] || 'image/jpeg',
              'Content-Length': body2.length,
              'Cache-Control': 'public, max-age=604800'
            });
            res.end(body2);
          });
        });
        dq.on('error', function () {
          res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('取图失败：' + String((e && e.code) || e));
        });
        dq.on('timeout', function () { dq.destroy(); });
      } catch (e3) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('取图失败：' + String((e && e.code) || e));
      }
    });
    rq.on('timeout', function () { rq.destroy(); });
    rq.end();
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('代理异常：' + String(e && e.message || e));
  }
}

var Engine = require(path.join(ROOT, 'engine.js'));
var Demo = require(path.join(ROOT, 'demo-data.js'));
var OpenList = require(path.join(ROOT, 'openlist-adapter.js'));
var Notes = require(path.join(ROOT, 'notes.js'));
var Notify = require(path.join(ROOT, 'notify.js'));
/* v0.31.8：推送防刷屏闸（同一条事件冷却期内只推一次） */
var NotifyMemo = require(path.join(ROOT, 'notify-memo.js'));
/* v0.31.38：自动推送只保留落盘成功与需人工干预的异常，保护每天 5 条额度 */
var NotifyPolicy = require(path.join(ROOT, 'notify-policy.js'));
var Patrol = require(path.join(ROOT, 'patrol.js'));
/* v0.30.1：提交浏览页自动重建——钩子只导出数据+打标记，渲染在这里做（不依赖 python3） */
var GitView = require(path.join(ROOT, 'gitview.js'));
var Prefilter = require(path.join(ROOT, 'prefilter.js'));
var Executor = require(path.join(ROOT, 'executor.js'));
/* v0.11.0：真实召回（盘搜四源）+ 网盘扫码登录 */
var Pansou = require(path.join(ROOT, 'pansou.js'));
var CredStore = require(path.join(ROOT, 'credential-store.js'));
var NetdiskLogin = require(path.join(ROOT, 'netdisk-login.js'));
/* v0.31.14：三路落盘（115 直存 / 115 离线 / 夸克），阿里云盘已撤除 */
var Save = require(path.join(ROOT, 'save/index.js'));
/* v0.21.1：磁力离线任务列表直接用 pan115 客户端 */
var Pan115 = require(path.join(ROOT, 'save/pan115.js'));
/* v0.22.7 A 方案：真实清单核验需要直接创建各盘适配器探针 */
var QuarkAdapter = require(path.join(ROOT, 'save/quark.js'));
/* 夸克后台转存尚未完成时，持久化跨盘 relay 意图；任务完成后再放行 CD2→115。 */
var RelayPending = require(path.join(ROOT, 'relay-pending.js'));
/* v0.31.36：夸克搬运中 QQ 115 并行抢占（纯判定层，执行仍走现有 save/relay 链） */
var Qq115Preempt = require(path.join(ROOT, 'qq115-preempt.js'));

/* v0.31.4：夸克回收站清理（删除副本进回收站不释放空间，会把 6TB 撑满 → 32003） */
var QuarkRecycle = require(path.join(ROOT, 'quark-recycle.js'));
var PROBE_ADAPTERS = { '115': Pan115, quark: QuarkAdapter };
var Relay = require(path.join(ROOT, 'relay.js'));
/* v0.14.0：落盘前先验链接死活（115 分享取消 / 夸克删除） */
var LinkCheck = require(path.join(ROOT, 'linkcheck.js'));
/* v0.15 搜索逻辑：判电影/剧集 → 按「搬运成本」过滤排序 → 给出理由 */
var Logic = require(path.join(ROOT, 'searchlogic.js'));
var Probe = require(path.join(ROOT, 'probe.js'));
/* v0.27.72：清晰度实证层——同剧 4K 体积基线 + 远端 MP4/MKV 头读宽高。
 * 用户 Libin 的判法：先按同剧 4K 体积判断“很可能 4K”，先保存，再查真实属性；
 * 真实属性不是 4K 就不保留。 */
var Quality = require(path.join(ROOT, 'quality.js'));
/* v0.31.28：真实媒体证据驱动的低码率版本升级报告/安全替换与 P2 journal 恢复 */
var Upgrade = require(path.join(ROOT, 'upgrade.js'));
var HiresPending = require(path.join(ROOT, 'hires-pending.js'));
var QUALITY_UPGRADE_JOURNAL_FILE = path.join(DATA_DIR, 'quality-upgrade-journal.json');
function readQualityUpgradeJournal() {
  try {
    var j = JSON.parse(fs.readFileSync(QUALITY_UPGRADE_JOURNAL_FILE, 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch (e) { return null; }
}
function writeQualityUpgradeJournal(j) {
  ensureData();
  var tmp = QUALITY_UPGRADE_JOURNAL_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(j || {}, null, 2), 'utf8');
  fs.renameSync(tmp, QUALITY_UPGRADE_JOURNAL_FILE);
}
function clearQualityUpgradeJournal() {
  try { fs.unlinkSync(QUALITY_UPGRADE_JOURNAL_FILE); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
}
function qualityUpgradePathInside(root, p) {
  var rr = path.resolve(String(root || '')), pp = path.resolve(String(p || ''));
  return pp === rr || pp.indexOf(rr + path.sep) === 0;
}
/* Logic.parseEpisode 返回的是 {season,from,to,...} 对象，不是数字；老代码直接 Number() 得到 NaN，
 * 导致清晰度锚点的 ep 全是 0、锚点永远写不进订阅。统一从对象取 from。 */
function epOf(name) {
  var p = Logic.parseEpisode(String(name || ''));
  if (p && typeof p === 'object') return Number(p.from) || 0;
  return Number(p) || 0;
}
/* v0.27.36：磁力体积——infoHash → 公开 .torrent 镜像 → bencode 求 info.files 合计 */
var Magnet = require(path.join(ROOT, 'magnet.js'));
/* v0.27.38：网盘分享体积缓存（跨请求复用，成功 6h / 失败 10min）
 * v0.28.7 7C：封顶 500 条。旧版只增不减，一个进程跑一个月能堆到几万条
 * （每个搜索结果的 share 链接都进一条），内存一路涨。Map 按插入序，超出就从最老的开始淘汰。 */
var SHARE_SIZE_CACHE = new Map();
var SHARE_SIZE_CACHE_MAX = 500;
function shareSizeCacheSet(key, obj) {
  SHARE_SIZE_CACHE.set(key, obj);
  while (SHARE_SIZE_CACHE.size > SHARE_SIZE_CACHE_MAX) {
    var oldest = SHARE_SIZE_CACHE.keys().next();
    if (oldest.done) break;
    SHARE_SIZE_CACHE.delete(oldest.value);
  }
}
/* v0.27.2：巡检调度的「该不该现在跑」抽成纯函数，配套单测锁住补跑语义 */
var Schedule = require(path.join(ROOT, 'schedule.js'));
/* P1: durable per-subscription adaptive search/metadata scheduling. */
var Adaptive = require(path.join(ROOT, 'adaptive.js'));
var LibraryWatch = require(path.join(ROOT, 'library-watch.js'));
var LIBRARY_WATCH_STATUS = { lastAt: '', lastResult: null, lastError: '' };
var Sites = require(path.join(ROOT, 'sites.js'));

/* v0.17 追更订阅执行层：TMDB 完结识别 + 订阅巡检（借鉴 115-media-hub / 巡影） */
var Tmdb = require(path.join(ROOT, 'tmdb.js'));
var Subs = require(path.join(ROOT, 'subscriptions.js'));
/* v0.27.71：官方平台排档期（腾讯/优酷/B站）。只读官方页，失败不猜、不压终点。 */
var PlatformSchedule = require(path.join(ROOT, 'platform-schedule.js'));
/* v0.24.2（裁决10 下一步）：账本判定收敛成可单测的纯函数，
 * 让「目录不存在 → 判空账」这类口径有测试兜着，不再只活在记忆里。 */
var Ledger = require(path.join(ROOT, 'ledger.js'));
var Capacity = require(path.join(ROOT, 'capacity.js'));
var Haisou = require(path.join(ROOT, 'haisou.js'));
var Orchestrate = require(path.join(ROOT, 'orchestrate.js'));
var Auto = require(path.join(ROOT, 'auto.js'));
var Jobs = require(path.join(ROOT, 'jobs.js'));
var Resilience = require(path.join(ROOT, 'resilience.js')); /* Muse 2026-12-25 二期 */
var Wanted = require(path.join(ROOT, 'wanted.js'));
/* v0.25.0：整包拆集纯逻辑（规格 docs/14），执行在本文件走 /api/fs/move */
var Split = require(path.join(ROOT, 'split.js'));

/* ------------------------------------------------------------------ 工具 */
function now() { return new Date().toISOString(); }
function str(v) { return v == null ? '' : String(v); }
/* v0.20.1：年份接近才算同一部（差 ≤1），防止同名老剧误绑误停追 */
function yearClose(tmdbYear, subYear) {
  var a = Number(str(tmdbYear).slice(0, 4));
  var b = Number(str(subYear).slice(0, 4));
  if (!a || !b) return true; /* 任一边没年份就不拦，退回人工确认 */
  return Math.abs(a - b) <= 1;
}
function num(v) { var n = Number(v); return isFinite(n) && n > 0 ? n : 0; }
function ensureData() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {} }
function statePath() { return path.join(DATA_DIR, 'state.json'); }
function auditPath() { return path.join(DATA_DIR, 'audit.log'); }

var STATE_SEEN_VALID = false;
function loadState() {
  var s;
  var stateMissing = false;
  try {
    s = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
  } catch (e) {
    if (!e || e.code !== 'ENOENT' || STATE_SEEN_VALID) {
      var readErr = new Error('state.json 读取或解析失败；为保护原账本，已停止使用空状态覆盖：' + String(e && e.message || e));
      readErr.code = 'STATE_READ_FAILED';
      throw readErr;
    }
    s = null;
    stateMissing = true;
  }
  if (s && Array.isArray(s.tasks)) {
    STATE_SEEN_VALID = true;
    // v0.6 状态结构平滑升级：老 state.json 缺字段时补齐，绝不丢已有任务/配置
    if (!s.notes || typeof s.notes !== 'object') s.notes = {};
    if (!s.patrol) s.patrol = Patrol.defaultPatrol();
    if (!s.sweepClaims || typeof s.sweepClaims !== 'object') s.sweepClaims = {};
    if (!s.notifySent || typeof s.notifySent !== 'object') s.notifySent = {};
    if (!Array.isArray(s.patrolRuns)) s.patrolRuns = [];
    if (!Array.isArray(s.runs)) s.runs = [];
    if (!Array.isArray(s.executions)) s.executions = [];   // v0.8 L3 真实执行记录
    if (!Array.isArray(s.relayJobs)) s.relayJobs = [];      // v0.20 跨盘中转任务
    if (!Array.isArray(s.wanted)) s.wanted = [];
    if (!Array.isArray(s.subscriptions)) s.subscriptions = []; // v0.17 追更订阅
    if (!Array.isArray(s.subscriptionRuns)) s.subscriptionRuns = [];
    if (!Array.isArray(s.recallSnapshots)) s.recallSnapshots = [];
    if (!s.qq115PreemptClaims || typeof s.qq115PreemptClaims !== 'object') s.qq115PreemptClaims = {}; /* v0.31.36 抢占 claim（重启安全去重） */
    if (!s.subscriptionConfig || typeof s.subscriptionConfig !== 'object') {
      s.subscriptionConfig = { enabled: true, sweepHour: '07:00', maxPerRun: 10, autoStopOnEnded: true };
    }
    return s;
  }
  if (!stateMissing) {
    var shapeErr = new Error('state.json 结构无效；为保护原账本，已停止使用空状态覆盖');
    shapeErr.code = 'STATE_SHAPE_INVALID';
    throw shapeErr;
  }
  return {
    version: VERSION, createdAt: now(), tasks: [], runs: [], config: {},
    saveConfig: {},
    notes: {}, patrol: Patrol.defaultPatrol(), sweepClaims: {}, notifySent: {},
    patrolRuns: [], executions: [], relayJobs: [], wanted: [], subscriptions: [], subscriptionRuns: [], recallSnapshots: [], qq115PreemptClaims: {},
    subscriptionConfig: { enabled: true, sweepHour: '07:00', maxPerRun: 10, autoStopOnEnded: true }
  };
}
/* Muse 2026-12-25 二期：状态自动备份 + fsync。
 * 写前把现行 state.json 节流轮转到 data/backups/（0700/0600，保留 10 份；
 * 距上次备份 >10 分钟或 rev 跨 200 才备，启动时强制备一份，见 listen 回调）。
 * state 含管理口令/通知密钥，备份与现行文件一律 0600。备份失败只审计、不阻断写账。 */
var LAST_STATE_BACKUP = { at: 0, rev: 0 };
function backupStateNow(force, rev) {
  try {
    var r = Resilience.maybeBackupFile({
      file: statePath(), backupDir: path.join(DATA_DIR, 'backups'), prefix: 'state',
      rev: Number(rev) || 0, lastAt: LAST_STATE_BACKUP.at, lastRev: LAST_STATE_BACKUP.rev,
      keep: 10, minIntervalMs: 10 * 60 * 1000, revStep: 200, force: !!force
    });
    if (r.made) {
      LAST_STATE_BACKUP = { at: r.at, rev: r.rev };
      try { audit('STATE_BACKUP', 'state.json 已备份到 data/backups/' + path.basename(r.path)
        + '（rev ' + r.rev + (r.pruned ? '，轮转删除 ' + r.pruned + ' 份旧备份' : '') + '）', {}); } catch (eA) {}
    }
    return r;
  } catch (e) {
    try { audit('STATE_BACKUP_FAIL', 'state.json 备份失败（不阻断写账）：' + str(e && e.message || e).slice(0, 140), {}); } catch (eA2) {}
    return { made: false };
  }
}
function saveState(s) {
  ensureData();
  backupStateNow(false, s && s.__rev); /* Muse 2026-12-25 二期：写前节流备份现行账本 */
  /* Muse 2026-12-25 二期：tmp 写后 fsync、rename 后目录 fsync、文件 0600（原 tmp+rename 无 fsync） */
  Resilience.writeFileAtomicSync(statePath(), JSON.stringify(s, null, 2), 0o600);
  STATE_SEEN_VALID = true;
}

/* ------------------------------------------------------------------
 * 统一状态写入口（第2批 2C）v0.28.2
 * 背景：Node 单线程，凡「loadState → 改 → saveState」都在同一同步块里的，
 * 本身原子、不会丢更新。真正会丢的是「先读整本账本 → 跨 await 干几十秒
 * 网络活 → 回来把整本盖回去」，期间别人的改动被旧副本覆盖。
 * 因此凡是跨越 await 的流程，一律在拿到网络结果后调用 mutateState(fn)：
 * 里面重新读最新账本、同步改、原子落盘，整个过程不可分割。
 * 规范：fn 必须是同步纯改动，禁止在 fn 内 await；只改自己负责的条目字段。
 * ------------------------------------------------------------------ */
var STATE_WRITE_CHAIN = Promise.resolve();
function nextStateRev(st) { return (Number((st && st.__rev) || 0) + 1) | 0; }
function mutateState(fn) {
  var run = function () {
    var st = loadState();
    var revBefore = Number(st.__rev) || 0;
    var out = fn(st);
    if (out && typeof out.then === 'function') {
      throw new Error('mutateState 内的改动函数不允许 async');
    }
    st.__rev = revBefore + 1;
    st.__updatedAt = new Date().toISOString();
    saveState(st);
    return out;
  };
  var p = STATE_WRITE_CHAIN.then(run);
  /* 链上吞掉异常，避免一次失败把后续写入全部堵死 */
  STATE_WRITE_CHAIN = p.then(function () {}, function () {});
  return p;
}

/* 局部合并落盘：给「必须跨 await 干活、但不想把整本盖回去」的流程用。
 * 用法：进入流程时 var base = snapshotState(st)；结束时 saveStateMerged(st, base)。
 * 语义：只把「相对 base 真的改过的东西」写进磁盘最新账本，
 *       别人这期间改的其他字段/条目原样保留。
 * 粒度：顶层字段；subscriptions / qualityPending / relayJobs 这类带 id|key 的数组按条目+字段合并。 */
function snapshotState(st) { return JSON.parse(JSON.stringify(st || {})); }
function itemKeyOf(o) {
  if (!o || typeof o !== 'object') return '';
  if (o.id !== undefined && o.id !== null) return 'id:' + String(o.id);
  if (o.key !== undefined && o.key !== null) return 'key:' + String(o.key);
  if (o.fingerprint) return 'fp:' + String(o.fingerprint);
  return '';
}
/* 中转状态来自网络快照：按 id 合并刷新字段，保留刷新期间新建的本地任务和本地删除。 */
function mergeRelayRefresh(current, refreshed) {
  var byId = Object.create(null);
  (Array.isArray(refreshed) ? refreshed : []).forEach(function (j) {
    var k = itemKeyOf(j);
    if (k.indexOf('id:') === 0) byId[k] = j;
  });
  return (Array.isArray(current) ? current : []).map(function (j) {
    var k = itemKeyOf(j), update = k && byId[k];
    if (!update) return j;
    /* 旧网络快照不能把本地已完成/已失败的同一任务退回 pending。 */
    if (j.state === 'done' && update.state !== 'done') return j;
    if (j.state === 'failed' && update.state === 'pending') return j;
    /* v0.31.36：superseded 是终态（115 已确认、夸克被取消），旧快照不许把它复活成 pending/failed。 */
    if (j.state === 'superseded' && update.state !== 'superseded') return j;
    var currentAt = Date.parse(str(j.updatedAt || j.at || '')) || 0;
    var updateAt = Date.parse(str(update.updatedAt || update.at || '')) || 0;
    if (currentAt && updateAt && updateAt < currentAt) return j;
    return Object.assign({}, j, update);
  });
}
function saveStateMerged(st, base) {
  var p = STATE_WRITE_CHAIN.then(function () {
    var fresh = loadState();
    var keys = {};
    Object.keys(st || {}).forEach(function (k) { keys[k] = 1; });
    Object.keys(base || {}).forEach(function (k) { keys[k] = 1; });
    /* 顶层整体删除也照抄（例如 relayJobs 被清） */
    Object.keys(keys).forEach(function (k) {
      if (k === '__rev' || k === '__updatedAt' || k === '__loadedAt') return;
      var curV = st ? st[k] : undefined;
      var baseV = base ? base[k] : undefined;
      if (curV === undefined) {
        if (Array.isArray(baseV) && baseV.every(itemKeyOf)) curV = [];
        else { if (fresh[k] !== undefined) delete fresh[k]; return; }
      }
      if (JSON.stringify(curV) === JSON.stringify(baseV)) return;   /* 本流程没动过：保留别人的 */
      var mergeCurV = curV;
      var mergeBaseV = baseV;
      /* 数组属性被删除时，按空数组处理已知 keyed 条目；并发新增的条目仍由 fresh 保留。 */
      if (mergeCurV === undefined && Array.isArray(mergeBaseV) && mergeBaseV.every(itemKeyOf)) mergeCurV = [];
      if (mergeBaseV === undefined && Array.isArray(mergeCurV)) mergeBaseV = [];
      var isKeyedArray = Array.isArray(mergeCurV) && Array.isArray(mergeBaseV)
        && mergeCurV.concat(mergeBaseV).every(itemKeyOf);
      if (!isKeyedArray) { fresh[k] = curV; return; }
      /* 按条目+字段合并整本数组 */
      var freshArr = Array.isArray(fresh[k]) ? fresh[k] : [];
      var currentByKey = Object.create(null);
      freshArr.forEach(function (x) { var kk = itemKeyOf(x); if (kk) currentByKey[kk] = x; });
      var baseMap = Object.create(null);
      (mergeBaseV || []).forEach(function (x) { var kk = itemKeyOf(x); if (kk) baseMap[kk] = x; });
      var seen = Object.create(null);
      (mergeCurV || []).forEach(function (x) {
        var kk = itemKeyOf(x);
        if (!kk) return;
        seen[kk] = 1;
        var b = baseMap[kk];
        var target = currentByKey[kk];
        if (target === undefined) {
          if (!b) { freshArr.push(x); currentByKey[kk] = x; }          /* 本流程新增的条目 */
          return;
        }
        if (!b) return;                                                /* 别人新增的：不动 */
        /* 逐字段：只覆盖本流程真正改过的字段 */
        Object.keys(x).forEach(function (f) {
          if (JSON.stringify(x[f]) !== JSON.stringify(b[f])) target[f] = x[f];
        });
        /* 本流程删掉的字段 */
        Object.keys(b).forEach(function (f) { if (!(f in x) && (f in target)) delete target[f]; });
      });
      /* 本流程删掉的条目：按 key 过滤，避免连续 splice 因下标移动误删其他任务。 */
      var deleted = Object.create(null);
      Object.keys(baseMap).forEach(function (kk) { if (!seen[kk]) deleted[kk] = 1; });
      freshArr = freshArr.filter(function (x) { return !deleted[itemKeyOf(x)]; });
      fresh[k] = freshArr;
    });
    fresh.__rev = (Number(fresh.__rev) || 0) + 1;
    fresh.__updatedAt = new Date().toISOString();
    saveState(fresh);
    return true;
  });
  STATE_WRITE_CHAIN = p.then(function () {}, function () {});
  return p;
}

/* 异步任务中心：用同一数据目录，重启后中断任务如实标记 */
Jobs.init(DATA_DIR);

/* ------------------------------------------------------ 坏源指纹黑名单 */
/* 验活判死的链接持久化拉黑，避免每次自动档都把同一条死链重新召回、预检、
 * 失败一遍。指纹归一到 brand:shareId（提取码/噪声不影响），TTL 7 天，
 * 给分享者重新上架留自动复活的窗口。 */
var REJECT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
function rejectFingerprint(url) {
  try {
    var rl = Save.parseLink(url, '', '');
    if (rl) return rl.brand + ':' + rl.shareId;
  } catch (e) {}
  return String(url || '').split('#')[0];
}
function pruneRejected(map) {
  var nowTs = Date.now();
  Object.keys(map).forEach(function (k) {
    var at = Number(map[k] && map[k].at) || 0;
    if (nowTs - at > REJECT_TTL_MS) delete map[k];
  });
}
function isRejected(url) {
  try {
    var map = loadState().rejectedResources || {};
    return !!map[rejectFingerprint(url)];
  } catch (e) { return false; }
}
function markRejected(url, reason) {
  try {
    var stRj = loadState();
    stRj.rejectedResources = stRj.rejectedResources || {};
    pruneRejected(stRj.rejectedResources);
    stRj.rejectedResources[rejectFingerprint(url)] = {
      reason: String(reason || '').slice(0, 80), at: Date.now()
    };
    saveState(stRj);
  } catch (e) {}
}
function filterRejected(cands) {
  return (Array.isArray(cands) ? cands : []).filter(function (c) {
    return c && c.url && !isRejected(c.url);
  });
}

/**
 * v0.27.18（Libin 口径：先紧后宽）：给「这个缺口熬了多久」打时间戳。
 * 只在巡检写回时统一盖一次，避免三处状态分支各写一遍（0.22.8 的教训）。
 * 还有缺口 → 首次记 now，之后保持不动（时间只往前走，不会因为一轮空跑被重置）；
 * 缺口清零 → 清空，下次再缺从零重新计时。
 * 只用于预筛选「紧档/宽档」，不参与任何清晰度判定（分辨率永不放松）。
 */
function stampGapSince(stG, nowMs) {
  var t = nowMs || Date.now();
  (stG.subscriptions || []).forEach(function (s) {
    if (!s) return;
    var gap = Array.isArray(s.missingEpisodes) ? s.missingEpisodes.length : 0;
    var tracking = s.status === 'active' || s.status === 'standing' || s.status === 'manual';
    if (gap > 0 && tracking) {
      if (!s.gapSince) s.gapSince = new Date(t).toISOString();
    } else {
      s.gapSince = '';
    }
  });
}

/**
 * v0.27.14（立项铁律）：3 分钟秒传闸的善后。
 * relay.js 判死的任务（noRapid / SRC_NO_RAPID）在这里统一：写审计留痕，
 * 并返回需要拉黑的源分享指纹（先 saveState 再拉黑，避免互相覆盖 state）。
 */
function absorbNoRapid(stX) {
  var toReject = [];
  (stX.relayJobs || []).forEach(function (jb) {
    if (!jb || !jb.noRapid || jb.rapidAudited) return;
    jb.rapidAudited = true;
    var fp = jb.link && jb.link.shareId ? (String(jb.link.brand) + ':' + String(jb.link.shareId)) : '';
    audit('SRC_NO_RAPID', '放弃资源：' + str(jb.name).slice(0, 60) + ' ' + str(jb.error || '3 分钟未秒传成功')
      + (fp ? '；源 ' + fp + ' 已拉黑' : ''), { sink: jb.from, dst: jb.dstDir });
    if (fp) toReject.push(fp);
  });
  return toReject;
}

/* v0.28.7 7C：audit.log 滚动。旧版只追加不裁剪，跑上几周就是几百 MB，
 * 读日志、备份、容器体积全被它拖垮。每 200 次写入检查一次大小，超 5MB 就轮转，
 * 只保留 3 份历史（audit.log.1/.2/.3），最老的自动丢弃。 */
var AUDIT_ROLL_BYTES = 5 * 1024 * 1024;
var AUDIT_ROLL_KEEP = 3;
var AUDIT_WRITE_TICK = 0;
function rollAuditIfNeeded() {
  if ((++AUDIT_WRITE_TICK % 200) !== 0) return;
  try {
    var p = auditPath();
    var st = fs.statSync(p);
    if (!st || st.size < AUDIT_ROLL_BYTES) return;
    for (var i = AUDIT_ROLL_KEEP - 1; i >= 1; i--) {
      var src = p + '.' + i, dst = p + '.' + (i + 1);
      try { if (fs.existsSync(src)) fs.renameSync(src, dst); } catch (e) {}
    }
    try {
      fs.renameSync(p, p + '.1');
      audit('AUDIT_ROLL', '审计日志滚动：超过 ' + Math.round(AUDIT_ROLL_BYTES / 1048576) + 'MB，旧文件转为 audit.log.1，最多保留 ' + AUDIT_ROLL_KEEP + ' 份');
    } catch (e) {}
  } catch (e) { /* 文件还不存在或没权限，交给 append 自己处理 */ }
}

function audit(kind, detail, extra) {
  var rec = { t: now(), kind: kind, detail: detail };
  if (extra) Object.keys(extra).forEach(function (k) { rec[k] = extra[k]; });
  try { ensureData(); rollAuditIfNeeded(); fs.appendFileSync(auditPath(), JSON.stringify(rec) + '\n', 'utf8'); } catch (e) {}
  return rec;
}

/* ------------------------------------------------------------ 凭据脱敏 */
/* v0.6：服务是公网裸奔的，/api/config、/api/state、/api/patrol 的 GET 绝不能
 * 回显 OpenList Token / PushPlus Token / SendKey / Webhook。
 * 约定：GET 只给 `xxxPresent: true`；POST 时该字段为空字符串 = 保留原值不改，
 *      传 '__CLEAR__' 才真正清空。控制台密码框因此永远不预填明文。 */
var SECRET_CONFIG_KEYS = ['CINE_OPENLIST_TOKEN', 'CINE_ADMIN_TOKEN', 'CINE_HAISOU_KEY', 'CINE_NAPCAT_WEBUI_TOKEN'];
var SECRET_NOTIFY_KEYS = ['token', 'sendKey', 'appToken', 'webhook'];
var CLEAR_SENTINEL = '__CLEAR__';

function presentMap(obj, keys) {
  var out = {};
  keys.forEach(function (k) { out[k + 'Present'] = !!(obj && String(obj[k] || '')); });
  return out;
}

function redactConfig(cfg) {
  var out = {};
  Object.keys(cfg || {}).forEach(function (k) {
    if (SECRET_CONFIG_KEYS.indexOf(k) >= 0) return;   // 整个键不出现在响应里
    if (LEGACY_KEYS.indexOf(k) >= 0) return;          // v0.3 废弃的本地挂载键，不展示避免误导
    out[k] = cfg[k];
  });
  out._present = presentMap(cfg, SECRET_CONFIG_KEYS);
  return out;
}
function redactPatrol(patrol) {
  var p = JSON.parse(JSON.stringify(patrol || Patrol.defaultPatrol()));
  var n = p.notify || (p.notify = {});
  p.notify = {};
  Object.keys(n).forEach(function (k) {
    if (SECRET_NOTIFY_KEYS.indexOf(k) >= 0) return;
    p.notify[k] = n[k];
  });
  p.notify._present = presentMap(n, SECRET_NOTIFY_KEYS);
  return p;
}
function redactState(s) {
  var out = JSON.parse(JSON.stringify(s));
  out.config = redactConfig(out.config || {});
  out.patrol = redactPatrol(out.patrol);
  // 审计/巡检记录里理论上不会有密钥，但兜底再洗一遍正文
  return out;
}

/* 把 POST 里的密钥按「空 = 保留原值」合并，返回**只含密钥字段**的 obj。
 * 只返回密钥字段很关键：否则把原 notify 整体盖回新配置，会把刚提交的 channel
 * 之类的非密钥项覆盖掉（v0.6 实测踩过：pushplus 被旧值 none 盖回去）。 */
function mergeSecrets(incoming, original, keys) {
  var obj = {}, changed = [], cleared = [];
  keys.forEach(function (k) {
    var old = (original || {})[k];
    if (!Object.prototype.hasOwnProperty.call(incoming, k)) {
      if (old) obj[k] = old;                          // 未提交 → 保留原密钥
      return;
    }
    var v = incoming[k];
    if (v === '' || v == null) { if (old) obj[k] = old; return; }   // 留空 = 保留原值
    if (v === CLEAR_SENTINEL) { cleared.push(k); return; }          // 显式清空
    if (/\*\*\*|••|已配置/.test(String(v))) { if (old) obj[k] = old; return; } // 占位符
    obj[k] = String(v); changed.push(k);
  });
  return { obj: obj, changed: changed, cleared: cleared };
}

/* ------------------------------------------------- OpenList 执行层配置 */
/* 配置的是「服务地址 + token + 各盘在 OpenList 里的路径」，不是本地挂载点。 */
var CONFIG_KEYS = [
  'CINE_OPENLIST_URL', 'CINE_OPENLIST_TOKEN',
  'CINE_OPENLIST_PATH_115', 'CINE_OPENLIST_PATH_QUARK',
  /* v0.22.3：115 查验专用回读路径（指向 OpenList 里新增的 Local 存储，底层是 CloudDrive2 的
   * 115 挂载）。115 官方接口易风控，查验不看 115 API；只影响「查验到位」这一步，落盘路径不变。 */
  'CINE_OPENLIST_VERIFY_115',
  'CINE_PREFILTER_ENABLED',
  /* v0.27.19（先紧后宽）：缺口持续多少小时后预筛从紧档切宽档，默认 6。
   * 只放宽「是不是同一部」的判断，分辨率永不参与预筛。 */
  'CINE_WIDE_AFTER_HOURS',
  'CINE_ADMIN_TOKEN', 'CINE_AUTH_MODE', 'CINE_L3_ENABLED', 'CINE_L3_VERIFY_TIMEOUT_MS',
  'CINE_L3_RAPID_WINDOW_MS',
  /* v0.11.0 真实召回的盘搜服务地址（默认取实测可用的内网实例） */
  'CINE_PANSOU_URL',
  /* v0.21.4：NAS 爬虫取页服务 cine-fetcher（Chrome TLS 指纹伪装），用户电脑不参与 */
  'CINE_SITES_FETCHER_URL',
  /* 夸克单文件容量上限（GB），单文件超限即切断并推送；默认 10，仅对夸克资源生效（v0.29.12 起多集合计不设限） */
  'CINE_QUARK_TASK_MAX_GB',
  /* v0.21.10 海搜补漏源（haisou.cc / iDataRiver）：只在盘搜结果不足时兜底 */
  'CINE_HAISOU_KEY',
  /* v0.22.7 QQ（NapCat OneBot）服务地址：设置页读取 QQ 在线状态用，默认宿主内网端口 */
  'CINE_NAPCAT_URL',
  /* v0.27.47 QQ 登录通道：NapCat WebUI（6099）地址与访问 token。
   * 之前只有 OneBot(3000) 判活，掉线时端口直接不监听，页面只能看到 socket hang up；
   * 走 WebUI 才能拿到「是否登录 / 扫码二维码 / 快捷登录账号列表」这些真实登录态。 */
  'CINE_NAPCAT_WEBUI', 'CINE_NAPCAT_WEBUI_TOKEN',
  /* v0.27.47 掉线自动重登（用 NapCat 本地缓存的账号做快捷登录），0 关、1 开（默认开） */
  'CINE_QQ_AUTOLOGIN'
];
var DRIVE_ALIAS = {
  '115': 'CINE_OPENLIST_PATH_115',
  'quark': 'CINE_OPENLIST_PATH_QUARK',
  'url': 'CINE_OPENLIST_URL',
  'token': 'CINE_OPENLIST_TOKEN'
};
/* v0.3 的本地挂载键已废弃：收到时静默忽略，避免把路径误当服务配置。 */
var LEGACY_KEYS = ['CINE_CD2_115_PATH', 'CINE_LITEPAN_QUARK_PATH'];
function normalizeConfigKey(k) {
  if (DRIVE_ALIAS[k]) return DRIVE_ALIAS[k];
  if (CONFIG_KEYS.indexOf(k) >= 0) return k;
  if (LEGACY_KEYS.indexOf(k) >= 0) return null;
  return null;
}

function openlistConfig(cfg) {
  cfg = cfg || {};
  function v(k, dflt) {
    if (Object.prototype.hasOwnProperty.call(cfg, k)) return String(cfg[k] || '');
    if (process.env[k]) return String(process.env[k]);
    return dflt || '';
  }
  var baseUrl = v('CINE_OPENLIST_URL', OpenList.DEFAULT_CONFIG.baseUrl) || OpenList.DEFAULT_CONFIG.baseUrl;
  /* v0.6：显式存了空串的路径视为「没配」，回退到实测的真实挂载路径，
   * 绝不再兜底成 '/' —— 那会让三个盘都去列根目录，制造「三盘 ready」假绿灯。 */
  function p(k, dflt) { return v(k, dflt) || dflt; }
  return {
    baseUrl: baseUrl,
    token: v('CINE_OPENLIST_TOKEN', ''),
    paths: {
      '115': p('CINE_OPENLIST_PATH_115', OpenList.DEFAULT_CONFIG.paths['115']),
      quark: p('CINE_OPENLIST_PATH_QUARK', OpenList.DEFAULT_CONFIG.paths.quark)
    },
    /* 115 查验专用路径：配置了才用，没配就回落到 paths['115']，行为与旧版一致 */
    verify115: v('CINE_OPENLIST_VERIFY_115', ''),
    cd2Root: v('CINE_CD2_115_PATH', '/115cd2')
  };
}

/* 最近一次真实探测结果（内存缓存，重启清零；不写入 state，避免误当持久真相） */
var LAST_PROBE = null;

/* ------------------------------------------------- v0.11.0 召回与凭据 */
/* 盘搜默认地址：NAS 上实测可用的实例。写在默认值里而不是硬编码调用处，
   是为了让「换一个盘搜实例」只需要改配置，不用改代码。 */
var PANSOU_DEFAULT_URL = 'http://127.0.0.1:8888';

function pansouUrl(cfg) {
  cfg = cfg || {};
  if (cfg.CINE_PANSOU_URL) return String(cfg.CINE_PANSOU_URL);
  if (process.env.CINE_PANSOU_URL) return String(process.env.CINE_PANSOU_URL);
  return PANSOU_DEFAULT_URL;
}

/* 凭据库与登录服务都是懒初始化：没有 DATA_DIR 写权限时，整页其它功能仍要能用，
   不能因为凭据文件建不出来就连健康检查都 500。 */
var CRED_STORE = null;
function credentialStore() {
  if (!CRED_STORE) CRED_STORE = CredStore.createStore({ file: path.join(DATA_DIR, 'credentials.json') });
  return CRED_STORE;
}
var LOGIN = null;
function loginService() {
  if (!LOGIN) LOGIN = NetdiskLogin.createLoginService({ store: credentialStore() });
  return LOGIN;
}
/** 只给落盘层用的服务端凭据对象；任何 HTTP 出口都不直接吐它。 */
function credentialsMap() {
  var out = {};
  try {
    credentialStore().list().forEach(function (rec) { out[rec.brand] = rec; });
  } catch (e) {}
  return out;
}
/** 落盘结果写入 state（不含凭据本体，只留链接摘要与回读文件名）。 */
/** 落盘结果汇总：blocked 单列，避免「链接已失效」被算成「落盘失败」。 */
function summarizeSaves(results) {
  var list = Array.isArray(results) ? results.filter(Boolean) : [];
  return {
    total: list.length,
    saved: list.filter(function (r) { return r.ok && !r.pending; }).length,
    pending: list.filter(function (r) { return r.ok && r.pending; }).length,
    blocked: list.filter(function (r) { return r.blocked; }).length,
    failed: list.filter(function (r) { return !r.ok && !r.blocked; }).length
  };
}

function persistSaves(results) {
  var s = loadState();
  if (!Array.isArray(s.saves)) s.saves = [];
  results.forEach(function (r) {
    s.saves.push({
      at: now(), ok: !!r.ok, code: r.code || '', sink: r.sink, method: r.method,
      targetDir: r.targetDir || '', link: r.link || null,
      files: (r.files || []).slice(0, 20).map(function (f) { return f.name; }),
      /* v0.27.0：清晰度与「人工放行非4K」标记一并留档，界面要如实显示下的是什么清晰度 */
      resolution: r.resolution || '',
      non4kManualAllowed: r.non4kManualAllowed === true,
      message: r.message || '', verification: r.verification ? { ok: !!r.verification.ok, detail: r.verification.detail } : null
    });
  });
  s.saves = s.saves.slice(-200);
  saveState(s);
  /* Muse 2026-12-25 二期：落盘结果里的 115 RATE_LIMITED/AUTH 兜底进熔断（钩子已报过则不重复） */
  try {
    (results || []).forEach(function (r) {
      if (r && !r.ok && str(r.sink) === '115') notePan115Failure(str(r.code), str(r.message || r.error));
    });
  } catch (eCd) {}
  /* Muse 2026-12-25（P2 事件驱动推送）：核验落盘成功的那一刻立即推，
   * 不再等定时巡检汇总。pending/needsRelay 不推成功（等异步终态）；
   * 同一目录+文件指纹 7 天去重，防重启/重跑刷屏。 */
  try {
    var landed = (results || []).filter(function (r) {
      return r && r.ok && !r.pending && !r.needsRelay
        && (!r.verification || r.verification.ok);
    });
    if (landed.length) {
      var byDir = {};
      landed.forEach(function (r) {
        var d = str(r.targetDir || '115');
        byDir[d] = byDir[d] || { files: [], res: '' };
        (r.files || []).slice(0, 6).forEach(function (f) { byDir[d].files.push(str(f.name || f)); });
        if (r.resolution) byDir[d].res = str(r.resolution);
      });
      Object.keys(byDir).forEach(function (d) {
        var info = byDir[d];
        var showN = str(d).split('/').filter(Boolean).pop() || '影契资源';
        showN = showN.replace(/\s*[（(](?:19|20)\d{2}[）)]\s*$/, '')
          .replace(/\s*(?:Season|S)\s*\d+\s*$/i, '').trim() || '影契资源';
        var epsN = [];
        info.files.forEach(function (name) {
          var m = /(?:^|[^A-Za-z0-9])E(\d{1,4})(?:[^0-9]|$)/i.exec(name)
            || /第\s*(\d{1,4})\s*[集期]/.exec(name);
          var ep = m ? Number(m[1]) : 0;
          if (ep > 0 && epsN.indexOf(ep) < 0) epsN.push(ep);
        });
        epsN.sort(function (a, b) { return a - b; });
        var titleN = '✅ ' + showN + (epsN.length ? ' 第' + epsN.slice(0, 6).join('、') + '集' : '') + '落盘成功';
        var bodyN = '已核验存入 115。\n目录：' + d + (info.res ? '\n清晰度：' + info.res : '')
          + (info.files.length ? '\n文件：\n' + info.files.slice(0, 6).map(function (x) { return '- ' + x; }).join('\n') : '');
        sendNotifyOnce('saved|' + d + '|' + info.files.slice(0, 3).join('|').slice(0, 120),
          titleN, bodyN, 7 * 24 * 3600 * 1000, 'landed').catch(function () {});
      });
    }
  } catch (eEv) {}
}

/* v0.22.10：手动落盘后自动回写订阅（只读对账，不转存）。
 * 打通「手动落盘 → 订阅已收/完结状态」数据孤岛；全程异步、容错，不阻断落盘响应。
 * 每落一批即回读盘上集数，齐了且 TMDB 完结 → ended；没齐 → 保持 active 继续追。 */
function syncSubsAfterSave(saved) {
  try {
    if (!Array.isArray(saved) || !saved.some(function (r) { return r.ok; })) return Promise.resolve();
    var dirs = {};
    saved.forEach(function (r) { if (r.ok && r.targetDir) dirs[String(r.targetDir)] = true; });
    var st0 = loadState();
    var subs = (st0.subscriptions || []).filter(function (x) { return x.status === 'active' || x.status === 'standing'; });
    if (!subs.length) return Promise.resolve();
    var chain = Promise.resolve();
    subs.forEach(function (sub0) {
      var rel = Subs.renderTarget(sub0, 1);
      var match = !!(dirs[rel] || dirs[String(sub0.targetDir)] ||
        Object.keys(dirs).some(function (d) { return rel && d && rel.indexOf(d) === 0; }));
      if (!match) return;
      chain = chain.then(function () {
        var cfg = openlistConfig(loadState().config);
        var sink = str(sub0.principalSink);
        var useVerify = (sink === '115' && str(cfg.verify115)) ? true : false;
        var root = useVerify ? str(cfg.verify115) : cfg.paths[sink];
        if (!root) return null;
        return reconcileCollected(cfg.baseUrl, cfg.token, root, rel, sub0.season, 3, otherTitleKeys(sub0.id, rel), { title: sub0.title, seasonMap: sub0.seasonMap })
          .then(function (eps) {
            if (!eps || !eps.length) return null;
            var sortedEps0 = eps.slice().sort(function (a, b) { return a - b; });
            var st0 = loadState();
            var nowSub0 = (st0.subscriptions || []).filter(function (x) { return x.id === sub0.id; })[0];
            if (!nowSub0) return null;
            if (Subs.renderTarget(nowSub0, 1) !== rel
                || str(nowSub0.principalSink || '115') !== str(sub0.principalSink || '115')
                || str(nowSub0.season) !== str(sub0.season)) {
              audit('SUB_SYNC_STALE', '落盘后回写 ' + sub0.title + '：订阅目标在盘上回读期间已变更，忽略旧目录结果', { id: sub0.id });
              return null;
            }
            /* 2C：先把网络活干完，再进 mutateState 只改这一部的字段 */
            function applySync(endInfo) {
              return mutateState(function (st) {
                var mine = (st.subscriptions || []).filter(function (x) { return x.id === sub0.id; })[0];
                if (!mine) return null;
                if (Subs.renderTarget(mine, 1) !== rel
                    || str(mine.principalSink || '115') !== str(sub0.principalSink || '115')
                    || str(mine.season) !== str(sub0.season)
                    || str(mine.tmdbId) !== str(nowSub0.tmdbId)
                    || str(mine.doubanId) !== str(nowSub0.doubanId)) {
                  return { title: mine.title, skipped: 'target-or-identity-changed' };
                }
                mine.collected = sortedEps0;
                mine.collectedFrom = '落盘后自动回读';
                mine.lastCheck = now();
                if (endInfo) {
                  var season = Number(mine.season || 0), total = 0;
                  if (season <= 0) total = Number(endInfo.totalEpisodes) || 0;
                  else {
                    if (Array.isArray(endInfo.seasons)) {
                      var sm = endInfo.seasons.filter(function (z) { return Number(z.season) === season; })[0];
                      if (sm) total = Number(sm.episodes) || 0;
                    }
                    if (!total) total = Number(endInfo.totalEpisodes) || 0;
                  }
                  mine.authorityTotal = total;
                  var gapSync = [];
                  if (total > 0) {
                    var haveSync = {};
                    (mine.collected || []).forEach(function (n) { if (Number(n) >= (Number(mine.startEpisode) || 1) && Number(n) <= total) haveSync[Number(n)] = 1; });
                    for (var gs = Number(mine.startEpisode) || 1; gs <= total; gs++) if (!haveSync[gs]) gapSync.push(gs);
                  }
                  var canChangeStatus = mine.status === 'active' || mine.status === 'standing';
                  if (endInfo.ended === true) {
                    if (gapSync.length) {
                      mine.missingEpisodes = gapSync;
                      if (canChangeStatus) {
                        mine.status = 'active';
                        mine.endedNote = 'TMDB 完结但目标区间还缺 ' + gapSync.length + ' 集，继续追';
                      }
                    } else if (total > 0) {
                      mine.missingEpisodes = [];
                      if (canChangeStatus) {
                        mine.status = 'ended';
                        mine.endedReason = endInfo.reason || 'TMDB 判定完结';
                        mine.endedNote = '';
                      }
                    }
                  } else if (endInfo.ended === false && total > 0 && gapSync.length === 0) {
                    mine.missingEpisodes = [];
                    if (canChangeStatus) {
                      mine.status = 'standing';
                      mine.endedReason = 'TMDB 仍在连载，目标区间已齐，监听新集';
                    }
                  }
                }
                return { title: mine.title, collected: (mine.collected || []).length, status: mine.status };
              }).then(function (r) {
                if (r) audit('SUB_SYNC', '落盘后回写 ' + r.title + ' 已收' + r.collected +
                  ' 状态=' + r.status, {});
                return null;
              });
            }
            return Tmdb.resolveEnded(Object.assign(tmdbOpts(st0), {
              tmdbId: nowSub0.tmdbId, doubanId: nowSub0.doubanId
            })).then(function (endInfo) {
              return applySync(endInfo);
            }).catch(function () {
              /* 查完结失败也要把「已收」落盘，只是不动状态 */
              return applySync(null).catch(function () { return null; });
            });
          }).catch(function () { return null; });
      });
    });
    return chain;
  } catch (e) { return Promise.resolve(); }
}

/* ================= v0.22.7 A 方案：选源后落盘前真实清单核验 =================
 * 背景：统筹曾盲信盘搜标题解析的集号（标题写「全60集」就当覆盖1-60），实际分享里
 * 可能只挂了 1 个 S01E56 文件。这里对「统筹选出的候选」读真实清单（不转存），
 * 用真实集号覆盖标题声称集号；覆盖不全的缺口交回上层从下一盘补集；并标记 4K 单集偏小。 */
function episodeNumberOf(name) {
  var m;
  if ((m = /S\d{1,2}\s*E(\d{1,3})/i.exec(name))) return +m[1];
  if ((m = /第\s*(\d{1,3})\s*集/.exec(name))) return +m[1];
  if ((m = /\bEP?\s*(\d{1,3})\b/i.exec(name))) return +m[1];
  /* 盘上同名副本会写成 17(1).mkv / 17（2）.mkv，裸集号也要能认 */
  if ((m = /^(\d{1,3})(?=$|[ ._\-()（）])/.exec(String(name || '')))) return +m[1];
  return 0;
}
function is4KName(name) { return /2160p|4K|UHD/i.test(String(name)); }
/* 4K 单集偏小警告阈值，默认 2GB；只对文件名带 2160p/4K/UHD 的单集生效，不影响 1080p 正常剧。 */
function smallEpisodeThreshold() {
  var v = Number(cfgGet('CINE_SMALL_EPISODE_BYTES'));
  if (!isFinite(v) || v <= 0) v = 2 * 1073741824;
  return v;
}
/** 对单条候选读真实清单（不转存）。磁力离线无分享清单，直接返回不可核验。 */
function probeManifest(candidate) {
  var link = Save.parseLink(candidate.url, candidate.password || candidate.passcode, candidate.title);
  if (!link) return Promise.resolve({ ok: false, error: '链接不可解析', episodes: [], files: [] });
  if (link.method === 'offline') {
    return Promise.resolve({ ok: false, offline: true, error: '磁力离线无分享清单可核验，跳过', episodes: [], files: [] });
  }
  var creds = credentialsMap();
  var brand = link.brand;
  if (!creds[brand]) return Promise.resolve({ ok: false, error: brand + ' 未登录，无法核验', episodes: [], files: [] });
  var client;
  try { client = PROBE_ADAPTERS[brand].createClient(creds[brand], {}); }
  catch (e) { return Promise.resolve({ ok: false, error: str(e.message), episodes: [], files: [] }); }
  return client.probeShare(link.shareId, link.passcode).then(function (raw) {
    var threshold = smallEpisodeThreshold();
    var epMap = {};
    var files = (raw || []).map(function (f) {
      var ep = episodeNumberOf(f.name);
      var size = Number(f.sizeBytes) || 0;
      var small = is4KName(f.name) && size > 0 && size < threshold;
      return { name: f.name, fid: f.fid, sizeBytes: size, episode: ep, small: small };
    });
    files.forEach(function (f) { if (f.episode) epMap[f.episode] = f; });
    return {
      ok: true, brand: brand, shareId: link.shareId,
      files: files,
      episodes: Object.keys(epMap).map(Number).sort(function (a, b) { return a - b; }),
      episodeMap: epMap,
      totalBytes: files.reduce(function (a, f) { return a + f.sizeBytes; }, 0),
      smallFiles: files.filter(function (f) { return f.small; }).map(function (f) { return f.name; })
    };
  }).catch(function (e) {
    /* Muse 2026-12-25 二期：115 探盘限流/鉴权失效进熔断冷却 */
    if (brand === '115') notePan115Failure(str(e && e.code), str(e && e.message || e));
    return { ok: false, error: str(e && e.message || e), episodes: [], files: [] };
  });
}

/** 真实召回：调盘搜 → 归一化成四源候选。失败也要给出可解释的原因。 */
/* v0.31.0（Libin 2026-12-14 口径）：电影与电视剧分开定价，通道按类型收窄。
 *   电影        → 只吃 115 直存 / 电驴 ed2k / 磁力（夸克等只进「手动模式」）
 *   已完结剧集  → 同上；夸克留手动模式，点夸克才跳到夸克列表
 *   未完结剧集  → 全程自动，四通道都吃
 * manual=1 时完全不收窄（手动模式 = 什么来源都给我看）。
 * 返回 null 表示「不限制」。 */
function brandPolicyFor(q) {
  q = q || {};
  if (str(q.manual) === '1' || q.manual === true) return null;
  if (q.brands) return String(q.brands).split(',').filter(Boolean);
  var kind = str(q.type).toLowerCase();
  var ended = str(q.ended) === '1' || q.ended === true;
  var AUTO3 = ['115', 'ed2k', 'magnet'];
  if (kind === 'movie') return AUTO3;
  if (kind === 'series' && ended) return AUTO3;
  /* series(未完结) / auto：全自动四通道 */
  return ['115', 'ed2k', 'magnet', 'quark'];
}

/* Subscription search has authoritative media and end-state fields, so pass
 * those through instead of asking recallAll to infer a type from result text.
 * Unknown legacy kinds retain the existing auto behavior; only a positively
 * confirmed ended series activates the restricted automatic source policy. */
function subscriptionRecallQuery(keyword, sub, siteBudgetMs) {
  sub = sub || {};
  var rawKind = str(sub.kind || sub.mediaType).toLowerCase();
  var type = rawKind === 'series' || rawKind === 'movie' ? rawKind : 'auto';
  var confirmedEnded = type === 'series' && (
    sub.status === 'ended' || sub.tmdbEnded === true || sub.ended === true
    || /^(Ended|Canceled)$/i.test(str(sub.tmdbStatus))
  );
  return {
    kw: str(keyword), limit: 60, type: type,
    ended: confirmedEnded,
    siteBudgetMs: Math.max(0, Number(siteBudgetMs) || 0)
  };
}

/* History and QQ enter after recallAll. Apply the same automatic policy to the
 * final merged list, using the link's provider before any upstream drive label.
 * Return canonical copies so selection sees the same provider that was checked. */
function subscriptionSourceDrive(candidate) {
  candidate = candidate || {};
  var url = str(candidate.url || candidate.link || candidate.magnet).trim();
  if (/^ed2k:\/\//i.test(url)) return 'ed2k';
  if (/^magnet:\?/i.test(url)) return 'magnet';
  if (/^115:\/\//i.test(url)) return '115';
  try {
    var parsed = new URL(/^https?:\/\//i.test(url) ? url : ('https://' + url));
    var host = parsed.hostname.toLowerCase();
    if (/^(?:www\.)?(?:115\.com|115cdn\.com|anxia\.com)$/.test(host)) return '115';
    if (/^(?:pan\.)?quark\.cn$/.test(host)) return 'quark';
  } catch (e) {}
  var raw = str(candidate.drive || candidate.brand || candidate.sourceDrive).trim().toLowerCase();
  var aliases = { '115open': '115', '115local': '115', 'bt': 'magnet',
    '磁力': 'magnet', '磁力链接': 'magnet', '电驴': 'ed2k', '夸克': 'quark', '夸克网盘': 'quark' };
  return aliases[raw] || raw;
}
function filterSubscriptionRecallCandidates(candidates, sub) {
  var policy = brandPolicyFor(subscriptionRecallQuery('', sub, 0));
  return (Array.isArray(candidates) ? candidates : []).reduce(function (out, candidate) {
    if (!candidate) return out;
    /* Broad recall may admit sequel prefixes (e.g. 流浪地球2 for 流浪地球).
     * Apply this deterministic identity conflict gate to ordinary, history and QQ sources. */
    if (Prefilter.titleIdentityConflict(sub || {}, candidate.title || candidate.name || '')) return out;
    var drive = subscriptionSourceDrive(candidate);
    if (policy && policy.indexOf(drive) < 0) return out;
    out.push(Object.assign({}, candidate, { drive: drive, brand: drive }));
    return out;
  }, []);
}
function mergeSubscriptionCandidates(candidates, qqCandidates, sub) {
  var merged = [], seen = Object.create(null);
  (Array.isArray(qqCandidates) ? qqCandidates : []).concat(Array.isArray(candidates) ? candidates : [])
    .forEach(function (candidate) {
      if (!candidate) return;
      var key = str(candidate.url || candidate.shareId || candidate.infoHash).trim();
      if (!key || seen[key]) return;
      seen[key] = true;
      merged.push(candidate);
    });
  return filterSubscriptionRecallCandidates(merged, sub);
}

/* Keep the HTTP recall policy fields in one tested adapter so query-string
 * booleans cannot silently diverge from brandPolicyFor(). */
function recallApiPolicyParams(params) {
  params = params || new URLSearchParams();
  return {
    type: params.get('type') || 'auto',
    manual: params.get('manual') === '1',
    ended: params.get('ended') === '1'
  };
}

/* v0.23：同关键词召回缓存 60s——盘搜冷查询约 4s，重复搜/翻页不该再等一次。 */
var RECALL_CACHE = new Map();
var RECALL_CACHE_TTL = 60000;
var RECALL_CACHE_MAX = 120;
function recallCacheKey(q, kw) {
  return [kw, (q && q.type) || 'auto', (q && q.brands) || '', (q && q.minGB) || 0,
    (q && q.maxGB) || 0, (q && q.res) || '', (q && q.limit) || 0,
    (q && q.manual) ? '1' : '0', (q && q.ended) ? '1' : '0'].join('|');
}
function recallFromPansou(query) {
  var cfg = loadState().config || {};
  var base = pansouUrl(cfg).replace(/\/+$/, '');
  var kw = String((query && query.kw) || '').trim();
  if (!kw) return Promise.resolve({ ok: false, error: '缺少搜索词 kw', candidates: [], stats: null });
  var ck = recallCacheKey(query, kw);
  var hit = RECALL_CACHE.get(ck);
  if (hit && (Date.now() - hit.at) < RECALL_CACHE_TTL && hit.val && hit.val.ok) {
    return Promise.resolve(Object.assign({}, hit.val, { cached: true, cachedAt: hit.at }));
  }
  var limit = Number(query.limit) > 0 ? Math.min(Number(query.limit), 100) : 40;
  var body = JSON.stringify({ kw: kw, res: 'merge', src: 'all', cloud_types: Pansou.SOURCES });
  var controller = new AbortController();
  var timer = setTimeout(function () { controller.abort(); }, 25000);
  return fetch(base + '/api/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: body,
    signal: controller.signal
  }).then(function (res) {
    return res.text().then(function (text) {
      clearTimeout(timer);
      var parsed;
      try { parsed = JSON.parse(text); } catch (e) {
        return { ok: false, error: '盘搜返回非 JSON（HTTP ' + res.status + '）', candidates: [], stats: null };
      }
      /* 先用大 limit 归一化：盘搜按类型分组，默认 40 条会被量最大的夸克占满，
         115/磁力根本进不了候选池。先全收，再按用户的搬运成本模型排序截断。 */
      var normalized = Pansou.normalizePayload(parsed, {
        keyword: kw, year: query.year, type: 'movie', limit: 400
      });
      var ranked = Logic.rank(normalized, {
        keyword: kw,
        type: query.type || 'auto',
        /* v0.31.0：盘搜这一路也吃同一份通道策略（电影/已完结剧不吃夸克） */
        brands: (brandPolicyFor(query)) || (query.brands ? String(query.brands).split(',').filter(Boolean) : null),
        minGB: Number(query.minGB) || 0,
        maxGB: Number(query.maxGB) || 0,
        res: query.res || '',
        limit: limit
      });
      normalized.candidates = ranked.candidates;
      normalized.meta = ranked.meta;
      normalized.stats.byDrive = ranked.stats.byDrive;
      normalized.stats.keptTotal = ranked.stats.keptTotal;
      normalized.stats.searchDropped = ranked.stats.dropped;
      normalized.upstream = { url: base, httpStatus: res.status };
      audit('RECALL', '盘搜召回：' + kw + ' [' + ranked.meta.kind + '] → 保留 ' +
        ranked.stats.keptTotal + ' 条（115 ' + ranked.stats.byDrive['115'] +
        ' / 磁力 ' + ranked.stats.byDrive.magnet +
        ' / 夸克 ' + ranked.stats.byDrive.quark + '）', {
        kept: ranked.stats.keptTotal,
        droppedQuarkCost: ranked.stats.dropped.quarkCost,
        kind: ranked.meta.kind
      });
      if (normalized && normalized.ok) {
        try {
          RECALL_CACHE.set(ck, { at: Date.now(), val: normalized });
          if (RECALL_CACHE.size > RECALL_CACHE_MAX) {
            var oldestK = RECALL_CACHE.keys().next().value;
            RECALL_CACHE.delete(oldestK);
          }
        } catch (eC) { }
      }
      return normalized;
    });
  }, function (err) {
    clearTimeout(timer);
    var msg = (err && err.name === 'AbortError') ? '盘搜超时（25s）' : ('盘搜不可达：' + ((err && err.message) || err));
    audit('RECALL_FAIL', '盘搜召回失败：' + kw, { error: msg, url: base });
    return { ok: false, error: msg, candidates: [], stats: null, upstream: { url: base } };
  });
}

/* ---------------- v0.21.0 资源站点：第一搜索对象（用户在 UI 填站点与凭据） */
function enabledSites() {
  return ((loadState().sites) || []).filter(function (s) {
    return s && s.enabled !== false && str(s.url);
  });
}

/* v0.27.30：站点适配器自动登录换到的新 Cookie 回写站点配置。
 * 蜗牛的 maccms 登录、聚影的 token 都由适配器完成；只要适配器把新 Cookie 带回来，
 * 这里就落盘，设置页看到的就是当前可用的那份，不必人工再贴一次。 */
function persistSiteCookie(siteId, cookie) {
  if (!siteId || !str(cookie)) return false;
  try {
    var stC = loadState();
    var hit = false;
    (stC.sites || []).forEach(function (s) {
      if (s && s.id === siteId && str(s.cookie) !== str(cookie)) { s.cookie = str(cookie); hit = true; }
    });
    if (hit) {
      saveState(stC);
      audit('SITE_COOKIE_REFRESH', '站点自动登录刷新 Cookie', { siteId: siteId });
    }
    return hit;
  } catch (e) { return false; }
}

/** 所有启用站点并行搜一轮，命中并入候选（站点优先排在盘搜前面）。 */
/* v0.21.7 站点结果缓存：SeedHub 一次搜索走三步（搜索页→详情页→link_start），
 * 站点单页要 10-13 秒，全链路 40s 上下。同一关键词 10 分钟内重复搜不该再等一遍。 */
var SITE_CACHE = Object.create(null);
var SITE_CACHE_TTL_MS = 10 * 60 * 1000;

/* v0.28.7 7A：站点战绩 + 熔断。口径按 Libin 的：资源站 45 秒内能给出好结果，就该等。
 * 慢不等于差（SeedHub 全链约 40 秒、聚影/帧影十几秒），真正白等的是「等满了还一条都不给」。
 * 所以：
 *   1) 熔断只看「连续零产出」，不按耗时长短判；
 *   2) 累计产出多的厚站阈值放到 6 次，普通站 3 次；
 *   3) 冷却 15 分钟起、每次翻倍、封顶 2 小时，到点自动放出来试探一次；
 *   4) 只要站点能正常返回（哪怕这次没命中），立即清零，不留前科。
 * 战绩落盘到 data/site-health.json，重启不丢。 */
var SITE_HEALTH_PATH = path.join(DATA_DIR, 'site-health.json');
var SITE_HEALTH_SAVE_GAP_MS = 10 * 1000;   // 战绩文件很小，10 秒一写，重启基本不丢
var SITE_COOL_BASE_MS = 15 * 60 * 1000;
var SITE_COOL_MAX_MS = 120 * 60 * 1000;
var SITE_BAD_LIMIT_DEFAULT = 3;
var SITE_BAD_LIMIT_RICH = 6;
var SITE_RICH_YIELD = 100;          // 累计候选数达到这个量算「厚站」，多给几次机会
var SITE_SLOW_BUDGET_MS = 45000;    // 厚站单站预算：等满 45 秒
var SITE_FAST_BUDGET_MS = 20000;    // 其它站单站预算
/* v0.29.17：飞牛 FN Connect 中继会把超过约 30 秒的 HTTP 请求直接掐断，前端拿不到 JSON 就被渲染成
   「没有符合 4K 筛选的资源」。HTTP 入口的站点预算压到 12 秒以内（CINE_HTTP_SITE_BUDGET_MS 可覆盖），
   后台站点搜索照旧跑满并写 SITE_CACHE，补拉请求复用同一轮在飞搜索或命中缓存。 */
var HTTP_SITE_BUDGET_MS = Math.max(3000, Math.min(20000, Number(process.env.CINE_HTTP_SITE_BUDGET_MS) || 12000));
var SITE_INFLIGHT = {};             // 同关键词正在跑的站点搜索，补拉时复用，避免重复打站点
var SITE_COOLING_SNAPSHOT = [];     // 最近一轮被熔断跳过的站点，供前端展示
var _siteHealth = null, _siteHealthSavedAt = 0;

function siteHealth() {
  if (_siteHealth) return _siteHealth;
  try { _siteHealth = JSON.parse(fs.readFileSync(SITE_HEALTH_PATH, 'utf8')) || {}; } catch (e) { _siteHealth = {}; }
  return _siteHealth;
}
function siteHealthSave(force) {
  var nowMs = Date.now();
  if (!force && nowMs - _siteHealthSavedAt < SITE_HEALTH_SAVE_GAP_MS) return;
  _siteHealthSavedAt = nowMs;
  try { ensureData(); fs.writeFileSync(SITE_HEALTH_PATH, JSON.stringify(siteHealth()), 'utf8'); } catch (e) {}
}
function siteStat(name) {
  var h = siteHealth();
  var st = h[name];
  if (!st) {
    st = h[name] = { bad: 0, coolUntil: 0, coolMs: 0, failN: 0, okN: 0, cands: 0, lastOkAt: 0, lastMs: 0 };
  }
  return st;
}
function siteCoolingMs(name) {
  /* 只读查询：没有战绩就别建空条目，免得 site-health.json 里堆一串 0 */
  var st = siteHealth()[name];
  if (!st) return 0;
  return Number(st.coolUntil) > Date.now() ? Number(st.coolUntil) - Date.now() : 0;
}
function siteMarkTimeout(name, ms) {
  var st = siteStat(name);
  st.failN = (st.failN || 0) + 1;
  st.lastMs = ms;
  st.bad = (st.bad || 0) + 1;
  var limit = (st.cands || 0) >= SITE_RICH_YIELD ? SITE_BAD_LIMIT_RICH : SITE_BAD_LIMIT_DEFAULT;
  if (st.bad >= limit) {
    st.coolMs = Math.min(SITE_COOL_MAX_MS, Math.max(SITE_COOL_BASE_MS, (st.coolMs || 0) * 2));
    st.coolUntil = Date.now() + st.coolMs;
    st.bad = 0;
    audit('SITE_COOL', '站点 ' + name + ' 连续 ' + limit + ' 次等满预算仍零产出，冷却 '
      + Math.round(st.coolMs / 60000) + ' 分钟（累计产出 ' + (st.cands || 0) + ' 条，能出结果时会自动恢复）', { site: name });
    /* 进入冷却属于关键状态，跳过节流立刻落盘，保证重启后仍然认得 */
    siteHealthSave(true);
    return;
  }
  siteHealthSave();
}
function siteMarkOk(name, n, ms) {
  var st = siteStat(name);
  st.okN = (st.okN || 0) + 1;
  st.cands = (st.cands || 0) + (Number(n) || 0);
  st.lastOkAt = Date.now();
  st.lastMs = ms;
  /* 能连通、能返回，就不算坏站：前科一笔勾销，冷却时长也重置 */
  st.bad = 0; st.coolMs = 0; st.coolUntil = 0;
  siteHealthSave();
}
/** 单站预算：资源站一律给到 45 秒（并行跑，整轮上限由调用方 cap 控制）。
 *  fair 表示这一轮到底给没给够——只有给够了还零产出，才算「白等」，才进熔断计数。
 *  日常巡检把整轮压到 4 秒那种，超时是预算不够，不能冤枉站点。 */
function siteBudgetOf(s, capMs) {
  var tier = SITE_SLOW_BUDGET_MS;
  var cap = Math.max(1000, Number(capMs) || SITE_SLOW_BUDGET_MS);
  return { ms: Math.min(cap, tier), tier: tier, fair: cap >= tier };
}

function searchAllSites(kw, sink, budgetMs) {
  var q = str(kw).trim();
  if (!q) return Promise.resolve([]);
  var allSites = enabledSites();
  if (!allSites.length) return Promise.resolve([]);
  /* 冷却中的站点这轮先不跑，到点自动放出来试探一次 */
  var cooling = [];
  var sites = allSites.filter(function (s) {
    var left = siteCoolingMs(s.name);
    if (left > 0) { cooling.push({ name: s.name, remainMs: left }); return false; }
    return true;
  });
  SITE_COOLING_SNAPSHOT = cooling;
  var anyTimeout = false;   /* v0.29.17：本轮是否有站点吃到预算仍没结果，用来告诉前端还需补拉 */
  if (!sites.length) return Promise.resolve([]);
  var hit = SITE_CACHE[q];
  var perSiteMs = Math.max(1000, Math.min(45000, Number(budgetMs) || 45000));
  /* v0.23.4 P1（WorkBuddy 复审）：长预算（needFull/首补）无条件绕缓存重搜。
   * 旧条件只挡「完全空缓存」，漏了「部分站点超时」：SeedHub 超时返回空但快站有结果，
   * merged 非空 → 缓存命中 → 45s 重搜被短路，慢站永远补不回来。首补本来就要等慢站，
   * 绕缓存代价可接受；短预算（日常巡检）仍吃 10 分钟缓存。 */
  if (hit && perSiteMs <= 20000 && (Date.now() - hit.at) < SITE_CACHE_TTL_MS) {
    if (sink && hit.data) Array.prototype.push.apply(sink, hit.data);
    return Promise.resolve(hit.data);
  }
  /* v0.29.17：同关键词已有一轮站点搜索在后台跑（上一次请求超时返回后它不会停），
     补拉直接等它，不再重复打站点；等不到就退回缓存里已有的部分。 */
  var flight = SITE_INFLIGHT[q];
  if (flight) {
    return withTimeout(flight, perSiteMs, null).then(function (w) {
      var cachedNow = (SITE_CACHE[q] && SITE_CACHE[q].data) || [];
      var list = w.timedOut ? cachedNow : (w.value || []);
      if (sink && list.length) Array.prototype.push.apply(sink, list);
      return list;
    });
  }

  /* sink：边跑边把每个站点的结果推进去。recall 侧超时降级时读这个快照，
   * 这样慢站点（SeedHub 40s）不会把已经到手的快站点结果（教父 0.8s）一起拖进黑洞。 */
  var searchP = Promise.all(sites.map(function (s) {
    var sb = siteBudgetOf(s, perSiteMs);
    var siteMs = sb.ms;
    var t0 = Date.now();
    return withTimeout(Sites.searchSite(s, kw, {
      relayUrl: cfgGet('CINE_SITES_FETCHER_URL', Sites.DEFAULT_RELAY),
      onDrop: function (d) {
        audit('ED2K_DROP', '帧影 ed2k 丢弃：' + str(d && d.title) + '（' + str(d && d.reason) + '）', { siteId: (d && d.siteId) || s.id });
      }
    }), siteMs, []).then(function (w) {
      if (w.timedOut) {
        anyTimeout = true;
        /* 只有「给满 45 秒还没结果」才算白等；预算被压短的超时不记前科 */
        if (sb.fair) siteMarkTimeout(s.name, siteMs);
        audit('SITE_TIMEOUT', '站点搜索 ' + s.name + ' 超预算 ' + siteMs + 'ms（等满仍无结果）', { siteId: s.id, siteTimedOut: true, budgetFair: sb.fair });
        return [];
      }
      var r = w.value;
      /* v0.27.30：适配器自动登录换了新 Cookie 就当场回写站点配置 */
      if (r && r.cookie) persistSiteCookie(s.id, r.cookie);
      var detail = r && r.ok ? (r.candidates.length + ' 条') : ((r && (r.blocked === 'cloudflare' ? 'CF人机验证拦截' : (r.error || r.detail || '未命中'))) || '未命中');
      audit('SITE_SEARCH', '站点搜索 ' + s.name + ' → ' + detail, { siteId: s.id });
      var list = ((r && r.ok && r.candidates) || []).map(function (c) {
        /* v0.27.0（P0-3）：站点候选的 resolution 原来是硬编码空串，导致标题里明明写着
         * 4K/2160p，到候选层却判不出清晰度 —— 非4K硬闸会把真4K一并误伤。
         * 这里用盘搜同一套 resolutionOf 从标题抽，站点没标签就不是「无标签」而是「未抽取」。 */
        var resTxt = str(c && (c.title || c.name || ''));
        var resVal = str(c && c.resolution) || Pansou.resolutionOf(resTxt);
        return Object.assign({ postedAt: '', sizeGB: 0, resolution: '', tags: [], relevance: 2, altDrives: 0 }, c,
          { password: str(c.password || c.passcode || ''), source: '站点:' + s.name, resolution: resVal });
      });
      /* 能连通就算好站（哪怕这次 0 条），清掉超时前科 */
      siteMarkOk(s.name, list.length, Date.now() - t0);
      if (sink) Array.prototype.push.apply(sink, list);
      return list;
    }).catch(function (e) {
      audit('SITE_SEARCH_FAIL', '站点搜索 ' + s.name + ' 失败：' + str(e && e.message || e), { siteId: s.id });
      return [];
    });
  })).then(function (arrs) {
    var merged = arrs.reduce(function (a, b) { return a.concat(b); }, []);
    SITE_CACHE[q] = { at: Date.now(), data: merged };
    try { merged.siteTimedOut = anyTimeout; } catch (e) {}
    return merged;
  });
  SITE_INFLIGHT[q] = searchP;
  searchP.then(function () { delete SITE_INFLIGHT[q]; }, function () { delete SITE_INFLIGHT[q]; });
  return searchP;
}

/** 给 promise 套一个硬超时：到期就用 fallback 先返回，原请求在后台自然结束。
 *  用途：站点抓取（尤其 SeedHub 四步链）可能慢到一两分钟，不能让它拖死整个搜索。 */
function withTimeout(p, ms, fallback) {
  return new Promise(function (resolve) {
    var settled = false;
    var t = setTimeout(function () {
      if (settled) return;
      settled = true;
      resolve({ value: fallback, timedOut: true });
    }, ms);
    p.then(function (v) {
      if (settled) return;
      settled = true; clearTimeout(t);
      resolve({ value: v, timedOut: false });
    }, function () {
      if (settled) return;
      settled = true; clearTimeout(t);
      resolve({ value: fallback, timedOut: false });
    });
  });
}

/** 统一召回入口：站点（第一搜索对象）+ 盘搜。站点命中排在最前。
 *  v0.21.7 两处改动：
 *  1) 两路**并行**（原来串行：盘搜跑完才去抓站点）；
 *  2) 站点预算**动态**——盘搜已经有一堆候选时只给 8s（教父站够用，SeedHub 直接放弃），
 *     盘搜空的冷门片才给 45s 死等 SeedHub。热片 10 秒内出结果，冷门片最坏 ~50s 但有东西。
 */
/* v0.27.30：专用档（ui=adult / CINE_ADULT_CMS_SOURCES）已整体删除，全站统一一种模式。
 * 成人内容仍然默认挡在外面——判定只做标题关键词，宁可漏挡也不误杀正常片名。 */
var ADULT_RE = /(?:成人|成人版|无码|无修正|有码|AV女优|AV\b|里番|里番合集|触手|中出|内射|颜射|乱交|群交|淫|骚|裸|肉番|H漫|H动画|十八禁|18禁|十八\+|18\+|R18|露点|不雅|私拍|偷拍|成人动漫|成人动画)/i;
function isAdultCand(c) {
  if (!c) return false;
  var s = str(c.title || c.name || '') + ' ' + str(c.dir || '') + ' ' + str(c.tags || '');
  return ADULT_RE.test(s);
}
function filterByUiMode(list) {
  if (!Array.isArray(list)) return list;
  return list.filter(function (c) { return !isAdultCand(c); });
}

/* v0.27.47（Libin 口径）：全站资源只认 115 / 磁力 / 夸克。
 * v0.31.0（Libin 2026-12-14 口径）：电驴 ed2k 提为一等通道（与磁力同级，都走 115 离线）；
 * 其余盘（阿里、百度、光鸭…）在召回合并层统一剔掉，不进候选、不进罗盘、不进订阅选源；
 * 站点层 sites.js 也做了同名过滤，两边一致。盘名缺失时按链接域名兜底判，判不出来就丢。 */
var DRIVE_ALLOW = { '115': 1, 'magnet': 1, 'ed2k': 1, 'quark': 1 };
function normalizeDriveOf(c) {
  var d = str(c && (c.drive || c.brand || c.driveLabel)).toLowerCase().trim();
  if (DRIVE_ALLOW[d]) return d;
  if (/^115/.test(d)) return '115';
  if (/magnet/.test(d)) return 'magnet';
  if (/ed2k/.test(d)) return 'ed2k';
  if (/quark/.test(d)) return 'quark';
  var u2 = str(c && c.url);
  if (/^magnet:/i.test(u2)) return 'magnet';
  if (/^ed2k:\/\//i.test(u2)) return 'ed2k';
  if (/^https?:\/\/(?:www\.)?(?:115|115cdn)\.com\/s\//i.test(u2)) return '115';
  if (/^https?:\/\/pan\.quark\.cn\/s\//i.test(u2)) return 'quark';
  return '';
}
function filterByDrive(list) {
  if (!Array.isArray(list)) return list;
  var kept = [];
  list.forEach(function (c) {
    if (!c) return;
    var d = normalizeDriveOf(c);
    if (!d) return;
    if (!DRIVE_ALLOW[str(c.drive).toLowerCase()]) c.drive = d;
    kept.push(c);
  });
  return kept;
}

/* v0.27.36：站点给的磁力常常把体积写在标题里（「…（47.09G） 做种0」），
 * 之前只把体积拼进标题展示、没有回填 sizeGB，前端徽标就空着。
 * 这里只做「标题里确实写了体积」的回填，不猜；真实体积仍由 /api/magnet/size 实测。 */
function fillMagnetSizeFromTitle(list) {
  (Array.isArray(list) ? list : []).forEach(function (c) {
    if (!c || Number(c.sizeGB) > 0) return;
    var bytes = Pansou.parseSizeBytes(c.title);
    if (!bytes) return;
    c.sizeBytes = bytes;
    c.sizeGB = Math.round(bytes / 1073741824 * 10) / 10;
    c.sizeFrom = 'title';
  });
  return list;
}

/* v0.30.0（P2 · 选种看健康度）：站点把做种数写在标题里（「…（35.32G） 做种1」）。
 * Libin 定的规矩：0 做种的直接淘汰，优先做种/peer 多的。这里只淘汰「显式写了 0」的，
 * 没写做种数的一律保留——未知不等于死种，不能凭空砍候选。 */
function seedersOf(candidate) {
  var t = str(candidate && (candidate.title || candidate.name || ''));
  if (!t) return null;
  var m = /(?:做种数|做种|种子数|seeds?|seeders?|peers?)\s*[:：]?\s*(\d+)/i.exec(t);
  if (!m) return null;
  var n = Number(m[1]);
  return isFinite(n) ? n : null;
}
function seedGate(list) {
  var arr = Array.isArray(list) ? list : [];
  var out = [];
  var dropped = 0;
  arr.forEach(function (c) {
    if (!c) return;
    var n = seedersOf(c);
    if (n !== null) c.seeders = n;
    if (n === 0) { dropped++; return; }
    out.push(c);
  });
  return { list: out, dropped: dropped };
}

/* v0.31.26 P0：选源解释快照。只保存可解释字段，不保存完整分享链、提取码或凭据。 */
function recallExplainCandidate(c, extra) {
  c = c || {}; extra = extra || {};
  var ep = c.episode || {};
  return {
    title: str(c.title || c.name).slice(0, 180),
    drive: str(c.drive || c.brand), source: str(c.source || c.site).slice(0, 80),
    origin: str(c.origin), resolution: str(c.resolution),
    sizeGB: Number(c.probedGB || c.sizeGB || c.size || 0) || 0,
    bitrateMbps: Number(c.videoBitrateMbps || c.bitrateMbps || c.avgBitrateMbps || 0) || 0,
    episode: { season: Number(ep.season) || 0, from: Number(ep.from) || 0, to: Number(ep.to) || 0, total: Number(ep.total) || 0 },
    score: Number(c.score) || 0, rank: Number(c.rank) || 0,
    inputRank: Number(c.inputRank) || 0, rankDelta: Number(c.rankDelta) || 0,
    reasons: Array.isArray(c.reasons) ? c.reasons.slice(0, 16).map(function (x) { return str(x).slice(0, 120); }) : [],
    skipReason: str(extra.skipReason || c.skipReason).slice(0, 180),
    skipCode: str(extra.skipCode || c.skipCode),
    wouldRank: Number(extra.wouldRank || c.wouldRank) || 0
  };
}

function recallSnapshotId() {
  return Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
}

function saveRecallSnapshot(query, out) {
  var id = recallSnapshotId();
  var snap = {
    id: id, at: now(), keyword: str(query && query.kw).slice(0, 120),
    type: str(query && query.type), manual: query && (query.manual === true || str(query.manual) === '1'),
    kind: str(out && out.meta && out.meta.kind),
    selected: (out && out.candidates || []).slice(0, 40).map(function (c) { return recallExplainCandidate(c); }),
    skipped: (out && out.explainSkipped || []).slice(0, 160).map(function (c) { return recallExplainCandidate(c, c); }),
    stats: out && out.stats ? { byDrive: out.stats.byDrive, keptTotal: out.stats.keptTotal, dropped: out.stats.dropped } : {},
    meta: out && out.meta ? { sortExplain: str(out.meta.sortExplain), brandPolicy: str(out.meta.brandPolicy), version: str(out.meta.version) } : {}
  };
  return mutateState(function (st) {
    st.recallSnapshots = Array.isArray(st.recallSnapshots) ? st.recallSnapshots : [];
    st.recallSnapshots.unshift(snap);
    if (st.recallSnapshots.length > 30) st.recallSnapshots.length = 30;
    return id;
  }).catch(function (e) {
    audit('RECALL_SNAPSHOT_ERR', '候选解释快照保存失败：' + str(e && e.message || e).slice(0, 120), { keyword: str(query && query.kw).slice(0, 80) });
    return id;
  });
}

function recallAll(query) {
  var kw = String((query && query.kw) || '');

  /* v0.31.0（Libin 2026-12-14 口径）：电影与电视剧分开，通道按类型收窄。
   * 具体规则见模块级 brandPolicyFor()。 */
  query = query || {};
  var policyBrands = brandPolicyFor(query);
  var explainSkipped = [];
  function rememberSkipped(list, reason, code) {
    (Array.isArray(list) ? list : []).forEach(function (c) {
      if (!c || explainSkipped.length >= 160) return;
      var x = recallExplainCandidate(c, { skipReason: reason, skipCode: code });
      explainSkipped.push(x);
    });
  }

  /* v0.31.0：给每条候选打来源标记，供界面「全部 / 资源站 / QQ / 海搜 / 盘搜」分列。
   * 以前只能靠 source 字符串前缀猜，QQ 与盘搜插件名混在一起会分错列。 */
  function tagOrigin(list) {
    (Array.isArray(list) ? list : []).forEach(function (c) {
      if (!c) return;
      if (c.origin) return;
      var src = str(c.source);
      if (c._qq || /^QQ群$/.test(src)) c.origin = 'qq';
      else if (/^站点[:：]/.test(src)) c.origin = 'site';
      else if (/^海搜/.test(src)) c.origin = 'haisou';
      else c.origin = 'pansou';
      c.originLabel = { qq: 'QQ群', site: '资源站', haisou: '海搜', pansou: '盘搜' }[c.origin] || '盘搜';
    });
    return list;
  }

  /* v0.23：盘搜已丰富（>=6 条）时，站点只做补漏，4s 足够快站；慢站不再把整体拖到 12s。
     站点结果走 siteSink 增量降级，超时也能拿到已到手的部分。 */
  var RICH_SITE_BUDGET_MS = 4000;
  var THIN_SITE_BUDGET_MS = 45000;  // 盘搜空：只能靠站点，给足时间（SeedHub 全链约 40s）
  var RICH_THRESHOLD = 6;           // 盘搜候选数达到多少算"丰富"（实测热片常只回 9 条，门槛别设太高）
  var pansouP = recallFromPansou(query).catch(function (e) {
    return { ok: false, error: str(e && e.message || e) || '盘搜异常', candidates: [], stats: null };
  });
  var siteSink = [];                 // 已完成站点的即时快照（超时降级时用）
  var sitesP = searchAllSites(kw, siteSink, Number(query.siteBudgetMs) || (query.waitSites ? THIN_SITE_BUDGET_MS : 45000));   // 立刻开跑，与盘搜并行
  /* v0.31.0：海搜独立成一列。以前只在作品级 acquire 里「盘搜稀薄才兜底」，
   * 罗盘/看资源永远看不到海搜结果。现在 UI 显式要（withHaisou=1）就并行拉一次。 */
  var haisouP = Promise.resolve(null);
  if (query && (query.withHaisou === true || str(query.withHaisou) === '1')) {
    var hsKey = str(loadState().config.CINE_HAISOU_KEY || '').trim();
    haisouP = hsKey
      ? Haisou.search(hsKey, kw, { pageSize: 20 }).catch(function (e) {
        return { ok: false, candidates: [], error: str(e && e.message || e) };
      })
      : Promise.resolve({ ok: false, candidates: [], error: '没有配置海搜 key' });
  }
  return pansouP.then(function (r) {
    r = r || { ok: false, error: '盘搜未返回', candidates: [], stats: null };
    var rich = ((r.candidates || []).length >= RICH_THRESHOLD);
    /* 后台落盘 waitSites 不赶时间，给足慢站点预算；前端搜索仍保持 4s 快响应。
     * v0.23.3：允许调用方传 siteBudgetMs（订阅召回分级预算：首补45s / 日常8-10s）。 */
    var explicitBudget = Number(query.siteBudgetMs) || 0;
    var budget = explicitBudget ? Math.max(1000, Math.min(60000, explicitBudget))
      : (query.waitSites ? THIN_SITE_BUDGET_MS : (rich ? RICH_SITE_BUDGET_MS : THIN_SITE_BUDGET_MS));
    return Promise.all([withTimeout(sitesP, budget, []), haisouP]).then(function (allRes) {
      var siteRes = allRes[0];
      var hsRes = allRes[1];
      /* 超时降级：用已到手的部分结果，别把快站点（教父 <1s）的结果一起扔掉 */
      var siteCands = siteRes.timedOut ? siteSink.slice() : (siteRes.value || []);
      var out = Object.assign({}, r, { ok: r.ok || siteCands.length > 0 });
      if (siteCands.length) {
        out.siteCandidates = siteCands;
        out.candidates = siteCands.concat((r && r.candidates) || []);
        if (out.stats) out.stats.siteHits = siteCands.length;
      } else if (out.stats) {
        out.stats.siteHits = 0;
      }
      if (siteRes.timedOut || (siteCands && siteCands.siteTimedOut)) {
        out.siteTimedOut = true;
        out.siteBudgetMs = budget;
        if (out.stats) out.stats.siteTimedOut = true;
      }
      /* v0.28.7 7A：这轮因为「连续零产出」被熔断跳过的站点，如实告诉前端，
       * 别让用户以为站点全都没资源。冷却到点会自己恢复。 */
      if (SITE_COOLING_SNAPSHOT.length) {
        out.siteCooling = SITE_COOLING_SNAPSHOT.map(function (x) {
          return { name: x.name, remainMin: Math.max(1, Math.round(x.remainMs / 60000)) };
        });
      }
      /* v0.27.37：资源罗盘也要吃 QQ 群已入库资源。
       * 之前 QQ 候选只在订阅巡检链路注入（deps.search），手动搜索 /api/recall 完全看不到，
       * 于是出现「群里 18:56 就有 115 链接、罗盘里一条都没有」。这里按片名匹配后置顶，
       * 仍走同一套成人过滤与体积回填；订阅链自己已置顶一次，所以只有显式 withQQ 才注入，避免重复。 */
      if (query && query.withQQ && kw) {
        var qqs = [];
        try { qqs = qqCandidatesFor({ title: kw, year: query.year }); } catch (e) { qqs = []; }
        if (query.brands) {
          var allowBrands = String(query.brands).split(',').filter(Boolean);
          qqs = qqs.filter(function (c) { return allowBrands.indexOf(str(c.drive)) >= 0; });
        }
        if (qqs.length) {
          var seenQQ = {};
          out.candidates = qqs.slice(0, 12).concat(out.candidates || []).filter(function (c) {
            var u = str(c && c.url);
            if (!u || seenQQ[u]) return false;
            seenQQ[u] = 1;
            return true;
          });
          out.qqHits = qqs.length;
          if (out.stats) out.stats.qqHits = qqs.length;
          audit('RECALL_QQ', '罗盘召回 ' + kw + '：QQ 群消息命中 ' + qqs.length + ' 条，已置顶（'
            + qqs.slice(0, 3).map(function (c) {
              return str(c.title).slice(0, 18) + '→' + String(c.url).replace(/^https?:\/\//, '').slice(0, 24);
            }).join('、') + '）', { kw: kw, qq: qqs.length });
        }
      }
      /* v0.31.0：海搜结果并入，单独标 origin=haisou，界面「海搜」列只显示它 */
      if (hsRes && Array.isArray(hsRes.candidates) && hsRes.candidates.length) {
        var seenHS = {};
        (out.candidates || []).forEach(function (c) { if (c && c.url) seenHS[c.url] = 1; });
        var addHS = hsRes.candidates.filter(function (c) { return c && c.url && !seenHS[c.url]; });
        addHS.forEach(function (c) { c.source = '海搜'; c.origin = 'haisou'; });
        out.haisou = { ok: !!(hsRes && hsRes.ok), added: addHS.length, error: (hsRes && hsRes.error) || '' };
        if (addHS.length) {
          out.candidates = (out.candidates || []).concat(addHS);
          try { audit('RECALL_HAISOU', '罗盘召回 ' + kw + '：海搜 +' + addHS.length + ' 条', { kw: kw }); } catch (e) {}
        }
      } else if (hsRes) {
        out.haisou = { ok: false, added: 0, error: (hsRes && hsRes.error) || '' };
      }
      /* v0.27.30：成人内容一律过滤（专用档已删除），并记录被挡条数 */
      var rawN = (out.candidates || []).length;
      rememberSkipped((out.candidates || []).filter(isAdultCand), '标题命中成人内容过滤规则', 'adult-filter');
      out.candidates = filterByUiMode(out.candidates || []);
      if (out.siteCandidates) out.siteCandidates = filterByUiMode(out.siteCandidates);
      if (out.stats) out.stats.adultHidden = Math.max(0, rawN - out.candidates.length);
      /* v0.27.47：只留 115 / 磁力 / 夸克，其余盘一律不进候选（含盘搜插件与 QQ 群来源）
       * v0.31.0：电驴进门；再按「电影/已完结剧/未完结剧」收窄通道（夸克只留给手动模式） */
      var rawDriveN = (out.candidates || []).length;
      rememberSkipped((out.candidates || []).filter(function (c) { return !normalizeDriveOf(c); }), '来源无法识别或不在影契支持范围', 'drive-filter');
      out.candidates = filterByDrive(out.candidates || []);
      if (out.siteCandidates) out.siteCandidates = filterByDrive(out.siteCandidates);
      if (out.stats) out.stats.driveHidden = Math.max(0, rawDriveN - out.candidates.length);
      var rawPolicyN = (out.candidates || []).length;
      if (policyBrands) {
        rememberSkipped((out.candidates || []).filter(function (c) { return policyBrands.indexOf(str(c.drive)) < 0; }),
          '当前自动模式不启用此来源（可切换手动模式查看）', 'brand-policy');
        out.candidates = out.candidates.filter(function (c) { return policyBrands.indexOf(str(c.drive)) >= 0; });
        if (out.siteCandidates) {
          out.siteCandidates = out.siteCandidates.filter(function (c) { return policyBrands.indexOf(str(c.drive)) >= 0; });
        }
        out.stats = Object.assign({}, out.stats || {}, {
          policyHidden: Math.max(0, rawPolicyN - out.candidates.length),
          policyBrands: policyBrands.slice()
        });
      }
      tagOrigin(out.candidates);
      if (out.siteCandidates) tagOrigin(out.siteCandidates);
      /* v0.27.36：磁力体积先吃标题里写明的数字（零网络开销），查不到的由前端再走 /api/magnet/size 实测 */
      fillMagnetSizeFromTitle(out.candidates);
      if (out.siteCandidates) fillMagnetSizeFromTitle(out.siteCandidates);
      /* v0.30.0（P2）：0 做种的磁力直接淘汰（只淘汰标题里明写「做种0」的） */
      rememberSkipped((out.candidates || []).filter(function (c) { return seedersOf(c) === 0; }),
        '磁力标题明确显示 0 做种，按健康度规则淘汰', 'zero-seeder');
      var seedGateMain = seedGate(out.candidates);
      if (seedGateMain.dropped) {
        out.candidates = seedGateMain.list;
        out.stats = Object.assign({}, out.stats || {}, {
          droppedNoSeeder: (Number((out.stats || {}).droppedNoSeeder) || 0) + seedGateMain.dropped
        });
      }
      if (out.siteCandidates) {
        var seedGateSite = seedGate(out.siteCandidates);
        if (seedGateSite.dropped) out.siteCandidates = seedGateSite.list;
      }
      /* v0.27.86：站点候选原先直接 concat 到最前面，绕过了盘搜的排序与 4K 过滤。
       * 结果就是「只要 4K」仍漏出 1080，而且「一键最佳」会先选中站点里的小体积片子，
       * 把后面 115 的 80G 4K 排在后面。这里把站点/QQ/盘搜合并后再走同一套 Logic.rank，
       * 品牌、4K、体积、去重和体积优先顺序全部统一。 */
      var finalLimit = Number(query.limit) > 0 ? Math.min(Number(query.limit), 100) : 40;
      var finalRanked = Logic.rank({ candidates: out.candidates || [], keyword: kw }, {
        keyword: kw,
        type: query.type || 'auto',
        brands: policyBrands || (query.brands ? String(query.brands).split(',').filter(Boolean) : null),
        minGB: Number(query.minGB) || 0,
        maxGB: Number(query.maxGB) || 0,
        res: query.res || '',
        limit: finalLimit
      });
      out.candidates = finalRanked.candidates;
      out.meta = Object.assign({}, out.meta || {}, finalRanked.meta);
      out.stats = Object.assign({}, out.stats || {}, finalRanked.stats);
      out.explainSkipped = explainSkipped.concat((finalRanked.droppedCandidates || []).map(function (c) {
        return recallExplainCandidate(c, c);
      })).slice(0, 160);
      if (out.siteCandidates) out.siteCandidates = filterByDrive(out.siteCandidates);
      return saveRecallSnapshot(query, out).then(function (snapshotId) {
        out.explain = { snapshotId: snapshotId, selectedCount: out.candidates.length, skippedCount: out.explainSkipped.length };
        audit('RECALL_EXPLAIN', '候选解释：' + kw + ' 选中 ' + out.candidates.length + ' 条，跳过 ' + out.explainSkipped.length + ' 条',
          { snapshotId: snapshotId, kind: out.meta && out.meta.kind, trigger: str(query && query.ui || 'search') });
        return out;
      });
    });
  });
}

/** 把真实召回的候选注入引擎上下文（覆盖 demo 假数据）。 */function mergeRecallContext(ctx, recall) {
  if (!recall || !Array.isArray(recall.candidates) || recall.candidates.length === 0) return ctx;
  ctx = ctx || {};
  ctx.results = {};
  ctx.resultsDefault = recall.candidates;
  ctx.recallMeta = {
    keyword: recall.keyword,
    counts: recall.stats && recall.stats.byDrive,
    returned: recall.candidates.length,
    upstream: recall.upstream && recall.upstream.url
  };
  return ctx;
}
function realProbe(cfg) {
  var o = openlistConfig(cfg);
  var ad = new OpenList.Adapter(o);
  return ad.probe().then(function (r) { LAST_PROBE = r; return r; });
}

/* OpenList 里实际挂载的存储（用于盘路径核对，只返回挂载名/驱动/状态） */
function realStorages(cfg) {
  var o = openlistConfig(cfg);
  var ad = new OpenList.Adapter(o);
  return ad.listStorages().then(function (r) {
    var arr = r.data && r.data.data && (r.data.data.content || r.data.data);
    if (!Array.isArray(arr)) arr = [];
    return {
      ok: r.status === 200 && r.data && r.data.code === 200,
      httpStatus: r.status,
      storages: arr.map(function (x) {
        return {
          mountPath: x.mount_path || '', driver: x.driver || '',
          status: x.status || '', disabled: !!x.disabled
        };
      })
    };
  });
}

/* 同步配置摘要：给 /api/adapters 与 execute() 用，不发起网络请求。 */
function configSummary(cfg) {
  var o = openlistConfig(cfg);
  var last = LAST_PROBE;
  var out = {
    executor: 'OpenList',
    baseUrl: o.baseUrl,
    tokenPresent: !!o.token,
    service: last ? last.service : { reachable: null, detail: '尚未执行连接测试' },
    drives: {},
    credentials: {
      pan115: 'managed-by-openlist', quark: 'managed-by-openlist'
    },
    realTransferReady: false,
    probedAt: last ? last.probedAt : null,
    probedBaseUrl: last ? last.baseUrl : null
  };
  Object.keys(o.paths).forEach(function (k) {
    var d = last && last.baseUrl === o.baseUrl && last.drives && last.drives[k];
    out.drives[k] = d || {
      status: 'unprobed', path: o.paths[k], via: 'OpenList',
      detail: '点「连接测试」由 OpenList 真实列目录确认'
    };
  });
  out.note = !o.token
    ? '未配置 OpenList API Token：当前为离线编排推演（simulation），只生成指令、不下发，未产生任何真实落盘动作'
    : (last && last.service && last.service.reachable ? 'OpenList 服务可达；' : '')
      + '当前为离线编排推演（simulation）：只生成将下发的指令，未产生任何真实落盘动作';
  return out;
}

/* ------------------------------------------------------- 通知发送器 */
/* 从 state.patrol.notify 读当前渠道与凭据；凭据不出服务端、不进审计正文。 */
function sendNotify(title, content, category) {
  /* v0.31.38：所有自动推送统一过策略闸。未标 landed/manual 的调用只审计、不发送，
   * 包括巡检摘要、任务事件、自动档结果、综艺待补和部署提醒。 */
  if (!NotifyPolicy.allowed(category)) {
    try {
      audit('NOTIFY_MUTED', '推送策略抑制（只推落盘成功/需人工干预）：' + str(title).slice(0, 60),
        { category: str(category || 'unclassified') });
    } catch (ePolicy) {}
    return Promise.resolve({ ok: true, skipped: 'policy' });
  }
  var st = loadState();
  var cfg = Patrol.validate(st.patrol).cfg.notify || {};
  return Notify.send(cfg.channel, cfg, title, content);
}

/* v0.31.8（Libin 2026-12-15：影契不停推消息）：同一条事件冷却期内只推一次。
 * key 由事件指纹生成——指纹变了（真出新情况）立刻推，指纹不变（每轮都一样）只留审计。 */
function sendNotifyOnce(key, title, content, cooldownMs, category) {
  if (!NotifyPolicy.allowed(category, key)) {
    try {
      audit('NOTIFY_MUTED', '推送策略抑制（只推落盘成功/需人工干预）：' + str(title).slice(0, 60)
        + '（key=' + str(key).slice(0, 70) + '）', { category: str(category || 'unclassified') });
    } catch (ePolicy) {}
    return Promise.resolve({ ok: true, skipped: 'policy' });
  }
  if (!NotifyMemo.allow(key, cooldownMs)) {
    try { audit('NOTIFY_MUTED', '同事件冷却中，已抑制重复推送：' + str(title).slice(0, 40)
      + '（key=' + str(key).slice(0, 70) + '）', {}); } catch (eM) {}
    return Promise.resolve({ ok: true, skipped: 'duplicate' });
  }
  return Promise.resolve().then(function () {
    return sendNotify(title, content, NotifyPolicy.normalizeCategory(category, key));
  }).then(function (r) {
    /* Muse 2026-12-25：Notify.send 永不 reject，API 层失败以 ok:false 正常 resolve；
     * 旧逻辑只在 catch 里 forget，失败也占坑被当「已推过」抑制且无审计。 */
    if (r && r.ok) {
      try { audit('NOTIFY_SENT', '事件推送成功：' + str(title).slice(0, 60), { key: str(key).slice(0, 70) }); } catch (eA) {}
    } else {
      NotifyMemo.forget(key);
      try { audit('NOTIFY_FAIL', '事件推送失败：' + str(title).slice(0, 60) + '｜' + str((r && (r.detail || r.error)) || '').slice(0, 100), { key: str(key).slice(0, 70) }); } catch (eA2) {}
    }
    return r;
  }).catch(function (e) {
    NotifyMemo.forget(key);   /* 发送失败不占坑，下一轮还能重试 */
    try { audit('NOTIFY_FAIL', '事件推送异常：' + str(title).slice(0, 60) + '｜' + str(e && e.message || e).slice(0, 100), { key: str(key).slice(0, 70) }); } catch (eA3) {}
    return { ok: false, error: str(e && e.message || e) };
  });
}

/* Muse 2026-12-25 二期：必须人介入事件推送 + 115 熔断冷却。
 * 四类事件（QQ 需扫码 / DRIVE_DOWN / 补搬放弃 / 115 AUTH 失效）走 sendNotifyOnce，
 * 标题与存成功回执区分（⚠️影契需要处理），同事件 24 小时冷却防刷 Server酱额度（5 条/天）。
 * 不恢复巡检汇总推送（dailyDigest 保持现状）。 */
function notifyHumanNeeded(key, title, body) {
  try { audit('HUMAN_ALERT', '需要人工处理：' + str(title).slice(0, 80), { key: str(key).slice(0, 70) }); } catch (e) {}
  return sendNotifyOnce('human|' + key, '⚠️影契需要处理 · ' + title, body, 24 * 3600 * 1000, 'manual')
    .catch(function () {});
}

/* 115 熔断冷却：RATE_LIMITED 停投 30 分钟、AUTH 停投 2 小时，持久化到 state.pan115Cooldown。
 * 只拦 115 投递（save/index 钩子），不拦夸克/QQ 入库/巡检记账；任务留在缺集账本，
 * 到期自动恢复。AUTH 冷却可被冷却设置之后更新的 115 凭据解除（重新扫码即恢复，
 * 不挡 12-26 10:00 光阴之外更新）。 */
var PAN115_CD_CACHE = null; /* null=未从 state 加载 */
function pan115CooldownLoad() {
  if (PAN115_CD_CACHE !== null) return PAN115_CD_CACHE;
  try { PAN115_CD_CACHE = loadState().pan115Cooldown || {}; }
  catch (e) { PAN115_CD_CACHE = {}; }
  return PAN115_CD_CACHE;
}
function pan115CredUpdatedAt() {
  try {
    var rec = credentialStore().get('115');
    return rec ? str(rec.updatedAt) : '';
  } catch (e) { return ''; }
}
function pan115CooldownPersist(cd) {
  PAN115_CD_CACHE = cd || {};
  mutateState(function (st) {
    if (cd && cd.until) st.pan115Cooldown = cd; else delete st.pan115Cooldown;
  }).catch(function () {});
}
function pan115CooldownCheck() {
  var cd = pan115CooldownLoad();
  if (!cd || !cd.until) return null;
  var d = Resilience.cooldownDecision(cd, Date.now(),
    str(cd.code) === 'AUTH' ? pan115CredUpdatedAt() : '');
  if (d.active) return d;
  /* 到期/凭据更新解除：审计 + 清持久化，只发生一次（缓存已清） */
  audit('PAN115_COOLDOWN_END', '115 通道冷却结束（' + str(cd.code) + '，'
    + (d.clearedByCredential ? '凭据已更新解除' : '到期自动恢复') + '），恢复 115 投递', {});
  pan115CooldownPersist(null);
  return null;
}
function notePan115Failure(code, message) {
  code = str(code);
  if (!Resilience.shouldCooldown(code, message)) return;
  var nowMs = Date.now();
  var cur = pan115CooldownCheck();
  /* 已在同级/更长冷却中不延长、不重复审计推送（防一批失败刷屏） */
  if (cur && (str(cur.code) === code || str(cur.code) === 'AUTH')) return;
  var cd = {
    code: code, reason: str(message).slice(0, 160),
    setAt: nowMs, until: nowMs + Resilience.cooldownMsFor(code)
  };
  pan115CooldownPersist(cd);
  audit('PAN115_COOLDOWN', '115 通道熔断冷却：' + code + '，暂停 115 投递至 '
    + new Date(cd.until).toISOString() + '（夸克/QQ/巡检不受影响，任务保留到期自动恢复）'
    + (cd.reason ? '｜' + cd.reason.slice(0, 100) : ''), { code: code, until: cd.until });
  if (code === 'AUTH') {
    notifyHumanNeeded('pan115-auth', '115 登录失效',
      '115 凭据已失效（AUTH），影契已暂停 115 投递 2 小时防风控。\n'
      + '请重新扫码登录 115，凭据更新后冷却自动解除、积压任务自动补收。\n'
      + '夸克与 QQ 收件不受影响。');
  }
}
if (typeof Save.setPan115CooldownHooks === 'function') {
  Save.setPan115CooldownHooks({
    check: pan115CooldownCheck,
    onFailure: function (f) { notePan115Failure(f && f.code, f && f.message); }
  });
}
/* Muse 2026-12-25 二期：探盘（Probe.probeShare）115 限流/鉴权失效同样进熔断。
 * 只认明确信号（990001/登录超时/重新登录/频繁/429），分享失效/需提取码不误伤。 */
(function wrapProbeShare() {
  if (!Probe || typeof Probe.probeShare !== 'function' || Probe.probeShare.__phase2) return;
  var orig = Probe.probeShare;
  var wrapped = function (url, passcode, opts) {
    return orig(url, passcode, opts).then(function (r) {
      if (r && !r.ok && r.brand === '115') {
        var err = str(r.error);
        if (/990001|登录超时|重新登录|require login/i.test(err)) notePan115Failure('AUTH', err);
        else if (/频繁|too many|rate.?limit|\b429\b/i.test(err)) notePan115Failure('RATE_LIMITED', err);
      }
      return r;
    });
  };
  wrapped.__phase2 = true;
  Probe.probeShare = wrapped;
})();

/* 排播集日期门的可观测与等待提醒。以订阅、集号和排播日为稳定 key，
 * 每轮都审计事实，重复的等待状态只推一次冷却周期。 */
function notifyAirSourceWaits(results) {
  var waits = [];
  (Array.isArray(results) ? results : []).forEach(function (r) {
    (Array.isArray(r && r.waitForAir) ? r.waitForAir : []).forEach(function (m) {
      var line = str(r.title) + ' 第 ' + Number(m.episode) + ' 集（排播日 ' + str(m.airDate) + '）：'
        + '日期合格候选 ' + (Number(m.dateQualifiedCandidates) || 0)
        + '，实际命中目标集候选 ' + (Number(m.targetCandidateHits) || 0)
        + '，早于排播日跳过 ' + (Number(m.oldSourceSkipped) || 0)
        + '，来源时间不明跳过 ' + (Number(m.unknownDateSkipped) || 0)
        + '，文件更新时间早于排播日 ' + (Number(m.oldFileTimeSkipped) || 0)
        + '，整季清单未命中 ' + (Number(m.manifestRequiredSkipped) || 0)
        + '，QQ 群内分享时间证据 ' + (Number(m.qqShareTimeEvidence) || 0) + ' 条';
      audit('SUB_AIR_SOURCE', line, {
        id: r.id, episode: Number(m.episode), airDate: str(m.airDate),
        dateQualifiedCandidates: Number(m.dateQualifiedCandidates) || 0,
        targetCandidateHits: Number(m.targetCandidateHits) || 0,
        oldSourceSkipped: Number(m.oldSourceSkipped) || 0,
        unknownDateSkipped: Number(m.unknownDateSkipped) || 0,
        qqShareTimeEvidence: Number(m.qqShareTimeEvidence) || 0,
        oldFileTimeSkipped: Number(m.oldFileTimeSkipped) || 0,
        manifestRequiredSkipped: Number(m.manifestRequiredSkipped) || 0
      });
      if (m.waiting === true) waits.push({ id: r.id, title: r.title, info: m });
    });
  });
  waits.forEach(function (w) {
    var m = w.info || {}, today = m.currentDay === true;
    var title = today ? '影契 · 等待当天新源' : '影契 · 等待排播日来源';
    var lines = [str(w.title) + ' 第 ' + Number(m.episode) + ' 集，排播日 ' + str(m.airDate) + '。'];
    lines.push('本轮日期合格候选 ' + (Number(m.dateQualifiedCandidates) || 0)
      + ' 条，实际命中目标集候选 ' + (Number(m.targetCandidateHits) || 0) + ' 条。');
    lines.push('跳过早于排播日 ' + (Number(m.oldSourceSkipped) || 0)
      + ' 条，来源时间不明 ' + (Number(m.unknownDateSkipped) || 0) + ' 条'
      + '，文件更新时间早于排播日 ' + (Number(m.oldFileTimeSkipped) || 0) + ' 条'
      + '，整季清单未命中 ' + (Number(m.manifestRequiredSkipped) || 0) + ' 条。');
    if (Number(m.qqShareTimeEvidence) > 0) {
      lines.push('另记录 QQ 群内分享时间 ' + Number(m.qqShareTimeEvidence)
        + ' 条，该时间只说明群消息时间，不能证明文件发布时间。');
    }
    lines.push('目前没有候选实际命中目标集，影契继续等待来源，不会把旧资源当作新集。');
    sendNotifyOnce(Subs.airWaitKey(w.id, m.episode, m.airDate), title,
      lines.join('\n'), 6 * 3600 * 1000).catch(function () {});
  });
}

/* v0.21.2：通用配置读取。state.config > env > 默认值。 */
function cfgGet(key, def) {
  var cfg = loadState().config || {};
  var v = cfg[key];
  if (v === undefined || v === null || v === '') v = process.env[key];
  if (v === undefined || v === null || v === '') v = def;
  return v;
}

/* 夸克单文件容量上限（GB）。配置 > env > 默认 10；v0.29.12 起闸门对象是单个文件。 */
function quarkTaskMaxGB() {
  var cfg = loadState().config || {};
  var v = Number(cfg.CINE_QUARK_TASK_MAX_GB);
  if (!isFinite(v) || v <= 0) v = Number(process.env.CINE_QUARK_TASK_MAX_GB);
  if (!isFinite(v) || v <= 0) v = 10;
  return v;
}

/* v0.20.3：夸克任务被预检拦截时——审计 + 推送用户（渠道未配时只留审计，不报错）。
 * v0.21.3 语义修正：这是转存前的拦截（一个字节都没转），不是转一半再切断；
 * 兜底场景是探盘没拿到清单（如探盘失败）时由 quark 层兜住。 */
function notifyTaskCut(results) {
  (results || []).forEach(function (r) {
    if (!r || r.code !== 'TASK_TOO_LARGE') return;
    var brand = (r.link && r.link.brand) || '?';
    var gb = (r.message || '').match(/([\d.]+)GB/);
    var sizeTxt = gb ? gb[1] + 'GB' : '超大';
    audit('TASK_CUT', '夸克单文件容量预检拦截（未发起转存）：' + sizeTxt, { sink: r.sink });
    sendNotifyOnce('taskcut|' + brand + '|' + sizeTxt, '影契 · 夸克资源超限已跳过',
      '夸克里有单个文件 ' + sizeTxt + '，超过单文件上限，转存前已拒绝（未转存任何文件），缺集下轮自动换其他网盘源补。\n'
      + '（闸门只认单个文件大小，多集合计超上限不再拒。）\n'
      + '目标：' + (r.targetDir || '默认目录') + '\n'
      + '若确认就要这个源：把设置里的 CINE_QUARK_TASK_MAX_GB 调高后重试。', 12 * 3600 * 1000).catch(function () {});
  });
}

/* ------------------------------------- v0.17 追更订阅：辅助与巡检执行器 */
function cloneSimple(o) { return JSON.parse(JSON.stringify(o || {})); }

function cnAirDate(iso) {
  var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(str(iso));
  if (!m) return '';
  return Number(m[2]) + '月' + Number(m[3]) + '日';
}

/* v0.27.83（Libin 口径）：订阅卡上的“更新到哪”只显示真实排播事实：
 *   已完结 → 已更新完；
 *   有下一集档期 → 10月31日更新第17集；
 *   媒体网络没有可用的下一集 → 追更中，不再写“已追平”。 */
function nextAirAdvanceOk(s, n) {
  if (!n || !(Number(n.episode) > 0)) return false;
  var seasonNo = Number(n.season) || 0;
  var subSeason = Number(s && s.season) || 0;
  var haveEp = (s && Array.isArray(s.collected) && s.collected.length)
    ? Math.max.apply(null, s.collected) : 0;
  var authEp = Number(s && s.authorityTotal) || 0;
  /* 同一季里下一集不能落在已收/已播范围内，否则是档期和集数口径打架；
   * 换季的集号会重新从 1 开始，不能拿上一季的集号去比。 */
  if ((seasonNo <= 1 || seasonNo === subSeason) && Number(n.episode) <= Math.max(haveEp, authEp)) {
    return false;
  }
  return true;
}

/* v0.31.35：季完结等下一季 vs 季内等下一集。
 * 判定：零缺口 + seasonMap 各季集数之和 = plannedTotal = authorityTotal
 * （已播全部收齐且当前季已完）+ TMDB 未完结（Returning Series 等）。
 * 满足时是「等下一季」，不是「等下一集」；季内连载（authorityTotal < plannedTotal）仍等下一集。 */
function waitingNextSeason(s) {
  if (!s || s.tmdbEnded === true || str(s.status) === 'ended') return false;
  var gaps = Array.isArray(s.missingEpisodes) ? s.missingEpisodes.length : 0;
  if (!gaps && s.progress && Number(s.progress.gapCount) >= 0) gaps = Number(s.progress.gapCount) || 0;
  if (gaps > 0) return false;
  var map = Array.isArray(s.seasonMap) ? s.seasonMap.map(Number).filter(function (x) { return x > 0; }) : [];
  if (!map.length) return false;
  var mapSum = map.reduce(function (a, b) { return a + b; }, 0);
  var planned = Number(s.plannedTotal) || 0;
  var auth = Number(s.authorityTotal) || 0;
  var have = Array.isArray(s.collected) ? s.collected.length : 0;
  return planned > 0 && mapSum === planned && auth === planned && have >= planned;
}

function subscriptionUpdateLabel(s) {
  if (!s) return '追更中';
  /* v0.28.8（B 批）：综艺按「期」说实话——官方更新到第N期 / 还缺第M期 */
  var psVU = (s.platformSchedule || {});
  if (psVU.varietyMode && Number(psVU.periodLatest) > 0) {
    var uV = str(psVU.unit || '期');
    var pendV = Array.isArray(s.varietyPending) ? s.varietyPending : [];
    return '官方更新到第' + Number(psVU.periodLatest) + uV
      + (pendV.length ? (' · 待补第' + pendV[0] + uV) : (Number(s.varietyLanded) > 0 ? (' · 已落到第' + Number(s.varietyLanded) + uV) : ''));
  }
  var gaps = Array.isArray(s.missingEpisodes) ? s.missingEpisodes.length : 0;
  if (!gaps && s.progress && Number(s.progress.gapCount) >= 0) gaps = Number(s.progress.gapCount) || 0;
  if (s.tmdbEnded === true) return gaps > 0 ? '已完结' : '已更新完';
  if (str(s.status) === 'ended') return '已停更';
  if (waitingNextSeason(s)) return '等下一季';
  var n = Subs.effectiveNextAir(s);
  if (n && Number(n.episode) > 0) {
    var d = cnAirDate(n.airDate);
    if (d) {
      var seasonNo = Number(n.season) || 0;
      var subSeason = Number(s.season) || 0;
      /* v0.27.83：TMDB 的「下一集」如果并不比手上已收/已播更靠前，
       * 说明这条档期和这部戏的集数口径对不上，宁可不写日期，也不写「更新第11集」这种倒挂。 */
      if (!nextAirAdvanceOk(s, n)) return '追更中';
      var epTxt = (seasonNo > 1 && subSeason === 0)
        ? ('第' + seasonNo + '季第' + Number(n.episode) + '集')
        : ('第' + Number(n.episode) + '集');
      return d + '更新' + epTxt;
    }
  }
  return '追更中';
}

function subscriptionSearchPlan(s) {
  if (!s) return { mode: 'idle', label: '等待', detail: '' };
  var psVS = (s.platformSchedule || {});
  if (psVS.varietyMode && Number(psVS.periodLatest) > 0) {
    var uS = str(psVS.unit || '期');
    var pendS = Array.isArray(s.varietyPending) ? s.varietyPending : [];
    if (str(s.status) === 'paused') return { mode: 'idle', label: '已暂停', detail: '按期对账也停' };
    if (!pendS.length) return { mode: 'wait', label: '等新' + uS, detail: '官方最新第' + Number(psVS.periodLatest) + uS + '已收到，出新' + uS + '再来' };
    if (s.varietyAutoSearch === true) {
      return { mode: 'search', label: '按' + uS + '补搜', detail: '缺 ' + pendS.length + ' ' + uS + '（第' + pendS[0] + uS + '起）' };
    }
    /* 综艺默认不自动下：期与集号对不上，硬搜会下错集；给用户一个明确的「手动补」入口 */
    return { mode: 'wait', label: '待手动补' + uS, detail: '缺第' + pendS[0] + uS + '：综艺按期对账，自动搜索默认关闭' };
  }
  var gaps = Array.isArray(s.missingEpisodes) ? s.missingEpisodes.length : 0;
  if (!gaps && s.progress && Number(s.progress.gapCount) >= 0) gaps = Number(s.progress.gapCount) || 0;
  if (str(s.status) === 'paused') return { mode: 'idle', label: '已暂停', detail: '不搜资源，恢复后再继续' };
  if (str(s.status) === 'ended') return { mode: 'idle', label: '已停更', detail: '不再搜资源' };
  if (str(s.status) === 'manual') return { mode: 'idle', label: '待确认', detail: '等你确认资源后再说' };
  if (s.tmdbEnded === true) {
    return gaps > 0
      ? { mode: 'search', label: '现在继续搜', detail: '已完结，还缺 ' + gaps + ' 集' }
      : { mode: 'idle', label: '已完结', detail: '不再搜资源' };
  }
  /* 已经播出的缺口优先：只要还缺集，就不该等下一集。 */
  if (gaps > 0) return { mode: 'search', label: '现在继续搜', detail: '还缺 ' + gaps + ' 集，下一轮继续补' };
  if (waitingNextSeason(s)) return { mode: 'wait', label: '等下一季', detail: '本季已齐，下一季未开播' };
  var n = Subs.effectiveNextAir(s);
  if (n && Number(n.episode) > 0) {
    var seasonNo = Number(n.season) || 0;
    var subSeason = Number(s.season) || 0;
    var epTxt = (seasonNo > 1 && subSeason === 0)
      ? ('第' + seasonNo + '季第' + Number(n.episode) + '集')
      : ('第' + Number(n.episode) + '集');
    var stamp = cnAirDate(n.airDate);
    var hm = str(n.airTime).match(/(\d{1,2}):(\d{2})/);
    var timeTxt = hm ? (String(Number(hm[1])).padStart(2, '0') + ':' + hm[2]) : '';
    var at = Date.parse(str(n.airDate) + 'T' + (timeTxt || '18:00') + ':00');
    if (isFinite(at) && at <= Date.now()) {
      return { mode: 'search', label: '档期已到，下一轮搜', detail: epTxt + '已到播出时间' };
    }
    return {
      mode: 'wait', label: '等更新后再搜',
      detail: '当前没有缺口'
    };
  }
  return {
    mode: 'wait', label: '等下一集档期',
    detail: '当前没有缺口，媒体网络暂无下集时间'
  };
}

/* v0.27.61（Libin 口径）：巡检频率只留「全局一套」，不再有每剧单独的频率设置。
 * metaIntervalMin —— 多久查一次元数据（TMDB/豆瓣已播集数 + 回读盘上实收）；
 * searchIntervalMin —— 有缺口时最快多久真正搜一次资源（0 = 只查不搜）；
 * searchWindowStart / End —— 允许搜资源的时段（北京时间），支持跨零点，'24:00' = 到当天结束。
 * 三件事分开的意义：追平的剧按元数据间隔只看一眼元数据；缺口出现后也要等「搜索间隔」
 * 和「搜索时段」都满足才动搜索，不会每轮把全网搜一遍，也不会半夜无谓地跑。 */
function hhmmToMin(s) {
  var m = /^(\d{2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return -1;
  var h = Number(m[1]), mi = Number(m[2]);
  if (h === 24 && mi === 0) return 1440;
  if (h > 23 || mi > 59) return -1;
  return h * 60 + mi;
}
function bjMinOfDay(ms) {
  var d = new Date(ms + 8 * 3600000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}
function inSearchWindow(pc, ms) {
  var a = hhmmToMin(pc.searchWindowStart), b = hhmmToMin(pc.searchWindowEnd);
  if (a < 0 || b < 0) return true;
  if (a === b) return true;
  var cur = bjMinOfDay(ms);
  return a < b ? (cur >= a && cur < b) : (cur >= a || cur < b);
}
function nextWindowOpenMs(pc, ms) {
  var a = hhmmToMin(pc.searchWindowStart);
  if (a < 0) return ms;
  var cur = bjMinOfDay(ms);
  var del = (cur < a) ? (a - cur) : (1440 - cur + a);
  return Math.floor(ms / 60000) * 60000 + del * 60000;
}
/** 只认一套全局节奏；老字段 sweepIntervalMin 当作 metaIntervalMin 的别名 */
function paceCfg(c) {
  c = c || {};
  var metaRaw = (c.metaIntervalMin !== undefined && c.metaIntervalMin !== null
      && String(c.metaIntervalMin).trim() !== '') ? Number(c.metaIntervalMin) : Number(c.sweepIntervalMin);
  var meta = (isFinite(metaRaw) && metaRaw > 0) ? Math.round(metaRaw) : 60;
  var searchRaw = (c.searchIntervalMin !== undefined && c.searchIntervalMin !== null
      && String(c.searchIntervalMin).trim() !== '') ? Number(c.searchIntervalMin) : 20;
  var search = (isFinite(searchRaw) && searchRaw >= 0) ? Math.round(searchRaw) : 20;
  return {
    metaIntervalMin: Math.max(5, Math.min(1440, meta)),
    searchIntervalMin: Math.max(0, Math.min(1440, search)),
    searchWindowStart: hhmmToMin(c.searchWindowStart) >= 0 ? String(c.searchWindowStart).trim() : '00:00',
    searchWindowEnd: hhmmToMin(c.searchWindowEnd) >= 0 ? String(c.searchWindowEnd).trim() : '24:00'
  };
}
/** 本轮能不能「搜资源」：先看搜索间隔，再看搜索时段；间隔设 0 时永远不允许并说明原因。
 *  v0.27.69（Libin 口径）：搜索倒计时按剧各记各的——传 sub 就用 sub.lastSearchAt，
 *  不传才退回全局 c.lastSearchAt（仅为兼容旧调用/界面展示）。 */
function searchGate(st, nowMs, sub) {
  var pc = paceCfg(st && st.subscriptionConfig);
  var c = (st && st.subscriptionConfig) || {};
  if (pc.searchIntervalMin === 0) {
    return { ok: false, nextAt: 0, reason: '自动搜索已关闭（搜索间隔 0），只查元数据' };
  }
  if (!inSearchWindow(pc, nowMs)) {
    return { ok: false, nextAt: nextWindowOpenMs(pc, nowMs),
      reason: '不在允许搜索的时段（' + pc.searchWindowStart + '–' + pc.searchWindowEnd + '）' };
  }
  var last = sub
    ? (Date.parse(String(sub.lastSearchAt || '')) || 0)
    : (Date.parse(String(c.lastSearchAt || '')) || 0);
  /* v0.27.71：新集首搜没命中 → 20 分钟后单独放行一次，优先于全局搜索间隔。
   * 放行后立刻清掉，下一次仍按 lastSearchAt + searchIntervalMin。 */
  if (sub && sub.searchRetryAt) {
    var retryAt = Date.parse(String(sub.searchRetryAt)) || 0;
    if (retryAt && retryAt <= nowMs) {
      sub.searchRetryAt = '';
      return { ok: true, nextAt: nowMs, reason: '新集首搜未命中，20 分钟重试' };
    }
    if (retryAt > nowMs) {
      return { ok: false, nextAt: retryAt, reason: '新集 20 分钟重试未到' };
    }
  }
  var adaptiveAt = sub ? (Date.parse(String(sub.searchNextAt || '')) || 0) : 0;
  if (adaptiveAt > nowMs) {
    return { ok: false, nextAt: adaptiveAt,
      reason: '自适应搜索退避未到（' + (sub.lastSearchOutcome || '等待下轮核验') + '）' };
  }
  if (adaptiveAt > 0 && adaptiveAt <= nowMs) {
    return { ok: true, nextAt: nowMs, reason: '自适应搜索间隔已到' };
  }
  if (last) {
    var due = last + pc.searchIntervalMin * 60000;
    if (due > nowMs) {
      return { ok: false, nextAt: due, reason: '距本剧上次搜索不满 ' + pc.searchIntervalMin + ' 分钟' };
    }
  }
  return { ok: true, nextAt: nowMs };
}

/* v0.27.71：官方排档期快查是否到点。窗口内 10 分钟一次，窗口外 60 分钟一次。 */
function platformQuickDue(sub, nowMs) {
  var ps = (sub && sub.platformSchedule) || null;
  if (!ps || (!ps.url && !ps.platform)) return false;
  var d = new Date(Number(nowMs) + 8 * 3600 * 1000);
  var hhmm = ('0' + d.getUTCHours()).slice(-2) + ':' + ('0' + d.getUTCMinutes()).slice(-2);
  var quick = (hhmm >= '09:50' && hhmm <= '11:10') || (hhmm >= '17:50' && hhmm <= '20:10');
  var gap = quick ? 10 * 60000 : 60 * 60000;
  var at = Date.parse(String(ps.at || '')) || 0;
  return !at || nowMs - at >= gap;
}

/* 下一轮自动检查的真实时刻：有明确档期就等档期；无档期就按全局档期检查间隔。 */
function nextSubscriptionCheckAt(sub, nowMs, metaMs) {
  var iv = Number(metaMs) > 0 ? Number(metaMs) : 60 * 60 * 1000;
  return Subs.nextCheckAt(sub, Number(nowMs) || Date.now(), iv);
}

/** 订阅配置对外只读视图：TMDB key 只回显是否已配置，绝不回显明文 */
function subscriptionCfgPublic(st) {
  var c = (st && st.subscriptionConfig) || {};
  var pc = paceCfg(c);
  var out = {
    enabled: c.enabled !== false,
    /* v0.27.85：排播档期优先；无档期按设置的小时间隔检查。sweepMode 仅保留兼容字段。 */
    sweepMode: c.sweepMode === 'daily' ? 'daily' : 'hourly',
    sweepIntervalMin: pc.metaIntervalMin,
    metaIntervalMin: pc.metaIntervalMin,
    searchIntervalMin: pc.searchIntervalMin,
    searchWindowStart: pc.searchWindowStart,
    searchWindowEnd: pc.searchWindowEnd,
    lastSearchAt: c.lastSearchAt || '',
    sweepHour: c.sweepHour || '07:00',
    autoStopOnEnded: c.autoStopOnEnded !== false,
    tmdbKeyPresent: !!str(c.tmdbKey || process.env.CINE_TMDB_KEY),
    tmdbProxy: c.tmdbProxy || Tmdb.DEFAULT_PROXY,
    version: Tmdb.VERSION + '/' + Subs.VERSION
  };
  if (!out.tmdbKeyPresent) {
    out.hint = '未配置 TMDB Key：完结识别将跳过并标「待确认」，不会误停追更';
  }
  return out;
}

function saveTargetDir(st) {
  st = st || loadState();
  var v = str((st.saveConfig || {}).targetDir);
  return v || str(Save.DEFAULT_TARGET_DIR);
}

function normalizedSaveTarget(v) {
  var t = Subs.cleanDirInput(v);
  if (!t || t.length > 200 || t.indexOf('..') >= 0) return '';
  return t;
}

function tmdbOpts(st) {
  var c = (st && st.subscriptionConfig) || {};
  return {
    apiKey: str(c.tmdbKey || process.env.CINE_TMDB_KEY).trim(),
    proxy: str(c.tmdbProxy || Tmdb.DEFAULT_PROXY).trim(),
    lang: 'zh-CN'
  };
}

/**
 * v0.27.1：只读对账用的目标层回读（模块作用域，供巡检 deps 与 /reconcile 端点共用）。
 * 只读目标层散集、不钻整包壳；壳内整包只做摘要，绝不进账。
 * 依赖全部是模块级工具，不依赖巡检内部的 deps —— 端点在巡检之外调用也不会踩空。
 */
/* ==================== v0.30.0（P0）· 对账直读 115 官方接口 ====================
 * 事故：OpenList 的 115 驱动只反映「经 OpenList 自己写入」的变更。影契直连 webapi 改名/移动、
 * 115 App 侧新增、磁力秒存——OpenList 一律看不见。实测同一时刻：115 官方 170 集 / OpenList 167 项 157 集，
 * 于是对账把「盘上明明有」的集算成缺口，用户看到的就是「缺几集，但网盘根本不缺」。
 * 结论：115 目标盘的对账以官方 /files 为准，OpenList 只在 115 凭据缺失或接口异常时兜底。
 */
var P115_CID_CACHE = Object.create(null);
var P115_CID_TTL_MS = 10 * 60 * 1000;
function p115Client() {
  var c = credentialsMap()['115'];
  if (!c) return null;
  try { return Pan115.createClient(c, { listLimit: 200 }); } catch (e) { return null; }
}
function p115ListAll(client, cid) {
  var out = [];
  function page(off) {
    return client.listPage(cid, off).then(function (res) {
      var items = Array.isArray(res && res.data) ? res.data : [];
      out = out.concat(items);
      if (items.length >= 200) return page(off + items.length);
      return out;
    });
  }
  return page(0);
}
function p115Entry(it) {
  var fid = str(it && (it.fid || it.file_id));
  var dcid = str(it && it.cid);
  return {
    name: str(it && it.n),
    isDir: !fid && !!dcid,
    cid: dcid,
    fid: fid,
    sizeBytes: Number(it && (it.s || it.size)) || 0
  };
}
function p115ResolveCid(client, segments) {
  var key = '/' + (segments || []).join('/');
  var hit = P115_CID_CACHE[key];
  if (hit && (Date.now() - hit.at) < P115_CID_TTL_MS) return Promise.resolve(hit.cid);
  var cid = '0';
  /* 逐级往下走（cid 需要逐级带入，递归写法容易丢中间态） */
  function walk(i, cur) {
    if (i >= segments.length) {
      P115_CID_CACHE[key] = { cid: cur, at: Date.now() };
      return Promise.resolve(cur);
    }
    var want = str(segments[i]);
    return p115ListAll(client, cur).then(function (items) {
      var found = '';
      items.some(function (it) {
        var e = p115Entry(it);
        if (e.isDir && e.name === want) { found = e.cid; return true; }
        return false;
      });
      if (!found) throw new Error('115 目录不存在：' + segments.slice(0, i + 1).join('/'));
      return walk(i + 1, found);
    });
  }
  return walk(0, cid);
}
/**
 * 与 openlistListDir 同形（{code:200,data:{content:[{name,is_dir,size}]}}），
 * 让 reconcile 原有纯计算逻辑一行不改地吃官方数据。
 * 包裹目录（115 磁力秒存建的「名字带视频扩展名」的目录）在这里**只读摊平**：
 * 把里层真视频当成目标层的文件报上去，不做任何写操作；真正搬迁由落盘回读的 unwrap 负责。
 */
function pan115ListDir(mountRoot, absPath) {
  var client = p115Client();
  if (!client) return Promise.reject(new Error('115 未登录'));
  var root = String(mountRoot || '').replace(/\/+$/, '');
  var p = String(absPath || '');
  if (root && p.indexOf(root) === 0) p = p.slice(root.length);
  var segs = p.split('/').map(function (s) { return s.trim(); }).filter(Boolean);
  var VIDEO_EXT = /\.(mkv|mp4|avi|mov|ts|m2ts|mts|iso|rmvb|rm|flv|wmv|m4v|webm|mpg|mpeg|vob|3gp|ogv|f4v|divx)$/i;
  return p115ResolveCid(client, segs).then(function (cid) {
    return p115ListAll(client, cid).then(function (items) {
      var entries = items.map(p115Entry).filter(function (e) { return e.name; });
      var content = entries.map(function (e) {
        return { name: e.name, is_dir: e.isDir, size: e.sizeBytes };
      });
      var wraps = entries.filter(function (e) { return e.isDir && VIDEO_EXT.test(e.name); });
      var seq = Promise.resolve();
      wraps.forEach(function (w) {
        seq = seq.then(function () {
          return p115ListAll(client, w.cid).then(function (inner) {
            inner.map(p115Entry).forEach(function (x) {
              if (x.isDir || !VIDEO_EXT.test(x.name)) return;
              content.push({ name: x.name, is_dir: false, size: x.sizeBytes, wrappedIn: w.name });
            });
          }).catch(function () { return null; });
        });
      });
      return seq.then(function () {
        return { code: 200, data: { content: content, wrappedDirs: wraps.map(function (w) { return w.name; }) } };
      });
    });
  });
}

function reconcileSourceLabel(sub) {
  var sink = str(sub && sub.principalSink);
  if (sink === '115' && p115Client()) return '目标层散集回读（115 官方 /files 接口，单层不递归；包裹目录只读摊平）';
  return '目标层散集回读（OpenList listDir，单层不递归）';
}

function parseEpForSub(sub) {
  var sm = sub && Array.isArray(sub.seasonMap) ? sub.seasonMap : null;
  return function (name, season) { return episodeFromName(name, season, sm); };
}
function reconcileTopRead(sub) {
  var oRc = openlistConfig(loadState().config);
  var rel = Subs.renderTarget(sub, 1);
  var others = otherTitleKeys(sub.id, rel);
  var sink = str(sub.principalSink);
  /* v0.31.17：历史订阅缺 principalSink 时固定回读 115。
   * lastSave.sink 可能记录夸克临时中转盘，不能据此把临时文件算成主盘已收。 */
  if (!sink) {
    sink = '115';
    audit('SUB_REC_SINK_FALLBACK', '对账兜底：' + str(sub.title) + ' 订阅记录缺 principalSink → 按 115 主盘回读', { id: sub.id });
  }
  var useVerify = (sink === '115' && str(oRc.verify115)) ? true : false;
  var root = useVerify ? str(oRc.verify115) : oRc.paths[sink];
  if (!root) return Promise.resolve({ ok: false, code: 0, message: '无挂载根（principalSink=' + sink + '）' });
  var abs = String(root).replace(/\/+$/, '') + '/' + String(rel).replace(/^\/+/, '');
  var listFn = function (p) { return openlistListDir(oRc.baseUrl, oRc.token, p); };
  /* v0.30.0（P0）：115 目标盘直读官方接口；只有 115 未登录/接口异常才回落 OpenList。
   * OpenList 看不见外部写入，用它对账会把「盘上有」的集算成缺口（仙逆 170 vs 157 的假缺集）。 */
  if (sink === '115' && p115Client()) {
    listFn = function (p) {
      return pan115ListDir(root, p).catch(function (e) {
        audit('RECONCILE_115_FALLBACK', '115 官方接口对账失败，回落 OpenList：'
          + str(e && e.message).slice(0, 160), { path: p });
        return openlistListDir(oRc.baseUrl, oRc.token, p);
      });
    };
  }
  var opts = { season: sub.season, excludeTitles: others, parseEp: parseEpForSub(sub), title: sub.title, aliases: [sub.originalTitle].concat(sub.aliases || []) };
  return Subs.readTopLevel(listFn, abs, opts).then(function (lv) {
    if (!lv.ok) return lv;
    if (!lv.dirs.length) { lv.shells = []; return lv; }
    return Subs.summarizeShells(listFn, abs, lv.dirs, opts).then(function (shells) {
      lv.shells = shells;
      return lv;
    });
  });
}

/**
 * v0.27.2（补跑规则）：巡检点「错过」必须补（实现与单测见 schedule.js）。
 * 旧逻辑只认 hhmm === sweepHour 这一分钟，服务在巡检点之后才启动（发布重启、断电、
 * 容器重启）就整天不巡检、也不做任何解释——实测 2026-11-20 10:19 重启后，
 * 07:00 的巡检点早已过去，光阴之外的 4K 阿里候选一直没人处理，用户看到的就是
 * 「规则允许却一动不动」。现在错过即补，claim 仍按「订阅+日期+时间点」去重。
 */
function sweepDueNow(decide, hhmm, globalHour) {
  return Schedule.sweepDueNow(decide, hhmm, globalHour);
}

/** 下次巡检时间（北京时间），给列表页/接口展示用 */
function nextSweepLocal(hhmm) {
  return Schedule.nextSweepLocal(hhmm);
}

/**
 * 跑一次订阅巡检。这是「执行层」：真实落盘，不做 simulation。
 * 流程：读订阅 → 逐条 inspectOne（召回/预检/完结）→ 把新集交给 Save.saveBatch
 *      → 回写 collected / 状态 → 写巡检记录 → 推通知
 */
var SWEEP_LOCK = false;
/* v0.28.3（第3批 3A/3B/3C）：巡检锁改单一入口 + 触发排队补跑。
 * 旧实现是纯布尔锁、5 处手工解锁；其中「无动作」「落盘异常」两处解锁发生在收尾
 * （通知推送、订阅历史落盘）之前，那段窗口里新一轮能开跑，两轮同时对账，可能重复转存。
 * 现在：
 *   · acquireSweep() 拿锁（带归属 id / 起始时间），releaseSweep(owner) 幂等且只释放自己的锁，
 *     释放点收敛到最外层 finally（整轮含收尾全部结束才放）；
 *   · 持锁超过 SWEEP_LOCK_TIMEOUT_MS 判为僵尸锁，自动放行并留审计，不再靠重启容器救；
 *   · 锁被占用时触发不丢弃：进 SWEEP_PENDING 排队，当前轮收尾后自动补跑一轮；
 *     同一时刻只留一个待跑请求，onlyIds 求并集、trigger 取高优先级；非手动补跑 10 分钟限流。 */
var SWEEP_OWNER = null;
var SWEEP_PENDING = null;
var SWEEP_LAST_DRAIN_AT = 0;
var SWEEP_LOCK_TIMEOUT_MS = 12 * 60 * 1000;
var SWEEP_DRAIN_MIN_GAP_MS = 10 * 60 * 1000;
var SWEEP_TRIGGER_RANK = {
  'manual-force': 50, 'manual-check': 40, 'patrol': 30, 'qq-event': 25,
  'air-due': 20, 'scheduled': 10, 'search-tick': 5, 'auto': 0
};
function sweepTriggerRank(t) {
  var k = str(t || 'auto');
  if (SWEEP_TRIGGER_RANK[k] !== undefined) return SWEEP_TRIGGER_RANK[k];
  return k.indexOf('manual') === 0 ? 45 : 0;
}
function sweepHeldFor() {
  if (!SWEEP_LOCK || !SWEEP_OWNER || !SWEEP_OWNER.startedAt) return 0;
  return Date.now() - SWEEP_OWNER.startedAt;
}
function sweepLockStale() {
  return SWEEP_LOCK && sweepHeldFor() > SWEEP_LOCK_TIMEOUT_MS;
}
function acquireSweep(opts) {
  opts = opts || {};
  if (SWEEP_LOCK && !sweepLockStale()) return null;
  if (SWEEP_LOCK) {
    audit('SUB_SWEEP_LOCK_TIMEOUT', '巡检锁已持有 ' + Math.round(sweepHeldFor() / 1000)
      + 's（超过 ' + Math.round(SWEEP_LOCK_TIMEOUT_MS / 1000) + 's），判为僵尸锁，强制放行',
      { owner: SWEEP_OWNER || null });
    SWEEP_LOCK = false;
    SWEEP_OWNER = null;
  }
  SWEEP_LOCK = true;
  SWEEP_OWNER = {
    id: 'swp_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    startedAt: Date.now(),
    trigger: str(opts.trigger || 'auto'),
    onlyIds: (Array.isArray(opts.onlyIds) && opts.onlyIds.length) ? opts.onlyIds.slice() : null,
    phase: 'started'
  };
  return SWEEP_OWNER;
}
function releaseSweep(owner, phase) {
  /* 只释放自己的锁：僵尸锁被旁人接管后，旧一轮收尾不许把新一轮的锁开掉 */
  if (owner && SWEEP_OWNER && SWEEP_OWNER.id !== owner.id) return false;
  if (!SWEEP_LOCK && !SWEEP_OWNER) return false;
  var held = owner ? Math.round((Date.now() - owner.startedAt) / 1000) : 0;
  SWEEP_LOCK = false;
  SWEEP_OWNER = null;
  if (phase === 'error' || phase === 'sync-error') {
    audit('SUB_SWEEP_UNLOCK', '巡检异常结束（' + str(phase) + '）：trigger=' + str(owner && owner.trigger || '?')
      + '，耗时 ' + held + 's', { owner: owner || null });
  }
  setTimeout(function () { drainPendingSweep(); }, 50);
  return true;
}
function queueSweep(opts) {
  opts = opts || {};
  var trig = str(opts.trigger || 'auto');
  var ids = (Array.isArray(opts.onlyIds) && opts.onlyIds.length) ? opts.onlyIds.slice() : null;
  var p = SWEEP_PENDING;
  if (!p) {
    SWEEP_PENDING = { trigger: trig, onlyIds: ids, since: Date.now(), count: 1 };
  } else {
    p.count = (Number(p.count) || 1) + 1;
    if (sweepTriggerRank(trig) > sweepTriggerRank(p.trigger)) p.trigger = trig;
    if (ids === null) { p.onlyIds = null; }
    else if (p.onlyIds) { ids.forEach(function (id) { if (p.onlyIds.indexOf(id) < 0) p.onlyIds.push(id); }); }
  }
  audit('SUB_SWEEP_QUEUED', '巡检正在跑，本次触发已排队不丢弃（trigger=' + trig + '，累计 '
    + SWEEP_PENDING.count + ' 次），结束后自动补跑', { trigger: trig, ids: ids ? ids.slice(0, 10) : null });
  return true;
}
function drainPendingSweep() {
  if (!SWEEP_PENDING || SWEEP_LOCK) return;
  var p = SWEEP_PENDING;
  var isManual = str(p.trigger).indexOf('manual') === 0;
  var nowMs = Date.now();
  if (!isManual && SWEEP_LAST_DRAIN_AT && (nowMs - SWEEP_LAST_DRAIN_AT) < SWEEP_DRAIN_MIN_GAP_MS) {
    SWEEP_PENDING = null;
    audit('SUB_SWEEP_DRAIN_SKIP', '排队巡检被限流丢弃（trigger=' + p.trigger + '，距上次补跑 '
      + Math.round((nowMs - SWEEP_LAST_DRAIN_AT) / 1000) + 's，间隔下限 '
      + Math.round(SWEEP_DRAIN_MIN_GAP_MS / 1000) + 's）', { trigger: p.trigger });
    return;
  }
  SWEEP_PENDING = null;
  SWEEP_LAST_DRAIN_AT = nowMs;
  audit('SUB_SWEEP_DRAIN', '开始补跑排队巡检（trigger=' + p.trigger + '，排队 '
    + Math.round((nowMs - p.since) / 1000) + 's，合并 ' + (Number(p.count) || 1) + ' 次触发）',
    { trigger: p.trigger, ids: p.onlyIds ? p.onlyIds.slice(0, 10) : null });
  setTimeout(function () {
    try {
      var pr = runSubscriptionSweep({ trigger: p.trigger, onlyIds: p.onlyIds || undefined, drained: true });
      if (pr && pr.catch) pr.catch(function (e) {
        audit('SUB_SWEEP_ERR', '补跑巡检异常：' + str(e && e.message || e).slice(0, 160), {});
      });
    } catch (e) {
      audit('SUB_SWEEP_ERR', '补跑巡检异常：' + str(e && e.message || e).slice(0, 160), {});
    }
  }, 200);
}
/* v0.27.65（Libin 铁律落地）：
 *   · 阿里云盘 = 只认秒传；3 分钟不命中 → 直接判这份资源失败，不磨慢速上传。
 *   · 夸克     = 只做先下后传（OpenList download→upload），慢是正常的，
 *              不许按「秒传」判死、不许取消任务、不许删临时副本。
 * 临时盘里已经有一份的集，一律不再重复转存——缺集判据只看 115，
 * 才导致同一集被连下三份。 */
function epFromFname(n) {
  var s = String(n || '');
  var m = /s\d{1,2}\s*e(\d{1,4})/i.exec(s);
  if (m) return Number(m[1]);
  m = /\be(?:p)?\s*(\d{1,4})\b/i.exec(s);
  if (m) return Number(m[1]);
  m = /第\s*(\d{1,4})\s*集/.exec(s);
  if (m) return Number(m[1]);
  m = /(\d{1,4})\s*集/.exec(s);
  if (m) return Number(m[1]);
  /* v0.29.16：「22(1).mkv / 22(2).mkv」这种「集号(序号)」命名，集号在前、括号里只是同集第几份。
     旧逻辑靠最后一档裸数字兜底，会把括号里的 1/2 当集号（22(2).mkv 认成第 2 集），
     导致搬进 115 的文件永远记不到第 22 集，进度卡在「已落 0/5」。 */
  m = /^(\d{1,4})\s*[\(（]\d{1,2}[\)）]\s*(?:\.(?:mkv|mp4|ts|avi|mov|m2ts|flv|wmv|rmvb))?$/i.exec(s);
  if (m) return Number(m[1]);
  /* v0.27.66：最后一档兜底——「剧名 168.mp4」这种只有裸集号的命名。
   * 限定 1–999，天然排除年份(2023)/分辨率(1080)/码率(2650)这类数字；命中不了就返回 0，
   * 由调用方退回文件名全等比对（宁可少认，不误把不同集当同一集）。 */
  m = /(?:^|[\s._\-\[\]()])(\d{1,3})(?:v\d)?(?:\.(?:mkv|mp4|ts|avi|mov|m2ts|flv|wmv|rmvb))?$/i.exec(s);
  if (m) {
    var nEp = Number(m[1]);
    if (nEp >= 1 && nEp <= 999) return nEp;
  }
  return 0;
}
/* 某一集是不是还「待在临时盘等搬」。有它就说明这一集已经拿到手，只是没进 115 ——
 * 这种集不许再触发搜索、也不许再转存一次。 */
function stagedEpMap(sub) {
  var o = {};
  if (!sub || !sub.staging || sub.relayState === 'done') return o;
  (Array.isArray(sub.staging.episodes) ? sub.staging.episodes : []).forEach(function (n) {
    n = Number(n);
    if (n > 0) o[n] = 1;
  });
  return o;
}
/* v0.27.67：判断「这部订阅是否还有中转任务在跑」。
 * 落盘那条路提交的任务历史上不带 _subId（relay.js 的 jobRecord 不含该字段），
 * 老记录里甚至只有 dstDir；只按 _subId 判会漏掉正在跑的搬运，导致：
 *   · 临时盘核实把「正在搬」误判成孤儿/空目录 → 清账本 → 回头再下一份；
 *   · 补搬不认为有任务在跑 → 对同一集再提一次 copy（重复下载）。
 * 因此先看 _subId，再退回「dstDir 与订阅目标目录后缀一致」这条老办法。
 * 新提交的任务在 server 侧统一打 _subId（见落盘中转段），两条判据长期并存。 */
function pendingRelayForSub(st, sub) {
  var rel = str(sub && sub.principalDir);
  return (st.relayJobs || []).some(function (j) {
    if (!j || j.state !== 'pending') return false;
    if (j._subId === sub.id) return true;
    if (!rel) return false;
    var d = str(j.dstDir);
    if (!d) return false;
    return d === rel || d.slice(-rel.length - 1) === '/' + rel;
  });
}
/* 缺口里「115 没有、临时盘也没有」的那部分，才是真正需要去搜的。
 * v0.27.68：临时盘只保护 10 分钟；超过 10 分钟没搬进 115，这一集重新算缺口（允许候补）。 */
function uncoveredGaps(sub) {
  var g = (Array.isArray(sub && sub.missingEpisodes) ? sub.missingEpisodes : []).map(Number).filter(function (n) { return n > 0; });
  var stg = heldStagedEpMap(sub);
  return g.filter(function (n) { return !stg[n]; });
}
/* 只在总集数已知时重算缺集。null 表示权威总集数未知，调用方必须保留已有缺集账本。 */
function missingEpisodesFor(sub, progress) {
  var p = progress || Subs.computeProgress(sub || {});
  var total = Number(p && p.total) || 0;
  if (total <= 0) return null;
  var start = Number(p.effStart) || 1;
  var have = Object.create(null), missing = [];
  (Array.isArray(sub && sub.collected) ? sub.collected : []).forEach(function (n) {
    have[Number(n)] = 1;
  });
  for (var ep = start; ep <= total; ep++) if (!have[ep]) missing.push(ep);
  return missing;
}
function batchReconcileEligible(sub, wanted) {
  if (!sub || !sub.id || !sub.principalDir) return false;
  var explicitlyWanted = Array.isArray(wanted) && wanted.indexOf(String(sub.id)) >= 0;
  if (Array.isArray(wanted) && !explicitlyWanted) return false;
  return sub.status === 'active' || sub.status === 'standing'
    || (explicitlyWanted && sub.status === 'ended');
}
/* Stable across minute ticks and separate from the metadata interval. */
function adaptiveMetaClaimKey(sub, plan) {
  return 'sub:' + sub.id + ':p1meta:' + String(plan.reason.meta) + ':'
    + (Date.parse(sub.lastCheck || '') || 0) + ':' + (Date.parse(sub.verifyNextAt || '') || 0);
}
function startLibraryWatch() {
  var watcher = LibraryWatch.create({
    loadState: loadState, mutateState: mutateState, audit: audit,
    read: function (sub) {
      var stW = loadState(), cW = stW.config || {};
      return LibraryWatch.readNative(sub, {
        root: str(cW.CINE_CD2_115_PATH || process.env.CINE_CD2_115_PATH || '/115cd2'),
        parseEp: parseEpForSub(sub), excludeTitles: otherTitleKeys(sub.id, Subs.renderTarget(sub, 1))
      });
    },
    onGap: function (id) {
      runSubscriptionSweep({ trigger: 'library-gap', onlyIds: [id] }).catch(function (e) {
        audit('SUB_CD2_SEARCH_ERR', str(e && e.message || e).slice(0, 120));
      });
    }
  });
  function tick() {
    watcher.tick().then(function (r) {
      if (r.checked) { LIBRARY_WATCH_STATUS.lastAt = now(); LIBRARY_WATCH_STATUS.lastResult = r; LIBRARY_WATCH_STATUS.lastError = ''; }
    }).catch(function (e) { LIBRARY_WATCH_STATUS.lastError = str(e && e.message || e).slice(0, 120); });
  }
  var start = setTimeout(tick, 35000), timer = setInterval(tick, 60000);
  if (start.unref) start.unref();
  if (timer.unref) timer.unref();
}
function applyWantedSubscriptionPause(sub, wantedId, paused) {
  if (paused && sub.status !== 'paused') {
    sub.wantedPreviousStatus = sub.status; sub.wantedPauseOwner = wantedId; sub.status = 'paused';
  } else if (!paused && sub.status === 'paused'
    && (sub.wantedPauseOwner === wantedId || (!sub.wantedPauseOwner && sub.wantedPreviousStatus))) {
    sub.status = sub.wantedPreviousStatus || 'active';
    delete sub.wantedPreviousStatus; delete sub.wantedPauseOwner;
  }
}
function subscriptionReconcileSnapshot(sub) {
  sub = sub || {};
  function sortedNumbers(values) {
    return (Array.isArray(values) ? values : []).map(Number).sort(function (a, b) { return a - b; });
  }
  return {
    collected: sortedNumbers(sub.collected),
    missingEpisodes: sortedNumbers(sub.missingEpisodes),
    status: sub.status || '',
    progress: JSON.stringify(sub.progress || null)
  };
}
function subscriptionReconcileChanged(before, after) {
  var a = before || {}, b = subscriptionReconcileSnapshot(after);
  function different(x, y) {
    return x.length !== y.length || x.some(function (v, i) { return v !== y[i]; });
  }
  return different(a.collected || [], b.collected)
    || different(a.missingEpisodes || [], b.missingEpisodes)
    || (a.status || '') !== b.status || a.progress !== b.progress;
}
/* 手动补资源的回读必须是可用证据，失败/空目录不得把账本清零或误报完成。 */
function applyManualSupplyReconcile(sub, eps, saveResult) {
  if (!sub) return null;
  var note = '手动补资源：' + (saveResult && saveResult.ok
    ? '已下发' : ('失败 ' + str(saveResult && saveResult.error).slice(0, 40)));
  var usable = Array.isArray(eps) && eps.length > 0;
  if (!usable) {
    sub.endedNote = note + '；盘上回读失败或为空，保留原进度与缺集账本';
    return {
      collected: (sub.collected || []).length,
      missing: (sub.missingEpisodes || []).length,
      readback: Array.isArray(eps) ? 'empty-read-preserved' : 'failed'
    };
  }
  var plan = Subs.applyReconcile(sub, eps);
  sub.collected = plan.after;
  sub.progress = plan.progress || Subs.computeProgress(sub);
  var missing = missingEpisodesFor(sub, sub.progress);
  if (missing !== null) sub.missingEpisodes = missing;
  var knownTotal = Number(sub.progress && sub.progress.total) > 0;
  var verifiedSupply = !!(saveResult && saveResult.ok && knownTotal);
  if (verifiedSupply && sub.status !== 'paused' && plan.status && plan.status !== sub.status) {
    sub.status = plan.status;
  }
  if (verifiedSupply && (sub.status === 'active' || sub.status === 'standing')) sub.nextCheck = '';
  if (verifiedSupply && sub.status === 'active') {
    sub.endedReason = sub.endedReason === '非4K拦截（等 Libin 确认）' ? '' : sub.endedReason;
  }
  sub.endedNote = note + '；盘上回读已核对';
  return {
    collected: (sub.collected || []).length,
    missing: (sub.missingEpisodes || []).length,
    readback: 'applied'
  };
}
/* v0.27.66（P0-1 + P0-2 修复）：把「临时盘里到底有什么」当成事实来核，而不是只信账本。
 *   · P0-1：老版本只写了 staging 目录、没记集号清单；升级后第一次判断会当成“临时盘空的”，
 *     于是又下一份。这里按目录里的真实文件名回填 episodes，写回 state。
 *   · P0-2：账本说有副本、实际文件已被删/丢 → 之前会永远“只等中转”、既不搜也不搬。
 *     这里发现目录空/不存在就清掉暂存记录，让缺口照常去搜；OpenList 查不到时给 2 小时宽限，
 *     超时且没有任何中转任务在跑 → 判为孤儿记录并清掉，绝不无限期挡住搜索。 */
var STAGING_ORPHAN_MS = 2 * 60 * 60 * 1000;
/* v0.27.68（Libin 口径）：搬运源（夸克/阿里的临时副本）不许「判死即删」。
 *   · 中转失败/秒传不命中：副本留在原盘，48 小时内可人工取回；到期由 cleanupExpiredStaging 统一删。
 *   · 中转成功：也只清账本，不删文件；48 小时后才删，留一段可回溯窗口。
 *   · 候补（hedge）：同一集在临时盘里还不到 10 分钟 → 仍算「已有」，不去搜；超过 10 分钟还没搬进 115，
 *     就放开缺口，让其他候选顶上（此时搜到的资源就是候补）。 */
var STAGING_RETENTION_MS = 48 * 60 * 60 * 1000;
var HEDGE_GRACE_MS = 10 * 60 * 1000;

/** 暂存记录「从什么时候开始等」的毫秒数（at 缺失按 0 处理）。 */
function stagingAgeMs(sub) {
  var at = Date.parse(String(sub && sub.staging && sub.staging.at || '')) || 0;
  return at > 0 ? (Date.now() - at) : Number.MAX_SAFE_INTEGER;
}
/** 仍受「临时盘已有」保护的集：只保护 10 分钟内的（超过即放开给候补）。
 *  与 stagedEpMap 的区别：那个是「临时盘里到底有哪几集」，这个是「现在还算不算数」。 */
function heldStagedEpMap(sub) {
  var o = {};
  if (!sub || !sub.staging || sub.relayState === 'done') return o;
  /* A still-running Quark source task remains protected past the normal hedge
   * window, so the same save is not submitted again while its task is tracked. */
  if (sub.staging.sourcePending !== true && !RelayPending.holdEmptyAfterComplete(sub.staging, Date.now())
      && stagingAgeMs(sub) >= HEDGE_GRACE_MS) return o;
  (Array.isArray(sub.staging.episodes) ? sub.staging.episodes : []).forEach(function (n) {
    n = Number(n);
    if (n > 0) o[n] = 1;
  });
  return o;
}
/* v0.31.36：QQ 115 并行抢占收尾。115 已确认落盘后才取消夸克 relay；
 * 取消失败/匹配不到任务都不删文件、不标 failed，夸克照旧搬（失败即回退旧行为）。
 * plan: { subId, title, episodes, claimKey, staging(快照), targetDir } */
function settleQq115Preempt(plan, confirmedEps) {
  var eps = (Array.isArray(confirmedEps) ? confirmedEps : []).map(Number).filter(function (n) { return n > 0; });
  if (!plan || !eps.length) return Promise.resolve({ ok: false, reason: 'no-confirmed' });
  var st0 = loadState();
  var sub0 = (st0.subscriptions || []).filter(function (x) { return x.id === plan.subId; })[0];
  var stagingSnap = plan.staging || (sub0 && sub0.staging) || {};
  var matched = Qq115Preempt.matchRelayJobs(st0.relayJobs || [], {
    subId: plan.subId, episodes: eps,
    stagingEpisodes: stagingSnap.episodes, stagingFileNames: stagingSnap.fileNames,
    targetDir: plan.targetDir || (sub0 && sub0.principalDir) || stagingSnap.dir
  });
  audit('QQ115_PREEMPT_CONFIRMED', 'QQ 115 已确认落盘：' + str(plan.title) + ' 第 ' + eps.join('/')
    + ' 集 → 取消夸克搬运（匹配到 ' + matched.length + ' 个中转任务）',
    { id: plan.subId, episodes: eps, matched: matched.length });
  if (!matched.length) {
    /* 匹配不到：可能是夸克源任务还没提交 copy，或任务已先落盘。
     * 前者恢复 staging 让补搬对账收尾（115 已有该集，补搬不会重复 copy）；
     * 后者是重复落盘，只记录不删文件。 */
    var doneDup = (st0.relayJobs || []).some(function (j) {
      return j && j.state === 'done' && str(j._subId) === str(plan.subId)
        && eps.indexOf(Qq115Preempt.episodeFromName(j.name)) >= 0;
    });
    audit(doneDup ? 'QQ115_PREEMPT_DUPLICATE' : 'QQ115_PREEMPT_NO_JOB',
      (doneDup ? '夸克已先落盘，与 QQ 115 重复（不自动删文件）：' : '未匹配到夸克中转任务，不乱取消：')
      + str(plan.title) + ' 第 ' + eps.join('/') + ' 集', { id: plan.subId, episodes: eps });
    return mutateState(function (fresh) {
      var sub = (fresh.subscriptions || []).filter(function (x) { return x.id === plan.subId; })[0];
      if (sub && !doneDup && !sub.staging && stagingSnap && stagingSnap.sink) {
        sub.staging = cloneSimple(stagingSnap);
        sub.relayState = 'pending';
      }
      if (plan.claimKey) {
        fresh.qq115PreemptClaims = fresh.qq115PreemptClaims || {};
        if (fresh.qq115PreemptClaims[plan.claimKey]) {
          fresh.qq115PreemptClaims[plan.claimKey].status = doneDup ? 'confirmed-duplicate' : 'confirmed-no-job';
        }
      }
      return { ok: true, matched: 0, duplicate: doneDup };
    });
  }
  var oC = openlistConfig(st0.config);
  var engineC = null;
  try { engineC = oC.token ? Relay.createRelay(oC) : null; } catch (eC) { engineC = null; }
  var cancelOk = [], cancelFailed = [];
  var chainC = Promise.resolve();
  matched.forEach(function (j) {
    chainC = chainC.then(function () {
      if (!engineC) { cancelFailed.push(str(j.id)); return; }
      return engineC.cancel(str(j.id)).then(function (rC) {
        if (rC && rC.ok) {
          cancelOk.push(str(j.id));
          audit('QQ115_PREEMPT_CANCEL', '已取消夸克搬运：' + str(plan.title) + ' ' + str(j.name)
            + '（115 已确认落盘，夸克副本保留 48 小时后清）', { id: plan.subId, taskId: str(j.id) });
        } else {
          cancelFailed.push(str(j.id));
          audit('QQ115_PREEMPT_CANCEL_FAIL', '取消夸克搬运失败（不删文件、夸克继续搬，可能重复落盘）：'
            + str(plan.title) + ' ' + str(j.name) + ' ' + str(rC && rC.message).slice(0, 80),
            { id: plan.subId, taskId: str(j.id) });
        }
      }).catch(function (eC2) {
        cancelFailed.push(str(j.id));
        audit('QQ115_PREEMPT_CANCEL_FAIL', '取消夸克搬运异常（不删文件、夸克继续搬）：'
          + str(plan.title) + ' ' + str(j.name) + ' ' + str(eC2 && eC2.message).slice(0, 80),
          { id: plan.subId, taskId: str(j.id) });
      });
    });
  });
  return chainC.then(function () {
    return mutateState(function (fresh) {
      var sub = (fresh.subscriptions || []).filter(function (x) { return x.id === plan.subId; })[0];
      var out = { ok: cancelFailed.length === 0, matched: matched.length,
        cancelled: cancelOk.length, cancelFailed: cancelFailed.length };
      if (sub) {
        /* 落盘那条路把 staging 清成了 null；先恢复快照再摘集，避免整清其他集。 */
        if (!sub.staging && stagingSnap && stagingSnap.sink) {
          sub.staging = cloneSimple(stagingSnap);
          sub.relayState = 'pending';
        }
        var applied = Qq115Preempt.applySupersede(sub, fresh.relayJobs || [], {
          episodes: eps, cancelOkIds: cancelOk, cancelFailedIds: cancelFailed,
          matchedIds: matched.map(function (j) { return str(j.id); }),
          cleanAt: stagingCleanAt({ staging: stagingSnap }), at: now()
        });
        out.superseded = applied.superseded;
        out.remainingEpisodes = applied.remainingEpisodes;
        out.relayState = applied.relayState;
      }
      if (plan.claimKey) {
        fresh.qq115PreemptClaims = fresh.qq115PreemptClaims || {};
        if (fresh.qq115PreemptClaims[plan.claimKey]) {
          fresh.qq115PreemptClaims[plan.claimKey].status =
            cancelFailed.length ? 'confirmed-cancel-failed' : 'confirmed';
        }
        Qq115Preempt.pruneClaims(fresh.qq115PreemptClaims, Date.now());
      }
      return out;
    });
  });
}

/* v0.31.36：看门狗补收尾——115 当时 pending、后来才落盘，或进程在收尾前重启，
 * claim 还在且账本已确认该集在 115，就把夸克任务取消掉。只认 claim，不改旧重复行为。 */
function qq115PreemptReconcile() {
  var st = loadState();
  var claims = st.qq115PreemptClaims || {};
  var plans = [];
  Object.keys(claims).forEach(function (key) {
    var rec = claims[key] || {};
    if (rec.status !== 'attempted' && rec.status !== 'pending') return;
    var sub = (st.subscriptions || []).filter(function (x) { return x.id === rec.subId; })[0];
    if (!sub) return;
    var eps = (Array.isArray(rec.episodes) ? rec.episodes : []).map(Number).filter(function (n) { return n > 0; });
    if (!eps.length) return;
    var collected = {};
    (sub.collected || []).forEach(function (n) { collected[Number(n)] = 1; });
    if (!eps.every(function (n) { return !!collected[n]; })) return;
    if (!Qq115Preempt.preemptEpisodes(sub).length) return;
    plans.push({ subId: sub.id, title: sub.title, episodes: eps, claimKey: key,
      staging: cloneSimple(sub.staging || {}), targetDir: sub.principalDir || (sub.staging && sub.staging.dir) });
  });
  var chain = Promise.resolve();
  plans.forEach(function (plan) {
    chain = chain.then(function () {
      audit('QQ115_PREEMPT_RECONCILE', '抢占补收尾：' + str(plan.title) + ' 第 '
        + plan.episodes.join('/') + ' 集账本已确认在 115，取消夸克搬运',
        { id: plan.subId, episodes: plan.episodes });
      return settleQq115Preempt(plan, plan.episodes);
    }).catch(function (e) {
      audit('QQ115_PREEMPT_ERR', '抢占补收尾异常（夸克继续搬）：' + str(e && e.message).slice(0, 100),
        { id: plan.subId });
    });
  });
  return chain;
}

/** 48 小时清理窗口：成功/失败都记一个到期时刻，由定时器统一删。 */
function stagingCleanAt(sub) {
  var at = Date.parse(String(sub && sub.staging && sub.staging.at || '')) || Date.now();
  return new Date(at + STAGING_RETENTION_MS).toISOString();
}
function verifyStagingDirs(st) {
  var o = openlistConfig(st.config);
  if (!o.token) return Promise.resolve({ checked: 0, skipped: 'no-token' });
  var adapter;
  try { adapter = new OpenList.Adapter(o); } catch (eA) { return Promise.resolve({ checked: 0, skipped: 'adapter' }); }
  var subs = (st.subscriptions || []).filter(function (s) {
    return s && s.staging && s.staging.sink && s.staging.sink !== '115' && s.relayState !== 'done';
  });
  if (!subs.length) return Promise.resolve({ checked: 0 });
  var out = { checked: 0, backfilled: 0, cleared: 0, unverified: 0 };
  var chain = Promise.resolve();
  subs.forEach(function (sub) {
    chain = chain.then(function () {
      /* requeueStagingLeftovers owns source-task polling. Never let this
       * reconciliation infer "empty" before that task is resolved. */
      if (sub.staging.sourcePending === true) return;
      /* 有中转任务在跑，说明这一份正在搬，不打扰、不列目录（省一次 API）
       * v0.27.67：判据同时认 _subId 与 dstDir（老的落盘任务没有 _subId）。
       * 2C：这里用刚读的账本判，避免早期快照漏看新任务。 */
      if (pendingRelayForSub(loadState(), sub)) return;
      var root = o.paths[sub.staging.sink];
      if (!root || !sub.staging.dir) return;
      out.checked++;
      var srcAbs = absJoin(root, sub.staging.dir);
      var subIdV = sub.id;
      return listEntryNames(adapter, srcAbs).then(function (pr) {
        return mutateState(function (stNow) {
          var cur = (stNow.subscriptions || []).filter(function (x) { return x.id === subIdV; })[0];
          if (!cur || !cur.staging || cur.staging.sourcePending === true) return null;
          if (!pr || !pr.ok) {
            out.unverified++;
            var ageV = Date.now() - (Date.parse(cur.staging && cur.staging.at || '') || 0);
            var epsV = Array.isArray(cur.staging && cur.staging.episodes) ? cur.staging.episodes.length : 0;
            if (!epsV && ageV > STAGING_ORPHAN_MS) {
              audit('SUB_STAGING_ORPHAN', cur.title + '：临时目录 ' + srcAbs + ' 读不到（'
                + str(pr && pr.code) + '），且已 ' + Math.round(ageV / 60000)
                + ' 分钟无中转任务 → 判定孤儿记录，清掉暂存，缺口照常搜', { id: cur.id });
              cur.staging = null;
              cur.relayState = '';
              cur.requeueTries = 0;
              out.cleared++;
            } else if (!epsV) {
              audit('SUB_STAGING_UNVERIFIED', cur.title + '：临时目录暂时读不到（' + str(pr && pr.code)
                + '），暂存集号未核实；' + Math.round(STAGING_ORPHAN_MS / 60000) + ' 分钟内再核，超时自动清', { id: cur.id });
            }
            return null;
          }
          var names = pr.names || [];
          if (!names.length && RelayPending.holdEmptyAfterComplete(cur.staging, Date.now())) {
            audit('RELAY_SOURCE_INDEX_WAIT', cur.title + '：夸克任务已完成但源目录尚无可见文件，保留待中转账本',
              { id: cur.id, taskId: cur.staging.sourceTaskId });
            return null;
          }
          if (!names.length) {
            audit('SUB_STAGING_STALE', cur.title + '：临时目录 ' + srcAbs
              + ' 已空/不存在 → 清掉暂存记录，缺口照常搜（不再空等）', { id: cur.id });
            cur.staging = null;
            cur.relayState = '';
            cur.requeueTries = 0;
            out.cleared++;
            return null;
          }
          cur.staging.fileNames = names.slice(0, 200);
          cur.staging.verifiedAt = now();
          var epsMap = {};
          names.forEach(function (n) { var e = epFromFname(n); if (e) epsMap[e] = 1; });
          var eps = Object.keys(epsMap).map(Number).sort(function (a, b) { return a - b; });
          if (eps.length) {
            var prev = (Array.isArray(cur.staging.episodes) ? cur.staging.episodes : []).map(Number)
              .sort(function (a, b) { return a - b; });
            if (prev.join(',') !== eps.join(',')) {
              cur.staging.episodes = eps;
              out.backfilled++;
              audit('SUB_STAGING_BACKFILL', cur.title + '：按临时目录实文件回填集号 '
                + eps.slice(0, 12).join(',') + (eps.length > 12 ? '…' : '') + '（共 ' + eps.length
                + ' 集，' + names.length + ' 个文件）', { id: cur.id, episodes: eps.slice(0, 50) });
            }
            if (cur.staging.unparsed) delete cur.staging.unparsed;
          } else {
            /* 临时盘里是文件夹（整包资源）或文件名不带集号 → 认不出“有哪几集”。
             * 这时不能当成“临时盘空的”，否则会对同一整包反复转存；标成 unparsed，
             * 让暂存抑制继续挡搜索，等补搬把整包目录搬进 115 后自然收工。 */
            if (!cur.staging.unparsed) {
              audit('SUB_STAGING_UNPARSED', cur.title + '：临时目录有 ' + names.length
                + ' 个条目，但文件名认不出集号（疑似整包/文件夹），按“已有一个整包”处理，不重复转存', { id: cur.id });
            }
            cur.staging.unparsed = true;
          }
          return null;
        });
      }).catch(function () { out.unverified++; });
    });
  });
  return chain.then(function () {
    return out;
  });
}

/* v0.27.72（Libin 的判法落地）：同剧 4K 体积基线 + 先存后查。
 * 输入是探盘拿到的全部分享文件（含真实 4K 参照）和本轮要存的 picks；
 * 输出只回答一件事：这批 picks 能不能先按 4K 放行去落盘、落盘后要不要逐集复核。
 *
 * 规则顺序（与用户原话一一对应）：
 *   1. picks 里只要有一个文件名明确写 1080p/720p → 拦，不拿“多数是 4K”去盖；
 *   2. picks 全是明确 4K → 放行，confidence=explicit；
 *   3. 有未知集，但同剧已有 ≥2 个明确 4K 参照（分享内或历史锚点），
 *      且每个未知集体积都落在 4K 中位数 ±20% → 按 4K 先存，confidence=size-profile；
 *   4. 没有基线、但是 115 同盘直存 → 按 4K 先存一集/一批，confidence=provisional-115，
 *      落盘后必须逐集读真实宽高；不是 4K 就删掉，不保留；
 *   5. 没有基线、又不是 115 同盘 → 不猜，照旧拦。
 */
var QUALITY_REJECT_TTL_MS = 24 * 60 * 60 * 1000;
function qualityRejectFingerprint(c) {
  var u = (c && (c.url || c.link)) || (typeof c === 'string' ? c : '');
  if (!u) return '';
  try { return rejectFingerprint(u); } catch (e) { return ''; }
}
function qualityPlanForSub(files, picks, sub, candidate) {
  var list = Array.isArray(picks) ? picks.filter(Boolean) : [];
  if (!list.length) return null;
  var fpQ = qualityRejectFingerprint(candidate);
  if (fpQ) {
    var qrQ = loadState().qualityRejects || {};
    var recQ = qrQ[fpQ];
    var atQ = recQ && Date.parse(recQ.at) || 0;
    if (recQ && (!atQ || Date.now() - atQ <= QUALITY_REJECT_TTL_MS)) {
      return {
        ok: false, resolution: '', inferred: true, confidence: 'quality-reject',
        reason: '这个源上次落盘后真实宽高不是 4K（' + str(recQ.reason).slice(0, 80) + '），24 小时内不再重试',
        fingerprint: fpQ
      };
    }
  }
  var resOf = function (name) {
    try { return String(Pansou.resolutionOf(String(name || '')) || ''); } catch (e) { return ''; }
  };
  var brand = String((candidate && (candidate.drive || candidate.brand)) || (sub && sub.principalSink) || '').toLowerCase();
  var pool = [];
  (Array.isArray(files) ? files : []).forEach(function (f) {
    if (!f) return;
    var bytes = Number(f.sizeBytes || f.size || 0) || 0;
    if (bytes <= 0) return;
    pool.push({ name: str(f.name || f.path), sizeBytes: bytes, resolution: resOf(f.name || f.path) });
  });
  /* 历史锚点：上一轮已经用真实宽高确认过的 4K 集，本身就是最可信的基线。 */
  (sub && Array.isArray(sub.qualityAnchors) ? sub.qualityAnchors : []).forEach(function (a) {
    var bytes = Number(a && a.sizeBytes) || 0;
    if (bytes <= 0) return;
    pool.push({ name: '锚点 E' + str(a.ep), sizeBytes: bytes, resolution: '2160p' });
  });
  var profile = Quality.sizeProfile(pool, resOf, { minCount: 2 });

  var explicitLow = [];
  var explicit4k = [];
  var unknown = [];
  list.forEach(function (f) {
    var name = str(f.name || f.path);
    var bytes = Number(f.sizeBytes || f.size || 0) || 0;
    var rr = resOf(name);
    if (/1080|720|480|576|sd/i.test(rr)) {
      explicitLow.push({ name: name, ep: Number(f.ep) || epOf(name), resolution: rr });
    } else if (/2160|4k|uhd/i.test(rr)) {
      explicit4k.push({ name: name, ep: Number(f.ep) || epOf(name), sizeBytes: bytes, resolution: '2160p' });
    } else {
      var inf = Quality.inferBySize(bytes, profile);
      unknown.push({
        name: name, ep: Number(f.ep) || epOf(name), sizeBytes: bytes,
        gb: inf.gb, probable: !!inf.probable, deltaPct: inf.deltaPct, reason: inf.reason
      });
    }
  });

  if (explicitLow.length) {
    /* v0.27.82（Libin 决定：挑着落盘）：同一批里文件名明确写 1080p/720p 的集直接跳过，
     * 不再因为一集低清把整包 4K 一起拦死；只有整批全是明确低清才整包拦。 */
    var keepMix = explicit4k.concat(unknown);
    if (keepMix.length) {
      return {
        ok: true, resolution: '2160p', inferred: true, confidence: 'mixed-skip-low',
        reason: '有 ' + explicitLow.length + ' 集文件名明确低清，已跳过；其余 ' + keepMix.length
          + ' 集按 4K/未标先存后查',
        picks: keepMix, excluded: explicitLow, low: explicitLow
      };
    }
    return {
      ok: false, resolution: explicitLow[0].resolution || '1080p', inferred: false, confidence: 'explicit-low',
      reason: '文件名明确写 ' + (explicitLow[0].resolution || '低清') + '，按铁律1 拦下',
      picks: list.map(function (f) { return { name: str(f.name || f.path), ep: Number(f.ep) || epOf(f.name || f.path), sizeBytes: Number(f.sizeBytes || 0) || 0 }; }),
      low: explicitLow
    };
  }
  if (!unknown.length) {
    return {
      ok: true, resolution: '2160p', inferred: false, confidence: 'explicit', profile: profile,
      reason: '这批文件文件名均明确标 4K', picks: explicit4k
    };
  }
  /* v0.28.9（Libin 口径 2026-11-29）：115 同盘直存一律「先存后验」。
   * 不管同剧有没有 4K 体积基线、体积是否偏离，只要名字没标清晰度，就先进 115，
   * 落盘后读容器头拿真实宽高，不是 4K 立刻删。
   * 依据：115 秒传瞬时完成、不耗上传带宽，先存的代价只是盘上短暂多几个文件；
   * 而「名字没写 4K 其实是 4K」的 115 资源占比很高，拦在门口等于永远收不到。
   * 实测（两京十五日）：名字无标签的 19.mkv 真实 3840×2160，读取 744ms / 约 2MB。 */
  if (/115/.test(brand)) {
    return {
      ok: true, resolution: '2160p', inferred: true, provisional: true,
      confidence: profile.ok ? 'provisional-115-profile' : 'provisional-115',
      profile: profile,
      reason: (profile.ok
        ? '同剧 4K 基线 ' + profile.medianGB + 'GB（' + profile.count + ' 个参照）；'
        : '同剧暂无 4K 基线；')
        + '115 同盘直存先存后验，' + unknown.length + ' 个未标集落盘后读真实宽高，不是 4K 就删',
      picks: unknown
    };
  }
  if (profile.ok && unknown.every(function (u) { return u.probable; })) {
    return {
      ok: true, resolution: '2160p', inferred: true, confidence: 'size-profile', profile: profile,
      reason: '同剧 4K 基线 ' + profile.medianGB + 'GB（' + profile.count + ' 个参照），这批 '
        + unknown.length + ' 个未标集体积均在 ±' + Math.round(profile.tolerance * 100) + '% 内；先存后查',
      picks: unknown
    };
  }
  if (profile.ok && !unknown.every(function (u) { return u.probable; })) {
    return {
      ok: false, resolution: '', inferred: true, confidence: 'size-mismatch', profile: profile,
      reason: '有 ' + unknown.filter(function (u) { return !u.probable; }).length + ' 个未标集体积偏离同剧 4K 基线 '
        + profile.medianGB + 'GB，不能先存',
      picks: unknown
    };
  }
  return {
    ok: false, resolution: '', inferred: true, confidence: 'no-baseline', profile: profile,
    reason: '同剧没有 4K 体积基线，且不是 115 同盘直存，不能先存后查',
    picks: unknown
  };
}

/* 落盘后的真实宽高复核。只对 115 生效：其它盘的文件还在临时盘，等搬到 115 后再验，
 * 避免在跨盘链路里“先删了再发现只是临时盘”把中转任务打断。 */
/**
 * v0.28.9（Libin 口径 2026-11-29）：4K 一经实测确认，就把 2160p 写回 115 上的文件名。
 * 目的：让飞牛影视、LitePan 的 STRM、影契自己的对账都能一眼看出这是 4K，
 *      不必每次重新探测，也不必再靠体积猜。
 *
 * 安全约束（都是踩过坑的）：
 *   · 只处理本轮刚落盘、已被 probeLocal 实测为 4K 的文件，不碰历史文件；
 *   · 文件名已带 2160p/3840/4K/UHD 的一个字不动；
 *   · 名字里写了 1080p/720p 却实测是 4K 的，也不改（避免和发布者的标记打架，留给人工判断）；
 *   · 只在扩展名前追加 ".2160p"，原片名其余部分原样保留；
 *   · 改名失败一律吞掉，绝不影响落盘与复核结论。
 */
function writeBack4kName(name) {
  var n = String(name || '');
  if (!n) return null;
  if (/2160p|3840|4k|uhd/i.test(n)) return null;
  var m = /\.(mkv|mp4|m2ts|ts|avi|mov|wmv|flv|rmvb)$/i.exec(n);
  if (!m) return null;
  var ext = m[0];
  var stem = n.slice(0, n.length - ext.length);
  if (/1080p|720p|480p|576p/i.test(stem)) return null;
  return stem + '.2160p' + ext;
}

function writeBack4kNames(ctx, results) {
  var client = ctx && ctx.client;
  var dirId = str(ctx && ctx.directoryId);
  if (!client || typeof client.renameItem !== 'function' || !dirId) return Promise.resolve();
  var jobs = (results || []).filter(function (x) { return x && x.status === '4k' && x.id; });
  if (!jobs.length) return Promise.resolve();
  var chain = Promise.resolve();
  jobs.forEach(function (x) {
    chain = chain.then(function () {
      var nn = writeBack4kName(x.name);
      if (!nn) return;
      return Promise.resolve(client.renameItem(dirId, x.id, x.name, nn)).then(function () {
        x.renamedFrom = x.name;
        x.name = nn;
        x.renamed = true;
      }).catch(function (e) {
        x.renameError = str(e && e.message).slice(0, 120);
      });
    });
  });
  return chain;
}

function runQualityGuard(ctx) {
  var sink = str(ctx && ctx.sink).toLowerCase();
  if (sink !== '115') return Promise.resolve({ ok: true, skipped: 'not-115', checked: 0 });
  var matched = Array.isArray(ctx && ctx.matched) ? ctx.matched.filter(function (x) { return x && (x.name || x.id); }) : [];
  if (!matched.length) return Promise.resolve({ ok: true, checked: 0, results: [] });
  var fpG = qualityRejectFingerprint(ctx && ctx.candidate);
  var planG = (ctx && ctx.candidate && ctx.candidate.qualityPlan) || null;
  var titleG = str(ctx && ctx.candidate && (ctx.candidate.title || ctx.candidate.name));
  var stG = loadState();
  /* v0.27.80（按 Libin 的建议）：不再走 OpenList 读 115 直链。
   * 直接从 CloudDrive2 的 115 FUSE 挂载读本地文件（容器内 /115cd2，只读）。
   * 少一层 HTTP/raw_url/索引缓存，读的就是 115 在 CloudDrive2 里的真实文件。 */
  var cd2Root = str(stG.config.CINE_CD2_115_PATH || process.env.CINE_CD2_115_PATH || '/115cd2');
  if (!cd2Root || !fs.existsSync(cd2Root)) {
    return Promise.resolve({ ok: null, code: 'QUALITY_CD2_MISSING', checked: 0,
      message: 'CloudDrive2 的 115 挂载不可见：' + (cd2Root || '未配置') });
  }
  /* Muse 2026-12-25 傻瓜式：文件名明写 2160p/4K/UHD 直接判 4K 通过，
   * ffprobe 只是辅助；探不到（CD2 缓存延迟）绝不抛给用户待确认。 */
  var named4k = [], restMatched = [];
  matched.forEach(function (it) {
    var nm = str(it.name);
    var candLabel = str(ctx.candidate && (ctx.candidate.resolution || '')) + ' ' + titleG;
    if ((/(2160p|3840|4k|uhd)/i.test(nm) || (/(2160p|4k|uhd)/i.test(candLabel) && Number(it.sizeBytes) >= 2 * 1073741824))
      && !/(1080p|720p|480p)/i.test(nm)) named4k.push(it);
    else restMatched.push(it);
  });
  var namedResults = named4k.map(function (it) {
    return { name: str(it.name), ep: epOf(it.name), ok: true, status: '4k',
      resolution: '2160p', method: 'filename', id: str(it.id || it.fid),
      sizeBytes: Number(it.sizeBytes) || 0 };
  });
  if (!restMatched.length) {
    return Promise.resolve({ ok: true, code: '', pending: false,
      checked: namedResults.length, results: namedResults, unknown: [],
      fingerprint: fpG, title: titleG, plan: planG });
  }
  matched = restMatched;
  var tgt = str(ctx.targetDir || '').replace(/^\/+|\/+$/g, '');
  var dirFull = path.join(cd2Root, tgt);
  var results = namedResults.slice();
  function localReady(full) {
    try {
      var stL = fs.statSync(full);
      return stL && stL.isFile() && Number(stL.size) > 0 ? stL : null;
    } catch (eL) { return null; }
  }
  var wanted = {};
  matched.forEach(function (it) { wanted[str(it.name)] = true; });
  /* v0.27.81（实测）：115 转存成功后 CloudDrive2 的目录缓存可能 2~3 分钟才刷出来，
   * 单文件 stat 等 18 秒会误判 unknown。改为“先等目录里出现任意一个本批文件”，
   * readdir 比 stat 更能触发 FUSE 刷新；目录里已经有一个，再逐集读，后面的基本都可见。 */
  function dirHasAny() {
    try {
      var arr = fs.readdirSync(dirFull);
      for (var i = 0; i < arr.length; i++) if (wanted[arr[i]]) return true;
    } catch (eD) {}
    for (var j = 0; j < matched.length; j++) if (localReady(path.join(dirFull, str(matched[j].name)))) return true;
    return false;
  }
  function waitDirAny(n) {
    if (dirHasAny()) return Promise.resolve(true);
    if (n <= 1) return Promise.resolve(false);
    return new Promise(function (r) { setTimeout(r, 5000); }).then(function () { return waitDirAny(n - 1); });
  }
  var chain = Promise.resolve();
  return waitDirAny(12).then(function (visible) {
    if (!visible) {
      matched.forEach(function (it) {
        results.push({ name: str(it.name), ep: epOf(it.name), ok: false, status: 'unknown',
          reason: 'CloudDrive2 里 60 秒内仍看不到本批文件（115 已落盘，仅目录缓存延迟）' });
      });
      return chain;
    }
    /* 目录已刷出来，逐集读；单个文件再退避 3 次×5 秒，不重复等 60 秒。 */
    function waitLocal(full, n) {
      return Promise.resolve(localReady(full)).then(function (stL) {
        if (stL || n <= 1) return stL;
        return new Promise(function (r) { setTimeout(r, 5000); }).then(function () { return waitLocal(full, n - 1); });
      });
    }
    matched.forEach(function (it) {
      chain = chain.then(function () {
        var full = path.join(dirFull, str(it.name));
        return waitLocal(full, 3).then(function (stL) {
          var ep = epOf(it.name);
          if (!stL) {
            results.push({ name: str(it.name), ep: ep, ok: false, status: 'unknown',
              reason: 'CloudDrive2 里还看不到这个文件（目录缓存未刷新）' });
            return;
          }
          var v = Quality.probeLocal(full);
          if (!v || !v.ok) {
            results.push({ name: str(it.name), ep: ep, ok: false, status: 'unknown',
              reason: str(v && v.reason) || '读不到宽高', sizeBytes: Number(v && v.sizeBytes) || Number(stL.size) || 0 });
            return;
          }
          results.push({
            name: str(it.name), ep: ep, ok: true, status: v.is4K ? '4k' : 'non-4k',
            width: v.width, height: v.height, resolution: v.resolution, format: v.format,
            method: str(v.method || ''), degraded: !!v.degraded, degradedReason: str(v.degradedReason || ''),
            videoCodec: str(v.videoCodec || ''), videoBitrate: Number(v.videoBitrate) || 0,
            bitrate: Number(v.bitrate) || 0, durationSec: Number(v.durationSec) || 0,
            audio: Array.isArray(v.audio) ? v.audio.slice(0, 8) : [],
            sizeBytes: Number(v.sizeBytes) || Number(stL.size) || 0, path: full,
            id: str(it.id || it.fid)
          });
        }).catch(function (eP) {
          results.push({ name: str(it.name), ep: epOf(it.name), ok: false, status: 'unknown',
            reason: 'CloudDrive2 复核异常：' + str(eP && eP.message).slice(0, 100) });
        });
      });
    });
    return chain;
  }).then(function () {
    /* 4K 已实测确认 → 把 2160p 写回文件名（失败不影响结论） */
    return writeBack4kNames(ctx, results);
  }).then(function () {
    var rejected = results.filter(function (x) { return x.status === 'non-4k'; });
    var kept = results.filter(function (x) { return x.status === '4k'; });
    var unknown = results.filter(function (x) { return x.status === 'unknown'; });
    var pending = unknown.length > 0;
    if (rejected.length) {
      /* v0.27.80（矛盾修正）：混包里只删非 4K 的那几集，已确认 4K 的必须留着。
       * 旧逻辑“一个非 4K 就把本批 matched 全删”，会把同批 4K 一起误删，和“是 4K 就保留”直接冲突。 */
      var rejectedNames = {};
      rejected.forEach(function (r) { rejectedNames[str(r.name)] = true; });
      var ids = matched.filter(function (x) { return rejectedNames[str(x.name)]; })
        .map(function (x) { return str(x.id || x.fid); }).filter(Boolean);
      var baseMsg = '真实宽高不是 4K（' + rejected.map(function (x) {
        return x.name + '=' + (x.width || '?') + '×' + (x.height || '?');
      }).join('、') + '）';
      if (ids.length && ctx.client && typeof ctx.client.removeItem === 'function') {
        return Promise.resolve(ctx.client.removeItem(ctx.directoryId, ids)).then(function () {
          return { ok: false, code: kept.length ? 'QUALITY_PARTIAL' : 'QUALITY_REJECTED',
            checked: results.length, results: results, rejected: rejected, kept: kept, unknown: unknown, pending: pending,
            message: baseMsg + '，已从 115 删除非 4K；' + (kept.length ? '保留 ' + kept.length + ' 个 4K' : '没有可保留的 4K'),
            fingerprint: fpG, title: titleG, plan: planG };
        }).catch(function (eR) {
          return { ok: false, code: 'QUALITY_REJECTED_DELETE_FAILED', checked: results.length, results: results, rejected: rejected, kept: kept, unknown: unknown, pending: pending,
            message: baseMsg + '；删除失败：' + str(eR && eR.message).slice(0, 100), fingerprint: fpG, title: titleG, plan: planG };
        });
      }
      /* 只读验片（/api/quality/guard）没有 client，不能在这里删用户盘上的文件 */
      return { ok: false, code: 'QUALITY_REJECTED_READONLY', checked: results.length, results: results, rejected: rejected, kept: kept, unknown: unknown, pending: pending,
        message: baseMsg + '；只读诊断，未删除', fingerprint: fpG, title: titleG, plan: planG };
    }
    return {
      ok: pending ? null : true,
      code: pending ? 'QUALITY_PENDING' : '', pending: pending,
      checked: results.length, results: results, unknown: unknown,
      fingerprint: fpG, title: titleG, plan: planG
    };
  });
}

function qualityAnchorsForState(st, subId, q, matched) {
  if (!st || !subId || !q || !Array.isArray(q.results)) return;
  var sub = (st.subscriptions || []).filter(function (x) { return str(x.id) === str(subId); })[0];
  if (!sub) return;
  sub.qualityAnchors = Array.isArray(sub.qualityAnchors) ? sub.qualityAnchors : [];
  var have = {};
  sub.qualityAnchors.forEach(function (a) { have[String(a.ep)] = 1; });
  q.results.forEach(function (x) {
    if (x.status !== '4k' || !x.ep || have[String(x.ep)]) return;
    var hit = (matched || []).filter(function (m) { return str(m.name) === str(x.name); })[0];
    var bytes = Number(hit && hit.sizeBytes) || Number(x.sizeBytes) || 0;
    if (!bytes) return;
    have[String(x.ep)] = 1;
    sub.qualityAnchors.push({
      ep: Number(x.ep), sizeBytes: bytes, resolution: '2160p',
      width: Number(x.width) || 0, height: Number(x.height) || 0,
      name: str(x.name).slice(0, 120), at: now()
    });
  });
  sub.qualityAnchors = sub.qualityAnchors.slice(-400);
}

/* v0.27.82：落盘时 CloudDrive2 目录还没刷出来，不删文件、不硬等 3 分钟；
 * 入 qualityPending，后台每 5 分钟再读一次。读到 4K 留、读到非 4K 删、还读不到继续等。 */
var QUALITY_PENDING_RUNNING = false;
function processQualityPendingQueue() {
  if (QUALITY_PENDING_RUNNING) return Promise.resolve({ skipped: 'running' });
  QUALITY_PENDING_RUNNING = true;
  return processQualityPendingQueueOnce().then(function (r) {
    QUALITY_PENDING_RUNNING = false;
    return r;
  }, function (e) {
    QUALITY_PENDING_RUNNING = false;
    throw e;
  });
}
function processQualityPendingQueueOnce() {
  var stP = loadState();
  var all = Array.isArray(stP.qualityPending) ? stP.qualityPending : [];
  if (!all.length) return Promise.resolve({ checked: 0, resolved: 0 });
  /* Muse 2026-12-25：订阅已删的待确认是孤儿，直接清掉不吓用户 */
  var liveSubIds = {};
  (stP.subscriptions || []).forEach(function (x) { liveSubIds[str(x.id)] = 1; });
  if (all.some(function (p) { return p && p.subId && !liveSubIds[str(p.subId)]; })) {
    return mutateState(function (st) {
      st.qualityPending = (st.qualityPending || []).filter(function (p) {
        return !(p && p.subId && !liveSubIds[str(p.subId)]);
      });
      return { checked: 0, resolved: 0, cleanedOrphans: true };
    });
  }
  var due = all.filter(function (p) {
    if (!p || !p.files || !p.files.length) return false;
    if (str(p.state) === 'missing') return false;
    return !p.lastAt || (Date.now() - Date.parse(str(p.lastAt))) >= 60 * 1000;
  }).slice(0, 10);
  if (!due.length) return Promise.resolve({ checked: 0, resolved: 0, waiting: all.length });
  var creds = credentialsMap();
  var cred115 = creds['115'] || creds.Pan115 || {};
  var client = (typeof Pan115.createClient === 'function') ? Pan115.createClient(cred115) : null;
  if (!client) return Promise.resolve({ checked: 0, resolved: 0, error: 'no-115-client' });
  var done = 0;
  var chain = Promise.resolve();
  due.forEach(function (p) {
    chain = chain.then(function () {
      var keyP = str(p.key);
      var matched = (p.files || []).map(function (f) {
        return { id: str(f.id), name: str(f.name), sizeBytes: Number(f.sizeBytes) || 0 };
      });
      /* 2C：读盘/删盘这些网络活都在 mutateState 外面做完，进 mutate 只按 key 改这一条 */
      return runQualityGuard({
        sink: '115', matched: matched, targetDir: str(p.targetDir), directoryId: str(p.directoryId),
        client: client, candidate: { url: str(p.url), title: str(p.title) }
      }).then(function (q) {
        return mutateState(function (st) {
          var item = (st.qualityPending || []).filter(function (x) { return str(x.key) === keyP; })[0];
          if (!item) return null;
          if (q && Array.isArray(q.results) && q.results.length) qualityAnchorsForState(st, p.subId, q, matched);
          /* 后台删掉非 4K 后，这些集不能继续算已收；否则下一轮永远不再补 4K。 */
          if (q && Array.isArray(q.rejected) && q.rejected.length) {
            var subP = (st.subscriptions || []).filter(function (x) { return str(x.id) === str(p.subId); })[0];
            if (subP && Array.isArray(subP.collected)) {
              var rejEpsP = q.rejected.map(function (x) { return Number(x && x.ep) || 0; }).filter(function (n) { return n > 0; });
              if (rejEpsP.length) subP.collected = subP.collected.filter(function (n) { return rejEpsP.indexOf(n) < 0; });
            }
          }
          if (!q || q.code === 'QUALITY_CD2_MISSING' || !Array.isArray(q.results) || !q.results.length) {
            item.attempts = (Number(item.attempts) || 0) + 1;
            item.lastAt = now();
            return null;
          }
          if (q.pending) {
            /* 连读 8 次仍 unknown（文件根本不在盘/目录不刷新）就不再自动空转，等人处理 */
            if ((Number(item.attempts) || 0) + 1 >= 8) item.state = 'missing';
            /* 这一轮可能有集已确认 4K、有集已确认为非 4K 被删、剩下的仍读不到；
             * 队列只保留仍 unknown 的文件，别下一轮再拿已删文件去读。 */
            var stillUnknown = q.results.filter(function (x) { return x.status === 'unknown'; });
            item.lastError = stillUnknown.length ? str(stillUnknown[0].reason || '').slice(0, 200) : '';
            var keepNames = {};
            stillUnknown.forEach(function (x) { keepNames[str(x.name)] = 1; });
            item.files = (item.files || []).filter(function (f) { return keepNames[str(f.name)]; });
            item.attempts = (Number(item.attempts) || 0) + 1;
            item.lastAt = now();
            if (!item.files.length) {
              st.qualityPending = (st.qualityPending || []).filter(function (x) { return str(x.key) !== keyP; });
              done++;
            }
            return null;
          }
          if (q.ok === false && q.fingerprint && q.code === 'QUALITY_REJECTED' && !(q.unknown && q.unknown.length)) {
            st.qualityRejects = st.qualityRejects || {};
            st.qualityRejects[q.fingerprint] = {
              at: now(), title: str(q.title || item.title).slice(0, 80),
              reason: str(q.message).slice(0, 160),
              rejected: (q.rejected || []).slice(0, 20)
            };
          }
          st.qualityPending = (st.qualityPending || []).filter(function (x) { return str(x.key) !== keyP; });
          done++;
          return null;
        });
      }).catch(function (e) {
        return mutateState(function (st) {
          var item = (st.qualityPending || []).filter(function (x) { return str(x.key) === keyP; })[0];
          if (!item) return null;
          item.attempts = (Number(item.attempts) || 0) + 1;
          item.lastAt = now();
          item.lastError = str(e && e.message).slice(0, 120);
          return null;
        }).catch(function () { return null; });
      });
    });
  });
  return chain.then(function () {
    var stNow = loadState();
    return { checked: due.length, resolved: done, waiting: (stNow.qualityPending || []).length };
  });
}


/* v0.27.83：只刷新「下一集档期 / 完结状态」，不查盘、不搜索、不落盘。
 * 这样首页订阅卡不用等下一轮完整巡检就能显示真实排播，也不会改变账本。 */
function refreshSubscriptionAirInfo() {
  var stA = loadState();
  var subsA = (stA.subscriptions || []).filter(function (s) { return s && (s.tmdbId || s.doubanId); });
  var idxA = 0, okA = 0;
  function stepA() {
    if (idxA >= subsA.length) return Promise.resolve({ checked: subsA.length, updated: okA });
    var sA = subsA[idxA++];
    return Tmdb.resolveEnded(Object.assign(tmdbOpts(stA), {
      tmdbId: sA.tmdbId, doubanId: sA.doubanId
    })).then(function (eA) {
      if (!eA || eA.networkError) return stepA();
      var stB = loadState();
      var mineA = (stB.subscriptions || []).filter(function (x) { return str(x.id) === str(sA.id); })[0];
      if (mineA) {
        mineA.tmdbEnded = (eA.tmdbEnded !== undefined)
          ? (eA.tmdbEnded === true ? true : (eA.tmdbEnded === false ? false : null))
          : (eA.ended === true ? true : (eA.ended === false ? false : null));
        var nAirA = eA.nextEpisode && Number(eA.nextEpisode.episode) > 0
          ? {
            season: Number(eA.nextEpisode.season) || 0,
            episode: Number(eA.nextEpisode.episode) || 0,
            airDate: str(eA.nextEpisode.airDate)
          }
          : null;
        if (nAirA) {
          /* Muse 2026-12-25：落盘有效档期（超前点播优先），界面/调度同一口径 */
          nAirA = Subs.effectiveNextAir({ nextAir: nAirA, platformSchedule: mineA.platformSchedule });
          var aTIA = Subs.airTimeInfo({ nextAir: nAirA, platformSchedule: mineA.platformSchedule });
          nAirA.airTime = aTIA.time;
          nAirA.airTimeEst = (aTIA.source === 'default');
        }
        /* Muse 2026-12-25 auto: TMDB 本轮没给 next_episode 时保留已有未来档期，
         * 不因一次空返回把 12-26 10:00 这类已确认档期清掉。 */
        if (nAirA) mineA.nextAir = nextAirAdvanceOk(mineA, nAirA) ? nAirA : mineA.nextAir;
        else if (mineA.nextAir && str(mineA.nextAir.airDate) < autoTodayBj()) mineA.nextAir = null;
        mineA.lastAirDate = str(eA.lastAirDate);
        mineA.tmdbStatus = str(eA.status);
        var plannedA = Subs.plannedTotalOf(eA, mineA);
        if (plannedA > 0) mineA.plannedTotal = Math.max(plannedA, Number(mineA.authorityTotal) || 0);
        mineA.tmdbAirAt = now();
        saveState(stB);
        okA++;
      }
      return stepA();
    }).catch(function () { return stepA(); });
  }
  return stepA();
}


/* v0.28.8（B 批）：从 runSubscriptionSweepInner 提升到模块级，路由里的单剧探针也要复用同一套写入口径。 */
function applyPlatformResult(sub, r, ms) {
  var ps = Subs.normalizePlatformSchedule(sub.platformSchedule || {});
  ps.at = new Date(ms).toISOString();
  if (r && r.ok) {
    if (r.url) ps.url = str(r.url).slice(0, 300);
    if (r.platform) ps.platform = str(r.platform);
    ps.label = str(r.label).slice(0, 120);
    if (r.isVariety) {
      /* v0.28.8（B 批）：综艺的「期」和剧集的「集」不是一个量纲——绝不写 latest/absLatest，
         只把期表落进 platformSchedule，由订阅侧按期对账（盘上 mtime ≥ 该期首播日才算落）。 */
      ps.varietyMode = true;
      ps.periodLatest = Number(r.periodLatest) || 0;
      ps.periodItems = Number(r.count) || 0;
      ps.unit = str(r.unit || '期');
      ps.periods = Array.isArray(r.periods) ? r.periods.slice(-80) : [];
      ps.latest = 0;
      ps.total = 0;
      ps.absLatest = Number(ps.base) || 0;
      ps.rule = 'variety-period';
      ps.okAt = ps.at;
    } else {
      ps.varietyMode = false;
      ps.periodLatest = 0;
      ps.periodItems = 0;
      ps.periods = [];
      ps.latest = Number(r.latest) || 0;
      /* v0.29.5：官方分集接口给的最新一集上线时刻（TMDB 没有下一集日期时界面靠它说清楚「几点几分」） */
      ps.latestAt = /^\d{4}-\d{2}-\d{2}T/.test(str(r.latestAt)) ? str(r.latestAt).slice(0, 40) : '';
      if (Array.isArray(r.periods) && r.periods.length) ps.periods = r.periods.slice(-80);
      ps.total = Number(r.total) || 0;
      ps.rule = str(r.rule).slice(0, 80);
      ps.absLatest = ps.latest + (Number(ps.base) || 0);
      ps.okAt = ps.at;
    }
  } else if (r) {
    ps.lastError = str(r.reason).slice(0, 120);
  }
  sub.platformSchedule = ps;
  if (r && r.ok && ps.varietyMode) {
    audit('SUB_PLATFORM', '官方综艺排档期 ' + str(sub.title) + '：最新第 ' + ps.periodLatest + ' ' + str(ps.unit || '期')
      + '（正片 ' + ps.periodItems + ' 条，按期对账，不参与集号终点）', { id: sub.id, periodLatest: ps.periodLatest, items: ps.periodItems });
  } else if (r && r.ok) {
    var platMsg = ps.latest > 0
      ? ('官方排档期 ' + str(sub.title) + '：页面第 ' + ps.latest + ' 集'
        + (ps.base ? ('，季偏移 +' + ps.base + ' → 连续第 ' + ps.absLatest + ' 集') : '')
        + (ps.total ? ('（全 ' + ps.total + ' 集）') : '') + '，来源 ' + str(ps.platform || r.platform || ''))
      : ('官方排档期 ' + str(sub.title) + '：只取到播出进度「' + str(ps.label).slice(0, 60) + '」，按「期」更新不参与终点判定，来源 ' + str(ps.platform || r.platform || ''));
    audit('SUB_PLATFORM', platMsg,
      { id: sub.id, latest: ps.latest, abs: ps.absLatest, label: ps.label });
  } else if (r) {
    audit('SUB_PLATFORM_MISS', '官方排档期 ' + str(sub.title) + '：未取到确切集数（'
      + str(r.reason || '未知').slice(0, 80) + '），本轮到下一轮都不参与终点', { id: sub.id });
  }
  return ps;
}

function runSubscriptionSweep(opts) {
  opts = opts || {};
  var sweepOwner = acquireSweep(opts);
  if (!sweepOwner) {
    /* 3B：不再静默丢弃——记进待跑队列，当前轮收尾后自动补跑 */
    queueSweep(opts);
    return Promise.resolve({ skipped: true, queued: true,
      reason: '上一次巡检尚未结束，本轮已排队，结束后自动补跑' });
  }
  var sweepP;
  try {
    sweepP = autoMergeDuplicateSubs().catch(function (eM) {
      audit('SUB_AUTO_MERGE_ERR', '存量自愈合并异常：' + str(eM && eM.message).slice(0, 100), {});
      return null;
    }).then(function () { return runSubscriptionSweepInner(opts); });
  } catch (eAcq) {
    releaseSweep(sweepOwner, 'sync-error');
    throw eAcq;
  }
  return Promise.resolve(sweepP).then(function (repAcq) {
    /* 3A：通知推送、订阅历史落盘这些都算在轮内，全部结束才放锁 */
    releaseSweep(sweepOwner, 'done');
    return repAcq;
  }, function (errAcq) {
    releaseSweep(sweepOwner, 'error');
    throw errAcq;
  });
}

function runSubscriptionSweepInner(opts) {
  opts = opts || {};
  var st = loadState();
  /* v0.27.79：清掉过期的画质否决指纹，避免 qualityRejects 无限长。 */
  try {
    var qr0 = st.qualityRejects || {};
    var nowQ0 = Date.now();
    Object.keys(qr0).forEach(function (fp0) {
      var at0 = (qr0[fp0] && Date.parse(qr0[fp0].at)) || 0;
      if (!at0 || nowQ0 - at0 > QUALITY_REJECT_TTL_MS) delete qr0[fp0];
    });
  } catch (eQ0) {}
  /* v0.27.66：本轮开工前先把「临时盘到底有没有」核一遍（P0-1 回填集号 / P0-2 清孤儿），
   * 后面的暂存抑制、幂等去重、补搬全部以核实后的事实为准。 */
  var stgVerifyP = verifyStagingDirs(st).catch(function (eSv) {
    /* 核实本身绝不能把整轮巡检拖死：出错就当作“没核成”，后面的流程照旧 */
    audit('SUB_STAGING_VERIFY_ERR', '临时盘核实异常：' + str(eSv && eSv.message).slice(0, 80), {});
    return { skipped: 'error', error: str(eSv && eSv.message).slice(0, 80) };
  });
  /* v0.20.2：ended 订阅也要进巡检——每轮对一次账，盘上缺集就复活补追
   * v0.22.5：manual（完结状态未知、待人工确认）同样必须进巡检。
   * 旧逻辑只放 active/ended，TMDB 查不到完结状态时订阅被标 manual 后
   * 会永久掉出扫描、静默停更（光阴之外正是这样停掉的）。 */
  var subs = (st.subscriptions || []).filter(function (x) {
    if (x.status !== 'active' && x.status !== 'standing' && x.status !== 'ended' && x.status !== 'manual') return false;
    /* v0.31.7（Libin 2026-12-15）：不再因为「非4K拦截」把整条订阅挡在巡检之外。
     * 现在的口径是「未完结剧全程自动」——清晰度不明的候选只进待确认清单，
     * 订阅本身照常每轮巡检、按退避继续追别的集。旧版留下的这类 manual 由
     * applyReconcile 自动复活成 active，不需要人工点。 */
    /* v0.23.4 P2（WorkBuddy 复审）：ended 是零缺口终态，非手动巡检不再陪跑召回，
     * 省整轮 60s 预算；手动触发仍可强制复核对账。
     * v0.27.62：手动分两种——manual-check（查+缺才补）与 manual-force（强制搜），都放 ended 进来，
     * 前者在元数据轮零缺口时会被剔掉，后者才是真去搜。 */
    if (x.status === 'ended' && String(opts.trigger || '').indexOf('manual') !== 0) return false;
    if (opts.trigger === 'search-tick') {
      var dispatchedAt = Date.parse(str(x.searchDispatchAt)) || 0;
      var searchedAt = Date.parse(str(x.lastSearchAt)) || 0;
      if (dispatchedAt && searchedAt > dispatchedAt) return false;
    }
    /* v0.27.55（Libin 2026-11-22）：不再用 nextCheck 把 standing 挡在巡检之外。
     * 追平的剧每小时都要进一次「元数据轮」（只查 TMDB/豆瓣 + 回读盘上实收），
     * 零缺口不发资源搜索，有缺口才升级成完整巡检。降级逻辑在 metaTick 里做。 */
    /* 每剧独立调度：只跑本轮命中的订阅；未传 onlyIds 则全量（手动/兼容） */
    if (Array.isArray(opts.onlyIds) && opts.onlyIds.length) return opts.onlyIds.indexOf(x.id) >= 0;
    return true;
  });
  /* v0.23.9（WorkBuddy 裁决 C）：整轮预算不再死封 60s——按订阅数放大（每部 45s、底 60s、上限 6 分钟），
     并给每部订阅留 8s 底，避免排在后面的订阅只剩 1000ms 被慢站直接超时。 */
  var sweepSiteDeadline = Date.now() + Math.max(60000, Math.min(360000, subs.length * 45000));
  var p1Baseline = Object.create(null);
  (st.subscriptions || []).forEach(function (s) {
    if (!s || !s.id) return;
    p1Baseline[s.id] = {
      authorityTotal: Number(s.authorityTotal) || 0,
      missingEpisodes: Array.isArray(s.missingEpisodes) ? s.missingEpisodes.slice() : [],
      collected: Array.isArray(s.collected) ? s.collected.slice() : []
    };
  });
  var started = now();
  var report = { at: started, trigger: opts.trigger || 'auto', total: subs.length, done: 0,
    newEpisodes: 0, saved: 0, pending: 0, blocked: 0, failed: 0, ended: 0, errors: [], details: [] };

  if (!subs.length) {
    return Promise.resolve(report);
  }

  /* v0.27.69（Libin 口径）：每剧各记各的搜索倒计时。手动「重搜」只重置这一部的账，
   * 其他剧不受影响；自动轮由 metaTick/searchCheck 分别写各自的时间戳。 */
  if (opts.trigger === 'manual-force') {
    subs.forEach(function (s) { s.lastSearchAt = now(); });
    saveState(st);
  }

  var deps = {
    parseEpisode: Logic.parseEpisode,
    /* v0.27.0（P0-1）：非 4K 硬闸的两个注入点。
     * hiresVerdict 规则住在 subscriptions.js（单份），这里只注入「怎么从标题抽清晰度」，
     * 复用盘搜同一套 Pansou.resolutionOf，保证召回层与选源层判法一致。 */
    hiresVerdict: Subs.hiresVerdict,
    resolutionOf: Pansou.resolutionOf,
    /* v0.27.72：探盘后先算“这批能不能按 4K 先存”，落盘后再用真实宽高复核。 */
    qualityPlan: function (files, picks, sub, c) {
      try { return qualityPlanForSub(files, picks, sub, c); } catch (eQ) {
        audit('SUB_QUALITY_PLAN_ERR', '清晰度推断异常：' + str(eQ && eQ.message).slice(0, 100), {});
        return { ok: false, resolution: '', reason: '清晰度推断异常，按未确认拦下' };
      }
    },
    qualityRejected: function (c) {
      var fp = qualityRejectFingerprint(c);
      var qr = st.qualityRejects || {};
      var rec = fp && qr[fp];
      if (!rec) return false;
      var at = Date.parse(rec.at) || 0;
      if (at && Date.now() - at > QUALITY_REJECT_TTL_MS) {
        delete qr[fp];
        return false;
      }
      return true;
    },
    /* v0.27.60：4K 闸拦下的候选要能进「待确认」列表、并能被单条放行。
     * 指纹与坏源黑名单同口径（盘+分享ID），放行表只在命中时消费一次。 */
    fpOf: rejectFingerprint,
    hiresAllowed: function (fp) {
      if (!fp) return false;
      var stA = loadState();
      return !!(stA.hiresAllow && stA.hiresAllow[fp]);
    },
    hiresAllowConsume: function (fp) {
      if (!fp) return;
      var stC = loadState();
      if (stC.hiresAllow && stC.hiresAllow[fp]) {
        delete stC.hiresAllow[fp];
        if (stC.hiresPending) delete stC.hiresPending[fp];
        saveState(stC);
        audit('SUB_HIRES_ALLOW', '待确认放行已消费：' + fp, { fingerprint: fp });
      }
    },
    /* v0.21.0 探盘补缺三件套：列分享文件 → 按集挑最优码率 → 变成 onlyNames 正则
     * v0.21.4：115 密码分享匿名 snap 被拦时自动带已登录会话兜底 */
    probeShare: function (url, passcode) {
      var c115 = (credentialsMap()['115'] && credentialsMap()['115'].secret) || {};
      return Probe.probeShare(url, passcode, { cookie115: str(c115.cookie) });
    },
    /* v0.31.25：先对每轮少量 115/夸克分享做文件级预探盘，
     * 让真实单集体积参与选源排序；探盘结果会被后续落盘阶段复用。 */
    preProbeSelection: true,
    preProbePerDrive: 8, /* Muse 2026-12-25：多季整包逐季预探 */
    pickEpisodes: Logic.pickEpisodes,
    onlyNamesFor: Logic.onlyNamesFor,
    /* v0.21.3 夸克预检阈值：探盘阶段就能算出将转大小，超限候选直接跳过换源 */
    quarkMaxGB: quarkTaskMaxGB(),
    /* v0.27.17：候选入口两道闸的注入点。判法各自住在原处（黑名单在 server.js，
     * 预筛规则在 prefilter.js），这里只传「怎么判」，subscriptions.js 只管「在哪拦」。
     * 与 /api/auto 的 filterRejected 用同一个 rejectedResources 表，一处拉黑、两处生效。 */
    isRejected: isRejected,
    /* v0.27.21（选源双轨归一 · 方案 A）：只注入「谁先挑」的排序函数。
     * orchestrate.js 的 orderForSweep 是纯函数，判法仍是本文件与 subscriptions.js 里的闸；
     * 这样全链路只有一张盘优先级表（orchestrate.PRIORITY）。 */
    allocateOrder: function (items) { return Orchestrate.orderForSweep(items); },
    /* v0.27.18（Libin 定的「先紧后宽」）：紧档照旧，缺口熬过阈值才放宽候选身份，
     * 但分辨率永不参与预筛——4K 硬闸在 hiresVerdict 独立跑，宽档也照拦 1080p。
     * 阈值默认 6 小时，可用 config.CINE_WIDE_AFTER_HOURS 覆盖（临时收紧/放开不必改码）。 */
    prefilter: function (list, contract) {
      var stP = loadState();
      if (stP.config.CINE_PREFILTER_ENABLED === '0') return { list: list, report: { enabled: false } };
      /* 阈值口径：空/未配/非法 → 6 小时；显式 0 → 一律走宽档（给验证与应急用）。
       * 不能写成 Number(x) || 6——那样 '0' 会被当成没配，想立刻放宽时反而不生效（0.27.19 现场踩到）。 */
      var rawWide = stP.config.CINE_WIDE_AFTER_HOURS;
      var rawEmpty = (rawWide === undefined || rawWide === null || String(rawWide).trim() === '');
      var wideAfter = (rawEmpty || !isFinite(Number(rawWide))) ? 6 : Number(rawWide);
      var gapH = Number(contract && contract.gapAgeHours) || 0;
      var wide = gapH >= wideAfter;
      /* v0.27.66：追更订阅一律跳过「年份」这一条。
       * 长番/年番的候选标题普遍标“最新年份”（仙逆 2023 的 2026 新集会被写 2026），
       * 按契约年份 ±1 判会整批误杀——比噪声更贵。片名覆盖率、衍生内容、NSFW、
       * 集类型照常判；分辨率永不进预筛（4K 硬闸独立跑）。 */
      var res = Prefilter.screenCandidates(list, contract || {}, wide
        ? { enabled: true, checkYear: false, minTitleCoverage: 0.45 }   // 宽档：放宽片名覆盖率
        : { enabled: true, checkYear: false });                         // 紧档：其余规则全开
      res.report.tier = wide ? 'wide' : 'tight';
      res.report.gapAgeHours = gapH;
      return res;
    },
    /* v0.31.6：通道健康必须驱动分配，不能闷头往死通道投任务。
     * 2026-12-14 实测：OpenList 里夸克挂载列目录返回 code 500（/api/adapters 判 quark=missing），
     * 而影契自己存的夸克 cookie 是好的——两边凭据不同步。结果云初令（只有夸克有货）
     * 每 25 分钟投一次、每次 32003，整整空转一夜，没有任何一处告警。
     * 现在：LAST_PROBE 里该盘不是 ready，就直接不投该盘候选，并记一条 SUB_DRIVE_DOWN。 */
    driveDown: function (drive) {
      var d = str(drive).toLowerCase();
      if (!d) return false;
      var p = LAST_PROBE;
      if (!p || !p.drives) return false;
      var at = Date.parse(p.probedAt || '');
      /* 探针超过 40 分钟视为过期，不拿旧结论拦人 */
      if (!at || Date.now() - at > 40 * 60 * 1000) return false;
      var rec = p.drives[d];
      if (!rec) return false;
      return !/^ready$/i.test(str(rec.status));
    },
    /* v0.31.5：坏种子（提交 ok 但零新增）直接换源，24 小时内不再下发。
     * 云初令实测：20cdb8b7… / c0d6fc41… 每 25 分钟提交一次 115 离线，115 每次都回 ok，
     * 但 files 里永远只有第 7 集——标题写「更新至 15 集」的残缺包。重投一万次也生不出新集。 */
    badSeed: (function () {
      var stB = loadState();
      var nowB = Date.now();
      var keep = {};
      var srcB = (stB && stB.badSeeds) || {};
      Object.keys(srcB).forEach(function (k) {
        var v = srcB[k] || {};
        var t = Date.parse(v.at || '');
        if (t && nowB - t < 24 * 3600 * 1000) keep[k] = true;
      });
      return function (c) {
        var br = str(c && (c.drive || c.brand)).toLowerCase();
        var sid = str(c && (c.infoHash || c.shareId)).toLowerCase();
        if (br !== 'magnet' && br !== 'ed2k') return false;
        if (!sid) return false;
        return !!keep[br + ':' + sid];
      };
    })(),
    /* v0.27.6（混乱逻辑②-补）：磁力/ed2k 离线重复投保的判重钩子。
     * 实测 2026-11-20 03:42 与 03:45 两轮，同样两条磁力 9e19e15d… / d84e88db… 各提交一次 115 离线任务，
     * 落盘记录 files 为空（只等 115 后台拉），每轮重复提交既无收益又会堆一串离线任务。
     * 口径：同一 (brand + infoHash) 近 6 小时内已提交且未判失败，就不重复下发。 */
    alreadySubmitted: (function () {
      var stS = loadState();
      var since = Date.now() - 6 * 3600 * 1000;
      var keys = {};
      (stS.saves || []).forEach(function (s) {
        if (!s || !s.ok) return;
        var t = Date.parse(s.at || '');
        if (!(t >= since)) return;
        var br = str(s.link && s.link.brand).toLowerCase();
        var sid = str(s.link && s.link.shareId).toLowerCase();
        if ((br === 'magnet' || br === 'ed2k') && sid) keys[br + ':' + sid] = true;
      });
      return function (c) {
        var br = str(c && (c.drive || c.brand)).toLowerCase();
        var sid = str(c && (c.infoHash || c.shareId)).toLowerCase();
        if ((br === 'magnet' || br === 'ed2k') && sid) return !!keys[br + ':' + sid];
        return false;
      };
    })(),
    /* v0.27.8：低清候选被拦时，判断该订阅是否还有合规 4K 中转在跑——
     * relay job 不带 subId，用 dstDir 与订阅目标目录做后缀匹配。
     * 光阴之外实测：1080p 壳每轮被拦，若不看在跑中转，4K 链路会被连带暂停。 */
    relayInflightFor: (function () {
      var dirs = [];
      (loadState().relayJobs || []).forEach(function (jb) {
        if (jb && jb.state === 'pending' && jb.dstDir) dirs.push(str(jb.dstDir));
      });
      return function (targetDir) {
        var rel = str(targetDir);
        if (!rel) return false;
        return dirs.some(function (d) { return d === rel || d.slice(-rel.length - 1) === '/' + rel; });
      };
    })(),
    audit: audit,
    search: function (keyword, sub) {
      // 盘搜对「剧名 + S01」这类拼接词命中率极低（实测「三体 S01」=0 条，
      // 「三体」=401 条）。所以永远用纯剧名召回，季号留给 parseEpisode 过滤。
      // v0.21.0 固定搜索逻辑：纯剧名命中不足（<5 条）且订阅还缺集时，
      // 按 keywordVariants 追加两轮（+年份 / +高码率），合并去重——
      // 实测「伟大的长征」高码率包藏在标题带「HDR/高码率」的结果里。
      function clean(r) {
        if (!r || !r.ok) return [];
        /* v0.21.1：磁力也放行——115 web 签名离线通道已打通（pan115.offlineWebAdd） */
        return (Array.isArray(r.candidates) ? r.candidates : []);
      }
      var title = sub.title || keyword;
      /* v0.23.3：订阅召回按 WorkBuddy 裁决分级——首补/缺口≥3 集给 45s 等慢站（SeedHub 约40s）；
       * 日常巡检只给 8-10s 做增量。单剧与整轮都封顶，慢站超时标 siteTimedOut，不静默砍。
       * v0.28.7 7A（Libin 口径）：资源站 45 秒内能给出好结果就值得等，日常增量从 10s 提到 30s，
       * 仍低于 45s 的「公平预算」线，所以这种超时只记日志、不进熔断计数。 */
      var collectedN = Array.isArray(sub.collected) ? sub.collected.length : 0;
      var missingN = Array.isArray(sub.missingEpisodes) ? sub.missingEpisodes.length : 0;
      var needFull = !Number(sub.authorityTotal) || collectedN === 0 || missingN >= 3;
      var subSiteMs = needFull ? 45000 : 30000;
      var subSiteDeadline = Date.now() + subSiteMs;
      function once(kw) {
        var remain = Math.min(subSiteDeadline - Date.now(), sweepSiteDeadline - Date.now());
        if (!(remain > 0)) return Promise.resolve({ ok: false, error: '本轮搜索预算已用完', candidates: [], stats: null });
        var q = subscriptionRecallQuery(kw, sub, remain);
        if (needFull) q.waitSites = true;
        var timeoutResult = { ok: false, error: '本轮搜索达到时间预算', candidates: [], stats: null };
        return withTimeout(recallAll(q), remain, timeoutResult).then(function (wrapped) {
          return wrapped && wrapped.timedOut ? timeoutResult : (wrapped && wrapped.value) || timeoutResult;
        });
      }
      /* QQ 作为辅助召回：先按片名挑已入库链接，最终由选源层按 provider
       * 排序（115 > 磁力 > 电驴 > 夸克），仅在同盘内优先 QQ 候选。
       * 来源策略、4K 硬闸/黑名单/预筛/探盘仍逐候选执行。 */
      var qqList = qqCandidatesFor(sub);
      if (qqList.length) {
        audit('SUB_QQ', 'QQ 群消息命中 ' + qqList.length + ' 条（按盘优先级排序，同盘 QQ 优先）：'
          + qqList.slice(0, 3).map(function (c) {
            return str(c.title).slice(0, 24) + ' → ' + String(c.url).replace(/^https?:\/\//, '').slice(0, 28);
          }).join('、'), { id: sub.id, qq: qqList.length });
      }
      var identityP = Promise.resolve();
      if ((!sub.originalTitle || !String(sub.originalTitle).trim()) && sub.tmdbId) {
        identityP = Tmdb.detail('series', sub.tmdbId, tmdbOpts(loadState())).then(function (meta) {
          if (meta && meta.ok) {
            sub.originalTitle = str(meta.originalTitle || '').trim();
            if (meta.title && !sub.tmdbName) sub.tmdbName = str(meta.title);
          }
        }).catch(function () {});
      }
      var chainP = identityP.then(function () { return once(title); }).then(function (r1) {
        var n1 = Array.isArray(r1 && r1.candidates) ? r1.candidates.length : 0;
        audit('SUB_SEARCH', '订阅召回 ' + title + ' → ' + n1 + ' 条'
          + (r1 && !r1.ok ? '（' + String(r1.error || '').slice(0, 60) + '）' : ''), { id: sub.id });
        var gaps = Array.isArray(sub.searchQueryMissingEpisodes) ? sub.searchQueryMissingEpisodes.slice()
          : (Array.isArray(sub.missingEpisodes) ? sub.missingEpisodes.slice() : []);
        sub.searchExpansionRequestedGaps = gaps.slice();
        var priorTerms = Array.isArray(sub.searchExpansionSeenQueries) ? sub.searchExpansionSeenQueries.slice() : [];
        var history = Subs.historicalShareCandidates((loadState().saves || []), sub, {
          missingEpisodes: gaps,
          targetDirs: gaps.map(function (ep) { return Subs.renderTarget(sub, ep); }),
          nowMs: Date.now(), limit: 5
        });
        if (history.length) audit('SUB_HISTORY_REVIEW', '复查历史成功分享 ' + history.length
          + ' 条（仍须实时验活、探盘、4K/磁力健康度及 CD2 核验）', { id: sub.id, count: history.length });
        var expansion = gaps.length ? Subs.planExpansionQueries(sub, {
          missingEpisodes: gaps, excludeQueries: [title].concat(priorTerms),
          maxEpisodeQueries: 8, prioritizeEpisodes: true, limit: 2
        }) : [];
        var expanded = [];
        var seen = Object.create(null);
        function merge(got) {
          (Array.isArray(got) ? got : []).forEach(function (c) {
            var key = str(c && (c.url || c.shareId || c.infoHash));
            if (!key || seen[key]) return;
            seen[key] = true;
            expanded.push(c);
          });
        }
        var executedTerms = [];
        /* Historical shares are leads only. They enter the normal LinkCheck,
         * live probe, magnetic-health, strict-4K, and save/CD2 pipeline. */
        merge(history);
        merge(clean(r1));
        var expansionChain = expansion.reduce(function (chain, term) {
          return chain.then(function () {
            if (Date.now() >= subSiteDeadline || Date.now() >= sweepSiteDeadline) return;
            return once(term.query).then(function (r) {
              var got = clean(r);
              merge(got);
              priorTerms.push(term.query);
              executedTerms.push(term.query);
              audit('SUB_SEARCH_EXPAND', '缺集扩搜[' + term.kind + '] ' + term.query + ' → ' + got.length + ' 条',
                { id: sub.id, episode: term.episode || 0 });
            }).catch(function (e) {
              priorTerms.push(term.query);
              executedTerms.push(term.query);
              audit('SUB_SEARCH_EXPAND_ERR', '扩搜词失败：' + term.query + '（' + str(e && e.message).slice(0, 70) + '）', { id: sub.id });
            });
          });
        }, Promise.resolve());
        return expansionChain.then(function () {
          sub.searchExpansionSeenQueries = priorTerms.slice(-96);
          sub.searchExpansionRound = Math.min(8, (Number(sub.searchExpansionRound) || 0) + (executedTerms.length ? 1 : 0));
          sub.searchExpansionLastQueries = executedTerms.slice();
          return expanded;
        });
      });
      return chainP.then(function (list) {
        /* The common exit covers recalled, historical, and QQ candidates alike;
         * excluded QQ providers must also be removed before share enrichment. */
        var allowed = mergeSubscriptionCandidates(list, qqList, sub);
        if (!allowed.some(function (c) { return c._qq; })) return allowed;
        /* 这轮若有当天新排播缺口，QQ 整季包留给 subscriptions.inspectOne：
         * 它先核实群分享时间，再过日期资格门，之后才能探盘；不能在这里抢先列文件。 */
        if (Subs.pendingAirFloors && Subs.pendingAirFloors(sub).length) return allowed;
        /* 整季目录型 QQ 分享：先探出真实集号区间再交给选源层 */
        return enrichQqCandidates(allowed, sub).then(function () { return allowed; });
      });
    },
    listShare: function (sub) {
      // 分享型订阅：列 115 分享内文件，与上次快照 diff 出新增
      return LinkCheck.listShareFiles(sub.shareUrl, sub.sharePasscode).then(function (r) {
        if (!r || !r.ok) return [];
        var fresh = Subs.diffShareFiles(sub.shareFiles || [], r.files || []);
        // 单个文件没有独立分享链，不能冒充 candidate 落盘；只打标记让上层通知
        return fresh.map(function (f) {
          return { title: f.name, size: f.size, name: f.name,
            url: '', _shareOnly: true, note: '分享内新文件（需人工转存）' };
        });
      }).catch(function () { return []; });
    },
    precheck: function (cands) {
      return LinkCheck.checkMany(cands.map(function (c) {
        return { url: c && c.url || '', passcode: c && (c.passcode || c.password) || '' };
      }), { limit: cands.length, concurrency: 4 }).catch(function () { return null; });
    },
    /* v0.26.1（裁决27）：只读对账专用回读——只读目标层散集，不钻整包壳。
     * 与上面的 reconcile 分开：巡检的钻壳逻辑防重复下载、保持不动；
     * 清账端点若共用会把壳内整包回填成已收，清账静默失效。
     * v0.27.1：实现提到模块作用域（reconcileTopRead），/reconcile 端点不再依赖巡检内部的 deps。 */
    reconcileTop: function (sub) {
      return reconcileTopRead(sub);
    },
    reconcile: function (sub) {
      /* v0.20.2：巡检对账——回读订阅主盘目录实际文件，盘上有货以盘为准 */
      var oRc = openlistConfig(loadState().config);
      /* v0.23.6：共享目录（如 /影契 根）里同时躺着别的剧，按集号裸扫会把别人的集算进本订阅。
         这里把「其他订阅的标题」当排他词：文件名命中他剧标题就跳过，只看本剧文件。 */
      var rel = Subs.renderTarget(sub, 1);
      /* v0.27.54：排他词要排除「落在同一目录」的订阅，否则同剧共用目录时整层文件都被当成他剧跳过 */
      var others = otherTitleKeys(sub.id, rel);
      var sink = str(sub.principalSink);
      /* v0.31.17：历史订阅缺 principalSink 时固定回读 115 主盘，
       * lastSave.sink 可能是夸克临时中转盘，不能计入主盘实收。 */
      if (!sink) {
        sink = '115';
        audit('SUB_REC_SINK_FALLBACK', '对账兜底：' + str(sub.title) + ' 订阅记录缺 principalSink → 按 115 主盘回读', { id: sub.id });
      }
      /* v0.22.3：115 查验改走 verify115（CloudDrive2 本地回读），避开 115 官方接口风控；
       * 只在「查验盘上文件到没到位」时切，落盘/转存目标盘路径仍用 paths[sink]，其余不变。 */
      var useVerify = (sink === '115' && str(oRc.verify115)) ? true : false;
      var root = useVerify ? str(oRc.verify115) : oRc.paths[sink];
      audit('SUB_REC_CFG', '对账配置: sink=' + sink + ' root=' + str(root) +
        ' tokenLen=' + String(oRc.token || '').length + ' base=' + str(oRc.baseUrl), {});
      if (!root) {
        audit('SUB_REC_SKIP', '对账跳过：' + sub.title + ' sink=' + sink + ' 无挂载根', {});
        return Promise.resolve(null);
      }
      var rel = Subs.renderTarget(sub, 1);
      /* 阿里/115 源盘首次 refresh 列目录偶发超时，失败重试一次 */
      return reconcileCollected(oRc.baseUrl, oRc.token, root, rel, sub.season, 3, others, { dedupe: true, deferDedupe: opts.trigger === 'qq-event', subId: sub.id, title: sub.title, aliases: [sub.originalTitle].concat(sub.aliases || []), seasonMap: sub.seasonMap })
        .then(function (eps) {
          if (eps) return eps;
          return Promise.resolve().then(function () {
            return reconcileCollected(oRc.baseUrl, oRc.token, root, rel, sub.season, 3, others, { dedupe: true, deferDedupe: opts.trigger === 'qq-event', subId: sub.id, title: sub.title, aliases: [sub.originalTitle].concat(sub.aliases || []), seasonMap: sub.seasonMap });
          }).catch(function () { return null; });
        })
        .then(function (eps) {
        audit('SUB_REC', '对账 ' + sub.title + ' ' + root + '/' + rel + ' → ' +
          (eps ? ('实收 ' + eps.length + ' 集') : '回读失败(保留原账)'), {});
        return eps;
      });
    },
    checkEnded: function (sub) {
      var cfg = (loadState().subscriptionConfig || {});
      var allowStop = cfg.autoStopOnEnded !== false;
      /* v0.27.83：即使关闭了「自动停追」，也要继续取 TMDB 的下一集档期与真实 status；
       * 只是把 ended 置 null，不让它自动停，不再因为关自动停而连档期都看不到。 */
      function keepInfo(e) {
        e = e || {};
        if (allowStop) return e;
        return Object.assign({}, e, {
          ended: null, tmdbEnded: e.ended, source: e.source || 'off', reason: '自动停追已关闭'
        });
      }
      if (!sub.tmdbId && !sub.doubanId) {
        /* v0.20.1：历史订阅没绑 TMDB 的，巡检时自动补绑一次，绑定成功继续查完结 */
        return Tmdb.searchSeries(sub.title, Object.assign(tmdbOpts(loadState()), { year: sub.year }))
          .then(function (hit) {
            if (hit && hit.found && hit.id && yearClose(hit.firstAirDate, sub.year)) {
              var stB = loadState();
              var mine = (stB.subscriptions || []).filter(function (x) { return x.id === sub.id; })[0];
              if (mine) {
                mine.tmdbId = String(hit.id);
                mine.tmdbName = hit.name || '';
                saveState(stB);
                sub.tmdbId = String(hit.id);
                audit('SUB_TMDB', '巡检补绑 TMDB：' + sub.title + ' → #' + hit.id, { id: sub.id });
                return Tmdb.resolveEnded(Object.assign(tmdbOpts(stB), { tmdbId: sub.tmdbId, doubanId: sub.doubanId })).then(keepInfo);
              }
            }
            return { ended: null, source: 'none', reason: '未绑定 TMDB/豆瓣，等人工确认' };
          });
      }
      return Tmdb.resolveEnded(Object.assign(tmdbOpts(loadState()), {
        tmdbId: sub.tmdbId, doubanId: sub.doubanId
      })).then(keepInfo);
    }
  };

  /* v0.27.55（Libin 2026-11-22 口径）：每小时先跑「元数据轮」。
   * 只做两件事：查 TMDB/豆瓣已播集数 + 回读盘上实收。
   * 零缺口 → 只更新 lastCheck / nextCheck / progress，本轮不发资源搜索；
   * 有缺口 → 状态改回 active，本轮继续走下面的完整巡检去搜资源。
   * manual 触发不降级，永远走完整巡检。
   * v0.27.61：间隔与「能不能搜」都由全局节奏决定：元数据轮按 metaIntervalMin。
   * v0.27.64（Libin 口径）：查不是搜的限速器——查出缺口就当场搜，不等 searchIntervalMin；
   *   搜完把 lastSearchAt 重置，之后才按 searchIntervalMin 重新倒计时。
   *   只有「自动搜索关闭」或「不在搜索时段」这两种情况才留缺口等下一轮。 */
  var paceNow = paceCfg(loadState().subscriptionConfig);
  deps.metaIntervalMin = paceNow.metaIntervalMin;
  /* v0.27.62（Libin 口径）：手动按钮语义定死——
   * manual-check（全局「立即巡检」）：先查已播 + 回读盘上实收，有缺口才补搜；不受搜索间隔/时段限制，
   *   但「零缺口不搜」这条不变；ended 也可以查，查完零缺口就不搜。
   * manual-force（每剧「重搜」）：跳过元数据判定，直接对这一部强制搜一轮资源。 */
  var manualKind = String(opts.trigger || '').indexOf('manual') === 0;
  /* v0.27.71：QQ 群消息是最高触发优先级——入库即查，不受搜索间隔/时段/倒计时限制。 */
  var qqKind = opts.trigger === 'qq-event';
  var searchGate0 = (opts.trigger === 'manual-force' || qqKind)
    ? { ok: true, nextAt: Date.now(), reason: qqKind ? 'QQ 群消息触发（最高优先级）' : '手动强制重搜' }
    : (manualKind ? { ok: true, nextAt: Date.now(), reason: '手动巡检（不受搜索间隔/时段限制）' }
      : searchGate(loadState(), Date.now()));
  var searchUsed = false;
  function p1ApplySearchOutcome(subState, savedRows, reconciledNow) {
    if (!subState || !Array.isArray(subState.searchExpansionRequestedGaps)) return;
    var before = subState.searchExpansionRequestedGaps.map(Number).filter(function (n) { return n > 0; });
    var after = Array.isArray(subState.missingEpisodes) ? subState.missingEpisodes.map(Number) : [];
    var stagingAt = Date.parse(str(subState.staging && subState.staging.at)) || 0;
    var stagingInFlight = !!(stagingAt && Date.now() - stagingAt < HEDGE_GRACE_MS
      && (subState.staging.unparsed || Number(subState.staging.files) > 0
        || Array.isArray(subState.staging.episodes) && subState.staging.episodes.length > 0));
    var transfer = pendingRelayForSub(loadState(), subState) || stagingInFlight || (savedRows || []).some(function (r) {
      return r && r.ok && (r.pending || r.needsRelay);
    });
    var remainingQueries = Subs.planExpansionQueries(subState, {
      missingEpisodes: after,
      excludeQueries: [subState.title].concat(subState.searchExpansionSeenQueries || []),
      limit: 24
    }).length;
    var decision = Subs.shouldExpandAfterReconcile({
      reconciled: reconciledNow === true,
      missingBefore: before, missingAfter: after,
      remainingQueries: remainingQueries, round: Number(subState.searchExpansionRound) || 0,
      maxRounds: 8, transferInFlight: transfer
    });
    var covered = before.filter(function (ep) { return after.indexOf(ep) < 0; }).length;
    var patch = Adaptive.recordSearchOutcome(subState, {
      requestedEpisodes: before, remainingEpisodes: after, coveredEpisodes: covered,
      pending: transfer || reconciledNow !== true,
      sourceFound: Number(subState.searchExpansionSourceFound) > 0,
      error: !!subState.searchExpansionError
    }, { now: Date.now(), searchIntervalMin: paceNow.searchIntervalMin,
      /* Muse 2026-12-25：有进展且扩搜判定继续时 1 分钟后立即续轮补缺，
       * 不再写死等 20 分钟（《新聊斋》首轮补 11 集后干等、第二轮零进展又等 20 分钟）。 */
      partialRetryMin: decision.continue ? 1 : 20, verifyIntervalMin: 10 });
    Object.assign(subState, patch, {
      searchExpansionContinue: !!decision.continue,
      searchExpansionStopReason: decision.reason,
      searchExpansionLastFilled: covered
    });
    subState.nextCheck = after.length ? patch.searchNextAt : (subState.metaNextAt || '');
    if (after.length === 0) {
      subState.searchExpansionRound = 0;
      subState.searchExpansionSeenQueries = [];
      subState.searchExpansionLastQueries = [];
      subState.searchExpansionContinue = false;
    }
    delete subState.searchExpansionRequestedGaps;
    delete subState.searchExpansionSourceFound;
    delete subState.searchExpansionError;
    delete subState._p1Reconciled;
    audit('SUB_SEARCH_OUTCOME', 'CD2 对账后缺集 ' + before.length + '→' + after.length + '，实补 ' + covered
      + ' 集；' + (decision.continue ? '继续分轮扩搜' : '暂停扩搜：' + decision.reason)
      + (transfer ? '（有在途任务，先等核验）' : ''), { id: subState.id, before: before.length,
        after: after.length, covered: covered, continue: !!decision.continue, reconciled: reconciledNow === true });
  }

  /* v0.27.71：官方排档期探针。只在「该查」的时候打官方页，不跟着每次元数据轮白跑。
   * 快查窗口 = 北京时间 09:50-11:10、17:50-20:10（覆盖 10:00 / 18:00 更新），窗口内 10 分钟一次；
   * 窗口外 60 分钟一次。QQ 消息走另一条更快的通道，不依赖这里。 */
  function bjClock(ms) {
    var d = new Date(Number(ms) + 8 * 3600 * 1000);
    return { h: d.getUTCHours(), m: d.getUTCMinutes(), hhmm: ('0' + d.getUTCHours()).slice(-2) + ':' + ('0' + d.getUTCMinutes()).slice(-2) };
  }
  function inPlatformQuickWindow(ms) {
    var t = bjClock(ms).hhmm;
    return (t >= '09:50' && t <= '11:10') || (t >= '17:50' && t <= '20:10');
  }
  function platformDueMs(sub, ms) {
    var ps = (sub && sub.platformSchedule) || null;
    if (!ps || (!ps.url && !ps.platform)) return 0;
    /* v0.27.85：官方排档期跟着全局档期检查间隔走，不再固定 10/60 分钟。 */
    var gap = paceNow.metaIntervalMin * 60 * 1000;
    var last = Date.parse(str(ps.at)) || 0;
    return (!last || ms - last >= gap) ? ms : 0;
  }

  var platformProbedAt = 0;

  /* Muse 2026-12-25 auto: 元数据轮三方对账自愈。
   * seasonMap 缺失自动派生回填、壳自动拆、重复自动去、问题持久化 reconcileAudit，
   * 修不了才 queueReconcileAlert（同轮合并+24h冷却推送，巡检汇总保持关闭）。 */
  function autoHealMeta(sub, eps, endInfo, top) {
    var expectedMap = (endInfo && Array.isArray(endInfo.seasons))
      ? Subs.deriveSeasonMap(endInfo.seasons, { airedBySeason: endInfo.airedBySeason, today: autoTodayBj() }) : [];
    var backfillP = Promise.resolve();
    if (expectedMap.length > 1) {
      var curMap = Subs.cleanSeasonMap(sub.seasonMap);
      var isPrefix = JSON.stringify(curMap) === JSON.stringify(expectedMap.slice(0, curMap.length));
      if (!curMap.length || (isPrefix && expectedMap.length > curMap.length)) {
        sub.seasonMap = expectedMap.slice();
        backfillP = mutateState(function (stH) {
          var cur = (stH.subscriptions || []).filter(function (x) { return x.id === sub.id; })[0];
          if (cur) cur.seasonMap = expectedMap.slice();
          return null;
        }).then(function () {
          audit('SUB_SEASONMAP_BACKFILL', 'seasonMap 自动派生回填：' + sub.title
            + ' [' + expectedMap.join(',') + ']', { id: sub.id });
        }).catch(function () {});
      }
    }
    return backfillP.then(function () {
      var shellEps = [];
      ((top && top.shells) || []).forEach(function (sh) {
        (sh.eps || []).forEach(function (n) { if (shellEps.indexOf(n) < 0) shellEps.push(n); });
      });
      var hasShells = !!(top && top.ok && Array.isArray(top.dirs) && top.dirs.length);
      var splitP = hasShells
        ? runAutoSplit(sub, { trigger: 'meta' }).catch(function () { return { ok: false, failed: [{ stage: 'exception' }] }; })
        : Promise.resolve(null);
      return splitP.then(function (splitRes) {
        var dupEps = (top && top.duplicateEps) || [];
        var needDedupe = dupEps.length > 0 || !!sub.pendingDedupe;
        var dedupeP = Promise.resolve(null);
        if (needDedupe && opts.trigger !== 'qq-event') {
          var oH = openlistConfig(loadState().config);
          var sinkH = str(sub.principalSink) || '115';
          var rootH = oH.paths[sinkH];
          if (rootH && oH.token) {
            var relH = Subs.renderTarget(sub, 1);
            dedupeP = dedupeFlatDir(oH.baseUrl, oH.token,
              rootH.replace(/\/+$/, '') + '/' + relH.replace(/^\/+/, ''),
              sub.season, relH,
              { title: sub.title, aliases: [sub.originalTitle].concat(sub.aliases || []), seasonMap: sub.seasonMap, excludeTitles: otherTitleKeys(sub.id, relH) })
              .catch(function () { return null; });
          }
        }
        return dedupeP.then(function (dedupeRes) {
          var changed = !!(splitRes && (splitRes.moved || splitRes.deletedLeftover || splitRes.shellsRemoved))
            || !!(dedupeRes && dedupeRes.duplicateFiles);
          var rereadP = changed
            ? Promise.resolve(deps.reconcile(sub)).catch(function () { return eps; })
                .then(function (eps2) {
                  return reconcileTopRead(sub).catch(function () { return top; })
                    .then(function (top2) { return { eps: Array.isArray(eps2) ? eps2 : eps, top: top2 || top }; });
                })
            : Promise.resolve({ eps: eps, top: top });
          return rereadP.then(function (rr) {
            var epsF = rr.eps, topF = rr.top;
            var shellEpsF = [];
            ((topF && topF.shells) || []).forEach(function (sh) {
              (sh.eps || []).forEach(function (n) { if (shellEpsF.indexOf(n) < 0) shellEpsF.push(n); });
            });
            var authH = Subs.resolveAuthority ? Subs.resolveAuthority(endInfo, sub) : (Number(sub.authorityTotal) || 0);
            if (!authH) authH = Number(sub.authorityTotal) || 0;
            var emptyRead = !!(epsF && !epsF.length && (sub.collected || []).length
              && topF && topF.ok && !(topF.fileCount > 0));
            var prev = sub.reconcileAudit || {};
            var readOk = !!epsF && !emptyRead; /* top层读失败但主回读成功不算读盘失败 */
            /* Muse 2026-12-25：盘面集数连续多轮不变且仍有缺口 = 落盘零进展 */
            var diskCountNow = ((topF && topF.eps) || epsF || []).length;
            var noProg = (prev && Number(prev.diskCount) === diskCountNow && authH > diskCountNow)
              ? (Number(prev.noProgressRounds) || 0) + 1 : 0;
            var verdict = Subs.threeWayVerdict({
              noProgressRounds: noProg,
              authorityTotal: authH, startEpisode: Number(sub.startEpisode) || 1,
              collected: sub.collected || [], diskEps: (topF && topF.eps) || epsF || [],
              shellEps: shellEpsF, duplicateEps: (topF && topF.duplicateEps) || [],
              ambiguous: (topF && topF.ambiguous) || [],
              seasonMap: sub.seasonMap, expectedSeasonMap: expectedMap,
              readOk: readOk,
              readFailStreak: readOk ? 0 : (Number(prev.readFailStreak) || 0) + 1,
              ambiguousStreak: ((topF && topF.ambiguous) || []).length
                ? (Number(prev.ambiguousStreak) || 0) + 1 : 0,
              splitFailed: !!(splitRes && splitRes.failed && splitRes.failed.length),
              authorityUnknownSince: authH ? 0 : (Number(prev.authorityUnknownSince) || Date.now()),
              gapSinceMs: Date.parse(str(sub.gapSince)) || 0,
              noSource: (Number(sub.searchExpansionRound) || 0) >= 3 || (Number(sub.failures) || 0) > 0,
              now: Date.now()
            });
            var auditRec = Object.assign({}, verdict, {
              at: now(), noProgressRounds: noProg,
              readFailStreak: readOk ? 0 : (Number(prev.readFailStreak) || 0) + 1,
              ambiguousStreak: ((topF && topF.ambiguous) || []).length
                ? (Number(prev.ambiguousStreak) || 0) + 1 : 0,
              authorityUnknownSince: authH ? 0 : (Number(prev.authorityUnknownSince) || Date.now()),
              split: splitRes ? { moved: splitRes.moved || 0, deletedLeftover: splitRes.deletedLeftover || 0,
                shellsRemoved: splitRes.shellsRemoved || 0, kept: (splitRes.kept || []).length } : null
            });
            return mutateState(function (stH2) {
              var cur = (stH2.subscriptions || []).filter(function (x) { return x.id === sub.id; })[0];
              if (cur) {
                cur.reconcileAudit = auditRec;
                if (!((topF && topF.duplicateEps) || []).length && cur.pendingDedupe) delete cur.pendingDedupe;
              }
              return null;
            }).catch(function () { return null; }).then(function () {
              sub.reconcileAudit = auditRec;
              if (verdict.humanNeeded) queueReconcileAlert(sub, verdict);
              if (verdict.status !== 'consistent' || changed) {
                audit('SUB_RECONCILE_VERDICT', '三方对账 ' + sub.title + '：' + verdict.status
                  + ' 权威' + verdict.authorityTotal + '/账面' + verdict.collectedCount
                  + '/盘面' + verdict.diskCount + ' 缺' + verdict.gaps.length
                  + ' 壳内独有' + verdict.shellOnly.length + ' 重复' + verdict.duplicateEps.length
                  + (verdict.actions.length ? ' 动作:' + verdict.actions.join(',') : ''),
                  { id: sub.id, reasons: verdict.reasons });
              }
              return { eps: emptyRead ? null : epsF, top: topF, verdict: verdict };
            });
          });
        });
      });
    });
  }

  function metaTick(sub) {
    /* v0.28.8（B 批）：综艺走按期对账（期≠集），不跟剧集的集号终点混算，也不白拉一次剧集对账 */
    var psV0 = Subs.normalizePlatformSchedule(sub.platformSchedule || {});
    if (psV0.varietyMode) {
      var psVarP = Promise.resolve(psV0);
      if (deps.platformProbe !== false && platformDueMs(sub, Date.now())) {
        var msV = Date.now();
        psVarP = PlatformSchedule.probe(sub).then(function (r) {
          return applyPlatformResult(sub, r || {}, msV);
        }).catch(function (e) {
          return applyPlatformResult(sub, { ok: false, reason: str(e && e.message || e).slice(0, 120) }, msV);
        });
      }
      return psVarP.then(function (psNew) { return varietyTick(sub, psNew || psV0); });
    }
    var platformInfoP = Promise.resolve(null);
    if (deps.platformProbe !== false && platformDueMs(sub, Date.now())) {
      platformProbedAt = Date.now();
      platformInfoP = PlatformSchedule.probe(sub).then(function (r) {
        return applyPlatformResult(sub, r || {}, platformProbedAt);
      }).catch(function (e) {
        return applyPlatformResult(sub, { ok: false, reason: str(e && e.message || e).slice(0, 120) }, platformProbedAt);
      });
    }
    return Promise.all([
      Promise.resolve(deps.reconcile(sub)).catch(function () { return null; })
        .then(function (eps0) {
          return reconcileTopRead(sub).catch(function () { return null; })
            .then(function (top0) { return [eps0, top0]; });
        }),
      Promise.resolve(deps.checkEnded(sub)).catch(function () { return null; }),
      platformInfoP
    ]).then(function (rs) {
      var eps = Array.isArray(rs[0][0]) ? rs[0][0].slice().sort(function (a, b) { return a - b; }) : null;
      var topLv = rs[0][1] || null;
      var endInfo = rs[1];
      var platInfo = rs[2] || null;
      return autoHealMeta(sub, eps, endInfo, topLv).then(function (healed) {
      eps = healed.eps;
      var auth = Subs.effectiveAuthority
        ? Subs.effectiveAuthority(endInfo, sub, Date.now())
        : Subs.resolveAuthority(endInfo, sub);
      var startE = Number(sub.startEpisode) || 1;
      var have = {};
      (eps || []).forEach(function (n) { have[Number(n)] = 1; });
      /* v0.27.60：权威集数不得低于盘上已收最大集（pinDir 共用目录除外），
         否则 TMDB 滞后时界面会写「已收 168 / 已播 167」，还把已收的集算成区间外。 */
      if (eps && eps.length && !sub.pinDir) {
        var maxM = eps[eps.length - 1];
        var tmdbCap = endInfo && Number(endInfo.tmdbAired) > 0 ? Number(endInfo.tmdbAired) + 2 : 0;
        if (Number(maxM) > auth && (!tmdbCap || Number(maxM) <= tmdbCap)) auth = Number(maxM);
      }
      /* v0.27.71（Libin 方案一）：官方专辑页给出的确切集数，是第一权威，不再被 TMDB 压回。
       * 只认「页面标题匹配 + 分集列表里确有这一集」的结果；只有「更新至 N」文字、列表里没有的，
       * platform-schedule 已经返回 ok:false，不进这里。
       * v0.27.78（跨轮 +5）：单轮最多 +5 集，但下一轮从上一轮已放到的集数接着 +5，直到追上官方页；
       * 否则「一次放 10 集」会永远卡在第一个 5 集。上一轮值 48 小时内有效，页面临时缺数据也不退回。 */
      var psNow = Subs.normalizePlatformSchedule(sub.platformSchedule || {});
      var ofM = Subs.officialAuthorityFloor
        ? Subs.officialAuthorityFloor(auth, sub, Date.now())
        : { total: auth, applied: Number(sub.officialApplied) || 0, used: false };
      var officialUsed = ofM.used;
      if (ofM.total > auth && ofM.used) auth = ofM.total;
      /* v0.27.70：播出日推算抬起来的终点要有“记忆”——播出日窗口（5 天）过后
         TMDB 仍没更新时，不能把已经盯着的这一集又退回「未播」，否则会重新判追平、
         停止补搜。沿用上一次 air-date 抬升的终点，前提是它仍不超过 TMDB 已播数 +2。 */
      if (!sub.pinDir && sub.authoritySource === 'air-date' && Number(sub.authorityTotal) > auth
        && endInfo && Number(endInfo.tmdbAired) > 0 && Number(sub.authorityTotal) <= Number(endInfo.tmdbAired) + 2) {
        auth = Number(sub.authorityTotal);
      }
      /* Muse 2026-12-25（P1）：QQ 超前集抬升权威——QQ 是最高优先源，
       * 更新当天群里先出现、TMDB/官方还没刷新时，不再因「零缺口」整部跳过。 */
      var qqAhead = (auth > 0 && eps) ? qqAheadEpisodes(sub, auth, eps) : [];
      if (qqAhead.length) {
        audit('SUB_QQ_AHEAD', 'QQ 超前集收纳：' + sub.title + ' 第 ' + qqAhead.join(',')
          + ' 集已在 QQ 群出现（权威 ' + auth + ' → ' + Math.max.apply(null, qqAhead) + '），进入转存队列',
          { id: sub.id, episodes: qqAhead });
        auth = Math.max(auth, Math.max.apply(null, qqAhead));
      }
      var gaps = [];
      if (auth > 0) { for (var g = startE; g <= auth; g++) { if (!have[g]) gaps.push(g); } }
      /* 回读失败或 TMDB 没给已播数 → 不能凭「查不到」就判已齐；
       * v0.27.63：也不再借机盲搜（搜索只由账本缺口触发），本轮原样留着，下一轮再查。 */
      if (!eps || auth <= 0) {
        audit('SUB_META', '元数据轮 ' + sub.title + '：数据不足（盘上回读 ' + (eps ? eps.length + ' 集' : '失败')
          + ' / 已播 ' + auth + '），本轮不改账、不搜，下一轮再查', { id: sub.id });
        return { gap: false, insufficient: true };
      }
      var stM = loadState();
      var mine = (stM.subscriptions || []).filter(function (x) { return x.id === sub.id; })[0];
      if (!mine) return { gap: false };
      var sameTarget = false;
      try {
        sameTarget = Subs.renderTarget(mine, 1) === Subs.renderTarget(sub, 1)
          && str(mine.principalSink || '115') === str(sub.principalSink || '115')
          && str(mine.season) === str(sub.season);
      } catch (eTargetM) {}
      if (!sameTarget) {
        audit('SUB_META_STALE', '元数据轮 ' + sub.title + '：订阅落盘目标在回读期间已变更，本轮不写账、不搜', { id: sub.id });
        return { gap: false, stale: true, reason: 'target-changed-during-read' };
      }
      if ((mine.status === 'paused' && sub.status !== 'paused')
          || (mine.status === 'ended' && sub.status !== 'ended')) {
        audit('SUB_META_STALE', '元数据轮 ' + sub.title + '：订阅在回读期间被暂停或结束，保留当前状态并跳过搜索', { id: sub.id });
        return { gap: false, stale: true, reason: 'status-changed-during-read' };
      }
      mine.lastCheck = now();
      /* v0.27.83：把 TMDB 的「下一集档期 / 是否完结」落盘，首页订阅卡直接按这份事实显示，
       * 不再用「已追平」这种和真实排播脱节的文案；下一轮搜索也复用同一份 nextAir。 */
      if (endInfo) {
        mine.tmdbEnded = (endInfo.tmdbEnded !== undefined)
          ? (endInfo.tmdbEnded === true ? true : (endInfo.tmdbEnded === false ? false : null))
          : (endInfo.ended === true ? true : (endInfo.ended === false ? false : null));
        var nAirM = endInfo.nextEpisode && Number(endInfo.nextEpisode.episode) > 0
          ? {
            season: Number(endInfo.nextEpisode.season) || 0,
            episode: Number(endInfo.nextEpisode.episode) || 0,
            airDate: str(endInfo.nextEpisode.airDate)
          }
          : null;
        if (nAirM) {
          /* Muse 2026-12-25：落盘有效档期（超前点播优先），界面/调度同一口径 */
          nAirM = Subs.effectiveNextAir({ nextAir: nAirM, platformSchedule: psNow });
          var aTIM = Subs.airTimeInfo({ nextAir: nAirM, platformSchedule: psNow });
          nAirM.airTime = aTIM.time;
          nAirM.airTimeEst = (aTIM.source === 'default');
        }
        if (nAirM) {
          mine.nextAir = nextAirAdvanceOk({ collected: eps || [], authorityTotal: auth, season: sub.season }, nAirM)
            ? nAirM : mine.nextAir;
        } else if (mine.nextAir && str(mine.nextAir.airDate) < autoTodayBj()) mine.nextAir = null;
        /* 每个排播集单独保存北京时间来源日期下限；只在盘上补齐后删除。
         * 日期过去后仍用该集原排播日过滤旧分享，不会因进入次日就降级成普通历史缺口。 */
        var floorSource = mine.nextAir || (endInfo && endInfo.nextEpisode ? endInfo.nextEpisode : sub.nextAir); /* Muse 2026-12-25：日期门用有效档期，周六超前资源不被周日 VIP 日期拦 */
        var floorDate = floorSource && Subs.beijingDateOf(floorSource.airDate);
        var floorEpisode = floorSource && Subs.absEpOf(floorSource.season, floorSource.episode, sub);
        mine.airDateFloors = Subs.mergeAirDateFloors(mine.airDateFloors, {
          episode: floorEpisode, airDate: floorDate, source: 'tmdb-next-episode'
        }, eps || [], Date.now());
        /* metaTick 的结果本轮马上交给完整巡检；同步到内存订阅，避免用上轮的集数/缺口规划搜索。 */
        sub.airDateFloors = mine.airDateFloors.slice();
        sub.missingEpisodes = gaps.slice();
        sub.authorityTotal = auth;
        if (eps) sub.collected = eps.slice();
        sub.platformSchedule = psNow;
        sub.nextAir = mine.nextAir;
        mine.lastAirDate = str(endInfo.lastAirDate);
        mine.tmdbStatus = str(endInfo.status);
        var plannedM = Subs.plannedTotalOf(endInfo, sub);
        if (plannedM > 0) mine.plannedTotal = Math.max(plannedM, Number(auth) || 0);
      }
      if (eps) mine.collected = eps;
      if (auth > 0) mine.authorityTotal = auth;
      /* v0.27.70：把终点来源落盘，界面和下一轮地板才知道这个 186 是「播出日推算」来的，
         而不是 TMDB 真的更新了；TMDB 此后追上来就自动改回 tmdb。 */
      if (auth > 0) {
        var baseAuth = Subs.resolveAuthority ? Subs.resolveAuthority(endInfo, sub) : 0;
        if (officialUsed) mine.authoritySource = 'platform';
        else mine.authoritySource = (Number(auth) > Number(baseAuth) && baseAuth >= 0) ? 'air-date' : 'tmdb';
        mine.authorityAt = now();
        mine.officialApplied = Number(ofM.applied) || 0;
      }
      mine.platformSchedule = psNow;
      mine.missingEpisodes = gaps.slice();
      if (gaps.length) {
        mine.status = 'active';
        mine.nextCheck = '';
        mine.endedNote = '';
        mine.endedReason = '待补集';
        if (typeof Subs.computeProgress === 'function') mine.progress = Subs.computeProgress(mine);
        saveState(stM);
        /* v0.27.65：临时盘里已经躺着这一集的，不再当成「缺」去重搜——
         * 它只是还没搬进 115，重复搜只会再下一份。
         * v0.27.68：保护期只有 10 分钟。超过 10 分钟还没搬进 115，就把这集放回缺口，
         * 让其他候选顶上（这就是 Libin 说的「候补资源」）。 */
        var stgM = heldStagedEpMap(mine);
        var searchGaps = gaps.filter(function (n) { return !stgM[Number(n)]; });
        /* 手动巡检要「照搜」：即使缺口全在 10 分钟保护期里，也照常出去搜一轮，
         * 只是选源层（subscriptions.inspectOne）同样会跳过这些在保护期内的集，
         * 不会立刻重复下载。 */
        /* v0.31.36：QQ 事件且入箱里有该剧的 QQ 115、夸克正在搬运 → 不被 10 分钟保护期挡住，
         * 立即进搜索/选源并行抢占；选源层仍只放行 QQ115 拿暂存集，其他候选照旧被挡。 */
        var qq115PreemptGate = false;
        if (!searchGaps.length && qqKind && Qq115Preempt.preemptEpisodes(mine).length) {
          try {
            qq115PreemptGate = qqCandidatesFor(mine).some(function (c) {
              return Qq115Preempt.isQq115Candidate(c);
            });
          } catch (eQp) { qq115PreemptGate = false; }
          if (qq115PreemptGate) {
            audit('QQ115_PREEMPT_TRIGGER', 'QQ 115 并行抢占触发：' + sub.title + ' 第 '
              + Qq115Preempt.preemptEpisodes(mine).join('/') + ' 集夸克搬运中，QQ 群出现 115 资源，'
              + '绕过 10 分钟保护期立即并行转存（夸克不停）',
              { id: sub.id, episodes: Qq115Preempt.preemptEpisodes(mine) });
          }
        }
        if (!searchGaps.length && opts.trigger !== 'manual-check' && !qq115PreemptGate) {
          audit('SUB_STAGE_HOLD', '元数据轮 ' + sub.title + '：盘上缺 ' + gaps.length + ' 集（'
            + gaps.slice(0, 8).join(',') + '），但这些集都已在临时盘 '
            + str(mine.staging && mine.staging.sink) + ' 等搬运 → 不重搜、不重下，只等中转完成',
            { id: sub.id });
          return { gap: false, deferred: true };
        }
        /* v0.27.66：临时盘里是“认不出集号的整包/文件夹” → 同样不能再下一份整包。
         * 这种条目补搬会整目录搬进 115，搬完由回读判定收工；在此之前只等，不重搜。
         * v0.27.68：只等 10 分钟；超过 10 分钟还没搬完，整包这份不再算数，允许换候补（口径与单集一致）。 */
        if (mine.staging && mine.staging.unparsed && stagingAgeMs(mine) < HEDGE_GRACE_MS) {
          audit('SUB_STAGE_HOLD', '元数据轮 ' + sub.title + '：盘上缺 ' + gaps.length
            + ' 集，但临时盘 ' + str(mine.staging.sink) + ' 里有整包/无集号文件（'
            + str(mine.staging.files || 0) + ' 个条目）等搬运 → 不重搜、不重下，只等中转完成',
            { id: sub.id });
          return { gap: false, deferred: true };
        }
        var autoMetaTrigger = String(opts.trigger || '').indexOf('manual') !== 0 && !qqKind;
        if (autoMetaTrigger) {
          var adaptiveMetaPlan = Adaptive.plan(mine, {
            now: Date.now(), metaIntervalMin: paceNow.metaIntervalMin,
            searchIntervalMin: paceNow.searchIntervalMin,
            missingEpisodes: searchGaps, gapCount: searchGaps.length,
            nextAirMs: Subs.airAtFor(mine), searchWindowOpen: inSearchWindow(paceNow, Date.now()),
            nextWindowAt: nextWindowOpenMs(paceNow, Date.now()),
            inFlight: pendingRelayForSub(loadState(), mine),
            statuses: ['active', 'standing', 'manual']
          });
          if (!adaptiveMetaPlan.searchDue) {
            mine.nextCheck = adaptiveMetaPlan.searchAt ? new Date(adaptiveMetaPlan.searchAt).toISOString() : '';
            saveState(stM);
            audit('SUB_SEARCH_DEFER', '元数据轮 ' + sub.title + '：仍缺 ' + searchGaps.length
              + ' 集，按自适应计划等待（' + adaptiveMetaPlan.reason.search + '）', { id: sub.id });
            return { gap: false, deferred: true };
          }
        }
        if (qqKind) {
          searchUsed = true;
          mine.lastSearchAt = now();
          saveState(stM);
          audit('SUB_QQ_MATCH', 'QQ 群消息命中 ' + sub.title + '：已播 ' + auth + ' 集，盘上缺 '
            + gaps.length + ' 集（' + gaps.slice(0, 8).join(',') + '）→ 不等快查/慢查/搜索倒计时，立即拿',
            { id: sub.id });
          return { gap: true };
        }
        if (opts.trigger === 'manual-check') {
          if (!searchGate0.ok) {
            mine.nextCheck = searchGate0.nextAt ? new Date(searchGate0.nextAt).toISOString() : '';
            saveState(stM);
            audit('SUB_SEARCH_DEFER', '元数据轮 ' + sub.title + '：已播 ' + auth + ' 集，盘上缺 ' + gaps.length
              + ' 集，但' + searchGate0.reason + '，本轮不发资源搜索', { id: sub.id });
            return { gap: false, deferred: true };
          }
          searchUsed = true;
          /* v0.27.69：手动刷新只重置**这一部剧**的搜索倒计时，别的剧照自己的账继续走。 */
          mine.lastSearchAt = now();
          saveState(stM);
          audit('SUB_META', '元数据轮 ' + sub.title + '：已播 ' + auth + ' 集，盘上缺 ' + gaps.length
            + ' 集（' + gaps.slice(0, 8).join(',') + '）→ 手动巡检，本轮立即补搜', { id: sub.id });
          return { gap: true };
        }
        /* v0.27.64（Libin 口径）：查一旦算出缺口，就当场激活搜——不等搜索间隔。
         * 搜完把 lastSearchAt 归零重算，下一轮从这次搜索起的 M 分钟后才再搜。
         * 只有两种情况不立刻搜：①自动搜索被关掉（searchIntervalMin=0）；
         * ②当前不在搜索时段（缺口记着，时段一开搜索轮 60 秒内就接上）。 */
        if (paceNow.searchIntervalMin === 0) {
          audit('SUB_META', '元数据轮 ' + sub.title + '：已播 ' + auth + ' 集，盘上缺 ' + gaps.length
            + ' 集（' + gaps.slice(0, 8).join(',') + '）→ 自动搜索已关闭，只记账不搜', { id: sub.id });
          return { gap: false, deferred: true };
        }
        if (!inSearchWindow(paceNow, Date.now())) {
          audit('SUB_SEARCH_DEFER', '元数据轮 ' + sub.title + '：已播 ' + auth + ' 集，盘上缺 ' + gaps.length
            + ' 集，现在不在搜索时段（' + paceNow.searchWindowStart + '–' + paceNow.searchWindowEnd
            + '），缺口记着，时段一开就搜', { id: sub.id });
          return { gap: false, deferred: true };
        }
        searchUsed = true;
        /* v0.27.69：只记这部剧自己的搜索时间，下一部仍按它自己的间隔。 */
        mine.lastSearchAt = now();
        saveState(stM);
        audit('SUB_META', '元数据轮 ' + sub.title + '：已播 ' + auth + ' 集，盘上缺 ' + gaps.length
          + ' 集（' + gaps.slice(0, 8).join(',') + '）→ 当场开搜（不等搜索间隔），'
          + '搜完重新按每 ' + paceNow.searchIntervalMin + ' 分钟倒计时', { id: sub.id });
        return { gap: true };
      }
      mine.nextCheck = new Date(nextSubscriptionCheckAt(mine, Date.now(), paceNow.metaIntervalMin * 60000)).toISOString();
      /* 已齐的 active 直接转 standing：界面显示「监听中」，后续的元数据轮同样不搜资源 */
      if (mine.status === 'active') {
        mine.status = 'standing';
        mine.endedReason = '监听中';
        mine.endedNote = '';
      }
      if (typeof Subs.computeProgress === 'function') mine.progress = Subs.computeProgress(mine);
      saveState(stM);
      audit('SUB_META', '元数据轮 ' + sub.title + '：已播 ' + auth + ' 集，盘上已齐，本轮不发资源搜索（下次 '
        + mine.nextCheck + '）', { id: sub.id });
      return { gap: false };
      });
    });
  }

  var metaP = stgVerifyP.then(function (vr) {
    report.stagingVerify = vr || {};
    if (vr && (vr.backfilled || vr.cleared)) {
      audit('SUB_STAGING_VERIFY', '临时盘核实：检查 ' + (vr.checked || 0) + ' 部，回填集号 '
        + (vr.backfilled || 0) + ' 部，清孤儿 ' + (vr.cleared || 0) + ' 部，读不到 '
        + (vr.unverified || 0) + ' 部', {});
    }
  });
  if (opts.trigger !== 'manual-force' && opts.trigger !== 'search-tick') {
    /* v0.27.59（Libin 2026-11-22 口径）：这条规律写进主逻辑，对所有在追的剧生效——
     * 不论 active 还是 standing，每小时都先跑元数据轮；零缺口不搜资源，
     * 有缺口才进完整巡检。只有真正 ended（TMDB 已完结且区间齐）不参与。
     * v0.27.62：手动「立即巡检」同样先跑元数据轮（含 ended，查完零缺口就收手），
     * 只有每剧「重搜」才跳过它直接搜。
     * v0.27.63：search-tick（独立搜索轮）也不跑元数据轮——它只负责按缺口搜。 */
    var metaList = subs.filter(function (s) {
      if (!s) return false;
      if (opts.trigger === 'manual-check') return true;
      return s.status !== 'ended';
    });
    metaList.forEach(function (s) {
      metaP = metaP.then(function () { return metaTick(s); }).then(function (r) {
        if (r && !r.gap) {
          var stMeta = loadState(), curMeta = (stMeta.subscriptions || []).filter(function (x) { return x.id === s.id; })[0];
          if (curMeta) {
            var baseMeta = p1Baseline[s.id] || { authorityTotal: 0 };
            var metaPatch = Adaptive.recordMetaOutcome(curMeta, {
              error: !!r.error,
              newEpisode: (Number(curMeta.authorityTotal) || 0) > (Number(baseMeta.authorityTotal) || 0),
              newEpisodeCount: Math.max(0, (Number(curMeta.authorityTotal) || 0) - (Number(baseMeta.authorityTotal) || 0))
            }, { now: Date.now(), metaIntervalMin: paceNow.metaIntervalMin });
            Object.assign(curMeta, metaPatch);
            curMeta.metaAdaptiveBaseMin = paceNow.metaIntervalMin;
            curMeta.nextCheck = metaPatch.metaNextAt;
            saveState(stMeta);
          }
          subs = subs.filter(function (x) { return x.id !== s.id; });
        }
      }).catch(function () {});
    });
  }

  return metaP.then(function () {
    flushReconcileAlerts();
    /* v0.27.64：本轮真的动过搜索就留一条审计。
     * v0.27.69：不再写全局 lastSearchAt——时间戳在 metaTick（按剧）与 searchCheck（按剧）里分别写。 */
    if (searchUsed) {
      audit('SUB_SEARCH_TICK', '本轮进入资源搜索（trigger=' + str(opts.trigger || 'scheduled')
        + '，搜索间隔 ' + paceNow.searchIntervalMin + ' 分钟，时段 '
        + paceNow.searchWindowStart + '–' + paceNow.searchWindowEnd + '），倒计时按各剧自己的上次搜索重算', {});
    }
    return Subs.inspectAll(subs, deps);
  }).then(function (results) {
    var st2 = loadState();
    /* 2C：记下进入本阶段时的账本，收尾只把本阶段真改过的差异合并回去 */
    var st2Base = snapshotState(st2);
    var map = {};
    (st2.subscriptions || []).forEach(function (x) { map[x.id] = x; });

    var actions = [], notices = [];
    var hiresBlockedAll = [], hiresGrantedAll = [], qqDirectAll = [];
    results.forEach(function (r) {
      report.done++;
      if (r.error) { report.errors.push(r.title + '：' + r.error); report.failed++; }
      if (r.ended === true) { report.ended++; }
      (r.qqDirectPassed || []).forEach(function (b) {
        qqDirectAll.push({ subId: r.id, subTitle: r.title, title: b.title, url: b.url,
          episodes: b.episodes, sizeBytes: b.sizeBytes });
      });
      (r.hiresBlocked || []).forEach(function (b) {
        hiresBlockedAll.push({ subId: r.id, subTitle: r.title, title: b.title, url: b.url,
          resolution: b.resolution, episodes: b.episodes, reason: b.reason });
      });
      (r.hiresGranted || []).forEach(function (b) {
        hiresGrantedAll.push({ subId: r.id, subTitle: r.title, title: b.title,
          resolution: b.resolution, reason: b.reason });
      });
      if (r.sub && map[r.id]) {
        map[r.id].searchExpansionSourceFound = Number(r.found) || 0;
        map[r.id].searchExpansionError = !!r.error;
        map[r.id].collected = r.sub.collected;
        map[r.id].lastCheck = r.sub.lastCheck;
        map[r.id].lastNew = r.sub.lastNew || map[r.id].lastNew;
        /* v0.22.8：权威集数与缺集统一在这里写回，三个状态分支不再各写一遍。
         * 旧逻辑三分支重复赋值，且「active 且状态没变」时两者都不写——缺集清单恒空。 */
        if (r.sub.authorityTotal) map[r.id].authorityTotal = r.sub.authorityTotal;
        if (Array.isArray(r.sub.missingEpisodes)) map[r.id].missingEpisodes = r.sub.missingEpisodes;
        ['searchExpansionSeenQueries', 'searchExpansionRound', 'searchExpansionLastQueries',
          'searchExpansionRequestedGaps', 'searchExpansionSourceFound', 'searchExpansionError', '_p1Reconciled']
          .forEach(function (k) { if (r.sub[k] !== undefined) map[r.id][k] = r.sub[k]; });
        if (r.sub.failures) map[r.id].failures = r.sub.failures;
        else map[r.id].failures = 0;
        map[r.id].nextCheck = r.sub.nextCheck || '';
        map[r.id].standingRounds = Number(r.sub.standingRounds) || 0;
        map[r.id].sourceStreak = Number(r.sub.sourceStreak) || 0;
        if (r.sub.status === 'ended' || r.sub.status === 'standing' || r.sub.status === 'manual') {
          if (map[r.id].status !== r.sub.status) {
            audit('SUB_STATUS', '订阅状态变更：' + map[r.id].title + ' → ' + r.sub.status + '（' + str(r.sub.endedReason).slice(0, 80) + '）');
          }
          map[r.id].status = r.sub.status;
          map[r.id].endedReason = r.sub.endedReason;
          map[r.id].endedNote = r.sub.endedNote || '';
        } else if (map[r.id].status !== r.sub.status) {
          /* v0.20.2：完结但缺集的订阅要转回 active 继续补，不能被旧状态卡死 */
          map[r.id].status = r.sub.status;
          map[r.id].endedReason = r.sub.endedReason || '';
          map[r.id].endedNote = r.sub.endedNote || '';
          audit('SUB_RESUME', '订阅恢复追更：' + map[r.id].title + '（' + str(r.sub.endedNote).slice(0, 80) + '）');
        } else if (r.sub.endedNote) {
          map[r.id].endedNote = r.sub.endedNote;
        }
        if (opts.trigger !== 'manual-force' && opts.trigger !== 'search-tick'
          && String(opts.trigger || '').indexOf('manual') !== 0) {
          var prevMeta = p1Baseline[r.id] || { authorityTotal: 0, missingEpisodes: [], collected: [] };
          var prevGapSet = Object.create(null);
          prevMeta.missingEpisodes.forEach(function (ep) { prevGapSet[Number(ep)] = 1; });
          var nowGaps = Array.isArray(r.sub.missingEpisodes) ? r.sub.missingEpisodes : [];
          var gapsFilled = prevMeta.missingEpisodes.some(function (ep) { return nowGaps.indexOf(Number(ep)) < 0; });
          var metaPatch = Adaptive.recordMetaOutcome(r.sub, {
            error: !!r.error,
            newEpisode: (Number(r.sub.authorityTotal) || 0) > prevMeta.authorityTotal || gapsFilled,
            newEpisodeCount: Math.max(0, (Number(r.sub.authorityTotal) || 0) - prevMeta.authorityTotal)
          }, { now: Date.now(), metaIntervalMin: paceNow.metaIntervalMin });
          Object.assign(map[r.id], metaPatch);
          map[r.id].metaAdaptiveBaseMin = paceNow.metaIntervalMin;
          if (!Array.isArray(map[r.id].searchExpansionRequestedGaps)) map[r.id].nextCheck = metaPatch.metaNextAt;
        }
        /* v0.27.18：缺口计时当场盖（v0.27.18 首版只在整轮末尾盖，被 TMDB 慢查询拖住时测不到）。
         * 有缺口且仍在追 → 首次记 now、之后不动；补平即清空。仅服务预筛紧/宽档，与清晰度无关。 */
        var gapN = Array.isArray(map[r.id].missingEpisodes) ? map[r.id].missingEpisodes.length : 0;
        var tracking = map[r.id].status === 'active' || map[r.id].status === 'standing' || map[r.id].status === 'manual';
        if (gapN > 0 && tracking) {
          if (!map[r.id].gapSince) map[r.id].gapSince = now();
        } else {
          map[r.id].gapSince = '';
        }
      }
      (r.actions || []).forEach(function (a) {
        if (a.candidate && a.candidate._shareOnly) {
          notices.push({ title: r.title, episode: a.episode, name: a.candidate.name });
        } else {
          actions.push(a);
        }
      });
      var detailActs = r.actions || [];
      var detailEpisodes = [];
      var detailSources = [];
      var detailQuality = [];
      detailActs.forEach(function (aD) {
        var epsD = Array.isArray(aD.episodes) && aD.episodes.length ? aD.episodes : [aD.episode];
        epsD.map(Number).filter(function (n) { return n > 0; }).forEach(function (n) { if (detailEpisodes.indexOf(n) < 0) detailEpisodes.push(n); });
        var cD = aD.candidate || {};
        var srcD = str(cD.drive || cD.brand || cD.source);
        if (srcD && detailSources.indexOf(srcD) < 0) detailSources.push(srcD);
        var qD = str(cD.resolution || '') || (Number(cD.sizeGB) ? Number(cD.sizeGB).toFixed(1) + 'GB' : '');
        if (qD && detailQuality.indexOf(qD) < 0) detailQuality.push(qD);
      });
      report.details.push({
        id: r.id, title: r.title, found: r.found || 0, ended: r.ended,
        endReason: r.endReason, skipped: !!r.skipped, error: r.error || '',
        status: r.error ? '失败' : (r.skipped ? '跳过' : '已处理'),
        episodes: detailEpisodes.sort(function (a, b) { return a - b; }),
        source: detailSources.slice(0, 4).join(' / '), quality: detailQuality.slice(0, 4).join(' / '),
        success: 0, pending: 0, failed: 0,
        skipReason: r.skipReason || (r.skipped ? '本轮未满足搜索/落盘条件' : ''),
        nextAction: r.error || r.skipped ? '下轮继续补搜或重试' : '等待下一轮巡检核验'
      });
    });
    notifyAirSourceWaits(results);
    report.newEpisodes = actions.length + notices.length;
    report.notices = notices.length;
    report.hiresBlocked = hiresBlockedAll.length;
    report.hiresGranted = hiresGrantedAll.length;

    /* v0.27.0（P0-1 · 铁律1 落地）：非 4K / 清晰度不明候选被硬闸拦下 —— 审计 + 弹窗，
     * 让 Libin 当场看见并拍板，绝不静默跳过、绝不悄悄下 1080p。 */
    if (qqDirectAll.length) {
      audit('SUB_QQ115_DIRECT', 'QQ 群 115 直存放行 ' + qqDirectAll.length + ' 条（文件名未标清晰度、同盘秒存不下载）：'
        + qqDirectAll.slice(0, 6).map(function (b) {
            return b.subTitle + ' · ' + str(b.title).slice(0, 26)
              + (b.episodes && b.episodes.length ? ' 第 ' + b.episodes.slice(0, 4).join(',') + ' 集' : '')
              + ' / ' + (Number(b.sizeBytes) ? (Number(b.sizeBytes) / 1073741824).toFixed(2) + 'GB' : '体积未知');
          }).join(' | '), { count: qqDirectAll.length });
    }
    report.qqDirectPassed = qqDirectAll.length;
    if (hiresBlockedAll.length) {
      audit('SUB_HIRES_BLOCK', '非4K硬闸拦下 ' + hiresBlockedAll.length + ' 条候选（未下载）：'
        + hiresBlockedAll.slice(0, 8).map(function (b) {
            return b.subTitle + ' · ' + str(b.title).slice(0, 28)
              + (b.resolution ? '[' + b.resolution + ']' : '[清晰度不明]');
          }).join(' | '), { count: hiresBlockedAll.length });
      var hLines = hiresBlockedAll.slice(0, 8).map(function (b) {
        return '· ' + b.subTitle + '：' + str(b.title).slice(0, 40)
          + '（' + (b.resolution || '清晰度不明') + '）' + (b.episodes && b.episodes.length ? ' 第 ' + b.episodes.slice(0, 6).join(',') + ' 集' : '');
      }).join('\n');
      /* v0.31.8：同一条候选只提醒一次，不再每轮巡检都推一遍 */
      var hSig = 'hires|' + hiresBlockedAll.map(function (b) {
        return str(b.fingerprint) || rejectFingerprint(b.url) || str(b.title);
      }).sort().join(',');
      sendNotifyOnce(hSig, '影契 · 拦下 ' + hiresBlockedAll.length + ' 条非 4K 候选（未下载，照常继续搜）',
        '按铁律「非 4K 禁下载」，以下 ' + hiresBlockedAll.length + ' 条候选已拦下，**没有发起任何下载/转存**：\n'
        + hLines + '\n\n'
        + '订阅照常继续找 4K，不需要你操作；同一条候选只提醒一次，14 天没人管自动过期。'
        + '要放宽就在「待确认」里单条放行。', 24 * 3600 * 1000).catch(function () {});
    }
    /* v0.27.60（Libin 2026-11-22）：被 4K 闸拦下的候选不再只留一行审计，
     * 持久化成「待确认」列表（state.hiresPending），界面可见、可单条放行。
     * 同一指纹多轮重复拦只刷新时间，不会堆成一串。 */
    st2.hiresPending = st2.hiresPending || {};
    (function () {
      var nowHMS = Date.now(), ttlHMS = 14 * 24 * 3600 * 1000;
      Object.keys(st2.hiresPending).forEach(function (k) {
        var atOld = Number(st2.hiresPending[k] && st2.hiresPending[k].at) || 0;
        if (nowHMS - atOld > ttlHMS) delete st2.hiresPending[k];
      });
      hiresBlockedAll.forEach(function (b) {
        var fpH = str(b.fingerprint) || rejectFingerprint(b.url);
        if (!fpH) return;
        var subH = HiresPending.findSubscription(st2.subscriptions, b.subId);
        var pendingH = HiresPending.relevance(subH, b.episodes, Subs.computeProgress);
        if (!pendingH.keep) return;
        st2.hiresPending[fpH] = {
          fingerprint: fpH,
          subId: b.subId, subTitle: b.subTitle,
          title: b.title, url: b.url,
          resolution: b.resolution || '',
          episodes: (pendingH.episodes.length ? pendingH.episodes : (b.episodes || [])).slice(0, 30),
          reason: b.reason || '',
          at: nowHMS
        };
      });
    })();
    if (hiresGrantedAll.length) {      audit('SUB_HIRES_GRANT', '一次性非4K豁免使用 ' + hiresGrantedAll.length + ' 条（Libin 已明确允许，本轮用完即清）：'
        + hiresGrantedAll.slice(0, 6).map(function (b) {
            return b.subTitle + ' · ' + str(b.title).slice(0, 24) + '[' + (b.resolution || '不明') + ']';
          }).join(' | '), { count: hiresGrantedAll.length });
    }

    /* v0.21.3：夸克预检超限被跳过的候选——汇总后统一告知用户该怎么办 */
    var cuts = [];
    results.forEach(function (r) {
      (r.cuts || []).forEach(function (ct) { cuts.push(ct); });
    });
    report.cuts = cuts.length;
    if (cuts.length) {
      var cutLines = cuts.slice(0, 6).map(function (ct) {
        return '· ' + (ct.title || '未名分享') + '：单文件 ' + Number(ct.gb).toFixed(1)
          + 'GB > 上限 ' + ct.maxGB + 'GB，已跳过';
      }).join('\n');
      sendNotifyOnce('quarkcut|' + cuts.map(function (ct) { return str(ct.title) + ':' + str(ct.gb); }).sort().join(','),
        '影契 · 夸克资源超限已跳过',
        cuts.length + ' 个夸克候选里有单个文件超过 ' + cuts[0].maxGB + 'GB 上限，**未发起转存**，已换其他网盘源继续补缺。\n'
        + cutLines + '\n'
        + '处理方式：① 不用管——影契下轮巡检自动尝试其他源；② 若确认只要这一个源，'
        + '可把设置里的 CINE_QUARK_TASK_MAX_GB 调高后重试。', 12 * 3600 * 1000).catch(function () {});
      audit('TASK_CUT', '夸克预检跳过 ' + cuts.length + ' 个超大候选（未发起转存，换源重试）', {});
    }

    if (notices.length) {
      var nt = '影契分享订阅 · ' + notices.length + ' 个新文件';
      var nc = notices.slice(0, 8).map(function (n) { return n.title + '：' + n.name; }).join('\n');
      sendNotifyOnce('share|' + notices.map(function (n) { return str(n.title) + ':' + str(n.name); }).sort().join(','),
        nt, nc + '\n（分享内单文件无独立转存链，请到 115 手动收取）', 6 * 3600 * 1000).catch(function () {});
      audit('SUB_SHARE_NEW', '分享订阅发现新文件 ' + notices.length + ' 个', { trigger: report.trigger });
    }

    /* v0.27.65（铁律防重）：候选说「要下 168」，但临时盘里刚躺下一份 168 →
     * 这一份不再转存，只让既有任务继续往 115 搬。
     * v0.27.68：保护期收窄到 10 分钟——超过 10 分钟还没进 115，允许多下一份作候补，
     * 两份都成功时由回读去重保留体积大的（用户口径：10 分钟内没落盘就启用候补）。 */
    /* v0.31.36：抢占计划（落盘确认后据此取消夸克）。先快照 staging，
     * 因为落盘写回会把 staging 清成 null，收尾时要靠快照摘集/恢复。 */
    var qq115Plans = [];
    if (actions.length) {
      var dropDup = 0;
      actions = actions.filter(function (a) {
        var stgD = heldStagedEpMap(map[a.subscriptionId]);
        var epsA = (Array.isArray(a.episodes) && a.episodes.length ? a.episodes : [a.episode])
          .map(Number).filter(function (n) { return n > 0; });
        var dupEps = epsA.filter(function (n) { return stgD[n]; });
        if (!dupEps.length) return true;
        /* v0.31.36：QQ115 抢占动作复核后放行——候选必须是 QQ 的 115，
         * 且重复集全部是夸克暂存集；任一不满足照旧跳过，绝不扩大放行面。 */
        var subD = map[a.subscriptionId];
        var bypassD = (a.qq115Preempt && subD)
          ? Qq115Preempt.bypassEpisodes(subD, a.candidate, dupEps) : [];
        if (bypassD.length && bypassD.length === dupEps.length) {
          audit('QQ115_PREEMPT_BYPASS', 'QQ 115 并行抢占放行：' + str(subD.title) + ' 第 '
            + dupEps.join('/') + ' 集夸克搬运中，绕过 10 分钟保护期并行转存 115',
            { id: a.subscriptionId, episodes: dupEps });
          return true;
        }
        dropDup++;
        audit('SUB_STAGE_DUP', '临时盘 10 分钟内已有第 ' + dupEps.slice(0, 6).join(',') + ' 集 → 跳过重复转存，只继续搬运：'
          + str((map[a.subscriptionId] || {}).title || a.subscriptionId), { id: a.subscriptionId, episodes: dupEps.slice(0, 20) });
        return false;
      });
      if (dropDup) report.newEpisodes = Math.max(0, (Number(report.newEpisodes) || 0) - dropDup);
      /* v0.31.36：claim 去重——同一 QQ 115 链接 24 小时内只投一次。
       * claim 先落盘再转存，进程重启/重复 QQ 消息/重复 sweep 都不会重复投；
       * 被 claim 挡下的动作直接丢弃，夸克照旧搬（回退旧行为）。 */
      var claimDrop = 0;
      actions = actions.filter(function (a) {
        if (!a.qq115Preempt) return true;
        var subP = map[a.subscriptionId];
        var epsP = (Array.isArray(a.qq115PreemptEpisodes) && a.qq115PreemptEpisodes.length)
          ? a.qq115PreemptEpisodes : [a.episode];
        var keyP = Qq115Preempt.claimKey(a.subscriptionId, epsP, str(a.candidate && a.candidate.url));
        var stClaim = loadState();
        stClaim.qq115PreemptClaims = stClaim.qq115PreemptClaims || {};
        Qq115Preempt.pruneClaims(stClaim.qq115PreemptClaims, Date.now());
        if (Qq115Preempt.claimBlocks(stClaim.qq115PreemptClaims, keyP, Date.now())) {
          claimDrop++;
          audit('QQ115_PREEMPT_DUP', 'QQ 115 抢占去重：同一链接 24 小时内已尝试过，不重复转存，夸克继续搬：'
            + str(subP && subP.title) + ' 第 ' + epsP.join('/'), { id: a.subscriptionId, episodes: epsP });
          saveState(stClaim);
          st2.qq115PreemptClaims = cloneSimple(stClaim.qq115PreemptClaims);
          return false;
        }
        stClaim.qq115PreemptClaims[keyP] = { at: now(), status: 'attempted',
          subId: a.subscriptionId, episodes: epsP.slice() };
        saveState(stClaim);
        st2.qq115PreemptClaims = cloneSimple(stClaim.qq115PreemptClaims);
        qq115Plans.push({ subId: a.subscriptionId, title: str(subP && subP.title),
          episodes: epsP.slice(), claimKey: keyP,
          staging: cloneSimple((subP && subP.staging) || {}),
          targetDir: a.targetDir || str(subP && subP.principalDir), actionEpisode: a.episode,
          url: str(a.candidate && a.candidate.url) });
        return true;
      });
      if (claimDrop) report.newEpisodes = Math.max(0, (Number(report.newEpisodes) || 0) - claimDrop);
    }

    if (!actions.length) {
      var finalP1Checks = results.filter(function (r) {
        return r && map[r.id] && Array.isArray(map[r.id].searchExpansionRequestedGaps);
      }).map(function (r) {
        var target = map[r.id];
        target._p1Reconciled = false;
        return Promise.resolve(deps.reconcile(target)).then(function (eps) {
          if (!Array.isArray(eps)) return;
          target._p1Reconciled = true;
          target.collected = eps.slice().sort(function (a, b) { return a - b; });
          var total = Number(target.authorityTotal) || 0, start = Number(target.startEpisode) || 1, have = Object.create(null), missing = [];
          target.collected.forEach(function (n) { have[Number(n)] = 1; });
          for (var ep = start; total > 0 && ep <= total; ep++) if (!have[ep]) missing.push(ep);
          target.missingEpisodes = missing;
        }).catch(function () {});
      });
      return Promise.all(finalP1Checks).then(function () {
        results.forEach(function (r) {
          if (r && map[r.id]) p1ApplySearchOutcome(map[r.id], [], map[r.id]._p1Reconciled === true);
        });
        saveStateMerged(st2, st2Base);
      /* v0.27.20.1：找到「整轮没汇总」的真因——不是异常，是这里早退没留痕。
       * 实测 11:44 / 12:08 / 12:22 / 12:51 四轮都是「候选全被黑名单 / 4K硬闸 / 夸克超限 / 去重挡住，
       * 没有任何落盘动作」，走到这个分支直接 return，于是审计里只剩 SUB_HIRES_BLOCK，
       * 看起来像巡检半途死了。现在无动作也写一条汇总，并把挡住的原因带上。 */
      audit('SUB_SWEEP', '追更巡检：本轮无落盘动作（新集 0 / 成功 ' + report.saved + ' / 失败 ' + report.failed
        + '；非4K拦 ' + hiresBlockedAll.length + '，夸克超限 ' + cuts.length + '）', {
        trigger: report.trigger, dirs: 0, noAction: true
      });
        return report;
      });
    }

    // 按季目录分组：saveCandidate 只认全局 targetDir，所以同目录的一批一起下发
    var groups = {};
    /* v0.27.42：订阅策略「夸克补充 / 手动补充」= 用户明确放权，落盘层不再套夸克 10GB 单次闸 */
    var polById = {};
    ((st2 && st2.subscriptions) || []).forEach(function (x) { polById[x.id] = str(x.fallback); });
    actions.forEach(function (a, i) {
      var dir = a.targetDir || saveTargetDir();
      if (!groups[dir]) groups[dir] = { dir: dir, items: [], idx: [] };
      /* v0.21.0：探盘补缺 action 自带 onlyNames（只转缺集文件），随候选下发 */
      var item = cloneSimple(a.candidate);
      if (Array.isArray(a.onlyNames) && a.onlyNames.length) item.onlyNames = a.onlyNames;
      if (Array.isArray(a.onlyEpisodes) && a.onlyEpisodes.length) item.onlyEpisodes = a.onlyEpisodes;
      if (Array.isArray(a.seasonMap) && a.seasonMap.length) item.seasonMap = a.seasonMap;
      /* v0.27.0：一次性非4K豁免的候选，显式通知落盘层放行（save 层兜底闸默认拦非4K） */
      if (a.non4kGranted) item.allowNon4K = true;
      /* v0.22.5：每个候选带上订阅主盘，save 层落成后由 relay 搬到主盘（不再跳过非主盘候选） */
      item._forceSink = str(a.sink);
      var wantedOwner = (loadState().subscriptions || []).filter(function (s) { return s.id === a.subscriptionId && s.wantedId; })[0];
      /* Muse 2026-12-25《新聊斋》实测：wanted 订阅分配层照常分配夸克 6 集，
       * 执行层却在这里静默丢弃（无审计），两轮分配 17/6 集只落 11/0 集，缺集永远补不上。
       * 夸克是优先级最后的兜底源（分配层已按 115>磁力>夸克 排序、单轮额度 6 集、容量闸把关），
       * wanted 订阅同样允许夸克转存+中转到 115，不再丢弃；真要丢的动作必须留审计。 */
      if (wantedOwner) item._forceSink = '115';
      if (polById[a.subscriptionId] === 'quark' || polById[a.subscriptionId] === 'manual') item._noQuarkCap = true;
      groups[dir].items.push(item);
      groups[dir].idx.push(i);
    });
    var dirNames = Object.keys(groups);
    var allSaved = [];
    var chainGroups = Promise.resolve();
    dirNames.forEach(function (dir) {
      chainGroups = chainGroups.then(function () {
        var capGB = groups[dir].items.some(function (it) { return it._noQuarkCap === true; }) ? 0 : quarkTaskMaxGB();
        return Save.saveBatch(groups[dir].items, credentialsMap(), {
          targetDir: dir, maxTaskGB: capGB,
          qualityGuard: runQualityGuard
        })
          .then(function (saved) {
            notifyTaskCut(saved || []);
            (saved || []).forEach(function (r, k) {
              allSaved[groups[dir].idx[k]] = Object.assign({}, r, {
                _subId: actions[groups[dir].idx[k]].subscriptionId,
                _episode: actions[groups[dir].idx[k]].episode,
                _candidate: actions[groups[dir].idx[k]].candidate
              });
            });
          });
      });
    });
    return chainGroups.then(function () {
      var saved = allSaved.filter(Boolean);
      var savedBySubP1 = Object.create(null);
      saved.forEach(function (r) { if (r && r._subId) (savedBySubP1[r._subId] || (savedBySubP1[r._subId] = [])).push(r); });
      /* v0.23.6 诊断：落盘逐条结果入审计，失败必须带 code，别只报个数 */
      audit('SUB_SAVE_RES', '落盘结果 ' + saved.length + ' 条：' + saved.map(function (r) {
        if (r.ok && !r.pending && !r.needsRelay) return 'saved';
        if (r.ok) return 'pending';
        return 'failed:' + str(r.code || r.error || 'unknown') + '[' + str(r.message || r.error || '').slice(0, 80) + ']';
      }).join(' | '), {});
      /* v0.31.5：坏种子入库。磁力/ed2k 提交成功，但带回来的文件没有一集是新的，
       * 说明种子本身残缺（标题吹到 15 集，实际只有 1 集）。记 24 小时，别再重投。
       * 判断只认「回读到文件名」——files 为空说明 115 还在拉，不能下结论。 */
      try {
        saved.forEach(function (r) {
          if (!r) return;
          /* Muse 2026-12-25：RECENT_DUPLICATE 说明同一磁力一小时内已投过且没落地，
           * 同样计入零落地尝试，避免「选中→跳过→再选中」循环。 */
          if (!r.ok && str(r.code) !== 'RECENT_DUPLICATE') return;
          var c0 = r._candidate || {};
          var br0 = str(c0.drive || c0.brand).toLowerCase();
          if (br0 !== 'magnet' && br0 !== 'ed2k') return;
          var ih0 = str(c0.infoHash || c0.shareId).toLowerCase();
          if (!ih0) {
            var m0 = /btih:([0-9a-z]+)/i.exec(str(c0.url));
            ih0 = m0 ? m0[1].toLowerCase() : '';
          }
          if (!ih0) return;
          var files0 = Array.isArray(r.files) ? r.files : [];
          /* Muse 2026-12-25：磁力提交 ok 但回读零文件（离线只下百分之几就标成功）
           * 以前直接 return 不记账，同一链接每轮被反复选中死循环。
           * 现在记尝试次数，连续 2 次零落地拉黑 24 小时强制换源。 */
          if (!files0.length) {
            st2.magnetAttempts = st2.magnetAttempts || {};
            var keyA = br0 + ':' + ih0;
            var att = st2.magnetAttempts[keyA] || { count: 0 };
            att.count = (Number(att.count) || 0) + 1;
            att.at = now(); att.title = str(c0.title).slice(0, 80);
            st2.magnetAttempts[keyA] = att;
            if (att.count >= 2) {
              st2.badSeeds = st2.badSeeds || {};
              st2.badSeeds[keyA] = { at: now(), title: att.title, files: 0,
                reason: '磁力连续 ' + att.count + ' 次提交零落地（离线未完成）' };
              audit('SUB_BAD_SEED_MARK', '坏种子入黑名单 24 小时：' + att.title.slice(0, 40)
                + '（连续 ' + att.count + ' 次提交、目标目录零文件，强制换源）', { id: r._subId, infoHash: ih0 });
            } else {
              audit('SUB_MAGNET_PENDING', '磁力提交后零落地第 ' + att.count + ' 次：'
                + att.title.slice(0, 40) + '（再失败一次拉黑换源）', { id: r._subId, infoHash: ih0 });
            }
            return;
          }
          var sub0 = map[r._subId];
          var have0 = {};
          ((sub0 && sub0.collected) || []).forEach(function (e) { have0[Number(e)] = 1; });
          var fresh0 = 0;
          files0.forEach(function (f) {
            var nm0 = str(f && (f.name || f));
            var m1 = /(?:S\d{1,2})?E(\d{1,4})/i.exec(nm0) || /第\s*(\d{1,4})\s*集/.exec(nm0);
            var ep0 = m1 ? Number(m1[1]) : 0;
            if (ep0 && !have0[ep0]) fresh0++;
          });
          st2.badSeeds = st2.badSeeds || {};
          var key0 = br0 + ':' + ih0;
          if (!fresh0) {
            st2.badSeeds[key0] = {
              at: now(), title: str(c0.title).slice(0, 80),
              files: files0.length, reason: '提交 ok 但零新增（残缺包）'
            };
            audit('SUB_BAD_SEED_MARK', '坏种子入黑名单 24 小时：' + str(c0.title).slice(0, 40)
              + '（回读 ' + files0.length + ' 个文件，没有一集是新的）', { id: r._subId, infoHash: ih0 });
          } else if (st2.badSeeds[key0]) {
            delete st2.badSeeds[key0];
          }
          if (fresh0 && st2.magnetAttempts && st2.magnetAttempts[key0]) delete st2.magnetAttempts[key0];
        });
      } catch (eBS) {}
      /* v0.31.4（2026-12-14）：夸克容量满必须显式叫出来。
       * 实测 6TB 盘被吃到 6130GB（回收站里 1311 条影契自己的转存副本占 3599.6GB），
       * 之后每条夸克动作都是一句 `32003 capacity limit`，云初令 13 集缺口就这么空转了整晚。
       * 这里只在首次撞上时记一条，别每轮刷同一个错。 */
      var capHit = saved.some(function (r) {
        var blob = str(r && r.code) + ' ' + str(r && (r.message || r.error));
        return /32003/.test(blob) || /capacity limit/i.test(blob);
      });
      if (capHit) {
        var capAt = str(st2.quarkCapAt);
        var fresh = !capAt || (Date.now() - (Date.parse(capAt) || 0) > 30 * 60 * 1000);
        st2.quarkCapAt = now();
        if (fresh) {
          var capGB = function (n) { return (Number(n) / 1073741824).toFixed(1); };
          QuarkRecycle.capacity(QuarkRecycle.normCookie(
            (credentialsMap().quark || {}).secret ? credentialsMap().quark.secret.cookie : ''
          )).then(function (c) {
            audit('QUARK_CAP_FULL', '夸克网盘容量已满（32003 capacity limit）：'
              + (c && c.total ? ('已用 ' + capGB(c.used) + 'GB / 总 ' + capGB(c.total) + 'GB，仅剩 ' + capGB(c.free) + 'GB')
                : '容量查询未取到')
              + '；夸克候选本轮存不进去，先靠 115/磁力/电驴补。查看回收站占用可在控制台清理', {});
          }).catch(function () {
            audit('QUARK_CAP_FULL', '夸克网盘容量已满（32003 capacity limit），夸克候选本轮存不进去', {});
          });
        }
      }
      /* v0.27.72：把“真实宽高复核”的结果写进账本。
       *   · 复核通过 → 这批集成为同剧 4K 体积锚点，下一轮未知集可直接按体积先存；
       *   · 复核不通过 → 记源指纹 24 小时，避免同一份 1080p 包每轮重存再删；
       *   · 读不到宽高 → 保留文件但标 unknown，绝不冒充 4K。 */
      saved.forEach(function (r) {
        var q = r && r.quality;
        if (!q) return;
        st2.qualityRejects = st2.qualityRejects || {};
        if (q.ok === false && q.fingerprint && q.code === 'QUALITY_REJECTED' && !(q.unknown && q.unknown.length)) {
          st2.qualityRejects[q.fingerprint] = {
            at: now(), title: str(q.title).slice(0, 80),
            reason: str(q.message).slice(0, 160),
            rejected: (q.rejected || []).slice(0, 20)
          };
        }
        if (q.ok === true && Array.isArray(q.results) && r._subId) {
          var sQ = map[r._subId];
          if (sQ) {
            sQ.qualityAnchors = Array.isArray(sQ.qualityAnchors) ? sQ.qualityAnchors : [];
            var have = {};
            sQ.qualityAnchors.forEach(function (a) { have[String(a.ep)] = 1; });
            q.results.forEach(function (x) {
              if (x.status !== '4k' || !x.ep) return;
              var hitM = (r.verification && r.verification.matched || []).filter(function (m) {
                return str(m.name) === str(x.name);
              })[0];
              var bytes = Number(hitM && hitM.sizeBytes) || 0;
              if (have[String(x.ep)]) return;
              have[String(x.ep)] = 1;
              sQ.qualityAnchors.push({
                ep: Number(x.ep), sizeBytes: bytes, resolution: '2160p',
                width: Number(x.width) || 0, height: Number(x.height) || 0,
                name: str(x.name).slice(0, 120), at: now()
              });
            });
            sQ.qualityAnchors = sQ.qualityAnchors.slice(-400);
          }
        }
        /* 混包部分通过也把留下来的 4K 记成锚点；被删的非 4K 不记。 */
        if (q.code === 'QUALITY_PARTIAL' && Array.isArray(q.results) && r._subId) {
          var sQp = map[r._subId];
          if (sQp) {
            sQp.qualityAnchors = Array.isArray(sQp.qualityAnchors) ? sQp.qualityAnchors : [];
            var haveP = {};
            sQp.qualityAnchors.forEach(function (a) { haveP[String(a.ep)] = 1; });
            q.results.forEach(function (x) {
              if (x.status !== '4k' || !x.ep || haveP[String(x.ep)]) return;
              var hitP = (r.verification && r.verification.matched || []).filter(function (m) {
                return str(m.name) === str(x.name);
              })[0];
              var bytesP = Number(hitP && hitP.sizeBytes) || Number(x.sizeBytes) || 0;
              if (!bytesP) return;
              haveP[String(x.ep)] = 1;
              sQp.qualityAnchors.push({
                ep: Number(x.ep), sizeBytes: bytesP, resolution: '2160p',
                width: Number(x.width) || 0, height: Number(x.height) || 0,
                name: str(x.name).slice(0, 120), at: now()
              });
            });
            sQp.qualityAnchors = sQp.qualityAnchors.slice(-400);
          }
        }
        /* v0.27.82（Libin 决定：后台延迟复核）：CloudDrive2 目录缓存 2~3 分钟，
         * 落盘时只等 60 秒；读不到宽高的集不删、不冒充 4K，入队等后台再读。
         * 只有 unknown 集入队；已确认 4K/已删 1080p 不进队。 */
        if (q.pending && Array.isArray(q.results) && r._subId) {
          var uq = q.results.filter(function (x) { return x.status === 'unknown' && x.ep; });
          if (uq.length) {
            st2.qualityPending = Array.isArray(st2.qualityPending) ? st2.qualityPending : [];
            var pendKey = str(r._subId) + '|' + str(r.targetDir) + '|' + uq.map(function (x) { return str(x.name); }).join(',');
            var existsP = st2.qualityPending.some(function (p) { return str(p.key) === pendKey; });
            if (!existsP) {
              var hitNames = {};
              uq.forEach(function (x) { hitNames[str(x.name)] = true; });
              st2.qualityPending.push({
                key: pendKey, subId: str(r._subId), title: str(q.title).slice(0, 80),
                targetDir: str(r.targetDir), directoryId: str(r.directoryId),
                url: str(r._candidate && r._candidate.url),
                fingerprint: str(q.fingerprint),
                files: (r.verification && r.verification.matched || []).filter(function (m) {
                  return hitNames[str(m.name)];
                }).map(function (m) {
                  return { id: str(m.id || m.fid), name: str(m.name), ep: epOf(m.name), sizeBytes: Number(m.sizeBytes) || 0 };
                }),
                attempts: 0, at: now(), lastAt: now()
              });
              if (st2.qualityPending.length > 200) st2.qualityPending = st2.qualityPending.slice(-200);
            }
          }
        }
      });
      saved.forEach(function (r) {
        var detS = (report.details || []).filter(function (dS) { return str(dS.id) === str(r._subId); })[0];
        var epsS = Number(r._episode) || 0;
        if (detS && epsS > 0 && (!detS.savedEpisodes || detS.savedEpisodes.indexOf(epsS) < 0)) {
          detS.savedEpisodes = detS.savedEpisodes || []; detS.savedEpisodes.push(epsS);
        }
        if (detS && r._candidate) {
          var srcS = str(r._candidate.drive || r._candidate.brand || r._candidate.source);
          if (srcS && (!detS.source || detS.source.indexOf(srcS) < 0)) detS.source = detS.source ? detS.source + ' / ' + srcS : srcS;
          var qS = str(r._candidate.resolution || '') || (Number(r._candidate.sizeGB) ? Number(r._candidate.sizeGB).toFixed(1) + 'GB' : '');
          if (qS && (!detS.quality || detS.quality.indexOf(qS) < 0)) detS.quality = detS.quality ? detS.quality + ' / ' + qS : qS;
        }
        if (r.ok && !r.pending && !r.needsRelay) {
          report.saved++; if (detS) { detS.success++; detS.status = '成功'; }
        }
        /* v0.22.2：115 离线/后台转存返回 pending 是「已成功提交、后台拉取中」，
         * 不是失败——旧逻辑一律 else failed++，导致正常离线任务被误报失败。
         * 与 summarizeSaves（384-385 行）的 saved/pending 口径对齐。 */
        else if (r.ok && (r.pending || r.needsRelay)) {
          report.pending++; if (detS) { detS.pending++; detS.status = '待验证'; detS.nextAction = '等待 115/CD2 回读确认'; }
        }
        else { report.failed++; if (detS) { detS.failed++; detS.status = '失败'; detS.skipReason = str(r.error || r.message || detS.skipReason || '落盘失败').slice(0, 160); detS.nextAction = '下轮换源重试'; } }
      });
      // 失败/拦截的集号回滚，保证下次巡检还能重试
      // v0.20.2：整包 action 登记的是一段集号（episodes[]），回滚要整段回，
      // 只剔 episode 一个号会让其余集号虚占账本。
      /* v0.27.38：落盘成功/已提交离线时，把真实盘与真实目录写回订阅——
       * 之前 principalSink / principalDir 从来没人写，首页只能显示空白，
       * 用户看到「已落盘」却不知道文件在哪。现在订阅行直接显示这个地址。 */
      saved.forEach(function (r) {
        if (!r.ok || !r._subId) return;
        var sS = map[r._subId];
        if (!sS) return;
        var sinkS = str(r.sink && (r.sink.brand || r.sink)) || str(sS.principalSink);
        var finalSink = str(r.relayTo) || '115';
        var dirS = str(r.targetDir) || str(sS.principalDir);
        /* v0.27.39：阿里/夸克只是临时转存，不是落盘地址。
         * 最终落盘地址永远写 115；临时副本单独记在 staging，界面分开显示。 */
        sS.principalSink = r.needsRelay ? finalSink : sinkS;
        sS.principalDir = dirS;
        var stagedBaseS = { sink: sinkS, dir: dirS, at: str(r.at || now()), files: (r.files || []).length,
          fileNames: (r.files || []).map(function (f) { return str(f && (f.name || f)); }).filter(Boolean).slice(0, 200),
          /* v0.27.65: staged episodes are the ledger key that prevents duplicate saves. */
          episodes: (function () {
            var aS = actions.filter(function (a) {
              return a.subscriptionId === r._subId && a.episode === r._episode;
            })[0];
            var lst = (aS && Array.isArray(aS.episodes) && aS.episodes.length) ? aS.episodes : [r._episode];
            return lst.map(Number).filter(function (n) { return n > 0; });
          })() };
        sS.staging = r.needsRelay
          ? RelayPending.stagingForSaveResult(r, stagedBaseS, Date.now())
          : null;
        sS.relayState = r.needsRelay ? 'pending' : (sinkS === '115' ? 'done' : sS.relayState || '');
        if (r.needsRelay) {
          sS.relayRetryCount = 0;
          sS.relayRetryAt = '';
          /* v0.27.66：新一批暂存 = 新一轮搬运，重试计数与“已告警放弃”标记一起归零 */
          sS.requeueTries = 0;
          sS.requeueGaveUpAudited = false;
        }
        sS.lastSave = {
          sink: sinkS, dir: dirS, at: str(r.at || now()),
          pending: !!(r.pending || r.needsRelay),
          method: str(r.method), files: (r.files || []).length
        };
        sS.lastSaveAt = sS.lastSave.at;
      });
      saved.forEach(function (r) {
        if (!r._subId) return;
        var s = map[r._subId];
        if (!s || !Array.isArray(s.collected)) return;
        var aF = actions.filter(function (a) { return a.subscriptionId === r._subId && a.episode === r._episode; })[0];
        var epsF = (aF && aF.episodes) || [r._episode];
        /* v0.27.82：混包部分成功时，被删的非 4K 不能算“已收”，否则下一轮永远不再补。
         * 只回滚真实宽高判非 4K 的集，保留的 4K 集照常算已收。 */
        if (r.quality && r.quality.code === 'QUALITY_PARTIAL') {
          var rejEps = (r.quality.rejected || []).map(function (x) { return Number(x && x.ep) || 0; }).filter(function (n) { return n > 0; });
          if (rejEps.length) s.collected = s.collected.filter(function (n) { return rejEps.indexOf(n) < 0; });
          return;
        }
        if (r.ok && !r.pending && !r.needsRelay) return;
        s.collected = s.collected.filter(function (n) { return epsF.indexOf(n) < 0; });
      });
      /* v0.23.9（WorkBuddy 裁决 B 落实）：巡检阶段是按「计划新集」算的 complete，
         落盘失败回滚后缺口又回来了；这里按真实账本重判一次，有缺口绝不允许留在 standing。 */
      Object.keys(map).forEach(function (k) {
        var sB = map[k];
        if (!sB) return;
        /* 回滚后 missingEpisodes 是巡检阶段的旧值，必须按真实账本重算缺口 */
        var totB = Number(sB.authorityTotal) || 0, stB = Number(sB.startEpisode) || 1, gapB = [];
        if (totB > 0) {
          var haveB = {};
          (sB.collected || []).forEach(function (n) { n = Number(n); if (n >= stB && n <= totB) haveB[n] = 1; });
          for (var enB = stB; enB <= totB; enB++) if (!haveB[enB]) gapB.push(enB);
        }
        sB.missingEpisodes = gapB;
        var missB = gapB.length;
        if (missB > 0 && sB.status === 'standing') {
          sB.status = 'active';
          sB.endedReason = '';
          sB.endedNote = '有缺口：本轮落盘未成功（' + report.failed + ' 条失败），继续补';
          sB.nextCheck = new Date(Date.now() + 30 * 60000).toISOString();
          audit('SUB_STATUS_FIX', '有缺口但 standing，已改回 active：' + sB.title + '（缺 ' + missB + ' 集）', { id: sB.id });
        }
      });
      /* Muse 2026-12-25 修复：recSeen 必须在 p1 对账块之前初始化（原定义在落盘回读块，var 提升后为 undefined，每轮落盘必崩） */
      var recSeen = {};
      var recPromises = [];
      var p1ActionSubIds = Object.create(null);
      actions.forEach(function (a) { if (a && a.subscriptionId) p1ActionSubIds[a.subscriptionId] = true; });
      Object.keys(p1ActionSubIds).forEach(function (id) {
        if (recSeen[id]) return;
        var subP1 = map[id];
        if (!subP1 || !Array.isArray(subP1.searchExpansionRequestedGaps)) return;
        subP1._p1Reconciled = false;
        recSeen[id] = true;
        recPromises.push(Promise.resolve(deps.reconcile(subP1)).then(function (eps) {
          if (!Array.isArray(eps)) return;
          subP1._p1Reconciled = true;
          subP1.collected = eps.slice().sort(function (a, b) { return a - b; });
          var totalP1 = Number(subP1.authorityTotal) || 0, startP1 = Number(subP1.startEpisode) || 1;
          var haveP1 = Object.create(null), missingP1 = [];
          subP1.collected.forEach(function (n) { haveP1[Number(n)] = 1; });
          for (var epP1 = startP1; totalP1 > 0 && epP1 <= totalP1; epP1++) if (!haveP1[epP1]) missingP1.push(epP1);
          subP1.missingEpisodes = missingP1;
        }).catch(function () {}));
      });
      /* v0.22.5：落进非主盘（夸克/阿里）的资源，接着走既定 relay 链路搬到主盘 115。
       * 这就是 relay.js 的设计用途（quark>115 固定 download→upload，剧集/动漫自动放行），
       * 不再像上一版那样直接跳过夸克候选。提交成功记 pending，搬完在 115 回读才到位。 */
      var relayJobs = [];
      var relayP = Promise.resolve();
      /* v0.27.16（铁律·多候选逐个试探）：本剧本轮最多当场试几份候选。
         试完还在跑的就留着（看门狗继续盯），别把整轮巡检拖成几十分钟。 */
      var relayTries = 0;
      var relayHit = false;
      var RELAY_TRIES_PER_ROUND = 2;
      /* v0.27.11：提交前必须先用 OpenList 真实任务池把 relayJobs 状态刷一遍。
       * state.json 里的 pending 可能早就被拒（state=7）或早已完成，只是没人调用刷新，
       * 于是 inflight 虚高 → 预算算成 0 → 永远不再提交，整条 4K 链路静默卡死。
       * 实测 06:49 那轮就因为两个已被拒的任务还挂着 pending，报出「在跑 3 个」。 */
      var relayGate = Promise.resolve(false);
      (function () {
        var oG = openlistConfig(loadState().config);
        if (!oG.token) return;
        var eG;
        try { eG = Relay.createRelay(oG); } catch (eGErr) { return; }
        relayGate = eG.refresh(loadState().relayJobs || []).then(function (jsG) {
          return mutateState(function (stG) {
            stG.relayJobs = mergeRelayRefresh(stG.relayJobs, jsG);
            return absorbNoRapid(stG);
          }).then(function (rejG) {
            /* 先落盘再拉黑：markRejected 自己会 loadState→saveState，反过来会把 rapidAudited 抹掉 */
            (rejG || []).forEach(function (fp) { markRejected(fp, '3 分钟未秒传，判定无哈希命中'); });
            return true;
          });
        }).catch(function () { return false; });
      })();
      saved.forEach(function (r) {
        /* pending Quark save has only submitted the source task; no OpenList copy
         * may start until the source task reports terminal success. */
        if (!r.ok || !r.needsRelay || !r.relayTo || r.relayDeferred) return;
        var names0 = (r.files || []).map(function (f) {
          return str(f && (f.name || f));
        }).filter(Boolean);
        if (!names0.length) {
          audit('RELAY_SKIP', '中转跳过：回读没拿到文件名', { sink: r.sink });
          return;
        }
        relayP = relayP.then(function () {
          return relayGate.then(function () {
            /* v0.27.16：本轮已命中秒传 → 剩下的候选不用试；已试满上限 → 留待下一轮 */
            if (relayHit) {
              audit('RELAY_SKIP', '秒传已命中，本剧剩余候选不再试探（' + str(r.targetDir) + '）', { sink: r.sink });
              return;
            }
            if (relayTries >= RELAY_TRIES_PER_ROUND) {
              audit('RELAY_SKIP', '本轮已试 ' + relayTries + ' 份候选，其余留待下一轮（' + str(r.targetDir) + '）', { sink: r.sink });
              return;
            }
            var names = names0.slice();
            /* v0.27.6：已经在跑的中转任务不许重复提交——任务活在 OpenList 里，
             * 容器重启也不会消失，再投一次只会起重复 copy。
             * 这里读到的状态已由 relayGate 刷新过，是被拒/已完成的旧记录已归位。 */
            var inflight = {};
            (loadState().relayJobs || []).forEach(function (jb) {
              if (jb && jb.state === 'pending' && jb.name) inflight[str(jb.name)] = true;
            });
            var inflightCount = Object.keys(inflight).length;
            var inflightDropped = 0;
            names = names.filter(function (nm) {
              if (inflight[nm]) { inflightDropped++; return false; }
              return true;
            });
            if (inflightDropped) {
              audit('RELAY_INFLIGHT', '已有中转任务在跑，本轮不重复提交 ' + inflightDropped
                + ' 个文件（' + str(r.targetDir) + '）', { sink: r.sink });
            }
            /* v0.27.9/v0.27.10：并发预算按「真在跑几个」扣（实测 115 侧只容得下 1 个），
             * 顶满就本轮不提交，避免每小时往注定被拒的闸口空投。 */
            var batchMax = Relay.batchBudget ? Relay.batchBudget(inflightCount) : 1;
            if (batchMax <= 0 && names.length) {
              audit('RELAY_SKIP', '中转跳过：并发闸已满（在跑 ' + inflightCount + ' 个），'
                + names.length + ' 个文件留待下一轮（' + str(r.targetDir) + '）', { sink: r.sink });
              return;
            }
            var dropped = 0;
            if (names.length > batchMax) {
              dropped = names.length - batchMax;
              names = names.slice(0, batchMax);
              audit('RELAY_BATCH', '并发闸限流：在跑 ' + inflightCount + ' 个，本轮只搬 ' + batchMax
                + ' 个，' + dropped + ' 个留待下一轮（' + str(r.targetDir) + '）', { sink: r.sink, dropped: dropped });
            }
            if (!names.length) {
              audit('RELAY_SKIP', '中转跳过：该批文件全部在跑或已落盘，本轮无需提交', { sink: r.sink });
              return;
            }
            var oRl = openlistConfig(loadState().config);
            if (!oRl.token) {
              audit('RELAY_SKIP', '中转跳过：未配置 OpenList Token', { sink: r.sink });
              return;
            }
            var engineRl;
            try { engineRl = Relay.createRelay(oRl); } catch (eRl) {
              audit('RELAY_FAIL', '中转引擎创建失败：' + str(eRl && eRl.message).slice(0, 80), { sink: r.sink });
              return;
            }
            return engineRl.submit({
              drive: r.sink, path: r.targetDir, names: names, targetDir: r.targetDir,
              /* v0.27.14：带上源分享指纹，3 分钟没秒传成功时据此拉黑整份资源 */
              link: r.link || null
            }).then(function (jobs) {
              /* v0.27.67：relay.js 的 jobRecord 不带 _subId，这里统一补上订阅归属。
               * 没有它，临时盘核实与补搬都看不出「这份正在搬」，会把在跑的任务当成孤儿/空账本。 */
              (jobs || []).forEach(function (j) { if (j && r._subId) j._subId = r._subId; });
              relayJobs = relayJobs.concat(jobs || []);
              var pend = (jobs || []).filter(function (j) { return j.state === 'pending' && j.id; });
                audit('RELAY_SUBMIT', '跨盘中转 ' + r.sink + ' → ' + r.relayTo + '：' + names.length +
                  ' 个文件，可提交 ' + pend.length + '（夸克：先下后传，慢也让它跑完）', {});
                if (!pend.length) return;
                /* 2026-12-15 撤除阿里云盘之后，中转源只可能是夸克：提交完就交给 OpenList 后台跑，
                   本机不按秒传判死、不取消任务、不删临时副本、也不换源重下。
                   原来那段「阿里 3 分钟秒传观察窗 + 不命中拉黑」已随阿里一起撤掉。 */
                audit('RELAY_QUARK_ASYNC', '夸克先下后传已提交 ' + pend.length + ' 个（'
                  + str(r.targetDir) + '），OpenList 后台继续搬；本机不再按秒传判死', { sink: r.sink });
            }).catch(function (eS) {
              audit('RELAY_FAIL', '中转提交失败：' + str(eS && eS.message).slice(0, 80), { sink: r.sink });
            });
          });
        });
      });

      /* v0.20.2：落盘成功后回读盘上真实文件重建账本——标题虚标不算数，
         TMDB 权威集数才是标尺，缺集（missingEpisodes）据此继续补追。 */
      var oRec = openlistConfig(loadState().config);
      recSeen = recSeen || {};
      recPromises = recPromises || [];
      saved.forEach(function (r) {
        if (!r.ok || !r._subId || recSeen[r._subId]) return;
        /* 待中转的项先不拿「非主盘」目录回读记账——否则夸克那边有文件就当成 115 已收，
         * 又会回到「假成功」。等 relay 搬到 115 后由下一轮主盘回读自然计入。 */
        if (r.needsRelay) return;
        var s = map[r._subId];
        if (!s) return;
        s._p1Reconciled = false;
        var a0 = actions.filter(function (a) { return a.subscriptionId === r._subId; })[0];
        /* v0.27.71：本轮只要有一份是 QQ 群来的，就按 Libin 口径「同集都拿」——
         * 不自动删体积小的那份，重复由他手删。 */
        var qqSaved = actions.some(function (a) {
          return a && a.subscriptionId === r._subId && a.candidate && a.candidate._qq;
        });
        var sink = str(r.sink && (r.sink.brand || r.sink)) || str(s.principalSink);
        /* v0.22.3：115 查验走 verify115，同 reconcile 口径 */
        var root = (sink === '115' && str(oRec.verify115)) ? str(oRec.verify115) : oRec.paths[sink];
        if (!root || !a0 || !a0.targetDir) return;
        recSeen[r._subId] = true;
        recPromises.push(
          runAutoSplit(s, { trigger: 'after-save', targetRel: a0.targetDir }).catch(function () { return null; })
          .then(function () {
            return reconcileCollected(oRec.baseUrl, oRec.token, root, a0.targetDir, s.season, 3, otherTitleKeys(s.id, a0.targetDir),
              { dedupe: true, deferDedupe: qqSaved, subId: s.id, title: s.title, aliases: [s.originalTitle].concat(s.aliases || []), seasonMap: s.seasonMap });
          }).then(function (eps) {
            if (Array.isArray(eps)) {
              s._p1Reconciled = true;
              eps.sort(function (a, b) { return a - b; });
              s.collected = eps;
              s.collectedFrom = '盘上实际文件回读';
              audit('SUB_RECONCILE', '账本回读：' + s.title + ' 盘上实收 ' + eps.length + ' 集'
                + (eps.length ? ('（第 ' + eps[0] + '-' + eps[eps.length - 1] + '）') : '（目标目录当前为空）'), { id: s.id });
              /* v0.23.3：用目标区间零缺口回填缺集，不再只看最大集号。 */
              var at2 = Number(s.authorityTotal) || 0;
              var gap2 = [];
              if (at2 > 0) {
                var have2 = {};
                eps.forEach(function (n) { if (Number(n) >= (Number(s.startEpisode) || 1) && Number(n) <= at2) have2[Number(n)] = 1; });
                for (var en2 = Number(s.startEpisode) || 1; en2 <= at2; en2++) if (!have2[en2]) gap2.push(en2);
              }
              s.missingEpisodes = gap2;
              if (at2 > 0 && gap2.length === 0 && s.status === 'ended') {
                s.endedNote = '';
              } else if (gap2.length && s.status === 'ended') {
                s.status = 'active';
                s.endedNote = '盘上对账发现目标区间缺 ' + gap2.length + ' 集，恢复追更';
                audit('SUB_RESUME', '账本回读发现缺集：' + s.title + ' 区间缺 ' + gap2.length + ' 集，恢复追更', { id: s.id });
              } else if (gap2.length && s.status === 'standing') {
                /* v0.23.9（WorkBuddy 裁决 B 落地）：落盘回读后仍有缺口，standing 必须改回 active。
                   standing 只允许「区间零缺口、等新集」，否则就是假监听。 */
                s.status = 'active';
                s.endedReason = '';
                s.endedNote = '有缺口 ' + gap2.length + ' 集（落盘未成），继续补';
                s.nextCheck = new Date(Date.now() + 30 * 60000).toISOString();
                audit('SUB_STATUS_FIX', '回读有缺口，standing→active：' + s.title + '（缺 ' + gap2.length + ' 集）', { id: s.id });
              }
            }
          })
        );
      });
      var relayReject = [];
      return relayP.then(function () {
        if (relayJobs.length) {
          st2.relayJobs = (st2.relayJobs || []).concat(relayJobs).slice(-200);
        }
        relayReject = absorbNoRapid(st2);
        return Promise.all(recPromises);
      }).then(function () { return null; }, function () { return null; })
        .then(function () {
          results.forEach(function (r) {
            if (r && map[r.id]) p1ApplySearchOutcome(map[r.id], savedBySubP1[r.id] || [], map[r.id]._p1Reconciled === true);
          });
          /* v0.27.18：先给「缺口熬了多久」打时间戳，再落盘（下一轮预筛据此选紧档/宽档） */
          stampGapSince(st2);
          saveStateMerged(st2, st2Base);
          /* 先落盘再拉黑：markRejected 自己会 loadState→saveState，提前调会被 st2 覆盖 */
          relayReject.forEach(function (fp) { markRejected(fp, '3 分钟未秒传，判定无哈希命中'); });
          /* v0.31.36：抢占收尾必须在账本落盘之后——115 确认才取消夸克；
           * 未确认（失败/pending/质量拦截）只记 claim 状态，夸克继续搬。 */
          var qq115SettleP = Promise.resolve();
          qq115Plans.forEach(function (plan) {
            qq115SettleP = qq115SettleP.then(function () {
              var resP = saved.filter(function (r) {
                return r && r._subId === plan.subId && Number(r._episode) === Number(plan.actionEpisode)
                  && (!plan.url || str(r._candidate && r._candidate.url) === plan.url);
              })[0] || saved.filter(function (r) {
                return r && r._subId === plan.subId && Number(r._episode) === Number(plan.actionEpisode);
              })[0];
              var confirmedP = Qq115Preempt.confirmedEpisodes(resP, plan.episodes);
              if (!confirmedP.length) {
                var pendingP = !!(resP && resP.ok && (resP.pending || resP.needsRelay));
                audit('QQ115_PREEMPT_FALLBACK', 'QQ 115 未确认落盘（'
                  + (pendingP ? '转存 pending，等看门狗补收尾' : '转存失败/被拦截')
                  + '），夸克继续搬作保险：' + str(plan.title) + ' 第 ' + plan.episodes.join('/'),
                  { id: plan.subId, episodes: plan.episodes,
                    code: str(resP && (resP.code || resP.error || '')) });
                return mutateState(function (fresh) {
                  fresh.qq115PreemptClaims = fresh.qq115PreemptClaims || {};
                  if (fresh.qq115PreemptClaims[plan.claimKey]) {
                    fresh.qq115PreemptClaims[plan.claimKey].status = pendingP ? 'pending' : 'failed';
                  }
                  return null;
                });
              }
              return settleQq115Preempt(plan, confirmedP);
            }).catch(function (eP) {
              audit('QQ115_PREEMPT_ERR', '抢占收尾异常（夸克继续搬）：'
                + str(eP && eP.message).slice(0, 100), { id: plan.subId });
            });
          });
          return qq115SettleP.then(function () {
          /* v0.27.20：尾部每一步各自兜住，一步一步留痕。
           * 起因：含光阴之外的轮次经常只剩 SUB_HIRES_BLOCK 就没了尾部 SUB_SWEEP 汇总
           * （11:44 / 12:08 / 12:22 三轮都没有），但 saveState 明明执行了——说明某一步抛了异常被
           * 外层的 catch 吞掉，导致「本轮巡检结束」这件事在审计里根本看不见。
           * 现在：谁抛就把谁的名字和原文写进 SUB_SWEEP_ERR，后面该记的汇总照记。 */
          var tailErr = '';
          try {
            persistSaves(saved);
          } catch (eP) {
            tailErr = 'persistSaves: ' + str(eP && eP.message || eP).slice(0, 120);
            audit('SUB_SWEEP_ERR', tailErr, {});
          }
          audit('SUB_SWEEP', '追更巡检：新集 ' + actions.length + ' / 成功 ' + report.saved + ' / 失败 ' + report.failed
            + (tailErr ? '（尾部异常见 SUB_SWEEP_ERR）' : ''), {
            trigger: report.trigger, dirs: dirNames.length
          });
          return report;
          }); /* v0.31.36 qq115SettleP */
        });
    }).catch(function (e) {
      // 落盘异常：回滚本轮新集号，保证下次重试（整包按 episodes 整段回）
      actions.forEach(function (a) {
        var s = map[a.subscriptionId];
        if (s && Array.isArray(s.collected)) {
          var epsC = a.episodes || [a.episode];
          s.collected = s.collected.filter(function (n) { return epsC.indexOf(n) < 0; });
        }
      });
      stampGapSince(st2);
      saveStateMerged(st2, st2Base);
      report.errors.push('落盘异常：' + str(e && e.message || e).slice(0, 120));
      audit('SUB_SWEEP_STACK', str(e && e.stack || e).slice(0, 900), {}); /* Muse 2026-12-25 排障留痕 */
      report.failed += actions.length;
      /* v0.27.20：异常收尾也要留一条汇总，否则这一轮在审计里等于没发生 */
      audit('SUB_SWEEP', '追更巡检异常收尾：新集 ' + actions.length + ' / 成功 ' + report.saved
        + ' / 失败 ' + report.failed + '（' + str(e && e.message || e).slice(0, 100) + '）', { trigger: report.trigger });
      return report;
    });
  }).then(function (rep) {
    if (rep.done && (rep.newEpisodes || rep.saved || rep.pending || rep.failed || rep.ended || rep.blocked || rep.cuts)) {
      var title = '影契追更巡检 · 新增 ' + (rep.newEpisodes || 0) + ' 集';
      var detailLines = (rep.details || []).slice(0, 8).map(function (dN) {
        var bitsN = [str(dN.title || '未命名').slice(0, 42), str(dN.status || '已处理')];
        var epsN = (dN.savedEpisodes && dN.savedEpisodes.length) ? dN.savedEpisodes : dN.episodes;
        if (epsN && epsN.length) bitsN.push('集 ' + epsN.slice(0, 12).join(',') + (epsN.length > 12 ? '…' : ''));
        if (dN.source) bitsN.push('来源 ' + str(dN.source).slice(0, 40));
        if (dN.quality) bitsN.push('质量 ' + str(dN.quality).slice(0, 40));
        if (dN.success || dN.pending || dN.failed) bitsN.push('成功 ' + (dN.success || 0) + ' / 待验证 ' + (dN.pending || 0) + ' / 失败 ' + (dN.failed || 0));
        if (dN.skipReason) bitsN.push('原因 ' + str(dN.skipReason).slice(0, 64));
        if (dN.nextAction) bitsN.push('下一步 ' + str(dN.nextAction).slice(0, 64));
        return '- ' + bitsN.join(' · ');
      });
      var lines = [
        '触发：' + str(rep.trigger || 'auto') + '；巡检作品 ' + rep.done + ' 部',
        '结果：新增 ' + (rep.newEpisodes || 0) + '，成功 ' + (rep.saved || 0) + '，待验证 ' + (rep.pending || 0) + '，失败 ' + (rep.failed || 0),
        rep.ended ? ('完结自动停追 ' + rep.ended + ' 部') : '',
        detailLines.length ? '作品明细：\n' + detailLines.join('\n') : '',
        rep.errors.length ? ('异常：' + rep.errors.slice(0, 3).join('；')) : ''
      ].filter(Boolean).join('\n').slice(0, 1000);
      var detailSig = (rep.details || []).map(function (dSg) { return str(dSg.id) + ':' + str(dSg.status) + ':' + str(dSg.savedEpisodes || []).slice(0, 10); }).join('|');
      /* Muse 2026-12-25 用户要求：巡检都不需要推送。追更巡检汇总与每日巡检摘要同受
       * patrol.notify.dailyDigest 开关控制：关闭时只留 SUB_SWEEP 审计、不推 Server酱。
       * 存成功/失败/卡住/掉线/看门狗等事件推送走各自 sendNotifyOnce，不受影响。
       * 恢复：把巡检配置 notify.dailyDigest 改回 true。 */
      var digestOn = true;
      try { digestOn = (Patrol.validate(loadState().patrol).cfg.notify || {}).dailyDigest !== false; } catch (eDigest) {}
      if (digestOn) {
        sendNotifyOnce('sweep|' + str(rep.trigger) + '|' + rep.saved + '|' + (rep.pending || 0) + '|' + rep.failed
          + '|' + str(detailSig).slice(0, 180), title, lines, 6 * 3600 * 1000).catch(function () {});
      } else {
        try { audit('NOTIFY_MUTED', '追更巡检汇总推送已关闭，本轮只记账不推送：' + title, { trigger: rep.trigger }); } catch (eMute) {}
      }
    }
    var s3 = loadState();
    if (!Array.isArray(s3.subscriptionRuns)) s3.subscriptionRuns = [];
    s3.subscriptionRuns.unshift(rep);
    s3.subscriptionRuns = s3.subscriptionRuns.slice(0, 50);
    saveState(s3);
    return rep;
  });
  /* v0.28.3：末尾 catch 已挪到外层 wrapper，锁在 wrapper 的 then/catch 里统一释放 */
}

/* ------------------------------------------------------------ 执行引擎 */
function execute(contract, scenario, recall) {
  var rebasedRecall = (recall && Array.isArray(recall.candidates) && recall.candidates.length > 0)
    ? { keyword: recall.keyword, counts: (recall.stats && recall.stats.byDrive) || null, returned: recall.candidates.length }
    : null;
  var st = loadState();
  var o = openlistConfig(st.config);
  var adapters = configSummary(st.config);
  var ctx = Demo.createContext(scenario || 'S1');
  var pfEnabled = st.config.CINE_PREFILTER_ENABLED !== '0';   // 应用默认开，可显式关
  var pfReport = null;

  /* ── v0.6 作品笔记闭环：run 前读 → 注入 ctx → runTask → 确定性写回 ── */
  var key = Notes.noteKey(contract);
  var applied = Notes.apply(st.notes[key], contract, ctx);
  var baseCtx = applied.ctx;

  /* v0.11.0：带真实召回候选时，用它覆盖 demo 的假候选；没有就保持原样（零回归） */
  baseCtx = mergeRecallContext(baseCtx, recall);

  /* ── v0.7 规则版候选身份预筛：召回层过滤，报告注入 ctx 供引擎留痕 ──
     纯规则、零境外依赖、宁可放过不可误杀；learn 仍用未过滤的 baseCtx，行为不变。 */
  var ps = Prefilter.screenContext(baseCtx, contract, { enabled: pfEnabled });
  ctx = ps.ctx; pfReport = ps.report;
  if (pfEnabled) ctx.prefilterReport = pfReport;

  var result = Engine.runTask(contract, ctx);
  var learned = Notes.learn(applied.note, contract, result, baseCtx);

  /* 把引擎的「动作 + 源盘 + 目标路径」翻译成将下发给 OpenList 的指令（不执行） */
  var planned = OpenList.planCommand(result, o);
  var rec = {
    id: crypto.randomBytes(6).toString('hex'),
    at: now(), mode: 'simulation', scenario: scenario || 'S1',
    title: contract && contract.title,
    finalState: result && result.state,
    steps: (result && result.timeline || []).length,
    action: result && result.route && result.route.action,
    plannedApi: planned && planned.api,
    realTransferReady: false,
    recall: (rebasedRecall || null),
    notes: { key: key, applied: applied.applied, learned: learned.learned }
  };
  st.notes[key] = learned.note;
  st.runs.unshift(rec);
  if (st.runs.length > 100) st.runs.length = 100;
  saveState(st);
  audit('RUN', '试跑契约：' + (contract && contract.title),
    { id: rec.id, state: rec.finalState, mode: rec.mode, plannedApi: rec.plannedApi, noteKey: key });
  if (learned.learned.negativeKeywords.length || learned.learned.denylist.length || learned.learned.preferredGroups.length) {
    audit('NOTES_LEARN', '作品笔记写回：' + key, { learned: learned.learned });
  }

  /* 任务级推送：异步触发，不阻塞 HTTP 响应；失败不影响试跑结果 */
  Promise.resolve().then(function () {
    return Patrol.notifyTaskEvent({
      loadState: loadState, saveState: saveState, audit: audit, sendNotify: sendNotify
    }, rec.id, contract && contract.title, result);
  }).catch(function (e) { audit('NOTIFY_ERROR', '任务级推送异常：' + e.message); });

  return {
    mode: 'simulation',
    prefilter: pfReport,
    notice: adapters.note,
    adapters: adapters,
    plannedCommand: planned,
    record: rec,
    result: result,
    notes: { key: key, applied: applied.applied, learned: learned.learned, summary: Notes.summary(learned.note) }
  };
}

/* --------------------------------------------------------------- HTTP */
function json(res, code, obj) {
  var body = JSON.stringify(obj, null, 2);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}
function html(res, code, body) {
  res.writeHead(code, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-cache'
  });
  res.end(body);
}
/* v0.21.6 NapCat 扫码登录页：二维码 2 分钟过期，页面每 5 秒自动拉最新图 */
function napcatQrHtml() {
  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>影契 · QQ 扫码登录</title>'
    + '<style>'
    + 'body{font-family:-apple-system,system-ui,sans-serif;background:#111;color:#eee;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px}'
    + 'h1{font-size:20px;margin:0 0 6px}h2{font-size:14px;color:#999;font-weight:normal;margin:0 0 20px}'
    + '.qbox{background:#fff;padding:14px;border-radius:12px;box-shadow:0 4px 24px rgba(0,0,0,.5)}'
    + 'img{width:230px;height:230px;display:block}'
    + 'p{color:#aaa;font-size:13px;margin-top:18px}'
    + '</style></head><body>'
    + '<h1>影契 · QQ 扫码登录</h1>'
    + '<h2>用你的资源小号 QQ 扫码（每 5 秒自动刷新，扫完稍等即登录）</h2>'
    + '<div class="qbox"><img id="qr" src="/api/napcat-qr.png" alt="二维码加载中…"></div>'
    + '<p id="tip">正在加载二维码…</p>'
    + '<script>'
    + 'var img=document.getElementById("qr"),tip=document.getElementById("tip");'
    + 'var t=0,TK="";try{TK=localStorage.getItem("cc_token")||""}catch(e){}'
    + 'function load(){img.onload=function(){tip.textContent="二维码已就绪 · 每 5 秒自动刷新"};img.onerror=function(){tip.textContent="二维码尚未生成（需先在本站输入口令），5 秒后重试…"};img.src="/api/napcat-qr.png?t="+(t++)+(TK?("&token="+encodeURIComponent(TK)):"");}'
    + 'load();setInterval(load,5000);'
    + '</script></body></html>';
}
/* v0.21.8 NapCat 群消息收件箱
 * 背景：QQ 群里的网盘分享是主要资源来源，人工搬运太慢。
 * 设计：NapCat 用 OneBot HTTP 上报把群消息 POST 到 /api/napcat/event，
 *       这里只认内网来源、只挑网盘链接，落 append-only 的 napcat-inbox.jsonl。
 *       刻意不写 state.json —— 该文件整读整写，群消息高频会拖慢主服务。 */
var NAPCAT_INBOX_MAX = 3000;    /* 条数硬上限 */
var NAPCAT_INBOX_KEEP = 500;    /* 裁剪后保留 */
var NAPCAT_INBOX_DAYS = 30;     /* 时间上限 */
var NAPCAT_DUP_HOURS = 24;      /* 同链接去重窗口 */
var NAPCAT_LINK_RULES = [
  { kind: '115',    src: '(?:https?:\\/\\/)?(?:115cdn\\.com|115\\.com|anxia\\.com)\\/s\\/[A-Za-z0-9]+' },
  { kind: 'quark',  src: 'https?:\\/\\/pan\\.quark\\.cn\\/s\\/[A-Za-z0-9]+' },
  /* v0.27.0（P0-4）：百度网盘链不再入库 —— Libin 明确不接百度，入库只会污染链接库。
     历史已入库的百度条目保留不动（不删用户数据），召回侧 okLink 也不放行百度，不会落盘。 */
  { kind: 'magnet', src: 'magnet:\\/?xt=urn:btih:[A-Za-z0-9]+' }
];
function napcatInboxPath() { return path.join(DATA_DIR, 'napcat-inbox.jsonl'); }

/* v0.22.7：主动调用 NapCat OneBot HTTP（容器内走宿主内网地址），用于设置页展示 QQ 状态。 */
function napcatBase() {
  var v = str(cfgGet('CINE_NAPCAT_URL', '')).replace(/\/+$/, '');
  if (v) return v;
  /* v0.31.41：未配置时按 WebUI 同宿主推导 OneBot 地址。旧默认 127.0.0.1:3000
     在影契容器内指向自己，永远不可达，还会让掉线自愈误判。 */
  try {
    var w = new URL(napcatWebuiBase());
    return w.protocol + '//' + w.hostname + ':3000';
  } catch (e) { return 'http://127.0.0.1:3000'; }
}
function napcatCall(action, data) {
  return new Promise(function (resolve, reject) {
    var u;
    try { u = new URL(napcatBase() + '/' + action); } catch (e) { return reject(new Error('NapCat 地址无效')); }
    var payload = JSON.stringify(data || {});
    var r = http.request({
      hostname: u.hostname, port: u.port || 80, path: u.pathname, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      timeout: 8000
    }, function (x) {
      var chunks = [];
      x.on('data', function (c) { chunks.push(c); });
      x.on('end', function () {
        var txt = Buffer.concat(chunks).toString('utf8');
        try { resolve(JSON.parse(txt)); } catch (e) { reject(new Error('NapCat 响应解析失败')); }
      });
    });
    r.on('timeout', function () { r.destroy(new Error('NapCat 请求超时')); });
    r.on('error', reject);
    r.write(payload);
    r.end();
  });
}
/* OneBot 标准包 {data:{...}} 与裸对象两种返回都兼容。 */
function napcatData(obj) {
  if (obj && obj.data && typeof obj.data === 'object') return obj.data;
  return obj || {};
}
function napcatStatus() {
  return Promise.all([
    napcatCall('get_status', {}).catch(function (e) { return { _error: e.message }; }),
    napcatCall('get_login_info', {}).catch(function (e) { return { _error: e.message }; })
  ]).then(function (rs) {
    var st = napcatData(rs[0]);
    var info = napcatData(rs[1]);
    var reachable = !rs[0]._error;
    return {
      reachable: reachable,
      online: !!st.online,
      good: st.good !== false,
      userId: info.user_id || '',
      nickname: info.nickname || '',
      error: rs[0]._error || rs[1]._error || '',
      base: napcatBase()
    };
  });
}

/* ================================================= v0.27.47 NapCat WebUI 通道
 * 为什么要它：OneBot HTTP(3000) 只在「QQ 已登录」时才监听。QQ 一掉线，3000 直接
 * connection refused，原来的判活只能报 socket hang up —— 用户看到的就是「QQ 不通」，
 * 但看不出到底是掉线、还是端口没了。WebUI(6099) 无论登没登录都在，能给出：
 *   ① CheckLoginStatus 真实登录态；② GetQQLoginQrcode 扫码二维码；
 *   ③ GetQuickLoginList 本机缓存过的账号；④ SetQuickLogin 一键登录（实打实登录成功）。
 * token 存在 state.config.CINE_NAPCAT_WEBUI_TOKEN（GET /api/config 不回显）。 */
function napcatWebuiBase() {
  return str(cfgGet('CINE_NAPCAT_WEBUI', 'http://127.0.0.1:6099')).replace(/\/+$/, '');
}
function postJsonRaw(urlStr, payload, headers, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var u;
    try { u = new URL(urlStr); } catch (e) { return reject(new Error('地址无效：' + urlStr)); }
    var body = JSON.stringify(payload || {});
    var h = Object.assign({
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body)
    }, headers || {});
    var mod = u.protocol === 'https:' ? require('https') : http;
    var r = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''), method: 'POST', headers: h, timeout: timeoutMs || 10000
    }, function (x) {
      var chunks = [];
      x.on('data', function (c) { chunks.push(c); });
      x.on('end', function () {
        var txt = Buffer.concat(chunks).toString('utf8');
        var o;
        try { o = JSON.parse(txt); } catch (e) {
          return reject(new Error('响应不是 JSON（HTTP ' + x.statusCode + '）'));
        }
        resolve(o);
      });
    });
    r.on('timeout', function () { r.destroy(new Error('请求超时')); });
    r.on('error', reject);
    r.write(body);
    r.end();
  });
}
var napcatWebuiState = { token: '', cred: '', at: 0 };
function napcatWebuiLogin() {
  var token = str(cfgGet('CINE_NAPCAT_WEBUI_TOKEN', ''));
  if (!token) return Promise.reject(new Error('未配置 NapCat WebUI token'));
  if (napcatWebuiState.token === token && napcatWebuiState.cred) return Promise.resolve(napcatWebuiState.cred);
  return postJsonRaw(napcatWebuiBase() + '/api/auth/login', { token: token }, {}, 10000).then(function (r) {
    var c = str(r && r.data && r.data.Credential);
    if (!r || r.code !== 0 || !c) throw new Error(str((r && r.message) || '') || 'WebUI 拒绝了该 token');
    napcatWebuiState = { token: token, cred: c, at: Date.now() };
    return c;
  });
}
function napcatWebuiApi(apiPath, payload) {
  var p = apiPath.indexOf('/api/') === 0 ? apiPath : '/api/' + String(apiPath).replace(/^\/+/, '');
  function attempt(isRetry) {
    return napcatWebuiLogin().then(function (cred) {
      return postJsonRaw(napcatWebuiBase() + p, payload || {}, { Authorization: 'Bearer ' + cred }, 12000)
        .then(function (r) {
          if (r && r.code === 0) return r;
          if (!isRetry) { napcatWebuiState.cred = ''; return attempt(true); }   /* 凭据过期：重登一次 */
          throw new Error(str((r && r.message) || '') || 'WebUI 接口返回异常');
        });
    });
  }
  return attempt(false);
}
function napcatLoginState() {
  return napcatWebuiApi('/api/QQLogin/CheckLoginStatus', {}).then(function (r) {
    return { reachable: true, loggedIn: !!(r.data && r.data.isLogin), error: '', base: napcatWebuiBase() };
  }).catch(function (e) {
    return { reachable: false, loggedIn: null, error: str((e && e.message) || e), base: napcatWebuiBase() };
  });
}
function napcatQuickLoginAccounts() {
  return napcatWebuiApi('/api/QQLogin/GetQuickLoginList', {}).then(function (r) {
    var d = r && r.data;
    var list = Array.isArray(d) ? d : (Array.isArray(d && d.list) ? d.list : []);
    return list.map(function (x) { return str(x && (x.uin || x.qq || x)) ; }).filter(Boolean);
  }).catch(function () { return []; });
}
var napcatQrCache = { url: '', at: 0 };
function napcatQrCode(force) {
  if (!force && napcatQrCache.url && (Date.now() - napcatQrCache.at) < 25 * 1000) return Promise.resolve(napcatQrCache);
  return napcatWebuiApi('/api/QQLogin/GetQQLoginQrcode', {}).then(function (r) {
    var q = str(r && r.data && r.data.qrcode);
    if (!q) throw new Error('NapCat 没返回二维码（可能已经登录）');
    napcatQrCache = { url: q, at: Date.now() };
    return napcatQrCache;
  });
}
/* 登录窗口要的完整快照：WebUI 登录态 + OneBot 收消息通道 + 入箱新鲜度 + 可快捷登录的账号 */
function qqLoginSnapshot() {
  return Promise.all([napcatLoginState(), napcatStatus(), napcatQuickLoginAccounts()]).then(function (rs) {
    var login = rs[0], ob = rs[1], quick = rs[2] || [];
    var inbox = qqHealthSnapshot();
    var loggedIn = !!ob.online || login.loggedIn === true;
    var receiveState = ob.online ? 'online' : (ob.reachable ? 'offline' : 'unreachable');
    var summary, level;
    if (loggedIn) {
      level = ob.online ? 'ok' : 'warn';
      summary = 'QQ 已登录' + (ob.nickname ? '（' + str(ob.nickname) + (ob.userId ? ' ' + str(ob.userId) : '') + '）' : '')
        + (ob.online ? ' · OneBot 状态在线'
          : (ob.reachable ? ' · OneBot 接口可连，但接收端未上线' : ' · OneBot 接口不可达'));
    } else if (login.reachable) {
      level = 'down';
      summary = 'QQ 已掉线：NapCat 正在等扫码 / 快捷登录';
    } else {
      level = 'unknown';
      summary = 'NapCat 登录服务连不上' + (login.error ? '：' + login.error : '');
    }
    return {
      ok: true, loggedIn: loggedIn, level: level, summary: summary,
      login: login,
      onebot: {
        reachable: !!ob.reachable, online: !!ob.online, userId: str(ob.userId),
        nickname: str(ob.nickname), error: str(ob.error), base: ob.base, receiveState: receiveState
      },
      quick: quick,
      inbox: inbox,
      receive: qqReceiveSnapshot(),
      at: now()
    };
  });
}

/* 接收通道只记计数和时间，普通群消息也能证明上报链路实际到达；不保存内容或账号。 */
var qqReceiveState = null;
function qqReceiveSnapshot() {
  if (!qqReceiveState) {
    try { qqReceiveState = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'qq-receive.json'), 'utf8')); }
    catch (e) { qqReceiveState = {}; }
  }
  return Object.assign({}, qqReceiveState);
}
function qqReceiveRecord(ev, linkCount) {
  var st = qqReceiveSnapshot(), stamp = now();
  var kind = str(ev && ev.post_type);
  function inc(key) { st[key] = Math.min(2147483647, Math.max(0, Number(st[key]) || 0) + 1); }
  if (linkCount === undefined) {
    inc('events'); st.lastEventAt = stamp;
    if (kind === 'message') { inc('messages'); st.lastMessageAt = stamp; }
    if (kind === 'meta_event' && str(ev && ev.meta_event_type) === 'heartbeat') { inc('heartbeats'); st.lastHeartbeatAt = stamp; }
  } else if (linkCount > 0) {
    inc('linkedMessages'); st.lastLinkAt = stamp;
  } else return;
  qqReceiveState = st;
  try {
    ensureData();
    var p = path.join(DATA_DIR, 'qq-receive.json');
    fs.writeFileSync(p + '.tmp', JSON.stringify(st), 'utf8');
    fs.renameSync(p + '.tmp', p);
  } catch (e) { /* 接收诊断写入失败不阻断消息入箱 */ }
}
function qqWaitForReceive(attempts, delayMs) {
  var remaining = Math.max(1, Math.min(11, Number(attempts) || 1));
  function poll() {
    return napcatStatus().then(function (ob) {
      if (ob.online || --remaining <= 0) return ob;
      return new Promise(function (resolve) { setTimeout(resolve, delayMs || 1500); }).then(poll);
    });
  }
  return poll();
}

function napcatMessageText(ev) {
  var parts = [];
  var msg = ev && ev.message;
  if (Array.isArray(msg)) {
    msg.forEach(function (seg) {
      if (!seg) return;
      var t = seg.type, d = (seg.data || {});
      if (t === 'text') { parts.push(str(d.text)); return; }
      if (t === 'json') {
        var s = str(d.data);
        parts.push(s);
        var re = /"qqdocurl"\s*:\s*"([^"]+)"|"jumpUrl"\s*:\s*"([^"]+)"|"url"\s*:\s*"([^"]+)"/g, m;
        while ((m = re.exec(s)) !== null) { parts.push(m[1] || m[2] || m[3] || ''); }
      }
    });
  }
  if (ev && ev.raw_message) parts.push(str(ev.raw_message));
  return parts.join('\n');
}

function napcatExtractLinks(text) {
  var t = str(text), hits = [], seen = {};
  NAPCAT_LINK_RULES.forEach(function (r) {
    var re = new RegExp(r.src, 'gi'), m;
    while ((m = re.exec(t)) !== null) {
      var u = m[0].replace(/[.,;:!?)\]}'"。，；：！？）】」』]+$/, '');
      if (!u || seen[u]) continue;
      seen[u] = 1;
      hits.push({ url: u, kind: r.kind });
    }
  });
  return hits;
}

function napcatPasscode(text) {
  var t = str(text);
  var m1 = /(?:提取码|访问码|密码|password|passcode|pwd)\s*[:：=]?\s*([A-Za-z0-9]{4,8})/i.exec(t);
  if (m1) return m1[1];
  var m2 = /[?&]pwd=([A-Za-z0-9]{4,8})/i.exec(t);
  return m2 ? m2[1] : '';
}

/* QQ 群消息资源接入辅助召回：按片名匹配已入库链接，交给选源层按 provider
 * 优先级排序，同一盘内 QQ 优先；QQ 夸克不得排到 115 直存前面。
 * 落盘链路完全不变——115 链接仍走 115 直存，磁力仍走 115 离线，4K 硬闸/黑名单/
 * 预筛/夸克 10GB/探盘照旧逐候选跑，不绕过任何铁律。 */
var QQ_MAX_AGE_MS = 7 * 86400000;   /* 只吃 7 天内的群消息，过期链接没有意义 */
function qqTitleFromText(text) {
  var t = str(text).replace(/https?:\/\/\S+/g, ' ');
  t = t.replace(/(?:提取码|访问码|密码|password|passcode|pwd)\s*[:：=]?\s*[A-Za-z0-9]{4,8}/gi, ' ');
  t = t.replace(/(?:提供者|发布者|没满意|换个关键词|复制这段内容|可在\s*115)[^。\n]*/g, ' ');
  t = t.replace(/[#？?]+/g, ' ').replace(/[\u200b-\u200f\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  return t.slice(0, 80);
}
/* v0.27.71：QQ 消息一入库就找它命中的订阅。用整条原始消息做片名覆盖率，
 * 不是只取前 80 字——一条消息里同时出现「一念永恒」「遮天」时，两边都要能命中，
 * 再由各自的订阅去挑自己那一部（多链接/一链接两剧都靠后面的剧名过滤兜住）。 */
/* v0.27.71：一条消息两条链接时，给每条链接留「它自己那一段文字」，不能共用整条消息。
 * 例： 「一念永恒 链接A  遮天 链接B」→ 链接A hint=一念永恒，链接B hint=遮天。
 * 一个链接里两部剧时 hint 仍含两部，靠探盘文件按剧名过滤。 */
function napcatLinkHint(text, url) {
  var t = str(text), u = str(url), i = t.indexOf(u);
  if (i < 0) return t.slice(-32);
  var before = t.slice(0, i);
  /* 取「上一条 URL 之后、本条 URL 之前」这段：一条消息两条链接时，
   * 链接B 的 hint 只含「仙逆 168」，不会把链接A 前面的「一念永恒」带进来。
   * 一条链接里两部剧时中间没有别的 URL，两段剧名都保留。 */
  var afterPrevUrl = before.split(/https?:\/\/\S+/i).pop();
  var parts = afterPrevUrl.split(/[\n\r。；;]/);
  var seg = parts.length ? parts[parts.length - 1] : afterPrevUrl;
  return seg.replace(/\s+/g, ' ').trim().slice(-32);
}

function qqMatchSubs(text) {
  var st = loadState();
  var subs = st.subscriptions || [];
  var out = [];
  subs.forEach(function (s) {
    if (!s || !s.id || !s.title) return;
    if (s.status !== 'active' && s.status !== 'standing') return;
    var cov = 0;
    try { cov = Prefilter.coverage(str(s.title), str(text)); } catch (e) { cov = 0; }
    if (cov >= 0.6) out.push(s.id);
  });
  return out;
}

/* Muse 2026-12-25（P1 QQ 超前收纳）：QQ 群里出现集号 > 当前权威集数、
 * 且不超过权威+2 的候选，视为「超前集已出现」，允许抬升权威进入转存。
 * 上限 +2 防错集/假集把天花板顶飞；质量门与探盘核验照旧逐候选执行。 */
function qqAheadEpisodes(sub, auth, collected) {
  var out = [];
  try {
    var have = {};
    (collected || []).forEach(function (n) { have[Number(n)] = 1; });
    qqCandidatesFor(sub).forEach(function (c) {
      var e = null;
      try { e = Logic.parseEpisode(str(c.title)); } catch (eP) { e = null; }
      if (!e) return;
      var from = Number(e.from || e.episode || e.ep) || 0;
      var to = Number(e.to || e.episode || e.ep) || from;
      for (var n = Math.max(from, auth + 1); n <= Math.min(to, auth + 2); n++) {
        if (!have[n] && out.indexOf(n) < 0) out.push(n);
      }
    });
  } catch (eQ) {}
  return out.sort(function (a, b) { return a - b; });
}

function qqCandidatesFor(sub) {
  if (!sub || !str(sub.title)) return [];
  var nowMs = Date.now();
  var items = napcatInboxRead(800);
  var out = [], seen = {};
  items.forEach(function (r) {
    if (!r || !r.url) return;
    var t0 = new Date(r.t || 0).getTime();
    if (!(t0 > 0) || nowMs - t0 > QQ_MAX_AGE_MS) return;
    var kind = str(r.kind).toLowerCase();
    if (['115', 'quark', 'magnet'].indexOf(kind) < 0) return;
    var srcText = str(r.title) || str(r.hint) || str(r.text || '');
    var title = qqTitleFromText(srcText);
    if (!title) return;
    /* 片名覆盖率用预筛同一把尺（bigram），避免「斗罗大陆」被「斗罗大陆2」类误配 */
    var cov = 0;
    try { cov = Prefilter.coverage(str(sub.title), title); } catch (e) { cov = 0; }
    if (cov < 0.6) return;
    if (seen[r.url]) return;
    seen[r.url] = 1;
    out.push({
      title: title, url: r.url, drive: kind, brand: kind,
      source: 'QQ群', passcode: str(r.passcode),
      resolution: Pansou.resolutionOf(title),
      postedAt: '', shareAt: r.t || '', shareAtEvidence: 'qq-message',
      sizeGB: 0, tags: [], relevance: 3, altDrives: 0,
      password: str(r.passcode), _qq: true
    });
  });
  out.sort(function (a, b) { return Date.parse(b.shareAt) - Date.parse(a.shareAt); });
  return out.slice(0, 20);
}

/* v0.27.33：QQ 分享常常是「整季目录」——标题只有剧名，集号在文件里。
 * 选源层 parseEpOf 是标题解析，没集号会直接判 NO_EP 丢掉，所以这里对 QQ 候选先探一次分享，
 * 把真实文件里的集号区间写进 c.episode（parseEpOf 原生支持 episode.from/to），
 * 后面的 4K 硬闸/黑名单/预筛/夸克 10GB/探盘全部照旧跑。探不到就保持原样，不猜集号。 */
function enrichQqCandidates(list, sub) {
  var targets = (list || []).filter(function (c) {
    return c && c._qq && !c.episode && /^https?:\/\//i.test(str(c.url));
  });
  if (!targets.length) return Promise.resolve(0);
  var c115 = (credentialsMap()['115'] && credentialsMap()['115'].secret) || {};
  var done = 0;
  return targets.reduce(function (chain, c) {
    return chain.then(function () {
      return Probe.probeShare(str(c.url), str(c.passcode || c.password), { cookie115: str(c115.cookie) })
        .then(function (r) {
          if (!r || !r.ok || !Array.isArray(r.files) || !r.files.length) {
            if (done < 3) {
              audit('SUB_QQ_PROBE_FAIL', 'QQ 分享实探不到文件清单，本轮不猜集号（'
                + str((r && (r.error || r.reason)) || '空清单').slice(0, 60) + '）：' + str(c.title).slice(0, 28),
                { qq: true, drive: str(c.drive) });
              done++;
            }
            return;
          }
          var nums = [];
          var seas = [];
          /* v0.27.71：一个转存链接里有两部剧时，先按本订阅剧名把别的剧的文件剔掉，
           * 再算集号区间——否则「一念永恒186 + 遮天191」会得出一段 186-191 的假缺口。 */
          var rScope = Subs.probeScopedToTitle ? Subs.probeScopedToTitle(r, sub, c.title) : r;
          var PREVIEW_RE = /(?:预告|預告|花絮|特典|先导|片花|PV\d{0,2}|CM\d{0,2}|NCOP|NCED)/i;
          rScope.files.forEach(function (f) {
            var n = str(f && (f.name || f.path));
            if (PREVIEW_RE.test(n)) return;
            var m = /(?:S\d+E|EP?|第)\s*0*(\d{1,4})(?:\s*[集话期])?/i.exec(n);
            var v = m ? Number(m[1]) : 0;
            if (v > 0) nums.push(v);
            var ms = /S(\d{1,2})E\d/i.exec(n);
            if (ms) seas.push(Number(ms[1]));
          });
          if (!nums.length) return;
          nums.sort(function (a, b) { return a - b; });
          /* v0.27.56（根因修复）：此前无条件写 season:1，订阅按连续编号（season=0，
           * 仙逆 1-168）时 parseEpOf 立刻判 SEASON_MISMATCH:1 把这条 QQ 候选静默丢掉——
           * 群里 18:53 的 115 直存链接和 18:41 的夸克链接都是这样消失的。
           * 现在只在「订阅本身就是按季编号」且文件名季号与订阅一致时才带季号。 */
          var subSeason = Number(sub && sub.season) || 0;
          var probedSeason = 0;
          if (seas.length) {
            var cntS = {};
            seas.forEach(function (v) { cntS[v] = (Number(cntS[v]) || 0) + 1; });
            probedSeason = Number(Object.keys(cntS).sort(function (a, b) { return cntS[b] - cntS[a]; })[0]) || 0;
          }
          var stampSeason = (subSeason > 1 && probedSeason === subSeason) ? subSeason : 0;
          c.episode = { from: nums[0], to: nums[nums.length - 1] };
          if (stampSeason) c.episode.season = stampSeason;
          if (done < 3) {
            audit('SUB_QQ_PROBE', 'QQ 分享实探到第 ' + nums[0] + '-' + nums[nums.length - 1] + ' 集（'
              + rScope.files.length + ' 个文件），按真实集号进入选源：' + str(c.title).slice(0, 28),
              { qq: true, from: nums[0], to: nums[nums.length - 1] });
            done++;
          }
        }).catch(function () {});
    });
  }, Promise.resolve()).then(function () { return targets.length; });
}

/* v0.31.37（fly 口径）：QQ 只接收、不发送；影契只保存资源收纳必需字段。
 * 原始聊天正文、发送者、群号一律不落盘。旧记录迁移时只从正文提取资源标题，
 * 随后删除 text/sender/group 等聊天字段；链接、盘种、提取码、标题和时间保留。 */
function napcatSanitizeRecord(rec) {
  if (!rec || !str(rec.url)) return null;
  var hint = str(rec.hint).replace(/\s+/g, ' ').trim().slice(0, 32);
  var title = qqTitleFromText(str(rec.title) || hint || str(rec.text || ''));
  return {
    id: str(rec.id), url: str(rec.url), kind: str(rec.kind).toLowerCase(),
    passcode: str(rec.passcode) || napcatPasscode(rec.text || ''),
    title: title, hint: hint, t: str(rec.t), src: 'qq'
  };
}

/* 读最近 N 条（最新在前）。文件不存在或损坏都当空箱，绝不抛错。
 * 读取时也强制清洗，旧文件尚未迁移完成前，API 也不返回聊天字段。 */
function napcatInboxRead(limit) {
  try {
    var lines = fs.readFileSync(napcatInboxPath(), 'utf8').split('\n').filter(Boolean);
    var n = Math.max(1, Math.min(limit || 200, lines.length));
    var out = [];
    for (var i = lines.length - n; i < lines.length; i++) {
      try {
        var clean = napcatSanitizeRecord(JSON.parse(lines[i]));
        if (clean) out.push(clean);
      } catch (e) {}
    }
    return out.reverse();
  } catch (e) { return []; }
}

/* 追加一条；写入前强制清洗。体积超阈值时才触发裁剪，避免每条消息都整读文件。 */
function napcatInboxAppend(rec) {
  var clean = napcatSanitizeRecord(rec);
  if (!clean) return false;
  try {
    ensureData();
    fs.appendFileSync(napcatInboxPath(), JSON.stringify(clean) + '\n', 'utf8');
  } catch (e) { return false; }
  var st;
  try { st = fs.statSync(napcatInboxPath()); } catch (e) { return true; }
  if (st.size > 512 * 1024) napcatInboxTrim();
  return true;
}

function napcatInboxTrim() {
  var p = napcatInboxPath(), lines;
  try { lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean); } catch (e) { return { before: 0, after: 0, changed: false }; }
  var cutoff = Date.now() - NAPCAT_INBOX_DAYS * 86400000;
  var keep = [];
  lines.forEach(function (ln) {
    try {
      var clean = napcatSanitizeRecord(JSON.parse(ln));
      if (clean && new Date(clean.t || 0).getTime() >= cutoff) keep.push(JSON.stringify(clean));
    } catch (e) {}
  });
  if (keep.length > NAPCAT_INBOX_MAX) keep = keep.slice(-NAPCAT_INBOX_KEEP);
  var changed = keep.length !== lines.length || keep.some(function (ln, i) { return ln !== lines[i]; });
  if (!changed) return { before: lines.length, after: keep.length, changed: false };
  try {
    fs.writeFileSync(p + '.tmp', keep.join('\n') + (keep.length ? '\n' : ''), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(p + '.tmp', p);
    return { before: lines.length, after: keep.length, changed: true };
  } catch (e) {
    return { before: lines.length, after: lines.length, changed: false, error: str(e && e.message || e) };
  }
}

function napcatInboxHtml() {
  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>影契 · QQ 群收录</title>'
    + '<style>'
    + 'body{font-family:-apple-system,system-ui,sans-serif;background:#111;color:#eee;margin:0;padding:18px}'
    + 'h1{font-size:18px;margin:0 0 4px}h2{font-size:13px;color:#888;font-weight:normal;margin:0 0 16px}'
    + '.row{border:1px solid #262626;border-radius:10px;padding:10px 12px;margin-bottom:10px;background:#181818}'
    + '.u{color:#6cf;word-break:break-all;font-size:13px;text-decoration:none}'
    + '.meta{color:#8a8a8a;font-size:12px;margin-top:6px}'
    + '.txt{color:#666;font-size:12px;margin-top:6px}'
    + '</style></head><body>'
    + '<h1>影契 · QQ 群收录</h1>'
    + '<h2 id="tip">加载中…</h2><div id="list"></div>'
    + '<script>'
    + 'var L=document.getElementById("list"),T=document.getElementById("tip");'
    + 'function render(list){L.innerHTML="";'
    + 'if(!list.length){var e=document.createElement("div");e.className="meta";e.textContent="还没有收录到链接";L.appendChild(e);return;'
    + '}list.forEach(function(x){'
    + 'var row=document.createElement("div");row.className="row";'
    + 'var a=document.createElement("a");a.className="u";a.href=x.url||"#";a.target="_blank";a.rel="noreferrer";a.textContent=x.url||"";row.appendChild(a);'
    + 'var m=document.createElement("div");m.className="meta";'
    + 'm.textContent=[x.kind,x.t?String(x.t).replace("T"," ").slice(0,16):"",x.passcode?"提取码 "+x.passcode:""].filter(Boolean).join(" · ");'
    + 'row.appendChild(m);'
    + 'if(x.title||x.hint){var t=document.createElement("div");t.className="txt";t.textContent=x.title||x.hint;row.appendChild(t);}'
    + 'L.appendChild(row);});}'
    + 'var TK="";try{TK=localStorage.getItem("cc_token")||""}catch(e){}'
    + 'function load(){fetch("/api/napcat/inbox?limit=200",{headers:TK?{"Authorization":"Bearer "+TK}:{}}).then(function(r){return r.json()}).then(function(j){'
    + 'var it=(j&&j.items)||[];T.textContent="已收录 "+it.length+" 条（显示最近 200 条，保留 30 天）";render(it);'
    + '}).catch(function(){T.textContent="读取失败";});}'
    + 'load();setInterval(load,15000);'
    + '</script></body></html>';
}
function readBody(req) {
  return new Promise(function (resolve, reject) {
    var chunks = [], size = 0;
    req.on('data', function (c) {
      size += c.length;
      if (size > 2 * 1024 * 1024) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () {
      var s = Buffer.concat(chunks).toString('utf8');
      if (!s) return resolve({});
      try { resolve(JSON.parse(s)); } catch (e) { reject(new Error('JSON 解析失败')); }
    });
    req.on('error', reject);
  });
}
/* v0.8 管理口令：
 *   ① 环境变量 CINE_TOKEN 优先（兼容旧部署）；
 *   ② 否则读 state.config.CINE_ADMIN_TOKEN —— BOOT 阶段首次启动自动生成并持久化。
 * 静态页与只读 GET 放行；所有写操作（含 L3 真实下发）必须带 Bearer 或 ?token=。
 * 这样公网裸奔时，别人最多能看（已脱敏的）状态，不能对你的网盘下发写指令。 */
function adminToken() {
  if (TOKEN) return TOKEN;
  try {
    var s = loadState();
    return String((s.config && s.config.CINE_ADMIN_TOKEN) || '');
  } catch (e) { return ''; }
}
/* v0.28.0：只放行页面与静态资源；/api/* 一律要求口令（读写都不例外）。
 * 浏览器无法给 <img> 带 Authorization，所以图片类接口支持 ?token=，由前端拼上。 */
function isReadOnly(req, p) {
  if (req.method === 'OPTIONS') return true;
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  return p.indexOf('/api/') !== 0;
}
/* v0.12 访问口令三档（config.CINE_AUTH_MODE）：
 *   'open'（默认）一律免口令 —— 本机 NAS 内网自用，不设门禁（v0.13 起默认值由 lan 改 open）
 *   'lan'        内网/本机来源免口令，公网来源仍要 Bearer
 *   'strict'     所有写操作都必须带口令
 * 只影响 POST/DELETE，只读请求永远放行。设置页不再暴露这一项，只能改 config 文件。 */
function clientIp(req) {
  /* v0.28.0 安全加固：只认 TCP 直连地址，绝不采信 X-Forwarded-For。
   * XFF 是客户端可任意伪造的请求头，采信它等于让人自报家门。 */
  var ip = (req.socket && req.socket.remoteAddress) || '';
  return String(ip).replace(/^::ffff:/, '');
}
/* 仅供日志展示：XFF 只做参考记录，不参与任何鉴权判断 */
function clientIpLabel(req) {
  var xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return clientIp(req) + (xff ? ' (xff:' + xff + ')' : '');
}
function isPrivateIp(ip) {
  if (!ip) return false;
  if (ip === '::1' || ip === '127.0.0.1') return true;
  if (/^127\./.test(ip)) return true;
  if (/^10\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (/^169\.254\./.test(ip)) return true;
  if (/^(fc|fd|fe80)/i.test(ip)) return true;
  return false;
}
var _authModeCache = { at: 0, mode: 'open' };
function authMode() {
  var now = Date.now();
  if (now - _authModeCache.at < 2000) return _authModeCache.mode;
  /* v0.28.9：恢复 open 档。Libin 明确要求关掉口令，手机/公网入口免鉴权。
   * strict / lan 仍保留，改配置可随时切回。 */
  var m = 'open';
  try {
    var c = loadState().config || {};
    var v = String(c.CINE_AUTH_MODE || 'open');
    if (v === 'strict') m = 'strict'; else if (v === 'lan') m = 'lan'; else m = 'open';
  } catch (e) {}
  _authModeCache = { at: now, mode: m };
  return m;
}
function setAuthMode(m) { _authModeCache = { at: Date.now(), mode: m }; }
/* 常量时间比较：避免用 === 比对口令时泄露长度/前缀信息 */
function safeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  if (a.length !== b.length || !a.length) return false;
  var r = 0;
  for (var i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
/* lan 模式的「可信内网」：docker 网关与本机回环一律不算，
 * 因为穿透流量和局域网直连在 NAT 之后都显示成网关地址，分不开就不能信任。 */
function isLanTrusted(req) {
  var ip = clientIp(req);
  if (!ip) return false;
  if (ip === '::1' || ip === '127.0.0.1') return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return false;
  return isPrivateIp(ip);
}
function sameOriginHost(origin, host) {
  if (!origin) return false;
  try { return new URL(origin).host === String(host || ''); } catch (e) { return false; }
}
function isCrossSite(req) {
  var o = String(req.headers.origin || '');
  if (!o) return false;                 // 无 Origin：命令行 / App / 同源导航
  return !sameOriginHost(o, req.headers.host);
}
function applyCors(req, res) {
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  var origin = String(req.headers.origin || '');
  if (origin && (authMode() === 'open' || sameOriginHost(origin, req.headers.host))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  /* 跨站一律不回 Access-Control-Allow-Origin：浏览器读不到响应，也发不出预检通过的实际请求 */
}
function authorized(req, u, p) {
  if (isReadOnly(req, p)) return true;
  /* NapCat 群消息推送：自带「仅内网」校验，挪不动它的上报配置，单独放行 */
  if (p === '/api/napcat/event' && req.method === 'POST') return true;
  var mode = authMode();
  if (mode === 'open') return true;
  if (mode === 'lan' && isLanTrusted(req)) return true;
  var t = adminToken();
  if (!t) return false;           // 未生成口令时禁止一切写操作，避免无鉴权写盘
  var h = String(req.headers.authorization || '');
  if (h.indexOf('Bearer ') === 0 && safeEqual(h.slice(7), t)) return true;
  if (safeEqual(u.searchParams.get('token') || '', t)) return true;
  return false;
}

/* 容器内实际可见路径：v0.4.0 起仅作诊断，应用已不依赖本地挂载。 */
function visibleMounts() {
  var roots = ['/cine', '/host', '/mnt', '/media'];
  var out = [];
  roots.forEach(function (r) {
    try {
      if (!fs.existsSync(r) || !fs.statSync(r).isDirectory()) return;
      var kids = [];
      try { kids = fs.readdirSync(r).slice(0, 12); } catch (e) {}
      out.push({ path: r, readable: true, children: kids });
    } catch (e) { out.push({ path: r, readable: false, error: e.message }); }
  });
  return out;
}


/* P0 Wanted integration: persistent intent and conservative restart recovery. */
function wantedHttpError(message, status) { var e = new Error(message); e.statusCode = status || 400; return e; }
function metadataMediaType(it, doubanDetail) {
  it = it || {};
  var mt = str(it.mediaType || (doubanDetail ? '' : it.type)).toLowerCase();
  if (mt === 'series' || mt === 'tv') return 'series';
  if (mt === 'movie') return 'movie';
  if (doubanDetail && it.ok === true) {
    if (it.isTv === true || it.variety === true) return 'series';
    if (it.isTv === false) return 'movie';
  }
  return 'unknown';
}
function wantedNorm(t) { return str(t).normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ''); }
function metaCandidateAllowed(c, strictWanted) {
  if (!c) return false;
  if (!strictWanted) return true;
  var brand = str(c.drive || c.brand).toLowerCase();
  if (strictWanted && ['115', 'ed2k', 'magnet'].indexOf(brand) < 0) return false;
  if ((brand === 'magnet' || brand === 'ed2k')
      && /(?:做种|seeds?|seeders?)\s*[:：=]?\s*0(?:\D|$)/i.test(str(c.title || c.name))) return false;
  var verdict = Subs.hiresVerdict(c, Pansou.resolutionOf);
  return !!(verdict && verdict.ok === true);
}
function findWantedJob(markers) {
  markers = markers || {};
  if (!markers.wantedId) return null;
  return Jobs.list(Number.MAX_SAFE_INTEGER).filter(function (j) {
    return j && j.req && j.req.wantedId === markers.wantedId
      && (!markers.attemptId || j.req.attemptId === markers.attemptId)
      && (!markers.jobId || markers.attemptId || j.id === markers.jobId);
  })[0] || null;
}
function assertWantedJobDurable(job) {
  var rows = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'jobs.json'), 'utf8'));
  if (!Array.isArray(rows) || !rows.some(function (j) { return j.id === job.id && j.req
      && j.req.wantedId === job.req.wantedId && j.req.attemptId === job.req.attemptId; })) {
    throw wantedHttpError('获取子任务未持久化，未下发网盘操作', 503);
  }
}
/* ================= Muse 2026-12-25 自动化整改：订阅规范化/合并/自动拆壳 =================
 * 目标：用户只搜+点订阅，不人工改字段，即得到整剧订阅（season=0/seasonMap/装饰目录/
 * 主盘115/allowNon4k显式），存量碎片自动合并，壳自动拆、重复自动去、三方对账自动修。 */
function autoTodayBj() { return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10); }
function autoSafeSeg(t) {
  return str(t).replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}
function autoDecoratedLeaf(title, year, tmdbId) {
  var leaf = autoSafeSeg(title);
  if (year) leaf += ' (' + str(year).slice(0, 4) + ')';
  if (tmdbId) leaf += ' {tmdb-' + str(tmdbId).replace(/[^0-9]/g, '') + '}';
  return leaf;
}
function autoCategoryParent(detail, input, existingSubs, state) {
  var genres = ((detail && detail.genres) || input.genres || []).map(str);
  var origin = ((detail && detail.originCountry) || []).map(str);
  var lang = str((detail && detail.originalLanguage) || '');
  var sub = '';
  if (genres.some(function (g) { return /动漫|动画|Animation/i.test(g); })) sub = '动漫';
  else if (origin.indexOf('US') >= 0 || origin.indexOf('GB') >= 0 || lang === 'en') sub = '美剧';
  else if (origin.indexOf('JP') >= 0 || lang === 'ja') sub = '日剧';
  else if (origin.indexOf('KR') >= 0 || lang === 'ko') sub = '韩剧';
  else if (origin.indexOf('CN') >= 0 || origin.indexOf('TW') >= 0 || origin.indexOf('HK') >= 0 || lang === 'zh') sub = '国产剧';
  /* 根目录规律：已有订阅 principalDir 的第一段众数（现为 TV），无则 TV */
  var roots = {};
  (existingSubs || []).forEach(function (x) {
    var first = Subs.cleanDirInput(x && x.principalDir).split('/')[0];
    if (first) roots[first] = (roots[first] || 0) + 1;
  });
  var root = Object.keys(roots).sort(function (a, b) { return roots[b] - roots[a]; })[0] || 'TV';
  if (sub) return root + '/' + sub;
  /* 推断不出类别：只用根目录，不猜子类别；连根规律都没有时用 saveConfig 默认目录 */
  if (Object.keys(roots).length) return root;
  return Subs.cleanDirInput(saveTargetDir(state)) || root;
}
function autoPrincipalDir(input, canon, detail, existingSubs, state) {
  var given = Subs.cleanDirInput(input.principalDir || input.targetDir || '');
  /* Muse 2026-12-25：界面默认父目录「最近接收」/save 默认目录不是用户指定，
   * 不能盖掉类别归类（美剧应落 TV/美剧，与现有订阅一致）。pinDir 时不走这里。 */
  if (given && (given === '最近接收' || given === Subs.cleanDirInput(saveTargetDir(state)))) given = '';
  var leaf = autoDecoratedLeaf(canon.title, canon.year, canon.tmdbId);
  var plainKey = normTitleKey(canon.title);
  if (given) {
    var parts = given.split('/').filter(Boolean);
    var last = parts[parts.length - 1] || '';
    var lastPlain = last.replace(/\s*\{[^{}]*\}\s*$/, '').replace(/\s*[（(]\s*(19|20)\d{2}\s*[）)]\s*$/, '').trim();
    if (normTitleKey(lastPlain) === plainKey) {
      /* 已是片名层：补装饰（缺年份/tmdb 后缀时升级为装饰全路径），父目录保持用户选择 */
      parts[parts.length - 1] = leaf;
      return parts.join('/');
    }
    if (/^(TV|MOVIE)$/i.test(given)) {
      /* 只给了根目录：按类别推断子目录 */
      var cat = autoCategoryParent(detail, input, existingSubs, state);
      var parent = cat.split('/')[0].toUpperCase() === given.toUpperCase() ? cat : given;
      return parent + '/' + leaf;
    }
    return given + '/' + leaf;
  }
  return autoCategoryParent(detail, input, existingSubs, state) + '/' + leaf;
}

function canonicalizeSeriesInput(input, opts) {
  opts = opts || {};
  input = Object.assign({}, input || {});
  if (input.kind === 'share' || str(input.mediaType) === 'movie') {
    return Promise.resolve({ input: input, detail: null, canonical: false });
  }
  var state = opts.state || loadState();
  var existingSubs = state.subscriptions || [];
  var parsed = Subs.parseSeasonTitle(input.title);
  var doubanSeasons = Array.isArray(input.doubanSeasons) ? input.doubanSeasons.slice() : [];
  doubanSeasons.sort(function (a, b) { return (Number(a.season) || 1) - (Number(b.season) || 1); });
  var scopeSeason = str(input.scope) === 'season';
  var canon = Object.assign({}, input);
  canon.title = parsed.baseCn || str(input.title).trim();
  if (!canon.doubanId && doubanSeasons.length) canon.doubanId = str(doubanSeasons[0].doubanId);
  canon.doubanSeasons = doubanSeasons;

  function finish(detail) {
    var seasonMap = [];
    if (detail && detail.ok) {
      canon.title = str(detail.title) || canon.title;
      canon.year = str(detail.year) || str(canon.year);
      canon.originalTitle = str(detail.originalTitle) || str(canon.originalTitle);
      seasonMap = Subs.deriveSeasonMap(detail.seasons, { today: autoTodayBj() });
      var planned = seasonMap.reduce(function (a, n) { return a + n; }, 0);
      canon.plannedTotal = Math.max(Number(detail.totalEpisodes) || 0, planned) || planned;
      canon.genres = detail.genres || canon.genres || [];
    }
    if (!seasonMap.length && doubanSeasons.length) {
      var bySeason = {};
      doubanSeasons.forEach(function (d) { bySeason[Number(d.season) || 1] = Number(d.totalEpisodes) || 0; });
      var sm = [];
      for (var n = 1; bySeason[n] > 0; n++) sm.push(bySeason[n]);
      if (sm.length) seasonMap = sm;
      if (!canon.year && doubanSeasons[0]) canon.year = str(doubanSeasons[0].year);
      if (!canon.plannedTotal) canon.plannedTotal = seasonMap.reduce(function (a, x) { return a + x; }, 0);
    }
    if (!seasonMap.length && Array.isArray(input.seasonMap)) seasonMap = Subs.cleanSeasonMap(input.seasonMap);
    canon.seasonMap = seasonMap;
    if (!canon.plannedTotal && seasonMap.length) {
      canon.plannedTotal = seasonMap.reduce(function (a, x) { return a + x; }, 0);
    }
    canon.totalEpisodes = Number(canon.plannedTotal) || Number(input.totalEpisodes) || 0;
    /* 多季/整剧归一 season=0；显式 scope:'season' 保留单季旧语义 */
    if (scopeSeason) canon.season = Number(input.season) || parsed.season || 1;
    else canon.season = 0;
    canon.kind = 'series';
    canon.principalSink = str(input.principalSink).trim() || '115';
    canon.fallback = ['chain', 'quark', 'manual'].indexOf(str(input.fallback)) >= 0 ? str(input.fallback) : 'chain';
    canon.allowNon4k = input.allowNon4k === true;
    var aliases = (Array.isArray(input.aliases) ? input.aliases : []).slice();
    [canon.originalTitle, parsed.baseCn, parsed.baseTitle].forEach(function (a) {
      if (a && aliases.indexOf(a) < 0 && a !== canon.title) aliases.push(a);
    });
    canon.aliases = aliases;
    canon.principalDir = input.pinDir ? Subs.cleanDirInput(input.principalDir || '')
      : autoPrincipalDir(input, canon, detail, existingSubs, state);
    delete canon.scope;
    return { input: canon, detail: detail || null, canonical: true, parsed: parsed };
  }

  var tmdbId = str(input.tmdbId).replace(/[^0-9]/g, '');
  if (tmdbId) {
    canon.tmdbId = tmdbId;
    return Tmdb.detail('series', tmdbId, tmdbOpts(state))
      .then(function (d) { return finish(d && d.ok ? d : null); })
      .catch(function () { return finish(null); });
  }
  /* 无 tmdbId：按基础名解析（同名多部时年份贴合才绑，拿不准不绑） */
  return Tmdb.searchTitle(canon.title, Object.assign({}, tmdbOpts(state), { type: 'series' }))
    .then(function (r) {
      var items = ((r && r.items) || []).filter(function (it) { return it.mediaType === 'series'; });
      var key = normTitleKey(canon.title);
      var exact = items.filter(function (it) {
        return normTitleKey(it.title) === key || normTitleKey(it.originalTitle) === key;
      });
      var yearIn = Number(input.year) || 0;
      var pick = null;
      if (exact.length === 1) pick = exact[0];
      else if (exact.length > 1 && yearIn) {
        var sorted = exact.slice().sort(function (a, b) {
          return Math.abs((Number(a.year) || 0) - yearIn) - Math.abs((Number(b.year) || 0) - yearIn);
        });
        /* 第一季年份应贴合；后续季首播年<=该季年。最近者明显胜出才绑 */
        if (Math.abs((Number(sorted[0].year) || 0) - yearIn) <= 1
            || (parsed.season > 1 && Number(sorted[0].year) <= yearIn)) pick = sorted[0];
      }
      if (!pick) return finish(null);
      canon.tmdbId = str(pick.tmdbId);
      if (!canon.originalTitle) canon.originalTitle = str(pick.originalTitle);
      return Tmdb.detail('series', canon.tmdbId, tmdbOpts(state))
        .then(function (d) { return finish(d && d.ok ? d : null); })
        .catch(function () { return finish(null); });
    })
    .catch(function () { return finish(null); });
}

function autoSubDoubanIds(s) {
  var ids = [];
  if (s && s.doubanId) ids.push(str(s.doubanId));
  (Array.isArray(s && s.doubanSeasons) ? s.doubanSeasons : []).forEach(function (d) {
    if (d && d.doubanId) ids.push(str(d.doubanId));
  });
  return ids;
}
function autoSameSeries(s, canon) {
  if (!s || s.kind === 'share') return false;
  if (canon.tmdbId && s.tmdbId && str(s.tmdbId) === str(canon.tmdbId)) return true;
  var canonDb = autoSubDoubanIds(canon);
  var subDb = autoSubDoubanIds(s);
  if (canonDb.length && subDb.some(function (id) { return canonDb.indexOf(id) >= 0; })) return true;
  var sKey = Subs.titleKeyOf(s.title), cKey = Subs.titleKeyOf(canon.title);
  if (sKey && sKey === cKey) {
    var sy = str(s.year), cy = str(canon.year);
    if (sy && cy) return sy === cy;
    /* 一边缺年份：还需 tmdb/douban 任一不冲突才算同剧 */
    if (canon.tmdbId && s.tmdbId) return false;
    return true;
  }
  return false;
}
function autoMergeFields(target, canon) {
  ['tmdbId', 'doubanId', 'year', 'originalTitle', 'principalDir', 'principalSink'].forEach(function (k) {
    if (!str(target[k]) && str(canon[k])) target[k] = canon[k];
  });
  if ((!Array.isArray(target.seasonMap) || !target.seasonMap.length)
      && Array.isArray(canon.seasonMap) && canon.seasonMap.length) target.seasonMap = canon.seasonMap.slice();
  else if (Array.isArray(canon.seasonMap) && canon.seasonMap.length > (target.seasonMap || []).length
      && JSON.stringify((target.seasonMap || [])) === JSON.stringify(canon.seasonMap.slice(0, (target.seasonMap || []).length))) {
    target.seasonMap = canon.seasonMap.slice(); /* 前缀一致才延长，不覆盖人工修正 */
  }
  target.plannedTotal = Math.max(Number(target.plannedTotal) || 0, Number(canon.plannedTotal) || 0);
  if (target.allowNon4k === undefined) target.allowNon4k = canon.allowNon4k === true;
  if (!target.fallback) target.fallback = canon.fallback || 'chain';
  var aliases = (Array.isArray(target.aliases) ? target.aliases : []).slice();
  (canon.aliases || []).forEach(function (a) { if (a && aliases.indexOf(a) < 0) aliases.push(a); });
  target.aliases = aliases;
  var ds = (Array.isArray(target.doubanSeasons) ? target.doubanSeasons : []).slice();
  (canon.doubanSeasons || []).forEach(function (d) {
    if (!ds.some(function (x) { return Number(x.season) === Number(d.season); })) ds.push(d);
  });
  if (ds.length) target.doubanSeasons = ds.sort(function (a, b) { return (Number(a.season) || 1) - (Number(b.season) || 1); });
  return target;
}
/* 把分季碎片并入整剧：collected 按 seasonMap 偏移 union。偏移算不出返回 false 不动它。 */
function autoAbsorbFragment(whole, frag) {
  var season = Number(frag.season) || 0;
  var offset = 0;
  if (season > 0) {
    offset = Subs.seasonOffset(whole.seasonMap, season);
    if (offset < 0) return false;
  }
  var have = {};
  (whole.collected || []).forEach(function (n) { have[Number(n)] = 1; });
  (frag.collected || []).forEach(function (n) {
    var abs = Number(n) + offset;
    if (abs > 0) have[abs] = 1;
  });
  whole.collected = Object.keys(have).map(Number).sort(function (a, b) { return a - b; });
  autoMergeFields(whole, {
    tmdbId: frag.tmdbId, doubanId: season <= 1 ? frag.doubanId : '',
    year: frag.year, originalTitle: frag.originalTitle, aliases: frag.aliases || [],
    doubanSeasons: (frag.doubanSeasons || []).concat(frag.doubanId && season > 0
      ? [{ season: season, doubanId: str(frag.doubanId), title: frag.title, year: str(frag.year), totalEpisodes: 0 }] : []),
    plannedTotal: 0, seasonMap: []
  });
  return true;
}

function createOrMergeSubscription(input, opts) {
  opts = opts || {};
  return canonicalizeSeriesInput(input, opts).then(function (res) {
    var canon = res.input;
    return mutateState(function (st) {
      st.subscriptions = st.subscriptions || [];
      var matches = st.subscriptions.filter(function (s) { return autoSameSeries(s, canon); });
      var scopeSeason = Number(canon.season) > 0;
      var whole = matches.filter(function (s) { return (Number(s.season) || 0) === 0; })[0] || null;
      var fragments = matches.filter(function (s) { return (Number(s.season) || 0) > 0; });
      if (scopeSeason) {
        var sameSeason = matches.filter(function (s) { return Number(s.season) === Number(canon.season); })[0];
        if (sameSeason) {
          autoMergeFields(sameSeason, canon);
          return { sub: JSON.parse(JSON.stringify(sameSeason)), merged: true, created: false, absorbed: [] };
        }
      } else if (whole) {
        autoMergeFields(whole, canon);
        var absorbedW = [];
        fragments.forEach(function (frag) {
          if (frag.status === 'paused') return;
          if (autoAbsorbFragment(whole, frag)) absorbedW.push(frag.id);
        });
        if (absorbedW.length) {
          st.subscriptions = st.subscriptions.filter(function (s) { return absorbedW.indexOf(s.id) < 0; });
          audit('SUB_AUTO_MERGE', '整剧订阅自动合并分季碎片：' + whole.title + ' 吸收 ' + absorbedW.length
            + ' 条（collected 按 seasonMap 偏移 union），碎片已删除', { id: whole.id, absorbed: absorbedW });
        }
        audit('SUB_ADD_MERGED', '订阅已存在，幂等合并（不新建）：' + whole.title, { id: whole.id });
        return { sub: JSON.parse(JSON.stringify(whole)), merged: true, created: false, absorbed: absorbedW };
      }
      if (st.subscriptions.length >= 200) throw new Error('订阅上限 200 条');
      var made = Subs.create(canon);
      if (!made.ok) {
        var err = new Error((made.errors || []).join('；'));
        err.statusCode = 400; err.errors = made.errors;
        throw err;
      }
      var sub = made.sub;
      sub.doubanSeasons = canon.doubanSeasons || [];
      if (canon.genres && canon.genres.length) sub.genres = canon.genres;
      var absorbed = [];
      if (!scopeSeason) {
        fragments.forEach(function (frag) {
          if (frag.status === 'paused') return;
          if (autoAbsorbFragment(sub, frag)) absorbed.push(frag.id);
        });
        if (absorbed.length) {
          st.subscriptions = st.subscriptions.filter(function (s) { return absorbed.indexOf(s.id) < 0; });
        }
      }
      st.subscriptions.push(sub);
      audit('SUB_ADD', '新增追更订阅（规范化）：' + sub.title + ' S' + sub.season
        + ' seasonMap=[' + (sub.seasonMap || []).join(',') + '] dir=' + str(sub.principalDir)
        + (absorbed.length ? ' 吸收碎片 ' + absorbed.length + ' 条' : ''), { id: sub.id, absorbed: absorbed });
      return { sub: JSON.parse(JSON.stringify(sub)), merged: false, created: true, absorbed: absorbed };
    });
  });
}

/* 存量自愈：同 tmdbId 多条 / 整剧+分季并存自动合并；拿不准（暂停/偏移未知）只审计报告。 */
function autoMergeDuplicateSubs() {
  var st0 = loadState();
  var subs = (st0.subscriptions || []).filter(function (s) { return s && s.kind !== 'share'; });
  var groups = {}, order = [];
  subs.forEach(function (s) {
    var key = s.tmdbId ? 'tmdb:' + str(s.tmdbId)
      : (s.year ? 'title:' + Subs.titleKeyOf(s.title) + '|' + str(s.year) : '');
    if (!key) return;
    if (!groups[key]) { groups[key] = []; order.push(key); }
    groups[key].push(s);
  });
  var dupGroups = order.map(function (k) { return groups[k]; }).filter(function (g) { return g.length > 1; });
  if (!dupGroups.length) return Promise.resolve({ merged: 0 });
  var chain = Promise.resolve(), mergedTotal = 0;
  dupGroups.forEach(function (group) {
    chain = chain.then(function () {
      if (group.some(function (s) { return s.status === 'paused'; })) {
        audit('SUB_AUTO_MERGE_SKIP', '同剧多条订阅含暂停项，不自动合并：'
          + group.map(function (s) { return s.title + ' S' + s.season; }).join('、'), {});
        return null;
      }
      var whole = group.filter(function (s) { return (Number(s.season) || 0) === 0; })
        .sort(function (a, b) { return (b.collected || []).length - (a.collected || []).length; })[0];
      if (whole) {
        return mutateState(function (st) {
          var target = (st.subscriptions || []).filter(function (s) { return s.id === whole.id; })[0];
          if (!target) return 0;
          var absorbed = [];
          group.forEach(function (g) {
            if (g.id === whole.id) return;
            var frag = (st.subscriptions || []).filter(function (s) { return s.id === g.id; })[0];
            if (frag && autoAbsorbFragment(target, frag)) absorbed.push(frag.id);
          });
          if (absorbed.length) {
            st.subscriptions = st.subscriptions.filter(function (s) { return absorbed.indexOf(s.id) < 0; });
            audit('SUB_AUTO_MERGE', '存量自愈合并：' + target.title + ' 吸收 ' + absorbed.length + ' 条重复/分季订阅',
              { id: target.id, absorbed: absorbed });
          }
          return absorbed.length;
        }).then(function (n) { mergedTotal += Number(n) || 0; });
      }
      /* 只有分季碎片：规范化建整剧并吸收（createOrMerge 内部处理） */
      var first = group.slice().sort(function (a, b) { return (Number(a.season) || 9) - (Number(b.season) || 9); })[0];
      return createOrMergeSubscription({
        title: Subs.parseSeasonTitle(first.title).baseCn, year: first.year,
        tmdbId: first.tmdbId, doubanId: first.doubanId,
        principalDir: first.principalDir, allowNon4k: first.allowNon4k === true
      }).then(function (r) { mergedTotal += (r.absorbed || []).length; })
        .catch(function (e) {
          audit('SUB_AUTO_MERGE_ERR', '存量碎片合并失败：' + str(first.title) + ' ' + str(e && e.message).slice(0, 80), {});
        });
    });
  });
  return chain.then(function () { return { merged: mergedTotal }; });
}

/* 自动拆壳：巡检/落盘后/supply 后共用。dryRun 只出计划。
 * 搬正片 -> 删可删 leftover（广告/小文件/nfo/确认重复）-> 回读壳为空才删壳；
 * 嵌套/集号不明/非4K正片保留并审计。纯广告壳可清。 */
var AUTO_SPLIT_LOCKS = {};
var AUTO_SPLIT_KEEP_AUDIT = {};
function runAutoSplit(sub, opts) {
  opts = opts || {};
  if (!sub || !sub.id) return Promise.resolve({ ok: false, skipped: 'no-sub' });
  if (AUTO_SPLIT_LOCKS[sub.id]) return Promise.resolve({ ok: true, skipped: 'locked' });
  AUTO_SPLIT_LOCKS[sub.id] = true;
  function done(r) { delete AUTO_SPLIT_LOCKS[sub.id]; return r; }
  var st = loadState();
  var o = openlistConfig(st.config);
  var sink = str(sub.principalSink) || '115';
  var root = o.paths[sink];
  if (!root || !o.token) return Promise.resolve(done({ ok: false, skipped: 'no-openlist' }));
  var rel = str(opts.targetRel) || Subs.renderTarget(sub, 1);
  var targetAbs = root.replace(/\/+$/, '') + '/' + rel.replace(/^\/+/, '');
  var summary = { ok: true, trigger: str(opts.trigger || 'auto'), moved: 0, deletedLeftover: 0,
    shellsRemoved: 0, kept: [], failed: [], plans: [] };
  return openlistListDir(o.baseUrl, o.token, targetAbs).then(function (td) {
    if (!td || Number(td.code) !== 200) {
      if (Ledger.isMissingDir(td)) return done(Object.assign(summary, { skipped: 'no-target-dir' }));
      summary.ok = false; summary.failed.push({ stage: 'list-target', code: td && td.code });
      return done(summary);
    }
    var subdirs = ((td.data && td.data.content) || []).filter(function (c) { return c && c.is_dir; })
      .map(function (c) { return str(c.name); });
    var seq = Promise.resolve();
    subdirs.forEach(function (dname) {
      seq = seq.then(function () {
        return openlistListDir(o.baseUrl, o.token, targetAbs).then(function (td2) {
          var targetEntries = (td2 && td2.data && td2.data.content) || [];
          return openlistListDir(o.baseUrl, o.token, targetAbs + '/' + dname).then(function (pd) {
            if (!pd || Number(pd.code) !== 200) return null;
            var pkgEntries = (pd.data && pd.data.content) || [];
            var plan = Split.planSplit({
              packageDir: targetAbs + '/' + dname, targetDir: targetAbs,
              packageEntries: pkgEntries, targetEntries: targetEntries,
              season: sub.season, seasonMap: sub.seasonMap
            });
            summary.plans.push({ shell: dname, moves: plan.moves.length,
              deletable: (plan.deletableLeftover || []).length, keep: (plan.keepLeftover || []).length });
            if (opts.dryRun) return null;
            if (!plan.moves.length && !(plan.deletableLeftover || []).length) {
              if (pkgEntries.length) summary.kept.push({ shell: dname, items: (plan.keepLeftover || []).map(function (x) { return x.name + '(' + x.kind + ')'; }) });
              return null;
            }
            var names = plan.moves.map(function (m) { return m.name; });
            var batches = Split.planBatches(names, 8);
            var moveSeq = Promise.resolve(), movedOk = 0;
            batches.forEach(function (bn) {
              moveSeq = moveSeq.then(function () {
                return openlistPost(o.baseUrl, o.token, '/api/fs/move',
                  { src_dir: plan.packageDir, dst_dir: targetAbs, names: bn, overwrite: false }, 45000)
                  .then(function (mv) {
                    if (Number(mv && mv.code) === 200) movedOk += bn.length;
                    else summary.failed.push({ shell: dname, stage: 'move', code: mv && mv.code, message: str(mv && mv.message).slice(0, 80) });
                  }).catch(function (e) {
                    summary.failed.push({ shell: dname, stage: 'move', error: str(e && e.message).slice(0, 80) });
                  });
              });
            });
            return moveSeq.then(function () {
              return openlistListDir(o.baseUrl, o.token, targetAbs).then(function (td3) {
                var atTarget = {};
                ((td3 && td3.data && td3.data.content) || []).forEach(function (c) {
                  if (c && !c.is_dir && isReconVideo(c)) {
                    var e = episodeFromName(c.name, sub.season, sub.seasonMap);
                    if (e > 0) atTarget[e] = 1;
                  }
                });
                var verifiedMoves = plan.moves.filter(function (m) { return atTarget[m.episode]; }).length;
                summary.moved += verifiedMoves;
                /* 可删 leftover：广告/nfo/小文件直接删；重复副本须目标层确认有该集才删 */
                var deletable = (plan.deletableLeftover || []).filter(function (x) {
                  if (x.kind !== 'duplicate') return true;
                  var e = episodeFromName(x.name, sub.season, sub.seasonMap);
                  return e > 0 && !!atTarget[e];
                });
                var delSeq = Promise.resolve();
                Split.planBatches(deletable.map(function (x) { return x.name; }), 8).forEach(function (bn) {
                  delSeq = delSeq.then(function () {
                    return openlistPost(o.baseUrl, o.token, '/api/fs/remove',
                      { dir: plan.packageDir, names: bn }, 30000).then(function (rm) {
                      if (Number(rm && rm.code) === 200) summary.deletedLeftover += bn.length;
                      else summary.failed.push({ shell: dname, stage: 'remove-leftover', code: rm && rm.code });
                    }).catch(function (e) {
                      summary.failed.push({ shell: dname, stage: 'remove-leftover', error: str(e && e.message).slice(0, 80) });
                    });
                  });
                });
                return delSeq.then(function () {
                  return openlistListDir(o.baseUrl, o.token, plan.packageDir).then(function (pd2) {
                    var left = ((pd2 && pd2.data && pd2.data.content) || []).filter(function (c) { return c && c.name; });
                    if (left.length) {
                      summary.kept.push({ shell: dname, items: left.map(function (c) { return str(c.name); }).slice(0, 12) });
                      var keepKey = sub.id + '|' + dname + '|' + left.map(function (c) { return str(c.name); }).join(',');
                      if (Date.now() - (AUTO_SPLIT_KEEP_AUDIT[keepKey] || 0) > 6 * 3600 * 1000) {
                        AUTO_SPLIT_KEEP_AUDIT[keepKey] = Date.now();
                        audit('SUB_AUTO_SPLIT_KEEP', '自动拆壳保留壳内条目：' + sub.title + ' / ' + dname
                          + ' 剩 ' + left.length + ' 项（嵌套/集号不明/非4K正片不删）', { id: sub.id });
                      }
                      return null;
                    }
                    if (opts.keepShell) { summary.kept.push({ shell: dname, items: ['(empty shell kept by caller)'] }); return null; }
                    return openlistPost(o.baseUrl, o.token, '/api/fs/remove',
                      { dir: targetAbs, names: [dname] }, 30000).then(function (rm) {
                      if (Number(rm && rm.code) === 200) summary.shellsRemoved++;
                      else summary.failed.push({ shell: dname, stage: 'remove-shell', code: rm && rm.code });
                    });
                  });
                });
              });
            });
          });
        });
      });
    });
    return seq.then(function () {
      if (summary.moved || summary.deletedLeftover || summary.shellsRemoved || summary.failed.length) {
        audit(summary.failed.length ? 'SUB_AUTO_SPLIT_ERR' : 'SUB_AUTO_SPLIT',
          '自动拆壳 ' + sub.title + '（' + summary.trigger + '）：搬正片 ' + summary.moved
          + '，删广告/重复 ' + summary.deletedLeftover + '，删空壳 ' + summary.shellsRemoved
          + (summary.failed.length ? '，失败 ' + summary.failed.length + ' 处' : ''),
          { id: sub.id, kept: summary.kept.slice(0, 4) });
      }
      return done(summary);
    });
  }).catch(function (e) {
    summary.ok = false;
    summary.failed.push({ stage: 'exception', error: str(e && e.message).slice(0, 100) });
    audit('SUB_AUTO_SPLIT_ERR', '自动拆壳异常 ' + sub.title + '：' + str(e && e.message).slice(0, 100), { id: sub.id });
    return done(summary);
  });
}

/* 三方对账人工告警合并缓冲：同轮多部合并一条推送（24h 冷却防刷 Server酱额度） */
var RECONCILE_ALERTS = [];
function queueReconcileAlert(sub, verdict) {
  RECONCILE_ALERTS.push({ id: sub.id, title: sub.title, reasons: verdict.reasons || [],
    status: verdict.status, gaps: (verdict.gaps || []).slice(0, 8) });
}
function flushReconcileAlerts() {
  if (!RECONCILE_ALERTS.length) return;
  var alerts = RECONCILE_ALERTS.slice();
  RECONCILE_ALERTS = [];
  var key = alerts.map(function (a) { return a.id + ':' + a.reasons.join(','); }).sort().join('|');
  var body = alerts.map(function (a) {
    return '- ' + a.title + '：' + a.reasons.join('、')
      + (a.gaps.length ? '（缺 ' + a.gaps.join(',') + '）' : '');
  }).join('\n') + '\n影契已自动尝试拆壳/去重/补搜/回填，仍未解决才推这条。';
  notifyHumanNeeded('reconcile|' + key.slice(0, 120), '对账需人工 · ' + alerts.length + ' 部', body);
}

function ensureWantedSubscription(w) {
  if (!w.identity || w.identity.mediaType !== 'series') throw wantedHttpError('缺少剧集稳定身份', 400);
  var ident = w.identity;
  /* Muse 2026-12-25 auto: 与普通订阅共用规范化/幂等合并。
   * 命中已有普通订阅时不打 wantedId/allowCrossDrive=false，不污染普通订阅；
   * 只有 wanted 自己新建的订阅才带 wanted 标记与跨盘限制。 */
  return createOrMergeSubscription({
    title: ident.title, year: ident.year, tmdbId: ident.tmdbId, doubanId: ident.doubanId,
    season: ident.season, kind: 'series', principalSink: '115',
    principalDir: w.targetDir, startEpisode: w.fromEpisode, fallback: 'chain',
    allowNon4k: w.allowNon4k === true, aliases: ident.aliases || [],
    note: 'Wanted 长期任务 ' + w.id
  }).then(function (r) {
    var sub = r.sub;
    if (r.created) {
      return mutateState(function (st) {
        var cur = (st.subscriptions || []).filter(function (x) { return x.id === sub.id; })[0];
        if (cur) {
          cur.wantedId = w.id;
          cur.wantedIdentity = JSON.parse(JSON.stringify(ident));
          cur.allowCrossDrive = false;
          sub = JSON.parse(JSON.stringify(cur));
        }
        return sub;
      });
    }
    audit('WANTED_SUB_MERGED', 'Wanted 命中已有普通订阅，幂等合并且不打 wanted 标记：' + sub.title,
      { id: sub.id, wantedId: w.id });
    return sub;
  }).then(function (sub) {
    setImmediate(function () {
      runSubscriptionSweep({ trigger: 'manual-check', onlyIds: [sub.id] }).catch(function (e) {
        audit('WANTED_SUB_ERR', '长期任务订阅巡检异常', { id: w.id, error: str(e && e.message).slice(0, 150) });
      });
    });
    return sub;
  });
}
function wantedTarget(w, st) {
  var sub = (st.subscriptions || []).filter(function (s) { return s.id === w.linkedSubscriptionId; })[0];
  return Subs.renderTarget(sub || { principalDir: Subs.cleanDirInput(w.targetDir),
    title: w.identity.title, year: w.identity.year, season: w.identity.season }, w.fromEpisode || 1);
}
function wantedFileIdentity(w, relative) {
  var id = w.identity, normalized = wantedNorm(path.basename(relative));
  var titleMatch = [id.title].concat(id.aliases || []).some(function (title) {
    var n = wantedNorm(title); return n.length >= 2 && normalized.indexOf(n) >= 0;
  });
  if (!titleMatch || /预告|花絮|特辑|片花|先导|彩蛋|trailer|sample/i.test(relative)) return false;
  var fileYears = path.basename(relative).match(/(?:19|20)\d{2}/g) || [];
  if (id.year && fileYears.length && fileYears.indexOf(str(id.year)) < 0) return false;
  var years = relative.match(/(?:19|20)\d{2}/g) || [];
  if (id.year && years.length && years.indexOf(str(id.year)) < 0) return false;
  if (id.mediaType === 'movie') {
    if (id.year && years.indexOf(str(id.year)) < 0) return false;
    if (/[Ss]\d{1,2}[Ee]\d|第\s*\d+\s*[集话]/.test(relative)) return false;
  } else {
    var sm = /(?:^|[^\p{L}\p{N}])S(\d{1,2})(?:E|\b)/iu.exec(relative);
    if (sm && Number(id.season) > 0 && Number(sm[1]) !== Number(id.season)) return false;
    if (!epOf(path.basename(relative))) return false;
  }
  return true;
}
/* Raw response validation is required: the legacy adapter discards pagination
 * and can turn a failed response into an empty array. Neither proves absence. */

async function wantedOfflineSnapshot(w, job) {
  var cred = credentialsMap()['115'], raw = null, requestUrl = '', requestOptions = null;
  var deadline = Date.now() + 30000;
  if (!cred) return { known: false, reason: '115 凭据未就绪' };
  async function readPage(url, options) {
    if (Date.now() >= deadline) throw new Error('115 离线分页核验超时');
    var ctrl = new AbortController(), timer = setTimeout(function () { ctrl.abort(); }, Math.min(15000, deadline - Date.now()));
    try {
      var response = await fetch(url, Object.assign({}, options, { signal: ctrl.signal }));
      if (!response.ok) throw new Error('115 离线查询 HTTP ' + response.status);
      return await response.json();
    } finally { clearTimeout(timer); }
  }
  function pageView(page) {
    if (!page || typeof page !== 'object') return null;
    var data = page.data && typeof page.data === 'object' ? page.data : page;
    var tasks = Array.isArray(data.tasks) ? data.tasks : (Array.isArray(page.tasks) ? page.tasks : null);
    var state = data.state != null ? data.state : page.state;
    if (state !== true && state !== 1 && state !== '1') return null;
    if (!Array.isArray(tasks)) return null;
    return Object.assign({}, page, data, { state: state, tasks: tasks });
  }
  function validPage(page) { return !!pageView(page); }
  var client = Pan115.createClient(cred, { fetchJson: async function (url, options) {
    var data = await readPage(url, options);
    if (url.indexOf('task_lists') >= 0) { raw = data; requestUrl = url; requestOptions = options; }
    return data;
  } });
  await client.listOfflineTasks();
  if (!validPage(raw)) return { known: false, reason: '115 离线列表未返回可核验证据' };
  raw = pageView(raw);
  var firstPage = pageView(raw);
  if (!firstPage) return { known: false, reason: '115 离线列表未返回可核验证据' };
  var pageCount = Number(firstPage.page_count || firstPage.pageCount), countValue = firstPage.task_count != null ? firstPage.task_count : firstPage.count;
  var total = countValue == null ? NaN : Number(countValue), tasks = firstPage.tasks.slice(), pages = 1;
  var complete = (pageCount === 1) || (isFinite(total) && total >= 0 && tasks.length >= total)
    || (!tasks.length && (!isFinite(pageCount) || pageCount <= 1) && (!isFinite(total) || total === 0));
  if (pageCount > 1) complete = false;
  if (pageCount > 1 && pageCount <= 10) {
    for (var page = 2; page <= pageCount; page++) {
      var pageUrl = new URL(requestUrl); pageUrl.searchParams.set('page', String(page));
      var next = await readPage(pageUrl.toString(), requestOptions);
      var nextPage = pageView(next);
      if (!nextPage) return { known: false, reason: '115 离线分页核验失败' };
      tasks = tasks.concat(nextPage.tasks); pages++;
      if (tasks.length > 2000) return { known: false, reason: '115 离线任务超过本轮核验上限' };
    }
    complete = pages === pageCount && (!isFinite(total) || tasks.length >= total);
  }
  var submissions = (job && job.req && job.req.wantedCandidates) || [];
  if (!submissions.length && job && job.req && job.req.wantedCandidate) submissions = [job.req.wantedCandidate];
  var hashes = submissions.filter(function (c) { return /^(magnet|ed2k)$/.test(str(c.drive)); })
    .map(function (c) { return str(c.infoHash).toLowerCase(); }).filter(Boolean);
  var names = [w.identity.title].concat(w.identity.aliases || []).map(wantedNorm).filter(Boolean);
  var submittedOffline = submissions.some(function (c) { return c && /^(magnet|ed2k)$/.test(str(c.drive)); });
  var active = false, completed = false, completedFresh = false, ownUndatedCompletion = false, matched = 0;
  var nowOffline = Date.now(), readbackMs = 5 * 60000;
  function offlineTime(value) {
    if (value == null || value === '') return 0;
    var number = Number(value);
    if (isFinite(number) && number > 0) return number < 1e12 ? number * 1000 : number;
    return Date.parse(value) || 0;
  }
  tasks.forEach(function (t) {
    var hash = str(t.info_hash || t.infoHash || t.hash).toLowerCase(), title = wantedNorm(t.name);
    var ownHash = !!hash && hashes.indexOf(hash) >= 0;
    var sameTitle = names.some(function (n) { return title.indexOf(n) >= 0; });
    var unresolved = !title && (!hash || !hashes.length);
    var ownTask = ownHash || (!hashes.length && submittedOffline && sameTitle);
    var statusText = str(t.status_text || t.statusText || t.message), percent = Number(t.percentDone != null ? t.percentDone : t.percent);
    var terminalComplete = percent >= 100 || Number(t.status) === 2 || /已完成|下载完成|下载成功|completed|finished|^done$/i.test(statusText);
    var failed = Number(t.status) < 0 || /失败|错误|取消|failed|error|cancel/i.test(statusText);
    if (!ownTask && !sameTitle && !unresolved) return;
    /* 哈希区分本次任务，但另一条同作品在途下载也必须防重。旧的已完成同名任务不冒充本次完成。 */
    if (!terminalComplete && !failed) { matched++; active = true; return; }
    if (hashes.length && hash && !ownHash) return;
    matched++;
    if (terminalComplete) {
      completed = true;
      var completedAt = offlineTime(t.finish_time || t.finished_at || t.complete_time || t.completed_at);
      var submittedAt = ownTask && job && job.req && job.req.wantedSubmissionStarted
        ? offlineTime(job.createdAt || w.lastAttemptAt) : 0;
      if (!completedAt && submittedAt) ownUndatedCompletion = true;
      if ((completedAt && nowOffline >= completedAt && nowOffline - completedAt < readbackMs)
          || (submittedAt && nowOffline >= submittedAt && nowOffline - submittedAt < readbackMs)) completedFresh = true;
    }
  });
  /* 本次任务耗时可能超过 5 分钟，不能把下发时间当成完成时间。
   * 115 没给完成时间时，首次看见本次任务完成后持久化一个回读窗口；重启不重置。 */
  if (complete && ownUndatedCompletion && w.id && job && job.id) {
    var windowKey = str(job.id) + ':' + str(job.req.attemptId || '');
    var observed = await mutateState(function (latest) {
      var current = (latest.wanted || []).filter(function (one) { return one && one.id === w.id; })[0];
      if (!current) return null;
      var previous = current.offlineReadback;
      if (!previous || previous.key !== windowKey) current.offlineReadback = { key: windowKey, firstCompletedAt: new Date(nowOffline).toISOString() };
      return current.offlineReadback;
    });
    var observedAt = offlineTime(observed && observed.firstCompletedAt);
    if (!observedAt || (nowOffline >= observedAt && nowOffline - observedAt < readbackMs)) completedFresh = true;
  }
  return { known: !!complete, activeTransfer: active, completedTransfer: completed, readbackPending: completedFresh, matched: matched,
    reason: active ? '115 同作品离线任务仍在途'
      : (completedFresh ? '115 本轮离线任务已完成，最多等待 5 分钟回读 CD2'
        : (completed ? '115 历史离线任务已结束，CD2 未发现达标文件，继续寻找合格资源'
        : (complete ? '已核验完整 115 离线列表，无仍在途的同作品任务' : '115 离线分页不完整，未证明可安全重试'))) };
}
async function verifyWanted(w) {
  var st = loadState(), root = str((st.config || {}).CINE_CD2_115_PATH || process.env.CINE_CD2_115_PATH || '/115cd2');
  var evidence = { verified: false, sink: '115', safeToRetry: false, files: [] };
  if (!w.identity || !root) return Object.assign(evidence, { reason: '作品身份或 CD2 挂载未就绪' });
  /* 外文文件名必须由同一稳定作品 ID 的元数据补别名，不能仅凭所在文件夹认领。 */
  if (w.mediaType === 'movie' && w.identity.tmdbId && typeof Tmdb.detail === 'function') {
    try {
      var optsWanted = typeof wantedMetaTmdbOpts === 'function' ? wantedMetaTmdbOpts() : {};
      var metaWanted = await Tmdb.detail('movie', w.identity.tmdbId, Object.assign({}, optsWanted, { lang: 'en-US' }));
      if (metaWanted && metaWanted.ok === true && str(metaWanted.tmdbId) === str(w.identity.tmdbId)
          && (!w.identity.year || str(metaWanted.year) === str(w.identity.year))) {
        w = Object.assign({}, w, { identity: Object.assign({}, w.identity, {
          aliases: (w.identity.aliases || []).concat([metaWanted.title, metaWanted.originalTitle]).filter(Boolean)
        }) });
      }
    } catch (eAlias) { /* 元数据不可用时继续使用已确认的片名，仍须逐文件核验。 */ }
  }
  var rootReal, dir, relative = wantedTarget(w, st), names, absent = false, scanRoots = [], libraryUnavailable = false;
  try {
    rootReal = fs.realpathSync(root);
    fs.readdirSync(rootReal);
    dir = path.resolve(rootReal, str(relative).replace(/^[/\\]+/, ''));
    if (dir === rootReal || dir.indexOf(rootReal + path.sep) !== 0) throw new Error('目标目录越出 115 挂载');
    try { names = fs.readdirSync(dir); }
    catch (e) { if (e.code !== 'ENOENT') throw e; absent = true; names = []; }
    if (!absent && fs.realpathSync(dir).indexOf(rootReal + path.sep) !== 0) throw new Error('目标链接越出 115 挂载');
    scanRoots.push({ dir: dir, names: names });
    /* 电影 Wanted 先按获取目标回读；若目标目录尚无该片，再查 115 的现有电影库。
     * 这让已有影片可被真实探测认领，避免拿 1080p 历史离线任务代替 CD2 文件证据。 */
    if (w.mediaType === 'movie') {
      var movieRoot = path.resolve(rootReal, 'MOVIE');
      if (movieRoot !== dir && movieRoot.indexOf(rootReal + path.sep) === 0) {
        try {
          var movieStat = fs.lstatSync(movieRoot), movieReal = fs.realpathSync(movieRoot);
          if (!movieStat.isSymbolicLink() && movieStat.isDirectory()
              && movieReal.indexOf(rootReal + path.sep) === 0) {
            var terms = [w.identity.title].concat(w.identity.aliases || []).map(wantedNorm).filter(function (x) { return x.length >= 2; });
            var movieNames = fs.readdirSync(movieRoot).filter(function (name) {
              var normalized = wantedNorm(name);
              return terms.some(function (term) { return normalized.indexOf(term) >= 0; });
            });
            if (movieNames.length) scanRoots.push({ dir: movieRoot, names: movieNames, library: true });
          }
        } catch (eMovie) { if (eMovie.code !== 'ENOENT') libraryUnavailable = true; }
      }
    }
  } catch (e) { return Object.assign(evidence, { reason: 'CD2 115 目标不可回读：' + str(e && e.message).slice(0, 180) }); }
  var files = [], unknown = libraryUnavailable, scanned = 0, fileCandidates = [];
  var qualityCache = WANTED_QUALITY_CACHE, maxFreshProbes = 4, freshProbes = 0;
  function walk(current, entries, depth, library) {
    if (entries.length > 1000 || scanned + entries.length > 1500) { unknown = true; return; }
    entries.forEach(function (name) {
      scanned++;
      var full = path.join(current, name);
      try {
        var lst = fs.lstatSync(full);
        if (lst.isSymbolicLink()) { unknown = true; return; }
        var stat = fs.statSync(full);
        if (stat.isDirectory()) {
          if (depth < 2) walk(full, fs.readdirSync(full), depth + 1, library); else unknown = true;
          return;
        }
        if (!stat.isFile() || !/\.(mkv|mp4|m4v|mov|webm|ts|m2ts|avi)$/i.test(name)) return;
        var rel = path.relative(rootReal, full).split(path.sep).join('/');
        if (!wantedFileIdentity(w, rel)) { if (!library) unknown = true; return; }
        fileCandidates.push({ full: full, name: name, rel: rel });
      } catch (e) { unknown = true; }
    });
  }
  scanRoots.forEach(function (scanRoot) { if (scanRoot.names.length) walk(scanRoot.dir, scanRoot.names, 0, scanRoot.library); });
  fileCandidates = fileCandidates.slice(0, 1500);
  var cursorKey = path.resolve(dir), cursor = WANTED_PROBE_CURSOR[cursorKey] || 0;
  if (fileCandidates.length) cursor = cursor % fileCandidates.length;
  fileCandidates = fileCandidates.slice(cursor).concat(fileCandidates.slice(0, cursor));
  var probeChain = Promise.resolve();
  fileCandidates.forEach(function (candidate) {
    probeChain = probeChain.then(function () {
      var stat;
      try {
        var lst = fs.lstatSync(candidate.full);
        if (lst.isSymbolicLink()) { unknown = true; return; }
        stat = fs.statSync(candidate.full);
        if (!stat.isFile() || stat.size <= 0) { unknown = true; return; }
      } catch (e) { unknown = true; return; }
      var cacheKey = candidate.full + '|' + Number(stat.size) + '|' + Number(stat.mtimeMs || stat.mtime.getTime());
      var hit = qualityCache[cacheKey], measured;
      if (hit && Date.now() - hit.at < 2 * 60 * 60 * 1000) measured = hit.value;
      else {
        if (freshProbes >= maxFreshProbes) { unknown = true; return; }
        freshProbes++;
        WANTED_PROBE_CURSOR[cursorKey] = (cursor + freshProbes) % Math.max(1, fileCandidates.length);
        measured = Quality.probeLocal(candidate.full);
        if (measured && measured.ok === true) qualityCache[cacheKey] = { at: Date.now(), value: measured };
        /* Bound memory and evict expired/old entries. */
        if (Object.keys(qualityCache).length > 2000) {
          var cacheKeys = Object.keys(qualityCache);
          cacheKeys.forEach(function (k) { if (Date.now() - qualityCache[k].at > 2 * 60 * 60 * 1000) delete qualityCache[k]; });
          cacheKeys = Object.keys(qualityCache);
          while (cacheKeys.length > 1600) delete qualityCache[cacheKeys.shift()];
        }
      }
      if (!measured || measured.ok !== true) { unknown = true; return; }
      if (w.quality === '4k' && measured.is4K !== true) return;
      files.push({ name: candidate.name, path: path.relative(rootReal, candidate.full).split(path.sep).join('/'),
        sizeBytes: Number(stat.size), width: measured.width, height: measured.height,
        resolution: measured.resolution, method: str(measured.method || ''), degraded: !!measured.degraded,
        videoCodec: str(measured.videoCodec || ''), videoBitrate: Number(measured.videoBitrate) || 0,
        bitrate: Number(measured.bitrate) || 0, durationSec: Number(measured.durationSec) || 0,
        audio: Array.isArray(measured.audio) ? measured.audio.slice(0, 8) : [],
        is4K: measured.is4K === true, episode: epOf(candidate.name) || 0 });
      return new Promise(function (resolve) { setTimeout(resolve, 0); });
    });
  });
  return probeChain.then(async function () {
  if (files.length) {
    var sub = (st.subscriptions || []).filter(function (s) { return s.id === w.linkedSubscriptionId; })[0] || {};
    var total = Number(sub.authorityTotal || w.totalEpisodes) || 0, have = {};
    files.forEach(function (f) { if (f.episode) have[f.episode] = true; });
    var complete = total > 0;
    for (var ep = Number(w.fromEpisode) || 1; ep <= total; ep++) if (!have[ep]) complete = false;
    return Object.assign(evidence, { verified: true, identityVerified: true,
      qualityVerified: files.every(function (f) { return f.is4K; }), files: files,
      ended: sub.tmdbEnded === true || sub.ended === true || sub.status === 'ended' || /^(Ended|Canceled)$/i.test(str(sub.tmdbStatus)),
      complete: complete });
  }
  if (w.mediaType !== 'movie') return Object.assign(evidence, { reason: 'CD2 尚无身份及画质达标的剧集，沿用订阅追更' });
  var job = findWantedJob({ wantedId: w.id, attemptId: w.attemptId, jobId: w.activeJobId });
  if (job && /^(queued|running)$/i.test(job.status)) {
    return Object.assign(evidence, { activeTransfer: true, reason: '已有获取尝试或远端写入可能在途，继续核验 CD2，不重复下发' });
  }
  if (unknown) return Object.assign(evidence, { reason: 'CD2 目标有未核实文件，暂不重复获取' });
  try {
    var offline = await wantedOfflineSnapshot(w, job);
    var recentShareWrite = !!(job && job.req && job.req.wantedSubmissionStarted
      && ((job.req.wantedCandidates || [job.req.wantedCandidate]).some(function (c) { return c && c.drive === '115'; }))
      && Date.now() - (Date.parse(job.updatedAt || job.createdAt) || Date.now()) < 5 * 60000);
    if (recentShareWrite && !offline.activeTransfer) {
      return Object.assign(evidence, { reason: '近期 115 分享转存结果仍待 CD2 缓存窗口核实，5 分钟后继续验证' });
    }
    return Object.assign(evidence, { safeToRetry: offline.known === true && !offline.activeTransfer && !offline.readbackPending,
      activeTransfer: offline.activeTransfer === true, reason: offline.reason });
  } catch (e) { return Object.assign(evidence, { reason: '115 在途任务未核实：' + str(e && e.message).slice(0, 150) }); }
  });
}
var WANTED_SERVICE = null, WANTED_TICK_RUNNING = null;
var WANTED_QUALITY_CACHE = Object.create(null), WANTED_PROBE_CURSOR = Object.create(null);
function wantedService() {
  if (!WANTED_SERVICE) WANTED_SERVICE = Wanted.createService({
    loadState: loadState, mutateState: mutateState, verify: verifyWanted,
    resolve: function (query, w) { return searchMetadata(query, w.typeHint, w.year); },
    ensureSubscription: ensureWantedSubscription, findJob: findWantedJob,
    startAcquire: function (w, markers) {
      return startMetaAcquire(Object.assign({}, w.identity, markers, {
        confirm: true, targetDir: w.targetDir, targetCid: w.targetCid,
        fromEpisode: w.fromEpisode, totalEpisodes: w.totalEpisodes, maxItems: w.maxItems,
        principalSink: '115', allowCrossDrive: false
      }));
    }
  });
  return WANTED_SERVICE;
}
function requestWantedTick(id) {
  if (WANTED_TICK_RUNNING) return WANTED_TICK_RUNNING;
  WANTED_TICK_RUNNING = wantedService().tick({ id: id, limit: id ? 1 : 3 })
    .catch(function (e) { audit('WANTED_TICK_ERR', '长期任务推进异常', { error: str(e && e.message).slice(0, 200) }); })
    .then(function (r) { WANTED_TICK_RUNNING = null; return r; });
  return WANTED_TICK_RUNNING;
}
function queueWantedTick(id) { setImmediate(function () { requestWantedTick(id); }); }
/* 后台任务需要在退避时间到期后继续回读验收，并及时同步已完结订阅。
 * tick 内只处理到期任务，每分钟检查一次不会缩短各任务自己的退避间隔。 */
var WANTED_TICK_TIMER = typeof setInterval === 'function'
  ? setInterval(function () { requestWantedTick(); }, 60 * 1000) : null;
if (WANTED_TICK_TIMER && typeof WANTED_TICK_TIMER.unref === 'function') WANTED_TICK_TIMER.unref();
function wantedCounts() {
  var all = loadState().wanted || [], counts = {};
  all.forEach(function (w) { var key = str(w.status || 'unknown'); counts[key] = (counts[key] || 0) + 1; });
  return { loaded: true, total: all.length, enabled: all.filter(function (w) { return w.enabled !== false; }).length, statuses: counts };
}
/* P0 Wanted integration end */

function wantedMetaTmdbOpts() {
  var stMeta = loadState(), scMeta = stMeta.subscriptionConfig || {};
  return { apiKey: str(scMeta.tmdbKey || (stMeta.config && stMeta.config.CINE_TMDB_KEY) || ''),
    proxy: str(scMeta.tmdbProxy || ''), lang: 'zh-CN' };
}function searchMetadata(qMeta, tMeta, yMeta) {
  qMeta = str(qMeta).trim(); tMeta = metadataMediaType({ mediaType: tMeta });
  if (tMeta === 'unknown') tMeta = 'auto';
  yMeta = str(yMeta).trim();
    var oMeta = wantedMetaTmdbOpts();
    return Promise.all([
      Tmdb.searchTitle(qMeta, Object.assign({}, oMeta, { type: tMeta, year: yMeta })).catch(function () { return { ok: false, items: [] }; }),
      Tmdb.doubanSuggest(qMeta, oMeta).catch(function () { return { ok: false, items: [] }; })
    ]).then(function (rs) {
      var tmdb = rs[0] || { ok: false, items: [] };
      var douban = rs[1] || { ok: false, items: [] };
      var tmdbItems = (tmdb.items || []).map(function (it) { return Object.assign({}, it, { mediaType: metadataMediaType(it), aliases: (it.aliases || []).concat(it.originalTitle ? [it.originalTitle] : []) }); });
      /* Muse 2026-12-25 auto: 豆瓣分季条目取满 12 条，abstract 并行拉取 */
      var dbItems = (douban.items || []).slice(0, 12);
      return Promise.all(dbItems.map(function (x) {
        return Tmdb.doubanSubject(x.doubanId, oMeta).catch(function () { return { ok: false }; });
      })).then(function (abs) {
        var fromDouban = dbItems.map(function (x, i) {
          var a = abs[i] || {};
          var title = str(a.title || x.title).replace(/[\u200e\u200f]/g, '').trim();
          var parsed = Subs.parseSeasonTitle(title);
          return {
            tmdbId: '', doubanId: str(x.doubanId || a.doubanId),
            mediaType: metadataMediaType(a, true),
            variety: a.variety === true,
            source: 'douban',
            title: title, originalTitle: str(x.subTitle && x.subTitle !== title ? x.subTitle : ''),
            year: str(a.year || x.year), overview: str(a.shortComment || ''),
            poster: str(a.poster || x.poster), vote: Number(a.rating) || 0,
            genres: (a.subtypes || []).slice(0, 4),
            totalEpisodes: Number(a.episodes) || 0,
            season: parsed.season, baseTitle: parsed.baseCn
          };
        });
        /* 整剧折叠：豆瓣各季挂到 TMDB 整剧 doubanSeasons，不再单独展示；
         * 无 TMDB 时同基础名各季聚合为整剧。保留原字段，只增 season/baseTitle/isWhole/doubanSeasons。 */
        var merged = Subs.foldMetadataItems(tmdbItems, fromDouban);
        var foldedSeasons = merged.reduce(function (n, it) {
          return n + (Array.isArray(it.doubanSeasons) ? it.doubanSeasons.length : 0);
        }, 0);
        var doubanShown = merged.filter(function (it) { return it.source === 'douban'; }).length;
        return {
          ok: true, query: qMeta,
          tmdb: tmdb,
          douban: douban,
          items: merged,
          mixed: {
            tmdb: tmdbItems.length, douban: doubanShown, doubanSeasonsFolded: foldedSeasons,
            note: tmdbItems.length ? (foldedSeasons || doubanShown ? 'TMDB 整剧为主 + 豆瓣分季已折叠' : '仅 TMDB')
              : (doubanShown ? 'TMDB 不可用，已用豆瓣聚合整剧' : '两边都没识别到')
          },
          note: 'TMDB 为主（剧情概述），豆瓣补层（译名/别名/海报/综艺类型）；分季条目已折叠为整剧'
        };
      });
    });
}

/* P0 acquire adapter: legacy endpoint and Wanted share one execution path. */
function startMetaAcquire(b) {
  if (!b || b.confirm !== true) throw wantedHttpError('作品级获取必须显式 confirm:true', 400);
      var titleMeta = str(b && b.title).trim();
      if (!titleMeta) throw wantedHttpError('缺 title（作品名）', 400);
      var isWantedAcquire = !!(b.wantedId && b.attemptId);
      if (b.wantedId && !b.attemptId) throw wantedHttpError('缺 attemptId', 400);
      if (isWantedAcquire) {
        if (metadataMediaType(b) !== 'movie') throw wantedHttpError('剧集必须由订阅巡检获取', 400);
        var claimAcq = (loadState().wanted || []).filter(function (w) { return w.id === b.wantedId && w.attemptId === b.attemptId && w.enabled !== false; })[0];
        if (!claimAcq || !Wanted.sameIdentity(claimAcq.identity, Wanted.identityOf(b))) throw wantedHttpError('长期任务执行声明不匹配', 409);
        var priorAcq = findWantedJob({ wantedId: b.wantedId, attemptId: b.attemptId });
        if (priorAcq) return { ok: true, async: true, id: priorAcq.id, jobId: priorAcq.id, status: priorAcq.status, reused: true };
        b = Object.assign({}, b, { principalSink: '115', allowCrossDrive: false });
      }
      var stMeta1 = loadState();
      var capMeta = (stMeta1.subscriptionConfig && stMeta1.subscriptionConfig.capacity)
        || (stMeta1.config && stMeta1.config.CINE_CAPACITY) || null;
      /* v0.27.49：前端传的 targetDir 只当「父目录」，片名层由唯一出口 renderTarget 补。
       * 旧版原样拿去落盘 → 首次平铺在父目录，下一轮巡检才建片名文件夹，同一部剧分两处。 */
      var parentMetaDir = Subs.cleanDirInput(b.targetDir);
      var finalMetaDir = Subs.renderTarget({
        principalDir: parentMetaDir,
        title: titleMeta,
        year: str(b.year),
        season: num(b.season)
      }, num(b.fromEpisode) || 1);
      var reqMeta = {
        title: titleMeta,
        type: metadataMediaType(b) === 'unknown' ? 'series' : metadataMediaType(b),
        year: str(b.year), tmdbId: str(b.tmdbId), doubanId: str(b.doubanId),
        wantedId: str(b.wantedId), attemptId: str(b.attemptId),
        season: num(b.season),
        totalEpisodes: num(b.totalEpisodes),
        targetDir: finalMetaDir,
        principalSink: str(b.principalSink),
        maxItems: num(b.maxItems),
        fromEpisode: num(b.fromEpisode),
        allowCrossDrive: b.allowCrossDrive !== false
      };
      audit('META_ACQUIRE', '作品级获取：' + titleMeta,
        { tmdbId: str(b.tmdbId), type: reqMeta.type, season: reqMeta.season,
          targetDir: parentMetaDir, finalTarget: finalMetaDir });
      /* 异步任务：提交即返回 jobId，后台执行召回→选源→落盘，用户可退出不管 */
      /* v0.28.5（第 5 批 5C）：把提交参数随任务一起落盘 —— 失败/中断/疑似卡死后可一键重提，
       * 不用让用户重新搜一遍。targetDir 存的是「父目录」，片名层仍由 renderTarget 统一补。 */
      var jobAcq = Jobs.create({
        type: 'acquire', title: titleMeta,
        req: {
          title: titleMeta, mediaType: str(b.mediaType), year: str(b.year),
          tmdbId: str(b.tmdbId), doubanId: str(b.doubanId),
          season: num(b.season), totalEpisodes: num(b.totalEpisodes),
          targetDir: parentMetaDir, targetCid: str(b.targetCid),
          fromEpisode: num(b.fromEpisode), principalSink: str(b.principalSink),
          maxItems: num(b.maxItems), allowCrossDrive: b.allowCrossDrive !== false,
          wantedId: str(b.wantedId), attemptId: str(b.attemptId), finalTargetDir: finalMetaDir
        }
      });
      if (isWantedAcquire) assertWantedJobDurable(jobAcq);
      Jobs.update(jobAcq.id, { status: 'running', detail: '开始召回与选源' });
      var fullRecall = [];   /* 召回全量候选，供落盘失败时自动降级取源 */
      /* v0.28.6：Auto.run 里任何同步抛错（参数不合法、依赖未就绪）过去都绕过了下面的 .catch，
       * 任务会永久挂在 running。包一层 Promise 把它变成 rejected，保证一定有终态。 */
      Promise.resolve().then(function () { return Auto.run(reqMeta, {
        /* v0.28.5（第 5 批 5A）：步骤级心跳。每推进一步就刷新任务 updatedAt，
         * 让看门狗能区分「跑得慢」和「真卡死」，不误判长任务。 */
        onStep: function (name, ok, detail) {
          touchJob(jobAcq.id, (ok ? '' : '✗ ') + name + '：' + detail);
        },
        recall: function (q) {
          var fromEpMeta = num(b.fromEpisode);
          var haisouKey = str(loadState().config.CINE_HAISOU_KEY || '').trim();
          /* 已有前面的集：跳过「只覆盖到 fromEpisode 之前」的源，别白转一趟。
           * 115 已支持 file_id 精确转存（见 save/pan115），不再是只能整包。
           * 同时过滤坏源黑名单里的链接。 */
          function filterByStart(rIn) {
            if (!rIn || !Array.isArray(rIn.candidates)) return rIn;
            var src = rIn.candidates;
            var keepMeta = !fromEpMeta ? src : src.filter(function (cMeta) {
              var epMeta = cMeta && cMeta.episode;
              if (!epMeta) return true;
              var toMeta = Number(epMeta.to || epMeta.from || 0);
              return !toMeta || toMeta >= fromEpMeta;
            });
            var afterRj = filterRejected(keepMeta).filter(function (c) { return metaCandidateAllowed(c, isWantedAcquire); });
            fullRecall = afterRj.slice();
            return Object.assign({}, rIn, {
              candidates: afterRj,
              earlySkipped: src.length - keepMeta.length,
              rejectedSkipped: keepMeta.length - afterRj.length,
              fromEpisode: fromEpMeta
            });
          }
          /* v0.23：作品级落盘改用统一召回 recallAll——站点（第一搜索对象）+ 盘搜并行，
             站点候选经 searchAllSites 已补 password 字段，落盘 parseLink 可直接识别。
             v0.27.44：同样带上 QQ 群已入库资源，避免「作品级这条路看不到群里的链接」。 */
          return recallAll({ kw: q.kw, type: reqMeta.type, year: reqMeta.year, season: reqMeta.season,
            brands: isWantedAcquire ? '115,ed2k,magnet' : undefined, ui: 'smart', waitSites: true, withQQ: true }).then(function (rMeta) {
            var base = rMeta || { ok: false, candidates: [] };
            var cands = Array.isArray(base.candidates) ? base.candidates : [];
            /* 盘搜失败或结果稀薄（<8 条）才开海搜补漏：省配额（每天前 100 次免费） */
            if (!haisouKey || (base.ok && cands.length >= 8)) return filterByStart(base);
            return Haisou.search(haisouKey, q.kw, { pageSize: 20 }).then(function (hRes) {
              var seen = {};
              cands.forEach(function (c) { if (c && c.url) seen[c.url] = 1; });
              var add = ((hRes && hRes.candidates) || []).filter(function (c) {
                return c && c.url && !seen[c.url];
              });
              if (add.length) {
                try { audit('META_HAISOU', '海搜补漏 ' + q.kw + '：+' + add.length + ' 条', {}); } catch (e) {}
              }
              return filterByStart(Object.assign({}, base, {
                ok: base.ok || add.length > 0,
                candidates: cands.concat(add),
                haisou: { ok: !!(hRes && hRes.ok), added: add.length, error: (hRes && hRes.error) || '' }
              }));
            }).catch(function () { return filterByStart(base); });
          });
        },
        orchestrate: function (cands, o) { return Orchestrate.plan(cands, o); },
        /* A 方案：选源后落盘前真实清单核验（不转存），用真实集号覆盖标题声称并补集 */
        verifyManifest: function (c) { return probeManifest(c); },
        precheck: function (list) {
          return LinkCheck.checkMany(list.map(function (c) {
            return { url: c && c.url || '', passcode: c && (c.passcode || c.password) || '' };
          }), { limit: list.length, concurrency: 4 }).then(function (checks) {
            /* 判死的链接写入持久黑名单，下次召回直接跳过 */
            if (checks) list.forEach(function (c, i) {
              var ck = checks[i];
              if (c && ck && ck.valid === false) markRejected(c.url, ck.reason);
            });
            return checks;
          }).catch(function () { return null; });
        },
        capacity: function (sink, gb) {
          return Capacity.checkBeforeSave(sink, gb, {
            getConfig: function () { return capMeta; },
            getSaves: function () { return (loadState().saves || []); }
          });
        },
        renderTarget: Subs.renderTarget,
        save: function (list, target) {
          var tried = {};
          var allResults = [];
          function linkUrl(brand, shareId) {
            if (brand === '115') return 'https://115cdn.com/s/' + shareId;
            if (brand === 'magnet') return 'magnet:?xt=urn:btih:' + shareId;
            if (brand === 'quark') return 'https://pan.quark.cn/s/' + shareId;
          
            return '';
          }
          function commonOpts() {
            /* v0.30.1：115 离线回读窗口从 6×5s=30s 放宽到 18×10s=180s。
             * 旧窗口对「秒存要几十秒才建目录」的种子必然读空，于是任务被当成 pending，
             * 上层又把 pending 当成功 → «显示成功、盘里没文件»。 */
            return { targetDir: target, maxTaskGB: quarkTaskMaxGB(),
              fromEpisode: num(b.fromEpisode), targetCid: str(b.targetCid),
              offlinePollTimes: 18, offlinePollGapMs: 10000, qualityGuard: runQualityGuard };
          }
          function handle(saved) {
            persistSaves(saved || []);
            notifyTaskCut(saved || []);
            (saved || []).forEach(function (r) {
              audit('SAVE', '作品级落盘 ' + (r.ok ? '成功' : '失败')
                + '：' + ((r.link && r.link.brand) || '?'), { sink: r.sink, code: r.code || '' });
              if (!r.ok) {
                /* 写失败的源自动拉黑（下次召回跳过），并识别空间不足 */
                if (r.link && r.link.brand && r.link.shareId) {
                  var uRj = linkUrl(r.link.brand, r.link.shareId);
                  if (uRj) markRejected(uRj, r.message || r.error || '落盘失败');
                }
                if (Capacity.isSpaceError(r)) {
                  var sxMeta = loadState();
                  if (!sxMeta.capacityBanned) sxMeta.capacityBanned = {};
                  sxMeta.capacityBanned[r.sink] = Date.now();
                  saveState(sxMeta);
                }
              }
            });
            allResults = allResults.concat(saved || []);
          }
          /* v0.31.0（Libin 口径）：
           *   电影 = 保优去重 —— 候选按 rank 排好，第一条「真落地」就收工，绝不存三份副本；
           *   剧集 = 按集补缺 —— 某源落地后只覆盖它声称的那几集，缺口继续吃下一条候选（多源互补），
           *          不是「第一条落地就整轮结束」（v0.30.1 的毛病，导致云初令只更新到 E07）。 */
          var isMovieMeta = (reqMeta.type === 'movie');
          var triedN = 0, covered = {}, gaveUp = [];
          function epRangeOf(c) {
            var e = c && c.episode;
            if (!e) return null;
            var f = Number(e.from || e.to || 0), t = Number(e.to || e.from || 0);
            if (!f && !t) return null;
            return { from: f || t, to: t || f };
          }
          function attempt(cands) {
            /* v0.28.5（第 5 批 5A）：落盘阶段是单步长任务，每轮 attempt 前补一次心跳 */
            touchJob(jobAcq.id, '落盘：本轮 ' + ((cands || []).length) + ' 条候选');
            (cands || []).forEach(function (c) { if (c && c.url) tried[c.url] = 1; });
            /* v0.30.1（落盘真判据）：只有「回读到真实文件」才算成功。
             * 旧代码把 anyOk（含 pending = 已提交离线任务、目录里还读不到文件）当成成功，
             * 于是直接中断换源并把任务标成 succeeded「落盘完成」——盘里却什么都没有。
             * 现在：逐条串行试，pending 记录下来继续换源，直到某条真落地或候选耗尽。 */
            var one = (cands || []).filter(function (c) { return metaCandidateAllowed(c, isWantedAcquire); })[0];
            if (!one) return Promise.resolve({ results: allResults });
            if (isWantedAcquire) {
              var nextReq = Object.assign({}, jobAcq.req, { wantedSubmissionStarted: true,
                wantedCandidate: { title: str(one.title), drive: str(one.drive || one.brand), infoHash: str(one.infoHash || one.shareId) },
                wantedCandidates: (jobAcq.req.wantedCandidates || []).concat([{ title: str(one.title), drive: str(one.drive || one.brand), infoHash: str(one.infoHash || one.shareId) }]).slice(-12) });
              Jobs.update(jobAcq.id, { req: nextReq }); jobAcq.req = nextReq;
              assertWantedJobDurable(jobAcq);
              one = Object.assign({}, one, { allowNon4K: false, _forceSink: '115' });
            }
            return Save.saveBatch([one], credentialsMap(), commonOpts()).then(function (saved) {
              handle(saved);
              triedN++;
              var landed = (saved || []).some(function (r) { return r.ok && !r.pending; });
              if (landed) {
                var rg = epRangeOf(one);
                if (rg) for (var e = rg.from; e <= rg.to; e++) covered[e] = 1;
              } else {
                gaveUp.push(str(one.title || '').slice(0, 30));
              }
              var rest = (cands || []).slice(1);
              if (!rest.length) {
                rest = fullRecall.filter(function (c) {
                  return c && c.url && !tried[c.url] && metaCandidateAllowed(c, isWantedAcquire);
                }).slice(0, 2);
              }
              if (isWantedAcquire) {
                touchJob(jobAcq.id, '本轮已尝试 115，先核验远端与 CD2，停止继续下发');
                return { results: allResults };
              }
              /* 电影：保优去重（第一条真落地就停，不留副本） */
              if (isMovieMeta && landed) {
                touchJob(jobAcq.id, '电影保优去重：已落地「' + str(one.title || '').slice(0, 26) + '」，不存副本');
                audit('SAVE_BEST_ONE', '电影保优去重：' + str(reqMeta.title) + ' 落地 1 份，其余候选不落盘', {
                  landedTitle: str(one.title || '').slice(0, 80), triedAttempts: triedN
                });
                return { results: allResults };
              }
              /* 剧集：按集补缺（只吃还缺的集，别重复转存） */
              var needTot = Number(reqMeta.totalEpisodes) || 0;
              var fromEp0 = Number(reqMeta.fromEpisode) || 1;
              if (!isMovieMeta && landed && rest.length) {
                if (needTot) {
                  var miss = [];
                  for (var k = fromEp0; k <= needTot; k++) if (!covered[k]) miss.push(k);
                  if (!miss.length) {
                    touchJob(jobAcq.id, '剧集已补满第' + fromEp0 + '–' + needTot + '集，收工');
                    return { results: allResults };
                  }
                  var beforeN = rest.length;
                  rest = rest.filter(function (c) {
                    var rg2 = epRangeOf(c);
                    if (!rg2) return true;
                    for (var q = rg2.from; q <= rg2.to; q++) if (!covered[q]) return true;
                    return false;
                  });
                  if (!rest.length) {
                    touchJob(jobAcq.id, '其余 ' + beforeN + ' 条候选覆盖的集都已在盘上，跳过');
                    return { results: allResults };
                  }
                }
              }
              if (!rest.length) return { results: allResults };
              if (triedN >= 12) {
                touchJob(jobAcq.id, '已试 12 条仍未补齐，停止换源（缺口留给下一轮）');
                return { results: allResults };
              }
              touchJob(jobAcq.id, '本轮未落地/未补齐，自动换源重试：' + ((rest[0] && rest[0].title) || '').slice(0, 30));
              return attempt(rest);
            });
          }
          return attempt(list);
        },
        notify: sendNotify,
        audit: audit
      }); }).then(function (rM) {
        var stJob = (rM && rM.ok && ((rM.saved || 0) > 0)) ? 'succeeded'
          : ((rM && ((rM.saved || 0) > 0 || (rM.pending || 0) > 0)) ? 'partial' : 'failed');
        var detJob = (stJob === 'succeeded')
          ? ('落盘完成：已确认 ' + ((rM && rM.filesConfirmed) || (rM && rM.saved) || 0) + ' 个文件')
          : ((rM && (rM.pending || 0) > 0)
            ? ('已提交 ' + rM.pending + ' 条，待回读确认（目录里还读不到文件，不算完成）')
            : ((rM && rM.error) || '未成功落盘'));
        Jobs.update(jobAcq.id, {
          status: stJob,
          result: rM || null,
          steps: (rM && rM.steps) || [],
          detail: detJob
        });
      }).catch(function (e) {
        Jobs.update(jobAcq.id, { status: 'failed', error: str(e && e.message || e), detail: '执行异常' });
      });
  return { ok: true, async: true, id: jobAcq.id, jobId: jobAcq.id, status: 'running', title: titleMeta };
}
/* P0 acquire adapter end */

var server = http.createServer(function (req, res) {
  var u = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  var p = u.pathname;

  applyCors(req, res);
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS'
      && authMode() !== 'open' && isCrossSite(req)) {
    return json(res, 403, { error: 'Cross-site request blocked' });
  }
  if (req.method === 'OPTIONS') return json(res, 204, {});
  if (!authorized(req, u, p)) return json(res, 401, {
    error: 'Unauthorized',
    needAuth: true,
    mode: authMode(),
    clientIp: clientIp(req),
    hint: '请输入管理口令（设置里的 CINE_ADMIN_TOKEN）；本浏览器记住后不再询问。'
  });

  Promise.resolve().then(function () { return route(req, res, u, p); })
    .catch(function (e) { json(res, 500, { error: String(e && e.message || e) }); });
});

/* ------------------------------------------------- v0.8 L3 真实执行辅助 */
function l3On() { return loadState().config.CINE_L3_ENABLED === '1'; }
function adapterFor(cfg) { return new OpenList.Adapter(openlistConfig(cfg)); }

/* v0.20.2：账本对齐权威——从盘上实际文件回读真实集号。
 * 标题写「全60集」不等于真的有 60 集；TMDB 权威集数是唯一标尺，
 * 收到的不足就继续补。回读失败保留原标题账，绝不因回读问题误回滚。
 */
/* v0.23.3：回读有效集的硬条件（WorkBuddy 审查口径）——必须是真实视频文件且 ≥50MB。
 * 同集多版本只算 1 集（按集号去重）；文件名写着集号但内容是 jpg/nfo 或几 MB 引流文件，一律不算。 */
/* v0.24.3（裁决12 钉死#1）：L2 硬条件搬进 ledger.js，由单测钉住。
 * 本文件只保留一个同名薄壳，避免历史调用点散落。 */
var RECON_MIN_VIDEO_BYTES = Ledger.MIN_VIDEO_BYTES;
function isReconVideo(c) { return Ledger.isReconVideo(c); }
function episodeFromName(name, season, seasonMap) {
  var s = str(name);
  /* v0.28.11：压缩包是整包不是单集（对齐 probe.js v0.24.0）。
   * 两处实现曾不一致：probe 已拦 zip/rar/7z，server 没拦 → 整包「001-007.zip」在 server 侧被记成第 1 集。 */
  if (/\.(zip|rar|7z|tar|gz)$/i.test(s)) return 0;
  var m = /^(\d{1,2})[-_](\d{1,3})(?:\([^)]*\)|\.[^.]+)?\.(?:mkv|mp4|avi|mov|ts|m2ts|webm|flv|wmv|rmvb|m4v)$/i.exec(s.trim());
  if (m) {
    var sN0 = Number(m[1]), eN0 = Number(m[2]);
    if (season && sN0 !== Number(season)) return 0;
    if (!season && sN0 > 1 && Array.isArray(seasonMap) && seasonMap.length >= sN0 - 1) {
      var off0 = 0;
      for (var si0 = 0; si0 < sN0 - 1; si0++) { var c0 = Number(seasonMap[si0]); if (!(c0 > 0)) return 0; off0 += c0; }
      return off0 + eN0;
    }
    return eN0;
  }
  var m = /S(\d{1,2})S?\s*E(\d{1,4})/i.exec(s);
  if (m) {
    if (season && Number(m[1]) !== Number(season)) return 0;
    /* Muse 2026-12-25：整剧订阅(season=0)+seasonMap 时 S02E01 必须换算连续集号(11)，否则第二季被记成第一季 */
    var sNum = Number(m[1]), eNum = Number(m[2]);
    if (!season && sNum > 1 && Array.isArray(seasonMap) && seasonMap.length >= sNum - 1) {
      var off = 0;
      for (var si = 0; si < sNum - 1; si++) { var cNum = Number(seasonMap[si]); if (!(cNum > 0)) return 0; off += cNum; }
      return off + eNum;
    }
    return eNum;
  }
  m = /第(\d{1,4})[集話话]/.exec(s);
  if (m) return Number(m[1]);
  /* v0.28.10 补丁：综艺「第N期」——期不是集，但盘上文件名里只有它是可靠序号
     （「后会友期.第01期.2160p.mkv」实测被漏识别 → 12 个文件全进 ambiguous）。
     只做「期号 → 序号」等价映射，供探盘/去重使用；综艺订阅的对账与巡检仍走 varietyTick。 */
  m = /第\s*(\d{1,4})\s*期/.exec(s);
  if (m) return Number(m[1]);
  m = /(?:^|[.\s_\-[(])(\d{1,3})\s*期(?=$|[.\s_\-)\]]|结)/.exec(s);
  if (m) return Number(m[1]);
  m = /(?:^|[.\s_\-[Ee])[Ee][Pp]?(\d{1,4})(?=$|[.\s_\-])/.exec(s);
  if (m) return Number(m[1]);
  /* v0.20.3：裸数字命名（盘源常见「05.mkv」「11 4K.mp4」「12-第X集.mp4」）。
   * v0.21.4：补「01~4K.mp4」这类「集数~画质」命名（伟大的长征实测）。
   * v0.28.9：补「17(1).mkv」「17（2）.mkv」这类同名冲突副本；括号后缀不影响集号。
   * 仅当文件名以 1-3 位数字开头且该数字 ≤ 999、后面紧跟分隔符/集字/副本括号时才算集号，
   * 避免把「2026...」这类年份开头误判成集。 */
  m = /^(\d{1,3})(?=$|[ ._()（）\[\]【】~-]|集|～)/.exec(s);
  if (m && !/^20\d{2}\b/.test(s)) return Number(m[1]);
  /* v0.28.11：带前缀的副本命名「[组名]17(31).mkv」——取括号前那个数字，绝不取括号内的。
   * 旧逻辑只有上面那条「开头裸数字」，带前缀就落到别处/返回 0，兄弟函数 probe.js 更会取成 31。
   * 前置 [^\d] 约束 + 「数字紧贴括号」两条同时成立才算，避免误吃年份/分辨率里的数字。 */
  m = /(?:^|[^\d])(\d{1,3})\s*[（(]\s*\d{1,3}\s*[)）]/.exec(s);
  if (m) return Number(m[1]);
  /* v0.22.2：中文剧名紧贴集号（盘上实测「仙逆153_4K.mp4」漏识别）。
   * 锚定 CJK 汉字 + 1~3 位数字 + 分隔符/结尾——不包含字母，天然避开 H265/H264
   * 编码串；CJK 锚点 + lookahead 也使「念2020.mp4」这类 4 位年份无法匹配。 */
  m = /[\u4e00-\u9fff](\d{1,3})(?=$|[\s._\-])/.exec(s);
  if (m) return Number(m[1]);
  return 0;
}
/* v0.28.8（B 批）：综艺按期对账。
 * 综艺的「期」不是「集」：官方一期常拆上/下两条，资源站又按自己的序号（S00E10…S01E09）命名，
 * 文件名里既没有期号也无法可靠映射——所以不碰集号，只按期对账：
 *   某期已落 = 目标目录里存在 mtime ≥ 该期首播日 的视频文件。
 * 已落期数 < 官方最新期 → 标「待补第N期」；相等 → 「已收至第N期，监听新期」。
 * 默认只提示不入队（按集号驱动的搜索会下错集），订阅开了 varietyAutoSearch 才交给巡检去搜。 */
function varietyTick(sub, psNow, dryRun) {
  var P = Number(psNow.periodLatest) || 0;
  var unit = str(psNow.unit || '期');
  var st0 = loadState();
  var mine0 = (st0.subscriptions || []).filter(function (x) { return x.id === sub.id; })[0];
  if (!mine0) return Promise.resolve({ gap: false });
  mine0.platformSchedule = psNow;
  mine0.lastCheck = now();
  if (!(P > 0)) {
    if (!dryRun) {
      mine0.varietyCheckedAt = now();
      saveState(st0);
    }
    audit('SUB_VARIETY', '综艺 ' + str(sub.title) + '：官方期表没给到确切期号，本轮不改账、不搜', { id: sub.id });
    return Promise.resolve({ gap: false, insufficient: true });
  }
  var oRc = openlistConfig(loadState().config);
  var sink = str(sub.principalSink);
  if (!sink) {
    sink = '115';
    audit('SUB_REC_SINK_FALLBACK', '综艺对账兜底：' + str(sub.title) + ' 订阅记录缺 principalSink → 按 115 主盘回读', { id: sub.id });
  }
  var useVerify = (sink === '115' && str(oRc.verify115)) ? true : false;
  var root = useVerify ? str(oRc.verify115) : oRc.paths[sink];
  var rel = Subs.renderTarget(sub, 1);
  var abs = str(root).replace(/\/+$/, '') + '/' + str(rel).replace(/^\/+/, '');
  var timesP = root
    ? Promise.resolve(openlistListDir(oRc.baseUrl, oRc.token, abs)).then(function (d) {
      if (!d || d.code !== 200) return null;
      var content = (d.data && d.data.content) || [];
      var files = [];
      (Array.isArray(content) ? content : []).forEach(function (c) {
        if (!c || !c.name || c.is_dir) return;
        if (!/\.(mp4|mkv|avi|mov|m2ts|mts|ts|flv|wmv|rmvb|webm|m4v|mpg|mpeg|f4v)$/i.test(String(c.name))) return;
        var t0 = Date.parse(str(c.modified || c.modified_time || c.updated_at)) || 0;
        files.push({ name: String(c.name), t: t0 });
      });
      return files;
    }).catch(function () { return null; })
    : Promise.resolve(null);
  return timesP.then(function (files) {
    /* 目录读取会跨 await：回写前重新取最新订阅，避免用旧整本状态覆盖期间的其他修改。 */
    var latestState = loadState();
    var latestSub = (latestState.subscriptions || []).filter(function (x) { return x.id === sub.id; })[0];
    if (!latestSub) return { gap: false, variety: true, stale: true };
    if (str(latestSub.principalSink || '115') !== str(sub.principalSink || '115')
        || str(latestSub.season) !== str(sub.season)
        || Subs.renderTarget(latestSub, 1) !== rel) {
      return { gap: false, variety: true, stale: true, reason: 'target-changed-during-read' };
    }
    if ((latestSub.status === 'paused' && sub.status !== 'paused')
        || (latestSub.status === 'ended' && sub.status !== 'ended')) {
      return { gap: false, variety: true, stale: true, reason: 'status-changed-during-read' };
    }
    st0 = latestState;
    mine0 = latestSub;
    mine0.platformSchedule = psNow;
    mine0.lastCheck = now();
    var periods = Array.isArray(psNow.periods) ? psNow.periods : [];
    var landed = 0;
    /* v0.29.14：只收到上/下半集的那几期，单独列出来，不并进「缺期」 */
    var halves = [];
    if (files === null) {
      /* 回读失败：不凭查不到就判缺，沿用上一轮结论 */
      landed = Number(mine0.varietyLanded) || 0;
    } else if (files.length && periods.length) {
      /* 文件名里的「第N期」是最可靠的期号；不能拿「所有文件的 mtime 都晚于某期首播日」
         去累加，否则第1期之后的所有文件会把每一期都算成已落（实测会把 6 期算成 7 期）。 */
      var byPeriod = {};
      var parsed = 0;
      /* v0.29.14（Libin）：综艺一期常有「上/下」两集，目录里只收到一半时不能把整期判缺。
       * 这里同时记录每期的上下半集分布，供界面写清「第N期缺上/缺下」。 */
      var sides = {};
      files.forEach(function (f) {
        var m = /第\s*0*(\d+)\s*期/.exec(f.name) || /\bEP\s*0*(\d+)\b/i.exec(f.name);
        var n = m ? Number(m[1]) : 0;
        if (n > 0) {
          byPeriod[n] = (byPeriod[n] || 0) + 1;
          parsed++;
          var side = /上/.test(f.name) ? 'up' : (/下/.test(f.name) ? 'down' : '');
          if (side) {
            sides[n] = sides[n] || {};
            sides[n][side] = true;
          }
        }
      });
      if (parsed >= Math.max(1, Math.floor(files.length * 0.6))) {
        periods.forEach(function (pm) {
          var n = Number(pm && pm.n) || 0;
          if (!(n > 0)) return;
          /* 只要在这一期名下收到任一文件就算「已落」，另半集单独提示，不当作缺期 */
          var got = byPeriod[n] || 0;
          if (got >= 1 && n > landed) landed = n;
          var need = Math.max(1, Math.min(Number(pm.items) || 1, 2));
          if (got >= 1 && got < need) {
            var have = sides[n] || {};
            var miss = (have.up && !have.down) ? 'down' : ((have.down && !have.up) ? 'up' : '');
            halves.push({ n: n, got: got, need: need,
              missing: miss, missingTxt: (miss === 'up' ? '上' : (miss === 'down' ? '下' : '另半集')) });
          }
        });
      } else {
        /* 文件名认不出期号时退回「累计文件数」口径：只按总文件数能覆盖到第几期，
           不拿单一日期之后的累计数量硬抬期号。 */
        var cum = 0;
        periods.forEach(function (pm) {
          var n = Number(pm && pm.n) || 0;
          if (!(n > 0)) return;
          cum += Math.max(1, Math.min(Number(pm.items) || 1, 2));
          if (files.length >= cum && n > landed) landed = n;
        });
      }
    }
    var pending = [];
    for (var i = landed + 1; i <= P; i++) pending.push(i);
    /* v0.28.10 补丁（综艺只读对账）：dryRun 只出结论，不写账、不改状态。
       /api/subscriptions/:id/reconcile 对综艺走这里，避免集号口径把「第N期」判成 ambiguous。 */
    if (dryRun) {
      return { gap: pending.length > 0, variety: true, pending: pending, landed: landed, latest: P,
               unit: unit, files: files ? files.length : 0, dryRun: true };
    }
    mine0.varietyLanded = landed;
    mine0.varietyFiles = files ? files.length : (Number(mine0.varietyFiles) || 0);
    mine0.varietyCheckedAt = now();
    mine0.varietyPending = pending;
    /* 回读失败（files===null）时沿用上一轮的半集结论，别把提示凭空抹掉 */
    if (files !== null) mine0.varietyHalves = halves;
    mine0.missingEpisodes = [];
    if (pending.length) {
      /* 关键：vacation 默认不把状态打回 active——巡检遇到 active 会按「集号」去搜，
         综艺的集号是资源站自己编的（S00E10…），照集号搜必然下错集。只有订阅显式打开
         varietyAutoSearch 才放行 active，其余情况保持 standing 但把「待补第N期」写进 endedReason。 */
      var autoSearch = mine0.varietyAutoSearch === true;
      var trackingStatus = mine0.status === 'active' || mine0.status === 'standing' || !mine0.status;
      /* v0.29.14：paused / ended 是用户显式决定，按期对账不许把它改回 active/standing
         （之前一次「问官方页」就把已暂停的综艺悄悄恢复了追更） */
      if (trackingStatus) {
        mine0.status = autoSearch ? 'active' : 'standing';
        mine0.endedReason = '待补第' + pending[0] + (pending.length > 1 ? '-' + pending[pending.length - 1] : '') + unit;
        mine0.endedNote = '';
        mine0.nextCheck = new Date(Date.now() + 30 * 60 * 1000).toISOString();
      }
      if (typeof Subs.computeProgress === 'function') mine0.progress = Subs.computeProgress(mine0);
      /* 每天北京时间 04:00 那一轮，若还缺期就发一次提醒（只提醒，不代替人工决策） */
      var bjD = new Date(Date.now() + 8 * 3600 * 1000);
      var bjDate = bjD.toISOString().slice(0, 10);
      if (trackingStatus && !autoSearch && bjD.getUTCHours() === 4 && str(mine0.varietyNotifiedDate) !== bjDate) {
        mine0.varietyNotifiedDate = bjDate;
        sendNotify('影契综艺待补 · ' + str(sub.title),
          '官方已更新到第 ' + P + unit + '，盘上落到第 ' + landed + unit
          + '，待补 ' + pending.slice(0, 8).join(',') + unit + '。\n'
          + '综艺按「期」更新、集号与资源站编号对不上，自动搜索不会动它，需要你确认资源后再补。').catch(function () {});
        audit('SUB_VARIETY_NOTIFY', '综艺 ' + str(sub.title) + '：04:00 兜底提醒，待补 ' + pending.length + unit, { id: sub.id });
      }
      saveState(st0);
      var shouldSearch = autoSearch && mine0.status === 'active';
      audit('SUB_VARIETY_GAP', '综艺 ' + str(sub.title) + '：官方最新第 ' + P + unit + '，盘上落到第 ' + landed + unit
        + ' → 待补 ' + pending.slice(0, 6).join(',') + unit
        + (shouldSearch ? '，已交给搜索' : (trackingStatus ? '，只提示不入队（综艺按期人工/手动处理）' : '，当前订阅暂停/结束，保持状态')),
        { id: sub.id, periodLatest: P, landed: landed });
      return { gap: shouldSearch, variety: true, pending: pending, landed: landed, latest: P,
               unit: unit, files: files ? files.length : 0 };
    }
    var trackingStatusComplete = mine0.status === 'active' || mine0.status === 'standing' || !mine0.status;
    if (trackingStatusComplete) {
      mine0.status = 'standing';
      mine0.endedReason = '已收至第' + landed + unit + '，监听新期';
      mine0.endedNote = '';
      mine0.nextCheck = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    }
    if (typeof Subs.computeProgress === 'function') mine0.progress = Subs.computeProgress(mine0);
    saveState(st0);
    audit('SUB_VARIETY', '综艺 ' + str(sub.title) + '：官方最新第 ' + P + unit + '，盘上已落到第 ' + landed + unit
      + ' → 本期不缺，' + (trackingStatusComplete ? '监听新期' : '保持订阅状态'), { id: sub.id, periodLatest: P, landed: landed });
    return { gap: false, variety: true, pending: [], landed: landed, latest: P,
             unit: unit, files: files ? files.length : 0 };
  });
}

function openlistListDirPage(baseUrl, token, absPath, page) {
  return new Promise(function (resolve, reject) {
    var u;
    try { u = new URL('/api/fs/list', baseUrl); } catch (e) { return reject(e); }
    var http2 = require('http'), https2 = require('https');
    var mod = u.protocol === 'https:' ? https2 : http2;
    var payload = Buffer.from(JSON.stringify({ path: absPath, page: page || 1, per_page: 200, refresh: true }), 'utf8');
    var req = mod.request({
      hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length,
        'Accept': 'application/json', 'Authorization': String(token || '') },
      timeout: 20000
    }, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(e); }
      });
    });
    req.on('timeout', function () { req.destroy(new Error('OpenList listDir 超时')); });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}
/* Muse 2026-12-25 auto: openlistListDir 翻页（原只取前200，长番/整包会漏集）。
 * 按 total 翻页合并 content，上限 10 页(2000项)防失控，截断留审计。 */
function openlistListDir(baseUrl, token, absPath) {
  var all = [], page = 1, total = -1, first = null;
  function step() {
    return openlistListDirPage(baseUrl, token, absPath, page).then(function (d) {
      if (!first) first = d;
      if (!d || Number(d.code) !== 200) return d;
      var content = (d.data && d.data.content) || [];
      if (!Array.isArray(content)) content = [];
      all = all.concat(content);
      total = Number(d.data && d.data.total) || 0;
      if (content.length >= 200 && (total > all.length || !total) && page < 10) { page++; return step(); }
      if (total > all.length) {
        try { audit('OPENLIST_LIST_TRUNCATED', '目录条目超过翻页上限：' + str(absPath)
          + ' total=' + total + ' 已读=' + all.length, {}); } catch (eT) {}
      }
      var out = Object.assign({}, first, { data: Object.assign({}, first.data, { content: all, total: total || all.length }) });
      return out;
    });
  }
  return step();
}
/* v0.25.0：通用 OpenList POST（拆集用 /api/fs/move、/api/fs/get、/api/fs/remove）。
 * 返回解析后的 JSON 体；调用方按 code 判定，不假装成功。 */
function openlistPost(baseUrl, token, apiPath, body, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var u;
    try { u = new URL(apiPath, baseUrl); } catch (e) { return reject(e); }
    var mod = u.protocol === 'https:' ? require('https') : require('http');
    var payload = Buffer.from(JSON.stringify(body || {}), 'utf8');
    var req = mod.request({
      hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length,
        'Accept': 'application/json', 'Authorization': String(token || '') },
      timeout: timeoutMs || 30000
    }, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(e); }
      });
    });
    req.on('timeout', function () { req.destroy(new Error('OpenList ' + apiPath + ' 超时')); });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}
function normTitleKey(t) {
  return String(t || '').replace(/[^0-9A-Za-z\u4e00-\u9fa5]/g, '').toLowerCase();
}
var VIDEO_FILE_RE = /\.(mp4|mkv|avi|ts|m2ts|mov|wmv|flv|webm|rmvb|m4v)$/i;
function absJoin(root, rel) {
  return String(root || '').replace(/\/+$/, '') + '/' + String(rel || '').replace(/^\/+/, '');
}
/* 列出目录下的「可搬条目」：视频文件 + 子目录（整包资源常把文件放在季目录里）。
 * 目录也必须算，否则 仙逆 这种「目标目录下只有一个 xian腻 文件夹」永远扫不到文件。 */
function listEntryNames(adapter, absDir) {
  return adapter.listDir(absDir, { perPage: 200, refresh: true }).then(function (r) {
    var d = r && r.data;
    if (!d || d.code !== 200) return { ok: false, code: d && d.code, names: [] };
    var content = (d.data && d.data.content) || [];
    var names = content.filter(function (x) {
      if (!x || !x.name) return false;
      if (/^[.@#]/.test(String(x.name))) return false;
      return !!x.is_dir || VIDEO_FILE_RE.test(String(x.name));
    }).map(function (x) { return String(x.name); });
    return { ok: true, names: names };
  }).catch(function (e) {
    return { ok: false, code: String(e && e.message).slice(0, 60), names: [] };
  });
}
/* v0.27.40：临时盘 → 115 的自动对账补搬。
 * 用户根本目的只有一个：文件最终必须在选定的 115 目录里。
 * 阿里/夸克只是跳板，所以每 5 分钟扫一次：临时目录有、115 目标没有 → 自动补建中转任务。
 * 不递归、只搬目标目录下的视频文件，一次一个（115 侧并发只容得下 1 个），失败保留原文件，绝不先删。 */
var REQUEUE_LOCK = false;
function requeueStagingLeftovers() {
  if (REQUEUE_LOCK || SWEEP_LOCK) return Promise.resolve({ skipped: true });
  var st = loadState();
  /* 2C：本流程跨网络往返，收尾只把改过的差异合并回最新账本 */
  var stBase = snapshotState(st);
  /* v0.27.66：达到重试上限的不再自动补搬，但不能一声不响地放着——
   * 每个订阅只告警一次，说明「副本还在临时盘、需要人工看」，避免用户只看到缺口不知道为什么。 */
  var gaveUp = (st.subscriptions || []).filter(function (s) {
    return s && s.staging && s.staging.sink && s.staging.sink !== '115' && s.relayState !== 'done'
      && (Number(s.requeueTries) || 0) >= 6 && !s.requeueGaveUpAudited;
  });
  if (gaveUp.length) {
    gaveUp.forEach(function (sG) {
      sG.requeueGaveUpAudited = true;
      audit('RELAY_REQUEUE_GIVEUP', sG.title + '：补搬已连续失败 ' + sG.requeueTries
        + ' 次，暂停自动补搬；临时副本保留在 ' + str(sG.staging.sink) + '（' + str(sG.staging.dir)
        + '），请人工检查 OpenList 任务或手动重试', { id: sG.id });
      /* Muse 2026-12-25 二期：补搬放弃推送（24h 冷却/剧） */
      notifyHumanNeeded('requeue-giveup|' + str(sG.id), '补搬放弃 · ' + str(sG.title),
        str(sG.title) + ' 补搬已连续失败 ' + sG.requeueTries + ' 次，已暂停自动补搬。\n'
        + '临时副本保留在 ' + str(sG.staging.sink) + '（' + str(sG.staging.dir) + '），未删除。\n'
        + '请人工检查 OpenList 中转任务或手动补搬。');
    });
    saveState(st);
  }
  var subs = (st.subscriptions || []).filter(function (s) {
    if (!(s && s.staging && s.staging.sink && s.staging.dir)) return false;
    if (s.staging.sink === '115') return false;
    if ((Number(s.requeueTries) || 0) >= 6) return false;
    /* v0.29.15：relayState==='done' 只说明「某一批成功过」，不代表临时盘搬空了。
       暂存里还有帐本未计的集，就必须继续补 —— 否则补搬循环永久静默，界面一直「搬运中」。 */
    var landedNow = {};
    (s.collected || []).forEach(function (e) { landedNow[Number(e)] = 1; });
    var stgNow = (Array.isArray(s.staging.episodes) ? s.staging.episodes : [])
      .map(function (e) { return Number(e) || 0; }).filter(function (e) { return e > 0; });
    var unlandedNow = stgNow.filter(function (e) { return !landedNow[e]; });
    return s.relayState !== 'done' || unlandedNow.length > 0;
  });
  if (!subs.length) return Promise.resolve({ subs: 0 });
  var o = openlistConfig(st.config);
  if (!o.token) return Promise.resolve({ skipped: 'no-token' });
  var engine;
  try { engine = Relay.createRelay(o); } catch (e) { return Promise.resolve({ skipped: 'engine' }); }
  var adapter = new OpenList.Adapter(o);
  REQUEUE_LOCK = true;
  var out = { subs: 0, submitted: 0, done: 0 };
  var chain = Promise.resolve();
  subs.forEach(function (sub) {
    chain = chain.then(function () {
      out.subs++;
      /* 已有本订阅的中转任务在跑 → 等它结束，不重复提交。
         v0.27.65：不再只认 _requeue 的，落盘那条路提交的任务同样算「在跑」；
         夸克先下后传可能要跑很久，等着就行，不许并行再提一份（那就是重复下载）。
         v0.27.67：判据统一走 pendingRelayForSub（_subId 或 dstDir 后缀），
         老任务、新任务都能认出来。 */
      if (pendingRelayForSub(st, sub)) return;
      /* A Quark share save can outlive the synchronous polling window. Keep its
       * durable task id in staging and poll it after restart; status=2 is the
       * only state that unlocks OpenList copy. On status/API uncertainty keep
       * the intent and retry next sweep rather than clearing it or duplicating
       * the source save. */
      if (sub.staging.sourcePending === true) {
        var quarkTaskId = str(sub.staging.sourceTaskId);
        var taskStatusFn;
        try {
          var quarkTaskClient = QuarkAdapter.createClient(credentialsMap().quark);
          taskStatusFn = function (taskId) { return quarkTaskClient.taskStatus(taskId); };
        } catch (sourceClientError) {
          taskStatusFn = function () { return Promise.reject(sourceClientError); };
        }
        var previousSourceStatus = sub.staging.sourceLastStatus;
        var previousSourceState = sub.staging.sourceTaskState;
        return RelayPending.pollSourceTask(sub.staging, taskStatusFn, Date.now()).then(function (sourceDecision) {
          if (sourceDecision.action === 'wait') {
            if (sourceDecision.timedOut && !sub.staging.sourceTimeoutAudited) {
              sub.staging.sourceTimeoutAudited = true;
              audit('RELAY_SOURCE_TIMEOUT', sub.title + '：夸克源任务超过等待时限仍未完成，保留任务与中转意图继续核验',
                { id: sub.id, taskId: quarkTaskId, status: sourceDecision.status });
            } else if (previousSourceStatus !== sub.staging.sourceLastStatus) {
              audit('RELAY_SOURCE_WAIT', sub.title + '：等待夸克源任务完成后再开始中转',
                { id: sub.id, taskId: quarkTaskId, status: sub.staging.sourceLastStatus });
            } else if (sourceDecision.error && previousSourceState !== sub.staging.sourceTaskState) {
              audit('RELAY_SOURCE_POLL_ERR', sub.title + '：夸克源任务暂时无法查询，稍后重试；不会提前复制',
                { id: sub.id, taskId: quarkTaskId, error: sourceDecision.error });
            }
            return;
          }
          sub.staging.sourceTimeoutAudited = false;
          audit('RELAY_SOURCE_READY', sub.title + '：夸克源任务已完成，后续巡检将验证源文件并转存至 115/CD2',
            { id: sub.id, taskId: quarkTaskId });
          /* Let the next sweep perform the ordinary source/destination listing
           * after the completion state has been persisted. */
          return;
        });
      }
      var srcRoot = o.paths[sub.staging.sink];
      var dstRoot = sub.staging.sink === 'quark' ? str(o.verify115) : o.paths['115'];
      if (!srcRoot || !dstRoot) return;
      var srcAbs = absJoin(srcRoot, sub.staging.dir);
      var dstRel = sub.principalDir || sub.staging.dir;
      var dstAbs = absJoin(dstRoot, dstRel);
      return Promise.all([listEntryNames(adapter, srcAbs), listEntryNames(adapter, dstAbs)])
        .then(function (pair) {
          var srcRes = pair[0] || {}, dstRes = pair[1] || {};
          if (!srcRes.ok) {
            audit('RELAY_REQUEUE_SRC_ERR', sub.title + '：列临时目录失败 ' + srcAbs
              + '（code=' + str(srcRes.code) + '），下轮再试', { id: sub.id });
            return;
          }
          var src = srcRes.names || [], dst = dstRes.ok ? (dstRes.names || []) : [];
          if (!src.length) {
            if (RelayPending.holdEmptyAfterComplete(sub.staging, Date.now())) {
              audit('RELAY_SOURCE_INDEX_WAIT', sub.title + '：夸克任务已完成，源目录尚未显示文件；等待目录索引后再判断',
                { id: sub.id, taskId: sub.staging.sourceTaskId });
              return;
            }
            /* v0.27.66：临时目录已空/不存在 → 不是“没东西可搬”，而是账本上的副本已经没了。
             * 立刻清掉暂存记录并恢复搜索，别让它一直挡住缺口（P0-2 的第二道兜底，
             * 巡检那边每轮核一次，这里 5 分钟就能清）。 */
            audit('SUB_STAGING_STALE', sub.title + '：补搬时发现临时目录 ' + srcAbs
              + ' 为空/不存在 → 清掉暂存记录，缺口照常搜', { id: sub.id });
            sub.staging = null;
            sub.relayState = '';
            sub.requeueTries = 0;
            sub.requeueGaveUpAudited = false;
            out.cleared = (out.cleared || 0) + 1;
            return;
          }
          var seen = {};
          dst.forEach(function (n) { seen[n] = true; });
          /* v0.27.65：按「集号」对齐，不按文件名全等。
           * 临时盘叫 S01E168.2026.2160p...mkv，115 里叫 E168.mp4——名字永远不相等，
           * 旧逻辑就永远判「缺」，每 5 分钟白搬一次；现在 115 里已有这一集就算到了。 */
          var dstEps = {};
          dst.forEach(function (n) { var e = epFromFname(n); if (e) dstEps[e] = 1; });
          var missingRaw = src.filter(function (n) {
            var e = epFromFname(n);
            if (e) return !dstEps[e];
            return !seen[n];
          });
          /* v0.29.15：同一集在临时盘里可能有两份（两次候选各落一份，22(1)/22(2)），
             只按集号去重再搬，避免同一集 4GB 白搬两遍、115 里还多出一个重名文件。 */
          var missing = [];
          var haveEp = {};
          missingRaw.forEach(function (n) {
            var e = epFromFname(n);
            if (e) {
              if (haveEp[e]) return;
              haveEp[e] = 1;
            }
            missing.push(n);
          });
          if (!missing.length) {
            sub.relayState = 'done';
            /* v0.27.68：账本标 done 但保留 staging 记录，48 小时后由 cleanupExpiredStaging 删源。 */
            if (sub.staging) sub.staging.cleanAt = stagingCleanAt(sub);
            sub.requeueTries = 0;
            sub.principalSink = '115';
            sub.principalDir = dstRel;
            out.done++;
            audit('RELAY_REQUEUE_DONE', sub.title + '：115 目标目录已齐，临时副本保留 48 小时后清（'
              + dstRel + '）', { id: sub.id });
            return;
          }
          return engine.submit({
            drive: sub.staging.sink, path: sub.staging.dir,
            names: missing.slice(0, 2), targetDir: dstRel
          }).then(function (jobs) {
            var batchId = Date.now().toString(36);
            (jobs || []).forEach(function (j) { j._subId = sub.id; j._requeue = true; j._batch = batchId; });
            st.relayJobs = (st.relayJobs || []).concat(jobs || []).slice(-200);
            sub.relayState = 'pending';
            out.submitted += (jobs || []).length;
            audit('RELAY_REQUEUE', sub.title + '：临时盘 ' + sub.staging.sink + ' 有 '
              + missing.length + ' 个文件未进 115，自动补搬 ' + (jobs || []).length
              + ' 个 → ' + dstRel, { id: sub.id, missing: missing.length });
          });
        });
    });
  });
  return chain.then(function () {
    return saveStateMerged(st, stBase).then(function () {
      REQUEUE_LOCK = false;
      return out;
    });
  }).catch(function (e) {
    REQUEUE_LOCK = false;
    audit('RELAY_REQUEUE_ERR', '自动补搬异常：' + str(e && e.message).slice(0, 120), {});
    return out;
  });
}

/* v0.27.68（Libin 口径）：搬运源 = 临时副本，统一「48 小时后删除」，不再判死即删。
 * 成功中转 → 账本 done、副本还在；失败/秒传不命中 → 副本也还在，方便 48 小时内人工取回。
 * 本函数每 30 分钟扫一次到期记录；有中转任务在跑的跳过（搬完下一轮再删）。
 * 只删该订阅临时目录里的文件（优先 staging.fileNames，缺失则列目录），不动 115。 */
function cleanupExpiredStaging() {
  var st = loadState();
  /* 2C：同上，逐条合并，避免把期间别人的改动盖掉 */
  var stBase = snapshotState(st);
  var o = openlistConfig(st.config);
  if (!o.token) return Promise.resolve({ skipped: 'no-token' });
  var due = (st.subscriptions || []).filter(function (s) {
    if (!s || !s.staging || !s.staging.sink || s.staging.sink === '115') return false;
    if (s.staging.sourcePending === true) return false;
    var at = Date.parse(String(s.staging.cleanAt || '')) || 0;
    if (!at) at = (Date.parse(String(s.staging.at || '')) || 0) + STAGING_RETENTION_MS;
    return at > 0 && Date.now() >= at;
  });
  if (!due.length) return Promise.resolve({ due: 0 });
  var adapter;
  try { adapter = new OpenList.Adapter(o); } catch (eA) { return Promise.resolve({ skipped: 'adapter' }); }
  var out = { due: due.length, cleaned: 0, failed: 0, skipped: 0 };
  var chain = Promise.resolve();
  due.forEach(function (s) {
    chain = chain.then(function () {
      if (pendingRelayForSub(st, s)) { out.skipped++; return; }
      var root = str(o.paths[s.staging.sink]);
      var dirRel = str(s.staging.dir);
      if (!root || !dirRel) { out.skipped++; return; }
      var abs = absJoin(root, dirRel);
      return adapter.listDir(abs, { perPage: 200, refresh: true }).then(function (r) {
        var d = r && r.data;
        if (!d || d.code !== 200) { out.failed++; return; }
        var onDisk = ((d.data && d.data.content) || []).filter(function (x) { return x && x.name && !x.is_dir; })
          .map(function (x) { return String(x.name); });
        var want = (Array.isArray(s.staging.fileNames) ? s.staging.fileNames : []).map(String);
        var names = want.length ? want.filter(function (n) { return onDisk.indexOf(n) >= 0; }) : onDisk;
        if (!names.length) {
          var sinkEmpty = str(s.staging && s.staging.sink);
          s.staging = null;
          if (s.relayState !== 'done') s.relayState = '';
          out.cleaned++;
          audit('SUB_STAGING_RETENTION_DEL', s.title + '：临时目录已无文件，清账本（'
            + sinkEmpty + ' ' + dirRel + '）', { id: s.id });
          return;
        }
        return openlistPost(o.baseUrl, o.token, '/api/fs/remove', { dir: abs, names: names }, 30000)
          .then(function (rm) {
            var ok = rm && Number(rm.code) === 200;
            if (!ok) {
              out.failed++;
              audit('SUB_STAGING_RETENTION_ERR', s.title + '：48 小时清理失败 code=' + str(rm && rm.code)
                + '（' + str(s.staging.sink) + ' ' + dirRel + '）', { id: s.id });
              return;
            }
            out.cleaned++;
            var sinkUsed = str(s.staging.sink);
            s.staging = null;
            if (s.relayState !== 'done') s.relayState = '';
            audit('SUB_STAGING_RETENTION_DEL', s.title + '：临时源已过 48 小时，删除 ' + names.length
              + ' 个（' + sinkUsed + ' ' + dirRel + '）', { id: s.id, names: names.slice(0, 5) });
          });
      }).catch(function (eC) {
        out.failed++;
        audit('SUB_STAGING_RETENTION_ERR', s.title + '：48 小时清理异常 ' + str(eC && eC.message).slice(0, 80), { id: s.id });
      });
    });
  });
  return chain.then(function () { saveStateMerged(st, stBase); return out; })
    .catch(function () { return out; });
}


function finalizeRequeueJobs(stW) {
  (stW.subscriptions || []).forEach(function (sub) {
    var all = (stW.relayJobs || []).filter(function (j) {
      return j && j._subId === sub.id && j._requeue;
    });
    if (!all.length) return;
    /* v0.29.14（Libin 2026-11-29）：暂存已空 = 根本没有「待搬文件」这件事了。
     * 旧逻辑仍会把历史失败批次每分钟再结算一次，tries 无限 +1，审计里就会刷出
     * 「第 126 次」这种假重试。这里直接归位状态、清零计数，不写 MISS。 */
    if (!(sub.staging && sub.staging.sink)) {
      if (sub.relayState === 'failed' || sub.relayState === 'stalled') sub.relayState = '';
      if (Number(sub.requeueTries) || 0) sub.requeueTries = 0;
      sub.requeueGaveUpAudited = false;
      return;
    }
    var last = all[all.length - 1]._batch;
    var jobs = all.filter(function (j) { return j._batch === last; });
    if (jobs.some(function (j) { return j.state === 'pending'; })) return;
    /* 同一批次只结算一次：结算过的批次不再重复累加计数、不再重复告警 */
    var batchKey = str(last);
    if (batchKey && str(sub.relayFinalizedBatch) === batchKey) return;
    var done = jobs.filter(function (j) { return j.state === 'done'; }).length;
    var failed = jobs.filter(function (j) { return j.state === 'failed'; }).length;
    /* v0.31.36：superseded（QQ115 已确认、夸克被取消）是终态，按完成侧结算，绝不算失败重试。 */
    var superseded = jobs.filter(function (j) { return j.state === 'superseded'; }).length;
    if (done || superseded) {
      /* v0.29.15：一批里只要有一个文件进了 115 就整单 done，会把「还有 19 个没到」按死
         ——之后补搬循环因为 relayState==='done' 直接不再扫这个订阅，界面却一直显示「搬运中」。
         这里按暂存集号 vs 已收集号复核：还有帐本未计的集就继续补。 */
      var landedSet = {};
      (sub.collected || []).forEach(function (e) { landedSet[Number(e)] = 1; });
      var stgEpsF = (Array.isArray(sub.staging && sub.staging.episodes) ? sub.staging.episodes : [])
        .map(function (e) { return Number(e) || 0; }).filter(function (e) { return e > 0; });
      var unlandedF = stgEpsF.filter(function (e) { return !landedSet[e]; });
      if (unlandedF.length) {
        sub.relayState = '';
        sub.requeueTries = 0;
        sub.relayFinalizedBatch = batchKey;
        audit('RELAY_REQUEUE_PART', sub.title + '：本批有文件进 115，但第 '
          + unlandedF.slice(0, 6).join('、') + ' 集还没到，继续补搬（不是整单完成）', { id: sub.id });
        return;
      }
      sub.relayState = 'done';
      /* v0.27.68：不立刻清 staging，保留到 48 小时窗口结束再删源。 */
      if (sub.staging) sub.staging.cleanAt = stagingCleanAt(sub);
      sub.requeueTries = 0;
      sub.requeueGaveUpAudited = false;
      sub.relayFinalizedBatch = batchKey;
      sub.principalSink = '115';
      audit('RELAY_REQUEUE_HIT', sub.title + '：补搬命中，文件已进 115（'
        + str(sub.principalDir) + '）；临时副本保留 48 小时后清', { id: sub.id });
    } else if (failed) {
      sub.relayState = 'failed';
      /* 计数封顶 6：到上限就不再涨，避免出现「第 126 次」这种读者看不懂的数字 */
      sub.requeueTries = Math.min((Number(sub.requeueTries) || 0) + 1, 6);
      sub.relayFinalizedBatch = batchKey;
      audit('RELAY_REQUEUE_MISS', sub.title + '：补搬任务失败（' + str(sub.staging && sub.staging.sink)
        + '，不是秒传判定，是 OpenList 任务本身报错），临时副本保留，稍后继续补搬（第 '
        + sub.requeueTries + ' 次，上限 6）', { id: sub.id });
    }
  });
}

/* 老订阅的 staging 从没落过库：启动时按历史 saves 回填一次，补搬才有对象可扫。 */
function migrateStagingFromSaves() {
  var st = loadState();
  var saves = st.saves || [];
  var changed = false;
  (st.subscriptions || []).forEach(function (sub) {
    if (!sub || (sub.staging && sub.staging.sink) || sub.relayState === 'done') return;
    var t = str(sub.title).replace(/\s+/g, '');
    var latest = null;
    for (var i = saves.length - 1; i >= 0; i--) {
      var r = saves[i];
      if (!r || !r.ok) continue;
      if (str(r.targetDir).replace(/\s+/g, '').indexOf(t) < 0) continue;
      latest = r;
      break;
    }
    if (!latest) return;
    var sink = str(latest.sink && (latest.sink.brand || latest.sink));
    var dir = str(latest.targetDir);
    sub.principalSink = '115';
    sub.principalDir = dir;
    if (!sink || sink === '115') {
      sub.relayState = 'done';
      sub.staging = null;
      changed = true;
      return;
    }
    var jobs = (st.relayJobs || []).filter(function (j) {
      return j && (str(j.srcDir).indexOf('/' + dir) >= 0 || str(j.dstDir).indexOf('/' + dir) >= 0);
    });
    var rs = jobs.length
      ? (jobs.some(function (j) { return j.state === 'done' || j.state === 'superseded'; }) ? 'done'
        : (jobs.some(function (j) { return j.state === 'failed'; }) ? 'failed' : 'pending'))
      : 'stalled'; /* v0.31.36：superseded 表示 115 已有该集，按 done 回填 */
    /* v0.27.66：从历史 saves 回填时顺手把集号也记上（P0-1 的另一条来源），
     * 免得下一轮还要靠列目录才发现「其实已经有了哪几集」。
     * v0.27.68：done 也保留记录并挂 48 小时清理时刻——否则这些历史副本永远不会被清。 */
    var namesM = [], epsM = [];
    (Array.isArray(latest.files) ? latest.files : []).forEach(function (fM) {
      var nmM = str(fM && (fM.name || fM));
      if (!nmM) return;
      namesM.push(nmM);
      var eM = epFromFname(nmM);
      if (eM && epsM.indexOf(eM) < 0) epsM.push(eM);
    });
    epsM.sort(function (a, b) { return a - b; });
    sub.staging = { sink: sink, dir: dir, at: str(latest.at || ''),
      files: namesM.length, episodes: epsM, fileNames: namesM.slice(0, 200) };
    sub.relayState = rs;
    if (rs === 'done') sub.staging.cleanAt = stagingCleanAt(sub);
    changed = true;
  });
  if (changed) saveState(st);
}

function removeStagingFiles(r) {
  var sink = str(r && r.sink && (r.sink.brand || r.sink));
  var dirRel = str(r && r.targetDir);
  var names = (r && r.files || []).map(function (f) { return str(f && (f.name || f)); }).filter(Boolean);
  if (!sink || sink === '115' || !dirRel || !names.length) return Promise.resolve(false);
  var o = openlistConfig(loadState().config);
  var root = str(o.paths[sink]);
  if (!root) return Promise.resolve(false);
  var dir = root.replace(/\/+$/, '') + '/' + dirRel.replace(/^\/+/, '');
  return openlistPost(o.baseUrl, o.token, '/api/fs/remove', { dir: dir, names: names }, 30000)
    .then(function (rm) {
      audit('RELAY_STAGING_DEL', '中转失败，删除临时转存 ' + sink + ' ' + dirRel + '：'
        + names.length + ' 个文件，code=' + str(rm && rm.code), { sink: sink });
      return true;
    }).catch(function (e) {
      audit('RELAY_STAGING_DEL_ERR', '删除临时转存失败 ' + sink + ' ' + dirRel + '：'
        + str(e && e.message).slice(0, 120), { sink: sink });
      return false;
    });
}

/* v0.23.9：共享落盘目录需要「他剧标题排他」，巡检/落盘后回读共用同一份构造。
 * v0.27.54：同一个落盘目录里的同剧不同版本（后会友期 / 后会友期 沉浸版 共用 TV/综艺/后会友期）
 * 不是「他剧」——按标题排他会把整部剧的文件全跳过，对账恒 0。目标目录相同的订阅不再计入排他词。 */
function otherTitleKeys(excludeId, myTarget) {
  var out = [];
  var mine = myTarget ? normTitleKey(myTarget) : '';
  try {
    (loadState().subscriptions || []).forEach(function (o) {
      if (!o || o.id === excludeId || !str(o.title)) return;
      if (o.status !== 'active' && o.status !== 'standing' && o.status !== 'ended') return;
      if (mine) {
        var od = '';
        try { od = normTitleKey(Subs.renderTarget(o, 1)); } catch (e) {}
        if (od && od === mine) return;
      }
      out.push(normTitleKey(o.title));
    });
  } catch (e) {}
  return out;
}
/* v0.29.23（仙逆 128 事故）：同集多份保留谁，不能只看体积。
 * 12-06 10:39 实测：第 128 集有两份 —— 真本剧「仙逆 (2023) S01E128.mp4」(1018MB) 和
 * 别剧「128-第128话 …外海风云4…」(1148MB)，旧的「留最大」把**真本剧删了、别剧留下**。
 * 现在先按「文件名是否带本剧标题」分组：本剧组非空就只留本剧组，组内再比体积。 */
function nameHasTitle(name, title) {
  var n = String(name || ''), tk = String(title || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
  if (!tk) return true;
  if (n.indexOf(tk) >= 0) return true;
  if (!/[\u4e00-\u9fa5]/.test(tk)) return false;
  for (var i = 0; i + 1 < tk.length; i++) {
    if (n.indexOf(tk.slice(i, i + 2)) >= 0) return true;
  }
  return false;
}
function dedupeEpisodeFiles(baseUrl, token, absDir, filesByEp, relDir, title) {
  var tasks = [];
  Object.keys(filesByEp || {}).forEach(function (k) {
    var arr = (filesByEp[k] || []).filter(function (f) { return f && f.name && Number(f.size) > 0; });
    if (arr.length < 2) return;
    /* Muse 2026-12-25 auto: 保留判据 2160p/真实宽高 > 本剧标题 > 体积（Subs.pickDedupeKeep） */
    var keep = Subs.pickDedupeKeep(arr, title) || arr[0];
    var dels = arr.filter(function (x) { return x.name !== keep.name; });
    if (!dels.length) return;
    var job = Promise.resolve().then(function () {
      return openlistPost(baseUrl, token, '/api/fs/remove', { dir: absDir, names: dels.map(function (x) { return x.name; }) }, 30000);
    }).then(function (rm) {
      var ok = rm && Number(rm.code) === 200;
      if (!ok) return { rm: rm, ok: false };
      /* 删后回读确认：保留份还在、被删份已消失，才算去重成功 */
      return Promise.resolve(openlistListDir(baseUrl, token, absDir)).then(function (d2) {
        var names2 = ((d2 && d2.data && d2.data.content) || []).map(function (x) { return str(x && x.name); });
        var confirmed = names2.indexOf(keep.name) >= 0
          && dels.every(function (x) { return names2.indexOf(x.name) < 0; });
        return { rm: rm, ok: confirmed, confirmed: confirmed };
      }).catch(function () { return { rm: rm, ok: false, confirmed: false }; });
    }).then(function (resD) {
      var ok = !!(resD && resD.ok);
      audit(ok ? 'SUB_DUP_EP_KEEP' : 'SUB_DUP_EP_KEEP_ERR',
        '同集多份（' + relDir + ' 第 ' + k + ' 集）：保留 ' + keep.name + '（' + Ledger.mb(keep.size)
        + 'MB），' + (ok ? '删除 ' : '删除失败 ') + dels.map(function (x) { return x.name + '(' + Ledger.mb(x.size) + 'MB)'; }).join('、'),
        { ep: Number(k), kept: keep.name, deleted: dels.map(function (x) { return x.name; }) });
      return { ep: Number(k), ok: ok, kept: keep.name, deleted: dels.map(function (x) { return x.name; }) };
    }).catch(function (eD) {
      audit('SUB_DUP_EP_KEEP_ERR', '同集多份清理异常（' + relDir + ' 第 ' + k + ' 集）：'
        + str(eD && eD.message).slice(0, 80), { ep: Number(k) });
      return { ep: Number(k), ok: false, error: str(eD && eD.message).slice(0, 80) };
    });
    tasks.push(job);
  });
  return Promise.all(tasks).then(function (rs) {
    return { ok: rs.every(function (x) { return !!x.ok; }), jobs: rs };
  });
}

/* v0.28.9 审计修复：对账端点也需要清理目标层的同集副本。
 * 只扫目标目录第一层视频；共享目录按 otherTitleKeys 排除他剧；壳目录不递归、不删。 */
function dedupeFlatDir(baseUrl, token, absDir, season, relDir, opts) {
  opts = opts || {};
  if (!absDir) return Promise.resolve({ ok: true, skipped: 'no-target-dir' });
  return Promise.resolve(openlistListDir(baseUrl, token, absDir)).then(function (d) {
    if (!d || d.code !== 200) return { ok: false, code: Number(d && d.code) || 0, message: str(d && d.message).slice(0, 100) };
    var content = (d.data && d.data.content) || [];
    if (!Array.isArray(content)) content = [];
    var filesByEp = {}, videoCount = 0, duplicateFiles = 0;
    content.forEach(function (c) {
      if (!c || !c.name || c.is_dir || !isReconVideo(c)) return;
      if (opts.excludeTitles && opts.excludeTitles.length) {
        var nk = normTitleKey(c.name);
        var hitOther = opts.excludeTitles.some(function (t) { return t && nk.indexOf(t) >= 0; });
        if (hitOther) return;
      }
      if (opts.title && /S\d{1,2}\s*E\d{1,4}/i.test(c.name) && /[\u4e00-\u9fff]/.test(c.name)) {
        var tKey = String(opts.title).replace(/[^\u4e00-\u9fff]/g, '');
        var hitTitle = false;
        for (var ti = 0; ti + 1 < tKey.length; ti++) {
          if (c.name.indexOf(tKey.slice(ti, ti + 2)) >= 0) { hitTitle = true; break; }
        }
        if (!hitTitle) return;
      }
      var e = episodeFromName(c.name, season, opts.seasonMap);
      if (e > 0) {
        videoCount++;
        (filesByEp[e] = filesByEp[e] || []).push({ name: String(c.name), size: Ledger.fileSizeBytes(c), width: Number(c.width) || 0, height: Number(c.height) || 0 });
      }
    });
    Object.keys(filesByEp).forEach(function (k) { duplicateFiles += Math.max(0, filesByEp[k].length - 1); });
    return Promise.resolve(dedupeEpisodeFiles(baseUrl, token, absDir, filesByEp, relDir, opts.title)).then(function (dr) {
      return { ok: !!(dr && dr.ok), fileCount: content.length, videoCount: videoCount,
        duplicateFiles: duplicateFiles, jobs: (dr && dr.jobs) || [] };
    });
  }).catch(function (e) {
    return { ok: false, error: str(e && e.message).slice(0, 100) };
  });
}
/* v0.28.7 7B：对账报错降噪。「目录还没建」是订阅首轮的正常状态，不是故障。
 * 旧版不分青红皂白记 SUB_REC_ERR，实测 72 条对账报错里 71 条都是它，真故障被淹掉。
 * 现在这种走 SUB_REC_IDLE，同一目录 6 小时只提示一次；超时/网络类真错误照旧记 ERR。 */
var SUB_REC_IDLE_PATH = path.join(DATA_DIR, 'subrec-idle.json');
var SUB_REC_IDLE_GAP_MS = 6 * 3600 * 1000;
var _subRecIdle = null;
function subRecIdleMap() {
  if (_subRecIdle) return _subRecIdle;
  try { _subRecIdle = JSON.parse(fs.readFileSync(SUB_REC_IDLE_PATH, 'utf8')) || {}; } catch (e) { _subRecIdle = {}; }
  return _subRecIdle;
}
function subRecIdleNotify(key, detail) {
  var m = subRecIdleMap();
  if (Date.now() - (Number(m[key]) || 0) < SUB_REC_IDLE_GAP_MS) return false;
  m[key] = Date.now();
  var cutoff = Date.now() - 7 * 86400000;   /* 顺手清掉 7 天没动过的键，别让这个文件也长成垃圾堆 */
  Object.keys(m).forEach(function (k) { if (Number(m[k]) < cutoff) delete m[k]; });
  try { ensureData(); fs.writeFileSync(SUB_REC_IDLE_PATH, JSON.stringify(m), 'utf8'); } catch (e) {}
  audit('SUB_REC_IDLE', detail, {});
  return true;
}

/* Muse 2026-12-25 landingfix: OpenList 115 目录缓存会漏刚转存文件且 refresh 不生效，
 * 对账时用 115 直连按路径逐级解析目录并合并条目，以真实盘面为准。 */
function pan115ListByPath(absPath) {
  var rel = String(absPath || '').replace(/^\/+/, '');
  if (rel.indexOf('115local/') === 0) rel = rel.slice('115local/'.length);
  else if (rel === '115local') rel = '';
  else return Promise.resolve(null);
  var cred = null;
  try { cred = credentialsMap()['115']; } catch (e) {}
  if (!cred) return Promise.resolve(null);
  var client = Pan115.createClient(cred, { listLimit: 500 });
  var parts = rel.split('/').filter(Boolean);
  var cid = '0';
  var chain = Promise.resolve();
  parts.forEach(function (part) {
    chain = chain.then(function () {
      if (cid === null) return null;
      return client.listItems(cid).then(function (items) {
        var hit = (items || []).filter(function (i) { return i.isDir && i.name === part; })[0];
        cid = hit ? String(hit.id) : null;
        return null;
      });
    });
  });
  return chain.then(function () {
    if (cid === null) return [];
    return client.listItems(cid).then(function (items) {
      return (items || []).map(function (i) {
        return { name: i.name, is_dir: !!i.isDir, size: Number(i.sizeBytes) || 0 };
      });
    });
  }).catch(function () { return null; });
}

function reconcileCollected(baseUrl, token, rootAbs, relDir, season, depth, excludeTitles, opts) {
  var abs = String(rootAbs || '').replace(/\/+$/, '') + '/' + String(relDir || '').replace(/^\/+/, '');
  /* refresh:true：对账必须看盘上此刻的真实文件，OpenList 目录缓存会漏刚转存的内容 */
  return Promise.all([Promise.resolve(openlistListDir(baseUrl, token, abs)).catch(function () { return null; }), pan115ListByPath(abs)]).then(function (pair) {
    var d = pair[0], direct115 = pair[1];
    if (direct115) {
      /* 115 直连可达时以直连为准：OpenList 缓存会保留已删目录的幽灵条目 */
      var merged = {}, order = [];
      direct115.forEach(function (c) {
        if (!c || !c.name) return;
        if (!merged[c.name]) { merged[c.name] = c; order.push(c.name); }
        else if ((Number(c.size) || 0) > (Number(merged[c.name].size) || 0)) merged[c.name] = c;
      });
      d = { code: 200, data: { content: order.map(function (n) { return merged[n]; }), total: order.length } };
    }
    if (!d || d.code !== 200) {
      /* v0.24.1（裁决8 约束1 配套）：目录还没建（方案 A 首轮）不是回读失败——
       * 必须判成「空账 0 集」，否则旧平铺账 146-165 会以「保留原账」名义赖着不走。
       * 只有超时/网络类错误才算失败。 */
      var msg = str(d && d.message);
      var code = Number(d && d.code);
      if (Ledger.isMissingDir(d)) {
        subRecIdleNotify('dir:' + abs, '对账目录还没建（首轮正常，不算故障）：' + str(relDir) + '；同一目录 6 小时内不再重复提示');
        return [];
      }
      audit('SUB_REC_ERR', '对账 listDir code=' + str(code) + ' msg=' + msg.slice(0, 60), {});
      throw new Error('listDir code=' + code + ' ' + msg.slice(0, 50));
    }
    var content = (d.data && d.data.content) || [];
    var eps = [], subdirs = [], sizeByEp = {}, maxEntry = { bytes: 0, name: '', ep: 0 };
    /* v0.27.68：同一集在 115 目录里出现多份（例：夸克刚好搬完、候补也落盘成功），
     * 只留体积最大的那份，其余的删掉（Libin 口径）。只在巡检/落盘后的回读里做，只读接口不做。 */
    var filesByEp = {};
    (Array.isArray(content) ? content : []).forEach(function (c) {
      if (!c || !c.name) return;
      if (c.is_dir) subdirs.push(c.name);
      else {
        if (!isReconVideo(c)) return;
        if (excludeTitles && excludeTitles.length) {
          var nk = normTitleKey(c.name);
          var hitOther = excludeTitles.some(function (t) { return t && nk.indexOf(t) >= 0; });
          if (hitOther) { audit('SUB_REC_OTHER', '对账跳过他剧文件: ' + c.name, {}); return; }
        }
        /* v0.27.70：合包会把别的剧的单集丢进本剧目录（实测「一念永恒186+遮天191」
           让 遮天.2023.S01E191.mp4 落在一念永恒目录里，账本凭空多出第 191 集）。
           文件名本身带 SxxExx 且带中文剧名时，必须与本订阅剧名有连续两字重合，
           否则一律不计数（不删文件，只不当成本剧的集）。 */
        if (opts && opts.title && Subs.latinTitleMismatch(c.name, [opts.title].concat(opts.aliases || []))) {
          audit('SUB_REC_OTHER', '对账跳过别剧文件（英文剧名不符）: ' + c.name, {}); return;
        }
        if (opts && opts.title && /S\d{1,2}\s*E\d{1,4}/i.test(c.name) && /[\u4e00-\u9fff]/.test(c.name)) {
          var tKey = String(opts.title).replace(/[^\u4e00-\u9fff]/g, '');
          var hitTitle = false;
          for (var ti = 0; ti + 1 < tKey.length; ti++) {
            if (c.name.indexOf(tKey.slice(ti, ti + 2)) >= 0) { hitTitle = true; break; }
          }
          if (!hitTitle) { audit('SUB_REC_OTHER', '对账跳过别剧文件（剧名不符）: ' + c.name, {}); return; }
        }
        var e = episodeFromName(c.name, season, opts && opts.seasonMap);
        if (e > 0) {
          eps.push(e);
          var szF = Ledger.fileSizeBytes(c);
          (filesByEp[e] = filesByEp[e] || []).push({ name: String(c.name), size: szF, width: Number(c.width) || 0, height: Number(c.height) || 0 });
          /* v0.24.3：同集多版本留最大的一份做体积代表（去重时按集号，见下方 uniq） */
          if (szF > (sizeByEp[e] || 0)) sizeByEp[e] = szF;
          if (szF > (maxEntry.bytes || 0)) maxEntry = { bytes: szF, name: c.name, ep: e };
        }
        /* v0.24.0（裁决8 约束4）：子目录里能看出是视频但认不出集号的，标「归属不明」记审计，
         * 不进 collected——异常可见，但不污染账本。 */
        else audit('SUB_REC_AMBIGUOUS', '对账归属不明（无集号，未计入）: ' + c.name, {});
      }
    });
    /* Muse 2026-12-25 auto: 去重 await 并入回读结论，不再即发即忘；
     * QQ 刚落盘轮次只标记 pendingDedupe，下一轮元数据对账自动清（绝不删唯一副本：
     * dedupe 本身只在同集>=2份时删确认重复份并回读确认保留份）。 */
    var dupEpsNow = Object.keys(filesByEp).filter(function (k) { return filesByEp[k].length > 1; }).map(Number);
    var dedupeP = Promise.resolve(null);
    if (opts && opts.dedupe && dupEpsNow.length && opts.deferDedupe) {
      audit('SUB_DUP_DEFER', '同集多份待去重（QQ 落盘轮次延后）：' + relDir + ' 第 ' + dupEpsNow.join(',') + ' 集，下一轮自动清', { id: opts.subId || '' });
      if (opts.subId) {
        dedupeP = mutateState(function (stD) {
          var curD = (stD.subscriptions || []).filter(function (x) { return x.id === opts.subId; })[0];
          if (curD) curD.pendingDedupe = { at: now(), episodes: dupEpsNow, dir: relDir };
          return null;
        }).catch(function () { return null; });
      }
    } else if (opts && opts.dedupe && dupEpsNow.length) {
      dedupeP = dedupeEpisodeFiles(baseUrl, token, abs, filesByEp, relDir, str(opts.title))
        .then(function (dr) {
          if (dr && dr.ok && opts.subId) {
            return mutateState(function (stD2) {
              var curD2 = (stD2.subscriptions || []).filter(function (x) { return x.id === opts.subId; })[0];
              if (curD2 && curD2.pendingDedupe) delete curD2.pendingDedupe;
              return dr;
            }).catch(function () { return dr; });
          }
          return dr;
        }).catch(function () { return null; });
    }
    return dedupeP.then(function () {
    var uniq = Ledger.dedupeNumbers(eps);
    if (!uniq.length && subdirs.length && (depth || 0) > 0) {
      /* 整包转存进来的目录再钻一层（最多三层，防深爬） */
      return Promise.all(subdirs.slice(0, 6).map(function (d2) {
        return reconcileCollected(baseUrl, token, abs, d2, season, (depth || 0) - 1, excludeTitles, opts);
      })).then(function (lists) {
        var all = lists.filter(Boolean).reduce(function (a, b) { return a.concat(b); }, []);
        return all.filter(function (x, i) { return all.indexOf(x) === i; });
      }).catch(function () { return null; });
    }
    /* v0.24.3（裁决12 钉死#1）：把「实收几集、每集多大」写进审计，
     * 让「≥50MB + 按集号去重」这条口径可自证，而不是靠人回忆。 */
    if (uniq.length) {
      var sizes = uniq.map(function (e) { return sizeByEp[e] || 0; });
      var sum = Ledger.sizeSummary(sizes);
      if (sum) {
        audit('SUB_REC_SIZE', '对账体积 ' + relDir + '：' + sum.count + ' 集，单集最小 '
          + Ledger.mb(sum.minBytes) + 'MB / 中位 ' + Ledger.mb(sum.medianBytes) + 'MB / 最大 '
          + Ledger.mb(sum.maxBytes) + 'MB；最大样例 ' + maxEntry.name + '（第 ' + maxEntry.ep + ' 集，'
          + Ledger.mb(maxEntry.bytes) + 'MB）', {});
      }
    }
    return uniq;
    });
  }).catch(function () { return null; }); /* null = 回读失败，调用方保留原账 */
}
function executionById(xid) {
  var list = loadState().executions || [];
  for (var i = 0; i < list.length; i++) if (list[i].id === xid) return list[i];
  return null;
}
function upsertExecution(rec) {
  var st = loadState();
  if (!Array.isArray(st.executions)) st.executions = [];
  var found = false;
  for (var i = 0; i < st.executions.length; i++) {
    if (st.executions[i].id === rec.id) { st.executions[i] = rec; found = true; break; }
  }
  if (!found) st.executions.unshift(rec);
  if (st.executions.length > 50) st.executions.length = 50;
  saveState(st);
}

/* v0.24.0（裁决8 约束1）：目标目录第一层平铺盘点。30s 缓存按「盘+目录+季」分键，
 * 不能再用全局单槽缓存，否则同一次刷新里第二条订阅会拿到第一条的结果。 */
var _legacyCache = { at: 0, key: '', val: null };
function legacyFlatFor(sub) {
  var target = '';
  try { target = str(Subs.renderTarget(sub, 1)); } catch (e) { target = str(sub && sub.principalDir); }
  var parent = target.replace(/\/+$/, '');
  if (!parent) return Promise.resolve(null);
  var oL = openlistConfig(loadState().config);
  var sink = str(sub.principalSink) || '115';
  var root = (sink === '115' && str(oL.verify115)) ? str(oL.verify115) : oL.paths[sink];
  if (!root) return Promise.resolve(null);
  var cacheKey = sink + '|' + parent + '|s' + (Number(sub && sub.season) || 1);
  if (_legacyCache.val && _legacyCache.key === cacheKey && Date.now() - _legacyCache.at < 30000) return Promise.resolve(_legacyCache.val);
  return Promise.resolve(openlistListDir(oL.baseUrl, oL.token, root.replace(/\/+$/, '') + '/' + parent)).then(function (d) {
    if (!d || d.code !== 200) return null;
    var content = (d.data && d.data.content) || [];
    var files = (Array.isArray(content) ? content : []).filter(function (c) {
      return c && c.name && !c.is_dir && isReconVideo(c);
    });
    var eps = [], total = 0, epCount = {};
    files.forEach(function (c) {
      var e = episodeFromName(c.name, sub.season, sub.seasonMap);
      if (e > 0) { eps.push(e); epCount[e] = (epCount[e] || 0) + 1; }
      total += Number(c.size) || 0;
    });
    eps = eps.filter(function (x, i) { return eps.indexOf(x) === i; }).sort(function (a, b) { return a - b; });
    var dupCount = 0;
    Object.keys(epCount).forEach(function (k) { dupCount += Math.max(0, (epCount[k] || 0) - 1); });
    var val = {
      dir: parent, count: files.length, totalGB: Math.round(total / 1073741824 * 10) / 10,
      episodes: eps.slice(0, 50), sample: files.slice(0, 5).map(function (c) { return c.name; }),
      uniqueEpisodeCount: eps.length,
      duplicateFileCount: dupCount,
      note: '目标目录第一层平铺视频（只读盘点；能识别集号的会计入 collected，同集多份按集号合并展示）'
    };
    _legacyCache = { at: Date.now(), key: cacheKey, val: val };
    return val;
  }).catch(function () { return null; });
}

function route(req, res, u, p) {
  var method = req.method;

  /* ---- 静态 ----
   * 主界面是「找片」页：打个片名 → 候选 → 一键落盘。
   * 老的演示页挪到 /about，服务端控制台仍在 /console。
   * 文件缺失时自动回落，升级过程中也不会白屏。 */
  function serveHtml(name, fallback) {
    var f = path.join(ROOT, name);
    if (!fs.existsSync(f)) f = path.join(ROOT, fallback || 'index.html');
    if (!fs.existsSync(f)) return html(res, 404, '<h1>' + name + ' 缺失</h1>');
    return html(res, 200, fs.readFileSync(f, 'utf8'));
  }
  if (p === '/' || p === '/index.html' || p === '/app') return serveHtml('app.html');
  if (p === '/settings' || p === '/settings.html') return serveHtml('settings.html');
  if (p === '/about') return serveHtml('index.html');
  if (p === '/console') return html(res, 200, consoleHtml());

  /* ---- API ---- */
  /* v0.28.9：旧 /api/sys/cat 临时诊断端点已移除，避免留下任意文件读取面。 */
  /* v0.21.6 NapCat 扫码登录二维码中转：读挂载的 napcat cache qrcode.png 返回二进制 PNG。
   * 只读、只出图片、不带任何敏感信息，公网免口令（方便用户外网扫码登录 QQ）。 */
  if (p === '/api/napcat-qr.png' && method === 'GET') {
    var qrPngPath = '/app/napcat_cache/qrcode.png';
    try {
      var qrBuf = fs.readFileSync(qrPngPath);
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': qrBuf.length,
        'Cache-Control': 'no-store'
      });
      return res.end(qrBuf);
    } catch (e) {
      return json(res, 404, { error: '二维码尚未生成，请稍后刷新' });
    }
  }
  if (p === '/napcat-qr' || p === '/napcat-qr.html') {
    return html(res, 200, napcatQrHtml());
  }
  /* v0.22.7 QQ（NapCat）连接状态：主动调 OneBot get_status / get_login_info，设置页展示用。
   * v0.27.47：OneBot 端口不通时不再只回 socket hang up，而是继续问 WebUI 要真实登录态，
   * 让页面能区分「QQ 掉线」和「端口没监听」。 */
  if (p === '/api/napcat/status' && method === 'GET') {
    return napcatStatus().then(function (r) {
      return napcatLoginState().then(function (lg) {
        var online = !!r.online || lg.loggedIn === true;
        return json(res, 200, {
          ok: true,
          status: Object.assign({}, r, {
            deep: lg,
            login: lg.loggedIn,
            error: r.reachable ? '' : (lg.loggedIn === false ? 'QQ 未登录（NapCat 在等扫码/快捷登录）' : str(r.error))
          })
        });
      });
    }).catch(function (e) {
      return json(res, 200, { ok: false, status: { reachable: false, error: str(e && e.message || e) } });
    });
  }
  /* ---------------- v0.27.47 QQ 登录入口（首页状态条点开） ----------------
   * state：登录态 + 收消息通道 + 入箱新鲜度；qr：扫码二维码原文（前端画图）；
   * quick-login：用 NapCat 本地缓存的账号一键登录，登完再回查状态。全部有审计留痕。 */
  if (p === '/api/qq/state' && method === 'GET') {
    return qqLoginSnapshot().then(function (s) { return json(res, 200, s); })
      .catch(function (e) { return json(res, 200, { ok: false, error: str((e && e.message) || e) }); });
  }
  if (p === '/api/qq/qr' && method === 'GET') {
    var forceQr = u.searchParams.get('force') === '1';
    return napcatQrCode(forceQr).then(function (q) {
      audit('QQ_QR', '生成 QQ 登录二维码（' + (forceQr ? '手动刷新' : '缓存/自动') + '）', {});
      return json(res, 200, { ok: true, qrcode: q.url, at: new Date(q.at).toISOString() });
    }).catch(function (e) {
      var qm = str((e && e.message) || e);
      return json(res, 200, { ok: false, error: /is\s*logined/i.test(qm) ? '已经是登录状态，不用再扫码' : qm });
    });
  }
  if (p === '/api/qq/quick-login' && method === 'POST') {
    return readBody(req).then(function (b) {
      var uin = str(b && b.uin).replace(/[^0-9]/g, '');
      if (!uin) return json(res, 400, { ok: false, error: '缺少 uin' });
      var t0 = Date.now();
      return napcatWebuiApi('/api/QQLogin/SetQuickLogin', { uin: uin }).then(function () {
        /* WebUI 可能残留已登录状态，成功必须等到 OneBot 真正恢复在线。 */
        return qqWaitForReceive(11, 1500).then(function (ob) {
          audit('QQ_LOGIN', '快捷登录 QQ ' + uin + '：' + (ob.online ? '接收端已恢复在线' : '接收端仍未上线，需要重新扫码或检查 NapCat')
            + '（' + Math.round((Date.now() - t0) / 1000) + 's，来源 ' + clientIp(req) + '）', { uin: uin, ok: !!ob.online });
          return qqLoginSnapshot().then(function (s) {
            return json(res, 200, Object.assign({}, s, { ok: !!s.onebot.online, uin: uin,
              error: s.onebot.online ? '' : 'QQ 接收端仍未上线，请重新扫码或检查 NapCat' }));
          });
        });
      }).catch(function (e) {
      var em = str((e && e.message) || e);
      /* QQ Is Logined 只说明登录标志存在；接收端离线时不能回报成功。 */
      if (/is\s*logined/i.test(em)) {
        return qqWaitForReceive(4, 1500).then(function () { return qqLoginSnapshot(); }).then(function (s) {
          var ready = !!s.onebot.online;
          audit('QQ_LOGIN', '快捷登录 QQ ' + uin + '：登录标志已存在，' + (ready ? '接收端在线' : '接收端未恢复'), { uin: uin, ok: ready });
          return json(res, 200, Object.assign({}, s, { ok: ready,
            note: ready ? 'QQ 接收端已经在线' : '',
            error: ready ? '' : 'NapCat 保留登录标志，但 QQ 接收端离线；请重新扫码或检查 NapCat' }));
        });
      }
      return json(res, 200, { ok: false, error: em });
    });
    });
  }
  /* 二维码渲染库（NapCat 自带的 qrcode 库中转；公网也能用，不依赖 6099 直连） */
  if (p === '/qq-qrlib.js' && method === 'GET') {
    try {
      var qlBuf = fs.readFileSync(path.join(__dirname, 'qq-qrlib.js'));
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=604800' });
      return res.end(qlBuf);
    } catch (e) {
      return json(res, 404, { ok: false, error: '二维码库缺失' });
    }
  }

  /* ---------------- v0.21.8 NapCat 群消息上报入口（QQ 群 → 影契待办） ----------------
   * 只接受内网来源（NapCat 从 docker 网关推过来），公网来源一律 403。
   * 只收 message 事件；非链接消息直接丢弃，不落盘。 */
  if (p === '/api/napcat/event' && method === 'POST') {
    if (!isPrivateIp(clientIp(req))) return json(res, 403, { ok: false, error: '仅接受内网推送' });
    return readBody(req).then(function (ev) {
      qqReceiveRecord(ev);
      if (str(ev && ev.post_type) !== 'message') return json(res, 200, { ok: true, ignored: 'non-message' });
      var text = napcatMessageText(ev);
      var links = napcatExtractLinks(text);
      qqReceiveRecord(ev, links.length);
      if (!links.length) return json(res, 200, { ok: true, ignored: 'no-link' });
      var pass = napcatPasscode(text);
      var recent = napcatInboxRead(400);
      var t0 = Date.now(), added = 0, dups = 0;
      links.forEach(function (lk) {
        var dup = recent.some(function (r) {
          return r && r.url === lk.url &&
            (t0 - new Date(r.t || 0).getTime()) < NAPCAT_DUP_HOURS * 3600000;
        });
        if (dup) { dups++; return; }
        var hint = napcatLinkHint(text, lk.url);
        napcatInboxAppend({
          id: 'nc' + t0.toString(36) + Math.random().toString(36).slice(2, 6),
          url: lk.url, kind: lk.kind, passcode: pass,
          title: qqTitleFromText(hint || text), hint: hint,
          t: now(), src: 'qq'
        });
        added++;
      });
      if (added) audit('NAPCAT_IN', 'QQ 群消息入库 ' + added + ' 条链接', { dups: dups });
      if (added) {
        /* v0.27.71（Libin 口径）：QQ 是最高触发优先级——消息入库后立刻筛查订阅，
         * 命中缺集就直接拿，不等 10 分钟快查、60 分钟慢查或搜索倒计时。
         * 一部剧都不命中就只入库，不白跑一轮。 */
        var qqHitIds = qqMatchSubs(text);
        if (qqHitIds.length) {
          audit('SUB_QQ_TRIGGER', 'QQ 群消息命中 ' + qqHitIds.length + ' 部订阅（'
            + qqHitIds.slice(0, 4).join(',') + '），立即进入补集，不等快查/慢查倒计时',
            { links: added });
          setTimeout(function () {
            runSubscriptionSweep({ trigger: 'qq-event', onlyIds: qqHitIds }).then(function (rep) {
              if (rep && rep.queued) {
                audit('SUB_QQ_RESULT', 'QQ 触发已排队（巡检正在跑）：结束后自动补跑这 ' + qqHitIds.length + ' 部',
                  {});
                return;
              }
              audit('SUB_QQ_RESULT', 'QQ 触发补集完成：检查 ' + (rep && rep.total || 0)
                + ' 部，落盘 ' + (rep && rep.saved || 0) + '，新增 ' + (rep && rep.new || 0)
                + '，失败 ' + (rep && rep.failed || 0), {});
            }).catch(function (e) {
              audit('SUB_QQ_ERR', 'QQ 触发补集失败：' + str(e && e.message || e).slice(0, 140), {});
            });
          }, 0);
        }
      }
      return json(res, 200, { ok: true, added: added, dups: dups, matched: qqMatchSubs(text).length });
    }).catch(function (e) { return json(res, 500, { ok: false, error: str(e && e.message || e) }); });
  }
  if (p === '/api/napcat/inbox' && method === 'GET') {
    var limN = parseInt(u.searchParams.get('limit') || '200', 10);
    var itemsN = napcatInboxRead(isFinite(limN) ? limN : 200);
    return json(res, 200, { ok: true, count: itemsN.length, items: itemsN });
  }
  if (p === '/napcat-inbox' || p === '/napcat-inbox.html') {
    return html(res, 200, napcatInboxHtml());
  }
  /* v0.27.44：资源源健康（首页状态条用）。站点每天探一次、结果缓存；QQ 按入箱时间戳判活。
   * v0.27.47：QQ 判活再加一层真实登录态——NapCat 掉线时入箱时间戳还会「看着正常」，
   * 只按时间戳会骗人；这里把 loggedIn 一起返回，前端优先按登录态说话。 */
  if (p === '/api/sources/health' && method === 'GET') {
    var shH = siteHealthMerged();
    var qqH = qqHealthSnapshot();
    var itemsH = shH.items || [];
    var badH = itemsH.filter(function (x) { return x.ok === false; });
    var toH = itemsH.filter(function (x) { return x.ok === null; });
    return qqLoginSnapshot().then(function (qs) {
      var qqOut = Object.assign({}, qqH, {
        loggedIn: qs.loggedIn, loginLevel: qs.level, loginSummary: qs.summary,
        nickname: qs.onebot.nickname, userId: qs.onebot.userId, onebot: qs.onebot
      });
      if (!qs.loggedIn) qqOut.state = 'down';
      return json(res, 200, {
        ok: true, checkedAt: shH.at, keyword: shH.keyword || SITE_PROBE_KEYWORD,
        siteTotal: itemsH.length, siteBad: badH.length, siteTimeout: toH.length, sites: itemsH,
        qq: qqOut, stale: (Date.now() - (Date.parse(shH.at) || 0)) > SITE_PROBE_EVERY_MS * 1.5
      });
    }).catch(function () {
      return json(res, 200, {
        ok: true, checkedAt: shH.at, keyword: shH.keyword || SITE_PROBE_KEYWORD,
        siteTotal: itemsH.length, siteBad: badH.length, siteTimeout: toH.length, sites: itemsH,
        qq: qqH, stale: true
      });
    });
  }
  /* 手动重探（设置页/调试用）：强制跑一轮，最多几分钟 */
  if (p === '/api/sources/health' && method === 'POST') {
    return runSiteProbeOnce(true).then(function (h) {
      return qqLoginSnapshot().then(function (qs) {
        var qqH2 = Object.assign({}, qqHealthSnapshot(), {
          loggedIn: qs.loggedIn, loginLevel: qs.level, loginSummary: qs.summary,
          nickname: qs.onebot.nickname, userId: qs.onebot.userId, onebot: qs.onebot
        });
        if (!qs.loggedIn) qqH2.state = 'down';
        return json(res, 200, {
          ok: true, checkedAt: h.at, keyword: h.keyword,
          siteTotal: (h.items || []).length,
          siteBad: (h.items || []).filter(function (x) { return x.ok === false; }).length,
          siteTimeout: (h.items || []).filter(function (x) { return x.ok === null; }).length,
          sites: h.items, qq: qqH2
        });
      });
    }).catch(function (e) { return json(res, 500, { ok: false, error: str((e && e.message) || e) }); });
  }
  /* v0.22.11 海报代理：手机端直连 image.tmdb.org 会被断（ECONNRESET），
     统一经 NAS 上的本地代理（默认 127.0.0.1:7890）取图并在内存缓存。
     只放行 image.tmdb.org 的合规路径，避免被当成通用代理（SSRF）。 */
  if (p.indexOf('/api/img') === 0 && method === 'GET') {
    var uImg = u.searchParams.get('u') || '';
    if (!uImg) return json(res, 400, { ok: false, error: '缺 u 参数' });
    if (!/^https:\/\/image\.tmdb\.org\/t\/p\/[A-Za-z0-9_\/.\-]+$/.test(uImg)) {
      return json(res, 403, { ok: false, error: '只允许 image.tmdb.org 的图片路径' });
    }
    if (!IMG_CACHE.has(uImg) && IMG_CACHE.size > 300) IMG_CACHE.clear();
    return proxyImage(uImg, res);
  }
  if (p === '/api/health') {
    return json(res, 200, {
      ok: true, app: '影契 cine-contract', version: VERSION,
      node: process.version, port: PORT,
      executor: 'OpenList',
      uptimeSec: Math.floor((Date.now() - STARTED) / 1000),
      time: now(), auth: authMode(), tokenConfigured: !!adminToken(),
      wanted: wantedCounts(),
      libraryWatch: LIBRARY_WATCH_STATUS,
      executorLoaded: !!Executor,
      l3: (function () {
        var s = loadState();
        return {
          enabled: s.config.CINE_L3_ENABLED === '1',
          tokenConfigured: !!adminToken(),
          executions: (s.executions || []).length,
          note: '真实下发需开启 L3 开关 + 管理口令 + confirm:true；'
            + '只有 /api/fs/get 回读到目标文件才标 verified。'
        };
      })(),
      dataDir: DATA_DIR, dataWritable: (function () {
        try { ensureData(); fs.accessSync(DATA_DIR, fs.constants.W_OK); return true; } catch (e) { return false; }
      })(),
      engineLoaded: !!Engine, demoLoaded: !!Demo, openListLoaded: !!OpenList,
      notesLoaded: !!Notes, notifyLoaded: !!Notify, patrolLoaded: !!Patrol,
      prefilterLoaded: !!Prefilter,
      prefilter: (function () { var s = loadState(); return {
        enabled: s.config.CINE_PREFILTER_ENABLED !== '0', version: Prefilter.VERSION,
        rules: Prefilter.RULES.length
      }; })(),
      tasks: (function () { var s = loadState(); return s.tasks.length; })(),
      runs: (function () { var s = loadState(); return s.runs.length; })(),
      notes: (function () { var s = loadState(); return Object.keys(s.notes || {}).length; })(),
      channels: Notify.channelList().length,
      /* v0.11.0：真实召回 + 网盘凭据现状（只回摘要，绝不含凭据本体） */
      recall: {
        pansouUrl: pansouUrl(loadState().config || {}),
        supportedSources: Pansou.SOURCES,
        labels: Pansou.SOURCE_LABELS
      },
      credentials: credentialStore().summaries(),
      save: Object.assign({
        version: Save.VERSION,
        targetDir: saveTargetDir(loadState()),
        targetDirExplicit: !!str((loadState().saveConfig || {}).targetDir)
      }, Save.describeSinks(credentialsMap())),
      logins: (function () { try { return loginService().sessionCount(); } catch (e) { return 0; } })(),
      /* Muse 2026-12-25 二期：备份/冷却状态（无密钥） */
      phase2: (function () {
        var cdH = pan115CooldownCheck();
        return {
          stateBackupLastAt: LAST_STATE_BACKUP.at ? new Date(LAST_STATE_BACKUP.at).toISOString() : '',
          pan115Cooldown: cdH ? { active: true, code: cdH.code, until: new Date(cdH.until).toISOString() } : { active: false }
        };
      })(),
      patrol: (function () { var s = loadState(); var v = Patrol.validate(s.patrol); return {
        enabled: v.cfg.enabled, channel: v.cfg.notify.channel,
        sweepTimes: v.cfg.dailySweepTimes, running: !!PATROL_TIMER && PATROL_TIMER.running()
      }; })()
    });
  }
  if (p === '/api/state') return json(res, 200, redactState(loadState()));
  /* Muse 2026-12-25 二期：统一待办收件箱（只读聚合，不改各队列处置逻辑）。
   * 聚合 qualityPending/hiresPending/wanted 待识别/relay failed（近14天去重）/
   * jobs interrupted·stalled/requeue 放弃，按等待时长降序。暴露面与 /api/state 一致，
   * 不含密钥字段（不回 url/凭据，只给类型/剧名/集号/年龄/处置入口）。 */
  if (p === '/api/inbox' && method === 'GET') {
    var inbox = Resilience.buildInbox({ state: loadState(), jobs: Jobs.list(200), now: Date.now() });
    var cdNow = pan115CooldownCheck();
    return json(res, 200, {
      ok: true, generatedAt: inbox.generatedAt, total: inbox.total,
      counts: inbox.counts, items: inbox.items,
      pan115Cooldown: cdNow ? { active: true, code: cdNow.code, until: new Date(cdNow.until).toISOString() } : { active: false }
    });
  }
  if (p === '/api/adapters') return json(res, 200, configSummary(loadState().config));
  if (p === '/api/openlist/matrix') {
    return json(res, 200, {
      decidedBy: 'OpenList',
      note: 'v0.31.14 三步取源链（阿里已撤除）：① 115 直源 → ② 磁力离线（卡 99% 停滞检测、不死等）→ '
        + '③ 全部 MISS 才夸克 download→upload 兜底（剧集自动 / 影片默认不走，forceRelay 才强制）。'
        + '3 类候选并发备料，取源按 1→2→3 依次判定。底层秒传/上传方式仍由 OpenList 判定。',
      policy: { chain: ['115', 'magnet', 'quark'],
        quarkTransfer: 'download-upload-fallback', relayGate: 'content-type', twoStage: true },
      fourStep: {
        searchStop: 'first-hit-wins', concurrentSourcing: true,
        contentType: { series: 'auto-relay', movie: 'hold-unless-forceRelay' },
        magnetStall: { stallPercent: 99, stallTimeoutSec: 1800 }
      },
      matrix: OpenList.TRANSFER_MATRIX,
      sources: [
        'https://doc.oplist.org/guide/advanced/rapid_upload',
        'https://docs.oplist.org/seeds/rapid-upload'
      ]
    });
  }
  if (p === '/api/openlist/test' && method === 'POST') {
    return readBody(req).then(function (b) {
      var cfg = Object.assign({}, loadState().config, (b && b.config) || {});
      return realProbe(cfg).then(function (probe) {
        audit('OPENLIST_PROBE', '连接测试：' + (probe.service.reachable ? '服务可达' : '不可达'),
          { baseUrl: probe.baseUrl, tokenPresent: probe.tokenPresent });
        return json(res, 200, { probe: probe, summary: configSummary(cfg) });
      });
    });
  }
  /* ==================== v0.11.0 · 真实召回（盘搜四源） ====================
   * 用 GET 而不是 POST：这是纯读操作，而且主应用（单文件、不带管理口令）也要能搜。
   * 写操作才需要 Bearer，召回不该逼用户先配口令。 */
  if (p === '/api/recall' && method === 'GET') {
    return recallAll(Object.assign({
      kw: u.searchParams.get('kw') || '',
      year: u.searchParams.get('year') || '',
      ui: u.searchParams.get('ui') || 'smart',
      brands: u.searchParams.get('brands') || '',
      minGB: u.searchParams.get('minGB') || '',
      maxGB: u.searchParams.get('maxGB') || '',
      res: u.searchParams.get('res') || '',
      limit: u.searchParams.get('limit') || '',
      waitSites: u.searchParams.get('waitSites') === '1',
      /* v0.29.17：前端手动搜索（waitSites=1）默认只等 HTTP_SITE_BUDGET_MS，避免整个请求超过
         FN Connect 中继的超时线；后台站点搜索不受影响，跑完写缓存供补拉命中。 */
      siteBudgetMs: u.searchParams.get('siteBudgetMs') || (u.searchParams.get('waitSites') === '1' ? String(HTTP_SITE_BUDGET_MS) : ''),   /* v0.23.4 P3：调试直调也能透传站点预算 */
      withQQ: u.searchParams.get('noQQ') !== '1',   /* v0.27.37：罗盘默认吃 QQ 群已入库资源，noQQ=1 可关 */
      /* v0.31.0（Libin 口径）：按类型分通道 + 手动模式 + 海搜独立列 */
      withHaisou: u.searchParams.get('haisou') === '1'
    }, recallApiPolicyParams(u.searchParams))).then(function (result) { return json(res, 200, result); });
  }
  if (p === '/api/recall/snapshots' && method === 'GET') {
    var stRS = loadState();
    var limRS = Math.min(30, Math.max(1, Number(u.searchParams.get('limit')) || 10));
    return json(res, 200, { ok: true, items: (stRS.recallSnapshots || []).slice(0, limRS) });
  }
  if (p === '/api/recall/sources') {
    var cfgR = loadState().config || {};
    var baseR = pansouUrl(cfgR).replace(/\/+$/, '');
    var ctrlR = new AbortController();
    var tR = setTimeout(function () { ctrlR.abort(); }, 6000);
    return fetch(baseR + '/api/health', { signal: ctrlR.signal }).then(function (r) {
      clearTimeout(tR);
      return r.text().then(function (text) {
        var info = null;
        try { info = JSON.parse(text); } catch (e) {}
        return json(res, 200, {
          ok: r.ok, url: baseR, httpStatus: r.status,
          channels: (info && info.channels || []).slice(0, 20),
          channelsTotal: (info && info.channels || []).length,
          supported: Pansou.SOURCES,
          labels: Pansou.SOURCE_LABELS,
          note: '只取三源：夸克 / 磁力链接 / 115（阿里云盘 2026-12-15 已撤除）。其余来源在归一化时丢弃并计数。'
        });
      });
    }).catch(function (err) {
      clearTimeout(tR);
      return json(res, 200, { ok: false, url: baseR, error: String((err && err.message) || err) });
    });
  }

  /* ==================== v0.11.0 · 网盘扫码登录 ====================
   * 三段式：start 出码 → poll 轮询（确认的那一次当场兑换并落库）→ probe 自检读盘。
   * 凭据只落服务端 data/credentials.json（0600），任何 GET 都只回打码摘要。 */
  /* v0.21.1：115 离线任务列表（磁力下发后的实证回读） */
  if (p === '/api/offline' && method === 'GET') {
    var cred115 = credentialsMap()['115'];
    if (!cred115) return json(res, 200, { ok: false, error: '未登录 115（先扫码）' });
    return Pan115.createClient(cred115).listOfflineTasks()
      .then(function (tasks) {
        return json(res, 200, { ok: true, count: tasks.length, tasks: tasks.slice(0, 30) });
      })
      .catch(function (e) {
        return json(res, 200, { ok: false, error: String(e && e.message || e).slice(0, 200) });
      });
  }
  if (p === '/api/credentials' && method === 'GET') {
    return json(res, 200, { credentials: credentialStore().summaries(), file: 'data/credentials.json（仅服务端，0600）' });
  }
  var credMatch = /^\/api\/credentials\/([a-z0-9]+)(\/(test|cookie))?\/?$/.exec(p);
  if (credMatch) {
    var brandC = credMatch[1];
    var actionC = credMatch[3] || '';
    if (credMatch[2] === '' && method === 'DELETE') {
      var removed = credentialStore().remove(brandC);
      audit('CRED_DELETE', '解除授权：' + brandC);
      return json(res, 200, { ok: true, removed: removed, summary: credentialStore().summary(brandC) });
    }
    if (actionC === 'test' && method === 'POST') {
      return loginService().probe(brandC).then(function (result) {
        audit('CRED_PROBE', '网盘自检：' + brandC + ' → ' + (result.ok ? 'OK' : '失败'),
          { detail: result.detail, count: result.count || 0 });
        return json(res, 200, { brand: brandC, probe: result, summary: credentialStore().summary(brandC) });
      });
    }
    if (actionC === 'cookie' && method === 'POST') {
      return readBody(req).then(function (b) {
        return loginService().setCookie(brandC, b && b.cookie).then(function (r) {
          audit('CRED_COOKIE', '粘贴 cookie：' + brandC, { ok: r.ok });
          return json(res, r.ok ? 200 : 400, r);
        });
      });
    }
    return json(res, 404, { error: '未知的凭据操作：' + p });
  }
  var loginMatch = /^\/api\/login\/([a-z0-9]+)\/(start|poll|qr\.svg)\/?$/.exec(p);
  if (loginMatch) {
    var brandL = loginMatch[1];
    var actionL = loginMatch[2];
    if (actionL === 'start' && method === 'POST') {
      return loginService().start(brandL).then(function (session) {
        audit('LOGIN_START', '生成扫码会话：' + brandL);
        return json(res, 200, { ok: true, session: session, existing: credentialStore().summary(brandL) });
      }).catch(function (err) {
        return json(res, 502, { ok: false, error: String((err && err.message) || err), code: (err && err.code) || '' });
      });
    }
    if (actionL === 'poll' && method === 'POST') {
      return readBody(req).then(function (b) {
        return loginService().poll(brandL, String((b && b.sid) || '')).then(function (result) {
          if (result.status === 'confirmed') audit('LOGIN_CONFIRMED', '扫码登录成功：' + brandL);
          return json(res, 200, result);
        });
      }).catch(function (err) {
        return json(res, 502, { ok: false, status: 'error', error: String((err && err.message) || err), code: (err && err.code) || '' });
      });
    }
    if (actionL === 'qr.svg') {
      var svg = loginService().qrSvg(u.searchParams.get('sid') || '');
      if (!svg) return json(res, 404, { error: '扫码会话不存在或已过期' });
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(svg)
      });
      return res.end(svg);
    }
  }

  /* ==================== v0.12.0 · 四路落盘 ====================
* 115 分享链直存 115；磁力进 115 离线；夸克只在自己账号登录时兜底（阿里已撤除）。
   * 所有写操作都走全局 Bearer 鉴权；凭据只从服务端凭据库取，不接收前端传入。 */
  /* ---- 链接有效性预检（v0.14.0）----
   * POST /api/linkcheck { items:[{url,passcode}] } 或 { urls:[...] }
   * GET  /api/linkcheck?url=...&passcode=...
   * valid:true 活 / false 死 / null 无法判断（磁力、网络异常）
   * 判据全部来自平台明文响应，不做启发式猜测。 */
  if (p === '/api/linkcheck' && method === 'GET') {
    var qUrl = u.searchParams.get('url') || '';
    if (!qUrl) return json(res, 400, { ok: false, error: '缺 url 参数' });
    return LinkCheck.checkOne({ url: qUrl, passcode: u.searchParams.get('passcode') || '' })
      .then(function (r) { return json(res, 200, Object.assign({ ok: true }, r)); })
      .catch(function (e) { return json(res, 500, { ok: false, error: String((e && e.message) || e) }); });
  }
  /* v0.27.36 磁力体积：POST /api/magnet/size {urls:[磁力链接或 infoHash]} →
   * 拿到公开种子后 bencode 求 info.files 合计，成功回 {sizeGB,sizeBytes,fileCount}。
   * 只读、不发起下载；镜像查不到就如实 ok:false，绝不猜。 */
  if (p === '/api/magnet/size' && (method === 'POST' || method === 'GET')) {
    var runSize = function (urls) {
      return Magnet.batch(urls, { limit: 6, concurrency: 3 }).then(function (r) {
        var hits = (r.results || []).filter(function (x) { return x && x.ok; }).length;
        /* 前端是逐条查的，单条不写审计（每次搜索 8 条会把审计刷满）；批量调试才留痕 */
        if (r.count > 1) audit('MAGNET_SIZE', '磁力体积批量查询 ' + hits + '/' + r.count + ' 条命中', {});
        return json(res, 200, r);
      });
    };
    if (method === 'GET') {
      /* url= 单条（前端逐条查，磁力里可能带逗号，不能拆）；urls= 逗号分隔的批量调试口 */
      var many = u.searchParams.get('urls');
      var one = u.searchParams.get('url') || u.searchParams.get('hash') || '';
      return runSize(many ? many.split(',').map(function (s) { return s.trim(); }).filter(Boolean)
        : (one ? [one] : []))
        .catch(function (e) { return json(res, 500, { ok: false, error: String((e && e.message) || e) }); });
    }
    return readBody(req).then(function (b) {
      var urls = (b && b.urls) || (b && b.url) || (b && b.hash) || [];
      if (!Array.isArray(urls)) urls = [urls];
      return runSize(urls);
    }).catch(function (e) {
      return json(res, 500, { ok: false, error: String((e && e.message) || e) });
    });
  }

  /* v0.27.38 网盘分享体积：搜索结果里 115/夸克/阿里 常常只给标题不给体积。
   * POST /api/share/size {items:[{url,passcode}]} 或 GET ?url=&passcode=
   * 匿名探分享清单（115 用已登录 Cookie），把文件合计回给前端补徽标；查不到就如实 ok:false。 */
  function shareSizeOne(url, passcode) {
    var key = str(url) + '#' + str(passcode);
    var hit = SHARE_SIZE_CACHE.get(key);
    if (hit && Date.now() - hit.at < (hit.ok ? 6 * 3600 * 1000 : 10 * 60 * 1000)) {
      return Promise.resolve(hit.val);
    }
    var c115 = (credentialsMap()['115'] && credentialsMap()['115'].secret) || {};
    return Probe.probeShare(url, passcode, { cookie115: str(c115.cookie) }).then(function (r) {
      var val = (r && r.ok && Number(r.totalGB) > 0)
        ? { ok: true, url: url, sizeGB: Number(r.totalGB), files: r.sampled || 0, brand: r.brand }
        : { ok: false, url: url, reason: str((r && (r.error || r.reason)) || '探不到体积').slice(0, 80) };
      shareSizeCacheSet(key, { at: Date.now(), ok: val.ok, val: val });
      return val;
    }).catch(function (e) {
      var val = { ok: false, url: url, reason: str(e && e.message || e).slice(0, 80) };
      shareSizeCacheSet(key, { at: Date.now(), ok: false, val: val });
      return val;
    });
  }
  function shareSizeBatch(items) {
    var list = (Array.isArray(items) ? items : []).filter(function (x) {
      return x && /^https?:\/\//i.test(str(x.url || x));
    }).slice(0, 8).map(function (x) {
      return { url: str(x.url || x), passcode: str(x.passcode || x.password || '') };
    });
    var out = [];
    var idx = 0;
    function worker() {
      if (idx >= list.length) return Promise.resolve();
      var it = list[idx++];
      return shareSizeOne(it.url, it.passcode).then(function (r) { out.push(r); return worker(); });
    }
    var ws = [];
    for (var w = 0; w < Math.min(3, list.length); w++) ws.push(worker());
    return Promise.all(ws).then(function () { return { ok: true, count: out.length, results: out }; });
  }
  if (p === '/api/share/size' && (method === 'POST' || method === 'GET')) {
    if (method === 'GET') {
      var sUrlQ = u.searchParams.get('url') || '';
      if (!sUrlQ) return json(res, 400, { ok: false, error: '缺 url 参数' });
      return shareSizeOne(sUrlQ, u.searchParams.get('passcode') || '')
        .then(function (r) { return json(res, 200, { ok: true, results: [r] }); })
        .catch(function (e) { return json(res, 500, { ok: false, error: str(e && e.message || e) }); });
    }
    return readBody(req).then(function (b) {
      var items = (b && b.items) || (b && b.urls) || (b && b.url) || [];
      if (!Array.isArray(items)) items = [items];
      return shareSizeBatch(items);
    }).then(function (r) { return json(res, 200, r); })
      .catch(function (e) { return json(res, 500, { ok: false, error: str(e && e.message || e) }); });
  }

  if (p === '/api/quality/plan' && method === 'POST') {
    /* v0.27.72：只读预演——给一条分享，算“同剧 4K 体积基线 + 哪些未标集可按 4K 先存”。
     * 不转存、不删文件；用于核对推断是否符合 Libin 的口径。 */
    return readBody(req).then(function (b) {
      var c115 = (credentialsMap()['115'] && credentialsMap()['115'].secret) || {};
      return Probe.probeShare(str(b && b.url), str(b && (b.passcode || b.password)), { cookie115: str(c115.cookie) })
        .then(function (pr) {
          if (!pr || !pr.ok) return { ok: false, error: str(pr && pr.error) || '探盘失败' };
          var title = str(b && b.title);
          var prScoped = title ? Subs.probeScopedToTitle(pr, b, title) : pr;
          var picks = (prScoped.files || []).filter(function (f) {
            return f && !f.isDir && /\.(mp4|mkv|avi|ts|m2ts|mov|wmv|flv|rmvb|webm)$/i.test(str(f.name || f.path));
          }).slice(0, 30).map(function (f) {
            /* prScoped.files 是原始清单，不带 ep；补上集号，诊断里的 ep 才不会全是 0。 */
            return Object.assign({}, f, { ep: Number(f.ep) || epOf(f.name || f.path) });
          });
          var plan = qualityPlanForSub(prScoped.files || [], picks, { title: title, principalSink: '115', qualityAnchors: [] }, { drive: '115', title: title });
          return { ok: true, title: title, sampled: pr.sampled, files: picks.length, plan: plan };
        });
    }).then(function (r) { return json(res, 200, r); })
      .catch(function (e) { return json(res, 500, { ok: false, error: str(e && e.message || e) }); });
  }

  if (p === '/api/quality/guard' && method === 'POST') {
    /* v0.27.79：只读的多文件验片——调用落盘后同一个 runQualityGuard，
     * 但 client=null，所以只判真假、不删除。给 Libin 核对“同剧其它集”用。 */
    return readBody(req).then(function (b) {
      var namesQ = Array.isArray(b && b.names) ? b.names : [];
      if (!namesQ.length) return { ok: false, error: '缺 names' };
      return runQualityGuard({
        sink: '115', targetDir: str(b && b.targetDir),
        matched: namesQ.map(function (n) { return { name: str(n) }; }),
        candidate: { title: str(b && b.title), qualityPlan: null }, client: null
      });
    }).then(function (r) { return json(res, 200, r); })
      .catch(function (e) { return json(res, 500, { ok: false, error: str(e && e.message || e) }); });
  }

  if (p === '/api/quality/probe' && method === 'POST') {
    /* v0.27.80：手动验一个已经从 115 落盘的文件。只读文件头，不整部下载。
     * 115 的文件默认从 CloudDrive2 的 /115cd2 本地挂载读，不再走 OpenList。
     * path 给 /115local/... 时会自动映射到 /115cd2/...；url 只留给非 115 的通用直链。 */
    return readBody(req).then(function (b) {
      var urlQ = str(b && b.url);
      var pathQ = str(b && (b.localPath || b.file));
      if (!pathQ && b && b.path) {
        pathQ = str(b.path);
        var cfgQ = loadState().config || {};
        var cd2Q = str(cfgQ.CINE_CD2_115_PATH || process.env.CINE_CD2_115_PATH || '/115cd2');
        if (/^\/115local(?=\/|$)/.test(pathQ)) pathQ = pathQ.replace(/^\/115local/, cd2Q.replace(/\/+$/, ''));
        else if (/^\/115cd2(?=\/|$)/.test(pathQ)) pathQ = pathQ;
      }
      if (pathQ) {
        var vL = Quality.probeLocal(pathQ);
        return Object.assign({ path: pathQ, name: path.basename(pathQ) }, vL);
      }
      if (urlQ) return Quality.probeRemote(urlQ);
      return { ok: false, error: '缺 path/localPath 或 url' };
    }).then(function (r) { return json(res, 200, r); })
      .catch(function (e) { return json(res, 500, { ok: false, error: str(e && e.message || e) }); });
  }

  /* v0.31.27 P1：低码率升级只读报告与手动确认替换。
   * 报告/替换均以 CD2 本地挂载为准；候选必须在挂载根内，先真实探测再比较。
   * 默认只读，替换接口必须显式 confirm=true，且事务完成前不会删除旧文件。 */
  if (p === '/api/quality/upgrade/report' && (method === 'GET' || method === 'POST')) {
    var readUpgradeBody = method === 'POST' ? readBody(req) : Promise.resolve({});
    return readUpgradeBody.then(function (bUp) {
      bUp = bUp || {};
      var stUp = loadState(), sidUp = str(bUp.subscriptionId || u.searchParams.get('subscriptionId'));
      var subUp = (stUp.subscriptions || []).filter(function (x) { return x && String(x.id) === sidUp; })[0];
      if (!subUp) return json(res, 404, { ok: false, error: '订阅不存在' });
      var cfgUp = stUp.config || {}, rootUp = str(cfgUp.CINE_CD2_115_PATH || process.env.CINE_CD2_115_PATH || '/115cd2');
      var relUp = Subs.renderTarget(subUp, 1), absUp = path.resolve(rootUp, String(relUp || '').replace(/^[/\\]+/, ''));
      var rootRealUp = path.resolve(rootUp);
      if (absUp !== rootRealUp && absUp.indexOf(rootRealUp + path.sep) !== 0) return json(res, 400, { ok: false, error: '订阅目录越界' });
      var probeStartedUp = Date.now(), probeCountUp = 0, probeLimitUp = 60;
      var existingUp = [];
      try {
        (fs.readdirSync(absUp, { withFileTypes: true }) || []).forEach(function (ent) {
          if (!ent || !ent.isFile() || !Upgrade.VIDEO_RE.test(ent.name)) return;
          if (probeCountUp >= probeLimitUp) return;
          var fp = path.join(absUp, ent.name), ss = fs.statSync(fp), ep = Upgrade.episodeOf({ name: ent.name });
          if (!(ep > 0)) return;
          probeCountUp++;
          var q = Quality.probeLocal(fp);
          existingUp.push(Object.assign({ name: ent.name, path: fp, episode: ep, sizeBytes: ss.size }, q || {}, { probeOk: !!(q && q.ok), probed: !!(q && q.ok) }));
        });
      } catch (eListUp) {
        if (eListUp && eListUp.code !== 'ENOENT') return json(res, 500, { ok: false, error: '读取 CD2 目录失败：' + str(eListUp.message).slice(0, 120) });
      }
      /* Keep synchronous ffprobe bounded to a winner plus near alternatives. */
      var suppliedUpCandidates = Array.isArray(bUp.candidates) ? bUp.candidates
        : (Array.isArray(subUp.qualityUpgradeCandidates) ? subUp.qualityUpgradeCandidates
          : (Array.isArray(subUp.upgradeCandidates) ? subUp.upgradeCandidates : []));
      var candUp = suppliedUpCandidates.slice(0, 12).map(function (c) {
        c = c || {}; var raw = str(c.localPath || c.path || c.file), fp = raw;
        if (!fp) return Object.assign({}, c);
        if (/^\/115local(?=\/|$)/.test(fp)) fp = path.join(rootUp, fp.replace(/^\/115local[\/]?/, ''));
        if (!path.isAbsolute(fp)) fp = path.join(rootUp, fp);
        fp = path.resolve(fp);
        if (fp !== rootRealUp && fp.indexOf(rootRealUp + path.sep) !== 0) return Object.assign({}, c, { rejected: true, reason: '候选路径不在 CD2 根内' });
        try {
          if (probeCountUp >= probeLimitUp) return Object.assign({}, c, { path: fp, rejected: true, reason: '本轮探测预算已用尽' });
          probeCountUp++;
          var cs = fs.statSync(fp), cq = Quality.probeLocal(fp);
          return Object.assign({}, c, { path: fp, name: c.name || path.basename(fp), sizeBytes: cs.size,
            episode: Number(c.episode || c.ep) || Upgrade.episodeOf({ name: path.basename(fp) }), probe: cq,
            probeOk: !!(cq && cq.ok), probed: !!(cq && cq.ok) });
        } catch (eC) { return Object.assign({}, c, { path: fp, rejected: true, reason: '候选不可读' }); }
      });
      var reportUp = Upgrade.buildReport({ subscription: subUp, existingFiles: existingUp, candidates: candUp });
      reportUp.targetDir = relUp; reportUp.probeCount = probeCountUp; reportUp.probeBudget = probeLimitUp;
      reportUp.probeElapsedMs = Date.now() - probeStartedUp; reportUp.probeLimited = probeCountUp >= probeLimitUp;
      var pendingJournalUp = readQualityUpgradeJournal();
      reportUp.journal = pendingJournalUp && String(pendingJournalUp.subscriptionId || '') === sidUp
        ? { state: str(pendingJournalUp.state), actionRequired: !['committed', 'rolled-back'].includes(str(pendingJournalUp.state)),
          episode: Number(pendingJournalUp.episode) || 0, startedAt: str(pendingJournalUp.startedAt),
          error: str(pendingJournalUp.error), oldName: path.basename(str(pendingJournalUp.oldPath)),
          candidateName: path.basename(str(pendingJournalUp.candidatePath)) }
        : null;
      reportUp.note = '只读报告：候选必须真实探测为 4K，体积大但码率低不会通过；确认替换前旧文件保留。每轮最多探测 ' + probeLimitUp + ' 个文件。';
      return json(res, 200, reportUp);
    }).catch(function (eUp) { return json(res, 500, { ok: false, error: str(eUp && eUp.message || eUp) }); });
  }

  /* P2：服务端异常重启后的升级 journal 恢复。默认只报告，不自动移动或删除；
   * resume 仅在暂存候选和旧备份都能回读为真实 4K 时继续，rollback 只恢复旧备份。 */
  if (p === '/api/quality/upgrade/recover' && method === 'POST') {
    return readBody(req).then(async function (bRec) {
      bRec = bRec || {};
      var journalRec = readQualityUpgradeJournal();
      if (!journalRec) return json(res, 404, { ok: false, error: '没有待恢复的升级 journal' });
      var actionRec = bRec.action === 'resume' ? 'resume' : (bRec.action === 'rollback' ? 'rollback' : 'status');
      var stRec = loadState(), sidRec = str(journalRec.subscriptionId || bRec.subscriptionId);
      var subRec = (stRec.subscriptions || []).filter(function (x) { return x && String(x.id) === sidRec; })[0];
      if (sidRec && !subRec) return json(res, 404, { ok: false, error: 'journal 对应订阅不存在' });
      var cfgRec = stRec.config || {}, rootRec = str(cfgRec.CINE_CD2_115_PATH || process.env.CINE_CD2_115_PATH || '/115cd2');
      var pathsRec = [journalRec.oldPath, journalRec.candidatePath, journalRec.targetPath, journalRec.staged, journalRec.backup];
      if (pathsRec.some(function (x) { return !qualityUpgradePathInside(rootRec, x); })) return json(res, 400, { ok: false, error: 'journal 路径不在 CD2 根内，已停止恢复' });
      try {
        var realRootRec = fs.realpathSync(rootRec);
        var escapeRec = pathsRec.filter(function (x) { return x && fs.existsSync(x); }).some(function (x) {
          var rp = fs.realpathSync(x); return rp !== realRootRec && rp.indexOf(realRootRec + path.sep) !== 0;
        });
        if (escapeRec) return json(res, 400, { ok: false, error: 'journal 符号链接越出 CD2 根，已停止恢复' });
      } catch (ePathRec) { return json(res, 400, { ok: false, error: '无法确认 journal 真实路径' }); }
      if (actionRec === 'status') return json(res, 200, { ok: true, pending: !['committed', 'rolled-back'].includes(str(journalRec.state)), journal: {
        state: str(journalRec.state), episode: Number(journalRec.episode) || 0, startedAt: str(journalRec.startedAt),
        error: str(journalRec.error), oldName: path.basename(str(journalRec.oldPath)), candidateName: path.basename(str(journalRec.candidatePath))
      } });
      var adapterRec = Upgrade.createLocalAdapter();
      adapterRec.verify = async function (pR, expectedR) {
        var qR = Quality.probeLocal(pR);
        return !!(qR && qR.ok && qR.is4K === true && (!expectedR || !expectedR.sizeBytes || fs.statSync(pR).size >= Number(expectedR.sizeBytes)));
      };
      adapterRec.saveJournal = async function (jR) { writeQualityUpgradeJournal(Object.assign({}, journalRec, jR)); };
      var recoveredRec = await Upgrade.recoverOne({ journal: journalRec, action: actionRec, expected: journalRec.newQuality || {}, adapter: adapterRec });
      if (recoveredRec.ok && recoveredRec.committed && subRec) await mutateState(function (freshRec) {
        var ssRec = (freshRec.subscriptions || []).filter(function (x) { return x && String(x.id) === sidRec; })[0];
        if (!ssRec) return null;
        ssRec.qualityUpgrades = Array.isArray(ssRec.qualityUpgrades) ? ssRec.qualityUpgrades : [];
        var markerRec = str(journalRec.id || journalRec.startedAt || journalRec.targetPath);
        if (!ssRec.qualityUpgrades.some(function (x) { return str(x.journalId) === markerRec; })) {
          ssRec.qualityUpgrades.push({ journalId: markerRec, episode: Number(journalRec.episode) || 0, at: now(),
            old: path.basename(str(journalRec.oldPath)), source: path.basename(str(journalRec.candidatePath)),
            compare: journalRec.compare || {}, recovered: true });
          ssRec.qualityUpgrades = ssRec.qualityUpgrades.slice(-400);
        }
        return null;
      });
      if (recoveredRec.ok && (recoveredRec.committed || recoveredRec.rolledBack)) clearQualityUpgradeJournal();
      audit(recoveredRec.ok ? 'QUALITY_UPGRADE_RECOVER' : 'QUALITY_UPGRADE_RECOVER_PENDING',
        (subRec && subRec.title ? subRec.title : '升级任务') + ' journal ' + actionRec + '：' + (recoveredRec.action || recoveredRec.reason || '待处理'),
        { id: sidRec, episode: Number(journalRec.episode) || 0, state: str(journalRec.state) });
      return json(res, recoveredRec.ok ? 200 : 409, recoveredRec);
    }).catch(function (eRec) { return json(res, 500, { ok: false, error: str(eRec && eRec.message || eRec) }); });
  }

  if (p === '/api/quality/upgrade/replace' && method === 'POST') {
    return readBody(req).then(async function (bUpR) {
      bUpR = bUpR || {};
      if (bUpR.confirm !== true) return json(res, 400, { ok: false, error: '升级替换需要显式 confirm=true' });
      var stUpR = loadState(), sidUpR = str(bUpR.subscriptionId), subUpR = (stUpR.subscriptions || []).filter(function (x) { return x && String(x.id) === sidUpR; })[0];
      if (!subUpR) return json(res, 404, { ok: false, error: '订阅不存在' });
      var cfgUpR = stUpR.config || {}, rootUpR = str(cfgUpR.CINE_CD2_115_PATH || process.env.CINE_CD2_115_PATH || '/115cd2'), rootRealUpR = path.resolve(rootUpR);
      var relUpR = Subs.renderTarget(subUpR, 1), dirUpR = path.resolve(rootUpR, String(relUpR || '').replace(/^[/\\]+/, ''));
      var rawCandR = str(bUpR.candidatePath || bUpR.path || bUpR.file), candPathR = path.isAbsolute(rawCandR) ? path.resolve(rawCandR) : path.resolve(rootUpR, rawCandR);
      if (candPathR !== rootRealUpR && candPathR.indexOf(rootRealUpR + path.sep) !== 0) return json(res, 400, { ok: false, error: '候选路径不在 CD2 根内' });
      var epR = Number(bUpR.episode || bUpR.ep) || Upgrade.episodeOf({ name: path.basename(candPathR) });
      if (!(epR > 0)) return json(res, 400, { ok: false, error: '无法识别候选集号' });
      var oldPathR = '';
      try { (fs.readdirSync(dirUpR, { withFileTypes: true }) || []).some(function (ent) { if (!ent.isFile() || !Upgrade.VIDEO_RE.test(ent.name)) return false; if (Upgrade.episodeOf({ name: ent.name }) !== epR) return false; oldPathR = path.join(dirUpR, ent.name); return true; }); } catch (eOldR) {}
      if (!oldPathR) return json(res, 404, { ok: false, error: '目标目录没有该集旧文件' });
      if (path.resolve(candPathR) === path.resolve(oldPathR)) return json(res, 400, { ok: false, error: '候选不能与旧文件是同一路径' });
      try {
        var realRootUpR = fs.realpathSync(rootUpR), realCandUpR = fs.realpathSync(candPathR), realOldUpR = fs.realpathSync(oldPathR);
        if ((realCandUpR !== realRootUpR && realCandUpR.indexOf(realRootUpR + path.sep) !== 0)
            || (realOldUpR !== realRootUpR && realOldUpR.indexOf(realRootUpR + path.sep) !== 0)) return json(res, 400, { ok: false, error: '候选或旧文件符号链接越出 CD2 根' });
      } catch (eRealUpR) { return json(res, 400, { ok: false, error: '无法确认候选/旧文件真实路径' }); }
      var oldProbeR = Quality.probeLocal(oldPathR), newProbeR = Quality.probeLocal(candPathR);
      if (!oldProbeR || !oldProbeR.ok || !newProbeR || !newProbeR.ok) return json(res, 400, { ok: false, error: '旧文件或候选真实媒体探测失败，保留旧文件' });
      var freeBytesR = 0;
      try { var sfR = fs.statfsSync(rootUpR); freeBytesR = Number(sfR.bavail || 0) * Number(sfR.bsize || 0); } catch (eFsR) {}
      var adapterR = Upgrade.createLocalAdapter();
      adapterR.verify = async function (pR, expectedR) { var qR = Quality.probeLocal(pR); return !!(qR && qR.ok && qR.is4K === true && (!expectedR || !expectedR.sizeBytes || fs.statSync(pR).size >= Number(expectedR.sizeBytes))); };
      var upgradeJournalIdR = Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
      adapterR.saveJournal = async function (jR) {
        writeQualityUpgradeJournal(Object.assign({}, jR, { id: upgradeJournalIdR, subscriptionId: sidUpR, episode: epR,
          oldQuality: oldProbeR, newQuality: newProbeR, compare: jR.compare || {} }));
      };
      var resultR = await Upgrade.replaceOne({ oldPath: oldPathR, candidatePath: candPathR, targetPath: oldPathR, targetDir: dirUpR, adapter: adapterR,
        oldQuality: Object.assign({}, oldProbeR, { probeOk: true, probed: true }), newQuality: Object.assign({}, newProbeR, { probeOk: true, probed: true }), freeBytes: freeBytesR });
      if (resultR.ok) await mutateState(function (freshUpR) {
        var ss = (freshUpR.subscriptions || []).filter(function (x) { return x && String(x.id) === sidUpR; })[0];
        if (!ss) return null;
        ss.qualityUpgrades = Array.isArray(ss.qualityUpgrades) ? ss.qualityUpgrades : [];
        ss.qualityUpgrades.push({ journalId: upgradeJournalIdR, episode: epR, at: now(), old: path.basename(oldPathR), source: path.basename(candPathR), compare: resultR.compare });
        ss.qualityUpgrades = ss.qualityUpgrades.slice(-400); ss.qualityUpgradeAt = now();
        ss.qualityAnchors = Array.isArray(ss.qualityAnchors) ? ss.qualityAnchors : [];
        ss.qualityAnchors = ss.qualityAnchors.filter(function (a) { return Number(a && a.ep) !== epR; });
        ss.qualityAnchors.push({ ep: epR, name: path.basename(oldPathR), sizeBytes: Number(newProbeR.sizeBytes) || 0,
          width: Number(newProbeR.width) || 0, height: Number(newProbeR.height) || 0,
          resolution: str(newProbeR.resolution || '2160p'), method: str(newProbeR.method || ''), degraded: !!newProbeR.degraded,
          videoBitrate: Number(newProbeR.videoBitrate) || 0, durationSec: Number(newProbeR.durationSec) || 0,
          audio: Array.isArray(newProbeR.audio) ? newProbeR.audio.slice(0, 8) : [], at: now(), source: 'P1 升级替换' });
        ss.qualityAnchors = ss.qualityAnchors.slice(-400);
        return null;
      });
      if (resultR.ok || (resultR.journal && resultR.journal.state === 'rolled-back')) clearQualityUpgradeJournal();
      audit(resultR.ok ? 'QUALITY_UPGRADE_COMMIT' : 'QUALITY_UPGRADE_ROLLBACK', str(subUpR.title) + ' 第 ' + epR + ' 集：' + (resultR.ok ? '升级替换完成' : '升级替换失败，旧文件保留'), { id: sidUpR, episode: epR });
      return json(res, resultR.ok ? 200 : 409, Object.assign({ ok: !!resultR.ok, episode: epR }, resultR));
    }).catch(function (eUpR) { return json(res, 500, { ok: false, error: str(eUpR && eUpR.message || eUpR) }); });
  }

  if (p === '/api/probe' && method === 'POST') {
    return readBody(req).then(function (b) {
      /* v0.21.4：115 分享撞「请输入访问码」时用已登录 115 会话兜底（匿名验证端点已废） */
      var c115 = (credentialsMap()['115'] && credentialsMap()['115'].secret) || {};
      Probe.__debug115 = !!(b && b.debug);
      return Probe.probeShare(String((b && b.url) || ''), String((b && (b.passcode || b.password)) || ''), { cookie115: str(c115.cookie), debug: !!(b && b.debug) })
        .then(function (r) {
          if (r.ok && b && b.debug) r.rawSample = Probe.probe115 ? Probe.probe115.__lastRaw : null;
          if (r.ok) audit('PROBE', '探盘 ' + r.brand + '/' + r.shareId + '：' + r.sampled + ' 文件 ' + r.totalGB + 'GB / ' + r.epFiles.length + ' 个可识别集号', {});
          return json(res, 200, r);
        });
    }).catch(function (e) {
      return json(res, 500, { ok: false, error: String((e && e.message) || e) });
    });
  }

  /* v0.27.43：首页「直接粘一条链接识别」入口已下线，/api/share/inspect 一并删除。 */
  if (p === '/api/share/inspect' && method === 'POST') {    return readBody(req).then(function (b) {
      var raw = String((b && b.url) || '').trim();
      if (!raw) return json(res, 400, { ok: false, error: '先把链接粘进来' });
      var m = /(magnet:\?xt=urn:btih:[^\s"'<>]+|https?:\/\/[^\s"'<>]+)/i.exec(raw);
      var link = (m ? m[0] : raw).replace(/[，。、）)]+$/, '');
      var pwd = String((b && b.passcode) || '').trim();
      var pm = /(?:提取码|访问码|密码|pwd|passcode)\s*[:：=]?\s*([0-9a-zA-Z]{4})/i.exec(raw);
      if (!pwd && pm) pwd = pm[1];
      var parsed = Save.parseLink(link, pwd, raw);
      if (!parsed) return json(res, 200, { ok: false, error: '这不是能识别的 115 / 夸克 / 磁力 / 电驴链接' });
      if (parsed.brand === 'quark' && !pwd) pwd = parsed.passcode || '';

      return LinkCheck.checkOne({ url: link, passcode: pwd }).then(function (chk) {
        var title = String((chk && chk.title) || '').trim();
        var ep = Logic.parseEpisode(title);
        var looksSeries = !!(ep.to || ep.total || ep.season) ||
          /第\s*\d{1,3}\s*[集季]|全\s*\d{1,3}\s*集|\d{1,3}\s*集全|S\d{1,2}E\d/i.test(title);
        var markedComplete = /全\s*\d{1,3}\s*集|\d{1,3}\s*集全|全集|合集|全季/i.test(title);
        var sizeBytes = (chk && chk.sizeBytes) || 0;
        return json(res, 200, {
          ok: true,
          inspect: {
            brand: parsed.brand,
            method: parsed.method,
            shareId: parsed.shareId,
            hasPasscode: !!pwd,
            passcode: pwd,
            url: link,
            valid: (chk && chk.valid === undefined) ? null : chk.valid,
            reason: (chk && chk.reason) || '',
            title: title,
            sizeBytes: sizeBytes,
            sizeGB: sizeBytes ? Math.round(sizeBytes / 1073741824 * 10) / 10 : 0,
            kind: title ? (looksSeries ? 'series' : 'movie') : 'unknown',
            episode: ep,
            /* 「会持续更新」只在标题自己露出来时才敢说，不猜 */
            continuous: !!(looksSeries && !markedComplete),
            note: !title
              ? '平台没返回标题，判不出是单片还是整季（多半是链接失效或要访问码）'
              : (looksSeries
                ? (markedComplete ? '标题写着全集/合集，按一次性任务处理' : '标题没有写全集，按「在更」对待')
                : '标题没写集数，按单片处理')
          }
        });
      });
    }).catch(function (err) {
      return json(res, 500, { ok: false, error: String((err && err.message) || err) });
    });
  }
  if (p === '/api/linkcheck' && method === 'POST') {    return readBody(req).then(function (b) {
      var inputs = Array.isArray(b && b.items) ? b.items : (Array.isArray(b && b.urls) ? b.urls : []);
      if (!inputs.length) return json(res, 400, { ok: false, error: '传 items[{url,passcode}] 或 urls[]' });
      return LinkCheck.checkMany(inputs, { limit: 40, concurrency: 4 }).then(function (items) {
        var alive = items.filter(function (x) { return x.valid === true; }).length;
        var dead = items.filter(function (x) { return x.valid === false; }).length;
        return json(res, 200, {
          ok: true, items: items,
          summary: { total: items.length, alive: alive, dead: dead, unknown: items.length - alive - dead }
        });
      });
    }).catch(function (err) {
      return json(res, 500, { ok: false, error: String((err && err.message) || err) });
    });
  }

  if (p === '/api/save/config') {
    if (method === 'GET') {
      var stSCfg = loadState();
      var cfgSC = stSCfg.saveConfig || {};
      return json(res, 200, {
        ok: true,
        targetDir: saveTargetDir(stSCfg),
        explicit: !!str(cfgSC.targetDir),
        defaultDir: str(Save.DEFAULT_TARGET_DIR)
      });
    }
    if (method === 'POST') {
      return readBody(req).then(function (b) {
        var v = normalizedSaveTarget(b && b.targetDir);
        if (b && b.targetDir && !v) return json(res, 400, { ok: false, error: '目标目录不合法' });
        var stSCfg2 = loadState();
        stSCfg2.saveConfig = stSCfg2.saveConfig || {};
        if (v) stSCfg2.saveConfig.targetDir = v;
        else delete stSCfg2.saveConfig.targetDir;
        saveState(stSCfg2);
        audit('SAVE_TARGET_SET', '落盘目标目录改为 ' + (v || str(Save.DEFAULT_TARGET_DIR)));
        return json(res, 200, {
          ok: true,
          targetDir: saveTargetDir(stSCfg2),
          explicit: !!v,
          defaultDir: str(Save.DEFAULT_TARGET_DIR)
        });
      });
    }
    return json(res, 405, { ok: false, error: 'method not allowed' });
  }
  if (p === '/api/save/sinks') {
    return json(res, 200, Save.describeSinks(credentialsMap()));
  }
  if (p === '/api/save/parse' && method === 'POST') {
    return readBody(req).then(function (b) {
      var link = Save.parseLink(String((b && b.url) || ''), (b && b.password) || '', (b && b.title) || '');
      if (!link) return json(res, 200, { ok: false, error: '不是可转存的 115/夸克/磁力/电驴链接', link: null, sink: null });
      return json(res, 200, {
        ok: true,
        link: { brand: link.brand, method: link.method, shareId: link.shareId, passcode: !!link.passcode },
        sink: Save.chooseSink(link, Object.keys(credentialsMap()))
      });
    });
  }
  /* v0.31.28 P2：解释面板的一键换源。候选快照只保存可解释字段，
   * 实际链接由当前页面临时带回；服务端先验活，失效时按快照关键词重新召回，
   * 禁止盲目重放旧链接。替代源最终仍复用同一套容量/115 直存/4K 闸门。 */
  if (p === '/api/source/swap' && method === 'POST') {
    return readBody(req).then(async function (bSwap) {
      bSwap = bSwap || {};
      var stSwap = loadState(), sidSwap = str(bSwap.snapshotId);
      var snapSwap = (stSwap.recallSnapshots || []).filter(function (x) { return x && String(x.id) === sidSwap; })[0];
      if (!snapSwap) return json(res, 404, { ok: false, error: '候选解释快照已过期，请重新搜索' });
      var originalSwap = bSwap.candidate || {};
      var originalUrl = str(originalSwap.url || originalSwap.link || originalSwap.magnet).trim();
      if (!originalUrl) return json(res, 400, { ok: false, error: '缺少候选链接，无法换源' });
      var targetSwap = bSwap.targetDir || saveTargetDir(stSwap);
      var checkSwap = await LinkCheck.checkOne({ url: originalUrl, passcode: str(originalSwap.passcode || originalSwap.password) });
      var chosenSwap = originalSwap, refreshedSwap = false, refreshSwap = null, usedOldSwap = false;
      if (!checkSwap || checkSwap.valid !== true) {
        if (!checkSwap || checkSwap.valid !== false) {
          audit('SOURCE_SWAP_CHECK_FAILED', '候选验活结果不确定，未盲目重放：' + str(snapSwap.keyword).slice(0, 80),
            { snapshotId: sidSwap, reason: str(checkSwap && (checkSwap.reason || checkSwap.error)).slice(0, 120) });
          return json(res, 409, { ok: false, stale: false, refreshed: false, revalidated: false,
            error: '候选验活结果不确定，未发起落盘，请稍后重试', snapshotId: sidSwap });
        }
        audit('SOURCE_SWAP_STALE', '候选链接已失效，按快照重新召回：' + str(snapSwap.keyword).slice(0, 80),
          { snapshotId: sidSwap, reason: str(checkSwap.reason).slice(0, 120) });
        var recallSwap = await recallAll({
          kw: str(snapSwap.keyword), type: str(snapSwap.type || 'auto'),
          manual: snapSwap.manual === true, ui: 'source-swap', withQQ: true, withHaisou: true
        });
        refreshSwap = recallSwap && recallSwap.explain ? recallSwap.explain : null;
        var freshListSwap = (recallSwap && recallSwap.candidates || []).slice(0, 8);
        for (var siSwap = 0; siSwap < freshListSwap.length; siSwap++) {
          var fcSwap = freshListSwap[siSwap];
          if (!fcSwap || !str(fcSwap.url) || str(fcSwap.url) === originalUrl) continue;
          var fckSwap = await LinkCheck.checkOne({ url: str(fcSwap.url), passcode: str(fcSwap.passcode || fcSwap.password) });
          if (!fckSwap || fckSwap.valid !== true) continue;
          chosenSwap = fcSwap; checkSwap = fckSwap; refreshedSwap = true; break;
        }
        if (!refreshedSwap) {
          audit('SOURCE_SWAP_MISS', '候选失效后重新召回仍无可用替代源：' + str(snapSwap.keyword).slice(0, 80), { snapshotId: sidSwap });
          return json(res, 409, { ok: false, stale: true, refreshed: true, error: '原链接已失效，重新搜索后暂未找到可用替代源',
            snapshotId: sidSwap, explain: refreshSwap });
        }
      } else {
        usedOldSwap = true;
      }
      var credsSwap = credentialsMap();
      var linkSwap = Save.parseLink(chosenSwap.url, chosenSwap.passcode || chosenSwap.password, chosenSwap.title);
      if (!linkSwap) return json(res, 400, { ok: false, error: '替代候选不是可转存的支持来源' });
      var capCfgSwap = (stSwap.subscriptionConfig && stSwap.subscriptionConfig.capacity)
        || (stSwap.config && stSwap.config.CINE_CAPACITY) || null;
      var capSwap = await Capacity.checkBeforeSave(linkSwap.brand, Number(chosenSwap.probedGB || chosenSwap.sizeGB || chosenSwap.size) || 0, {
        getConfig: function () { return capCfgSwap; },
        getSaves: function () { return (loadState().saves || []); }
      });
      if (capSwap && capSwap.ok === false && capCfgSwap && capCfgSwap.strict === true) {
        audit('SOURCE_SWAP_CAP', '一键换源容量拦截：' + str(snapSwap.keyword).slice(0, 80), { snapshotId: sidSwap, sink: linkSwap.brand });
        return json(res, 409, { ok: false, error: capSwap.reason || '容量不足，未发起落盘', capacity: capSwap, refreshed: refreshedSwap });
      }
      var savedSwap = await Save.saveBatch([chosenSwap], credsSwap, {
        targetDir: targetSwap, onlyNames: Array.isArray(bSwap.onlyNames) ? bSwap.onlyNames : undefined,
        onlyEpisodes: Array.isArray(bSwap.onlyEpisodes) ? bSwap.onlyEpisodes : undefined,
        maxTaskGB: quarkTaskMaxGB(), allowNon4K: false, resolutionOf: Pansou.resolutionOf
      });
      notifyTaskCut(savedSwap); persistSaves(savedSwap); syncSubsAfterSave(savedSwap).catch(function () {});
      var savedOkSwap = savedSwap.some(function (x) { return x && x.ok; });
      audit(savedOkSwap ? 'SOURCE_SWAP_OK' : 'SOURCE_SWAP_FAIL',
        '一键换源' + (refreshedSwap ? '（重新召回）' : '（快照候选）') + '：' + str(snapSwap.keyword).slice(0, 80),
        { snapshotId: sidSwap, sink: linkSwap.brand, usedOldLink: usedOldSwap, refreshed: refreshedSwap,
          results: savedSwap.map(function (x) { return { ok: !!(x && x.ok), code: str(x && x.code) }; }) });
      return json(res, 200, { ok: savedOkSwap, snapshotId: sidSwap, refreshed: refreshedSwap,
        revalidated: !!(checkSwap && checkSwap.valid !== false), candidate: { title: str(chosenSwap.title), drive: str(chosenSwap.drive || chosenSwap.brand),
          source: str(chosenSwap.source || chosenSwap.site), resolution: str(chosenSwap.resolution), sizeGB: Number(chosenSwap.probedGB || chosenSwap.sizeGB) || 0 },
        results: savedSwap, explain: refreshSwap, error: savedOkSwap ? '' : '替代源已验活，但落盘未成功' });
    }).catch(function (eSwap) {
      audit('SOURCE_SWAP_ERR', '一键换源异常：' + str(eSwap && eSwap.message || eSwap).slice(0, 160), {});
      return json(res, 500, { ok: false, error: str(eSwap && eSwap.message || eSwap) });
    });
  }
  if (p === '/api/save/run' && method === 'POST') {
    return readBody(req).then(function (b) {
      var creds = credentialsMap();
      var list = Array.isArray(b && b.candidates) ? b.candidates : ([b && b.candidate].filter(Boolean));
      if (!list.length) return json(res, 400, { ok: false, error: '没有可转存的候选（传 candidate 或 candidates[]）' });
      /* 用户明确要求「搜到就能落盘」，这里不做二次确认；但单次上限 10 条，防误触批量写盘 */
      list = list.slice(0, 10);
      /* v0.14.0：先验链接死活，死链不进落盘队列 —— 否则用户等到最后才发现「分享已取消」 */
      var skipCheck = !!(b && b.skipCheck);
      var pre = skipCheck ? Promise.resolve(null) : LinkCheck.checkMany(list.map(function (c) {
        return { url: (c && c.url) || '', passcode: (c && (c.passcode || c.password)) || '' };
      }), { limit: 10, concurrency: 4 });
      return pre.then(function (checks) {
        var results = new Array(list.length);
        var okList = [], okIdx = [], blocked = 0;
        list.forEach(function (c, i) {
          var ck = checks && checks[i];
          if (ck && ck.valid === false) {
            blocked++;
            results[i] = {
              ok: false, blocked: true, check: ck,
              link: Save.parseLink(c && c.url, c && (c.password || c.passcode), c && c.title),
              error: '链接已失效：' + (ck.reason || '无法访问') + '（未发起落盘）'
            };
            return;
          }
          /* v0.19：阿里已打通（x-share-token + batch /file/copy，真机 202 成功），放行。
           * v0.21.1：磁力放行——115 web 签名通道（?ct=offline&ac=space → add_task_url）
           * 已实现进 pan115.js（旧 lixianssp 通道自动回退），磁力可自动离线。 */
          okList.push(c); okIdx.push(i);
        });
        if (!okList.length) {
          audit('SAVE', '落盘拦截：' + blocked + ' 条（死链或磁力等暂不支持自动下发的来源）', {});
          return json(res, 200, {
            ok: false, results: results, blocked: blocked,
            error: blocked && results.every(function (r) { return r && r.capabilityBlocked; })
              ? '候选都是暂不支持自动下发的来源（如磁力），已在上方给出手动处理建议'
              : '候选链接都已失效，未发起落盘',
            summary: summarizeSaves(results)
          });
        }
        /* v0.18 P2-⑨ 容量硬拦截：查得到真实容量就用真实值，查不到用账本+安全上限 */
        var stCap = loadState();
        var capCfg = (stCap.subscriptionConfig && stCap.subscriptionConfig.capacity)
          || (stCap.config && stCap.config.CINE_CAPACITY) || null;
        var capChecks = okList.map(function (c) {
          var link = Save.parseLink(c && c.url, c && (c.password || c.passcode), c && c.title);
          var sink = link && link.brand || '';
          return Capacity.checkBeforeSave(sink, Number(c && (c.probedGB || c.sizeGB || c.size)) || 0, {
            getConfig: function () { return capCfg; },
            getSaves: function () { return (loadState().saves || []); }
          });
        });
        return Promise.all(capChecks).then(function (capResults) {
          var capBlocked = 0;
          var finalList = [], finalIdx = [];
          okList.forEach(function (c, i) {
            var cr = capResults[i];
            if (cr && cr.ok === false && capCfg && capCfg.strict === true) {
              capBlocked++;
              var orig = okIdx[i];
              results[orig] = Object.assign({}, results[orig] || {}, {
                ok: false, capacityBlocked: true, capacity: cr,
                error: cr.reason
              });
              audit('CAP_BLOCK', '容量拦截 ' + cr.sink + '：' + cr.reason, {});
              return;
            }
            if (cr && cr.ok === false) {
              (results[okIdx[i]] || (results[okIdx[i]] = {})).capacityWarning = cr.reason;
            }
            finalList.push(c); finalIdx.push(okIdx[i]);
          });
          if (!finalList.length) {
            return json(res, 200, {
              ok: false, results: results, blocked: blocked, capacityBlocked: capBlocked,
              error: '容量检查未通过，未发起落盘', summary: summarizeSaves(results)
            });
          }
          return Save.saveBatch(finalList, creds, {
            targetDir: (b && b.targetDir) || saveTargetDir(),
            /* v0.20.3：选择性转存——整包已收大半时只补缺集，避免整包重复落盘 */
            onlyNames: Array.isArray(b && b.onlyNames) ? b.onlyNames : undefined,
            onlyEpisodes: Array.isArray(b && b.onlyEpisodes) ? b.onlyEpisodes : undefined,
            /* 夸克单文件容量上限（默认 10GB，单文件超限切断+推送） */
            maxTaskGB: quarkTaskMaxGB(),
            /* v0.27.0：这是 Libin 在界面亲手选候选、亲手点「落盘」的人工入口，
             * 视作「明确允许」，放行清晰度闸；结果里会带 resolution / non4kManualAllowed，
             * 由前端如实显示（例：1080p · 按你的手动指令放行），绝不静默。 */
            allowNon4K: true, resolutionOf: Pansou.resolutionOf
          }).then(function (saved) {
            notifyTaskCut(saved);
            saved.forEach(function (r, k) {
              results[finalIdx[k]] = Object.assign({ check: checks && checks[finalIdx[k]] }, r);
            });
            persistSaves(saved);
            syncSubsAfterSave(saved).catch(function () {});
            saved.forEach(function (r) {
              audit('SAVE', '落盘 ' + (r.ok ? '成功' : '失败') + '：' + ((r.link && r.link.brand) || '?') + '/' + (r.method || '?'),
                { sink: r.sink, code: r.code || '', files: (r.files || []).length });
              if (!r.ok && Capacity.isSpaceError(r)) {
                var stX = loadState();
                if (!stX.capacityBanned) stX.capacityBanned = {};
                stX.capacityBanned[r.sink] = Date.now();
                saveState(stX);
                audit('CAP_BAN', '空间不足，本会话禁写 ' + r.sink, { code: r.code });
              }
            });
            return json(res, 200, {
              ok: saved.some(function (r) { return r.ok; }),
              results: results, blocked: blocked, capacityBlocked: capBlocked,
              summary: summarizeSaves(results)
            });
          });
        });
      });
    }).catch(function (err) {
      return json(res, 500, { ok: false, error: String((err && err.message) || err) });
    });
  }
  if (p === '/api/save/history') {
    var sSave = loadState();
    return json(res, 200, { saves: (sSave.saves || []).slice(-100) });
  }

/* ---------------- v0.20 跨盘中转：夸克 → 115 ----------------
* 资源已落进夸克后，由 OpenList /api/fs/copy 搬进 115。
   * 秒传还是下载→上传由 OpenList 判定，影契只提交、轮询、回读验证。 */
  if (p === '/api/relay/run' && method === 'POST') {
    return readBody(req).then(function (bR) {
      var stR = loadState();
      var oR = openlistConfig(stR.config);
      if (!oR.token) return json(res, 400, { ok: false, error: '未配置 OpenList API Token，中转不可用' });
      var engineR;
      try { engineR = Relay.createRelay(oR); } catch (eR) {
        return json(res, 400, { ok: false, error: String((eR && eR.message) || eR) });
      }
      var submitted;
      try { submitted = engineR.submit(bR); } catch (eS) {
        return json(res, 400, { ok: false, error: String((eS && eS.message) || eS) });
      }
      return submitted.then(function (jobs) {
        var stR2 = loadState();
        stR2.relayJobs = (stR2.relayJobs || []).concat(jobs).slice(-200);
        saveState(stR2);
        var okN = jobs.filter(function (j) { return j.state === 'pending'; }).length;
        audit('RELAY_RUN', '提交跨盘中转 ' + jobs.length + ' 项（' + (jobs[0] && jobs[0].from) +
          ' → 115，可提交 ' + okN + '）→ ' + (jobs[0] && jobs[0].dstDir));
        return json(res, 200, { ok: okN > 0, jobs: jobs, summary: { total: jobs.length, accepted: okN } });
      });
    }).catch(function (errR) {
      return json(res, 502, { ok: false, error: String((errR && errR.message) || errR) });
    });
  }
  if (p === '/api/relay/jobs' && method === 'GET') {
    var stJ = loadState();
    var oJ = openlistConfig(stJ.config);
    var engineJ = Relay.createRelay(oJ);
    var jobsJ = stJ.relayJobs || [];
    return engineJ.refresh(jobsJ).then(function (jobsOut) {
      jobsOut = Array.isArray(jobsOut) ? jobsOut : [];
      var dirty = jobsOut.some(function (j) { return j && (j.state === 'done' || j.state === 'failed' || j.pollError); });
      if (dirty || (stJ.relayJobs || []).length !== jobsOut.length) {
        /* 2C：refresh 期间可能新建任务，按 id 合并，不能用旧快照整组覆盖。 */
        return mutateState(function (fresh) {
          fresh.relayJobs = mergeRelayRefresh(fresh.relayJobs, jobsOut);
          return fresh.relayJobs;
        }).then(function (mergedJobs) { return mergedJobs; });
      }
      return jobsOut;
    }).then(function (jobsOut) {
      return json(res, 200, {
        ok: true,
        jobs: jobsOut.slice(-50).reverse(),
        active: jobsOut.filter(function (j) { return j.state === 'pending'; }).length,
        done: jobsOut.filter(function (j) { return j.state === 'done'; }).length,
        failed: jobsOut.filter(function (j) { return j.state === 'failed'; }).length,
        superseded: jobsOut.filter(function (j) { return j.state === 'superseded'; }).length /* v0.31.36 */
      });
    }).catch(function (eJ) {
      return json(res, 502, { ok: false, error: String((eJ && eJ.message) || eJ) });
    });
  }
  if (p === '/api/relay/cancel' && method === 'POST') {
    return readBody(req).then(function (bC) {
      var stC = loadState();
      var oC = openlistConfig(stC.config);
      var engineC = Relay.createRelay(oC);
      return engineC.cancel(String(bC && bC.id || '')).then(function (rC) {
        if (rC.ok) {
          var cancelId = String(bC.id);
          return mutateState(function (fresh) {
            (fresh.relayJobs || []).forEach(function (j) {
              if (j && j.id === cancelId && j.state === 'pending') { j.state = 'failed'; j.error = '已手动取消'; }
            });
            return null;
          }).then(function () {
            audit('RELAY_CANCEL', '取消中转任务 ' + bC.id);
            return json(res, 200, { ok: rC.ok, message: rC.message });
          });
        }
        return json(res, 200, { ok: rC.ok, message: rC.message });
      });
    }).catch(function (eC) {
      return json(res, 502, { ok: false, error: String((eC && eC.message) || eC) });
    });
  }

  /* ---------------- v0.21.0 资源站点（用户给站点+账号，UI 里填） ---------------- */
  if (p === '/api/sites' && method === 'GET') {
    var stSites = loadState();
    return json(res, 200, {
      sites: (stSites.sites || []).map(Sites.publicSite),
      count: (stSites.sites || []).length,
      note: '账号密码只存本地 state；GET 不回显密码/Cookie 明文。seedog.cc（原 sidhub.cc）套 Cloudflare 人机验证：'
        + '经 NAS 爬虫容器（cine-fetcher，Chrome TLS 指纹伪装）直连搜索，无需 Cookie、无需用户电脑。'
    });
  }
  if (p === '/api/sites' && method === 'POST') {
    return readBody(req).then(function (b) {
      var stS2 = loadState();
      stS2.sites = stS2.sites || [];
      var incoming = Sites.normalizeSite(b || {});
      var existing = (b && b.id) ? stS2.sites.filter(function (x) { return x.id === b.id; })[0] : null;
      if (existing) {
        Object.assign(existing, {
          name: incoming.name, url: incoming.url,
          enabled: incoming.enabled, priority: incoming.priority, note: incoming.note
        });
        /* 账号/密码/Cookie 留空 = 保留原值；'__CLEAR__' = 清空（同一约定，避免局部更新误清空账号） */
        ['username', 'password', 'cookie'].forEach(function (k) {
          var v = str((b || {})[k]);
          if (v === '__CLEAR__') existing[k] = '';
          else if (v) existing[k] = v;
        });
        audit('SITE_UPDATE', '更新资源站点：' + existing.name, { siteId: existing.id });
      } else {
        if (str(incoming.password)) incoming.password = str(b.password);
        if (str(incoming.cookie)) incoming.cookie = str(b.cookie);
        stS2.sites.push(incoming);
        audit('SITE_ADD', '新增资源站点：' + incoming.name + ' ' + incoming.url, { siteId: incoming.id });
      }
      saveState(stS2);
      return json(res, 200, { ok: true, sites: stS2.sites.map(Sites.publicSite) });
    }).catch(function (e) { return json(res, 500, { ok: false, error: str(e && e.message || e) }); });
  }
  if ((p.indexOf('/api/sites/') === 0) && method === 'DELETE') {
    var idSite = decodeURIComponent(p.slice('/api/sites/'.length));
    var stS3 = loadState();
    var before = (stS3.sites || []).length;
    stS3.sites = (stS3.sites || []).filter(function (x) { return x.id !== idSite; });
    saveState(stS3);
    audit('SITE_DELETE', '删除资源站点：' + idSite, { removed: before - stS3.sites.length });
    return json(res, 200, { ok: true, removed: before - stS3.sites.length });
  }
  if ((p.indexOf('/api/sites/') === 0) && /\/test$/.test(p) && method === 'POST') {
    var idTest = decodeURIComponent(p.slice('/api/sites/'.length, -'/test'.length));
    return readBody(req).then(function (b) {
      var kw = str((b && b.keyword) || '').trim();
      if (!kw) return json(res, 400, { ok: false, error: '给个测试关键词' });
      var stS4 = loadState();
      var site = (stS4.sites || []).filter(function (x) { return x.id === idTest; })[0];
      if (!site) return json(res, 404, { ok: false, error: '站点不存在' });
      return Sites.searchSite(site, kw, {
        relayUrl: cfgGet('CINE_SITES_FETCHER_URL', Sites.DEFAULT_RELAY),
        onDrop: function (d) {
          audit('ED2K_DROP', '帧影 ed2k 丢弃：' + str(d && d.title) + '（' + str(d && d.reason) + '）', { siteId: (d && d.siteId) || site.id });
        }
      }).then(function (r) {
        if (r && r.cookie) persistSiteCookie(site.id, r.cookie);
        return json(res, 200, r);
      });
    }).catch(function (e) { return json(res, 500, { ok: false, error: str(e && e.message || e) }); });
  }

  /* ---------------- v0.21.0 临时链接：订阅型（长期追） / 一次性（用完即走） ---------------- */
  if (p === '/api/links' && method === 'GET') {
    var stL = loadState();
    return json(res, 200, { links: (stL.pendingLinks || []).slice(-50), count: (stL.pendingLinks || []).length });
  }
  if (p === '/api/links' && method === 'POST') {
    return readBody(req).then(function (b) {
      var urlL = str((b && b.url) || '').trim();
      var mode = str((b && b.mode) || 'once');
      if (!urlL) return json(res, 400, { ok: false, error: '把链接粘进来' });
      if (mode !== 'subscribe' && mode !== 'once') return json(res, 400, { ok: false, error: "mode 只能是 'subscribe' 或 'once'" });
      var passL = str((b && (b.passcode || b.password)) || '').trim();
      /* 先验死活——死链两边都不收 */
      return LinkCheck.checkOne({ url: urlL, passcode: passL }).then(function (chk) {
        if (chk && chk.valid === false) {
          return json(res, 200, { ok: false, error: '链接已失效：' + (chk.reason || '无法访问'), check: chk });
        }
        if (mode === 'subscribe') {
          /* 订阅型：建分享型订阅，之后每轮巡检 diff 分享内新集并自动转存 */
          var madeL = Subs.create({
            kind: 'share', title: str((b && b.title) || '').trim() || (chk && chk.title) || '分享订阅 ' + new Date().toISOString().slice(0, 10),
            shareUrl: urlL, sharePasscode: passL
          });
          if (!madeL.ok) return json(res, 400, { ok: false, errors: madeL.errors });
          var stLs = loadState();
          stLs.subscriptions = stLs.subscriptions || [];
          stLs.subscriptions.push(madeL.sub);
          saveState(stLs);
          audit('LINK_SUB', '临时链接→订阅型：' + madeL.sub.title, { id: madeL.sub.id });
          return json(res, 200, { ok: true, mode: mode, subscription: madeL.sub, detail: '已建分享型订阅，每轮巡检自动追新' });
        }
        /* 一次性：当场落盘，成败都如实返回。
         * v0.27.0：粘链接是 Libin 亲手指定的资源，视作「明确允许」，放行清晰度闸；
         * 结果带 resolution / non4kManualAllowed 供界面如实显示。 */
        return Save.saveBatch([{ url: urlL, passcode: passL, title: str((b && b.title) || '') }],
          credentialsMap(), { targetDir: str((b && b.targetDir) || '') || saveTargetDir(), maxTaskGB: quarkTaskMaxGB(), allowNon4K: true, resolutionOf: Pansou.resolutionOf })
          .then(function (saved) {
            persistSaves(saved || []);
            notifyTaskCut(saved || []);
            var r0 = (saved || [])[0] || {};
            audit('LINK_ONCE', '临时链接→一次性落盘 ' + (r0.ok ? '成功' : '失败'), { sink: r0.sink });
            return json(res, 200, { ok: !!r0.ok, mode: mode, result: r0 });
          });
      });
    }).catch(function (e) { return json(res, 500, { ok: false, error: str(e && e.message || e) }); });
  }
  if ((p.indexOf('/api/links/') === 0) && method === 'DELETE') {
    var idL = decodeURIComponent(p.slice('/api/links/'.length));
    var stLd = loadState();
    var beforeL = (stLd.pendingLinks || []).length;
    stLd.pendingLinks = (stLd.pendingLinks || []).filter(function (x) { return x.id !== idL; });
    saveState(stLd);
    return json(res, 200, { ok: true, removed: beforeL - stLd.pendingLinks.length });
  }

  if (p === '/api/audit') {
    var lines = [];
    try { lines = fs.readFileSync(auditPath(), 'utf8').trim().split('\n').slice(-100); } catch (e) {}
    return json(res, 200, { lines: lines });
  }

  if (p === '/api/run' && method === 'POST') {
    return readBody(req).then(function (b) {
      var contract = b.contract || Demo.getContract(b.scenario || 'S1');
      /* b.recall = {keyword, candidates} 时用真实召回候选跑；不传则沿用 demo 场景 */
      var result = execute(contract, b.scenario, b.recall);
      /* 可选：同一批真实候选直接落盘。必须显式 confirmSave:true，避免误触写网盘 */
      if (b.confirmSave !== true || !b.recall || !Array.isArray(b.recall.candidates) || !b.recall.candidates.length) {
        return json(res, 200, result);
      }
      var picks = b.recall.candidates.slice(0, 10);
      return Save.saveBatch(picks, credentialsMap(), { targetDir: b.targetDir || saveTargetDir() })
        .then(function (rs) {
          persistSaves(rs);
          result.save = {
            results: rs,
            summary: {
              total: rs.length,
              saved: rs.filter(function (r) { return r.ok && !r.pending; }).length,
              pending: rs.filter(function (r) { return r.ok && r.pending; }).length,
              failed: rs.filter(function (r) { return !r.ok; }).length
            }
          };
          return json(res, 200, result);
        });
    });
  }

  /* ==================== v0.8 · L3 真实执行接口 ==================== */
  if (p === '/api/auth/verify' && method === 'POST') {
    /* 能走到这里说明中间件已校验通过 */
    return json(res, 200, { ok: true, note: '管理口令有效', source: TOKEN ? 'env' : 'state' });
  }
  if (p === '/api/l3' && method === 'GET') {
    var sL = loadState();
    return json(res, 200, {
      version: Executor.VERSION, enabled: l3On(),
      tokenConfigured: !!adminToken(),
      openlistTokenPresent: !!(sL.config.CINE_OPENLIST_TOKEN || process.env.CINE_OPENLIST_TOKEN),
      verifyTimeoutMs: Number(sL.config.CINE_L3_VERIFY_TIMEOUT_MS) || Executor.DEFAULTS.verifyTimeoutMs,
      rapidWindowMs: Number(sL.config.CINE_L3_RAPID_WINDOW_MS) || Executor.DEFAULTS.rapidWindowMs,
      executions: (sL.executions || []).length,
      strategy: {
        mode: 'four-step-chain',
        order: [
          '① 115 直源',
          '② 磁力离线（115 几乎免存；卡 99% 停滞检测、不死等）',
          '③ 全部 MISS 才夸克 download→upload 兜底（类型门控）'
        ],
        concurrentSourcing: true,
        searchStop: 'first-hit-wins',
        relayGate: { series: 'auto（剧集/动漫自动、无需确认）', movie: 'hold（影片默认不走夸克）', forceRelay: '用户强烈要求时强制放行' },
        /* v0.31.14：阿里撤除后不再有「主源+兜底」两段式，执行器只认单源直通与三步链 */
        note: '三步链通过 /api/execute 携带候选启用；单源直通保持兼容、零回归。'
      },
      constraints: [
        '真实下发必须携带管理口令（所有写接口全局鉴权）',
        '必须显式 confirm:true，不接受误触',
        '3 类源并发做存在性预检（找与用分离），取源判定严格按 1→2→3 顺序',
        '① 115 直源 / ② 磁力离线属「115 直接拥有」：真实层不走 /api/fs/copy，磁力 add_offline_download 未接线、如实标注不伪造',
        '③ 全部 MISS 才轮到夸克 download→upload；剧集/动漫自动兜底，影片默认 hold（relay_held 挂起）',
        '影片需 forceRelay=true（用户「强烈要求」）才放行夸克兜底',
        '所有源/目标目录必须位于已配置的 OpenList 盘挂载根下；names 必须是真实文件名',
        '只有 /api/fs/get 回读确认 115 目标文件才标 verified，否则 pending_verify 挂起；HIT/MISS 是落盘时间的行为推断，不冒充 reuse 标志',
        '阿里云盘 2026-12-15 整体撤除：不再有阿里候选、阿里落点、阿里中转与秒传观察窗'
      ],
      honestBoundary: '真实召回已接入（v0.31.14：盘搜三源 夸克/磁力/115，见 /api/recall）；'
        + '落盘层（/api/save/*）：115 分享链直存 115、磁力走 115 离线下载、'
        + '夸克分享链用夸克账号转存，落盘后回读目录确认。'
        + ' 但 L3 这条基于 OpenList 的四步链仍不调用转存层——它按 OpenList 的挂载盘语义工作；'
        + '「搜到→落盘」走 /api/save/run，两者不要混为一谈。'
        + ' 应用无法在提交 /api/fs/copy 前预知哈希命中，也不精确中断降级上传。'
    });
  }
  if (p === '/api/l3' && method === 'POST') {
    return readBody(req).then(function (b) {
      var stL = loadState();
      if (b.enabled === true) {
        if (!adminToken()) return json(res, 400, { ok: false, error: '未生成管理口令，禁止开启 L3' });
        if (!(stL.config.CINE_OPENLIST_TOKEN || process.env.CINE_OPENLIST_TOKEN)) {
          return json(res, 400, { ok: false, error: '未配置 OpenList API Token，禁止开启 L3' });
        }
      }
      stL.config.CINE_L3_ENABLED = b.enabled === true ? '1' : '0';
      if (b.verifyTimeoutMs != null) {
        var nL = Number(b.verifyTimeoutMs);
        if (nL >= 10000 && nL <= 900000) stL.config.CINE_L3_VERIFY_TIMEOUT_MS = String(Math.floor(nL));
      }
      if (b.rapidWindowMs != null) {
        var nR = Number(b.rapidWindowMs);
        if (nR >= 2000 && nR <= 120000) stL.config.CINE_L3_RAPID_WINDOW_MS = String(Math.floor(nR));
      }
      saveState(stL);
      audit('L3_CONFIG', 'L3 开关：' + (b.enabled === true ? '开启' : '关闭'));
      return json(res, 200, {
        ok: true, enabled: l3On(),
        verifyTimeoutMs: Number(loadState().config.CINE_L3_VERIFY_TIMEOUT_MS) || Executor.DEFAULTS.verifyTimeoutMs,
        rapidWindowMs: Number(loadState().config.CINE_L3_RAPID_WINDOW_MS) || Executor.DEFAULTS.rapidWindowMs
      });
    });
  }
  /* 浏览 OpenList 真实目录，供用户勾选真实文件名；只读但走 POST 鉴权 */
  if (p === '/api/openlist/browse' && method === 'POST') {
    return readBody(req).then(function (b) {
      var cfgB = loadState().config;
      var oB = openlistConfig(cfgB);
      var drive = String(b.drive || '');
      var root = oB.paths[drive];
      if (!root) return json(res, 400, { ok: false, error: '未知盘：' + (drive || '(空)') });

      /* v0.18.1：前端给的是「网盘内相对路径」(/影契/电影)，
       * OpenList 要的是「宿主挂载绝对路径」(/vol1/1000/Openlist/115/影契/电影)。
       * 这里做双向翻译，别再让前端去猜挂载根。 */
      function toAbs(rel) {
        var r = String(rel || '').trim();
        if (!r || r === '/') return root;
        if (r.indexOf(root) === 0) return r;                 // 已经是绝对路径
        return root.replace(/\/+$/, '') + '/' + r.replace(/^\/+/, '');
      }
      function toRel(abs) {
        var a = String(abs || '');
        if (a === root || a.indexOf(root) !== 0) return '/';
        return '/' + a.slice(root.length).replace(/^\/+/, '');
      }
      var dir = toAbs(b.path);
      if (!Executor.isUnder(dir, root)) {
        return json(res, 400, { ok: false, error: '目录不在该盘挂载根下：' + root });
      }
      return adapterFor(cfgB).listDir(dir, { perPage: Number(b.perPage) || 20, refresh: !!b.refresh }).then(function (r) { /* Muse 2026-12-25 浏览分页 */
        var okB = Executor.isOk(r);
        var content = (r.data && r.data.data && r.data.data.content) || [];
        return json(res, 200, {
          ok: okB, drive: drive, path: toRel(dir), absPath: dir, httpStatus: r.status,
          detail: okB ? 'ok' : ((r.data && r.data.message) || r.raw || ('HTTP ' + r.status)),
          entries: content.map(function (x) {
            return { name: x.name, size: x.size || 0, isDir: !!x.is_dir };
          })
        });
      }).catch(function (e) { return json(res, 502, { ok: false, error: e.message }); });
    });
  }
  if (p === '/api/execute' && method === 'GET') {
    var stE = loadState();
    var wantId = u.searchParams.get('id');
    if (wantId) {
      var one = executionById(wantId);
      return one ? json(res, 200, { execution: one })
                 : json(res, 404, { error: '未找到执行记录：' + wantId });
    }
    return json(res, 200, {
      executions: (stE.executions || []).slice(0, 20).map(Executor.summary),
      total: (stE.executions || []).length
    });
  }
  if (p === '/api/execute' && method === 'POST') {
    return readBody(req).then(function (b) {
      var stX = loadState();
      if (!l3On()) return json(res, 403, { ok: false, error: 'L3 未开启：请先 POST /api/l3 {"enabled":true}' });
      if (b.confirm !== true) {
        return json(res, 400, { ok: false, error: '真实下发会写网盘，必须显式 confirm:true' });
      }
      if (!(stX.config.CINE_OPENLIST_TOKEN || process.env.CINE_OPENLIST_TOKEN)) {
        return json(res, 400, { ok: false, error: '未配置 OpenList API Token' });
      }
      var oX = openlistConfig(stX.config);
      var vX = Executor.validateRequest(b, oX);
      if (!vX.ok) return json(res, 400, { ok: false, errors: vX.errors, blockedBy: vX.blockedBy });
      var keyX = Executor.executionKey(vX.request);
      var listX = stX.executions || [];
      var runningX = null, verifiedX = null;
      for (var iX = 0; iX < listX.length; iX++) {
        if (listX[iX].key !== keyX) continue;
        if (listX[iX].status === 'running') runningX = listX[iX];
        if (listX[iX].status === 'verified') verifiedX = listX[iX];
      }
      if (runningX) return json(res, 202, { ok: true, id: runningX.id, status: 'running', note: '同一组合正在执行，直接复用' });
      if (verifiedX && b.force !== true) {
        return json(res, 200, { ok: true, id: verifiedX.id, status: 'verified', deduplicated: true,
          note: '相同源目录 + 文件 + 目标目录已验证落盘，跳过重复提交' });
      }

      var recX = {
        id: 'ex-' + crypto.randomBytes(6).toString('hex'),
        at: now(), mode: 'real', status: 'running', key: keyX,
        request: vX.request, executed: false, verifyAttempts: [], errors: []
      };
      upsertExecution(recX);
      audit('L3_SUBMIT', '真实执行已提交：' + (vX.request.title || vX.request.names.join(',')),
        { id: recX.id, from: vX.request.srcDrive, to: vX.request.dstDrive, names: vX.request.names.length });

      /* 后台异步跑：回读轮询可能持续数分钟，不能把 HTTP 请求挂住 */
      setImmediate(function () {
        var cfgX = loadState().config;
        var oX2 = openlistConfig(cfgX);
        Executor.run(adapterFor(cfgX), vX.request, {
          config: oX2,
          verifyTimeoutMs: Number(cfgX.CINE_L3_VERIFY_TIMEOUT_MS) || undefined,
          rapidWindowMs: Number(cfgX.CINE_L3_RAPID_WINDOW_MS) || undefined,
          findExisting: function (k) {
            var l = loadState().executions || [];
            for (var j = 0; j < l.length; j++) {
              if (l[j].key === k && l[j].status === 'verified' && l[j].id !== recX.id) return l[j];
            }
            return null;
          }
        }).then(function (rep) {
          rep.id = recX.id; rep.key = keyX;
          upsertExecution(rep);
          audit('L3_DONE', '真实执行完成：' + rep.status + '（回读 ' + (rep.verifyAttempts || []).length + ' 次）',
            { id: rep.id, status: rep.status, executed: rep.executed, error: rep.error || null });
        }).catch(function (e) {
          var fail = Object.assign({}, recX, { status: 'failed', error: e.message, finishedAt: now() });
          upsertExecution(fail);
          audit('L3_ERROR', '真实执行异常：' + e.message, { id: recX.id });
        });
      });

      return json(res, 202, {
        ok: true, id: recX.id, status: 'running', mode: 'real',
        note: '已后台提交；轮询 GET /api/execute?id=' + recX.id + ' 查看回读证据。'
      });
    });
  }
  if (p === '/api/execute/recheck' && method === 'POST') {
    return readBody(req).then(function (b) {
      var rec = executionById(b.id);
      if (!rec) return json(res, 404, { error: '未找到执行记录：' + b.id });
      if (!l3On()) return json(res, 403, { error: 'L3 未开启' });
      var cfgR = loadState().config;
      return Executor.recheck(adapterFor(cfgR), rec, { config: openlistConfig(cfgR) })
        .then(function (r) {
          if (r.ok && r.verified) {
            var stR = loadState();
            for (var iR = 0; iR < (stR.executions || []).length; iR++) {
              if (stR.executions[iR].id === rec.id) {
                stR.executions[iR].status = 'verified';
                stR.executions[iR].recheckedAt = r.at;
                stR.executions[iR].evidence = Object.assign({}, stR.executions[iR].evidence, { recheck: r.checks });
                break;
              }
            }
            saveState(stR);
            audit('L3_RECHECK', '复核通过，解除挂起', { id: rec.id });
          }
          return json(res, 200, r);
        });
    });
  }

  if (p === '/api/tasks' && method === 'GET') return json(res, 200, { tasks: loadState().tasks });
  if (p === '/api/tasks' && method === 'POST') {
    return readBody(req).then(function (b) {
      var scenario = b.scenario || 'S1';
      var contract = b.contract || Demo.getContract(scenario);
      var st = loadState();
      var task = {
        id: crypto.randomBytes(6).toString('hex'), createdAt: now(),
        title: b.title || contract.title || '未命名',
        scenario: scenario, contract: contract, status: 'draft', lastRun: null
      };
      st.tasks.unshift(task); saveState(st);
      audit('TASK_CREATE', '新建任务：' + task.title, { id: task.id });
      return json(res, 201, { task: task });
    });
  }

  var runMatch = p.match(/^\/api\/tasks\/([a-f0-9]+)\/run$/);
  if (runMatch && method === 'POST') {
    return readBody(req).then(function (b) {
      var st = loadState();
      var task = st.tasks.filter(function (t) { return t.id === runMatch[1]; })[0];
      if (!task) return json(res, 404, { error: '任务不存在' });
      var contract = (b && b.contract) || task.contract;
      var out = execute(contract, (b && b.scenario) || task.scenario);
      st = loadState();
      st.tasks.forEach(function (t) { if (t.id === task.id) { t.status = 'ran'; t.lastRun = out.record; } });
      saveState(st);
      return json(res, 200, out);
    });
  }
  var delMatch = p.match(/^\/api\/tasks\/([a-f0-9]+)$/);
  if (delMatch && method === 'DELETE') {
    var st2 = loadState();
    var before = st2.tasks.length;
    st2.tasks = st2.tasks.filter(function (t) { return t.id !== delMatch[1]; });
    saveState(st2);
    audit('TASK_DELETE', '删除任务 ' + delMatch[1]);
    return json(res, 200, { removed: before - st2.tasks.length });
  }

  if (p === '/api/config' && method === 'GET') {
    var cfgNow = loadState().config;
    return json(res, 200, {
      config: redactConfig(cfgNow),          // 密钥键整个不返回，只给 _present
      keys: CONFIG_KEYS,
      aliases: DRIVE_ALIAS,
      defaults: OpenList.DEFAULT_CONFIG,
      deprecated: LEGACY_KEYS,
      secrets: SECRET_CONFIG_KEYS,
      secretRule: 'GET 不回显密钥；POST 时密钥留空 = 保留原值，传 "__CLEAR__" 才清空。',
      note: '配置的是 OpenList 服务（地址 / API Token / 各盘在 OpenList 内的路径），不是本地挂载目录。'
        + '键名可用完整环境变量名或简写（url/token/115/quark）。'
    });
  }
  if (p === '/api/config' && method === 'POST') {
    return readBody(req).then(function (b) {
      var st3 = loadState(), changed = [], ignored = [], kept = [], cleared = [];
      var incoming = {};
      Object.keys(b).forEach(function (raw) {
        var k = normalizeConfigKey(raw);
        if (!k) { ignored.push(raw); return; }
        incoming[k] = b[raw];
      });
      Object.keys(incoming).forEach(function (k) {
        var v = incoming[k];
        if (SECRET_CONFIG_KEYS.indexOf(k) >= 0) {
          if (v === '' || v == null) { kept.push(k); return; }             // 留空 = 保留原值
          if (v === CLEAR_SENTINEL) {
            /* 管理口令不允许清空：清空后写接口会全部 401，把自己锁在外面 */
            if (k === 'CINE_ADMIN_TOKEN') { kept.push(k); return; }
            delete st3.config[k]; cleared.push(k); return;
          }
          if (/\*\*\*|••|已配置/.test(String(v))) { kept.push(k); return; } // 回显占位符
        }
        st3.config[k] = String(v == null ? '' : v);
        changed.push(k);
      });
      saveState(st3);
      audit('CONFIG', '更新 OpenList 配置：' + (changed.join(', ') || '无有效键')
        + (kept.length ? '（密钥保留 ' + kept.join(',') + '）' : '')
        + (cleared.length ? '（清除 ' + cleared.join(',') + '）' : '')
        + (ignored.length ? '（忽略 ' + ignored.join(',') + '）' : ''));
      return json(res, 200, {
        config: redactConfig(st3.config), changed: changed, ignored: ignored,
        kept: kept, cleared: cleared,
        adapters: configSummary(st3.config)
      });
    });
  }
  /* ---------------------------------------------- v0.6 新增 API */
  if (p === '/api/openlist/storages' && method === 'GET') {
    return realStorages(loadState().config).then(function (r) {
      audit('OPENLIST_STORAGES', '核对实际挂载存储：' + r.storages.length + ' 个');
      return json(res, 200, {
        ok: r.ok, httpStatus: r.httpStatus, storages: r.storages,
        hint: '这些是 OpenList 管理页里真实挂载的虚拟路径。① 的盘路径应填这里的 mountPath，'
          + '不是飞牛本地文件夹，也不要求本地有映射。'
      });
    }).catch(function (e) { return json(res, 200, { ok: false, error: e.message, storages: [] }); });
  }

  /* ---- 作品笔记 ---- */
  if (p === '/api/notes' && method === 'GET') {
    var stN = loadState();
    return json(res, 200, {
      notes: stN.notes || {},
      summaries: Object.keys(stN.notes || {}).map(function (k) { return Notes.summary(stN.notes[k]); }),
      noteKeyRule: '规范化片名|年份|类型；同一作品跨场景共用一份笔记。',
      editable: ['negativeKeywords', 'aliases', 'preferredGroups', 'removeDenylist', 'clearDenylist', 'clearNegativeKeywords']
    });
  }
  if (p === '/api/notes' && method === 'POST') {
    return readBody(req).then(function (b) {
      var stNP = loadState();
      var key = String(b.key || Notes.noteKey(b.contract || {}));
      var contract = b.contract || { title: key.split('|')[0], year: key.split('|')[1], type: key.split('|')[2] };
      var merged = Notes.mergeManual(stNP.notes[key], contract, b.patch || b);
      stNP.notes[key] = merged;
      saveState(stNP);
      audit('NOTES_EDIT', '人工编辑作品笔记：' + key, { fields: Object.keys(b.patch || b) });
      return json(res, 200, { note: merged, summary: Notes.summary(merged) });
    });
  }
  if (p === '/api/notes' && method === 'DELETE') {
    return readBody(req).then(function (b) {
      var stND = loadState();
      var key = String(b.key || '');
      var had = !!stND.notes[key];
      delete stND.notes[key];
      saveState(stND);
      audit('NOTES_DELETE', '删除作品笔记：' + key, { existed: had });
      return json(res, 200, { removed: had, key: key });
    });
  }

  /* ---- 巡检配置 ---- */
  if (p === '/api/patrol' && method === 'GET') {
    var stPG = loadState();
    var v = Patrol.validate(stPG.patrol);
    return json(res, 200, {
      patrol: redactPatrol(v.cfg),
      valid: v.ok, errors: v.errors,
      limits: { maxSweepTimes: Patrol.MAX_SWEEP_TIMES, maxConcurrentRuns: Patrol.MAX_CONCURRENCY },
      defaults: redactPatrol(Patrol.defaultPatrol()),
      sweepClaims: stPG.sweepClaims || {},
      recentRuns: (stPG.patrolRuns || []).slice(0, 5),
      secretRule: 'GET 不回显推送凭据；POST 时凭据留空 = 保留原值，传 "__CLEAR__" 才清空。'
    });
  }
  if (p === '/api/patrol' && method === 'POST') {
    return readBody(req).then(function (b) {
      var stPP = loadState();
      var oldNotify = (stPP.patrol && stPP.patrol.notify) || {};
      var v = Patrol.validate(Object.assign({}, stPP.patrol, b.patrol || b));
      if (!v.ok) return json(res, 400, { ok: false, errors: v.errors });
      var merged = mergeSecrets((b.patrol || b).notify || {}, oldNotify, SECRET_NOTIFY_KEYS);
      v.cfg.notify = Object.assign({}, v.cfg.notify, merged.obj);
      stPP.patrol = v.cfg;
      saveState(stPP);
      audit('PATROL_CONFIG', '更新巡检配置：' + (v.cfg.enabled ? '启用' : '停用')
        + ' / 时间点 ' + v.cfg.dailySweepTimes.join(',') + ' / 渠道 ' + v.cfg.notify.channel,
        { keptSecrets: merged.changed.length, clearedSecrets: merged.cleared.length });
      return json(res, 200, {
        ok: true, patrol: redactPatrol(v.cfg), errors: v.errors,
        secretChanged: merged.changed, secretCleared: merged.cleared
      });
    });
  }
  if (p === '/api/patrol/run' && method === 'POST') {
    var depsRun = {
      loadState: loadState, saveState: saveState, audit: audit,
      execute: execute, probe: function () { return realProbe(loadState().config); },
      sendNotify: sendNotify,
      rerunSubscription: function (subId) {
        return runSubscriptionSweep({ trigger: 'patrol', onlyIds: [subId] });
      }
    };
    return Patrol.runOnce(depsRun, { trigger: 'manual', slots: [] })
      .then(function (rep) { return json(res, 200, { ok: true, report: rep }); })
      .catch(function (e) { return json(res, 500, { ok: false, error: e.message }); });
  }
  if (p === '/api/patrol/runs' && method === 'GET') {
    return json(res, 200, { runs: (loadState().patrolRuns || []).slice(0, 50) });
  }

  /* ------------------------------------------------------------------
   * v0.17 追更订阅 API
   *   GET    /api/subscriptions            列表（配置脱敏）
   *   POST   /api/subscriptions            新建（剧集型 / 分享型）
   *   POST   /api/subscriptions/:id/update 改状态/字段
   *   DELETE /api/subscriptions/:id        删除
   *   POST   /api/subscriptions/run        立即巡检一次（真实落盘）
   *   GET    /api/subscriptions/runs       巡检历史
   *   GET    /api/subscriptions/config     订阅配置（TMDB key 只显示是否已配）
   *   POST   /api/subscriptions/config     改配置
   * ------------------------------------------------------------------ */
  /* v0.27.49：落盘目录预览（只读）。前端选完目录就显示「将落到 X」，
   * 与巡检/落盘同一个函数，杜绝「按钮说存 A、结果建出 A/B」。 */
  if (p === '/api/target/preview' && method === 'GET') {
    var pvParent = Subs.cleanDirInput(u.searchParams.get('dir') || '');
    var pvTitle = str(u.searchParams.get('title'));
    var pvYear = str(u.searchParams.get('year'));
    var pvSeason = num(u.searchParams.get('season'));
    var pvDir = Subs.renderTarget({ principalDir: pvParent, title: pvTitle, year: pvYear, season: pvSeason }, 1);
    return json(res, 200, {
      ok: true, parentDir: pvParent, title: pvTitle, target: pvDir,
      creates: Math.max(0, pvDir.split('/').filter(function (x) { return x; }).length
        - pvParent.split('/').filter(function (x) { return x; }).length),
      note: 'target 就是最终落盘目录；creates=0 表示目录已存在、不会再新建文件夹。'
    });
  }
  if (p === '/api/quality/pending' && method === 'GET') {
    var stQP = loadState();
    var qList = (stQP.qualityPending || []).map(function (x) {
      var subQ = (stQP.subscriptions || []).filter(function (y) { return str(y.id) === str(x.subId); })[0];
      var epsQ = (x.files || []).map(function (f) { return Number(epFromFname(str(f.name))) || 0; })
        .filter(function (n) { return n > 0; });
      return {
        key: str(x.key), subId: str(x.subId), subTitle: str((subQ && subQ.title) || ''),
        title: str(x.title || '').slice(0, 60), targetDir: str(x.targetDir || ''),
        episodes: epsQ.slice(0, 8), attempts: Number(x.attempts) || 0, state: str(x.state || ''),
        lastAt: str(x.lastAt || ''), lastError: str(x.lastError || ''),
        files: (x.files || []).slice(0, 4).map(function (f) {
          return { name: str(f.name), sizeBytes: Number(f.sizeBytes) || 0 };
        })
      };
    });
    return json(res, 200, { ok: true, count: qList.length, items: qList });
  }
  if (p === '/api/quality/pending' && method === 'POST') {
    return readBody(req).then(function (b) {
      var keyQ = str(b && b.key), actQ = str(b && b.action);
      if (!keyQ) return json(res, 400, { ok: false, error: '缺 key' });
      if (actQ === 'recheck') {
        return mutateState(function (st) {
          var itQ = (st.qualityPending || []).filter(function (x) { return str(x.key) === keyQ; })[0];
          if (!itQ) return false;
          itQ.lastAt = ''; itQ.attempts = 0; itQ.state = '';
          return true;
        }).then(function (foundQ) {
          if (!foundQ) return json(res, 404, { ok: false, error: '待复核项目不存在' });
          processQualityPendingQueue().catch(function () {});
          return json(res, 200, { ok: true, action: 'recheck' });
        });
      }
      if (actQ === 'confirm') {
        /* 用户认可这个文件：收下这一集并计入已收，同时把该剧的「允许非 4K」打开，后续同清晰度不再拦。 */
        return mutateState(function (st) {
          var itQ = (st.qualityPending || []).filter(function (x) { return str(x.key) === keyQ; })[0];
          if (!itQ) return false;
          var epsQ = (itQ.files || []).map(function (f) { return Number(epFromFname(str(f.name))) || 0; })
            .filter(function (n) { return n > 0; });
          var subQ = (st.subscriptions || []).filter(function (y) { return str(y.id) === str(itQ.subId); })[0];
          if (subQ && epsQ.length) {
            var curQ = (subQ.collected || []).slice();
            epsQ.forEach(function (n) { if (curQ.indexOf(n) < 0) curQ.push(n); });
            var rQ = Subs.applyReconcile(subQ, curQ);
            subQ.collected = rQ.after;
            subQ.progress = rQ.progress;
            if (rQ.status) subQ.status = rQ.status;
            subQ.allowNon4k = true;
          }
          st.qualityPending = (st.qualityPending || []).filter(function (x) { return str(x.key) !== keyQ; });
          return true;
        }).then(function (foundQ) {
          if (!foundQ) return json(res, 404, { ok: false, error: '待复核项目不存在' });
          audit('QUALITY_CONFIRM', '确认收下待复核文件：' + keyQ, { key: keyQ });
          return json(res, 200, { ok: true, action: 'confirm' });
        });
      }
      if (actQ === 'refind') {
        /* 不认可这个文件：移出队列，并把这几集从「已收」退回，等下一轮重新找。 */
        return mutateState(function (st) {
          var itQ2 = (st.qualityPending || []).filter(function (x) { return str(x.key) === keyQ; })[0];
          if (!itQ2) return false;
          var epsQ2 = (itQ2.files || []).map(function (f) { return Number(epFromFname(str(f.name))) || 0; })
            .filter(function (n) { return n > 0; });
          var subQ2 = (st.subscriptions || []).filter(function (y) { return str(y.id) === str(itQ2.subId); })[0];
          if (subQ2 && epsQ2.length) {
            var keepQ = (subQ2.collected || []).filter(function (n) { return epsQ2.indexOf(Number(n)) < 0; });
            var rQ2 = Subs.applyReconcile(subQ2, keepQ);
            subQ2.collected = rQ2.after;
            subQ2.progress = rQ2.progress;
            if (rQ2.status) subQ2.status = rQ2.status;
          }
          st.qualityPending = (st.qualityPending || []).filter(function (x) { return str(x.key) !== keyQ; });
          return true;
        }).then(function (foundQ) {
          if (!foundQ) return json(res, 404, { ok: false, error: '待复核项目不存在' });
          audit('QUALITY_REFIND', '标记重新找资源：' + keyQ, { key: keyQ });
          return json(res, 200, { ok: true, action: 'refind' });
        });
      }
      if (actQ === 'drop') {
        return mutateState(function (st) {
          var foundQ = (st.qualityPending || []).some(function (x) { return str(x.key) === keyQ; });
          st.qualityPending = (st.qualityPending || []).filter(function (x) { return str(x.key) !== keyQ; });
          return foundQ;
        }).then(function (foundQ) {
          if (!foundQ) return json(res, 404, { ok: false, error: '待复核项目不存在' });
          audit('QUALITY_DROP', '移出待复核队列：' + keyQ, { key: keyQ });
          return json(res, 200, { ok: true, action: 'drop' });
        });
      }
      return json(res, 400, { ok: false, error: '未知 action' });
    });
  }

  if (p === '/api/subscriptions' && method === 'GET') {
    var stSL = loadState();
    var savesSL = (stSL.saves || []).slice(-500);
    /* v0.27.39：落盘地址永远是 115；阿里/夸克只作临时转存单独展示。
     * 老订阅没写过地址的，按标题从历史 saves 回填最近一次落点，并结合 relayJobs 判断中转状态。 */
    function backfillSaveAddr(o) {
      var t = str(o.title).replace(/\s+/g, '');
      var latest = null;
      for (var i = savesSL.length - 1; i >= 0; i--) {
        var r0 = savesSL[i];
        if (!r0 || !r0.ok) continue;
        var d0 = str(r0.targetDir).replace(/\s+/g, '');
        if (!t || d0.indexOf(t) < 0) continue;
        latest = r0;
        break;
      }
      if (!latest) {
        o.principalSink = o.principalSink || '115';
        return;
      }
      var dir = str(latest.targetDir);
      var sink = str(latest.sink && (latest.sink.brand || latest.sink));
      o.principalSink = '115';
      /* v0.27.41.1：订阅里已有用户显式选定的目录（带年份/TMDB 后缀）时，不用历史落点覆盖它，
       * 否则首页显示和下一次落盘会被旧目录拉回去，又新建一个文件夹。 */
      if (!o.principalDir) o.principalDir = Subs.cleanDirInput(dir);
      o.lastSave = {
        sink: sink, dir: dir, at: str(latest.at || ''),
        pending: !!(latest.pending || (latest.verification && !latest.verification.ok)),
        method: str(latest.method), files: (latest.files || []).length
      };
      o.lastSaveAt = str(latest.at || '');
      if (sink && sink !== '115') {
        var jobs = (stSL.relayJobs || []).filter(function (j) {
          return j && (str(j.srcDir).indexOf('/' + dir) >= 0 || str(j.dstDir).indexOf('/' + dir) >= 0);
        });
        var rs;
        if (jobs.length) {
          rs = jobs.some(function (j) { return j.state === 'done' || j.state === 'superseded'; }) ? 'done'
            : (jobs.some(function (j) { return j.state === 'failed'; }) ? 'failed' : 'pending'); /* v0.31.36 superseded 按 done 展示 */
        } else {
          /* 没有中转任务：刚落盘 10 分钟内算「待提交」，更久就是停在临时盘没人搬 */
          rs = (Date.now() - Date.parse(str(latest.at))) < 10 * 60000 ? 'pending' : 'stalled';
        }
        o.relayState = o.relayState || rs;
        /* v0.29.13：临存里还有「账本未计」的集时不能标 done —— 之前一律 done 会把
         * 「正在搬运」直接抹掉，用户在任何一端都看不到过程。只有全部进了 115 才清 staging。 */
        var stgEps = Array.isArray(o.staging && o.staging.episodes)
          ? o.staging.episodes.map(function (e) { return Number(e) || 0; }).filter(function (e) { return e > 0; })
          : [];
        var colSet = {};
        (o.collected || []).forEach(function (e) { colSet[Number(e)] = 1; });
        var unlanded = stgEps.filter(function (e) { return !colSet[e]; });
        if (stgEps.length && !unlanded.length) o.relayState = 'done';
        if (o.relayState === 'done') {
          if (unlanded.length) o.relayState = 'pending';
          else o.staging = null;
        } else if (!o.staging) {
          o.staging = { sink: sink, dir: dir, at: str(latest.at || ''), episodes: [] };
        }
        /* 给界面一份「搬运进度摘要」：各端都不再靠猜（刷新页面才更新，不做实时推送） */
        if (o.staging && o.staging.sink && o.staging.sink !== '115') {
          var stgEpsNow = Array.isArray(o.staging.episodes)
            ? o.staging.episodes.map(function (e) { return Number(e) || 0; }).filter(function (e) { return e > 0; })
            : stgEps;
          var since6h = Date.now() - 6 * 3600 * 1000;
          var recent = (stSL.relayJobs || []).filter(function (jb) {
            return jb && str(jb._subId) === str(o.id) && (Number(jb.submittedAt) || 0) >= since6h;
          });
          o.relayInfo = {
            sink: str(o.staging.sink), state: str(o.relayState || ''),
            episodes: stgEpsNow, total: stgEpsNow.length,
            landed: stgEpsNow.filter(function (e) { return colSet[e]; }).length,
            pending: recent.filter(function (jb) { return !jb.state || jb.state === 'pending'; }).length,
            failed: recent.filter(function (jb) { return jb.state === 'failed'; }).length,
            superseded: recent.filter(function (jb) { return jb.state === 'superseded'; }).length, /* v0.31.36 */
            at: str(o.staging.at || ''), cleanAt: str(o.staging.cleanAt || '')
          };
        }
      } else {
        o.relayState = 'done';
        o.staging = null;
      }
    }
    var list = (stSL.subscriptions || []).map(function (x) {
      var o = cloneSimple(x);
      /* v0.27.42：策略枚举改名（relay/search → chain）后，历史值读取时归一到新口径，只影响展示与前端选中项。 */
      if (o.fallback !== 'quark' && o.fallback !== 'manual') o.fallback = 'chain';
      backfillSaveAddr(o);
      /* v0.27.82：后台延迟复核的集数，首页订阅卡直接给「清晰度待复核」徽标 */
      o.qualityPendingCount = (stSL.qualityPending || []).filter(function (p) {
        return str(p.subId) === str(o.id);
      }).reduce(function (n, p) { return n + ((p.files || []).length || 1); }, 0);
      o.statusLabel = Subs.statusLabel(o.status);
      o.nextTarget = Subs.renderTarget(o, Math.max.apply(null, [0].concat(o.collected || [])) + 1);
      /* v0.27.49：把「实际会落到哪个目录」直接摊给界面，用户不用猜片名文件夹建不建。
       * 与巡检落盘用的是同一个函数，展示即真相。 */
      o.targetPreview = o.nextTarget;
      /* v0.28.9：lastSave.dir 可能是改名前/搬迁前的旧路径，API 和脚本直接读会被带偏。
         这里只做展示层归一：dir 指向当前真实目标，原值保留在 dirLegacy 里可追溯。 */
      if (o.lastSave && o.lastSave.dir && o.nextTarget && String(o.lastSave.dir) !== String(o.nextTarget)) {
        o.lastSave = Object.assign({}, o.lastSave, {
          dir: o.nextTarget, dirLegacy: o.lastSave.dir,
          files: (o.collected || []).length, filesLegacy: o.lastSave.files
        });
      }
      /* v0.23：GET 时即时算进度——progress 原本只在巡检时生成，界面刷新会读不到。
         口径与巡检一致：起点到权威的缺口、早于起点的集数单列，不改补集触发。 */
      /* v0.28.9（Libin 2026-11-27）：progress 不能在账本里“冷冻”。
       * 落盘/对账只改 collected，不一定顺手重写 progress，旧 progress 会让首页刷新后
       * 仍显示「已收 0 / 未定」。这里每次 GET 都按当前 collected + authorityTotal 重算；
       * 综艺按期重算，剧集按集重算，口径与巡检完全一致。 */
      if (typeof Subs.computeProgress === 'function') o.progress = Subs.computeProgress(o);
      /* v0.28.9：complete 只表示「当前目标区间已齐」，不代表全剧完结；
         显式给范围语义，避免外部脚本把 plannedTotal > total 的剧误判成全剧终。 */
      if (o.progress) {
        o.progress = Object.assign({}, o.progress, {
          completeScope: 'target-range',
          rangeComplete: !!o.progress.complete,
          plannedRemaining: Math.max(0, (Number(o.plannedTotal) || 0) - (Number(o.progress.total) || 0))
        });
      }
      /* 缺口集号也按当前账本重算，界面刷新就能直接写「缺第 13-17 集」，不再依赖旧字段。 */
      var refreshedMissing = missingEpisodesFor(o, o.progress);
      /* 权威总集数暂时未知时保留最近一次已知缺口，不把数据不足显示成“没有缺集”。 */
      if (refreshedMissing !== null) o.missingEpisodes = refreshedMissing;
      /* v0.27.54：告诉界面「这个目录是跟别的订阅共用的」——共用时「已收」只能数自己跟踪区间内的集 */
      if (o.progress && typeof Subs.sharesTarget === 'function') {
        o.progress = Object.assign({}, o.progress, { shared: Subs.sharesTarget(o, stSL.subscriptions) });
      }
      /* v0.27.83：progress 先算完再出更新标签，避免「已更新完」和「待补」同时出现。 */
      o.updateLabel = subscriptionUpdateLabel(o);
      /* v0.27.90：界面直接显示「继续搜 / 等更新后再搜」，不把这段判断散在前端。 */
      o.searchPlan = subscriptionSearchPlan(o);
      return o;
    });
    /* 旧订阅没有 plannedTotal 时补一次 TMDB 规划集数（结果有 24h 缓存）；
     * TMDB 不可用就保持空，界面显示「计划未定」，不拿已播数冒充计划数。 */
    var plannedFill = Promise.all(list.map(function (o) {
      if (Number(o.plannedTotal) > 0 || !o.tmdbId || o.kind === 'share') return Promise.resolve();
      return Tmdb.seriesStatus(o.tmdbId, tmdbOpts(stSL)).then(function (e) {
        var p = Subs.plannedTotalOf(e, o);
        if (p > 0) o.plannedTotal = Math.max(p, Number(o.authorityTotal) || 0);
      }).catch(function () {});
    }));
    /* v0.24.0（裁决8 约束1）：平铺遗留文件单列 legacyFlat 给 Libin 看得见（哪部装不下、哪些集、多大），
     * 只做只读展示，绝不迁移、绝不改名、绝不删除、绝不混入 collected / 完成态。 */
    return Promise.all([plannedFill, Promise.all(list.map(function (o) { return legacyFlatFor(o); }))]).then(function (rs) {
      var lf = rs[1];
      list.forEach(function (o, i) { if (lf[i]) o.legacyFlat = lf[i]; });
      var cfgSL = stSL.subscriptionConfig || {};
      var lastRunSL = (stSL.subscriptionRuns || [])[0] || null;
      var pcSL = paceCfg(cfgSL);
      var ivSL = pcSL.metaIntervalMin;
      /* v0.27.69：倒计时按剧计时——这里给界面一个“全库最早到点”的汇总口径：
       * 有剧在等就取最早的那个 nextAt；全都没到点才显示 ok。 */
      var gSL = { ok: true, nextAt: 0, reason: '' };
      (stSL.subscriptions || []).forEach(function (sSL) {
        if (!sSL || (sSL.status !== 'active' && sSL.status !== 'standing')) return;
        /* 只统计“真的还有缺口”的剧；零缺口的剧即便刚搜过也不算“在等” */
        if (uncoveredGaps(sSL).length <= 0) return;
        var gOne = searchGate(stSL, Date.now(), sSL);
        if (gOne.ok) return;
        if (!gSL.nextAt || (gOne.nextAt && gOne.nextAt < gSL.nextAt)) {
          gSL = { ok: false, nextAt: gOne.nextAt, reason: gOne.reason };
        }
      });
      /* 下一轮不再按“最旧 lastCheck + 60 分钟”算，而是：有档期取档期，无档期取 lastCheck + 24h。 */
      var nextAuto = 0;
      (stSL.subscriptions || []).forEach(function (s) {
        if (!s || (s.status !== 'active' && s.status !== 'standing')) return;
        var at = nextSubscriptionCheckAt(s, Date.now(), pcSL.metaIntervalMin * 60000);
        if (!nextAuto || at < nextAuto) nextAuto = at;
      });
      var nextAutoTxt = '无订阅';
      if (nextAuto) {
        var bjAuto = new Date(nextAuto + 8 * 3600 * 1000).toISOString();
        nextAutoTxt = bjAuto.slice(0, 10) + ' ' + bjAuto.slice(11, 16) + '（北京）';
      }
      return json(res, 200, {
        subscriptions: list, count: list.length, version: Subs.VERSION,
        config: subscriptionCfgPublic(stSL),
        /* v0.27.2/v0.27.3：把「什么时候该跑、上一轮跑没跑」摊开给界面看，
         * 治「规则允许却看不到动作」的黑箱感 */
        schedule: {
          enabled: cfgSL.enabled !== false,
          mode: 'plan',
          intervalMin: ivSL,
          metaIntervalMin: ivSL,
          searchIntervalMin: pcSL.searchIntervalMin,
          searchWindowStart: pcSL.searchWindowStart,
          searchWindowEnd: pcSL.searchWindowEnd,
          searchWindowText: pcSL.searchWindowStart + '–' + pcSL.searchWindowEnd,
          searchOpenNow: !!gSL.ok,
          searchGateReason: gSL.reason || '',
          lastSearchAt: cfgSL.lastSearchAt || '',
          nextSearchAt: pcSL.searchIntervalMin === 0 ? ''
            : (gSL.nextAt ? new Date(gSL.nextAt).toISOString() : ''),
          sweepHour: cfgSL.sweepHour || '07:00',
          nextSweepAt: nextAutoTxt,
          lastRunAt: (lastRunSL && lastRunSL.at) || '',
          lastRunTrigger: (lastRunSL && lastRunSL.trigger) || '',
          lastRunSaved: lastRunSL ? (lastRunSL.saved || 0) : 0,
          lastRunBlocked: lastRunSL ? (lastRunSL.blocked || 0) : 0,
          lastRunHiresBlocked: lastRunSL ? (lastRunSL.hiresBlocked || 0) : 0,
          catchUpRule: '有明确更新档期：档期到点前等待，到点后进入元数据核验；无档期元数据间隔基准 ' + pcSL.metaIntervalMin
            + ' 分钟，稳定后逐步放宽、发现新集回到基准；已播缺集按每轮最多 3 部自动搜索，连续无可用源按 20/60/120/360 分钟退避，有实际补到的集则 20 分钟后继续查剩余缺集；在途 115/CD2 任务先等 10 分钟核验；搜索时段限制不变。'
        },
        runs: (stSL.subscriptionRuns || []).slice(0, 10)
      });
    });
  }
  if (p === '/api/subscriptions' && method === 'POST') {
    return readBody(req).then(function (b) {
      /* Muse 2026-12-25 auto: 创建规范化+幂等合并。
       * 用户只搜+点订阅：后端补整剧 season=0/seasonMap/装饰目录/主盘/allowNon4k，
       * 已有同剧合并返回 merged（不再 400），分季碎片自动吸收；建完自动开巡收纳。 */
      return createOrMergeSubscription(b || {}).then(function (r) {
        if ((r.sub.kind || 'series') === 'series' && r.sub.status !== 'paused') {
          setImmediate(function () {
            runSubscriptionSweep({ trigger: 'manual-check', onlyIds: [r.sub.id] }) /* 点订阅=显式动作，不受搜索时段限制 */.catch(function (e) {
              audit('SUB_ADD_SWEEP_ERR', '订阅后自动巡检异常：' + str(e && e.message).slice(0, 100), { id: r.sub.id });
            });
          });
        }
        return json(res, 200, { ok: true, subscription: r.sub, merged: !!r.merged,
          created: !!r.created, absorbed: r.absorbed || [] });
      }).catch(function (e) {
        return json(res, Number(e && e.statusCode) || 400,
          { ok: false, error: str(e && e.message || e), errors: (e && e.errors) || undefined });
      });
    });
  }
  if ((p.indexOf('/api/subscriptions/') === 0) && /\/update$/.test(p) && method === 'POST') {
    var idUp = decodeURIComponent(p.slice('/api/subscriptions/'.length, -'/update'.length));
    return readBody(req).then(function (b) {
      var stSU = loadState(), found = -1;
      (stSU.subscriptions || []).forEach(function (x, i) { if (x.id === idUp) found = i; });
      if (found < 0) return json(res, 404, { ok: false, error: '订阅不存在' });
      stSU.subscriptions[found] = Subs.update(stSU.subscriptions[found], b || {});
      if (b && Object.prototype.hasOwnProperty.call(b, 'status')) {
        delete stSU.subscriptions[found].wantedPreviousStatus;
        delete stSU.subscriptions[found].wantedPauseOwner;
      }
      saveState(stSU);
      audit('SUB_UPDATE', '更新订阅：' + stSU.subscriptions[found].title, { id: idUp, status: stSU.subscriptions[found].status });
      return json(res, 200, { ok: true, subscription: stSU.subscriptions[found] });
    });
  }
  if ((p.indexOf('/api/subscriptions/') === 0) && method === 'DELETE') {
    var idDel = decodeURIComponent(p.slice('/api/subscriptions/'.length));
    var stSD = loadState(), before = (stSD.subscriptions || []).length;
    var deletedSub = (stSD.subscriptions || []).filter(function (x) { return x.id === idDel; })[0];
    stSD.subscriptions = (stSD.subscriptions || []).filter(function (x) { return x.id !== idDel; });
    /* 删除自动订阅时同步移除其持久意图，避免后台下次 tick 又把订阅建回来。 */
    if (deletedSub && deletedSub.wantedId) {
      stSD.wanted = (stSD.wanted || []).filter(function (w) { return w.id !== deletedSub.wantedId; });
    }
    saveState(stSD);
    audit('SUB_DELETE', '删除订阅 ' + idDel, { removed: before - stSD.subscriptions.length,
      removedWanted: deletedSub && deletedSub.wantedId ? 1 : 0 });
    return json(res, 200, { ok: true, removed: before - stSD.subscriptions.length,
      removedWanted: deletedSub && deletedSub.wantedId ? 1 : 0 });
  }
  /* v0.27.62（Libin 口径定死）：单剧「重搜」= 立即搜，不是查。
   * 跳过元数据轮（不先看已播/不先回读做判断），直接对这一部强制搜一轮资源；
   * 仍走完整条 验活/选源/4K闸/落盘 链路，缺集才会产生动作。 */
  /* v0.27.76：单剧「问一次官方页」。不搜资源、不落盘，只把官方排档期最新集数拉回来落账。
   * 用途：排障时确认某部剧的官方页是否可达、解析出的 latest/total 是否正确。 */
  if ((p.indexOf('/api/subscriptions/') === 0) && /\/platform$/.test(p) && method === 'POST') {
    var idPl = decodeURIComponent(p.slice('/api/subscriptions/'.length, -'/platform'.length));
    var stPl = loadState();
    var subPl = (stPl.subscriptions || []).filter(function (x) { return x.id === idPl; })[0];
    if (!subPl) return json(res, 404, { ok: false, error: '订阅不存在' });
    if (!subPl.platformSchedule || (!subPl.platformSchedule.url && !subPl.platformSchedule.platform)) {
      return json(res, 400, { ok: false, error: '这部订阅没有配置官方专辑页' });
    }
    /* v0.28.8（B 批）：单剧探针也统一走 applyPlatformResult，
       否则会把综艺的 varietyMode/期表覆盖掉、又退回「把期当集」的老口径 */
    var msPl = Date.now();
    var probeIdentityPl = JSON.stringify({
      title: subPl.title, year: subPl.year, season: subPl.season, tmdbId: subPl.tmdbId,
      kind: subPl.kind, platformSchedule: subPl.platformSchedule || {}
    });
    return PlatformSchedule.probe(subPl).then(function (r) {
      var okPl = !!(r && r.ok);
      return Promise.resolve(applyPlatformResult(subPl, r || {}, msPl)).then(function (psPl) {
        psPl.lastError = okPl ? '' : str((r && r.reason) || '未知').slice(0, 120);
        var plIdV = subPl.id;
        return mutateState(function (fresh) {
          var cur = (fresh.subscriptions || []).filter(function (x) { return x.id === plIdV; })[0];
          if (!cur) return 'missing';
          var currentIdentity = JSON.stringify({
            title: cur.title, year: cur.year, season: cur.season, tmdbId: cur.tmdbId,
            kind: cur.kind, platformSchedule: cur.platformSchedule || {}
          });
          if (currentIdentity !== probeIdentityPl) return 'stale';
          if (cur) cur.platformSchedule = psPl;
          return 'saved';
        }).then(function (saveResultPl) {
          if (saveResultPl === 'missing' || saveResultPl === 'stale') {
            var conflictPl = new Error(saveResultPl === 'missing'
              ? '订阅已删除，未应用过期的官方页结果'
              : '订阅的平台信息在探测期间已变化，请重新探测');
            conflictPl.statusCode = saveResultPl === 'missing' ? 404 : 409;
            if (saveResultPl === 'stale') audit('SUB_PLATFORM_STALE', '忽略过期的官方页探测结果：' + str(subPl.title), { id: idPl });
            throw conflictPl;
          }
          var isVarPl = !!psPl.varietyMode;
          audit(okPl ? 'SUB_PLATFORM' : 'SUB_PLATFORM_MISS',
            '官方排档期（单剧探针）' + str(subPl.title) + '：' + (okPl
              ? (isVarPl
                ? ('按期更新，最新第 ' + Number(psPl.periodLatest) + str(psPl.unit || '期')
                    + (Array.isArray(psPl.periods) && psPl.periods.length ? ('，共 ' + psPl.periods.length + ' 期可取') : '') + '，来源 ' + str(psPl.platform))
                : (psPl.latest ? ('页面第 ' + psPl.latest + ' 集' + (psPl.base ? ('，季偏移 +' + psPl.base + ' → 连续第 ' + psPl.absLatest + ' 集') : '')
                    + (psPl.total ? ('（全 ' + psPl.total + ' 集）') : '') + '，来源 ' + str(psPl.platform))
                  : ('只取到播出进度「' + str(psPl.label).slice(0, 60) + '」，按「期」更新不参与终点判定，来源 ' + str(psPl.platform))))
              : ('未取到确切集数（' + psPl.lastError + '）')),
            { id: idPl, latest: psPl.latest, abs: psPl.absLatest, variety: isVarPl, periodLatest: psPl.periodLatest });
          return psPl;
        });
      });
    }).then(function (psPl) {
      /* 综艺探完顺手做一次按期对账，前端立刻能看到「待补第N期」 */
      if (psPl && psPl.varietyMode) {
        return varietyTick(subPl, psPl).then(function () { return psPl; }).catch(function () { return psPl; });
      }
      return psPl;
    }).then(function (psPl) {
      var stCur = loadState();
      var subCur = (stCur.subscriptions || []).filter(function (x) { return x.id === idPl; })[0] || subPl;
      return json(res, 200, { ok: !psPl.lastError, platformSchedule: psPl, varietyLanded: subCur.varietyLanded, varietyPending: subCur.varietyPending || [] });
    }).catch(function (e) {
      return json(res, Number(e && e.statusCode) || 500, { ok: false, error: String((e && e.message) || e) });
    });
  }
  if ((p.indexOf('/api/subscriptions/') === 0) && /\/refresh$/.test(p) && method === 'POST') {
    var idRf = decodeURIComponent(p.slice('/api/subscriptions/'.length, -'/refresh'.length));
    var stRf = loadState();
    var subRf = (stRf.subscriptions || []).filter(function (x) { return x.id === idRf; })[0];
    if (!subRf) return json(res, 404, { ok: false, error: '订阅不存在' });
    return runSubscriptionSweep({ trigger: 'manual-force', onlyIds: [idRf] })
      .then(function (rep) {
        if (rep && rep.queued) {
          audit('SUB_REFRESH', '手动重搜已排队（巡检正在跑）：' + subRf.title, { id: idRf });
          return json(res, 200, { ok: true, queued: true, report: rep,
            message: '上一轮巡检还没跑完，已为你排队：这一轮结束后自动补搜这部' });
        }
        audit('SUB_REFRESH', '手动重搜（立即搜）' + subRf.title + '：新集 ' + (rep.newEpisodes || 0)
          + ' / 落盘 ' + (rep.saved || 0) + ' / 待处理 ' + (rep.pending || 0), { id: idRf });
        return json(res, 200, { ok: true, report: rep });
      })
      .catch(function (e) { return json(res, 500, { ok: false, error: String((e && e.message) || e) }); });
  }
  /* v0.27.42：手动补资源（最高权限）。用户在这条追更里粘任意一条链接——
   * 115 分享 / 夸克分享 / 磁力 / ed2k 都行。
   * 口径：这是用户亲手指定的资源，跳过预筛、黑名单、夸克 10GB 容量闸与 4K 硬闸（落盘结果会如实标出
   * 清晰度与「手动放行」）；只做三件事——按缺集挑文件、落进订阅的 115 目标目录、回读核对后落账。
   * 落账成功订阅回 active、清退避，自动链路继续跑。 */
  if ((p.indexOf('/api/subscriptions/') === 0) && /\/supply$/.test(p) && method === 'POST') {
    var idSup = decodeURIComponent(p.slice('/api/subscriptions/'.length, -'/supply'.length));
    return readBody(req).then(function (bSup) {
      var stU = loadState();
      var subU = (stU.subscriptions || []).filter(function (x) { return x.id === idSup; })[0];
      if (!subU) return json(res, 404, { ok: false, error: '订阅不存在' });
      var urlU = String((bSup && bSup.url) || '').trim();
      if (!urlU) return json(res, 400, { ok: false, error: '请粘贴一条资源链接（115 / 夸克 / 磁力 / 电驴都行）' });
      var passU = String((bSup && (bSup.passcode || bSup.password)) || '');
      var linkU = Save.parseLink(urlU, passU, subU.title);
      if (!linkU) return json(res, 400, { ok: false, error: '认不出这条链接（支持 115 / 夸克 / 磁力 / ed2k）' });
      var targetU = String((bSup && bSup.targetDir) || '').trim() || Subs.renderTarget(subU, Number(subU.startEpisode) || 1);
      var missU = [];
      (function () {
        var totU = Number(subU.authorityTotal) || 0, stEpU = Number(subU.startEpisode) || 1;
        for (var eU = stEpU; eU <= totU; eU++) if ((subU.collected || []).indexOf(eU) < 0) missU.push(eU);
      })();
      var candU = { url: urlU, passcode: passU, password: passU, title: subU.title };
      var probeU = Promise.resolve(null);
      if (missU.length && (linkU.brand === '115' || linkU.brand === 'quark')) {
        var credU = (credentialsMap()['115'] && credentialsMap()['115'].secret) || {};
        probeU = Promise.resolve(Probe.probeShare(urlU, passU, { cookie115: str(credU.cookie) }))
          .catch(function () { return null; });
      }
      return probeU.then(function (prU) {
        var optsU = { targetDir: targetU, maxTaskGB: 0, allowNon4K: true, resolutionOf: Pansou.resolutionOf, seasonMap: Array.isArray(subU.seasonMap) ? subU.seasonMap : [] };
        if (prU && prU.ok && missU.length && Logic.pickEpisodes && Logic.onlyNamesFor) {
          var planU = Logic.pickEpisodes(prU, missU, {
            season: Number(subU.season) || 0,
            seasonMap: Array.isArray(subU.seasonMap) ? subU.seasonMap : []
          });
          if (planU && planU.picks && planU.picks.length) {
            optsU.onlyNames = Logic.onlyNamesFor(planU.picks);
            optsU.onlyEpisodes = planU.picks.map(function (f) { return f.ep; });
          }
        }
        return Save.saveBatch([candU], credentialsMap(), optsU).then(function (savedU) {
          notifyTaskCut(savedU || []);
          persistSaves(savedU);
          syncSubsAfterSave(savedU).catch(function () {});
          var firstU = (savedU || [])[0] || {};
          audit('SUB_SUPPLY', '手动补资源 ' + subU.title + '：' + linkU.brand
            + (firstU.ok ? ' 已下发' : ' 失败：' + str(firstU.error).slice(0, 40))
            + (missU.length ? ('（按缺集 ' + missU.length + ' 集挑）') : '（无缺口，整包下发）'),
            { id: idSup, targetDir: targetU });
          var s2U = (loadState().subscriptions || []).filter(function (x) { return x.id === idSup; })[0];
          return runAutoSplit(s2U, { trigger: 'supply' }).catch(function () { return null; })
            .then(function () { return reconcileTopRead(s2U); }).then(function (lvU) {
            var recU = (lvU && lvU.ok && Array.isArray(lvU.eps)) ? lvU.eps : null;
            /* 2C：回读又是网络往返，落地时按 id 合并进最新账本 */
            return mutateState(function (fresh) {
              var cur = (fresh.subscriptions || []).filter(function (x) { return x.id === idSup; })[0];
              return applyManualSupplyReconcile(cur, recU, firstU);
            }).then(function (retU) {
              return json(res, 200, {
                ok: !!firstU.ok, brand: linkU.brand, targetDir: targetU,
                result: firstU, missCount: missU.length, collected: (retU && retU.collected) || 0,
                missing: (retU && retU.missing) || 0, readback: (retU && retU.readback) || 'not-applied'
              });
            });
          });
        });
      });
    });
  }
  if (p === '/api/subscriptions/run' && method === 'POST') {
    /* v0.27.62：全局「立即巡检」= 立即查 + 缺才补（先跑元数据轮，零缺口不搜），
     * 不受搜索间隔/时段限制；它不是「立即搜」，要强制搜某一部用 /refresh。 */
    return runSubscriptionSweep({ trigger: 'manual-check' })
      .then(function (rep) {
        if (rep && rep.queued) {
          return json(res, 200, { ok: true, queued: true, report: rep,
            message: '上一轮巡检还没跑完，已排队：结束后自动补跑一轮（先查，缺才补）' });
        }
        return json(res, 200, { ok: true, report: rep });
      })
      .catch(function (e) { return json(res, 500, { ok: false, error: String(e && e.message || e) }); });
  }
  if (p === '/api/subscriptions/runs' && method === 'GET') {
    return json(res, 200, { runs: (loadState().subscriptionRuns || []).slice(0, 50) });
  }
  /* v0.26.1（裁决26 b + 裁决27）：对账端点。只回读主盘重算 collected，不选源、不转存、不动盘。
   * 回读走 reconcileTop：**只认目标层散集、不钻整包壳**（否则壳内整包会被回填成已收，清账静默失效）。
   * 壳内整包只做摘要计入 packedShells，绝不进账。返回回读摘要让账实自证。
   * v0.27.6：默认「真只读」——只回读、只出 diff 与建议，**不写账本、不改状态**。
   * 实测事故 2026-11-20：端点在正文里 saveState，把 光阴之外 的 collected 从 1-46（壳内 1080p 旧账）
   * 直接改写成 [47,48]，manual 也顺手改成 active，与「只读」承诺相反，且与巡检用的
   * 深层回读口径（不跳过壳）互相矛盾。现在要落账必须显式传 {"apply":true}。 */
  if ((p.indexOf('/api/subscriptions/') === 0) && /\/reconcile$/.test(p) && method === 'POST') {
    var idRc = decodeURIComponent(p.slice('/api/subscriptions/'.length, -'/reconcile'.length));
    return readBody(req).then(function (bodyRc) {
      var applyRc = !!(bodyRc && bodyRc.apply === true);
      var stRcA = loadState();
      var subRcA = (stRcA.subscriptions || []).filter(function (x) { return x.id === idRc; })[0];
      if (!subRcA) return json(res, 404, { ok: false, error: '订阅不存在' });
      var before = (subRcA.collected || []).slice().sort(function (a, b) { return a - b; });
      /* v0.28.10 补丁：综艺订阅（varietyMode）对账一律按「期」，不按集号。
         旧行为走 reconcileTopRead → episodeFromName 认不出「第01期」→ 全进 ambiguous →
         missingEpisodes 被写成 1..N、status 打回 active，表现就是「盘上明明有 12 个文件却报缺 12 集」。
         新行为转 varietyTick（按期对账）；apply=false 时 dryRun 只读，账本一字不动。 */
      var psRcV = null;
      try { psRcV = Subs.normalizePlatformSchedule(subRcA.platformSchedule || {}); } catch (eRcV) { psRcV = null; }
      if (psRcV && psRcV.varietyMode) {
        return varietyTick(subRcA, psRcV, !applyRc).then(function (rV) {
          var stV = loadState();
          var subV = (stV.subscriptions || []).filter(function (x) { return x.id === idRc; })[0] || {};
          var pend = (rV && rV.pending) || [];
          return json(res, 200, {
            ok: true, id: idRc, title: subRcA.title, variety: true, applied: applyRc,
            unit: psRcV.unit || '期',
            latestPeriod: Number((rV && rV.latest) || psRcV.periodLatest) || 0,
            landedPeriod: Number(rV && rV.landed) || 0,
            varietyFiles: Number(rV && rV.files) || 0,
            pendingPeriods: pend, pendingCount: pend.length,
            varietyLanded: subV.varietyLanded,
            status: subV.status, endedReason: subV.endedReason,
            collectedSource: '综艺按期对账（第N期 / EP N，盘上文件计数），不走集号',
            note: applyRc ? '已按「期」落账，missingEpisodes 清空' : '只读模式：账本未改动。要落账请在 body 传 {"apply":true}'
          });
        });
      }
      return Promise.resolve(reconcileTopRead(subRcA)).then(function (lv) {
        if (!lv || lv.ok !== true) {
          /* 目录还不存在 = 空账（口径同巡检）；其余异常 = 回读失败，账本一字不改 */
          var isMissing = lv && Ledger.isMissingDir({ code: lv.code, message: lv.message });
          if (!isMissing) {
            return json(res, 500, {
              ok: false, error: '回读失败，账本未改动（保留原账）',
              code: (lv && lv.code) || 0, detail: String((lv && lv.message) || '').slice(0, 120),
              before: before
            });
          }
          lv = { ok: true, eps: [], dirs: [], shells: [], path: String((lv && lv.path) || ''), fileCount: 0, videoCount: 0, ambiguous: [] };
        }
        var eps = lv.eps || [];
        var plan = Subs.applyReconcile(subRcA, eps);
        var shellEps = (lv.shells || []).reduce(function (n, s) { return n + (Number(s.episodes) || 0); }, 0);
        if (!applyRc) {
          /* 只读：一行审计留痕，账本一个字都不动 */
          audit('SUB_REC_READONLY', '只读对账 ' + subRcA.title + '：目标层散集 ' + eps.length + ' 集（账本 ' + before.length
            + ' 集，差 ' + (plan.added.length + plan.removed.length) + ' 项）；壳内整包 '
            + (lv.shells || []).length + ' 个共 ' + shellEps + ' 集（不计入）。未落账（需 apply=true）', { id: subRcA.id });
          return json(res, 200, {
            ok: true, id: subRcA.id, title: subRcA.title, applied: false,
            beforeCount: plan.before.length, afterCount: plan.after.length,
            addedCount: plan.added.length, removedCount: plan.removed.length,
            added: plan.added.slice(0, 60), removed: plan.removed.slice(0, 60),
            wouldProgress: plan.progress, status: subRcA.status, statusWouldChange: plan.statusChange,
            shellEpisodeTotal: shellEps,
            level: { path: lv.path || '', fileCount: lv.fileCount || 0, videoCount: lv.videoCount || 0,
                     ambiguous: (lv.ambiguous || []).length },
            packedShells: (lv.shells || []).map(function (s) {
              return { name: s.name, entries: s.entries, videos: s.videos, episodes: s.episodes, epRange: s.epRange };
            }),
            collectedSource: reconcileSourceLabel(subRcA),
            note: '只读模式：账本未改动。要落账请在 body 传 {"apply":true}'
          });
        }
        var stRcB = loadState();
        var subRcB = (stRcB.subscriptions || []).filter(function (x) { return x.id === idRc; })[0];
        if (!subRcB) return json(res, 404, { ok: false, error: '订阅已消失' });
        var relRc = Subs.renderTarget(subRcA, 1);
        if (Subs.renderTarget(subRcB, 1) !== relRc
            || str(subRcB.principalSink) !== str(subRcA.principalSink)) {
          return json(res, 409, { ok: false, error: '订阅落盘目标在对账期间已变更，请重新对账' });
        }
        /* reconcile 的 apply 只更新订阅账本；文件清理必须由单独的明确操作触发。 */
        var ddRcP = Promise.resolve({ ok: true, skipped: 'read-only-reconcile' });
        return ddRcP.then(function (ddRc) {
          return mutateState(function (freshRc) {
            var currentRc = (freshRc.subscriptions || []).filter(function (x) { return x.id === idRc; })[0];
            if (!currentRc) return { missing: true };
            if (Subs.renderTarget(currentRc, 1) !== relRc
                || str(currentRc.principalSink) !== str(subRcA.principalSink)) return { stale: true };
            var currentPlan = Subs.applyReconcile(currentRc, eps);
            currentRc.collected = currentPlan.after;
            currentRc.collectedFrom = '手动对账落账（apply=true，目标层散集回读，不含整包壳）';
            currentRc.collectedAt = now();
            currentRc.progress = Subs.computeProgress(currentRc);
            var currentMissingRc = missingEpisodesFor(currentRc, currentRc.progress);
            if (currentMissingRc !== null) currentRc.missingEpisodes = currentMissingRc;
            if (currentPlan.statusChange && currentRc.status !== 'paused') {
              currentRc.status = currentPlan.status;
              currentRc.endedReason = '';
              currentRc.endedNote = '对账落账重算：仍有 ' + currentPlan.progress.gapCount + ' 集缺口，回 active 继续追';
              currentRc.nextCheck = '';
              currentRc.standingRounds = 0;
            }
            return { sub: currentRc, plan: currentPlan };
          }).then(function (appliedRc) {
            if (!appliedRc || appliedRc.missing) return json(res, 404, { ok: false, error: '订阅已消失' });
            if (appliedRc.stale) return json(res, 409, { ok: false, error: '订阅落盘目标在对账期间已变更，请重新对账' });
            var savedSub = appliedRc.sub, savedPlan = appliedRc.plan;
            audit('SUB_REC', '对账落账 ' + savedSub.title + '：目标层散集 ' + savedPlan.after.length + ' 集（原 ' + savedPlan.before.length
              + '，新增 ' + savedPlan.added.length + '，移除 ' + savedPlan.removed.length + '）'
              + '；壳内整包 ' + (lv.shells || []).length + ' 个共 ' + shellEps + ' 集（不计入）'
              + '；文件只读，未清理重复副本'
              + (savedPlan.statusChange ? '，状态 ' + savedPlan.statusChange : ''), { id: savedSub.id });
            return json(res, 200, {
              ok: true, id: savedSub.id, title: savedSub.title, applied: true,
              beforeCount: savedPlan.before.length, afterCount: savedPlan.after.length,
              addedCount: savedPlan.added.length, removedCount: savedPlan.removed.length,
              added: savedPlan.added.slice(0, 60), removed: savedPlan.removed.slice(0, 60),
              progress: savedPlan.progress, status: savedSub.status, statusChange: savedPlan.statusChange,
              shellEpisodeTotal: shellEps,
              level: { path: lv.path || '', fileCount: lv.fileCount || 0, videoCount: lv.videoCount || 0,
                       ambiguous: (lv.ambiguous || []).length },
              packedShells: (lv.shells || []).map(function (s) {
                return { name: s.name, entries: s.entries, videos: s.videos, episodes: s.episodes, epRange: s.epRange };
              }),
              dedupe: ddRc,
              collectedSource: reconcileSourceLabel(subRcA)
            });
          });
        });
      });
    });
  }
  /* v0.28.9（Libin 2026-11-27）：浏览器刷新时批量回读盘上进度。
   * 只处理 active / standing，不碰 paused（《后会友期》那两条必须保持暂停）；
   * 只回读目标层散集并落账，不选源、不转存、不移动文件。 */
  if (p === '/api/subscriptions/reconcile-batch' && method === 'POST') {
    return readBody(req).then(function (bB) {
      var stB = loadState();
      var wanted = (bB && Array.isArray(bB.ids)) ? bB.ids.map(String) : null;
      /* v0.31.0（Libin 口径）：verifyFile=false → 只刷新账面（重算缺口/进度），不回读盘上文件名。
         不传时按订阅自身的 verifyByFilename 决定（缺省开）。 */
      var verifyFileAsk = (bB && typeof bB.verifyFile === 'boolean') ? bB.verifyFile : null;
      var todo = (stB.subscriptions || []).filter(function (sB) {
        return batchReconcileEligible(sB, wanted);
      });
      var out = { ok: true, checked: 0, changed: 0, errors: [], items: [] };
      var chain = Promise.resolve();
      todo.forEach(function (sB0) {
        chain = chain.then(function () {
          out.checked++;
          var cloneB = Object.assign({}, sB0, { principalSink: sB0.principalSink || '115' });
          /* 不校验文件名：只按账面重算缺口/进度，不读盘 */
          var doVerifyB = verifyFileAsk === null ? (sB0.verifyByFilename !== false) : verifyFileAsk;
          if (!doVerifyB) {
            return mutateState(function (freshN) {
              var curN = (freshN.subscriptions || []).filter(function (x) { return x.id === sB0.id; })[0];
              if (!curN) return null;
              var beforeStateN = subscriptionReconcileSnapshot(curN);
              curN.progress = Subs.computeProgress(curN);
              var calculatedMissingN = missingEpisodesFor(curN, curN.progress);
              if (calculatedMissingN !== null) curN.missingEpisodes = calculatedMissingN;
              var missN = (Array.isArray(curN.missingEpisodes) ? curN.missingEpisodes : [])
                .map(Number).sort(function (a, b) { return a - b; });
              var changedN = subscriptionReconcileChanged(beforeStateN, curN);
              if (changedN) out.changed++;
              out.items.push({
                id: curN.id, title: curN.title,
                before: (curN.collected || []).length, after: (curN.collected || []).length,
                added: [], removed: [], changed: changedN, skipped: 'no-file-verify',
                missing: missN.length
              });
              return null;
            });
          }
          return reconcileTopRead(cloneB).then(function (lvB) {
            if (!lvB || lvB.ok !== true) {
              out.errors.push({ id: sB0.id, title: sB0.title, error: String((lvB && lvB.message) || '回读失败').slice(0, 120) });
              return;
            }
            var epsB = lvB.eps || [];
            /* 浏览器刷新对账只读文件；避免把自动刷新变成未确认的删除操作。 */
            var ddBp = Promise.resolve({ ok: true, skipped: 'read-only-reconcile' });
            return ddBp.then(function (ddB) {
            return mutateState(function (freshB) {
              var curB = (freshB.subscriptions || []).filter(function (x) { return x.id === sB0.id; })[0];
              if (!curB) return null;
              if (Subs.renderTarget(curB, 1) !== Subs.renderTarget(cloneB, 1)
                  || str(curB.principalSink || '115') !== str(cloneB.principalSink || '115')) {
                out.items.push({ id: curB.id, title: curB.title, changed: false, skipped: 'target-changed-during-read' });
                return null;
              }
              /* v0.29.21：盘上回读到 0 集、但账面已有集 —— 几乎一定是挂载/目录临时不可读，
                 不能据此把账本清零（今天 17:18、18:53 两次挂载抖动都因此把订阅刷成 0）。 */
              if ((!epsB || !epsB.length) && (curB.collected || []).length > 0) {
                curB.collectedFrom = '盘上暂时不可读·保留账面';
                curB.collectedAt = now();
                out.items.push({
                  id: curB.id, title: curB.title,
                  before: (curB.collected || []).length, after: (curB.collected || []).length,
                  added: [], removed: [], changed: false, skipped: 'empty-read'
                });
                return null;
              }
              var planB = Subs.applyReconcile(curB, epsB);
              var beforeB = (curB.collected || []).slice().sort(function (a, b) { return a - b; });
              var beforeStateB = subscriptionReconcileSnapshot(curB);
              var beforeMissingB = (Array.isArray(curB.missingEpisodes) ? curB.missingEpisodes : [])
                .map(Number).sort(function (a, b) { return a - b; });
              var beforeStatusB = curB.status;
              curB.collected = planB.after;
              curB.collectedFrom = '刷新时盘上回读';
              curB.collectedAt = now();
              curB.progress = planB.progress || Subs.computeProgress(curB);
              var calculatedMissingB = missingEpisodesFor(curB, curB.progress);
              if (calculatedMissingB !== null) curB.missingEpisodes = calculatedMissingB;
              var selectedEndedB = !!(Array.isArray(wanted) && wanted.indexOf(String(curB.id)) >= 0);
              if (planB.statusChange && (curB.status === 'active' || curB.status === 'standing' || selectedEndedB)) {
                curB.status = planB.status;
              }
              var afterMissingB = (Array.isArray(curB.missingEpisodes) ? curB.missingEpisodes : [])
                .map(Number).sort(function (a, b) { return a - b; });
              var changedB = subscriptionReconcileChanged(beforeStateB, curB);
              out.items.push({
                id: curB.id, title: curB.title, before: beforeB.length, after: planB.after.length,
                added: planB.added.slice(0, 30), removed: planB.removed.slice(0, 30),
                changed: changedB, status: curB.status, missing: afterMissingB.length, dedupe: ddB
              });
              if (changedB) {
                out.changed++;
                audit('SUB_REC_BATCH', '刷新回读 ' + curB.title + '：' + beforeB.length + ' → '
                  + planB.after.length + ' 集（新增 ' + planB.added.length + '，移除 ' + planB.removed.length + '）'
                  + '；缺集 ' + beforeMissingB.length + ' → ' + afterMissingB.length
                  + '；状态 ' + beforeStatusB + ' → ' + curB.status
                  + '；文件只读，未清理重复副本'
                  + (planB.statusChange ? '，状态 ' + planB.statusChange : ''), { id: curB.id });
              }
              return null;
            });
            });
          }).catch(function (eB) {
            out.errors.push({ id: sB0.id, title: sB0.title, error: String((eB && eB.message) || eB).slice(0, 120) });
          });
        });
      });
      return chain.then(function () { return json(res, 200, out); });
    });
  }
  /* v0.28.9（Libin 2026-11-27）：在订阅里改落盘地址，并把旧地址里已收的剧集迁到新地址。
   * 安全边界：
   *   · 只搬「这一部自己的叶子目录」（目录名与片名对得上，且没有被别的订阅共用）；
   *   · 如果旧地址只是 TV/国产剧 这类共用父目录，只改订阅指针，绝不搬走父目录里的其他剧；
   *   · 只有旧目录里的内容全部确认到了新目录、且旧目录已空，才删旧目录；
   *   · 迁移失败/只成功一部分时，订阅指针保持原样，旧文件一个不删，返回错误让人重试。 */
  /* v0.31.40：隔离混入订阅目录的别剧文件。只移动、不删除；文件名必须能被
     别剧识别（英文剧名不符或中文剧名不符）才放行，避免误搬本剧文件。 */
  if ((p.indexOf('/api/subscriptions/') === 0) && /\/quarantine$/.test(p) && method === 'POST') {
    var idQ = decodeURIComponent(p.slice('/api/subscriptions/'.length, -'/quarantine'.length));
    return readBody(req).then(function (bQ) {
      if (!bQ || bQ.confirm !== true) return json(res, 400, { ok: false, error: '隔离会移动网盘文件，必须显式 confirm:true' });
      var namesQ = (Array.isArray(bQ.names) ? bQ.names : []).map(function (n) { return String(n || ''); })
        .filter(function (n) { return n && n.indexOf('/') < 0 && n.indexOf('\\') < 0; });
      if (!namesQ.length || namesQ.length > 20) return json(res, 400, { ok: false, error: 'names 需为 1-20 个文件名' });
      var stQ = loadState();
      var subQ = (stQ.subscriptions || []).filter(function (x) { return x.id === idQ; })[0];
      if (!subQ) return json(res, 404, { ok: false, error: '订阅不存在' });
      var aliasesQ = [subQ.title, subQ.originalTitle].concat(subQ.aliases || []);
      var badQ = namesQ.filter(function (n) {
        if (Subs.latinTitleMismatch(n, aliasesQ)) return false;
        if (/S\d{1,2}\s*E\d{1,4}/i.test(n) && /[\u4e00-\u9fff]/.test(n)) {
          var tKeyQ = String(subQ.title || '').replace(/[^\u4e00-\u9fff]/g, '');
          for (var tiQ = 0; tiQ + 1 < tKeyQ.length; tiQ++) {
            if (n.indexOf(tKeyQ.slice(tiQ, tiQ + 2)) >= 0) return true;
          }
          return false;
        }
        return true;
      });
      if (badQ.length) return json(res, 400, { ok: false, error: '以下文件未被识别为别剧文件，拒绝移动：' + badQ.join('、') });
      var oQ = openlistConfig(stQ.config);
      var rootQ = String(oQ.paths['115'] || oQ.verify115 || '').replace(/\/+$/, '');
      if (!oQ.token || !rootQ) return json(res, 400, { ok: false, error: 'OpenList 未配置完整，不能隔离' });
      var relQ = Subs.renderTarget(subQ, 1);
      var parentQ = String(relQ || '').split('/').filter(Boolean).slice(0, -1).join('/');
      var stampQ = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      var dstRelQ = (parentQ ? parentQ + '/' : '') + '_影契隔离混入/' + String(subQ.title || idQ) + '-' + stampQ;
      var srcQ = rootQ + '/' + String(relQ || '').replace(/^\/+/, '');
      var dstQ = rootQ + '/' + dstRelQ;
      return openlistPost(oQ.baseUrl, oQ.token, '/api/fs/mkdir', { path: dstQ }, 30000).then(function () {
        return openlistPost(oQ.baseUrl, oQ.token, '/api/fs/move',
          { src_dir: srcQ, dst_dir: dstQ, names: namesQ, overwrite: false }, 60000);
      }).then(function (mvQ) {
        if (Number(mvQ && mvQ.code) !== 200) {
          return json(res, 502, { ok: false, error: '移动失败：' + str(mvQ && mvQ.message).slice(0, 160), dstDir: dstRelQ });
        }
        audit('SUB_QUARANTINE', subQ.title + '：隔离别剧混入文件 ' + namesQ.length + ' 个 → ' + dstRelQ + '（' + namesQ.join('、') + '）', { id: idQ });
        return json(res, 200, { ok: true, moved: namesQ.length, names: namesQ, dstDir: dstRelQ });
      }).catch(function (eQ) {
        return json(res, 502, { ok: false, error: '隔离失败：' + str(eQ && eQ.message).slice(0, 160), dstDir: dstRelQ });
      });
    });
  }
  if ((p.indexOf('/api/subscriptions/') === 0) && /\/move-dir$/.test(p) && method === 'POST') {
    var idMv = decodeURIComponent(p.slice('/api/subscriptions/'.length, -'/move-dir'.length));
    return readBody(req).then(function (bMv) {
      var stMv = loadState();
      var subMv = (stMv.subscriptions || []).filter(function (x) { return x.id === idMv; })[0];
      if (!subMv) return json(res, 404, { ok: false, error: '订阅不存在' });
      var parentMv = Subs.cleanDirInput(String((bMv && (bMv.targetDir || bMv.dir)) || ''));
      if (!parentMv) return json(res, 400, { ok: false, error: '请选择新的落盘目录' });
      var targetMv = Subs.renderTarget(Object.assign({}, subMv, { pinDir: '', principalDir: parentMv }), 1);
      if (!targetMv) return json(res, 400, { ok: false, error: '算不出新落盘目录，检查片名是否为空' });
      var oldMv = Subs.renderTarget(subMv, 1);
      var sharedMv = false;
      try { sharedMv = !!(Subs.sharesTarget && Subs.sharesTarget(subMv, stMv.subscriptions)); } catch (eSh) {}
      var oldBaseMv = String(oldMv || '').split('/').filter(Boolean).pop() || '';
      var titleKeyMv = normTitleKey(subMv.title);
      var baseKeyMv = normTitleKey(oldBaseMv);
      var leafMv = !!baseKeyMv && (baseKeyMv === titleKeyMv
        || baseKeyMv.indexOf(titleKeyMv) === 0 || titleKeyMv.indexOf(baseKeyMv) === 0);
      var oMv = openlistConfig(stMv.config);
      var rootMv = oMv.paths['115'] || oMv.verify115;
      if (!oMv.token || !rootMv) return json(res, 400, { ok: false, error: 'OpenList 未配置完整，不能迁移' });
      if (!oldMv || oldMv === targetMv) {
        return mutateState(function (freshM) {
          var curM = (freshM.subscriptions || []).filter(function (x) { return x.id === idMv; })[0];
          if (!curM) return null;
          curM.principalDir = parentMv;
          curM.pinDir = targetMv;
          curM.nextTarget = targetMv;
          curM.updatedAt = now();
          return { targetDir: targetMv, oldDir: oldMv, moved: 0, deletedOld: false };
        }).then(function (rM) {
          audit('SUB_MOVE_DIR', subMv.title + '：落盘地址未变/仅钉住 ' + targetMv, { id: idMv });
          return json(res, 200, { ok: true, targetDir: targetMv, oldDir: oldMv, moved: 0,
            deletedOld: false, note: '地址已更新；没有需要搬的文件' });
        });
      }
      if (!leafMv || sharedMv) {
        return mutateState(function (freshM2) {
          var curM2 = (freshM2.subscriptions || []).filter(function (x) { return x.id === idMv; })[0];
          if (!curM2) return null;
          curM2.principalDir = parentMv;
          curM2.pinDir = targetMv;
          curM2.nextTarget = targetMv;
          curM2.updatedAt = now();
          return null;
        }).then(function () {
          audit('SUB_MOVE_DIR_POINTER', subMv.title + '：旧地址 ' + oldMv
            + ' 是共用父目录/非叶子，改为 ' + targetMv + '，不搬不删旧目录', { id: idMv });
          return json(res, 200, { ok: true, targetDir: targetMv, oldDir: oldMv, moved: 0,
            deletedOld: false, pointerOnly: true,
            note: '旧地址是共用父目录或不属于这部剧，只改了订阅地址；旧目录未搬、未删，避免误伤其他剧' });
        });
      }

      var srcAbsMv = absJoin(rootMv, oldMv);
      var dstAbsMv = absJoin(rootMv, targetMv);
      function listMv(absMv) {
        return openlistListDir(oMv.baseUrl, oMv.token, absMv);
      }
      function ensureDirMv(absMv) {
        return listMv(absMv).then(function (l0) {
          if (l0 && l0.code === 200) return true;
          return openlistPost(oMv.baseUrl, oMv.token, '/api/fs/mkdir', { path: absMv }, 30000)
            .then(function (mk) {
              if (mk && Number(mk.code) === 200) return true;
              return listMv(absMv).then(function (l1) { return !!(l1 && l1.code === 200); });
            });
        });
      }
      var srcNamesMv = [], dstNamesMv = [], srcMissingMv = false;
      var srcSizeMv = {}, dstSizeMv = {};
      return listMv(srcAbsMv).then(function (lsMv) {
        if (!lsMv || lsMv.code !== 200) {
          if (Ledger.isMissingDir(lsMv)) { srcMissingMv = true; return; }
          throw new Error('旧目录回读失败：' + str(lsMv && lsMv.message).slice(0, 80));
        }
        var srcContentMv = ((lsMv.data && lsMv.data.content) || []);
        srcNamesMv = srcContentMv.filter(function (x) { return x && x.name; })
          .map(function (x) { return String(x.name); });
        srcContentMv.forEach(function (xMv) {
          if (xMv && xMv.name) srcSizeMv[String(xMv.name)] = Ledger.fileSizeBytes(xMv);
        });
      }).then(function () {
        return ensureDirMv(dstAbsMv);
      }).then(function (okDst) {
        if (!okDst) throw new Error('新目录创建/确认失败：' + targetMv);
        return listMv(dstAbsMv).then(function (ldMv) {
          if (ldMv && ldMv.code === 200) {
            var dstContentMv = ((ldMv.data && ldMv.data.content) || []);
            dstNamesMv = dstContentMv.filter(function (x) { return x && x.name; })
              .map(function (x) { return String(x.name); });
            dstContentMv.forEach(function (xMv) {
              if (xMv && xMv.name) dstSizeMv[String(xMv.name)] = Ledger.fileSizeBytes(xMv);
            });
          }
        });
      }).then(function () {
        if (srcMissingMv || !srcNamesMv.length) {
          return { moved: 0, already: 0, failed: [], deletedOld: false, oldMissing: srcMissingMv };
        }
        var alreadyMv = [], todoMv = [], sizeMismatchMv = [];
        srcNamesMv.forEach(function (nMv) {
          if (dstNamesMv.indexOf(nMv) >= 0) {
            var ssMv = Number(srcSizeMv[nMv]) || 0, dsMv = Number(dstSizeMv[nMv]) || 0;
            if (dsMv > 0 && (ssMv <= 0 || dsMv >= ssMv)) alreadyMv.push(nMv);
            else sizeMismatchMv.push({ name: nMv, sourceSize: ssMv, targetSize: dsMv });
          } else todoMv.push(nMv);
        });
        if (sizeMismatchMv.length) {
          return { moved: 0, already: 0, failed: [], sizeMismatch: sizeMismatchMv,
            deletedOld: false, okMove: false };
        }
        var movedMv = 0, failedMv = [];
        var batchesMv = [];
        for (var biMv = 0; biMv < todoMv.length; biMv += 8) batchesMv.push(todoMv.slice(biMv, biMv + 8));
        var chainMv = Promise.resolve();
        batchesMv.forEach(function (bnMv) {
          chainMv = chainMv.then(function () {
            return openlistPost(oMv.baseUrl, oMv.token, '/api/fs/move',
              { src_dir: srcAbsMv, dst_dir: dstAbsMv, names: bnMv, overwrite: false }, 45000)
              .then(function (mvMv) {
                if (mvMv && Number(mvMv.code) === 200) movedMv += bnMv.length;
                else failedMv.push({ names: bnMv, code: mvMv && mvMv.code, message: str(mvMv && mvMv.message).slice(0, 100) });
              }).catch(function (eMv) {
                failedMv.push({ names: bnMv, error: str(eMv && eMv.message).slice(0, 100) });
              });
          });
        });
        return chainMv.then(function () {
          /* 先把目标目录真实回读一遍：同名文件必须大小不小于源文件，才算「已经落好」。
             只有全部校验通过后，才去删旧目录里的同名副本；否则旧文件一个都不动。 */
          return listMv(dstAbsMv).then(function (lfinMv) {
            var gotContentMv = ((lfinMv && lfinMv.data && lfinMv.data.content) || []);
            var gotMv = gotContentMv.filter(function (x) { return x && x.name; }).map(function (x) { return String(x.name); });
            var gotSizeMv = {};
            gotContentMv.forEach(function (xMv) {
              if (xMv && xMv.name) gotSizeMv[String(xMv.name)] = Ledger.fileSizeBytes(xMv);
            });
            var missingMv = srcNamesMv.filter(function (nMv) {
              var haveSize = Number(gotSizeMv[nMv]) || 0;
              var needSize = Number(srcSizeMv[nMv]) || 0;
              return gotMv.indexOf(nMv) < 0 || haveSize <= 0 || (needSize > 0 && haveSize < needSize);
            });
            if (missingMv.length) {
              return { moved: movedMv, already: alreadyMv.length, failed: failedMv,
                missingAtTarget: missingMv, deletedOld: false, okMove: false };
            }
            var rmDupChain = Promise.resolve();
            for (var diMv = 0; diMv < alreadyMv.length; diMv += 8) {
              (function (dnMv) {
                rmDupChain = rmDupChain.then(function () {
                  return openlistPost(oMv.baseUrl, oMv.token, '/api/fs/remove',
                    { dir: srcAbsMv, names: dnMv }, 30000).catch(function () {});
                });
              })(alreadyMv.slice(diMv, diMv + 8));
            }
            return rmDupChain.then(function () {
              return listMv(srcAbsMv).then(function (loldMv) {
                var leftMv = ((loldMv && loldMv.data && loldMv.data.content) || [])
                  .filter(function (x) { return x && x.name; }).map(function (x) { return String(x.name); });
                if (leftMv.length) {
                  return { moved: movedMv, already: alreadyMv.length, failed: failedMv,
                    leftAtSource: leftMv, deletedOld: false, okMove: false };
                }
                var parentAbsMv = srcAbsMv.slice(0, srcAbsMv.lastIndexOf('/'));
                var baseMv = srcAbsMv.slice(srcAbsMv.lastIndexOf('/') + 1);
                return openlistPost(oMv.baseUrl, oMv.token, '/api/fs/remove',
                  { dir: parentAbsMv, names: [baseMv] }, 30000).then(function (rmMv) {
                  return { moved: movedMv, already: alreadyMv.length, failed: failedMv,
                    leftAtSource: [], deletedOld: !!(rmMv && Number(rmMv.code) === 200),
                    removeCode: rmMv && rmMv.code, okMove: true };
                });
              });
            });
          });
        });        }).then(function (repMv) {
        if (!repMv.okMove && repMv.failed && repMv.failed.length) {
          audit('SUB_MOVE_DIR_ERR', subMv.title + '：迁往 ' + targetMv + ' 失败，旧目录保留', { id: idMv });
          return json(res, 500, { ok: false, error: '迁移未完成，订阅地址未改动，旧文件未删除',
            targetDir: targetMv, oldDir: oldMv, moved: repMv.moved || 0, failed: repMv.failed,
            sizeMismatch: repMv.sizeMismatch || [],
            leftAtSource: repMv.leftAtSource || [], missingAtTarget: repMv.missingAtTarget || [] });
        }
        if (!repMv.okMove && (repMv.leftAtSource || repMv.missingAtTarget || repMv.sizeMismatch)) {
          return json(res, 500, { ok: false, error: '迁移校验未通过，订阅地址未改动，旧文件未删除',
            targetDir: targetMv, oldDir: oldMv, moved: repMv.moved || 0,
            sizeMismatch: repMv.sizeMismatch || [],
            leftAtSource: repMv.leftAtSource || [], missingAtTarget: repMv.missingAtTarget || [] });
        }
        return mutateState(function (freshM3) {
          var curM3 = (freshM3.subscriptions || []).filter(function (x) { return x.id === idMv; })[0];
          if (!curM3) return null;
          curM3.principalDir = parentMv;
          curM3.pinDir = targetMv;
          curM3.nextTarget = targetMv;
          curM3.updatedAt = now();
          return { targetDir: targetMv, oldDir: oldMv, moved: repMv.moved || 0,
            already: repMv.already || 0, deletedOld: !!repMv.deletedOld, oldMissing: !!repMv.oldMissing };
        }).then(function (retMv) {
          audit('SUB_MOVE_DIR', subMv.title + '：' + oldMv + ' → ' + targetMv
            + '，搬 ' + (retMv.moved || 0) + ' 项，旧目录' + (retMv.deletedOld ? '已删' : '未删'), { id: idMv });
          return json(res, 200, { ok: true, targetDir: retMv.targetDir, oldDir: oldMv,
            moved: retMv.moved, already: retMv.already, deletedOld: retMv.deletedOld,
            oldMissing: retMv.oldMissing,
            note: retMv.deletedOld ? '迁移完成，旧目录已删除'
              : (retMv.oldMissing ? '旧目录本来就不存在，只更新了落盘地址'
                : '迁移完成；旧目录为空但删除失败，请稍后手动检查') });
        });
      }).catch(function (eMove) {
        audit('SUB_MOVE_DIR_ERR', subMv.title + '：迁移异常 ' + str(eMove && eMove.message).slice(0, 100), { id: idMv });
        return json(res, 500, { ok: false, error: String((eMove && eMove.message) || eMove).slice(0, 160) });
      });
    });
  }
  /* v0.25.0 整包拆集 + Muse 2026-12-25 auto: 手动端点与自动拆壳共用 runAutoSplit。
   * 默认 dryRun 只出计划；dryRun=false 执行搬正片+删广告/重复+回读空才删壳
   * （removeShell=false 时保留空壳）。 */
  if ((p.indexOf('/api/subscriptions/') === 0) && /\/split$/.test(p) && method === 'POST') {
    var idSplit = decodeURIComponent(p.slice('/api/subscriptions/'.length, -'/split'.length));
    return readBody(req).then(function (b) {
      b = b || {};
      var dryRun = b.dryRun !== false;
      var stSP = loadState();
      var sub = (stSP.subscriptions || []).filter(function (x) { return x.id === idSplit; })[0];
      if (!sub) return json(res, 404, { ok: false, error: '订阅不存在' });
      return runAutoSplit(sub, { trigger: 'manual-split', dryRun: dryRun, keepShell: b.removeShell !== true })
        .then(function (r) {
          return json(res, 200, { ok: r.ok !== false, dryRun: dryRun, plans: r.plans || [],
            moved: r.moved || 0, deletedLeftover: r.deletedLeftover || 0,
            shellsRemoved: r.shellsRemoved || 0, kept: r.kept || [], failed: r.failed || [],
            skipped: r.skipped || '' });
        });
    });
  }
  if (p === '/api/subscriptions/config' && method === 'GET') {
    var cfgOut = subscriptionCfgPublic(loadState());
    var stCC = loadState();
    cfgOut.capacity = Capacity.publicConfig(
      (stCC.subscriptionConfig && stCC.subscriptionConfig.capacity) || (stCC.config && stCC.config.CINE_CAPACITY));
    return json(res, 200, { config: cfgOut });
  }
  if (p === '/api/subscriptions/config' && method === 'POST') {
    return readBody(req).then(function (b) {
      var st = loadState();
      var cfg = st.subscriptionConfig || {};
      if (b && typeof b.enabled === 'boolean') cfg.enabled = b.enabled;
      if (b && b.sweepHour) {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.sweepHour))) {
          return json(res, 400, { ok: false, error: '巡检时间格式应为 HH:mm' });
        }
        cfg.sweepHour = String(b.sweepHour);
      }
      if (b && typeof b.autoStopOnEnded === 'boolean') cfg.autoStopOnEnded = b.autoStopOnEnded;
      /* v0.27.3：巡检节奏。默认 hourly（每小时跟一次），daily 为老口径 */
      if (b && b.sweepMode !== undefined) {
        if (b.sweepMode !== 'hourly' && b.sweepMode !== 'daily') {
          return json(res, 400, { ok: false, error: 'sweepMode 只能是 hourly 或 daily' });
        }
        cfg.sweepMode = b.sweepMode;
      }
      if (b && b.sweepIntervalMin !== undefined) {
        var ivm = Number(b.sweepIntervalMin);
        if (!isFinite(ivm) || ivm < 5 || ivm > 1440) {
          return json(res, 400, { ok: false, error: 'sweepIntervalMin 需在 5~1440 分钟之间' });
        }
        cfg.sweepIntervalMin = ivm;
        if (cfg.metaIntervalMin === undefined) cfg.metaIntervalMin = ivm;
      }
      /* v0.27.61（Libin 口径）：全局节奏。元数据间隔 / 搜索间隔 / 搜索时段。
       * metaIntervalMin 与老字段 sweepIntervalMin 同步写；searchIntervalMin 允许 0（只查不搜）。 */
      if (b && b.metaIntervalMin !== undefined) {
        var mim = Number(b.metaIntervalMin);
        if (!isFinite(mim) || mim < 5 || mim > 1440) {
          return json(res, 400, { ok: false, error: '元数据间隔需在 5~1440 分钟之间' });
        }
        cfg.metaIntervalMin = Math.round(mim);
        cfg.sweepIntervalMin = Math.round(mim);
      }
      if (b && b.searchIntervalMin !== undefined) {
        var sim = Number(b.searchIntervalMin);
        if (!isFinite(sim) || sim < 0 || sim > 1440) {
          return json(res, 400, { ok: false, error: '搜索间隔需在 0~1440 分钟之间（0 = 只查不搜）' });
        }
        cfg.searchIntervalMin = Math.round(sim);
      }
      if (b && (b.searchWindowStart !== undefined || b.searchWindowEnd !== undefined)) {
        var wsV = b.searchWindowStart !== undefined ? String(b.searchWindowStart).trim() : (cfg.searchWindowStart || '00:00');
        var weV = b.searchWindowEnd !== undefined ? String(b.searchWindowEnd).trim() : (cfg.searchWindowEnd || '24:00');
        if (hhmmToMin(wsV) < 0) return json(res, 400, { ok: false, error: '搜索时段开始应为 HH:mm' });
        if (hhmmToMin(weV) < 0) return json(res, 400, { ok: false, error: '搜索时段结束应为 HH:mm 或 24:00' });
        cfg.searchWindowStart = wsV;
        cfg.searchWindowEnd = weV;
      }
      /* TMDB key：留空=保留，__CLEAR__=清空；GET 永远不回显明文 */
      if (b && Object.prototype.hasOwnProperty.call(b, 'tmdbKey')) {
        var v = str(b.tmdbKey).trim();
        if (v !== '') {
          if (v === CLEAR_SENTINEL) delete cfg.tmdbKey;
          else cfg.tmdbKey = v;
        }
      }
      if (b && b.tmdbProxy !== undefined) cfg.tmdbProxy = str(b.tmdbProxy).trim();
      if (b && b.capacity && typeof b.capacity === 'object') {
        var oldCap = cfg.capacity || {};
        cfg.capacity = {
          enabled: b.capacity.enabled !== undefined ? !!b.capacity.enabled : (oldCap.enabled !== false),
          strict: b.capacity.strict !== undefined ? !!b.capacity.strict : !!oldCap.strict,
          capsGB: Object.assign({}, oldCap.capsGB || {}, b.capacity.capsGB || {})
        };
      }
      st.subscriptionConfig = cfg;
      saveState(st);
      audit('SUB_CONFIG', '更新订阅配置', { enabled: cfg.enabled, sweepMode: cfg.sweepMode || 'hourly',
        sweepIntervalMin: cfg.sweepIntervalMin || 60, sweepHour: cfg.sweepHour,
        metaIntervalMin: cfg.metaIntervalMin || 60, searchIntervalMin: cfg.searchIntervalMin,
        searchWindow: (cfg.searchWindowStart || '00:00') + '-' + (cfg.searchWindowEnd || '24:00'),
        keyChanged: !!(b && b.tmdbKey) });
      return json(res, 200, { ok: true, config: subscriptionCfgPublic(st),
        /* v0.27.85：默认 20 分钟，低于 15 分钟才提示高频 */
        warn: (typeof cfg.searchIntervalMin === 'number' && cfg.searchIntervalMin > 0 && cfg.searchIntervalMin < 15)
          ? '搜索间隔低于 15 分钟，频率偏高，容易被资源站限流；建议 15 分钟以上' : '' });
    });
  }

  /* ---- v0.18 自动档：一键 召回→统筹→预检→容量→落盘→通知 ---- */
  if (p === '/api/auto/plan' && method === 'POST') {
    return readBody(req).then(function (b) {
      /* v0.27.44：自动档也吃 QQ 群已入库资源与站点召回（此前只走盘搜，QQ 与站点在这里完全缺席） */
      return recallAll({ kw: str(b && b.title).trim(), type: 'auto', limit: 60, waitSites: true, withQQ: true })
        .then(function (r) {
          if (!r || !r.ok) return json(res, 200, { ok: false, error: (r && r.error) || '召回失败' });
          var plan = Orchestrate.plan(r.candidates || [], {
            totalEpisodes: num(b && b.totalEpisodes) || 0,
            principalSink: str(b && b.principalSink)
          });
          return json(res, 200, { ok: true, count: (r.candidates || []).length, plan: plan });
        });
    }).catch(function (e) { return json(res, 500, { ok: false, error: e.message }); });
  }
  if (p === '/api/auto/run' && method === 'POST') {
    return readBody(req).then(function (b) {
      var stA = loadState();
      if (!(b && b.confirm === true)) {
        return json(res, 400, { ok: false, error: '自动档会真实写网盘，必须显式 confirm:true' });
      }
      var capCfg = (stA.subscriptionConfig && stA.subscriptionConfig.capacity)
        || (stA.config && stA.config.CINE_CAPACITY) || null;
      return Auto.run(b, {
        recall: function (q) {
          /* v0.27.44：与 /api/auto/plan、作品级落盘同一口径——盘搜 + 站点 + QQ 已入库资源 */
          return recallAll({ kw: q.kw, type: q.type, limit: q.limit, withQQ: true, waitSites: true }).then(function (r) {
            if (!r || !Array.isArray(r.candidates)) return r;
            /* v0.21.1：磁力放行（115 web 签名离线通道已打通），不再过滤 */
            var usable = r.candidates.slice();
            return Object.assign({}, r, { candidates: usable,
              skipped: r.candidates.length - usable.length });
          });
        },
        orchestrate: function (cands, o) { return Orchestrate.plan(cands, o); },
        verifyManifest: function (c) { return probeManifest(c); },
        precheck: function (list) {
          return LinkCheck.checkMany(list.map(function (c) {
            return { url: c && c.url || '', passcode: c && (c.passcode || c.password) || '' };
          }), { limit: list.length, concurrency: 4 }).catch(function () { return null; });
        },
        capacity: function (sink, gb) {
          return Capacity.checkBeforeSave(sink, gb, {
            getConfig: function () { return capCfg; },
            getSaves: function () { return (loadState().saves || []); }
          });
        },
        renderTarget: Subs.renderTarget,
        save: function (list, target) {
          return Save.saveBatch(list, credentialsMap(), { targetDir: target, maxTaskGB: quarkTaskMaxGB(),
              offlinePollTimes: 18, offlinePollGapMs: 10000 })
            .then(function (saved) {
              persistSaves(saved || []);
              notifyTaskCut(saved || []);
              (saved || []).forEach(function (r) {
                audit('SAVE', '自动档落盘 ' + (r.ok ? '成功' : '失败')
                  + '：' + ((r.link && r.link.brand) || '?'), { sink: r.sink, code: r.code || '' });
                if (!r.ok && Capacity.isSpaceError(r)) {
                  var sx = loadState();
                  if (!sx.capacityBanned) sx.capacityBanned = {};
                  sx.capacityBanned[r.sink] = Date.now();
                  saveState(sx);
                }
              });
              return { results: saved || [] };
            });
        },
        notify: sendNotify,
        audit: audit
      }).then(function (r) { return json(res, 200, r); });
    }).catch(function (e) { return json(res, 500, { ok: false, error: e.message }); });
  }
  if (p === '/api/auto/config' && method === 'GET') {
    return json(res, 200, {
      ok: true, version: Auto.VERSION + '/' + Orchestrate.VERSION,
      note: '自动档串联：召回→选源统筹→预检→容量→落盘→通知；落盘走 Save.saveBatch，与手动落盘同一条已验证链路'
    });
  }
  /* ==================== v0.21.9 元数据优先入口 ====================
   * 设计意图：把「人挑链接」降级为「人挑作品」。
   *   搜名字 → 先出作品（海报/概述/评分）→ 用户只决定落到哪个盘、哪一季 →
   *   之后的召回→选源统筹→验活→容量→落盘→回读全部自动。
   * 说明：/api/meta/acquire 复用 Auto.run 这条已验证的自动档链路，
   *       依赖注入与 /api/auto/run 完全一致（改动时两处需同步）。 */
  function metaTmdbOpts() {
    var stMeta0 = loadState();
    var scMeta0 = stMeta0.subscriptionConfig || {};
    return {
      apiKey: str(scMeta0.tmdbKey || (stMeta0.config && stMeta0.config.CINE_TMDB_KEY) || ''),
      proxy: str(scMeta0.tmdbProxy || ''),
      lang: 'zh-CN'
    };
  }
  /* v0.27.42：首页「现在热门」下线，/api/hot 端点随之移除。 */
  if (p === '/api/meta/targets' && method === 'GET') {
    var stTg = loadState();
    var sinksTg = Save.describeSinks(credentialsMap());
    var dirMap = {};
    (stTg.saves || []).forEach(function (sTg) {
      var dTg = str(sTg && sTg.targetDir || '');
      if (!dTg) return;
      dirMap[dTg] = (dirMap[dTg] || 0) + 1;
    });
    var recentDirs = Object.keys(dirMap).sort(function (a, b) { return dirMap[b] - dirMap[a]; }).slice(0, 8);
    return json(res, 200, {
      ok: true,
      connected: sinksTg.connected || [],
      recentDirs: recentDirs,
      defaultDir: recentDirs[0] || str(Save.DEFAULT_TARGET_DIR),
      note: '落到哪块盘由分享链品牌自动决定；这里选的是目标目录'
    });
  }
  /* 真实浏览 115 网盘目录（不是历史缓存）：直接调 115 /files 列当前层，
     供前端弹出式目录选择器逐级进入/返回。 */
  if (p === '/api/meta/browse' && method === 'GET') {
    var brBw = str(u.searchParams.get('brand') || '115');
    var cidBw = str(u.searchParams.get('cid') || '0');
    var credBw = credentialsMap()[brBw];
    if (!credBw) return json(res, 400, { ok: false, error: '该盘未连接，无法浏览真实目录' });
    var clientBw = Pan115.createClient(credBw, { listLimit: 200 });
    return clientBw.listItems(cidBw).then(function (itemsBw) {
      return json(res, 200, {
        ok: true, brand: brBw, cid: cidBw,
        items: (itemsBw || []).map(function (i) {
          return { name: i.name, isDir: i.isDir, id: i.id, sizeBytes: i.sizeBytes };
        })
      });
    }).catch(function (e) {
      return json(res, 500, { ok: false, error: str(e && e.message || e) });
    });
  }
  /* Muse 2026-12-25：按名称清理网盘残留目录（自测前删记录用）。
   * 只删指定父目录下名称完全匹配的项，必须 confirm:true，删后回读确认，审计留痕。
   * 删除进 115 回收站，可恢复。 */
  if (p === '/api/meta/remove-by-name' && method === 'POST') {
    return readBody(req).then(function (bRm) {
      if (!bRm || bRm.confirm !== true) return json(res, 400, { ok: false, error: '需要 confirm:true' });
      var brandRm = str(bRm.brand || '115');
      var parentRm = str(bRm.parentCid || '0');
      var namesRm = (Array.isArray(bRm.names) ? bRm.names : []).map(str).filter(Boolean).slice(0, 20);
      if (!namesRm.length) return json(res, 400, { ok: false, error: '给 names' });
      var credRm = credentialsMap()[brandRm];
      if (!credRm) return json(res, 400, { ok: false, error: '该盘未连接' });
      var clientRm = Pan115.createClient(credRm, { listLimit: 200 });
      return clientRm.listItems(parentRm).then(function (itemsRm) {
        var hit = (itemsRm || []).filter(function (i) { return namesRm.indexOf(i.name) >= 0; });
        if (!hit.length) return json(res, 200, { ok: true, removed: [], note: '父目录下无匹配项' });
        /* 115 rb/delete 多 fid 逗号拼接会报「文件已删除」，逐个删 */
        var rmChain = Promise.resolve();
        hit.forEach(function (i) {
          rmChain = rmChain.then(function () { return clientRm.removeItem(parentRm, [i.id]); });
        });
        return rmChain.then(function () {
          return clientRm.listItems(parentRm).then(function (afterRm) {
            var left = (afterRm || []).filter(function (i) { return namesRm.indexOf(i.name) >= 0; })
              .map(function (i) { return i.name; });
            audit('META_REMOVE_BY_NAME', '清理网盘残留：' + hit.map(function (i) { return i.name; }).join('、')
              + (left.length ? '（回读仍剩 ' + left.join('、') + '）' : '（回读已删净）'), { brand: brandRm });
            return json(res, 200, { ok: left.length === 0, removed: hit.map(function (i) { return i.name; }), left: left });
          });
        });
      }).catch(function (e) { return json(res, 500, { ok: false, error: str(e && e.message || e) }); });
    });
  }
  /* 坏源黑名单管理：GET 列出（顺手 prune 过期），POST 移除单条/清空（手动复活）。 */
  if (p === '/api/meta/rejected' && method === 'GET') {
    var stRj2 = loadState();
    var mapRj = stRj2.rejectedResources || {};
    pruneRejected(mapRj);
    var listRj = Object.keys(mapRj).map(function (k) {
      return { fingerprint: k, reason: mapRj[k].reason, at: mapRj[k].at };
    }).sort(function (a, b) { return b.at - a.at; });
    return json(res, 200, { ok: true, count: listRj.length, ttlDays: 7, items: listRj });
  }
  if (p === '/api/meta/rejected' && method === 'POST') {
    return readBody(req).then(function (bRj) {
      var stRj3 = loadState();
      stRj3.rejectedResources = stRj3.rejectedResources || {};
      if (bRj && bRj.clear === true) stRj3.rejectedResources = {};
      else if (bRj && bRj.url) delete stRj3.rejectedResources[rejectFingerprint(bRj.url)];
      else if (bRj && Array.isArray(bRj.fingerprints)) {
        /* 按指纹直接删（老记录的原分享 URL 已不在手上时的清理入口） */
        bRj.fingerprints.forEach(function (fpRj) { delete stRj3.rejectedResources[String(fpRj)]; });
      }
      saveState(stRj3);
      return json(res, 200, { ok: true, count: Object.keys(stRj3.rejectedResources).length });
    });
  }
  /* v0.27.60：非4K/清晰度不明候选的「待确认」列表。
   * GET  列出（按拦截时间倒序）；POST {fingerprint, action:'allow'|'dismiss'}。
   * allow = 只放这一条，下一次选源命中后即消费（用完即清，不存在长期降级）；
   * dismiss = 从列表移除，仍按铁律继续等 4K。 */
  if (p === '/api/hires/pending' && method === 'GET') {
    var stHP = loadState();
    var mapHP = stHP.hiresPending || {};
    var pendingHP = HiresPending.reconcile(mapHP, stHP.subscriptions, Subs.computeProgress, Date.now());
    if (pendingHP.changed) { stHP.hiresPending = mapHP; saveState(stHP); }
    var itemsHP = Object.keys(mapHP).map(function (k) {
      var it = mapHP[k] || {};
      return {
        fingerprint: k, subId: it.subId, subTitle: it.subTitle,
        title: it.title, url: it.url, resolution: it.resolution || '',
        episodes: it.episodes || [], reason: it.reason || '',
        at: it.at,
        atISO: it.at ? new Date(Number(it.at)).toISOString() : ''
      };
    }).sort(function (a, b) { return (Number(b.at) || 0) - (Number(a.at) || 0); });
    return json(res, 200, { ok: true, count: itemsHP.length, items: itemsHP.slice(0, 100) });
  }
  if (p === '/api/hires/pending' && method === 'POST') {
    return readBody(req).then(function (bHP) {
      bHP = bHP || {};
      var fpHP = str(bHP.fingerprint || '').trim();
      if (!fpHP) return json(res, 400, { ok: false, error: '缺少 fingerprint' });
      var stH2 = loadState();
      stH2.hiresPending = stH2.hiresPending || {};
      stH2.hiresAllow = stH2.hiresAllow || {};
      var itH = stH2.hiresPending[fpHP];
      if (bHP.action === 'allow') {
        stH2.hiresAllow[fpHP] = {
          at: Date.now(), subId: (itH && itH.subId) || '',
          subTitle: (itH && itH.subTitle) || '', title: (itH && itH.title) || '',
          episodes: (itH && itH.episodes) || []
        };
        delete stH2.hiresPending[fpHP];
        saveState(stH2);
        audit('SUB_HIRES_PENDING', '待确认放行：' + ((itH && itH.subTitle) || fpHP)
          + (itH && itH.episodes && itH.episodes.length ? ' 第 ' + itH.episodes.slice(0, 6).join(',') + ' 集' : '')
          + '（下一轮选源命中即转存，用一次即清）', { fingerprint: fpHP });
        return json(res, 200, { ok: true, allowed: true, count: Object.keys(stH2.hiresPending).length });
      }
      delete stH2.hiresPending[fpHP];
      saveState(stH2);
      audit('SUB_HIRES_PENDING', '待确认忽略：' + fpHP + '（继续等 4K）', { fingerprint: fpHP });
      return json(res, 200, { ok: true, dismissed: true, count: Object.keys(stH2.hiresPending).length });
    }).catch(function (eH) {
      return json(res, 500, { ok: false, error: str(eH && eH.message || eH) });
    });
  }

  if (p === '/api/wanted' && method === 'GET') return json(res, 200, { ok: true, wanted: wantedService().list() });
  if (p === '/api/wanted' && method === 'POST') {
    return readBody(req).then(async function (b) {
      b = b || {};
      var result;
      if (b.wantedId) {
        var existing = wantedService().list().filter(function (w) { return w.id === str(b.wantedId); })[0];
        if (!existing) return json(res, 404, { ok: false, error: '长期任务不存在' });
        if (existing.attemptId || existing.linkedSubscriptionId) {
          var selection = Wanted.identityOf(b.identity || b.selection || b, existing);
          if (!selection || !Wanted.sameIdentity(existing.identity, selection)) {
            return json(res, 409, { ok: false, error: '已执行的任务身份不能更换，请新建长期任务' });
          }
          result = { wanted: existing, created: false };
        } else {
          var chosen = b.identity || b.selection;
          if (chosen == null && Number.isInteger(b.candidateIndex)) chosen = b.candidateIndex;
          result = { wanted: await wantedService().resolve(str(b.wantedId), chosen), created: false };
        }
      } else {
        result = await wantedService().submit(Object.assign({}, b, { allowCrossDrive: false }));
      }
      queueWantedTick(result.wanted.id);
      return json(res, 200, Object.assign({ ok: true }, result));
    }).catch(function (e) { return json(res, e.statusCode || 400, { ok: false, error: str(e && e.message || e) }); });
  }
  if (p.indexOf('/api/wanted/') === 0) {
    var wantedMatch = /^\/api\/wanted\/([^/]+)(?:\/(retry|pause))?$/.exec(p);
    if (wantedMatch) {
      var wantedId = decodeURIComponent(wantedMatch[1]), actionWanted = wantedMatch[2] || '';
      var oneWanted = wantedService().list().filter(function (w) { return w.id === wantedId; })[0];
      if (!oneWanted) return json(res, 404, { ok: false, error: '长期任务不存在' });
      if (method === 'DELETE' && !actionWanted) {
        return mutateState(function (st) {
          var current = (st.wanted || []).filter(function (w) { return w.id === wantedId; })[0];
          if (!current) return { removed: false };
          st.wanted = (st.wanted || []).filter(function (w) { return w.id !== wantedId; });
          var linkedId = str(current.linkedSubscriptionId || '');
          var beforeSubs = (st.subscriptions || []).length;
          if (linkedId) st.subscriptions = (st.subscriptions || []).filter(function (sub) {
            return !(sub.id === linkedId && sub.wantedId === wantedId);
          });
          return { removed: true, removedSubscription: beforeSubs - (st.subscriptions || []).length };
        }).then(function (result) {
          if (!result || !result.removed) return json(res, 404, { ok: false, error: '长期任务不存在' });
          audit('WANTED_DELETE', '移除长期任务记录：' + (oneWanted.title || oneWanted.query || wantedId),
            { id: wantedId, removedSubscription: result.removedSubscription || 0 });
          return json(res, 200, { ok: true, removed: true,
            removedSubscription: result.removedSubscription || 0,
            note: '只移除影契任务记录和关联订阅，不删除 115 文件，也不会取消已提交到网盘的下载任务' });
        });
      }
      if (method === 'GET' && !actionWanted) return json(res, 200, { ok: true, wanted: oneWanted });
      if (method === 'POST' && actionWanted) {
        return readBody(req).then(async function (b) {
          var out = actionWanted === 'retry' ? await wantedService().retry(wantedId)
            : await wantedService().pause(wantedId, !b || b.paused !== false);
          if (out.linkedSubscriptionId) {
            await mutateState(function (st) {
              var sub = (st.subscriptions || []).filter(function (s) { return s.id === out.linkedSubscriptionId && s.wantedId === out.id; })[0];
              if (!sub) return;
              applyWantedSubscriptionPause(sub, out.id, out.enabled === false);
            });
          }
          if (out.enabled !== false) queueWantedTick(out.id);
          return json(res, 200, { ok: true, wanted: out });
        }).catch(function (e) { return json(res, 400, { ok: false, error: str(e && e.message || e) }); });
      }
    }
  }

  if (p === '/api/meta/search' && method === 'GET') {
    var qMeta = str(u.searchParams.get('q') || '').trim();
    if (!qMeta) return json(res, 400, { ok: false, error: '给个片名' });
    return searchMetadata(qMeta, u.searchParams.get('type'), u.searchParams.get('year'))
      .then(function (result) { return json(res, 200, result); })
      .catch(function (e) { return json(res, 500, { ok: false, error: str(e && e.message || e) }); });
  }
  if (p === '/api/meta/detail' && method === 'GET') {
    var mtMeta = str(u.searchParams.get('mediaType') || 'series');
    var idMeta = str(u.searchParams.get('tmdbId') || '').trim();
    var dbidMeta = str(u.searchParams.get('doubanId') || '').trim();
    if (!idMeta && !dbidMeta) return json(res, 400, { ok: false, error: '给 tmdbId 或 doubanId' });
    var oMeta2 = metaTmdbOpts();
    /* v0.27.38：没有 tmdbId（豆瓣识别的综艺/冷门剧）时用豆瓣 abstract 组详情，
     * 否则作品卡点开只剩「无 tmdbId，仅能给豆瓣信息」的空壳。 */
    var pDetMeta = idMeta
      ? Tmdb.detail(mtMeta, idMeta, oMeta2)
      : (dbidMeta
        ? Tmdb.doubanSubject(dbidMeta, oMeta2).then(function (a) {
          if (!a || !a.ok) return { ok: false, reason: a && a.reason || '豆瓣详情不可用' };
          return {
            ok: true, tmdbId: '', doubanId: a.doubanId,
            mediaType: metadataMediaType(a, true),
            title: a.title, year: a.year, overview: a.shortComment || '',
            poster: a.poster || '', vote: 0, status: '',
            totalEpisodes: a.episodes || 0, totalSeasons: a.isTv ? 1 : 0,
            genres: a.subtypes || [],
            seasons: a.isTv && a.episodes ? [{ n: 1, name: '第 1 季', episodes: a.episodes, airDate: '' }] : [],
            variety: a.variety === true, source: 'douban'
          };
        })
        : Promise.resolve({ ok: false, reason: '无 tmdbId，仅能给豆瓣信息' }));
    var pRateMeta = dbidMeta
      ? Tmdb.doubanRating(dbidMeta, oMeta2)
      : Promise.resolve({ ok: false, reason: '未给 doubanId' });
    return Promise.all([pDetMeta, pRateMeta]).then(function (rs2) {
      var detMeta = rs2[0] || { ok: false };
      var rateMeta = rs2[1] || {};
      detMeta.douban = {
        rating: rateMeta.ok ? rateMeta.rating : null,
        votes: rateMeta.votes || null,
        reason: rateMeta.reason || ''
      };
      return json(res, 200, detMeta);
    }).catch(function (e) { return json(res, 500, { ok: false, error: str(e && e.message || e) }); });
  }
  if (p === '/api/meta/acquire' && method === 'POST') {
    return readBody(req).then(function (b) { return json(res, 200, startMetaAcquire(b)); })
      .catch(function (e) { return json(res, e.statusCode || 500, { ok: false, error: str(e && e.message || e) }); });
  }

  /* 异步任务查询：列表 + 单任务（含进度/结果），供前端轮询或用户回看 */
  if (p === '/api/meta/jobs' && method === 'GET') {
    return json(res, 200, { ok: true, jobs: Jobs.list(100) });
  }
  if (p.indexOf('/api/meta/jobs/') === 0 && method === 'GET') {
    var jobIdQ = decodeURIComponent(p.slice('/api/meta/jobs/'.length));
    var jobQ = Jobs.get(jobIdQ);
    if (!jobQ) return json(res, 404, { ok: false, error: '任务不存在' });
    return json(res, 200, { ok: true, job: jobQ });
  }

  /* v0.18 磁力能力探测：如实报告 115 离线接口当前状态，不假装已接线 */
  if (p === '/api/capabilities' && method === 'GET') {
    return json(res, 200, {
      ok: true,
      capabilities: {
        share115: { ok: true, note: '115 分享转存：已实测可用（webapi.115.com/share/receive）' },
        shareQuark: { ok: true, note: '夸克分享转存：已实测可用' },
        magnetOffline: {
          ok: true,
          status: 'ready',
          note: '115 磁力离线下载已打通（web 会话 sign/time + add_task_url，实测秒存：提交后 percentDone=100、size 即真实大小）。'
            + '磁力结果常被 115 包在「与种子同名的目录」里，落盘回读会先拆包裹再去重校验，不再把目录误判成 0 字节文件。',
          testedAt: '2026-12-07',
          endpoint: '115.com/web/lixian/?ct=lixian&ac=add_task_url（lixian.115.com/webapi/offline/add_task 的旧 RSA 通道仍被拒，不作为主通道）',
          response: '{"state":true}'
        },
        capacity: {
          ok: false, status: 'partial',
          note: '平台容量接口不可查（115 /user/quota 返回服务器开小差；夸克 /user/info 返回 404）；当前用影契落盘账本 + 安全上限做保守拦截，strict 模式可硬拦'
        },
        notifications: { ok: true, note: 'notify.js 支持 Server酱/企微/PushPlus/WxPusher/Webhook，已接订阅巡检与自动档' }
      },
      version: VERSION
    });
  }

  /* ---- 通知渠道 ---- */
  /* v0.7 规则版候选身份预筛：规则清单 + 当前开关（只读，纯规则零依赖） */
  if (p === '/api/prefilter' && method === 'GET') {
    var stpf = loadState();
    var pfon = stpf.config.CINE_PREFILTER_ENABLED !== '0';
    return json(res, 200, {
      version: Prefilter.VERSION, enabled: pfon,
      config: Object.assign({}, Prefilter.DEFAULT_CONFIG, { enabled: pfon }),
      rules: Prefilter.RULES,
      note: '过滤发生在召回层（src/prefilter.js），引擎只消费报告并留一条 PREFILTER 时间线。'
        + '规则保守：跨语种、无年份、短标题一律放行；被剔除的是「不是这部片」的噪声，'
        + '不计入格式门禁的「有资源但格式不符」。'
        + '关闭：POST /api/config {"CINE_PREFILTER_ENABLED":"0"}。'
    });
  }
  if (p === '/api/channels' && method === 'GET') {
    var stC = loadState();
    var cur = Patrol.validate(stC.patrol).cfg.notify || {};
    return json(res, 200, {
      channels: Notify.channelList(),
      current: { channel: cur.channel || 'none', _present: presentMap(cur, SECRET_NOTIFY_KEYS) },
      safety: '所有外发内容只含片名 / 状态 / 简短原因 / 数量统计，经 sanitize 二次脱敏；'
        + '绝不含 OpenList Token、推送 Token、分享提取码或完整网盘路径。'
    });
  }
  if (p === '/api/notify/test' && method === 'POST') {
    return readBody(req).then(function (b) {
      var stT = loadState();
      var cfg = Patrol.validate(stT.patrol).cfg.notify || {};
      var override = {};
      SECRET_NOTIFY_KEYS.forEach(function (k) {
        if (b[k] && b[k] !== CLEAR_SENTINEL) override[k] = String(b[k]);
      });
      var eff = Object.assign({}, cfg, override);
      if (b.channel) eff.channel = String(b.channel);
      var text = [
        '**影契 · 通道测试**', '',
        '- 这是一条测试消息，用于确认微信能不能收到。',
        '- 你的推送量预计：每天 1–5 条，远低于渠道免费额度。',
        '', '> 收到就说明配置正确；此消息不含任何凭据或网盘路径。'
      ].join('\n');
      return Notify.send(eff.channel, eff, '影契 CineContract · 测试', text).then(function (r) {
        audit('NOTIFY_TEST', '测试推送：渠道 ' + eff.channel + ' → ' + (r.ok ? '成功' : '失败'),
          { ok: r.ok, detail: r.detail });
        return json(res, 200, { result: r, channel: eff.channel });
      });
    });
  }

  if (p === '/api/mounts') {
    return json(res, 200, {
      mounts: visibleMounts(),
      hint: 'v0.4.0 起应用不再依赖本地挂载目录，此处仅作容器诊断。',
      howto: '跨盘移动由 OpenList 通过 API 完成；网盘账号凭据留在 OpenList，应用不接管 LitePan / CloudDrive2。'
    });
  }

  if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
  return json(res, 404, { error: 'Not Found', path: p });
}

/* --------------------------------------------------- 服务端控制台页面 */
function consoleHtml() {
  var f = path.join(ROOT, 'console.html');
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8');
  return '<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><body><h1>console.html 缺失</h1></body></html>';
}

/* --------------------------------------------------------------- 启动 */
var PATROL_TIMER = null;
ensureData();

/* v0.8：首次启动自动生成管理口令并持久化，杜绝「公网可写盘却没有口令」的窗口。
 * 环境变量 CINE_TOKEN 优先；state 里已有口令则重启不变。口令不进审计正文。 */
function ensureAdminToken() {
  if (TOKEN) return { source: 'env', token: TOKEN, generated: false };
  var st = loadState();
  if (!st.config) st.config = {};
  var cur = String(st.config.CINE_ADMIN_TOKEN || '');
  if (cur) return { source: 'state', token: cur, generated: false };
  /* 一次性注入文件：部署时经受控文件通道上传，不经过公网 API、不出现在对话里。
   * 消费后口令落到 state.config，后续可用 /api/config 正常轮换。 */
  var injected = '';
  try {
    var f = path.join(DATA_DIR, 'admin-token');
    if (fs.existsSync(f)) injected = fs.readFileSync(f, 'utf8').trim();
  } catch (e) {}
  var gen = injected || crypto.randomBytes(18).toString('base64url');
  st.config.CINE_ADMIN_TOKEN = gen;
  saveState(st);
  audit('AUTH_BOOT', injected ? '从受控文件注入管理口令（值不写入审计正文）'
                              : '首次启动自动生成管理口令（值不写入审计正文）');
  return { source: injected ? 'injected' : 'generated', token: gen, generated: !injected };
}
var ADMIN = ensureAdminToken();
if (ADMIN.generated) console.log('[影契] 管理口令（仅本次启动打印，请保存）：' + ADMIN.token);
/* v0.27.8 一次性迁移：解除 v0.27.0~v0.27.7 因「同轮存在低清候选」被误暂停的订阅。
 * 旧逻辑只要有一条候选被拦就把整条订阅转 manual/hires-hold，哪怕 4K 工作正在进行。
 * 口径：有在跑中转、或账本里已有 4K 散集的，解除暂停；若后续真的只剩低清候选，
 * 下一轮巡检会按新逻辑重新暂停（低清候选永远不会被下载），所以迁移是安全的。 */
(function releaseFalseHiresHold() {
  var stM = loadState();
  var pendingDirs = [];
  (stM.relayJobs || []).forEach(function (jb) {
    if (jb && jb.state === 'pending' && jb.dstDir) pendingDirs.push(str(jb.dstDir));
  });
  var changed = 0;
  (stM.subscriptions || []).forEach(function (sb) {
    if (!Subs.isHiresHold(sb)) return;
    var rel = Subs.renderTarget ? Subs.renderTarget(sb, Number(sb.startEpisode) || 1) : '';
    var inflight = rel && pendingDirs.some(function (d) {
      return d === rel || d.slice(-rel.length - 1) === '/' + rel;
    });
    if (!inflight && !(sb.collected || []).length) return;
    sb.endedReason = '完结状态未知：v0.27.8 解除误暂停（低清候选仍照拦）';
    sb.endedNote = '';
    sb.nextCheck = '';
    changed++;
  });
  if (changed) {
    saveState(stM);
    audit('SUB_HOLD_RELEASE', '解除 ' + changed + ' 条被低清候选连带误暂停的订阅，4K 跟踪恢复', {});
  }
})();
/* ==================== v0.27.44 · 资源源健康 ====================
 * 用户口径（2026-11-21）：
 *  1) 资源站「每天检测一次就够」，不要高频；发现异常只在首页显示，不推送。
 *  2) QQ 不给人看消息看板，但内部必须有可靠口径：用「入箱最后一条消息时间」判活，
 *     不拿 NapCat 的 HTTP 状态当唯一依据（实测状态接口 socket hang up，消息却一直在进）。
 *  3) 判定成功 = 真的解析出条目，HTTP 200 不算通。 */
var SITE_PROBE_EVERY_MS = 24 * 3600000;
var SITE_PROBE_KEYWORD = '仙逆';

function qqHealthSnapshot() {
  var items = [];
  try { items = napcatInboxRead(2000) || []; } catch (e) { items = []; }
  var last = 0;
  items.forEach(function (r) {
    var t = Date.parse(str(r && r.t));
    if (isFinite(t) && t > last) last = t;
  });
  /* “今天”按北京时间自然日统计，避免页面文案和 UTC/滚动 24 小时口径打架。 */
  var nowMs = Date.now();
  var bjNow = new Date(nowMs + 8 * 3600000);
  var bjStart = Date.UTC(bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate()) - 8 * 3600000;
  var today = items.filter(function (r) {
    var t = Date.parse(str(r && r.t));
    return isFinite(t) && t >= bjStart && t <= nowMs;
  }).length;
  var ageMin = last ? Math.max(0, Math.floor((nowMs - last) / 60000)) : -1;
  /* 分享链接多久没出现，只表示采集结果的间隔，不代表 QQ 登录或消息链路状态。 */
  var state = !last ? 'unknown' : (ageMin <= 180 ? 'recent' : 'quiet');
  return {
    count: items.length, today: today,
    lastAt: last ? new Date(last).toISOString() : '', ageMin: ageMin, state: state
  };
}

function siteHealthSnapshot() {
  var stH = loadState();
  var h = stH.siteHealth || {};
  return { at: str(h.at), keyword: str(h.keyword), items: (h.items || []) };
}

/* v0.27.51：首页「资源站 N/M」必须跟着站点配置走（Libin 2026-11-22 口径）。
 * 总数取当前启用的站点：探测快照里没有记录的（刚加进来的）算「未验」，
 * 已经从配置里删掉的站点不再虚占名额；N/M 永远等于配置里的真实条数。 */
function siteHealthMerged() {
  var sh = siteHealthSnapshot();
  var stM = loadState();
  var cfgSites = (stM.sites || []).filter(function (s) { return s && s.enabled !== false; });
  var byId = {};
  (sh.items || []).forEach(function (x) { if (x && x.id) byId[str(x.id)] = x; });
  var items = cfgSites.map(function (s) {
    var got = byId[str(s.id)];
    if (got) return got;
    return { id: s.id, name: str(s.name || s.id), ok: null, status: 'new', hits: 0, ms: 0, detail: '刚加入，还没检测' };
  });
  return { at: sh.at, keyword: sh.keyword, items: items };
}

function runSiteProbeOnce(force) {
  var st0 = loadState();
  var prev = st0.siteHealth || {};
  var lastAt = Date.parse(str(prev.at)) || 0;
  var sites = (st0.sites || []).filter(function (s) { return s && s.enabled !== false; });
  /* v0.27.51：站点配置变了（新增/删除）就不受「每天一次」限制，下一轮 30 分钟定时器立刻补测，
     否则新加的站要顶一天「未验」，首页的 N/M 看着像错的。 */
  var snapIds = {};
  (prev.items || []).forEach(function (x) { if (x && x.id) snapIds[str(x.id)] = 1; });
  var cfgChanged = sites.length !== (prev.items || []).length ||
    sites.some(function (s) { return !snapIds[str(s.id)]; });
  if (!force && !cfgChanged && (Date.now() - lastAt) < SITE_PROBE_EVERY_MS) return Promise.resolve(prev);
  var items = [];
  var chain = Promise.resolve();
  sites.forEach(function (s) {
    chain = chain.then(function () {
      var t0 = Date.now();
      return withTimeout(Promise.resolve().then(function () {
        return Sites.searchSite(s, SITE_PROBE_KEYWORD, {
          relayUrl: cfgGet('CINE_SITES_FETCHER_URL', Sites.DEFAULT_RELAY)
        });
      }), 90000, null).then(function (w) {
        var r = w && w.value;              /* withTimeout 返回 {value, timedOut}，别直接当站点结果用 */
        if (w && w.timedOut) {
          items.push({ id: s.id, name: str(s.name || s.id), ok: null, status: 'timeout', hits: 0,
            ms: Date.now() - t0, detail: '90 秒未返回，暂不下结论' });
          return;
        }
        var n = ((r && r.candidates) || []).length;
        var ok = !!(r && r.ok !== false && n > 0);
        items.push({
          id: s.id, name: str(s.name || s.id), ok: ok, status: ok ? 'ok' : 'bad', hits: n, ms: Date.now() - t0,
          detail: str((r && r.detail) || (ok ? ('解析到 ' + n + ' 条') : '没解析到条目'))
        });
      }).catch(function (e) {
        items.push({
          id: s.id, name: str(s.name || s.id), ok: false, status: 'bad', hits: 0, ms: Date.now() - t0,
          detail: '探测失败：' + str((e && e.message) || e).slice(0, 80)
        });
      });
    });
  });
  return chain.then(function () {
    var st1 = loadState();
    st1.siteHealth = { at: now(), keyword: SITE_PROBE_KEYWORD, items: items };
    saveState(st1);
    var badN = items.filter(function (x) { return x.ok === false; }).length;
    var toN = items.filter(function (x) { return x.ok === null; }).length;
    audit('SITE_DAILY', '资源站每日探测：' + (items.length - badN - toN) + '/' + items.length + ' 正常'
      + (badN ? '，异常：' + items.filter(function (x) { return x.ok === false; }).map(function (x) { return x.name; }).join('、') : '')
      + (toN ? '，超时未验：' + items.filter(function (x) { return x.ok === null; }).map(function (x) { return x.name; }).join('、') : ''), {});
    return st1.siteHealth;
  });
}

/* v0.27.47：QQ 掉线自愈。NapCat 一掉线，OneBot 3000 直接不监听，群里的链接就断了，
 * 而用户只会在首页看到「QQ 不通」。只要本机有 NapCat 缓存过的账号（GetQuickLoginList），
 * 每 10 分钟尝试一次快捷登录；CINE_QQ_AUTOLOGIN=0 可关。失败只写审计，不打扰。 */
var qqAutoState = { lastAt: 0, tries: 0, busy: false, warned: false };
function qqAutoRelogin() {
  if (str(cfgGet('CINE_QQ_AUTOLOGIN', '1')) === '0') return Promise.resolve(null);
  if (qqAutoState.busy) return Promise.resolve(null);
  if (Date.now() - qqAutoState.lastAt < 9 * 60 * 1000) return Promise.resolve(null);
  qqAutoState.lastAt = Date.now();
  qqAutoState.busy = true;
  return Promise.all([napcatLoginState(), napcatStatus()]).then(function (rs) {
    var lg = rs[0], ob = rs[1];
    if (ob.online) { qqAutoState.tries = 0; qqAutoState.warned = false; return null; }
    if (!lg.reachable) return null;
    /* v0.31.41：WebUI 显示已登录、只是 OneBot 地址不通时，绝不快捷登录。
       旧逻辑会把配置问题误判成掉线，反复一键登录反而可能把在线账号踢下线。 */
    if (lg.loggedIn === true && !ob.reachable) {
      qqAutoState.tries = 0; qqAutoState.warned = false;
      audit('QQ_AUTO', 'QQ 已登录但 OneBot 接口不可达（' + napcatBase() + '），属地址配置问题，不做快捷登录', { ok: false });
      return null;
    }
    if (qqAutoState.tries >= 3) {
      if (!qqAutoState.warned) {
        audit('QQ_AUTO', 'QQ 接收端仍离线：自动恢复已尝试 3 次，需要重新扫码或检查 NapCat', { ok: false, tries: qqAutoState.tries });
        /* Muse 2026-12-25 二期：QQ 需扫码推送（24h 冷却防刷） */
        notifyHumanNeeded('qq-scan', 'QQ 需要重新扫码',
          'QQ 接收端离线，自动快捷登录已尝试 3 次仍失败。\n请重新扫码登录 NapCat，否则群里新链接收不到、更新当天收纳会断。');
      }
      qqAutoState.warned = true;
      return null;
    }
    return napcatQuickLoginAccounts().then(function (list) {
      if (!list.length) {
        if (!qqAutoState.warned) {
          audit('QQ_AUTO', 'QQ 接收端离线且没有可快捷登录的账号，需要扫码登录', { ok: false, tries: qqAutoState.tries });
          /* Muse 2026-12-25 二期：QQ 需扫码推送（24h 冷却防刷） */
          notifyHumanNeeded('qq-scan', 'QQ 需要重新扫码',
            'QQ 接收端离线且没有可快捷登录的账号。\n请扫码登录 NapCat，否则群里新链接收不到、更新当天收纳会断。');
        }
        qqAutoState.warned = true;
        return null;
      }
      qqAutoState.tries++;
      return napcatWebuiApi('/api/QQLogin/SetQuickLogin', { uin: list[0] }).then(function () {
        return '';
      }).catch(function (e) {
        return str(e && e.message || e).slice(0, 140);
      }).then(function (loginError) {
        return qqWaitForReceive(5, 1500).then(function (ob2) {
          audit('QQ_AUTO', 'QQ 接收端自动恢复（' + list[0] + '）：'
            + (ob2.online ? 'OneBot 已恢复在线' : '接收端仍离线，需要重新扫码或检查 NapCat')
            + (loginError ? '；' + loginError : ''), { uin: list[0], ok: !!ob2.online, tries: qqAutoState.tries });
          if (ob2.online) { qqAutoState.tries = 0; qqAutoState.warned = false; }
          else if (qqAutoState.tries >= 3 && !qqAutoState.warned) {
            /* Muse 2026-12-25 二期：自动重登第 3 次仍失败即推送，不等下一轮 */
            qqAutoState.warned = true;
            audit('QQ_AUTO', 'QQ 接收端仍离线：自动恢复已尝试 3 次，需要重新扫码或检查 NapCat', { ok: false, tries: qqAutoState.tries });
            notifyHumanNeeded('qq-scan', 'QQ 需要重新扫码',
              'QQ 接收端离线，自动快捷登录已尝试 3 次仍失败。\n请重新扫码登录 NapCat，否则群里新链接收不到、更新当天收纳会断。');
          }
        });
      }).then(function () {
        return null;
      });
    });
  }).catch(function (e) {
    audit('QQ_AUTO', 'QQ 接收端自动恢复检查失败：' + str(e && e.message || e).slice(0, 140), { ok: false });
    return null;
  }).then(function (r) { qqAutoState.busy = false; return r; });
}
setTimeout(function () { qqAutoRelogin(); }, 120 * 1000);
setInterval(function () { qqAutoRelogin(); }, 10 * 60 * 1000);

/* v0.27.82：清晰度后台延迟复核；每 5 分钟捞一次待复核队列（最多 10 条/轮）。 */
setTimeout(function () { processQualityPendingQueue().catch(function () {}); }, 60 * 1000);
setInterval(function () { processQualityPendingQueue().catch(function () {}); }, 5 * 60 * 1000);

/* v0.27.84：只在启动时补一次订阅排播；有档期的剧之后不再每 6 小时查，
 * 到档期（或每天的无档期日检）时随巡检一起刷新。 */
setTimeout(function () { refreshSubscriptionAirInfo().catch(function () {}); }, 10 * 1000);

setTimeout(function () { runSiteProbeOnce(false).catch(function () {}); }, 90 * 1000);
setInterval(function () { runSiteProbeOnce(false).catch(function () {}); }, 30 * 60 * 1000);

/* v0.30.1：提交浏览页自动重建。钩子（.git/hooks/post-commit）在提交后只写一个标记，
 * 这里 60 秒看一次，有新提交就把 HTML 重新渲染到 ../gitview（nginx 8300 托管）。 */
setTimeout(function () {
  try { var gv = GitView.tick(); if (!gv.skipped) audit('GITVIEW', '提交页已重建：新增 ' + gv.added + ' 条，共 ' + gv.total + ' 条'); } catch (e) { }
}, 20 * 1000);
setInterval(function () {
  try { var gv2 = GitView.tick(); if (!gv2.skipped) audit('GITVIEW', '提交页已重建：新增 ' + gv2.added + ' 条，共 ' + gv2.total + ' 条'); } catch (e) { }
}, 60 * 1000);

var bootInterrupted = 0, bootRelayPending = 0, bootIntList = [];
try {
  bootInterrupted = Jobs.list(200).filter(function (j) { return j && j.status === 'interrupted'; }).length;
  /* v0.28.6：不只报总数——点名这次被重启掐死的是哪几个任务、掐在哪一步、跑了多久，
   * 否则用户只看到「上次中断 1 个」，根本不知道是哪部片白跑了。 */
  bootIntList = (typeof Jobs.initInterrupted === 'function' ? Jobs.initInterrupted() : []) || [];
} catch (eBI) { /* 忽略 */ }
try {
  bootRelayPending = (loadState().relayJobs || []).filter(function (j) { return j && j.state === 'pending'; }).length;
} catch (eBR) { /* 忽略 */ }
var bootIntDetail = bootIntList.slice(0, 3).map(function (x) {
  return (x.title || x.id) + '（中断于「' + (x.detail || '开始') + '」'
    + (x.elapsedMin === null ? '' : '，已跑 ' + x.elapsedMin + ' 分钟') + '）';
}).join('；') + (bootIntList.length > 3 ? ' 等 ' + bootIntList.length + ' 个' : '');
var bootTail = (bootInterrupted || bootRelayPending)
  ? ' ｜ 上次中断任务 ' + bootInterrupted + ' 个（不伪造结果，需重新提交）、待续中转 ' + bootRelayPending + ' 个'
    + (bootIntDetail ? '；本次被重启掐死：' + bootIntDetail : '')
  : '';
/* v0.31.37：启动监听前先清洗 QQ 入箱存量，只留资源字段，不保留聊天正文/发送者/群号。 */
try {
  var bootInboxClean = napcatInboxTrim();
  if (bootInboxClean && bootInboxClean.changed) {
    audit('NAPCAT_PRIVACY_CLEAN', 'QQ 入箱已清洗：' + bootInboxClean.before + ' → ' + bootInboxClean.after
      + ' 条，只保留链接/盘种/提取码/资源标题/时间', {});
  }
} catch (eInboxClean) {}
audit('BOOT', '影契服务端启动 v' + VERSION + '，端口 ' + PORT + '，执行层 OpenList，认证 '
  + (adminToken() ? 'Bearer' : '关闭') + '，L3 ' + (l3On() ? '开启' : '关闭') + bootTail);
if (bootIntList.length) {
  /* v0.28.6：启动日志直接点名，不用翻审计也知道哪部片白跑了 */
  console.log('[影契] 上次重启掐断了 ' + bootIntList.length + ' 个任务（一条都没落盘，可在任务卡片点重新提交）：');
  bootIntList.slice(0, 5).forEach(function (xI) {
    console.log('  - ' + (xI.title || xI.id) + ' ｜ 中断于「' + (xI.detail || '开始') + '」'
      + (xI.elapsedMin === null ? '' : ' ｜ 中断前已跑 ' + xI.elapsedMin + ' 分钟'));
  });
}
/* v0.31.0（Libin 口径）：部署后自动生效。
 * 容器是 RestartPolicy=always 且直接 `node server.js` 起的，没有任何守护。
 * 这里盯住本目录（以及 save/ 子目录）的源码文件：一旦被覆盖，1.5 秒后主动退出，
 * 由容器策略把新代码拉起来 —— 不用再手工 restart。
 * 只认源码后缀，且排除 data 目录（state.json 每轮都在写，绝不能触发重启）。 */
(function installAutoReload() {
  var SRC_RE = /^(server|wanted|auto|subscriptions|sites|searchlogic|orchestrate|app|settings|console|pansou|haisou|probe|schedule|adaptive|library-watch|relay|ledger|engine|executor|notes|jobs|prefilter|quality|split|patrol|magnet|reconcile|gitview)\.(js|html)$/;
  var pendingTimer = null;
  function arm(fn) {
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(function () {
      try { audit('AUTO_RELOAD', '源码变更自动重启：' + fn, { file: fn }); } catch (e) {}
      try { console.log('[影契] 检测到源码更新 ' + fn + '，2 秒后自动重启以生效'); } catch (e2) {}
      setTimeout(function () { process.exit(0); }, 2000);
    }, 1500);
  }
  function watchDir(dir) {
    try {
      var w = fs.watch(dir, { persistent: false }, function (ev, fn) {
        var name = String(fn || '');
        if (!name) return;
        if (name === 'save' || name === 'data' || name === 'node_modules') return;
        if (!SRC_RE.test(name)) return;
        arm(path.posix.join(path.relative(ROOT, dir) || '', name) || name);
      });
      w.on('error', function () {});
    } catch (e) { /* 无 watch 权限就退回「手工重启」，不影响主体功能 */ }
  }
  watchDir(ROOT);
  watchDir(path.join(ROOT, 'save'));
})();

server.listen(PORT, HOST, function () {
  /* Muse 2026-12-25 二期：启动时强制备一份 state，并报告 115 冷却是否仍在生效 */
  try {
    var bootRev = 0;
    try { bootRev = Number(loadState().__rev) || 0; } catch (eBR) {}
    backupStateNow(true, bootRev);
    var cdBoot = pan115CooldownCheck();
    if (cdBoot) audit('PAN115_COOLDOWN', '启动时 115 冷却仍在生效（' + cdBoot.code + '，至 '
      + new Date(cdBoot.until).toISOString() + '），到期自动恢复', {});
  } catch (eBoot) {}
  queueWantedTick();
  var wantedTimer = setInterval(function () { requestWantedTick(); }, 60000);
  if (wantedTimer.unref) wantedTimer.unref();
  var o = openlistConfig(loadState().config);
  var pv = Patrol.validate(loadState().patrol);
  console.log('[影契] v' + VERSION + ' 已启动  http://' + HOST + ':' + PORT);
  console.log('[影契] 召回    盘搜三源（夸克/磁力/115）@ ' + pansouUrl(loadState().config || {}));
  console.log('[影契] 落盘    115 直存／115 离线／夸克（115 优先）→ ' + Save.DEFAULT_TARGET_DIR
    + ' ｜ 已登录 ' + Save.describeSinks(credentialsMap()).connected.join('、'));
  console.log('[影契] 凭据    ' + path.join(DATA_DIR, 'credentials.json') + '（0600，仅服务端）');
  console.log('[影契] 主应用  /   控制台  /console   数据目录  ' + DATA_DIR);
  console.log('[影契] 执行层  OpenList @ ' + o.baseUrl + '（token ' + (o.token ? '已配置' : '未配置') + '）');
  console.log('[影契] 认证  Bearer 已启用（' + ADMIN.source + '，写接口全部校验）'
    + (ADMIN.generated ? ' ｜ 新口令见上方启动日志' : ''));
  console.log('[影契] L3 真实执行  ' + (l3On() ? '已开启' : '关闭（默认）')
    + ' ｜ 执行器 v' + Executor.VERSION + ' ｜ 历史真实执行 '
    + (loadState().executions || []).length + ' 次');
  console.log('[影契] 作品笔记 ' + Object.keys(loadState().notes || {}).length + ' 份 ｜ 通知渠道 ' + pv.cfg.notify.channel);
  console.log('[影契] 规则预筛 ' + (loadState().config.CINE_PREFILTER_ENABLED !== '0' ? '启用' : '停用')
    + '（' + Prefilter.RULES.length + ' 条规则，零境外依赖）');

  /* 巡检调度：默认停用，控制台打开开关后才真正跑；每次 tick 读最新配置，无需重启 */
  PATROL_TIMER = Patrol.start({
    loadState: loadState, saveState: saveState, audit: audit,
    execute: execute, probe: function () { return realProbe(loadState().config); },
    sendNotify: sendNotify,
    /* v0.22.7：巡影侧发现卡住的订阅后，按需重跑那一条（复用订阅巡检内核，不另起一套） */
    rerunSubscription: function (subId) {
      return runSubscriptionSweep({ trigger: 'patrol', onlyIds: [subId] });
    }
  });
  console.log('[影契] 巡检调度已挂载（当前 ' + (pv.cfg.enabled ? '启用' : '停用') + '，每 ' + pv.cfg.tickSeconds + 's 轮询）');

  /* v0.31.6：通道健康探针。每 20 分钟刷一次 LAST_PROBE，让「死通道不投」有新鲜依据；
   * ready ↔ 非 ready 变化时记一条审计，别让挂载悄悄坏掉一整夜都没人知道
   * （2026-12-14：OpenList 夸克挂载 500，云初令空转整晚，日志里只有 32003）。 */
  (function driveHealthLoop() {
    var prev = {};
    function tick() {
      var cfgH;
      try { cfgH = loadState().config; } catch (eH) { return; }
      realProbe(cfgH).then(function (p) {
        var ds = (p && p.drives) || {};
        Object.keys(ds).forEach(function (d) {
          var stH = str(ds[d] && ds[d].status);
          if (!prev[d]) { prev[d] = stH; return; }
          if (prev[d] !== stH) {
            audit(stH === 'ready' ? 'DRIVE_BACK' : 'DRIVE_DOWN',
              '通道健康变化：' + d + ' ' + prev[d] + ' → ' + stH
              + (stH === 'ready' ? '（已恢复，后续候选正常下发）' : '（本轮起不再往该盘投任务，先走其他盘）'),
              { drive: d });
            /* Muse 2026-12-25 二期：通道掉线推送（24h 冷却/盘，恢复不推省额度） */
            if (stH !== 'ready') {
              notifyHumanNeeded('drive-down|' + d, d + ' 通道掉线',
                d + ' 通道健康变化：' + prev[d] + ' → ' + stH + '。\n'
                + '影契已暂停往该盘投任务、先走其他盘；请检查 OpenList 挂载/登录状态，恢复后自动继续。');
            }
            prev[d] = stH;
          }
        });
      }).catch(function () {});
    }
    setTimeout(tick, 90 * 1000);
    var timerH = setInterval(tick, 20 * 60 * 1000);
    if (timerH.unref) timerH.unref();
    console.log('[影契] 通道健康探针已挂载（每 20 分钟探测 115/夸克，掉线自动停止往该盘投任务并留痕）');
  })();

  startLibraryWatch();

  /* v0.17 追更订阅：每天一次巡检（默认 07:00 北京时间），独立 claim 防重启重复 */
  var scfg = loadState().subscriptionConfig || {};
  if (scfg.enabled !== false) {
    var subCheck = setInterval(function () {
      try {
        var stS = loadState(), c = stS.subscriptionConfig || {};
        if (c.enabled === false) return;
        var pcTimer = paceCfg(c);
        var metaMin = pcTimer.metaIntervalMin;
        var nowMs = Date.now();
        var bjIso = new Date(nowMs + 8 * 3600 * 1000).toISOString();
        var hhmm = bjIso.slice(11, 16);
        var today = bjIso.slice(0, 10);
        if (!stS.subscriptionClaims) stS.subscriptionClaims = {};
        /* 清旧 claim：旧的小时桶不再使用，直接丢掉；档期 claim 保留 48 小时；
         * 日检/中转重试 claim 只保留当天。 */
        Object.keys(stS.subscriptionClaims).forEach(function (ck) {
          var ma = /^sub:.*:air:(\d+)$/.exec(ck);
          if (ma) {
            if (Number(ma[1]) < nowMs - 48 * 3600 * 1000) delete stS.subscriptionClaims[ck];
            return;
          }
          if (ck.indexOf(':p1meta:') >= 0) {
            if ((Date.parse(stS.subscriptionClaims[ck]) || 0) < nowMs - 48 * 3600000) delete stS.subscriptionClaims[ck];
            return;
          }
          var mb = /:b(\d+)$/.exec(ck);
          if (mb) { delete stS.subscriptionClaims[ck]; return; }
          if (ck.indexOf(today) < 0) delete stS.subscriptionClaims[ck];
        });
        var hitIds = [], planIds = [], metaIds = [], p1Plans = [], p1Subs = Object.create(null), verifyClockChanged = false;
        (stS.subscriptions || []).forEach(function (sub) {
          if (sub.status !== 'active' && sub.status !== 'standing' && sub.status !== 'ended' && sub.status !== 'manual') return;
          if (Subs.isHiresHold(sub)) return;
          var retryDue = !!sub.relayRetryAt && Date.parse(sub.relayRetryAt) <= nowMs
            && (Number(sub.relayRetryCount) || 0) <= 3;
          var gapsMeta = uncoveredGaps(sub);
          var plan = Adaptive.plan(sub, {
            now: nowMs, metaIntervalMin: metaMin, searchIntervalMin: pcTimer.searchIntervalMin,
            missingEpisodes: gapsMeta, gapCount: gapsMeta.length,
            nextAirMs: Subs.airAtFor(sub), searchWindowOpen: inSearchWindow(pcTimer, nowMs),
            nextWindowAt: nextWindowOpenMs(pcTimer, nowMs), inFlight: pendingRelayForSub(stS, sub),
            statuses: ['active', 'standing', 'ended', 'manual']
          });
          if (plan.outstanding && !(Date.parse(sub.verifyNextAt || '') > 0)) {
            sub.verifyNextAt = plan.patch.verifyNextAt; verifyClockChanged = true;
          }
          if (retryDue) { plan.metaAt = nowMs; plan.metaDue = true; plan.reason.meta = 'relay_retry'; }
          var metaClaimKey = retryDue ? ('sub:' + sub.id + ':' + today + ':retry' + hhmm.replace(':', ''))
            : ((plan.reason.meta === 'wait_next_air' || plan.reason.meta === 'air_due')
              ? ('sub:' + sub.id + ':air:' + (Subs.airAtFor(sub) || nowMs))
              : adaptiveMetaClaimKey(sub, plan));
          if (stS.subscriptionClaims[metaClaimKey]) return;
          plan.claimKey = metaClaimKey;
          p1Plans.push(plan); p1Subs[sub.id] = sub;
        });
        var metaDueIds = Adaptive.selectDue(p1Plans, { now: nowMs, kind: 'meta', limit: 3 });
        metaDueIds.forEach(function (id) {
          var sub = p1Subs[id], plan = p1Plans.filter(function (p) { return p.id === id; })[0];
          var retryDue = !!sub.relayRetryAt && Date.parse(sub.relayRetryAt) <= nowMs
            && (Number(sub.relayRetryCount) || 0) <= 3;
          var claimKey = plan.claimKey;
          if (stS.subscriptionClaims[claimKey]) return;
          stS.subscriptionClaims[claimKey] = now();
          if (retryDue) sub.relayRetryAt = '';
          if (plan.outstanding) sub.verifyNextAt = new Date(nowMs + 10 * 60000).toISOString();
          hitIds.push(id);
          if (plan.reason.meta === 'wait_next_air' || plan.reason.meta === 'air_due') planIds.push(id);
          else metaIds.push(id);
        });
        if (!hitIds.length) { if (verifyClockChanged) saveState(stS); return; }
        saveState(stS);
        if (planIds.length) {
          audit('SUB_AIR_DUE', '明确档期到点，直接查+搜 ' + planIds.length
            + ' 部（' + planIds.slice(0, 4).join(',') + '）；之后缺口仍按每部自己的搜索间隔补', { at: hhmm });
        }
        if (metaIds.length) {
          audit('SUB_META_CHECK', '自适应元数据轮：本次限量检查 ' + metaIds.length
            + ' 部（' + metaIds.slice(0, 4).join(',') + '）；查到下一次更新时间后改为到点再查', { at: hhmm });
        }
        runSubscriptionSweep({ trigger: planIds.length ? 'air-due' : 'scheduled', onlyIds: hitIds }).catch(function (e) {
          audit('SUB_SWEEP_ERR', str(e && e.message || e).slice(0, 160));
        });
      } catch (e) { audit('SUB_TIMER_ERR', str(e && e.message || e).slice(0, 160)); }
    }, 60000);
    if (subCheck.unref) subCheck.unref();
    console.log('[影契] 追更订阅已挂载（支持每剧最多 ' + Subs.MAX_TIME_SLOTS +
      ' 个时间点，当前 ' + ((loadState().subscriptions || []).length) + ' 条订阅，TMDB key '
      + (String(scfg.tmdbKey || process.env.CINE_TMDB_KEY || '').trim() ? '已配置' : '未配置') + '）');

    /* v0.27.63/v0.27.64（Libin 口径）：把「查」和「搜」彻底解耦成两个定时器。
     * 查（上面的 subCheck）：每隔 metaIntervalMin 分钟问一次最新已播集数 + 回读盘上实收，
     *   一算出缺口就当场进搜索（不等间隔），搜完把该剧的 lastSearchAt 重置。
     * 搜（这里）：负责「缺口还在、但没到下一轮」的那部分——只要账本里还有缺口
     *   （missingEpisodes 非空），就按**这部剧自己的** searchIntervalMin 节奏继续搜。
     * v0.27.69（Libin 口径）：倒计时按剧计时，不再全局一套——
     *   每部剧只认自己的 lastSearchAt，A 剧搜过不影响 B 剧；手动刷新也只重置被刷的那部。 */
    var searchCheck = setInterval(function () {
      try {
        var stX = loadState(), cX = stX.subscriptionConfig || {};
        if (cX.enabled === false) return;
        /* v0.28.3（3B）：锁被占用不再直接 return——照常算出缺口，交给 runSubscriptionSweep 排队补跑 */
        var pcX = paceCfg(cX);
        if (pcX.searchIntervalMin === 0) return;
        var nowX = Date.now();
        if (!inSearchWindow(pcX, nowX)) return;
        var gapIds = [], p1Plans = [], p1Subs = Object.create(null);
        (stX.subscriptions || []).forEach(function (s) {
          if (!s) return;
          if (s.status !== 'active' && s.status !== 'standing') return;
          if (Subs.isHiresHold(s)) return;
          /* v0.27.65：缺口里但凡有「已经在临时盘等搬」的集，就不算需要搜的缺口——
           * 否则下一份又下一份。只认 115 没有、临时盘也没有的那些。
           * v0.27.68：保护期 10 分钟，超时即放开候补（uncoveredGaps 已按此口径）。 */
          /* v0.27.67：临时盘里是认不出集号的整包/文件夹时，episodes 为空但整包其实已到手。
           * 这种订阅一律不触发搜索——否则搜索轮每 60 秒就会绕过元数据轮的 SUB_STAGE_HOLD，
           * 把一个已经有的整包再下一遍。等补搬把整目录搬进 115 再收工。 */
          if (s.staging && s.staging.unparsed && stagingAgeMs(s) < HEDGE_GRACE_MS) return;
          var gapsSearch = uncoveredGaps(s);
          if (gapsSearch.length <= 0) return;
          /* v0.27.69：本剧自己的倒计时没到就不动它（别的剧到点照搜）。 */
          var pSearch = Adaptive.plan(s, {
            now: nowX, metaIntervalMin: pcX.metaIntervalMin, searchIntervalMin: pcX.searchIntervalMin,
            missingEpisodes: gapsSearch, gapCount: gapsSearch.length,
            nextAirMs: Subs.airAtFor(s), searchWindowOpen: true,
            inFlight: pendingRelayForSub(stX, s), statuses: ['active', 'standing']
          });
          p1Plans.push(pSearch); p1Subs[s.id] = s;
        });
        gapIds = Adaptive.selectDue(p1Plans, { now: nowX, kind: 'search', limit: 3 });
        if (!gapIds.length) return;
        gapIds.forEach(function (id) { p1Subs[id].searchDispatchAt = now(); });
        saveState(stX);
        audit('SUB_SEARCH_TICK', '搜索轮：' + gapIds.length + ' 部有缺口且自己到点（' + gapIds.slice(0, 4).join(',')
          + '），按每 ' + pcX.searchIntervalMin + ' 分钟节奏各算各的；时段 '
          + pcX.searchWindowStart + '–' + pcX.searchWindowEnd, { ids: gapIds });
        runSubscriptionSweep({ trigger: 'search-tick', onlyIds: gapIds }).catch(function (e) {
          audit('SUB_SWEEP_ERR', str(e && e.message || e).slice(0, 160));
        });
      } catch (e) { audit('SUB_TIMER_ERR', str(e && e.message || e).slice(0, 160)); }
    }, 60000);
    if (searchCheck.unref) searchCheck.unref();

    /* v0.27.84（Libin 口径）：官方排档期不再单独每小时快查。
     * 有明确档期的剧等档期到点后随查+搜一起探；无档期的剧按日检查时顺带探。
     * 这样不会在已经知道更新时间的情况下还每小时打一次官方页。 */
    /* Muse 2026-12-25（P1 补抓对账 + P0 看门狗）：
     * 每 30 分钟扫一遍 QQ 收件箱：订阅剧出现超前集或缺集候选、且最近没触发过，
     * 就补触发 qq-event 巡检——调度短暂掉线/消息错过匹配时，优先资源当天补转存。
     * 同时看门狗：超过 12 小时无任何订阅运行记录 → 审计 + 推送告警（每天最多一次）。 */
    var qqBacklogLast = {};
    function qqBacklogCheck() {
      try {
        var stB = loadState();
        if ((stB.subscriptionConfig || {}).enabled === false) return;
        var hitB = [];
        (stB.subscriptions || []).forEach(function (sub) {
          if (!sub || (sub.status !== 'active' && sub.status !== 'standing')) return;
          if (Date.now() - (qqBacklogLast[sub.id] || 0) < 25 * 60 * 1000) return;
          var authB = Number(sub.authorityTotal) || 0;
          var aheadB = authB > 0 ? qqAheadEpisodes(sub, authB, sub.collected || []) : [];
          var missB = Array.isArray(sub.missingEpisodes) ? sub.missingEpisodes : [];
          var qqHit = aheadB.length > 0 || (missB.length > 0 && qqCandidatesFor(sub).length > 0);
          if (qqHit) { hitB.push(sub.id); qqBacklogLast[sub.id] = Date.now(); }
        });
        if (hitB.length) {
          audit('SUB_QQ_BACKLOG', 'QQ 补抓对账命中 ' + hitB.length + ' 部订阅，补触发巡检', { ids: hitB });
          runSubscriptionSweep({ trigger: 'qq-event', onlyIds: hitB }).catch(function (eB) {
            audit('SUB_QQ_ERR', 'QQ 补抓巡检失败：' + str(eB && eB.message || eB).slice(0, 140), {});
          });
        }
        var runsB = stB.subscriptionRuns || [];
        var lastRunAt = runsB.length ? (Date.parse(runsB[0].at || '') || 0) : 0;
        if ((stB.subscriptions || []).length && lastRunAt && Date.now() - lastRunAt > 12 * 3600 * 1000) {
          audit('SUB_WATCHDOG', '订阅调度已 ' + Math.round((Date.now() - lastRunAt) / 3600000)
            + ' 小时无运行记录，触发自愈巡检', {});
          sendNotifyOnce('sub-watchdog|' + new Date().toISOString().slice(0, 10),
            '⚠️ 影契订阅调度卡住', '已超过 12 小时无订阅运行记录，已自动触发自愈巡检，请留意后续推送。',
            24 * 3600 * 1000).catch(function () {});
          runSubscriptionSweep({ trigger: 'scheduled' }).catch(function () {});
        }
      } catch (eB2) { try { audit('SUB_QQ_ERR', 'QQ 补抓对账异常：' + str(eB2 && eB2.message || eB2).slice(0, 140), {}); } catch (eB3) {} }
    }
    setTimeout(qqBacklogCheck, 3 * 60 * 1000);
    var qqBacklogTimer = setInterval(qqBacklogCheck, 30 * 60 * 1000);
    if (qqBacklogTimer.unref) qqBacklogTimer.unref();
    console.log('[影契] QQ 补抓对账 + 调度看门狗已挂载（每 30 分钟）');

    /* v0.31.38：取消启动推送自测，避免占用每天 5 条额度；手动测试仍可在控制台触发。 */

    var pcBoot = paceCfg(loadState().subscriptionConfig);
    console.log('[影契] 搜索轮已挂载（有缺口时每 ' + pcBoot.searchIntervalMin + ' 分钟搜一次，时段 '
      + pcBoot.searchWindowStart + '–' + pcBoot.searchWindowEnd + '；有档期时到点才查，无档期每天查一次）');
  }
});

/* v0.28.5（第 5 批 5A）：僵尸任务看门狗。
 * 旧版任务卡住只会在界面上永远显示「运行中」（实测有 running 挂 15 小时没人知道）：
 * 进程若崩死，jobs.json 里的 running 要等下次重启才会变 interrupted。
 * 这里按「最后一次进度更新时间」兜底：超过 JOB_STALL_MS 没有任何心跳就标 stalled，
 * 前端显示「疑似卡死」并提供一键重提；任务若其实还在跑，完成时会照常改回 succeeded。 */
var JOB_STALL_MS = 60 * 60 * 1000;      /* 60 分钟无进度更新 → 疑似卡死 */
var JOB_HEARTBEAT_MIN_MS = 60 * 1000;   /* 心跳最快 1 分钟写一次盘，别频繁落 jobs.json */
var jobHeartbeatAt = {};

function touchJob(id, detail) {
  try {
    var nowH = Date.now();
    if (jobHeartbeatAt[id] && nowH - jobHeartbeatAt[id] < JOB_HEARTBEAT_MIN_MS) return;
    jobHeartbeatAt[id] = nowH;
    Jobs.update(id, { detail: str(detail).slice(0, 160) });
  } catch (eTJ) { /* 心跳失败不影响落盘 */ }
}

function jobWatchdogOnce() {
  var nowW = Date.now(), nW = 0, arrW = [];
  try { arrW = Jobs.list(200); } catch (eWL) { return 0; }
  arrW.forEach(function (j) {
    if (!j || (j.status !== 'running' && j.status !== 'queued')) return;
    var tW = Date.parse(j.updatedAt || j.createdAt || '') || 0;
    if (!tW || nowW - tW < JOB_STALL_MS) return;
    var minsW = Math.round((nowW - tW) / 60000);
    Jobs.update(j.id, {
      status: 'stalled',
      error: '已 ' + minsW + ' 分钟没有进度更新，判定为疑似卡死（若进程仍在跑，完成时会自动改回成功）'
    });
    delete jobHeartbeatAt[j.id];
    try {
      audit('JOB_STALLED', '任务疑似卡死：' + (j.title || j.id) + '（' + j.id + '）', { minutes: minsW });
    } catch (eWA) { /* 审计失败不阻断 */ }
    nW += 1;
  });
  if (nW) console.log('[影契] 看门狗标记 ' + nW + ' 个任务为 stalled（无进度更新超 '
    + Math.round(JOB_STALL_MS / 60000) + ' 分钟）');
  return nW;
}

(function jobWatchdog() {
  setTimeout(function () { try { jobWatchdogOnce(); } catch (e0) {} }, 30 * 1000);
  var tW2 = setInterval(function () { try { jobWatchdogOnce(); } catch (e1) {} }, 5 * 60 * 1000);
  if (tW2.unref) tW2.unref();
  console.log('[影契] 任务看门狗已挂载 v0.28.5（每 5 分钟扫一次，' + Math.round(JOB_STALL_MS / 60000)
    + ' 分钟无心跳标记 stalled）');
})();

/* v0.28.6（第 6 批 6B）：退出前主动收尾。
 * 事故复盘：11-25 22:27 提交的「蜘蛛侠：崭新之日」跑到第 25 秒，撞上部署热重启（0.27.87→0.27.88），
 * 进程被直接掐死，24 条候选全丢、一条没落盘；jobs.json 上还永远写着 running，
 * 用户隔天只看到「执行完了就停了」。docker stop / restart / compose 重建同理。
 * 现在收到 SIGTERM/SIGINT 先把在跑任务如实标成 interrupted 并同步落盘，再退出。 */
var STOPPING = false;
function gracefulStop(sig) {
  if (STOPPING) return;
  STOPPING = true;
  try {
    var arrStop = (typeof Jobs.markRunningInterrupted === 'function')
      ? Jobs.markRunningInterrupted('服务停止（' + sig + '），任务中断（未完成落盘，可重新提交）')
      : [];
    if (arrStop.length) {
      try {
        audit('JOB_INTERRUPT_STOP', '服务停止，如实标记中断任务 ' + arrStop.length + ' 个',
          { jobs: arrStop.slice(0, 5) });
      } catch (eAS) { /* 审计失败不阻断收尾 */ }
      console.log('[影契] ' + sig + ' 收到，已标记中断任务 ' + arrStop.length + ' 个：'
        + arrStop.slice(0, 3).map(function (x) { return x.title || x.id; }).join('、'));
    } else {
      console.log('[影契] ' + sig + ' 收到，无在跑任务，正常退出');
    }
  } catch (eGS) { /* 收尾异常也不能卡住退出 */ }
  /* 给异步落盘（state.json 原子写、审计追加）留 1.2 秒；docker stop 给 10 秒，够用。
   * 超时没写完就会被 SIGKILL —— 但状态文件是 tmp+rename 原子写，不会写坏，最差丢最后一次。 */
  setTimeout(function () { process.exit(0); }, 1200);
}
process.on('SIGTERM', function () { gracefulStop('SIGTERM'); });
process.on('SIGINT', function () { gracefulStop('SIGINT'); });

/* v0.28.4（第4批 4A/4B/4C）：部署热重启的安全阀升级。
 * ① 预检不再只查 server.js —— 本地所有模块逐个 node --check，且 server.js 里
 *    require(path.join(ROOT, 'x')) 指向的文件缺一个都不重启（防「新代码引用了没拷进来的
 *    模块」→ 容器反复起不来，整站挂掉）；
 * ② 换版本时若巡检/补搬/执行任务正在跑，先等它们收尾（最长 15 分钟），超时才强制重启
 *    并留审计，绝不半路打断落盘；中转任务只记不拦——状态在云端，重启后 refresh 接着轮询；
 * ③ 文件指纹兜底：代码改了却忘了升版本号，也能生效（模块 mtime+size 变了就走同一条
 *    预检 → 等收尾 → 重启流程）。
 * 判定仍认 deploy/version.json 的 product；重启后指纹重算，天然不会反复退出。 */
var DEPLOY_WAIT_MAX = 15 * 60 * 1000;
var DEPLOY_READY = null;
var DEPLOY_CHECKING = false;
var DEPLOY_BLOCK_NOTED = '';
var DEPLOY_BLOCK_TIMES = { key: '', n: 0 };   /* v0.28.5 5B：同一份坏代码被拦次数 */
var DEPLOY_BLOCK_ALERT_AT = 3;                /* 第 3 次起升级告警，之后每 10 次再提醒 */
var DEPLOY_WAIT_SINCE = 0;
var DEPLOY_EXITING = false;

/* 本地部署模块清单：递归 .js，排除隐藏文件/备份/临时/数据目录 */
function deployModuleList() {
  var out = [];
  (function walk(dir, rel) {
    var ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e1) { return; }
    ents.forEach(function (de) {
      var nm = String(de.name || '');
      if (!nm || nm.charAt(0) === '.' || nm === 'node_modules' || nm === 'data') return;
      if (/^_bak/i.test(nm) || /\.(bak|orig|tmp|log|old|misplaced-bak)/i.test(nm)) return;
      var relN = rel ? rel + '/' + nm : nm;
      if (de.isDirectory && de.isDirectory()) { walk(path.join(dir, nm), relN); return; }
      if (/\.js$/i.test(nm)) out.push(relN);
    });
  })(__dirname, '');
  return out.sort();
}

/* 指纹：模块清单 + 每个文件的 size/mtime + 目标版本号 */
function deployFingerprint() {
  var h = crypto.createHash('sha1');
  deployModuleList().forEach(function (rel) {
    try {
      var st = fs.statSync(path.join(__dirname, rel));
      h.update(rel + ':' + st.size + ':' + Math.round(st.mtimeMs || 0) + ';');
    } catch (e2) { h.update(rel + ':missing;'); }
  });
  var want = '';
  try {
    want = String((JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8')) || {}).product || '');
  } catch (e3) { /* version.json 坏了交给旧逻辑忽略 */ }
  h.update('|want=' + want);
  return h.digest('hex');
}
var DEPLOY_FP = deployFingerprint();

/* server.js 里写死的本地依赖，必须真实存在 */
function deployMissingRequires() {
  var missing = [];
  var raw = '';
  try { raw = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8'); } catch (e4) { return missing; }
  /* 先剥注释再解析，否则注释里写的示例路径会被当成真依赖（v0.28.4 首次演练踩过） */
  raw = raw.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
  var re = /require\(\s*path\.join\(\s*ROOT\s*,\s*['"]([^'"]+)['"]\s*\)\s*\)/g, m;
  while ((m = re.exec(raw))) {
    if (!fs.existsSync(path.join(__dirname, m[1]))) missing.push(m[1]);
  }
  return missing;
}

/* 全模块预检：缺失依赖 → 语法逐个 node --check */
function deployPrecheck(cb) {
  var cp = require('child_process');
  var list = deployModuleList();
  if (!list.length) return cb({ ok: false, reason: '一个本地模块都没找到' });
  var miss = deployMissingRequires();
  if (miss.length) {
    return cb({ ok: false, reason: '依赖文件缺失：' + miss.slice(0, 5).join('、')
      + (miss.length > 5 ? ' 等 ' + miss.length + ' 个' : '') });
  }
  var idx = 0, bad = [];
  (function next() {
    if (idx >= list.length) {
      if (bad.length) {
        return cb({ ok: false, reason: '语法预检未通过：' + bad.slice(0, 5).join('、')
          + (bad.length > 5 ? ' 等 ' + bad.length + ' 个' : '') });
      }
      return cb({ ok: true, checked: list.length });
    }
    var rel = list[idx++];
    cp.execFile('node', ['--check', path.join(__dirname, rel)], { timeout: 8000 }, function (errChk) {
      if (errChk) bad.push(rel);
      next();
    });
  })();
}

/* 在跑的活：巡检锁（含落盘对账）、补搬锁、执行中的任务 */
function deployInFlight() {
  var why = [];
  if (SWEEP_LOCK) why.push('巡检');
  if (typeof REQUEUE_LOCK !== 'undefined' && REQUEUE_LOCK) why.push('补搬');
  try {
    var rj = Jobs.list(200).filter(function (j) {
      return j && (j.status === 'running' || j.status === 'queued');
    }).length;
    if (rj) why.push('执行任务 ' + rj + ' 个');
  } catch (e5) { /* Jobs 未初始化就当没活 */ }
  return why;
}

/* v0.28.5（第 5 批 5B）：同一份坏代码反复被拦截时升级告警。
 * 旧版只在第一次留 DEPLOY_RELOAD_BLOCK 审计，之后 60s 一次预检失败悄无声息 ——
 * 运维容易以为「已经重启生效了」，实际服务一直在跑旧版本。 */
function noteDeployBlock(key, tag, reason) {
  if (DEPLOY_BLOCK_TIMES.key !== key) { DEPLOY_BLOCK_TIMES.key = key; DEPLOY_BLOCK_TIMES.n = 0; }
  DEPLOY_BLOCK_TIMES.n += 1;
  var n = DEPLOY_BLOCK_TIMES.n;
  if (n !== DEPLOY_BLOCK_ALERT_AT && n % 10 !== 0) return;
  try {
    audit('DEPLOY_RELOAD_ALERT', '部署连续被拦 ' + n + ' 次（' + tag + '）：' + reason
      + '，仍在运行 v' + VERSION + '，改好文件后会自动重试', { n: n });
  } catch (eDA) { /* 忽略 */ }
  try {
    Promise.resolve(sendNotify('影契部署被拦 ' + n + ' 次',
      '检测到' + tag + '，但预检不通过：' + reason + '\n已拒绝重启，服务继续跑 v' + VERSION
      + '。改好文件后会自动重试，无需人工重启。')).catch(function () {});
  } catch (eDN) { /* 通知失败不影响服务 */ }
}

function deployGo(want, fp, checked, tag) {
  var why = deployInFlight();
  if (why.length) {
    if (!DEPLOY_WAIT_SINCE) {
      DEPLOY_WAIT_SINCE = Date.now();
      audit('DEPLOY_RELOAD_WAIT', '检测到' + tag + '，但' + why.join('、') + '还在跑，等收尾后再重启（最多 '
        + Math.round(DEPLOY_WAIT_MAX / 60000) + ' 分钟，不打断落盘）', { want: want });
    }
    if (Date.now() - DEPLOY_WAIT_SINCE < DEPLOY_WAIT_MAX) return;
    audit('DEPLOY_RELOAD_FORCE', '检测到' + tag + '，等满 ' + Math.round(DEPLOY_WAIT_MAX / 60000)
      + ' 分钟仍未收尾（' + why.join('、') + '），强制重启；在跑任务会被标记为中断，需重新提交',
      { want: want });
    /* v0.28.6：旧版这句审计是空话——写着「会被标记为中断」，实际什么都没做，
     * 重启后任务照样挂在 running。现在真标记、真落盘。 */
    try {
      Jobs.markRunningInterrupted('部署强制重启（在跑任务等满 '
        + Math.round(DEPLOY_WAIT_MAX / 60000) + ' 分钟未收尾），任务中断（未完成落盘，可重新提交）');
    } catch (eFM) { /* 标记失败不阻断重启 */ }
  }
  DEPLOY_EXITING = true;
  audit('DEPLOY_RELOAD', '检测到' + tag + '（当前 v' + VERSION + '），预检 ' + checked
    + ' 个模块通过，即将优雅退出并由容器策略拉起，无需人工重启',
    { want: want, fp: String(fp).slice(0, 8) });
  setTimeout(function () { process.exit(0); }, 1500);
}

function deployTick() {
  if (DEPLOY_CHECKING || DEPLOY_EXITING) return;
  var want = '';
  try {
    want = String((JSON.parse(fs.readFileSync(path.join(__dirname, 'version.json'), 'utf8')) || {}).product || '').trim();
  } catch (eR) { return; }
  if (!want) return;
  var fp = deployFingerprint();
  if (want === VERSION && fp === DEPLOY_FP) { DEPLOY_WAIT_SINCE = 0; return; }
  var tag = want !== VERSION ? ('新版本 ' + want) : ('代码文件已变更（版本号还是 ' + VERSION + '）');
  if (DEPLOY_READY && DEPLOY_READY.fp === fp && DEPLOY_READY.want === want) {
    if (!DEPLOY_READY.ok) return;           /* 已拦过，等文件修好指纹变了再验 */
    return deployGo(want, fp, DEPLOY_READY.checked, tag);
  }
  DEPLOY_CHECKING = true;
  deployPrecheck(function (r) {
    DEPLOY_CHECKING = false;
    DEPLOY_READY = { fp: fp, want: want, ok: !!r.ok, reason: r.reason || '', checked: r.checked || 0 };
    if (!r.ok) {
      var key = fp + '|' + want;
      if (DEPLOY_BLOCK_NOTED !== key) {
        DEPLOY_BLOCK_NOTED = key;
        audit('DEPLOY_RELOAD_BLOCK', '检测到' + tag + '，' + r.reason
          + '，已拒绝重启（继续运行 v' + VERSION + '）', { want: want });
      }
      noteDeployBlock(key, tag, r.reason);
      return;
    }
    deployGo(want, fp, r.checked, tag);
  });
}

(function autoApplyDeploy() {
  var timer = setInterval(function () {
    try { deployTick(); } catch (eT) {
      audit('DEPLOY_RELOAD_ERR', '部署自检异常：' + str(eT && eT.message).slice(0, 100), {});
    }
  }, 60000);
  if (timer.unref) timer.unref();
  console.log('[影契] 部署自检已挂载 v0.28.4（每 60s：版本号+文件指纹双判定，全模块预检，任务在跑先等收尾）');
})();

/* ------------------------------------------------------------- 中转看门狗 v0.27.14 / v0.27.65 */
/**
 * 铁律（Libin 2026-11-22 定死，v0.27.65 修正）：
 *   · 阿里 → 115 只认秒传：3 分钟不命中即判这份资源失败（取消任务 + 拉黑源）。
 *   · 夸克 → 115 是先下后传（OpenList download→upload）：慢是正常的，
 *     只做进度刷新，绝不按秒传判死、不取消、不删临时副本。
 * 判定细节在 relay.js 的 refresh() 里按 from 品牌分流；这里只负责 60s 扫一次。
 */
(function rapidWatch() {
  var timer = setInterval(function () {
    try {
      if (SWEEP_LOCK || REQUEUE_LOCK) return;
      var pend = (loadState().relayJobs || []).filter(function (j) {
        return j && j.state === 'pending' && j.id;
      });
      if (!pend.length) return;
      var oW = openlistConfig(loadState().config);
      if (!oW.token) return;
      var eW;
      try { eW = Relay.createRelay(oW); } catch (eWErr) { return; }
      /* v0.31.36：先补抢占收尾（115 已确认但夸克还在搬的取消掉），再刷新任务池；
       * mergeRelayRefresh 有 superseded 终态保护，旧快照不会把它复活。 */
      qq115PreemptReconcile().catch(function () {}).then(function () {
        return eW.refresh(loadState().relayJobs || []);
      }).then(function (jsW) {
        return mutateState(function (stW) {
          stW.relayJobs = mergeRelayRefresh(stW.relayJobs, jsW);
          var rejW = absorbNoRapid(stW);
          finalizeRequeueJobs(stW);
          return rejW;
        }).then(function (rejW) {
          (rejW || []).forEach(function (fp) { markRejected(fp, '3 分钟未秒传，判定无哈希命中'); });
        });
      }).catch(function () {});
    } catch (eW2) {}
  }, 60000);
  if (timer.unref) timer.unref();
  console.log('[影契] 中转看门狗已挂载（每 60s 刷新任务：夸克先下后传，跑到完成；阿里已撤除）');
})();

/* ------------------------------------------------- 临时盘 → 115 自动补搬 v0.27.40
 * 用户根本目的：选定的 115 目录里必须有文件。历史订阅的 staging 先回填，
 * 之后每 5 分钟对账一次，临时盘有、115 没有就自动补搬；失败保留副本，不先删。 */
(function autoRequeueLoop() {
  try { migrateStagingFromSaves(); } catch (eM) {}
  setTimeout(function () { requeueStagingLeftovers(); }, 15000);
  var timer = setInterval(function () { requeueStagingLeftovers(); }, 5 * 60 * 1000);
  if (timer.unref) timer.unref();
  console.log('[影契] 临时盘→115 自动补搬已挂载（每 5 分钟对账，缺什么补什么）');
})();

/* v0.27.68：搬运源 48 小时清理（成功/失败都留，到期统一删）。启动 60 秒先跑一次，之后每 30 分钟。 */
(function stagingRetentionLoop() {
  setTimeout(function () { cleanupExpiredStaging(); }, 60 * 1000);
  var timer = setInterval(function () { cleanupExpiredStaging(); }, 30 * 60 * 1000);
  if (timer.unref) timer.unref();
  console.log('[影契] 临时源保留期已挂载（48 小时后清理夸克副本，每 30 分钟扫描一次）');
})();

/* v0.31.4（2026-12-14）：夸克回收站自动清空。
 * 影契删夸克副本走 OpenList /api/fs/remove，OpenList 删夸克 = 进回收站，容量不释放。
 * 代码里从来没有清空回收站这一步，于是删得越多盘越满：2026-12-14 实测回收站 1606 条 /
 * 3743.6GB，其中 1311 条（3599.6GB）是影契自己转存的副本，6TB 盘只剩 14GB，
 * 云初令这类只有夸克有货的剧全线 32003 capacity limit。
 * 这里挂一个定时：启动 5 分钟跑一次，之后每 6 小时跑一次，把普通回收站清空。
 * 注意：清出普通回收站的文件会进夸克的「深度回收站」，容量要等夸克后台过期才真正释放，
 * 这一点客户端拦不住，但至少不会再像过去那样堆几个月。 */
(function quarkRecycleSweep() {
  function quarkCookie() {
    try {
      var rec = credentialsMap().quark;
      return QuarkRecycle.normCookie(rec && rec.secret && rec.secret.cookie);
    } catch (e) { return ''; }
  }
  function gb(n) { return (Number(n) / 1073741824).toFixed(1); }
  function run(tag) {
    var cookie = quarkCookie();
    if (!cookie) return Promise.resolve(null);
    return QuarkRecycle.purgeAll(cookie, { batchSize: 40, gapMs: 350 }).then(function (r) {
      if (!r || !r.count) return r;
      audit('QUARK_RECYCLE_PURGE', '夸克回收站已清空 ' + r.purged + '/' + r.count + ' 条，移出约 '
        + gb(r.freed) + 'GB（' + tag + '）；深度回收站 ' + r.deep + ' 条需等夸克后台过期才真正释放容量', {});
      return r;
    }).catch(function (e) {
      audit('QUARK_RECYCLE_ERR', '夸克回收站清理失败：' + str(e && e.message).slice(0, 100), {});
      return null;
    });
  }
  setTimeout(function () { run('启动'); }, 5 * 60 * 1000);
  var timer = setInterval(function () { run('定时'); }, 6 * 60 * 60 * 1000);
  if (timer.unref) timer.unref();
  console.log('[影契] 夸克回收站清理已挂载（启动 5 分钟后一次，之后每 6 小时；删除副本不再长期堆在回收站）');
})();
