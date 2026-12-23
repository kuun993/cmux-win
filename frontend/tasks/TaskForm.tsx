import { useRef, useState, type FormEvent } from 'react';
import { t } from '../runtime/i18n.ts';
import {
  createTasks, desktop, refreshWorkspaces, TaskInputError,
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
  const hasManual = jobs.some(job => job.agent === 'manual');
  const available = jobs.every(job => agents.some(agent => agent.name === job.agent && agent.available));

  function updateJob(key: number, change: Partial<Job>) {
    if (change.agent === 'manual') {
      setMode('interactive');
      setAuto(false);
    }
    setJobs(rows => rows.map(job => job.key === key ? { ...job, ...change } : job));
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const request = {
      repo, prompt, mode, route, service: service.trim(), auto,
      jobs: jobs.map(({ agent, prompt }) => ({ agent, prompt })),
    };
    run(async () => {
      if (hasManual && (auto || mode === 'batch')) {
        throw new TaskInputError('本机终端仅支持交互式执行和手动验证', 'Local terminals only support interactive mode and manual verification.');
      }
      if (auto && !request.service) throw new TaskInputError('自动验证需要先指定服务命令', 'Enter a service command for automatic verification.');
      if (auto && !await confirmAction(() => [
        t('允许自动执行服务命令？', 'Run the service command automatically?'),
        t(`将对 ${jobs.length} 个工作树执行 ${request.service}。仅对受信项目启用。`,
          `Run ${request.service} in ${jobs.length} ${jobs.length === 1 ? 'worktree' : 'worktrees'}. Enable this only for trusted projects.`),
        t('允许并创建', 'Allow and create'),
      ], true)) return;
      onCreated(await createTasks(request));
      await refreshWorkspaces();
    });
  }

  return <form id="task-create" onSubmit={submit}>
    <h2>{t('新建开发任务', 'New development task')}</h2>
    <p>{t('每个任务使用独立的本机 Git 工作树，不会沿用远程 Codex 或 SSH 会话。', 'Each task uses a separate local Git worktree. Remote Codex and SSH sessions are not reused.')}</p>
    {!git && <p className="task-warning">{t('未找到 Git，请安装并加入 PATH 后重启应用。', 'Git was not found. Install it, add it to PATH, then restart the app.')}</p>}
    <label htmlFor="task-repo">{t('本机 Git 仓库', 'Local Git repository')}</label>
    <div className="task-repo-row">
      <input required className="modal-input" id="task-repo" placeholder="D:\Projects\my-app"
        maxLength={2048} value={repo} autoFocus={!defaults.repo} onChange={e => setRepo(e.target.value)} />
      {picker?.choose_directory && <Button action="browse" onClick={() => run(async () => {
        const path = await picker.choose_directory?.();
        if (path) setRepo(path);
      })}>{t('浏览', 'Browse')}</Button>}
    </div>
    <div className="task-prompt-heading">
      <label htmlFor="task-prompt">{t('开发需求', 'Task prompt')}</label>
      <button type="button" className="link-btn" data-do="example" disabled={!!prompt}
        onClick={() => {
          setPrompt(t('阅读 README 和项目启动脚本，列出本地运行步骤与缺少的依赖。只输出结论，不修改文件。',
            'Read the README and startup scripts. List the steps to run the project locally and any missing dependencies. Report only the findings and leave files unchanged.'));
          document.getElementById('task-prompt')?.focus();
        }}>{t('填入示例', 'Use example')}</button>
    </div>
    <textarea required className="modal-input" id="task-prompt" maxLength={6000} rows={3}
      placeholder={t('描述目标和验收标准', 'Describe the goal and acceptance criteria')} value={prompt} autoFocus={!!defaults.repo}
      onChange={e => setPrompt(e.target.value)} />
    <div className="task-row">
      <strong>{t('分派任务', 'Assign tasks')}</strong>
      <Button action="add" variant="subtle" disabled={jobs.length >= 8} onClick={() => {
        setJobs([...jobs, { key: nextKey.current++, agent: defaultAgent(agents, jobs.length), prompt: '' }]);
      }}>{t('＋ 并行 Agent', '＋ Add parallel agent')}</Button>
    </div>
    <div id="task-jobs">
      {jobs.map(job => <div key={job.key} className="task-job">
        <select className="modal-input" aria-label={t('选择 Agent', 'Choose an agent')} value={job.agent}
          onChange={e => updateJob(job.key, { agent: e.target.value })}>
          {agents.map(agent => <option key={agent.name} value={agent.name} disabled={!agent.available}>
            {agent.name === 'manual' ? t('本机终端', 'Local terminal') : agent.label}
            {!agent.available && t(' · 未安装', ' · Not installed')}
          </option>)}
        </select>
        <input className="modal-input" maxLength={6000} aria-label={t('独立任务', 'Individual task')} placeholder={t('独立任务，留空使用上方需求', 'Leave blank to use the prompt above')}
          value={job.prompt} onChange={e => updateJob(job.key, { prompt: e.target.value })} />
        <Button action="remove" variant="subtle" disabled={jobs.length === 1}
          onClick={() => setJobs(jobs.filter(other => other.key !== job.key))}>{t('移除', 'Remove')}</Button>
      </div>)}
    </div>
    {manualOnly && <p>{t('未检测到可用的 AI CLI。请安装 Codex、Claude Code 或 Gemini CLI 并加入 PATH 后重启。', 'No AI CLI found. Install Codex, Claude Code or Gemini CLI, add it to PATH, then restart.')}</p>}
    {hasManual && <p>{t('本机终端只打开 Shell，不会执行需求。含本机终端的任务组仅支持交互式执行和手动验证。', 'A local terminal opens a shell without running the prompt. Groups with a local terminal require interactive mode and manual verification.')}</p>}
    <label>{t('执行方式', 'Run mode')}<select id="task-mode" className="modal-input" value={mode} disabled={hasManual}
      onChange={e => setMode(e.target.value === 'batch' ? 'batch' : 'interactive')}>
      <option value="interactive">{t('交互式 · 等待输入或手动送审', 'Interactive · Wait for input or submit for review manually')}</option>
      <option value="batch">{t('单次执行 · 成功退出后送审', 'One-shot · Submit for review on successful exit')}</option>
    </select></label>
    <details>
      <summary>{t('启动服务与浏览器验证（可选）', 'Service startup and browser verification (optional)')}</summary>
      <label>{t('受信服务命令', 'Trusted service command')}<input id="task-service" className="modal-input" maxLength={1000}
        placeholder="npm run dev -- --host 127.0.0.1 --port {port}" value={service}
        onChange={e => setService(e.target.value)} /></label>
      <label>{t('本机验证路径', 'Local verification path')}<input id="task-route" className="modal-input" maxLength={500}
        value={route} onChange={e => setRoute(e.target.value)} /></label>
      <label className="task-auto"><input type="checkbox" id="task-auto" checked={auto} disabled={hasManual}
        onChange={e => setAuto(e.target.checked)} />{t('Agent 报告完成或单次执行成功后，自动运行命令并打开浏览器', 'Run the command and open the browser when the agent reports completion or a one-shot run succeeds')}</label>
      <p>{t('命令在每个任务目录运行，使用 PORT 或 {port}。仅对受信项目启用。交互式需 CLI 发出完成信号，自动验证建议使用单次执行。',
        'The command runs in each task folder using PORT or {port}. Enable this only for trusted projects. Interactive mode requires a completion signal from the CLI. Use one-shot mode for automatic verification.')}</p>
    </details>
    <p>{t('本机会保存需求和服务命令。AI 任务会交给已安装的 CLI 执行，请勿填写密钥。', 'Prompts and service commands are saved locally. Installed CLIs run AI tasks. Do not enter secrets.')}</p>
    <button className="btn primary" type="submit" disabled={!git || !available}>
      {jobs.length > 1 ? t(`创建并启动 ${jobs.length} 个任务`, `Create and start ${jobs.length} tasks`) : t('创建并启动', 'Create and start')}
    </button>
  </form>;
}
