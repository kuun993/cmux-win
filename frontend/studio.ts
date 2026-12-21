import {api, type Workspace, type TerminalInfo, type Profile, type Snapshot} from './runtime/protocol.ts';

// Only the parts of the existing workspace controller used by the launch panel.
declare const statusInfo: {profiles?: Profile[]; active_profile: string};
declare const state: Snapshot;
declare const focusedTerminalId: string | null;
declare let pendingFocusTerminalId: string | null;
declare function activeWorkspace(): Workspace | null;
declare function profileById(id: string): Profile | undefined;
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
  'studio-hotkey': HTMLInputElement;
  'studio-check': HTMLButtonElement;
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
    if (!element) throw new Error('缺少工作台元素 ' + id);
    return element;
  }
  const home = get('first-run');
  const ports = get('studio-ports');
  const tool = (id: string, label: string, icon: string, note: string) => `<button type="button" data-tool="${id}">
    ${iconSvg(icon)}<span><strong>${label}</strong><small>${note}</small></span><b aria-hidden="true">›</b></button>`;
  home.innerHTML = `
    <header>${iconSvg('logo')} cmux<span>win</span></header>
    <h1>从哪里开始？</h1>
    <div class="studio-choices">
      ${tool('project','打开本机项目','folder','选择目录和终端')}
      ${tool('ssh','连接开发机','server','复用 SSH 配置')}
      ${tool('wsl','进入 WSL','terminal','选择 Linux 发行版')}
      ${tool('create','新建并行任务','code','独立分支和工作目录')}
    </div>
    <footer><button class="link-btn" data-tool="doctor">${iconSvg('settings')} 检查开发环境</button>
      <button class="link-btn" data-tool="palette">全部命令 <kbd>Ctrl K</kbd></button></footer>`;
  document.body.insertAdjacentHTML('beforeend', `
    <dialog id="studio-folder" class="studio-dialog" aria-labelledby="studio-title">
      <form id="studio-launch">
        <header><h2 id="studio-title">打开项目</h2><button type="button" class="icon-btn" data-dismiss aria-label="关闭">${iconSvg('close')}</button></header>
        <label>运行环境<select id="studio-shell" class="config-input"></select></label>
        <label id="studio-distro-row" hidden>发行版<select id="studio-distro" class="config-input"></select></label>
        <label>项目目录<div class="studio-inline"><input class="config-input" id="studio-path" placeholder="留空进入用户目录" />
        <button type="button" class="btn" id="studio-pick">浏览</button></div></label>
        <p id="studio-path-tip"></p><p role="alert" id="studio-folder-error"></p>
        <footer><button type="button" class="btn" data-dismiss>取消</button><button id="studio-submit" class="btn primary">打开终端</button></footer>
      </form>
    </dialog>
    <dialog id="studio-doctor" class="studio-dialog" aria-labelledby="diagnostics-title">
      <header><h2 id="diagnostics-title">环境与恢复</h2><button class="icon-btn" data-dismiss aria-label="关闭">${iconSvg('close')}</button></header>
      <p id="studio-stats"></p>
      <section id="studio-checks"></section>
      <section id="studio-ssh-row">
        <div class="studio-inline"><select id="studio-target" class="config-input" aria-label="检查 SSH 服务器"></select>
        <button class="btn" id="studio-check">检查 SSH</button></div><p id="studio-result" role="status"></p>
      </section>
      <label class="studio-history"><input id="studio-keep" type="checkbox"> 恢复终端输出</label>
      <p>每个标签保留最后 32,768 个字符，使用 Windows 用户密钥加密。内容可能包含敏感信息，关闭后清除已保存的历史。</p>
      <div class="studio-inline" id="studio-native" hidden>
        <button class="btn" id="studio-tray">收起到托盘</button>
        <label><input type="checkbox" id="studio-hotkey"> Ctrl + Alt + M 唤起窗口</label>
      </div>
      <p role="status" id="studio-message"></p>
      <footer><button class="btn" data-tool="ssh">管理服务器</button>
      <button class="btn" data-tool="settings">修改配置</button><button id="studio-recheck" class="btn primary">重新检查</button></footer>
    </dialog>`);

  const folder = get('studio-folder');
  const doctor = get('studio-doctor');
  const shell = get('studio-shell');
  const distro = get('studio-distro');
  const path = get('studio-path');
  let poll: number | undefined;
  async function directory(wsl = false) {
    folder.showModal();
    get('studio-folder-error').textContent = '';
    get('studio-submit').disabled = true;
    get('studio-pick').hidden = !desktop.cmuxDesktop?.api?.choose_directory;
    path.value = '';
    shell.replaceChildren(new Option('正在读取环境…', ''));
    const result = await api('/api/doctor');
    if (!folder.open) return;
    shell.replaceChildren(...result.shell_profiles.map(p =>
      new Option(p.label + (p.available ? '' : '（未安装）'), p.id)));
    shell.value = wsl ? 'wsl' : currentShellProfile();
    if (!shell.value) shell.selectedIndex = 0;
    distro.replaceChildren(...result.wsl_distros.map(p => new Option(p, p)));
    const updateShell = () => {
      const linux = shell.value === 'wsl';
      get('studio-distro-row').hidden = !linux;
      get('studio-submit').disabled = linux && !distro.options.length;
      get('studio-path-tip').textContent = linux
        ? (distro.options.length ? '可填写 Linux 路径或 Windows 盘符路径，后者将转换为 /mnt 下的路径。' : '未发现发行版。请在 Windows 终端运行 wsl --install，安装完成后重新打开。')
        : '可以直接粘贴项目的完整目录路径。';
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
    get('studio-stats').textContent = [
      `运行终端 ${r.alive} / ${r.total}`, `${r.reconnecting} 个重连中`, `${r.forwards} 个转发`,
      r.memory ? `服务内存 ${Math.ceil(r.memory / 1048576)} MB` : `缓冲区 ${Math.ceil(r.buffers / 1024)} KB`
    ].join('　');
  }
  async function diagnostics() {
    clearInterval(poll);
    if (!doctor.open) doctor.showModal();
    get('studio-message').textContent = '正在检查环境…';
    get('studio-checks').replaceChildren();
    get('studio-keep').disabled = true;
    get('studio-native').hidden = !desktop.cmuxDesktop?.api?.to_tray;
    const [result] = await Promise.all([api('/api/doctor'), stats()]);
    if (!doctor.open) return;
    get('studio-checks').replaceChildren(...result.checks.map(row => {
      const line = document.createElement('div');
      line.className = row.ok ? 'ready' : 'missing';
      const key = document.createElement('strong');
      key.textContent = row.name;
      const detail = document.createElement('span');
      detail.textContent = row.help;
      line.append(key, detail);
      return line;
    }));
    const profiles = (statusInfo.profiles || []).filter(p => p.ssh_target);
    get('studio-ssh-row').hidden = !profiles.length;
    get('studio-target').replaceChildren(...profiles.map(p => new Option(p.name, p.id)));
    if (profiles.some(p => p.id === statusInfo.active_profile)) get('studio-target').value = statusInfo.active_profile;
    get('studio-result').textContent = '';
    get('studio-keep').checked = result.restore_history;
    get('studio-keep').disabled = !result.history_supported;
    get('studio-message').textContent = result.recovered || '';
    poll = setInterval(() => stats().catch(() => clearInterval(poll)), 4000);
  }
  doctor.onclose = () => clearInterval(poll);
  get('studio-check').onclick = async () => {
    const id = get('studio-target').value;
    const box = get('studio-result');
    get('studio-check').disabled = true;
    box.textContent = '正在检查登录与远端组件…';
    try {
      const result = await api('/api/doctor/ssh',{method:'POST',body:{profile_id:id}});
      if (get('studio-target').value === id) {
        box.textContent = '已连接　' + Object.entries(result).map(([name, ok]) => name + (ok ? ' ✓' : ' 未安装')).join('　');
      }
    } catch (error) { box.textContent = errorText(error); }
    finally { get('studio-check').disabled = false; }
  };
  get('studio-target').onchange = () => { get('studio-result').textContent = ''; };
  get('studio-keep').onchange = async () => {
    const input = get('studio-keep');
    input.disabled = true;
    try {
      await api('/api/config', {method:'POST',body:{restore_history:input.checked}});
      get('studio-message').textContent = input.checked ? '已启用加密历史' : '已关闭并清除已保存的历史';
    } catch (error) {
      input.checked = !input.checked;
      get('studio-message').textContent = errorText(error);
    } finally { input.disabled = false; }
  };
  get('studio-tray').onclick = async () => {
    if (await desktop.cmuxDesktop?.api?.to_tray()) doctor.close();
    else get('studio-message').textContent = '当前桌面模式无法使用托盘';
  };
  get('studio-hotkey').onchange = async () => {
    const input = get('studio-hotkey');
    if (!await desktop.cmuxDesktop?.api?.hotkey(input.checked)) {
      input.checked = false;
      get('studio-message').textContent = '快捷键被占用或不可用';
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
    const target = folder.open ? 'studio-folder-error' : doctor.open ? 'studio-message' : '';
    if (target) get(target).textContent = errorText(error);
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
    const urls = term?.alive ? term.preview_urls || [] : [];
    const profile_id = term?.spec?.profile_id;
    const task_id = ws?.task_id;
    const key = JSON.stringify([ws?.id, term?.id, profile_id, urls, task_id]);
    if (ports.dataset.key === key) return;
    ports.dataset.key = key;
    ports.replaceChildren();
    ports.hidden = !urls.length && !task_id;
    if (task_id) {
      const review = document.createElement('button');
      review.textContent = '查看任务与变更';
      review.onclick = () => desktop.workspaceTasks.open({id: task_id});
      ports.append(review);
    }
    if (urls.length) ports.append(profile_id ? '远端预览' : '本机预览');
    for (const url of urls) {
      const open = document.createElement('button');
      open.textContent = url.split('//')[1];
      open.title = (profile_id ? profileById(profile_id)?.name + ' · ' : '') + url;
      open.onclick = () => desktop.workspaceBrowser.open({url, profile_id, workspace_id:ws?.id, task_id}).catch(report);
      ports.append(open);
    }
  }
  const labels = {project:'打开本机目录…', wsl:'进入 WSL 发行版…', files:'文件管理与传输', tasks:'开发任务与代码审阅', create:'新建并行开发任务', browser:'打开自动化浏览器', doctor:'环境诊断与恢复设置'};
  desktop.studio = { update, actions: Object.entries(labels).map(([id,label]) => ({label,hint:'工作台',run:() => run(id)})) };
  update(activeWorkspace(), focusedTerminalId ? state.terminals[focusedTerminalId] : undefined);
})();
