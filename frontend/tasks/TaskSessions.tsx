import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { TaskEntry } from '../../worker/team-protocol.ts';
import { t } from '../runtime/i18n';
import { desktop, labels, showTerminal, teamRequest, type TaskState } from './api';
import { Icon, useLanguage } from './controls';
import { label, sessionTitle } from './TeamConversation';

declare const state: import('../runtime/protocol.ts').Snapshot;
declare function activeWorkspace(): { task_id?:string } | undefined;

function status(row:TaskEntry) {
  if (row.kind==='development') return labels[row.state as TaskState];
  if (row.state==='planning') return t('分工中','Planning');
  if (row.state==='deciding') return t('评估中','Evaluating');
  return label(row.state);
}

function openTask(row:TaskEntry) {
  if (row.kind!=='development') {
    void desktop.workspaceTasks.open({teamId:row.id});
    return;
  }
  const details = () => desktop.workspaceTasks.open({id:row.id});
  const term = row.terminal_id && state.terminals[row.terminal_id];
  if (!term || term.spec.task_id!==row.id || !term.alive) return void details();
  void showTerminal({terminal_id:term.id,workspace_id:row.workspace_id ?? null,service_id:null},false).catch(details);
}

export function TaskSessions() {
  useLanguage();
  const [rows,setRows] = useState<TaskEntry[]>([]);
  const [failed,setFailed] = useState(false);
  const [selected,setSelected] = useState<string>();
  useEffect(()=>{
    let timer:number;
    let reading:AbortController | undefined;
    async function refresh() {
      clearTimeout(timer);
      reading?.abort();
      if (document.hidden) return;
      const controller = reading = new AbortController();
      let delay = 5000;
      try {
        const response = await teamRequest<{entries:TaskEntry[]}>({op:'list'},controller.signal);
        if (controller.signal.aborted) return;
        const entries = response.entries ?? [];
        setRows(entries);
        setFailed(false);
        delay = entries.length ? 2400 : 15000;
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(refresh,delay);
      }
    }
    const select = () => setSelected(document.querySelector<HTMLElement>('.task-session')?.dataset.id || activeWorkspace()?.task_id);
    const observer = new MutationObserver(select);
    observer.observe(document.getElementById('workspace-list')!,{childList:true});
    observer.observe(document.getElementById('workspace-area')!,{childList:true});
    select();
    void refresh();
    window.addEventListener('cmux-tasks-changed',refresh);
    document.addEventListener('visibilitychange',refresh);
    return ()=>{
      observer.disconnect();
      clearTimeout(timer);
      reading?.abort();
      window.removeEventListener('cmux-tasks-changed',refresh);
      document.removeEventListener('visibilitychange',refresh);
    };
  },[]);
  return <>
    {createPortal(String(rows.length),document.getElementById('task-session-count')!)}
    {failed && <button className="task-empty" onClick={()=>window.dispatchEvent(new Event('cmux-tasks-changed'))}>
      {t('任务列表更新失败，点击重试','Task list unavailable. Retry')}</button>}
    {rows.map(row=>{
      const detail = t('查看任务详情','View task details');
      const agent = row.kind==='team' ? t('协调者','Coordinator')+' · '+row.agent : row.agent;
      return <div key={row.id} className="task-entry" data-kind={row.kind} data-id={row.id}>
        <button className="task-link" aria-current={row.id===selected?'true':undefined}
          title={row.title+' — '+agent+' · '+status(row)} onClick={()=>openTask(row)}>
          <span className={'kind-icon '+(row.kind==='team'?'codex':'shell')}><Icon name={row.kind==='team'?'sparkles':row.kind==='solo'?'terminal':'code'}/></span>
          <span className="task-caption">
            <strong>{row.kind==='development' ? row.title : sessionTitle(row.title)}</strong>
            <small><i data-state={row.state}/>{status(row)}<span>· {row.kind==='development'?t('开发任务','Development'):agent}</span></small>
          </span>
        </button>
        {row.kind==='development' && <button className="task-details" title={detail} aria-label={detail}
          onClick={()=>void desktop.workspaceTasks.open({id:row.id})}>•••</button>}
      </div>;
    })}
  </>;
}
