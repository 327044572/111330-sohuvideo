/**
 * 搜狐视频缓存 → MP4（本地转码，全部逻辑在插件里，只调用组件市场的 ffmpeg）。
 *
 * 搜狐影音下载出来的缓存叫 .ifox。实际情况分两种：
 *   1. 只是把普通 MP4 改了扩展名 —— 头 4 字节是 box 长度、后面是 ftyp；
 *      这种直接按字节复制成 .mp4 就行（和第 04 组里芒果 .mtv 的处理一致）。
 *   2. 新版客户端下载的加密缓存 —— 26KB 外壳 + 高熵加密载荷，ffmpeg 读不出；
 *      正确路线是先用搜狐影音（老版）下载再脱壳/用专用工具，插件不内置解密，也不破解 DRM。
 *
 * 所以主路径是「能认出 MP4 就无损复制」，认不出再让 ffmpeg 探测 + 换封装，
 * 还不行就按代价从小到大回退（视频 copy + 音频 AAC → 完全重编码）。
 *
 * 纯逻辑（扫描、命名、命令拼装、MP4 头部判断）和 ffmpeg 调用分开，方便单元测试。
 */

'use strict';

const fs = require('fs');
const path = require('path');

/** 老版本客户端入口。兰奏云合集里目前没有搜狐条目，界面会照实说明。 */
const OLD_CLIENT = {
  name: '搜狐影音（老版本）',
  needed: true,
  fileUrl: '',                       // 合集里暂时没有搜狐影音，留空
  folderUrl: 'https://wwbve.lanzoub.com/b00g4oezdi',
  files: [],
  note: ''
};

/** 能加进转码列表的文件：.ifox 是主目标，其余常见视频格式顺带支持 */
const MEDIA_EXTS = ['.ifox', '.mp4', '.m4v', '.mkv', '.flv', '.ts', '.mov', '.avi', '.wmv'];

const MODES = ['auto', 'copy', 'reencode'];

/** 加密/不完整 .ifox 的统一提示 */
const IFOX_HINT = '这个 .ifox 读不出画面：可能是加密缓存，也可能没下载完整。'
  + '加密的 .ifox 需要老版搜狐影音下载 + 专用工具脱壳，插件不内置解密、也不破解 DRM；'
  + '能直接转的 .ifox 一般其实是改了扩展名的 MP4。';

const TOOL_HINT = '这种格式需要先安装 ffmpeg：到「设置 → 组件」里装一次再转。';

const MP4_TOP_TYPES = new Set([
  'ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'styp', 'sidx', 'moof', 'pdin', 'uuid'
]);

function extOf(file) {
  return path.extname(String(file || '')).toLowerCase();
}

function isMediaFile(file) {
  return MEDIA_EXTS.includes(extOf(file));
}

function normalizeMode(mode) {
  const m = String(mode || '').toLowerCase();
  return MODES.includes(m) ? m : 'auto';
}

function sizeOf(file) {
  try { return fs.statSync(file).size; } catch (e) { return 0; }
}

function quietRemove(file) {
  try { fs.unlinkSync(file); } catch (e) { /* 没有就算了 */ }
}

function abortError() {
  return Object.assign(new Error('已取消'), { code: 'ABORTED' });
}

function isAbort(err) {
  return !!err && err.code === 'ABORTED';
}

/**
 * 判断文件头是不是标准 MP4（ISO BMFF）。
 * 只看第一个 box：长度 >= 8（或 1/0 的特殊长度），类型是 ftyp/moov/mdat 这些。
 * 加密的 .ifox 外壳、压缩包、PE 都不符合这个结构。
 */
function isMp4Buffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return false;
  const boxSize = buf.readUInt32BE(0);
  const type = buf.slice(4, 8).toString('latin1');
  if (!MP4_TOP_TYPES.has(type)) return false;
  if (boxSize === 0 || boxSize === 1) return true;   // 一直到文件尾 / 64 位扩展长度
  return boxSize >= 8 && boxSize <= 0x7fffffff;
}

function readHead(file, bytes) {
  const len = Number(bytes) || 16;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(len);
      const got = fs.readSync(fd, buf, 0, len, 0);
      return got > 0 ? buf.slice(0, got) : Buffer.alloc(0);
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    return Buffer.alloc(0);
  }
}

/** 文件头是不是真 MP4。读不到也返回 false。 */
function isMp4File(file) {
  return isMp4Buffer(readHead(file, 16));
}

/**
 * 把用户选中的文件 / 文件夹展开成待转码文件列表。
 * @returns {{files: string[], skipped: Array<{path: string, reason: string}>}}
 */
function expandInputs(inputs, options) {
  const o = options || {};
  const recursive = o.recursive !== false;
  const exists = o.exists || ((p) => fs.existsSync(p));
  const stat = o.stat || ((p) => fs.statSync(p));
  const readdir = o.readdir || ((p) => fs.readdirSync(p));
  const files = [];
  const skipped = [];
  const seen = new Set();
  const push = (full) => {
    const key = path.resolve(full).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    files.push(full);
  };

  const walk = (p) => {
    if (!exists(p)) {
      skipped.push({ path: p, reason: '文件或文件夹不存在' });
      return;
    }
    let st;
    try {
      st = stat(p);
    } catch (err) {
      skipped.push({ path: p, reason: '读不到文件信息' });
      return;
    }
    if (st.isDirectory()) {
      let names = [];
      try { names = readdir(p); } catch (err) {
        skipped.push({ path: p, reason: '目录读不到' });
        return;
      }
      for (const name of names) {
        const full = path.join(p, name);
        if (recursive) walk(full);
        else if (isMediaFile(full)) push(full);
      }
      return;
    }
    if (!st.isFile()) {
      skipped.push({ path: p, reason: '不是普通文件' });
      return;
    }
    if (!isMediaFile(p)) {
      skipped.push({ path: p, reason: `不是视频文件（支持 ${MEDIA_EXTS.join(' / ')}）` });
      return;
    }
    push(p);
  };

  for (const input of (inputs || []).map((x) => String(x || '').trim()).filter(Boolean)) walk(input);
  return { files, skipped };
}

/** 输出路径：同名 mp4 已存在时加 _1、_2，绝不覆盖 */
function uniqueOutput(dir, base, exists) {
  const check = exists || ((p) => fs.existsSync(p));
  const name = String(base || 'video').trim() || 'video';
  let out = path.join(dir, `${name}.mp4`);
  let n = 1;
  while (check(out)) {
    out = path.join(dir, `${name}_${n}.mp4`);
    n += 1;
  }
  return out;
}

/**
 * 按模式给出尝试顺序。每一步失败（退出码非 0 / 空文件 / 输出没有视频流）就试下一步。
 * @returns {Array<{key: string, label: string, args(input: string, output: string): string[]}>}
 */
function stepsFor(mode, prefs) {
  const p = prefs || {};
  const crf = Number(p.crf) || 24;
  const preset = String(p.preset || 'superfast');
  const audioBitrate = String(p.audioBitrate || '192k');
  const copy = {
    key: 'copy',
    label: '无损换封装',
    args: (input, output) => ['-i', input, '-c', 'copy', '-map', '0', '-movflags', '+faststart', output]
  };
  const copyAac = {
    key: 'copyAac',
    label: '视频原样、音频转 AAC',
    args: (input, output) => [
      '-i', input, '-c:v', 'copy', '-c:a', 'aac',
      '-map', '0:v', '-map', '0:a', '-movflags', '+faststart', output
    ]
  };
  const reencode = {
    key: 'reencode',
    label: '重新编码',
    args: (input, output) => [
      '-i', input, '-c:v', 'libx264', '-crf', String(crf), '-pix_fmt', 'yuv420p',
      '-preset', preset, '-c:a', 'aac', '-b:a', audioBitrate, '-movflags', '+faststart', output
    ]
  };
  const m = normalizeMode(mode);
  if (m === 'copy') return [copy];
  if (m === 'reencode') return [reencode];
  return [copy, copyAac, reencode];
}

/** 时长相差超过 5% 视为疑似缺段/不完整 */
function durationWarning(srcSec, outSec) {
  const a = Number(srcSec) || 0;
  const b = Number(outSec) || 0;
  if (a <= 0 || b <= 0) return '';
  const diff = Math.abs(a - b) / a;
  if (diff <= 0.05) return '';
  return `输出时长 ${Math.round(b)} 秒，比源文件 ${Math.round(a)} 秒${b < a ? '短' : '长'}了 ${Math.round(diff * 100)}%，文件可能没下载完整`;
}

/**
 * 按字节复制成 .mp4（用于「其实只是改了扩展名的 MP4」）。
 * 边复制边报进度，可取消，复制完校验大小。
 */
function copyRaw(input, output, options) {
  const o = options || {};
  const total = sizeOf(input);
  return new Promise((resolve, reject) => {
    if (o.signal && o.signal.aborted) { reject(abortError()); return; }
    let copied = 0;
    let settled = false;
    const rs = fs.createReadStream(input);
    const ws = fs.createWriteStream(output);
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (o.signal) o.signal.removeEventListener('abort', onAbort);
      if (err) {
        try { rs.destroy(); } catch (e) { /* ignore */ }
        try { ws.destroy(); } catch (e) { /* ignore */ }
        reject(err);
        return;
      }
      resolve({ size: copied });
    };
    const onAbort = () => {
      try { rs.destroy(); } catch (e) { /* ignore */ }
      try { ws.destroy(); } catch (e) { /* ignore */ }
      finish(abortError());
    };
    if (o.signal) o.signal.addEventListener('abort', onAbort, { once: true });
    rs.on('data', (chunk) => {
      copied += chunk.length;
      if (o.onProgress) {
        const percent = total > 0 ? Math.min(99.9, (copied / total) * 100) : null;
        o.onProgress({ percent, text: '无损复制…' });
      }
    });
    rs.on('error', (err) => finish(err));
    ws.on('error', (err) => finish(err));
    ws.on('close', () => {
      if (settled) return;
      const got = sizeOf(output);
      if (total <= 0 || got !== total) {
        finish(new Error(`复制后大小不对（源 ${total} 字节，输出 ${got} 字节）`));
        return;
      }
      finish(null);
    });
    rs.pipe(ws);
  });
}

/**
 * 转一个文件：MP4 直接复制 / ffmpeg 探测 → 按步骤尝试 → 校验输出。
 * media 用套件的 createMedia()，测试里可以换成假的。
 * @returns {Promise<{path, size, mode, duration, warning}>}
 */
async function convertFile(media, input, options) {
  const o = options || {};
  const exists = o.exists || ((p) => fs.existsSync(p));
  const outDir = o.outputDir || path.dirname(input);
  const base = path.basename(input, path.extname(input));
  const prefs = o.prefs || {};
  const mode = normalizeMode(o.mode || prefs.mode);
  try { fs.mkdirSync(outDir, { recursive: true }); } catch (e) { /* 目录已有或没权限，后面会报 */ }

  const report = (percent, text) => {
    if (o.onProgress) o.onProgress({ percent, text });
  };

  if (o.signal && o.signal.aborted) throw abortError();
  report(0, '读取文件…');

  const mp4 = isMp4File(input);
  let info = null;
  let probeErr = null;
  try {
    info = await media.probe(input, { signal: o.signal });
  } catch (err) {
    if (isAbort(err)) throw err;
    probeErr = err;
  }

  const output = uniqueOutput(outDir, base, exists);

  // 1. 真 MP4（只是扩展名是 .ifox）：直接按字节复制，不改画质、不依赖 ffmpeg。
  //    如果 ffmpeg 也读得出来，复制完就等于无损改名；读不出来时仍复制，但提示没校验。
  if (mp4 && mode !== 'reencode') {
    quietRemove(output);
    try {
      await copyRaw(input, output, {
        signal: o.signal,
        onProgress: ({ percent }) => report(percent, '无损复制成 MP4…')
      });
    } catch (err) {
      quietRemove(output);
      if (isAbort(err)) throw err;
      throw Object.assign(new Error(`复制失败：${err.message}`), { code: 'CONVERT_FAILED', cause: err });
    }
    if (o.signal && o.signal.aborted) {
      quietRemove(output);
      throw abortError();
    }
    report(100, '完成');
    return {
      path: output,
      size: sizeOf(output),
      mode: 'copy',
      duration: info ? (info.duration || 0) : 0,
      warning: info ? '' : '已按 MP4 直接改名复制；ffmpeg 没校验（没装或读不出），播放不了说明源文件不完整或不是真 MP4'
    };
  }

  // 2. 认不出 MP4，又完全读不出音视频：加密 .ifox / 不完整文件 / 缺 ffmpeg
  if (!info && !mp4) {
    if (probeErr && probeErr.code === 'TOOL_MISSING') {
      throw Object.assign(new Error(TOOL_HINT), { code: 'TOOL_MISSING', toolName: 'ffmpeg', cause: probeErr });
    }
    throw Object.assign(new Error(IFOX_HINT), { code: 'BAD_IFOX', cause: probeErr });
  }

  // 3. 是 MP4 但要强制重编码，或者 ffmpeg 能读的其它容器：走 ffmpeg
  if (!info) {
    if (probeErr && probeErr.code === 'TOOL_MISSING') {
      throw Object.assign(new Error(TOOL_HINT), { code: 'TOOL_MISSING', toolName: 'ffmpeg', cause: probeErr });
    }
    throw Object.assign(new Error('这个 .ifox 是 MP4 头，但 ffmpeg 读不出画面，没法重新编码；把转码方式改成「自动」可以直接无损复制。'), {
      code: 'BAD_IFOX',
      cause: probeErr
    });
  }

  const steps = stepsFor(mode, prefs);
  const duration = info.duration || 0;
  let lastErr = null;

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (o.signal && o.signal.aborted) throw abortError();
    report(0, i === 0 ? `开始${step.label}…` : `${steps[i - 1].label}不行，改试${step.label}…`);
    quietRemove(output);
    try {
      await media.ffmpeg(step.args(input, output), {
        duration,
        signal: o.signal,
        onProgress: (p) => report(p.percent, `${step.label}…`)
      });
    } catch (err) {
      lastErr = err;
      quietRemove(output);
      if (isAbort(err)) throw err;
      if (err && err.code === 'TOOL_MISSING') {
        throw Object.assign(new Error(TOOL_HINT), { code: 'TOOL_MISSING', toolName: 'ffmpeg', cause: err });
      }
      continue;
    }
    if (!exists(output) || sizeOf(output) <= 0) {
      lastErr = new Error(`${step.label}没有产出文件`);
      quietRemove(output);
      continue;
    }
    let outInfo;
    try {
      outInfo = await media.probe(output, { signal: o.signal });
    } catch (err) {
      lastErr = err;
      quietRemove(output);
      if (isAbort(err)) throw err;
      continue;
    }
    if (!outInfo.hasVideo) {
      lastErr = new Error(`${step.label}的输出里没有画面`);
      quietRemove(output);
      continue;
    }
    report(100, '校验完成');
    return {
      path: output,
      size: sizeOf(output),
      mode: step.key,
      duration: outInfo.duration || duration,
      warning: durationWarning(duration, outInfo.duration)
    };
  }

  const detail = lastErr && lastErr.message ? `（${lastErr.message}）` : '';
  throw Object.assign(new Error(`几种方式都没转成功${detail}。如果文件是加密的，请用老版搜狐影音下载后再用专用工具转；也可能是文件没下载完整。`), {
    code: 'CONVERT_FAILED',
    cause: lastErr
  });
}

function describeMode(mode) {
  const m = normalizeMode(mode);
  if (m === 'copy') return '只换封装 / 直接改名（最快、无损，转不了就失败）';
  if (m === 'reencode') return '直接重新编码（慢，但兼容性最好）';
  return '自动（MP4 直接改名；其它先无损换封装，不行再重新编码）';
}

module.exports = {
  OLD_CLIENT,
  MEDIA_EXTS,
  MODES,
  IFOX_HINT,
  extOf,
  isMediaFile,
  isMp4Buffer,
  isMp4File,
  normalizeMode,
  expandInputs,
  uniqueOutput,
  stepsFor,
  durationWarning,
  copyRaw,
  convertFile,
  describeMode,
  sizeOf
};
