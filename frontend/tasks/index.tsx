import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import {
  desktop, labels, listTasks, type Creation, type OpenOptions, type Snapshot, type Task,
} from './api';
import { Button, Pill, cancelConfirmation, trapTab, type Run } from './controls';
import { TaskDetail } from './TaskDetail';
import { TaskForm } from './TaskForm';

const states = Object.entries(labels);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

interface PanelProps {
  options: OpenOptions;
  onReady: () => void;
  close: () => boolean;
}

function TaskPanel({ options, onReady, close }: PanelProps) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [selected, setSelected] = useState<string | null>();
  const [filter, setFilter] = useState('');
  const [formVersion, setFormVersion] = useState(0);
  const [error, setError] = useState('');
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
      setError(message(reason));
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
    setError(warning || '');
  }

  function changed(task: Task) {
    setSnapshot(data => data && { ...data, tasks: data.tasks.map(row => row.id === task.id ? task : row) });
  }

  const tasks = snapshot?.tasks ?? [];
  const active = tasks.filter(task => task.state !== 'archived');
  const rows = filter ? tasks.filter(task => task.state === filter) : active;
  const current = tasks.find(task => task.id === selected);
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
        <strong id="task-heading">开发任务</strong>
        <span id="task-counts">{snapshot ? counts || '从一个需求开始' : '正在读取任务…'}</span>
        <Button action="new" variant="primary" disabled={!snapshot} onClick={() => {
          setSelected(null);
          setFormVersion(version => version + 1);
          setError('');
        }}>＋ 新建任务</Button>
        <button type="button" className="btn small subtle" data-do="close" aria-label="关闭开发任务"
          ref={closeButton} autoFocus onClick={close}>关闭</button>
      </header>
      <div id="task-error" role="alert">{error || loadError}</div>
      <div className="task-columns">
        <aside>
          <select className="modal-input" id="task-filter" aria-label="任务筛选" value={filter}
            onChange={event => setFilter(event.target.value)}>
            <option value="">当前任务</option>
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
            {snapshot && !rows.length && <p>暂无匹配任务</p>}
          </div>
        </aside>
        <section id="task-main" key={current?.id ?? formVersion}>
          {snapshot && (current
            ? <TaskDetail task={current} gh={snapshot.gh} onChanged={changed} run={run} close={close} />
            : <TaskForm snapshot={snapshot} defaults={formVersion ? {} : options} onCreated={created} run={run} />)}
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
