const {
  newlineShortcut, saveNewlineShortcut, t: tr, language, saveLanguage,
  TerminalView, rendererMode, saveRenderer, hasNativeRenderer, trapTab, api, connectState, iterLeaves, findLeaf, findLeafByTerminal, allWorkspaceTerminals, summarize, displayState
} = CmuxRuntime;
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
let statusInfo = {};
let statusRequest = 0;
let switchingProfile = false;
let seenNotifyIds = new Set();
let paletteActions = [];
let paletteIndex = 0;
const views = new Map();
const readingPositions = new Map();
const activePanes = new Map();

const KIND_META = {
  workspace: { icon: 'folder', cls: 'workspace', get label() { return tr('工作区', 'Workspace'); } },
  task: { icon: 'code', cls: 'codex', get label() { return tr('开发任务', 'Development task'); } },
  jupyter: { icon: 'terminal', cls: 'jupyter', label: 'Jupyter' },
  ssh: { icon: 'server', cls: 'ssh', label: 'SSH' },
  codex: { icon: 'sparkles', cls: 'codex', label: 'Codex' },
  shell: { icon: 'terminal', cls: 'shell', label: 'PowerShell' },
  custom: { icon: 'code', cls: 'custom', get label() { return tr('自定义', 'Custom'); } },
};

const THEME_DARK = {
  background: '#0a0c12',
  foreground: '#cbd5e1',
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
  white: '#cbd5e1',
  brightBlack: '#8493a8',
  brightRed: '#ff8794',
  brightGreen: '#6ee7b7',
  brightYellow: '#ffd28a',
  brightBlue: '#9d7bff',
  brightMagenta: '#d8a8f0',
  brightCyan: '#7ee3ea',
  brightWhite: '#edf2f7',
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

// CodexColors uses SGR 40 for user turns and 34 for attachments and links.
// xterm and the Windows renderer both read the same 16 indexed colors.
const CODEX_LIGHT = {
  background: '#f7f9fc',
  foreground: '#243044',
  cursor: '#28569c',
  cursorAccent: '#f7f9fc',
  selectionBackground: '#bdd4f5',
  black: '#e4edfc',
  red: '#a43e4e',
  green: '#19684b',
  yellow: '#83561e',
  blue: '#28569c',
  magenta: '#704194',
  cyan: '#13647a',
  white: '#485970',
  brightBlack: '#586982',
  brightRed: '#ac3f50',
  brightGreen: '#16704f',
  brightYellow: '#865b20',
  brightBlue: '#245da1',
  brightMagenta: '#734998',
  brightCyan: '#08647c',
  brightWhite: '#344258',
};

function themeFor(tid) {
  const light = document.documentElement.dataset.theme === 'light';
  if (state.terminals[tid]?.kind !== 'codex') return light ? THEME_LIGHT : THEME_DARK;
  return light ? CODEX_LIGHT : { ...THEME_DARK, black: '#172236', blue: '#91baff' };
}

function iconSvg(name) {
  return `<svg class="icon"><use href="#i-${name}"/></svg>`;
}

const STATE_LABEL = {
  idle: ['空闲', 'Idle'],
  ready: ['就绪', 'Ready'],
  process: ['程序运行中', 'Program running'],
  error: ['本轮失败', 'Turn failed'],
  working: ['运行中', 'Working'],
  blocked: ['等待你', 'Needs input'],
  done: ['已完成', 'Done'],
  notify: ['通知', 'Notification'],
  paused: ['待确认', 'Pending'],
  recoverable: ['待恢复', 'Ready to reopen'],
  failed: ['启动失败', 'Start failed'],
  reconnecting: ['重连中', 'Reconnecting'],
  restoring: ['恢复中', 'Restoring'],
  exited: ['已退出', 'Exited'],
};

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
  profileOverview: document.getElementById('profile-overview'),
  profileList: document.getElementById('profile-list'),
  profileNew: document.getElementById('profile-new'),
  profileError: document.getElementById('profile-error'),
  profileDelete: document.getElementById('profile-delete'),
  profileKind: document.getElementById('profile-kind'),
  jupyterAllowHttp: document.getElementById('jupyter-allow-http'),
  jupyterToken: document.getElementById('jupyter-token'),
  jupyterClear: document.getElementById('jupyter-clear'),
  jupyterTest: document.getElementById('jupyter-test'),
  jupyterResult: document.getElementById('jupyter-result'),
  jupyterAttach: document.getElementById('btn-jupyter-attach'),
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

const backgroundKey = 'cmux-win:background-views';
const backgroundChoices = () => [
  { id: '0', label: tr('不保留', 'None') }, { id: '1', label: tr('最近 1 个', 'Last 1') },
  { id: '2', label: tr('最近 2 个', 'Last 2') }, { id: '4', label: tr('最近 4 个', 'Last 4') },
];
function backgroundLimit() {
  const value = localStorage.getItem(backgroundKey);
  return backgroundChoices().some(choice => choice.id === value) ? Number(value) : 2;
}

const configGroups = () => ({
  other: { label: tr('其他配置', 'Other settings'), hint: tr('会话恢复、文件上传', 'Sessions and uploads') },
  advanced: { label: tr('高级配置', 'Advanced settings'), hint: tr('历史记录、缓存、网络与端口', 'History, buffers and networking') },
});
const configFields = () => [
  { key: 'language', label: tr('界面语言 / Language', 'Language'), type: 'select', local: true },
  { key: 'shell_profile', label: tr('默认本地终端', 'Default local shell'), type: 'select' },
  { key: 'terminal_renderer', label: tr('终端渲染引擎', 'Terminal renderer'), type: 'select', hint: tr('适用于本地、SSH 和 Codex', 'Local, SSH and Codex terminals'), local: true },
  { key: 'terminal_newline', label: tr('终端换行快捷键', 'Newline shortcut'), type: 'select', hint: tr('需程序支持 Alt+Enter 换行', 'Requires Alt+Enter support in the CLI'), local: true },
  { key: 'remote_host', label: tr('远端主机', 'Remote host'), type: 'text' },
  { key: 'default_remote_cwd', label: tr('默认远端目录', 'Default remote folder'), type: 'text' },
  { group: 'other', key: 'restore_sessions', label: tr('启动时恢复会话', 'Restore sessions on startup'), type: 'checkbox', hint: tr('恢复标签，本地终端手动启动。可在「诊断」开启输出保存', 'Reopen local tabs manually. Enable saved output in Diagnostics.') },
  { group: 'other', key: 'files_host', label: tr('文件上传 Host', 'Upload host'), type: 'text', hint: tr('远端文件服务的入口地址', 'Remote file service host') },
  { group: 'other', key: 'upload_dir', label: tr('远端上传目录', 'Remote upload folder'), type: 'text' },
  { group: 'advanced', key: 'terminal_scrollback', label: tr('终端历史行数', 'Terminal scrollback'), type: 'number', min: 10000, max: 200000,
    initial: 50000, unit: tr('行', 'lines'), hint: tr('每个终端可上翻 1 万至 20 万行', '10,000–200,000 lines per terminal') },
  { group: 'advanced', key: 'terminal_buffer_mb', label: tr('会话输出缓存', 'Output buffer'), type: 'number', min: 1, max: 64,
    initial: 16, unit: 'MiB', hint: tr('每个标签 1–64 MiB，按需占用内存', '1–64 MiB per tab, allocated as needed') },
  { group: 'advanced', key: 'terminal_background_views', label: tr('后台保留视图', 'Background views'), type: 'select', local: true,
    hint: tr('保留最近的终端画面，切回更快，占用更多内存。历史行数单独设置', 'Keep recent views in memory for faster switching. Scrollback is separate.') },
  { group: 'advanced', key: 'remote_port', label: tr('远端端口', 'Remote port'), type: 'number', min: 1, max: 65535 },
  { group: 'advanced', key: 'remote_ingress_host', label: tr('远端 Ingress Host', 'Remote ingress host'), type: 'text', hint: tr('HTTP 和 WebSocket 的 Host 头', 'Host header for HTTP and WebSocket') },
  { group: 'advanced', key: 'tls', label: tr('使用 TLS', 'Use TLS'), type: 'checkbox', hint: tr('默认服务器的远程服务连接', 'For the default server connection') },
  { group: 'advanced', key: 'token_file', label: tr('令牌文件', 'Token file'), type: 'text', hint: tr('本机 Bearer token 文件路径', 'Local path to the bearer token file') },
  { group: 'advanced', key: 'port', label: tr('本地服务端口', 'Local service port'), type: 'number', min: 1, max: 65535, hint: tr('修改后需重启服务', 'Requires a service restart') },
  { group: 'advanced', key: 'proxy_port', label: tr('本机 WS 代理端口', 'Local WebSocket proxy port'), type: 'number', min: 1, max: 65535, hint: tr('修改后需重启服务', 'Requires a service restart') },
];
const rendererChoices = () => [
  { id: 'xterm', label: tr('xterm.js（兼容）', 'xterm.js (compatibility)') },
  { id: 'auto', label: tr('自动选择', 'Automatic') },
  { id: 'windows', label: tr('Windows Terminal（原生 · 实验性）', 'Windows Terminal (native, experimental)') },
];
let fallbackReason = '';
window.addEventListener('cmux-renderer-error', event => {
  const reason = String(event.detail).slice(0, 100);
  if (fallbackReason !== reason) showToast(reason + tr('，已使用 xterm.js。', '. Using xterm.js.'), 'warn', 5000);
  fallbackReason = reason;
});

function rendererHint(value) {
  if (value === 'xterm') return tr('兼容模式，保存后立即生效', 'Compatibility mode. Applies on save.');
  if (!hasNativeRenderer()) return tr('当前窗口仅支持 xterm.js', 'This window only supports xterm.js');
  if (fallbackReason && value === rendererMode()) return fallbackReason + tr('，已回退', '. Using the fallback renderer.');
  return value === 'auto' ? tr('优先原生显示，不可用时使用 xterm.js', 'Prefer native rendering with xterm.js as a fallback') : tr('原生显示，沿用现有输入方式', 'Native rendering with the same input controls');
}

let configPayloadData = null;
let initialSettings = '';
let templatesCache = [];

let shellProfiles = [];
let shellProfileId = localStorage.getItem('cmux-win:shell-profile') || 'powershell';

function currentShellProfile() {
  return shellProfileId || 'powershell';
}

function shellLabel(pid) {
  const p = shellProfiles.find((x) => x.id === pid);
  return p ? p.label : tr('本地终端', 'Local terminal');
}

function renderShellSelect() {
  const list = shellProfiles.filter((p) => p.available !== false);
  if (list.length && !list.some((p) => p.id === shellProfileId)) {
    shellProfileId = list[0].id;
  }
  if (els.shellBtnLabel) els.shellBtnLabel.textContent = shellLabel(shellProfileId);
  const btn = document.getElementById('btn-shell');
  if (btn) btn.title = tr('新建独立工作区：', 'New workspace with ') + shellLabel(shellProfileId);
}

function kindOf(kind) {
  return KIND_META[kind] || KIND_META.custom;
}

function programName(program) {
  switch (program) {
    case 'kimi': case 'kimi-code': return 'Kimi Code';
    case 'claude': case 'claude-code': return 'Claude Code';
    case 'gemini': case 'gemini-cli': return 'Gemini CLI';
    case 'codex': case 'codex-cli': return 'Codex';
    default: return '';
  }
}

function setTabStatus(dot, term) {
  const status = displayState(term);
  dot.className = 'state-dot ' + status;
  dot.title = [programName(term.program), stateLabel(status)].filter(Boolean).join(' · ');
}

function stateLabel(s) {
  const label = STATE_LABEL[s];
  return Array.isArray(label) ? tr(...label) : s || '';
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


function fitAllViews() {
  for (const v of views.values()) v.fit();
}


function activeWorkspace() {
  return state.workspaces.find((w) => w.id === activeWorkspaceId) || null;
}

const remoteKinds = ['codex', 'ssh', 'jupyter'];

function availableRemoteKinds(profile) {
  if (profile?.jupyter_url) return ['jupyter'];
  return [profile?.remote_host && 'codex', profile?.ssh_target && 'ssh'].filter(Boolean);
}

function summaryOfWorkspace(ws) {
  const result = summarize(ws, state.terminals);
  if (!result.count) {
    return { ...result, label: ws.has_saved_command || workspaceTemplate(ws) ? tr('待运行', 'Ready to run') : tr('未打开终端', 'No open terminals') };
  }
  const remoteFailure = result.state === 'failed' && allWorkspaceTerminals(ws).some(id => {
    const t = state.terminals[id];
    return t?.state === 'failed' && !t.alive && remoteKinds.includes(t.kind);
  });
  return { ...result, label: remoteFailure ? tr('连接失败', 'Connection failed') : stateLabel(result.state) };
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
    || leaves.find((lf) => lf.tabs.includes(focusedTerminalId))
    || leaves.find((lf) => lf.id === activePanes.get(ws.id)) || leaves[0];
  activePanes.set(ws.id, activeLf.id);
  focusedPaneId = activeLf.id;
  focusedTerminalId = activeLf.tabs[activeLf.active] || activeLf.tabs[0] || null;
  return activeLf;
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
    showToast(tr('请等待服务器配置加载完成', 'Please wait for server settings to load'), 'info');
    return null;
  }
  if (profile.jupyter_url) return { profile_id: profile.id };
  return { profile_id: profile.id, remote_cwd: currentRemoteCwd() };
}

function terminalPayload(kind) {
  if (kind === 'shell') return { kind, shell_profile: currentShellProfile() };
  const options = remoteOptions();
  return options && { kind, ...options };
}

function preferredKind(term) {
  const profile = selectedProfile();
  if (profile?.jupyter_url) return 'jupyter';
  if (term && ['shell', 'task'].includes(term.kind)) return 'shell';
  if (!profile?.ssh_target && !profile?.remote_host) return 'shell';
  return profile?.ssh_target && (!profile.remote_host || term?.kind === 'ssh') ? 'ssh' : 'codex';
}

function renderRemoteActions() {
  const profile = selectedProfile();
  const kinds = availableRemoteKinds(profile);
  const jupyter = kinds.includes('jupyter');
  const local = !!profile && !kinds.length;
  const ws = activeWorkspace();
  els.remoteCwd.parentElement.classList.toggle('hidden', local || jupyter);
  document.getElementById('btn-project').classList.toggle('hidden', !local);
  for (const id of ['btn-shell', 'btn-custom', 'btn-add-shell', 'empty-add-shell']) {
    document.getElementById(id).classList.toggle('hidden', jupyter);
  }
  document.getElementById('empty-add-custom').classList.toggle('hidden', jupyter && !(ws && hasCommand(ws)));
  document.getElementById('jupyter-note').classList.toggle('hidden', !jupyter);
  els.jupyterAttach.classList.toggle('hidden', !jupyter);
  els.jupyterAttach.disabled = switchingProfile || els.jupyterAttach.ariaBusy === 'true';
  els.profileSelect.disabled = !profile || switchingProfile;
  els.remoteCwd.disabled = els.profileSelect.disabled || jupyter;
  for (const kind of remoteKinds) {
    const enabled = kinds.includes(kind);
    const launch = document.getElementById('btn-' + kind);
    launch.classList.toggle('span2', kinds.length === 1);
    for (const id of ['btn-', 'btn-add-', 'empty-add-']) {
      const button = document.getElementById(id + kind);
      button.classList.toggle('hidden', !enabled);
      button.disabled = switchingProfile;
      button.title = (id === 'btn-' ? tr('新建工作区', 'New workspace') : tr('新建标签', 'New tab')) + ' · ' + kindOf(kind).label + ' · ' + (profile?.name || '');
    }
  }
  els.splitKind.classList.toggle('hidden', kinds.length < 2);
  const key = profile?.id + '/' + focusedTerminalId;
  if (els.splitKind.dataset.focus !== key || kinds.length < 2) {
    els.splitKind.dataset.focus = key;
    els.splitKind.value = preferredKind(state.terminals[focusedTerminalId]);
  }
  for (const dir of ['row', 'col']) {
    const button = document.getElementById('btn-split-' + dir);
    button.disabled = !profile || switchingProfile;
    button.title = (dir === 'row' ? tr('向右分屏', 'Split right') : tr('向下分屏', 'Split down')) + ' · ' + kindOf(els.splitKind.value).label + ' · ' + (profile?.name || '');
  }
  const focus = state.terminals[focusedTerminalId];
  const target = focus && !focus.spec?.profile_id ? null : profileById(focusedProfileId());
  const upload = document.getElementById('btn-upload');
  upload.title = target?.files_host ? tr('上传文件到 ', 'Upload to ') + target.name : tr('请为当前服务器配置文件服务 Host', 'Set a file service host for this server');
  upload.disabled = !target?.files_host;
  const source = terminalBrowserProfile(focus);
  const browser = document.getElementById('btn-browser');
  browser.disabled = focus?.kind === 'jupyter';
  browser.title = browser.disabled ? jupyterPreviewMessage()
    : tr('预览端口 · ', 'Preview port · ') + (profileById(source)?.name || source || tr('本机', 'Local'));
  document.querySelectorAll('.tab-add').forEach((btn) => {
    const kind = preferredKind(state.terminals[btn.dataset.tid]);
    btn.title = tr('新建 ', 'New ') + kindOf(kind).label + tr(' 标签 · ', ' tab · ') + (profile?.name || '');
  });
}

function setRemoteStatus(label, indicator = '') {
  els.remoteStatus.querySelector('.dot').className = indicator ? 'dot ' + indicator : 'dot';
  els.remoteStatus.querySelector('.status-text').textContent = label;
  els.remoteStatus.title = label;
}

function profileOption(profile) {
  const kinds = availableRemoteKinds(profile).reverse().map(kindOf);
  const caption = [profile.name, ...kinds.map(kind => kind.label)].join(' · ');
  const option = new Option(caption, profile.id);
  option.title = caption;
  if (!('HTMLSelectedContentElement' in window)) return option;

  option.innerHTML = iconSvg(kinds[0]?.icon || 'terminal');
  const name = document.createElement('span');
  name.className = 'server-name';
  name.textContent = profile.name;
  option.append(name);
  for (const kind of kinds) {
    const badge = document.createElement('span');
    badge.className = 'server-type ' + kind.cls;
    badge.textContent = kind.label;
    option.append(' ', badge);
  }
  return option;
}

function setProfiles(data) {
  const before = selectedProfile();
  const entries = data.profiles?.length ? data.profiles : [{
    id: 'default', name: tr('默认服务器', 'Default server'), remote_host: data.remote_host,
    files_host: data.files_host, default_remote_cwd: data.default_remote_cwd || '/workspace',
  }];
  // Only the reserved profile has a system-generated name.
  const profiles = entries.map(p => {
    if (p.id !== 'default') return p;
    if (['本机', 'Local'].includes(p.name)) return {...p, name: tr('本机', 'Local')};
    if (['默认服务器', 'Default server'].includes(p.name)) return {...p, name: tr('默认服务器', 'Default server')};
    return p;
  });
  const changed = JSON.stringify(profiles) !== JSON.stringify(statusInfo.profiles);
  statusInfo = { ...data, profiles, active_profile: data.active_profile || 'default' };
  const profile = selectedProfile();
  if (changed) {
    renderSidebar();
    document.querySelectorAll('.tab[data-tid]').forEach((tab) => {
      const term = state.terminals[tab.dataset.tid];
      if (term) setTabTitle(tab.querySelector('.tab-title'), term);
    });
    // Keep the select's button so the browser mirrors the current option.
    els.profileSelect.options.length = 0;
    els.profileSelect.append(...profiles.map(profileOption));
  }
  if (els.profileSelect.value !== statusInfo.active_profile) els.profileSelect.value = statusInfo.active_profile;
  els.profileSelect.title = els.profileSelect.selectedOptions[0]?.title || '';
  if (profile && (profile.id !== before?.id || profile.default_remote_cwd !== before?.default_remote_cwd)) {
    els.remoteCwd.value = localStorage.getItem(remoteCwdKey(profile.id)) ?? profile.default_remote_cwd ?? '';
  }
  if (profile) {
    els.remoteCwd.placeholder = profile.default_remote_cwd || (profile.ssh_target ? tr('SSH 主目录', 'SSH home folder') : tr('远端目录', 'Remote folder'));
  }
  if (profile?.jupyter_url) {
    setRemoteStatus(profile.jupyter_authenticated ? tr('Jupyter · 已设置 Token', 'Jupyter · Token set') : tr('Jupyter · 未设置 Token', 'Jupyter · No token'));
  } else if (!profile?.remote_host) {
    setRemoteStatus(profile?.ssh_target ? tr('远程 SSH', 'Remote SSH') : tr('本机已就绪', 'Local ready'));
  } else if (data.remote_ok == null) {
    setRemoteStatus(tr('远程 Codex 检测中…', 'Checking remote Codex…'));
  } else {
    setRemoteStatus(data.remote_ok ? tr('远程 Codex 在线', 'Remote Codex online') : tr('远程 Codex 不可达', 'Remote Codex unreachable'), data.remote_ok ? 'ok' : 'bad');
  }
  if (changed || before?.id !== profile?.id) {
    renderTemplateList();
    if (!els.modalProfiles.classList.contains('hidden') && !els.profileOverview.classList.contains('hidden')) {
      renderProfileList();
    }
  }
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
    showToast(tr('切换服务器失败：', 'Could not switch servers. ') + e.message, 'error', 5000);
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
    if (Array.isArray(data.shell_profiles) && data.shell_profiles.length) {
      shellProfiles = data.shell_profiles;
    }
    setProfiles(data);
    applyScrollback(data.terminal_scrollback);
    if (data.shell_profile) shellProfileId = data.shell_profile;
    renderShellSelect();
    if (data.version) els.version.textContent = 'v' + data.version;
  } catch (e) {
    if (request !== statusRequest) return;
    setRemoteStatus(tr('服务未连接', 'Service disconnected'), 'warn');
  } finally {
    clearTimeout(timer);
  }
}

function launchGrid(kind, pane, dir) {
  if (kind === 'jupyter') return;
  const current = !dir && pane?.querySelector('.tab.active');
  const grid = (current && views.get(current.dataset.tid)?.newTabGrid())
    || TerminalView.measureGrids(pane || els.root, undefined, dir)[0];
  if (grid && grid.cols >= 2 && grid.cols <= 1000 && grid.rows >= 1 && grid.rows <= 500) return grid;
}

async function launchWorkspace(payload, wid) {
  if (window.Notification && Notification.permission === 'default') {
    try { Notification.requestPermission(); } catch (e) {}
  }
  const url = wid ? '/api/workspaces/' + encodeURIComponent(wid) + '/terminals' : '/api/workspaces';
  payload.grid = launchGrid(payload.kind);
  const data = await api(url, { method: 'POST', body: payload });
  leaveTaskSession();
  pendingFocusTerminalId = data.terminal?.id || null;
  await refreshState();
  return data;
}

async function attachJupyterTerminal() {
  const profile = selectedProfile();
  if (!profile?.jupyter_url || switchingProfile) return;
  const button = els.jupyterAttach;
  button.disabled = true;
  button.ariaBusy = 'true';
  const current = () => !switchingProfile && profile.id === selectedProfile()?.id && profile.jupyter_url === selectedProfile()?.jupyter_url;
  try {
    const {terminals} = await api('/api/jupyter/terminals', {method: 'POST', body: {profile_id: profile.id}});
    if (!current() || document.querySelector('dialog[open], .modal-backdrop:not(.hidden)')) return;
    if (!terminals.length) return showToast(tr('没有运行中的终端，可新建 Jupyter 终端', 'No running terminals. Create a new Jupyter terminal.'), 'info');
    const selection = await showDialog({
      title: tr('接入已有终端', 'Attach to existing terminal'),
      description: profile.name + ' · ' + document.getElementById('jupyter-note').textContent,
      fields: [{name: 'jupyter_terminal', label: tr('远端终端', 'Remote terminal'), choices: terminals.map(t => t.name)}],
      confirmText: tr('接入', 'Attach'),
    });
    if (selection && current()) await createWorkspace('jupyter', selection.jupyter_terminal);
  } catch (e) {
    if (current()) showToast(tr('读取终端失败：', 'Could not list terminals. ') + e.message, 'error', 5000);
  } finally {
    button.ariaBusy = null;
    button.disabled = switchingProfile;
  }
}

async function createWorkspace(kind, jupyterTerminal) {
  const payload = terminalPayload(kind);
  if (!payload) return;
  if (kind === 'jupyter' && jupyterTerminal) payload.jupyter_terminal = jupyterTerminal;
  try {
    await launchWorkspace(payload);
  } catch (e) {
    showToast(tr('创建失败：', 'Could not create workspace. ') + e.message, 'error', 5000);
  }
}

const customSubmit = document.getElementById('custom-submit');
const customName = document.getElementById('custom-name');
const customRecent = document.getElementById('custom-recent');
const customRemember = document.getElementById('custom-remember');
const customForget = document.getElementById('custom-forget');
const customMessage = document.getElementById('custom-message');
let customEditor;

function customError(message) {
  customMessage.textContent = message;
  customMessage.classList.toggle('hidden', !message);
}

const customAsTemplate = document.getElementById('custom-as-template');
const customSave = document.getElementById('custom-save');
const customShell = document.getElementById('custom-shell');
const customCwd = document.getElementById('custom-cwd');
const customBrowse = document.getElementById('custom-browse');
const customDistro = document.getElementById('custom-distro');

function customBusy(busy) {
  for (const el of els.modalCustom.querySelectorAll('input,select,textarea,button:not([data-close])')) {
    el.disabled = busy;
  }
}

function renderCustomOptions() {
  const e = customEditor;
  if (!e) return;
  const saving = customAsTemplate.checked;
  const name = document.getElementById('custom-name-field');
  name.classList.toggle('hidden', !!e.ws);
  name.querySelector('span').textContent = saving ? tr('模板名称', 'Template name') : tr('工作区名称（选填）', 'Workspace name (optional)');
  customName.placeholder = saving ? tr('例如 采购订单', 'e.g. Purchase orders') : tr('留空使用命令首行', 'Leave blank to use the first line of the command');
  document.getElementById('custom-title').textContent = e.edit ? tr('编辑模板', 'Edit template')
    : e.ws?.name || tr('运行命令', 'Run command');
  document.getElementById('custom-modal-desc').textContent = e.edit
    ? tr('更改用于下次启动，已打开的终端不受影响。', 'Changes apply to future launches. Open terminals are unaffected.')
    : workspaceTemplate(e.ws) ? tr('本次修改仅用于当前工作区，不会改动模板。', 'Edits here apply to this workspace only.')
    : !e.ws ? tr('填写名称可保存为模板，下次从侧栏直接运行。请勿在命令中写入密钥。', 'Enter a name to save a template and run it from the sidebar. Keep secrets out of commands.')
    : tr('命令会随工作区保存，请勿写入密钥。', 'Commands are saved with the workspace. Do not include secrets.');
  customAsTemplate.closest('label').classList.toggle('hidden', !!e.ws || !!e.edit);
  customRemember.closest('label').classList.toggle('hidden', saving || (!!e.source && !e.edited));
  customSave.classList.toggle('hidden', !saving || !!e.edit);
  customSubmit.textContent = e.edit ? tr('保存修改', 'Save changes') : e.ws ? tr('在此工作区运行', 'Run in this workspace')
    : saving ? tr('保存并运行', 'Save and run') : tr('创建并运行', 'Create and run');
  document.getElementById('custom-shortcuts').textContent = e.edit
    ? tr('Ctrl + Enter 保存', 'Ctrl+Enter to save') : tr('Enter 换行，Ctrl + Enter 运行', 'Enter for a new line, Ctrl+Enter to run');
  const linux = customShell.value === 'wsl';
  document.getElementById('custom-distro-field').classList.toggle('hidden', !linux);
  customCwd.placeholder = linux ? tr('Linux 绝对路径或 Windows 路径', 'Absolute Linux or Windows path') : tr('留空使用用户主目录', 'Leave blank to use your home directory');
}

function chooseCustomShell(id) {
  customShell.replaceChildren();
  for (const shell of shellProfiles) {
    if (shell.available !== false || id === shell.id) customShell.add(new Option(shell.label, shell.id));
  }
  if (![...customShell.options].some(o => o.value === id)) customShell.add(new Option(id, id));
  customShell.value = id;
  renderCustomOptions();
}

async function loadRecentCommand(editor) {
  const shell = customShell.value;
  const url = '/api/custom-command/' + encodeURIComponent(shell);
  editor.url = url;
  editor.key = 'cmux-win:remember-command:' + shell;
  editor.recent = editor.saved = '';
  customForget.classList.add('hidden');
  customRecent.classList.add('hidden');
  customRemember.checked = localStorage.getItem(editor.key) !== 'off';
  try {
    const result = await api(url);
    if (customEditor !== editor || editor.url !== url) return;
    if (editor.ws) {
      // A legacy empty workspace has no known association with this shell's command.
      editor.recent = result.command;
      customRecent.classList.toggle('hidden', !editor.recent || !!els.customCommand.value);
      return;
    }
    editor.saved = result.command || '';
    customForget.classList.toggle('hidden', !editor.saved);
    if (customRemember.checked && !editor.edited) {
      els.customCommand.value = editor.saved;
      if (document.activeElement === els.customCommand) els.customCommand.select();
    }
  } catch {
    if (customEditor === editor && editor.url === url && !editor.ws) {
      customError(tr('无法读取上次命令，可以手动输入或清除记录。', 'Could not read the last command. Enter a command or clear the saved one.'));
      customForget.classList.remove('hidden');
    }
  }
}

async function openCustom(ws, edit) {
  const linked = workspaceTemplate(ws);
  const source = edit || (!ws?.has_saved_command && commandTemplate(linked) ? linked : null);
  const editor = {ws, edit, source, manual:false, edited:false};
  customEditor = editor;
  customBusy(false);
  customName.value = edit?.name || '';
  customCwd.value = customDistro.value = els.customCommand.value = '';
  customAsTemplate.checked = !!edit;
  customRemember.checked = true;
  customBrowse.classList.toggle('hidden', !window.cmuxDesktop?.api?.choose_directory);
  customForget.textContent = ws ? tr('清除此工作区记录', 'Forget workspace command') : tr('清除最近命令', 'Forget last command');
  customForget.classList.add('hidden');
  customRecent.classList.add('hidden');
  customError('');
  chooseCustomShell(currentShellProfile());
  if (!source && !ws?.has_saved_command) {
    openModal(els.modalCustom, els.customCommand);
    return loadRecentCommand(editor);
  }
  editor.url = source ? templatePath(source) + '/command' : '/api/workspaces/' + encodeURIComponent(ws.id) + '/custom-command';
  customBusy(true);
  openModal(els.modalCustom, els.modalCustom.querySelector('[data-close]'));
  try {
    const result = await api(editor.url);
    if (customEditor !== editor) return;
    chooseCustomShell(result.shell_profile || currentShellProfile());
    customCwd.value = result.local_cwd || '';
    customDistro.value = result.wsl_distro || '';
    els.customCommand.value = editor.saved = result.command || '';
    customForget.classList.toggle('hidden', !!source || !editor.saved);
    if (commandTemplate(linked) && !source) customForget.textContent = tr('恢复模板命令', 'Use template command');
    customBusy(false);
    els.customCommand.focus();
  } catch (err) {
    if (customEditor !== editor) return;
    customError(tr('无法读取保存的命令。', 'Could not load the command. ') + err.message);
    if (!source) {
      customBusy(false);
      customForget.classList.remove('hidden');
    }
  }
}

async function submitCustom(saveOnly = false) {
  const editor = customEditor;
  if (!editor || customSubmit.disabled) return;
  const command = els.customCommand.value;
  const name = customName.value.trim();
  if (customAsTemplate.checked && !name) {
    customError(tr('请填写模板名称。', 'Enter a template name.'));
    customName.focus();
    return;
  }
  if (!command.trim()) {
    customError(tr('请输入要运行的命令。', 'Enter a command to run.'));
    els.customCommand.focus();
    return;
  }
  const settings = {command, shell_profile:customShell.value, local_cwd:customCwd.value.trim(),
    wsl_distro:customShell.value === 'wsl' ? customDistro.value.trim() : ''};
  customBusy(true);
  customError('');
  let saved;
  try {
    if (customAsTemplate.checked) {
      const url = editor.edit ? templatePath(editor.edit) + '/edit' : '/api/templates/custom';
      saved = await changeTemplate(url, {name, ...settings});
      if (customEditor === editor) closeModal(els.modalCustom);
      if (editor.edit || saveOnly) {
        showToast(tr('已保存模板：', 'Template saved · ') + name, 'ok');
      } else {
        await launchTemplate(saved.id);
      }
      return;
    }
    // A linked command inherits its template until the user changes launch inputs.
    const remember = editor.source && !editor.edited && customRemember.checked ? undefined : customRemember.checked;
    const data = await launchWorkspace({kind:'custom', title:editor.ws?.name || name, ...settings,
      remember_command:remember}, editor.ws?.id);
    if (customEditor === editor) closeModal(els.modalCustom);
    if (data.command_saved === false) showToast(tr('命令已启动，但无法记住本次命令。', 'Command started, but could not be saved.'), 'warn', 5000);
    views.get(data.terminal?.id)?.focus();
  } catch (err) {
    if (saved) showToast(tr('模板已保存，启动失败：', 'Template saved. Launch failed. ') + err.message, 'error', 5000);
    else if (customEditor === editor) customError(err.message);
  } finally {
    if (customEditor === editor) customBusy(false);
  }
}

async function wsAction(wid, action, body = {}) {
  try {
    const data = await api(`/api/workspaces/${wid}/${action}`, { method: 'POST', body });
    if (data.terminal && (action === 'terminals' || action === 'split')) pendingFocusTerminalId = data.terminal.id;
    await refreshState();
    return data;
  } catch (e) {
    showToast(tr('操作失败：', 'Action failed. ') + e.message, 'error', 5000);
    return null;
  }
}

async function deleteWorkspace(wid) {
  try {
    await api(`/api/workspaces/${wid}`, { method: 'DELETE' });
    await refreshState();
  } catch (e) {}
}

function leaveTaskSession() {
  if (document.querySelector('#workspace-tasks.task-session')) window.workspaceTasks.close();
}

async function activateWorkspace(wid) {
  leaveTaskSession();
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
  const pane = ensureActivePane();
  const source = state.terminals[focusedTerminalId];
  if (kind === 'shell' && source && ['shell', 'task'].includes(source.kind)) {
    if (source.spec.shell_profile) payload.shell_profile = source.spec.shell_profile;
    if (source.spec.local_cwd) payload.local_cwd = source.spec.local_cwd;
    if (source.spec.wsl_distro) payload.wsl_distro = source.spec.wsl_distro;
  }
  payload.pane_id = pane?.id || null;
  if (dir) payload.dir = dir;
  const target = pane && els.root.querySelector('.pane[data-pane="' + CSS.escape(pane.id) + '"]');
  payload.grid = launchGrid(kind, target, dir);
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
  for (const id of readingPositions.keys()) if (!state.terminals[id]) readingPositions.delete(id);
  for (const id of activePanes.keys()) if (!state.workspaces.some(ws => ws.id === id)) activePanes.delete(id);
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
  const current = activeWorkspace();
  document.getElementById('template-capture').classList.toggle('hidden', !current?.layout && !current?.has_saved_command);
  els.wsList.innerHTML = '';
  els.wsCount.textContent = String(state.workspaces.length);
  for (const ws of state.workspaces) {
    const sum = summaryOfWorkspace(ws);
    const tids = allWorkspaceTerminals(ws);
    const firstKind = state.terminals[tids[0]]?.kind || (hasCommand(ws) ? 'custom' : 'workspace');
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
    const server = servers.size > 1 ? tr('多台服务器', 'Multiple servers') : profileById([...servers][0])?.name;
    const single = sum.count === 1 && state.terminals[tids[0]];
    const program = single && single.kind !== 'codex' && programName(single.program);
    stText.textContent = [sum.label, program, sum.count > 1 && sum.count, server].filter(Boolean).join(' · ');
    stText.title = stText.textContent;
    sub.appendChild(stDot);
    sub.appendChild(stText);
    info.appendChild(title);
    info.appendChild(sub);

    const closeX = document.createElement('button');
    closeX.className = 'close-x';
    closeX.textContent = '×';
    closeX.title = tr('关闭工作区', 'Close workspace');
    closeX.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      if (await confirmDialog(tr('关闭工作区', 'Close workspace'), tr(`关闭「${ws.name}」及其所有终端？`, `Close “${ws.name}” and all its terminals?`), tr('关闭工作区', 'Close workspace'))) {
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
  window.workspaceBrowser?.refreshProfiles();
  window.studio?.update(ws, state.terminals[focusedTerminalId]);
  els.renameBtn.classList.toggle('hidden', !ws);
  if (!ws) {
    els.activeKind.className = 'kind-icon';
    els.activeKind.innerHTML = '';
    els.activeTitle.textContent = tr('未选择工作区', 'No workspace');
    els.activeSubtitle.textContent = '';
    els.activeState.className = 'state-pill';
    els.activeState.textContent = '';
    document.title = 'cmux-win';
    return;
  }
  const tids = allWorkspaceTerminals(ws);
  const term = state.terminals[focusedTerminalId];
  const meta = kindOf(term?.kind || (hasCommand(ws) ? 'custom' : 'workspace'));
  els.activeKind.className = 'kind-icon ' + meta.cls;
  els.activeKind.innerHTML = iconSvg(meta.icon);
  els.activeTitle.textContent = ws.name;
  const sum = summaryOfWorkspace(ws);
  const profileId = term?.spec?.profile_id;
  const profileName = profileId && (profileById(profileId)?.name || profileId);
  const count = tr(`${tids.length} 个终端`, `${tids.length} terminal${tids.length === 1 ? '' : 's'}`);
  if (profileName) els.activeSubtitle.textContent = `${meta.label} · ${profileName} · ${count}`;
  else if (sum.count) els.activeSubtitle.textContent = `${count} · ${sum.label}`;
  else {
    const template = workspaceTemplate(ws);
    els.activeSubtitle.textContent = template ? tr('模板 · ', 'Template · ') + template.name
      : ws.has_saved_command ? tr('已保存自定义命令', 'Custom command saved') : count;
  }
  els.activeSubtitle.title = els.activeSubtitle.textContent;
  els.activeState.className = 'state-pill ' + (sum.count ? sum.state : 'idle');
  els.activeState.textContent = sum.label;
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
  // A disconnected remote still has scrollback and can be copied or retried.
  return term && !term.alive && (term.state === 'paused' ||
    (term.state === 'failed' && !remoteKinds.includes(term.kind)));
}

function applyTerminalUpdate(term) {
  const before = state.terminals[term.id];
  state.terminals[term.id] = term;
  views.get(term.id)?.setThread(term);
  if (!term.alive) views.get(term.id)?.setAlive(false);
  renderSidebar();
  renderTopbar();
  const tab = document.querySelector(`.tab[data-tid="${CSS.escape(term.id)}"]`);
  if (!tab) return;
  setTabTitle(tab.querySelector('.tab-title'), term);
  setTabStatus(tab.querySelector('.state-dot'), term);
  if (!tab.classList.contains('active')) return;
  if (term.kind === 'codex') {
    const history = tab.closest('.pane-header')?.querySelector('.codex-history-open');
    if (history) history.disabled = !term.alive || !term.spec.thread_id || !!term.spec.thread_empty;
  }
  if (pendingTerminal(term) || pendingTerminal(before) || before?.has_restored_output !== term.has_restored_output) {
    renderLayout();
  } else {
    renderConnectionStatus(tab.closest('.pane'), term);
  }
}

function renderConnectionStatus(pane, term) {
  let bar = pane.querySelector('.connection-status');
  const connecting = term?.kind === 'jupyter' && term.state === 'restoring';
  const retrying = connecting || term?.state === 'reconnecting';
  const stopped = !term?.alive && ['exited', 'failed'].includes(term?.state);
  const custom = term?.kind === 'custom' && term.state === 'exited';
  if ((!custom && !remoteKinds.includes(term?.kind)) || !(retrying || stopped)) {
    bar?.remove();
    return;
  }
  if (!bar) {
    bar = document.createElement('div');
    bar.className = 'connection-status';
    bar.setAttribute('role', 'status');
    bar.appendChild(document.createElement('span'));
    pane.querySelector('.pane-header').appendChild(bar);
  }
  const text = bar.querySelector('span');
  const label = connecting ? tr('正在连接 Jupyter…', 'Connecting to Jupyter…')
    : retrying ? tr('正在重连…', 'Reconnecting…') : (term.state === 'failed' ? tr('连接失败', 'Connection failed') : tr('连接已退出', 'Disconnected'));
  // Old services can leave the last agent status on an exited process.
  const exitCode = Number.isInteger(term.exitstatus) && term.exitstatus !== 0
    ? tr(`（退出码 ${term.exitstatus}）`, ` (exit code ${term.exitstatus})`) : '';
  const reason = typeof term.state_detail === 'string' ? term.state_detail.trim() : '';
  const detail = term.state === 'exited'
    ? (custom ? tr('命令', 'Command') : kindOf(term.kind).label) + tr(' 已退出', ' exited') + exitCode
    : (reason && !reason.startsWith(':app=') ? reason : label);
  if (text.textContent !== detail) text.textContent = detail;
  text.title = detail;
  if (retrying) {
    bar.querySelector('button')?.remove();
  } else if (!bar.querySelector('button')) {
    const restart = document.createElement('button');
    restart.className = 'btn small';
    const newTerminal = term.kind === 'jupyter' && term.state === 'exited';
    const action = newTerminal ? tr('新建终端', 'New terminal') : custom ? tr('重新运行', 'Run again') : tr('重新连接', 'Reconnect');
    restart.innerHTML = iconSvg('refresh') + action;
    restart.addEventListener('click', async () => {
      if (custom && !await confirmDialog(tr('重新运行命令？', 'Run this command again?'), term.spec.command, tr('运行命令', 'Run command'), false)) return;
      if (custom && state.terminals[term.id]?.state !== 'exited') return;
      restart.disabled = true;
      try {
        const op = state.terminals[term.id]?.state === 'failed' ? 'start' : 'restart';
        const grid = launchGrid(term.kind, restart.closest('.pane'));
        await api('/api/terminals/' + term.id + '/' + op, { method: 'POST', body: {grid} });
        await refreshState();
      } catch (e) {
        showToast((custom ? tr('运行失败：', 'Command failed. ') : tr('重连失败：', 'Could not reconnect. ')) + e.message, 'error', 5000);
        restart.disabled = false;
      }
    });
    bar.appendChild(restart);
  }
}

function disposeView(tid) {
  const v = views.get(tid);
  if (v) {
    if (state.terminals[tid] && !pendingTerminal(state.terminals[tid])) {
      readingPositions.set(tid, v.readingPosition());
    }
    v.dispose();
    views.delete(tid);
  }
}

function applyScrollback(lines) {
  for (const v of views.values()) v.setScrollback(lines);
}

// The Map is ordered by last use. Keep recently detached views connected
// to their PTY, leaving room for visible panes under the 16-control WT cap.
function pruneViews() {
  const inactive = [];
  let active = 0;
  for (const [tid, view] of views) {
    const term = state.terminals[tid];
    if (!term || pendingTerminal(term)) disposeView(tid);
    else if (view.el.isConnected) active++;
    else {
      view.el.remove();
      inactive.push(tid);
    }
  }
  const keep = Math.min(backgroundLimit(), Math.max(0, 16 - active));
  for (const tid of inactive.slice(0, Math.max(0, inactive.length - keep))) disposeView(tid);
}

function ensureView(tid, host) {
  let v = views.get(tid);
  if (!v) {
    v = new TerminalView(tid, host, themeFor(tid), term => {
      const previous = state.terminals[tid];
      if (previous?.state !== term.state || previous?.activity_source !== term.activity_source ||
          previous?.program !== term.program || previous?.spec?.jupyter_terminal !== term.spec?.jupyter_terminal ||
          previous?.cli_title !== term.cli_title || previous?.tab_name !== term.tab_name) applyTerminalUpdate(term);
    }, (uri, labeled) => openTerminalLink(tid, uri, labeled), readingPositions.get(tid));
    readingPositions.delete(tid);
  } else {
    views.delete(tid);
    host.appendChild(v.el);
  }
  v.setThread(state.terminals[tid]);
  views.set(tid, v);
  return v;
}

function setEmptyState(mode) {
  els.emptyHint.style.display = 'flex';
  const ws = activeWorkspace();
  if (mode === 'workspace' && ws) {
    const saved = hasCommand(ws);
    const template = workspaceTemplate(ws);
    const layout = !!template && !commandTemplate(template);
    document.getElementById('empty-restore-template').classList.toggle('hidden', !layout);
    const custom = document.getElementById('empty-add-custom');
    custom.querySelector('span').textContent = saved ? tr('查看并运行', 'Review and run') : tr('运行命令', 'Run command');
    custom.classList.toggle('primary', saved && !layout);
    document.getElementById('empty-add-codex').classList.toggle('primary', !saved && !layout);
    els.emptyTitle.textContent = layout ? tr('重新打开工作区模板', 'Reopen workspace template') : saved ? tr('已保存自定义命令', 'Custom command saved') : tr('添加终端', 'Add a terminal');
    els.emptySub.textContent = layout ? template.name + tr(' · 启动时会运行模板中的命令', ' · Opening the layout runs its commands') : ws.name + (saved
      ? tr(' · 运行前可查看和编辑命令', ' · Review or edit the command before running it here')
      : tr(' · 选择下方操作，在此工作区打开终端', ' · Choose a terminal to open in this workspace'));
    els.emptyActions.classList.remove('hidden');
    els.emptyTip.textContent = tr('左侧「新建独立工作区」会创建新的工作区', 'Use New workspace on the left for a separate workspace');
  } else {
    els.emptyTitle.innerHTML = 'cmux<span>win</span>';
    els.emptySub.textContent = tr('Windows 本地终端、SSH、Jupyter 和远程 Codex', 'Local Windows terminals, SSH, Jupyter and remote Codex');
    els.emptyActions.classList.add('hidden');
    els.emptyTip.textContent = tr('从左侧「新建独立工作区」开始 · Ctrl+K 打开命令面板', 'Start a workspace on the left · Ctrl+K opens the command palette');
  }
}

function renderLayout() {
  const ws = activeWorkspace();
  els.root.innerHTML = '';
  if (!ws) {
    for (const tid of [...views.keys()]) disposeView(tid);
    setEmptyState('none');
    renderTopbar();
    return;
  }
  const leaves = iterLeaves(ws.layout);
  if (!leaves.length) {
    pruneViews();
    setEmptyState('workspace');
    return;
  }
  els.emptyHint.style.display = 'none';
  ensureActivePane();
  const frag = document.createDocumentFragment();
  frag.appendChild(renderNode(ws, ws.layout));
  els.root.appendChild(frag);
  // Open xterm only after the pane and its split ancestors have a real size.
  for (const host of els.root.querySelectorAll('.term-host[data-view-id]')) {
    const tid = host.dataset.viewId;
    const view = ensureView(tid, host);
    if (!state.terminals[tid]?.alive) view.setAlive(false);
  }
  pruneViews();
  requestAnimationFrame(() => {
    els.root.querySelectorAll('.tab.active').forEach((tab) => tab.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
    fitAllViews();
    const target = focusedTerminalId && views.get(focusedTerminalId);
    if (target && !document.querySelector('dialog[open], #workspace-tasks:not(.hidden), .modal-backdrop:not(.hidden)') &&
        !document.activeElement.closest('input, textarea, select, #sidebar-divider, #sidebar .list-toggle, #task-section button, [contenteditable=true]')) target.focus();
  });
}

function renderNode(ws, node) {
  if (node.type === 'leaf') return renderLeaf(ws, node);
  const wrap = document.createElement('div');
  wrap.className = 'split dir-' + (node.dir === 'col' ? 'col' : 'row');
  const ratio = typeof node.ratio === 'number' ? node.ratio : 0.5;
  const childA = document.createElement('div');
  childA.className = 'split-child';
  childA.style.flex = `${ratio} 1 0%`;
  childA.appendChild(renderNode(ws, node.a));
  const divider = document.createElement('div');
  divider.className = 'split-divider';
  const childB = document.createElement('div');
  childB.className = 'split-child';
  childB.style.flex = `${1 - ratio} 1 0%`;
  childB.appendChild(renderNode(ws, node.b));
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
  const local = custom || term.kind === 'shell';
  const info = term.recovery;
  const agent = programName(info?.program);
  const cwd = info?.cwd ?? term.spec.local_cwd;
  const panel = document.createElement('div');
  panel.className = 'pane-empty pending-terminal';
  const message = document.createElement('strong');
  if (local) {
    message.textContent = [term.tab_name || term.title, agent].filter(Boolean).join(' · ');
    const location = document.createElement('div');
    location.className = 'recovery-directory';
    const label = document.createElement('span');
    label.textContent = info?.observed ? tr('上次工作目录', 'Last working directory') : tr('启动目录', 'Launch directory');
    const path = document.createElement('code');
    path.textContent = cwd || tr('默认目录（上次路径未知）', 'Default directory (previous path unknown)');
    location.append(label, path);
    panel.append(message, location);
  } else {
    message.textContent = term.kind === 'jupyter'
      ? tr('如需 Token，请先在「管理服务器」中重新填写，再接入原终端。', 'If a token is required, enter it in Manage servers before reconnecting.')
      : term.state === 'paused' ? tr('已恢复标签，尚未执行命令', 'Tab restored. The command has not run yet.') : tr('终端启动失败', 'Terminal failed to start');
    panel.appendChild(message);
  }
  if (term.state_detail) {
    const detail = document.createElement('span');
    detail.textContent = term.state_detail;
    panel.appendChild(detail);
  }
  const actions = document.createElement('div');
  actions.className = 'recovery-actions';
  function addAction(label, mode = '', command = '') {
    const button = document.createElement('button');
    button.className = actions.childElementCount ? 'btn subtle' : 'btn primary';
    button.textContent = label;
    button.addEventListener('click', async () => {
      if (term.kind === 'task') return window.workspaceTasks.open({id: term.spec.task_id});
      if (command) {
        // A script may start with a relative cd. Always replay it from its original directory.
        const dir = mode === 'agent' ? cwd : term.spec.local_cwd;
        const prompt = mode === 'agent' ? label : tr('运行保存的命令？', 'Run the saved command?');
        const summary = (dir || tr('默认目录', 'Default directory')) + '\n\n' + command;
        if (!await confirmDialog(prompt, summary, tr('运行命令', 'Run command'), false)) return;
      }
      if (!button.isConnected || !pendingTerminal(state.terminals[term.id])) return;
      for (const item of actions.children) item.disabled = true;
      try {
        const grid = launchGrid(term.kind, button.closest('.pane'));
        await api('/api/terminals/' + term.id + '/start', { method: 'POST', body: {grid, mode} });
        await refreshState();
      } catch (e) {
        showToast(e.message, 'error', 5000);
        for (const item of actions.children) item.disabled = false;
      }
    });
    actions.appendChild(button);
  }
  if (local) {
    if (agent && info?.resume_command) {
      const action = info.has_session ? tr('恢复会话', 'Resume session') : tr('选择会话', 'Select session');
      addAction(action, 'agent', info.resume_command);
    }
    if (custom) addAction(tr('查看并运行', 'Review and run'), '', term.spec.command);
    addAction(custom || info?.resume_command ? tr('打开普通终端', 'Open shell') : tr('恢复终端', 'Reopen terminal'), 'shell');
    if (term.state === 'failed' && cwd) addAction(tr('在默认目录打开', 'Open in default directory'), 'home');
  } else {
    addAction(term.kind === 'jupyter' ? tr('重新连接', 'Reconnect')
      : term.kind === 'task' ? tr('在任务中查看', 'View in Tasks') : tr('重试启动', 'Retry'));
  }
  panel.appendChild(actions);
  host.appendChild(panel);
}

async function renameTab(tid) {
  const term = state.terminals[tid];
  if (!term) return;
  const result = await showDialog({
    title: tr('重命名终端标签', 'Rename terminal tab'),
    description: tr('只修改这个标签。留空保存后，自动跟随终端标题。', 'Only this tab changes. Clear the name and save to follow the terminal title.'),
    fields: [{ name: 'name', label: tr('标签名称', 'Tab name'), value: term.tab_name,
      placeholder: term.cli_title || term.title, optional: true, maxLength: 100 }],
    confirmText: tr('保存', 'Save'),
  });
  if (!result || result.name === (term.tab_name || '')) return;
  try {
    const {terminal} = await api('/api/terminals/' + encodeURIComponent(tid) + '/rename', {method: 'POST', body: result});
    // Preserve any newer program title or activity received while saving.
    const current = state.terminals[tid];
    if (current) applyTerminalUpdate({...current, tab_name: terminal.tab_name});
  } catch (e) {
    showToast(tr('重命名失败：', 'Could not rename tab. ') + e.message, 'error', 5000);
  }
}

function setTabTitle(title, term) {
  const id = term.spec?.profile_id;
  const server = profileById(id)?.name;
  const path = pendingTerminal(term) && (term.recovery?.cwd ?? term.spec?.local_cwd);
  const folder = path && path.split(/[\\/]/).filter(Boolean).pop();
  const label = term.tab_name || term.cli_title || (folder && term.kind === 'shell'
    ? (programName(term.recovery?.program) || term.title) + ' · ' + folder : '');
  if (label) {
    const number = term.spec?.jupyter_terminal;
    title.textContent = label;
    title.title = [...new Set([label, term.cli_title, server, term.title, path, number && '#' + number].filter(Boolean))].join(' · ');
    return;
  }
  if (term.kind === 'jupyter') {
    const name = term.spec?.jupyter_terminal;
    const host = server || term.subtitle;
    const custom = term.title === 'Jupyter · ' + (term.subtitle || server) ? '' : term.title;
    const number = name && '#' + name;
    title.textContent = [number, custom || host || 'Jupyter'].filter(Boolean).join(' · ');
    title.title = ['Jupyter', host, number, custom].filter(Boolean).join(' · ');
    return;
  }
  title.textContent = server && id !== 'default' ? server + ' · ' + term.title : term.title;
  const subtitle = ['shell', 'custom'].includes(term.kind) && language() === 'en'
    ? term.subtitle?.replace(/^本机 · /, 'Local · ').replace(/ · 自定义$/, ' · Custom')
    : term.subtitle;
  title.title = [server, term.title, subtitle, path].filter(Boolean).join(' · ');
}

function renderLeaf(ws, leaf) {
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
    const icon = document.createElement('button');
    icon.className = 'kind-icon tab-rename ' + meta.cls;
    icon.title = tr('重命名终端标签', 'Rename terminal tab');
    icon.innerHTML = iconSvg(meta.icon) + iconSvg('edit');
    icon.addEventListener('click', ev => {
      ev.stopPropagation();
      renameTab(tid);
    });
    const title = document.createElement('span');
    title.className = 'tab-title';
    title.addEventListener('dblclick', () => renameTab(tid));
    setTabTitle(title, t);
    const dot = document.createElement('span');
    setTabStatus(dot, t);
    const closeBtn = document.createElement('button');
    closeBtn.className = 'tab-close';
    closeBtn.textContent = '×';
    closeBtn.title = t.kind === 'jupyter' ? tr('断开连接，保留远端终端', 'Disconnect and keep the remote terminal running') : tr('关闭标签', 'Close tab');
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
  addBtn.title = tr('新建 ', 'New ') + kindOf(preferredKind(state.terminals[activeTid])).label + tr(' 标签 · ', ' tab · ') + (selectedProfile()?.name || '');
  addBtn.addEventListener('click', () => {
    focusedPaneId = leaf.id;
    addTerminalToWorkspace(preferredKind(state.terminals[activeTid]));
  });
  tabbar.appendChild(addBtn);
  const header = document.createElement('div');
  header.className = 'pane-header';
  header.appendChild(tabbar);
  pane.appendChild(header);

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
  if (active?.kind === 'codex') {
    host.classList.add('codex');
    const history = document.createElement('button');
    history.className = 'btn subtle small codex-history-open';
    history.textContent = tr('会话记录', 'Conversation');
    history.title = tr('查看远端保存的提问和回答', 'Read questions and replies saved by the remote server');
    history.disabled = !active.alive || !active.spec.thread_id || !!active.spec.thread_empty;
    history.addEventListener('click', () => views.get(activeTid)?.openHistory());
    header.appendChild(history);
  }
  if (active?.has_restored_output) {
    const previous = document.createElement('button');
    previous.className = 'btn subtle small restored-output';
    previous.textContent = tr('上次输出', 'Previous output');
    previous.title = tr('查看重启前保存的终端文字', 'View terminal output saved before restart');
    previous.addEventListener('click', async () => {
      previous.disabled = true;
      try {
        const {text} = await api('/api/terminals/' + activeTid + '/restored-output');
        if (!previous.isConnected) return;
        await showDialog({title:tr('重启前的终端输出', 'Terminal output before restart'), description:text, transcript:true,
          confirmText:tr('关闭', 'Close'), cancelText:null});
      } catch (e) {
        showToast(e.message, 'error', 5000);
      } finally {
        previous.disabled = false;
      }
    });
    header.appendChild(previous);
  }
  if (pendingTerminal(active)) {
    renderPendingTerminal(host, active);
  } else if (activeTid) {
    host.dataset.viewId = activeTid;
  } else {
    const empty = document.createElement('div');
    empty.className = 'pane-empty';
    empty.textContent = tr('空面板', 'Empty pane');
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
    empty.textContent = tr('暂无通知', 'No notifications');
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
  const action = {blocked: tr('等待你的操作', 'Needs your input'), done: tr('本轮已完成', 'Turn complete'), error: tr('本轮失败', 'Turn failed')}[n.state];
  const title = action
    ? [programName(n.program) || n.title, action].filter(Boolean).join(' · ')
    : (n.title || tr('终端通知', 'Terminal notification'));
  const body = [n.workspace_name, action ? n.title : n.detail || n.title].filter(Boolean).join(' · ');
  if (window.cmuxDesktop?.api?.notify) {
    window.cmuxDesktop.api.notify(n.workspace_name || 'cmux-win', title).catch(() => {});
  }
  if (!window.Notification || Notification.permission !== 'granted') return;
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
  leaveTaskSession();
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


function jupyterPreviewMessage() {
  return tr('Jupyter 终端不支持端口预览', 'Port previews are unavailable for Jupyter terminals');
}

// Local tasks and shells may run an agent too. Its name and the server
// selected for *new* sessions do not determine where this port is listening.
function terminalBrowserProfile(term) {
  return remoteKinds.includes(term?.kind)
    ? term.spec?.profile_id || 'default' : undefined;
}

let browserCurrent;
let browserPending;

function previewPending(request) {
  browserPending = request;
  for (const id of ['browser-go', 'browser-refresh', 'browser-external']) {
    document.getElementById(id).disabled = !!request;
  }
  document.getElementById('browser-go').textContent = request ? tr('连接中…', 'Connecting…') : tr('打开', 'Open');
}

function closeCodexPreview(lease) {
  if (!lease) return;
  // The service also expires unused listeners if the desktop disappears.
  void api('/api/port-forward/close', {method:'POST', body:{lease}}).catch(() => {});
}

function toggleBrowser(force) {
  if (!els.browserPanel) return;
  const show = force === undefined ? els.browserPanel.classList.contains('hidden') : force;
  els.browserPanel.classList.toggle('hidden', !show);
  els.workspaceArea.classList.toggle('browser-open', show);
  if (show) {
    setTimeout(() => { fitAllViews(); try { els.browserUrl.focus(); } catch (e) {} }, 40);
  } else {
    if (browserPending) previewPending(null);
    if (browserCurrent?.lease) {
      closeCodexPreview(browserCurrent.lease);
      browserCurrent = null;
      els.browserFrame.src = 'about:blank';
      els.browserEmpty.classList.remove('hidden');
      document.getElementById('browser-target').classList.add('hidden');
    }
    setTimeout(() => fitAllViews(), 40);
  }
}

// Only forward addresses on the selected server's loopback interface.
// A URL reported by an automation surface has already been forwarded.
function browserAddress(raw) {
  let input = raw.trim();
  if (/^\d+$/.test(input)) input = 'localhost:' + input;
  if (!/^[a-z][\w+.-]*:\/\//i.test(input)) input = 'http://' + input;
  let url;
  try { url = new URL(input); }
  catch { throw new Error(tr('请输入有效的端口号或 HTTP(S) 地址', 'Enter a valid port or HTTP(S) URL')); }
  if (!/^https?:\/\/[^/@\\?#]+(?:[/?#]|$)/i.test(input) || /[\\\x00-\x1f]/.test(input) ||
      !url.hostname || url.username || url.password || url.port === '0') {
    throw new Error(tr('请使用端口号或不含账号密码的 HTTP(S) 地址', 'Use a port or HTTP(S) URL without credentials'));
  }
  // Servers often print their wildcard bind address as the preview URL.
  if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1';
  if (url.hostname === '[::]') url.hostname = '[::1]';
  return url;
}

function jupyterLoopback(url) {
  return url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
}

function loopbackPort(url) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    ? Number(url.port || (url.protocol === 'https:' ? 443 : 80)) : null;
}

async function resolveBrowserUrl(url, profile_id, previous, request) {
  let lease;
  if (profile_id) {
    if (profileById(profile_id)?.jupyter_url) throw new Error(jupyterPreviewMessage());
    const port = loopbackPort(url);
    if (!port) throw new Error(tr('远端预览仅支持 localhost 或端口号，访问其他网址请选「本机」', 'Remote previews require localhost or a port. Choose Local for other URLs.'));
    const forward = (codex) => api('/api/port-forward', {method:'POST', body:{profile_id, port, codex}});
    const reuse = previous?.lease && previous.profile === profile_id && previous.port === port;
    let result = await forward(reuse ? {lease:previous.lease} : undefined);
    if (result.confirm_codex) {
      if (request && browserPending !== request) return null;
      const [id, [host, serverPort, ingress], targetPort] = result.confirm_codex;
      if (id !== profile_id || targetPort !== port) throw new Error(tr('预览目标已变更', 'Preview target changed'));
      const server = result.name + ' (' + host + ':' + serverPort + (ingress && ingress !== host ? ' · ' + ingress : '') + ')';
      const target = '127.0.0.1:' + port;
      const consent = await confirmDialog(tr('通过 Codex 预览？', 'Preview through Codex?'),
        tr(`将在「${server}」的 Codex 环境中运行临时 Node.js 进程，仅连接该环境的 ${target}。请确认有权访问此服务。不会修改远端权限。`,
          `Start a temporary Node.js process in the Codex environment on ${server} to reach only ${target} there. Continue only if authorized. Remote permissions stay unchanged.`),
        tr('启动预览', 'Start preview'), false);
      if (!consent || (request && browserPending !== request)) return null;
      result = await forward({confirm:result.confirm_codex});
    }
    if (!Number.isInteger(result.local_port) || result.local_port < 1 || result.local_port > 65535) {
      throw new Error(tr('未能建立预览连接', 'Could not establish a preview connection'));
    }
    lease = result.lease;
    url.hostname = '127.0.0.1';
    url.port = String(result.local_port);
  }
  return {url:url.href, lease};
}

async function openExternalPage(raw) {
  if (!/^https?:\/\//i.test(raw)) throw new Error(tr('当前页面没有可打开的 HTTP(S) 地址', 'This page has no HTTP(S) URL to open'));
  const url = browserAddress(raw).href;
  const open = window.cmuxDesktop?.api?.open_external;
  if (open) {
    if (!await open(url)) throw new Error(tr('未能打开本机默认浏览器，请检查 Windows 默认应用设置', 'Could not open the browser. Check the default apps in Windows Settings.'));
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

async function openTerminalLink(tid, uri, labeled) {
  try {
    const term = state.terminals[tid];
    if (!term || !/^https?:\/\//i.test(uri)) return;
    const url = browserAddress(uri);
    const profile_id = terminalBrowserProfile(term);
    const preview = loopbackPort(url);
    if (term.kind === 'jupyter' && jupyterLoopback(url)) throw new Error(jupyterPreviewMessage());
    const title = preview ? (profile_id ? tr('在内置浏览器预览远端网页？', 'Preview the remote page here?') : tr('在内置浏览器预览本机网页？', 'Preview the local page here?'))
      : tr('在系统浏览器打开链接？', 'Open this link in your default browser?');
    if (labeled && !await confirmDialog(title, url.href, tr('打开', 'Open'), false)) return;
    if (preview) {
      const ws = state.workspaces.find(w => w.id === term.workspace_id);
      await window.workspaceBrowser.open({url: url.href, profile_id, workspace_id: term.workspace_id, task_id: ws?.task_id});
    } else {
      await openExternalPage(url.href);
    }
  } catch (e) {
    showToast(tr('打开失败：', 'Could not open. ') + e.message, 'error', 5000);
  }
}

async function browserNavigate(rawInput, external = false) {
  if (browserPending) return;
  const raw = rawInput.trim();
  if (!raw) return els.browserUrl.focus();
  const request = {};
  previewPending(request);
  try {
    const url = browserAddress(raw);
    const port = loopbackPort(url);
    const profile = port ? document.getElementById('wb-host').value : '';
    if (external && raw === browserCurrent?.input && profile === browserCurrent.profile && !browserCurrent.lease) {
      return await openExternalPage(browserCurrent.url);
    }
    const target = await resolveBrowserUrl(url, profile, external ? null : browserCurrent, request);
    if (!target) return;
    if (browserPending !== request) {
      if (target.lease !== browserCurrent?.lease) closeCodexPreview(target.lease);
      return;
    }
    if (external) {
      try { return await openExternalPage(target.url); }
      catch (e) { closeCodexPreview(target.lease); throw e; }
    }
    const label = document.getElementById('browser-target');
    label.classList.toggle('hidden', !port);
    label.textContent = port ? tr('正在预览 ', 'Previewing ') + (profileById(profile)?.name || profile || tr('本机', 'Local')) + ' · localhost:' + port : '';
    if (target.lease) label.textContent += tr(' · Codex 通道', ' · via Codex');
    if (browserCurrent?.lease !== target.lease) closeCodexPreview(browserCurrent?.lease);
    browserCurrent = {input: raw, ...target, profile, port};
    if (els.browserUrl.value.trim() === raw) els.browserUrl.value = raw;
    els.browserEmpty.classList.add('hidden');
    els.browserFrame.src = target.url;
  } catch (e) {
    if (browserPending === request) showToast(tr('打开失败：', 'Could not open. ') + e.message, 'error', 5000);
  } finally {
    if (browserPending === request) previewPending(null);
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
  if (refresh) refresh.addEventListener('click', () => browserNavigate(els.browserUrl.value));
  const external = document.getElementById('browser-external');
  if (external) external.addEventListener('click', () => browserNavigate(els.browserUrl.value, true));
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
  if (els.modalDialog) closeModal(els.modalDialog);
  if (els.modalDialog.classList.contains('transcript')) {
    els.dialogDesc.textContent = '';
    els.modalDialog.classList.remove('transcript');
  }
  if (resolve) resolve(result);
}

function showDialog(opts) {
  const o = opts || {};
  if (dialogResolver) closeDialog(null);
  return new Promise((resolve) => {
    dialogResolver = resolve;
    els.modalDialog.classList.toggle('transcript', !!o.transcript);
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
      const input = document.createElement(f.choices ? 'select' : 'input');
      input.className = 'modal-input';
      input.dataset.field = f.name || 'value';
      if (f.optional) input.dataset.optional = '1';
      if (f.choices) {
        for (const choice of f.choices) input.add(new Option(choice, choice));
      } else {
        input.value = f.value || '';
        input.placeholder = f.placeholder || '';
        if (f.maxLength) input.maxLength = f.maxLength;
      }
      input.addEventListener('input', () => input.classList.remove('invalid'));
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.isComposing) {
          ev.preventDefault();
          els.dialogConfirm.click();
        }
      });
      wrap.appendChild(lab);
      wrap.appendChild(input);
      els.dialogFields.appendChild(wrap);
    }
    els.dialogFields.classList.toggle('hidden', !fields.length);
    els.dialogConfirm.textContent = o.confirmText || tr('确定', 'OK');
    els.dialogConfirm.className = 'btn ' + (o.danger ? 'danger' : 'primary');
    els.dialogCancel.textContent = o.cancelText === undefined ? tr('取消', 'Cancel') : o.cancelText;
    els.dialogCancel.classList.toggle('hidden', o.cancelText === null);
    openModal(els.modalDialog, els.dialogFields.querySelector('select'));
    els.dialogDesc.scrollTop = o.transcript ? els.dialogDesc.scrollHeight : 0;
  });
}

async function promptDialog(title, label, value, confirmText, required = true) {
  const res = await showDialog({
    title,
    fields: [{ name: 'value', label, value: value || '', placeholder: label }],
    confirmText: confirmText || tr('确定', 'OK'),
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
    confirmText: confirmText || tr('确定', 'OK'),
    danger,
  }).then((res) => !!res);
}

const modalOpeners = new WeakMap();

function openModal(el, initialFocus) {
  modalOpeners.set(el, document.activeElement);
  el.classList.remove('hidden');
  const input = initialFocus ? null : el.querySelector('input:not([type="hidden"]):enabled');
  const target = initialFocus || input || el.querySelector('button:not(.hidden):enabled');
  target?.focus({ preventScroll: true });
  input?.select();
}

function closeModal(el) {
  if (el === els.modalConfig && configBusy) return;
  if (el === els.modalProfiles) {
    resetJupyterTest();
    els.jupyterToken.value = '';
  }
  if (el === els.modalCustom) {
    customEditor = null;
    customName.value = customCwd.value = customDistro.value = '';
    els.customCommand.value = '';
  }
  const opener = modalOpeners.get(el);
  modalOpeners.delete(el);
  el.classList.add('hidden');
  if (opener?.isConnected && opener !== document.body) opener.focus({ preventScroll: true });
}

let editingProfile = null;

async function editProfile(row) {
  if (row.dataset.id === 'default') {
    closeModal(els.modalProfiles);
    return openConfigModal();
  }
  try {
    const {config} = await api('/api/config');
    if (!row.isConnected || els.modalProfiles.classList.contains('hidden') || els.profileOverview.classList.contains('hidden')) return;
    const profile = config.profiles.find(item => item.id === row.dataset.id);
    if (!profile) throw new Error(tr('该服务器已删除，请重新选择', 'Server deleted. Choose another server.'));
    fillProfile(profile);
  } catch (e) {
    showToast(tr('读取服务器失败：', 'Could not load server settings. ') + e.message, 'error');
    refreshStatus();
  }
}

function renderProfileList(focusId = document.activeElement?.closest('#profile-list li')?.dataset.id) {
  // Use the sidebar's normalized list. The raw config stores the default
  // connection separately, and its placeholder values may represent 本机.
  const list = document.createDocumentFragment();
  let focus;
  for (const p of statusInfo.profiles) {
    const row = document.createElement('li');
    row.dataset.id = p.id;
    row.innerHTML = iconSvg('server');
    const info = document.createElement('div');
    info.className = 'profile-info';
    const name = document.createElement('strong');
    name.textContent = p.name;
    info.append(name);
    const line = text => {
      const target = document.createElement('span');
      target.textContent = text;
      info.append(target);
    };
    if (p.ssh_target) {
      const host = p.ssh_port ? p.ssh_target.replace(/(^|@)([^@]*:[^@]*)$/, '$1[$2]') : p.ssh_target;
      line('SSH ' + host + (p.ssh_port ? ':' + p.ssh_port : ''));
    }
    if (p.remote_host) {
      const host = p.remote_host.includes(':') ? '[' + p.remote_host + ']' : p.remote_host;
      line('Codex ' + host + (p.remote_port ? ':' + p.remote_port : ''));
    }
    if (p.jupyter_url) line('Jupyter · ' + p.jupyter_url);
    if (!p.jupyter_url && !p.ssh_target && !p.remote_host) line(tr('本地终端，尚未配置远端连接', 'Local terminal. No remote connection configured.'));
    row.append(info);
    const action = (label, run) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn small';
      button.textContent = label;
      button.setAttribute('aria-label', label + ' ' + p.name);
      button.addEventListener('click', run);
      row.append(button);
      return button;
    };
    if (p.id === statusInfo.active_profile) {
      row.setAttribute('aria-current', 'true');
      const current = document.createElement('span');
      current.className = 'profile-current';
      current.textContent = tr('当前选用', 'Active');
      row.append(current);
    } else {
      action(tr('选用', 'Use'), () => { if (!switchingProfile) selectProfile(p.id); });
    }
    const edit = action(p.id === 'default' ? tr('配置', 'Settings') : tr('编辑', 'Edit'), () => editProfile(row));
    edit.classList.add('subtle');
    if (p.id === focusId) focus = edit;
    list.append(row);
  }
  els.profileList.replaceChildren(list);
  if (focusId) (focus || els.profileNew).focus();
}

function showProfileList(focusId) {
  resetJupyterTest();
  editingProfile = null;
  els.profileForm.reset();
  els.profileForm.classList.add('hidden');
  els.profileOverview.classList.remove('hidden');
  els.modalProfiles.setAttribute('aria-labelledby', 'profiles-title');
  renderProfileList(focusId);
  if (!focusId) els.profileNew.focus();
}

function fillProfile(p) {
  editingProfile = p;
  els.profileOverview.classList.add('hidden');
  els.profileForm.classList.remove('hidden');
  els.modalProfiles.setAttribute('aria-labelledby', 'profile-editor-title');
  document.getElementById('profile-editor-title').textContent = p ? tr('编辑服务器', 'Edit server') : tr('添加服务器', 'Add server');
  els.profileDelete.classList.toggle('hidden', !p);
  els.profileError.classList.add('hidden');
  els.profileForm.reset();
  if (p) {
    for (const input of els.profileForm.querySelectorAll('input[name]')) {
      const value = p[input.name];
      if (value == null || (input.name === 'ssh_port' && !value)) continue;
      if (input.type === 'checkbox') input.checked = value;
      else input.value = value;
    }
  }
  els.profileKind.value = p?.jupyter_url ? 'jupyter' : 'ssh';
  els.profileKind.disabled = !!p;
  renderProfileFields();
  document.getElementById('profile-advanced').open = !!(p?.remote_host || p?.files_host);
  els.profileForm.querySelector('.profile-fields').scrollTop = 0;
  els.profileForm.elements.name.focus();
}

let jupyterTestRequest;

function resetJupyterTest() {
  jupyterTestRequest?.abort();
  jupyterTestRequest = null;
  els.jupyterResult.textContent = '';
  els.jupyterTest.disabled = false;
  els.profileError.classList.add('hidden');
}

function renderProfileFields() {
  resetJupyterTest();
  const jupyter = els.profileKind.value === 'jupyter';
  for (const [id, disabled] of [['profile-remote', jupyter], ['profile-jupyter', !jupyter]]) {
    const fields = document.getElementById(id);
    fields.disabled = disabled;
    fields.classList.toggle('hidden', disabled);
  }
  const raw = els.profileForm.elements.jupyter_url.value.trim();
  const remoteHttp = jupyter && URL.canParse(raw) && needsJupyterHttpConsent(new URL(raw));
  document.getElementById('jupyter-http').classList.toggle('hidden', !remoteHttp);
  if (!remoteHttp) els.jupyterAllowHttp.checked = false;
  const existing = jupyter && editingProfile?.jupyter_authenticated && sameJupyterServer();
  els.jupyterClear.parentElement.classList.toggle('hidden', !existing);
  if (!existing) els.jupyterClear.checked = false;
  els.jupyterToken.disabled = els.jupyterClear.checked;
  if (!jupyter || els.jupyterClear.checked) els.jupyterToken.value = '';
  els.jupyterToken.placeholder = existing && !els.jupyterClear.checked
    ? tr('留空保留本次会话的 Token', 'Leave blank to keep the current token')
    : tr('无需认证时留空', 'Leave blank for servers without authentication');
}

function needsJupyterHttpConsent(url) {
  return url.protocol === 'http:' && !jupyterLoopback(url);
}

function jupyterUrl(raw = els.profileForm.elements.jupyter_url.value.trim()) {
  if (!/^https?:\/\//i.test(raw) || !URL.canParse(raw) || /[\\?#\x00-\x1f]/.test(raw)) {
    throw new Error(tr('请输入完整的 Jupyter 根地址，去掉查询参数和片段，Token 请单独填写。', 'Enter the full Jupyter base URL without a query or fragment. Enter the token separately.'));
  }
  const url = new URL(raw);
  if (url.username || url.password || url.pathname.split('/').some(segment => ['lab', 'tree', 'notebooks'].includes(segment))) {
    throw new Error(tr('根地址不能包含账号密码或 /lab、/tree、/notebooks 页面路径。', 'Remove credentials and /lab, /tree or /notebooks page paths from the base URL.'));
  }
  if (needsJupyterHttpConsent(url) && !els.jupyterAllowHttp.checked) {
    throw new Error(tr('请使用 HTTPS，或为此服务器勾选「允许不安全的 HTTP 连接」。', 'Use HTTPS or select “Allow insecure HTTP connections” for this server.'));
  }
  return url.href.endsWith('/') ? url.href : url.href + '/';
}

function sameJupyterServer() {
  try {
    return !!editingProfile?.jupyter_url && jupyterUrl(editingProfile.jupyter_url) === jupyterUrl();
  } catch {
    return false;
  }
}

function jupyterSettings() {
  const jupyter_url = jupyterUrl();
  const token = els.jupyterToken.value.trim();
  return {
    jupyter_url,
    jupyter_allow_http: els.jupyterAllowHttp.checked || undefined,
    profile_id: sameJupyterServer() ? editingProfile.id : undefined,
    token: els.jupyterClear.checked ? '' : token || undefined,
  };
}

async function testJupyter() {
  resetJupyterTest();
  const request = jupyterTestRequest = new AbortController();
  els.jupyterTest.disabled = true;
  els.jupyterResult.textContent = tr('正在连接…', 'Connecting…');
  try {
    const {terminals} = await api('/api/jupyter/terminals', {
      method: 'POST', body: jupyterSettings(), signal: request.signal,
    });
    if (request.signal.aborted) return;
    els.jupyterResult.textContent = tr(`连接成功，已有 ${terminals.length} 个终端`, `Connected · ${terminals.length} running`);
  } catch (e) {
    if (request.signal.aborted) return;
    els.jupyterResult.textContent = '';
    els.profileError.textContent = e.message;
    els.profileError.classList.remove('hidden');
  } finally {
    if (!request.signal.aborted) els.jupyterTest.disabled = false;
  }
}

async function openProfiles() {
  if (!statusInfo.profiles) await refreshStatus();
  else refreshStatus();
  if (!statusInfo.profiles) return showToast(tr('无法读取服务器列表，请检查本机服务', 'Could not load servers. Check the local service.'), 'error');
  showProfileList();
  els.profileList.scrollTop = 0;
  openModal(els.modalProfiles, els.profileNew);
}

async function saveProfile(remove = false) {
  const form = els.profileForm;
  const old = editingProfile;
  const id = old?.id;
  let replacement, jupyter_auth;
  resetJupyterTest();
  try {
    if (remove) {
      if (!old || !await confirmDialog(tr('删除服务器', 'Delete server'), tr(`确定要删除「${old.name}」的连接设置？`, `Delete the connection settings for “${old.name}”?`), tr('删除服务器', 'Delete server'))) return;
    } else {
      const advanced = document.getElementById('profile-advanced');
      if (advanced.querySelector(':invalid')) advanced.open = true;
      if (!form.reportValidity()) return;
      const p = Object.fromEntries([...new FormData(form)].map(([k, v]) => [k, v.trim()]));
      if (!p.name) throw new Error(tr('请输入服务器名称', 'Enter a server name'));
      p.id = id || 'srv-' + crypto.getRandomValues(new Uint32Array(2)).join('-');
      if (els.profileKind.value === 'jupyter') {
        const {jupyter_url, jupyter_allow_http, token} = jupyterSettings();
        replacement = {id: p.id, name: p.name, jupyter_url, jupyter_allow_http};
        if (token !== undefined) jupyter_auth = {profile_id: p.id, token};
      } else {
        if (!p.ssh_target && !p.remote_host) throw new Error(tr('请输入 SSH 目标或 Codex 主机', 'Enter an SSH target or a Codex host'));
        if (p.remote_host && !p.token_file) {
          advanced.open = true;
          form.elements.token_file.focus();
          throw new Error(tr('请填写本机令牌文件路径', 'Enter the local token file path'));
        }
        p.ssh_port = Number(p.ssh_port || 0);
        p.tmux = form.elements.tmux.checked;
        p.integration = form.elements.integration.checked;
        p.remote_port = Number(p.remote_port || 443);
        p.remote_ingress_host ||= p.remote_host;
        p.upload_dir ||= '/tmp/cmux-uploads';
        p.tls = form.elements.tls.checked;
        replacement = p;
      }
    }
    form.querySelectorAll('button').forEach((button) => { button.disabled = true; });
    // Only custom profiles belong in config.profiles. Keep the complete
    // records, including fields omitted from the public status response.
    const {config} = await api('/api/config');
    const profiles = config.profiles;
    if (old) {
      const index = profiles.findIndex(item => item.id === id);
      if (index < 0 || JSON.stringify(profiles[index]) !== JSON.stringify(old)) {
        refreshStatus();
        throw new Error(tr('该服务器的配置已变化，请返回列表重新打开', 'Server settings changed. Reopen the server from the list.'));
      }
      if (remove) profiles.splice(index, 1);
      else profiles[index] = replacement;
    } else profiles.push(replacement);
    const active_profile = remove ? (config.active_profile === id ? 'default' : config.active_profile) : replacement.id;
    const saved = profiles.map(({jupyter_authenticated, ...profile}) => profile);
    await api('/api/config', { method: 'POST', body: { profiles: saved, active_profile, jupyter_auth } });
    els.jupyterToken.value = '';
    if (remove || (old && old.default_remote_cwd !== form.elements.default_remote_cwd.value.trim())) {
      localStorage.removeItem(remoteCwdKey(id));
    }
    await refreshStatus();
    if (!els.modalProfiles.classList.contains('hidden')) showProfileList(active_profile);
    showToast(remove ? tr('已删除服务器', 'Server deleted') : tr('已保存并选用服务器', 'Server saved and selected'), 'ok');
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
  els.profileNew.addEventListener('click', () => fillProfile(null));
  els.profileKind.addEventListener('change', renderProfileFields);
  els.profileForm.elements.jupyter_url.addEventListener('input', () => {
    // Neither a pasted token nor HTTP consent follows a destination edit.
    els.jupyterAllowHttp.checked = false;
    els.jupyterToken.value = '';
    renderProfileFields();
  });
  els.jupyterAllowHttp.addEventListener('change', renderProfileFields);
  els.jupyterClear.addEventListener('change', renderProfileFields);
  els.jupyterToken.addEventListener('input', resetJupyterTest);
  els.jupyterTest.addEventListener('click', testJupyter);
  document.getElementById('profile-cancel').addEventListener('click', () => showProfileList(editingProfile?.id));
  els.profileDelete.addEventListener('click', () => saveProfile(true));
  els.profileForm.addEventListener('submit', (event) => {
    event.preventDefault();
    saveProfile();
  });
}

async function openConfigModal() {
  if (configBusy) return;
  if (previousService || reopenRequired) {
    openModal(els.modalConfig, previousService ? configRecheck : null);
    return;
  }
  try {
    configPayloadData = await api('/api/config');
    renderConfigForm(configPayloadData);
    showConfigMsg('', null);
    els.modalConfig.classList.remove('show-updates');
    openModal(els.modalConfig);
    if (configPayloadData.restart_required) {
      showConfigMsg(tr(`配置已修改，${configPayloadData.restart_fields.join('、')} 需重启服务后生效。`, `Restart the service to apply changes to ${configPayloadData.restart_fields.join(', ')}.`), 'warn');
    }
  } catch (e) {
    showToast(tr('读取配置失败：', 'Could not load settings. ') + e.message, 'error', 5000);
  }
}

function renderConfigForm(payload, preserve = false) {
  const cfg = payload.config || {};
  const expanded = new Set(preserve ? [...els.configForm.querySelectorAll('details[open]')].map(d => d.id) : []);
  const scroll = preserve ? els.configForm.scrollTop : 0;
  els.configForm.innerHTML = '';
  const groups = {};
  for (const [name, group] of Object.entries(configGroups())) {
    const details = document.createElement('details');
    details.id = 'config-' + name;
    details.open = expanded.has(details.id);
    const summary = document.createElement('summary');
    const hint = document.createElement('span');
    hint.textContent = group.hint;
    summary.append(group.label, hint);
    details.appendChild(summary);
    details.addEventListener('toggle', () => {
      if (details.open && summary.getBoundingClientRect().top > els.configForm.getBoundingClientRect().top + 70) {
        els.configForm.scrollTop += summary.getBoundingClientRect().top - els.configForm.getBoundingClientRect().top - 1;
      }
    });
    groups[name] = details;
  }
  const profiles = payload.shell_profiles || shellProfiles || [];
  for (const f of configFields()) {
    const row = document.createElement('div');
    row.className = 'config-row';
    const keyBox = document.createElement('div');
    keyBox.className = 'config-key';
    const lab = document.createElement('label');
    lab.htmlFor = 'setting-' + f.key;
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
      sel.setAttribute('aria-label', f.label);
      const opts = f.key === 'shell_profile'
        ? (profiles.length ? profiles : [{ id: 'powershell', label: 'PowerShell' }])
        : f.key === 'language' ? [{id: 'zh-CN', label: '简体中文'}, {id: 'en', label: 'English'}]
        : f.key === 'terminal_background_views' ? backgroundChoices()
        : f.key === 'terminal_newline' ? [
          { id: 'shift', label: 'Shift + Enter' },
          { id: 'ctrl', label: 'Ctrl + Enter' },
          { id: 'alt', label: 'Alt + Enter' },
          { id: 'off', label: tr('交给终端程序处理', 'Let the terminal program decide') },
        ] : rendererChoices();
      for (const o of opts) {
        if (o.available === false) continue;
        const opt = document.createElement('option');
        opt.value = o.id;
        opt.textContent = o.label || o.id;
        sel.appendChild(opt);
      }
      sel.value = cfg[f.key] !== undefined ? cfg[f.key] : (opts[0] ? opts[0].id : '');
      if (f.key === 'language') sel.value = language();
      if (f.key === 'terminal_newline') sel.value = newlineShortcut();
      if (f.key === 'terminal_background_views') sel.value = String(backgroundLimit());
      if (f.key === 'terminal_renderer') {
        sel.value = rendererMode();
        const hint = keyBox.querySelector('small');
        const update = () => { hint.textContent = rendererHint(sel.value); };
        sel.addEventListener('change', update);
        update();
      }
      row.appendChild(sel);
    } else if (f.type === 'checkbox') {
      const wrap = document.createElement('label');
      wrap.className = 'config-check';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.dataset.key = f.key;
      cb.checked = !!cfg[f.key];
      const txt = document.createElement('span');
      txt.textContent = cb.checked ? tr('开启', 'On') : tr('关闭', 'Off');
      cb.addEventListener('change', () => { txt.textContent = cb.checked ? tr('开启', 'On') : tr('关闭', 'Off'); });
      wrap.appendChild(cb);
      wrap.appendChild(txt);
      row.appendChild(wrap);
    } else {
      const input = document.createElement('input');
      input.className = 'config-input';
      input.dataset.key = f.key;
      input.type = f.type;
      input.value = cfg[f.key] ?? f.initial ?? '';
      if (f.type === 'number') {
        input.min = f.min;
        input.max = f.max;
        input.step = '1';
      }
      if (f.unit) {
        const box = document.createElement('div');
        box.className = 'config-quantity';
        const unit = document.createElement('span');
        unit.textContent = f.unit;
        box.append(input, unit);
        row.appendChild(box);
      } else row.appendChild(input);
    }
    const control = row.querySelector('[data-key]');
    control.id = lab.htmlFor;
    if (f.hint) {
      const hint = keyBox.querySelector('small');
      hint.id = control.id + '-hint';
      control.setAttribute('aria-describedby', hint.id);
    }
    (groups[f.group] || els.configForm).appendChild(row);
  }
  els.configFilePath.textContent = tr('配置文件　', 'Settings file · ') + (payload.config_file || '');
  groups.advanced.appendChild(els.configFilePath);
  els.configForm.append(...Object.values(groups));
  els.configForm.scrollTop = scroll;
  initialSettings = otherSettings();
}

// A language-only save should not change shared server settings or depend
// on validation of unrelated connection fields.
function otherSettings() {
  return JSON.stringify([...els.configForm.querySelectorAll('[data-key]:not([data-key="language"])')]
    .map(input => input.type === 'checkbox' ? input.checked : input.value));
}

function collectConfigForm() {
  const out = {};
  for (const f of configFields()) {
    if (f.local) continue;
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

const saveButton = document.getElementById('config-save');
const restartButton = document.getElementById('config-save-restart');
const configRecheck = document.getElementById('config-recheck');
let configBusy = false;
let previousService = '';
let reopenRequired = false;

function setConfigBusy(busy) {
  configBusy = busy;
  const locked = busy || !!previousService || reopenRequired;
  saveButton.disabled = restartButton.disabled = locked;
  els.configForm.inert = locked;
  document.getElementById('update-entry').inert = locked;
  restartButton.classList.toggle('hidden', !busy && locked);
  saveButton.classList.toggle('hidden', !busy && locked);
  configRecheck.classList.toggle('hidden', busy || !previousService);
  document.querySelector('[data-close="modal-config"]').disabled = busy;
}

async function waitForService() {
  setConfigBusy(true);
  showConfigMsg(tr('正在重启服务，等待工作区恢复…', 'Restarting the service and restoring workspaces…'), 'ok');
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 350));
    try {
      const ready = await api('/api/ready', {signal: AbortSignal.timeout(1500)});
      // The old service can still respond while draining its connections.
      if (ready.app === 'cmux-win' && ready.instance && ready.instance !== previousService) {
        location.reload();
        return;
      }
    } catch {
      // There is no listener between the two service processes.
    }
  }
  showConfigMsg(tr('配置已保存。服务尚未就绪，请重新检查，或重新打开 cmux-win。', 'Settings saved. The service is still starting. Check again or reopen cmux-win.'), 'warn');
  setConfigBusy(false);
}

async function saveConfigForm(restart) {
  if (configBusy || previousService || reopenRequired) return;
  const body = collectConfigForm();
  const renderer = els.configForm.querySelector('[data-key="terminal_renderer"]').value;
  const newline = els.configForm.querySelector('[data-key="terminal_newline"]').value;
  const background = els.configForm.querySelector('[data-key="terminal_background_views"]').value;
  const chosenLanguage = els.configForm.querySelector('[data-key="language"]').value;
  if (!restart && chosenLanguage !== language() && otherSettings() === initialSettings) {
    saveLanguage(chosenLanguage);
    renderConfigForm(configPayloadData, true);
    showConfigMsg(tr('界面语言已保存。', 'Language saved.'), 'ok');
    return;
  }
  for (const field of configFields()) {
    if (field.local) continue;
    const value = body[field.key];
    let error = '';
    if (field.type === 'number' && (!Number.isInteger(value) || value < field.min || value > field.max)) {
      error = tr(`${field.label}请输入 ${field.min} 至 ${field.max} 之间的整数`,
        `Enter a whole number from ${field.min} to ${field.max} for ${field.label}.`);
    } else if (field.type === 'text' && !value) {
      error = tr('请填写' + field.label, field.label + ' is required.');
    } else if (field.key === 'proxy_port' && value === body.port) {
      error = tr('本地服务端口与 WS 代理端口不能相同', 'The service and WebSocket proxy need different ports.');
    }
    if (error) {
      const input = document.getElementById('setting-' + field.key);
      const details = input.closest('details');
      if (details) details.open = true;
      showConfigMsg(error, 'error');
      input.focus({ preventScroll: true });
      input.scrollIntoView({ block: 'nearest' });
      return;
    }
  }
  setConfigBusy(true);
  if (restart) restartButton.textContent = tr('正在保存…', 'Saving…');
  try {
    const res = await api('/api/config', { method: 'POST', body, signal: AbortSignal.timeout(15000) });
    if (configPayloadData.config.default_remote_cwd !== res.config.default_remote_cwd) {
      localStorage.removeItem(remoteCwdKey('default'));
    }
    // Change the view only after Save succeeds. The service owns the live PTY.
    saveNewlineShortcut(newline);
    saveLanguage(chosenLanguage);
    localStorage.setItem(backgroundKey, background);
    applyScrollback(res.config?.terminal_scrollback);
    pruneViews();
    if (saveRenderer(renderer)) {
      fallbackReason = '';
      for (const tid of [...views.keys()]) disposeView(tid);
      renderLayout();
    }
    configPayloadData = res;
    if (res.shell_profiles) shellProfiles = res.shell_profiles;
    if (res.config && res.config.shell_profile) {
      shellProfileId = res.config.shell_profile;
      localStorage.setItem('cmux-win:shell-profile', shellProfileId);
    }
    renderShellSelect();
    renderConfigForm(res, true);
    if (!restart) {
      await refreshStatus();
      if (res.restart_required) {
        showConfigMsg(tr(`已保存。${res.restart_fields.join('、')} 需重启服务后生效。`, `Settings saved. Restart the service to apply changes to ${res.restart_fields.join(', ')}.`), 'warn');
      } else {
        showConfigMsg(tr('配置已保存并生效。', 'Settings saved and applied.'), 'ok');
      }
      return;
    }
    restartButton.textContent = tr('正在重启…', 'Restarting…');
    try {
      const ack = await api('/api/restart', {method:'POST', body:{}, signal:AbortSignal.timeout(5000)});
      if (!ack.ok || !ack.instance) throw new Error(tr('未收到服务实例标识', 'No service instance ID received'));
      if (res.restart_fields?.includes('port')) {
        // The desktop window is bound to its original loopback origin.
        reopenRequired = true;
        showConfigMsg(tr('已保存并请求重启。本地服务端口已变更，请重新打开 cmux-win。', 'Settings saved and restart requested. Reopen cmux-win to use the new port.'), 'warn');
        return;
      }
      previousService = ack.instance;
      await waitForService();
    } catch (e) {
      showConfigMsg(tr('已保存配置，无法确认服务重启状态。请重新打开 cmux-win。', 'Settings saved. Could not confirm the restart. Reopen cmux-win. ') + e.message, 'error');
    }
  } catch (e) {
    showConfigMsg(tr('保存失败：', 'Could not save. ') + e.message, 'error');
  } finally {
    if (!previousService) {
      restartButton.textContent = tr('保存并重启服务', 'Save and restart service');
      setConfigBusy(false);
    }
  }
}

function buildPaletteActions() {
  const profile = selectedProfile();
  const actions = [];
  for (const kind of availableRemoteKinds(profile)) {
    const label = kind === 'codex' ? tr('远程 Codex', 'Remote Codex') : kindOf(kind).label;
    const shortcut = (key) => els.splitKind.value === kind ? 'Ctrl+Shift+' + key : profile.name;
    actions.push(
      { label: tr(`新建${label} 工作区`, `New ${label} workspace`), hint: shortcut('T'), run: () => createWorkspace(kind) },
      { label: tr(`在当前面板新建${label} 标签`, `New ${label} tab in this pane`), hint: profile.name, run: () => addTerminalToWorkspace(kind) },
      { label: tr(`向右分屏（${label}）`, `Split right (${label})`), hint: shortcut('D'), run: () => splitActive('row', kind) },
      { label: tr(`向下分屏（${label}）`, `Split down (${label})`), hint: shortcut('E'), run: () => splitActive('col', kind) },
    );
  }
  actions.push(
    { label: tr('管理服务器', 'Manage servers'), hint: 'SSH / Codex / Jupyter', run: openProfiles },
    { label: tr('新建本地终端工作区', 'New local terminal workspace'), hint: shellLabel(currentShellProfile()), run: () => createWorkspace('shell') },
    { label: tr('在新工作区运行命令', 'Run command in a new workspace'), hint: shellLabel(currentShellProfile()), run: () => openCustom() },
    { label: tr('在当前面板新建本地终端标签', 'New local terminal tab in this pane'), hint: shellLabel(currentShellProfile()), run: () => addTerminalToWorkspace('shell') },
    {
      label: tr('关闭当前标签', 'Close current tab'),
      hint: tr('当前终端', 'Current terminal'),
      run: () => {
        const ws = activeWorkspace();
        const pane = ensureActivePane();
        if (ws && pane && focusedTerminalId && pane.tabs.includes(focusedTerminalId)) closeTab(ws, pane, focusedTerminalId);
      },
    },
    {
      label: tr('关闭当前面板', 'Close current pane'),
      hint: tr('连同其中所有标签', 'Including all its tabs'),
      run: () => {
        const ws = activeWorkspace();
        const pane = ensureActivePane();
        if (ws && pane) closePane(ws, pane.id);
      },
    },
    {
      label: tr('重命名当前终端标签', 'Rename current terminal tab'),
      hint: tr('双击标签名', 'Double-click tab title'),
      run: () => renameTab(focusedTerminalId),
    },
    {
      label: tr('重命名当前工作区', 'Rename current workspace'),
      hint: '✎',
      run: async () => {
        const ws = activeWorkspace();
        if (!ws) return;
        const name = await promptDialog(tr('重命名工作区', 'Rename workspace'), tr('工作区名称', 'Workspace name'), ws.name, tr('重命名', 'Rename'));
        if (name) wsAction(ws.id, 'rename', { name });
      },
    },
    { label: tr('打开通知面板', 'Open notifications'), hint: '🔔', run: () => toggleNotifyPanel(true) },
    { label: tr('内置浏览器 / 远端端口预览', 'Browser and remote port preview'), hint: tr('localhost:端口', 'localhost:port'), run: () => toggleBrowser(true) },
    {
      label: tr('关闭当前工作区', 'Close current workspace'),
      hint: tr('连同其中所有终端', 'Including all its terminals'),
      run: async () => {
        const ws = activeWorkspace();
        if (!ws) return;
        if (await confirmDialog(tr('关闭工作区', 'Close workspace'), tr(`关闭「${ws.name}」及其所有终端？`, `Close “${ws.name}” and all its terminals?`), tr('关闭工作区', 'Close workspace'))) {
          deleteWorkspace(ws.id);
        }
      },
    },
    { label: tr('配置信息', 'Settings'), hint: '⚙', run: () => openConfigModal() },
    { label: tr('切换主题（深色 / 浅色）', 'Toggle dark or light theme'), hint: tr('外观', 'Appearance'), run: () => toggleTheme() },
    { label: tr('折叠 / 展开侧栏', 'Toggle sidebar'), hint: 'Ctrl+Shift+B', run: () => toggleSidebar() },
  );
  for (const tpl of availableTemplates()) {
    actions.push({
      label: tr(`模板：${tpl.name || tpl.id}`, `Template · ${tpl.name || tpl.id}`),
      hint: tpl.description || tr('新建工作区', 'New workspace'),
      run: () => useTemplate(tpl.id),
    });
  }
  actions.push({
    label: tr('将当前工作区保存为模板…', 'Save workspace as template…'),
    hint: tr('自定义布局', 'Custom layout'),
    run: () => saveWorkspaceAsTemplate(),
  });
  for (const ws of state.workspaces) {
    actions.push({
      label: tr(`切换到工作区：${ws.name}`, `Switch to workspace · ${ws.name}`),
      hint: summaryOfWorkspace(ws).label,
      run: () => activateWorkspace(ws.id),
    });
    for (const lf of iterLeaves(ws.layout)) {
      for (const tid of lf.tabs) {
        const t = state.terminals[tid] || {};
        actions.push({
          label: tr(`切换到终端：${ws.name} › ${t.title || tid}`, `Switch to terminal · ${ws.name} › ${t.title || tid}`),
          hint: stateLabel(displayState(t)),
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
    empty.textContent = tr('没有匹配的命令', 'No matching commands');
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
  connectState(msg => {
    if (msg.type === 'config') {
      applyScrollback(msg.scrollback);
      return;
    }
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
  });
}


function templatePath(tpl) {
  return '/api/templates/' + encodeURIComponent(tpl.id);
}

function workspaceTemplate(ws) {
  return ws?.template_id && templatesCache.find(t => t.id === ws.template_id);
}

function commandTemplate(tpl) {
  return tpl?.layout?.tabs?.length === 1 && tpl.layout.tabs[0].kind === 'custom';
}

function hasCommand(ws) {
  return !!ws.has_saved_command || commandTemplate(workspaceTemplate(ws));
}

function updateTemplates(list) {
  templatesCache = list || [];
  renderTemplateList();
  renderSidebar();
  const ws = activeWorkspace();
  if (ws && !ws.layout) {
    renderTopbar();
    setEmptyState('workspace');
  }
}

async function refreshTemplates() {
  try {
    updateTemplates((await api('/api/templates')).templates);
  } catch (e) {
    showToast(tr('无法读取工作区模板：', 'Could not load templates. ') + e.message, 'error');
  }
}

async function changeTemplate(url, body, method = 'POST') {
  const result = await api(url, {method, body});
  updateTemplates(result.templates);
  return result.template;
}

function availableTemplates() {
  return templatesCache.filter(tpl => tpl.id !== 'codex-shell' || selectedProfile()?.remote_host || !templateTabs(tpl.layout).some(tab => tab.kind === 'codex' && !tab.profile_id))
    .map(tpl => tpl.id === 'codex-shell' && tpl.name === 'Codex + 终端' && tpl.description === '左侧远程 Codex，右侧本地 PowerShell'
      ? {...tpl, name: tr(tpl.name, 'Codex + Terminal'), description: tr(tpl.description, 'Remote Codex + local PowerShell')}
      : tpl);
}

function renderTemplateList() {
  if (!els.templateList) return;
  els.templateList.innerHTML = '';
  const templates = availableTemplates();
  els.templateCount.textContent = String(templates.length);
  for (const tpl of templates) {
    const row = document.createElement('div');
    row.className = 'tpl-row';
    row.dataset.id = tpl.id;
    const item = document.createElement('button');
    item.className = 'tpl-item';
    item.title = tpl.description || tpl.name;
    const icon = document.createElement('span');
    icon.className = 'tpl-icon';
    icon.innerHTML = iconSvg(commandTemplate(tpl) ? 'code' : /^[a-z0-9-]+$/.test(tpl.icon || '') ? tpl.icon : 'zap');
    const info = document.createElement('div');
    info.className = 'tpl-info';
    const name = document.createElement('div');
    name.className = 'tpl-name';
    name.textContent = tpl.name || tpl.id;
    const desc = document.createElement('div');
    desc.className = 'tpl-desc';
    desc.textContent = templateSummary(tpl);
    info.appendChild(name);
    info.appendChild(desc);
    item.appendChild(icon);
    item.appendChild(info);
    item.addEventListener('click', () => useTemplate(tpl.id));
    const more = document.createElement('button');
    more.className = 'link-btn tpl-more';
    more.textContent = '⋯';
    more.title = tr('管理模板 · ', 'Manage template · ') + name.textContent;
    more.setAttribute('aria-label', more.title);
    more.setAttribute('aria-haspopup', 'dialog');
    more.addEventListener('click', () => manageTemplate(tpl));
    row.append(item, more);
    els.templateList.appendChild(row);
  }
}

function templateTabs(node) {
  if (node?.type === 'split') return [...templateTabs(node.a), ...templateTabs(node.b)];
  return Array.isArray(node?.tabs) ? node.tabs.filter(Boolean) : [];
}

function templateSummary(tpl) {
  if (tpl.description) return tpl.description;
  if (commandTemplate(tpl)) return shellLabel(tpl.layout.tabs[0].shell_profile) + tr(' · 自定义命令', ' · Custom command');
  const tabs = templateTabs(tpl.layout);
  return tabs.map(t => t.kind === 'shell' ? shellLabel(t.shell_profile) : kindOf(t.kind || 'codex').label).join(' + ') || tr('工作区布局', 'Workspace layout');
}

const templateLaunches = new Set();
async function launchTemplate(id, reuse = true, wid) {
  if (templateLaunches.has(id)) return;
  const template = templatesCache.find(t => t.id === id);
  const options = commandTemplate(template) ? {} : remoteOptions();
  if (!options) throw new Error(tr('服务器配置尚未就绪。', 'Server settings are not ready.'));
  templateLaunches.add(id);
  try {
    const data = await api('/api/workspaces/from-template', {
      method: 'POST', body: {id, reuse, workspace_id:wid, ...options,
        grids: template?.layout && TerminalView.measureGrids(els.root, template.layout)},
    });
    // An empty linked workspace has no terminal to focus. Select it by ID.
    leaveTaskSession();
    activeWorkspaceId = data.workspace.id;
    pendingFocusTerminalId = data.terminal_id || null;
    await refreshState();
    views.get(focusedTerminalId)?.focus();
  } finally {
    templateLaunches.delete(id);
  }
}

async function useTemplate(id, reuse = true, wid) {
  try {
    await launchTemplate(id, reuse, wid);
  } catch (err) {
    showToast(tr('无法打开模板：', 'Could not open template. ') + err.message, 'error', 5000);
  }
}

function manageTemplate(tpl) {
  const modal = document.getElementById('modal-template');
  document.getElementById('template-title').textContent = tpl.name;
  document.getElementById('template-detail').textContent = templateSummary(tpl);
  const ws = activeWorkspace();
  document.getElementById('template-replace').classList.toggle('hidden', !ws?.layout);
  const action = (id, fn) => {
    document.getElementById('template-' + id).onclick = async () => {
      closeModal(modal);
      try { await fn(); }
      catch (e) { showToast(e.message, 'error', 5000); }
    };
  };
  const path = templatePath(tpl);
  action('instance', () => useTemplate(tpl.id, false));
  action('edit', async () => {
    if (commandTemplate(tpl)) return openCustom(null, tpl);
    const fields = await showDialog({
      title: tr('编辑模板', 'Edit template'),
      fields: [
        {name:'name', label:tr('模板名称', 'Template name'), value:tpl.name},
        {name:'description', label:tr('描述（可选）', 'Description (optional)'), value:tpl.description, optional:true},
      ],
      confirmText:tr('保存修改', 'Save changes'),
    });
    if (fields) await changeTemplate(path + '/edit', fields);
  });
  action('copy', async () => {
    const name = await promptDialog(tr('复制模板', 'Duplicate template'), tr('模板名称', 'Template name'),
      tpl.name + tr(' 副本', ' copy'), tr('复制', 'Duplicate'));
    if (name) await changeTemplate(path + '/duplicate', {name});
  });
  action('replace', async () => {
    if (!ws?.layout || !await confirmDialog(tr('更新模板布局？', 'Replace template layout?'),
      tr('用「' + ws.name + '」的分屏、标签和启动命令覆盖「' + tpl.name + '」。已打开的终端不受影响。',
        'Replace the panes, tabs and commands in “' + tpl.name + '” with those from “' + ws.name + '”? Open terminals are unaffected.'),
      tr('更新布局', 'Replace layout'))) return;
    await changeTemplate(path + '/edit', {workspace_id:ws.id});
    await refreshState();
  });
  action('delete', async () => {
    if (!await confirmDialog(tr('删除模板？', 'Delete template?'),
      tr('删除「' + tpl.name + '」的启动配置。已打开的工作区和终端会保留。',
        'Delete “' + tpl.name + '”? Open workspaces and terminals will be kept.'), tr('删除模板', 'Delete template'))) return;
    await changeTemplate(path, undefined, 'DELETE');
    await refreshState();
  });
  openModal(modal, document.getElementById('template-edit'));
}

async function saveWorkspaceAsTemplate() {
  const ws = activeWorkspace();
  if (!ws) {
    showToast(tr('请先选中一个工作区', 'Select a workspace first'), 'info');
    return;
  }
  const res = await showDialog({
    title: tr('保存为模板', 'Save as template'),
    description: tr('把当前工作区的分屏、标签和终端配置保存成模板', 'Save the panes, tabs and terminal settings of this workspace as a template.'),
    fields: [
      { name: 'name', label: tr('模板名称', 'Template name'), value: ws.name, placeholder: tr('模板名称', 'Template name') },
      { name: 'description', label: tr('描述（可选）', 'Description (optional)'), value: '', placeholder: tr('一句话说明这个模板', 'Briefly describe this template'), optional: true },
    ],
    confirmText: tr('保存模板', 'Save template'),
  });
  if (!res) return;
  const name = (res.name || '').trim();
  if (!name) return;
  const description = (res.description || '').trim();
  try {
    await changeTemplate('/api/templates/from-workspace', {workspace_id:ws.id, name, description});
    await refreshState();
    showToast(tr('已保存模板：', 'Template saved · ') + name, 'ok', 3000);
  } catch (e) {
    showToast(tr('保存模板失败：', 'Could not save template. ') + e.message, 'error', 5000);
  }
}

function setThemeTitle(theme) {
  els.btnTheme.title = theme === 'light' ? tr('切换深色主题', 'Switch to dark theme') : tr('切换浅色主题', 'Switch to light theme');
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('cmux-win:theme', theme);
  const use = els.btnTheme.querySelector('use');
  if (use) use.setAttribute('href', theme === 'light' ? '#i-moon' : '#i-sun');
  setThemeTitle(theme);
  for (const [tid, v] of views) {
    try { v.term.options.theme = themeFor(tid); v.fit(); } catch (e) {}
  }
}

function toggleTheme() {
  applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
}

function initSidebarLists() {
  for (const button of document.querySelectorAll('#sidebar .list-toggle')) {
    const list = document.getElementById(button.getAttribute('aria-controls'));
    const key = 'cmux-win:' + list.id + '-collapsed';
    function setCollapsed(collapsed) {
      button.setAttribute('aria-expanded', String(!collapsed));
      list.classList.toggle('hidden', collapsed);
    }
    setCollapsed(localStorage.getItem(key) === '1');
    button.addEventListener('click', () => {
      const collapsed = button.getAttribute('aria-expanded') === 'true';
      setCollapsed(collapsed);
      localStorage.setItem(key, collapsed ? '1' : '0');
    });
  }
}

function initSidebarDivider() {
  const sidebar = document.getElementById('sidebar');
  const divider = document.getElementById('sidebar-divider');
  const key = 'cmux-win:sidebar-width';
  let drag = null;
  let min, max;

  function syncBounds() {
    const style = getComputedStyle(sidebar);
    min = parseFloat(style.minWidth);
    max = parseFloat(style.maxWidth);
    divider.ariaValueMin = String(min);
    divider.ariaValueMax = String(max);
    divider.ariaValueNow = String(Math.max(min, Math.min(max, parseFloat(style.width))));
  }

  function resize(width) {
    const next = Math.max(min, Math.min(max, Math.round(width)));
    sidebar.style.width = next + 'px';
    divider.ariaValueNow = String(next);
  }

  function reset() {
    sidebar.style.removeProperty('width');
    localStorage.removeItem(key);
    syncBounds();
  }

  // CSS clamps the preferred width temporarily when the window gets smaller.
  const saved = Number(localStorage.getItem(key));
  if (Number.isFinite(saved) && saved > 0) sidebar.style.width = saved + 'px';
  syncBounds();
  window.addEventListener('resize', syncBounds);
  divider.addEventListener('dblclick', reset);
  divider.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || drag) return;
    event.preventDefault();
    syncBounds();
    divider.setPointerCapture(event.pointerId);
    drag = {id: event.pointerId, offset: event.clientX - sidebar.offsetWidth, previous: sidebar.style.width};
    divider.classList.add('dragging');
  });
  divider.addEventListener('pointermove', event => {
    if (drag?.id === event.pointerId) resize(event.clientX - drag.offset);
  });
  divider.addEventListener('pointerup', event => {
    if (drag?.id !== event.pointerId) return;
    if (sidebar.style.width !== drag.previous) localStorage.setItem(key, divider.ariaValueNow);
    drag = null;
  });
  divider.addEventListener('lostpointercapture', event => {
    divider.classList.remove('dragging');
    if (drag?.id !== event.pointerId) return;
    sidebar.style.width = drag.previous;
    drag = null;
    syncBounds();
  });
  divider.addEventListener('keydown', event => {
    if (event.key === 'Enter') return reset();
    // CSS may have changed before the next window resize event.
    syncBounds();
    const widths = {ArrowLeft: sidebar.offsetWidth - 16, ArrowRight: sidebar.offsetWidth + 16, Home: min, End: max};
    if (!Object.hasOwn(widths, event.key)) return;
    event.preventDefault();
    resize(widths[event.key]);
    localStorage.setItem(key, divider.ariaValueNow);
  });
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
  btn.title = maximized ? tr('还原', 'Restore') : tr('最大化', 'Maximize');
}

function callWinApi(name, cb) {
  try {
    const api = window.cmuxDesktop && window.cmuxDesktop.api;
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
  if (view?.input(text)) {
    view.focus();
    showToast(tr('已填入当前终端', 'Inserted into the current terminal'), 'ok', 1800);
  } else if (navigator.clipboard) {
    navigator.clipboard.writeText(paths.join('\n')).then(() => showToast(tr('已复制远端路径到剪贴板', 'Remote paths copied to clipboard'), 'ok', 2500)).catch(() => {});
  }
}

async function uploadFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  const tid = focusedTerminalId;
  const profile = profileById(focusedProfileId());
  if (tid && !profile) {
    showToast(tr('请打开文件面板，选择目标目录后拖入文件', 'Open Files, select a destination folder and drop files there'), 'info');
    return;
  }
  if (!profile?.files_host) {
    showToast(tr('请先为当前服务器配置文件服务 Host', 'Set a file service host for this server first'), 'error');
    return;
  }
  const paths = [];
  for (const f of files) {
    showToast(tr('正在上传到 ', 'Uploading to ') + profile.name + ' · ' + f.name, 'info', 1600);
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
      showToast(tr('已上传：', 'Uploaded · ') + data.path, 'ok', 4500);
    } catch (e) {
      showToast(tr('上传失败 ', 'Upload failed for ') + f.name + '：' + e.message, 'error', 6500);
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
  if (!els.winControls) return;
  els.winControls.classList.remove('hidden');
  const updateMax = res => {
    if (typeof res?.maximized === 'boolean') setMaxIcon(res.maximized);
  };
  document.getElementById('win-min').addEventListener('click', () => callWinApi('minimize'));
  document.getElementById('win-max').addEventListener('click', () => callWinApi('toggle_maximize', updateMax));
  document.getElementById('win-close').addEventListener('click', () => callWinApi('close'));

  // Also reflect changes made outside the workbench, e.g. Win+Up and Win+Down.
  const syncMax = () => callWinApi('is_maximized', updateMax);
  let timer;
  window.addEventListener('resize', () => {
    clearTimeout(timer);
    timer = setTimeout(syncMax, 100);
  });
  window.addEventListener('focus', syncMax);
  syncMax();
}

function refreshLanguage() {
  if (statusInfo.profiles) setProfiles(statusInfo);
  renderShellSelect();
  renderTemplateList();
  renderAll();
  const maximized = document.querySelector('#win-max use')?.getAttribute('href') === '#i-win-restore';
  setMaxIcon(maximized);
  setThemeTitle(document.documentElement.dataset.theme);
}

function boot() {
  window.addEventListener('cmux-language-change', refreshLanguage);
  initUpload();
  initBrowser();
  if (window.cmuxDesktop) initWebviewChrome();
  loadSeenNotify();
  applyTheme(localStorage.getItem('cmux-win:theme') || 'dark');
  initSidebarLists();
  initSidebarDivider();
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

  els.jupyterAttach.addEventListener('click', attachJupyterTerminal);
  for (const kind of [...remoteKinds, 'shell']) {
    document.getElementById('btn-' + kind).addEventListener('click', () => createWorkspace(kind));
    document.getElementById('empty-add-' + kind).addEventListener('click', () => addTerminalToWorkspace(kind));
    document.getElementById('btn-add-' + kind).addEventListener('click', () => addTerminalToWorkspace(kind));
  }
  document.getElementById('btn-custom').addEventListener('click', () => openCustom());
  document.getElementById('empty-add-custom').addEventListener('click', () => {
    const ws = activeWorkspace();
    if (ws) openCustom(ws);
  });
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
    const name = await promptDialog(tr('重命名工作区', 'Rename workspace'), tr('工作区名称', 'Workspace name'), ws.name, tr('重命名', 'Rename'));
    if (name) wsAction(ws.id, 'rename', { name });
  });
  document.getElementById('template-capture').addEventListener('click', saveWorkspaceAsTemplate);
  document.getElementById('empty-restore-template').addEventListener('click', () => {
    const ws = activeWorkspace();
    if (workspaceTemplate(ws)) useTemplate(ws.template_id, false, ws.id);
  });
  customSubmit.addEventListener('click', () => submitCustom());
  customSave.addEventListener('click', () => submitCustom(true));
  customName.addEventListener('input', () => {
    if (!customEditor || customEditor.edit) return;
    if (!customEditor.manual) customAsTemplate.checked = !!customName.value.trim();
    renderCustomOptions();
    customError('');
  });
  customAsTemplate.addEventListener('change', () => {
    customEditor.manual = true;
    renderCustomOptions();
    customError('');
  });
  customShell.addEventListener('change', () => {
    const editor = customEditor;
    if (!editor) return;
    renderCustomOptions();
    if (!editor.source && !editor.ws?.has_saved_command) {
      if (!editor.edited) els.customCommand.value = '';
      loadRecentCommand(editor);
    } else {
      editor.edited = true;
      renderCustomOptions();
    }
  });
  for (const el of [customCwd, customDistro]) el.addEventListener('input', () => {
    if (customEditor?.source) {
      customEditor.edited = true;
      renderCustomOptions();
    }
    customError('');
  });
  customBrowse.addEventListener('click', async () => {
    const editor = customEditor;
    try {
      const selected = await window.cmuxDesktop.api.choose_directory();
      if (selected && editor && editor === customEditor) {
        customCwd.value = selected;
        customCwd.dispatchEvent(new Event('input'));
      }
    } catch (err) { if (customEditor === editor) customError(err.message); }
  });
  customRecent.addEventListener('click', () => {
    if (!customEditor?.recent || els.customCommand.value) return;
    customEditor.edited = true;
    els.customCommand.value = customEditor.recent;
    customRecent.classList.add('hidden');
    customError('');
    els.customCommand.focus();
  });
  els.customCommand.addEventListener('input', () => {
    if (customEditor && !customEditor.edited) {
      customEditor.edited = true;
      if (customEditor.source) renderCustomOptions();
    }
    customRecent.classList.toggle('hidden', !customEditor?.recent || !!els.customCommand.value);
    customError('');
  });
  els.customCommand.addEventListener('keydown', ev => {
    if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && ev.key === 'Enter' && !ev.isComposing && !ev.repeat) {
      ev.preventDefault();
      submitCustom();
    }
  });
  customRemember.addEventListener('change', () => {
    if (customEditor?.key && !customEditor.ws) localStorage.setItem(customEditor.key, customRemember.checked ? 'on' : 'off');
  });
  customForget.addEventListener('click', async () => {
    const editor = customEditor;
    if (!editor || editor.source) return;
    customBusy(true);
    try {
      await api(editor.url, {method:'DELETE'});
      if (editor.ws) await refreshState();
      if (customEditor !== editor) return;
      const current = state.workspaces.find(w => w.id === editor.ws?.id);
      if (commandTemplate(workspaceTemplate(current)) && !current.has_saved_command && !editor.edited) {
        return openCustom(current);
      }
      if (els.customCommand.value === editor.saved) els.customCommand.value = '';
      editor.saved = '';
      customError('');
      customForget.classList.add('hidden');
      els.customCommand.focus();
    } catch (e) {
      if (customEditor === editor) customError(tr('清除失败：', 'Could not clear. ') + e.message);
    } finally {
      if (customEditor === editor) customBusy(false);
    }
  });

  document.getElementById('btn-config').addEventListener('click', openConfigModal);
  saveButton.addEventListener('click', () => saveConfigForm(false));
  restartButton.addEventListener('click', () => saveConfigForm(true));
  configRecheck.addEventListener('click', () => {
    if (previousService && !configBusy) waitForService();
  });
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
      const fields = [...els.dialogFields.querySelectorAll('[data-field]')];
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
    if (ev.isComposing) return;
    if (ev.ctrlKey && ev.shiftKey && ev.key.toLowerCase() === 'w' &&
        document.querySelector('dialog[open], .modal-backdrop:not(.hidden), #workspace-tasks:not(.hidden)')) {
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    if (document.querySelector('dialog[open]')) return;
    // React panels manage Tab, Escape and their own nested confirmations.
    if (document.querySelector('#workspace-tasks:not(.hidden), #modal-config.show-updates:not(.hidden)')) return;
    const key = ev.key.toLowerCase();
    const paletteKey = ev.ctrlKey && !ev.altKey && key === 'k';
    const consume = () => {
      ev.preventDefault();
      ev.stopPropagation(); // Capture handled shortcuts before xterm forwards them to the shell.
    };
    const modal = !els.modalDialog.classList.contains('hidden')
      ? els.modalDialog : document.querySelector('.modal-backdrop:not(.hidden)');
    if (modal) {
      trapTab(modal, ev);
      if (ev.key === 'Escape') {
        consume();
        if (modal === els.modalDialog) closeDialog(null);
        else if (modal === els.modalProfiles && !els.profileForm.classList.contains('hidden')) {
          if (!document.getElementById('profile-save').disabled) showProfileList(editingProfile?.id);
        } else closeModal(modal);
      } else if (modal === els.modalPalette) {
        if (paletteKey) {
          consume();
          closeModal(modal);
        } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
          consume();
          const step = ev.key === 'ArrowDown' ? 1 : -1;
          paletteIndex = Math.max(0, Math.min(paletteActions.length - 1, paletteIndex + step));
          drawPaletteList();
        } else if (ev.key === 'Enter') {
          consume();
          runPaletteItem(paletteIndex);
        }
      }
      return;
    }
    if (document.activeElement?.closest('input, select, textarea:not(.xterm-helper-textarea), [contenteditable=true]')) return;
    if (paletteKey) {
      consume();
      openPalette();
    } else if (ev.ctrlKey && ev.shiftKey && !ev.altKey) {
      switch (key) {
        case 't': consume(); createWorkspace(els.splitKind.value); break;
        case 'd': consume(); splitActive('row'); break;
        case 'e': consume(); splitActive('col'); break;
        case 'b': consume(); toggleSidebar(); break;
        case 'w': {
          consume();
          const ws = activeWorkspace();
          const pane = ensureActivePane();
          if (ws && pane && focusedTerminalId) closeTab(ws, pane, focusedTerminalId);
          break;
        }
      }
    } else if (ev.altKey && !ev.ctrlKey && !ev.shiftKey && /^[1-9]$/.test(key)) {
      const ws = state.workspaces[Number(key) - 1];
      if (ws) {
        consume();
        activateWorkspace(ws.id);
      }
    } else if (ev.key === 'Escape' && !els.notifyPanel.classList.contains('hidden')) {
      consume();
      toggleNotifyPanel(false);
    }
  }, true);
  els.paletteInput.addEventListener('input', renderPalette);

  document.getElementById('btn-shutdown').addEventListener('click', async () => {
    if (!(await confirmDialog(tr('停止服务', 'Stop service'), tr('停止 cmux-win 服务并关闭所有终端？', 'Stop the cmux-win service and close all terminals?'), tr('停止服务', 'Stop service')))) return;
    try { await fetch('/api/shutdown', { method: 'POST' }); } catch (e) {}
    if (window.cmuxDesktop?.api?.close) return callWinApi('close');
    document.body.innerHTML = '<div style="padding:40px;color:#8b96a6;font-family:sans-serif">' +
      tr('cmux-win 服务已停止，可以关闭此窗口。', 'The cmux-win service has stopped. You can close this window.') + '</div>';
    try { window.close(); } catch (e) {}
  });
}

boot();
