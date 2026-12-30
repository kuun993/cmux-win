import {label, location, TeamProgress, Reply, MemberInfo} from './TeamConversation';
import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {t} from '../runtime/i18n';
import {Button, Icon, SelectCaption} from './controls';
import {desktop, tasksChanged, teamRequest} from './api';
import {createPortal} from 'react-dom';

import {conversation, defaultRounds, isKimi, maxRounds, finished, remoteAbsolutePath, sourceKey, type TeamRun, type Target} from '../../worker/team-protocol.ts';

type Choice = {
  source:string; directory:string; role:string; binding?:unknown[];
  session?:{key:string;directory:string;override?:string};
};
type Snapshot = {targets?:Target[];run:TeamRun|null};
const active = ['replying','planning','working','deciding'];
function unavailable(target:Target) {
  switch (target.existing?.unavailable) {
    case 'busy': return t('忙碌中','Busy');
    case 'no-id': return t('未上报会话 ID','Missing session ID');
  }
  return '';
}

function SessionHint({source,choices}:{source:Target;choices:Target[]}) {
  if (choices.some(item=>!unavailable(item))) {
    return <small>{t('选择会话后，可确认或修改工作目录。','Select a session to review or change its directory.')}</small>;
  }
  if (choices.length && choices.every(item=>item.existing?.unavailable==='busy')) {
    return <small>{t('会话正在使用中，等待任务结束后点「刷新会话」。','All sessions are busy. Refresh after the current tasks finish.')}</small>;
  }
  if (source.remote) {
    return <small>{t('请先在该服务器打开 Codex 会话，等待任务结束后刷新。','Open a Codex tab on this server and refresh when idle.')}</small>;
  }
  return <small>{t('需要上报会话 ID。在本机终端运行 ', 'To report a session ID, run ')}
    <code>cmux agent-hook-config {source.agent}</code>
    {t('，将输出合入 CLI 配置。重新打开会话后点「刷新会话」。',
      ' in a local terminal. Merge the snippet into the CLI configuration, reopen the session and refresh.')}</small>;
}

const request = teamRequest<Snapshot>;
// Manual edits stay in memory only, scoped to one handoff in a specific run.
const drafts = new Map<string,{stage:string; edits:string[]; question:string; scope?:string}>();
function stage(run:TeamRun) {
  return [run.phase,run.round,run.turns.length].join('/');
}

function choice(target:Target,role:string):Choice {
  return {source:target.key,directory:target.directory,role,binding:target.remote?.binding,session:undefined};
}

function member({source,directory,role,binding,session}:Choice) {
  return {source,role,binding,key:session?.key ?? source,sessionDirectory:session?.directory,
    directory:session?.override ?? session?.directory ?? directory};
}

function DirectoryField({name,source,choices,value,onChange,onError}:{
  name:string; source:Target; choices:Target[]; value:string;
  onChange:(dir:string)=>void; onError:(message:string)=>void;
}) {
  const picker = desktop.cmuxDesktop?.api;
  const remote = !!source.remote;
  const known = remote ? [...new Set([source.directory,...choices.map(item=>item.directory)].filter(remoteAbsolutePath))] : [];
  const invalid = remote && !!value.trim() && !remoteAbsolutePath(value.trim());
  return <>
    <label className="team-directory">
      <span><Icon name={remote?'server':'folder'}/>{remote?t('远程目录','Remote path'):t('本机目录','Local path')}</span>
      <input className="modal-input" aria-label={name+t(' 目录',' directory')} value={value} title={value}
        aria-invalid={invalid} spellCheck={false} maxLength={2048}
        placeholder={remote?t('输入远程绝对路径，如 /apps/project 或 D:\\Projects\\app','Enter a remote path, e.g. /apps/project or D:\\Projects\\app')
          :t('选择文件夹或输入本机绝对路径','Choose a folder or enter an absolute path')}
        onChange={e=>onChange(e.target.value)}/>
    </label>
    {!!known.length && <select className="modal-input team-directories" aria-label={name+t(' 已知目录',' known paths')}
      value="" onChange={e=>onChange(e.target.value)}>
      <option value="" disabled>{t('已知目录','Known paths')}</option>
      {known.map(path=><option key={path} value={path}>{path}</option>)}
    </select>}
    {!remote && picker?.choose_directory &&
      <Button action="team-browse" variant="subtle" onClick={async()=>{
        try {
          const dir = await picker.choose_directory?.();
          if (dir) onChange(dir);
        } catch(e) { onError((e as Error).message); }
      }}>{t('选择文件夹','Choose folder')}</Button>}
    {invalid && <small role="alert">{t('请输入以 / 或盘符开头的远程绝对路径。','Enter an absolute remote path starting with / or a drive letter.')}</small>}
  </>;
}

export function TeamPanel({id,navigate,close}:{id?:string|null;navigate:(id:string|null)=>void;close?:()=>void}) {
  const [targets,setTargets] = useState<Target[]>([]);
  const [goal,setGoal] = useState('');
  const [members,setMembers] = useState<Choice[]>([]);
  const [confirm,setConfirm] = useState(false);
  const [limit,setLimit] = useState(defaultRounds);
  const [advanced,setAdvanced] = useState(false);
  const [allowCrossMachine,setAllowCrossMachine] = useState(false);
  const [allowKimiAuto,setAllowKimiAuto] = useState(false);
  const [run,setRun] = useState<TeamRun|null>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [edits,setEdits] = useState<string[]>([]);
  const [question,setQuestion] = useState('');
  // null is a reply-only question, '' lets the coordinator choose, an ID restricts dispatch.
  const [scope,setScope] = useState<string|null>(null);
  const [progressOverride,setProgressOverride] = useState<boolean>();
  const [compact,setCompact] = useState(false);
  const showProgress=progressOverride ?? !compact;
  const panel=useRef<HTMLElement>(null);
  useLayoutEffect(()=>{
    const el=panel.current!;
    const measure=()=>setCompact(el.clientWidth<670);
    measure();
    const observer=new ResizeObserver(measure);
    observer.observe(el);
    return ()=>observer.disconnect();
  },[]);
  function toggleProgress() {
    setProgressOverride(!showProgress);
    if (!showProgress) requestAnimationFrame(()=>{
      const pane=transcript.current;
      const progress=pane?.querySelector<HTMLElement>('#task-progress');
      if (pane && progress && getComputedStyle(progress).position==='static') {
        pane.scrollTop+=progress.getBoundingClientRect().top-pane.getBoundingClientRect().top-12;
      }
    });
  }
  const transcript = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(()=>{
    const pane=transcript.current;
    if (pane && following.current && run?.turns.length) pane.scrollTop=pane.scrollHeight;
  },[run?.turns.length,run?.phase]);
  useEffect(()=>{
    if (run) tasksChanged();
  },[run?.phase]);
  const pending = useRef<AbortController|null>(null);
  const solo = members.length===1;
  const [savedWorkers,setSavedWorkers] = useState<Choice[]>([]);

  function accept(data:Snapshot) {
    if (data.run && !id) return navigate(data.run.id);
    if (data.targets) {
      const list = data.targets;
      setTargets(list);
      const first = list.find(item=>!item.existing && !item.remote) ?? list.find(item=>!item.existing);
      if (first) setMembers(old => old.length ? old : [
        choice(first, 'lead'), choice(first,t('实现','Implementation')),
      ]);
    }
    setRun(data.run);
    const next=data.run;
    if (!next) return;
    const draft=drafts.get(next.id);
    if (draft?.stage===stage(next)) {
      setEdits(draft.edits);
      setQuestion(draft.question);
      setScope(draft.scope ?? null);
    } else {
      drafts.delete(next.id);
      setScope(null);
      setQuestion('');
      setEdits(next.workers.filter(w=>w.state!=='idle').map(worker => next.phase==='dispatch' ? worker.task : worker.result));
    }
  }
  useEffect(() => {
    if (run === null || (run && !active.includes(run.phase))) return;
    const controller = new AbortController();
    pending.current = controller;
    let timer:number;
    async function read() {
      try {
        const data = await request({op:'status',id},controller.signal);
        if (!controller.signal.aborted) {setError('');accept(data);}
      } catch (e) {
        if (controller.signal.aborted) return;
        setError((e as Error).message);
        if (run) timer=window.setTimeout(read,3000);
      }
    }
    timer=window.setTimeout(read,run ? 1000 : 0);
    return () => {clearTimeout(timer); controller.abort();};
  },[run,id]);

  async function send(op:string,fields:object = {}) {
    if (busy) return;
    pending.current?.abort();
    setBusy(true);
    setError('');
    try {
      const data = await request({op,id,phase:run?.phase,round:run?.round,...fields});
      if (op==='reply'||op==='continue') following.current=true;
      if (op!=='status') {
        if (id) drafts.delete(id);
        if (op==='start' || op==='clear') tasksChanged();
        resetConsent();
      }
      if (op==='clear') navigate(null);
      else accept(data);
    } catch (e) {
      setError((e as Error).message);
    } finally {setBusy(false);}
  }
  const fresh = targets.filter(target=>!target.existing);
  const clis = fresh.filter(target=>!target.remote);
  const servers = fresh.filter(target=>target.remote);
  const sessions = targets.filter(target=>target.existing);
  const sources = members.map(m=>fresh.find(item=>item.key===m.source &&
    JSON.stringify(m.binding)===JSON.stringify(item.remote?.binding)));
  const selected = members.map((m,i)=>sources[i] && (m.session
    ? sessions.find(item=>item.key===m.session?.key && sourceKey(item)===m.source && item.directory===m.session.directory)
    : sources[i]));
  const cross = sources.some(item=>item?.remote?.profile_id!==sources[0]?.remote?.profile_id);
  const existing = members.some(m=>m.session);
  function taken(target:Target,index:number) {
    const id = conversation(target);
    return !!id && selected.some((other,n)=>n!==index && other && conversation(other)===id);
  }
  const invalid = members.some((m,i)=>{
    const target=selected[i];
    const directory = member(m).directory.trim();
    return !target || target.existing?.unavailable || taken(target,i) || !directory ||
      (target.remote && !remoteAbsolutePath(directory)) || !m.role.trim();
  });
  function resetConsent() {
    setAllowCrossMachine(false);
    setAllowKimiAuto(false);
  }
  function update(i:number,patch:Partial<Choice>) {
    resetConsent();
    setMembers(prev => prev.map((m,n) => n === i ? {...m,...patch} : m));
  }
  const current = run?.workers.filter(w=>w.state!=='idle') ?? [];
  const review = run?.phase === 'review';
  const dispatch = run?.phase === 'dispatch';
  const collaboration = !!run?.workers.length;
  const canReply = run && (run.phase==='done'||run.phase==='partial') && !!run.lead.session;
  const usesKimi = sources.some(item=>item && isKimi(item));
  const continuing = collaboration && scope!==null;
  const participants = run ? [run.lead,...(continuing ? run.workers.filter(w=>!scope || w.id===scope) : [])] : [];
  const needKimi = participants.some(m=>isKimi(m.target));
  const needCross = !run?.confirm && participants.some(m=>m.target.remote?.profile_id!==run?.lead.target.remote?.profile_id);
  function editReply(next:string, choice=scope) {
    if (!run) return;
    if (choice!==scope) resetConsent();
    setScope(choice);
    setQuestion(next);
    drafts.set(run.id,{stage:stage(run),edits,question:next,scope:choice ?? undefined});
  }
  return <section className="team-panel" ref={panel}>
    {id && <header className="task-session-bar">
      {run && <div className="session-status" role="status">
        <strong data-phase={run.phase}>{label(run.phase)}</strong>
        {collaboration && <>
          <span>{run.phase==='planning' ? t('最多 '+run.limit+' 轮','Up to '+run.limit+' rounds') :
            run.roundBase ? t('累计 '+run.round+' 轮 · 本次 '+(run.round-run.roundBase)+' / '+run.limit,run.round+' total · Current '+(run.round-run.roundBase)+' / '+run.limit)
              : t('第 '+run.round+' / '+run.limit+' 轮','Round '+run.round+' / '+run.limit)}</span>
          <span>{run.confirm?t('逐轮确认','Review each round'):t('自主协调','Autonomous')}</span>
        </>}
      </div>}
      <Button action="new-team" variant="subtle" onClick={()=>navigate(null)}>
        <Icon name="plus"/>{t('新建任务','New task')}
      </Button>
      {run && <Button action="stop-team" variant="subtle" disabled={busy} onClick={()=>void send(finished.has(run.phase)?'clear':'cancel')}>
        {finished.has(run.phase) ? t('清除记录','Clear task') : t('停止任务','Stop task')}</Button>}
      {collaboration && <button className="btn small subtle" aria-controls="task-progress" aria-expanded={showProgress}
        onClick={toggleProgress}>
        <Icon name="split-row"/>{t('协作进度','Progress')}</button>}
      <button className="btn small subtle" data-do="close" aria-label={t('返回工作区','Back to workspace')}
        onClick={close}><Icon name="close"/></button>
    </header>}
    {error && <div className="team-error" role="alert">{error}
      <Button action="refresh-team" onClick={() => void send('status')}>{t('刷新','Refresh')}</Button></div>}
    {run === undefined && !error && <p>{t('正在读取协作状态…','Loading…')}</p>}
    {run === null && !fresh.length && <>
      <p>{t('未检测到可协作的本机 CLI。安装并登录 Codex、Kimi Code、Claude Code 或 Gemini CLI 后重试。如果更改了 PATH，请重启服务。',
        'No supported CLI detected. Install and sign in to Codex, Kimi Code, Claude Code or Gemini CLI. Restart the service after PATH changes.')}</p>
      <Button action="reload-sessions" disabled={busy} onClick={()=>void send('status')}>{t('重新检测','Check again')}</Button>
    </>}
    {run === null && fresh.length > 0 && <>
      <div className="team-setup">
        <div className="team-heading">
          <label htmlFor="team-goal">{solo?t('任务目标','Task'):t('协作目标','Goal')}</label>
          <div className="team-source">
            <button type="button" aria-pressed={!solo} onClick={()=>{
              if (solo) {resetConsent();setMembers([members[0],...savedWorkers]);}
            }}>{t('多会话协作','Session team')}</button>
            <button type="button" aria-pressed={solo} onClick={()=>{
              if (!solo) {resetConsent();setSavedWorkers(members.slice(1));setMembers([members[0]]);}
            }}>{t('单 Agent','Single agent')}</button>
          </div>
        </div>
        <textarea id="team-goal" className="modal-input" rows={3} value={goal} maxLength={3000}
          placeholder={t('描述要解决的问题、分工要求和验收标准','Describe the goal, responsibilities and acceptance criteria')}
          onChange={e => {resetConsent();setGoal(e.target.value);}}/>
        <div className="team-heading">
          <strong>{solo?t('执行会话','Session'):t('协作成员','Members')}</strong>
          <div className="team-tools">
            <Button action="reload-sessions" variant="subtle" disabled={busy} onClick={()=>{
              resetConsent();void send('status');
            }}><Icon name="refresh"/>{t('刷新会话','Refresh sessions')}</Button>
            {!solo && <Button action="add-worker" disabled={members.length>=5} onClick={() => {
              resetConsent();setMembers([...members,choice(clis[0] ?? servers[0],t('验证','Verification'))]);
            }}><Icon name="plus"/>Worker</Button>}
          </div>
        </div>
        <div className="team-roster">
          {members.map((m,i) => {
            const name = i ? 'W'+i : solo?'Agent':t('协调者','Coordinator');
            const target = selected[i];
            const source = sources[i];
            // A stale remote binding must require a new selection, never fall back to this PC.
            const local = m.binding===undefined;
            const choices = sessions.filter(item=>source && sourceKey(item)===source.key);
            const resume = !!m.session;
            const select = (key:string) => {
              const item = fresh.find(t=>t.key===key);
              if (!item) return;
              const next = choice(item,m.role);
              if (source && !source.remote && !item.remote) next.directory = m.directory;
              update(i,next);
            };
            return <div className="team-member" role="group" aria-label={name+t(' 设置',' settings')} key={i}>
              <b className="team-badge">{i ? name : <><Icon name="sparkles"/>{name}</>}</b>
              <div className="team-provider">
                <select className="modal-input team-location" aria-label={name+t(' 位置',' location')}
                  value={local ? 'local' : source?.key ?? ''}
                  onChange={e=>select(e.target.value==='local' ? clis[0].key : e.target.value)}>
                  <SelectCaption/>
                  {!local && !source && <option value="" disabled>{t('服务器已变化，请重选','Server changed. Reselect')}</option>}
                  <option value="local" disabled={!clis.length}>{t('本机','Local')}</option>
                  {servers.map(item=><option key={item.key} value={item.key}>{item.name} · Codex</option>)}
                </select>
                {local && <select className="modal-input team-target" aria-label={name}
                  value={source?.key ?? ''} onChange={e=>select(e.target.value)}>
                  <SelectCaption/>
                  {!source && <option value="" disabled>{t('CLI 已变化，请重选','CLI changed. Reselect')}</option>}
                  {clis.map(item=><option key={item.key} value={item.key}>{item.name}</option>)}
                </select>}
              </div>
              <div className="team-source">
                <button type="button" disabled={!source} aria-pressed={!resume}
                  onClick={()=>resume && update(i,{session:undefined})}>{t('新会话','New')}</button>
                <button type="button" disabled={!source} aria-pressed={resume} onClick={()=>!resume &&
                  update(i,{session:{key:'',directory:''}})}>{t('已有会话','Existing')}</button>
              </div>
              {i ? <input className="modal-input team-role" aria-label={name+t(' 职责',' role')} placeholder={t('职责','Role')}
                value={m.role} maxLength={160} onChange={e => update(i,{role:e.target.value})}/> :
                <span className="team-role">{!solo && t('分派与验收','Assign and review')}</span>}
              {i>0 && <button type="button" data-do="remove-worker" className="btn small subtle" disabled={members.length<3}
                title={t('移除','Remove')+' '+name} aria-label={t('移除','Remove')+' '+name}
                onClick={() => {resetConsent();setMembers(members.filter((_,n)=>i!==n));}}><Icon name="close"/></button>}
              {source && resume && <select className="modal-input team-session" aria-label={name+t(' 已有会话',' existing session')}
                disabled={!choices.length}
                value={target?.key ?? ''} title={target && location(target)}
                onChange={e=>{
                  const item = choices.find(item=>item.key===e.target.value);
                  if (item) update(i,{session:{key:item.key,directory:item.directory}});
                }}>
                <SelectCaption/>
                <option value="" disabled>{!target && m.session?.key ? t('会话已变化，请重选','Session changed. Reselect')
                  : choices.length ? t('选择工作区会话','Choose a workspace session') : t('暂无已有会话','No existing sessions')}</option>
                {choices.map(item=>{
                  const reason = unavailable(item) || (taken(item,i) ? t('已选用','In use') : '');
                  return <option key={item.key} value={item.key} disabled={!!reason}>
                    {reason ? '〔'+reason+'〕 ' : ''}{[item.existing!.workspace,item.existing!.title,item.existing!.id.slice(-8)].filter(Boolean).join(' · ')}
                  </option>;
                })}
              </select>}
              {source && <div className="team-path">
                {resume && (!target || target.existing?.unavailable) ?
                  <SessionHint source={source} choices={choices}/>
                  : <DirectoryField name={name} source={source} choices={choices} value={member(m).directory}
                      onError={setError} onChange={directory=>{
                        resetConsent();
                        // A native folder dialog may return after this row has changed.
                        setMembers(old=>old.map(item=>item!==m ? item : m.session
                          ? {...m,session:{...m.session,override:directory}} : {...m,directory}));
                      }}/>}
              </div>}
            </div>;
          })}
        </div>
        {existing && <p className="team-note">{t('续接会把任务和回复写入原会话。协作期间请保留对应标签，避免同时输入。原终端可能需要重新载入才能看到新消息。',
          'Turns are saved in the original conversation. Keep its tab open and avoid simultaneous input. Reload the original session to see updates if needed.')}</p>}
      {!solo && <>
      <div className="team-settings">
        <label>{t('协作方式','Mode')}
          <select className="modal-input" value={confirm?'review':'auto'} onChange={e=>{
            resetConsent();setConfirm(e.target.value==='review');
          }}>
            <option value="auto">{t('自主协调','Autonomous')}</option>
            <option value="review">{t('逐轮确认','Review each round')}</option>
          </select>
        </label>
        <button type="button" className="btn small subtle team-advanced-toggle" aria-expanded={advanced}
          aria-controls="team-advanced" onClick={()=>setAdvanced(!advanced)}>
          <Icon name="settings"/>{t('高级设置','Advanced settings')}
        </button>
      </div>
      <div id="team-advanced" className="team-settings" hidden={!advanced}>
        <label>{t('最多轮次','Round limit')}
          <select className="modal-input" value={limit} onChange={e=>{resetConsent();setLimit(Number(e.target.value));}}>
            {Array.from({length:maxRounds},(_,i)=><option key={i} value={i+1}>{i+1}</option>)}
          </select>
        </label>
        <span>{t('最多调用 CLI ','Up to ')}{1+limit*members.length}{t(' 次',' CLI calls')}</span>
        <small>{t('一次分派算一轮。到达上限后，协调者只汇总结果。','Each dispatch counts as one round. At the limit the coordinator can only summarize results.')}</small>
      </div>
      <p className="team-note">{confirm ? t('每轮分派、回传前可审核并编辑内容。','Review and edit assignments and reports before each handoff.')
        : t('协调者根据结果决定是否继续，完成即停。你也可以随时停止。','The coordinator decides whether to continue and stops when done. You can stop at any time.')}</p>
      </>}
      {cross && !confirm && <label className="team-confirm"><input type="checkbox" checked={allowCrossMachine}
        onChange={e=>setAllowCrossMachine(e.target.checked)}/>{t('允许本次协作在所选机器之间自动发送每轮任务和结果。','Allow automatic sharing of assignments and reports across the selected machines for this run.')}</label>}
      {usesKimi && <label className="team-confirm"><input type="checkbox" checked={allowKimiAuto}
        onChange={e=>setAllowKimiAuto(e.target.checked)}/>{t('本次协作允许 Kimi Code 自动执行命令和修改文件。提示词会出现在进程参数中，请勿传入密钥。','Allow Kimi Code to run commands and edit files automatically throughout this run. Prompts appear in process arguments. Do not include secrets.')}</label>}
      </div>
      <div className="team-actions team-start"><p>{t('启动将调用已登录的 CLI，可能消耗额度。不同会话可操作同一目录，并行修改请指定独立工作树。','Starting uses your signed-in CLIs and may incur charges. Use separate worktrees for concurrent edits.')}</p>
        <Button action="start-team" variant="primary"
        disabled={busy || invalid || !goal.trim() || (cross && !confirm && !allowCrossMachine) || (usesKimi && !allowKimiAuto)}
        onClick={()=>void send('start',{goal,solo,lead:member(members[0]),workers:members.slice(1).map(member),limit,confirm,allowCrossMachine,allowKimiAuto})}>{solo?t('开始任务','Start task'):t('开始协作','Start team')}</Button></div>
    </>}
    {run && <>
      {createPortal(<div className="task-context">
        <Icon name={collaboration?'sparkles':'terminal'}/>
        <div><strong>{run.goal.split(/\r?\n/)[0]}</strong>
          <small>{collaboration && t('协调者 · ','Coordinator · ')}{location(run.lead.target)} · {run.lead.target.directory}</small>
        </div>
      </div>,document.querySelector('.topbar-left')!)}
      <div className="task-content" data-progress={collaboration && showProgress}>
      <div className="task-transcript" ref={transcript} onScroll={({currentTarget:el})=>{
        following.current=el.scrollHeight-el.clientHeight-el.scrollTop<24;
      }}>
        <div className="task-question team-report">{run.goal}</div>
        {collaboration && <TeamProgress run={run} hidden={!showProgress}/>}
        {(run.summary || !run.turns.length) && <Reply run={run} text={run.summary}/>}
        {run.turns.map((turn,i)=><div key={i}>
          <div className="task-question team-report">{turn.afterRound!==undefined &&
            <small>{t('继续协作','Continue team')}{turn.worker && ' · '+turn.worker}</small>}{turn.question}</div>
          <Reply run={run} text={turn.answer}/>
        </div>)}
        {run.error && <div className="team-error" role="alert">{run.error}</div>}
        {active.includes(run.phase) && <div className="task-activity">
          <strong>{label(run.phase)}</strong>
          {run.phase==='working' && <span>{current.filter(w=>w.state==='done').length} / {current.length}</span>}
          {run.round>run.roundBase && run.objective && run.phase!=='replying' && <p>{run.objective}</p>}
        </div>}
        {(dispatch || review) && <section className="handoff">
          {run.objective && <strong>{run.objective}</strong>}
          <p>{dispatch ? t('核对每位成员将收到的任务，可直接修改。','Review or edit each assignment before dispatch.')
            : t('核对将回传给协调者的结果，可删去敏感内容。','Review reports and remove sensitive information before sending them to the lead.')}</p>
          {current.map((worker,i)=><article key={worker.id}>
            <MemberInfo worker={worker}/>
            {review && <p className="team-report">{worker.task}</p>}
            <textarea className="modal-input" aria-label={worker.id} rows={review?5:3}
              maxLength={review?4000:3000} value={edits[i]??''} onChange={e=>{
                const value=e.target.value;
                const next=edits.map((v,n)=>n===i?value:v);
                drafts.set(run.id,{stage:stage(run),edits:next,question});
                setEdits(next);
              }}/>
          </article>)}
        </section>}
      </div>
      <footer className="task-session-foot">
      {canReply && <div className="task-reply">
        <textarea className="modal-input" rows={2} maxLength={3000}
          onKeyDown={event=>{
            if (event.key==='Enter' && event.ctrlKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('[data-do=reply]')?.click();
            }
          }}
          aria-label={continuing?t('补充协作要求','Additional instructions'):collaboration?t('追问协调者','Ask coordinator'):t('继续对话','Continue session')}
          placeholder={continuing?t('补充要求，协调者将继续分派任务…','Add instructions for the next assignments…')
            :collaboration?t('仅向协调者提问。需要成员执行时，选择「继续协作」','Ask the coordinator. Choose Continue team to dispatch work.')
            :t('继续当前会话','Continue this session')}
          value={question} disabled={busy} onChange={event=>editReply(event.target.value)}/>
        {continuing && <small className="continue-limit">{t('沿用原会话，最多再执行 '+run.limit+' 轮，可能消耗额度。','Reuse sessions for up to '+run.limit+' more rounds. Usage may be billed.')}</small>}
        {needCross && <label className="team-confirm"><input type="checkbox" checked={allowCrossMachine}
          onChange={e=>setAllowCrossMachine(e.target.checked)}/>{t('允许本次在所选机器之间自动发送任务和结果。','Allow automatic cross-machine sharing for this continuation.')}</label>}
        {needKimi && <label className="team-confirm">
          <input type="checkbox" checked={allowKimiAuto} onChange={e=>setAllowKimiAuto(e.target.checked)}/>
          {t('允许 Kimi Code 本次自动执行命令和修改文件。','Allow Kimi Code to run commands and edit files for this request.')}
        </label>}
        <div className="reply-controls">
          {collaboration && <div className="team-source">
            <button type="button" disabled={busy} aria-pressed={!continuing} onClick={()=>editReply(question,null)}>{t('仅追问','Ask only')}</button>
            <button type="button" disabled={busy} aria-pressed={continuing} onClick={()=>editReply(question,scope ?? '')}>{t('继续协作','Continue team')}</button>
          </div>}
          {continuing && <select className="modal-input" aria-label={t('分派范围','Dispatch to')} disabled={busy} value={scope ?? ''}
            onChange={e=>editReply(question,e.target.value)}>
            <SelectCaption/>
            <option value="">{t('协调者决定','Coordinator chooses')}</option>
            {run.workers.map(w=><option value={w.id} key={w.id}>{w.id} · {w.role} · {location(w.target)}</option>)}
          </select>}
          <Button action="reply" variant="primary" disabled={busy || !question.trim() || (needKimi&&!allowKimiAuto) || (needCross&&!allowCrossMachine)}
            onClick={()=>void send(continuing?'continue':'reply',{question,turn:run.turns.length,worker:scope || undefined,allowCrossMachine,allowKimiAuto})}>
            {continuing?t('确认派工','Dispatch'):t('发送','Send')}
            <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V4m-7 7 7-7 7 7"/></svg>
          </Button>
        </div>
      </div>}
      <div className="team-actions">
        {(review || dispatch) && <Button action="approve-team" variant="primary" disabled={busy || !edits.every(v=>v.trim())}
          onClick={()=>void send('approve',{values:edits})}>{dispatch?t('确认分派','Dispatch'):t('回传给协调者','Send to coordinator')}</Button>}
      </div>
      <p className="task-retention">{canReply && t('Ctrl + Enter 发送 · ','Ctrl + Enter to send · ')}{t('重启服务会清除此记录。','Restarting the service clears this entry.')}</p>
      </footer>
      </div>
    </>}
  </section>;
}
