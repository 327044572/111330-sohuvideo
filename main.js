/**
 * 搜狐视频：只做本地缓存转 MP4。
 *
 * 不做网页解析、不做下载，也没有软件内浏览器：搜狐影音下载出来的 .ifox 有的只是
 * 改了扩展名的 MP4，有的是加密缓存。插件做的是本地文件转码——能认成 MP4 就按字节
 * 无损改名，其它容器交给 ffmpeg 换封装 / 重编码；加密的 .ifox 不内置解密，也不破解 DRM。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { createApp } = require('./kit/main/app');
const util = require('./kit/main/util');
const tx = require('./lib/transcode');

const SETTINGS = {
  mode: 'auto',            // auto | copy | reencode
  crf: 24,
  preset: 'superfast',
  audioBitrate: '192k',
  outputDir: '',           // 空 = 每个文件转到自己所在的目录
  concurrency: 2
};

const state = { limiter: null, limiterSize: 0 };

function clamp(value, min, max, fallback) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function limit(app, fn) {
  const n = clamp(app.settings.get('concurrency'), 1, 4, 2);
  if (!state.limiter || n !== state.limiterSize) {
    state.limiter = util.createLimiter(n);
    state.limiterSize = n;
  }
  return state.limiter(fn);
}

function sizeText(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

/** 选中的路径 → 待转码文件（文件夹递归展开，去重） */
function addPaths(payload) {
  const raw = Array.isArray(payload && payload.paths) ? payload.paths.slice(0, 2000) : [];
  const { files, skipped } = tx.expandInputs(raw);
  const items = files.map((p) => {
    let size = 0;
    try { size = fs.statSync(p).size; } catch (e) { /* 读不到大小就显示 0 */ }
    return {
      path: p,
      name: path.basename(p),
      dir: path.dirname(p),
      size,
      sizeText: sizeText(size)
    };
  });
  return { items, skipped };
}

function describeResult(res) {
  const label = { copy: '无损换封装 / 改名', copyAac: '音频转 AAC', reencode: '重新编码' }[res.mode] || '完成';
  return `完成 · ${label} · ${sizeText(res.size)}`;
}

function startJobs(app, payload) {
  const raw = Array.isArray(payload && payload.paths) ? payload.paths.slice(0, 2000) : [];
  if (!raw.length) throw util.userError('请先选择要转码的文件');
  const settings = app.settings.all();
  const prefs = {
    mode: tx.normalizeMode(settings.mode),
    crf: clamp(settings.crf, 18, 32, 24),
    preset: String(settings.preset || 'superfast'),
    audioBitrate: String(settings.audioBitrate || '192k')
  };
  const outputDir = String(settings.outputDir || '').trim();
  let started = 0;

  for (const entry of raw) {
    const input = String(entry && entry.path ? entry.path : entry || '').trim();
    if (!input || !fs.existsSync(input)) continue;
    started += 1;
    app.jobs.start({
      title: path.basename(input, path.extname(input)),
      kind: 'video',
      source: 'sohuvideo',
      meta: { key: input, url: '' },
      retry: { name: 'start', payload: { paths: [input] } }
    }, (job) => limit(app, () => tx.convertFile(app.media, input, {
      prefs,
      mode: prefs.mode,
      outputDir: outputDir || path.dirname(input),
      exists: (p) => fs.existsSync(p),
      signal: job.signal,
      onProgress: (p) => {
        const update = {};
        if (p.percent !== null && p.percent !== undefined) update.percent = p.percent;
        if (p.text) update.text = p.text;
        if (Object.keys(update).length) job.update(update);
      }
    }).then((res) => {
      // 复制 / 重编码结束时进度条走满，避免停在 99.x
      job.update({ percent: 100, text: res.warning ? res.warning : describeResult(res) });
      return {
        path: res.path,
        size: res.size,
        mode: res.mode,
        duration: res.duration,
        warning: res.warning
      };
    })));
  }
  return { started };
}

function pickFiles(app) {
  return app.pickFiles({
    title: '选择搜狐缓存或视频文件',
    filters: [
      { name: '搜狐缓存（.ifox）', extensions: ['ifox'] },
      { name: '视频文件', extensions: tx.MEDIA_EXTS.map((e) => e.slice(1)) }
    ]
  });
}

function pickFolder(app) {
  return app.pickDir({ title: '选择放 .ifox 或视频的文件夹' });
}

module.exports = createApp({
  title: '搜狐视频',
  page: 'ui/index.html',
  width: 1120,
  height: 800,
  minWidth: 900,
  minHeight: 620,
  tools: ['ffmpeg'],
  historyMax: 500,
  settings: SETTINGS,
  setup(app) {
    app.handle('meta', () => ({
      extensions: tx.MEDIA_EXTS,
      modes: tx.MODES,
      oldClient: tx.OLD_CLIENT,
      modeText: tx.describeMode(app.settings.get('mode')),
      supportsLogin: false
    }));

    app.handle('add', (p) => addPaths(p));
    app.handle('start', (p) => startJobs(app, p));
    app.handle('pickFiles', () => pickFiles(app));
    app.handle('pickFolder', () => pickFolder(app));
    app.handle('describeMode', (p) => tx.describeMode(p && p.mode));
  },
  teardown() {
    state.limiter = null;
    state.limiterSize = 0;
  }
});
