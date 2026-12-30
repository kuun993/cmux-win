import { useRef, useState, type FormEvent } from 'react';
import { t } from '../runtime/i18n.ts';
import {
  createTasks, desktop, kimiLaunchWarning, refreshWorkspaces, TaskInputError,
  type Agent, type Creation, type Job, type NewTask, type OpenOptions, type Snapshot,
} from './api';
import { Button, Icon, SelectCaption, confirmAction, type Run } from './controls';

interface FormProps {
  snapshot: Snapshot;
  defaults: OpenOptions;
  run: Run;
  onCreated: (creation: Creation) => void;
}

function defaultAgent(agents: Agent[], index: number, manual = false) {
  const available = agents.filter(agent => agent.name !== 'manual' && !(manual && agent.name === 'kimi'));
  return available.length ? available[index % available.length].name : 'manual';
}

export function TaskForm({ snapshot, defaults, run, onCreated }: FormProps) {
  const { git } = snapshot;
  const agents = snapshot.agents.filter(agent => agent.available);
  const names = new Set(agents.map(agent => agent.name));
  const nextKey = useRef(1);
  const [jobs, setJobs] = useState(() => [{ key: 0, agent: defaultAgent(agents, 0), prompt: '' }]);
  const [repo, setRepo] = useState(defaults.repo || snapshot.tasks[0]?.repo || '');
  const [prompt, setPrompt] = useState(defaults.prompt || '');
  const [selectedMode, setMode] = useState<NewTask['mode']>('interactive');
  const [service, setService] = useState('');
  const [route, setRoute] = useState('/');
  const [auto, setAuto] = useState(false);
  const picker = desktop.cmuxDesktop?.api;
  const manualOnly = !agents.some(agent => agent.name !== 'manual');
  const hasManual = jobs.some(job => job.agent === 'manual');
  const hasKimi = jobs.some(job => job.agent === 'kimi');
  const mode = hasKimi ? 'batch' : selectedMode;
  const available = jobs.every(job => names.has(job.agent));

  function incompatible(name: string, key: number) {
    const other = name === 'manual' ? 'kimi' : name === 'kimi' ? 'manual' : null;
    return other !== null && names.has(other) && jobs.some(job => job.key !== key && job.agent === other);
  }

  function updateJob(key: number, change: Partial<Job>) {
    if (change.agent === 'manual') {
      setMode('interactive');
      setAuto(false);
    }
    setJobs(rows => rows.map(job => job.key === key ? { ...job, ...change } : job));
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const request: NewTask = {
      repo, prompt, mode, route, service: service.trim(), auto,
      jobs: jobs.map(({ agent, prompt }) => ({ agent, prompt })),
    };
    run(async () => {
      if (hasManual && (auto || mode === 'batch')) {
        throw new TaskInputError('本机终端仅支持交互式执行和手动验证', 'Local terminals only support interactive mode and manual verification.');
      }
      if (auto && !request.service) throw new TaskInputError('自动验证需要先指定服务命令', 'Enter a service command for automatic verification.');
      if ((hasKimi || auto) && !await confirmAction(() => [
        hasKimi ? t('允许 Kimi Code 自动执行工具？', 'Allow Kimi Code to run tools automatically?')
          : t('允许自动执行服务命令？', 'Run the service command automatically?'),
        [hasKimi && kimiLaunchWarning(), auto &&
          t(`将对 ${jobs.length} 个工作树自动执行 ${request.service}。仅对受信项目启用。`,
            `Automatically run ${request.service} in ${jobs.length} ${jobs.length === 1 ? 'worktree' : 'worktrees'}. Enable this only for trusted projects.`)
        ].filter(Boolean).join('\n'),
        t('允许并创建', 'Allow and create'),
      ], true)) return;
      onCreated(await createTasks({ ...request, allowKimiAuto: hasKimi }));
      await refreshWorkspaces();
    });
  }

  return <form id="task-create" onSubmit={submit}>
    <div className="task-fields">
      <div className="task-intro">
        <h2>{t('新建开发任务', 'New development task')}</h2>
        <p>{t('每个任务从当前提交创建独立的本机工作树，不带入未提交的改动，也不复用远程 Codex 或 SSH 会话。',
          'Each task starts at the current commit in its own local worktree, without uncommitted changes or remote Codex or SSH sessions.')}</p>
        {!git && <p className="task-warning">{t('未找到 Git，请安装并加入 PATH 后重启应用。', 'Git was not found. Install it, add it to PATH, then restart the app.')}</p>}
      </div>
      <div className="task-field">
        <label htmlFor="task-repo">{t('本机 Git 仓库', 'Local Git repository')}</label>
        <div className="task-repo-row">
          <Icon name="folder" />
          <input required className="modal-input" id="task-repo" placeholder="D:\Projects\my-app" spellCheck={false}
            maxLength={2048} value={repo} autoFocus={!defaults.repo} onChange={e => setRepo(e.target.value)} />
          {picker?.choose_directory && <Button action="browse" onClick={() => run(async () => {
            const path = await picker.choose_directory?.();
            if (path) setRepo(path);
          })}>{t('浏览…', 'Browse…')}</Button>}
        </div>
      </div>
      <div className="task-field">
        <div className="task-prompt-heading">
          <label htmlFor="task-prompt">{t('开发需求', 'Task prompt')}</label>
          {prompt ? <small>{prompt.length} / 6000</small> :
            <button type="button" className="link-btn" data-do="example"
              onClick={() => {
                setPrompt(t('阅读 README 和项目启动脚本，列出本地运行步骤与缺少的依赖。只输出结论，不修改文件。',
                  'Read the README and startup scripts. List the steps to run the project locally and any missing dependencies. Report only the findings and leave files unchanged.'));
                document.getElementById('task-prompt')?.focus();
              }}><Icon name="edit" />{t('填入示例', 'Use example')}</button>}
        </div>
        <textarea required className="modal-input" id="task-prompt" maxLength={6000} rows={4}
          placeholder={t('描述要完成的功能、限制条件和验收标准…', 'Describe your goal, constraints and acceptance criteria…')}
          value={prompt} autoFocus={!!defaults.repo} onChange={e => setPrompt(e.target.value)} />
      </div>
      <div className="task-field">
        <div className="task-prompt-heading">
          <strong>{t('分派任务', 'Assign tasks')}</strong>
          <Button action="add" variant="subtle" disabled={jobs.length >= 8} onClick={() => {
            setJobs([...jobs, { key: nextKey.current++, agent: defaultAgent(agents, jobs.length, hasManual), prompt: '' }]);
          }}><Icon name="plus" />{t('并行 Agent', 'Add parallel agent')}</Button>
        </div>
        <div id="task-jobs">
          {jobs.map((job, index) => <div key={job.key} className="task-job">
            <select className="modal-input" autoFocus={job.key > 0} aria-label={t(`选择 Agent ${index + 1}`, `Choose agent ${index + 1}`)}
              value={names.has(job.agent) ? job.agent : ''}
              onChange={e => updateJob(job.key, { agent: e.target.value })}>
              <SelectCaption />
              {!names.has(job.agent) && <option value="" disabled hidden>{t('请重新选择', 'Choose again')}</option>}
              {agents.map(agent => <option key={agent.name} value={agent.name} disabled={incompatible(agent.name, job.key)}>
                {agent.name === 'manual' ? t('本机终端', 'Local terminal') : agent.label}
              </option>)}
            </select>
            <input className="modal-input" maxLength={6000} aria-label={t(`独立任务 ${index + 1}`, `Individual task ${index + 1}`)}
              placeholder={t('独立任务，留空使用上方需求', 'Leave blank to use the prompt above')}
              value={job.prompt} onChange={e => updateJob(job.key, { prompt: e.target.value })} />
            {jobs.length > 1 && <button type="button" className="btn small subtle" data-do="remove"
              aria-label={t(`移除任务 ${index + 1}`, `Remove task ${index + 1}`)}
              onClick={() => setJobs(jobs.filter(other => other.key !== job.key))}><Icon name="close" /></button>}
          </div>)}
        </div>
        {manualOnly && <p>{t('未检测到可用的 AI CLI。请安装并加入 PATH 后重启。', 'No AI CLI found. Install one, add it to PATH, then restart.')}</p>}
      </div>
      <div className="task-field">
        <label htmlFor="task-mode">{t('执行方式', 'Run mode')}</label>
        <div className="task-mode-row">
          <select id="task-mode" className="modal-input" value={mode} disabled={hasManual || hasKimi} aria-describedby="task-mode-hint"
            onChange={e => setMode(e.target.value === 'batch' ? 'batch' : 'interactive')}>
            <SelectCaption />
            <option value="interactive">{t('交互式', 'Interactive')}</option>
            <option value="batch">{t('单次执行', 'One-shot')}</option>
          </select>
          <small id="task-mode-hint">{hasManual
            ? t('本机终端只打开 Shell，不执行需求。此任务组只支持交互式执行和手动验证。',
              'Local terminals open a shell without running prompts. This group requires interactive mode and manual verification.')
            : hasKimi
              ? t('Kimi Code 只支持单次执行，可自动运行命令和修改文件。此任务组不能加入本机终端。',
                'Kimi Code requires one-shot mode and can run commands and edit files automatically. Local terminals cannot join this group.')
              : mode === 'batch'
                ? t('执行一次，成功退出后自动送审。', 'Submit for review after a successful run.')
                : t('可在终端继续输入，完成后手动送审。', 'Continue in the terminal and submit for review manually.')}</small>
        </div>
      </div>
      <details onToggle={e => {
        if (e.currentTarget.open) e.currentTarget.scrollIntoView({ block: 'nearest' });
      }}>
        <summary>
          <Icon name="globe" />{t('启动服务与浏览器验证', 'Service startup and browser verification')}
          <small>{auto ? t('已启用自动验证', 'Automatic verification on') : service.trim()
            ? t('已配置', 'Configured') : t('可选', 'Optional')}</small>
        </summary>
        <div className="task-service-fields">
          <label>{t('受信服务命令', 'Trusted service command')}<input id="task-service" className="modal-input" maxLength={1000}
            spellCheck={false} placeholder="npm run dev -- --host 127.0.0.1 --port {port}" value={service}
            onChange={e => setService(e.target.value)} /></label>
          <label>{t('本机验证路径', 'Local verification path')}<input id="task-route" className="modal-input" maxLength={500}
            spellCheck={false} value={route} onChange={e => setRoute(e.target.value)} /></label>
        </div>
        <label className="task-auto"><input type="checkbox" id="task-auto" checked={auto} disabled={hasManual}
          onChange={e => setAuto(e.target.checked)} />{t('Agent 报告完成或单次执行成功后，自动运行命令并打开浏览器', 'Run the command and open the browser when the agent reports completion or a one-shot run succeeds')}</label>
        <p>{t('命令在每个任务目录运行，使用 PORT 或 {port}。仅对受信项目启用。交互式需 CLI 发出完成信号，自动验证建议使用单次执行。',
          'The command runs in each task folder using PORT or {port}. Enable this only for trusted projects. Interactive mode requires a completion signal from the CLI. Use one-shot mode for automatic verification.')}</p>
      </details>
    </div>
    <footer className="task-submit">
      <small>
        <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
          <rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3" />
        </svg>
        {t('需求与命令保存在本机。AI 任务通过本机 CLI 执行，请勿填写密钥。',
          'Prompts and commands are saved locally. Local CLIs run AI tasks. Omit secrets.')}
      </small>
      <button className="btn primary" type="submit" disabled={!git || !available}>
        <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4.5v15l13-7.5z" /></svg>
        {jobs.length > 1 ? t(`创建并启动 ${jobs.length} 个任务`, `Create and start ${jobs.length} tasks`) : t('创建并启动', 'Create and start')}
      </button>
    </footer>
  </form>;
}
