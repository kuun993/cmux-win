// The WebView2 desktop displays the same Playwright page as the local CLI.
// No message listener, script evaluator or connection from the preview page.
(() => {
  'use strict';
  const { t: tr } = CmuxRuntime;
  const panel = document.getElementById('browser-panel');
  const get = id => document.getElementById('wb-' + id);
  panel.insertAdjacentHTML('afterbegin', `
    <div class="wb-bar wb-modes">
      <button id="wb-quick" aria-pressed="true"></button>
      <button id="wb-live" aria-pressed="false"><span id="wb-live-label"></span> <span id="wb-count"></span></button>
      <button id="wb-scale"></button>
      <button id="wb-expand">⛶</button>
      <button id="wb-hide" class="icon-tiny">${iconSvg('close')}</button>
    </div>
    <section id="wb-view">
      <form class="wb-bar" id="wb-form">
        <select class="browser-url" id="wb-host"></select>
        <input id="wb-address" class="browser-url" required spellcheck="false" autocomplete="off">
        <button class="btn small primary" id="wb-open"></button>
        <button type="button" class="btn small" id="wb-external" disabled>${iconSvg('external')}<span id="wb-external-label"></span></button>
      </form>
      <div class="wb-bar" id="wb-controls">
        <select class="browser-url" id="wb-surfaces"></select>
        <button class="btn small" id="wb-take"></button>
        <button class="btn small danger-outline" id="wb-stop"></button>
      </div>
      <div id="wb-meta">
        <span id="wb-state"></span><span id="wb-url" dir="ltr"></span>
      </div>
      <div id="wb-stage">
        <div id="wb-empty">
          ${iconSvg('globe')}
          <strong id="wb-empty-title"></strong>
          <span id="wb-empty-open"></span>
          <code>cmux browser open localhost:5173</code>
          <span id="wb-empty-guide"></span>
        </div>
        <img id="wb-screen" draggable="false" class="hidden">
      </div>
      <div id="wb-message" role="status"></div>
      <div id="wb-actions"></div>
      <div class="wb-bar hidden" id="wb-inputs">
        <button id="wb-back" class="btn small">←</button>
        <button id="wb-forward" class="btn small">→</button>
        <button id="wb-reload" class="btn small icon-only">${iconSvg('refresh')}</button>
        <input id="wb-text" class="browser-url" maxlength="8192" spellcheck="false" autocomplete="off">
        <button id="wb-send" class="btn small"></button>
      </div>
      <div id="wb-guide"></div>
    </section>`);

  const labels = {
    open: ['打开', 'Open'], goto: ['跳转', 'Navigate'], reload: ['刷新', 'Reload'],
    back: ['后退', 'Back'], forward: ['前进', 'Forward'], wait: ['等待', 'Wait'],
    snapshot: ['快照', 'Snapshot'], screenshot: ['截图', 'Screenshot'], url: ['读取地址', 'Read URL'],
    click: ['点击', 'Click'], dblclick: ['双击', 'Double-click'], hover: ['悬停', 'Hover'],
    focus: ['聚焦', 'Focus'], fill: ['填写', 'Fill'], type: ['输入', 'Type'],
    check: ['选中', 'Check'], uncheck: ['取消选中', 'Uncheck'], select: ['选择', 'Select'],
    eval: ['本机脚本', 'Local script'], press: ['按键', 'Press key'],
  };
  const sources = { cli: ['终端', 'Terminal'], desktop: ['手动新开', 'Manual'], task: ['任务', 'Task'] };
  const retryFrame = ['画面暂不可用，正在重试', 'Preview unavailable. Retrying…'];
  const screen = get('screen');
  const select = get('surfaces');
  const address = get('address');
  const external = get('external');
  const host = get('host');
  let current = null;
  let known = new Set();
  let revision = 0;
  let loading = false;
  let openingExternal = false;
  let switching = false;
  let inputs = Promise.resolve();
  let timer;
  let drawing = false;
  const visible = () => !document.hidden && panel.classList.contains('wb-active') &&
    !panel.classList.contains('hidden');
  let notice = '';
  function message(text) {
    notice = text;
    get('message').textContent = Array.isArray(text) ? tr(...text) : text;
  }

  function openingFailed(error) {
    message(['打开失败　' + error.message, 'Could not open the page. ' + error.message]);
  }

  function resizeLabels() {
    get('scale').textContent = panel.classList.contains('wb-native')
      ? tr('适应窗口', 'Fit to window') : tr('原始大小', 'Actual size');
    get('expand').title = get('expand').ariaLabel = panel.classList.contains('wb-wide')
      ? tr('还原浏览器', 'Restore browser') : tr('展开浏览器', 'Expand browser');
  }

  function renderLanguage() {
    get('quick').textContent = tr('快速预览', 'Quick preview');
    get('live-label').textContent = tr('自动化', 'Automation');
    resizeLabels();
    get('hide').title = tr('收起浏览器，保留页面', 'Hide browser and keep pages open');
    get('hide').ariaLabel = tr('收起浏览器', 'Hide browser');
    get('view').ariaLabel = tr('自动化浏览器', 'Automation browser');
    host.ariaLabel = tr('端口位置', 'Port location');
    address.ariaLabel = tr('新页面地址', 'New page address');
    address.placeholder = tr('端口或网址', 'Port or URL');
    get('open').textContent = tr('新开', 'Open');
    get('open').title = tr('新开页面', 'Open a new page');
    external.ariaLabel = tr('在本机浏览器打开', 'Open in local browser');
    get('external-label').textContent = tr('本机打开', 'Open locally');
    select.ariaLabel = tr('自动化页面', 'Automation page');
    get('stop').title = tr('关闭此页面并释放会话', 'Close this page and end the session');
    get('stop').textContent = tr('停止', 'Stop');
    get('empty-title').textContent = tr('查看自动化页面', 'View an automation page');
    get('empty-open').textContent = tr('输入地址新开页面，或在本机终端执行',
      'Enter an address to open a page or run this command in a local terminal');
    get('empty-guide').textContent = tr('页面同步显示在这里，可随时接管和恢复。',
      'Watch the page live here. Take over or resume automation at any time.');
    screen.alt = tr('自动化页面实时画面', 'Live view of the automation page');
    for (const action of ['back', 'forward', 'reload']) {
      get(action).title = get(action).ariaLabel = tr(...labels[action]);
    }
    get('text').ariaLabel = tr('发送文字', 'Send text');
    get('text').placeholder = tr('中文输入后发送', 'Type text to send');
    get('send').textContent = tr('发送', 'Send');
    refreshProfiles();
    renderSurfaces();
    renderControls(current);
    updateExternal();
    message(notice);
  }

  async function request(action, fields = {}) {
    const res = await fetch('/api/browser/view', {
      method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', 'X-Cmux-View': '1' },
      body: JSON.stringify({ ...fields, action }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  function renderControls(row) {
    const manual = !!row?.paused;
    get('take').textContent = manual ? tr('恢复自动化', 'Resume automation') : tr('人工接管', 'Take over');
    get('state').textContent = !row ? '' : manual ? tr('已接管', 'Manual')
      : row.busy ? tr('执行中', 'Running') : tr('自动化', 'Automation');
    get('actions').textContent = row ? tr('最近操作　', 'Recent actions · ') +
      row.actions.map(a => Array.isArray(labels[a]) ? tr(...labels[a]) : a).join(' › ') : '';
    get('guide').textContent = !row ? '' : manual
      ? tr('点击画面后可打字、粘贴和滚动。恢复后终端可继续操作。',
        'Click the page to type, paste or scroll. Resume automation to return control to the terminal.')
      : tr('接管会拦截后续命令。停止将关闭当前页面。',
        'Taking over blocks new commands. Stopping closes the current page.');
  }

  function update(row) {
    const manual = !!row?.paused;
    current = row;
    updateExternal();
    renderControls(row);
    get('controls').classList.toggle('hidden', !row);
    get('inputs').classList.toggle('hidden', !manual);
    get('empty').classList.toggle('hidden', !!row);
    get('take').disabled = switching;
    get('url').textContent = get('url').title = row?.url || '';
    get('view').classList.toggle('wb-manual', manual);
    screen.tabIndex = manual ? 0 : -1;
    if (!manual) get('text').value = '';
  }

  function choose(row) {
    revision++;
    screen.classList.add('hidden');
    screen.removeAttribute('src');
    get('text').value = '';
    select.value = row?.surface || '';
    update(row);
    message('');
    schedule(0);
  }

  // Poll frames only when visible. Invalidate late replies after switching
  // surfaces or changing control, including when a second desktop is open.
  function schedule(delay) {
    clearTimeout(timer);
    timer = setTimeout(draw, delay);
  }
  async function draw() {
    if (!visible() || !current || drawing) return;
    drawing = true;
    const version = revision;
    try {
      const { jpeg, ...row } = await request('frame', { surface: current.surface });
      if (version !== revision || !visible()) return;
      if (notice === retryFrame) message('');
      update(row);
      screen.src = 'data:image/jpeg;base64,' + jpeg;
      screen.classList.remove('hidden');
    } catch (e) {
      if (version === revision) message(retryFrame);
    } finally {
      drawing = false;
      if (visible() && current) schedule(version !== revision ? 0 : current.paused ? 220 : 400);
    }
  }

  function mode(live) {
    panel.classList.toggle('wb-active', live);
    // Both modes edit the same target. Existing pages retain their own URL.
    if (live) get('form').prepend(host);
    else els.browserUrl.before(host);
    get('live').setAttribute('aria-pressed', String(live));
    get('quick').setAttribute('aria-pressed', String(!live));
    if (panel.classList.contains('hidden')) toggleBrowser(true);
    if (live) schedule(0);
  }

  let rows = [];
  const previewLeases = new Map();
  function renderSurfaces() {
    const names = rows.map(row => {
      const label = row.profile_id ? (profileById(row.profile_id)?.name || row.profile_id)
        : Array.isArray(sources[row.source]) ? tr(...sources[row.source]) : row.source;
      return [row.surface, label + ' · ' + row.surface];
    });
    if (JSON.stringify(names) !== select.dataset.names) {
      select.dataset.names = JSON.stringify(names);
      select.replaceChildren(...names.map(([id, label]) => new Option(label, id)));
      select.value = current?.surface || '';
    }
  }

  async function refresh(target, wait = false) {
    const previous = known;
    const result = await request('list', wait ? { known: [...known] } : {});
    if (wait && previous !== known) return;
    rows = result.surfaces;
    get('count').textContent = rows.length || '';
    renderSurfaces();
    const incoming = rows.filter(row => row.source !== 'desktop' && !known.has(row.surface)).pop();
    known = new Set(rows.map(row => row.surface));
    for (const [surface, lease] of previewLeases) {
      if (!known.has(surface)) {
        closeCodexPreview(lease);
        previewLeases.delete(surface);
      }
    }
    const active = rows.find(row => row.surface === current?.surface);
    if (target) {
      const row = rows.find(item => item.surface === target);
      if (!row) throw new Error(tr('该自动化页面已关闭，请重新打开', 'This automation page has closed. Please reopen it.'));
      choose(row);
    } else if (incoming && !active?.paused && !loading && !switching) {
      choose(incoming);
      mode(true);
    } else if (current && !active) {
      choose(rows.at(-1) || null);
    } else if (!current && rows.length && !loading) {
      choose(rows.at(-1));
    }
    refreshProfiles();
  }

  let sourceTerminal;
  let sourceProfile;
  function refreshProfiles() {
    const term = state.terminals[focusedTerminalId];
    const profile = terminalBrowserProfile(term) || '';
    const changed = sourceTerminal !== term?.id || sourceProfile !== profile;
    const selected = changed ? profile : host.value;
    sourceTerminal = term?.id;
    sourceProfile = profile;
    const profiles = (statusInfo.profiles || []).filter(p => p.remote_host || p.ssh_target);
    const names = JSON.stringify([document.documentElement.lang, profiles.map(p => [p.id, p.name])]);
    if (changed || host.dataset.names !== names) {
      host.dataset.names = names;
      host.replaceChildren(new Option(tr('本机', 'Local'), ''), ...profiles.map(p => new Option(p.name, p.id)));
      // Never silently visit Windows localhost while a profile is still
      // loading or after a previously selected server has been removed.
      if (selected && !profiles.some(p => p.id === selected)) {
        host.add(new Option(tr('服务器不可用', 'Server unavailable'), selected));
      }
      host.value = selected;
    }
  }

  async function watch() {
    let delay = 1500;
    try {
      if (!document.hidden) {
        await refresh(null, true);
        delay = 100;
      }
    } catch (e) {
      if (visible()) message(['浏览器服务未连接', 'Browser service disconnected']);
    } finally {
      setTimeout(watch, delay);
    }
  }

  function updateExternal() {
    const typed = address.value.trim();
    external.disabled = openingExternal || (!typed && !current?.url);
    external.title = typed ? tr('用本机默认浏览器打开输入的地址', 'Open this address in your default browser')
      : current ? tr('用本机默认浏览器打开当前页面，不共享自动化登录状态',
        'Open this page in your default browser without sharing the automation session')
        : tr('输入地址或选择自动化页面', 'Enter an address or select an automation page');
  }

  address.oninput = updateExternal;
  external.onclick = async () => {
    const typed = address.value.trim();
    if (openingExternal || (!typed && !current?.url)) return;
    openingExternal = true;
    updateExternal();
    message('');
    try {
      const target = typed ? await resolveBrowserUrl(browserAddress(typed), host.value) : current;
      if (!target) return;
      try { await openExternalPage(target.url); }
      catch (e) { closeCodexPreview(target.lease); throw e; }
    } catch (e) {
      message(['本机打开失败　' + e.message, 'Could not open locally. ' + e.message]);
    } finally {
      openingExternal = false;
      updateExternal();
    }
  };

  async function open({ url, profile_id, surface, workspace_id, task_id } = {}) {
    mode(true);
    if (!url) {
      await refresh(surface);
      if (!current) address.focus();
      return current;
    }
    if (loading) throw new Error(tr('请等待新页面打开', 'Please wait for the new page to open.'));
    loading = get('open').disabled = true;
    message(['正在打开页面…', 'Opening page…']);
    let target;
    try {
      target = await resolveBrowserUrl(browserAddress(url), profile_id);
      if (!target) {
        message('');
        return null;
      }
      const result = await request('open', {
        url: target.url, profile_id, workspace_id, task_id,
      });
      if (target.lease) previewLeases.set(result.surface, target.lease);
      target = null;
      await refresh(result.surface);
      return result;
    } catch (e) {
      closeCodexPreview(target?.lease);
      openingFailed(e);
      throw e;
    } finally {
      loading = get('open').disabled = false;
    }
  }

  host.onfocus = refreshProfiles;
  get('form').onsubmit = async e => {
    e.preventDefault();
    const url = address.value, profile = host.value;
    try {
      if (!await open({ url, profile_id: profile || undefined })) return;
      // Follow the current surface after redirects or tab changes. Don't
      // discard an address typed while the previous page was opening.
      if (address.value === url && profile === host.value) address.value = '';
      updateExternal();
    } catch (e) { openingFailed(e); }
  };
  get('quick').onclick = () => mode(false);
  get('live').onclick = () => open().catch(e => message(e.message));
  get('hide').onclick = () => toggleBrowser(false);
  get('scale').onclick = () => {
    panel.classList.toggle('wb-native');
    resizeLabels();
    get('stage').scrollTo(0, 0);
  };
  get('expand').onclick = () => {
    panel.classList.toggle('wb-wide');
    resizeLabels();
  };
  select.onchange = () => choose(rows.find(row => row.surface === select.value));
  get('stop').onclick = async () => {
    if (!current) return;
    const surface = current.surface;
    try {
      await request('close', { surface });
      await refresh();
    } catch (e) { message(e.message); }
  };
  get('take').onclick = async () => {
    if (!current || switching) return;
    const { surface, paused } = current;
    switching = get('take').disabled = true;
    try {
      // Finish already submitted keystrokes before releasing control.
      await inputs;
      const row = await request(paused ? 'resume' : 'pause', { surface });
      if (surface !== current?.surface) return;
      revision++;
      message('');
      update(row);
      schedule(0);
    } catch (e) { message(e.message); }
    finally { switching = get('take').disabled = false; }
  };

  function input(action, fields) {
    if (!current?.paused || switching) return;
    const { surface } = current;
    const version = revision;
    inputs = inputs.then(async () => {
      if (version !== revision || !current?.paused) return;
      await request(action, { surface, ...fields });
      schedule(0);
    }).catch(e => { if (version === revision) message(e.message); });
  }
  function position(e) {
    const rect = screen.getBoundingClientRect();
    return { x: (e.clientX - rect.x) * screen.naturalWidth / rect.width,
             y: (e.clientY - rect.y) * screen.naturalHeight / rect.height };
  }
  screen.onclick = e => {
    if (!current?.paused) return;
    screen.focus({ preventScroll: true });
    input('point', position(e));
  };
  screen.onwheel = e => {
    if (!current?.paused) return;
    e.preventDefault();
    input('wheel', { ...position(e), delta: e.deltaY * (e.deltaMode === 1 ? 30 : 1) });
  };
  screen.onkeydown = e => {
    if (!current?.paused || e.isComposing) return;
    if (e.ctrlKey || e.metaKey) {
      if (e.key.toLowerCase() !== 'a') return;
      e.preventDefault();
      input('key', { key: 'Control+a' });
    } else if (!e.altKey && e.key.length === 1) {
      e.preventDefault();
      input('text', { text: e.key });
    } else if (/^(Enter|Escape|Backspace|Tab|Delete|Arrow(Left|Right|Up|Down)|Home|End|PageDown|PageUp)$/.test(e.key)) {
      e.preventDefault();
      input('key', { key: e.shiftKey && e.key === 'Tab' ? 'Shift+Tab' : e.key });
    }
  };
  screen.onpaste = e => {
    e.preventDefault();
    input('text', { text: e.clipboardData.getData('text/plain') });
  };
  get('send').onclick = () => {
    if (!get('text').value) return;
    input('text', { text: get('text').value });
    get('text').value = '';
    screen.focus({ preventScroll: true });
  };
  get('text').onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing) get('send').click();
  };
  for (const action of ['back', 'forward', 'reload']) get(action).onclick = () => input(action);

  new MutationObserver(() => schedule(0)).observe(panel, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('visibilitychange', () => schedule(0));
  window.workspaceBrowser = { open, refreshProfiles, verify: surface => request('verify', { surface }) };
  els.browserUrl.before(host);
  window.addEventListener('cmux-language-change', renderLanguage);
  renderLanguage();
  update(null);
  watch();
})();
