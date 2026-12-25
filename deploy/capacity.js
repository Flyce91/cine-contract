/**
 * 影契 CineContract · 容量硬拦截  v0.1.0
 * ---------------------------------------------------------------------------
 * 对照方案表 P2-⑨：落盘前校验目标盘剩余空间 < 候选体积 → 拦截换路。
 *
 * 诚实边界（2026-11-17 实测）：
 *   · 115 老接口 /user/quota、/files/count 均返回「服务器开小差」
 *   · 夸克 /1/clouddrive/user/info、/capacity 均 404
 *   · OpenList /api/admin/storage/list 只给挂载配置，不给剩余容量
 *   → 所以「真实剩余容量」目前拿不到。本模块做两件事：
 *     ① 能查到容量时用真实值（保留接口，将来平台放开直接用）
 *     ② 查不到时用管理员配置的每盘「安全上限」（conservative cap）：
 *        已用体积由影契自己的落盘账本累计，超过 cap 就拦截，绝不把盘存爆
 *     ③ 落盘失败若平台返回空间不足（复用 H.classifyFailure 的 quota 识别），
 *        标记该盘「本次会话禁写」，后续候选直接跳过
 *
 * 配置（state.subscriptionConfig.capacity，或 state.config.CINE_CAPACITY_*）：
 *   { enabled: true, capsGB: { '115': 400, quark: 200, aliyun: 200 }, strict: false }
 *   strict=false：查不到容量时只警告不拦（默认，避免误伤）
 *   strict=true ：查不到容量且已用超 cap 就硬拦
 * ==========================================================================*/
'use strict';

var VERSION = '0.1.0';
var H = require('./save/http.js');

function num(v) { var n = Number(v); return isFinite(n) && n > 0 ? n : 0; }
function str(v) { return v == null ? '' : String(v); }

/** 默认安全上限（GB）。conservative：宁可少存，不可撑爆。 */
var DEFAULT_CAPS = { '115': 500, quark: 250, aliyun: 250 };

function mergeConfig(raw) {
  var r = raw || {};
  return {
    enabled: r.enabled !== false,
    strict: r.strict === true,
    capsGB: Object.assign({}, DEFAULT_CAPS, r.capsGB || {})
  };
}

/**
 * 从落盘账本累计各盘已用体积（GB）。
 * saves 里每条有 sink / sizeGB / link.brand；没有 sizeGB 的用 candidate 的 sizeGB。
 */
function usedFromHistory(saves) {
  var used = {};
  (saves || []).forEach(function (s) {
    if (!s || !s.ok || s.pending || !s.sink) return;
    var gb = num(s.sizeGB) || num(s.link && s.link.sizeGB) || 0;
    if (!gb && s.files && s.files.length) gb = 0;   // 不能瞎猜体积
    used[s.sink] = (used[s.sink] || 0) + gb;
  });
  return used;
}

/**
 * 落盘前检查。返回 { ok, sink, reason, usedGB, capGB, needGB, source }
 * 注入 deps: { getConfig(), getSaves(), queryCapacity?(sink) → Promise<{freeGB,totalGB}|null> }
 */
function checkBeforeSave(sink, needGB, deps) {
  deps = deps || {};
  var cfg = mergeConfig(deps.getConfig && deps.getConfig());
  if (!cfg.enabled) return Promise.resolve({ ok: true, sink: sink, reason: '容量拦截已关闭' });

  var need = num(needGB);
  var cap = num(cfg.capsGB[sink]);
  var used = usedFromHistory(deps.getSaves && deps.getSaves());
  var usedGB = used[sink] || 0;

  function decide(real) {
    var out = {
      sink: sink, needGB: need, usedGB: usedGB, capGB: cap,
      source: real ? 'platform' : 'ledger',
      ok: true, reason: ''
    };
    if (real && real.freeGB != null) {
      out.freeGB = real.freeGB;
      out.totalGB = real.totalGB || 0;
      if (need > 0 && need >= real.freeGB) {
        out.ok = false;
        out.reason = '剩余 ' + real.freeGB.toFixed(1) + ' GB < 候选 ' + need.toFixed(1) + ' GB，拦截换路';
      } else {
        out.reason = '平台实测剩余 ' + real.freeGB.toFixed(1) + ' GB';
      }
      return out;
    }
    // 查不到真实容量：用账本累计的已用 vs cap
    if (!cap) { out.reason = '无容量数据也无安全上限，放行'; return out; }
    if (need > 0 && usedGB + need > cap) {
      out.ok = !cfg.strict;
      out.reason = (cfg.strict ? '拦截' : '警告') + '：账本已用 ' + usedGB.toFixed(1)
        + ' GB + 本次 ' + need.toFixed(1) + ' GB 超过安全上限 ' + cap + ' GB';
    } else {
      out.reason = '账本已用 ' + usedGB.toFixed(1) + ' GB / 上限 ' + cap + ' GB（真实容量不可查）';
    }
    return out;
  }

  if (deps.queryCapacity) {
    return Promise.resolve(deps.queryCapacity(sink)).then(decide).catch(function () { return decide(null); });
  }
  return Promise.resolve(decide(null));
}

/** 落盘失败时判断是不是「空间不足」，供上层标记该盘禁写 */
function isSpaceError(err) {
  var text = str(err && err.message) + ' ' + str(err && err.code);
  return /空间不足|容量不足|quota|full|not.?enough.?space|insufficient.?storage|存储已满/i.test(text);
}

function publicConfig(raw) {
  var c = mergeConfig(raw);
  return { enabled: c.enabled, strict: c.strict, capsGB: c.capsGB,
    note: '平台容量接口目前不可查；strict=false 时仅按影契落盘账本累计警告，strict=true 才硬拦',
    version: VERSION };
}

module.exports = {
  VERSION: VERSION, mergeConfig: mergeConfig, checkBeforeSave: checkBeforeSave,
  usedFromHistory: usedFromHistory, isSpaceError: isSpaceError,
  publicConfig: publicConfig, DEFAULT_CAPS: DEFAULT_CAPS
};
