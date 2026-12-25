/**
 * 夸克落盘适配器：分享链四步转存（token → detail → save → poll task）。
 *
 * 移植自巡影 A 方案 quark-cookie-client.ts（真机跑过、有单测覆盖）。
 * 夸克没有可用的磁力离线 Web 接口，所以 supports 里不含 magnet —— 这不是遗漏，
 * 磁力一律交给 115 离线，别在这里空转。
 */
'use strict';

var H = require('./http');

var BASE = 'https://drive-pc.quark.cn';
var QUERY = 'pr=ucpro&fr=pc&uc_param_str='; /* uc_param_str 必须留空 */
var UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124 Safari/537.36';
var PAGE_SIZE = 50;
var AUTH_CODE = 31001;

function unwrap(response, prefix) {
  var code = H.num(H.recordValue(response, 'code'));
  if (code === 0) return H.recordValue(response, 'data');
  var message = H.str(H.recordValue(response, 'message') || H.recordValue(response, 'msg'));
  if (code === AUTH_CODE || /require login|未登录|登录|登陆|relogin/i.test(message)) {
    throw H.SaveError('QUARK_AUTH_FAILED: ' + message, 'AUTH');
  }
  throw H.SaveError(prefix + ': code=' + code + ' ' + message, 'QUARK_FAILED');
}

/**
 * @param {{secret:{cookie:string}}} credential
 * @param {{fetchJson?:Function, sleep?:Function, pollAttempts?:number, pollDelayMs?:number}} [options]
 */
function createClient(credential, options) {
  options = options || {};
  var cookie = H.str(credential && credential.secret && credential.secret.cookie).trim();
  if (!cookie) throw H.SaveError('缺少夸克 cookie，请先扫码登录', 'NO_CREDENTIAL');
  if (cookie.charAt(0) === '"' && cookie.charAt(cookie.length - 1) === '"') cookie = cookie.slice(1, -1);
  var fetchJson = options.fetchJson || H.makeFetchJson();
  var sleepFn = options.sleep || H.sleep;
  var pollAttempts = options.pollAttempts || 30;
  var pollDelayMs = options.pollDelayMs === undefined ? 1000 : options.pollDelayMs;

  function headers() {
    return {
      Cookie: cookie,
      'User-Agent': UA,
      Referer: 'https://pan.quark.cn/',
      Origin: 'https://pan.quark.cn',
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*'
    };
  }
  function getJson(path, params) {
    var query = new URLSearchParams(QUERY);
    (params || []).forEach(function (kv) { query.set(kv[0], kv[1]); });
    return fetchJson(BASE + path + '?' + query.toString(), { method: 'GET', headers: headers() });
  }
  function postJson(path, body) {
    return fetchJson(BASE + path + '?' + QUERY, {
      method: 'POST', headers: headers(), body: JSON.stringify(body || {})
    });
  }
  function listFrom(data) {
    return H.arrayValue(H.recordValue(data, 'list')).filter(H.isRecord);
  }

  var client = {
    brand: 'quark',
    label: '夸克',
    supports: ['share'],

    ensureFolder: function (name, parentId) {
      return postJson('/1/clouddrive/file', {
        pdir_fid: parentId || '0', file_name: name, dir_path: '', dir_init_lock: false
      }).then(function (res) {
        var data = unwrap(res, 'QUARK_CREATE_FOLDER_FAILED');
        var fid = H.str(H.recordValue(data, 'fid'));
        if (!fid) throw H.SaveError('QUARK_CREATE_FOLDER_FAILED: 响应缺 data.fid', 'BAD_RESPONSE');
        return fid;
      });
    },

    /** 删除（进回收站）：file/delete。接口要求 current_dir_fid 与 filelist「二选一」
     *  （同时为空报 14001、同时有值也报 14001）。删指定项用 filelist 模式：
     *  只传待删 fid 列表，current_dir_fid 留空。action_type=2 进回收站。
     *  删除是异步任务，是否真删由上层回读确认。 */
    removeItem: function (parentId, fileIds) {
      var ids = Array.isArray(fileIds) ? fileIds : [fileIds];
      return postJson('/1/clouddrive/file/delete', {
        current_dir_fid: '',
        filelist: ids.map(String),
        action_type: 2
      }).then(function (res) {
        unwrap(res, 'QUARK_DELETE_FAILED');
        return { ok: true };
      });
    },

    listItems: function (directoryId) {
      return getJson('/1/clouddrive/file/sort', [
        ['pdir_fid', directoryId || '0'], ['_page', '1'], ['_size', String(PAGE_SIZE)],
        ['_fetch_total', '1'], ['_sort', 'file_type:asc,updated_at:desc']
      ]).then(function (res) {
        return listFrom(unwrap(res, 'QUARK_LIST_FAILED')).map(function (item) {
          return {
            id: H.str(item.fid),
            name: H.str(item.file_name),
            isDir: item.dir === true,
            sizeBytes: H.num(item.size)
          };
        });
      });
    },

    /** 第 1 步：pwd_id + passcode（公开分享传空串）换 stoken。 */
    getShareToken: function (pwdId, passcode) {
      return postJson('/1/clouddrive/share/sharepage/token', {
        pwd_id: pwdId, passcode: passcode || ''
      }).then(function (res) {
        var data = unwrap(res, 'QUARK_SHARE_TOKEN_FAILED');
        var stoken = H.str(H.recordValue(data, 'stoken'));
        if (!stoken) throw H.SaveError('QUARK_SHARE_TOKEN_FAILED: 响应缺 stoken', 'BAD_RESPONSE');
        return stoken;
      });
    },

    /** 第 2 步：列出分享内容，每条带 share_fid_token。pdirFid 支持进子目录翻页。 */
    listShareDetail: function (pwdId, stoken, pdirFid) {
      return getJson('/1/clouddrive/share/sharepage/detail', [
        ['pwd_id', pwdId], ['stoken', stoken], ['pdir_fid', pdirFid || '0'], ['force', '0'],
        ['_page', '1'], ['_size', '200'], ['_fetch_banner', '0'],
        ['_fetch_share', '0'], ['_fetch_total', '1'], ['_sort', 'file_type:asc,updated_at:desc']
      ]).then(function (res) {
        return listFrom(unwrap(res, 'QUARK_SHARE_DETAIL_FAILED'));
      });
    },

    /** 第 3 步：提交转存，返回异步任务 id。 */
    saveShare: function (input) {
      return postJson('/1/clouddrive/share/sharepage/save', {
        fid_list: input.fidList,
        fid_token_list: input.fidTokenList,
        to_pdir_fid: input.toDirId,
        pwd_id: input.pwdId,
        stoken: input.stoken,
        pdir_fid: '0',
        scene: 'link'
      }).then(function (res) {
        var data = unwrap(res, 'QUARK_SHARE_SAVE_FAILED');
        var taskId = H.str(H.recordValue(data, 'task_id'));
        if (!taskId) throw H.SaveError('QUARK_SHARE_SAVE_FAILED: 响应缺 task_id', 'BAD_RESPONSE');
        return taskId;
      });
    },

    pollTask: function (taskId) {
      var self = this;
      var attempt = 0;
      function next() {
        if (attempt >= pollAttempts) return Promise.resolve(false);
        var i = attempt++;
        return self.taskStatus(taskId, i).then(function (result) {
          if (result.complete) return true;
          return sleepFn(pollDelayMs).then(next);
        });
      }
      return next();
    },

    /* Recheck a timed-out save task after restart. Only status=2 means the
     * selected Quark files are ready for a cross-drive copy. */
    taskStatus: function (taskId, retryIndex) {
      return getJson('/1/clouddrive/task', [
        ['task_id', taskId], ['retry_index', String(Number(retryIndex) || 0)]
      ]).then(function (res) {
        var data = unwrap(res, 'QUARK_TASK_FAILED');
        var status = Number(H.recordValue(data, 'status'));
        return { taskId: H.str(taskId), status: isFinite(status) ? status : null, complete: status === 2 };
      });
    },

    /**
     * 只读探针（不转存）：token + 递归 detail，返回分享内全部文件 [{name,fid,sizeBytes}]（含子目录）。
     * A 方案核验用，逻辑与 receiveShare 内的递归一致，但不发起任何转存。
     */
    probeShare: function (pwdId, passcode) {
      var self = this;
      return self.getShareToken(pwdId, passcode).then(function (stoken) {
        var all = [];
        function walk(pdirFid, depth, prefix) {
          if (depth > 6) return Promise.resolve();
          return self.listShareDetail(pwdId, stoken, pdirFid).then(function (items) {
            return items.reduce(function (chain, it) {
              return chain.then(function () {
                if (it.dir === true) {
                  return walk(H.str(it.fid), depth + 1, prefix + H.str(it.file_name) + '/');
                }
                all.push({ name: prefix + H.str(it.file_name), fid: H.str(it.fid), sizeBytes: H.num(it.size) });
              });
            }, Promise.resolve());
          });
        }
        return walk('0', 0, '').then(function () { return all; });
      });
    },

    /**
     * 完整转存链；resolver 传进来是为了让「文件清单」在落盘前可回读。
     * v0.20.3 新增 opts.onlyNames：只转存命中（**全路径正则**，无效正则回退子串）的文件，
     * 用于「整包已收大半、只补缺集」；带 onlyNames 时递归进分享子目录（深度上限 4 层）。
     */
    receiveShare: function (pwdId, passcode, directoryId, opts) {
      var self = this;
      opts = opts || {};
      var only = Array.isArray(opts.onlyNames)
        ? opts.onlyNames.map(function (s) {
            var p = String(s || '');
            try { return { re: new RegExp(p), raw: p }; }
            catch (e) { return { re: null, raw: p }; }
          }).filter(function (o) { return o.re || o.raw; })
        : null;
      var stoken;
      var detail;
      /* v0.29.12：逐集跳过超限文件时，把跳过的文件名带进最终返回值（跨 then 作用域） */
      var skippedList = [];
      return self.getShareToken(pwdId, passcode).then(function (token) {
        stoken = token;
        /* 统一递归：无论是否选择性转存，都把分享里全部文件（含子目录）列出来，
         * 记全相对路径 __path；同时单独保留根级项（整包保存时保留目录结构）。
         * 修旧缺陷：旧逻辑整包模式只看根级、文件夹 size 为 0，
         * 藏在子目录里的大体积正片会绕过 10GB 预检。 */
        var all = [];
        var rootItems = [];
        function walk(pdirFid, depth, prefix) {
          if (depth > 6) return Promise.resolve();
          return self.listShareDetail(pwdId, stoken, pdirFid).then(function (items) {
            return items.reduce(function (chain, it) {
              return chain.then(function () {
                if (it.dir === true) {
                  if (depth === 0) rootItems.push(it);
                  return walk(H.str(it.fid), depth + 1, prefix + H.str(it.file_name) + '/');
                }
                it.__path = prefix + H.str(it.file_name);
                all.push(it);
                if (depth === 0) rootItems.push(it);
              });
            }, Promise.resolve());
          });
        }
        return walk('0', 0, '').then(function () {
          if (only) {
            var picked = all.filter(function (it) {
              return only.some(function (o) {
                if (o.re) return o.re.test(it.__path);
                return String(it.__path).indexOf(o.raw) >= 0;
              });
            });
            if (!picked.length) {
              throw H.SaveError('QUARK_ONLY_NOMATCH: onlyNames 命中 0 个文件（分享内共 '
                + all.length + ' 个文件，深度遍历完成）', 'ONLY_NOMATCH');
            }
            /* allFiles 供「单文件容量闸」逐个判定；guardBytes 只用于日志/提示里的合计展示 */
            return { saveItems: picked, allFiles: picked, perFile: true, guardBytes: picked.reduce(function (a, it) { return a + (H.num(it.size) || 0); }, 0) };
          }
          /* 整包保存：存根级项（保留目录结构）；容量闸按「逐个真实文件」算，不按合计 */
          return { saveItems: rootItems, allFiles: all, perFile: false, guardBytes: all.reduce(function (a, it) { return a + (H.num(it.size) || 0); }, 0) };
        });
      }).then(function (plan) {
        /* 用户硬规则（v0.29.12 改口径）：闸门对象是「单个文件」——
         * 任何单个文件（一集 / 一部）超过上限就不转；多集合计超上限照转。
         * 起因：两京十五日多集合计超 10GB 被整单拒绝，但每一集都没超。
         * opts.maxTaskGB 传 0 **不能关闭**这个闸 —— 0 回退 env
         * CINE_QUARK_TASK_MAX_GB，再回退 10GB；要放宽只能改 env。 */
        var maxGB = Number(opts.maxTaskGB);
        if (!isFinite(maxGB) || maxGB <= 0) {
          maxGB = Number(process.env.CINE_QUARK_TASK_MAX_GB);
          if (!isFinite(maxGB) || maxGB <= 0) maxGB = 10;
        }
        var items = plan.saveItems;
        var capBytes = maxGB * 1024 * 1024 * 1024;
        var allFiles = Array.isArray(plan.allFiles) ? plan.allFiles : [];
        var oversize = maxGB > 0
          ? allFiles.filter(function (f) { return (H.num(f.size) || 0) > capBytes; })
          : [];
        if (oversize.length) {
          var bigTxt = oversize.slice(0, 3).map(function (f) {
            return H.str(f.__path || f.file_name) + ' '
              + ((H.num(f.size) || 0) / 1073741824).toFixed(1) + 'GB';
          }).join('；');
          if (plan.perFile === true) {
            /* 逐集选择：超限的那几集跳过，其余照转；绝不因一集超限把整单拒掉 */
            var kept = items.filter(function (it) { return (H.num(it.size) || 0) <= capBytes; });
            if (!kept.length) {
              throw H.SaveError('QUARK_TASK_TOO_LARGE: 单文件 ' + bigTxt + ' 超过 ' + maxGB
                + 'GB 单文件上限，本批没有可转文件，转存前拦截，未发起任何转存', 'TASK_TOO_LARGE');
            }
            skippedList = oversize.map(function (f) { return H.str(f.__path || f.file_name); });
            items = kept;
            plan.saveItems = kept;
          } else {
            throw H.SaveError('QUARK_TASK_TOO_LARGE: 整包里含单文件 ' + bigTxt + ' 超过 ' + maxGB
              + 'GB 单文件上限（整包无法拆开部分转存），转存前拦截，未发起任何转存', 'TASK_TOO_LARGE');
          }
        }
        detail = items;
        var fids = items.map(function (it) { return H.str(it.fid); }).filter(Boolean);
        var tokens = items.map(function (it) { return H.str(it.share_fid_token); });
        if (!fids.length) throw H.SaveError('QUARK_SHARE_EMPTY: 分享里没有文件', 'EMPTY_SHARE');
        return self.saveShare({
          fidList: fids, fidTokenList: tokens, toDirId: directoryId || '0',
          pwdId: pwdId, stoken: stoken
        });
      }).then(function (taskId) {
        return self.pollTask(taskId).then(function (done) {
          var files = detail.map(function (it) {
            return { name: H.str(it.__path || it.file_name), sizeBytes: H.num(it.size) };
          });
          if (!done) {
            /* 转存任务已提交，夸克后台仍在跑；停止轮询不等于失败，按 pending 如实交付，
               上层不判死、也不要求用户重发（重发只会撞重复任务） */
            return { ok: true, pending: true, taskId: taskId, files: files,
              skippedOversize: skippedList,
              message: '夸克转存任务已提交，后台进行中，稍后到目录可见'
                + ((skippedList.length)
                  ? '（已跳过单文件超限 ' + skippedList.length + ' 个）' : '') };
          }
          return { ok: true, files: files, skippedOversize: skippedList };
        });
      });
    },

    verify: function (directoryId, expected) {
      /* 递归回读：目标目录下任意层级的真实视频都算到位（修旧缺陷：旧逻辑只列一层，
         正片藏在子目录里会被误判失败）。每个文件记全相对路径 __rel。 */
      var all = [];
      function walk(dirId, depth, prefix) {
        if (depth > 6) return Promise.resolve();
        return client.listItems(dirId).then(function (items) {
          return items.reduce(function (chain, it) {
            return chain.then(function () {
              if (it.isDir) return walk(it.id, depth + 1, prefix + it.name + '/');
              it.__rel = prefix + it.name;
              all.push(it);
            });
          }, Promise.resolve());
        });
      }
      function matchName(e, it) {
        if (e && typeof e === 'object') {
          return (e.name && (it.__rel === e.name || it.name === e.name)) || (e.fid && it.id === e.fid);
        }
        return it.__rel === e || it.name === e;
      }
      return walk(directoryId, 0, '').then(function () {
        var real = all.filter(function (it) { return H.isRealVideo(it); });
        if (Array.isArray(expected) && expected.length) {
          var hit = real.filter(function (it) {
            return expected.some(function (e) { return matchName(e, it); });
          });
          /* 期望清单可能是根级文件夹名（整包保存），过滤不到就回退到全部真实视频，
             避免「其实成功了却报失败」 */
          if (hit.length) real = hit;
        }
        var matched = real.slice(0, 30).map(function (it) {
          return { name: it.__rel, fid: it.id, sizeBytes: it.sizeBytes };
        });
        return {
          ok: matched.length > 0,
          entries: all.slice(0, 30),
          matched: matched,
          detail: '夸克目标目录递归读到 ' + all.length + ' 项，其中正常视频 ' + matched.length + ' 个'
        };
      });
    }
  };
  return client;
}

module.exports = { createClient: createClient, unwrap: unwrap, BASE: BASE };
