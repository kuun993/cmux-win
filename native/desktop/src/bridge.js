// WebView2 can run an initialization script in subframes as well.
((page, nonce, smoke) => {
  'use strict';
  if (window !== window.top || window.location.href !== page) return;

  const invoke = window.__TAURI_INTERNALS__.invoke;
  const call = (op, args = {}) => invoke('desktop', { nonce, action: {op, ...args} });
  const api = Object.freeze({
    render: request => call('render', {request}),
    is_maximized: () => call('is_maximized'),
    minimize: () => call('minimize'),
    toggle_maximize: () => call('toggle_maximize'),
    choose_directory: () => call('choose_directory'),
    open_external: url => call('open_external', {url}),
    to_tray: () => call('to_tray', document.documentElement.lang === 'en' ? {english: true} : {}),
    hotkey: enabled => call('hotkey', {enabled}),
    notify: (title, message) => call('notify', {title, message}),
    close: () => call('close'),
  });
  Object.defineProperty(window, 'cmuxDesktop', {value: Object.freeze({api})});

  // app.js otherwise requests a second, browser-level notification channel.
  Object.defineProperty(window, 'Notification', {value: undefined});
  document.addEventListener('DOMContentLoaded', () => {
    const root = document.documentElement;
    const syncTheme = () => {
      const theme = root.dataset.theme === 'light' ? 'light' : 'dark';
      call('set_theme', {theme}).catch(() => {});
    };
    syncTheme();
    new MutationObserver(syncTheme).observe(root, {attributeFilter: ['data-theme']});
  }, {once: true});
  document.addEventListener('mousedown', event => {
    if (!event.isTrusted || event.button !== 0 ||
        !event.target.closest('.cmux-drag-region') ||
        event.target.closest('button, a, input, select, textarea, label, [contenteditable]')) return;
    // Windows can consume mouseup during a native drag, before a DOM dblclick fires.
    if (event.detail === 1) call('drag').catch(() => {});
    if (event.detail === 2) document.getElementById('win-max')?.click();
  });

  if (smoke) window.addEventListener('load', async () => {
    try {
      // Allow layout and a paint before checking the dynamically created UI.
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      const project = document.querySelector('#first-run [data-tool="project"]');
      const frame = document.getElementById('browser-frame');
      const controlsReady = ['win-min', 'win-max', 'win-close'].every(id => {
        const button = document.querySelector('#topbar #win-controls #' + id);
        return button?.offsetWidth && button.offsetHeight;
      });
      if (!window.studio || !project?.offsetWidth || !project.offsetHeight ||
          !controlsReady ||
          !frame?.hasAttribute('sandbox') || frame.sandbox.contains('allow-same-origin') ||
          typeof window.cmuxDesktop.api.choose_directory !== 'function' ||
          typeof (await api.is_maximized()).maximized !== 'boolean') {
        throw new Error('Workbench or desktop bridge unavailable');
      }
      // Exercise the actual HWND and packaged DLL on the Windows installer runner.
      const layout = {x: 10, y: 20, width: 320, height: 160, dpi: 96, font: 11,
        palette: [0x120c0a, 0xe1d5cb, 0x66442b, ...Array(16).fill(0xdddddd)]};
      const grid = await api.render({kind: 'layout', id: 0, layout});
      if (!(grid.cols > 1 && grid.rows > 1)) throw new Error('Invalid native terminal dimensions');
      await api.render({kind: 'output', id: 0, data: 'Windows Terminal · 中文 \x1b[32mOK\x1b[0m'});
      if (!grid.nativeViewport) throw new Error('Native scrolling unavailable');
      await api.render({kind: 'viewport', id: 0, offset: 0, caret: [1, 0]});
      await api.render({kind: 'viewport', id: 0, offset: 1, caret: null});
      if (!grid.selectionOverlay ||
          !await api.render({kind: 'selection', id: 0, rects: [[0, 0, 2, 1]]}) ||
          !await api.render({kind: 'selection', id: 0, rects: []})) {
        throw new Error('Native terminal selection unavailable');
      }
      if (!grid.preeditClip ||
          await api.render({kind: 'preedit', id: 0, rect: [8, 4, 36, 18]}) !== true ||
          await api.render({kind: 'preedit', id: 0, rect: null}) !== true) {
        throw new Error('Native terminal IME clipping unavailable');
      }
      await api.render({kind: 'hide', id: 0});
      await api.render({kind: 'close', id: 0});
      await call('smoke');
    } catch {
      await api.close();
    }
  }, {once: true});
})
