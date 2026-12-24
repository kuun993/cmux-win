(() => {
  'use strict';

  const { t: tr } = CmuxRuntime;
  const LIMIT = 32 * 1024 * 1024;
  const dialog = document.createElement('dialog');
  dialog.id = 'workspace-files';
  dialog.innerHTML = `
    <header class="wf-bar">
      ${iconSvg('folder')}<strong></strong>
      <span class="wf-help"></span>
      <button class="btn small subtle" data-close-files></button>
    </header>
    <div class="wf-panes"></div>
    <footer class="wf-bar">
      <span class="wf-clip"></span>
      <span class="wf-limit"></span>
    </footer>
    <dialog class="wf-view">
      <header class="wf-bar">
        <strong></strong>
        <button class="btn small" data-copy-image></button>
        <button class="btn small primary" data-save></button>
        <button class="btn small subtle" data-back></button>
      </header>
      <textarea wrap="off" spellcheck="false"></textarea>
      <img>
      <footer class="wf-bar"><span role="status"></span><span class="wf-info"></span></footer>
    </dialog>`;
  document.body.append(dialog);
  const viewer = dialog.querySelector('.wf-view');
  const editor = viewer.querySelector('textarea');
  const image = viewer.querySelector('img');
  const save = viewer.querySelector('[data-save]');
  const copyImage = viewer.querySelector('[data-copy-image]');
  const message = viewer.querySelector('[role=status]');
  const clipboard = dialog.querySelector('.wf-clip');
  let panes = [];
  let documentState = null;
  let copied = null;
  let dragging = null;

  function renderClipboard() {
    clipboard.textContent = copied
      ? tr('已复制 ' + copied.name + ' · 在目标栏粘贴', 'Copied ' + copied.name + ' · Paste in the destination pane')
      : tr('双栏传输不会覆盖同名文件', 'Transfers between panes never overwrite existing files');
  }

  function renderLanguage() {
    dialog.ariaLabel = dialog.querySelector('strong').textContent = tr('工作区文件', 'Workspace files');
    dialog.querySelector('[data-close-files]').textContent = tr('关闭', 'Close');
    dialog.querySelector('.wf-limit').textContent = tr('单文件 ≤ 32 MiB', 'Up to 32 MiB per file');
    dialog.querySelector('.wf-help').textContent = window.cmuxDesktop
      ? tr('拖到本机目录即可下载 · Ctrl+C / V 支持文件、图片和文本',
        'Drag to a local folder to download · Ctrl+C / V for files, images and text')
      : tr('拖到另一栏复制 · Ctrl+C / V 支持文件、图片和文本',
        'Drag between panes to copy · Ctrl+C / V for files, images and text');
    viewer.ariaLabel = tr('文件预览', 'File preview');
    copyImage.textContent = tr('复制图片', 'Copy image');
    save.textContent = tr('保存', 'Save');
    viewer.querySelector('[data-back]').textContent = tr('返回', 'Back');
    editor.ariaLabel = tr('文件内容', 'File contents');
    image.alt = tr('图片预览', 'Image preview');
    renderClipboard();
    renderNote(message);
    for (const pane of panes) pane.renderLanguage();
  }

  function join(dir, name) {
    return dir ? dir + '/' + name : name;
  }

  function absolute(root, path) {
    const sep = root.includes('\\') ? '\\' : '/';
    return root.replace(/[\\/]$/, '') + sep + path.replaceAll('/', sep);
  }

  function sizeLabel(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return Math.ceil(bytes / 1024) + ' KiB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
  }

  function fileError(zh, en) {
    return Object.assign(new Error(tr(zh, en)), {labels: [zh, en]});
  }

  async function request(action, params, file) {
    const headers = {'X-Cmux-Files': '1', 'Content-Type': 'application/json'};
    if (file) {
      if (file.size > LIMIT) throw fileError('单文件不能超过 32 MiB', 'Files cannot exceed 32 MiB.');
      headers['X-Cmux-Root'] = params.root;
      headers['X-Cmux-Path'] = encodeURIComponent(params.path);
      headers['Content-Type'] = 'application/octet-stream';
    }
    const response = await fetch('/api/files/' + action, {
      method: 'POST', headers, body: file || JSON.stringify(params),
    });
    if (response.ok && action === 'download') return response.blob();
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      if (data.error) throw Error(data.error);
      throw fileError('文件操作失败，请刷新核对', 'File operation failed. Refresh to check the result.');
    }
    return data;
  }

  function release(root) {
    if (root) request('close', {root}).catch(() => {});
  }

  // Keep the text pair for the currently displayed status. Server errors stay verbatim.
  const notes = new WeakMap();
  function renderNote(el) {
    const text = notes.get(el);
    if (text !== undefined) el.textContent = el.title = Array.isArray(text) ? tr(...text) : text;
  }

  function note(el, text, error = false) {
    notes.set(el, text);
    renderNote(el);
    el.classList.toggle('wf-error', error);
  }

  function copyFile(file) {
    copied = file;
    renderClipboard();
    for (const pane of panes) pane.refreshButtons();
  }

  async function preview(file, pane) {
    const picture = /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(file.name);
    const data = await request(picture ? 'download' : 'read', file);
    if (!dialog.open || !pane.el.isConnected) return;
    viewer.querySelector('strong').textContent = file.name;
    image.hidden = copyImage.hidden = !picture;
    editor.hidden = save.hidden = picture;
    const info = viewer.querySelector('.wf-info');
    if (picture) {
      image.onerror = () => note(message, ['无法显示此图片，请下载查看', 'Cannot display this image. Download it to view it.'], true);
      image.src = URL.createObjectURL(data);
      note(message, ['图片预览', 'Image preview']);
      info.textContent = sizeLabel(data.size);
      documentState = null;
    } else {
      editor.value = data.text;
      editor.readOnly = save.disabled = data.readonly;
      documentState = {file, pane, revision: data.revision, original: editor.value};
      info.textContent = 'UTF-8 · ' + data.newline;
      note(message, data.truncated ? ['仅预览前 64 KiB，大文件只读', 'Read-only preview of the first 64 KiB']
        : data.readonly ? ['混合或特殊换行，文件只读', 'Read-only due to mixed or unusual line endings']
          : ['Ctrl+S 保存 · 最多 1 MiB', 'Ctrl+S to save · Up to 1 MiB']);
    }
    viewer.showModal();
    if (!picture) editor.focus();
  }

  async function saveChanges() {
    if (!documentState || save.disabled || editor.readOnly) return;
    const doc = documentState;
    save.disabled = editor.readOnly = true;
    note(message, ['保存中…', 'Saving…']);
    try {
      const result = await request('save', {...doc.file, revision: doc.revision, text: editor.value});
      doc.original = editor.value;
      doc.revision = result.revision;
      note(message, ['已保存', 'Saved']);
      doc.pane.refresh();
    } catch (error) {
      note(message, error.labels || error.message, true);
    } finally {
      save.disabled = editor.readOnly = false;
    }
  }

  function back() {
    if (documentState?.revision && editor.readOnly) return;
    if (documentState && editor.value !== documentState.original && !confirm(tr('放弃未保存的修改？', 'Discard unsaved changes?'))) return;
    if (image.src) URL.revokeObjectURL(image.src);
    image.onerror = null;
    image.removeAttribute('src');
    editor.value = '';
    documentState = null;
    viewer.close();
  }

  viewer.addEventListener('cancel', event => { event.preventDefault(); back(); });
  viewer.querySelector('[data-back]').onclick = back;
  save.onclick = saveChanges;
  editor.oninput = () => note(message, editor.value !== documentState.original
    ? ['未保存 · Ctrl+S', 'Unsaved · Ctrl+S'] : ['无改动', 'No changes']);
  viewer.addEventListener('keydown', event => {
    if (event.ctrlKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      saveChanges();
    }
  });
  copyImage.onclick = async () => {
    try {
      const canvas = document.createElement('canvas');
      if (!image.naturalWidth || image.naturalWidth * image.naturalHeight > 25000000) {
        throw Error(tr('图片尚未加载或尺寸过大', 'Image is still loading or too large.'));
      }
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      canvas.getContext('2d').drawImage(image, 0, 0);
      const png = await new Promise(resolve => canvas.toBlob(resolve));
      await navigator.clipboard.write([new ClipboardItem({'image/png': png})]);
      note(message, ['已复制图片到系统剪贴板', 'Image copied to the clipboard']);
    } catch {
      note(message, ['图片无法复制，请检查剪贴板权限和图片尺寸', 'Cannot copy image. Check clipboard permissions and image size.'], true);
    }
  };

  function makePane(options, index) {
    const el = document.createElement('section');
    el.className = 'wf-pane';
    el.innerHTML = `
      <form class="wf-form">
        <select></select>
        <input class="wf-distro" list="wf-distros">
        <input class="wf-root" spellcheck="false" autocomplete="off" required>
        <button class="btn small" type="button" data-browse>${iconSvg('folder')}</button>
        <button class="btn primary small" type="submit"></button>
      </form>
      <nav class="wf-nav"></nav>
      <div class="wf-tools">
        <input type="search">
        <button class="btn small subtle" data-refresh>${iconSvg('refresh')}</button>
        <button class="btn small subtle" data-mkdir></button>
        <button class="btn small subtle" data-upload></button>
        <button class="btn small subtle" data-paste></button>
        <input type="file" multiple hidden>
      </div>
      <div class="wf-list" tabindex="0"></div>
      <div class="wf-status" role="status"></div>`;
    dialog.querySelector('.wf-panes').append(el);
    const get = selector => el.querySelector(selector);
    const form = get('form');
    const mode = get('select');
    const directory = get('.wf-root');
    const distro = get('.wf-distro');
    const browse = get('[data-browse]');
    const filter = get('[type=search]');
    const input = get('[type=file]');
    const nav = get('nav');
    const list = get('.wf-list');
    const status = get('.wf-status');
    let root, rootPath, windowsPath, entries, truncated;
    let dir = '';
    let busy = false;
    let generation = 0;

    function renderMode() {
      const remote = mode.value.startsWith('ssh:');
      const wsl = mode.value === 'wsl';
      directory.placeholder = remote ? tr('~ 或绝对路径', '~ or absolute path')
        : wsl ? tr('/home/user 或 WSL UNC', '/home/user or WSL UNC') : tr('本机绝对路径', 'Absolute local path');
      if (root) return;
      nav.textContent = tr('尚未打开目录', 'No folder open');
      list.textContent = wsl ? tr('选择发行版并输入 Linux 路径', 'Select a distribution and enter a Linux path')
        : remote ? tr('通过 OpenSSH 连接所选服务器', 'Connect to the selected server via OpenSSH')
          : tr('输入本机路径或打开终端所在目录', 'Enter a local path or open the terminal’s working directory');
    }

    function renderPaneLanguage() {
      el.ariaLabel = index ? tr('右侧文件', 'Right file pane') : tr('左侧文件', 'Left file pane');
      mode.ariaLabel = tr('文件环境', 'File environment');
      mode.options[0].text = tr('本机', 'Local');
      for (const option of mode.options) {
        if (!option.value.startsWith('ssh:')) continue;
        const profile = statusInfo.profiles?.find(p => 'ssh:' + p.id === option.value);
        if (profile) option.text = 'SSH · ' + profile.name;
      }
      distro.ariaLabel = tr('WSL 发行版', 'WSL distribution');
      distro.placeholder = tr('发行版', 'Distribution');
      directory.ariaLabel = tr('根目录', 'Root folder');
      browse.title = browse.ariaLabel = tr('选择目录', 'Choose folder');
      get('[type=submit]').textContent = tr('打开', 'Open');
      nav.ariaLabel = tr('当前目录', 'Current folder');
      filter.placeholder = filter.ariaLabel = tr('筛选文件', 'Filter files');
      get('[data-refresh]').title = get('[data-refresh]').ariaLabel = tr('刷新', 'Refresh');
      get('[data-mkdir]').textContent = tr('新建目录', 'New folder');
      get('[data-upload]').textContent = tr('上传', 'Upload');
      get('[data-paste]').textContent = tr('粘贴', 'Paste');
      list.ariaLabel = tr('文件列表', 'File list');
      renderMode();
      renderNote(status);
      if (root) {
        const top = list.scrollTop;
        renderDirectory();
        list.scrollTop = top;
      }
    }

    function refreshButtons() {
      const ready = root && !busy;
      for (const btn of el.querySelectorAll('.wf-tools button, .wf-tools input')) btn.disabled = !ready;
      get('[data-paste]').disabled = !(ready && copied);
      list.inert = nav.inert = form.inert = busy;
      el.setAttribute('aria-busy', String(busy));
    }

    async function run(label, task) {
      if (busy) return;
      busy = true;
      refreshButtons();
      note(status, label);
      try {
        const done = await task();
        note(status, done || count());
      } catch (error) {
        note(status, error.labels || error.message, true);
      } finally {
        busy = false;
        refreshButtons();
      }
    }

    function count() {
      return !root ? ['请选择根目录', 'Choose a root folder'] : truncated ? ['当前仅显示前 2,000 项', 'Showing the first 2,000 items']
        : [entries.length + ' 项 · 可拖入文件或粘贴图片',
          entries.length + (entries.length === 1 ? ' item' : ' items') + ' · Drop files or paste images'];
    }

    function clear() {
      release(root);
      if (root && copied?.root === root) {
        copied = null;
        renderClipboard();
      }
      generation++;
      root = null;
      dir = '';
      nav.replaceChildren();
      list.replaceChildren();
      for (const pane of panes) pane.refreshButtons();
      refreshButtons();
    }

    function reset() {
      clear();
      const remote = mode.value.startsWith('ssh:');
      const wsl = mode.value === 'wsl';
      distro.hidden = !wsl;
      distro.required = wsl;
      browse.hidden = remote || !window.cmuxDesktop?.api?.choose_directory;
      renderMode();
      directory.value = remote ? statusInfo.profiles.find(p => 'ssh:' + p.id === mode.value)?.default_remote_cwd || '~' : '';
      if (wsl) environment().then(result => {
        if (!distro.value && result.wsl_distros?.length) distro.value = result.wsl_distros[0];
      });
      note(status, ['请先打开根目录', 'Open a root folder first']);
    }

    function button(label, title, action) {
      const element = document.createElement('button');
      element.type = 'button';
      element.textContent = label;
      element.title = title;
      element.setAttribute('aria-label', title);
      element.onclick = action;
      return element;
    }

    function pathButton(container, path, label = tr('路径', 'Path')) {
      const full = absolute(rootPath, path);
      const copy = value => run(['复制中…', 'Copying…'], async () => {
        await navigator.clipboard.writeText(value);
        return ['已复制 ' + value, 'Copied ' + value];
      });
      container.append(button(label, tr('复制路径 ', 'Copy path ') + full, () => copy(full)));
      if (windowsPath) {
        const unc = absolute(windowsPath, path);
        container.append(button('UNC', tr('复制 Windows 路径 ', 'Copy Windows path ') + unc, () => copy(unc)));
      }
    }

    function render() {
      list.replaceChildren();
      if (!root) return;
      const query = filter.value.trim().toLowerCase();
      for (const entry of entries) {
        if (!entry.name.toLowerCase().includes(query)) continue;
        const row = document.createElement('div');
        row.className = 'wf-row';
        const path = join(dir, entry.name);
        const file = {root, path, name: entry.name, absolute: absolute(rootPath, path)};
        const name = button(entry.name, entry.name, () => entry.directory
          ? load(path) : run(['读取中…', 'Reading…'], () => preview(file, pane)));
        name.className = 'wf-name';
        const badge = document.createElement('span');
        badge.innerHTML = iconSvg(entry.directory ? 'folder' : 'code');
        row.append(badge, name);
        const size = document.createElement('small');
        size.textContent = entry.blocked ? tr('不可用', 'Unavailable') : entry.directory ? '' : sizeLabel(entry.size);
        row.append(size);
        if (entry.blocked) {
          name.disabled = true;
        } else {
          pathButton(row, path);
          if (!entry.directory) {
            row.draggable = true;
            row.ondragstart = event => {
              dragging = file;
              event.dataTransfer.setData('application/x-cmux-file', 'copy');
              event.dataTransfer.effectAllowed = 'copy';
            };
            row.ondragend = () => { dragging = null; };
            row.oncopy = event => {
              event.preventDefault();
              event.clipboardData.setData('text/plain', absolute(rootPath, path));
              copyFile(file);
            };
            row.append(button(tr('复制', 'Copy'), tr('复制 ', 'Copy ') + entry.name, () => {
              copyFile(file);
              navigator.clipboard?.writeText(file.absolute).catch(() => {});
            }));
            row.append(button(tr('下载', 'Download'), tr('下载 ', 'Download ') + entry.name, () => run(['下载中…', 'Downloading…'], async () => {
              const blob = await request('download', file);
              const link = document.createElement('a');
              link.href = URL.createObjectURL(blob);
              link.download = file.name;
              link.click();
              setTimeout(() => URL.revokeObjectURL(link.href), 60000);
              return window.cmuxDesktop ? ['若未弹出下载框，可直接拖到本机目录', 'If no download dialog appears, drag the file to a local folder']
                : ['已发起下载 · ' + file.name, 'Download started · ' + file.name];
            })));
          }
        }
        list.append(row);
      }
      if (!list.childElementCount) list.textContent = query ? tr('没有匹配的文件', 'No matching files')
        : tr('空目录 · 拖入文件或 Ctrl+V 粘贴', 'Empty folder · Drop files or press Ctrl+V to paste');
    }

    function display(result, path) {
      dir = path;
      entries = result.entries;
      truncated = result.truncated;
      renderDirectory();
    }

    function renderDirectory() {
      nav.replaceChildren();
      const crumbs = document.createElement('div');
      crumbs.className = 'wf-crumbs';
      crumbs.append(button(rootPath, rootPath, () => load('')));
      const parts = dir ? dir.split('/') : [];
      parts.forEach((part, i) => crumbs.append(' / ', button(part, part, () => load(parts.slice(0, i + 1).join('/')))));
      nav.append(crumbs);
      pathButton(nav, dir, tr('复制目录', 'Copy folder path'));
      crumbs.scrollLeft = crumbs.scrollWidth;
      render();
    }

    async function reload(path = dir) {
      const result = await request('list', {root, path});
      if (path !== dir) filter.value = '';
      display(result, path);
    }

    function load(path) {
      return run(['加载中…', 'Loading…'], () => reload(path));
    }

    function bind(params) {
      clear();
      const attempt = generation;
      return run(['打开中…', 'Opening…'], async () => {
        const result = await request('open', params);
        if (attempt !== generation) { release(result.root); return; }
        root = result.root;
        rootPath = directory.value = result.path;
        windowsPath = result.windows_path;
        filter.value = '';
        display(result, '');
      });
    }

    async function transfer(files) {
      if (!root || busy) return;
      await run(['上传中…', 'Uploading…'], async () => {
        let completed = 0;
        try {
          for (const file of files) {
            const progress = (completed + 1) + '/' + files.length + ' · ' + file.name;
            note(status, ['上传 ' + progress, 'Uploading ' + progress]);
            await request('upload', {root, path: join(dir, file.name)}, file);
            completed++;
          }
        } finally {
          if (completed) await reload();
        }
        return ['已上传 ' + completed + ' 个文件', 'Uploaded ' + completed + (completed === 1 ? ' file' : ' files')];
      });
    }

    function paste(file) {
      if (!root || !file) return;
      run(['复制中…', 'Copying…'], async () => {
        await request('copy', {source: file.root, from_path: file.path, root, path: dir});
        await reload();
        return ['已复制 ' + file.name, 'Copied ' + file.name];
      });
    }

    function filename(suggestion, message) {
      const name = prompt(message, suggestion)?.trim();
      if (!name) return;
      if (/[\\/]/.test(name)) {
        note(status, ['名称不能含路径分隔符', 'Names cannot contain path separators'], true);
        return;
      }
      return name;
    }

    function pasted(event) {
      if (event.target.matches('input, select, textarea') || !root || busy) return;
      event.preventDefault();
      event.stopPropagation();
      const data = event.clipboardData;
      const files = Array.from(data.files);
      if (files.length) return transfer(files);
      const text = data.getData('text/plain');
      if (copied && (!text || text === copied.absolute)) return paste(copied);
      if (!text) return;
      const name = filename(tr('粘贴-', 'paste-') + Date.now() + '.txt',
        tr('将剪贴板文本保存到当前目录，输入文件名', 'Enter a file name to save the clipboard text in this folder'));
      if (name) transfer([new File([text], name, {type: 'text/plain'})]);
    }

    el.addEventListener('paste', pasted);
    el.ondragover = event => {
      event.preventDefault();
      event.dataTransfer.dropEffect = root && !busy ? 'copy' : 'none';
      el.classList.toggle('wf-drop', !!root && !busy);
    };
    el.ondragleave = event => {
      if (!el.contains(event.relatedTarget)) el.classList.remove('wf-drop');
    };
    el.ondrop = event => {
      event.preventDefault();
      el.classList.remove('wf-drop');
      if (!root || busy) return;
      if (dragging) paste(dragging);
      else if (event.dataTransfer.files.length) transfer([...event.dataTransfer.files]);
      dragging = null;
    };
    form.onsubmit = event => {
      event.preventDefault();
      const params = {path: directory.value.trim()};
      if (mode.value === 'wsl') params.distro = distro.value.trim();
      if (mode.value.startsWith('ssh:')) params.profile_id = mode.value.slice(4);
      bind(params);
    };
    browse.onclick = async () => {
      const path = await window.cmuxDesktop.api.choose_directory();
      if (path) {
        directory.value = path;
        form.requestSubmit();
      }
    };
    for (const field of [directory, distro]) field.oninput = () => {
      clear();
      note(status, ['按 Enter 打开新目录', 'Press Enter to open the new folder']);
    };
    filter.oninput = render;
    get('[data-refresh]').onclick = () => load(dir);
    get('[data-paste]').onclick = () => paste(copied);
    get('[data-mkdir]').onclick = () => {
      const name = filename('', tr('新建目录', 'New folder'));
      if (name) run(['创建中…', 'Creating…'], async () => {
        await request('mkdir', {root, path: join(dir, name)});
        await reload();
      });
    };
    get('[data-upload]').onclick = () => input.click();
    input.onchange = () => {
      transfer([...input.files]);
      input.value = '';
    };

    mode.add(new Option('', 'local'));
    mode.add(new Option('WSL', 'wsl'));
    for (const profile of statusInfo.profiles || []) {
      if (profile.ssh_target) mode.add(new Option('SSH · ' + profile.name, 'ssh:' + profile.id));
    }
    mode.onchange = reset;
    const pane = {el, refreshButtons, clear, refresh: () => load(dir), renderLanguage: renderPaneLanguage};
    const spec = state.terminals[options.terminal_id]?.spec;
    const profileId = options.profile_id || spec?.profile_id;
    distro.value = options.distro || spec?.wsl_distro || '';
    mode.value = profileId ? 'ssh:' + profileId : (distro.value || spec?.shell_profile === 'wsl') ? 'wsl' : 'local';
    renderPaneLanguage();
    if (!mode.value) {
      mode.value = 'local';
      reset();
      note(status, ['此服务器未配置 SSH 目标，请先在「管理服务器」中配置',
        'This server has no SSH target. Set one in Manage servers first.'], true);
      return pane;
    }
    reset();
    const path = options.path || spec?.remote_cwd || spec?.local_cwd;
    if (path || profileId) {
      directory.value = path || directory.value;
      if (options.terminal_id) {
        if (mode.value !== 'wsl' || distro.value) bind({terminal_id: options.terminal_id});
      } else form.requestSubmit();
    } else if (!index && mode.value === 'local') {
      const attempt = generation;
      environment().then(({home}) => {
        if (home && attempt === generation && !directory.value) bind({path: home});
      });
    }
    return pane;
  }

  let environmentInfo;
  function environment() {
    if (!environmentInfo) {
      environmentInfo = fetch('/api/doctor').then(response => response.json()).then(data => {
        distroList.replaceChildren(...(data.wsl_distros || []).map(name => new Option(name, name)));
        return data;
      }).catch(() => ({}));
    }
    return environmentInfo;
  }

  const distroList = document.createElement('datalist');
  distroList.id = 'wf-distros';
  dialog.append(distroList);
  for (const name of ['dragenter', 'dragover', 'dragleave', 'drop']) {
    dialog.addEventListener(name, event => { event.preventDefault(); event.stopPropagation(); });
  }
  dialog.querySelector('[data-close-files]').onclick = () => dialog.close();
  dialog.addEventListener('close', () => {
    for (const pane of panes) pane.clear();
    panes = [];
    copied = dragging = environmentInfo = null;
    dialog.querySelector('.wf-panes').replaceChildren();
  });

  window.addEventListener('cmux-language-change', renderLanguage);
  renderLanguage();
  window.workspaceFiles = {
    open(options = {}) {
      if (dialog.open) return;
      if (!Object.keys(options).length && focusedTerminalId) options = {terminal_id: focusedTerminalId};
      if (state.terminals[options.terminal_id]?.kind === 'jupyter' || profileById(options.profile_id)?.jupyter_url) {
        return showToast(tr('Jupyter 终端不支持文件管理，请切换到本机或 SSH 终端', 'File management requires a local or SSH terminal. Switch away from Jupyter first.'), 'info');
      }
      renderLanguage();
      dialog.showModal();
      const spec = state.terminals[options.terminal_id]?.spec;
      const remote = options.profile_id || options.distro || spec?.profile_id || spec?.shell_profile === 'wsl';
      panes = [makePane(remote ? {} : options, 0), makePane(remote ? options : {}, 1)];
    },
  };
})();
