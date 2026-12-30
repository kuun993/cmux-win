import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { t } from '../runtime/i18n.ts';
import {
  desktop, labels, listTasks, tasksChanged, TaskInputError, type Creation, type OpenOptions, type Snapshot, type Task,
} from './api';
import { Button, Icon, Pill, SelectCaption, cancelConfirmation, trapTab, useLanguage, type Run } from './controls';
import { TaskDetail } from './TaskDetail';
import { TaskForm } from './TaskForm';
import { TeamPanel } from './TeamPanel';
import { TaskSessions } from './TaskSessions';

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

interface PanelProps {
  options: OpenOptions;
  onReady: () => void;
  close: () => boolean;
  navigate: (id:string|null) => void;
}

function TaskPanel({ options, onReady, close, navigate }: PanelProps) {
  useLanguage();
  const states = Object.entries(labels);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [selected, setSelected] = useState<string | null>();
  const [filter, setFilter] = useState('');
  const [formVersion, setFormVersion] = useState(0);
  const [error, setError] = useState<string | TaskInputError>('');
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  // Mount the team panel on first visit, then keep drafts when switching views.
  const [team, setTeam] = useState<boolean | undefined>(options.teamId===null ? true : undefined);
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
    tasksChanged();
    setSnapshot(data => data && { ...data, tasks: [...tasks].reverse().concat(data.tasks) });
    setFilter('');
    setSelected(tasks[0].id);
    const partial = warning?.match(/^已创建 (\d+) 个任务，后续工作树创建失败。/);
    setError(warning && partial ? new TaskInputError(warning,
      `Created ${partial[1]} task(s). Could not create the next worktree. ` + warning.slice(partial[0].length)) : warning || '');
  }

  function changed(task: Task) {
    tasksChanged();
    setSnapshot(data => data && { ...data, tasks: data.tasks.map(row => row.id === task.id ? task : row) });
  }

  const tasks = snapshot?.tasks ?? [];
  const active = tasks.filter(task => task.state !== 'archived');
  const rows = filter ? tasks.filter(task => task.state === filter) : active;
  const current = tasks.find(task => task.id === selected);
  const outsideFilter = current && !rows.includes(current);
  const compact = !team && !tasks.length;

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
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
        // A customizable select bubbles Escape while its picker is still open.
        if (CSS.supports('selector(select:open)') && event.currentTarget.querySelector('select:open')) return;
        close();
      } else trapTab(event.currentTarget, event.nativeEvent);
    }}>
    <section className={compact ? 'task-window task-compact' : 'task-window'} role="dialog" aria-modal="true"
      aria-labelledby={team ? 'task-team-heading' : 'task-heading'}>
      <header>
        <nav className="task-navigation" aria-label={t('任务视图', 'Task views')}>
          <button type="button" id="task-heading" data-do="tasks" aria-pressed={!team} onClick={() => team && setTeam(false)}>
            <Icon name="code" />{t('开发任务', 'Development tasks')}
          </button>
          <button type="button" id="task-team-heading" data-do="team" aria-pressed={!!team} onClick={() => setTeam(true)}>
            <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="9" cy="8" r="3.5" /><path d="M2 20v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1M16 5a3.5 3.5 0 0 1 0 6.5M18 14a5 5 0 0 1 4 5v1" />
            </svg>
            {t('会话任务', 'Session tasks')}
          </button>
        </nav>
        {!team && !snapshot && !loadError && <span role="status">{t('正在读取任务…', 'Loading tasks…')}</span>}
        {!team && snapshot && selected !== null && <Button action="new" variant="primary" onClick={() => {
          setSelected(null);
          setFormVersion(version => version + 1);
          setError('');
        }}><Icon name="plus" />{t('新建任务', 'New task')}</Button>}
        <button type="button" className="btn small subtle" data-do="close" aria-label={t('关闭任务面板', 'Close task panel')}
          ref={closeButton} autoFocus onClick={close}><Icon name="close" /></button>
      </header>
      {team !== undefined && <div className="task-team-view" hidden={!team}><TeamPanel id={options.create ? null : undefined} navigate={navigate} /></div>}
      <div id="task-error" role="alert" hidden={team}>{error instanceof TaskInputError ? t(error.zh, error.en) : error || loadError}</div>
      <div className="task-columns" hidden={team}>
        {tasks.length > 0 && <aside>
          <select className="modal-input" id="task-filter" aria-label={t('任务筛选', 'Filter tasks')} value={filter}
            title={states.find(([key]) => key === filter)?.[1]}
            disabled={busy} onChange={event => selectFilter(event.target.value)}>
            <SelectCaption />
            <option value="">{t('当前任务', 'Active tasks')}</option>
            {states.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
          {!filter && counts && <div id="task-counts">{counts}</div>}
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

// Keep the terminal mounted at its original size. Only the visible task owns
// keyboard focus, and switching back never replays terminal history.
function TaskSession({options,onReady,close,navigate}:PanelProps) {
  useLanguage();
  const area = document.getElementById('workspace-area')!;
  const view = useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const background = Array.from(area.children).filter((el):el is HTMLElement=>
      el instanceof HTMLElement && el!==view.current && !el.inert);
    for (const el of background) el.inert=true;
    view.current?.focus({preventScroll:true});
    onReady();
    return ()=>{for (const el of background) el.inert=false;};
  },[area,onReady]);
  return createPortal(<div id="workspace-tasks" className="task-session task-window" data-id={options.teamId}
    tabIndex={-1} ref={view} onKeyDown={event=>{
      if (event.key==='Escape' && !event.nativeEvent.isComposing) close();
    }}>
    <TeamPanel id={options.teamId} navigate={navigate} close={close}/>
  </div>,area);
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
    const Panel = options.teamId ? TaskSession : TaskPanel;
    root.render(<Panel key={++generation} options={options} onReady={ready} navigate={id=>{
      if (active===session) void open({teamId:id,create:id===null});
    }} close={() => {
      if (active !== session) return false;
      close();
      return true;
    }} />);
  });
}

desktop.workspaceTasks = { open, close };
const sidebar = document.getElementById('task-sessions');
if (sidebar) createRoot(sidebar).render(<TaskSessions/>);
