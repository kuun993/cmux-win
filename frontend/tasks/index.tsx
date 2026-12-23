import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { t } from '../runtime/i18n.ts';
import {
  desktop, labels, listTasks, TaskInputError, type Creation, type OpenOptions, type Snapshot, type Task,
} from './api';
import { Button, Pill, cancelConfirmation, trapTab, useLanguage, type Run } from './controls';
import { TaskDetail } from './TaskDetail';
import { TaskForm } from './TaskForm';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

interface PanelProps {
  options: OpenOptions;
  onReady: () => void;
  close: () => boolean;
}

function TaskPanel({ options, onReady, close }: PanelProps) {
  useLanguage();
  const states = Object.entries(labels);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [selected, setSelected] = useState<string | null>();
  const [filter, setFilter] = useState('');
  const [formVersion, setFormVersion] = useState(0);
  const [error, setError] = useState<string | TaskInputError>('');
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const reading = useRef<AbortController | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  // Do not let a slow read overwrite a newer mutation or overlap another poll.
  const refresh = useCallback(async () => {
    if (pending.current || reading.current) return;
    const request = new AbortController();
    reading.current = request;
    try {
      const data = await listTasks(request.signal);
      if (request.signal.aborted) return;
      setSnapshot(data);
      setLoadError('');
      setSelected(current => {
        if (current !== undefined) return current;
        if (options.create) return null;
        return options.id || data.tasks.find(task => task.state !== 'archived')?.id || null;
      });
    } catch (reason) {
      if (!request.signal.aborted) setLoadError(message(reason));
    } finally {
      if (reading.current === request) reading.current = null;
    }
  }, [options]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(refresh, 2200);
    return () => {
      window.clearInterval(timer);
      reading.current?.abort();
      reading.current = null;
    };
  }, [refresh]);

  useLayoutEffect(() => {
    if (snapshot || loadError) onReady();
    if (document.activeElement === document.body) closeButton.current?.focus({ preventScroll: true });
  }, [snapshot, loadError, onReady, busy]);

  const run: Run = async operation => {
    if (pending.current) return;
    pending.current = true;
    reading.current?.abort();
    setBusy(true);
    setError('');
    try {
      await operation();
    } catch (reason) {
      setError(reason instanceof TaskInputError ? reason : message(reason));
      pending.current = false;
      if (closeButton.current) void refresh();
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  function created({ tasks, warning }: Creation) {
    setSnapshot(data => data && { ...data, tasks: [...tasks].reverse().concat(data.tasks) });
    setFilter('');
    setSelected(tasks[0].id);
    const partial = warning?.match(/^已创建 (\d+) 个任务，后续工作树创建失败。/);
    setError(warning && partial ? new TaskInputError(warning,
      `Created ${partial[1]} task(s). Could not create the next worktree. ` + warning.slice(partial[0].length)) : warning || '');
  }

  function changed(task: Task) {
    setSnapshot(data => data && { ...data, tasks: data.tasks.map(row => row.id === task.id ? task : row) });
  }

  const tasks = snapshot?.tasks ?? [];
  const active = tasks.filter(task => task.state !== 'archived');
  const rows = filter ? tasks.filter(task => task.state === filter) : active;
  const current = tasks.find(task => task.id === selected);
  const outsideFilter = current && !rows.includes(current);
  const firstTask = snapshot && !tasks.length;

  function selectFilter(next: string) {
    setFilter(next);
    setError('');
    if (selected === null) return; // Keep an open creation form and its draft.
    const visible = next ? tasks.filter(task => task.state === next) : active;
    if (!visible.some(task => task.id === selected)) setSelected(visible[0]?.id ?? '');
  }
  const counts = states.map(([key, label]) => {
    const count = active.filter(task => task.state === key).length;
    return count ? `${count} ${label}` : '';
  }).filter(Boolean).join(' · ');

  return <div id="workspace-tasks" aria-busy={busy || undefined}
    onClick={event => { if (event.target === event.currentTarget) close(); }}
    onClickCapture={event => {
      if (pending.current && event.target instanceof Element && event.target.closest('button:not([data-do="close"])')) {
        event.preventDefault();
        event.stopPropagation();
      }
    }}
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) close();
      else trapTab(event.currentTarget, event.nativeEvent);
    }}>
    <section className="task-window" role="dialog" aria-modal="true" aria-labelledby="task-heading">
      <header>
        <strong id="task-heading">{t('开发任务', 'Development tasks')}</strong>
        <span id="task-counts">{snapshot ? counts || t('本机 Git 工作树', 'Local Git worktrees') : t('正在读取任务…', 'Loading tasks…')}</span>
        {snapshot && selected !== null && <Button action="new" variant="primary" onClick={() => {
          setSelected(null);
          setFormVersion(version => version + 1);
          setError('');
        }}>{t('＋ 新建任务', '＋ New task')}</Button>}
        <button type="button" className="btn small subtle" data-do="close" aria-label={t('关闭开发任务', 'Close development tasks')}
          ref={closeButton} autoFocus onClick={close}>{t('关闭', 'Close')}</button>
      </header>
      <div id="task-error" role="alert">{error instanceof TaskInputError ? t(error.zh, error.en) : error || loadError}</div>
      <div className="task-columns">
        {firstTask ? <aside className="task-guide">
          <strong>{t('第一次使用', 'Getting started')}</strong>
          <ol>
            <li>{t('选择本机仓库', 'Choose a local repository')}
              <p>{t('从当前提交创建新分支。原目录中未提交的改动留在原处。', 'Each new branch starts at the current commit. Uncommitted changes stay in the original folder.')}</p></li>
            <li>{t('先试一个任务', 'Try one task')}
              <p>{t('选择已在本机登录的 Agent，或用本机终端手动操作。', 'Choose an agent you’ve signed in to locally, or work manually in a local terminal.')}</p></li>
            <li>{t('检查改动', 'Review changes')}
              <p>{t('打开工作区跟进执行，在「变更与 Diff」里审阅。提交后可以移除工作树并保留分支。', 'Follow progress in the workspace and review “Changes and diff”. After committing, you can remove the worktree and keep the branch.')}</p></li>
          </ol>
        </aside> : <aside>
          <select className="modal-input" id="task-filter" aria-label={t('任务筛选', 'Filter tasks')} value={filter}
            disabled={busy} onChange={event => selectFilter(event.target.value)}>
            <option value="">{t('当前任务', 'Active tasks')}</option>
            {states.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
          <div id="task-list">
            {rows.map(task => <button key={task.id} type="button" data-id={task.id}
              aria-pressed={selected === task.id} onClick={() => {
                if (task.id !== selected) {
                  setSelected(task.id);
                  setError('');
                  void refresh();
                }
              }}>
              <strong>{task.title}</strong>
              <small><Pill state={task.state} /> <code>:{task.port}</code></small>
            </button>)}
            {snapshot && !rows.length && <p>{t('暂无匹配任务', 'No matching tasks')}</p>}
          </div>
        </aside>}
        <section id="task-main" key={current?.id ?? formVersion}>
          {snapshot && selected === null && <TaskForm snapshot={snapshot} defaults={formVersion ? {} : options}
            onCreated={created} run={run} />}
          {snapshot && selected !== null && !current && <p>{rows.length
            ? t('请选择左侧任务。', 'Select a task from the list.')
            : t('当前筛选下没有任务，请切换筛选或新建任务。', 'No tasks match this filter. Change the filter or create a task.')}</p>}
          {outsideFilter && <div role="status">
            <p>{t(`「${current.title}」现为「${labels[current.state]}」，已移出当前列表。`,
              `“${current.title}” is now “${labels[current.state]}” and no longer matches this filter.`)}</p>
            <Button action="reveal" onClick={() => selectFilter(current.state === 'archived' ? 'archived' : '')}>
              {t('查看此任务', 'Show this task')}
            </Button>
          </div>}
          {snapshot && current && <div hidden={outsideFilter}>
            <TaskDetail task={current} gh={snapshot.gh} onChanged={changed} run={run} close={close} />
          </div>}
        </section>
      </div>
    </section>
  </div>;
}

// A fresh panel per open keeps pending reads, form state and keyboard focus scoped to one session.
const root = createRoot(document.body.appendChild(document.createElement('div')));
let generation = 0;
let active: { ready: () => void; previous: Element | null } | null = null;
const hidden = <div id="workspace-tasks" className="hidden" />;
root.render(hidden);

function close() {
  if (!active) return;
  const { previous, ready } = active;
  active = null;
  cancelConfirmation();
  ready();
  flushSync(() => root.render(hidden));
  if (previous instanceof HTMLElement) previous.focus();
}

function open(options: OpenOptions = {}) {
  const previous = active?.previous || document.activeElement;
  active?.ready();
  cancelConfirmation();
  return new Promise<void>(ready => {
    const session = { previous, ready };
    active = session;
    root.render(<TaskPanel key={++generation} options={options} onReady={ready} close={() => {
      if (active !== session) return false;
      close();
      return true;
    }} />);
  });
}

desktop.workspaceTasks = { open, close };
