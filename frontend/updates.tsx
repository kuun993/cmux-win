import { useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { api, type UpdateStatus } from './runtime/protocol';
import { t } from './runtime/i18n.ts';
import { confirmAction, trapTab, useLanguage } from './tasks/controls';

const releases = 'https://github.com/kuun993/cmux-win/releases';
const config = document.getElementById('modal-config')!;
const panel = document.getElementById('config-updates')!;
// The sidebar follows /api/status. Read the loaded asset's version separately
// so a window left open during an upgrade can report what it actually loaded.
const asset = document.querySelector<HTMLScriptElement>('script[src^="/static/app.js?"]');
const uiVersion = asset && new URL(asset.src).searchParams.get('v')?.match(/^\d+\.\d+\.\d+$/)?.[0];
function channelName(channel: UpdateStatus['channel']) {
  return channel === 'stable' ? t('稳定版', 'Stable') : t('预览版', 'Preview');
}
type Action = { action: 'check' | 'enable' | 'disable' }
  | { action: 'channel'; channel: UpdateStatus['channel'] }
  | { action: 'install'; version: string };

// The service stores a human-readable report. Leave unknown log entries intact.
function updateReport(report: string) {
  return t(report, report
    .replace(/^当前通道没有比 (\S+) 更新的版本$/, 'No version newer than $1 is available on this channel.')
    .replace(/^发现 (\S+)，请前往发布页手动安装$/, 'Version $1 is available. Download and install it from the releases page.')
    .replace(/^发现可用更新 (\S+)$/, 'Update available · $1')
    .replace(/^自动更新已关闭$/, 'Automatic updates are off.')
    .replace(/^已安装 (\S+)。请保存工作，停止服务后重新打开 cmux-win。$/, 'Installed $1. Save your work, stop the service, then reopen cmux-win.')
    .replace(/^更新失败，请重新检查$/, 'Update failed. Check for updates again.'));
}

function updateMessage(status: UpdateStatus | undefined, action: Action | undefined, busy: boolean) {
  if (busy) {
    if (!action) return t('正在读取版本信息…', 'Loading version information…');
    if (action.action === 'install') return t('正在下载并安装，请稍候…', 'Downloading and installing. Please wait…');
    if (action.action === 'check') return t('正在检查更新…', 'Checking for updates…');
    return t('正在保存更新设置…', 'Saving update settings…');
  }
  if (!status || !action) return '';
  switch (action.action) {
    case 'channel':
      return t(`已切换到${channelName(status.channel)}，请重新检查更新。`,
        `Switched to the ${channelName(status.channel)} channel. Check for updates again.`);
    case 'enable':
    case 'disable':
      return status.automatic ? t('已开启自动更新。', 'Automatic updates enabled.') : t('已关闭自动更新。', 'Automatic updates disabled.');
    case 'check':
      if (status.report) return updateReport(status.report);
      return status.available ? t('发现新版本 ', 'New version available · ') + status.available
        : t('当前通道暂无可用更新。', 'No updates are available on this channel.');
    case 'install':
      return t(`已安装 ${action.version}。`, `Installed ${action.version}.`);
  }
}

type UpdateError = { kind: 'read' | 'install' | 'operation' | 'browser'; detail: string };

function errorMessage({ kind, detail }: UpdateError) {
  switch (kind) {
    case 'read': return t('读取版本信息失败。', 'Could not load version information. ') + detail;
    case 'install': return t('未能确认安装结果，请重新读取版本信息。', 'Could not confirm installation. Reload version information. ') + detail;
    case 'operation': return t('操作失败。', 'Operation failed. ') + detail;
    case 'browser': return t('无法打开浏览器，请手动访问 ', 'Could not open the browser. Visit ') + detail;
  }
}

function UpdateSettings() {
  useLanguage();
  const entry = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const [status, setStatus] = useState<UpdateStatus>();
  const [action, setAction] = useState<Action>();
  const [error, setError] = useState<UpdateError>();
  const [busy, setBusy] = useState(false);
  const message = updateMessage(status, action, busy);

  // Disabling a focused control can send focus back to the terminal's shortcut handler.
  useLayoutEffect(() => {
    if (document.activeElement === document.body && panel.getClientRects().length)
      back.current?.focus({ preventScroll: true });
  }, [busy]);

  // A pending install keeps its state when the user returns to the configuration form.
  async function request(body?: Action) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    setAction(body);
    if (!body) setStatus(undefined);
    try {
      setStatus(await api('/api/update', body && { method: 'POST', body }));
    } catch (reason) {
      setAction(undefined);
      const detail = reason instanceof Error ? reason.message : String(reason);
      if (!body || body.action === 'install') {
        setStatus(undefined);
        setError({ kind: body ? 'install' : 'read', detail });
      } else {
        setError({ kind: 'operation', detail });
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
    if (!await external(releases).catch(() => false)) setError({ kind: 'browser', detail: releases });
  }

  const pendingRestart = status?.installed && status.current && status.current !== status.version;
  const staleWindow = status?.installed && uiVersion && uiVersion !== status.version;
  const readOnly = !status?.installed || busy || !!pendingRestart;
  const available = status?.installed && !pendingRestart && !busy && status.available;
  async function install() {
    if (!available || status?.manual_only) return;
    if (await confirmAction(() => [
      t(`下载并安装 ${available}？`, `Download and install ${available}?`),
      t('安装后仍会运行当前版本。请先保存工作，再停止服务并重新打开 cmux-win。',
        'The current version will keep running after installation. Save your work, stop the service and reopen cmux-win.'),
      t('下载并安装', 'Download and install'),
    ])) {
      await request({ action: 'install', version: available });
    }
  }

  return <>
    <button ref={entry} type="button" className="btn small" onClick={open}>
      <svg className="icon" aria-hidden="true"><use href="#i-refresh" /></svg>{t('版本与更新', 'Version and updates')}
    </button>
    {createPortal(<div className="update-content" onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) close();
      else trapTab(panel, event.nativeEvent);
    }}>
      <div className="config-heading">
        <h2 id="update-title" className="modal-title">{t('版本与更新', 'Version and updates')}</h2>
        <button type="button" ref={back} className="btn small subtle" onClick={close}>{t('返回配置', 'Back to settings')}</button>
      </div>
      {status && <>
        <div className="update-versions">
          <span>{t('当前运行', 'Running')} <strong>{status.version}</strong></span>
          <span>{t('已安装', 'Installed')} <strong>{status.installed ? status.current || t('未知', 'Unknown') : t('未安装', 'Not installed')}</strong></span>
          {uiVersion && <span>{t('窗口界面', 'Window UI')} <strong>{uiVersion}</strong></span>}
        </div>
        {staleWindow && !pendingRestart && <div className="update-note config-heading">
          <span>{t('窗口仍在使用旧界面。刷新会保留终端，未保存的表单内容会丢失。', 'This window is using an older interface. Refreshing keeps terminals open but discards unsaved form changes.')}</span>
          <button type="button" className="btn small" disabled={busy} onClick={() => location.reload()}>{t('刷新界面', 'Refresh interface')}</button>
        </div>}
        {pendingRestart && <p className="update-note">{t('请先保存工作，点击侧栏的「停止服务」，再重新打开 cmux-win 以切换版本。停止服务会关闭所有终端。', 'Save your work, select “Stop service” in the sidebar, then reopen cmux-win to switch versions. Stopping the service closes all terminals.')}</p>}
        {!status.installed ? <p className="update-note">{t('当前为源码版，无法使用内置更新。请从官方发布页下载 Windows 安装包。', 'Built-in updates are unavailable when running from source. Download the Windows installer from the official releases page.')}</p>
          : status.manual_only && <p className="update-note">{t('此测试包使用临时公钥，只能检查更新。请前往官方发布页手动下载并安装。', 'This test build uses a temporary public key and can only check for updates. Download and install updates manually from the official releases page.')}</p>}
        <div className="update-options">
          <div className="config-row">
            <label htmlFor="update-channel">{t('更新通道', 'Update channel')}</label>
            <select id="update-channel" className="config-input" disabled={readOnly} value={status.channel}
              onChange={event => request({ action: 'channel', channel: event.target.value as UpdateStatus['channel'] })}>
              <option value="stable">{channelName('stable')}</option><option value="preview">{channelName('preview')}</option>
            </select>
          </div>
          <div className="config-row">
            <label className="config-check"><input type="checkbox" checked={status.automatic}
              disabled={busy || !status.installed || status.manual_only || (!!pendingRestart && !status.automatic)}
              onChange={event => request({ action: event.target.checked ? 'enable' : 'disable' })} />
              {t('自动检查并安装更新', 'Check for and install updates automatically')}</label>
            <span>{!status.installed || status.manual_only ? t('此版本不支持自动更新。', 'This build does not support automatic updates.')
              : status.channel === 'preview' ? t('启动时每天最多检查一次，包含可能不稳定的预览版。', 'Checks at startup once a day at most. Includes potentially unstable preview builds.')
                : t('启动时每天最多检查一次。', 'Checks at startup once a day at most.')}</span>
          </div>
        </div>
      </>}
      <div role="status">
        {message && <p>{message}</p>}
        {status?.report && !message && !error && <p className="update-report">{t('最近结果　', 'Last result · ')}{updateReport(status.report)}</p>}
      </div>
      {error && <p role="alert">{errorMessage(error)}</p>}
      <div className="update-actions">
        {status ? <button type="button" className="btn" disabled={readOnly}
          onClick={() => request({ action: 'check' })}>{t('检查更新', 'Check for updates')}</button>
          : !busy && <button type="button" className="btn" onClick={() => request()}>{t('重新读取', 'Reload')}</button>}
        {available && !status.manual_only &&
          <button type="button" className="btn primary" onClick={install}>{t('下载并安装', 'Download and install')}</button>}
        <a className={'btn ' + (available && status.manual_only ? 'primary' : 'subtle')}
          tabIndex={0} href={releases} target="_blank" rel="noopener noreferrer" onClick={openReleases}>
          {available && status.manual_only ? t('前往发布页手动下载', 'Download from releases') : t('官方发布页', 'Official releases')}
          <svg className="icon" aria-hidden="true"><use href="#i-external" /></svg>
        </a>
      </div>
      {status?.installed && <footer>
        <p>{t('安装目录　', 'Installation folder · ')}<code>{status.install_dir}</code></p>
        <p>{t('卸载请在 Windows「设置 → 应用」中找到 cmux-win，选择「卸载」。', 'To uninstall, open Windows Settings → Apps, find cmux-win and select Uninstall.')}</p>
      </footer>}
    </div>, panel)}
  </>;
}

createRoot(document.getElementById('update-entry')!).render(<UpdateSettings />);
