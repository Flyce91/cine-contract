/**
 * 115 落盘适配器：分享链转存 + 磁力离线下载（115 的原生能力）。
 *
 * 移植自巡影 A 方案 pan115-cookie-client.ts（真机跑通过的实现），保留了几条
 * 用事故换来的规矩：
 *  - 115 对已删除的 cid 会「静默回落到根目录」，必须校验响应里的 cid，
 *    否则回读会把根目录当成目标目录，误报成功甚至误删；
 *  - 离线任务接口 errcode 10008「任务已存在」不是失败，是 115 认出了种子，
 *    按已接收处理，且绝不取消（取消会杀掉之前那个正常任务）；
 *  - cookie 失效是 errno 990001，和一般 state:false 分开，便于重新扫码。
 */
'use strict';

var H = require('./http');
var cipher = require('./lixian-cipher');

var WEBAPI = 'https://webapi.115.com';
var CDN_WEBAPI = 'https://115cdn.com/webapi';
var LIXIAN_SSP = 'https://lixian.115.com/lixianssp/';
var LIXIAN_WEB = 'https://lixian.115.com/lixian/';
var ANDROID_UA = 'Mozilla/5.0 115disk/99.99.99.99 115Browser/99.99.99.99 115wangpan_android/99.99.99.99';
var WEB_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

var VIDEO_EXT_RE = /\.(mkv|mp4|avi|mov|ts|m2ts|mts|iso|rmvb|rm|flv|wmv|m4v|webm|mpg|mpeg|vob|3gp|ogv|f4v|divx)$/i;

function stateOf(response) {
  var state = H.recordValue(response, 'state');
  if (typeof state === 'boolean') return state;
  if (typeof state === 'number') return state === 1;
  return state === '1' || String(state).toLowerCase() === 'true';
}
function messageOf(response) {
  return H.str(H.recordValue(response, 'msg') || H.recordValue(response, 'message') ||
    H.recordValue(response, 'error_msg') || H.recordValue(response, 'error') ||
    H.recordValue(response, 'errtype'));
}
function isAuthFailure(response) {
  if (stateOf(response)) return false;
  var errno = H.recordValue(response, 'errno');
  if (errno === 990001 || errno === '990001') return true;
  return /登录|登陆|未登录|重新登录|relogin/i.test(messageOf(response));
}
function fail(response, prefix) {
  if (isAuthFailure(response)) {
    throw H.SaveError('PAN115_AUTH_FAILED: ' + messageOf(response), 'AUTH');
  }
  throw H.SaveError(prefix + ': ' + messageOf(response), 'PAN115_FAILED');
}

/**
 * @param {{secret:{cookie:string}}} credential
 * @param {{fetchJson?:Function, listLimit?:number}} [options]
 */
function createClient(credential, options) {
  options = options || {};
  var cookie = H.str(credential && credential.secret && credential.secret.cookie).trim();
  if (!cookie) throw H.SaveError('缺少 115 cookie，请先扫码登录', 'NO_CREDENTIAL');
  if (cookie.charAt(0) === '"' && cookie.charAt(cookie.length - 1) === '"') cookie = cookie.slice(1, -1);
  var fetchJson = options.fetchJson || H.makeFetchJson();
  var listLimit = options.listLimit || 200;
  /* Muse 2026-12-25 二期：只读递归翻页最小间隔，防多路探盘叠加触发 115「操作太频繁」。
   * 默认 300ms，options.pageDelayMs 可调（单测可传 0）。只加在翻页/进子目录之间，不拖慢单页。 */
  var pageDelayMs = options.pageDelayMs === undefined ? 300 : Math.max(0, Number(options.pageDelayMs) || 0);
  var pageSleep = options.sleep || H.sleep;
  function pageGap() { return pageDelayMs > 0 ? pageSleep(pageDelayMs) : Promise.resolve(); }

  function headers(extra) {
    return Object.assign({
      Cookie: cookie,
      'User-Agent': WEB_UA,
      Accept: 'application/json, text/plain, */*'
    }, extra || {});
  }
  function getJson(url, params, extra) {
    var query = new URLSearchParams(params || []);
    return fetchJson(url + '?' + query.toString(), { method: 'GET', headers: headers(extra) });
  }
  function postForm(url, fields, extra) {
    return fetchJson(url, {
      method: 'POST',
      headers: headers(Object.assign({
        Referer: 'https://115.com/',
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'
      }, extra || {})),
      body: new URLSearchParams(fields).toString()
    });
  }
  function assertState(res, prefix) {
    if (!stateOf(res)) fail(res, prefix);
    return res;
  }

  function listPage(directoryId, offset) {
    return getJson(WEBAPI + '/files', [
      ['aid', '1'], ['cid', directoryId], ['o', 'user_ptime'], ['asc', '1'],
      ['offset', String(offset || 0)], ['show_dir', '1'], ['limit', String(listLimit)],
      ['snap', '0'], ['natsort', '0'], ['format', 'json'], ['fc_mix', '0']
    ]).then(function (res) { return assertState(res, 'PAN115_LIST_FAILED'); });
  }

  var client = {
    brand: '115',
    label: '115',
    supports: ['share', 'magnet'],
    listPage: listPage,

    /** 建目录；已存在时 115 会返回同一个 cid（幂等）。 */
    ensureFolder: function (name, parentId) {
      return postForm(WEBAPI + '/files/add', [
        ['pid', parentId || '0'], ['cname', name]
      ]).then(function (res) {
        assertState(res, 'PAN115_CREATE_FOLDER_FAILED');
        var data = H.recordValue(res, 'data');
        var cid = H.str(H.recordValue(res, 'cid') || H.recordValue(data, 'cid') || H.recordValue(res, 'file_id'));
        if (!cid) throw H.SaveError('PAN115_CREATE_FOLDER_FAILED: 响应缺 cid', 'BAD_RESPONSE');
        return cid;
      });
    },

    /** 删除（进回收站）：rb/delete，需要父目录 pid + 待删项 fid（逗号多值）。
     *  只认 state:true，是否真删由上层回读确认，不信接口单方面返回。 */
    removeItem: function (parentId, itemIds) {
      var ids = Array.isArray(itemIds) ? itemIds : [itemIds];
      return postForm(WEBAPI + '/rb/delete', [
        ['pid', parentId || '0'],
        ['fid', ids.map(String).join(',')],
        ['ignore_warn', '1']
      ]).then(function (res) {
        assertState(res, 'PAN115_DELETE_FAILED');
        return { ok: true };
      });
    },

    /** 改名：files/batch_rename（文件与目录同一套接口）。
     *  实机验证（2026-11-29）：返回 {state:true,errno:0,data:{fid:新名}}，回读旧名消失、新名可见。
     *  用于「读到真实宽高确认是 4K 后，把 2160p 写回文件名」，让飞牛影视/LitePan/影契都一眼认得。 */
    renameItem: function (parentId, itemId, oldName, newName) {
      var fid = String(itemId || '');
      if (!fid) throw H.SaveError('PAN115_RENAME_FAILED: 缺少 fid', 'BAD_REQUEST');
      var nn = String(newName || '').trim();
      if (!nn) throw H.SaveError('PAN115_RENAME_FAILED: 缺少新文件名', 'BAD_REQUEST');
      var fields = [];
      fields.push(['files_new_name[' + fid + ']', nn]);
      if (oldName) fields.push(['files_old_name[' + fid + ']', String(oldName)]);
      fields.push(['pid', String(parentId || '0')]);
      return postForm(WEBAPI + '/files/batch_rename', fields).then(function (res) {
        assertState(res, 'PAN115_RENAME_FAILED');
        return { ok: true, fid: fid, name: nn };
      });
    },

    /** 只列一页；校验 cid 回落，绝不把根目录当成目标目录。 */
    listItems: function (directoryId) {
      return listPage(directoryId, 0).then(function (res) {
        var requested = String(directoryId || '0');
        if (requested !== '0' && H.str(H.recordValue(res, 'cid')) !== requested) {
          throw H.SaveError('PAN115_DIRECTORY_NOT_FOUND: 目标目录已不存在，拒绝回落到根目录', 'DIR_NOT_FOUND');
        }
        return H.arrayValue(H.recordValue(res, 'data')).filter(H.isRecord).map(function (item) {
          /* v0.12.1 修：115 网页版 /files 里目录用 cid、文件用 fid，没有 file_id / is_dir。
             以前一律取 file_id、按 is_dir 判目录，结果所有项都被当成「无 id 的文件」，
             同名目录永远匹配不到 → 每次落盘都去建目录 → 「该目录名称已存在」。 */
          var cid = H.str(item.cid);
          var fid = H.str(item.fid) || H.str(item.file_id);
          return {
            id: fid || cid,
            name: H.str(item.n),
            isDir: !!cid && !fid,
            sizeBytes: H.num(item.s)
          };
        });
      });
    },

    /**
     * 读分享快照（不转存）：115 现用 /webapi/share/snap（旧 /share/list 已废弃）。
     * 带访问码，返回某一层真实文件清单 + shareinfo；用于转存前判断集号覆盖，
     * 避免「分享已取消 / 访问码错 / 只覆盖前几集」时白转一趟。
     */
    shareSnap: function (shareCode, receiveCode, cid, offset) {
      var snapParams = [
        ['share_code', shareCode],
        ['offset', String(offset || 0)],
        ['limit', String(listLimit)],
        ['asc', '1'],
        ['cid', String(cid || '0')],
        ['format', 'json']
      ];
      if (receiveCode) snapParams.push(['receive_code', receiveCode]);
      return getJson(CDN_WEBAPI + '/share/snap', snapParams, {
        Referer: 'https://115cdn.com/s/' + shareCode
      }).then(function (res) {
        if (!stateOf(res)) fail(res, 'PAN115_SNAP_FAILED');
        var snapData = H.recordValue(res, 'data') || {};
        var snapList = H.arrayValue(H.recordValue(snapData, 'list'));
        return {
          count: H.num(H.recordValue(snapData, 'count')),
          shareinfo: H.recordValue(snapData, 'shareinfo') || {},
          items: snapList.filter(H.isRecord).map(function (f) {
            var fid = H.str(f.fid);
            var dcid = H.str(f.cid);
            return {
              name: H.str(f.n),
              isDir: !fid && !!dcid,
              cid: dcid,
              fid: fid,
              sizeBytes: H.num(f.s),
              cat: f.c
            };
          })
        };
      });
    },

    /**
     * 只读探针（不转存）：递归读分享真实文件清单，返回 [{name,fid,sizeBytes}]。
     * A 方案选源后落盘前核验用——用真实集号/体积覆盖标题声称，避免「标题写全60集、实际只挂1集」。
     */
    probeShare: function (shareCode, receiveCode) {
      var self = this;
      var all = [];
      function walk(cid, depth) {
        if (depth > 4) return Promise.resolve();
        return (function loop(off) {
          return self.shareSnap(shareCode, receiveCode, cid, off).then(function (page) {
            var seq = Promise.resolve();
            page.items.forEach(function (it) {
              if (it.isDir) seq = seq.then(function () { return pageGap(); }).then(function () { return walk(it.cid, depth + 1); });
              else seq = seq.then(function () { all.push({ name: it.name, fid: it.fid, sizeBytes: it.sizeBytes }); });
            });
            return seq.then(function () {
              if (page.items.length >= listLimit) return pageGap().then(function () { return loop(off + page.items.length); });
            });
          });
        })(0);
      }
      return walk('0', 0).then(function () { return all; });
    },

    /**
     * 115 分享链转存。第 4 参数兼容三种：
     *   - fid 数组 / 逗号字符串：直接作为 file_id 精确转存；
     *   - {fileIds}：同上；
     *   - {onlyNames:[正则/子串], fromEpisode, maxTaskGB}：先 shareSnap 递归读真实清单，
     *     按文件名/集号过滤出 fid，再用 file_id 精确转存（只补缺集，不整包）。
     * 不传则整包转存。与夸克/阿里 receiveShare 的 opts 形式对齐。
     */
    receiveShare: function (shareCode, receiveCode, directoryId, opts) {
      if (!shareCode) throw H.SaveError('115 分享链缺少 share_code', 'BAD_LINK');
      var self = this;

      function epNumberOf(nm) {
        var mm;
        if ((mm = /S(\d{1,2})\s*E(\d{1,3})/i.exec(nm))) {
          /* Muse 2026-12-25：onlyEpisodes 是连续编号时按 seasonMap 换算（S03E01=21） */
          var smap = opts && Array.isArray(opts.seasonMap) ? opts.seasonMap : null;
          var sN = +mm[1];
          if (smap && sN > 1 && smap.length >= sN - 1) {
            var off = 0;
            for (var i2 = 0; i2 < sN - 1; i2++) { var c2 = Number(smap[i2]); if (!(c2 > 0)) return +mm[2]; off += c2; }
            return off + (+mm[2]);
          }
          return +mm[2];
        }
        if ((mm = /第\s*(\d{1,3})\s*集/.exec(nm))) return +mm[1];
        if ((mm = /\bEP?\s*(\d{1,3})\b/i.exec(nm))) return +mm[1];
        /* v0.23.9：与 probe.episodeFromName 同口径兜底（光阴之外.01.mp4 / 光阴之外-24.mp4） */
        if (/\.(zip|rar|7z|tar|gz)$/i.test(String(nm || ''))) return 0;
        var t = String(nm || '').replace(/\.(mp4|mkv|avi|ts|m2ts|rmvb|flv|mov|wmv)$/i, ' ')
          .replace(/(8|10|12)[- ]?bit/gi, ' ')
          .replace(/[48]K\b/g, ' ')
          .replace(/(2160|1080|720|480)\s*[pP]/g, ' ')
          .replace(/[xXhH]\.?(26[45]|264)/g, ' ')
          .replace(/(19|20)\d{2}/g, ' ')
          .replace(/(60|50|30|25|24)fps/gi, ' ');
        var tail = t.match(/(\d{1,4})(?![0-9])/g);
        if (tail) {
          for (var i = tail.length - 1; i >= 0; i--) {
            var v = Number(tail[i]);
            if (v >= 1 && v <= 300) return v;
          }
        }
        return 0;
      }

      var explicit = [];
      if (Array.isArray(opts)) explicit = opts;
      else if (typeof opts === 'string') explicit = opts ? opts.split(',') : [];
      else if (opts && opts.fileIds) explicit = Array.isArray(opts.fileIds) ? opts.fileIds : String(opts.fileIds).split(',');
      explicit = explicit.map(function (x) { return H.str(x).trim(); }).filter(Boolean);

      var only = null;
      if (opts && Array.isArray(opts.onlyNames) && opts.onlyNames.length) {
        only = opts.onlyNames.map(function (s) {
          var p = String(s || '');
          try { return { re: new RegExp(p), raw: p }; } catch (e) { return { re: null, raw: p }; }
        }).filter(function (o) { return o.re || o.raw; });
      }
      var fromEp = opts && opts.fromEpisode ? Number(opts.fromEpisode) : 0;
      /* v0.23.8（WorkBuddy 钉的漏斗头）：按集号选集，不再依赖「完整路径逐字匹配」——
       * 实盘清单文件名常是英文原名 + S01E162（如 Renegade Immortal.2023.S01E162.2160p），
       * 中文剧名正则必然 0 命中，导致探到 17 集只转 0 条。 */
      var onlyEps = null;
      if (opts && Array.isArray(opts.onlyEpisodes) && opts.onlyEpisodes.length) {
        onlyEps = opts.onlyEpisodes.map(function (x) { return Number(x); }).filter(function (x) { return x > 0; });
      }

      /* 递归读分享真实清单，返回所有文件 [{name,fid,cid,isDir,sizeBytes}] */
      function readAllFiles() {
        var all = [];
        function walk(cid, depth) {
          if (depth > 4) return Promise.resolve();
          return (function loop(off) {
            return self.shareSnap(shareCode, receiveCode, cid, off).then(function (page) {
              var seq = Promise.resolve();
              page.items.forEach(function (it) {
                if (it.isDir) seq = seq.then(function () { return pageGap(); }).then(function () { return walk(it.cid, depth + 1); });
                else seq = seq.then(function () { all.push(it); });
              });
              return seq.then(function () {
                if (page.items.length >= listLimit) return pageGap().then(function () { return loop(off + page.items.length); });
              });
            });
          })(0);
        }
        return walk('0', 0).then(function () { return all; });
      }

      /* 决定要转存的目标项 [{name,fid}]，整包/过滤/显式 fid 三路统一 */
      function chooseTargets() {
        return readAllFiles().then(function (all) {
          if (explicit.length) {
            return explicit.map(function (fid) {
              var hit = all.filter(function (it) { return it.fid === fid; })[0];
              return { fid: fid, name: hit ? hit.name : '' };
            });
          }
          if (!only && !onlyEps && !fromEp) {
            return all.map(function (it) { return { fid: it.fid, name: it.name }; });
          }
          var picked = all.filter(function (it) {
            if (onlyEps) {
              var e0 = epNumberOf(it.name);
              if (!e0 || onlyEps.indexOf(e0) < 0) return false;
            } else if (only && !only.some(function (o) {
              return o.re ? o.re.test(it.name) : it.name.indexOf(o.raw) >= 0;
            })) return false;
            if (fromEp) {
              var ep = epNumberOf(it.name);
              if (ep && ep < fromEp) return false;
            }
            return true;
          });
          if (!picked.length) {
            /* v0.23.7 诊断（WorkBuddy 钉的漏斗头）：把实际清单样例带进错误码，便于比对 onlyNames 是否对错文件。 */
            throw H.SaveError('PAN115_ONLY_NOMATCH: 清单内无命中文件（共 ' + all.length + ' 个），样例：'
              + all.slice(0, 6).map(function (it) { return it.name; }).join(' / '), 'ONLY_NOMATCH');
          }
          return picked.map(function (it) { return { fid: it.fid, name: it.name }; });
        });
      }

      return chooseTargets().then(function (targets) {
        var ids = targets.map(function (t) { return H.str(t.fid); }).filter(Boolean);
        var receiveFields = [
          ['share_code', shareCode],
          ['receive_code', receiveCode || '']
        ];
        if (ids.length) receiveFields.push(['file_id', ids.join(',')]);
        if (directoryId) receiveFields.push(['cid', directoryId || '0']);
        return postForm(CDN_WEBAPI + '/share/receive', receiveFields, {
          Referer: 'https://115cdn.com/s/' + shareCode + '?password=' + (receiveCode || '') + '&',
          Origin: 'https://115.com'
        }).then(function (res) {
          if (!stateOf(res)) {
            /* 重复提交回「已经转存过」：仍带 files，交给上层用精确文件名回读，
               而不是笼统当成功。 */
            var msg = messageOf(res) || '';
            if (/已经转存过|已转存|无需重复接收|文件已接收/.test(msg)) {
              return { ok: true, alreadyTransferred: true, message: msg,
                files: targets, fileCount: targets.length };
            }
            fail(res, 'PAN115_RECEIVE_FAILED');
          }
          return { ok: true, message: messageOf(res) || '已提交转存',
            files: targets, fileCount: targets.length };
        });
      });
    },

    /** 磁力进 115：先走 web 签名通道（115.com sign/time + add_task_url），
     *  失败再回退 lixianssp RSA 加密通道。 */
    addOfflineTask: function (magnetUrl, directoryId) {
      var self = this;
      return self.offlineWebAdd(magnetUrl, directoryId).catch(function (webErr) {
        /* web 通道是鉴权类失败才回退旧通道；115 认出资源（任务已存在）直接成功 */
        var msg = H.str(webErr && webErr.message || webErr);
        if (/任务已存在|alreadyTransferred|10008/.test(msg)) throw webErr;
        return self.offlineSspAdd(magnetUrl, directoryId).catch(function (sspErr) {
          throw H.SaveError('PAN115_OFFLINE_FAILED: web通道('
            + msg.slice(0, 120) + ') + ssp通道('
            + H.str(sspErr && sspErr.message || sspErr).slice(0, 120) + ')', 'PAN115_FAILED');
        });
      });
    },

    /** v0.21.1 新通道：115.com web 会话 sign/time 签名 + add_task_url（网页版同款协议）。
     *  uid 从 cookie 的 user_id 字段解析；sign/time 从 ?ct=offline&ac=space 实时取。 */
    offlineWebAdd: function (magnetUrl, directoryId) {
      var uidMatch = /user_id=(\d+)/.exec(cookie);
      var uid = uidMatch ? uidMatch[1] : '';
      var params = [['_', String(Date.now())]];
      if (uid) params.push(['uid', uid]);
      return getJson('https://115.com/?ct=offline&ac=space', params, {
        Referer: 'https://115.com/'
      }).then(function (space) {
        if (!stateOf(space)) fail(space, 'PAN115_OFFLINE_SIGN');
        var sign = H.str(H.recordValue(space, 'sign'));
        var time = H.str(H.recordValue(space, 'time'));
        if (!sign) throw H.SaveError('PAN115_OFFLINE_SIGN: space 响应缺 sign', 'BAD_RESPONSE');
        var fields = [
          ['url', magnetUrl],
          ['uid', uid],
          ['sign', sign],
          ['time', time],
          ['savepath', ''],
          ['wp_path_id', directoryId || '0']
        ];
        return postForm('https://115.com/web/lixian/?ct=lixian&ac=add_task_url', fields).then(function (res) {
          if (H.num(res.errcode || res.errno || res.code) === 10008) {
            return { ok: true, alreadyTransferred: true, message: '任务已存在（115 已认出该资源）' };
          }
          if (!stateOf(res)) fail(res, 'PAN115_OFFLINE_WEB');
          return { ok: true, message: messageOf(res) || '已加入 115 离线下载（web 通道）', via: 'web' };
        });
      });
    },

    /** 旧通道：lixianssp 需要 RSA 加密的请求体 + 安卓 UA（115 改版后常回「请升级」）。 */
    offlineSspAdd: function (magnetUrl, directoryId) {
      var payload = JSON.stringify({
        url: magnetUrl,
        wp_path_id: directoryId || '0',
        ac: 'add_task_url',
        app_ver: '99.99.99.99'
      });
      var encrypted = cipher.lixianRsaEncrypt(Buffer.from(payload, 'utf8'));
      return fetchJson(LIXIAN_SSP, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'User-Agent': ANDROID_UA,
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'
        },
        body: new URLSearchParams([['data', encrypted]]).toString()
      }).then(function (res) {
        if (H.num(res.errcode || res.errno || res.code) === 10008) {
          return { ok: true, alreadyTransferred: true, message: '任务已存在（115 已认出该资源）' };
        }
        if (res.state === false || res.errcode || res.errno) {
          throw H.SaveError('PAN115_OFFLINE_FAILED: ' + (messageOf(res) || H.str(res.errcode)), 'PAN115_FAILED');
        }
        return { ok: true, message: messageOf(res) || '已加入 115 离线下载（ssp 通道）', via: 'ssp' };
      });
    },

    listOfflineTasks: function () {
      return getJson(LIXIAN_WEB, [['ac', 'task_lists'], ['page', '1']]).then(function (res) {
        return H.arrayValue(H.recordValue(res, 'tasks')).filter(H.isRecord).map(function (t) {
          return {
            infoHash: H.str(t.info_hash),
            name: H.str(t.name),
            percent: H.num(t.percentDone),
            status: H.num(t.status),
            statusText: H.str(t.status_text)
          };
        });
      });
    },

    /** 移动：files/move（fid[0] + pid）。用于把磁力秒存「包裹目录」里的真文件提回上一层。 */
    moveItem: function (targetParentId, itemId) {
      var fid = String(itemId || '');
      if (!fid) throw H.SaveError('PAN115_MOVE_FAILED: 缺少 fid', 'BAD_REQUEST');
      return postForm(WEBAPI + '/files/move', [
        ['fid[0]', fid],
        ['pid', String(targetParentId || '0')]
      ]).then(function (res) {
        assertState(res, 'PAN115_MOVE_FAILED');
        return { ok: true, fid: fid };
      });
    },

    /**
     * v0.30.0：拆「磁力包裹目录」。
     * 115 把磁力秒存的结果建成一个与种子同名的**目录**（名字常带视频扩展名，如
     * `[BonoboSubs]…E127.mkv`），真文件躺在里面。旧代码把它当成「0 字节占位文件」，
     * 于是判「没落盘」。这里把里层真视频提回目标目录，再删空壳目录。
     * 只处理「目录名带视频扩展名」的壳；里面有子目录则一律不动（整包不分层拆）。
     */
    unwrapVideoDirs: function (directoryId, opts) {
      opts = opts || {};
      var VIDEO_EXT = VIDEO_EXT_RE;
      var moved = [];
      var shells = [];
      return client.listItems(directoryId).then(function (items) {
        var wraps = items.filter(function (it) {
          return it && it.isDir && VIDEO_EXT.test(it.name);
        });
        var seq = Promise.resolve();
        wraps.forEach(function (w) {
          seq = seq.then(function () {
            return client.listItems(w.id).then(function (inner) {
              var subDirs = inner.filter(function (x) { return x && x.isDir; });
              if (subDirs.length) return null;           /* 有子目录：整包结构，不拆 */
              var vids = inner.filter(function (x) {
                return x && !x.isDir && VIDEO_EXT.test(x.name) && H.num(x.sizeBytes) > 0;
              });
              if (!vids.length) return null;             /* 还没下完 / 只有空壳：等下一轮 */
              var s2 = Promise.resolve();
              vids.forEach(function (v) {
                s2 = s2.then(function () {
                  return client.moveItem(directoryId, v.id).then(function () {
                    moved.push({ name: v.name, sizeBytes: v.sizeBytes, from: w.name });
                  }).catch(function (eM) {
                    shells.push({ name: w.name, moveError: H.str(eM && eM.message).slice(0, 120) });
                  });
                });
              });
              return s2.then(function () {
                /* 只删「搬空了的」壳：删前再列一次，宁可留空目录也不误删 */
                return client.listItems(w.id).then(function (left) {
                  if (left.length) return null;
                  return postForm(WEBAPI + '/rb/delete', [
                    ['pid[0]', String(w.id)], ['fid[0]', String(w.id)]
                  ]).then(function () { return null; }).catch(function () { return null; });
                });
              });
            });
          });
        });
        return seq;
      }).then(function () {
        return { ok: moved.length > 0, moved: moved, problems: shells };
      });
    },

    verify: function (directoryId, expected) {
      /* v0.30.0：先拆包裹目录，再回读——不然磁力秒存的文件永远「看不见」 */
      return client.unwrapVideoDirs(directoryId).catch(function () {
        return { ok: false, moved: [], problems: [] };
      }).then(function (unwrap) {
        return client.verifyFlat(directoryId, expected).then(function (v) {
          v.unwrapped = unwrap && unwrap.moved ? unwrap.moved : [];
          if (v.detail && v.unwrapped.length) {
            v.detail += '；已拆包裹 ' + v.unwrapped.length + ' 个（' + v.unwrapped.map(function (m) {
              return m.name;
            }).join(' / ').slice(0, 200) + '）';
          }
          return v;
        });
      });
    },

    verifyFlat: function (directoryId, expected) {
      return client.listItems(directoryId).then(function (items) {
        var VIDEO_EXT = /\.(mkv|mp4|avi|mov|ts|m2ts|mts|iso|rmvb|rm|flv|wmv|m4v|webm|mpg|mpeg|vob|3gp|ogv|f4v|divx)$/i;
        /* v0.22.4 认文件不认文件名：除视频扩展名外，再要求大小达到正常视频量级，
         * 把几 MB 的引流/广告文件剔除（谐音文件名不影响，真假只看内容）。 */
        var realVideo = function (it) {
          return !!it && !it.isDir && VIDEO_EXT.test(it.name) &&
            H.num(it.sizeBytes) >= H.MIN_VIDEO_BYTES;
        };
        var found;
        if (Array.isArray(expected) && expected.length) {
          /* 精确匹配：按文件名或 fid，nfo/jpg 不会命中 */
          found = items.filter(function (it) {
            return expected.some(function (e) {
              return (e.name && it.name === e.name) || (e.fid && it.id === e.fid);
            });
          });
        } else {
          /* 无期望清单：只认视频文件，忽略刮削元数据，杜绝"目录非空即成功" */
          found = items.filter(function (it) { return !it.isDir && VIDEO_EXT.test(it.name); });
        }
        var real = found.filter(realVideo);
        return {
          ok: real.length > 0,
          entries: items.slice(0, 30),
          matched: real.slice(0, 30),
          detail: '目标目录读到 ' + items.length + ' 项，匹配目标文件 ' + found.length +
            ' 个，其中正常视频 ' + real.length + ' 个'
        };
      });
    }
  };
  return client;
}

module.exports = {
  createClient: createClient,
  WEBAPI: WEBAPI,
  stateOf: stateOf,
  messageOf: messageOf
};
