const state = {
  workspaces: [],
  terminals: {},
  notifications: [],
  active_workspace: null,
};

let activeWorkspaceId = null;
let focusedPaneId = null;
let focusedTerminalId = null;
let pendingFocusTerminalId = null;
let stateWs = null;
let statusInfo = {};
let statusRequest = 0;
let switchingProfile = false;
let seenNotifyIds = new Set();
let paletteActions = [];
let paletteIndex = 0;
const views = new Map();

const KIND_META = {
  task: { icon: 'code', cls: 'codex', label: '开发任务' },
  ssh: { icon: 'server', cls: 'ssh', label: 'SSH' },
  codex: { icon: 'sparkles', cls: 'codex', label: 'Codex' },
  shell: { icon: 'terminal', cls: 'shell', label: 'PowerShell' },
  custom: { icon: 'code', cls: 'custom', label: '自定义' },
};

const THEME_DARK = {
  background: '#0a0c12',
  foreground: '#dbe2ec',
  cursor: '#8fa8ff',
  cursorAccent: '#0a0c12',
  selectionBackground: '#2b4466',
  black: '#1b202b',
  red: '#ff6b81',
  green: '#3ddc97',
  yellow: '#f7c26b',
  blue: '#6d8cff',
  magenta: '#c792ea',
  cyan: '#56d4dd',
  white: '#dbe2ec',
  brightBlack: '#607086',
  brightRed: '#ff8794',
  brightGreen: '#6ee7b7',
  brightYellow: '#ffd28a',
  brightBlue: '#9d7bff',
  brightMagenta: '#d8a8f0',
  brightCyan: '#7ee3ea',
  brightWhite: '#ffffff',
};

const THEME_LIGHT = {
  background: '#ffffff',
  foreground: '#1b2438',
  cursor: '#4c6fff',
  cursorAccent: '#ffffff',
  selectionBackground: '#c9d7ff',
  black: '#263042',
  red: '#d6455d',
  green: '#129a6b',
  yellow: '#a66900',
  blue: '#3659e0',
  magenta: '#7c3aed',
  cyan: '#0b7c9b',
  white: '#5a6780',
  brightBlack: '#76839a',
  brightRed: '#e85a70',
  brightGreen: '#17b37c',
  brightYellow: '#c47f00',
  brightBlue: '#5a7bff',
  brightMagenta: '#9a5cf5',
  brightCyan: '#1399bd',
  brightWhite: '#1b2438',
};

function themeFor() {
  return document.documentElement.dataset.theme === 'light' ? THEME_LIGHT : THEME_DARK;
}

function iconSvg(name) {
  return `<svg class="icon"><use href="#i-${name}"/></svg>`;
}

const STATE_LABEL = {
  idle: '空闲',
  working: '运行中',
  blocked: '等待你',
  done: '已完成',
  notify: '通知',
  paused: '待确认',
  failed: '启动失败',
  reconnecting: '重连中',
  exited: '已退出',
};

const STATE_PRIORITY = ['failed', 'reconnecting', 'blocked', 'paused', 'working', 'done', 'idle', 'exited'];

const els = {
  wsList: document.getElementById('workspace-list'),
  wsCount: document.getElementById('workspace-count'),
  root: document.getElementById('layout-root'),
  emptyHint: document.getElementById('empty-hint'),
  activeKind: document.getElementById('active-kind'),
  activeTitle: document.getElementById('active-title'),
  activeState: document.getElementById('active-state'),
  activeSubtitle: document.getElementById('active-subtitle'),
  renameBtn: document.getElementById('btn-rename'),
  remoteStatus: document.getElementById('remote-status'),
  remoteCwd: document.getElementById('remote-cwd'),
  profileSelect: document.getElementById('profile-select'),
  splitKind: document.getElementById('split-kind'),
  modalProfiles: document.getElementById('modal-profiles'),
  profileForm: document.getElementById('profile-form'),
  profileEdit: document.getElementById('profile-edit'),
  profileError: document.getElementById('profile-error'),
  profileDelete: document.getElementById('profile-delete'),
  version: document.getElementById('app-version'),
  notifyBtn: document.getElementById('btn-notify'),
  notifyBadge: document.getElementById('notify-badge'),
  notifyPanel: document.getElementById('notify-panel'),
  notifyList: document.getElementById('notify-list'),
  modalCustom: document.getElementById('modal-custom'),
  modalConfig: document.getElementById('modal-config'),
  modalPalette: document.getElementById('modal-palette'),
  customCommand: document.getElementById('custom-command'),
  paletteInput: document.getElementById('palette-input'),
  paletteList: document.getElementById('palette-list'),
  configForm: document.getElementById('config-form'),
  configMsg: document.getElementById('config-msg'),
  configFilePath: document.getElementById('config-file-path'),
  btnTheme: document.getElementById('btn-theme'),
  btnCollapse: document.getElementById('btn-collapse'),
  app: document.getElementById('app'),
  winControls: document.getElementById('win-controls'),
  emptyTitle: document.getElementById('empty-title'),
  emptySub: document.getElementById('empty-sub'),
  emptyActions: document.getElementById('empty-actions'),
  emptyTip: document.getElementById('empty-tip'),
  templateSection: document.getElementById('template-section'),
  templateList: document.getElementById('template-list'),
  templateCount: document.getElementById('template-count'),
  shellBtnLabel: document.getElementById('shell-btn-label'),
  modalDialog: document.getElementById('modal-dialog'),
  dialogTitle: document.getElementById('dialog-title'),
  dialogDesc: document.getElementById('dialog-desc'),
  dialogFields: document.getElementById('dialog-fields'),
  dialogConfirm: document.getElementById('dialog-confirm'),
  dialogCancel: document.getElementById('dialog-cancel'),
  workspaceArea: document.getElementById('workspace-area'),
  browserPanel: document.getElementById('browser-panel'),
  browserFrame: document.getElementById('browser-frame'),
  browserUrl: document.getElementById('browser-url'),
  browserEmpty: document.getElementById('browser-empty'),
  fileInput: document.getElementById('file-input'),
  dropOverlay: document.getElementById('drop-overlay'),
  toastContainer: document.getElementById('toast-container'),
};

const CONFIG_FIELDS = [
  { key: 'default_remote_cwd', label: '默认远端目录', type: 'text', hint: '新建远程 Codex 默认目录' },
  { key: 'remote_host', label: '远端主机', type: 'text', hint: '远端主机地址' },
  { key: 'remote_port', label: '远端端口', type: 'number', hint: 'k3d Traefik 入口端口' },
  { key: 'remote_ingress_host', label: '远端 Ingress Host', type: 'text', hint: 'HTTP Host / WebSocket Host 头' },
  { key: 'tls', label: '使用 TLS', type: 'checkbox', hint: '默认服务器的远程服务连接' },
  { key: 'token_file', label: '令牌文件', type: 'text', hint: '本机 Bearer token 文件路径' },
  { key: 'shell_profile', label: '默认本地终端', type: 'select', hint: '本地终端与自定义命令使用' },
  { key: 'files_host', label: '文件上传 Host', type: 'text', hint: '远端文件服务 Ingress Host' },
  { key: 'upload_dir', label: '远端上传目录', type: 'text', hint: '上传文件保存到远端的目录' },
  { key: 'port', label: '本地服务端口', type: 'number', hint: '修改后需重启服务' },
  { key: 'proxy_port', label: '本机 WS 代理端口', type: 'number', hint: '修改后需重启服务' },
  { key: 'restore_sessions', label: '启动时恢复会话', type: 'checkbox', hint: '重启后自动拉起终端' },
];
let configPayloadData = null;
let templatesCache = [];

let shellProfiles = [];
let shellProfileId = localStorage.getItem('cmux-win:shell-profile') || 'powershell';

function currentShellProfile() {
  return shellProfileId || 'powershell';
}

function shellLabel(pid) {
  const p = shellProfiles.find((x) => x.id === pid);
  return p ? p.label : '本地终端';
}

function renderShellSelect() {
  const list = shellProfiles.filter((p) => p.available !== false);
  if (list.length && !list.some((p) => p.id === shellProfileId)) {
    shellProfileId = list[0].id;
  }
  if (els.shellBtnLabel) els.shellBtnLabel.textContent = shellLabel(shellProfileId);
  const btn = document.getElementById('btn-shell');
  if (btn) btn.title = '新建独立工作区：' + shellLabel(shellProfileId);
  const desc = document.getElementById('custom-modal-desc');
  if (desc) desc.textContent = '在当前用户目录下执行一条 ' + shellLabel(shellProfileId) + ' 命令。';
}

function kindOf(kind) {
  return KIND_META[kind] || KIND_META.custom;
}

function stateLabel(s) {
  return STATE_LABEL[s] || s || '';
}

function formatTime(ts) {
  try {
    return new Date(ts * 1000).toTimeString().slice(0, 5);
  } catch (e) {
    return '';
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function loadSeenNotify() {
  try {
    const raw = JSON.parse(localStorage.getItem('cmux-win:seen-notify') || '[]');
    if (Array.isArray(raw)) seenNotifyIds = new Set(raw.slice(-300));
  } catch (e) {}
}

function saveSeenNotify() {
  try {
    localStorage.setItem('cmux-win:seen-notify', JSON.stringify([...seenNotifyIds].slice(-300)));
  } catch (e) {}
}


class TerminalView {
  constructor(tid, host) {
    this.tid = tid;
    this.el = document.createElement('div');
    this.el.className = 'term-view';
    host.appendChild(this.el);
    this.term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      fontSize: 13,
      fontFamily: '"Cascadia Mono", Consolas, "Courier New", monospace',
      scrollback: 8000,
      convertEol: false,
      allowProposedApi: true,
      theme: themeFor(),
    });
    this.fitAddon = new FitAddon.FitAddon();
    this.term.loadAddon(this.fitAddon);
    this.term.loadAddon(new WebLinksAddon.WebLinksAddon());
    this.term.open(this.el);
    this.term.onData((data) => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'input', data }));
      }
    });
    this.term.onResize(({ cols, rows }) => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'resize', cols, rows }));
      }
    });
    this.term.attachCustomKeyEventHandler((ev) => {
      if (ev.ctrlKey && (ev.key === '=' || ev.key === '+') && ev.type === 'keydown') {
        this.term.options.fontSize = Math.min(24, this.term.options.fontSize + 1);
        this.fit();
        return false;
      }
      if (ev.ctrlKey && ev.key === '-' && ev.type === 'keydown') {
        this.term.options.fontSize = Math.max(10, this.term.options.fontSize - 1);
        this.fit();
        return false;
      }
      return true;
    });
    this.connect();
  }

  connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const sock = new WebSocket(`${proto}//${location.host}/ws/terminal/${this.tid}`);
    sock.binaryType = 'arraybuffer';
    this.ws = sock;
    sock.onopen = () => {
      if (this.connectedBefore) this.term.reset();
      this.connectedBefore = true;
      if (this.el && this.el.isConnected) this.fit();
    };
    sock.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'init') {
            if (state.terminals[this.tid]?.state !== msg.terminal.state) applyTerminalUpdate(msg.terminal);
          }
        } catch (e) {}
      } else {
        this.term.write(new Uint8Array(ev.data));
      }
    };
    sock.onclose = () => {
      if (this.disposed) return;
      setTimeout(() => {
        if (!this.disposed && views.get(this.tid) === this) this.connect();
      }, 1500);
    };
  }

  fit() {
    try {
      this.fitAddon.fit();
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'resize', cols: this.term.cols, rows: this.term.rows }));
      }
    } catch (e) {}
  }

  focus() {
    try { this.term.focus(); } catch (e) {}
  }

  dispose() {
    this.disposed = true;
    try { this.ws && this.ws.close(); } catch (e) {}
    try { this.term.dispose(); } catch (e) {}
    try { this.el.remove(); } catch (e) {}
  }
}

function fitAllViews() {
  for (const v of views.values()) v.fit();
}


function activeWorkspace() {
  return state.workspaces.find((w) => w.id === activeWorkspaceId) || null;
}

function iterLeaves(node, out = []) {
  if (!node) return out;
  if (node.type === 'leaf') {
    out.push(node);
    return out;
  }
  iterLeaves(node.a, out);
  iterLeaves(node.b, out);
  return out;
}

function findLeaf(node, paneId) {
  for (const lf of iterLeaves(node)) {
    if (lf.id === paneId) return lf;
  }
  return null;
}

function findLeafByTerminal(ws, tid) {
  for (const lf of iterLeaves(ws && ws.layout)) {
    if (lf.tabs.includes(tid)) return lf;
  }
  return null;
}

function allWorkspaceTerminals(ws) {
  const out = [];
  for (const lf of iterLeaves(ws && ws.layout)) {
    for (const tid of lf.tabs) out.push(tid);
  }
  return out;
}

function summaryOfWorkspace(ws) {
  const tids = allWorkspaceTerminals(ws);
  const states = tids.map((tid) => (state.terminals[tid] || {}).state || 'idle');
  let agg = 'idle';
  for (const st of STATE_PRIORITY) {
    if (states.includes(st)) { agg = st; break; }
  }
  if (!tids.length) agg = 'idle';
  return { count: tids.length, state: agg, label: tids.length ? stateLabel(agg) : '空' };
}

function unseenWorkspaceNotifications(wid) {
  let n = 0;
  for (const item of state.notifications) {
    if (item.workspace_id === wid && !seenNotifyIds.has(item.id)) n += 1;
  }
  return n;
}

function ensureActivePane() {
  const ws = activeWorkspace();
  if (!ws) return null;
  const leaves = iterLeaves(ws.layout);
  if (!leaves.length) return null;
  const activeLf = leaves.find((lf) => lf.id === focusedPaneId)
    || leaves.find((lf) => lf.tabs.includes(focusedTerminalId)) || leaves[0];
  focusedPaneId = activeLf.id;
  focusedTerminalId = activeLf.tabs[activeLf.active] || activeLf.tabs[0] || null;
  return activeLf;
}


async function api(url, opts = {}) {
  const init = {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
  };
  if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
  const res = await fetch(url, init);
  let data = {};
  try { data = await res.json(); } catch (e) {}
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

async function refreshState() {
  try {
    const snap = await api('/api/state');
    applySnapshot(snap);
  } catch (e) {}
}

function profileById(id) {
  return statusInfo.profiles?.find((p) => p.id === id);
}

function selectedProfile() {
  return profileById(statusInfo.active_profile);
}

function focusedProfileId() {
  const term = state.terminals[focusedTerminalId];
  return term ? term.spec?.profile_id : (switchingProfile ? null : statusInfo.active_profile);
}

function remoteCwdKey(id) {
  return 'cmux-win:remote-cwd' + (id === 'default' ? '' : ':' + id);
}

function currentRemoteCwd() {
  return els.remoteCwd.value.trim();
}

function remoteOptions() {
  const profile = selectedProfile();
  if (!profile || switchingProfile) {
    showToast('请等待服务器配置加载完成', 'info');
    return null;
  }
  return { profile_id: profile.id, remote_cwd: currentRemoteCwd() };
}

function terminalPayload(kind) {
  if (kind === 'shell') return { kind, shell_profile: currentShellProfile() };
  const options = remoteOptions();
  return options && { kind, ...options };
}

function preferredKind(term) {
  if (term && ['shell', 'task'].includes(term.kind)) return 'shell';
  const profile = selectedProfile();
  if (!profile?.ssh_target && !profile?.remote_host) return 'shell';
  return profile?.ssh_target && (!profile.remote_host || term?.kind === 'ssh') ? 'ssh' : 'codex';
}

function renderRemoteActions() {
  const profile = selectedProfile();
  const codex = !!profile?.remote_host;
  const ssh = !!profile?.ssh_target;
  const local = !!profile && !ssh && !codex;
  els.remoteCwd.parentElement.classList.toggle('hidden', local);
  document.getElementById('btn-project').classList.toggle('hidden', !local);
  els.profileSelect.disabled = els.remoteCwd.disabled = !profile || switchingProfile;
  for (const kind of ['codex', 'ssh']) {
    const enabled = kind === 'ssh' ? ssh : codex;
    const launch = document.getElementById('btn-' + kind);
    launch.classList.toggle('span2', !(ssh && codex));
    for (const id of ['btn-', 'btn-add-', 'empty-add-']) {
      const button = document.getElementById(id + kind);
      button.classList.toggle('hidden', !enabled);
      button.disabled = switchingProfile;
      button.title = (id === 'btn-' ? '新建工作区' : '新建标签') + ' · ' + kindOf(kind).label + ' · ' + (profile?.name || '');
    }
  }
  els.splitKind.classList.toggle('hidden', !(ssh && codex));
  const key = profile?.id + '/' + focusedTerminalId;
  if (els.splitKind.dataset.focus !== key || !ssh || !codex) {
    els.splitKind.dataset.focus = key;
    els.splitKind.value = preferredKind(state.terminals[focusedTerminalId]);
  }
  for (const dir of ['row', 'col']) {
    const button = document.getElementById('btn-split-' + dir);
    button.disabled = !profile || switchingProfile;
    button.title = (dir === 'row' ? '向右分屏' : '向下分屏') + ' · ' + kindOf(els.splitKind.value).label + ' · ' + (profile?.name || '');
  }
  const focus = state.terminals[focusedTerminalId];
  const target = focus && !focus.spec?.profile_id ? null : profileById(focusedProfileId());
  const upload = document.getElementById('btn-upload');
  upload.title = target?.files_host ? '上传文件到 ' + target.name : '请为当前服务器配置文件服务 Host';
  upload.disabled = !target?.files_host;
  document.getElementById('btn-browser').title = '预览端口 · ' + (target?.name || '本机');
  document.querySelectorAll('.tab-add').forEach((btn) => {
    const kind = preferredKind(state.terminals[btn.dataset.tid]);
    btn.title = '新建 ' + kindOf(kind).label + ' 标签 · ' + (profile?.name || '');
  });
}

function setProfiles(data) {
  const before = selectedProfile();
  const profiles = data.profiles?.length ? data.profiles : [{
    id: 'default', name: '默认服务器', remote_host: data.remote_host,
    files_host: data.files_host, default_remote_cwd: data.default_remote_cwd || '/workspace',
  }];
  const changed = JSON.stringify(profiles) !== JSON.stringify(statusInfo.profiles);
  statusInfo = { ...data, profiles, active_profile: data.active_profile || 'default' };
  const profile = selectedProfile();
  if (changed) {
    renderSidebar();
    document.querySelectorAll('.tab[data-tid]').forEach((tab) => {
      const term = state.terminals[tab.dataset.tid];
      if (term) setTabTitle(tab.querySelector('.tab-title'), term);
    });
    els.profileSelect.replaceChildren();
    for (const p of profiles) {
      const kinds = [p.ssh_target && 'SSH', p.remote_host && 'Codex'].filter(Boolean);
      els.profileSelect.add(new Option(kinds.length ? p.name + ' · ' + kinds.join(' / ') : p.name, p.id));
    }
  }
  els.profileSelect.value = statusInfo.active_profile;
  if (profile && (profile.id !== before?.id || profile.default_remote_cwd !== before?.default_remote_cwd)) {
    els.remoteCwd.value = localStorage.getItem(remoteCwdKey(profile.id)) ?? profile.default_remote_cwd ?? '';
    els.remoteCwd.placeholder = profile.default_remote_cwd || (profile.ssh_target ? 'SSH 主目录' : '远端目录');
  }
  const sshOnly = !profile?.remote_host;
  const host = sshOnly ? profile?.ssh_target : profile.remote_host;
  const label = !host ? '本机已就绪' : sshOnly ? 'SSH · ' + host : host + (data.remote_ok == null ? ' · 检测中…' : data.remote_ok ? ' 在线' : ' 不可达');
  els.remoteStatus.querySelector('.dot').className = 'dot ' + (sshOnly || data.remote_ok == null ? '' : data.remote_ok ? 'ok' : 'bad');
  els.remoteStatus.querySelector('.status-text').textContent = label;
  els.remoteStatus.title = label;
  if (changed || before?.id !== profile?.id) renderTemplateList();
  renderTopbar();
}

async function selectProfile(id) {
  ++statusRequest;
  switchingProfile = true;
  renderRemoteActions();
  try {
    const res = await api('/api/profiles/select', { method: 'POST', body: { profile_id: id } });
    setProfiles({ ...statusInfo, active_profile: res.active_profile, remote_ok: null });
  } catch (e) {
    els.profileSelect.value = statusInfo.active_profile;
    showToast('切换服务器失败：' + e.message, 'error', 5000);
  } finally {
    switchingProfile = false;
    renderRemoteActions();
    refreshStatus();
  }
}

async function refreshStatus() {
  if (switchingProfile) return;
  const request = ++statusRequest;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const res = await fetch('/api/status', { signal: ctrl.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (request !== statusRequest) return;
    setProfiles(data);
    if (Array.isArray(data.shell_profiles) && data.shell_profiles.length) {
      shellProfiles = data.shell_profiles;
    }
    if (data.shell_profile) shellProfileId = data.shell_profile;
    renderShellSelect();
    if (data.version) els.version.textContent = 'v' + data.version;
  } catch (e) {
    if (request !== statusRequest) return;
    els.remoteStatus.querySelector('.dot').className = 'dot warn';
    els.remoteStatus.querySelector('.status-text').textContent = '服务未连接';
  } finally {
    clearTimeout(timer);
  }
}

async function createWorkspace(kind, command) {
  const payload = kind === 'custom' ? { kind, command, shell_profile: currentShellProfile() } : terminalPayload(kind);
  if (!payload) return;
  if (window.Notification && Notification.permission === 'default') {
    try { Notification.requestPermission(); } catch (e) {}
  }
  try {
    const data = await api('/api/workspaces', { method: 'POST', body: payload });
    pendingFocusTerminalId = data.terminal ? data.terminal.id : null;
    await refreshState();
  } catch (e) {
    showToast('创建失败：' + e.message, 'error', 5000);
  }
}

async function wsAction(wid, action, body = {}) {
  try {
    const data = await api(`/api/workspaces/${wid}/${action}`, { method: 'POST', body });
    if (data.terminal && (action === 'terminals' || action === 'split')) pendingFocusTerminalId = data.terminal.id;
    await refreshState();
    return data;
  } catch (e) {
    showToast('操作失败：' + e.message, 'error', 5000);
    return null;
  }
}

async function deleteWorkspace(wid) {
  try {
    await api(`/api/workspaces/${wid}`, { method: 'DELETE' });
    await refreshState();
  } catch (e) {}
}

async function activateWorkspace(wid) {
  if (!wid) return;
  activeWorkspaceId = wid;
  focusedPaneId = null;
  focusedTerminalId = null;
  renderSidebar();
  renderTopbar();
  renderLayout();
  try {
    await api(`/api/workspaces/${wid}/activate`, { method: 'POST', body: {} });
  } catch (e) {}
}

function addTerminalToWorkspace(kind, dir = null) {
  const ws = activeWorkspace();
  if (!ws) return createWorkspace(kind);
  const payload = terminalPayload(kind);
  if (!payload) return;
  const source = state.terminals[focusedTerminalId];
  if (kind === 'shell' && source && ['shell', 'task'].includes(source.kind)) {
    if (source.spec.shell_profile) payload.shell_profile = source.spec.shell_profile;
    if (source.spec.local_cwd) payload.local_cwd = source.spec.local_cwd;
    if (source.spec.wsl_distro) payload.wsl_distro = source.spec.wsl_distro;
  }
  payload.pane_id = ensureActivePane()?.id || null;
  if (dir) payload.dir = dir;
  return wsAction(ws.id, dir ? 'split' : 'terminals', payload);
}

function splitActive(dir, kind = els.splitKind.value) {
  return addTerminalToWorkspace(kind, dir);
}

function closeTab(ws, pane, tid) {
  api(`/api/workspaces/${ws.id}/tabs/${pane.id}/${tid}`, { method: 'DELETE' })
    .then(refreshState)
    .catch(() => {});
}

function closePane(ws, paneId) {
  api(`/api/workspaces/${ws.id}/panes/${paneId}`, { method: 'DELETE' })
    .then(refreshState)
    .catch(() => {});
}


function applySnapshot(snap) {
  state.workspaces = snap.workspaces || [];
  state.terminals = snap.terminals || {};
  state.notifications = snap.notifications || [];
  state.active_workspace = snap.active_workspace || null;
  if (!activeWorkspaceId || !state.workspaces.some((w) => w.id === activeWorkspaceId)) {
    activeWorkspaceId = (state.workspaces.some((w) => w.id === state.active_workspace) && state.active_workspace)
      || (state.workspaces[0] && state.workspaces[0].id) || null;
  }
  if (pendingFocusTerminalId) {
    focusedTerminalId = pendingFocusTerminalId;
    pendingFocusTerminalId = null;
    const ws = state.workspaces.find((w) => {
      for (const lf of iterLeaves(w.layout)) if (lf.tabs.includes(focusedTerminalId)) return true;
      return false;
    });
    if (ws) {
      activeWorkspaceId = ws.id;
      const lf = findLeafByTerminal(ws, focusedTerminalId);
      if (lf) focusedPaneId = lf.id;
    }
  }
  renderAll();
}

function renderAll() {
  renderSidebar();
  renderTopbar();
  renderLayout();
  renderNotifyPanel();
}

function renderSidebar() {
  els.wsList.innerHTML = '';
  els.wsCount.textContent = String(state.workspaces.length);
  for (const ws of state.workspaces) {
    const sum = summaryOfWorkspace(ws);
    const tids = allWorkspaceTerminals(ws);
    const firstKind = tids.length ? ((state.terminals[tids[0]] || {}).kind || 'codex') : 'codex';
    const meta = kindOf(firstKind);
    const item = document.createElement('div');
    item.className = 'ws-item' + (ws.id === activeWorkspaceId ? ' active' : '');
    item.dataset.id = ws.id;

    const icon = document.createElement('span');
    icon.className = 'kind-icon ' + meta.cls;
    icon.innerHTML = iconSvg(meta.icon);

    const info = document.createElement('div');
    info.className = 'info';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = ws.name;
    const sub = document.createElement('div');
    sub.className = 'sub';
    const stDot = document.createElement('span');
    stDot.className = 'state-dot ' + sum.state;
    const stText = document.createElement('span');
    const servers = new Set(tids.map((tid) => state.terminals[tid]?.spec?.profile_id).filter(Boolean));
    const server = servers.size > 1 ? '多台服务器' : profileById([...servers][0])?.name;
    stText.textContent = [sum.label, sum.count > 1 && sum.count, server].filter(Boolean).join(' · ');
    stText.title = stText.textContent;
    sub.appendChild(stDot);
    sub.appendChild(stText);
    info.appendChild(title);
    info.appendChild(sub);

    const closeX = document.createElement('button');
    closeX.className = 'close-x';
    closeX.textContent = '×';
    closeX.title = '关闭工作区';
    closeX.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      if (await confirmDialog('关闭工作区', `关闭「${ws.name}」及其所有终端？`, '关闭工作区')) {
        deleteWorkspace(ws.id);
      }
    });

    item.appendChild(icon);
    item.appendChild(info);
    const unread = unseenWorkspaceNotifications(ws.id);
    if (unread) {
      const badge = document.createElement('span');
      badge.className = 'unread-badge';
      badge.textContent = unread > 9 ? '9+' : String(unread);
      item.appendChild(badge);
    }
    item.appendChild(closeX);
    item.addEventListener('click', () => activateWorkspace(ws.id));
    els.wsList.appendChild(item);
  }
}

function renderTopbar() {
  const ws = activeWorkspace();
  if (!ensureActivePane()) {
    focusedPaneId = null;
    focusedTerminalId = null;
  }
  renderRemoteActions();
  window.studio?.update(ws, state.terminals[focusedTerminalId]);
  els.renameBtn.classList.toggle('hidden', !ws);
  if (!ws) {
    els.activeKind.className = 'kind-icon';
    els.activeKind.innerHTML = '';
    els.activeTitle.textContent = '未选择工作区';
    els.activeSubtitle.textContent = '';
    els.activeState.className = 'state-pill';
    els.activeState.textContent = '';
    document.title = 'cmux-win';
    return;
  }
  const tids = allWorkspaceTerminals(ws);
  const term = state.terminals[focusedTerminalId];
  const meta = kindOf(term?.kind || 'codex');
  els.activeKind.className = 'kind-icon ' + meta.cls;
  els.activeKind.innerHTML = iconSvg(meta.icon);
  els.activeTitle.textContent = ws.name;
  const sum = summaryOfWorkspace(ws);
  const profileId = term?.spec?.profile_id;
  const profileName = profileId && (profileById(profileId)?.name || profileId);
  els.activeSubtitle.textContent = profileName
    ? `${meta.label} · ${profileName} · ${tids.length} 个终端`
    : `${tids.length} 个终端 · ${sum.count ? sum.label : '空工作区'}`;
  els.activeSubtitle.title = els.activeSubtitle.textContent;
  els.activeState.className = 'state-pill ' + (sum.count ? sum.state : 'idle');
  els.activeState.textContent = sum.count ? stateLabel(sum.state) : '空';
  const unread = state.notifications.filter((n) => !seenNotifyIds.has(n.id)).length;
  if (unread) {
    els.notifyBadge.classList.remove('hidden');
    els.notifyBadge.textContent = unread > 9 ? '9+' : String(unread);
  } else {
    els.notifyBadge.classList.add('hidden');
  }
  document.title = ws.name + ' · cmux-win';
}

function pendingTerminal(term) {
  return term && !term.alive && ['paused', 'failed'].includes(term.state);
}

function applyTerminalUpdate(term) {
  const before = state.terminals[term.id];
  state.terminals[term.id] = term;
  renderSidebar();
  renderTopbar();
  const tab = document.querySelector(`.tab[data-tid="${CSS.escape(term.id)}"]`);
  if (!tab) return;
  tab.querySelector('.state-dot').className = 'state-dot ' + term.state;
  if (!tab.classList.contains('active')) return;
  if (pendingTerminal(term) || pendingTerminal(before)) {
    renderLayout();
  } else if (['reconnecting', 'exited'].includes(before?.state) || ['reconnecting', 'exited'].includes(term.state)) {
    renderConnectionStatus(tab.closest('.pane'), term);
    requestAnimationFrame(fitAllViews);
  }
}

function renderConnectionStatus(pane, term) {
  pane.querySelector('.connection-status')?.remove();
  if (!['ssh', 'codex'].includes(term?.kind) || !['reconnecting', 'exited'].includes(term.state)) return;
  const bar = document.createElement('div');
  bar.className = 'connection-status';
  bar.setAttribute('role', 'status');
  const text = document.createElement('span');
  const retrying = term.state === 'reconnecting';
  text.textContent = (retrying ? '正在自动重连…' : '连接已退出') + (term.state_detail ? ' · ' + term.state_detail : '');
  text.title = text.textContent;
  bar.appendChild(text);
  if (!retrying) {
    const restart = document.createElement('button');
    restart.className = 'btn small';
    restart.innerHTML = iconSvg('refresh') + '重新连接';
    restart.addEventListener('click', async () => {
      restart.disabled = true;
      try {
        await api('/api/terminals/' + term.id + '/restart', { method: 'POST' });
        await refreshState();
      } catch (e) {
        showToast('重连失败：' + e.message, 'error', 5000);
        restart.disabled = false;
      }
    });
    bar.appendChild(restart);
  }
  pane.appendChild(bar);
}

function disposeView(tid) {
  const v = views.get(tid);
  if (v) {
    v.dispose();
    views.delete(tid);
  }
}

function ensureView(tid, host) {
  let v = views.get(tid);
  if (!v) {
    v = new TerminalView(tid, host);
    views.set(tid, v);
  } else {
    host.appendChild(v.el);
  }
  return v;
}

function setEmptyState(mode) {
  els.emptyHint.style.display = 'flex';
  const ws = activeWorkspace();
  if (mode === 'workspace' && ws) {
    els.emptyTitle.textContent = '当前工作区为空';
    els.emptySub.textContent = (ws.name || '') + ' · 可从顶部添加终端，或在下方添加到当前工作区';
    els.emptyActions.classList.remove('hidden');
    els.emptyTip.textContent = '左侧「新建独立工作区」会创建新的工作区';
  } else {
    els.emptyTitle.innerHTML = 'cmux<span>win</span>';
    els.emptySub.textContent = 'Windows 本地终端、SSH 和远程 Codex';
    els.emptyActions.classList.add('hidden');
    els.emptyTip.textContent = '从左侧「新建独立工作区」开始 · Ctrl+K 打开命令面板';
  }
}

function renderLayout() {
  const ws = activeWorkspace();
  const visible = new Set();
  els.root.innerHTML = '';
  if (!ws) {
    for (const tid of [...views.keys()]) disposeView(tid);
    setEmptyState('none');
    renderTopbar();
    return;
  }
  const leaves = iterLeaves(ws.layout);
  if (!leaves.length) {
    for (const tid of [...views.keys()]) disposeView(tid);
    setEmptyState('workspace');
    return;
  }
  els.emptyHint.style.display = 'none';
  ensureActivePane();
  const frag = document.createDocumentFragment();
  frag.appendChild(renderNode(ws, ws.layout, visible));
  els.root.appendChild(frag);
  for (const tid of [...views.keys()]) {
    if (!visible.has(tid)) disposeView(tid);
  }
  requestAnimationFrame(() => {
    els.root.querySelectorAll('.tab.active').forEach((tab) => tab.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
    fitAllViews();
    const target = focusedTerminalId && views.get(focusedTerminalId);
    if (target && !document.querySelector('dialog[open], .modal-backdrop:not(.hidden)') &&
        !document.activeElement.matches('input, select')) target.focus();
  });
}

function renderNode(ws, node, visible) {
  if (node.type === 'leaf') return renderLeaf(ws, node, visible);
  const wrap = document.createElement('div');
  wrap.className = 'split dir-' + (node.dir === 'col' ? 'col' : 'row');
  const ratio = typeof node.ratio === 'number' ? node.ratio : 0.5;
  const childA = document.createElement('div');
  childA.className = 'split-child';
  childA.style.flex = `${ratio} 1 0%`;
  childA.appendChild(renderNode(ws, node.a, visible));
  const divider = document.createElement('div');
  divider.className = 'split-divider';
  const childB = document.createElement('div');
  childB.className = 'split-child';
  childB.style.flex = `${1 - ratio} 1 0%`;
  childB.appendChild(renderNode(ws, node.b, visible));
  attachDividerDrag(divider, wrap, childA, childB, node, ws);
  wrap.appendChild(childA);
  wrap.appendChild(divider);
  wrap.appendChild(childB);
  return wrap;
}

function attachDividerDrag(divider, container, childA, childB, node, ws) {
  divider.addEventListener('mousedown', (ev) => {
    ev.preventDefault();
    divider.classList.add('dragging');
    const isRow = (node.dir !== 'col');
    const rect = container.getBoundingClientRect();
    let latest = node.ratio || 0.5;
    const onMove = (e) => {
      const raw = isRow ? (e.clientX - rect.left) / rect.width : (e.clientY - rect.top) / rect.height;
      latest = Math.max(0.1, Math.min(0.9, raw));
      childA.style.flex = `${latest} 1 0%`;
      childB.style.flex = `${1 - latest} 1 0%`;
      fitAllViews();
    };
    const onUp = () => {
      divider.classList.remove('dragging');
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      node.ratio = latest;
      wsAction(ws.id, 'ratio', { split_id: node.id, ratio: latest });
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  });
}

function renderPendingTerminal(host, term) {
  const custom = term.kind === 'custom';
  const panel = document.createElement('div');
  panel.className = 'pane-empty pending-terminal';
  const message = document.createElement('span');
  message.textContent = term.state === 'paused' ? '已恢复标签，尚未执行命令' : '终端启动失败';
  panel.appendChild(message);
  if (term.state_detail) {
    const detail = document.createElement('span');
    detail.textContent = term.state_detail;
    panel.appendChild(detail);
  }
  const button = document.createElement('button');
  button.className = 'btn primary';
  button.textContent = term.kind === 'task' ? '在任务中查看' : custom ? '查看并运行' : '重试启动';
  button.addEventListener('click', async () => {
    if (term.kind === 'task') return window.workspaceTasks.open({id: term.spec.task_id});
    if (custom && !await confirmDialog('运行保存的命令？', term.spec.command, '运行命令')) return;
    button.disabled = true;
    try {
      await api('/api/terminals/' + term.id + '/start', { method: 'POST' });
      await refreshState();
    } catch (e) {
      showToast(e.message, 'error', 5000);
      button.disabled = false;
    }
  });
  panel.appendChild(button);
  host.appendChild(panel);
}

function setTabTitle(title, term) {
  const id = term.spec?.profile_id;
  const server = profileById(id)?.name;
  title.textContent = server && id !== 'default' ? server + ' · ' + term.title : term.title;
  title.title = [server, term.title, term.subtitle].filter(Boolean).join(' · ');
}

function renderLeaf(ws, leaf, visible) {
  const pane = document.createElement('div');
  pane.className = 'pane';
  pane.dataset.pane = leaf.id;
  const activeTid = leaf.tabs[leaf.active] !== undefined ? leaf.tabs[leaf.active] : leaf.tabs[0];
  const tabbar = document.createElement('div');
  tabbar.className = 'tabbar';
  for (const tid of leaf.tabs) {
    const t = state.terminals[tid] || { title: tid, kind: 'custom', state: 'exited', alive: false };
    const meta = kindOf(t.kind);
    const tabEl = document.createElement('div');
    tabEl.className = 'tab' + (tid === activeTid ? ' active' : '');
    tabEl.dataset.tid = tid;
    const icon = document.createElement('span');
    icon.className = 'kind-icon ' + meta.cls;
    icon.innerHTML = iconSvg(meta.icon);
    const title = document.createElement('span');
    title.className = 'tab-title';
    setTabTitle(title, t);
    const dot = document.createElement('span');
    dot.className = 'state-dot ' + (t.state || 'exited');
    const closeBtn = document.createElement('button');
    closeBtn.className = 'tab-close';
    closeBtn.textContent = '×';
    closeBtn.title = '关闭标签';
    closeBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeTab(ws, leaf, tid);
    });
    tabEl.appendChild(icon);
    tabEl.appendChild(title);
    tabEl.appendChild(dot);
    tabEl.appendChild(closeBtn);
    tabEl.addEventListener('click', () => {
      focusedPaneId = leaf.id;
      focusedTerminalId = tid;
      if (tid !== activeTid) {
        wsAction(ws.id, 'active_tab', { pane_id: leaf.id, terminal_id: tid });
      } else {
        renderTopbar();
        views.get(tid)?.focus();
      }
    });
    tabbar.appendChild(tabEl);
  }
  const addBtn = document.createElement('button');
  addBtn.className = 'tab-add';
  addBtn.textContent = '+';
  addBtn.dataset.tid = activeTid || '';
  addBtn.title = '新建 ' + kindOf(preferredKind(state.terminals[activeTid])).label + ' 标签 · ' + (selectedProfile()?.name || '');
  addBtn.addEventListener('click', () => {
    focusedPaneId = leaf.id;
    addTerminalToWorkspace(preferredKind(state.terminals[activeTid]));
  });
  tabbar.appendChild(addBtn);
  pane.appendChild(tabbar);

  const host = document.createElement('div');
  host.className = 'term-host';
  const focusPane = () => {
    if (focusedPaneId === leaf.id) return;
    focusedPaneId = leaf.id;
    focusedTerminalId = activeTid;
    renderTopbar();
  };
  host.addEventListener('mousedown', focusPane);
  host.addEventListener('focusin', focusPane);
  const active = state.terminals[activeTid];
  if (pendingTerminal(active)) {
    renderPendingTerminal(host, active);
  } else if (activeTid) {
    visible.add(activeTid);
    ensureView(activeTid, host);
  } else {
    const empty = document.createElement('div');
    empty.className = 'pane-empty';
    empty.textContent = '空面板';
    host.appendChild(empty);
  }
  pane.appendChild(host);
  renderConnectionStatus(pane, active);
  return pane;
}


function markNotificationSeen(id) {
  seenNotifyIds.add(id);
  saveSeenNotify();
}

function renderNotifyPanel() {
  const items = [...state.notifications].reverse();
  els.notifyList.innerHTML = '';
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'notify-empty';
    empty.textContent = '暂无通知';
    els.notifyList.appendChild(empty);
    return;
  }
  for (const n of items) {
    const item = document.createElement('button');
    item.className = 'notify-item';
    const dot = document.createElement('span');
    dot.className = 'state-dot ' + (n.state || 'idle');
    const body = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'n-title';
    title.textContent = n.state === 'notify' ? (n.title && n.detail ? n.title + ' · ' + n.detail : (n.detail || n.title)) : n.title;
    const sub = document.createElement('div');
    sub.className = 'n-sub';
    const t = formatTime(n.ts);
    sub.textContent = `${n.workspace_name || ''} · ${stateLabel(n.state)} · ${t}`;
    body.appendChild(title);
    body.appendChild(sub);
    item.appendChild(dot);
    item.appendChild(body);
    item.addEventListener('click', () => {
      markNotificationSeen(n.id);
      focusTerminal(n.terminal_id, n.workspace_id);
      renderNotifyPanel();
      renderSidebar();
      renderTopbar();
    });
    els.notifyList.appendChild(item);
  }
}

function showBrowserNotification(n) {
  if (window.pywebview?.api?.notify) {
    window.pywebview.api.notify(n.workspace_name || 'cmux-win', n.title || '终端通知').catch(() => {});
  }
  if (!window.Notification || Notification.permission !== 'granted') return;
  const title = n.state === 'blocked'
    ? 'Codex 等待你的操作'
    : n.state === 'done'
      ? 'Codex 已完成任务'
      : (n.title || '终端通知');
  const body = n.state === 'blocked' || n.state === 'done'
    ? `${n.workspace_name} · ${n.title}`
    : [n.workspace_name, n.detail || n.title].filter(Boolean).join(' · ');
  try {
    const notif = new Notification(title, { body, tag: 'cmux-win-' + n.id });
    notif.onclick = () => {
      window.focus();
      markNotificationSeen(n.id);
      focusTerminal(n.terminal_id, n.workspace_id);
    };
  } catch (e) {}
}

async function focusTerminal(tid, wid) {
  if (!tid) return;
  let ws = state.workspaces.find((w) => w.id === wid);
  let lf = ws ? findLeafByTerminal(ws, tid) : null;
  if (!lf) {
    for (const w of state.workspaces) {
      const f = findLeafByTerminal(w, tid);
      if (f) { ws = w; lf = f; break; }
    }
  }
  if (!ws || !lf) return;
  focusedPaneId = lf.id;
  focusedTerminalId = tid;
  if (activeWorkspaceId !== ws.id) {
    activeWorkspaceId = ws.id;
    try { await api(`/api/workspaces/${ws.id}/activate`, { method: 'POST', body: {} }); } catch (e) {}
  }
  if (lf.tabs[lf.active] !== tid) {
    try {
      await api(`/api/workspaces/${ws.id}/active_tab`, { method: 'POST', body: { pane_id: lf.id, terminal_id: tid } });
    } catch (e) {}
  }
  await refreshState();
  const v = views.get(tid);
  if (v) setTimeout(() => v.focus(), 60);
}


let browserCurrentUrl = '';

function toggleBrowser(force) {
  if (!els.browserPanel) return;
  const show = force === undefined ? els.browserPanel.classList.contains('hidden') : force;
  els.browserPanel.classList.toggle('hidden', !show);
  els.workspaceArea.classList.toggle('browser-open', show);
  if (show) {
    setTimeout(() => { fitAllViews(); try { els.browserUrl.focus(); } catch (e) {} }, 40);
  } else {
    setTimeout(() => fitAllViews(), 40);
  }
}

async function browserNavigate(rawInput) {
  let raw = (rawInput || '').trim();
  if (!raw) return;
  els.browserUrl.value = raw;
  let port = null;
  let path = '/';
  if (/^\d+$/.test(raw)) {
    port = Number(raw);
  } else {
    const m = raw.match(/^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::(\d+))?(\/.*)?$/i);
    if (m) {
      port = Number(m[1] || (/^https:/i.test(raw) ? 443 : 80));
      path = m[2] || '/';
    }
  }
  try {
    let target;
    if (port) {
      const term = state.terminals[focusedTerminalId];
      const profile_id = term ? term.spec?.profile_id : focusedProfileId();
      const profile = profileById(profile_id);
      const scheme = /^https:/i.test(raw) ? 'https:' : 'http:';
      if (!profile_id || (!profile?.ssh_target && !profile?.remote_host)) {
        target = `${scheme}//localhost:${port}${path}`;
        document.getElementById('browser-target').textContent = '正在预览本机 · localhost:' + port;
      } else {
        const data = await api('/api/port-forward', { method: 'POST', body: { port, profile_id } });
        target = `${scheme}//127.0.0.1:${data.local_port}${path}`;
        document.getElementById('browser-target').textContent = '正在预览 ' + profile.name + ' · localhost:' + port;
      }
    } else {
      target = /^https?:\/\//i.test(raw) ? raw : 'http://' + raw;
    }
    document.getElementById('browser-target').classList.toggle('hidden', !port);
    browserCurrentUrl = target;
    els.browserEmpty.classList.add('hidden');
    els.browserFrame.src = target;
  } catch (e) {
    showToast('打开失败：' + e.message, 'error', 5000);
  }
}

function browserOpenExternal() {
  let url = browserCurrentUrl || (els.browserUrl.value || '').trim();
  if (!url) return;
  if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
  if (window.pywebview && window.pywebview.api && window.pywebview.api.open_external) {
    window.pywebview.api.open_external(url);
  } else {
    window.open(url, '_blank');
  }
}

function initBrowser() {
  const btn = document.getElementById('btn-browser');
  if (btn) btn.addEventListener('click', () => toggleBrowser());
  const close = document.getElementById('browser-close');
  if (close) close.addEventListener('click', () => toggleBrowser(false));
  const go = document.getElementById('browser-go');
  if (go) go.addEventListener('click', () => browserNavigate(els.browserUrl.value));
  const refresh = document.getElementById('browser-refresh');
  if (refresh) {
    refresh.addEventListener('click', () => {
      if (browserCurrentUrl) els.browserFrame.src = browserCurrentUrl;
      else browserNavigate(els.browserUrl.value);
    });
  }
  const external = document.getElementById('browser-external');
  if (external) external.addEventListener('click', browserOpenExternal);
  if (els.browserUrl) {
    els.browserUrl.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        browserNavigate(els.browserUrl.value);
      }
    });
  }
}

let dialogResolver = null;

function closeDialog(result) {
  const resolve = dialogResolver;
  dialogResolver = null;
  if (els.modalDialog) els.modalDialog.classList.add('hidden');
  if (resolve) resolve(result);
}

function showDialog(opts) {
  const o = opts || {};
  if (dialogResolver) closeDialog(null);
  return new Promise((resolve) => {
    dialogResolver = resolve;
    els.dialogTitle.textContent = o.title || '';
    els.dialogDesc.textContent = o.description || '';
    els.dialogDesc.classList.toggle('hidden', !o.description);
    els.dialogFields.innerHTML = '';
    const fields = o.fields || [];
    for (const f of fields) {
      const wrap = document.createElement('label');
      wrap.className = 'dialog-field';
      const lab = document.createElement('span');
      lab.textContent = f.label || '';
      const input = document.createElement('input');
      input.className = 'modal-input';
      input.dataset.field = f.name || 'value';
      if (f.optional) input.dataset.optional = '1';
      input.value = f.value || '';
      input.placeholder = f.placeholder || '';
      input.addEventListener('input', () => input.classList.remove('invalid'));
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          els.dialogConfirm.click();
        }
      });
      wrap.appendChild(lab);
      wrap.appendChild(input);
      els.dialogFields.appendChild(wrap);
    }
    els.dialogFields.classList.toggle('hidden', !fields.length);
    els.dialogConfirm.textContent = o.confirmText || '确定';
    els.dialogConfirm.className = 'btn ' + (o.danger ? 'danger' : 'primary');
    els.dialogCancel.textContent = o.cancelText === undefined ? '取消' : o.cancelText;
    els.dialogCancel.classList.toggle('hidden', o.cancelText === null);
    els.modalDialog.classList.remove('hidden');
    const first = els.dialogFields.querySelector('input');
    if (first) setTimeout(() => { first.focus(); first.select(); }, 30);
  });
}

async function promptDialog(title, label, value, confirmText, required = true) {
  const res = await showDialog({
    title,
    fields: [{ name: 'value', label, value: value || '', placeholder: label }],
    confirmText: confirmText || '确定',
  });
  if (!res) return null;
  const v = (res.value || '').trim();
  if (required && !v) return null;
  return v;
}

function confirmDialog(title, description, confirmText, danger = true) {
  return showDialog({
    title,
    description,
    fields: [],
    confirmText: confirmText || '确定',
    danger,
  }).then((res) => !!res);
}

function openModal(el) {
  el.classList.remove('hidden');
  const input = el.querySelector('input');
  if (input) setTimeout(() => { input.focus(); input.select(); }, 20);
}

function closeModal(el) {
  el.classList.add('hidden');
}

let editableProfiles = [];

function fillProfile(id) {
  const p = editableProfiles.find((item) => item.id === id);
  els.profileDelete.classList.toggle('hidden', !p);
  els.profileError.classList.add('hidden');
  els.profileForm.reset();
  els.profileEdit.value = p?.id || '';
  if (p) {
    for (const input of els.profileForm.querySelectorAll('input')) {
      const value = p[input.name];
      if (value == null || (input.name === 'ssh_port' && !value)) continue;
      if (input.type === 'checkbox') input.checked = value;
      else input.value = value;
    }
  }
  document.getElementById('profile-advanced').open = !!(p?.remote_host || p?.files_host);
  els.profileForm.querySelector('.profile-fields').scrollTop = 0;
  els.profileForm.elements.name.focus();
}

async function openProfiles() {
  try {
    const data = await api('/api/config');
    editableProfiles = data.config.profiles || [];
    els.profileEdit.replaceChildren();
    for (const p of editableProfiles) els.profileEdit.add(new Option(p.name, p.id));
    els.profileEdit.add(new Option('新服务器', ''));
    openModal(els.modalProfiles);
    fillProfile(data.config.active_profile);
  } catch (e) {
    showToast('读取服务器失败：' + e.message, 'error');
  }
}

async function saveProfile(remove = false) {
  const form = els.profileForm;
  const id = els.profileEdit.value;
  const old = editableProfiles.find((p) => p.id === id);
  let profiles;
  let active_profile;
  els.profileError.classList.add('hidden');
  try {
    if (remove) {
      if (!old || !await confirmDialog('删除服务器', `确定要删除「${old.name}」的连接设置？`, '删除服务器')) return;
      profiles = editableProfiles.filter((p) => p.id !== id);
      active_profile = statusInfo.active_profile === id ? 'default' : statusInfo.active_profile;
    } else {
      const advanced = document.getElementById('profile-advanced');
      if (advanced.querySelector(':invalid')) advanced.open = true;
      if (!form.reportValidity()) return;
      const p = Object.fromEntries([...new FormData(form)].map(([k, v]) => [k, v.trim()]));
      if (!p.name) throw new Error('请输入服务器名称');
      if (!p.ssh_target && !p.remote_host) throw new Error('请输入 SSH 目标或 Codex 主机');
      if (p.remote_host && !p.token_file) {
        advanced.open = true;
        form.elements.token_file.focus();
        throw new Error('请填写本机令牌文件路径');
      }
      p.ssh_port = Number(p.ssh_port || 0);
      p.tmux = form.elements.tmux.checked;
      p.integration = form.elements.integration.checked;
      p.remote_port = Number(p.remote_port || 443);
      p.remote_ingress_host ||= p.remote_host;
      p.upload_dir ||= '/tmp/cmux-uploads';
      p.tls = form.elements.tls.checked;
      p.id = id || 'srv-' + crypto.getRandomValues(new Uint32Array(2)).join('-');
      profiles = old ? editableProfiles.map((item) => item.id === id ? p : item) : [...editableProfiles, p];
      active_profile = p.id;
    }
    form.querySelectorAll('button').forEach((button) => { button.disabled = true; });
    await api('/api/config', { method: 'POST', body: { profiles, active_profile } });
    if (remove || (old && old.default_remote_cwd !== form.elements.default_remote_cwd.value.trim())) {
      localStorage.removeItem(remoteCwdKey(id));
    }
    await refreshStatus();
    closeModal(els.modalProfiles);
    showToast(remove ? '已删除服务器' : '已保存并选用服务器', 'ok');
  } catch (e) {
    els.profileError.textContent = e.message;
    els.profileError.classList.remove('hidden');
  } finally {
    form.querySelectorAll('button').forEach((button) => { button.disabled = false; });
  }
}

function initProfiles() {
  els.profileSelect.addEventListener('change', () => selectProfile(els.profileSelect.value));
  els.splitKind.addEventListener('change', renderRemoteActions);
  document.getElementById('btn-profiles').addEventListener('click', openProfiles);
  document.getElementById('profile-new').addEventListener('click', () => fillProfile(''));
  els.profileEdit.addEventListener('change', () => fillProfile(els.profileEdit.value));
  els.profileDelete.addEventListener('click', () => saveProfile(true));
  els.profileForm.addEventListener('submit', (event) => {
    event.preventDefault();
    saveProfile();
  });
}

async function openConfigModal() {
  try {
    configPayloadData = await api('/api/config');
    renderConfigForm(configPayloadData);
    showConfigMsg('', null);
    openModal(els.modalConfig);
    if (configPayloadData.restart_required) {
      showConfigMsg(`配置已修改，${configPayloadData.restart_fields.join('、')} 需重启服务后生效。`, 'warn');
    }
  } catch (e) {
    showToast('读取配置失败：' + e.message, 'error', 5000);
  }
}

function renderConfigForm(payload) {
  const cfg = payload.config || {};
  els.configForm.innerHTML = '';
  const profiles = payload.shell_profiles || shellProfiles || [];
  for (const f of CONFIG_FIELDS) {
    const row = document.createElement('div');
    row.className = 'config-row';
    const keyBox = document.createElement('div');
    keyBox.className = 'config-key';
    const lab = document.createElement('span');
    lab.textContent = f.label;
    keyBox.appendChild(lab);
    if (f.hint) {
      const small = document.createElement('small');
      small.textContent = f.hint;
      keyBox.appendChild(small);
    }
    row.appendChild(keyBox);
    if (f.type === 'select') {
      const sel = document.createElement('select');
      sel.className = 'config-input';
      sel.dataset.key = f.key;
      const opts = f.key === 'shell_profile'
        ? (profiles.length ? profiles : [{ id: 'powershell', label: 'PowerShell' }])
        : [];
      for (const o of opts) {
        if (o.available === false) continue;
        const opt = document.createElement('option');
        opt.value = o.id;
        opt.textContent = o.label || o.id;
        sel.appendChild(opt);
      }
      sel.value = cfg[f.key] !== undefined ? cfg[f.key] : (opts[0] ? opts[0].id : '');
      row.appendChild(sel);
    } else if (f.type === 'checkbox') {
      const wrap = document.createElement('label');
      wrap.className = 'config-check';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.dataset.key = f.key;
      cb.checked = !!cfg[f.key];
      const txt = document.createElement('span');
      txt.textContent = cb.checked ? '开启' : '关闭';
      cb.addEventListener('change', () => { txt.textContent = cb.checked ? '开启' : '关闭'; });
      wrap.appendChild(cb);
      wrap.appendChild(txt);
      row.appendChild(wrap);
    } else {
      const input = document.createElement('input');
      input.className = 'config-input';
      input.dataset.key = f.key;
      input.type = f.type;
      input.value = cfg[f.key] !== undefined ? cfg[f.key] : '';
      row.appendChild(input);
    }
    els.configForm.appendChild(row);
  }
  els.configFilePath.textContent = '配置文件: ' + (payload.config_file || '');
}

function collectConfigForm() {
  const out = {};
  for (const f of CONFIG_FIELDS) {
    const input = els.configForm.querySelector(`[data-key="${f.key}"]`);
    if (!input) continue;
    if (f.type === 'checkbox') out[f.key] = !!input.checked;
    else if (f.type === 'number') out[f.key] = Number(input.value);
    else out[f.key] = input.value.trim();
  }
  return out;
}

function showConfigMsg(text, kind) {
  if (!text) {
    els.configMsg.classList.add('hidden');
    els.configMsg.textContent = '';
    return;
  }
  els.configMsg.className = 'config-msg ' + kind;
  els.configMsg.textContent = text;
  els.configMsg.classList.remove('hidden');
}

async function saveConfigForm(restart) {
  const body = collectConfigForm();
  for (const key of ['port', 'proxy_port', 'remote_port']) {
    const v = body[key];
    if (!Number.isInteger(v) || v < 1 || v > 65535) {
      showConfigMsg('端口必须是 1-65535 的整数', 'error');
      return;
    }
  }
  try {
    const res = await api('/api/config', { method: 'POST', body });
    if (configPayloadData.config.default_remote_cwd !== res.config.default_remote_cwd) {
      localStorage.removeItem(remoteCwdKey('default'));
    }
    configPayloadData = res;
    if (res.shell_profiles) shellProfiles = res.shell_profiles;
    if (res.config && res.config.shell_profile) {
      shellProfileId = res.config.shell_profile;
      localStorage.setItem('cmux-win:shell-profile', shellProfileId);
    }
    renderShellSelect();
    renderConfigForm(res);
    await refreshStatus();
    if (res.restart_required) {
      showConfigMsg(`已保存。${res.restart_fields.join('、')} 需重启服务后生效。`, 'warn');
    } else {
      showConfigMsg('配置已保存并生效。', 'ok');
    }
    if (restart) {
      try { await api('/api/restart', { method: 'POST', body: {} }); } catch (e) {}
      if (res.restart_required) {
        showConfigMsg('服务正在重启（端口已变更，请重新运行 cmux-win 打开新窗口）…', 'warn');
      } else {
        showConfigMsg('服务正在重启，页面会自动刷新…', 'ok');
        setTimeout(() => location.reload(), 2800);
      }
    }
  } catch (e) {
    showConfigMsg('保存失败: ' + e.message, 'error');
  }
}

function buildPaletteActions() {
  const profile = selectedProfile();
  const actions = [];
  for (const kind of ['codex', 'ssh']) {
    if (kind === 'ssh' ? !profile?.ssh_target : !profile?.remote_host) continue;
    const label = kind === 'ssh' ? 'SSH' : '远程 Codex';
    const shortcut = (key) => els.splitKind.value === kind ? 'Ctrl+Shift+' + key : profile.name;
    actions.push(
      { label: `新建${label} 工作区`, hint: shortcut('T'), run: () => createWorkspace(kind) },
      { label: `在当前面板新建${label} 标签`, hint: profile.name, run: () => addTerminalToWorkspace(kind) },
      { label: `向右分屏（${label}）`, hint: shortcut('D'), run: () => splitActive('row', kind) },
      { label: `向下分屏（${label}）`, hint: shortcut('E'), run: () => splitActive('col', kind) },
    );
  }
  actions.push(
    { label: '管理服务器', hint: 'SSH / Codex', run: openProfiles },
    { label: '新建本地终端工作区', hint: shellLabel(currentShellProfile()), run: () => createWorkspace('shell') },
    { label: '新建自定义命令工作区', hint: shellLabel(currentShellProfile()), run: () => { openModal(els.modalCustom); } },
    { label: '在当前面板新建本地终端标签', hint: shellLabel(currentShellProfile()), run: () => addTerminalToWorkspace('shell') },
    {
      label: '关闭当前标签',
      hint: '当前终端',
      run: () => {
        const ws = activeWorkspace();
        const pane = ensureActivePane();
        if (ws && pane && focusedTerminalId && pane.tabs.includes(focusedTerminalId)) closeTab(ws, pane, focusedTerminalId);
      },
    },
    {
      label: '关闭当前面板',
      hint: '连同其中所有标签',
      run: () => {
        const ws = activeWorkspace();
        const pane = ensureActivePane();
        if (ws && pane) closePane(ws, pane.id);
      },
    },
    {
      label: '重命名当前工作区',
      hint: '✎',
      run: async () => {
        const ws = activeWorkspace();
        if (!ws) return;
        const name = await promptDialog('重命名工作区', '工作区名称', ws.name, '重命名');
        if (name) wsAction(ws.id, 'rename', { name });
      },
    },
    { label: '打开通知面板', hint: '🔔', run: () => toggleNotifyPanel(true) },
    { label: '内置浏览器 / 远端端口预览', hint: 'localhost:端口', run: () => toggleBrowser(true) },
    {
      label: '关闭当前工作区',
      hint: '连同其中所有终端',
      run: async () => {
        const ws = activeWorkspace();
        if (!ws) return;
        if (await confirmDialog('关闭工作区', `关闭「${ws.name}」及其所有终端？`, '关闭工作区')) {
          deleteWorkspace(ws.id);
        }
      },
    },
    { label: '配置信息', hint: '⚙', run: () => openConfigModal() },
    { label: '切换主题（深色 / 浅色）', hint: '外观', run: () => toggleTheme() },
    { label: '折叠 / 展开侧栏', hint: 'Ctrl+Shift+B', run: () => toggleSidebar() },
  );
  for (const tpl of availableTemplates()) {
    actions.push({
      label: `模板：${tpl.name || tpl.id}`,
      hint: tpl.description || '新建工作区',
      run: () => useTemplate(tpl.id),
    });
  }
  actions.push({
    label: '将当前工作区保存为模板…',
    hint: '自定义布局',
    run: () => saveWorkspaceAsTemplate(),
  });
  for (const ws of state.workspaces) {
    actions.push({
      label: `切换到工作区：${ws.name}`,
      hint: summaryOfWorkspace(ws).label,
      run: () => activateWorkspace(ws.id),
    });
    for (const lf of iterLeaves(ws.layout)) {
      for (const tid of lf.tabs) {
        const t = state.terminals[tid] || {};
        actions.push({
          label: `切换到终端：${ws.name} › ${t.title || tid}`,
          hint: stateLabel(t.state || 'exited'),
          run: () => focusTerminal(tid, ws.id),
        });
      }
    }
  }
  actions.unshift(...(window.studio?.actions || []));
  return actions;
}

function renderPalette() {
  const q = (els.paletteInput.value || '').trim().toLowerCase();
  paletteActions = buildPaletteActions().filter((a) =>
    !q || a.label.toLowerCase().includes(q) || (a.hint || '').toLowerCase().includes(q)
  );
  paletteIndex = 0;
  drawPaletteList();
}

function drawPaletteList() {
  els.paletteList.innerHTML = '';
  if (!paletteActions.length) {
    const empty = document.createElement('div');
    empty.className = 'palette-empty';
    empty.textContent = '没有匹配的命令';
    els.paletteList.appendChild(empty);
    return;
  }
  paletteActions.forEach((a, idx) => {
    const item = document.createElement('button');
    item.className = 'palette-item' + (idx === paletteIndex ? ' selected' : '');
    const label = document.createElement('span');
    label.textContent = a.label;
    const hint = document.createElement('span');
    hint.className = 'hint';
    hint.textContent = a.hint || '';
    item.appendChild(label);
    item.appendChild(hint);
    item.addEventListener('mousemove', () => { paletteIndex = idx; drawPaletteList(); });
    item.addEventListener('click', () => runPaletteItem(idx));
    els.paletteList.appendChild(item);
  });
}

function runPaletteItem(idx) {
  const action = paletteActions[idx];
  closeModal(els.modalPalette);
  if (action) setTimeout(() => action.run(), 0);
}

function openPalette() {
  els.paletteInput.value = '';
  renderPalette();
  openModal(els.modalPalette);
}

function toggleNotifyPanel(force) {
  const show = force === undefined ? els.notifyPanel.classList.contains('hidden') : force;
  if (show) {
    els.notifyPanel.classList.remove('hidden');
    renderNotifyPanel();
    let changed = false;
    for (const n of state.notifications) {
      if (!seenNotifyIds.has(n.id)) { seenNotifyIds.add(n.id); changed = true; }
    }
    if (changed) saveSeenNotify();
    renderSidebar();
    renderTopbar();
  } else {
    els.notifyPanel.classList.add('hidden');
  }
}


function connectStateWs() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const sock = new WebSocket(`${proto}//${location.host}/ws/state`);
  stateWs = sock;
  sock.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (msg.type === 'wake') {
      refreshStatus();
      refreshState();
      return;
    }
    if (msg.type === 'state') {
      applySnapshot(msg.state);
      return;
    }
    if (msg.type === 'terminal') {
      if (msg.terminal) applyTerminalUpdate(msg.terminal);
      return;
    }
    if (msg.type === 'notify') {
      const n = msg.notification;
      if (!n) return;
      state.notifications.push(n);
      if (state.notifications.length > 80) state.notifications.splice(0, state.notifications.length - 80);
      const isVisible = !document.hidden && n.workspace_id === activeWorkspaceId && n.terminal_id === focusedTerminalId;
      if (!isVisible) showBrowserNotification(n);
      renderSidebar();
      renderTopbar();
      renderNotifyPanel();
      return;
    }
    if (msg.type === 'notifications') {
      state.notifications = msg.notifications || [];
      renderSidebar();
      renderTopbar();
      renderNotifyPanel();
      return;
    }
    if (msg.type === 'active_workspace') {
      if (msg.id && state.workspaces.some((w) => w.id === msg.id)) {
        activeWorkspaceId = msg.id;
        focusedPaneId = null;
        focusedTerminalId = null;
        renderSidebar();
        renderTopbar();
        renderLayout();
      }
    }
  };
  sock.onclose = () => {
    if (stateWs === sock) stateWs = null;
    setTimeout(connectStateWs, 1500);
  };
}


async function refreshTemplates() {
  try {
    const data = await api('/api/templates');
    templatesCache = data.templates || [];
  } catch (e) {
    templatesCache = [];
  }
  renderTemplateList();
}

function availableTemplates() {
  return templatesCache.filter(tpl => tpl.id !== 'codex-shell' || selectedProfile()?.remote_host);
}

function renderTemplateList() {
  if (!els.templateList) return;
  els.templateList.innerHTML = '';
  if (!availableTemplates().length) {
    if (els.templateSection) els.templateSection.classList.add('hidden');
    return;
  }
  if (els.templateSection) els.templateSection.classList.remove('hidden');
  if (els.templateCount) els.templateCount.textContent = String(availableTemplates().length);
  for (const tpl of availableTemplates()) {
    const item = document.createElement('button');
    item.className = 'tpl-item';
    item.title = tpl.description || tpl.name;
    const icon = document.createElement('span');
    icon.className = 'tpl-icon';
    icon.innerHTML = iconSvg(tpl.icon || 'zap');
    const info = document.createElement('div');
    info.className = 'tpl-info';
    const name = document.createElement('div');
    name.className = 'tpl-name';
    name.textContent = tpl.name || tpl.id;
    const desc = document.createElement('div');
    desc.className = 'tpl-desc';
    desc.textContent = tpl.description || '一键新建工作区';
    info.appendChild(name);
    info.appendChild(desc);
    item.appendChild(icon);
    item.appendChild(info);
    item.addEventListener('click', () => useTemplate(tpl.id));
    els.templateList.appendChild(item);
  }
}

async function useTemplate(id) {
  const options = remoteOptions();
  if (!options) return;
  try {
    const data = await api('/api/workspaces/from-template', {
      method: 'POST',
      body: { id, ...options },
    });
    pendingFocusTerminalId = data.terminal_id || null;
    await refreshState();
  } catch (e) {
    showToast('模板创建失败：' + e.message, 'error', 5000);
  }
}

async function saveWorkspaceAsTemplate() {
  const ws = activeWorkspace();
  if (!ws) {
    showToast('请先选中一个工作区', 'info');
    return;
  }
  const res = await showDialog({
    title: '保存为模板',
    description: '把当前工作区的分屏、标签和终端配置保存成模板',
    fields: [
      { name: 'name', label: '模板名称', value: ws.name, placeholder: '模板名称' },
      { name: 'description', label: '描述（可选）', value: '', placeholder: '一句话说明这个模板', optional: true },
    ],
    confirmText: '保存模板',
  });
  if (!res) return;
  const name = (res.name || '').trim();
  if (!name) return;
  const description = (res.description || '').trim();
  try {
    await api('/api/templates/from-workspace', {
      method: 'POST',
      body: { workspace_id: ws.id, name, description },
    });
    await refreshTemplates();
    showToast('已保存模板：' + name, 'ok', 3000);
  } catch (e) {
    showToast('保存模板失败：' + e.message, 'error', 5000);
  }
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('cmux-win:theme', theme);
  const use = els.btnTheme.querySelector('use');
  if (use) use.setAttribute('href', theme === 'light' ? '#i-moon' : '#i-sun');
  els.btnTheme.title = theme === 'light' ? '切换深色主题' : '切换浅色主题';
  for (const v of views.values()) {
    try { v.term.options.theme = themeFor(); } catch (e) {}
  }
}

function toggleTheme() {
  applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
}

function setSidebarCollapsed(collapsed) {
  els.app.classList.toggle('sidebar-collapsed', collapsed);
  localStorage.setItem('cmux-win:sidebar-collapsed', collapsed ? '1' : '0');
  setTimeout(fitAllViews, 30);
}

function toggleSidebar() {
  setSidebarCollapsed(!els.app.classList.contains('sidebar-collapsed'));
}

function setMaxIcon(maximized) {
  const btn = document.getElementById('win-max');
  if (!btn) return;
  const use = btn.querySelector('use');
  if (use) use.setAttribute('href', maximized ? '#i-win-restore' : '#i-win-max');
  btn.title = maximized ? '还原' : '最大化';
}

function callWinApi(name, cb) {
  try {
    const api = window.pywebview && window.pywebview.api;
    if (!api || !api[name]) return;
    const res = api[name]();
    if (res && typeof res.then === 'function') {
      res.then((val) => { if (cb) cb(val); }).catch(() => {});
    } else if (cb) {
      cb(res);
    }
  } catch (e) {}
}

function showToast(msg, kind, duration) {
  if (!els.toastContainer) return;
  const t = document.createElement('div');
  t.className = 'toast ' + (kind || 'info');
  t.textContent = msg;
  els.toastContainer.appendChild(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => {
    t.classList.remove('show');
    setTimeout(() => t.remove(), 220);
  }, duration || 3500);
}

function insertRemotePaths(paths, tid) {
  if (!paths || !paths.length) return;
  const text = paths.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(' ') + ' ';
  const view = tid && focusedTerminalId === tid ? views.get(tid) : null;
  if (view && view.ws && view.ws.readyState === WebSocket.OPEN) {
    view.ws.send(JSON.stringify({ type: 'input', data: text }));
    view.focus();
    showToast('已填入当前终端', 'ok', 1800);
  } else if (navigator.clipboard) {
    navigator.clipboard.writeText(paths.join('\n')).then(() => showToast('已复制远端路径到剪贴板', 'ok', 2500)).catch(() => {});
  }
}

async function uploadFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  const tid = focusedTerminalId;
  const profile = profileById(focusedProfileId());
  if (tid && !profile) {
    showToast('请打开文件面板，选择目标目录后拖入文件', 'info');
    return;
  }
  if (!profile?.files_host) {
    showToast('请先为当前服务器配置文件服务 Host', 'error');
    return;
  }
  const paths = [];
  for (const f of files) {
    showToast('正在上传到 ' + profile.name + ' · ' + f.name, 'info', 1600);
    try {
      const query = new URLSearchParams({ name: f.name, profile_id: profile.id });
      const res = await fetch('/api/upload?' + query, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: f,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      paths.push(data.path);
      showToast('已上传：' + data.path, 'ok', 4500);
    } catch (e) {
      showToast('上传失败 ' + f.name + '：' + e.message, 'error', 6500);
    }
  }
  if (paths.length) insertRemotePaths(paths, tid);
}

function initUpload() {
  if (els.fileInput) {
    els.fileInput.addEventListener('change', () => {
      const files = [...els.fileInput.files];
      els.fileInput.value = '';
      if (files.length) uploadFiles(files);
    });
  }
  const btn = document.getElementById('btn-upload');
  if (btn && els.fileInput) {
    btn.addEventListener('click', () => els.fileInput.click());
  }
  let dragDepth = 0;
  const hasFiles = (ev) => ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes('Files');
  window.addEventListener('dragenter', (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    dragDepth += 1;
    if (els.dropOverlay) els.dropOverlay.classList.remove('hidden');
  });
  window.addEventListener('dragover', (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (ev) => {
    if (!hasFiles(ev)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 && els.dropOverlay) els.dropOverlay.classList.add('hidden');
  });
  window.addEventListener('drop', (ev) => {
    if (!ev.dataTransfer || !ev.dataTransfer.files || !ev.dataTransfer.files.length) return;
    ev.preventDefault();
    dragDepth = 0;
    if (els.dropOverlay) els.dropOverlay.classList.add('hidden');
    uploadFiles(ev.dataTransfer.files);
  });
}

function initWebviewChrome() {
  document.body.classList.add('webview');
  if (els.winControls) els.winControls.classList.remove('hidden');
  const bind = (id, name) => {
    const btn = document.getElementById(id);
    if (btn) btn.addEventListener('click', () => {
      callWinApi(name, (res) => {
        if (name === 'toggle_maximize' && res && typeof res === 'object') {
          setMaxIcon(!!res.maximized);
        }
      });
    });
  };
  bind('win-min', 'minimize');
  bind('win-max', 'toggle_maximize');
  bind('win-close', 'close');
  callWinApi('is_maximized', (res) => {
    if (res && typeof res === 'object') setMaxIcon(!!res.maximized);
  });
  const drag = document.querySelector('.window-drag');
  if (drag) drag.addEventListener('dblclick', () => {
    callWinApi('toggle_maximize', (res) => {
      if (res && typeof res === 'object') setMaxIcon(!!res.maximized);
    });
  });
}

function boot() {
  initUpload();
  initBrowser();
  if (window.pywebview) initWebviewChrome();
  else window.addEventListener('pywebviewready', initWebviewChrome, { once: true });
  loadSeenNotify();
  applyTheme(localStorage.getItem('cmux-win:theme') || 'dark');
  setSidebarCollapsed(localStorage.getItem('cmux-win:sidebar-collapsed') === '1');
  initProfiles();
  els.remoteCwd.addEventListener('input', () => {
    const profile = selectedProfile();
    if (!profile) return;
    if (currentRemoteCwd()) localStorage.setItem(remoteCwdKey(profile.id), currentRemoteCwd());
    else localStorage.removeItem(remoteCwdKey(profile.id));
  });

  connectStateWs();
  refreshState();
  refreshStatus();
  refreshTemplates();
  setInterval(refreshStatus, 10000);

  for (const kind of ['codex', 'ssh', 'shell']) {
    document.getElementById('btn-' + kind).addEventListener('click', () => createWorkspace(kind));
    document.getElementById('empty-add-' + kind).addEventListener('click', () => addTerminalToWorkspace(kind));
    document.getElementById('btn-add-' + kind).addEventListener('click', () => addTerminalToWorkspace(kind));
  }
  document.getElementById('btn-custom').addEventListener('click', () => openModal(els.modalCustom));
  document.getElementById('btn-split-row').addEventListener('click', () => splitActive('row'));
  document.getElementById('btn-split-col').addEventListener('click', () => splitActive('col'));
  document.getElementById('btn-palette').addEventListener('click', openPalette);
  els.btnTheme.addEventListener('click', toggleTheme);
  els.btnCollapse.addEventListener('click', toggleSidebar);
  els.notifyBtn.addEventListener('click', () => toggleNotifyPanel());
  document.getElementById('btn-close-notify').addEventListener('click', () => toggleNotifyPanel(false));
  document.getElementById('btn-clear-notify').addEventListener('click', async () => {
    try { await api('/api/notifications/clear', { method: 'POST', body: {} }); } catch (e) {}
    state.notifications = [];
    renderSidebar();
    renderTopbar();
    renderNotifyPanel();
  });

  els.renameBtn.addEventListener('click', async () => {
    const ws = activeWorkspace();
    if (!ws) return;
    const name = await promptDialog('重命名工作区', '工作区名称', ws.name, '重命名');
    if (name) wsAction(ws.id, 'rename', { name });
  });
  document.getElementById('custom-submit').addEventListener('click', () => {
    const cmd = els.customCommand.value.trim();
    if (!cmd) return;
    closeModal(els.modalCustom);
    els.customCommand.value = '';
    createWorkspace('custom', cmd);
  });
  els.customCommand.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      document.getElementById('custom-submit').click();
    }
  });

  document.getElementById('btn-config').addEventListener('click', openConfigModal);
  document.getElementById('config-save').addEventListener('click', () => saveConfigForm(false));
  document.getElementById('config-save-restart').addEventListener('click', () => saveConfigForm(true));
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const el = document.getElementById(btn.dataset.close);
      if (el) closeModal(el);
    });
  });
  document.querySelectorAll('.modal-backdrop').forEach((bg) => {
    bg.addEventListener('mousedown', (ev) => {
      if (ev.target !== bg) return;
      if (bg === els.modalDialog) closeDialog(null);
      else closeModal(bg);
    });
  });
  if (els.dialogCancel) els.dialogCancel.addEventListener('click', () => closeDialog(null));
  if (els.dialogConfirm) {
    els.dialogConfirm.addEventListener('click', () => {
      const out = {};
      let ok = true;
      const fields = [...els.dialogFields.querySelectorAll('input[data-field]')];
      for (const input of fields) {
        const v = input.value.trim();
        if (!v && !input.dataset.optional) {
          input.classList.add('invalid');
          input.focus();
          ok = false;
          break;
        }
        out[input.dataset.field] = v;
      }
      if (!ok) return;
      closeDialog(out);
    });
  }
  document.addEventListener('keydown', (ev) => {
    if (document.querySelector('dialog[open], #workspace-tasks:not(.hidden)')) return;
    const el = document.activeElement;
    if (!els.modalDialog.classList.contains('hidden')) {
      if (ev.key === 'Escape') closeDialog(null);
      return;
    }
    const typing = el && (el.tagName === 'INPUT' || el.tagName === 'SELECT' ||
      (el.tagName === 'TEXTAREA' && !el.classList.contains('xterm-helper-textarea')));
    if ((typing && el !== els.paletteInput) || !els.modalProfiles.classList.contains('hidden')) {
      if (ev.key === 'Escape') document.querySelectorAll('.modal-backdrop:not(.hidden)').forEach(closeModal);
      return;
    }
    if (ev.ctrlKey && (ev.key === 'k' || ev.key === 'K')) {
      ev.preventDefault();
      if (els.modalPalette.classList.contains('hidden')) openPalette();
      else closeModal(els.modalPalette);
      return;
    }
    if (ev.ctrlKey && ev.shiftKey && (ev.key === 'T' || ev.key === 't')) {
      ev.preventDefault();
      createWorkspace(els.splitKind.value);
      return;
    }
    if (ev.ctrlKey && ev.shiftKey && (ev.key === 'D' || ev.key === 'd')) {
      ev.preventDefault();
      splitActive('row');
      return;
    }
    if (ev.ctrlKey && ev.shiftKey && (ev.key === 'E' || ev.key === 'e')) {
      ev.preventDefault();
      splitActive('col');
      return;
    }
    if (ev.ctrlKey && ev.shiftKey && (ev.key === 'W' || ev.key === 'w')) {
      ev.preventDefault();
      const ws = activeWorkspace();
      const pane = ensureActivePane();
      if (ws && pane && focusedTerminalId && pane.tabs.includes(focusedTerminalId)) closeTab(ws, pane, focusedTerminalId);
      return;
    }
    if (ev.ctrlKey && ev.shiftKey && (ev.key === 'B' || ev.key === 'b')) {
      ev.preventDefault();
      toggleSidebar();
      return;
    }
    if (ev.altKey && !ev.ctrlKey && !ev.shiftKey && ev.key >= '1' && ev.key <= '9') {
      const idx = Number(ev.key) - 1;
      if (state.workspaces[idx]) {
        ev.preventDefault();
        activateWorkspace(state.workspaces[idx].id);
      }
      return;
    }
    if (ev.key === 'Escape') {
      if (!els.modalPalette.classList.contains('hidden')) { closeModal(els.modalPalette); return; }
      document.querySelectorAll('.modal-backdrop:not(.hidden)').forEach(closeModal);
      if (!els.notifyPanel.classList.contains('hidden')) toggleNotifyPanel(false);
    }
    if (!els.modalPalette.classList.contains('hidden')) {
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        paletteIndex = Math.min(paletteActions.length - 1, paletteIndex + 1);
        drawPaletteList();
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        paletteIndex = Math.max(0, paletteIndex - 1);
        drawPaletteList();
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        runPaletteItem(paletteIndex);
      }
    }
  }, true);
  els.paletteInput.addEventListener('input', renderPalette);

  document.getElementById('btn-shutdown').addEventListener('click', async () => {
    if (!(await confirmDialog('停止服务', '停止 cmux-win 服务并关闭所有终端？', '停止服务'))) return;
    try { await fetch('/api/shutdown', { method: 'POST' }); } catch (e) {}
    document.body.innerHTML = '<div style="padding:40px;color:#8b96a6;font-family:sans-serif">cmux-win 服务已停止，可以关闭此窗口。</div>';
    try { window.close(); } catch (e) {}
  });

  window.addEventListener('resize', () => { requestAnimationFrame(fitAllViews); });
}

boot();
