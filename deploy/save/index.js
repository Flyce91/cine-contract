/**
 * 落盘层统一入口：解析链接 → 选目标盘 → 转存/离线 → 回读校验。
 *
 * 优先级按用户 2026-12-15 口径：**115 直存 > 磁力/电驴进 115 > 夸克**（阿里云盘已撤除）。
 *   115 分享链 → 存进 115
 *   磁力链     → 115 离线下载（115 原生能力）
 *   夸克分享链 → 存进夸克（最后兜底）
 *
 * 每条链都做三件不能省的事：
 *  1. 落盘目录用 ensureFolder 建在 `最近接收` 子目录；
 *  2. 转存后回读目录，用真实文件名确认，不信接口返回的 ok；
 *  3. 串行 + 间隔 + 近重复过滤，防风控（和会员等级无关）。
 */
'use strict';

var H = require('./http');
var adapters = {
  '115': require('./pan115'),
  quark: require('./quark')
};

var DEFAULT_TARGET_DIR = '最近接收';
var DEFAULT_DELAY_MS = 1500;
/* 用户指定顺序：115 直存 > 磁力进 115 离线 > 夸克（阿里云盘已撤除）
 * v0.27.21.1：与 orchestrate.js 的 PRIORITY（全链路唯一选源表）对齐——
 * 之前这里写 115 > 阿里 > 磁力 > 夸克，与选源层方向相反，同一份规则两套顺序。 */
var PRIORITY = ['115', 'magnet', 'ed2k', 'quark'];

var seen = new Map();          /* key → timestamp，近重复过滤 */
/* v0.27.13：近重复窗口从 60 分钟收到 15 分钟。
 * 实测 2026-11-20：光阴之外逐集换洗靠同一个阿里 4K 分享，订阅每小时跟一轮，
 * 05:52 那轮距上一轮 04:52 正好 60 分钟、被判「一小时内刚转存过同一条链接」，
 * 整轮落盘直接 failed:RECENT_DUPLICATE 白跑。这个防抖本想挡手抖连点，
 * 不该挡「每小时一集的正常追更节奏」。15 分钟既能压住重复点击，又不卡巡检。 */
var SEEN_TTL_MS = 15 * 60 * 1000;
var queue = Promise.resolve(); /* 全局串行，防止并发转存触发风控 */

/* Muse 2026-12-25 二期：115 熔断冷却钩子（server 注入，落盘层不持有 state）。
 * check() 返回 {active, until, code, reason} 或 null；onFailure({code,message,sink}) 上报
 * RATE_LIMITED/AUTH。只拦 sink==='115' 的投递，夸克/QQ 入库/巡检记账不受影响。
 * 未注入时行为与旧版完全一致。 */
var pan115CooldownHooks = null;
function setPan115CooldownHooks(hooks) { pan115CooldownHooks = hooks || null; }
function pan115CooldownCheck() {
  if (!pan115CooldownHooks || typeof pan115CooldownHooks.check !== 'function') return null;
  try { var r = pan115CooldownHooks.check(); return (r && r.active) ? r : null; }
  catch (e) { return null; } /* 冷却判定异常绝不挡死正常收纳 */
}
function pan115ReportFailure(code, message) {
  if (!pan115CooldownHooks || typeof pan115CooldownHooks.onFailure !== 'function') return;
  try { pan115CooldownHooks.onFailure({ code: code, message: H.str(message).slice(0, 200), sink: '115' }); }
  catch (e) {}
}

function parseLink(url, passwordHint, note) {
  var raw = H.str(url).trim();
  if (!raw) return null;
  var lower = raw.toLowerCase();
  var passcode = H.str(passwordHint).trim();

  function passcodeFromQuery() {
    try {
      var q = new URL(raw).searchParams;
      return H.str(q.get('password') || q.get('pwd') || q.get('passcode') || '').trim();
    } catch (e) { return ''; }
  }
  function passcodeFromNote() {
    var m = /(?:提取码|访问码|密码|pwd|passcode)\s*[:：=]?\s*([0-9a-zA-Z]{4})/i.exec(H.str(note));
    return m ? m[1] : '';
  }
  if (!passcode) passcode = passcodeFromQuery() || passcodeFromNote();

  var m;
  if ((m = /^magnet:\?xt=urn:btih:([0-9a-zA-Z]+)/i.exec(raw))) {
    return { brand: 'magnet', method: 'offline', shareId: m[1].toLowerCase(), passcode: '', magnet: raw, url: raw };
  }
  if (/^ed2k:\/\//i.test(raw)) {
    var em = /ed2k:\/\/\|file\|[^|]*\|\d+\|([0-9a-fA-F]{32})/i.exec(raw);
    return { brand: 'ed2k', method: 'offline', shareId: em ? em[1].toLowerCase() : '', passcode: '', magnet: raw, url: raw };
  }
  if ((m = /^https?:\/\/(?:115cdn\.com|(?:www\.)?115\.com)\/s\/([0-9a-zA-Z]+)/i.exec(raw))) {
    return { brand: '115', method: 'share', shareId: m[1], passcode: passcode, url: raw };
  }
  if ((m = /^https?:\/\/pan\.quark\.cn\/s\/([0-9a-zA-Z]+)/i.exec(raw))) {
    return { brand: 'quark', method: 'share', shareId: m[1], passcode: passcode, url: raw };
  }
  /* 兜底：有些老链接没有协议头 */
  if ((m = /^(?:115cdn\.com|115\.com)\/s\/([0-9a-zA-Z]+)/i.exec(raw))) {
    return { brand: '115', method: 'share', shareId: m[1], passcode: passcode, url: raw };
  }
  return null;
}

/** 选落盘点：只认已登录的盘，且分享链不能跨品牌转存。 */
function chooseSink(link, availableBrands) {
  var brands = Array.isArray(availableBrands) ? availableBrands : [];
  var has = function (b) { return brands.indexOf(b) >= 0; };
  if (!link) return null;
  /* v0.27.16：夸克已解禁（铁律 2 修订），按普通品牌处理——有登录账号就落夸克，
   * 之后由 relay 搬到主盘；只有「单个文件超 10GB」才会在预检处被 TASK_CUT 换源（v0.29.12 起多集合计不设限）。 */
  if (link.brand === '115' && has('115')) {
    return { sink: '115', method: 'share', reason: '115 分享链直接存进 115（最短路径）' };
  }
  if (link.brand === 'magnet' || link.brand === 'ed2k') {
    var isEd = link.brand === 'ed2k';
    var lb = isEd ? 'ed2k' : '磁力';
    return has('115')
      ? { sink: '115', method: 'offline', reason: lb + ' 走 115 离线下载（原生入口，不经中转盘）' }
      : { sink: null, method: 'offline', reason: lb + ' 只能进 115，但 115 尚未登录' };
  }
  if (has(link.brand) && adapters[link.brand]) {
    /* v0.27.16：通用分支不写死「阿里」，夸克解禁后同样走这里（落夸克再搬主盘） */
    var lbl0 = { '115': '115', quark: '夸克' }[link.brand] || link.brand;
    return { sink: link.brand, method: 'share', reason: lbl0 + ' 分享链存进 ' + lbl0 + '（之后搬去主盘）' };
  }
  var label = { '115': '115', quark: '夸克' }[link.brand] || link.brand;
  return {
    sink: null,
    method: 'share',
    reason: label + ' 分享链只能用同品牌账号转存，当前未登录该品牌'
  };
}

function cacheKey(link, candidate) {
  /* Muse 2026-12-25《新聊斋》实测：同一夸克整包先转 1-6 集，
   * 下一轮转同包 17-22 集被「同一链接」去重整条挡住。
   * 去重键带上本次要转的集号集合：同链接不同集放行，同链接同集才算重复。 */
  var eps = candidate && Array.isArray(candidate.onlyEpisodes) && candidate.onlyEpisodes.length
    ? candidate.onlyEpisodes.slice().sort(function (a, b) { return a - b; }).join(',')
    : '';
  return link.brand + ':' + link.shareId + (eps ? ':' + eps : '');
}

function isRecent(link, candidate) {
  var key = cacheKey(link, candidate);
  var at = seen.get(key);
  if (!at) return false;
  if (Date.now() - at > SEEN_TTL_MS) { seen.delete(key); return false; }
  return true;
}
function markSeen(link, candidate) { seen.set(cacheKey(link, candidate), Date.now()); }

/** 供测试/重启后清状态。 */
function resetState() { seen.clear(); }

/**
 * 写作用域守卫：归档路径必须是受控相对路径，禁止根目录/路径穿越/绝对路径。
 * 返回净化后的路径；任何非法片段直接抛 SCOPE_BLOCKED，绝不放行写盘。
 */
function assertSafeTarget(targetDir) {
  /* v0.27.49：先剥盘别名前缀与首尾斜杠。旧版把 115:/影契 切成 ['115:','影契']，
   * 真会建出名叫 115: 的目录（前端目录选择器写进 localStorage 的值就带这个前缀）。 */
  var s0 = String(targetDir || '').replace(/\\/g, '/');
  var hadAlias = /^(115|quark|夸克|magnet)\s*:\s*/i.test(s0);
  var raw = s0.replace(/^(115|quark|夸克|magnet)\s*:\s*/i, '');
  /* 盘别名写法本身就带根斜杠（115:/影契），剥完前缀再剥一次前导斜杠；
   * 没有别名的裸绝对路径仍然拒绝。 */
  if (hadAlias) raw = raw.replace(/^\/+/, '');
  if (raw.charAt(0) === '/') {
    throw H.SaveError('SCOPE_BLOCKED: 禁止绝对路径「' + raw + '」', 'SCOPE_BLOCKED');
  }
  var parts = raw.split('/').map(function (s) { return s.trim(); })
    .filter(function (s) { return s; });
  if (!parts.length) {
    throw H.SaveError('SCOPE_BLOCKED: 缺少归档目录，禁止写到网盘根目录', 'SCOPE_BLOCKED');
  }
  parts.forEach(function (p) {
    if (p === '..' || p === '.' || p.indexOf('\x00') >= 0
      || /^[a-zA-Z]:[\\/]/.test(p)) {
      throw H.SaveError('SCOPE_BLOCKED: 非法路径片段「' + p + '」', 'SCOPE_BLOCKED');
    }
  });
  return parts.join('/');
}

/**
 * 解析落盘目录：根目录下已有同名文件夹就直接复用，没有才新建。
 * v0.12.1 修：以前无条件 ensureFolder，第二次落盘必然撞「同名目录已存在」
 * （115 报 PAN115_CREATE_FOLDER_FAILED、夸克报 code=23008），整个落盘直接失败。
 */
function resolveTargetDir(client, targetDir) {
  /* v0.17：支持 "剧名 年份/Season 01" 这类多级目录。
   * 各盘 ensureFolder(name, parentId) 都能在指定父目录下建子目录，
   * 所以逐层 find-or-create；单层名（电影的「最近接收」）走同一逻辑只跑一层。 */
  var parts = String(targetDir || '').split('/').map(function (s) { return s.trim(); })
    .filter(function (s) { return s && s !== '.'; });
  if (!parts.length) parts = [DEFAULT_TARGET_DIR];

  function findChild(parentId, name) {
    return Promise.resolve().then(function () {
      return client.listItems(parentId);
    }).then(function (items) {
      var hit = (items || []).filter(function (it) { return it && it.isDir && it.name === name; })[0];
      return hit ? String(hit.id) : '';
    }).catch(function () { return ''; });
  }

  function step(idx, parentId) {
    if (idx >= parts.length) return Promise.resolve(parentId);
    var name = parts[idx];
    return findChild(parentId, name).then(function (id) {
      if (id) return step(idx + 1, id);
      return client.ensureFolder(name, parentId).catch(function (err) {
        /* 建失败可能只是被别人先建好了：再列一次确认，仍没有才真失败 */
        return findChild(parentId, name).then(function (id2) {
          if (id2) return id2;
          throw err;
        });
      }).then(function (newId) { return step(idx + 1, newId); });
    });
  }
  return step(0, '');
}

/**
 * 轻量清晰度识别（仅用于本层兜底识别与结果展示）。
 * 权威规则仍以 server 注入的 Pansou.resolutionOf 为准；这里只是「没注入时不要瞎判」。
 */
function resLite(title) {
  var t = H.str(title);
  if (/2160|4k|uhd/i.test(t)) return '2160p';
  if (/1080/i.test(t)) return '1080p';
  if (/720/i.test(t)) return '720p';
  if (/480/i.test(t)) return '480p';
  return '';
}

/**
 * 转存一条候选。
 * @param {{url:string, password?:string, title?:string, drive?:string}} candidate
 * @param {{115?:object, quark?:object}} credentials 服务端凭据对象
 * @param {{targetDir?:string, delayMs?:number, fetchJson?:Function}} [options]
 */
function saveCandidate(candidate, credentials, options) {
  options = options || {};
  credentials = credentials || {};
  var started = Date.now();
  var link = parseLink(candidate && candidate.url, candidate && candidate.password, candidate && candidate.title);
  /* v0.27.0：人工明确指定（Libin 亲手粘链接/亲手点落盘）走豁免时，把清晰度如实带进结果，
   * 让前端能显示「1080p · 按你的手动指令放行」，绝不静默。自动链路不会带这个标记。 */
  var gateInfo = null;

  function finish(result) {
    result.elapsedMs = Date.now() - started;
    if (gateInfo) {
      if (gateInfo.resolution && !result.resolution) result.resolution = gateInfo.resolution;
      if (gateInfo.non4k) result.non4kManualAllowed = true;
    }
    return result;
  }

  if (!link) {
    return Promise.resolve(finish({
      ok: false, code: 'BAD_LINK', message: '不是可转存的 115/夸克/磁力/电驴链接', sink: null, method: null
    }));
  }

  /* v0.27.0（Libin 铁律1「非 4K 禁下载」）落盘层兜底闸：
   * 主判在 subscriptions.hiresVerdict（巡检链路），这里再设一道，因为**手动落盘/裸接口绕过巡检**。
   * 只有明确 4K 才放行；低清与清晰度不明一律 SUB_HIRES_BLOCK，绝不静默下 1080p。
   * 豁免唯一入口：candidate.allowNon4K === true 或 options.allowNon4K === true
   * （只能由 Libin 明确允许的一次性豁免设置，绝不由调用方默认打开）。 */
  var titleL = H.str(candidate && (candidate.title || candidate.name));
  /* 清晰度取值顺序：候选自带 > 注入的权威解析器 > 本地轻量兜底（仅用于识别/展示，规则仍以权威解析器为准） */
  var resL = H.str(candidate && candidate.resolution)
    || H.str(options && options.resolutionOf && typeof options.resolutionOf === 'function'
      ? options.resolutionOf(titleL) : '');
  if (!resL) resL = resLite(titleL);

  if (candidate && candidate.allowNon4K !== true && options.allowNon4K !== true) {
    if (!/2160|4k|uhd/i.test(resL)) {
      return Promise.resolve(finish({
        ok: false, code: 'SUB_HIRES_BLOCK',
        message: '非 4K（' + (resL || '清晰度不明') + '）：按铁律「非 4K 禁下载」已拦下，未发起任何下载/转存；'
          + '确要下载请先获得 Libin 明确允许',
        sink: null, method: link.method, link: { brand: link.brand, shareId: link.shareId },
        resolution: resL
      }));
    }
    gateInfo = { resolution: resL, non4k: false };
  } else {
    /* 豁免通过（人工明确指定）：记下清晰度，非 4K 打标记，供界面如实显示 */
    gateInfo = { resolution: resL, non4k: !/2160|4k|uhd/i.test(resL) };
  }

  var available = Object.keys(credentials).filter(function (b) { return !!credentials[b] && !!adapters[b]; });
  var choice = chooseSink(link, available);
  if (!choice.sink) {
    return Promise.resolve(finish({
      ok: false, code: 'NO_SINK', message: choice.reason, sink: null, method: link.method,
      link: { brand: link.brand, shareId: link.shareId }, hint: choice.reason
    }));
  }

  /* v0.22.5 落盘盘口径修正：不再「跳过非主盘候选」。
   * 既定设计（relay.js v0.20.0）是：夸克/阿里分享链先落进各自盘，
   * 再由 OpenList 跨盘搬到 115（quark>115 固定 download→upload，剧集自动放行）。
   * 所以这里只记录订阅主盘，落点仍按品牌走，中转由上层接 relay 完成。 */
  var forceSink = H.str(candidate && candidate._forceSink) || H.str(options.forceSink);
  /* Muse 2026-12-25 二期：115 冷却期内暂停新的 115 投递（不发请求、不占近重复坑，
   * 任务留在缺集账本里，冷却到期后下一轮自动重试，不丢任务）。夸克投递照常。 */
  if (choice.sink === '115') {
    var cd115 = pan115CooldownCheck();
    if (cd115) {
      return Promise.resolve(finish({
        ok: false, code: 'PAN115_COOLDOWN', pending: true,
        message: '115 通道冷却中（' + H.str(cd115.code) + '），暂停投递至 '
          + new Date(Number(cd115.until) || Date.now()).toISOString()
          + '；任务保留，到期自动恢复',
        sink: choice.sink, method: choice.method,
        link: { brand: link.brand, shareId: link.shareId }
      }));
    }
  }
  if (isRecent(link, candidate)) {
    return Promise.resolve(finish({
      ok: false, code: 'RECENT_DUPLICATE', message: '这一小时内刚转存过同一条链接，已跳过',
      sink: choice.sink, method: choice.method, link: { brand: link.brand, shareId: link.shareId }
    }));
  }

  var run = function () {
    var delay = Math.max(0, options.delayMs === undefined ? DEFAULT_DELAY_MS : options.delayMs);
    var targetDir = assertSafeTarget(options.targetDir || DEFAULT_TARGET_DIR);
    var client;
    try {
      client = adapters[choice.sink].createClient(credentials[choice.sink], {
        fetchJson: options.fetchJson,
        sleep: options.sleep,
        pollAttempts: options.quarkPollAttempts,
        pollDelayMs: options.quarkPollDelayMs
      });
    } catch (e) {
      if (choice.sink === '115') pan115ReportFailure(strCode(e), e && e.message); /* Muse 2026-12-25 二期 */
      return Promise.resolve(finish({
        ok: false, code: strCode(e), message: H.str(e.message), sink: choice.sink, method: choice.method,
        hint: '请到控制台重新扫码登录 ' + choice.sink
      }));
    }
    var directoryId = '';
    return H.sleep(delay).then(function () {
      return resolveTargetDir(client, targetDir);
    }).catch(function (e) {
      /* 目录建不出来就直接失败，绝不退回根目录（会把用户的盘根弄乱） */
      throw H.SaveError('落盘目录创建失败：' + H.str(e.message), 'DIR_FAILED');
    }).then(function (dirId) {
      directoryId = dirId;
      if (choice.method === 'offline') {
        return client.addOfflineTask(link.magnet, directoryId);
      }
      /* v0.20.3：onlyNames 选择性转存（只补缺集）——候选自带优先于批级参数；
       * 阿里/夸克分享层递归清单后按全路径正则过滤；maxTaskGB 给夸克层做「单文件 >10GB 切断」（v0.29.12 起不按合计） */
      var candOnly = Array.isArray(candidate.onlyNames) && candidate.onlyNames.length
        ? candidate.onlyNames
        : (Array.isArray(options.onlyNames) && options.onlyNames.length ? options.onlyNames : undefined);
      /* v0.27.26：探盘结果（含 file_id）直接透传，落盘层不必重新列分享清单 */
      var candFiles = Array.isArray(candidate.onlyFiles) && candidate.onlyFiles.length
        ? candidate.onlyFiles
        : (Array.isArray(options.onlyFiles) && options.onlyFiles.length ? options.onlyFiles : undefined);
      var candFrom = Number(candidate.fromEpisode || options.fromEpisode || 0);
      var candEps = Array.isArray(candidate.onlyEpisodes) && candidate.onlyEpisodes.length
        ? candidate.onlyEpisodes
        : (Array.isArray(options.onlyEpisodes) && options.onlyEpisodes.length ? options.onlyEpisodes : undefined);
      var hasOpts = candOnly || candEps || candFiles || options.maxTaskGB !== undefined || candFrom;
      return client.receiveShare(link.shareId, link.passcode, directoryId,
        hasOpts
          ? { onlyNames: candOnly, onlyEpisodes: candEps, files: candFiles, maxTaskGB: options.maxTaskGB, fromEpisode: candFrom, seasonMap: candidate.seasonMap || options.seasonMap }
          : undefined);
    }).then(function (accepted) {
      markSeen(link, candidate);
      /* v0.30.0（P1 · 任务完成 ≠ 文件已入库）：
       * 旧的「离线任务是异步的」结论过于笼统——115 磁力秒存实际几秒到几十秒就入库，
       * 且结果常被包在「与种子同名的目录」里，提交完立刻回读必然读空，于是永远 pending。
       * 现在按短周期回读（client.verify 内部会先拆包裹目录），读到了就走真实文件+画质守门；
       * 真读不到才 pending，并且把「任务仍在拉取」和「任务已完成但目录里没有文件」分开说。 */
      if (choice.method === 'offline') {
        var pollTimes = Math.max(1, Number(options.offlinePollTimes) || 6);
        var pollGap = Math.max(1000, Number(options.offlinePollGapMs) || 5000);
        function settleOffline(q) {
          var kept = (q && Array.isArray(q.kept)) ? q.kept : null;
          var files = (kept && kept.length) ? kept : landedFiles();
          if (q && q.ok === false && !files.length) {
            return finish({
              ok: false, code: q.code || 'QUALITY_REJECTED',
              message: q.message || '真实宽高不是 4K，已删除，不保留',
              sink: choice.sink, method: choice.method,
              targetDir: targetDir, directoryId: directoryId,
              files: [], verification: landed, accepted: accepted, quality: q,
              needsRelay: false, link: { brand: link.brand, shareId: link.shareId }
            });
          }
          return finish({
            ok: true, sink: choice.sink, method: choice.method,
            targetDir: targetDir, directoryId: directoryId,
            files: files, verification: landed, accepted: accepted, quality: q || null,
            code: undefined, needsRelay: false,
            message: '115 磁力已落盘并回读确认（' + files.length + ' 个真实视频'
              + (landed && landed.unwrapped && landed.unwrapped.length
                ? '，已拆包裹 ' + landed.unwrapped.length + ' 个' : '') + '）',
            link: { brand: link.brand, shareId: link.shareId }
          });
        }
        var landed = null;
        var landedFiles = function () { return (landed && landed.matched) || []; };
        return (function pollOffline(n) {
          return client.verify(directoryId, null).catch(function (e) {
            return { ok: false, detail: '回读异常：' + H.str(e && e.message).slice(0, 120) };
          }).then(function (v) {
            landed = v || { ok: false };
            if (landed.ok || n <= 1) return landed;
            return new Promise(function (r) { setTimeout(r, pollGap); }).then(function () { return pollOffline(n - 1); });
          });
        })(pollTimes).then(function () {
          if (!landed || !landed.ok) {
            return finish({
              ok: true, pending: true, sink: choice.sink, method: choice.method,
              targetDir: targetDir, directoryId: directoryId,
              files: [], accepted: accepted,
              verification: {
                ok: true, pending: true,
                detail: '115 离线任务已提交（任务队列已完成），但目标目录回读仍无视频文件：'
                  + H.str(landed && landed.detail).slice(0, 160)
              },
              link: { brand: link.brand, shareId: link.shareId }
            });
          }
          if (typeof options.qualityGuard !== 'function' || !landedFiles().length) return settleOffline(null);
          return Promise.resolve(options.qualityGuard({
            sink: choice.sink, method: choice.method,
            targetDir: targetDir, directoryId: directoryId,
            client: client, matched: landedFiles(),
            candidate: candidate, link: link, result: landed
          })).catch(function (eQ) {
            return { ok: null, code: 'QUALITY_PROBE_ERROR', message: '画质复核异常：' + H.str(eQ && eQ.message).slice(0, 120) };
          }).then(function (q) { return settleOffline(q || null); });
        });
      }
      /* 分享层转存任务已提交但仍在后台进行（夸克大目录轮询超时），诚实返回 pending，
         不再 verify（文件尚未到齐），也不重发 */
      if (accepted && accepted.pending) {
        var relayPending = !!(forceSink && choice.sink !== forceSink);
        return finish({
          ok: true, pending: true, sink: choice.sink, method: choice.method,
          needsRelay: relayPending, relayTo: relayPending ? forceSink : '',
          relayDeferred: relayPending && choice.sink === 'quark' && !!accepted.taskId,
          relaySourceTask: relayPending && choice.sink === 'quark' && accepted.taskId
            ? { brand: 'quark', taskId: H.str(accepted.taskId), state: 'pending' } : null,
          targetDir: targetDir, directoryId: directoryId,
          files: H.arrayValue(H.recordValue(accepted, 'files')),
          accepted: accepted,
          verification: { ok: true, pending: true, detail: H.str(accepted.message) || '转存任务后台进行中' },
          link: { brand: link.brand, shareId: link.shareId }
        });
      }
      var expectedFiles = H.arrayValue(H.recordValue(accepted, 'files')).filter(function (f) {
        return f && (H.str(f.name) || H.str(f.fid));
      });
      /* 用精确文件名/fid 回读；verify 对空清单也只认视频文件，不会被 nfo/jpg 骗过。
       * v0.27.35：115 转存成功后目录索引有延迟（实测 QQ 分享 3 集已落地，但立即回读是空），
       * 旧代码一次没读到就判 VERIFY_FAILED；改为最多 3 次、间隔 4 秒，
       * 仍然只在真读到文件时才 ok，不虚报成功。 */
      function verifyOnce() {
        return client.verify(directoryId, expectedFiles.length ? expectedFiles : null);
      }
      function verifyWithRetry(n) {
        return verifyOnce().then(function (v) {
          if ((v && v.ok) || n <= 1) return v;
          return new Promise(function (r) { setTimeout(r, 4000); }).then(function () {
            return verifyWithRetry(n - 1);
          });
        });
      }
      return verifyWithRetry(3).then(function (verification) {
        /* v0.27.72（Libin 的“先存后查”）：转存回读成功不等于画质合格。
         * 质量守门由 server 注入；它拿真实文件直链读 MP4/MKV 宽高。
         * 守门返回 ok:false → 已经把文件从网盘删掉，这里不得再报成功，
         * 否则账本会把 1080p 记成已收，下一轮再也不补。 */
        var quality = null;
        var qualityStep = Promise.resolve(null);
        if (typeof options.qualityGuard === 'function' && verification && verification.ok) {
          qualityStep = Promise.resolve(options.qualityGuard({
            sink: choice.sink, method: choice.method,
            targetDir: targetDir, directoryId: directoryId,
            client: client, matched: verification.matched,
            candidate: candidate, link: link, result: verification
          })).catch(function (eQ) {
            return { ok: null, code: 'QUALITY_PROBE_ERROR', message: '画质复核异常：' + H.str(eQ && eQ.message).slice(0, 120) };
          });
        }
        return qualityStep.then(function (q) {
          quality = q || null;
          var needRelay = !!(forceSink && choice.sink !== forceSink);
          if (quality && quality.ok === false) {
            /* v0.27.80（矛盾修正）：混包里 4K 已保留、只删了非 4K 时，不能把整批归零。
             * 把 kept 回填成 files，账本只记真实留下来的 4K；被删的集不记已收，下一轮会补。 */
            var keptQ = Array.isArray(quality.kept) ? quality.kept : [];
            var keptFiles = (verification.matched || []).filter(function (m) {
              return keptQ.some(function (k) { return H.str(k && k.name) === H.str(m && m.name); });
            });
            if (keptFiles.length) {
              return finish({
                ok: true, code: quality.code || 'QUALITY_PARTIAL',
                message: quality.message || ('已保留 ' + keptFiles.length + ' 个 4K，非 4K 已删除'),
                sink: choice.sink, method: choice.method,
                targetDir: targetDir, directoryId: directoryId,
                files: keptFiles, verification: verification, accepted: accepted,
                quality: quality,
                needsRelay: false,
                link: { brand: link.brand, shareId: link.shareId }
              });
            }
            return finish({
              ok: false, code: quality.code || 'QUALITY_REJECTED',
              message: quality.message || '真实宽高不是 4K，已删除，不保留',
              sink: choice.sink, method: choice.method,
              targetDir: targetDir, directoryId: directoryId,
              files: [], verification: verification, accepted: accepted,
              quality: quality,
              needsRelay: false,
              link: { brand: link.brand, shareId: link.shareId }
            });
          }
          return finish({
            ok: !!verification.ok, pending: !verification.ok,
            sink: choice.sink, method: choice.method,
            targetDir: targetDir, directoryId: directoryId,
            files: verification.matched, verification: verification,
            accepted: accepted,
            quality: quality,
            needsRelay: needRelay, relayTo: needRelay ? forceSink : '',
            code: verification.ok ? undefined : 'VERIFY_FAILED',
            message: verification.ok
              ? (needRelay ? '已临时转存「' + choice.sink + '」，未完成：正在搬到 ' + forceSink
                : (quality && quality.unknown && quality.unknown.length
                  ? '已落盘，但 ' + quality.unknown.length + ' 个文件真实宽高读不到，标记待复核'
                  : '已落盘并回读确认'))
              : '接口接受了转存，但回读目录没找到对应文件',
            link: { brand: link.brand, shareId: link.shareId }
          });
        });
      });
    }).catch(function (e) {
      var f = H.classifyFailure(choice.sink, e);
      /* Muse 2026-12-25 二期：115 限流/鉴权失效上报熔断（server 决定冷却时长与推送） */
      if (choice.sink === '115') pan115ReportFailure(f.code, f.message);
      return finish({
        ok: false, code: f.code, message: f.message, hint: f.hint,
        /* v0.20.1：前端读的是 error 字段；不透传的话用户只会看到「未知原因」 */
        error: f.message || f.hint || '',
        sink: choice.sink, method: choice.method,
        targetDir: targetDir, directoryId: directoryId,
        link: { brand: link.brand, shareId: link.shareId }
      });
    });
  };

  var result = queue.then(run, run);
  /* 无论成功失败都让队列继续，不让一条坏链接堵死整批 */
  queue = result.then(function () {}, function () {});
  return result;
}

function strCode(err) {
  var c = H.str(err && err.code);
  return c || 'SAVE_FAILED';
}

/** 批量落盘：串行执行，逐条给结果，不因为某条失败中断。 */
/** 按来源优先级重排：115 > 磁力 > 电驴 > 夸克。
 *  同一来源类型内 QQ 候选优先，其余保持上游顺序。 */
function rankCandidates(candidates, credentials) {
  var available = Object.keys(credentials || {}).filter(function (b) {
    return !!credentials[b] && !!adapters[b];
  });
  /* 注意：排名按「来源类型」，不按落点品牌。磁力链的落点也是 115，
     若按落点品牌排，磁力会和 115 直存并列第一——那正是用户明确不要的顺序。 */
  function sourceRank(link) {
    if (!link) return 99;
    var rank = PRIORITY.indexOf(link.brand);
    return rank >= 0 ? rank : 99;
  }
  return (Array.isArray(candidates) ? candidates : []).map(function (c, i) {
    var link = parseLink(c && c.url, c && c.password, c && c.title);
    var choice = link ? chooseSink(link, available) : null;
    /* 没有落点的候选排到最后，不让「存不了的候选」挡在能存的磁力前面 */
    var rank = choice && choice.sink ? sourceRank(link) : 99;
    /* QQ 只在同一来源优先级内加权，不能让夸克越过 115/磁力。 */
    return { candidate: c, index: i, rank: rank, qq: !!(c && c._qq) };
  }).sort(function (a, b) {
    return a.rank - b.rank || Number(b.qq) - Number(a.qq) || a.index - b.index;
  })
    .map(function (x) { return x.candidate; });
}

function saveBatch(candidates, credentials, options) {
  options = options || {};
  var list = rankCandidates(candidates, credentials);
  var out = [];
  return list.reduce(function (chain, candidate) {
    return chain.then(function () {
      return saveCandidate(candidate, credentials, options).then(function (r) { out.push(r); });
    });
  }, Promise.resolve()).then(function () { return out; });
}

function describeSinks(credentials) {
  var brands = Object.keys(credentials || {}).filter(function (b) {
    return !!credentials[b] && !!adapters[b];
  });
  return {
    connected: brands,
    priority: PRIORITY,
    rules: [
      { when: '115 分享链', then: '115 直存', available: brands.indexOf('115') >= 0 },
      { when: '磁力链', then: '115 离线下载', available: brands.indexOf('115') >= 0 },
      { when: '夸克分享链', then: '夸克转存（最后兜底）', available: brands.indexOf('quark') >= 0 }
    ]
  };
}

module.exports = {
  parseLink: parseLink,
  chooseSink: chooseSink,
  saveCandidate: saveCandidate,
  saveBatch: saveBatch,
  rankCandidates: rankCandidates,
  describeSinks: describeSinks,
  assertSafeTarget: assertSafeTarget,
  resetState: resetState,
  setPan115CooldownHooks: setPan115CooldownHooks, /* Muse 2026-12-25 二期 */
  DEFAULT_TARGET_DIR: DEFAULT_TARGET_DIR,
  VERSION: '0.12.0'
};
