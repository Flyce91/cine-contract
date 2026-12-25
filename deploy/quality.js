/**
 * 影契 CineContract · 清晰度实证层 v1.1.0（2026-12-18）
 * ----------------------------------------------------------------------------
 * 用户 Libin 的判法（原话）：
 *   “我会查看下该剧其他集的大小，其余的 4K 均是 3G 左右，那我判断它就是 4K，
 *    我会选择保存，然后再查文件真实的属性，是否是 4K，如果是我就会真正保存且保留。”
 *
 * 本模块把这句话拆成三段可执行逻辑：
 *   1) 同剧 4K 体积基线：拿已确认 4K 的集算中位数，未知集落在容差内 → “很可能 4K”；
 *   2) 真实属性复核：不靠文件名，读 MP4/MKV 容器头里的 width / height；
 *   3) 判定口径：宽银幕 3840×1600 也算 4K，不能只卡 height=2160。
 *
 * 诚实边界：
 *   · 读不到（Range 不支持、超时、封装不认识）→ 返回 ok:false，绝不猜成 4K；
 *   · 体积基线只是“要不要先试存”的依据，不是最终结论；最终结论只认真实属性；
 *   · 1080p 的 3GB 动漫确实存在，所以没有 4K 锚点时不得仅凭体积放行。
 */
'use strict';

var fs = require('fs');
var path = require('path');
var childProcess = require('child_process');

var DEFAULT_TOLERANCE = 0.20;
var HEAD_RANGE_BYTES = 2 * 1024 * 1024;
/* 实测：115 的 1GB 4K MP4（非 faststart）moov 在文件尾 5.9MB 处。
 * 2MB 尾段读不到，8MB 才够；再小会误判成“封装不认识”。 */
var TAIL_RANGE_BYTES = 8 * 1024 * 1024;
var MAX_TAIL_RANGE_BYTES = 32 * 1024 * 1024;
/* faststart 的 4K MP4 会把 moov 放在文件头，但 moov 本身随轨数增长：
 * 实测「两京十五日 S01E13」moov = 5.1MB，超出 2MB 头窗口 → boxHeader 因 o+size>end 返回 null
 * → 头部扫不到、尾部也没有 → 误判“封装不认识”。所以按 box 链精确定位 moov 后整块补读。
 * 上限 64MB 只是防呆（正常 4–10MB），超了说明不是正常 moov。 */
var MAX_MOOV_BYTES = 64 * 1024 * 1024;
var DEFAULT_TIMEOUT_MS = 20000;
/* P1 media evidence: ffprobe is preferred for files that have already landed
 * on the CD2/115 mount.  The result is persisted by file identity so a patrol
 * restart does not re-read the same remote FUSE file.  The header parser below
 * remains the safe fallback for containers without ffprobe. */
var DEFAULT_FFPROBE_TIMEOUT_MS = 8000;
var DEFAULT_CACHE_MAX = 2400;
var DEFAULT_CACHE_PATH = process.env.CINE_MEDIA_PROBE_CACHE || path.join(
  process.env.CINE_DATA_DIR || path.join(__dirname, 'data'), 'media-probe-cache.json');
var FFPROBE_STATE = { checked: false, available: false, command: '' };
var CACHE_MEM = Object.create(null);
var CACHE_LOADED = Object.create(null);

function cacheFilePath(opts) {
  opts = opts || {};
  return String(opts.cachePath || DEFAULT_CACHE_PATH);
}

function loadProbeCache(file) {
  if (CACHE_LOADED[file]) return;
  CACHE_LOADED[file] = true;
  try {
    var raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && raw.entries && typeof raw.entries === 'object') CACHE_MEM[file] = raw.entries;
  } catch (e) { /* first run or a partially written cache: start empty */ }
  if (!CACHE_MEM[file]) CACHE_MEM[file] = Object.create(null);
}

function saveProbeCache(file, entries, max) {
  var keys = Object.keys(entries || {});
  max = Number(max) || DEFAULT_CACHE_MAX;
  if (keys.length > max) {
    keys.sort(function (a, b) { return Number(entries[a].at || 0) - Number(entries[b].at || 0); });
    while (keys.length > max) delete entries[keys.shift()];
  }
  try {
    var dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    var tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), entries: entries }), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) { /* evidence must never fail solely because cache is read-only */ }
}

function probeCacheKey(filePath, st) {
  var resolved;
  try { resolved = fs.realpathSync(filePath); } catch (e) { resolved = path.resolve(String(filePath)); }
  return resolved + '|' + Number(st && st.size || 0) + '|' + Number(st && (st.mtimeMs || (st.mtime && st.mtime.getTime())) || 0);
}

function ffprobeCommand(opts) {
  opts = opts || {};
  return String(opts.ffprobePath || process.env.FFPROBE_PATH || 'ffprobe');
}

function ensureFfprobe(opts) {
  if (opts && typeof opts.execFileSync === 'function') return true;
  var cmd = ffprobeCommand(opts);
  if (FFPROBE_STATE.checked && FFPROBE_STATE.command === cmd) return FFPROBE_STATE.available;
  FFPROBE_STATE = { checked: true, available: false, command: cmd };
  try {
    childProcess.execFileSync(cmd, ['-version'], { stdio: 'ignore', timeout: 2500, windowsHide: true });
    FFPROBE_STATE.available = true;
  } catch (e) {
    /* ENOENT means the image does not contain ffprobe.  A timeout also leaves
     * the process disabled for this run so a patrol cannot block repeatedly. */
    FFPROBE_STATE.available = false;
  }
  return FFPROBE_STATE.available;
}

function numOrZero(v) {
  var n = Number(v);
  return isFinite(n) && n > 0 ? n : 0;
}

function ffprobeLocal(filePath, opts) {
  opts = opts || {};
  var cmd = ffprobeCommand(opts);
  var exec = typeof opts.execFileSync === 'function' ? opts.execFileSync : childProcess.execFileSync;
  if (!ensureFfprobe(opts)) return { ok: false, unavailable: true, reason: '容器未安装 ffprobe，已降级为 MP4/MKV 读头' };
  var args = [
    '-v', 'error', '-hide_banner',
    '-show_entries', 'stream=index,codec_type,codec_name,profile,width,height,bit_rate,duration,channels,channel_layout,sample_rate:format=format_name,duration,size,bit_rate',
    '-of', 'json', String(filePath)
  ];
  var out;
  try {
    out = exec(cmd, args, {
      encoding: 'utf8', timeout: Number(opts.ffprobeTimeoutMs) || DEFAULT_FFPROBE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024, windowsHide: true
    });
  } catch (e) {
    return { ok: false, reason: 'ffprobe 失败：' + String(e && (e.stderr || e.message) || e).trim().slice(0, 240) };
  }
  var doc;
  try { doc = JSON.parse(String(out || '')); } catch (e2) { return { ok: false, reason: 'ffprobe 输出不可解析' }; }
  var streams = Array.isArray(doc && doc.streams) ? doc.streams : [];
  var video = streams.filter(function (s) { return s && s.codec_type === 'video'; })[0] || null;
  if (!video || !numOrZero(video.width) || !numOrZero(video.height)) {
    return { ok: false, reason: 'ffprobe 未返回视频宽高' };
  }
  var audios = streams.filter(function (s) { return s && s.codec_type === 'audio'; }).map(function (s) {
    return { codec: String(s.codec_name || ''), channels: numOrZero(s.channels),
      channelLayout: String(s.channel_layout || ''), sampleRate: numOrZero(s.sample_rate),
      bitrate: numOrZero(s.bit_rate) };
  });
  var fmt = doc && doc.format || {};
  var width = numOrZero(video.width), height = numOrZero(video.height);
  var formatName = String(fmt.format_name || '').split(',')[0] || path.extname(filePath).replace(/^\./, '').toLowerCase();
  return {
    ok: true, method: 'ffprobe', degraded: false,
    width: Math.round(width), height: Math.round(height), resolution: resolutionOfSize(width, height),
    is4K: is4K(width, height), format: formatName,
    videoCodec: String(video.codec_name || ''), videoProfile: String(video.profile || ''),
    videoBitrate: numOrZero(video.bit_rate), durationSec: numOrZero(fmt.duration || video.duration),
    bitrate: numOrZero(fmt.bit_rate), audio: audios,
    streams: streams.length
  };
}

/* 4K 判定：3840×2160 是标准；3840×1600/1632 是宽银幕裁切，也算 4K。
 * 2560×1440 / 1920×1080 不得混进来。 */
function is4K(width, height) {
  var w = Number(width) || 0;
  var h = Number(height) || 0;
  if (w >= 3600 && h >= 1200) return true;
  if (h >= 2000 && w >= 2400) return true;
  return false;
}

function resolutionOfSize(width, height) {
  var w = Number(width) || 0;
  var h = Number(height) || 0;
  if (is4K(w, h)) return '2160p';
  if (w >= 1800 || h >= 1000) return '1080p';
  if (w >= 1200 || h >= 700) return '720p';
  if (w > 0 || h > 0) return '480p';
  return '';
}

/* ---------------------------------------------------------------- 体积基线 */
function sizeGB(bytes) {
  return (Number(bytes) || 0) / (1024 * 1024 * 1024);
}
function median(nums) {
  var a = (nums || []).filter(function (n) { return isFinite(n) && n > 0; }).sort(function (x, y) { return x - y; });
  if (!a.length) return 0;
  var mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}
function mad(nums, med) {
  var devs = (nums || []).map(function (n) { return Math.abs(n - med); });
  return median(devs);
}

/**
 * 从同一部剧的文件清单里，抽出“已确认 4K”的体积基线。
 * @param {Array<{name:string,sizeBytes:number,resolution?:string}>} files
 * @param {function} resolutionOf 标题→清晰度（server 注入 Pansou.resolutionOf）
 * @param {{tolerance?:number,minCount?:number}} [opts]
 */
function sizeProfile(files, resolutionOf, opts) {
  opts = opts || {};
  var tolerance = Number(opts.tolerance);
  if (!isFinite(tolerance) || tolerance <= 0) tolerance = DEFAULT_TOLERANCE;
  var minCount = Number(opts.minCount) || 2;
  var list = Array.isArray(files) ? files : [];
  var confirmed = [];
  list.forEach(function (f) {
    if (!f) return;
    var bytes = Number(f.sizeBytes || f.size || 0) || 0;
    if (bytes <= 0) return;
    var res = String(f.resolution || '');
    if (!/2160|4k|uhd/i.test(res) && typeof resolutionOf === 'function') {
      try { res = String(resolutionOf(String(f.name || f.path || '')) || ''); } catch (e) { res = ''; }
    }
    if (!/2160|4k|uhd/i.test(res)) return;
    confirmed.push({ name: String(f.name || f.path || ''), gb: sizeGB(bytes), bytes: bytes });
  });
  if (confirmed.length < minCount) {
    return { ok: false, reason: '没有足够的已确认 4K 参照集', count: confirmed.length, minCount: minCount };
  }
  var gbs = confirmed.map(function (x) { return x.gb; });
  var med = median(gbs);
  var spread = mad(gbs, med);
  /* 容差取“用户口径 20%”与“实际离散度 3×MAD”的较大者，但不放开到 35% 以上，
   * 避免 1080p 2.2GB 混进 4K 3.0GB 的基线。 */
  var tol = Math.max(tolerance, Math.min(0.35, (spread * 3) / (med || 1)));
  return {
    ok: true, count: confirmed.length, medianGB: Number(med.toFixed(3)),
    minGB: Number(Math.min.apply(null, gbs).toFixed(3)),
    maxGB: Number(Math.max.apply(null, gbs).toFixed(3)),
    madGB: Number(spread.toFixed(3)), tolerance: Number(tol.toFixed(4)),
    lowGB: Number((med * (1 - tol)).toFixed(3)),
    highGB: Number((med * (1 + tol)).toFixed(3)),
    samples: confirmed.slice(0, 12)
  };
}

/**
 * 未知体积是否落在基线容差内。
 * @returns {{ok:boolean, probable:boolean, gb:number, deltaPct:number, reason:string}}
 */
function inferBySize(bytes, profile) {
  var gb = sizeGB(bytes);
  if (!profile || !profile.ok) return { ok: false, probable: false, gb: gb, deltaPct: 0, reason: '无 4K 基线' };
  if (gb <= 0) return { ok: true, probable: false, gb: 0, deltaPct: 0, reason: '体积为 0' };
  var delta = (gb - profile.medianGB) / profile.medianGB;
  var probable = delta >= -profile.tolerance && delta <= profile.tolerance;
  return {
    ok: true, probable: probable, gb: Number(gb.toFixed(3)),
    deltaPct: Number((delta * 100).toFixed(1)),
    baselineGB: profile.medianGB,
    rangeGB: [profile.lowGB, profile.highGB],
    reason: probable
      ? '体积 ' + gb.toFixed(2) + 'GB，落在同剧 4K 基线 ' + profile.medianGB + 'GB ±'
        + Math.round(profile.tolerance * 100) + '% 内'
      : '体积 ' + gb.toFixed(2) + 'GB，偏离同剧 4K 基线 ' + profile.medianGB + 'GB 达 '
        + Math.abs(delta * 100).toFixed(1) + '%'
  };
}

/* ---------------------------------------------------------------- 本地读头（CloudDrive2 挂载） */
function readLocalRange(fd, start, length, size) {
  var begin = Math.max(0, Number(start) || 0);
  var len = Math.max(0, Math.min(Number(length) || 0, size - begin));
  if (!len) return Buffer.alloc(0);
  var buf = Buffer.alloc(len);
  var got = 0;
  while (got < len) {
    var n = fs.readSync(fd, buf, got, len - got, begin + got);
    if (!n) break;
    got += n;
  }
  return got ? buf.slice(0, got) : Buffer.alloc(0);
}

/**
 * 读本地文件（CloudDrive2 的 115 FUSE 挂载）的真实分辨率。
 * 只读头 2MB + 必要时尾 8MB/32MB，绝不整部读进内存。
 * @param {string} filePath 例如 /115cd2/TV/动漫/仙逆.../138 4K.mp4
 * @param {{headBytes?:number,tailBytes?:number,maxTailBytes?:number}} [opts]
 * @returns {{ok:boolean,width:number,height:number,resolution:string,format:string,reason:string,sizeBytes:number}}
 */
function probeLocalHeaders(filePath, opts) {
  opts = opts || {};
  var target = String(filePath || '').trim();
  if (!target) return { ok: false, reason: '缺少本地文件路径' };
  var headBytes = Number(opts.headBytes) || HEAD_RANGE_BYTES;
  var tailBytes = Number(opts.tailBytes) || TAIL_RANGE_BYTES;
  var maxTailBytes = Number(opts.maxTailBytes) || MAX_TAIL_RANGE_BYTES;
  var st;
  try { st = fs.statSync(target); } catch (e) { return { ok: false, reason: '本地文件不可读：' + String(e && e.message || e) }; }
  if (!st || !st.isFile()) return { ok: false, reason: '不是普通文件' };
  var size = Number(st.size) || 0;
  if (size <= 0) return { ok: false, reason: '文件大小为 0', sizeBytes: 0 };
  var fd;
  try { fd = fs.openSync(target, 'r'); } catch (e2) { return { ok: false, reason: '打开失败：' + String(e2 && e2.message || e2), sizeBytes: size }; }
  try {
    var head = readLocalRange(fd, 0, headBytes, size);
    var mp4 = scanMoov(head);
    if (mp4.ok) {
      var d = chooseDims(mp4.dims);
      if (d) return Object.assign(verdictOf(d, 'mp4'), { sizeBytes: size });
    }
    var mkv = scanMkv(head);
    if (mkv.ok) {
      var dm = chooseDims(mkv.dims);
      if (dm) return Object.assign(verdictOf(dm, 'mkv'), { sizeBytes: size });
    }
    /* moov 被 2MB 头窗口截断（4K 长片常见）：按 box 链定位后整块补读 */
    var mv = locateMoov(fd, size);
    if (mv && mv.size > 0 && mv.size <= MAX_MOOV_BYTES && mv.size > head.length) {
      var mbuf = readLocalRange(fd, mv.start, mv.size, size);
      if (mbuf.length >= Math.min(mv.size, 4096)) {
        var mp4m = scanMoov(mbuf);
        if (mp4m.ok) {
          var dmm = chooseDims(mp4m.dims);
          if (dmm) return Object.assign(verdictOf(dmm, 'mp4'), { sizeBytes: size, via: 'moov-direct' });
        }
      }
    }
    var tails = [tailBytes, maxTailBytes].filter(function (n, i, arr) { return n > 0 && arr.indexOf(n) === i; });
    for (var i = 0; i < tails.length; i++) {
      var tail = readLocalRange(fd, size - tails[i], tails[i], size);
      var mp4t = scanMoov(tail);
      if (mp4t.ok) {
        var dt = chooseDims(mp4t.dims);
        if (dt) return Object.assign(verdictOf(dt, 'mp4'), { sizeBytes: size });
      }
      var mkvt = scanMkv(tail);
      if (mkvt.ok) {
        var dmt = chooseDims(mkvt.dims);
        if (dmt) return Object.assign(verdictOf(dmt, 'mkv'), { sizeBytes: size });
      }
    }
    return { ok: false, reason: '读不到 MP4/MKV 的宽高（可能是 TS/ISO 或其他封装）', sizeBytes: size };
  } catch (e3) {
    return { ok: false, reason: '读取异常：' + String(e3 && e3.message || e3), sizeBytes: size };
  } finally {
    try { fs.closeSync(fd); } catch (e4) {}
  }
}

/**
 * Probe a landed CD2/115 file with authoritative media metadata first.
 *
 * ffprobe is intentionally best effort: a missing binary, an unsupported
 * container, or a timeout falls back to the existing bounded MP4/MKV header
 * reader.  A fallback never upgrades an unknown file to 4K; it only reports
 * dimensions when the container header proves them.  Results are cached by
 * real path + size + mtime and survive process restarts.
 */
function probeLocal(filePath, opts) {
  opts = opts || {};
  var target = String(filePath || '').trim();
  if (!target) return { ok: false, reason: '缺少本地文件路径' };
  var st;
  try { st = fs.statSync(target); } catch (e) { return { ok: false, reason: '本地文件不可读：' + String(e && e.message || e) }; }
  if (!st || !st.isFile()) return { ok: false, reason: '不是普通文件' };
  var cachePath = cacheFilePath(opts);
  loadProbeCache(cachePath);
  var entries = CACHE_MEM[cachePath];
  var key = probeCacheKey(target, st);
  if (!opts.force && entries[key] && entries[key].value) {
    var cachedValue = entries[key].value;
    /* A header fallback is deliberately provisional.  If ffprobe is now
     * available after a restart, retry it instead of keeping stale low-detail
     * evidence forever; successful ffprobe entries remain stable. */
    var retryDegraded = cachedValue.degraded === true && opts.useFfprobe !== false && ensureFfprobe(opts);
    if (!retryDegraded) return Object.assign({}, cachedValue, { cached: true, cacheKey: key });
  }

  var measured = null;
  var ffReason = '';
  if (opts.useFfprobe !== false) {
    var ff = ffprobeLocal(target, opts);
    if (ff && ff.ok) measured = Object.assign({}, ff, { sizeBytes: Number(st.size) || 0 });
    else ffReason = String(ff && ff.reason || 'ffprobe 不可用');
  } else ffReason = '已禁用 ffprobe';

  if (!measured) {
    var head = probeLocalHeaders(target, opts);
    measured = Object.assign({}, head, {
      sizeBytes: Number(head && head.sizeBytes) || Number(st.size) || 0,
      method: 'header', degraded: true,
      degradedReason: ffReason || 'ffprobe 未启用'
    });
  }
  if (measured && measured.ok === true) {
    entries[key] = { at: Date.now(), value: measured };
    saveProbeCache(cachePath, entries, opts.cacheMax);
  }
  return Object.assign({}, measured, { cached: false, cacheKey: key });
}

/* ---------------------------------------------------------------- 远端读头 */
function fetchRange(url, range, timeoutMs) {
  var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, timeoutMs || DEFAULT_TIMEOUT_MS);
  return fetch(url, {
    headers: { Range: range, Accept: '*/*' },
    signal: ctrl ? ctrl.signal : undefined
  }).then(function (res) {
    clearTimeout(timer);
    if (res.status !== 206 && res.status !== 200) {
      if (res.body && res.body.cancel) res.body.cancel();
      throw new Error('HTTP ' + res.status);
    }
    /* 200 说明服务端忽略了 Range，可能把整部电影吐回来；直接中止，绝不把 1GB 读进内存 */
    if (res.status === 200) {
      if (res.body && res.body.cancel) res.body.cancel();
      throw new Error('服务端不支持 Range（HTTP 200）');
    }
    return res.arrayBuffer().then(function (ab) { return Buffer.from(ab); });
  }, function (e) { clearTimeout(timer); throw e; });
}

function u32(b, o) { return b.readUInt32BE(o); }
function u64(b, o) { return Number(b.readBigUInt64BE(o)); }
function fourCC(b, o) { return b.toString('ascii', o, o + 4); }

function boxHeader(buf, o, end) {
  if (o + 8 > end) return null;
  var size = u32(buf, o);
  var hdr = 8;
  if (size === 1) {
    if (o + 16 > end) return null;
    size = u64(buf, o + 8);
    hdr = 16;
  } else if (size === 0) {
    size = end - o;
  }
  if (size < hdr || o + size > end) return null;
  return { start: o, end: o + size, hdr: hdr, size: size, type: fourCC(buf, o + 4) };
}

function findChild(buf, start, end, type) {
  var o = start;
  while (o + 8 <= end) {
    var box = boxHeader(buf, o, end);
    if (!box) return null;
    if (box.type === type) return box;
    o = box.end;
  }
  return null;
}

function tkhdDims(buf, box) {
  var p = box.start + box.hdr;
  if (p + 84 > box.end) return null;
  var ver = buf[p];
  var off = p + (ver === 1 ? 88 : 76);
  if (off + 8 > box.end) return null;
  var w = u32(buf, off) / 65536;
  var h = u32(buf, off + 4) / 65536;
  if (!isFinite(w) || !isFinite(h)) return null;
  return { width: w, height: h, version: ver };
}

/**
 * 在文件顶层 box 链里定位 moov，返回 { start, size, hdr } 或 null。
 * 只读每个 box 的 16 字节头，mdat 再大也是一步跳过，不做整块读。
 * 解决：faststart 的 4K MP4 moov 常有 5–10MB，超出默认 2MB 头窗口后被截断误判。
 */
function locateMoov(fd, size) {
  var o = 0;
  var guard = 0;
  while (o + 8 <= size && guard++ < 512) {
    var h = readLocalRange(fd, o, 16, size);
    if (h.length < 8) return null;
    var bsz = u32(h, 0);
    var hdr = 8;
    if (bsz === 1) {
      if (h.length < 16) return null;
      bsz = u64(h, 8);
      hdr = 16;
    } else if (bsz === 0) {
      bsz = size - o;
    }
    if (bsz < hdr) return null;
    var t = fourCC(h, 4);
    if (t === 'moov') return { start: o, size: bsz, hdr: hdr };
    if (o + bsz <= o) return null;
    o += bsz;
  }
  return null;
}

function scanMoov(buf) {
  /* moov 可能在文件头（faststart），也可能在文件尾；用 atom 头校验，不靠裸字符串。 */
  var idx = buf.indexOf(Buffer.from('moov', 'ascii'));
  while (idx >= 0) {
    if (idx >= 4) {
      var box = boxHeader(buf, idx - 4, buf.length);
      if (box && box.type === 'moov') {
        var dims = [];
        var o = box.start + box.hdr;
        while (o + 8 <= box.end) {
          var child = boxHeader(buf, o, box.end);
          if (!child) break;
          if (child.type === 'trak') {
            var tk = findChild(buf, child.start + child.hdr, child.end, 'tkhd');
            if (tk) {
              var d = tkhdDims(buf, tk);
              if (d) dims.push(d);
            }
          }
          o = child.end;
        }
        return { ok: true, dims: dims, offset: box.start };
      }
    }
    idx = buf.indexOf(Buffer.from('moov', 'ascii'), idx + 1);
  }
  return { ok: false, dims: [] };
}

function chooseDims(dims) {
  var best = null;
  (dims || []).forEach(function (d) {
    if (!d || !d.width || !d.height) return;
    if (!best || d.width * d.height > best.width * best.height) best = d;
  });
  return best;
}

function verdictOf(d, format) {
  return {
    ok: true, width: Math.round(d.width), height: Math.round(d.height),
    resolution: resolutionOfSize(d.width, d.height),
    is4K: is4K(d.width, d.height), format: format
  };
}

/* ---------------------------------------------------------------- MKV/EBML */
function readVint(buf, o, end, keepMarker) {
  if (o >= end) return null;
  var first = buf[o];
  var len = 1;
  var mask = 0x80;
  while (len <= 8 && !(first & mask)) { len++; mask >>= 1; }
  if (len > 8 || o + len > end) return null;
  var val = keepMarker ? first : (first & (mask - 1));
  for (var i = 1; i < len; i++) val = val * 256 + buf[o + i];
  return { value: val, length: len };
}

var EBML_MASTER = {
  0x1A45DFA3: 1, // EBML
  0x18538067: 1, // Segment
  0x1654AE6B: 1, // Tracks
  0xAE: 1,       // TrackEntry
  0xE0: 1        // Video
};

function scanMkv(buf) {
  if (buf.length < 8 || u32(buf, 0) !== 0x1A45DFA3) return { ok: false, dims: [] };
  var dims = [];
  var trackType = 0;
  var curW = 0;
  var curH = 0;
  var depthGuard = 0;

  function walk(start, end) {
    if (depthGuard++ > 2000) return;
    var o = start;
    while (o < end) {
      var id = readVint(buf, o, end, true);
      if (!id) return;
      var sz = readVint(buf, o + id.length, end, false);
      if (!sz) return;
      var dataStart = o + id.length + sz.length;
      var dataEnd = dataStart + sz.value;
      var unknown = false;
      if (sz.value >= Math.pow(2, sz.length * 7) - 1) {
        dataEnd = end;
        unknown = true;
      }
      if (dataEnd > end) dataEnd = end;
      var eid = id.value;
      if (eid === 0x83) {
        trackType = buf.readUIntBE(dataStart, Math.min(sz.value, 8));
      } else if (eid === 0xB0) {
        curW = buf.readUIntBE(dataStart, Math.min(sz.value, 8));
      } else if (eid === 0xBA) {
        curH = buf.readUIntBE(dataStart, Math.min(sz.value, 8));
      } else if (eid === 0xAE) {
        trackType = 0; curW = 0; curH = 0;
        walk(dataStart, dataEnd);
        if (trackType === 1 && curW && curH) dims.push({ width: curW, height: curH });
      } else if (EBML_MASTER[eid]) {
        walk(dataStart, dataEnd);
      }
      if (unknown) return;
      o = dataEnd;
    }
  }
  walk(0, buf.length);
  return { ok: dims.length > 0, dims: dims };
}

/**
 * 读远端文件的真实分辨率。只读 2MB 头 + 必要时 2MB 尾，不整部下载。
 * @param {string} url OpenList raw_url（或任何支持 Range 的直链）
 * @param {{timeoutMs?:number, rangeBytes?:number}} [opts]
 * @returns {Promise<{ok:boolean,width:number,height:number,resolution:string,format:string,reason:string}>}
 */
function probeRemote(url, opts) {
  opts = opts || {};
  var timeoutMs = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
  var headBytes = Number(opts.headBytes) || HEAD_RANGE_BYTES;
  var tailBytes = Number(opts.tailBytes) || TAIL_RANGE_BYTES;
  var maxTailBytes = Number(opts.maxTailBytes) || MAX_TAIL_RANGE_BYTES;
  var target = String(url || '').trim();
  if (!target) return Promise.resolve({ ok: false, reason: '缺少直链' });

  function readTail(n) {
    return fetchRange(target, 'bytes=-' + n, timeoutMs).then(function (tail) {
      var mp4t = scanMoov(tail);
      if (mp4t.ok) {
        var dt = chooseDims(mp4t.dims);
        if (dt) return verdict(dt, 'mp4');
      }
      var mkvt = scanMkv(tail);
      if (mkvt.ok) {
        var dmt = chooseDims(mkvt.dims);
        if (dmt) return verdict(dmt, 'mkv');
      }
      return null;
    });
  }

  return fetchRange(target, 'bytes=0-' + (headBytes - 1), timeoutMs).then(function (head) {
    var mp4 = scanMoov(head);
    if (mp4.ok) {
      var d = chooseDims(mp4.dims);
      if (d) return verdict(d, 'mp4');
    }
    var mkv = scanMkv(head);
    if (mkv.ok) {
      var dm = chooseDims(mkv.dims);
      if (dm) return verdict(dm, 'mkv');
    }
    /* moov 在尾部（非 faststart）或 Tracks 在尾部：先 8MB，再 32MB */
    return readTail(tailBytes).then(function (r1) {
      if (r1) return r1;
      if (tailBytes >= maxTailBytes) return null;
      return readTail(maxTailBytes);
    }).then(function (r2) {
      return r2 || { ok: false, reason: '读不到 MP4/MKV 的宽高（可能是 TS/ISO 或其他封装）' };
    });
  }).catch(function (e) {
    return { ok: false, reason: String((e && e.message) || e || '读取失败') };
  });

  function verdict(d, format) {
    return {
      ok: true, width: Math.round(d.width), height: Math.round(d.height),
      resolution: resolutionOfSize(d.width, d.height),
      is4K: is4K(d.width, d.height), format: format
    };
  }
}

/**
 * 把 OpenList 返回的 raw_url 换成容器可访问的地址。
 * raw_url 常见是 http://127.0.0.1:5244/p/...；容器里 127.0.0.1 是它自己，必须换成 baseUrl 的主机。
 */
function normalizeRawUrl(rawUrl, baseUrl) {
  var raw = String(rawUrl || '').trim();
  if (!raw) return '';
  try {
    var u = new URL(raw);
    var b = new URL(baseUrl);
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') {
      u.protocol = b.protocol;
      u.hostname = b.hostname;
      u.port = b.port;
    }
    return u.toString();
  } catch (e) { return raw; }
}

module.exports = {
  VERSION: '1.1.0',
  DEFAULT_TOLERANCE: DEFAULT_TOLERANCE,
  is4K: is4K,
  resolutionOfSize: resolutionOfSize,
  sizeGB: sizeGB,
  median: median,
  sizeProfile: sizeProfile,
  inferBySize: inferBySize,
  probeRemote: probeRemote,
  probeLocal: probeLocal,
  normalizeRawUrl: normalizeRawUrl,
  /* 内部函数导出供测试 */
  _scanMoov: scanMoov,
  _scanMkv: scanMkv,
  _probeLocalHeaders: probeLocalHeaders,
  _ffprobeLocal: ffprobeLocal,
  _cacheKey: probeCacheKey,
  _resetProbeState: function () {
    FFPROBE_STATE = { checked: false, available: false, command: '' };
    CACHE_MEM = Object.create(null); CACHE_LOADED = Object.create(null);
  }
};
