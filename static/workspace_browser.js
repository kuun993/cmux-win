// The WebView2 desktop displays the same Playwright page as the local CLI.
// No message listener, script evaluator or connection from the preview page.
(() => {
  'use strict';
  const panel = document.getElementById('browser-panel');
  const get = id => document.getElementById('wb-' + id);
  panel.insertAdjacentHTML('afterbegin', `
    <div class="wb-bar wb-modes">
      <button id="wb-quick" aria-pressed="true">快速预览</button>
      <button id="wb-live" aria-pressed="false">自动化 <span id="wb-count"></span></button>
      <button id="wb-scale">原始大小</button>
      <button id="wb-expand" title="展开浏览器" aria-label="展开浏览器">⛶</button>
      <button id="wb-hide" class="icon-tiny" title="收起浏览器，保留页面" aria-label="收起浏览器">${iconSvg('close')}</button>
    </div>
    <section id="wb-view" aria-label="自动化浏览器">
      <form class="wb-bar" id="wb-form">
        <select class="browser-url" id="wb-host" aria-label="端口位置"><option value="">本机</option></select>
        <input id="wb-address" class="browser-url" aria-label="新页面地址" required spellcheck="false"
               autocomplete="off" placeholder="端口或 http(s) 地址">
        <button class="btn small primary" id="wb-open">新开</button>
      </form>
      <div class="wb-bar" id="wb-controls">
        <select class="browser-url" id="wb-surfaces" aria-label="自动化页面"></select>
        <button class="btn small" id="wb-take">人工接管</button>
        <button class="btn small danger-outline" id="wb-stop" title="关闭此页面并释放会话">停止</button>
      </div>
      <div id="wb-meta">
        <span id="wb-state"></span><span id="wb-url" dir="ltr"></span>
      </div>
      <div id="wb-stage">
        <div id="wb-empty">
          ${iconSvg('globe')}
          <strong>查看自动化页面</strong>
          <span>输入地址新开页面，或在本机终端执行</span>
          <code>cmux browser open localhost:5173</code>
          <span>页面同步显示在这里，可随时接管和恢复。</span>
        </div>
        <img id="wb-screen" alt="自动化页面实时画面" draggable="false" class="hidden">
      </div>
      <div id="wb-message" role="status"></div>
      <div id="wb-actions"></div>
      <div class="wb-bar hidden" id="wb-inputs">
        <button id="wb-back" class="btn small" title="后退">←</button>
        <button id="wb-forward" class="btn small" title="前进">→</button>
        <button id="wb-reload" class="btn small icon-only" title="刷新">${iconSvg('refresh')}</button>
        <input id="wb-text" class="browser-url" aria-label="发送文字" maxlength="8192"
               spellcheck="false" autocomplete="off" placeholder="中文输入后发送">
        <button id="wb-send" class="btn small">发送</button>
      </div>
      <div id="wb-guide"></div>
    </section>`);

  const labels = {
    open: '打开', goto: '跳转', reload: '刷新', back: '后退', forward: '前进', wait: '等待',
    snapshot: '快照', screenshot: '截图', url: '读取地址', click: '点击', dblclick: '双击',
    hover: '悬停', focus: '聚焦', fill: '填写', type: '输入', check: '选中', uncheck: '取消选中',
    select: '选择', eval: '本机脚本', press: '按键',
  };
  const sources = { cli: '终端', desktop: '手动新开', task: '任务' };
  const screen = get('screen');
  const select = get('surfaces');
  const address = get('address');
  const host = get('host');
  let current = null;
  let known = new Set();
  let revision = 0;
  let loading = false;
  let switching = false;
  let inputs = Promise.resolve();
  let timer;
  let drawing = false;
  const visible = () => !document.hidden && panel.classList.contains('wb-active') &&
    !panel.classList.contains('hidden');
  const message = text => { get('message').textContent = text; };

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

  function update(row) {
    const manual = !!row?.paused;
    current = row;
    get('controls').classList.toggle('hidden', !row);
    get('inputs').classList.toggle('hidden', !manual);
    get('empty').classList.toggle('hidden', !!row);
    get('take').textContent = manual ? '恢复自动化' : '人工接管';
    get('take').disabled = switching;
    get('state').textContent = manual ? '已接管' : row ? (row.busy ? '执行中' : '自动化') : '';
    get('url').textContent = get('url').title = row?.url || '';
    get('actions').textContent = row ? '最近操作　' + row.actions.map(a => labels[a]).join(' › ') : '';
    get('guide').textContent = !row ? '' : manual
      ? '点击画面后可打字、粘贴和滚动。恢复后终端可继续操作。'
      : '接管会拦截后续命令。停止将关闭当前页面。';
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
      if (get('message').textContent === '画面暂不可用，正在重试') message('');
      update(row);
      screen.src = 'data:image/jpeg;base64,' + jpeg;
      screen.classList.remove('hidden');
    } catch (e) {
      if (version === revision) message('画面暂不可用，正在重试');
    } finally {
      drawing = false;
      if (visible() && current) schedule(version !== revision ? 0 : current.paused ? 220 : 400);
    }
  }

  function mode(live) {
    panel.classList.toggle('wb-active', live);
    get('live').setAttribute('aria-pressed', String(live));
    get('quick').setAttribute('aria-pressed', String(!live));
    if (panel.classList.contains('hidden')) toggleBrowser(true);
    if (live) schedule(0);
  }

  let rows = [];
  async function refresh(target, wait = false) {
    const previous = known;
    const result = await request('list', wait ? { known: [...known] } : {});
    if (wait && previous !== known) return;
    rows = result.surfaces;
    get('count').textContent = rows.length || '';
    const names = rows.map(row => {
      const label = row.profile_id ? (profileById(row.profile_id)?.name || row.profile_id)
        : sources[row.source];
      return [row.surface, label + ' · ' + row.surface];
    });
    if (JSON.stringify(names) !== select.dataset.names) {
      select.dataset.names = JSON.stringify(names);
      select.replaceChildren(...names.map(([id, label]) => new Option(label, id)));
      select.value = current?.surface || '';
    }
    const incoming = rows.filter(row => row.source !== 'desktop' && !known.has(row.surface)).pop();
    known = new Set(rows.map(row => row.surface));
    const active = rows.find(row => row.surface === current?.surface);
    if (target) {
      const row = rows.find(item => item.surface === target);
      if (!row) throw new Error('该自动化页面已关闭，请重新打开');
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

  function refreshProfiles() {
    const profiles = statusInfo.profiles || [];
    if (host.dataset.names !== JSON.stringify(profiles.map(p => [p.id, p.name]))) {
      const selected = host.value;
      host.dataset.names = JSON.stringify(profiles.map(p => [p.id, p.name]));
      host.replaceChildren(new Option('本机', ''), ...profiles.map(p => new Option(p.name, p.id)));
      if (profiles.some(p => p.id === selected)) host.value = selected;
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
      if (visible()) message('浏览器服务未连接');
    } finally {
      setTimeout(watch, delay);
    }
  }

  async function resolveUrl(raw, profile_id) {
    let value = raw.trim();
    if (/^\d+$/.test(value)) value = 'localhost:' + value;
    if (!/^\w+:\/\//i.test(value)) value = 'http://' + value;
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port === '0') {
      throw new Error('请使用不含账号密码的 HTTP(S) 地址');
    }
    if (profile_id) {
      if (!['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(url.hostname)) {
        throw new Error('远端预览仅支持 localhost 或端口号');
      }
      const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
      const result = await api('/api/port-forward', { method: 'POST', body: { profile_id, port } });
      url.hostname = '127.0.0.1';
      url.port = String(result.local_port);
    }
    return url.href;
  }

  async function open({ url, profile_id, surface, workspace_id, task_id } = {}) {
    mode(true);
    if (!url) {
      await refresh(surface);
      if (!current) address.focus();
      return current;
    }
    if (loading) throw new Error('请等待新页面打开');
    loading = get('open').disabled = true;
    message('正在打开页面…');
    try {
      const result = await request('open', {
        url: await resolveUrl(url, profile_id), profile_id, workspace_id, task_id,
      });
      await refresh(result.surface);
      return result;
    } catch (e) {
      message('打开失败　' + e.message);
      throw e;
    } finally {
      loading = get('open').disabled = false;
    }
  }

  host.onfocus = refreshProfiles;
  get('form').onsubmit = e => {
    e.preventDefault();
    open({ url: address.value, profile_id: host.value || undefined }).catch(() => {});
  };
  get('quick').onclick = () => mode(false);
  get('live').onclick = () => open().catch(e => message(e.message));
  get('hide').onclick = () => toggleBrowser(false);
  get('scale').onclick = () => {
    const full = panel.classList.toggle('wb-native');
    get('scale').textContent = full ? '适应窗口' : '原始大小';
    get('stage').scrollTo(0, 0);
  };
  get('expand').onclick = () => {
    const full = panel.classList.toggle('wb-wide');
    const label = full ? '还原浏览器' : '展开浏览器';
    get('expand').title = label;
    get('expand').setAttribute('aria-label', label);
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
  window.workspaceBrowser = { open, verify: surface => request('verify', { surface }) };
  update(null);
  watch();
})();
