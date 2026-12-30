import { Fragment, memo, useEffect, useState } from 'react';
import { t } from '../runtime/i18n.ts';
import {
  TaskInputError, taskMessage, changeTask, desktop, getDiff, getPRs, kimiLaunchWarning, labels, showBrowser, showTerminal,
  type Diff, type PullRequest, type Task, type TaskCommand,
} from './api';
import { Button, Pill, confirmAction, confirmFinish, useLanguage, type Run } from './controls';

const selectable = ['running', 'waiting', 'review', 'accepted', 'failed'] as const;

function batchPending(task: Task) {
  return task.mode === 'batch' && (task.alive || task.state === 'running' || task.state === 'waiting');
}

const Changes = memo(function Changes({ result }: { result: Diff }) {
  useLanguage();
  const content = [result.changes, result.commits, result.diff || t('相对基线无已跟踪文件变更', 'No tracked files have changed since the base commit.')]
    .filter(Boolean).join('\n\n');
  return <>
    <p>{t('当前提交', 'Current commit')} {result.head} · {t('含基线后的提交和本地改动。未跟踪文件仅列名称。',
      'Includes commits since the base and local changes. Only filenames are shown for untracked files.')}</p>
    <pre tabIndex={0}>{content.split('\n').map((line, index) => {
      const style = line.startsWith('+') ? 'task-add' : line.startsWith('-') ? 'task-delete' : undefined;
      return <Fragment key={index}>
        {index > 0 && '\n'}{style ? <span className={style}>{line}</span> : line}
      </Fragment>;
    })}</pre>
  </>;
});

interface DetailProps {
  task: Task;
  gh: boolean;
  run: Run;
  onChanged: (task: Task) => void;
  close: () => boolean;
}

interface ReviewProps extends Pick<DetailProps, 'task' | 'gh' | 'run'> {
  change: (...command: TaskCommand) => Promise<void>;
}

function launchDetails(task: Task, description: string) {
  return [task.agent === 'kimi' && kimiLaunchWarning(), description,
    task.auto && t('完成后会自动执行 ', 'The following command runs automatically on completion.\n') + task.service,
  ].filter(Boolean).join('\n');
}

function Review({ task, gh, run, change }: ReviewProps) {
  const [feedback, setFeedback] = useState('');
  const [diff, setDiff] = useState<Diff | null>(null);
  const [prs, setPRs] = useState<PullRequest[] | null>(null);
  const restart = task.mode === 'batch';

  useEffect(() => {
    if (task.state === 'running') setDiff(null);
  }, [task.state]);

  async function sendFeedback() {
    const text = feedback.trim();
    const allowKimiAuto = task.agent === 'kimi' && restart;
    if (!text) throw new TaskInputError('请先填写审阅意见', 'Enter your review feedback first.');
    if (!await confirmAction(() => [
      t(`将意见交回 ${task.agent}？`, `Send feedback to ${task.agent}?`),
      launchDetails(task, restart ? t('将结合原需求重新启动 Agent。', 'The agent will restart with the original prompt and your feedback.')
        : t('请先确认 Agent 在等待文本输入，发送后会自动按回车。', 'Make sure the agent is waiting for text input. Enter will be pressed automatically.')),
      allowKimiAuto ? t('允许并重新执行', 'Allow and rerun') : t('发送意见', 'Send feedback'),
    ], allowKimiAuto)) return;
    await change('review', { text, restart, allowKimiAuto });
    setFeedback(draft => draft === feedback ? '' : draft);
  }

  return <section className="task-area">
    <div className="task-row">
      <strong>{t('代码审阅', 'Code review')}</strong>
      <Button action="diff" onClick={() => run(async () => setDiff(await getDiff(task.id)))}>{t('变更与 Diff', 'Changes and diff')}</Button>
      {gh ? <Button action="pr" onClick={() => run(async () => setPRs((await getPRs(task.id)).prs))}>{t('查询 PR', 'Check PRs')}</Button>
        : <small>{t('安装 GitHub CLI 后可查询 PR', 'Install GitHub CLI to check pull requests')}</small>}
    </div>
    <div id="task-pr">{prs && (prs.map(pr =>
      `#${pr.number} ${pr.title} · ${pr.isDraft ? t('草稿', 'Draft') : pr.state} ${pr.reviewDecision || ''} ${pr.url}`
    ).join('\n') || t('未查询到该分支的 PR', 'No pull requests found for this branch'))}</div>
    <div id="task-diff">{diff && <Changes result={diff} />}</div>
    {task.agent !== 'manual' && <>
      <label>{t(`交回 ${task.agent} 修改`, `Request changes from ${task.agent}`)}
        <textarea id="task-feedback" rows={2} maxLength={3000} className="modal-input"
          placeholder={t('填写审阅意见，建议附文件名和行号', 'Enter feedback with filenames and line numbers')} value={feedback} onChange={e => setFeedback(e.target.value)} />
      </label>
      <Button action="review" disabled={batchPending(task)}
        onClick={() => run(sendFeedback)}>{restart ? t('重新执行并修改', 'Rerun with feedback') : t('发送审阅意见', 'Send review feedback')}</Button>
    </>}
  </section>;
}

export function TaskDetail({ task, gh, run, onChanged, close }: DetailProps) {
  const { state, verification } = task;
  const [targetState, setTargetState] = useState('');
  const alive = task.alive || task.serving;
  const pending = batchPending(task);

  async function change(...command: TaskCommand) {
    const result = await changeTask(task.id, ...command);
    onChanged(result.task);
  }

  async function markState() {
    const state = selectable.find(value => value === targetState);
    if (!state) throw new TaskInputError('请选择任务状态', 'Choose a task status.');
    await change('state', { state });
    setTargetState('');
  }

  async function toggle(start: boolean) {
    const allowKimiAuto = start && task.agent === 'kimi';
    if (await confirmAction(() => [
      start ? t('重新启动任务？', 'Restart this task?') : t('停止任务？', 'Stop this task?'),
      start ? launchDetails(task, task.prompt)
        : t('将结束此任务的 Agent、终端和服务进程，磁盘文件保留。', 'This stops the agent, terminals and service processes for this task. Files stay on disk.'),
      allowKimiAuto ? t('允许并启动', 'Allow and start') : start ? t('启动', 'Start') : t('停止', 'Stop'),
    ], !start || allowKimiAuto)) {
      if (start) await change('start', { allowKimiAuto });
      else await change('stop');
    }
  }

  async function openTerminal(logs: boolean) {
    const target = logs ? task : (await changeTask(task.id, 'open')).task;
    if (close()) await showTerminal(target, logs);
  }

  async function finish() {
    if (alive) throw new TaskInputError('请先停止任务', 'Stop the task first.');
    const answer = await confirmFinish(task.path, task.branch);
    if (answer) await change('finish', answer);
  }

  return <>
    <div className="task-row"><h2>{task.title}</h2><Pill state={state} /></div>
    <p className="task-prompt">{task.prompt}</p>
    <dl>
      <dt>{t('仓库', 'Repository')}</dt><dd>{task.repo}</dd>
      <dt>{t('分支', 'Branch')}</dt><dd>{task.branch} · {t('基线', 'Base')} {task.base.slice(0, 8)}</dd>
      <dt>{t('工作树', 'Worktree')}</dt><dd>{task.path}</dd>
      <dt>{t('端口', 'Port')}</dt><dd>PORT={task.port} · {task.url}</dd>
    </dl>
    <p className={state === 'failed' ? 'task-warning' : undefined}>{taskMessage(task.detail)}</p>
    {state !== 'archived' && <>
      <div className="task-row">
        <Button action="open" variant="primary" onClick={() => run(() => openTerminal(false))}>{t('打开工作区', 'Open workspace')}</Button>
        {!task.alive && !pending && <Button action="start" onClick={() => run(() => toggle(true))}>{t('启动任务', 'Start task')}</Button>}
        <Button action="files" onClick={() => run(async () => {
          await desktop.workspaceFiles.open({ path: task.path });
          close();
        })}>{t('工作树文件', 'Worktree files')}</Button>
        {alive && <Button action="stop" variant="subtle" onClick={() => run(() => toggle(false))}>{t('停止任务', 'Stop task')}</Button>}
      </div>
      {pending ? <p>{t('单次执行结束并读取退出码后，可更改状态、交回修改或验证页面。', 'Once the one-shot run exits and the exit code is available, you can change the status, request changes or verify the page.')}</p> : <div className="task-row">
        <select className="modal-input" id="task-state" aria-label={t('手动任务状态', 'Manual task status')} value={targetState}
          onChange={e => setTargetState(e.target.value)}>
          <option value="" disabled>{t('切换状态…', 'Change status…')}</option>
          {selectable.filter(value => task.mode !== 'batch' || (value !== 'running' && value !== 'waiting'))
            .map(value => <option key={value} value={value}>{labels[value]}</option>)}
        </select>
        <Button action="state" onClick={() => run(markState)}>{t('标记状态', 'Set status')}</Button>
        {state === 'review' && <Button action="accept" variant="primary"
          onClick={() => run(() => change('state', { state: 'accepted' }))}>{t('确认验收', 'Accept')}</Button>}
      </div>}
      <Review task={task} gh={gh} run={run} change={change} />
      <section className="task-area">
        <strong>{t('服务与验收', 'Service and verification')}</strong>
        <p>{task.service || t('可在工作区手动启动本机服务', 'You can start a local service in the workspace manually.')}
          {task.auto && t(' · 已启用自动验证', ' · Automatic verification enabled')}</p>
        {verification && <p className="task-success">
          HTTP {verification.http_status} · {verification.ready_state} · {verification.title || verification.url}
        </p>}
        <div className="task-row">
          {task.service && !task.serving && <Button action="serve" disabled={pending} onClick={() => run(async () => {
            if (await confirmAction(() => [t('运行服务并验证？', 'Run the service and verify?'), task.service, t('运行', 'Run')])) await change('verify', { start: true });
          })}>{t('启动并验证', 'Start and verify')}</Button>}
          {task.serving && <Button action="logs" onClick={() => run(() => openTerminal(true))}>{t('服务终端', 'Service terminal')}</Button>}
          <Button action="verify" disabled={pending} onClick={() => run(() => change('verify', { start: false }))}>{t('仅验证', 'Verify only')}</Button>
          <Button action="browser" onClick={() => run(async () => {
            await showBrowser(task);
            close();
          })}>{t('打开浏览器', 'Open browser')}</Button>
        </div>
      </section>
      <section className="task-area">
        <p>{t('收尾会移除干净的工作树并保留分支。请先提交需要保留的改动，再停止任务。', 'Archiving removes the clean worktree and keeps the branch. Commit changes you want to keep, then stop the task.')}</p>
        <Button action="finish" variant="danger-outline" disabled={pending} onClick={() => run(finish)}>{t('收尾并保留分支', 'Archive and keep branch')}</Button>
      </section>
    </>}
  </>;
}
