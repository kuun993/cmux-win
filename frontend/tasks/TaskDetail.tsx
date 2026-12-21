import { Fragment, memo, useEffect, useState } from 'react';
import {
  changeTask, desktop, getDiff, getPRs, labels, showBrowser, showTerminal,
  type Diff, type PullRequest, type Task, type TaskCommand,
} from './api';
import { Button, Pill, confirmAction, confirmFinish, type Run } from './controls';

const selectable = ['running', 'waiting', 'review', 'accepted', 'failed'] as const;

const Changes = memo(function Changes({ result }: { result: Diff }) {
  const content = [result.changes, result.commits, result.diff || '相对基线无已跟踪文件变更']
    .filter(Boolean).join('\n\n');
  return <>
    <p>当前提交 {result.head} · 含基线后的提交和本地改动。未跟踪文件仅列名称。</p>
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
    if (!text) throw new Error('请先填写审阅意见');
    const note = restart ? '将结合原需求重新启动 Agent。' : '请先确认 Agent 在等待文本输入，发送后会自动按回车。';
    if (!await confirmAction(`将意见交回 ${task.agent}？`,
      note + (task.auto ? ' 完成后会自动执行 ' + task.service : ''), '发送意见')) return;
    await change('review', { text, restart });
    setFeedback(draft => draft === feedback ? '' : draft);
  }

  return <section className="task-area">
    <div className="task-row">
      <strong>代码审阅</strong>
      <Button action="diff" onClick={() => run(async () => setDiff(await getDiff(task.id)))}>变更与 Diff</Button>
      {gh ? <Button action="pr" onClick={() => run(async () => setPRs((await getPRs(task.id)).prs))}>查询 PR</Button>
        : <small>安装 GitHub CLI 后可查询 PR</small>}
    </div>
    <div id="task-pr">{prs && (prs.map(pr =>
      `#${pr.number} ${pr.title} · ${pr.isDraft ? '草稿' : pr.state} ${pr.reviewDecision || ''} ${pr.url}`
    ).join('\n') || '未查询到该分支的 PR')}</div>
    <div id="task-diff">{diff && <Changes result={diff} />}</div>
    {task.agent !== 'manual' && <>
      <label>交回 {task.agent} 修改
        <textarea id="task-feedback" rows={2} maxLength={3000} className="modal-input"
          placeholder="填写审阅意见，建议附文件名和行号" value={feedback} onChange={e => setFeedback(e.target.value)} />
      </label>
      <Button action="review" onClick={() => run(sendFeedback)}>{restart ? '重新执行并修改' : '发送审阅意见'}</Button>
    </>}
  </section>;
}

export function TaskDetail({ task, gh, run, onChanged, close }: DetailProps) {
  const { state, verification } = task;
  const [targetState, setTargetState] = useState('');
  const alive = task.alive || task.serving;

  async function change(...command: TaskCommand) {
    const result = await changeTask(task.id, ...command);
    onChanged(result.task);
  }

  async function markState() {
    const state = selectable.find(value => value === targetState);
    if (!state) throw new Error('请选择任务状态');
    await change('state', { state });
    setTargetState('');
  }

  async function toggle(start: boolean) {
    const message = start ? task.prompt + (task.auto ? ' 完成后会自动执行 ' + task.service : '')
      : '将结束此任务的 Agent、终端和服务进程，磁盘文件保留。';
    if (await confirmAction(start ? '重新启动任务？' : '停止任务？', message, start ? '启动' : '停止', !start)) {
      await change(start ? 'start' : 'stop');
    }
  }

  async function openTerminal(logs: boolean) {
    const target = logs ? task : (await changeTask(task.id, 'open')).task;
    if (close()) await showTerminal(target, logs);
  }

  async function finish() {
    if (alive) throw new Error('请先停止任务');
    const answer = await confirmFinish(task.path, task.branch);
    if (answer) await change('finish', answer);
  }

  return <>
    <div className="task-row"><h2>{task.title}</h2><Pill state={state} /></div>
    <p className="task-prompt">{task.prompt}</p>
    <dl>
      <dt>仓库</dt><dd>{task.repo}</dd>
      <dt>分支</dt><dd>{task.branch} · 基线 {task.base.slice(0, 8)}</dd>
      <dt>工作树</dt><dd>{task.path}</dd>
      <dt>端口</dt><dd>PORT={task.port} · {task.url}</dd>
    </dl>
    <p className={state === 'failed' ? 'task-warning' : undefined}>{task.detail}</p>
    {state !== 'archived' && <>
      <div className="task-row">
        <Button action="open" variant="primary" onClick={() => run(() => openTerminal(false))}>打开工作区</Button>
        {!task.alive && <Button action="start" onClick={() => run(() => toggle(true))}>启动任务</Button>}
        <Button action="files" onClick={() => run(async () => {
          await desktop.workspaceFiles.open({ path: task.path });
          close();
        })}>工作树文件</Button>
        {alive && <Button action="stop" variant="subtle" onClick={() => run(() => toggle(false))}>停止任务</Button>}
      </div>
      <div className="task-row">
        <select className="modal-input" id="task-state" aria-label="手动任务状态" value={targetState}
          onChange={e => setTargetState(e.target.value)}>
          <option value="" disabled>切换状态…</option>
          {selectable.map(value => <option key={value} value={value}>{labels[value]}</option>)}
        </select>
        <Button action="state" onClick={() => run(markState)}>标记状态</Button>
        {state === 'review' && <Button action="accept" variant="primary"
          onClick={() => run(() => change('state', { state: 'accepted' }))}>确认验收</Button>}
      </div>
      <Review task={task} gh={gh} run={run} change={change} />
      <section className="task-area">
        <strong>服务与验收</strong>
        <p>{task.service || '可在工作区手动启动本机服务'}{task.auto && ' · 已启用自动验证'}</p>
        {verification && <p className="task-success">
          HTTP {verification.http_status} · {verification.ready_state} · {verification.title || verification.url}
        </p>}
        <div className="task-row">
          {task.service && !task.serving && <Button action="serve" onClick={() => run(async () => {
            if (await confirmAction('运行服务并验证？', task.service, '运行')) await change('verify', { start: true });
          })}>启动并验证</Button>}
          {task.serving && <Button action="logs" onClick={() => run(() => openTerminal(true))}>服务终端</Button>}
          <Button action="verify" onClick={() => run(() => change('verify', { start: false }))}>仅验证</Button>
          <Button action="browser" onClick={() => run(async () => {
            await showBrowser(task);
            close();
          })}>打开浏览器</Button>
        </div>
      </section>
      <section className="task-area">
        <p>收尾会移除干净的工作树并保留分支。请先提交需要保留的改动，再停止任务。</p>
        <Button action="finish" variant="danger-outline" onClick={() => run(finish)}>收尾并保留分支</Button>
      </section>
    </>}
  </>;
}
