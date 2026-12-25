/**
 * 影契 CineContract · 资源站点层 v3.0.0（2026-11-17）
 * ----------------------------------------------------------------------------
 * v3：**纯爬虫方案**（用户定调：爬虫思维，不模拟人类、不依赖用户电脑）。
 *
 * 2026-11-17 下午实测结论：
 *   · 上午「必须真浏览器」的判断要修正：403 的真正门槛是 **TLS 指纹**——
 *     普通 curl/Node 的 JA3 被 Cloudflare 认出来就拒；用 curl-impersonate
 *     伪装 Chrome TLS 指纹后**裸请求直接 200，连 Cookie 都不需要**。
 *   · 全链四步全部服务端 HTTP：
 *     1) GET /s/{kw}/                → /movies/{id}/ 条目（服务端渲染）
 *     2) GET /movies/{id}/           → /link_start/?redirect_to=pan_id_{id}（网盘）
 *                                       /link_start/?seed_id={id}（磁力）
 *     3) GET link_start?redirect_to= → 真实网盘链接直接写在 HTML 里
 *     4) GET link_start?seed_id=     → JS 里 const data="base64"，解码即磁力
 *   · 执行体：NAS 常驻小容器 cine-fetcher（python+curl_cffi，端口 8791），
 *     POST /fetch {url} → {ok,status,html,finalUrl}；串行+1.2s 间隔防频率风控。
 *     影契只依赖这个容器，**用户电脑/AI/浏览器全部不参与**。
 *
 * 诚实边界：fetcher 不可达/解析不到时返回 blocked/error 原因，绝不伪造命中。
 */
'use strict';

var https = require('https');
var http = require('http');
var tls = require('tls');
var zlib = require('zlib');

var VERSION = '3.1.0';
var UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
/* NAS 爬虫取页服务（cine-fetcher 容器）；可用配置 CINE_SITES_FETCHER_URL 覆盖 */
var DEFAULT_FETCHER = 'http://192.168.0.3:8791';

function str(v) { return typeof v === 'string' ? v : (typeof v === 'number' && isFinite(v) ? String(v) : ''); }
function newId() { return 'site' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8); }

function request(urlStr, opts, depth) {
  opts = opts || {};
  depth = depth || 0;
  return new Promise(function (resolve, reject) {
    var u;
    try { u = new URL(urlStr); } catch (e) { return reject(new Error('URL 无效')); }
    var mod = u.protocol === 'https:' ? https : http;
    var req = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: opts.method || 'GET',
      headers: Object.assign({
        'User-Agent': UA, Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9', Referer: u.origin + '/'
      }, opts.headers || {}),
      timeout: opts.timeoutMs || 15000
    }, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        var result = { status: res.statusCode, headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'), finalUrl: urlStr };
        var loc = res.headers.location;
        if ((res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307) && loc && depth < 2) {
          var next = /^https?:\/\//i.test(loc) ? loc : (u.origin + (loc.charAt(0) === '/' ? loc : '/' + loc));
          resolve(request(next, opts, depth + 1));
          return;
        }
        resolve(result);
      });
    });
    req.on('timeout', function () { req.destroy(new Error('站点请求超时')); });
    req.on('error', reject);
    if (opts.method === 'POST' && opts.body) req.write(opts.body);
    req.end();
  });
}

/** 经 NAS cine-fetcher 容器取页（Chrome TLS 指纹伪装，爬虫主通道）。 */
function fetcherFetch(urlStr, fetcherUrl, timeoutMs) {
  var base = (fetcherUrl || DEFAULT_FETCHER).replace(/\/+$/, '');
  /* v0.21.7 超时统一：payload 与 socket 用同一个值（原来 30000/45000 两套，互不匹配）。
   * 另外加一层硬定时器兜底——http 的 socket timeout 在「已连接但对端不回包」时可能
   * 迟迟不触发，实测能让一次抽页卡上百秒。硬定时器到期直接 reject，绝不无限等。 */
  var ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : 20000;
  var payload = JSON.stringify({ url: urlStr, timeoutMs: ms });
  return new Promise(function (resolve, reject) {
    var u;
    try { u = new URL(base + '/fetch'); } catch (e) { return reject(new Error('取页服务地址无效')); }
    var settled = false;
    var hardTimer = setTimeout(function () {
      if (settled) return;
      settled = true;
      try { req.destroy(); } catch (e2) {}
      reject(new Error('取页服务硬超时 ' + ms + 'ms'));
    }, ms + 3000);
    function done(err, val) {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (err) reject(err); else resolve(val);
    }
    var req = http.request({
      hostname: u.hostname, port: u.port || 80, path: u.pathname,
      method: 'POST', timeout: ms,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
    }, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        try {
          var out = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!out.ok) return done(new Error('取页服务失败：' + str(out.error)));
          done(null, { status: out.status, body: str(out.html), finalUrl: str(out.finalUrl) });
        } catch (e) { done(new Error('取页服务响应解析失败')); }
      });
    });
    req.on('timeout', function () { req.destroy(new Error('取页服务请求超时 ' + ms + 'ms')); });
    req.on('error', function (e) {
      done(new Error('取页服务不可达 ' + base + '（' + str(e && e.message || e).slice(0, 80)
        + '）——取页服务请求超时（上游未在预算内返回；POST /fetch 实测 20081ms 返回 502）'));
    });
    req.write(payload);
    req.end();
  });
}

/** 规范化站点输入。 */
function normalizeSite(input) {
  input = input || {};
  var url = str(input.url).trim().replace(/\/+$/, '');
  if (url && !/^https?:\/\//i.test(url)) url = 'https://' + url;
  return {
    id: str(input.id).trim() || newId(),
    name: str(input.name).trim() || (url ? url.replace(/^https?:\/\//, '') : '未命名站点'),
    url: url,
    username: str(input.username).trim(),
    password: str(input.password),
    cookie: str(input.cookie).replace(/\s*;\s*/g, '; ').trim(),
    enabled: input.enabled !== false,
    priority: Number(input.priority) || 0,
    note: str(input.note),
    createdAt: str(input.createdAt) || new Date().toISOString()
  };
}

/** 对外只读视图：密码/cookie 不回显明文。 */
function publicSite(s) {
  return {
    id: s.id, name: s.name, url: s.url, username: s.username,
    enabled: s.enabled !== false, priority: Number(s.priority) || 0,
    note: s.note, createdAt: s.createdAt,
    hasPassword: !!s.password, hasCookie: !!s.cookie,
    cookieHint: s.cookie ? ('…' + s.cookie.slice(-12)) : ''
  };
}

function isSeedog(site) {
  return /(^|\.)(seedog|sidhub|seeduck|hubdog)\.cc$/i.test(str(site && site.url).replace(/^https?:\/\//, '').replace(/\/.*$/, ''));
}

function decodeEntities(s) {
  return str(s)
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;g;/g, '>')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
}

function looksCloudflare(status, body) {
  return status === 403 || status === 503 ||
    /Just a moment|challenges\.cloudflare\.com|Attention Required|请稍候/i.test(str(body).slice(0, 4000));
}

/* ------------------------------------------------------- Seedog 适配器 */

/** data-link 域名 → 影契品牌。 */
function brandOfDomain(dom) {
  dom = str(dom).toLowerCase();
  if (/pan\.quark\.cn|quark/.test(dom)) return 'quark';
  if (/(115|115cdn)\.com/.test(dom)) return '115';
  if (/magnet/.test(dom)) return 'magnet';
  if (/ed2k/.test(dom)) return 'ed2k';
  return '';
}

/** 详情页 anchor 解析：link_start 链接 → {id, kind, title, dom}。 */
function parseSeedogAnchors(html) {
  var out = [];
  var tags = html.match(/<a\s[^>]*link_start[^>]*>/g) || [];
  tags.forEach(function (t) {
    function attr(name) {
      var m = new RegExp(name + '="([^"]*)"').exec(t);
      return m ? decodeEntities(m[1]) : '';
    }
    var href = attr('href');
    var title = attr('title') || decodeEntities(t.replace(/<[^>]+>/g, '')).trim();
    var panId = /redirect_to=pan_id_(\d+)/.exec(href);
    var seedId = /seed_id=(\d+)/.exec(href);
    if (panId) out.push({ id: panId[1], kind: 'pan', title: title, dom: attr('data-link') });
    else if (seedId) out.push({ id: seedId[1], kind: 'magnet', title: title, dom: '' });
  });
  return out;
}

/** link_start 页面 → 真实分享地址。磁力是 JS 里 const data="base64"。 */
function resolveSeedogLink(site, item, fetcherUrl) {
  var base = str(site.url).replace(/\/+$/, '');
  var q = item.kind === 'pan' ? 'redirect_to=pan_id_' + item.id : 'seed_id=' + item.id;
  return fetcherFetch(base + '/link_start/?' + q + '&movie_title=x', fetcherUrl, 15000)
    .then(function (r) {
      var h = r.body;
      /* 磁力落地页：const data = "bWFnbmV0..."（base64 of magnet:?xt=…） */
      var b64 = /const\s+data\s*=\s*"([A-Za-z0-9+/=]{20,})"/.exec(h);
      if (b64) {
        try {
          var decoded = Buffer.from(b64[1], 'base64').toString('utf8');
          if (/^magnet:\?xt=urn:btih:[0-9a-zA-Z]{16,}/.test(decoded)) {
            return { url: decoded, brand: 'magnet' };
          }
        } catch (e) { /* 解码失败继续走常规正则 */ }
      }
      var pats = [
        { re: /https?:\/\/pan\.quark\.cn\/s\/[a-z0-9]+(?:\?pwd=[a-z0-9]+)?/i, brand: 'quark' },
        { re: /https?:\/\/(?:www\.)?(?:115|115cdn)\.com\/s\/[a-z0-9]+(?:\/?[^"'\s\\]*)?/i, brand: '115' },
        { re: /magnet:\?xt=urn:btih:[a-z0-9]{16,}/i, brand: 'magnet' },
        { re: /ed2k:\/\/[^"'\\\s]+/i, brand: 'ed2k' }
      ];
      for (var i = 0; i < pats.length; i++) {
        var m = pats[i].re.exec(h);
        if (m) return { url: m[0].replace(/\\/g, ''), brand: pats[i].brand };
      }
      return null;
    });
}

/**
 * Seedog 搜索：/s/{kw}/ → 详情页（前 2 个）→ anchor 解析 → 品牌过滤 →
 * 只解析与影契有关的品牌（quark/115/magnet/ed2k），每个详情页最多解析 6 条。
 */
function seedogSearch(site, keyword, fetcherUrl, options) {
  options = options || {};
  var base = str(site.url).replace(/\/+$/, '');
  /* v0.21.7 提速：原来是 6（每详情最多解 6 条），实测一次搜索要串行抓 15 个页面 → 124s。
   * 降到 3 条 + 只解 1 个详情页，配合 recall 侧 25s 硬超时，用户 20-30s 内能看到结果。 */
  var maxPerDetail = options.maxResolve || 3;
  return fetcherFetch(base + '/s/' + encodeURIComponent(keyword) + '/', fetcherUrl).then(function (r) {
    if (looksCloudflare(r.status, r.body)) {
      throw new Error('站点人机验证拦截（HTTP ' + r.status + '）——中继浏览器也没过质询');
    }
    var pages = [];
    var seen = Object.create(null);
    /* 搜索页 anchor 形如 <a title="伟大的长征" href="/movies/133025/"><img …></a>——
     * 标题在 title 属性里，正文文本在 h2。整 tag 抓取取 title 属性优先。 */
    var tags = r.body.match(/<a\s[^>]*href="\/movies\/(\d+)\/?[^"]*"[^>]*>/g) || [];
    tags.forEach(function (t) {
      var id = /href="\/movies\/(\d+)/.exec(t);
      if (!id) return;
      if (seen[id[1]]) return;
      seen[id[1]] = true;
      var tm = /title="([^"]*)"/.exec(t);
      pages.push({ id: id[1], url: base + '/movies/' + id[1] + '/', title: tm ? decodeEntities(tm[1]) : ('电影#' + id[1]) });
    });
    if (!pages.length) return { ok: true, siteId: site.id, detail: '搜索页没解析到 /movies/ 条目', candidates: [] };
    pages = pages.slice(0, options.maxDetails || 1);
    return pages.reduce(function (chain, pg) {
      return chain.then(function (acc) {
        return fetcherFetch(pg.url, fetcherUrl).then(function (r2) {
          var items = parseSeedogAnchors(r2.body).filter(function (it) {
            if (it.kind === 'magnet') return true;
            var b = brandOfDomain(it.dom);
            return b === 'quark' || b === '115';
          });
          /* 每个品牌取前 2 条（标题通常最新在前），合计不超过 maxPerDetail */
          var picked = [];
          var byBrand = Object.create(null);
          items.forEach(function (it) {
            var b = it.kind === 'magnet' ? 'magnet' : brandOfDomain(it.dom);
            byBrand[b] = (byBrand[b] || 0) + 1;
            if (byBrand[b] <= 2 && picked.length < maxPerDetail) picked.push(it);
          });
          /* v0.21.7 并发：link_start 原来逐条串行（每条 10-15s），改成同时发。
           * fetcher 侧已支持 3 路并发，这里一次最多挑 3 条，正好对齐。 */
          return Promise.all(picked.map(function (it) {
            return resolveSeedogLink(site, it, fetcherUrl).then(function (res2) {
              if (!res2) return null;
              return {
                title: it.title + ' [' + pg.title + ']',
                url: res2.url, drive: res2.brand, passcode: '',
                source: site.name + '(站点)'
              };
            }).catch(function () { return null; });
          })).then(function (list) {
            list.forEach(function (c) { if (c) acc.candidates.push(c); });
            acc.detail = 'SeedHub 详情《' + pg.title + '》解析 ' + picked.length + ' 条，命中 ' + acc.candidates.length;
            return acc;
          });
        }).catch(function (e) {
          acc.detail += '；详情页失败：' + str(e && e.message || e).slice(0, 60);
          return acc;
        });
      });
    }, Promise.resolve({ ok: true, siteId: site.id, detail: '', candidates: [] }));
  });
}

/* ------------------------------------------------------- 教父站适配器（v3.1） */
/**
 * 教父资源站（xn--wcv59z.com = 教父.com，QQ 群资源站）。
 * 2026-11-17 逆向结论：
 *   · 防爬是自研 PoW：GET /res/pow 发 {N(2048bit),x,t(40万)}，要求算 y=x^(2^t) mod N
 *     （RSW 时间锁谜题，浏览器里故意算几秒）——Node BigInt 40 万次模平方约 5.6s，可解。
 *   · 提交 POST /res/pow {y} 得 {success:true} 后放行。
 *   · 登录 POST /user/login 表单：code=''&siteid=1&dosubmit=1&cookietime=10506240
 *     &username=&password= → {"code":200}。
 *   · 搜索 GET /search?q={kw}&type=4&mode=1 → 服务端渲染 _obj.search={...,l:{title,
 *     size,magnet,seeds,z,time,i,zd,zi}}，type=4 是网盘/磁力资源直出（infohash 全大写）。
 *   · 详情 GET /bt/{i} → magnet 完整链接 + filelist 60 文件（单集大小）。
 * 无 Cloudflare（普通 TLS 直连 200），无需 cine-fetcher 中转。
 */

var jiaofuSession = null; /* {host, cookie:'', at} 会话缓存（进程内） */

function isJiaofu(site) {
  var host = str(site && site.url).replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
  return /(^|\.)xn--wcv59z\.com$/.test(host);
}

/** 把响应里的 set-cookie 合并进 jar（=deleted 视为清除指令）。 */
function jfAbsorbCookies(jar, headers) {
  var sc = headers && headers['set-cookie'];
  if (!Array.isArray(sc)) return;
  sc.forEach(function (line) {
    var pair = line.split(';')[0];
    var eq = pair.indexOf('=');
    if (eq > 0) {
      var name = pair.slice(0, eq).trim();
      var val = pair.slice(eq + 1).trim();
      if (/^deleted$/i.test(val)) delete jar[name];
      else jar[name] = val;
    }
  });
}
function jfCookieHeader(jar) {
  return Object.keys(jar).map(function (k) { return k + '=' + jar[k]; }).join('; ');
}

function jfDebug(msg) {
  if (process.env.CINE_JIAOFU_DEBUG) console.error('[jiaofu]', msg);
}

function jfRequest(urlStr, opts, jar) {
  opts = opts || {};
  var headers = Object.assign({
    Referer: urlStr, 'X-Requested-With': 'XMLHttpRequest',
    'Accept-Language': 'zh-CN,zh;q=0.9'
  }, opts.headers || {});
  if (jar && Object.keys(jar).length) headers.Cookie = jfCookieHeader(jar);
  return request(urlStr, {
    method: opts.method || 'GET',
    headers: headers,
    body: opts.body,
    timeoutMs: opts.timeoutMs || 25000
  }).then(function (r) {
    if (jar) jfAbsorbCookies(jar, r.headers);
    jfDebug((opts.method || 'GET') + ' ' + urlStr.slice(0, 80) + ' -> ' + r.status +
      ' len=' + r.body.length + ' challenge=' + /浏览器安全验证/.test(r.body.slice(0, 1000)) +
      ' cookies=' + Object.keys(jar || {}).join(','));
    return r;
  });
}

/** RSW 求解：y = x^(2^t) mod N（Node BigInt 循环模平方，2048bit×40万 ≈ 5.6s）。 */
function rswSolve(Nhex, xhex, t) {
  var N = BigInt('0x' + Nhex);
  var y = BigInt('0x' + xhex);
  var steps = Number(t) | 0;
  for (var i = 0; i < steps; i++) y = (y * y) % N;
  return y.toString(16);
}

/** 取挑战 → 解 RSW → 提交。解题真实耗时若不足 3.5s 则补足（站点校验时差）。
 *  实测坑：解题前必须先 GET / 建立会话（PHPSESSID+browser_pow 配对），否则登录后
 *  首个页面请求会被重新弹质询。 */
function jiaofuSolve(base, jar) {
  var t0 = Date.now();
  return jfRequest(base + '/', {}, jar).then(function () {
    return jfRequest(base + '/res/pow', {}, jar);
  }).then(function (r2) {
    var ch = JSON.parse(r2.body);
    var y = rswSolve(str(ch.N), str(ch.x), ch.t);
    var wait = 3500 - (Date.now() - t0);
    var padded = wait > 0 ? new Promise(function (res) { setTimeout(res, wait); }) : Promise.resolve();
    return padded.then(function () {
      return jfRequest(base + '/res/pow', {
        method: 'POST',
        body: 'y=' + encodeURIComponent(y),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: base + '/' }
      }, jar).then(function (r3) {
        if (!/"success"\s*:\s*true/.test(r3.body)) {
          throw new Error('教父站 PoW 提交被拒：' + r3.body.slice(0, 120));
        }
        return true;
      });
    });
  });
}

/** 过 PoW + 登录，建立会话。凭据来自站点记录（username/password）。
 *  验证有时效（419=已过期）：登录前必解新题，419 再补解一次重试。 */
function jiaofuLogin(site) {
  var base = str(site.url).replace(/\/+$/, '');
  if (!site.username || !site.password) {
    return Promise.reject(new Error('教父站未配置账号密码（站点设置里补上）'));
  }
  var jar = Object.create(null);
  function tryLogin() {
    return jiaofuSolve(base, jar).then(function () {
      return jfRequest(base + '/user/login', {
        method: 'POST',
        body: 'code=&siteid=1&dosubmit=1&cookietime=10506240&username=' + encodeURIComponent(site.username) +
          '&password=' + encodeURIComponent(site.password),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: base + '/user/login' }
      }, jar);
    });
  }
  return tryLogin().then(function (r) {
    if (/"code"\s*:\s*200/.test(r.body)) return r;
    if (/419|浏览器验证已过期/.test(r.body.slice(0, 300))) {
      /* 验证过期：再解一道题，重试一次登录 */
      return tryLogin().then(function (r2) {
        if (!/"code"\s*:\s*200/.test(r2.body)) {
          throw new Error('教父站登录失败（重试后）：' + r2.body.slice(0, 150));
        }
        return r2;
      });
    }
    throw new Error('教父站登录失败：' + r.body.slice(0, 150));
  }).then(function () {
    jiaofuSession = { host: base, jar: jar, at: Date.now() };
    return jar;
  });
}

/** 拿可用会话：缓存 2 小时内复用，否则重新 PoW+登录。
 *  缓存会话也可能被服务端判过期——由调用方在 419/质询时走 jiaofuSolve 或重登。 */
function jiaofuSession_(site) {
  if (jiaofuSession && jiaofuSession.host === str(site.url).replace(/\/+$/, '') &&
      Date.now() - jiaofuSession.at < 2 * 60 * 60 * 1000) {
    return Promise.resolve(jiaofuSession.jar);
  }
  return jiaofuLogin(site);
}

/** 解析 /search 服务端渲染的 _obj.search JSON（l 数组直出磁力 infohash）。 */
/** 从页面脚本里提取完整 JSON 对象：括号配平 + 字符串感知（正则会被值里的 }; 坑）。 */
function extractBalancedJson(body, startIdx) {
  var depth = 0, inStr = false, esc = false;
  for (var i = startIdx; i < body.length; i++) {
    var c = body.charAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return body.slice(startIdx, i + 1);
    }
  }
  return null;
}

function parseJiaofuSearch(body) {
  var idx = body.indexOf('_obj.search=');
  jfDebug('parse: _obj.search at ' + idx);
  if (idx < 0) return null;
  var blob = extractBalancedJson(body, idx + '_obj.search='.length);
  if (!blob) { jfDebug('parse: balanced extract MISS'); return null; }
  jfDebug('parse: blob len=' + blob.length);
  try { return JSON.parse(blob); } catch (e) {
    jfDebug('parse: JSON fail ' + str(e && e.message).slice(0, 120));
    return null;
  }
}

/**
 * 教父站搜索：type=4 直出资源（整包磁力，含体积/做种/时间）。
 * 返回与其他适配器同构的 {ok, siteId, detail, candidates}。
 */
function jiaofuSearch(site, keyword, options) {
  options = options || {};
  var base = str(site.url).replace(/\/+$/, '');
  function fetchSearch(jar) {
    var url = base + '/search?q=' + encodeURIComponent(keyword) + '&type=4&mode=1';
    return jfRequest(url, { headers: { Referer: base + '/' } }, jar).then(function (r) {
      /* 被弹 PoW 质询/验证过期 → 解新题重试；登录态失效 → 重登后重试 */
      if (/浏览器安全验证|浏览器验证已过期/.test(r.body.slice(0, 1200))) {
        return jiaofuSolve(base, jar).then(function () {
          return jfRequest(url, { headers: { Referer: base + '/' } }, jar);
        });
      }
      if (/访问受限|未登录/.test(r.body.slice(0, 1200))) {
        return jiaofuLogin(site).then(function (jar2) {
          return jfRequest(url, { headers: { Referer: base + '/' } }, jar2);
        });
      }
      return r;
    });
  }
  return jiaofuSession_(site).then(fetchSearch).then(function (r) {
    var d = parseJiaofuSearch(r.body);
    if (!d) return { ok: true, siteId: site.id, detail: '搜索页没有可解析的数据块', candidates: [] };
    var l = d.l || {};
    var titles = l.title || [], sizes = l.size || [], mags = l.magnet || [],
        seeds = l.seeds || [], times = l.time || [];
    var candidates = [];
    for (var i = 0; i < titles.length; i++) {
      if (!mags[i]) continue;
      candidates.push({
        title: titles[i] + (sizes[i] ? '（' + sizes[i] + '）' : '') +
          (seeds[i] !== undefined ? ' 做种' + seeds[i] : '') + (times[i] ? ' ' + times[i] : ''),
        url: 'magnet:?xt=urn:btih:' + String(mags[i]).toLowerCase(),
        drive: 'magnet',
        passcode: '',
        source: site.name + '(站点)'
      });
    }
    return {
      ok: true, siteId: site.id,
      detail: '教父站命中 ' + candidates.length + ' 条资源',
      candidates: candidates.slice(0, options.maxCandidates || 8)
    };
  });
}

/* ------------------------------------------------------- 帧影 framehdr.com（仅 115） */
/**
 * 帧影（framehdr.com）：自定义 PHP 站，非苹果 CMS。
 * 未登录详情页显示「登录后可查看」，普通登录用户即可见 115 链接，无需积分。
 * 链路：POST login.php（账号密码）→ search.php?q= 解析 detail.php?id= → 详情页正则提取 115 链接。
 * 用户口径：只用 115 资源，不接光鸭，不考虑积分。
 */
var framehdrSession = null; /* {host, jar, at} */

/* 帧影在家庭宽带被 SNI 阻断（直连 ECONNRESET），须经 mihomo(7890) 代理。
 * node 手写 CONNECT 隧道 + TLS + HTTP/1.1，支持 GET/POST 与 cookie jar，自包含不依赖 cine-fetcher。 */
var FRAMEHDR_PROXY = process.env.CINE_FRAMEHDR_PROXY || 'http://192.168.0.3:7890';

/* 解码 HTTP/1.1 Transfer-Encoding: chunked 的响应体 */
function decodeChunked(buf) {
  var out = [];
  var pos = 0;
  while (pos < buf.length) {
    var nl = buf.indexOf('\r\n', pos);
    if (nl < 0) break;
    var size = parseInt(buf.slice(pos, nl).toString('utf8').split(';')[0].trim(), 16);
    if (isNaN(size) || size === 0) break;
    var start = nl + 2;
    out.push(buf.slice(start, start + size));
    pos = start + size + 2;
  }
  return Buffer.concat(out);
}

function framehdrProxyRequest(urlStr, opts, jar) {
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    var u;
    try { u = new URL(urlStr); } catch (e) { return reject(new Error('URL 无效')); }
    var pu;
    try { pu = new URL(opts.proxy || FRAMEHDR_PROXY); } catch (e) { return reject(new Error('代理地址无效')); }
    var method = opts.method || 'GET';
    var body = opts.body || '';
    var headers = Object.assign({
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Host: u.host,
      Connection: 'close'
    }, opts.headers || {});
    if (jar) {
      var ck = jfCookieHeader(jar);
      if (ck) headers.Cookie = ck;
    }
    if (method === 'POST' && body) headers['Content-Length'] = Buffer.byteLength(body);

    var creq = http.request({
      host: pu.hostname, port: pu.port || 80,
      method: 'CONNECT', path: u.hostname + ':' + (u.port || 443),
      headers: { Host: u.hostname + ':' + (u.port || 443) },
      timeout: opts.timeoutMs || 25000
    });
    creq.on('connect', function (cres, csocket) {
      if (cres.statusCode !== 200) return reject(new Error('代理 CONNECT 失败 ' + cres.statusCode));
      var ts = tls.connect({ socket: csocket, servername: u.hostname, ALPNProtocols: ['http/1.1'] }, function () {
        var head = method + ' ' + (u.pathname + u.search) + ' HTTP/1.1\r\n';
        Object.keys(headers).forEach(function (k) { head += k + ': ' + headers[k] + '\r\n'; });
        head += '\r\n';
        ts.write(head);
        if (method === 'POST' && body) ts.write(body);
      });
      var chunks = [];
      ts.on('data', function (c) { chunks.push(c); });
      ts.on('end', function () {
        var raw = Buffer.concat(chunks);
        var sep = raw.indexOf('\r\n\r\n');
        var headBuf = sep >= 0 ? raw.slice(0, sep) : raw;
        var bodyBuf = sep >= 0 ? raw.slice(sep + 4) : Buffer.alloc(0);
        var hlines = headBuf.toString('utf8').split('\r\n');
        var status = parseInt((hlines[0].split(' ')[1] || '0'), 10);
        var rh = {};
        hlines.slice(1).forEach(function (l) {
          var i = l.indexOf(':');
          if (i > 0) {
            var k = l.slice(0, i).trim().toLowerCase();
            var v = l.slice(i + 1).trim();
            if (k === 'set-cookie') {
              rh['set-cookie'] = rh['set-cookie'] || [];
              rh['set-cookie'].push(v);
            } else rh[k] = v;
          }
        });
        if (/(^|,\s*)chunked($|,)/i.test(rh['transfer-encoding'] || '')) {
          bodyBuf = decodeChunked(bodyBuf);
        }
        var finish = function (buf) {
          if (jar && Array.isArray(rh['set-cookie'])) {
            rh['set-cookie'].forEach(function (line) {
              var pair = line.split(';')[0];
              var eq = pair.indexOf('=');
              if (eq > 0) jar[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
            });
          }
          resolve({ status: status, headers: rh, body: buf.toString('utf8'), finalUrl: urlStr });
        };
        var enc = (rh['content-encoding'] || '').toLowerCase();
        if (enc === 'gzip') zlib.gunzip(bodyBuf, function (e, r) { finish(e ? bodyBuf : r); });
        else if (enc === 'deflate') zlib.inflate(bodyBuf, function (e, r) { finish(e ? bodyBuf : r); });
        else if (enc === 'br') zlib.brotliDecompress(bodyBuf, function (e, r) { finish(e ? bodyBuf : r); });
        else finish(bodyBuf);
      });
      ts.on('error', reject);
    });
    creq.on('error', reject);
    creq.on('timeout', function () { creq.destroy(); reject(new Error('代理请求超时')); });
    creq.end();
  });
}

/* v0.27.45：直连优先 + 代理兜底。
 * 2026-11-21 实测：原逻辑只走 mihomo(7890)，而该代理当前对任何 HTTPS 都拿不到隧道（CONNECT 后
 * TLS 握手失败，返回 502），于是「搜索页正文里一条 detail.php?id= 都没有」→ 报「无详情条目」。
 * 同网段 Windows 直连 framehdr.com 的 TLS 握手是通的，所以改成先直连、正文不像正常页面再走代理，
 * 成功一次就记住这条路，避免每次都先撞坏路由。 */
var framehdrRoute = ''; /* '' 未知 / 'direct' 直连 / 'proxy' 代理 */

function framehdrDirect(urlStr, opts, jar) {
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    var u;
    try { u = new URL(urlStr); } catch (e) { return reject(new Error('URL 无效')); }
    var mod = u.protocol === 'https:' ? https : http;
    var headers = Object.assign({
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Host: u.host,
      Connection: 'close'
    }, opts.headers || {});
    if (jar) {
      var ck = jfCookieHeader(jar);
      if (ck) headers.Cookie = ck;
    }
    if (opts.method === 'POST' && opts.body) headers['Content-Length'] = Buffer.byteLength(opts.body);
    var req = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: opts.method || 'GET',
      headers: headers, timeout: opts.timeoutMs || 25000
    }, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        var bodyBuf = Buffer.concat(chunks);
        var finish = function (buf) {
          if (jar && Array.isArray(res.headers['set-cookie'])) {
            res.headers['set-cookie'].forEach(function (line) {
              var pair = String(line).split(';')[0];
              var eq = pair.indexOf('=');
              if (eq > 0) jar[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
            });
          }
          resolve({ status: res.statusCode, headers: res.headers, body: buf.toString('utf8'), finalUrl: urlStr });
        };
        var enc = str(res.headers['content-encoding']).toLowerCase();
        if (enc === 'gzip') zlib.gunzip(bodyBuf, function (e, r) { finish(e ? bodyBuf : r); });
        else if (enc === 'deflate') zlib.inflate(bodyBuf, function (e, r) { finish(e ? bodyBuf : r); });
        else if (enc === 'br') zlib.brotliDecompress(bodyBuf, function (e, r) { finish(e ? bodyBuf : r); });
        else finish(bodyBuf);
      });
    });
    req.on('timeout', function () { req.destroy(new Error('直连请求超时')); });
    req.on('error', reject);
    if (opts.method === 'POST' && opts.body) req.write(opts.body);
    req.end();
  });
}

/* 按路由顺序取页：2xx 且正文超过 200 字节才算通，否则换另一条；成功后记住路由。 */
function framehdrFetch(urlStr, opts, jar, forceRoute) {
  var order = forceRoute ? [forceRoute]
    : (framehdrRoute ? [framehdrRoute, framehdrRoute === 'direct' ? 'proxy' : 'direct'] : ['direct', 'proxy']);
  function attempt(i, lastErr) {
    if (i >= order.length) {
      return Promise.reject(new Error(lastErr ? lastErr.message : '帧影取页失败'));
    }
    var route = order[i];
    var fn = route === 'direct' ? framehdrDirect : framehdrProxyRequest;
    return fn(urlStr, opts || {}, jar).then(function (r) {
      if (r && r.status && r.status < 400 && str(r.body).length > 200) {
        framehdrRoute = route;
        return r;
      }
      return attempt(i + 1, new Error(route + ' 拿到 HTTP ' + (r && r.status) + ' / 正文 ' + str(r && r.body).length + ' 字节'));
    }).catch(function (e) {
      return attempt(i + 1, e);
    });
  }
  return attempt(0, null);
}

function isFramehdr(site) {
  var host = str(site && site.url).replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
  return /(^|\.)framehdr\.com$/.test(host);
}

function framehdrLogin(site) {
  var base = str(site.url).replace(/\/+$/, '');
  if (!site.username || !site.password) {
    return Promise.reject(new Error('帧影未配置账号或密码（站点设置里补上）'));
  }
  var jar = Object.create(null);
  /* 1) 先用双路由探测登录页（顺便定下这次走直连还是代理）；2) 再用同一条路由提交账号密码 */
  return framehdrFetch(base + '/login.php', {}, jar).then(function () {
    var body = 'login_mode=password' +
      '&username=' + encodeURIComponent(site.username) +
      '&password=' + encodeURIComponent(site.password) +
      '&phone2_d1fef5=&remember_me=on';
    var opts = {
      method: 'POST', body: body,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: base + '/login.php' }
    };
    var fn = framehdrRoute === 'proxy' ? framehdrProxyRequest : framehdrDirect;
    return fn(base + '/login.php', opts, jar);
  }).then(function (r) {
    if (/_hasPhpError\s*=\s*true/.test(r.body)) {
      var m = /(\d+)\s*次/.exec(r.body);
      throw new Error('帧影登录失败：账号或密码不对' + (m ? '（还可尝试 ' + m[1] + ' 次）' : ''));
    }
    if (r.status >= 400) throw new Error('帧影登录失败：登录接口返回 HTTP ' + r.status);
    /* 帧影登录成功的唯一硬标志：拿到 wangpan_session 会话 Cookie */
    if (!jar['wangpan_session']) {
      throw new Error('帧影登录没拿到会话 Cookie（账号密码可能不对，或站点登录页改了）');
    }
    framehdrSession = { host: base, jar: jar, at: Date.now() };
    return jar;
  });
}

function framehdrSession_(site) {
  if (framehdrSession && framehdrSession.host === str(site.url).replace(/\/+$/, '') &&
      Date.now() - framehdrSession.at < 2 * 60 * 60 * 1000) {
    return Promise.resolve(framehdrSession.jar);
  }
  return framehdrLogin(site);
}

/** 从详情页 HTML 提取 115 / 磁力 / ed2k 链接（115 含提取码）；不接光鸭。 */
function parseFramehdr115(html, site) {
  var out = [];
  var seen = Object.create(null);
  var hm = /<h1[^>]*>([\s\S]{2,60}?)<\/h1>/.exec(html);
  var workTitle = hm ? hm[1].replace(/<[^>]+>/g, '').trim() : '帧影资源';
  function push(url, drive, passcode) {
    if (seen[url]) return;
    seen[url] = true;
    out.push({ title: workTitle, url: url, drive: drive, passcode: passcode || '', source: site.name + '(站点)' });
  }
  var m;
  /* 1) 115 链接（含提取码） */
  var re115 = /https?:\/\/(?:115cdn\.com|115\.com)\/s\/[a-zA-Z0-9]+(?:\?password=[a-zA-Z0-9]{4})?/gi;
  while ((m = re115.exec(html))) {
    var url = m[0], pc = '';
    var pm = /[?&]password=([a-zA-Z0-9]{4})/.exec(url);
    if (pm) pc = pm[1];
    if (!pc) {
      var around = html.slice(Math.max(0, m.index - 60), m.index + url.length + 60);
      var am = /(?:访问码|提取码|password)[：:\s]*([0-9a-zA-Z]{4})/i.exec(around);
      if (am) pc = am[1];
    }
    push(url, '115', pc);
  }
  /* 2) 磁力链接 */
  var reMag = /magnet:\?[^\s"'<>]+/gi;
  while ((m = reMag.exec(html))) push(m[0], 'magnet', '');
  /* 帧影 ed2k 关闭（2026-11-19 用户拍板：仅帧影 ed2k 不接，其他站点 ed2k 保留），此处不提取 */
  return out;
}

/* 调用帧影购买接口揭示单个链接；返回 {success,url,password} */
function framehdrPurchase(base, jar, csrf, linkId, referer) {
  var body = 'link_id=' + linkId + '&csrf_token=' + encodeURIComponent(csrf);
  return framehdrProxyRequest(base + '/api/purchase_link.php', {
    method: 'POST', body: body,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Requested-With': 'XMLHttpRequest', Referer: referer
    }
  }, jar).then(function (r) {
    try { return JSON.parse(r.body); } catch (e) { return { success: false, message: '返回解析失败' }; }
  }).catch(function () { return { success: false, message: '请求异常' }; });
}

/* 按揭示后的真实 URL 判定网盘类型与提取码；光鸭标记为 guangya 供上层跳过 */
function framehdrClassify(url) {
  if (/115cdn\.com|115\.com/i.test(url)) {
    return { drive: '115', passcode: (url.match(/[?&]password=([a-zA-Z0-9]{4})/) || [])[1] || '' };
  }
  if (/^magnet:/i.test(url)) return { drive: 'magnet', passcode: '' };
  if (/^ed2k:/i.test(url)) return { drive: 'ed2k', passcode: '' };
  if (/guangyapan/i.test(url)) return { drive: 'guangya', passcode: '' };
  return { drive: 'other', passcode: '' };
}

/* HTML 实体解码（帧影按钮参数被 &quot; 等包裹） */
function framehdrDeent(s) {
  return str(s).replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}
/* 清理转义斜杠与 URL 尾部残留的 # ? & = */
function framehdrCleanUrl(u) {
  return str(u).replace(/\\\//g, '/').replace(/[#?&=]+$/, '');
}
/* 作品标题：取 h1 内第一个标签前文本，优先含关键词、排除站点品牌名 */
function framehdrTitle(html, keyword) {
  var hs = [...html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/g)];
  var cand = [];
  hs.forEach(function (x) {
    var tm = /^\s*([^<]+?)\s*</.exec(x[1]);
    if (tm && tm[1]) cand.push(tm[1].trim());
  });
  var hit = cand.find(function (t) { return keyword && t.indexOf(keyword) >= 0; });
  if (hit) return hit;
  var nb = cand.find(function (t) { return !/FRAMEHDR|帧影/.test(t); });
  return nb || cand[0] || keyword;
}
/* 解析单个 download-link：已购 copyToClipboard 直接取；未购 purchaseLink 标记待买 */
function parseFramehdrItem(raw) {
  var t = framehdrDeent(raw);
  var m = t.match(/copyToClipboard\(\s*"([^"]+)"\s*,\s*"([^"]*)"\s*,\s*[^,]+,\s*"([^"]+)"\s*\)/);
  if (m) return { kind: 'copy', url: framehdrCleanUrl(m[1]), password: m[2], disk: m[3] };
  m = t.match(/purchaseLink\((\d+),\s*(\d+)\)/);
  if (m) return { kind: 'buy', linkId: m[1], points: m[2] };
  return null;
}

function framehdrSearch(site, keyword, options) {
  options = options || {};
  var base = str(site.url).replace(/\/+$/, '');
  var maxCandidates = options.maxCandidates || 8;
  var loginJar;
  return framehdrSession_(site).then(function (jar) {
    loginJar = jar;
    return framehdrFetch(base + '/search.php?q=' + encodeURIComponent(keyword),
      { headers: { Referer: base + '/' } }, jar);
  }).then(function (r) {
    var ids = [];
    var seen = Object.create(null);
    var re = /detail\.php\?id=(\d+)/g, m;
    while ((m = re.exec(r.body))) {
      if (!seen[m[1]]) { seen[m[1]] = true; ids.push(m[1]); }
    }
    ids = ids.slice(0, options.maxDetails || 3);
    if (!ids.length) {
      /* v0.27.45：不再只说「无详情条目」——把 HTTP 状态、正文大小、走的哪条路由一起报出来，
       * 代理 502 / 登录页 / 人机验证 一眼可辨。 */
      var why = 'HTTP ' + (r && r.status) + '，正文 ' + str(r && r.body).length + ' 字节，走 ' + (framehdrRoute || '未知');
      if (r && r.status >= 400) why = '站点返回 HTTP ' + r.status + '（走 ' + (framehdrRoute || '未知') + '）';
      else if (/登录后可查看|login\.php/.test(str(r && r.body))) why = '站点给了登录页（登录态没生效，走 ' + (framehdrRoute || '未知') + '）';
      return { ok: true, siteId: site.id, detail: '帧影搜索没解析到条目（' + why + '）', candidates: [] };
    }
    var acc = { ok: true, siteId: site.id, detail: '', candidates: [] };
    var direct = 0, skipped = 0, noPoints = 0;
    /* v0.23.5（WorkBuddy 裁决）：帧影 ed2k 块丢弃时留审计，便于区分「被过滤」与「没搜到」 */
    function dropEd2k(title, why) {
      skipped++;
      if (typeof options.onDrop === 'function') {
        try { options.onDrop({ site: site.name, siteId: site.id, title: title || keyword, reason: why || 'ed2k' }); } catch (e) {}
      }
    }
    /* 逐个详情页：精确解析网盘块、跳过光鸭；115 / 磁力 直取，需要积分的一律不买（用户口径） */
    return ids.reduce(function (chain, id) {
      if (acc.candidates.length >= maxCandidates) return chain;
      var detailUrl = base + '/detail.php?id=' + id;
      return chain.then(function () {
        /* 直连/代理双路由取详情；若拿到「登录后可查看」说明 2 小时会话提前失效，重登一次再取 */
        return framehdrFetch(detailUrl, { headers: { Referer: r.finalUrl } }, loginJar).then(function (dr) {
          if (!/登录后可查看/.test(framehdrDeent(dr.body))) return dr;
          return framehdrLogin(site).then(function (jar2) {
            loginJar = jar2;
            return framehdrFetch(detailUrl, { headers: { Referer: r.finalUrl } }, loginJar);
          });
        });
      }).then(function (dr) {
        var html = framehdrDeent(dr.body);
        var workTitle = framehdrTitle(html, keyword);
        var pos = [];
        var bre = /class="disk-content[^"]*"[^>]*?data-disk="([^"]+)"/g, bm;
        while ((bm = bre.exec(html))) pos.push({ disk: bm[1], at: bm.index });
        return pos.reduce(function (pc, p, i) {
          if (acc.candidates.length >= maxCandidates) return pc;
          if (/光鸭/.test(p.disk)) return pc; /* 光鸭不接、不花积分 */
          if (/ed2k/i.test(p.disk)) { dropEd2k(workTitle, 'ed2k-block'); return pc; } /* 帧影 ed2k 关闭（2026-11-19 用户拍板：88 积分/条、账号仅 4 分），整块跳过、不买 */
          var end = i + 1 < pos.length ? pos[i + 1].at : html.length;
          var blk = html.slice(p.at, end);
          var items = blk.split('download-link" data-link-id').slice(1);
          return items.reduce(function (ic, it) {
            if (acc.candidates.length >= maxCandidates) return ic;
            var pr = parseFramehdrItem(it);
            var ep = (it.match(/link-description">([^<]*)/) || [])[1] || '';
            function pushFrom(url, pwd) {
              var cl = framehdrClassify(url);
              if (cl.drive === 'ed2k') { dropEd2k(workTitle, 'ed2k-link'); return false; } /* 帧影 ed2k 关闭 */
              if (cl.drive === 'guangya' || cl.drive === 'other') { skipped++; return false; }
              acc.candidates.push({
                title: workTitle, url: url, drive: cl.drive,
                passcode: pwd || cl.passcode || '', source: site.name + '(站点)', episode: ep.trim()
              });
              return true;
            }
            if (pr && pr.kind === 'copy') {
              if (pushFrom(pr.url, pr.password)) direct++;
              return ic;
            }
            /* v0.27.46：帧影不花积分——需要积分才能揭示的链接一律跳过，不调购买接口 */
            if (pr && pr.kind === 'buy') { noPoints++; return ic; }
            /* v0.27.46：块里没有按钮参数、直接写着 magnet / 115 明文时也抓（所有能看到的磁力都要） */
            var raws = (str(it).match(/magnet:\?xt=urn:btih:[^\s"'<>]+/gi) || [])
              .concat(str(it).match(/https?:\/\/(?:115cdn\.com|115\.com)\/s\/[a-zA-Z0-9]+/gi) || []);
            raws.forEach(function (u) { if (pushFrom(framehdrCleanUrl(u), '')) direct++; });
            return ic;
          }, Promise.resolve());
        }, Promise.resolve());
      }).catch(function () { return; });
    }, Promise.resolve()).then(function () {
      acc.detail = '帧影取到 ' + direct + ' 条（直取 ' + direct + '，需积分跳过 ' + noPoints +
        '，其它盘跳过 ' + skipped + '）';
      return acc;
    });
  });
}

/* ------------------------------------------------------- 通用站点兜底（v1 保留） */

var PAN_PATTERNS = [
  { re: /https?:\/\/pan\.quark\.cn\/s\/[a-z0-9]+(?:\?pwd=[a-z0-9]+)?/gi, brand: 'quark' },
  { re: /https?:\/\/(?:www\.)?(?:115|115cdn)\.com\/s\/[a-z0-9]+(?:\/?[^"'<\s]*)?/gi, brand: '115' },
  { re: /magnet:\?xt=urn:btih:[a-z0-9]{16,}/gi, brand: 'magnet' },
  { re: /ed2k:\/\/[^\s"'<>]+/gi, brand: 'ed2k' }
];

function extractLinks(html) {
  var out = [];
  var seen = Object.create(null);
  PAN_PATTERNS.forEach(function (p) {
    var m;
    p.re.lastIndex = 0;
    while ((m = p.re.exec(html))) {
      var url = m[0].replace(/[）)，。；;'"]+$/, '');
      if (seen[url]) continue;
      seen[url] = true;
      out.push({ url: url, brand: p.brand });
    }
  });
  return out;
}

function extractMoviePages(html, baseUrl) {
  var out = [];
  var seen = Object.create(null);
  var re = /href="(\/(?:movies|movie|subject|tv)\/(\d+)\/?[^"]*)"[^>]*>([^<]{2,80})</g;
  var m;
  while ((m = re.exec(html))) {
    var path = m[1];
    if (seen[path]) continue;
    seen[path] = true;
    out.push({ path: path, url: baseUrl + path, title: m[3].trim() });
  }
  return out;
}

/**
 * 苹果 CMS（maccms）盘联模板适配器（2026-11-19）
 * 真实结构（蜗牛 wn4k.com 实测）：
 *   搜索：GET /index.php/ajax/suggest?mid=1&wd=关键词 → JSON {code:1,list:[{id,name}]}
 *   详情：GET /voddetail/<id>/，资源在 .pan-link-item：
 *        游客 = is-locked，meta 显示 https://******（登录后可见）
 *        登录（带 Cookie）= 真实链接写在 .pan-link-meta
 * 返回 {ok,siteId,detail,candidates,locked}；不像 maccms 时返回 {fallback:true} 交回通用兜底。
 */
function isMaccms(site) {
  return /(^|\.)wn4k\.com$/i.test(str(site && site.url).replace(/^https?:\/\//, '').replace(/\/.*$/, ''));
}
function maccmsPage(urlStr, site, fetcherUrl) {
  var headers = {};
  if (site.cookie) headers.Cookie = site.cookie;
  return request(urlStr, { headers: headers }).catch(function () {
    if (fetcherUrl === null) throw new Error('直连失败');
    return fetcherFetch(urlStr, fetcherUrl);
  });
}
function parseMaccmsDetail(html, siteName) {
  var candidates = [];
  var lockedCount = 0;
  var groupTitles = html.match(/pan-group-title">([^<]*)/g) || [];
  var groups = groupTitles.map(function (g) { return g.split('">')[1].trim(); });
  var items = html.match(/<div class="pan-link-item[\s\S]*?<\/div><\/div>/g) || [];
  items.forEach(function (block, idx) {
    var tm = block.match(/pan-link-title">([^<]*)/);
    var mm = block.match(/pan-link-meta">([^<]*)/);
    var title = tm ? tm[1].trim() : '';
    var meta = mm ? mm[1].trim() : '';
    var locked = /is-locked/.test(block) || /\*{4,}/.test(meta);
    if (locked) { lockedCount++; return; }
    var link = meta.match(/ed2k:\/\/[^\s（）"'<>]+|magnet:\?xt=urn:btih:[a-z0-9]+|https?:\/\/[^\s（）"'<>]+/i);
    if (!link) return;
    var url = link[0];
    var extracted = extractLinks(url)[0];
    var drive = (extracted && extracted.brand) || brandOfDomain(url) || 'unknown';
    /* 帧影以外站点的 ed2k 全部保留（2026-11-19 用户修正：只关帧影 ed2k） */
    candidates.push({
      title: title, url: url, drive: drive,
      source: siteName + '(maccms)', passcode: '',
      group: groups[idx] || ''
    });
  });
  return { candidates: candidates, lockedCount: lockedCount };
}
function maccmsSearch(site, keyword, options) {
  options = options || {};
  var base = str(site.url).replace(/\/+$/, '');
  var fetcherUrl = options.fetcherUrl !== undefined ? options.fetcherUrl : DEFAULT_FETCHER;
  var sugUrl = base + '/index.php/ajax/suggest?mid=1&wd=' + encodeURIComponent(keyword) + '&limit=10';
  return maccmsPage(sugUrl, site, fetcherUrl).then(function (r) {
    var data;
    try { data = JSON.parse(r.body); } catch (e) { return { fallback: true }; }
    if (!data || data.code !== 1 || !Array.isArray(data.list) || data.list.length === 0) {
      return { fallback: true };
    }
    var ids = data.list.slice(0, 3).map(function (x) { return x.id; });
    return ids.reduce(function (chain, id) {
      return chain.then(function (acc) {
        return maccmsPage(base + '/voddetail/' + id + '/', site, fetcherUrl).then(function (dr) {
          var parsed = parseMaccmsDetail(dr.body, site.name);
          parsed.candidates.forEach(function (c) { acc.candidates.push(c); });
          acc.locked += parsed.lockedCount;
          return acc;
        }).catch(function () { return acc; });
      });
    }, Promise.resolve({ ok: true, siteId: site.id, candidates: [], locked: 0 })).then(function (acc) {
      var seen = Object.create(null);
      acc.candidates = acc.candidates.filter(function (c) {
        if (seen[c.url]) return false; seen[c.url] = true; return true;
      });
      acc.detail = 'maccms 解析 ' + acc.candidates.length + ' 条可用链接' +
        (acc.locked ? '；另有 ' + acc.locked + ' 条需登录（请在该站填 Cookie）' : '');
      acc.needLogin = acc.candidates.length === 0 && acc.locked > 0;
      return acc;
    });
  });
}

/* ------------------------------------------------------- 站点特征判定（给出可操作的失败原因） */
function siteHost(site) {
  return str(site && site.url).replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
}
function isJying(site) { return /(^|\.)jying\.top$/.test(siteHost(site)); }
function isWoniu(site) { return /(^|\.)wn4k\.com$/.test(siteHost(site)); }

/* ------------------------------------------------------- SOPT / sobt 系（POST 搜索） */
/* 2026-11-21 实测：sobt22.top 的搜索不是 GET /search?q=，而是 POST / 表单 q=关键词，
 * 结果页 .search-item 只有标题与详情链接，磁力在 /doc/xxxx.html 详情页里。
 * 旧通用兜底打 GET /search 得 404，永远「没解析到条目」。 */
function isSobt(site) {
  var host = str(site && site.url).replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
  return /(^|\.)(sobt22\.top|sobt5\.com|sobt\.me|sobt\.app)$/.test(host);
}
function sobtSearch(site, keyword) {
  var base = str(site.url).replace(/\/+$/, '');
  var form = 'q=' + encodeURIComponent(keyword);
  var headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    'Content-Length': Buffer.byteLength(form)
  };
  if (site.cookie) headers.Cookie = site.cookie;
  return request(base + '/', { method: 'POST', body: form, headers: headers }).then(function (r) {
    if (looksCloudflare(r.status, r.body)) {
      return { ok: false, blocked: 'cloudflare', siteId: site.id,
        detail: '站点人机验证拦截（HTTP ' + r.status + '）' };
    }
    var blocks = r.body.match(/<div class="search-item">[\s\S]*?<\/div><\/div>/g) || [];
    var pages = [];
    blocks.forEach(function (b) {
      var m = b.match(/<h3><a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
      if (!m) return;
      var title = decodeEntities(m[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      var href = /^https?:\/\//i.test(m[1]) ? m[1] : base + m[1];
      if (title && pages.length < 3) pages.push({ title: title, url: href });
    });
    if (!pages.length) {
      return { ok: false, siteId: site.id, detail: '搜索页没解析到条目（POST / q=' + keyword + '）' };
    }
    return pages.reduce(function (chain, pg) {
      return chain.then(function (acc) {
        return request(pg.url, { headers: site.cookie ? { Cookie: site.cookie } : {} }).then(function (dr) {
          if (looksCloudflare(dr.status, dr.body)) return acc;
          var links = extractLinks(decodeEntities(dr.body)).slice(0, 6);
          links.forEach(function (l, i) {
            acc.candidates.push({
              title: pg.title + (links.length > 1 ? ' #' + (i + 1) : ''),
              url: l.url, drive: l.brand,
              source: site.name + '(SOPT)', passcode: ''
            });
          });
          acc.detail += (acc.detail ? '，' : '') + pg.title + ' 提取 ' + links.length + ' 链';
          return acc;
        }).catch(function () { return acc; });
      });
    }, Promise.resolve({ ok: true, siteId: site.id, candidates: [], detail: '' })).then(function (acc) {
      acc.detail = 'SOPT 搜索 ' + pages.length + ' 部：' + acc.detail;
      return acc;
    });
  });
}

/* ------------------------------------------------------- 蜗牛自动登录（maccms 原生登录） */
/* 2026-11-21 实测：蜗牛登录页是 /index.php/user/login.html，表单 user_name + user_pwd，
 * 成功返回 {"code":1,"msg":"登录成功"} 并下发 user_id/user_name/group_id/user_check 等 Cookie。
 * 因此「有账号密码」就不该让 Cookie 过期变成死站——搜索前发现 Cookie 失效（needLogin）
 * 就自动登录换一份新 Cookie，并把新 Cookie 带回给上层回写站点配置。 */
function absorbSetCookie(headers) {
  var jar = {};
  var sc = headers && headers['set-cookie'];
  if (!Array.isArray(sc)) return jar;
  sc.forEach(function (line) {
    var pair = str(line).split(';')[0];
    var i = pair.indexOf('=');
    if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  });
  return jar;
}
function woniuLogin(site) {
  var base = str(site.url).replace(/\/+$/, '');
  if (!site.username || !site.password) {
    return Promise.reject(new Error('蜗牛未配置账号密码（站点设置里补上）'));
  }
  var body = 'user_name=' + encodeURIComponent(site.username) + '&user_pwd=' + encodeURIComponent(site.password);
  return request(base + '/index.php/user/login.html', {
    method: 'POST', body: body, timeoutMs: 20000,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: base + '/index.php/user/login.html' }
  }).then(function (r) {
    var j = null;
    try { j = JSON.parse(r.body); } catch (e) {}
    if (!j || Number(j.code) !== 1) {
      throw new Error('蜗牛登录失败：' + str((j && j.msg) || r.body).slice(0, 120));
    }
    var jar = absorbSetCookie(r.headers);
    var cookie = Object.keys(jar).map(function (k) { return k + '=' + jar[k]; }).join('; ');
    if (!str(cookie)) throw new Error('蜗牛登录成功但没拿到 Cookie');
    return cookie;
  });
}
/** 用「现有 Cookie → 失效则自动登录重试」的顺序搜蜗牛；
 *  返回结果带 cookie 字段时表示换过新 Cookie，由 server.js 回写站点配置。 */
function woniuSearch(site, keyword, options) {
  function attempt(cookie, refreshed) {
    var s = Object.assign({}, site, { cookie: cookie || '' });
    return maccmsSearch(s, keyword, options).then(function (r) {
      if (refreshed && r) r.cookie = cookie;
      return r;
    });
  }
  var hasCookie = !!str(site.cookie);
  if (!hasCookie) {
    return attempt('', false).then(function (r0) {
      /* 没 Cookie 时先直搜一次；拿不到可用链就自动登录 */
      if (r0 && (r0.candidates || []).length) return r0;
      return woniuLogin(site).then(function (ck) { return attempt(ck, true); });
    });
  }
  return attempt(site.cookie, false).then(function (r) {
    if (r && ((r.candidates || []).length || !r.needLogin)) return r;
    /* Cookie 过期：自动登录换新 Cookie 后重试一次 */
    return woniuLogin(site).then(function (ck) { return attempt(ck, true); }).then(function (r2) {
      if (r2 && r && !(r2.candidates || []).length && r.detail) r2.detail = r2.detail || r.detail;
      return r2;
    }).catch(function (e) {
      if (r) r.detail = str(r.detail) + '；自动登录失败：' + str(e && e.message || e);
      return r;
    });
  });
}

/* ------------------------------------------------------- 聚影（jying.top · Vue SPA + JSON API） */
/* 2026-11-21 逆向结论（全部服务端 JSON，不依赖浏览器）：
 *   1) GET  /api/csrf/                        → 下发 csrftoken Cookie
 *   2) POST /api/app/login/  {username,password} + X-CSRFToken → {token}
 *   3) GET  /api/app/movies/?q=关键词         → {results:[{id,title,year,...}]}
 *   4) GET  /api/app/movie/{id}/resources/    → {resources:[{id,resource_type,access_ticket,...}]}
 *      资源列表里 share_link 是空的（link_exposed 只表示可见），真实链接要再换：
 *   5) POST /api/app/resource/{id}/access/  {access_ticket} → {target, access_code}
 *   resource_type：115 / MagnetLink / ed2k / quark 等（阿里已于 2026-12-15 撤除）。
 * 账号密码登录换取 Bearer token，进程内缓存 6 小时。 */
var JY_TYPE_DRIVE = { '115': '115', 'magnetlink': 'magnet', 'magnet': 'magnet', 'ed2k': 'ed2k',
  'quark': 'quark' };
var jySession = { host: '', token: '', jar: null, at: 0 };

function jyJsonRequest(urlStr, opts, jar) {
  opts = opts || {};
  var headers = Object.assign({ 'Accept': 'application/json' }, opts.headers || {});
  var cookie = Object.keys(jar || {}).map(function (k) { return k + '=' + jar[k]; }).join('; ');
  if (cookie) headers.Cookie = cookie;
  return request(urlStr, {
    method: opts.method || 'GET', headers: headers, body: opts.body, timeoutMs: opts.timeoutMs || 20000
  }).then(function (r) {
    var setc = absorbSetCookie(r.headers);
    Object.keys(setc).forEach(function (k) { if (setc[k]) jar[k] = setc[k]; });
    return r;
  });
}
function jyingLogin(site) {
  var base = str(site.url).replace(/\/+$/, '');
  if (!site.username || !site.password) {
    return Promise.reject(new Error('聚影未配置账号密码（站点设置里补上）'));
  }
  var jar = {};
  return jyJsonRequest(base + '/api/csrf/', {}, jar).then(function () {
    var csrf = jar.csrftoken || '';
    return jyJsonRequest(base + '/api/app/login/', {
      method: 'POST',
      body: JSON.stringify({ username: site.username, password: site.password }),
      headers: {
        'Content-Type': 'application/json',
        'X-CSRFToken': csrf,
        'X-Requested-With': 'XMLHttpRequest',
        Referer: base + '/login'
      }
    }, jar);
  }).then(function (r) {
    var j = null;
    try { j = JSON.parse(r.body); } catch (e) {}
    if (!j || !j.token) throw new Error('聚影登录失败：' + str((j && j.message) || r.body).slice(0, 120));
    jySession = { host: base, token: j.token, jar: jar, at: Date.now() };
    return jySession;
  });
}
function jyingSessionFor(site) {
  var base = str(site.url).replace(/\/+$/, '');
  if (jySession.host === base && jySession.token && Date.now() - jySession.at < 6 * 3600 * 1000) {
    return Promise.resolve(jySession);
  }
  return jyingLogin(site);
}
function jyingSearch(site, keyword) {
  var base = str(site.url).replace(/\/+$/, '');
  var out = { ok: true, siteId: site.id, candidates: [], detail: '' };
  return jyingSessionFor(site).then(function (sess) {
    function apiGet(path) {
      return jyJsonRequest(base + path, { headers: { Authorization: 'Bearer ' + sess.token } }, sess.jar)
        .then(function (r) {
          var j = null;
          try { j = JSON.parse(r.body); } catch (e) {}
          if (!j || j.status === 'error') throw new Error(str((j && j.message) || ('HTTP ' + r.status)));
          return j;
        });
    }
    return apiGet('/api/app/movies/?q=' + encodeURIComponent(keyword) + '&page_size=12').then(function (j) {
      var movies = (j.results || []).filter(function (m) { return m && m.id; }).slice(0, 3);
      out.detail = '聚影搜索 ' + movies.length + ' 部';
      return movies.reduce(function (chain, m) {
        return chain.then(function () {
          return apiGet('/api/app/movie/' + m.id + '/resources/?page_size=60').then(function (rj) {
            var list = (rj.resources || []).filter(function (x) {
              var t = String(x && x.resource_type || '').toLowerCase();
              return !!JY_TYPE_DRIVE[t];
            }).slice(0, 12);
            return list.reduce(function (c2, x) {
              return c2.then(function () {
                var type = String(x.resource_type || '').toLowerCase();
                return jyJsonRequest(base + '/api/app/resource/' + x.id + '/access/', {
                  method: 'POST',
                  body: JSON.stringify({ access_ticket: x.access_ticket || '' }),
                  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sess.token,
                    'X-Requested-With': 'XMLHttpRequest' }
                }, sess.jar).then(function (r) {
                  var aj = null;
                  try { aj = JSON.parse(r.body); } catch (e) {}
                  var target = aj && aj.status === 'success' ? str(aj.target) : '';
                  if (!target) return;
                  out.candidates.push({
                    title: str(x.title) || str(m.title),
                    url: target,
                    drive: JY_TYPE_DRIVE[type],
                    source: '聚影',
                    passcode: str(aj.access_code || x.extraction_code || x.access_code || ''),
                    resolution: str(x.resolution || '')
                  });
                }).catch(function () {});
              });
            }, Promise.resolve());
          }).catch(function () {});
        });
      }, Promise.resolve()).then(function () {
        out.detail += '，取到 ' + out.candidates.length + ' 条可转存链接';
        return out;
      });
    });
  }).catch(function (e) {
    return { ok: false, siteId: site.id, error: str(e && e.message || e) };
  });
}

/**
 * 站点搜索总入口。返回
 * {ok, siteId, detail, candidates:[{title,url,drive,passcode,source}], blocked?, error?}
 */
function searchSiteByAdapter(site, keyword, options) {
  options = options || {};
  var base = str(site.url).replace(/\/+$/, '');
  if (!base) return Promise.resolve({ ok: false, error: '站点 URL 未配置' });

  if (isSeedog(site)) {
    return seedogSearch(site, keyword, options.fetcherUrl)
      .catch(function (e) {
        return { ok: false, siteId: site.id, error: str(e && e.message || e) };
      });
  }
  if (isJiaofu(site)) {
    return jiaofuSearch(site, keyword, options)
      .catch(function (e) {
        return { ok: false, siteId: site.id, error: str(e && e.message || e) };
      });
  }

  if (isJying(site)) {
    return jyingSearch(site, keyword)
      .catch(function (e) {
        return { ok: false, siteId: site.id, error: str(e && e.message || e) };
      });
  }
  if (isWoniu(site)) {
    return woniuSearch(site, keyword, options)
      .catch(function (e) {
        return { ok: false, siteId: site.id, error: str(e && e.message || e) };
      });
  }
  if (isFramehdr(site) && !str(site.password)) {
    return Promise.resolve({ ok: false, siteId: site.id,
      detail: '帧影需要账号登录才能揭示资源，当前没填密码；请在该站填账号 + 密码后重试' });
  }
  if (isFramehdr(site)) {
    return framehdrSearch(site, keyword, options)
      .catch(function (e) {
        return { ok: false, siteId: site.id, error: str(e && e.message || e) };
      });
  }
  if (isSobt(site)) {
    return sobtSearch(site, keyword)
      .catch(function (e) {
        return { ok: false, siteId: site.id, error: str(e && e.message || e) };
      });
  }
  /* 先试苹果 CMS 盘联适配器（suggest 接口）；不像 maccms 再回退通用解析 */
  if (isMaccms(site) || true) {
    return maccmsSearch(site, keyword, options).then(function (mres) {
      if (mres && mres.fallback) return genericSearch(site, keyword, options);
      return mres;
    }).catch(function () { return genericSearch(site, keyword, options); });
  }
  return genericSearch(site, keyword, options);
}

/* ------------------------------------------------- 资源口径：只认 115 / 磁力 / 电驴 / 夸克
 * v0.27.47（Libin 口径）：所有资源站都不再看 115、磁力、夸克之外的资源。
 * v0.31.0（Libin 2026-12-14 口径）：电驴（ed2k）升为一等通道，与磁力同级；
 * 阿里 / 百度 / 光鸭之类仍旧全部剔掉，detail 里留一行「剔除了几条」，免得误以为站点没解析到东西。 */
var ALLOWED_DRIVES = { '115': 1, magnet: 1, 'ed2k': 1, quark: 1 };
function normalizeSiteDrive(c) {
  var d = str(c && (c.drive || c.brand)).toLowerCase().trim();
  if (ALLOWED_DRIVES[d]) return d;
  if (/^115/.test(d)) return '115';
  if (/magnet/.test(d)) return 'magnet';
  if (/ed2k/.test(d)) return 'ed2k';
  if (/quark/.test(d)) return 'quark';
  var u = str(c && c.url);
  if (/^magnet:/i.test(u)) return 'magnet';
  if (/^ed2k:\/\//i.test(u)) return 'ed2k';
  if (/^https?:\/\/(?:www\.)?(?:115|115cdn)\.com\/s\//i.test(u)) return '115';
  if (/^https?:\/\/pan\.quark\.cn\/s\//i.test(u)) return 'quark';
  return '';
}
function searchSite(site, keyword, options) {
  return searchSiteByAdapter(site, keyword, options).then(function (res) {
    if (!res || !Array.isArray(res.candidates)) return res;
    var dropped = 0;
    res.candidates = res.candidates.filter(function (c) {
      var d = normalizeSiteDrive(c);
      if (!d) { dropped++; return false; }
      c.drive = d;
      return true;
    });
    if (dropped) {
      res.detail = str(res.detail || '') + '（已剔除非 115/磁力/夸克 ' + dropped + ' 条）';
      res.droppedDrives = dropped;
    }
    return res;
  });
}

/* 通用站点兜底（原 /search 路径解析） */
function genericSearch(site, keyword, options) {
  options = options || {};
  var base = str(site.url).replace(/\/+$/, '');
  var headers = {};
  if (site.cookie) headers.Cookie = site.cookie;
  function via(relay) {
    var paths = ['/search?keyword=' + encodeURIComponent(keyword), '/search?q=' + encodeURIComponent(keyword)];
    return paths.reduce(function (chain, p) {
      return chain.then(function (prev) {
        if (prev && prev.ok) return prev;
        var fetcher = relay
          ? fetcherFetch(base + p, options.fetcherUrl)
          : request(base + p, { headers: headers }).then(function (r) { return { status: r.status, body: r.body, finalUrl: r.finalUrl }; });
        return fetcher.then(function (r) {
          if (looksCloudflare(r.status, r.body)) {
            if (!relay && options.fetcherUrl) return via(true); /* 换中继再试 */
            return { ok: false, blocked: 'cloudflare', siteId: site.id,
              detail: '站点人机验证拦截（HTTP ' + r.status + '）' };
          }
          var pages = extractMoviePages(r.body, base);
          if (!pages.length) return { ok: false, siteId: site.id, detail: '搜索页没解析到条目（' + p + '）' };
          return pages.slice(0, 2).reduce(function (c2, pg) {
            return c2.then(function (acc) {
              var f2 = relay
                ? fetcherFetch(pg.url, options.fetcherUrl)
                : request(pg.url, { headers: headers }).then(function (r2) { return { status: r2.status, body: r2.body }; });
              return f2.then(function (r2) {
                if (looksCloudflare(r2.status, r2.body)) return acc;
                var links = extractLinks(decodeEntities(r2.body));
                links.forEach(function (l) {
                  acc.candidates.push({
                    title: pg.title, url: l.url, drive: l.brand,
                    source: site.name + '(站点)', passcode: ''
                  });
                });
                acc.detail += '，详情页 ' + pg.title + ' 提取 ' + links.length + ' 链';
                return acc;
              }).catch(function () { return acc; });
            });
          }, Promise.resolve({ ok: true, siteId: site.id, detail: '解析详情页', candidates: [] }));
        }).catch(function (e) {
          if (!relay && options.fetcherUrl) return via(true);
          return { ok: false, siteId: site.id, error: str(e && e.message || e) };
        });
      });
    }, Promise.resolve(null));
  }
  return via(false);
}

module.exports = {
  VERSION: VERSION,
  DEFAULT_FETCHER: DEFAULT_FETCHER,
  normalizeSite: normalizeSite,
  publicSite: publicSite,
  searchSite: searchSite,
  isSeedog: isSeedog,
  isJiaofu: isJiaofu,
  jiaofuSearch: jiaofuSearch,
  jiaofuLogin: jiaofuLogin,
  rswSolve: rswSolve,
  seedogSearch: seedogSearch,
  resolveSeedogLink: resolveSeedogLink,
  extractLinks: extractLinks,
  extractMoviePages: extractMoviePages,
  looksCloudflare: looksCloudflare,
  isMaccms: isMaccms,
  maccmsSearch: maccmsSearch,
  parseMaccmsDetail: parseMaccmsDetail,
  isWoniu: isWoniu,
  woniuLogin: woniuLogin,
  woniuSearch: woniuSearch,
  isJying: isJying,
  jyingLogin: jyingLogin,
  jyingSearch: jyingSearch,
  isFramehdr: isFramehdr,
  framehdrSearch: framehdrSearch,
  framehdrLogin: framehdrLogin,
  framehdrProxyRequest: framehdrProxyRequest,
  parseFramehdr115: parseFramehdr115
};
