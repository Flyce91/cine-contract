/**
 * 两家网盘的扫码登录 + 连接自检（服务端专用，零依赖）。阿里云盘已于 2026-12-15 撤除。
 *
 * 移植自巡影 A 方案里已经真机跑通的三套实现（115 / 夸克 / 阿里），把 TS 的
 * 类改成零依赖 CommonJS，并统一成「start → poll → 确认即落库」三段式：
 *
 *   start(brand)       → 生成二维码内容（前端画成图）+ 会话 id
 *   poll(brand, sid)   → waiting | scanned | confirmed | expired
 *                        一确认就**当场兑换凭据并落库**（阿里的凭据只在
 *                        confirmed 那一次返回，分开两步会丢）
 *   probe(brand)       → 拿已存的凭据真的去读一次盘，证明「能用」
 *
 * 为什么登录要做在影契里（而不是继续靠 OpenList）：OpenList 只会
 * copy/move/put/remove/mkdir/list/离线下载，**没有「转存分享链接」这个能力**。
 * 盘搜召回回来的全是分享链接，要把它变成自己盘里的文件，就必须有账号会话。
 * 所以影契从这里开始持凭据，凭据只落在服务端 data/credentials.json（0600）。
 */
'use strict';

var crypto = require('node:crypto');
var qrcode = require('./qrcode-svg');

var UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
var SESSION_TTL_MS = 10 * 60 * 1000;

/* ---------------------------------------------------------------- HTTP 小工具 */

function fetchText(url, init, timeoutMs) {
  var controller = new AbortController();
  var timer = setTimeout(function () { controller.abort(); }, timeoutMs || 20000);
  var opts = {
    method: (init && init.method) || 'GET',
    headers: (init && init.headers) || {},
    redirect: (init && init.redirect) || 'follow',
    signal: controller.signal
  };
  if (init && init.body !== undefined) opts.body = init.body;
  return fetch(url, opts).then(function (res) {
    clearTimeout(timer);
    return res.text().then(function (text) {
      return { status: res.status, text: text, headers: res.headers, location: res.headers.get('location') };
    });
  }, function (err) {
    clearTimeout(timer);
    var e = new Error('网络请求失败（' + hostOf(url) + '）：' + ((err && err.message) || err));
    e.code = 'NETWORK';
    throw e;
  });
}

function fetchJson(url, init, timeoutMs) {
  return fetchText(url, init, timeoutMs).then(function (res) {
    var parsed;
    try {
      parsed = JSON.parse(res.text);
    } catch (e) {
      var err = new Error('接口返回非 JSON（HTTP ' + res.status + '，' + hostOf(url) + '）');
      err.code = 'NOT_JSON';
      throw err;
    }
    parsed.__status = res.status;
    return parsed;
  });
}

function hostOf(url) {
  try { return new URL(url).host; } catch (e) { return String(url); }
}

function asRecord(v) { return (typeof v === 'object' && v !== null) ? v : {}; }
function str(v) { return typeof v === 'string' ? v : (typeof v === 'number' && isFinite(v) ? String(v) : ''); }
function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }

/* ---------------------------------------------------------------- 115 */

var PAN115_QR_API = 'https://qrcodeapi.115.com';
var PAN115_PASSPORT = 'https://passportapi.115.com';
var PAN115_WEBAPI = 'https://webapi.115.com';
var PAN115_APP = 'alipaymini'; /* 小程序端会话不会踢掉浏览器登录，默认用它 */

function pan115Headers() {
  return { 'User-Agent': UA, Referer: 'https://115.com/', Accept: 'application/json, text/plain, */*' };
}

function start115() {
  return fetchJson(PAN115_QR_API + '/api/1.0/web/1.0/token/', { method: 'GET', headers: pan115Headers() }).then(function (res) {
    var data = asRecord(res.data);
    var uid = str(data.uid);
    if (!uid) throw coded('PAN115_QR_TOKEN_FAILED', '115 没有返回二维码 uid，可能是接口变更或网络被拦');
    return {
      payload: { uid: uid, time: num(data.time), sign: str(data.sign) },
      qrcodeContent: str(data.qrcode) || ('https://115.com/scan/dg-' + uid)
    };
  });
}

function poll115(session) {
  var p = session.payload;
  var q = 'uid=' + encodeURIComponent(p.uid) + '&time=' + encodeURIComponent(p.time) +
    '&sign=' + encodeURIComponent(p.sign) + '&_=' + Date.now();
  return fetchJson(PAN115_QR_API + '/get/status/?' + q, { method: 'GET', headers: pan115Headers() }, 35000)
    .then(function (res) {
      var data = asRecord(res.data);
      var status = data.status;
      if (status === 2) return { status: 'confirmed' };
      if (status === 1) return { status: 'scanned' };
      if (status === -1) return { status: 'expired' };
      if (status === -2) return { status: 'expired', detail: '手机上取消了这次登录' };
      return { status: 'waiting' };
    });
}

function exchange115(session) {
  var body = 'account=' + encodeURIComponent(session.payload.uid) + '&app=' + PAN115_APP;
  return fetchJson(PAN115_PASSPORT + '/app/1.0/' + PAN115_APP + '/1.0/login/qrcode/', {
    method: 'POST',
    headers: Object.assign(pan115Headers(), { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }),
    body: body
  }).then(function (res) {
    var data = asRecord(res.data);
    var cookie = asRecord(data.cookie);
    var pairs = ['UID', 'CID', 'SEID', 'KID'].map(function (k) {
      return cookie[k] ? (k + '=' + str(cookie[k])) : '';
    }).filter(Boolean);
    if (!cookie.UID) {
      throw coded('PAN115_QR_EXCHANGE_FAILED', '115 没有返回登录 cookie：' + (str(res.message) || '未知原因'));
    }
    return {
      record: {
        kind: 'cookie',
        displayName: str(data.user_name) || ('115 用户 ' + str(data.user_id)),
        providerUid: str(data.user_id) || str(cookie.UID),
        secret: { cookie: pairs.join('; ') }
      }
    };
  });
}

function probe115(credential) {
  var url = PAN115_WEBAPI + '/files?aid=1&cid=0&o=user_ptime&asc=0&offset=0&show_dir=1&limit=5&type=0';
  return fetchJson(url, {
    method: 'GET',
    headers: {
      'User-Agent': UA,
      Referer: 'https://115.com/',
      Accept: 'application/json, text/plain, */*',
      Cookie: credential.secret.cookie
    }
  }).then(function (res) {
    if (res.state === false) {
      throw coded('PAN115_COOKIE_INVALID', '115 不认这份 cookie（可能已过期或被改密码踢下线）');
    }
    var list = Array.isArray(res.data) ? res.data : [];
    return {
      ok: true,
      count: num(res.count) || list.length,
      samples: list.slice(0, 5).map(function (x) { return str(x.n) || str(x.name); }).filter(Boolean),
      detail: '能读到 115 根目录，共 ' + (num(res.count) || list.length) + ' 项'
    };
  });
}

/* ---------------------------------------------------------------- 夸克 */

var QUARK_CAS = 'https://uop.quark.cn/cas/ajax';
var QUARK_CLIENT_ID = '532';
var QUARK_QR_PREFIX = 'https://su.quark.cn/4_eMHBJ';

function randomId() { return crypto.randomBytes(8).toString('hex'); }

function quarkHeaders(extra) {
  return Object.assign({
    'User-Agent': UA,
    Referer: 'https://pan.quark.cn/',
    Accept: 'application/json, text/plain, */*'
  }, extra || {});
}

function startQuark() {
  var q = 'client_id=' + QUARK_CLIENT_ID + '&v=1.2&request_id=' + randomId() + '&uc_param_str=';
  return fetchJson(QUARK_CAS + '/getTokenForQrcodeLogin?' + q, { method: 'GET', headers: quarkHeaders() }).then(function (res) {
    var token = str(asRecord(asRecord(asRecord(res.data).members)).token);
    if (!token) throw coded('QUARK_QR_TOKEN_FAILED', '夸克没有返回二维码 token');
    return {
      payload: { token: token },
      qrcodeContent: QUARK_QR_PREFIX + '?token=' + encodeURIComponent(token) +
        '&client_id=' + QUARK_CLIENT_ID + '&v=1.2&uc_param_str='
    };
  });
}

function pollQuark(session) {
  var q = 'client_id=' + QUARK_CLIENT_ID + '&v=1.2&request_id=' + randomId() +
    '&token=' + encodeURIComponent(session.payload.token) + '&uc_param_str=';
  return fetchJson(QUARK_CAS + '/getServiceTicketByQrcodeToken?' + q, { method: 'GET', headers: quarkHeaders() }).then(function (res) {
    var status = num(res.status);
    var ticket = str(asRecord(asRecord(res.data).members).service_ticket);
    if (status === 2000000 && ticket) return { status: 'confirmed', ticket: ticket };
    /* 50004002 = Token Not Found（过期）；50004001 = 还没扫，不能当过期 */
    if (status === 50004002 || /expire|invalid|过期|失效/i.test(str(res.message))) return { status: 'expired' };
    return { status: 'waiting' };
  });
}

function absorbCookie(jar, raw) {
  var parts = String(raw || '').split(';');
  var pair = parts[0] || '';
  var eq = pair.indexOf('=');
  if (eq <= 0) return;
  var key = pair.slice(0, eq).trim();
  var value = pair.slice(eq + 1).trim();
  if (value) { jar[key] = value; return; }
  /* 空值通常是「删除」：只有明确过期/max-age=0 才删，否则不要覆盖掉好 cookie */
  for (var i = 1; i < parts.length; i++) {
    var attr = parts[i].split('=');
    var name = String(attr[0] || '').trim().toLowerCase();
    var val = String(attr[1] || '').trim();
    if (name === 'max-age' && val && Number(val) <= 0) { delete jar[key]; return; }
    if (name === 'expires' && val) {
      var at = Date.parse(val);
      if (isFinite(at) && at <= Date.now()) { delete jar[key]; return; }
    }
  }
}

var QUARK_COOKIE_KEYS = ['__pus', '__uid', '__kps', '__ktd', '__puus', '_UP_A4A_11_', '_UP_D_'];
var QUARK_HOSTS = ['pan.quark.cn', 'quark.cn', 'uop.quark.cn'];

function exchangeQuark(session, polled) {
  var ticket = polled.ticket;
  if (!ticket) throw coded('QUARK_QR_NO_TICKET', '夸克确认了但没有下发 service_ticket');
  var jar = {};
  var url = 'https://pan.quark.cn/account/info?st=' + encodeURIComponent(ticket) + '&fr=pc&platform=pc';
  var hops = 0;

  function step() {
    if (!url || hops >= 6) return Promise.resolve();
    hops++;
    if (!allowedHost(url, QUARK_HOSTS)) {
      throw coded('QUARK_QR_EXCHANGE_FAILED', '换 cookie 时被重定向到了非夸克域名（' + hostOf(url) + '），为安全起见中止');
    }
    var cookieHeader = Object.keys(jar).map(function (k) { return k + '=' + jar[k]; }).join('; ');
    return fetchText(url, {
      method: 'GET',
      headers: quarkHeaders(cookieHeader ? { Cookie: cookieHeader } : {}),
      redirect: 'manual'
    }).then(function (res) {
      var setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      setCookies.forEach(function (raw) { absorbCookie(jar, raw); });
      if (res.status >= 300 && res.status < 400 && res.location) {
        url = absolutize(res.location, url);
        return step();
      }
      url = null;
      return null;
    });
  }

  return Promise.resolve().then(step).then(function () {
    var cookie = QUARK_COOKIE_KEYS.filter(function (k) { return !!jar[k]; })
      .map(function (k) { return k + '=' + jar[k]; }).join('; ');
    if (!jar.__pus && !jar.__uid) {
      throw coded('QUARK_QR_EXCHANGE_FAILED', '夸克没有下发登录 cookie（service_ticket 可能已失效，或兑换接口变了）');
    }
    return {
      record: {
        kind: 'cookie',
        displayName: '夸克账号 ' + (jar.__uid ? String(jar.__uid).split('|')[0] : ''),
        providerUid: jar.__uid ? String(jar.__uid).split('|')[0] : (jar.__kps || ''),
        secret: { cookie: cookie || ('__pus=' + jar.__pus) }
      }
    };
  });
}

function probeQuark(credential) {
  var url = 'https://drive-pc.quark.cn/1/clouddrive/config?pr=ucpro&fr=pc';
  return fetchJson(url, {
    method: 'GET',
    headers: quarkHeaders({ Cookie: credential.secret.cookie })
  }).then(function (res) {
    if (num(res.code) !== 0) {
      throw coded('QUARK_COOKIE_INVALID', '夸克不认这份 cookie：' + (str(res.message) || ('code=' + str(res.code))));
    }
    var data = asRecord(res.data);
    var samples = [];
    var list = data && data.list;
    if (Array.isArray(list)) samples = list.slice(0, 5).map(function (x) { return str(x.file_name); }).filter(Boolean);
    return { ok: true, count: Array.isArray(list) ? list.length : 0, samples: samples, detail: '夸克接口可用' };
  });
}

function allowedHost(url, allowed) {
  var host = hostOf(url).toLowerCase();
  for (var i = 0; i < allowed.length; i++) {
    if (host === allowed[i] || host.slice(-(allowed[i].length + 1)) === '.' + allowed[i]) return true;
  }
  return false;
}

function absolutize(location, base) {
  try { return new URL(location, base).toString(); } catch (e) { return location; }
}

/* ---------------------------------------------------------------- 会话与服务 */

function coded(code, message) {
  var e = new Error(message);
  e.code = code;
  return e;
}

var BRANDS = {
  '115': { label: '115', start: start115, poll: poll115, exchange: exchange115, probe: probe115 },
  quark: { label: '夸克', start: startQuark, poll: pollQuark, exchange: exchangeQuark, probe: probeQuark },
};

function createLoginService(options) {
  options = options || {};
  var store = options.store;
  if (!store) throw new Error('LOGIN_SERVICE_NO_STORE');
  var sessions = new Map();

  function sweep() {
    var now = Date.now();
    sessions.forEach(function (s, sid) {
      if (now - s.createdAt > SESSION_TTL_MS) sessions.delete(sid);
    });
  }

  function publicSession(s) {
    return {
      sid: s.sid,
      brand: s.brand,
      label: BRANDS[s.brand].label,
      qrcodeContent: s.qrcodeContent,
      qrcodeSvgUrl: '/api/login/' + s.brand + '/qr.svg?sid=' + s.sid,
      expiresAt: new Date(s.createdAt + SESSION_TTL_MS).toISOString(),
      hint: hintFor(s.brand)
    };
  }

  function start(brand) {
    var def = BRANDS[brand];
    if (!def) return Promise.reject(coded('UNKNOWN_BRAND', '未知网盘品牌：' + brand));
    sweep();
    return def.start().then(function (made) {
      var sid = crypto.randomBytes(9).toString('hex');
      var session = {
        sid: sid,
        brand: brand,
        payload: made.payload,
        qrcodeContent: made.qrcodeContent,
        status: 'waiting',
        createdAt: Date.now()
      };
      sessions.set(sid, session);
      return publicSession(session);
    });
  }

  function poll(brand, sid) {
    var def = BRANDS[brand];
    if (!def) return Promise.reject(coded('UNKNOWN_BRAND', '未知网盘品牌：' + brand));
    var session = sessions.get(sid);
    if (!session || session.brand !== brand) {
      return Promise.resolve({ status: 'expired', detail: '这次扫码会话已过期（或服务重启过），请重新生成二维码' });
    }
    if (Date.now() - session.createdAt > SESSION_TTL_MS) {
      sessions.delete(sid);
      return Promise.resolve({ status: 'expired', detail: '二维码已过期，请重新生成' });
    }
    /* 已经完成过的会话：重复轮询直接回同一个摘要，避免重复兑换把凭据消费两次 */
    if (session.status === 'confirmed' && session.summary) {
      return Promise.resolve({ status: 'confirmed', summary: session.summary });
    }
    return def.poll(session).then(function (result) {
      if (result.status !== 'confirmed') {
        session.status = result.status;
        return { status: result.status, detail: result.detail || '' };
      }
      session.status = 'exchanging';
      return def.exchange(session, result).then(function (made) {
        var saved = store.set(brand, made.record);
        var summary = store.summary(brand);
        /* 会话**不删**：页面在网络抖动后会重复轮询同一个 sid，删了就会变成
           「刚才明明扫成功了，现在说会话过期」。留着由 TTL 清，重复轮询回同一个摘要。 */
        session.status = 'confirmed';
        session.summary = summary;
        return { status: 'confirmed', summary: summary, record: { displayName: saved.displayName } };
      });
    });
  }

  function qrSvg(sid) {
    var session = sessions.get(sid);
    if (!session) return null;
    return qrcode.toSvg(session.qrcodeContent, { level: 'M', margin: 4, scale: 4 });
  }

  function probe(brand) {
    var def = BRANDS[brand];
    if (!def) return Promise.reject(coded('UNKNOWN_BRAND', '未知网盘品牌：' + brand));
    var cred = store.get(brand);
    if (!cred) return Promise.resolve({ ok: false, detail: '还没登录', connected: false });
    return def.probe(cred).then(function (result) {
      /* 阿里每次请求可能刷新过 access_token，自检成功就顺手回写，避免下次用旧的 */
      if (result.refreshed && cred.kind === 'token') {
        cred.secret.refreshToken = result.refreshed.refreshToken;
        cred.secret.accessToken = result.refreshed.accessToken;
        store.set(brand, cred);
      }
      var probeRec = {
        ok: true, at: new Date().toISOString(),
        count: result.count || 0,
        samples: result.samples || [],
        detail: result.detail || '可用'
      };
      store.touchProbe(brand, probeRec);
      return Object.assign({ connected: true }, probeRec);
    }).catch(function (err) {
      var probeRec = {
        ok: false, at: new Date().toISOString(),
        detail: (err && err.message) || String(err),
        code: (err && err.code) || ''
      };
      store.touchProbe(brand, probeRec);
      return Object.assign({ connected: true }, probeRec);
    });
  }

  /** cookie 粘贴兜底：扫码协议哪天变了，用户还能手动贴。 */
  function setCookie(brand, cookie) {
    if (brand !== '115' && brand !== 'quark') {
      return Promise.reject(coded('COOKIE_UNSUPPORTED', '该网盘不用 cookie 登录'));
    }
    var clean = String(cookie || '').trim().replace(/^cookie:\s*/i, '');
    if (!clean) return Promise.reject(coded('EMPTY_COOKIE', 'cookie 是空的'));
    var need = brand === '115' ? /(^|;|\s)UID=/ : /(^|;|\s)(__pus|__uid)=/;
    if (!need.test(clean)) {
      return Promise.reject(coded('COOKIE_INCOMPLETE',
        brand === '115' ? '这份 cookie 里没有 UID=，不像是 115 的登录态' : '这份 cookie 里没有 __pus/__uid，不像是夸克的登录态'));
    }
    var rec = {
      kind: 'cookie',
      displayName: brand === '115' ? '115（手动粘贴）' : '夸克（手动粘贴）',
      providerUid: '',
      secret: { cookie: clean }
    };
    store.set(brand, rec);
    return probe(brand).then(function (result) {
      if (!result.ok) {
        return { ok: false, detail: 'cookie 已保存，但自检没过：' + (result.detail || '') };
      }
      return { ok: true, detail: 'cookie 已保存，自检通过：' + (result.detail || '') };
    });
  }

  return {
    brands: Object.keys(BRANDS),
    start: start,
    poll: poll,
    qrSvg: qrSvg,
    probe: probe,
    setCookie: setCookie,
    sessionCount: function () { return sessions.size; }
  };
}

function hintFor(brand) {
  if (brand === '115') return '用 115 手机 App 扫码（走小程序通道，不会踢掉你浏览器的登录）';
  if (brand === 'quark') return '用夸克 App 扫码';
  return '用对应网盘 App 扫码';
}

module.exports = {
  createLoginService: createLoginService,
  BRANDS: BRANDS,
  SESSION_TTL_MS: SESSION_TTL_MS
};
