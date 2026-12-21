import { useRef, useState, type FormEvent } from 'react';
import {
  createTasks, desktop, refreshWorkspaces,
  type Agent, type Creation, type Job, type NewTask, type OpenOptions, type Snapshot,
} from './api';
import { Button, confirmAction, type Run } from './controls';

interface FormProps {
  snapshot: Snapshot;
  defaults: OpenOptions;
  run: Run;
  onCreated: (creation: Creation) => void;
}

function defaultAgent(agents: Agent[], index: number) {
  const available = agents.filter(agent => agent.available && agent.name !== 'manual');
  return available.length ? available[index % available.length].name : 'manual';
}

export function TaskForm({ snapshot, defaults, run, onCreated }: FormProps) {
  const { agents, git } = snapshot;
  const nextKey = useRef(1);
  const [jobs, setJobs] = useState(() => [{ key: 0, agent: defaultAgent(agents, 0), prompt: '' }]);
  const [repo, setRepo] = useState(defaults.repo || snapshot.tasks[0]?.repo || '');
  const [prompt, setPrompt] = useState(defaults.prompt || '');
  const [mode, setMode] = useState<NewTask['mode']>('interactive');
  const [service, setService] = useState('');
  const [route, setRoute] = useState('/');
  const [auto, setAuto] = useState(false);
  const picker = desktop.cmuxDesktop?.api;
  const manualOnly = !agents.some(agent => agent.available && agent.name !== 'manual');
  const available = jobs.every(job => agents.some(agent => agent.name === job.agent && agent.available));

  function updateJob(key: number, change: Partial<Job>) {
    setJobs(rows => rows.map(job => job.key === key ? { ...job, ...change } : job));
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const request = {
      repo, prompt, mode, route, service: service.trim(), auto,
      jobs: jobs.map(({ agent, prompt }) => ({ agent, prompt })),
    };
    run(async () => {
      if (jobs.some(job => job.agent === 'manual') && (auto || mode === 'batch')) {
        throw new Error('本机终端仅支持交互式执行和手动验证');
      }
      if (auto && !request.service) throw new Error('自动验证需要先指定服务命令');
      if (auto && !await confirmAction('允许自动执行服务命令？',
        `将对 ${jobs.length} 个工作树执行 ${request.service}。仅对受信项目启用。`, '允许并创建', true)) return;
      onCreated(await createTasks(request));
      await refreshWorkspaces();
    });
  }

  return <form id="task-create" onSubmit={submit}>
    <h2>新建开发任务</h2>
    <p>每行从当前 HEAD 创建独立分支、相邻工作树和终端，分配专属 PORT。原目录的未提交改动留在原处。</p>
    {!git && <p className="task-warning">未找到 Git，请安装并加入 PATH 后重启应用。</p>}
    <label htmlFor="task-repo">本机 Git 仓库</label>
    <div className="task-repo-row">
      <input required className="modal-input" id="task-repo" placeholder="D:\Projects\my-app"
        maxLength={2048} value={repo} autoFocus={!defaults.repo} onChange={e => setRepo(e.target.value)} />
      {picker?.choose_directory && <Button action="browse" onClick={() => run(async () => {
        const path = await picker.choose_directory?.();
        if (path) setRepo(path);
      })}>浏览</Button>}
    </div>
    <label>开发需求<textarea required className="modal-input" id="task-prompt" maxLength={6000} rows={3}
      placeholder="描述目标和验收标准" value={prompt} autoFocus={!!defaults.repo}
      onChange={e => setPrompt(e.target.value)} /></label>
    <div className="task-row">
      <strong>分派任务</strong>
      <Button action="add" variant="subtle" disabled={jobs.length >= 8} onClick={() => {
        setJobs([...jobs, { key: nextKey.current++, agent: defaultAgent(agents, jobs.length), prompt: '' }]);
      }}>＋ 并行 Agent</Button>
    </div>
    <div id="task-jobs">
      {jobs.map(job => <div key={job.key} className="task-job">
        <select className="modal-input" aria-label="选择 Agent" value={job.agent}
          onChange={e => updateJob(job.key, { agent: e.target.value })}>
          {agents.map(agent => <option key={agent.name} value={agent.name} disabled={!agent.available}>
            {agent.label}{!agent.available && ' · 未安装'}
          </option>)}
        </select>
        <input className="modal-input" maxLength={6000} aria-label="独立任务" placeholder="独立任务，留空使用上方需求"
          value={job.prompt} onChange={e => updateJob(job.key, { prompt: e.target.value })} />
        <Button action="remove" variant="subtle" disabled={jobs.length === 1}
          onClick={() => setJobs(jobs.filter(other => other.key !== job.key))}>移除</Button>
      </div>)}
    </div>
    <p>{manualOnly && '未检测到可用的 AI CLI。请安装 Codex、Claude Code 或 Gemini CLI 并加入 PATH 后重启。'}
      本机终端仅打开 Shell，需求不会写入命令行。</p>
    <label>执行方式<select id="task-mode" className="modal-input" value={mode}
      onChange={e => setMode(e.target.value === 'batch' ? 'batch' : 'interactive')}>
      <option value="interactive">交互式 · 等待输入或手动送审</option>
      <option value="batch">单次执行 · 成功退出后送审</option>
    </select></label>
    <details>
      <summary>启动服务与浏览器验证（可选）</summary>
      <label>受信服务命令<input id="task-service" className="modal-input" maxLength={1000}
        placeholder="npm run dev -- --host 127.0.0.1 --port {port}" value={service}
        onChange={e => setService(e.target.value)} /></label>
      <label>本机验证路径<input id="task-route" className="modal-input" maxLength={500}
        value={route} onChange={e => setRoute(e.target.value)} /></label>
      <label className="task-auto"><input type="checkbox" id="task-auto" checked={auto}
        onChange={e => setAuto(e.target.checked)} />Agent 报告完成或单次执行成功后，自动运行命令并打开浏览器</label>
      <p>命令在每个任务目录运行，使用 PORT 或 {'{port}'}。仅对受信项目启用。交互式需 CLI 发出完成信号，自动验证建议使用单次执行。</p>
    </details>
    <p>本机会保存需求和服务命令。AI 任务会交给已安装的 CLI 执行，请勿填写密钥。</p>
    <button className="btn primary" type="submit" disabled={!git || !available}>创建并启动</button>
  </form>;
}
