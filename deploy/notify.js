/* ============================================================================
 * 影契 CineContract · 通知渠道层  v0.6.0
 * ----------------------------------------------------------------------------
 * 零依赖 Node 模块（只用内置 https/http）。统一接口 NotifyChannel.send()。
 *
 * 选型依据（2026-11-14 核实）：
 *   · 用户没有企业微信 → 企业微信群机器人不作为主推（仍保留为可选渠道）
 *   · 用户一天最多 5 部剧、通常 1 部 → 推送量极低，任何渠道的免费额度都绰绰有余
 *   · PushPlus：微信扫码 + 关注公众号 + 实名（2024-08 起强制，未实名返回 905）
 *     实名后微信渠道 200 次/天、1 分钟 5 次、相同内容 1 小时 3 条。
 *     全部国内域名，无需翻墙、无需企业微信、无需认证服务号。
 *
 * 安全边界：
 *   ✅ 只推「片名 + 状态 + 简短原因 + 数量统计」
 *   ❌ 绝不含 OpenList Token / 推送 Token / 分享提取码 / 完整网盘路径
 *   所有外发文本统一过 sanitize()，且调用方传入前已由 patrol 组装好脱敏内容。
 * ==========================================================================*/
'use strict';
var https = require('https');
var http = require('http');

var VERSION = '0.7.0';

/* 渠道元数据：控制台直接渲染成注册指引，避免用户去翻文档。
 * v0.7 决策（用户 2026-11-14）：「选渠道，我选 Server酱 Turbo 先，有不便之处以后再改」。
 * 故 PushPlus 降级为备选（用户看到 10 元/月会员后决定不注册），Server酱 升为主推。 */
var CHANNELS = {
  serverchan: {
    id: 'serverchan', label: 'Server酱 Turbo（推荐 · 微信 · 免实名）', recommended: true,
    field: 'sendKey', fieldLabel: 'Server酱 SendKey',
    quota: '免费 5 条/天；订阅会员 1000 条/天（8 元/月起）',
    needRealName: false, domestic: true,
    signup: [
      '打开 https://sct.ftqq.com/ ，微信扫码登录',
      '在「SendKey」页面复制 SCT 开头的 key，填到下面「推送凭据」',
      '在「微信推送」页扫码绑定接收消息的微信号，并保持关注服务号',
      '点「保存巡检配置」→「发一条测试消息」验证；确认收到后再启用巡检'
    ],
    note: '用户 2026-11-14 选定的主渠道：零费用、免实名、约 30 秒接入。免费 5 条/天，'
      + '本应用默认只推每日巡检摘要（1 条/天）、任务级逐条推保持关闭，不会超额；以后不够用再换。'
  },
  pushplus: {
    id: 'pushplus', label: 'PushPlus 推送加（备选 · 需实名）', recommended: false,
    field: 'token', fieldLabel: 'PushPlus Token（32 位）',
    quota: '实名后微信渠道 200 次/天；1 分钟 5 次；相同内容 1 小时 3 条',
    needRealName: true, domestic: true,
    signup: [
      '打开 https://www.pushplus.plus/ ，用微信扫码登录（会自动关注「pushplus 推送加」服务号，务必保持关注）',
      '完成实名认证：https://verify.pushplus.plus/ ，手机号核验；2024-08 起未实名调用发送接口返回 905',
      '在「个人中心 → 开发设置 / 用户 token」复制那串 32 位 token，填到下面'
    ],
    note: '澄清：实名本身免费（手机号核验）。官网的 10 元/月是「会员订阅」，只用于提升额度到 2000 条/天、去广告，'
      + '本应用 1–5 条/天完全用不到，不必购买。用户已决定不选此渠道，保留为备选。'
  },
  wxpusher: {
    id: 'wxpusher', label: 'WxPusher（备选 · 永久免费）', recommended: false,
    field: 'appToken', fieldLabel: 'appToken + UID',
    quota: '永久免费，约 2000 条/天；客户端 20 条/10 秒',
    needRealName: false, domestic: true,
    signup: [
      '打开 https://wxpusher.zjiecode.com/ 注册并创建应用，拿到 appToken',
      '用微信关注应用二维码拿到你的 UID，两个值填到下面（用英文逗号分隔）'
    ],
    note: '另有「极简推送 SPT」扫码即得、零注册，但当前实现用的是标准 appToken+UID 接口；'
      + '微信内接收可能需要装 App 或走 ClawBot。需要 SPT 可再补适配。'
  },
  wecom: {
    id: 'wecom', label: '企业微信群机器人（你目前没有，保留）', recommended: false,
    field: 'webhook', fieldLabel: '群机器人 Webhook 完整 URL',
    quota: '20 条/分钟',
    needRealName: false, domestic: true,
    signup: ['建一个只有自己的企业微信群 → 添加群机器人 → 复制 Webhook'],
    note: '腾讯官方、最稳，但需要注册企业微信；用户没有，本轮不作为主推。'
  },
  webhook: {
    id: 'webhook', label: '通用 Webhook（自建 / 中转）', recommended: false,
    field: 'webhook', fieldLabel: '完整 URL',
    quota: '取决于你的接收端',
    needRealName: false, domestic: null,
    signup: ['填一个能接收 JSON POST 的 URL'],
    note: '发的是自定义 JSON（source/title/content/at）。飞书 / 钉钉群机器人虽零实名零费用，'
      + '但要求各自特定消息体，直接把 Webhook 填这里会失败 —— 需要时我再补适配。'
  }
};

/* --------------------------------------------------------------- 脱敏 */
/* 外发前的最后一道闸：即使调用方误拼了敏感串，也在这里打码。 */
function sanitize(text) {
  var s = String(text == null ? '' : text);
  s = s.replace(/openlist-[A-Za-z0-9_-]{12,}/gi, '[凭据已隐藏]');
  s = s.replace(/\b[a-f0-9]{32,}\b/gi, '[凭据已隐藏]');
  s = s.replace(/(提取码|访问码|密码|pwd|passcode)\s*[:：]?\s*[A-Za-z0-9]{3,8}/gi, '$1:[已隐藏]');
  s = s.replace(/(token|sendkey|apptoken|webhook)\s*[:：=]\s*[A-Za-z0-9_\-]{3,128}/gi, '$1:[凭据已隐藏]');
  s = s.replace(/https?:\/\/\S+/gi, '[链接已隐藏]');
  s = s.replace(/\/(?:vol\d|影视|我的片库|CloudNAS|Openlist)[^\s，,；;）)]*/g, '[路径已隐藏]');
  return s;
}

/* --------------------------------------------------------------- HTTP */
function post(urlStr, body, contentType, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var u;
    try { u = new URL(urlStr); } catch (e) { return reject(new Error('通知地址无效')); }
    var mod = u.protocol === 'https:' ? https : http;
    var payload = contentType === 'form'
      ? new URLSearchParams(body || {}).toString()
      : JSON.stringify(body || {});
    var ct = contentType === 'form' ? 'application/x-www-form-urlencoded' : 'application/json';
    var req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: { 'Content-Type': ct, 'Content-Length': Buffer.byteLength(payload), 'Accept': 'application/json' },
      timeout: timeoutMs || 8000
    }, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        var raw = Buffer.concat(chunks).toString('utf8');
        var parsed = null;
        try { parsed = JSON.parse(raw); } catch (e) {}
        resolve({ httpStatus: res.statusCode, data: parsed, raw: raw.slice(0, 400) });
      });
    });
    req.on('timeout', function () { req.destroy(new Error('通知请求超时')); });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

/* ------------------------------------------------------- 各渠道实现 */
function sendPushPlus(cfg, title, content) {
  if (!cfg.token) return Promise.resolve({ ok: false, detail: '未配置 PushPlus Token' });
  return post('https://www.pushplus.plus/send', {
    token: cfg.token, title: String(title).replace(/[\r\n]+/g, ' ').slice(0, 100),
    content: sanitize(content), template: 'markdown'
  }).then(function (r) {
    var code = r.data && r.data.code;
    var hints = { 905: '未实名认证：请到 verify.pushplus.plus 完成实名', 999: '标题含换行或格式错误' };
    return {
      ok: code === 200 && r.httpStatus === 200,
      httpStatus: r.httpStatus, code: code,
      detail: code === 200 ? '推送成功' : (hints[code] || (r.data && r.data.msg) || r.raw || '未知返回')
    };
  });
}

function sendServerChan(cfg, title, content) {
  if (!cfg.sendKey) return Promise.resolve({ ok: false, detail: '未配置 SendKey' });
  var key = String(cfg.sendKey).trim();
  var url = /^https?:\/\//.test(key) ? key : 'https://sctapi.ftqq.com/' + key + '.send';
  return post(url, {
    title: String(title).replace(/[\r\n]+/g, ' ').slice(0, 100), desp: sanitize(content)
  }, 'form').then(function (r) {
    var code = r.data && r.data.code;
    return { ok: code === 0 || (r.httpStatus === 200 && code == null), httpStatus: r.httpStatus,
      detail: code === 0 ? '推送成功' : ((r.data && r.data.message) || r.raw || '未知返回') };
  });
}

function sendWxPusher(cfg, title, content) {
  var parts = String(cfg.appToken || '').split(',');
  var appToken = (parts[0] || '').trim(), uid = (parts[1] || '').trim();
  if (!appToken || !uid) return Promise.resolve({ ok: false, detail: '需填 appToken,UID（英文逗号分隔）' });
  return post('https://wxpusher.zjiecode.com/api/send/message', {
    appToken: appToken, uids: [uid], title: String(title).slice(0, 100),
    content: sanitize(content), contentType: 3
  }).then(function (r) {
    var ok = r.data && (r.data.code === 1000 || r.data.success === true);
    return { ok: !!ok, httpStatus: r.httpStatus, detail: ok ? '推送成功' : ((r.data && r.data.msg) || r.raw || '未知返回') };
  });
}

function sendWecom(cfg, title, content) {
  if (!cfg.webhook) return Promise.resolve({ ok: false, detail: '未配置群机器人 Webhook' });
  return post(cfg.webhook, {
    msgtype: 'markdown',
    markdown: { content: '### ' + String(title).replace(/[\r\n]+/g, ' ') + '\n\n' + sanitize(content) }
  }).then(function (r) {
    var err = r.data && r.data.errcode;
    return { ok: err === 0 || r.httpStatus === 200, httpStatus: r.httpStatus,
      detail: err === 0 ? '推送成功' : ((r.data && r.data.errmsg) || r.raw || '未知返回') };
  });
}

function sendWebhook(cfg, title, content) {
  if (!cfg.webhook) return Promise.resolve({ ok: false, detail: '未配置 Webhook URL' });
  return post(cfg.webhook, {
    source: '影契 CineContract', version: VERSION, title: String(title),
    content: sanitize(content), at: new Date().toISOString()
  }).then(function (r) {
    return { ok: r.httpStatus >= 200 && r.httpStatus < 300, httpStatus: r.httpStatus,
      detail: r.httpStatus >= 200 && r.httpStatus < 300 ? '推送成功' : ('HTTP ' + r.httpStatus) };
  });
}

var IMPL = {
  pushplus: sendPushPlus, serverchan: sendServerChan, wxpusher: sendWxPusher,
  wecom: sendWecom, webhook: sendWebhook
};

/**
 * 统一入口。
 * @param {string} channel  CHANNELS 的 key，或 'none'
 * @param {object} cfg      渠道凭据（token / sendKey / appToken / webhook）
 * @param {string} title    标题（会被去换行、截 100 字）
 * @param {string} content  正文（会被 sanitize）
 * @returns {Promise<{ok, channel, detail, httpStatus?, code?, at}>}
 */
function send(channel, cfg, title, content) {
  var ch = String(channel || 'none');
  var base = { channel: ch, at: new Date().toISOString() };
  if (ch === 'none' || !CHANNELS[ch]) {
    return Promise.resolve(Object.assign(base, { ok: false, skipped: true, detail: '未启用通知渠道' }));
  }
  var fn = IMPL[ch];
  return Promise.resolve()
    .then(function () { return fn(cfg || {}, title, content); })
    .then(function (r) { return Object.assign(base, r); })
    .catch(function (e) { return Object.assign(base, { ok: false, detail: '请求失败：' + (e && e.message || e) }); });
}

function channelList() {
  return Object.keys(CHANNELS).map(function (k) {
    var c = CHANNELS[k];
    return {
      id: c.id, label: c.label, recommended: !!c.recommended, field: c.field,
      fieldLabel: c.fieldLabel, quota: c.quota, needRealName: c.needRealName,
      domestic: c.domestic, signup: c.signup.slice(), note: c.note
    };
  });
}

module.exports = {
  VERSION: VERSION, CHANNELS: CHANNELS, channelList: channelList,
  sanitize: sanitize, send: send
};
