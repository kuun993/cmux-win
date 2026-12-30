import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Layout, Snapshot, TerminalInfo } from '../frontend/runtime/protocol.ts';
import type { Task as PublicTask } from '../frontend/tasks/api.ts';
import type { BrowserSessions } from './browser.ts';
import type { TaskEntry } from './team-protocol.ts';
import type { RequestData, Service } from './types.ts';
import { HttpError, isObject, message, Serial, type Fields } from './common.ts';
import {
  addTree, agentArgv, agentCommands, changes, finish, labels, pullRequests, repository, serviceArgv,
  text, which, worktree, type Agent,
} from './task-commands.ts';

type Task = Omit<PublicTask, 'alive' | 'serving' | 'url' | 'agent'> & {
  created_at: number;
  agent: Agent;
};
type Terminal = TerminalInfo & { exitstatus?: number | null; state_detail?: string; spec: { role?: string } };
type State = Omit<Snapshot, 'terminals'> & { terminals: Record<string, Terminal> };

function route(value: unknown) {
  const result = text(value, 500);
  if (!/^\/(?!\/)[^\s\\#]*$/.test(result)) throw new Error('验证路径必须以单个 / 开头');
  return result;
}

function isAgent(value: unknown): value is Agent {
  return typeof value === 'string' && Object.hasOwn(labels, value);
}

// Kimi Code accepts an initial prompt only with -p, which auto-approves tools.
// Approval belongs to this launch and is never saved in the task record.
function checkLaunch(agent: Agent, mode: Task['mode'], data: Fields) {
  if (agent !== 'kimi') return;
  if (mode !== 'batch') throw new Error('Kimi Code 开发任务仅支持单次执行');
  if (data.allowKimiAuto !== true) throw new HttpError(403, '请先确认允许 Kimi Code 自动执行工具');
}

function restore(task: Task) {
  if (!task || !isAgent(task.agent) || !/^[0-9a-f]{12}$/.test(task.id)
      || task.branch !== 'cmux/' + task.agent + '-' + task.id
      || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(task.base)
      || !Number.isInteger(task.port) || task.port < 1 || task.port > 65535
      || route(task.route) !== task.route || typeof task.service !== 'string'
      || !['interactive', 'batch'].includes(task.mode) || typeof task.auto !== 'boolean') {
    throw new Error('任务记录无效');
  }
  text(task.prompt);
  if (['running', 'waiting', 'checking'].includes(task.state)) {
    task.state = 'paused';
    task.detail = '应用重启，请确认后重新启动';
  }
  return task;
}

async function bindPort(port = 0) {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      server.close(() => {
        if (!addr || typeof addr === 'string') reject(new Error('无法分配独立端口'));
        else resolve(addr.port);
      });
    });
  });
}

async function freePort(tasks: Task[]) {
  const used = new Set(tasks.filter(task => task.state !== 'archived').map(task => task.port));
  for (let i = 0; i < 50; i++) {
    const port = await bindPort();
    if (!used.has(port)) return port;
  }
  throw new Error('无法分配独立端口');
}

function terminal(state: State, task: Task, service = false) {
  const id = service ? task.service_id : task.terminal_id;
  const term = id && state.terminals[id];
  if (term && term.kind === 'task' && term.spec.task_id === task.id && term.workspace_id === task.workspace_id
      && term.spec.role === (service ? 'service' : 'agent')) return term;
}

function hasOtherTabs(node: Layout | null, task: Task): boolean {
  if (!node) return false;
  if (node.type === 'split') return hasOtherTabs(node.a, task) || hasOtherTabs(node.b, task);
  return node.tabs.some(id => id !== task.terminal_id && id !== task.service_id);
}

function taskUrl(task: Task) {
  return 'http://127.0.0.1:' + task.port + task.route;
}

function present(task: Task, state: State): PublicTask {
  return {
    ...task, alive: !!terminal(state, task)?.alive, serving: !!terminal(state, task, true)?.alive, url: taskUrl(task),
  };
}

export class Tasks {
  private service: Service;
  private browser: Pick<BrowserSessions, 'openTask'>;
  private file: string;
  private tasks: Task[] = [];
  private corrupt = false;
  private queue = new Serial();
  // Never persist launch arguments, pending service starts or terminal observations.
  private armed = new Set<string>();
  private observed = new Map<string, string>();
  private checks = new Map<string, AbortController>();
  private monitor: NodeJS.Timeout;

  constructor(service: Service, browser: Pick<BrowserSessions, 'openTask'>) {
    this.service = service;
    this.browser = browser;
    this.file = path.join(service.dataDir, 'tasks.json');
    try {
      const rows = JSON.parse(readFileSync(this.file, 'utf8'), (key, value) => key.startsWith('_') ? undefined : value);
      this.tasks = rows.map(restore);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.corrupt = true;
    }
    this.monitor = setInterval(() => {
      if (!this.queue.busy && this.tasks.some(task => ['running', 'waiting'].includes(task.state))) {
        void this.tick().catch(() => console.error('任务状态更新失败'));
      }
    }, 1000).unref();
  }

  shutdown() {
    clearInterval(this.monitor);
    for (const check of this.checks.values()) check.abort();
    this.checks.clear();
  }

  // The sidebar does not need prompts, worktree contents or CLI detection.
  entries(): TaskEntry[] {
    return this.tasks.filter(task => task.state !== 'archived').map(task => ({
      id:task.id, title:task.title, kind:'development', created:task.created_at * 1000,
      state:task.state, agent:labels[task.agent], workspace_id:task.workspace_id, terminal_id:task.terminal_id,
    }));
  }

  private state(): Promise<State> {
    return this.service.call('state');
  }

  private async save() {
    const temp = this.file + '.' + randomBytes(8).toString('hex') + '.tmp';
    try {
      await writeFile(temp, JSON.stringify(this.tasks, null, 2), { flag: 'wx', mode: 0o600 });
      await rename(temp, this.file);
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  private async persist() {
    await this.save();
    await this.service.call('broadcast');
  }

  private markRunning(task: Task) {
    this.observed.delete(task.id);
    if (task.auto) this.armed.add(task.id);
    task.state = 'running';
    task.detail = '';
    task.verification = null;
  }

  private async attach(task: Task, argv?: string[], service = false) {
    // Keep the terminal ID even when a newly created PTY fails to start.
    if (argv && !(service ? task.service_id : task.terminal_id)) await this.attach(task, undefined, service);
    const label = service ? '服务' : labels[task.agent];
    const bound = await this.service.call(argv ? 'launch' : 'attach', { task, service, label, argv });
    task.workspace_id = bound.workspace_id;
    if (service) task.service_id = bound.terminal_id;
    else {
      task.terminal_id = bound.terminal_id;
      if (argv) this.markRunning(task);
    }
  }

  private async create(data: Fields) {
    const commands = agentCommands();
    const prompt = text(data.prompt);
    if (!Array.isArray(data.jobs) || data.jobs.length < 1 || data.jobs.length > 8) throw new Error('请选择 1 至 8 个任务');
    const mode = data.mode === undefined ? 'interactive' : data.mode;
    const auto = data.auto === true;
    if (mode !== 'interactive' && mode !== 'batch') throw new Error('无效的运行方式');
    const service = data.service === undefined ? '' : data.service;
    const urlPath = route(data.route === undefined ? '/' : data.route);
    if (typeof service !== 'string') throw new Error('服务命令必须为文本');
    if (service) serviceArgv(service, 12345);
    else if (auto) throw new Error('自动验证需要先指定服务命令');
    const jobs = data.jobs.map(job => {
      if (!isObject(job) || !isAgent(job.agent) || !commands[job.agent]) {
        throw new Error('Agent 不可用，请检查安装和 PATH');
      }
      if (job.agent === 'manual' && (mode === 'batch' || auto)) throw new Error('本机终端适用于手动执行及验证');
      checkLaunch(job.agent, mode, data);
      return { agent: job.agent, prompt: text(job.prompt || prompt) };
    });
    const { repo, base } = await repository(data.repo);
    const created: Task[] = [];
    let warning: string | undefined;
    for (const job of jobs) {
      const id = randomBytes(6).toString('hex');
      const task: Task = {
        id, repo, base, branch: 'cmux/' + job.agent + '-' + id,
        path: path.join(path.dirname(repo), 'cmux-' + id), port: await freePort(this.tasks),
        title: labels[job.agent] + ' · ' + Array.from(job.prompt.split(/[\r\n]/)[0]).slice(0, 36).join(''),
        prompt: job.prompt, agent: job.agent, mode, created_at: Date.now() / 1000, state: 'paused',
        workspace_id: null, terminal_id: null, service_id: null, auto, service, route: urlPath,
        verification: null, detail: '',
      };
      try {
        await addTree(task);
      } catch (e) {
        if (created.length === 0) throw e;
        warning = '已创建 ' + created.length + ' 个任务，后续工作树创建失败。' + message(e);
        break;
      }
      this.tasks.unshift(task);
      try {
        await this.attach(task, agentArgv(commands, task));
      } catch (e) {
        task.state = 'failed';
        task.detail = message(e);
      }
      await this.save();
      created.push(task);
    }
    const state = await this.state();
    return { tasks: created.map(task => present(task, state)), warning };
  }

  private async check(task: Task, start: boolean) {
    if (this.checks.has(task.id)) throw new Error('正在验证此任务');
    if (start && task.service) {
      if (terminal(await this.state(), task, true)?.alive) {
        throw new Error('原服务仍在运行，未重新启动或验证。请先关闭服务终端再启动并验证，确认已热更新可选择仅验证');
      }
      try {
        await bindPort(task.port);
      } catch {
        throw new Error('端口已占用，请检查服务后选择仅验证');
      }
      await this.attach(task, serviceArgv(task.service, task.port), true);
    }
    task.state = 'checking';
    task.detail = '正在等待本机服务和浏览器';
    task.verification = null;
    this.armed.delete(task.id);
    const controller = new AbortController();
    this.checks.set(task.id, controller);
    void this.verify(task, start && !!task.service_id, controller.signal)
      .catch(() => console.error('任务验证结果保存失败'));
  }

  private async verify(task: Task, monitorService: boolean, signal: AbortSignal) {
    const url = taskUrl(task);
    const checkService = async () => {
      if (monitorService && !terminal(await this.state(), task, true)?.alive) {
        throw new Error('服务终端已退出，请检查启动命令和输出');
      }
    };
    let detail: string;
    let verification: Task['verification'] = null;
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
      let ready = false;
      for (const ms of [0, 300, 600, 1000, 2000, 3000, 4000, 5000]) {
        await delay(ms, undefined, { signal: deadline });
        await checkService();
        let response;
        try {
          response = await fetch(url, {
            redirect: 'manual', signal: AbortSignal.any([deadline, AbortSignal.timeout(2000)]),
          });
        } catch {
          continue;
        }
        await response.body?.cancel();
        if (!response.ok) throw new Error('HTTP ' + response.status + '，请检查服务和验证路径');
        ready = true;
        break;
      }
      if (!ready) throw new Error('本机服务未就绪，请检查服务终端和端口');
      await checkService();
      const page = await this.browser.openTask(url, task.workspace_id, task.id, signal);
      await checkService();
      if (page.ready_state !== 'complete' || !page.http_status || page.http_status < 200 || page.http_status >= 300
          || !page.url.startsWith('http://127.0.0.1:' + task.port + '/')) {
        throw new Error('浏览器页面未加载完成或已离开本机服务');
      }
      detail = '页面已加载，请验收功能';
      verification = { ...page, http_status: page.http_status };
    } catch (error) {
      detail = message(error, '浏览器验证超时').slice(0, 200);
    }
    await this.queue.run(async () => {
      if (signal.aborted) return;
      this.checks.delete(task.id);
      task.state = verification ? 'review' : 'failed';
      task.detail = detail;
      task.verification = verification;
      await this.save();
      await this.service.call('notify', {
        title: task.title, message: detail, terminal_id: task.terminal_id, state: verification ? 'done' : 'failed',
      });
    });
  }

  async tick() {
    return this.queue.run(async () => {
      const state = await this.state();
      let changed = false;
      for (const task of this.tasks) {
        if (!['running', 'waiting'].includes(task.state)) continue;
        const term = terminal(state, task);
        let status = term?.state ?? 'closed';
        // A process can report terminal states before its actual exit code arrives.
        if (task.mode === 'batch' && (status === 'done'
            || (term?.alive && ['failed', 'closed', 'paused', 'exited'].includes(status)))) continue;
        if (status === this.observed.get(task.id)) continue;
        this.observed.set(task.id, status);
        changed = true;
        if (status === 'exited') {
          const code = term?.exitstatus;
          if (code === 0 && task.mode === 'batch') status = 'done';
          else if (code != null && code !== 0) {
            task.state = 'failed';
            task.detail = 'Agent 退出码 ' + code;
            continue;
          } else status = 'paused';
        }
        if (['blocked', 'waiting', 'approval'].includes(status)) {
          task.state = 'waiting';
          task.detail = term?.state_detail || '等待输入或授权';
        } else if (['closed', 'paused'].includes(status)) {
          task.state = 'paused';
          task.detail = '终端已关闭或退出，请核实进度';
        } else if (status === 'failed') {
          task.state = 'failed';
          task.detail = term?.state_detail || 'Agent 异常';
        } else if (status === 'done') {
          if (this.armed.delete(task.id)) {
            task.state = 'checking';
            task.detail = '正在准备自动验证';
            try {
              await worktree(task);
              if (!terminal(await this.state(), task)) {
                task.state = 'paused';
                task.detail = '任务终端已关闭，已取消自动启动';
              } else await this.check(task, true);
            } catch (e) {
              task.state = 'failed';
              task.detail = message(e);
            }
          } else {
            task.state = 'review';
            task.detail = 'Agent 已报告完成，请审阅';
          }
        } else if (status === 'working') {
          task.state = 'running';
          task.detail = term?.state_detail ?? '';
        }
      }
      if (changed) await this.persist();
    });
  }

  private async action(task: Task, action: string, data: Fields) {
    if (this.checks.has(task.id) && !['open', 'stop'].includes(action)) throw new Error('验证尚未完成');
    // The terminal can exit just before tick() processes the result. Keep monitoring
    // until then, even if the terminal snapshot already reports alive=false.
    if (task.mode === 'batch' && !['open', 'stop'].includes(action)
        && (['running', 'waiting'].includes(task.state) || terminal(await this.state(), task)?.alive)) {
      throw new Error('请等待单次执行结束并读取退出码后再操作');
    }
    if (action === 'open') {
      await this.attach(task);
    } else if (action === 'stop') {
      this.checks.get(task.id)?.abort();
      this.checks.delete(task.id);
      this.armed.delete(task.id);
      await this.service.call('stop', { task });
      if (task.state !== 'accepted') task.state = 'paused';
      task.detail = '任务进程已停止';
    } else if (action === 'finish') {
      if (data.confirm !== task.branch) throw new Error('请确认要收尾的分支');
      const state = await this.state();
      if (terminal(state, task)?.alive || terminal(state, task, true)?.alive) throw new Error('请先停止任务进程');
      const ws = state.workspaces.find(item => item.id === task.workspace_id);
      if (ws && (ws.task_id !== task.id || hasOtherTabs(ws.layout, task))) {
        throw new Error('工作区中还有其他终端，请核对后再收尾');
      }
      await finish(task);
      await this.service.call('finish', { task });
      task.state = 'archived';
      task.detail = '工作树已移除，分支和提交已保留';
    } else if (action === 'state') {
      const status = data.state;
      if (status !== 'running' && status !== 'waiting' && status !== 'review'
          && status !== 'accepted' && status !== 'failed') throw new Error('无效状态');
      const term = terminal(await this.state(), task);
      if ((status === 'running' || (task.mode === 'batch' && status === 'waiting')) && !term?.alive) {
        throw new Error('请先启动任务');
      }
      task.state = status;
      task.detail = '手动标记';
      this.observed.set(task.id, term?.state ?? 'closed');
    } else if (action === 'start' || action === 'review' || action === 'verify') {
      if (action !== 'verify') checkLaunch(task.agent, task.mode, data);
      await worktree(task);
      if (action === 'verify') await this.check(task, data.start === true);
      else if (action === 'start') await this.attach(task, agentArgv(agentCommands(), task));
      else {
        const review = text(data.text, 3000);
        if (task.agent === 'manual') throw new Error('不能向本机 Shell 发送审阅意见');
        if (task.mode === 'batch') {
          if (data.restart !== true) throw new Error('请确认重新启动 Agent 修改');
          await this.attach(task, agentArgv(agentCommands(), task, review));
        } else {
          const term = terminal(await this.state(), task);
          if (!term?.alive) throw new Error('请先启动 Agent');
          const input = '审阅意见，请修改并复测：' + review.replace(/\r\n|[\r\n\u2028\u2029]/g, ' ') + '\r';
          await this.service.call('input', { terminal_id: term.id, data: input });
          this.markRunning(task);
          task.detail = '意见已写入终端，请检查 Agent 回复';
          this.observed.set(task.id, 'working');
        }
      }
    } else throw new Error('未知任务操作');
    return { task: present(task, await this.state()) };
  }

  async handle(request: RequestData, id?: string, action?: string) {
    if (this.corrupt) throw new HttpError(500, '任务记录损坏，已停止写入，请检查 tasks.json');
    if (request.method === 'GET' && !id) {
      const commands = agentCommands();
      const state = await this.state();
      return {
        tasks: this.tasks.map(task => present(task, state)), git: !!which('git'), gh: !!which('gh'),
        agents: Object.entries(labels).filter(([name]) => commands[name as Agent])
          .map(([name, label]) => ({ name, label, available: true })),
      };
    }
    if (request.method !== 'POST') throw new HttpError(405, '请求方法错误');
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new HttpError(415, '请发送 JSON');
    }
    const data = request.body;
    if (!isObject(data)) throw new Error('请求格式错误');
    return this.queue.run(async () => {
      let result;
      if (id && action) {
        const task = this.tasks.find(item => item.id === id);
        if (!task) throw new HttpError(404, '任务不存在');
        if (task.state === 'archived') throw new Error('工作树已收尾');
        if (action === 'diff') return changes(task);
        if (action === 'pr') return pullRequests(task);
        result = await this.action(task, action, data);
      } else result = await this.create(data);
      await this.persist();
      return result;
    });
  }
}
