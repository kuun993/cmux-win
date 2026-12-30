import {t} from './i18n.ts';

const labels: Record<string, string> = {
  '连接中…': 'Connecting…',
  '新建独立工作区': 'New workspace',
  '管理服务器': 'Manage servers',
  '新建终端使用的服务器': 'Server for new terminals',
  '正在加载服务器…': 'Loading servers…',
  '新建 Jupyter 终端': 'New Jupyter terminal',
  '接入已有终端': 'Attach to existing terminal',
  '添加 Jupyter 终端': 'Add Jupyter terminal',
  '关闭标签只会断开连接，远端终端继续运行。': 'Closing a tab disconnects it. The remote terminal keeps running.',
  '连接类型': 'Connection type',
  'Jupyter Server 根地址': 'Jupyter Server base URL',
  '建议使用 HTTPS。保留 /user/name/ 等前缀，去掉 /lab、/tree 和查询参数。': 'Prefer HTTPS. Keep prefixes such as /user/name/ and remove /lab, /tree and query parameters.',
  '允许不安全的 HTTP 连接': 'Allow insecure HTTP connections',
  'Token、命令和终端输出将以明文传输。仅在可信网络中使用。': 'The token, commands and terminal output will travel in plain text. Use only on a trusted network.',
  'Token 只保存在本机服务内存中，服务重启后需重新填写。': 'The local service keeps the token in memory only. Enter it again after the service restarts.',
  '清除已保存的会话 Token': 'Clear the current session token',
  '测试连接': 'Test connection',
  '远端目录': 'Remote directory',
  '新建终端的远端目录': 'Remote directory for new terminals',
  '打开项目目录': 'Open project folder',
  '新建独立工作区：远程 Codex': 'Open remote Codex in a new workspace',
  '远程 Codex': 'Remote Codex',
  '新建独立工作区：SSH': 'Open SSH in a new workspace',
  '新建独立工作区：本地终端': 'Open a local terminal in a new workspace',
  '在新工作区运行单行或多行命令': 'Run a single or multiline command in a new workspace',
  '运行命令': 'Run command',
  '开发工具': 'Developer tools',
  '并行任务与代码审阅': 'Parallel tasks and code review',
  '任务': 'Tasks',
  '新建任务': 'New task',
  '打开文件管理器': 'Open file manager',
  '文件': 'Files',
  '查看与接管自动化页面': 'View and take control of automated browser sessions',
  '浏览器': 'Browser',
  '工作区模板': 'Workspace templates',
  '保存当前': 'Capture',
  '将当前工作区保存为模板': 'Save current workspace as template',
  '重新打开布局': 'Reopen layout',
  '新开实例': 'Open new instance',
  '编辑模板': 'Edit template',
  '复制模板': 'Duplicate template',
  '用当前工作区更新布局': 'Replace layout with current workspace',
  '删除模板': 'Delete template',
  '工作区': 'Workspaces',
  '配置': 'Settings',
  '环境诊断与恢复设置': 'Environment diagnostics and recovery settings',
  '诊断': 'Diagnostics',
  '停止服务': 'Stop service',

  '侧栏宽度': 'Sidebar width',
  '拖动调整侧栏宽度，双击恢复默认': 'Drag to resize the sidebar. Double-click to reset.',
  '折叠侧栏 (Ctrl+Shift+B)': 'Collapse sidebar (Ctrl+Shift+B)',
  '未选择工作区': 'No workspace',
  '重命名工作区': 'Rename workspace',
  '在当前面板新建远程 Codex 标签': 'Open a remote Codex tab in this pane',
  '在当前面板新建 SSH 标签': 'Open an SSH tab in this pane',
  '在当前面板新建 PowerShell 标签': 'Open a PowerShell tab in this pane',
  '终端': 'Terminal',
  '上传本地文件到远端': 'Upload local files to the server',
  '内置浏览器 / 远端端口预览': 'Built-in browser and remote port preview',
  '分屏终端类型': 'Terminal type for split panes',
  '本机': 'Local',
  '向右分屏': 'Split right',
  '右分屏': 'Split right',
  '向下分屏': 'Split down',
  '下分屏': 'Split down',
  '通知': 'Notifications',
  '命令面板 (Ctrl+K)': 'Command palette (Ctrl+K)',
  '切换主题': 'Toggle theme',
  '窗口控制': 'Window controls',
  '最小化': 'Minimize',
  '最大化': 'Maximize',
  '关闭窗口': 'Close window',

  '刷新': 'Refresh',
  '预览地址': 'Preview URL',
  '端口或网址': 'Port or URL',
  '打开': 'Open',
  '在外部浏览器打开': 'Open in external browser',
  '关闭浏览器': 'Close browser',
  '选择本机或服务器，输入端口号或网址': 'Select Local or a server, then enter a port or URL',
  'Windows 本地终端、SSH、Jupyter 和远程 Codex': 'Local Windows terminals, SSH, Jupyter and remote Codex',
  '添加远程 Codex': 'Add remote Codex',
  '添加 SSH': 'Add SSH',
  '打开本地终端': 'Open local terminal',
  '从左侧「新建独立工作区」开始 · Ctrl+K 打开命令面板': 'Start with “New workspace” in the sidebar · Press Ctrl+K for the command palette',
  '清空': 'Clear all',
  '关闭': 'Close',

  '例如 kimi resume': 'e.g. kimi resume',
  '工作区名称（选填）': 'Workspace name (optional)',
  '留空使用命令首行': 'Leave blank to use the first line of the command',
  '本地终端': 'Local shell',
  'WSL 发行版': 'WSL distribution',
  '默认发行版': 'Default distribution',
  '工作目录': 'Working directory',
  '留空使用用户主目录': 'Leave blank to use your home directory',
  '选择目录': 'Choose folder',
  '启动命令': 'Startup command',
  '保存为工作区模板': 'Save as workspace template',
  '仅保存': 'Save only',
  '记住命令，关闭标签后可重新运行': 'Remember this command after closing the tab',
  '填入最近命令': 'Fill in last command',
  '清除记录': 'Clear history',
  'Enter 换行，Ctrl + Enter 运行': 'Enter for a new line, Ctrl+Enter to run',
  '取消': 'Cancel',
  '创建并运行': 'Create and run',
  '默认服务器与本机设置': 'Default server and local settings',
  '这里设置默认连接。其他连接可在侧栏「管理服务器」中修改。': 'Set the default connection here. To edit other connections, select “Manage servers” in the sidebar.',
  '重新检查服务': 'Check service again',
  '保存并重启服务': 'Save and restart service',
  '保存配置': 'Save settings',

  '添加服务器': 'Add server',
  '关闭服务器管理': 'Close server manager',
  '选用服务器只影响新建终端，已打开的终端保持原连接。': 'Only new terminals use the selected server. Open terminals keep their current connections.',
  '已配置的服务器': 'Configured servers',
  '服务器名称': 'Server name',
  '例如 开发机': 'e.g. Dev server',
  'SSH 目标': 'SSH target',
  'user@host 或 SSH 配置别名': 'user@host or SSH config alias',
  'SSH 端口': 'SSH port',
  '使用 SSH 配置': 'Use SSH config',
  '默认远端目录': 'Default remote directory',
  '留空使用 SSH 主目录': 'Leave blank to use the SSH home directory',
  '使用 tmux 保留 SSH 会话（需远端已安装）': 'Keep SSH sessions alive with tmux (requires tmux on the server)',
  '连接时在我的远端用户目录安装 cmux 预览和通知助手': 'Install the cmux preview and notification helper in my remote home directory on connect',
  '远程 Codex 和文件服务（可选）': 'Remote Codex and file service (optional)',
  'Codex 主机': 'Codex host',
  '服务端口': 'Service port',
  '使用 TLS 连接远程服务': 'Use TLS to connect to the remote service',
  '默认使用 Codex 主机': 'Defaults to the Codex host',
  '本机令牌文件路径': 'Local token file path',
  '仅填写路径，请勿粘贴令牌': 'Enter the file path only. Do not paste the token.',
  '文件服务 Host': 'File service host',
  '上传文件时需要': 'Required for file uploads',
  '远端上传目录': 'Remote upload directory',
  '删除服务器': 'Delete server',
  '保存并选用': 'Save and select',
  '确定': 'OK',
  '输入命令 / 搜索工作区或终端…': 'Type a command or search workspaces and terminals…',
  '松开上传到远端': 'Drop to upload to the server',
  '上传后自动把远端路径填入当前终端': 'The remote path will be inserted into the active terminal after upload',
};

// Capture only the original markup, before any workspace or terminal data is rendered.
export function bindMarkup() {
  const updates: (() => void)[] = [];
  function bind(node: Node) {
    const zh = node.nodeValue ?? '';
    const key = zh.trim();
    if (!Object.hasOwn(labels, key)) return;
    const en = zh.replace(key, labels[key]);
    let current = zh;
    updates.push(() => {
      const owner = node instanceof Attr ? node.ownerElement : node;
      if (!owner?.isConnected || node.nodeValue !== current) return;
      const next = t(zh, en);
      if (next !== current) node.nodeValue = current = next;
    });
  }

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) bind(node);
  for (const element of document.querySelectorAll('[title], [placeholder], [aria-label]')) {
    for (const name of ['title', 'placeholder', 'aria-label']) {
      const attr = element.getAttributeNode(name);
      if (attr) bind(attr);
    }
  }
  const refresh = () => updates.forEach(update => update());
  refresh();
  window.addEventListener('cmux-language-change', refresh);
}
