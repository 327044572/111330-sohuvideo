/* 搜狐视频 · 本地转码页面（只做 .ifox / 视频 → MP4） */
(function () {
  'use strict';

  const { h, toast, busy, handleError, formatBytes } = Kit;
  const $ = (sel) => document.querySelector(sel);

  const state = {
    items: [],
    meta: null,
    settings: {},
    settingsCtl: null,
    jobs: null,
    showView: null
  };

  // ---------------- 文件列表 ----------------

  function alreadyHas(p) {
    const key = String(p || '').toLowerCase();
    return state.items.some((it) => String(it.path || '').toLowerCase() === key);
  }

  function totalSize() {
    return state.items.reduce((sum, it) => sum + (Number(it.size) || 0), 0);
  }

  function updateStatus() {
    const n = state.items.length;
    $('#list-status').textContent = n
      ? `${n} 个文件 · ${formatBytes(totalSize())}`
      : '还没有选择文件';
    $('#btn-start').disabled = n === 0;
  }

  function renderItems() {
    const box = $('#file-list');
    box.textContent = '';
    if (!state.items.length) {
      box.append(h('div', { class: 'kit-empty small-empty' },
        h('div', { class: 'kit-empty-title' }, '还没有待转码文件'),
        h('div', { class: 'kit-muted' }, '点「添加文件」或「添加整个目录」，也可以把路径粘贴进去。')));
    } else {
      for (const item of state.items) {
        box.append(h('div', { class: 'file-row' },
          h('div', { class: 'file-main' },
            h('div', { class: 'file-name', title: item.path }, item.name),
            h('div', { class: 'kit-muted small kit-ellipsis', title: item.path }, item.path)),
          h('span', { class: 'kit-muted small file-size' }, item.sizeText || formatBytes(item.size)),
          h('button', {
            class: 'kit-btn sm ghost',
            type: 'button',
            onClick: () => {
              state.items = state.items.filter((it) => it !== item);
              renderItems();
            }
          }, '移除')));
      }
    }
    updateStatus();
  }

  async function addPaths(paths) {
    const list = (paths || []).map((p) => String(p || '').trim()).filter(Boolean);
    if (!list.length) {
      toast('先选择文件或粘贴路径', 'warn');
      return 0;
    }
    const res = await Kit.invoke('add', { paths: list });
    let added = 0;
    for (const item of res.items || []) {
      if (alreadyHas(item.path)) continue;
      state.items.push(item);
      added += 1;
    }
    renderItems();
    if (added) toast(`已加入 ${added} 个文件`, 'ok', 1600);
    const skipped = res.skipped || [];
    if (skipped.length) toast(`${skipped.length} 个路径被跳过：${skipped[0].reason}`, 'warn');
    return added;
  }

  function addTypedPath() {
    const value = String($('#paths').value || '').trim();
    if (!value) {
      toast('先粘贴 .ifox 文件或文件夹的完整路径', 'warn');
      return Promise.resolve(0);
    }
    return addPaths([value]).then((n) => {
      if (n) $('#paths').value = '';
      return n;
    });
  }

  // ---------------- 输出目录 / 模式提示 ----------------

  function renderOutputDir(settings) {
    const dir = String((settings && settings.outputDir) || '').trim();
    const el = $('#out-dir');
    el.textContent = dir || '与源文件同目录';
    el.title = dir || '每个文件转到自己所在的目录';
    const input = $('#default-out');
    if (input && document.activeElement !== input) input.value = dir;
  }

  function renderModeHint(mode) {
    const text = {
      auto: '先试 MP4 直接改名；其它容器先无损换封装，不行再重新编码。',
      copy: '只换封装 / 改名，最快、画质不变；转不了这个文件就报错。',
      reencode: '直接重新编码，最慢但兼容性最好（画面会重新压缩一次）。'
    }[mode] || '';
    $('#mode-hint').textContent = text;
  }

  function setMode(mode) {
    const value = String(mode || 'auto');
    for (const input of document.querySelectorAll('input[name="mode"]')) {
      input.checked = input.value === value;
    }
  }

  function currentMode() {
    const checked = document.querySelector('input[name="mode"]:checked');
    return checked ? checked.value : 'auto';
  }

  // ---------------- 老版客户端 / 组件状态 ----------------

  function renderOldClient(meta) {
    const card = $('#oldClientCard');
    const old = meta && meta.oldClient;
    if (!old || old.needed === false) {
      card.classList.add('kit-hidden');
      return;
    }
    card.classList.remove('kit-hidden');

    const hasFile = !!old.fileUrl;
    const chip = $('#client-state');
    chip.textContent = hasFile ? '合集里有下载' : '合集里暂无搜狐';
    chip.className = `kit-badge ${hasFile ? 'ok' : 'warn'}`;

    $('#old-client-note').textContent = old.note || '';
    $('#old-client-note').classList.toggle('kit-hidden', !old.note);
    const files = old.files || [];
    $('#client-files').textContent = files.length
      ? `合集里的搜狐安装包：${files.join(' 或 ')}`
      : '合集里目前只有腾讯 / 优酷 / 爱奇艺的老版客户端，没有搜狐影音。';

    // 下载链接直接显示在界面上，点一下用系统浏览器打开
    const pageUrl = $('#client-page-url');
    pageUrl.textContent = old.folderUrl || '';
    pageUrl.href = old.folderUrl || '#';
    pageUrl.classList.toggle('kit-hidden', !old.folderUrl);
    pageUrl.onclick = (e) => {
      e.preventDefault();
      if (old.folderUrl) Kit.invoke('kit:open.external', { url: old.folderUrl }).catch(handleError);
    };

    const fileUrl = $('#client-file-url');
    fileUrl.textContent = hasFile ? old.fileUrl : '';
    fileUrl.href = hasFile ? old.fileUrl : '#';
    fileUrl.classList.toggle('kit-hidden', !hasFile);
    fileUrl.onclick = (e) => {
      e.preventDefault();
      if (hasFile) Kit.invoke('kit:open.external', { url: old.fileUrl }).catch(handleError);
    };

    const btnFile = $('#btn-old-client');
    btnFile.classList.toggle('kit-hidden', !hasFile);
    btnFile.onclick = () => {
      if (hasFile) Kit.invoke('kit:open.external', { url: old.fileUrl }).catch(handleError);
    };

    $('#btn-client-folder').onclick = () => {
      if (old.folderUrl) Kit.invoke('kit:open.external', { url: old.folderUrl }).catch(handleError);
    };
  }

  async function refreshTools() {
    const badge = $('#ffmpeg-badge');
    try {
      const tools = await Kit.invoke('kit:tools.status');
      const ff = (tools || []).find((t) => t.name === 'ffmpeg');
      const ready = !!(ff && ff.ready);
      badge.className = `kit-badge ${ready ? 'ok' : 'warn'}`;
      badge.textContent = ready ? 'ffmpeg 已就绪' : 'ffmpeg 未安装';
      badge.title = ready ? (ff.path || '') : 'MP4 直接改名不需要它；其它格式要装';
    } catch (err) {
      badge.className = 'kit-badge';
      badge.textContent = '组件状态未知';
    }
  }

  // ---------------- 启动 ----------------

  async function main() {
    await Kit.init();
    state.meta = await Kit.invoke('meta');
    renderOldClient(state.meta);

    state.settingsCtl = await Kit.bindSettings(document, (settings) => {
      state.settings = settings || {};
      renderOutputDir(state.settings);
      renderModeHint(state.settings.mode);
      setMode(state.settings.mode);
    });
    state.settings = state.settingsCtl.get() || {};
    renderOutputDir(state.settings);
    renderModeHint(state.settings.mode);
    setMode(state.settings.mode);

    state.showView = Kit.tabs(document.getElementById('tabs'), (view) => {
      if (view === 'jobs' && state.jobs) state.jobs.refresh().catch(() => {});
    });

    state.jobs = await Kit.mountJobs($('#jobs-box'), {
      emptyTitle: '还没有转码任务',
      emptyText: '选好文件后点「开始转码」，每个文件的进度会显示在这里。',
      onChange: (count) => {
        const el = $('#job-count');
        el.textContent = count.total ? `${count.active ? count.active + ' / ' : ''}${count.total}` : '';
        el.classList.toggle('kit-hidden', !count.total);
      }
    });
    Kit.mountHistory($('#history-box')).catch((err) => handleError(err));
    Kit.mountTools($('#tools-box')).catch(() => {});

    $('#ffmpeg-badge').addEventListener('click', () => {
      if (state.showView) state.showView('settings');
      toast('MP4 直接改名不需要 ffmpeg；其它格式到设置页点「安装」', 'info', 4000);
    });

    $('#btn-pick-files').addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const files = await Kit.invoke('pickFiles');
      if (files && files.length) await addPaths(files);
    }));

    $('#btn-pick-folder').addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const dir = await Kit.invoke('pickFolder');
      if (dir) await addPaths([dir]);
    }));

    $('#btn-add-paths').addEventListener('click', (e) => busy(e.currentTarget, () => addTypedPath()));
    $('#paths').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addTypedPath().catch(handleError);
      }
    });

    $('#btn-clear').addEventListener('click', () => {
      state.items = [];
      renderItems();
    });

    for (const input of document.querySelectorAll('input[name="mode"]')) {
      input.addEventListener('change', () => {
        if (!input.checked) return;
        state.settingsCtl.save({ mode: currentMode() }).catch(handleError);
      });
    }

    $('#btn-pick-out').addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const dir = await Kit.invoke('kit:pick.dir', { title: '选择转好的 MP4 放哪里' });
      if (dir) await state.settingsCtl.save({ outputDir: dir });
    }));

    $('#btn-reset-out').addEventListener('click', (e) => busy(e.currentTarget, async () => {
      await state.settingsCtl.save({ outputDir: '' });
    }));

    $('#btn-pick-out-default').addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const dir = await Kit.invoke('kit:pick.dir', { title: '选择默认输出目录' });
      if (dir) await state.settingsCtl.save({ outputDir: dir });
    }));

    $('#btn-start').addEventListener('click', (e) => busy(e.currentTarget, async () => {
      if (!state.items.length) {
        toast('先选择要转码的文件', 'warn');
        return;
      }
      const res = await Kit.invoke('start', { paths: state.items.map((it) => it.path) });
      const started = Number((res && res.started) || 0);
      if (!started) {
        toast('没有加入任何任务：文件可能已经被删掉', 'warn');
        return;
      }
      toast(`已加入 ${started} 个转码任务`, 'ok');
      state.items = [];
      renderItems();
      $('#statusText').textContent = `已开始 ${started} 个转码任务`;
      if (state.showView) state.showView('jobs');
    }));

    $('#btn-clear-jobs').addEventListener('click', (e) => busy(e.currentTarget, async () => {
      if (state.jobs) await state.jobs.clearFinished();
    }));

    renderItems();
    await refreshTools();
    window.__appReady = true;
  }

  main().catch((err) => {
    handleError(err);
    window.__appReady = true;
  });
})();
