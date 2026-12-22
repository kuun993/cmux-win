import { useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { api, type UpdateStatus } from './runtime/protocol';
import { confirmAction, trapTab } from './tasks/controls';

const releases = 'https://github.com/kuun993/cmux-win/releases';
const config = document.getElementById('modal-config')!;
const panel = document.getElementById('config-updates')!;
const channels = { stable: '稳定版', preview: '预览版' };
type Action = { action: 'check' | 'enable' | 'disable' }
  | { action: 'channel'; channel: UpdateStatus['channel'] }
  | { action: 'install'; version: string };

function UpdateSettings() {
  const entry = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const [status, setStatus] = useState<UpdateStatus>();
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  // Disabling a focused control can send focus back to the terminal's shortcut handler.
  useLayoutEffect(() => {
    if (document.activeElement === document.body && panel.getClientRects().length)
      back.current?.focus({ preventScroll: true });
  }, [busy]);

  // A pending install keeps its state when the user returns to the configuration form.
  async function request(body?: Action) {
    if (busy) return;
    setBusy(true);
    setError('');
    if (!body) setStatus(undefined);
    setMessage(!body ? '正在读取版本信息…' : body.action === 'install' ? '正在下载并安装，请稍候…'
      : body.action === 'check' ? '正在检查更新…' : '正在保存更新设置…');
    try {
      const result = await api('/api/update', body && { method: 'POST', body });
      setStatus(result);
      switch (body?.action) {
        case 'channel': setMessage('已切换到' + channels[result.channel] + '，请重新检查更新。'); break;
        case 'enable':
        case 'disable': setMessage(result.automatic ? '已开启自动更新。' : '已关闭自动更新。'); break;
        case 'check': setMessage(result.report || (result.available ? '发现新版本 ' + result.available : '当前通道暂无可用更新。')); break;
        case 'install': setMessage('已安装 ' + body.version + '。'); break;
        default: setMessage('');
      }
    } catch (reason) {
      setMessage('');
      const detail = reason instanceof Error ? reason.message : String(reason);
      if (!body || body.action === 'install') {
        setStatus(undefined);
        setError((body ? '未能确认安装结果，请重新读取版本信息。' : '读取版本信息失败。') + detail);
      } else {
        setError('操作失败。' + detail);
        if (status) setStatus({ ...status, available: undefined });
      }
    } finally {
      setBusy(false);
    }
  }

  function open() {
    config.classList.add('show-updates');
    back.current?.focus();
    void request();
  }
  function close() {
    config.classList.remove('show-updates');
    entry.current?.focus();
  }
  async function openReleases(event: MouseEvent<HTMLAnchorElement>) {
    const desktop = window as Window & { cmuxDesktop?: { api?: { open_external(url: string): Promise<boolean> } } };
    const external = desktop.cmuxDesktop?.api?.open_external;
    if (!external) return;
    event.preventDefault();
    if (!await external(releases).catch(() => false)) setError('无法打开浏览器，请手动访问 ' + releases);
  }

  const pendingRestart = status?.installed && status.current && status.current !== status.version;
  const readOnly = !status?.installed || busy || !!pendingRestart;
  const available = status?.installed && !pendingRestart && !busy && status.available;
  async function install() {
    if (!available || status?.manual_only) return;
    if (await confirmAction('下载并安装 ' + available + '？',
      '安装后仍会运行当前版本。请先保存工作，再停止服务并重新打开 cmux-win。', '下载并安装')) {
      await request({ action: 'install', version: available });
    }
  }

  return <>
    <button ref={entry} type="button" className="btn small" onClick={open}>
      <svg className="icon" aria-hidden="true"><use href="#i-refresh" /></svg>版本与更新
    </button>
    {createPortal(<div className="update-content" onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) close();
      else trapTab(panel, event.nativeEvent);
    }}>
      <div className="config-heading">
        <h2 id="update-title" className="modal-title">版本与更新</h2>
        <button type="button" ref={back} className="btn small subtle" onClick={close}>返回配置</button>
      </div>
      {status && <>
        <div className="update-versions">
          <span>当前运行 <strong>{status.version}</strong></span>
          <span>已安装 <strong>{status.installed ? status.current || '未知' : '未安装'}</strong></span>
        </div>
        {pendingRestart && <p className="update-note">请先保存工作，点击侧栏的「停止服务」，再重新打开 cmux-win 以切换版本。停止服务会关闭所有终端。</p>}
        {!status.installed ? <p className="update-note">当前为源码版，无法使用内置更新。请从官方发布页下载 Windows 安装包。</p>
          : status.manual_only && <p className="update-note">此测试包使用临时公钥，只能检查更新。请前往官方发布页手动下载并安装。</p>}
        <div className="update-options">
          <div className="config-row">
            <label htmlFor="update-channel">更新通道</label>
            <select id="update-channel" className="config-input" disabled={readOnly} value={status.channel}
              onChange={event => request({ action: 'channel', channel: event.target.value as UpdateStatus['channel'] })}>
              <option value="stable">稳定版</option><option value="preview">预览版</option>
            </select>
          </div>
          <div className="config-row">
            <label className="config-check"><input type="checkbox" checked={status.automatic}
              disabled={busy || !status.installed || status.manual_only || (!!pendingRestart && !status.automatic)}
              onChange={event => request({ action: event.target.checked ? 'enable' : 'disable' })} />
              自动检查并安装更新</label>
            <span>{!status.installed || status.manual_only ? '此版本不支持自动更新。'
              : status.channel === 'preview' ? '启动时每天最多检查一次，包含可能不稳定的预览版。'
                : '启动时每天最多检查一次。'}</span>
          </div>
        </div>
      </>}
      <div role="status">
        {message && <p>{message}</p>}
        {status?.report && !message && !error && <p className="update-report">最近结果　{status.report}</p>}
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="update-actions">
        {status ? <button type="button" className="btn" disabled={readOnly}
          onClick={() => request({ action: 'check' })}>检查更新</button>
          : !busy && <button type="button" className="btn" onClick={() => request()}>重新读取</button>}
        {available && !status.manual_only &&
          <button type="button" className="btn primary" onClick={install}>下载并安装</button>}
        <a className={'btn ' + (available && status.manual_only ? 'primary' : 'subtle')}
          tabIndex={0} href={releases} target="_blank" rel="noopener noreferrer" onClick={openReleases}>
          {available && status.manual_only ? '前往发布页手动下载' : '官方发布页'}
          <svg className="icon" aria-hidden="true"><use href="#i-external" /></svg>
        </a>
      </div>
      {status?.installed && <footer>
        <p>安装目录　<code>{status.install_dir}</code></p>
        <p>卸载请在 Windows「设置 → 应用」中找到 cmux-win，选择「卸载」。</p>
      </footer>}
    </div>, panel)}
  </>;
}

createRoot(document.getElementById('update-entry')!).render(<UpdateSettings />);
