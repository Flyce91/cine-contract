/* ============================================================================
 * 影契 CineContract · OpenList 执行层适配器  (零依赖 / Node >= 18)
 * ----------------------------------------------------------------------------
 * 设计依据（用户 2026-11-14 的建议，经官方文档核实）：
 *
 *   「盘与盘之间的移动交给 OpenList，因为它能自动选择是哈希值匹配，
 *     还是先下载后上传；应用不必接管 LitePan / CloudDrive2，也不用把
 *     网盘映射成本地文件夹——OpenList 网页里就能选从哪个盘到哪个盘。」
 *
 * OpenList 官方文档 https://doc.oplist.org/guide/advanced/rapid_upload ：
 *   · 使用方法：在列表右键文件 →「复制」→ 选择目标文件夹，即完成跨盘移动。
 *   · 「秒传有个前提：A 网盘要秒传的文件，在 B 网盘已经有了，才可以秒传，
 *     否则就是正常上传。」—— 即**由 OpenList 自己判定**，调用方不指定。
 *   · 秒传矩阵：左侧源盘、顶部目标盘；阿里云盘(Open) → 115 ✅。
 *   · 哈希矩阵 https://docs.oplist.org/seeds/rapid-upload ：
 *     阿里云盘 Open 提供 SHA1、115 需要 SHA1 → SHA1×SHA1 = 可直接秒传；
 *     夸克 Open 提供 SHA1 但 115 侧不匹配秒传路径，通常走下载→上传。
 *   · 阿里云盘 Open / 天翼云盘需在「存储配置」里打开秒传开关，否则正常上传。
 *
 * 所以本适配器的职责边界：
 *   ✅ 探活 / 列盘 / 生成跨盘复制指令 / 落盘回读验证
 *   ❌ 不判断秒传还是上传（OpenList 判定）、不接管 CD2 / LitePan、
 *      不读取任何本地挂载目录、不持有网盘账号凭据（凭据留在 OpenList）
 *
 * 策略（用户 2026-11-15「按顺序依次执行」）：v0.10 四步取源链
 *   ① 115 直源 → ② 磁力离线 → ③ 阿里【多个合规候选】逐个哈希（首个命中即搜索截止）
 *   → ④ 全部 MISS 才夸克 download→upload（剧集自动 / 影片默认 hold / forceRelay 强制）。
 *   本文件 planCommand 属【仿真层 L2】：decideRoute 在阿里全 MISS 时已把 chosen
 *   切到夸克，from 会是 quark；那道 aliyun&&非RAPID 硬闸只是防御、正常不触发。
 *   真实执行【L3 四步链】在 src/executor.js：阿里候选逐个 /api/fs/copy + 观察窗，
 *   首个 HIT 即停；全 MISS 才按类型门控下发夸克。①② 属 115 直接拥有、不走跨盘复制，
 *   磁力 add_offline_download 未接线、如实标注。decidedBy 恒为 OpenList（秒传/上传由它判定）。
 *     v0.27.16 校正：未接线的只是本适配器（OpenList 侧没有 add_offline_download）。
 *     115 磁力离线由 save/pan115.js 的 web 签名通道实现，生产链路可用。
 *
 * 诚实边界：mode = simulation 时**只生成指令、绝不执行**，不伪造落盘。
 * ==========================================================================*/
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CineOpenList = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var http = null, https = null;
  try { http = require('http'); https = require('https'); } catch (e) {}

  var VERSION = '0.20.0';
  /* v0.6：路径来自 2026-11-14 实测的 OpenList 管理 API /api/admin/storage/list，
   * 是 OpenList 里的**虚拟挂载路径**，不是飞牛本地文件夹、也不要求本地有映射。
   * 旧值（/115open 等）会让三盘都落到根目录 /，造成「三盘 ready」的假绿灯。 */
  var DEFAULT_CONFIG = {
    baseUrl: 'http://127.0.0.1:5244',   // NAS 内网；若容器够不到可改 http://your-nas.example.com:5244
    token: '',                            // OpenList 管理后台「设置 → 其他 → API Token」
    paths: {
      '115': '/vol1/1000/Openlist/115',
      quark: '/vol1/1000/Openlist/夸克'
    }
  };

  /* 跨盘方式说明：底层「秒传还是下载上传」仍由 OpenList 判定（decidedBy 不变）。
   * v0.31.14 策略层：阿里云盘整体撤除；取源只剩 115 直源 / 磁力离线 / 夸克兜底，夸克按内容类型
   * 门控放行夸克 download→upload。policy 值保持 hash-probe-then-relay 以兼容既有断言。 */
  var TRANSFER_MATRIX = {
    '115>115': {
      label: '同盘直存 / 无需跨盘', decidedBy: 'OpenList', policy: 'direct',
      note: '资源本就在 115，只需按契约目录整理命名，不产生跨盘复制。'
    },
    'quark>115': {
      label: '固定 download→upload（普通复制任务）', decidedBy: 'OpenList', policy: 'download-upload',
      note: '③ 夸克为唯一兜底传输源（仅 115 直源与磁力都未胜出才轮到）。应用不做哈希秒传投机，直接按普通跨盘复制提交；'
        + '剧集/动漫自动放行、无需确认；影片默认不走（挂起），forceRelay 才强制。'
        + '下载→上传的执行细节由 OpenList 处理；若它恰好判定可秒传，属内部优化，不影响策略。'
    }
  };
  function describeTransfer(from, to) {
    var key = String(from) + '>' + String(to);
    return TRANSFER_MATRIX[key] || {
      label: '由 OpenList 自行判定', decidedBy: 'OpenList',
      note: '未收录的盘组合：OpenList 依据驱动提供的哈希与目标盘要求自动选择秒传或普通上传。'
    };
  }

  /* ------------------------------------------------------------ HTTP */
  function request(baseUrl, token, method, apiPath, body, timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (!http) return reject(new Error('当前环境无 http 模块（浏览器内请用服务端代理）'));
      var u;
      try { u = new URL(apiPath, baseUrl); }
      catch (e) { return reject(new Error('OpenList 地址无效：' + baseUrl)); }
      var mod = u.protocol === 'https:' ? https : http;
      var payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
      var opts = {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        method: method,
        headers: { 'Accept': 'application/json' },
        timeout: timeoutMs || 6000
      };
      if (payload) {
        opts.headers['Content-Type'] = 'application/json';
        opts.headers['Content-Length'] = payload.length;
      }
      /* OpenList/AList 的 API token 直接放 Authorization，不加 "Bearer " 前缀 */
      if (token) opts.headers['Authorization'] = token;

      var req = mod.request(opts, function (res) {
        var chunks = [];
        res.on('data', function (c) { chunks.push(c); });
        res.on('end', function () {
          var s = Buffer.concat(chunks).toString('utf8');
          try { resolve({ status: res.statusCode, data: JSON.parse(s) }); }
          catch (e) { resolve({ status: res.statusCode, raw: s.slice(0, 300) }); }
        });
      });
      req.on('timeout', function () { req.destroy(new Error('连接 OpenList 超时')); });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  /* --------------------------------------------------------- Adapter */
  function Adapter(cfg) {
    cfg = cfg || {};
    this.baseUrl = String(cfg.baseUrl || DEFAULT_CONFIG.baseUrl).replace(/\/+$/, '');
    this.token = String(cfg.token || '');
    this.paths = Object.assign({}, DEFAULT_CONFIG.paths, cfg.paths || {});
  }

  Adapter.prototype.ping = function () {
    return request(this.baseUrl, this.token, 'GET', '/api/public/settings', null);
  };

  Adapter.prototype.listDir = function (p, opts) {
    opts = opts || {};
    /* v0.20.2：默认 20 条是给目录弹层用的；账本回读要整目录拉全（一页 60 集），
       不分页会把 48 集的包只读出 20 集，账本错得离谱。 */
    var pp = Math.max(1, Math.min(Number(opts.perPage) || 20, 200));
    return request(this.baseUrl, this.token, 'POST', '/api/fs/list',
      { path: p || '/', page: 1, per_page: pp, refresh: !!opts.refresh });
  };

  Adapter.prototype.copy = function (srcDir, dstDir, names) {
    return request(this.baseUrl, this.token, 'POST', '/api/fs/copy',
      { src_dir: srcDir, dst_dir: dstDir, names: names || [] }, 30000);
  };

  /* 管理 API：列出 OpenList 里真正挂载的存储，用来核对盘路径（只读，不回显 token） */
  Adapter.prototype.listStorages = function () {
    return request(this.baseUrl, this.token, 'GET', '/api/admin/storage/list', null);
  };

  /* 落盘回读验证：不信任复制回执，重新查目标文件是否真的存在（巡影证据闸） */
  Adapter.prototype.stat = function (fullPath) {
    return request(this.baseUrl, this.token, 'POST', '/api/fs/get', { path: fullPath });
  };

  /* v0.20 中转引擎：复制任务池查询（OpenList tache：copy 类别的 undone/done） */
  Adapter.prototype.taskList = function (kind, done) {
    var k = String(kind || 'copy');
    return request(this.baseUrl, this.token, 'GET',
      '/api/admin/task/' + k + (done ? '/done' : '/undone'), null);
  };

  /* v0.20 中转引擎：取消一个复制任务。
   * 2026-11-17 实测：OpenList 的 cancel 端点用 **query 参数 tid**，JSON body 会 404 "task not found"。 */
  Adapter.prototype.taskCancel = function (kind, taskId) {
    var k = String(kind || 'copy');
    return request(this.baseUrl, this.token, 'POST', '/api/admin/task/' + k + '/cancel?tid=' +
      encodeURIComponent(String(taskId || '')), null, 15000);
  };

  /* v0.8 L3：目标目录不存在时先建目录，避免把复制指令投进一个无效路径 */
  Adapter.prototype.mkdir = function (dir) {
    return request(this.baseUrl, this.token, 'POST', '/api/fs/mkdir', { path: dir }, 15000);
  };

  /* 真实探测：服务是否可达 + 每个盘在 OpenList 里是否可见。全程不伪造。 */
  Adapter.prototype.probe = function () {
    var self = this;
    var out = {
      executor: 'OpenList', baseUrl: this.baseUrl, tokenPresent: !!this.token,
      probedAt: new Date().toISOString(),
      service: { reachable: false }, drives: {}
    };
    return this.ping().then(function (r) {
      out.service = {
        reachable: r.status === 200,
        httpStatus: r.status,
        version: (r.data && r.data.data && r.data.data.version) || null,
        detail: r.status === 200
          ? 'OpenList 服务可达（/api/public/settings 返回 200）'
          : 'OpenList 返回 HTTP ' + r.status + '，请检查地址/端口'
      };
      if (!out.service.reachable) {
        Object.keys(self.paths).forEach(function (k) {
          out.drives[k] = { status: 'unknown', path: self.paths[k], detail: '服务不可达，未探测', via: 'OpenList' };
        });
        return out;
      }
      var tasks = Object.keys(self.paths).map(function (k) {
        var p = self.paths[k];
        return self.listDir(p).then(function (lr) {
          var ok = lr.status === 200 && lr.data && lr.data.code === 200;
          var authFail = lr.status === 401 || (lr.data && lr.data.code === 401);
          var content = ok && lr.data.data && lr.data.data.content;
          out.drives[k] = {
            status: ok ? 'ready' : (authFail ? 'unauthorized' : 'missing'),
            path: p, via: 'OpenList',
            entries: Array.isArray(content) ? content.length : null,
            detail: ok
              ? 'OpenList 中该目录可见' + (Array.isArray(content) ? '（' + content.length + ' 项）' : '')
              : authFail ? 'API Token 无效或缺失：请在 OpenList 后台生成并填入'
                : 'OpenList 中该路径不存在或不可读（HTTP ' + lr.status + ' / code ' + (lr.data && lr.data.code) + '）'
          };
        }).catch(function (e) {
          out.drives[k] = { status: 'error', path: p, via: 'OpenList', detail: '请求失败：' + e.message };
        });
      });
      /* 顺带列出 OpenList 根目录里实际挂载的存储名，省得用户猜路径。 */
      tasks.push(self.listDir('/').then(function (lr) {
        var content = lr.status === 200 && lr.data && lr.data.code === 200
          && lr.data.data && lr.data.data.content;
        out.rootChildren = Array.isArray(content)
          ? content.filter(function (x) { return x && x.is_dir; }).map(function (x) { return x.name; }).slice(0, 30)
          : null;
      }).catch(function () { out.rootChildren = null; }));
      return Promise.all(tasks).then(function () { return out; });
    }).catch(function (e) {
      out.service = { reachable: false, detail: '无法连接 OpenList：' + e.message };
      Object.keys(self.paths).forEach(function (k) {
        out.drives[k] = { status: 'unknown', path: self.paths[k], detail: '服务不可达，未探测', via: 'OpenList' };
      });
      return out;
    });
  };

  /* ------------------------------------------------ 编排决策 → OpenList 指令
   * 输入是引擎 runTask() 的结果。引擎只决定「动作 + 源盘 + 目标路径」，
   * 至于秒传还是下载上传，指令里**不写**，交给 OpenList 自动判定。        */
  function planCommand(result, cfg) {
    cfg = cfg || {};
    var paths = Object.assign({}, DEFAULT_CONFIG.paths, cfg.paths || {});
    var attempt = result && result.attempt;
    var dest = result && result.destination;
    var route = result && result.route;

    if (!attempt || !dest || !route || route.action === 'none') {
      return {
        willExecute: false, reason: '本次决策无需跨盘动作（或已被证据闸挂起 / 无合规资源）',
        api: null, body: null, strategy: null
      };
    }
    var from = attempt.from, to = attempt.to;

    var strategy = describeTransfer(from, to);
    var srcRoot = paths[from] || ('/' + from);
    var dstRoot = paths[to] || '/';
    var dstDir = (dstRoot === '/' ? '' : dstRoot) + (dest.dir === '/' ? '' : dest.dir);

    /* 同盘直存：不产生跨盘复制，只做目录整理 */
    if (from === to) {
      return {
        willExecute: true, api: 'POST /api/fs/list (校验)', method: 'POST',
        endpoint: '/api/fs/list',
        body: { path: dstDir || '/' },
        srcDrive: from, dstDrive: to, strategy: strategy,
        note: '目标盘与源盘相同，按契约目录整理即可，无需跨盘复制。',
        executed: false, mode: 'simulation'
      };
    }

    return {
      willExecute: true,
      api: 'POST /api/fs/copy', method: 'POST', endpoint: '/api/fs/copy',
      body: {
        src_dir: srcRoot,
        dst_dir: dstDir || '/',
        names: ['<由搜索结果填充：' + (route.candidateId || '候选文件名') + '>']
      },
      srcDrive: from, dstDrive: to, strategy: strategy,
      transferMode: route.transferMode || null,
      verifyWith: { api: 'POST /api/fs/get', path: (dstDir || '') + '/' + dest.filename },
      note: (from === 'quark'
          ? '夸克资源固定走 download→upload，由 OpenList /api/fs/copy 执行；不做哈希秒传投机。'
            : '应用只下发「从哪个盘到哪个盘」；具体执行方式由 OpenList 判定。')
        + ' names 需由真实搜索结果填充，演示数据不包含 OpenList 内的真实文件名。',
      executed: false, mode: 'simulation'
    };
  }

  return {
    VERSION: VERSION,
    DEFAULT_CONFIG: DEFAULT_CONFIG,
    TRANSFER_MATRIX: TRANSFER_MATRIX,
    describeTransfer: describeTransfer,
    planCommand: planCommand,
    Adapter: Adapter
  };
});
