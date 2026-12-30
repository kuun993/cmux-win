import {useLayoutEffect, useRef, useState} from 'react';
import {t} from '../runtime/i18n';
import {confirmAction, Icon} from './controls';
import {desktop} from './api';
import type {TeamRun, Target, Worker} from '../../worker/team-protocol.ts';

export function label(state:string) {
  const labels:Record<string,string> = {
    replying:t('正在回复','Replying'),idle:t('待命','On standby'),planning:t('协调者正在分工','Planning'), dispatch:t('确认分工','Review assignments'),
    working:t('执行中','Running'), review:t('确认回传','Review reports'),
    deciding:t('协调者正在评估结果','Evaluating reports'),done:t('已完成','Completed'),
    failed:t('失败','Failed'), partial:t('部分完成','Partial'),cancelled:t('已停止','Stopped'),
    waiting:t('等待分派','Waiting'),running:t('执行中','Running'),
  };
  return labels[state] ?? state;
}

// Only shorten display labels. The original prompt also identifies the task in the transcript.
export function sessionTitle(text:string) {
  const first = text.split(/[\r\n]/,1)[0].trim().replace(/^#{1,6}\s+/, '');
  const clause = first.split(/[。！？；，]|[;?!,]\s/,1)[0].trim();
  const title = clause.match(/^你是(.+?)的协调者$/)?.[1]
    ?? clause.match(/^you are the coordinator for (.+)$/i)?.[1]
    ?? (first.length>36 && clause.length>=6 ? clause : first);
  const chars = Array.from(title);
  return chars.length > 36 ? chars.slice(0,36).join('').trimEnd()+'…' : title;
}

export function location(target:Target) {
  const base = target.remote ? t('远程','Remote')+' · '+target.name+' · Codex' : t('本机','Local')+' · '+target.name;
  const session = target.existing;
  return session ? [session.workspace,session.title,base,session.id.slice(-8)].filter(Boolean).join(' · ') : base;
}

// Use the shell's single Markdown parser. Never put model-generated HTML in the DOM.
declare const CmuxRuntime: Pick<typeof import('../runtime/index.ts'), 'renderReply'>;
declare function browserAddress(raw:string): URL;
declare function loopbackPort(url:URL): number|null;
declare function openExternalPage(url:string): Promise<void>;
declare function showToast(text:string, kind:'ok'|'error', duration:number): void;

async function openLink(raw:string, profile_id?:string) {
  try {
    const url = browserAddress(raw);
    const preview = !!loopbackPort(url);
    if (!await confirmAction(()=>[
      preview ? (profile_id ? t('预览远端网页？','Preview the remote page?') : t('预览本机网页？','Preview the local page?'))
        : t('在系统浏览器打开链接？','Open this link in your default browser?'),
      url.href, t('打开','Open'),
    ],false)) return;
    if (preview) await desktop.workspaceBrowser.open({url:url.href,profile_id,workspace_id:null});
    else await openExternalPage(url.href);
  } catch (error) {
    showToast((error as Error).message,'error',4500);
  }
}

function Report({text,target}:{text:string;target:Target}) {
  const body = useRef<HTMLDivElement>(null);
  const profile = target.remote?.profile_id;
  useLayoutEffect(()=>{
    const el = body.current!;
    el.replaceChildren();
    el.classList.remove('literal');
    CmuxRuntime.renderReply(el,text,uri=>void openLink(uri,profile));
  },[text,profile]);
  return <div className="team-report markdown-body" ref={body}/>;
}

async function copyText(text:string) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(t('已复制','Copied'),'ok',1500);
  } catch {
    showToast(t('无法访问剪贴板，请选中文字后复制','Clipboard unavailable. Select the text to copy it.'),'error',3500);
  }
}

function CopyText({text}:{text:string}) {
  return <button type="button" className="copy-reply" onClick={()=>void copyText(text)}>
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v10a1 1 0 0 0 1 1h1"/>
    </svg>{t('复制','Copy')}
  </button>;
}

function preview(text:string) {
  const intro = text.trim().split(/\r?\n/,1)[0];
  return intro.replace(/^#{1,6}\s+/, '') + (intro.length<text.trim().length?'…':'');
}

export function Question({text,target,tag}:{text:string;target:Target;tag?:string}) {
  const [open,setOpen] = useState(false);
  const [source,setSource] = useState(false);
  const length = Array.from(text).length;
  if (length<=160 && text.split('\n').length<=4) {
    return <div className="task-question team-report">{tag && <small>{tag}</small>}{text}</div>;
  }
  return <section className="task-brief">
    <button type="button" className="brief-toggle" aria-expanded={open} onClick={()=>setOpen(!open)}>
      <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8L14 2ZM14 2v6h6M8 12h8M8 16h6"/>
      </svg>
      <strong>{tag || t('任务说明','Instructions')}</strong>
      <small>{t(length+' 字', length+' characters')}</small>
      <span>{open?t('收起','Collapse'):t('展开','Expand')}</span>
    </button>
    {open ? <>
      <div className="brief-tools">
        <button type="button" onClick={()=>setSource(!source)}>{source?t('查看排版','Preview'):t('查看原文','View source')}</button>
        <CopyText text={text}/>
      </div>
      {source ? <div className="team-report">{text}</div> : <Report text={text} target={target}/>}
    </> : <div className="brief-preview">{preview(text)}</div>}
  </section>;
}

export function Reply({run,text}:{run:TeamRun;text:string}) {
  const team = run.workers.length>0;
  const target = run.lead.target;
  const pending = run.workers.filter(w=>w.state==='running').map(w=>w.id).join(', ');
  return <div className="task-response">
    <div className="team-lead">
      <span><Icon name={team?'sparkles':'terminal'}/></span>
      <strong>{team?t('协调者','Coordinator'):target.name}</strong>
      <small>{team ? (target.remote?'Codex':target.name) : (target.remote?target.name:t('本机','Local'))}</small>
      {text && <CopyText text={text}/>}
      {!text && run.phase==='working' && pending && <small className="awaiting">
        {t('等待 '+pending+' 回报','Waiting for '+pending)}
      </small>}
    </div>
    {text && <Report text={text} target={target}/>}
  </div>;
}

function Assignment({worker}:{worker:Worker}) {
  const {task,target}=worker;
  const [expanded,setExpanded]=useState(false);
  const long=task.length>300 || task.split('\n').length>10;
  return <div className="focus-assignment">
    <MemberInfo worker={worker} compact/>
    {long && !expanded ? <div className="brief-preview">{preview(task)}</div> : <Report text={task} target={target}/>}
    {long && <button type="button" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
      {expanded?t('收起分工','Collapse assignment'):t('查看完整分工','View assignment')}
    </button>}
  </div>;
}

export function Activity({run,current}:{run:TeamRun;current:Worker[]}) {
  const assigned = run.phase==='working' || run.phase==='deciding';
  if (!assigned || !current.length) return <div className="task-activity">{label(run.phase)}</div>;
  return <section className="round-focus">
    {run.objective && <h2>{run.objective}</h2>}
    {current.map(w=><Assignment key={w.id} worker={w}/>)}
  </section>;
}

export function MemberInfo({worker,compact=false}:{worker:Worker;compact?:boolean}) {
  const {target,state} = worker;
  return <div className="member-info">
    <b>{worker.id}</b>
    <div><strong>{worker.role}</strong>
      <small title={location(target)}><Icon name={target.remote?'server':'terminal'}/>
        {target.remote ? t('远程','Remote')+' · '+target.name+' · Codex' : location(target)}</small>
      {!compact && <code title={target.directory}>{target.directory}</code>}
    </div>
    <span className="task-pill" data-status={state}>{label(state)}</span>
  </div>;
}

export function TeamProgress({run,hidden}:{run:TeamRun;hidden:boolean}) {
  const current=run.workers.filter(w=>w.state!=='idle');
  const rounds=[...run.history];
  if (run.round) rounds.push({round:run.round,objective:run.objective,assignments:current});
  return <aside id="task-progress" aria-label={t('协作进度','Team progress')} hidden={hidden}>
    <section className="rounds">
      <h3>{t('执行进度','Progress')}</h3>
      {!rounds.length && <small>{label(run.phase)}</small>}
      {rounds.map(({round,objective,assignments})=>{
        const latest=round===run.round;
        const failed=assignments.some(w=>w.state==='failed');
        const done=assignments.filter(w=>w.state==='done').length;
        const state=failed?'failed':done===assignments.length?'done':latest?run.phase:'cancelled';
        return <details key={round} className={latest?'team-progress':'team-history'} data-state={state}>
          <summary>
            <span className="round-heading">
              <b>{t('第 '+round+' 轮','Round '+round)}</b>
              <small>{failed?t('有失败','Failures'):t('已回报','Reported')} {done}/{assignments.length}</small>
            </span>
            <span className="round-goal">{objective || assignments.map(w=>w.id).join(' · ')}</span>
          </summary>
          {assignments.map(w=>{
            const member=run.workers.find(m=>m.id===w.id)!;
            return <article key={w.id}>
              <div className="team-heading"><strong>{w.id} · {member.role}</strong>
                <span className="task-pill" data-status={w.state}>{label(w.state)}</span></div>
              <small>{t('分派内容','Assignment')}</small>
              <div className="team-report">{w.task}</div>
              {w.result && <><small>{t('成员回报','Report')}</small><Report text={w.result} target={member.target}/></>}
            </article>;
          })}
        </details>;
      })}
    </section>
    <section className="member-list">
      <h3>{t('协作成员','Workers')} <span>{run.workers.length}</span></h3>
      {run.workers.map(w=><MemberInfo key={w.id} worker={w}/>)}
    </section>
  </aside>;
}
