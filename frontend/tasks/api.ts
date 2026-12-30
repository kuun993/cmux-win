import { t } from '../runtime/i18n.ts';

export const labels = {
  get running() { return t('执行中', 'Running'); },
  get waiting() { return t('等待授权或输入', 'Awaiting approval or input'); },
  get paused() { return t('已暂停', 'Paused'); },
  get checking() { return t('验证中', 'Verifying'); },
  get review() { return t('待审阅', 'Ready for review'); },
  get accepted() { return t('已验收', 'Accepted'); },
  get failed() { return t('异常', 'Failed'); },
  get archived() { return t('已收尾', 'Archived'); },
};

// Match only known status messages from the task worker. Preserve arbitrary output and errors.
const taskMessages = new Map([
  ['应用重启，请确认后重新启动', 'The app restarted. Check the task before starting it again.'],
  ['正在等待本机服务和浏览器', 'Waiting for the local service and browser'],
  ['页面已加载，请验收功能', 'Page loaded. Check that the feature works.'],
  ['等待输入或授权', 'Waiting for input or approval'],
  ['终端已关闭或退出，请核实进度', 'The terminal closed or exited. Check the task progress.'],
  ['Agent 异常', 'Agent failed'],
  ['正在准备自动验证', 'Preparing automatic verification'],
  ['任务终端已关闭，已取消自动启动', 'Task terminal closed. Automatic startup canceled.'],
  ['Agent 已报告完成，请审阅', 'The agent reported completion. Review the changes.'],
  ['任务进程已停止', 'Task processes stopped'],
  ['工作树已移除，分支和提交已保留', 'Worktree removed. The branch and commits were kept.'],
  ['手动标记', 'Status set manually'],
  ['意见已写入终端，请检查 Agent 回复', 'Feedback sent to the terminal. Check the agent’s response.'],
]);

export function taskMessage(detail: string) {
  const code = /^Agent 退出码 (-?\d+)$/.exec(detail);
  return t(detail, code ? 'Agent exit code ' + code[1] : taskMessages.get(detail) ?? detail);
}

export class TaskInputError extends Error {
  readonly zh: string;
  readonly en: string;
  constructor(zh: string, en: string) {
    super(t(zh, en));
    this.zh = zh;
    this.en = en;
  }
}

export type TaskState = keyof typeof labels;
export type OpenOptions = { id?: string; teamId?: string | null; create?: boolean; repo?: string; prompt?: string };
export type Agent = { name: string; label: string; available: boolean };
export type Job = { agent: string; prompt: string };

type LaunchConsent = { allowKimiAuto?: boolean };

export function kimiLaunchWarning() {
  return t('Kimi Code 可自动运行命令和修改文件。需求和审阅意见会出现在进程参数中，请勿填写密钥。',
    'Kimi Code can run commands and edit files automatically. Prompts and feedback appear in process arguments. Omit secrets.');
}

export interface NewTask {
  repo: string;
  prompt: string;
  jobs: Job[];
  mode: 'interactive' | 'batch';
  service: string;
  route: string;
  auto: boolean;
}

export interface Task extends Omit<NewTask, 'jobs'> {
  id: string;
  title: string;
  agent: string;
  state: TaskState;
  detail: string;
  branch: string;
  base: string;
  path: string;
  port: number;
  url: string;
  workspace_id: string | null;
  terminal_id: string | null;
  service_id: string | null;
  alive: boolean;
  serving: boolean;
  verification: {
    http_status: number;
    ready_state: string;
    title: string | null;
    url: string;
    surface: string | null;
  } | null;
}

export type Snapshot = { tasks: Task[]; agents: Agent[]; git: boolean; gh: boolean };
export type Creation = { tasks: [Task, ...Task[]]; warning?: string };
export type Diff = { head: string; changes: string; commits: string; diff: string };
export type PullRequest = {
  number: number; title: string; isDraft: boolean; state: string; reviewDecision: string; url: string;
};

// These APIs belong to the desktop shell. Keep their declarations local to this module.
declare function api<T>(url: string, options?: { method: 'POST'; body: object } | { signal: AbortSignal }): Promise<T>;
declare function refreshState(): Promise<void>;
declare function focusTerminal(id: string, workspace: string | null): Promise<void>;

export const desktop = window as typeof window & {
  workspaceTasks: { open(options?: OpenOptions): Promise<void>; close(): void };
  workspaceFiles: { open(options: { path: string }): Promise<void> | void };
  workspaceBrowser: {
    open(options: { surface: string } | { url: string; profile_id?: string; workspace_id: string | null; task_id?: string }): Promise<unknown>;
  };
  cmuxDesktop?: { api?: { choose_directory?(): Promise<string | null> } };
};

const post = <T>(path: string, body: object = {}) => api<T>('/api/tasks' + path, { method: 'POST', body });

export const listTasks = (signal: AbortSignal) => api<Snapshot>('/api/tasks', { signal });
export const createTasks = (body: NewTask & LaunchConsent) => post<Creation>('', body);
export const getDiff = (id: string) => post<Diff>(`/${id}/diff`);
export const getPRs = (id: string) => post<{ prs: PullRequest[] }>(`/${id}/pr`);
export const refreshWorkspaces = () => refreshState();

export type TaskCommand =
  | ['stop' | 'open']
  | ['start', LaunchConsent]
  | ['review', { text: string; restart: boolean } & LaunchConsent]
  | ['state', { state: TaskState }]
  | ['verify', { start: boolean }]
  | ['finish', { confirm: string }];

export function changeTask(id: string, ...[action, body]: TaskCommand) {
  return post<{ task: Task }>(`/${id}/${action}`, body);
}

export async function showTerminal(task: Pick<Task, "terminal_id" | "workspace_id" | "service_id">, logs: boolean) {
  const id = logs ? task.service_id : task.terminal_id;
  if (!id) throw new TaskInputError('未找到任务终端', 'Task terminal not found');
  await refreshState();
  await focusTerminal(id, task.workspace_id);
}

export async function showBrowser(task: Task) {
  const surface = task.verification?.surface;
  if (surface) {
    try {
      await desktop.workspaceBrowser.open({ surface });
      return;
    } catch {
      // The verified page may have been closed since the last snapshot.
    }
  }
  await desktop.workspaceBrowser.open({ url: task.url, workspace_id: task.workspace_id, task_id: task.id });
}

export async function teamRequest<T>(body:object,signal?:AbortSignal):Promise<T> {
  const response = await fetch('/api/team',{method:'POST',headers:{'Content-Type':'application/json','X-Cmux-Team':'1'},
    body:JSON.stringify(body),signal});
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'HTTP '+response.status);
  return result;
}

export function tasksChanged() {
  window.dispatchEvent(new Event('cmux-tasks-changed'));
}
