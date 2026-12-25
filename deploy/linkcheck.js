/**
 * 链接有效性预检 —— 落盘之前先问一句「这条分享还活着吗」。
 *
 * 为什么需要：盘搜给的是一堆分享链接，其中相当一部分早就被分享者取消 / 过期 /
 * 风控删除了。用户按「落盘」才发现失败，等于白折腾；更糟的是 115 那条 80G 的
 * 资源看起来最像，实际早已「分享已取消」。
 *
 * 只做三件真事：
 *   1. 按 URL 判盘并抽出分享码（复用 save/index.js 的 parseLink，避免两套正则打架）
 *   2. 打各家「匿名就能查」的分享元信息接口，拿到 有效 / 失效 / 要密码 / 密码错
 *   3. 顺手把平台端的真实标题与体积带回来 —— 列表里的 note 常被上游改写，
 *      这不是同一个东西时用户一眼能看出来
 *
 * 诚实边界：磁力链接无法预检（要真发起离线才知道有没有源），一律返回 valid=null，
 * 不假装知道。所有判定都来自平台明文响应，不猜。
 */
'use strict';

var Save = require('./save');

var VERSION = '1.0.0';
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
var TIMEOUT_MS = 9000;
var CACHE_TTL_MS = 10 * 60 * 1000;
var cache = new Map();

function str(v) { return typeof v === 'string' ? v : (typeof v === 'number' && isFinite(v) ? String(v) : ''); }

async function fetchJson(url, opts, timeout) {
  var ctrl = new AbortController();
  var timer = setTimeout(function () { ctrl.abort(); }, timeout || TIMEOUT_MS);
  try {
    var res = await fetch(url, Object.assign({ signal: ctrl.signal }, opts || {}));
    var text = await res.text();
    var body = null;
    try { body = JSON.parse(text); } catch (e) { body = null; }
    return { status: res.status, body: body, text: text.slice(0, 200) };
  } catch (e) {
    return { status: 0, body: null, text: String((e && e.message) || e).slice(0, 160) };
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ 115 */
/* webapi.115.com/share/snap 是网页版打开分享时调的接口，匿名可查。
 * 实测判据（2026-11-16 真链接 + 假码各跑一遍）：
 *   state:true                        → 有效，data.shareinfo 里带真实标题与 file_size
 *   errno 4100012                     → 需要访问码（链接本身活着）
 *   errno 4100008                     → 访问码错误
 *   errno 4100010                     → 分享已取消  ← 用户吐槽的「80G 无效资源」多属此类
 *   errno 4100026                     → 链接不存在或已被删除
 *   errno 990002                      → 分享码格式不对
 */
async function check115(shareId, passcode) {
  var url = 'https://webapi.115.com/share/snap?share_code=' + encodeURIComponent(shareId) +
    '&offset=0&limit=1' + (passcode ? '&receive_code=' + encodeURIComponent(passcode) : '');
  var r = await fetchJson(url, { headers: { 'User-Agent': UA, Referer: 'https://115.com/', Accept: 'application/json' } });
  var b = r.body;
  if (!b) return { valid: null, reason: '115 无响应（' + (r.status || '网络错误') + '）' };
  if (b.state === true) {
    var si = (b.data && b.data.shareinfo) || {};
    var forbid = str(si.forbid_reason);
    var shareState = Number(si.share_state) || 0;
    /* v0.22.0：115 在「已过期/已取消」时**仍然返回 state:true**，只在 shareinfo 里用
     * share_state / forbid_reason 标记。实测 2026-11-18：share_state=7 且
     * forbid_reason="链接已过期"，state 依旧为 true —— 只看 state 会放行死链，
     * 用户直到落盘最后一步才看到 PAN115_RECEIVE_FAILED: 链接已过期。 */
    if (forbid || shareState === 7) {
      return {
        valid: false,
        title: str(si.share_title),
        sizeBytes: Number(si.file_size) || 0,
        reason: forbid || ('分享不可用（share_state=' + shareState + '）')
      };
    }
    return {
      valid: true,
      title: str(si.share_title),
      sizeBytes: Number(si.file_size) || 0,
      reason: '分享可访问'
    };
  }
  var errno = Number(b.errno) || 0;
  var msg = str(b.error) || '115 拒绝访问';
  if (errno === 4100012) return { valid: true, needsPasscode: true, reason: '链接有效，但需要访问码' };
  if (errno === 4100008) return { valid: false, needsPasscode: true, reason: '访问码错误（链接可能仍在）' };
  if (errno === 4100010) return { valid: false, reason: '分享已取消' };
  if (errno === 4100026) return { valid: false, reason: '链接不存在或已被删除' };
  if (errno === 990002) return { valid: false, reason: '分享码格式不对' };
  /* v0.31.13（Libin 2026-12-15：115 明明 16 条分享逐条都活，选源阶段却报「死链 9」）：
   * 115 的 webapi 在并发预检会回「操作太频繁 / 请求异常」这类临时错误，state 不是 true、errno 又不在
   * 上面那几个确定性错误里。旧写法一律 return valid:false → 这批候选在 10 分钟缓存期内被判死静默跳过，
   * 于是「115 上有 11 条 4K 单集」在全自动链路里等于不存在，只剩夸克（容量满 32003）能进。
   * 现在：只有上面那些明确错误码、或 share_state/forbid_reason 明确指向失效，才判死；
   * 其余一律 valid:null（未知），交给下游按「不拦」处理，绝不把限流当死链。 */
  return { valid: null, reason: msg + '（errno ' + errno + '，按未知处理，不当死链）' };
}

/* ----------------------------------------------------------------- 夸克 */
/* drive.quark.cn/1/clouddrive/share/sharepage/token 匿名可查：
 *   code 0 + data.stoken → 有效，data.title / data.expired_at（0 或极大 = 永久）
 *   41006                 → 分享不存在
 *   41008 / 41010         → 提取码相关
 */
async function checkQuark(shareId, passcode) {
  var url = 'https://drive.quark.cn/1/clouddrive/share/sharepage/token?pr=ucpro&fr=pc&uc_param_str=';
  var r = await fetchJson(url, {
    method: 'POST',
    headers: {
      'User-Agent': UA, Referer: 'https://pan.quark.cn/', 'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*'
    },
    body: JSON.stringify({ pwd_id: shareId, passcode: passcode || '' })
  });
  var b = r.body;
  if (!b) return { valid: null, reason: '夸克无响应（' + (r.status || '网络错误') + '）' };
  var code = Number(b.code);
  if (code === 0 && b.data && b.data.stoken) {
    var exp = Number(b.data.expired_at) || 0;
    var expired = exp > 0 && exp < Date.now();
    return {
      valid: !expired,
      title: str(b.data.title),
      sizeBytes: 0,
      reason: expired ? '分享已过期' : '分享可访问'
    };
  }
  if (code === 41006) return { valid: false, reason: '分享不存在' };
  /* 其余错误码不稳定（41011 分享地址已失效 / 41012 好友已取消 / 41004 违规封禁…），
   * 不硬编码猜测：只有平台文案明确指向「提取码」时才认定链接还活着，否则一律判死。 */
  var msg = str(b.message) || '夸克拒绝访问';
  if (/提取码|访问码|密码|passcode/i.test(msg)) return { valid: true, needsPasscode: true, reason: msg };
  return { valid: false, reason: msg + '（code ' + code + '）' };
}

/* -------------------------------------------------------------- 单条 / 批量 */
async function checkOne(input) {
  var url = str(input && input.url ? input.url : input);
  var password = str(input && (input.passcode || input.password));
  var link = Save.parseLink(url, password, '');
  if (!link) return { url: url, drive: 'unknown', valid: null, reason: '不是可识别的分享链接' };

  var brand = link.brand;
  if (brand === 'magnet') {
    return {
      url: url, drive: 'magnet', valid: null, checked: false,
      reason: '磁力链接无法预检（能否离线下得来要真发起任务才知道）'
    };
  }

  var key = brand + ':' + link.shareId + ':' + (link.passcode || '');
  var hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return Object.assign({ url: url, drive: brand, cached: true, ms: 0 }, hit.value);
  }

  var started = Date.now();
  var out;
  try {
    if (brand === '115') out = await check115(link.shareId, link.passcode);
    else if (brand === 'quark') out = await checkQuark(link.shareId, link.passcode);
    else out = { valid: null, reason: '暂不支持该网盘预检' };
  } catch (e) {
    out = { valid: null, reason: String((e && e.message) || e).slice(0, 120) };
  }
  out = Object.assign({ drive: brand, shareId: link.shareId, checked: true }, out);
  cache.set(key, { at: Date.now(), value: out });
  return Object.assign({ url: url, ms: Date.now() - started }, out);
}

async function checkMany(inputs, opts) {
  var list = (Array.isArray(inputs) ? inputs : []).slice(0, (opts && opts.limit) || 40);
  /* v0.31.13：按盘分组并行——115 的 webapi 并发一高就回「操作太频繁」（以前还会被当死链，
   * 见 check115 注释），单独限到 2 串行档；夸克接口扛得住，4 并发照旧。
   * 旧写法整轮统一并发 2，52 条候选要跑近 5 分钟，refresh 直接被拖超时；
   * 分组之后总耗时 = 最慢那一组，115 组仍被限速但不再拖累别的盘。 */
  var groups = { slow: [], fast: [] };
  list.forEach(function (x, i) {
    var brand = '';
    try {
      var lk = Save.parseLink(str(x && x.url ? x.url : x), str(x && (x.passcode || x.password)), '');
      brand = lk ? lk.brand : '';
    } catch (e) { brand = ''; }
    (brand === '115' ? groups.slow : groups.fast).push(i);
  });
  var results = new Array(list.length);
  async function run(idx, conc) {
    var cursor = 0;
    async function worker() {
      while (cursor < idx.length) {
        var i = idx[cursor++];
        results[i] = await checkOne(list[i]);
      }
    }
    var ws = [];
    for (var k = 0; k < conc; k++) ws.push(worker());
    await Promise.all(ws);
  }
  await Promise.all([run(groups.slow, 2), run(groups.fast, 4)]);
  return results;
}

/**
 * v0.17：列出 115 分享内的文件，供「追更订阅」diff 新集用。
 * 复用 snap 接口（把 limit 拉大）；只返回文件名/大小/增量 id，不下载任何内容。
 * 失败返回 {ok:false, files:[]}，让订阅走未知分支，不伪造列表。
 */
async function listShareFiles(shareUrl, passcode, opts) {
  opts = opts || {};
  var link = (typeof Save.parseLink === 'function')
    ? Save.parseLink(shareUrl, passcode, '')
    : null;
  if (!link || link.brand !== '115') {
    return { ok: false, reason: '目前只对 115 分享支持列目录', files: [] };
  }
  var limit = Math.max(1, Math.min(Number(opts.limit) || 1000, 5000));
  var url = 'https://webapi.115.com/share/snap?share_code=' + encodeURIComponent(link.shareId) +
    '&offset=0&limit=' + limit +
    (link.passcode ? '&receive_code=' + encodeURIComponent(link.passcode) : '');
  var r = await fetchJson(url, { headers: { 'User-Agent': UA, Referer: 'https://115.com/', Accept: 'application/json' } }, 15000);
  var b = r.body;
  if (!b || b.state !== true) {
    return { ok: false, reason: str(b && b.error) || '115 无响应（' + (r.status || '网络错误') + '）', files: [] };
  }
  var data = b.data || {};
  var list = [];
  // 115 的返回结构里文件可能在 data.list / data.file_list / data.files
  ['list', 'file_list', 'files'].forEach(function (k) {
    if (Array.isArray(data[k])) list = list.concat(data[k]);
  });
  var files = list.map(function (f) {
    return {
      name: str(f.name || f.file_name || f.title),
      size: Number(f.size || f.file_size) || 0,
      id: str(f.nid || f.id || f.file_id),
      isDir: !!(f.is_dir || f.type === '0' || f.type === 2)
    };
  }).filter(function (f) { return f.name; });
  return {
    ok: true, files: files,
    title: str((data.shareinfo || {}).share_title),
    total: Number((data.shareinfo || {}).file_count) || files.length,
    reason: '已列出 ' + files.length + ' 个文件'
  };
}

function resetCache() { cache.clear(); }

module.exports = {
  VERSION: VERSION, checkOne: checkOne, checkMany: checkMany,
  listShareFiles: listShareFiles,
  resetCache: resetCache, CACHE_TTL_MS: CACHE_TTL_MS
};