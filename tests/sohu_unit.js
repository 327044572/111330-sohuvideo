'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tx = require('../lib/transcode');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sohu-transcode-unit-'));

function tmpFile(name, content) {
  const file = path.join(TMP, name);
  fs.writeFileSync(file, content);
  return file;
}

function mp4Header() {
  const buf = Buffer.alloc(24);
  buf.writeUInt32BE(24, 0);
  buf.write('ftyp', 4, 'latin1');
  buf.write('isom', 8, 'latin1');
  buf.write('isommp42', 12, 'latin1');
  return buf;
}

function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      r.then(() => console.log(`ok - ${name}`), (e) => {
        console.error(`FAIL - ${name}`);
        console.error(e && e.stack || e);
        process.exitCode = 1;
      });
      return;
    }
    console.log(`ok - ${name}`);
  } catch (e) {
    console.error(`FAIL - ${name}`);
    console.error(e && e.stack || e);
    process.exitCode = 1;
  }
}

function fakeMedia(options) {
  const o = options || {};
  return {
    probe: async (file, opts) => {
      if (o.probe) return o.probe(file, opts);
      throw Object.assign(new Error('无法识别的媒体文件'), { code: 'BAD_MEDIA' });
    },
    ffmpeg: async (args, opts) => {
      if (o.ffmpeg) return o.ffmpeg(args, opts);
      throw new Error('没有可用的 ffmpeg');
    }
  };
}

// ---------------------------------------------------------------- 纯逻辑

test('MP4 头部：ftyp / moov / mdat 认成 MP4', () => {
  const ftyp = mp4Header();
  assert.strictEqual(tx.isMp4Buffer(ftyp), true);
  const moov = Buffer.alloc(16);
  moov.writeUInt32BE(16, 0);
  moov.write('moov', 4, 'latin1');
  assert.strictEqual(tx.isMp4Buffer(moov), true);
  const mdat = Buffer.alloc(16);
  mdat.writeUInt32BE(16, 0);
  mdat.write('mdat', 4, 'latin1');
  assert.strictEqual(tx.isMp4Buffer(mdat), true);
});

test('MP4 头部：PE / 压缩包 / 加密载荷 / 随机字节都不认', () => {
  assert.strictEqual(tx.isMp4Buffer(Buffer.from('MZ\x90\x00\x03\x00\x00\x00', 'latin1')), false);
  assert.strictEqual(tx.isMp4Buffer(Buffer.from('PK\x03\x04\x14\x00\x00\x00', 'latin1')), false);
  assert.strictEqual(tx.isMp4Buffer(Buffer.alloc(16, 0xff)), false);
  const unknown = Buffer.alloc(16);
  unknown.writeUInt32BE(16, 0);
  unknown.write('junk', 4, 'latin1');
  assert.strictEqual(tx.isMp4Buffer(unknown), false);
  assert.strictEqual(tx.isMp4Buffer(Buffer.alloc(0)), false);
});

test('MP4 头部：64 位扩展长度和到文件尾也算', () => {
  const big = Buffer.alloc(16);
  big.writeUInt32BE(1, 0);
  big.write('mdat', 4, 'latin1');
  assert.strictEqual(tx.isMp4Buffer(big), true);
  const toEnd = Buffer.alloc(16);
  toEnd.writeUInt32BE(0, 0);
  toEnd.write('mdat', 4, 'latin1');
  assert.strictEqual(tx.isMp4Buffer(toEnd), true);
});

test('isMp4File 直接读文件头', () => {
  const real = tmpFile('fake.ifox', mp4Header());
  const fake = tmpFile('encrypted.ifox', Buffer.alloc(64, 0x5a));
  assert.strictEqual(tx.isMp4File(real), true);
  assert.strictEqual(tx.isMp4File(fake), false);
  assert.strictEqual(tx.isMp4File(path.join(TMP, 'missing.ifox')), false);
});

test('扩展名：.ifox 是主目标，大小写都认', () => {
  assert.strictEqual(tx.isMediaFile('a.ifox'), true);
  assert.strictEqual(tx.isMediaFile('A.IFOX'), true);
  assert.strictEqual(tx.isMediaFile('a.mp4'), true);
  assert.strictEqual(tx.isMediaFile('a.txt'), false);
  assert.strictEqual(tx.extOf('A.IFOX'), '.ifox');
});

test('文件夹递归展开：只收视频，去重，跳过不存在的路径', () => {
  const dir = path.join(TMP, 'inputs');
  fs.mkdirSync(dir, { recursive: true });
  const sub = path.join(dir, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  tmpFile('inputs/a.ifox', mp4Header());
  tmpFile('inputs/b.mp4', mp4Header());
  tmpFile('inputs/note.txt', 'x');
  tmpFile('inputs/sub/c.IFOX', Buffer.alloc(10, 1));
  fs.rmSync(path.join(dir, 'note.txt'));

  const r = tx.expandInputs([dir, path.join(dir, 'a.ifox'), path.join(TMP, 'nope')]);
  assert.strictEqual(r.files.length, 3);
  assert.ok(r.files.includes(path.join(dir, 'a.ifox')));
  assert.ok(r.files.includes(path.join(dir, 'b.mp4')));
  assert.ok(r.files.includes(path.join(sub, 'c.IFOX')));
  assert.strictEqual(r.skipped.length, 1);
  assert.ok(/不存在/.test(r.skipped[0].reason));
});

test('输出命名：同名加 _1 / _2，不覆盖', () => {
  const dir = path.join(TMP, 'out');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '片子.mp4'), 'a');
  fs.writeFileSync(path.join(dir, '片子_1.mp4'), 'b');
  assert.strictEqual(tx.uniqueOutput(dir, '片子'), path.join(dir, '片子_2.mp4'));
  assert.strictEqual(tx.uniqueOutput(dir, '新的'), path.join(dir, '新的.mp4'));
});

test('转码步骤：auto / copy / reencode 顺序正确', () => {
  const auto = tx.stepsFor('auto', { crf: 24, preset: 'superfast', audioBitrate: '192k' });
  assert.deepStrictEqual(auto.map((s) => s.key), ['copy', 'copyAac', 'reencode']);
  const copy = tx.stepsFor('copy', {});
  assert.deepStrictEqual(copy.map((s) => s.key), ['copy']);
  const re = tx.stepsFor('reencode', { crf: 20, preset: 'fast', audioBitrate: '256k' });
  assert.deepStrictEqual(re.map((s) => s.key), ['reencode']);
  const args = re[0].args('in.ifox', 'out.mp4');
  assert.ok(args.includes('libx264'));
  assert.ok(args.includes('20'));
  assert.ok(args.includes('-movflags'));
  assert.strictEqual(args[args.length - 1], 'out.mp4');
  const copyArgs = auto[0].args('in.ifox', 'out.mp4');
  assert.ok(copyArgs.includes('-c'));
  assert.ok(copyArgs.includes('copy'));
});

test('时长差超过 5% 才给警告', () => {
  assert.strictEqual(tx.durationWarning(100, 98), '');
  assert.ok(/短/.test(tx.durationWarning(100, 80)));
  assert.ok(/长/.test(tx.durationWarning(100, 120)));
  assert.strictEqual(tx.durationWarning(0, 10), '');
});

test('describeMode 返回中文说明', () => {
  assert.ok(/自动/.test(tx.describeMode('auto')));
  assert.ok(/无损/.test(tx.describeMode('copy')));
  assert.ok(/重新编码/.test(tx.describeMode('reencode')));
  assert.ok(/自动/.test(tx.describeMode('unknown')));
});

// ---------------------------------------------------------------- convertFile

test('真 MP4 的 .ifox：ffmpeg 读不出也直接无损复制', async () => {
  const input = tmpFile('direct.ifox', mp4Header());
  const outDir = path.join(TMP, 'direct-out');
  const output = path.join(outDir, 'direct.mp4');
  const r = await tx.convertFile(fakeMedia({}), input, { outputDir: outDir, mode: 'auto' });
  assert.strictEqual(r.mode, 'copy');
  assert.strictEqual(r.path, output);
  assert.ok(fs.existsSync(output));
  assert.deepStrictEqual(fs.readFileSync(output), fs.readFileSync(input));
  assert.ok(/没校验/.test(r.warning));
});

test('真 MP4 + 探测成功：无损复制且不加警告', async () => {
  const input = tmpFile('known.ifox', mp4Header());
  const outDir = path.join(TMP, 'known-out');
  const r = await tx.convertFile(fakeMedia({
    probe: async () => ({ hasVideo: true, duration: 12 })
  }), input, { outputDir: outDir, mode: 'auto' });
  assert.strictEqual(r.mode, 'copy');
  assert.strictEqual(r.duration, 12);
  assert.strictEqual(r.warning, '');
});

test('加密 .ifox：读不出画面时提示加密，不假装成功', async () => {
  const input = tmpFile('encrypted.ifox', Buffer.alloc(64, 0x5a));
  await assert.rejects(
    () => tx.convertFile(fakeMedia({}), input, { outputDir: path.join(TMP, 'enc-out'), mode: 'auto' }),
    (err) => {
      assert.strictEqual(err.code, 'BAD_IFOX');
      assert.ok(/加密/.test(err.message));
      return true;
    }
  );
});

test('缺 ffmpeg：非 MP4 文件提示去装组件', async () => {
  const input = tmpFile('needs-tool.ifox', Buffer.alloc(64, 1));
  await assert.rejects(
    () => tx.convertFile(fakeMedia({
      probe: async () => { throw Object.assign(new Error('缺少组件 ffmpeg'), { code: 'TOOL_MISSING' }); }
    }), input, { outputDir: path.join(TMP, 'tool-out'), mode: 'auto' }),
    (err) => {
      assert.strictEqual(err.code, 'TOOL_MISSING');
      assert.ok(/ffmpeg/.test(err.message));
      return true;
    }
  );
});

test('非 MP4 容器：无损封装失败后回退到视频原样 + 音频 AAC', async () => {
  const input = tmpFile('plain.ifox', Buffer.from('this is not mp4'));
  const outDir = path.join(TMP, 'fallback-out');
  const media = fakeMedia({
    probe: async (file) => ({ hasVideo: true, duration: 10 }),
    ffmpeg: async (args) => {
      if (args.includes('-c:v')) {
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(args[args.length - 1], Buffer.from('aac-result'));
        return { code: 0 };
      }
      throw new Error('copy 不支持');
    }
  });
  const r = await tx.convertFile(media, input, { outputDir: outDir, mode: 'auto' });
  assert.strictEqual(r.mode, 'copyAac');
  assert.ok(fs.existsSync(r.path));
  assert.strictEqual(r.size, Buffer.byteLength('aac-result'));
});

test('MP4 + 强制重编码：走 libx264，而不是直接改名', async () => {
  const input = tmpFile('reencode.ifox', mp4Header());
  const outDir = path.join(TMP, 're-out');
  let argsSeen = null;
  const media = fakeMedia({
    probe: async () => ({ hasVideo: true, duration: 30 }),
    ffmpeg: async (args) => {
      argsSeen = args;
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(args[args.length - 1], Buffer.from('encoded'));
      return { code: 0 };
    }
  });
  const r = await tx.convertFile(media, input, {
    outputDir: outDir,
    mode: 'reencode',
    prefs: { crf: 26, preset: 'veryfast', audioBitrate: '128k' }
  });
  assert.strictEqual(r.mode, 'reencode');
  assert.ok(argsSeen.includes('libx264'));
  assert.ok(argsSeen.includes('26'));
});

test('复制中途取消：抛 ABORTED，不留下半成品', async () => {
  const input = tmpFile('cancel.ifox', Buffer.concat([
    mp4Header(),
    Buffer.alloc(8 * 1024 * 1024, 1)
  ]));
  const outDir = path.join(TMP, 'cancel-out');
  const ac = new AbortController();
  let aborted = false;
  const p = tx.convertFile(fakeMedia({}), input, {
    outputDir: outDir,
    mode: 'auto',
    signal: ac.signal,
    onProgress: ({ percent }) => {
      if (!aborted && percent !== null && percent !== undefined && percent > 0.5) {
        aborted = true;
        ac.abort();
      }
    }
  });
  await assert.rejects(() => p, (err) => {
    assert.strictEqual(err.code, 'ABORTED');
    return true;
  });
  const leftovers = fs.existsSync(outDir) ? fs.readdirSync(outDir).filter((n) => n.endsWith('.mp4')) : [];
  assert.deepStrictEqual(leftovers, []);
});

process.on('exit', () => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  if (process.exitCode) console.error('有单元测试没通过');
  else console.log('全部单元测试通过');
});
