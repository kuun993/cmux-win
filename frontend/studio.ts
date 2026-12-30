import {t} from './runtime/i18n.ts';
import {api, type Workspace, type TerminalInfo, type Profile, type Snapshot} from './runtime/protocol.ts';

// Only the parts of the existing workspace controller used by the launch panel.
declare const statusInfo: {profiles?: Profile[]; active_profile: string};
declare const state: Snapshot;
declare const focusedTerminalId: string | null;
declare let pendingFocusTerminalId: string | null;
declare function activeWorkspace(): Workspace | null;
declare function profileById(id: string): Profile | undefined;
declare function terminalBrowserProfile(term?: TerminalInfo): string | undefined;
declare function openTerminalLink(tid: string, uri: string, labeled: boolean): Promise<void>;
declare function iconSvg(id: string): string;
declare function currentShellProfile(): string;
declare function refreshState(): Promise<void>;
declare function openProfiles(): Promise<void>;
declare function openConfigModal(): Promise<void>;
declare function openPalette(): void;
declare function showToast(message: string, kind: string, ms: number): void;

interface Elements {
  'studio-folder': HTMLDialogElement;
  'studio-doctor': HTMLDialogElement;
  'studio-path': HTMLInputElement;
  'studio-shell': HTMLSelectElement;
  'studio-distro': HTMLSelectElement;
  'studio-target': HTMLSelectElement;
  'studio-keep': HTMLInputElement;
  'studio-retry-clear': HTMLButtonElement;
  'studio-hotkey': HTMLInputElement;
  'studio-check': HTMLButtonElement;
  'studio-recheck': HTMLButtonElement;
  'studio-submit': HTMLButtonElement;
}

interface Desktop {
  cmuxDesktop?: {api?: {
    choose_directory(): Promise<string | null>;
    hotkey(enabled: boolean): Promise<boolean>;
    to_tray(): Promise<boolean>;
  }};
  workspaceTasks: {open(args: {id?: string; create?: boolean}): Promise<void>};
  workspaceFiles: {open(): Promise<void>};
  workspaceBrowser: {open(args?: {url: string; profile_id?: string; workspace_id?: string; task_id?: string}): Promise<void>};
  studio: {
    update(workspace: Workspace | null, terminal?: TerminalInfo): void;
    actions: {label: string; hint: string; run(): unknown}[];
  };
}
const desktop = window as Window & Partial<Desktop> as Window & Desktop;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/* Desktop tools share the active terminal, never the server selector of a different tab. */
(() => {
  'use strict';
  function get<K extends keyof Elements>(id: K): Elements[K];
  function get(id: string): HTMLElement;
  function get(id: string) {
    const element = document.getElementById(id);
    if (!element) throw new Error(t('缺少工作台元素 ', 'Missing workbench element ') + id);
    return element;
  }
  const home = get('first-run');
  const ports = get('studio-ports');
  // Translate text in place so inputs, selections and open dialogs survive a language change.
  type Copy = [zh: string, en: string];
  const labels: Copy[] = [];
  const label = (zh: string, en: string) => `<span data-studio-text="${labels.push([zh, en]) - 1}"></span>`;
  const dynamic = new WeakMap<HTMLElement, Copy>();
  function setText(element: HTMLElement, zh: string, en = zh) {
    dynamic.set(element, [zh, en]);
    element.dataset.studioText = '';
    element.textContent = t(zh, en);
  }
  const tool = (id: string, label: string, icon: string, note: string) => `<button type="button" data-tool="${id}">
    ${iconSvg(icon)}<span><strong>${label}</strong><small>${note}</small></span><b aria-hidden="true">›</b></button>`;
  home.innerHTML = `
    <header>${iconSvg('logo')} cmux<span>win</span></header>
    <h1>${label('从哪里开始？', 'Where would you like to start?')}</h1>
    <div class="studio-choices">
      ${tool('project', label('打开本机项目', 'Open a local project'), 'folder', label('选择目录和终端', 'Choose a folder and terminal'))}
      ${tool('ssh', label('连接开发机', 'Connect to a server'), 'server', 'SSH / Codex / Jupyter')}
      ${tool('wsl', label('进入 WSL', 'Open WSL'), 'terminal', label('选择 Linux 发行版', 'Choose a Linux distribution'))}
      ${tool('create', label('新建并行任务', 'New parallel tasks'), 'code', label('独立分支和工作目录', 'Separate branches and folders'))}
    </div>
    <footer><button class="link-btn" data-tool="doctor">${iconSvg('settings')} ${label('检查开发环境', 'Check development environment')}</button>
      <button class="link-btn" data-tool="palette">${label('全部命令', 'All commands')} <kbd>Ctrl K</kbd></button></footer>`;
  document.body.insertAdjacentHTML('beforeend', `
    <dialog id="studio-folder" class="studio-dialog" aria-labelledby="studio-title">
      <form id="studio-launch">
        <header><h2 id="studio-title">${label('打开项目', 'Open project')}</h2><button type="button" class="icon-btn" data-dismiss data-studio-close>${iconSvg('close')}</button></header>
        <label>${label('运行环境', 'Shell')}<select id="studio-shell" class="config-input"></select></label>
        <label id="studio-distro-row" hidden>${label('发行版', 'Distribution')}<select id="studio-distro" class="config-input"></select></label>
        <label for="studio-path">${label('项目目录', 'Project folder')}</label>
        <div class="studio-inline"><input class="config-input" id="studio-path" aria-describedby="studio-path-tip" />
        <button type="button" class="btn" id="studio-pick" hidden>${label('浏览', 'Browse')}</button></div>
        <p id="studio-path-tip"></p><p role="alert" id="studio-folder-error"></p>
        <footer><button type="button" class="btn" data-dismiss>${label('取消', 'Cancel')}</button><button id="studio-submit" class="btn primary">${label('打开终端', 'Open terminal')}</button></footer>
      </form>
    </dialog>
    <dialog id="studio-doctor" class="studio-dialog" aria-labelledby="diagnostics-title">
      <header><h2 id="diagnostics-title">${label('环境与恢复', 'Environment and recovery')}</h2><button class="icon-btn" data-dismiss data-studio-close>${iconSvg('close')}</button></header>
      <p id="studio-stats"></p>
      <section class="studio-section" aria-labelledby="studio-checks-title">
        <h3 id="studio-checks-title">${label('开发环境', 'Development environment')}<span id="studio-summary"></span></h3>
        <div id="studio-checks"></div>
      </section>
      <section id="studio-ssh-row" hidden>
        <div class="studio-inline"><select id="studio-target" class="config-input"></select>
        <button class="btn" id="studio-check">${label('检查 SSH', 'Check SSH')}</button></div><p id="studio-result" role="status"></p>
      </section>
      <section class="studio-section">
        <label class="config-check studio-history"><input id="studio-keep" type="checkbox" aria-describedby="studio-history-tip" disabled>${label('恢复终端输出', 'Restore terminal output')}</label>
        <p id="studio-history-tip">${label('每个标签保留最后 32,768 个字符，使用 Windows 用户密钥加密。内容可能包含敏感信息。关闭后停止保存，并尝试清除已保存的历史。', 'The last 32,768 characters of each tab are encrypted with your Windows user key. They may contain sensitive information. Turning this off stops recording and tries to clear saved history.')}</p>
        <p id="studio-unsupported" hidden>${label('仅 Windows 服务支持加密保存终端输出。', 'Only the Windows service can save encrypted terminal output.')}</p>
      </section>
      <div class="studio-inline" id="studio-native" hidden>
        <label class="config-check"><input type="checkbox" id="studio-hotkey">${label('Ctrl + Alt + M 唤起窗口', 'Show the window with Ctrl + Alt + M')}</label>
        <button class="btn" id="studio-tray">${label('收起到托盘', 'Minimize to tray')}</button>
      </div>
      <p role="status" id="studio-message"></p>
      <button class="btn small" id="studio-retry-clear" hidden>${label('重新清除历史', 'Retry clearing history')}</button>
      <footer><button class="btn" data-tool="ssh">${label('管理服务器', 'Manage servers')}</button>
      <button class="btn" data-tool="settings">${label('修改配置', 'Edit settings')}</button><button id="studio-recheck" class="btn primary">${label('重新检查', 'Check again')}</button></footer>
    </dialog>`);

  const folder = get('studio-folder');
  const doctor = get('studio-doctor');
  const shell = get('studio-shell');
  const distro = get('studio-distro');
  const path = get('studio-path');
  function translateStudio() {
    document.querySelectorAll<HTMLElement>('[data-studio-text]').forEach(element => {
      const text = dynamic.get(element) ?? labels[Number(element.dataset.studioText)];
      element.textContent = t(...text);
    });
    document.querySelectorAll('[data-studio-close]').forEach(button => button.setAttribute('aria-label', t('关闭', 'Close')));
    path.placeholder = t('留空进入用户目录', 'Leave blank for your home folder');
    get('studio-stats').setAttribute('aria-label', t('运行状态', 'Runtime status'));
    const target = get('studio-target');
    target.setAttribute('aria-label', t('检查 SSH 服务器', 'SSH server to check'));
    for (const option of target.options) option.text = profileById(option.value)?.name ?? option.text;
    update(activeWorkspace(), focusedTerminalId ? state.terminals[focusedTerminalId] : undefined);
  }
  let poll: number | undefined;
  async function directory(wsl = false) {
    folder.showModal();
    get('studio-folder-error').textContent = '';
    get('studio-submit').disabled = true;
    get('studio-pick').hidden = !desktop.cmuxDesktop?.api?.choose_directory;
    path.value = '';
    const loading = new Option('', '');
    setText(loading, '正在读取环境…', 'Loading shells…');
    shell.replaceChildren(loading);
    const result = await api('/api/doctor');
    if (!folder.open) return;
    shell.replaceChildren(...result.shell_profiles.map(p => {
      const option = new Option(p.label, p.id);
      if (!p.available) setText(option, p.label + '（未安装）', p.label + ' (not installed)');
      return option;
    }));
    shell.value = wsl ? 'wsl' : currentShellProfile();
    if (!shell.value) shell.selectedIndex = 0;
    distro.replaceChildren(...result.wsl_distros.map(p => new Option(p, p)));
    const updateShell = () => {
      const linux = shell.value === 'wsl';
      get('studio-distro-row').hidden = !linux;
      get('studio-submit').disabled = linux && !distro.options.length;
      const tip = get('studio-path-tip');
      if (!linux) setText(tip, '可以直接粘贴项目的完整目录路径。', 'Paste the full path to your project folder.');
      else if (distro.options.length) setText(tip, '可填写 Linux 路径或 Windows 盘符路径，后者将转换为 /mnt 下的路径。',
        'Enter a Linux path or a Windows drive path. Windows paths are converted to paths under /mnt.');
      else setText(tip, '未发现发行版。请在 Windows 终端运行 wsl --install，安装完成后重新打开。',
        'No distributions found. Run wsl --install in a Windows terminal, then reopen this dialog.');
    };
    shell.onchange = updateShell;
    updateShell();
    path.focus();
  }
  get('studio-pick').onclick = async () => {
    const selected = await desktop.cmuxDesktop?.api?.choose_directory();
    if (selected) path.value = selected;
  };
  get('studio-launch').onsubmit = async event => {
    event.preventDefault();
    if (get('studio-submit').disabled) return;
    const cwd = path.value.trim();
    const body = {kind:'shell', shell_profile:shell.value, local_cwd:cwd || undefined,
      wsl_distro:shell.value === 'wsl' ? distro.value : undefined,
      title:cwd.split(/[\\/]/).filter(Boolean).pop()};
    get('studio-submit').disabled = true;
    try {
      const opened = await api('/api/workspaces', {method:'POST', body});
      pendingFocusTerminalId = opened.terminal.id;
      folder.close();
      await refreshState();
    } catch (error) {
      get('studio-folder-error').textContent = errorText(error);
    } finally {
      get('studio-submit').disabled = false;
    }
  };

  async function stats() {
    const r = await api('/api/resources');
    function stat(zh: string, en: string, value: string | number) {
      const item = document.createElement('span');
      setText(item, zh + ' ' + value, en + ' ' + value);
      return item;
    }
    get('studio-stats').replaceChildren(
      stat('运行终端', 'Running terminals', `${r.alive} / ${r.total}`),
      stat('重连中', 'Reconnecting', r.reconnecting),
      stat('转发', 'Port forwards', r.forwards),
      r.memory ? stat('服务内存', 'Service memory', Math.ceil(r.memory / 1048576) + ' MB')
        : stat('缓冲区', 'Buffers', Math.ceil(r.buffers / 1024) + ' KB')
    );
  }
  const diagnosticLabels = new Map([
    ['本机终端', 'Local terminal'],
    ['Codex 代理', 'Codex proxy'],
    ['浏览器自动化组件', 'Browser automation'],
    ['可用', 'Available'],
    ['检查 PowerShell 或 CMD 路径', 'Check the path to PowerShell or CMD'],
    ['检查 cmux-pty.exe', 'Check cmux-pty.exe'],
    ['在 Windows 可选功能中安装 OpenSSH 客户端', 'Install OpenSSH Client in Windows Optional Features'],
    ['使用 wsl --install 安装 Linux 发行版', 'Run wsl --install to install a Linux distribution'],
    ['安装 Git 并加入 PATH 后重启服务', 'Install Git, add it to PATH and restart the service'],
    ['安装 Codex CLI，确保当前用户可以执行 codex', 'Install Codex CLI and make sure the current user can run codex'],
    ['安装对应 CLI 后重启服务', 'Install the CLI and restart the service'],
    ['检查 Node、Playwright 及浏览器', 'Check Node, Playwright and the browser'],
  ]);
  function doctorMessage(zh: string, en = zh, warning = false) {
    const message = get('studio-message');
    message.classList.toggle('warning', warning);
    setText(message, zh, en);
  }
  async function diagnostics() {
    clearInterval(poll);
    if (!doctor.open) doctor.showModal();
    doctorMessage('正在检查环境…', 'Checking environment…');
    setText(get('studio-summary'), '');
    get('studio-checks').replaceChildren();
    get('studio-keep').disabled = true;
    get('studio-retry-clear').hidden = true;
    get('studio-unsupported').hidden = true;
    get('studio-native').hidden = !desktop.cmuxDesktop?.api?.to_tray;
    get('studio-recheck').disabled = true;
    const [result] = await Promise.all([api('/api/doctor'), stats()])
      .finally(() => { get('studio-recheck').disabled = false; });
    if (!doctor.open) return;
    const ready = result.checks.filter(row => row.ok).length;
    const count = `${ready} / ${result.checks.length}`;
    setText(get('studio-summary'), count + ' 项可用', count + ' available');
    get('studio-checks').replaceChildren(...result.checks.map(row => {
      const line = document.createElement('div');
      const optional = ['wsl', 'claude', 'gemini'].includes(row.id);
      line.className = row.ok ? 'ready' : optional ? 'optional' : 'missing';
      const key = document.createElement('strong');
      const name = document.createElement('span');
      setText(name, row.name, diagnosticLabels.get(row.name));
      key.append(name);
      if (optional) {
        const note = document.createElement('small');
        setText(note, '可选', 'Optional');
        key.append(note);
      }
      const detail = document.createElement('span');
      const help = optional ? row.help.replace(/^可选，/, '') : row.help;
      setText(detail, help, diagnosticLabels.get(help));
      line.append(key, detail);
      return line;
    }));
    const profiles = (statusInfo.profiles || []).filter(p => p.ssh_target);
    get('studio-ssh-row').hidden = !profiles.length;
    get('studio-target').replaceChildren(...profiles.map(p => new Option(p.name, p.id)));
    if (profiles.some(p => p.id === statusInfo.active_profile)) get('studio-target').value = statusInfo.active_profile;
    setText(get('studio-result'), '');
    get('studio-keep').checked = result.restore_history;
    get('studio-retry-clear').hidden = result.restore_history || !result.history_clear_failed;
    get('studio-keep').disabled = !result.history_supported;
    get('studio-unsupported').hidden = result.history_supported;
    const recovered = result.recovered || '';
    doctorMessage(recovered, recovered
      .replace('已从上一次有效快照恢复。', 'Restored the last valid snapshot. ')
      .replace('会话文件损坏，已保留原文件。', 'Session file damaged. The original file was kept. ')
      .replace('部分加密历史不可用，已保留布局。', 'Some encrypted history is unavailable. The layout was kept. ')
      .replace('未能完全清除旧历史，请检查数据目录。', 'Could not clear all old history. Check the data folder.').trim(), !!recovered);
    poll = setInterval(() => stats().catch(() => clearInterval(poll)), 4000);
  }
  doctor.onclose = () => clearInterval(poll);
  get('studio-check').onclick = async () => {
    const id = get('studio-target').value;
    const box = get('studio-result');
    get('studio-check').disabled = true;
    setText(box, '正在检查登录与远端组件…', 'Checking login and remote tools…');
    try {
      const result = await api('/api/doctor/ssh',{method:'POST',body:{profile_id:id}});
      if (get('studio-target').value === id) {
        const tools = (missing: string) => Object.entries(result).map(([name, ok]) => name + (ok ? ' ✓' : missing)).join('　');
        setText(box, '已连接　' + tools(' 未安装'), 'Connected　' + tools(' not installed'));
      }
    } catch (error) { setText(box, errorText(error)); }
    finally { get('studio-check').disabled = false; }
  };
  get('studio-target').onchange = () => { setText(get('studio-result'), ''); };
  async function saveHistory(retry = false) {
    const input = get('studio-keep');
    const enabled = input.checked;
    const retryButton = get('studio-retry-clear');
    retryButton.disabled = true;
    input.disabled = true;
    get('studio-recheck').disabled = true;
    doctorMessage('正在保存…', 'Saving…');
    try {
      const {history_cleared: cleared} = await api('/api/config', {method:'POST',body:{restore_history:enabled}});
      retryButton.hidden = enabled || cleared !== false;
      if (enabled) doctorMessage('已启用加密历史', 'Encrypted history enabled');
      else if (cleared === true) doctorMessage('已关闭保存，并已清除历史记录', 'Recording stopped and history cleared');
      else if (cleared === false) doctorMessage('已关闭保存，但未能清理历史记录', 'Recording stopped, but history could not be cleared', true);
      else doctorMessage('已关闭保存', 'Recording stopped');
    } catch (error) {
      if (!retry) input.checked = !enabled;
      doctorMessage(errorText(error), undefined, true);
    } finally {
      input.disabled = false;
      retryButton.disabled = false;
      get('studio-recheck').disabled = false;
    }
  }
  get('studio-keep').onchange = () => saveHistory();
  get('studio-retry-clear').onclick = () => saveHistory(true);
  get('studio-tray').onclick = async () => {
    if (await desktop.cmuxDesktop?.api?.to_tray()) doctor.close();
    else doctorMessage('当前桌面模式无法使用托盘', 'The system tray is unavailable in this desktop mode', true);
  };
  get('studio-hotkey').onchange = async () => {
    const input = get('studio-hotkey');
    if (!await desktop.cmuxDesktop?.api?.hotkey(input.checked)) {
      input.checked = false;
      doctorMessage('快捷键被占用或不可用', 'The shortcut is in use or unavailable', true);
    }
  };

  const commands: Record<string, () => unknown> = {
    project: () => directory(), wsl: () => directory(true),
    ssh: () => openProfiles(), settings: () => openConfigModal(),
    tasks: () => desktop.workspaceTasks.open({id:activeWorkspace()?.task_id}),
    create: () => desktop.workspaceTasks.open({create:true}),
    files: () => desktop.workspaceFiles.open(),
    browser: () => desktop.workspaceBrowser.open(),
    doctor: diagnostics, palette: () => openPalette(),
  };
  function report(error: unknown) {
    if (folder.open) get('studio-folder-error').textContent = errorText(error);
    else if (doctor.open) doctorMessage(errorText(error), undefined, true);
    else showToast(errorText(error), 'error', 5000);
  }
  function run(id: string) {
    if (!Object.hasOwn(commands, id)) return;
    if (doctor.open) doctor.close();
    return Promise.resolve().then(commands[id]).catch(report);
  }
  document.querySelectorAll<HTMLElement>('[data-tool]').forEach(button => {
    button.addEventListener('click', () => run(button.dataset.tool || ''));
  });
  document.querySelectorAll<HTMLElement>('.studio-dialog [data-dismiss]').forEach(button => {
    button.onclick = () => button.closest('dialog')?.close();
  });
  get('studio-recheck').onclick = () => diagnostics().catch(report);
  function update(ws: Workspace | null, term?: TerminalInfo) {
    home.hidden = !!ws;
    const urls = term?.alive && term.kind !== 'jupyter' ? term.preview_urls || [] : [];
    const profile_id = terminalBrowserProfile(term);
    const task_id = ws?.task_id;
    const key = JSON.stringify([ws?.id, term?.id, profile_id, urls, task_id, document.documentElement.lang]);
    if (ports.dataset.key === key) return;
    ports.dataset.key = key;
    ports.replaceChildren();
    ports.hidden = !urls.length && !task_id;
    if (task_id) {
      const review = document.createElement('button');
      review.textContent = t('查看任务与变更', 'View task and changes');
      review.onclick = () => desktop.workspaceTasks.open({id: task_id});
      ports.append(review);
    }
    if (!term || !urls.length) return;
    const label = document.createElement('span');
    label.className = 'preview-label';
    label.textContent = profile_id ? t('远端预览', 'Remote preview') : t('本机预览', 'Local preview');
    ports.append(label);
    for (const url of urls) {
      const open = document.createElement('button');
      open.textContent = url.split('//')[1];
      open.title = t('内置预览 · ', 'Built-in preview · ') + (profile_id ? profileById(profile_id)?.name || profile_id : t('本机', 'Local')) + ' · ' + url;
      open.setAttribute('aria-label', open.title);
      open.onclick = () => openTerminalLink(term.id, url, false);
      ports.append(open);
    }
  }
  const actionLabels: Record<string, Copy> = {
    project: ['打开本机目录…', 'Open a local folder…'],
    wsl: ['进入 WSL 发行版…', 'Open a WSL distribution…'],
    files: ['文件管理与传输', 'Manage and transfer files'],
    tasks: ['开发任务与代码审阅', 'Development tasks and code review'],
    create: ['新建并行开发任务', 'Create parallel development tasks'],
    browser: ['打开自动化浏览器', 'Open automation browser'],
    doctor: ['环境诊断与恢复设置', 'Environment diagnostics and recovery settings'],
  };
  desktop.studio = {
    update,
    get actions() {
      return Object.entries(actionLabels).map(([id, text]) => ({
        label: t(...text), hint: t('工作台', 'Workbench'), run: () => run(id),
      }));
    },
  };
  window.addEventListener('cmux-language-change', translateStudio);
  translateStudio();
})();
