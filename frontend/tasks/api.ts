export const labels = {
  running: '执行中', waiting: '等待授权或输入', paused: '已暂停', checking: '验证中',
  review: '待审阅', accepted: '已验收', failed: '异常', archived: '已收尾',
};

export type TaskState = keyof typeof labels;
export type OpenOptions = { id?: string; create?: boolean; repo?: string; prompt?: string };
export type Agent = { name: string; label: string; available: boolean };
export type Job = { agent: string; prompt: string };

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
    open(options: { surface: string } | { url: string; workspace_id: string | null; task_id: string }): Promise<unknown>;
  };
  cmuxDesktop?: { api?: { choose_directory?(): Promise<string | null> } };
};

const post = <T>(path: string, body: object = {}) => api<T>('/api/tasks' + path, { method: 'POST', body });

export const listTasks = (signal: AbortSignal) => api<Snapshot>('/api/tasks', { signal });
export const createTasks = (body: NewTask) => post<Creation>('', body);
export const getDiff = (id: string) => post<Diff>(`/${id}/diff`);
export const getPRs = (id: string) => post<{ prs: PullRequest[] }>(`/${id}/pr`);
export const refreshWorkspaces = () => refreshState();

export type TaskCommand =
  | ['start' | 'stop' | 'open']
  | ['review', { text: string; restart: boolean }]
  | ['state', { state: TaskState }]
  | ['verify', { start: boolean }]
  | ['finish', { confirm: string }];

export function changeTask(id: string, ...[action, body]: TaskCommand) {
  return post<{ task: Task }>(`/${id}/${action}`, body);
}

export async function showTerminal(task: Task, logs: boolean) {
  const id = logs ? task.service_id : task.terminal_id;
  if (!id) throw new Error('未找到任务终端');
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
