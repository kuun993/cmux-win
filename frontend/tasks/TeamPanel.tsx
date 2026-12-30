import {useEffect, useRef, useState} from 'react';
import {t} from '../runtime/i18n';
import {Button, Icon, SelectCaption} from './controls';
import {desktop} from './api';

import {conversation, defaultRounds, isKimi, maxRounds, finished, remoteAbsolutePath, sourceKey, type TeamRun, type Target} from '../../worker/team-protocol.ts';

type Choice = {
  source:string; directory:string; role:string; binding?:unknown[];
  session?:{key:string;directory:string;override?:string};
};
type Snapshot = {targets?:Target[];run:TeamRun|null};
const active = ['planning','working','deciding'];
function label(state:string) {
  const labels:Record<string,string> = {
    idle:t('待命','On standby'),planning:t('协调者正在分工','Planning'), dispatch:t('确认分工','Review assignments'),
    working:t('并行执行','Working in parallel'), review:t('确认回传','Review reports'),
    deciding:t('协调者正在评估结果','Evaluating reports'),done:t('已完成','Completed'),
    failed:t('失败','Failed'), partial:t('部分完成','Partial'),cancelled:t('已停止','Stopped'),
    waiting:t('等待分派','Waiting'),running:t('执行中','Running'),
  };
  return labels[state] ?? state;
}

function location(target:Target) {
  const base = target.remote ? t('远程','Remote')+' · '+target.name+' · Codex' : t('本机','Local')+' · '+target.name;
  const session = target.existing;
  return session ? [session.workspace,session.title,base,session.id.slice(-8)].filter(Boolean).join(' · ') : base;
}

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

async function request(body:object,signal?:AbortSignal):Promise<Snapshot> {
  const response = await fetch('/api/team',{method:'POST',headers:{'Content-Type':'application/json','X-Cmux-Team':'1'},
    body:JSON.stringify(body),signal});
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'HTTP '+response.status);
  return result;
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

export function TeamPanel() {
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
  const pending = useRef<AbortController|null>(null);

  function accept(data:Snapshot) {
    if (data.targets) {
      const list = data.targets;
      setTargets(list);
      const first = list.find(item=>!item.existing && !item.remote) ?? list.find(item=>!item.existing);
      if (first) setMembers(old => old.length ? old : [
        choice(first, 'lead'), choice(first,t('实现','Implementation')),
      ]);
    }
    setRun(data.run);
    if (data.run && ['dispatch','review'].includes(data.run.phase)) {
      setEdits(data.run.workers.filter(w=>w.state!=='idle').map(worker => data.run?.phase === 'dispatch' ? worker.task : worker.result));
    }
  }
  useEffect(() => {
    if (run === null || (run && !active.includes(run.phase))) return;
    const controller = new AbortController();
    pending.current = controller;
    const timer = window.setTimeout(async () => {
      try {
        const data = await request({op:'status'},controller.signal);
        if (!controller.signal.aborted) {setError('');accept(data);}
      } catch (e) {
        if (!controller.signal.aborted) setError((e as Error).message);
      }
    },run ? 1000 : 0);
    return () => {clearTimeout(timer); controller.abort();};
  },[run]);

  async function send(op:string,fields:object = {}) {
    if (busy) return;
    pending.current?.abort();
    setBusy(true);
    setError('');
    try {
      const data = await request({op,id:run?.id,phase:run?.phase,round:run?.round,...fields});
      if (op==='start') resetConsent();
      accept(data);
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
  const usesKimi = sources.some(item=>item && isKimi(item));
  return <section className="team-panel">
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
          <label htmlFor="team-goal">{t('协作目标','Goal')}</label>
          <small>{t('协调者负责拆分任务、检查结果和决定下一轮分工。','The coordinator assigns work and evaluates each round.')}</small>
        </div>
        <textarea id="team-goal" className="modal-input" rows={3} value={goal} maxLength={3000}
          placeholder={t('描述要解决的问题、分工要求和验收标准','Describe the goal, responsibilities and acceptance criteria')}
          onChange={e => {resetConsent();setGoal(e.target.value);}}/>
        <div className="team-heading">
          <strong>{t('协作成员','Members')}</strong>
          <div className="team-tools">
            <Button action="reload-sessions" variant="subtle" disabled={busy} onClick={()=>{
              resetConsent();void send('status');
            }}><Icon name="refresh"/>{t('刷新会话','Refresh sessions')}</Button>
            <Button action="add-worker" disabled={members.length>=5} onClick={() => {
              resetConsent();setMembers([...members,choice(clis[0] ?? servers[0],t('验证','Verification'))]);
            }}><Icon name="plus"/>Worker</Button>
          </div>
        </div>
        <div className="team-roster">
          {members.map((m,i) => {
            const name = i ? 'W'+i : t('协调者','Coordinator');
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
                <span className="team-role">{t('分派与验收','Assign and review')}</span>}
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
      {cross && !confirm && <label className="team-confirm"><input type="checkbox" checked={allowCrossMachine}
        onChange={e=>setAllowCrossMachine(e.target.checked)}/>{t('允许本次协作在所选机器之间自动发送每轮任务和结果。','Allow automatic sharing of assignments and reports across the selected machines for this run.')}</label>}
      {usesKimi && <label className="team-confirm"><input type="checkbox" checked={allowKimiAuto}
        onChange={e=>setAllowKimiAuto(e.target.checked)}/>{t('本次协作允许 Kimi Code 自动执行命令和修改文件。提示词会出现在进程参数中，请勿传入密钥。','Allow Kimi Code to run commands and edit files automatically throughout this run. Prompts appear in process arguments. Do not include secrets.')}</label>}
      </div>
      <div className="team-actions team-start"><p>{t('启动将调用已登录的 CLI，可能消耗额度。不同会话可操作同一目录，并行修改请指定独立工作树。','Starting uses your signed-in CLIs and may incur charges. Use separate worktrees for concurrent edits.')}</p>
        <Button action="start-team" variant="primary"
        disabled={busy || invalid || !goal.trim() || (cross && !confirm && !allowCrossMachine) || (usesKimi && !allowKimiAuto)}
        onClick={()=>void send('start',{goal,lead:member(members[0]),workers:members.slice(1).map(member),limit,confirm,allowCrossMachine,allowKimiAuto})}>{t('开始协作','Start team')}</Button></div>
    </>}
    {run && <>
      <div className="team-heading"><strong role="status">{run.round>0 && t('第 '+run.round+' / '+run.limit+' 轮 · ','Round '+run.round+' / '+run.limit+' · ')}{label(run.phase)}</strong>
        <Button action="stop-team" disabled={busy} onClick={()=>void send(finished.has(run.phase)?'clear':'cancel')}>
          {finished.has(run.phase) ? t('清除本次协作','Clear run') : t('停止协作','Stop team')}</Button></div>
      <div className="team-lead">{t('协调者','Coordinator')} · {location(run.lead.target)} · {run.lead.target.directory} · {run.confirm?t('逐轮确认','Review each round'):t('自主协调','Autonomous')}</div>
      <p className="team-report">{run.goal}</p>
      {run.error && <div className="team-error" role="alert">{run.error}</div>}
      {run.summary && <article><strong>{t('协调者结论','Coordinator summary')}</strong><div className="team-report">{run.summary}</div></article>}
      {run.history.map(h=><details className="team-history" key={h.round}>
        <summary>{t('第 '+h.round+' 轮','Round '+h.round)} · {h.objective || h.assignments.map(w=>w.id).join(', ')}</summary>
        {h.assignments.map(w=><article key={w.id}>
          <strong>{w.id} · {run.workers.find(member=>member.id===w.id)?.role} · {label(w.state)}</strong>
          <p className="team-report">{w.task}</p><div className="team-report">{w.result}</div>
        </article>)}
      </details>)}
      {run.objective && <h4 className="team-objective">{t('本轮目标','Round objective')} · {run.objective}</h4>}
      {(dispatch || review) && <p>{dispatch
        ? t('核对每位成员将收到的任务，可直接修改。','Review or edit each assignment before dispatch.')
        : t('核对将回传给协调者的结果，可删去敏感内容。','Review reports and remove sensitive information before sending them to the lead.')}</p>}
      {run.workers.some(w=>w.state==='idle') && <p>{t('待命','On standby')} · {run.workers.filter(w=>w.state==='idle').map(w=>w.id+' '+w.role).join(' / ')}</p>}
      {current.map((worker,i) => <article key={worker.id}>
        <div className="team-heading"><strong>{worker.id} · {worker.role}</strong>
          <span className="task-pill" data-status={worker.state}>{label(worker.state)}</span></div>
        <small>{location(worker.target)} · {worker.target.directory}</small>
        {!dispatch && <p className="team-report">{worker.task}</p>}
        {dispatch || review ? <textarea className="modal-input" aria-label={worker.id} rows={review?5:3}
          maxLength={review ? 4000 : 3000} value={edits[i]??''} onChange={e=>{
            const value=e.target.value;
            setEdits(old=>old.map((v,n)=>n===i?value:v));
          }}/> : <div className="team-report">{worker.result}</div>}
      </article>)}
      <div className="team-actions">
        {(review || dispatch) && <Button action="approve-team" variant="primary" disabled={busy || !edits.every(v=>v.trim())}
          onClick={()=>void send('approve',{values:edits})}>{dispatch?t('确认分派','Dispatch'):t('回传给协调者','Send to coordinator')}</Button>}
      </div>
      <p>{t('关闭面板不影响协作。服务重启将清除协作状态。','Closing this panel keeps the team running. Restarting the service clears the run.')}</p>
    </>}
  </section>;
}
