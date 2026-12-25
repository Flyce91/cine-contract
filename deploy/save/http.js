/**
 * 落盘层共用的 HTTP 小工具（服务端专用，零依赖）。
 *
 * 三条纪律：
 *  1. 所有请求带超时，禁止无限等待；
 *  2. 失败必须有 code，便于上层归类（失效 / 要码 / 风控 / 空间不足 / 鉴权）；
 *  3. 解析 JSON 失败也要带着 HTTP 状态抛错，绝不把 HTML 当成「成功」。
 */
'use strict';

function str(v) {
  return typeof v === 'string' ? v : (typeof v === 'number' && isFinite(v) ? String(v) : '');
}
function num(v) {
  if (typeof v === 'number') return v;
  var n = Number(v);
  return isFinite(n) ? n : 0;
}
function isRecord(v) { return typeof v === 'object' && v !== null; }
function recordValue(v, k) { return isRecord(v) ? v[k] : undefined; }
function arrayValue(v) { return Array.isArray(v) ? v : []; }
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function SaveError(message, code, status) {
  var err = new Error(message);
  err.name = 'SaveError';
  err.code = code || 'SAVE_FAILED';
  err.status = status || 0;
  return err;
}

/** 统一 fetchJson；可注入以便单测离线跑。 */
function makeFetchJson(defaultTimeoutMs) {
  var timeout = defaultTimeoutMs || 20000;
  return function fetchJson(url, init, timeoutMs) {
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, timeoutMs || timeout) : null;
    var opts = {
      method: (init && init.method) || 'GET',
      headers: (init && init.headers) || {},
      redirect: (init && init.redirect) || 'follow'
    };
    if (controller) opts.signal = controller.signal;
    if (init && init.body !== undefined) opts.body = init.body;
    return fetch(url, opts).then(function (res) {
      if (timer) clearTimeout(timer);
      return res.text().then(function (text) {
        var parsed;
        try { parsed = JSON.parse(text); } catch (e) {
          throw SaveError('接口返回非 JSON（HTTP ' + res.status + '）：' + text.slice(0, 120), 'NOT_JSON', res.status);
        }
        parsed.__status = res.status;
        return parsed;
      });
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw SaveError('网络请求失败：' + ((err && err.message) || err), 'NETWORK');
    });
  };
}

/** 把上游返回归一成「失败原因码」，让界面能说清楚是哪一类失败。 */
function classifyFailure(brand, err, rawMessage) {
  var text = str((err && err.message) || rawMessage || '');
  var code = str((err && err.code) || '');
  if (/AUTH_FAILED|_AUTH_|require login|未登录|登录超时|重新登录|990001|31001/i.test(text + ' ' + code)) {
    return { code: 'AUTH', message: text, hint: brand + ' 凭据已失效，请重新扫码' };
  }
  if (/提取码|密码错误|passcode|password.?error|需要密码|需要提取码/i.test(text)) {
    return { code: 'NEED_PASSWORD', message: text, hint: '这个分享需要提取码' };
  }
  if (/不存在|已失效|已删除|违规|分享不存在|41027|被和谐/i.test(text)) {
    return { code: 'EXPIRED', message: text, hint: '分享已失效或被删除' };
  }
  if (/空间不足|容量不足|space.?not.?enough|quota|full/i.test(text)) {
    return { code: 'NO_SPACE', message: text, hint: '目标网盘空间不足' };
  }
  if (/频繁|风控|验证|too many|rate.?limit|429|10008/i.test(text)) {
    return { code: 'RATE_LIMITED', message: text, hint: '触发限流，建议放慢或稍后重试' };
  }
  return { code: code || 'UNKNOWN', message: text, hint: text || '转存失败' };
}

/**
 * 回读内容判定（v0.22.4）：谐音/拆字文件名是阿里、夸克屏蔽机制下的正常资源，
 * 不能按文件名拦截；真假只看内容——必须是视频扩展名、且大小达到正常视频量级。
 * 几 MB 的引流/广告文件、nfo/jpg 等附属文件一律不算数。
 */
var VIDEO_EXT_RE = /\.(mp4|mkv|avi|mov|m2ts|mts|ts|flv|wmv|rmvb|webm|m4v|mpg|mpeg|f4v)$/i;
/* 正常视频的下限：50MB。低于这个量级的「视频」基本是引流小文件，不是正片。 */
var MIN_VIDEO_BYTES = 50 * 1024 * 1024;
function isVideoName(name) { return VIDEO_EXT_RE.test(str(name)); }
function isRealVideo(item) {
  if (!item || item.isDir) return false;
  if (!isVideoName(item.name)) return false;
  if (num(item.sizeBytes) < MIN_VIDEO_BYTES) return false;
  return true;
}

module.exports = {
  str: str, num: num, isRecord: isRecord, recordValue: recordValue,
  arrayValue: arrayValue, sleep: sleep, SaveError: SaveError,
  makeFetchJson: makeFetchJson, classifyFailure: classifyFailure,
  isVideoName: isVideoName, isRealVideo: isRealVideo,
  MIN_VIDEO_BYTES: MIN_VIDEO_BYTES
};
