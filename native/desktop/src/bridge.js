// WebView2 can run an initialization script in subframes as well.
((page, nonce, smoke) => {
  'use strict';
  if (window !== window.top || window.location.href !== page) return;

  const invoke = window.__TAURI_INTERNALS__.invoke;
  const call = (op, args = {}) => invoke('desktop', { nonce, action: {op, ...args} });
  const api = Object.freeze({
    is_maximized: () => call('is_maximized'),
    minimize: () => call('minimize'),
    toggle_maximize: () => call('toggle_maximize'),
    choose_directory: () => call('choose_directory'),
    open_external: url => call('open_external', {url}),
    to_tray: () => call('to_tray'),
    hotkey: enabled => call('hotkey', {enabled}),
    notify: (title, message) => call('notify', {title, message}),
    close: () => call('close'),
  });
  Object.defineProperty(window, 'cmuxDesktop', {value: Object.freeze({api})});

  // app.js otherwise requests a second, browser-level notification channel.
  Object.defineProperty(window, 'Notification', {value: undefined});
  document.addEventListener('DOMContentLoaded', () => {
    // The system frame owns the caption buttons and native snap behavior.
    document.getElementById('win-controls')?.remove();
    const root = document.documentElement;
    const syncTheme = () => {
      const theme = root.dataset.theme === 'light' ? 'light' : 'dark';
      call('set_theme', {theme}).catch(() => {});
    };
    syncTheme();
    new MutationObserver(syncTheme).observe(root, {attributeFilter: ['data-theme']});
  }, {once: true});
  document.addEventListener('mousedown', event => {
    if (event.isTrusted && event.button === 0 && event.detail === 1 &&
        event.target.closest('.cmux-drag-region') &&
        !event.target.closest('button, a, input, select, textarea')) {
      call('drag').catch(() => {});
    }
  });

  if (smoke) window.addEventListener('load', async () => {
    try {
      // Allow layout and a paint before checking the dynamically created UI.
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      const project = document.querySelector('#first-run [data-tool="project"]');
      const frame = document.getElementById('browser-frame');
      if (!window.studio || !project?.offsetWidth || !project.offsetHeight ||
          document.getElementById('win-controls') ||
          !frame?.hasAttribute('sandbox') || frame.sandbox.contains('allow-same-origin') ||
          typeof window.cmuxDesktop.api.choose_directory !== 'function' ||
          typeof (await api.is_maximized()).maximized !== 'boolean') {
        throw new Error('Workbench or desktop bridge unavailable');
      }
      await call('smoke');
    } catch {
      await api.close();
    }
  }, {once: true});
})
