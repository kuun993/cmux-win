import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Tasks } from './tasks.ts';
import { agentCommands, serviceArgv, teamCommands } from './task-commands.ts';
import type { Service } from './types.ts';
import type { Snapshot, Task } from '../frontend/tasks/api.ts';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test',
    '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
  { cwd, encoding: 'utf8' }).trim();
}

interface Term {
  id: string;
  workspace_id: string;
  alive: boolean;
  kind: string;
  state: string;
  exitstatus?: number;
  spec: { role: string; task_id: string };
}

async function fixture(t: TestContext) {
  const folder = await mkdtemp(path.join(tmpdir(), 'cmux-tasks-'));
  const repo = path.join(folder, '项目 源');
  await mkdir(repo);
  git(repo, 'init', '-q', '-b', 'main');
  await writeFile(path.join(repo, 'index.txt'), 'baseline\n');
  await writeFile(path.join(repo, '.gitignore'), 'private/\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'initial');
  await writeFile(path.join(repo, 'index.txt'), 'unrelated\n');
  const oldCodex = process.env.CMUX_WIN_CODEX_JS;
  const codex = path.join(folder, 'agent.js');
  await writeFile(codex, '');
  process.env.CMUX_WIN_CODEX_JS = codex;
  const terminals: Record<string, Term> = {};
  const argv: Record<string, string[]> = {};
  const inputs: { terminal_id: string; data: string }[] = [];
  const checks: string[] = [];
  const notices: string[] = [];
  const serviceStarts: Task['state'][] = [];
  const service: Service = {
    dataDir: folder, port: 8001,
    async call(method, body) {
      switch (method) {
        case 'state': return { terminals, workspaces: [] };
        case 'broadcast': return;
        case 'notify': notices.push(body.state); return;
        case 'input':
          inputs.push(body);
          terminals[body.terminal_id].state = 'working';
          return;
        case 'launch': case 'attach': {
          const task = body.task as Task;
          const role = body.service ? 'service' : 'agent';
          const id = role + '-' + task.id;
          const workspace_id = 'w-' + task.id;
          if (body.service && method === 'launch') serviceStarts.push(task.state);
          if (method === 'launch' && terminals[id]?.alive) throw new Error('终端已在运行');
          if (method === 'launch') argv[id] = body.argv;
          if (!terminals[id] || method === 'launch') {
            terminals[id] = {
              id, workspace_id, alive: method === 'launch', kind: 'task',
              state: method === 'launch' ? 'idle' : 'paused', spec: { role, task_id: task.id },
            };
          }
          return { workspace_id, terminal_id: id };
        }
        case 'stop': case 'finish':
          for (const term of Object.values(terminals)) {
            if (term.spec.task_id !== body.task.id) continue;
            term.alive = false;
            term.state = 'paused';
            if (method === 'finish') delete terminals[term.id];
          }
          return;
        default: throw new Error('Unexpected RPC: ' + method);
      }
    },
  };
  const browser = {
    async openTask(url: string) {
      checks.push(url);
      return { url, title: 'Works', http_status: 200, ready_state: 'complete', surface: 'surface:1' };
    },
  };
  const manager = new Tasks(service, browser);
  t.after(async () => {
    manager.shutdown();
    if (oldCodex === undefined) delete process.env.CMUX_WIN_CODEX_JS;
    else process.env.CMUX_WIN_CODEX_JS = oldCodex;
    await rm(folder, { recursive: true, force: true });
  });
  const input = { method: 'POST', path: '/api/tasks', headers: { 'content-type': 'application/json' }, body: {} };
  const prompt = '--option "字" & more\nsecond line';
  function create(extra = {}) {
    const body = { repo, prompt, jobs: [{ agent: 'codex' }], ...extra };
    return manager.handle({ ...input, body }) as Promise<{ tasks: Task[] }>;
  }
  function call(id: string, action: string, body = {}) {
    return manager.handle({ ...input, body }, id, action) as Promise<{ task: Task }>;
  }
  function snapshot(source = manager) {
    return source.handle({ ...input, method: 'GET' }) as Promise<Snapshot>;
  }
  async function list(source = manager) {
    return (await snapshot(source)).tasks;
  }
  return {
    folder, repo, manager, list, snapshot, create, call, prompt, argv, terminals, inputs, service, browser, checks, notices, serviceStarts,
  };
}

function setTestPath(t: TestContext, folder: string, keepSystemPath = false) {
  const old = process.env.PATH;
  process.env.PATH = keepSystemPath && old ? folder + path.delimiter + old : folder;
  t.after(() => {
    if (old === undefined) delete process.env.PATH;
    else process.env.PATH = old;
  });
}

const binary = (name: string) => process.platform === 'win32'
  ? name + (process.env.PATHEXT?.split(';').find(ext => ext.toLowerCase() === '.exe') ?? '.EXE') : name;

test('development and team pickers share detected CLIs and only development offers a shell', async t => {
  const { folder, snapshot, create } = await fixture(t);
  setTestPath(t, folder);
  const shell = process.platform === 'win32' ? 'cmd.exe' : 'sh';
  await writeFile(path.join(folder, shell), '', { mode: 0o755 });
  assert.deepEqual((await snapshot()).agents.map(agent => agent.name), ['codex', 'manual']);
  await assert.rejects(create({ jobs: [{ agent: 'kimi' }], mode: 'batch', allowKimiAuto: true }), /Agent 不可用/);
  for (const name of ['kimi', 'claude', 'gemini']) {
    await writeFile(path.join(folder, binary(name)), '', { mode: 0o755 });
  }
  const { manual, ...agents } = agentCommands();
  assert.deepEqual(manual, [path.join(folder, shell)]);
  assert.deepEqual(agents, teamCommands());
  assert.deepEqual((await snapshot()).agents.map(agent => agent.name), ['codex', 'kimi', 'claude', 'gemini', 'manual']);
});

test('Windows npm wrappers resolve known native and JS entries without launching a batch file', async t => {
  const folder = await mkdtemp(path.join(tmpdir(), 'cmux-npm-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  for (const name of ['kimi', 'claude', 'gemini']) {
    await writeFile(path.join(folder, name + '.CMD'), '', { mode: 0o755 });
  }
  async function install(entry: string) {
    const file = path.join(folder, 'node_modules', entry);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '', { mode: 0o755 });
    return file;
  }
  t.mock.property(process, 'env', { ...process.env, PATH: folder, PATHEXT: '.EXE;.CMD' });
  t.mock.property(process, 'platform', 'win32');
  assert.equal(teamCommands().kimi, undefined);
  const kimi = await install('@moonshot-ai/kimi-code/dist/main.mjs');
  const claude = await install('@anthropic-ai/claude-code/cli.js');
  const gemini = await install('@google/gemini-cli/dist/index.js');
  assert.deepEqual(teamCommands().kimi, [process.execPath, kimi]);
  assert.deepEqual(teamCommands().claude, [process.execPath, claude]);
  assert.deepEqual(teamCommands().gemini, [process.execPath, gemini]);
  const native = await install('@anthropic-ai/claude-code/bin/claude.exe');
  const bundle = await install('@google/gemini-cli/bundle/gemini.js');
  assert.deepEqual(teamCommands().claude, [native]);
  assert.deepEqual(teamCommands().gemini, [process.execPath, bundle]);
});

test('Kimi requires one-shot mode and fresh consent for creation, restart and feedback', async t => {
  const { folder, create, call, repo, argv, prompt, service, browser, list } = await fixture(t);
  const kimi = path.join(folder, binary('kimi'));
  await writeFile(kimi, '', { mode: 0o755 });
  setTestPath(t, folder, true);
  const jobs = [{ agent: 'codex' }, { agent: 'kimi' }];
  const consent = { allowKimiAuto: true };
  await assert.rejects(create({ jobs, ...consent }), /单次执行/);
  await assert.rejects(create({ jobs, mode: 'batch', allowKimiAuto: 'true' }), { status: 403 });
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);

  const [task] = (await create({ jobs: [{ agent: 'kimi' }], mode: 'batch', ...consent })).tasks;
  const args = argv[task.terminal_id!];
  assert.deepEqual(args, [kimi, '-p', '开发任务（服务端口 PORT=' + task.port + '）\n' + prompt]);
  assert.ok(!(await readFile(path.join(folder, 'tasks.json'), 'utf8')).includes('allowKimiAuto'));
  await call(task.id, 'stop');
  await assert.rejects(call(task.id, 'start'), { status: 403 });
  await call(task.id, 'start', consent);
  await call(task.id, 'stop');
  const feedback = { restart: true, text: '检查 "输出" & 复测' };
  await assert.rejects(call(task.id, 'review', feedback), { status: 403 });
  await call(task.id, 'review', { ...feedback, ...consent });
  assert.deepEqual(argv[task.terminal_id!], [kimi, '-p', args[2] + '\n请结合当前工作树按审阅意见修改：\n' + feedback.text]);

  await rm(kimi);
  process.env.PATH = folder;
  const restored = new Tasks(service, browser);
  t.after(() => restored.shutdown());
  const [previous] = await list(restored);
  assert.equal(previous.agent, 'kimi');
  assert.equal(previous.state, 'paused');
});

test('task validation happens before worktree creation and command tokens stay separate', async t => {
  const { create, repo } = await fixture(t);
  for (const data of [{ jobs: [{ agent: 'codex' }, { agent: 'missing' }] }, { route: '//host/path' },
    { jobs: [] }, { auto: true }, { prompt: '\0' }, { mode: 'batch', jobs: [{ agent: 'manual' }] }]) {
    await assert.rejects(create(data));
  }
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);
  assert.deepEqual(serviceArgv('git "one two" \'three four\' "" --port={port} && echo', 1234).slice(1),
    ['one two', 'three four', '', '--port=1234', '&&', 'echo']);
  assert.throws(() => serviceArgv('git "oops', 1234));
});

test('parallel tasks keep prompts, ports and terminal input isolated and never relaunch on restore', async t => {
  const { create, argv, prompt, manager, call, list, service, browser, terminals, inputs, repo } = await fixture(t);
  const [first, second] = (await create({ jobs: [{ agent: 'codex' }, { agent: 'codex', prompt: 'other' }] })).tasks;
  for (const key of ['port', 'path', 'branch', 'terminal_id', 'workspace_id'] as const) assert.notEqual(first[key], second[key]);
  assert.equal(git(first.path, 'branch', '--show-current'), first.branch);
  assert.equal((await readFile(path.join(first.path, 'index.txt'), 'utf8')).trim(), 'baseline');
  assert.ok(argv[first.terminal_id!].at(-1)?.endsWith(prompt));
  assert.ok(!argv[first.terminal_id!].at(-1)?.startsWith('-'));
  assert.ok(argv[second.terminal_id!].at(-1)?.endsWith('other'));
  const restored = new Tasks(service, browser);
  t.after(() => restored.shutdown());
  assert.ok((await list(restored)).every(task => task.state === 'paused'));
  await assert.rejects(call(first.id, 'review', { text: 'bad\x1b[201~\r' }));
  await assert.rejects(call(first.id, 'start'));
  const term = terminals[first.terminal_id!];
  term.state = 'done';
  await manager.tick();
  await call(first.id, 'review', { text: '改一处\n请复测' });
  assert.deepEqual(inputs, [{ terminal_id: first.terminal_id, data: '审阅意见，请修改并复测：改一处 请复测\r' }]);
  term.state = 'done';
  await manager.tick();
  assert.equal((await list()).find(task => task.id === first.id)?.state, 'review');
  delete terminals[first.terminal_id!];
  assert.equal((await call(first.id, 'open')).task.alive, false);
  assert.equal((await call(first.id, 'start')).task.alive, true);
  assert.equal(await readFile(path.join(repo, 'index.txt'), 'utf8'), 'unrelated\n');
});

test('manual diff and conservative cleanup preserve unrelated edits, ignored files and committed branches', async t => {
  const { repo, create, call, manager, folder } = await fixture(t);
  const [task] = (await create({ jobs: [{ agent: 'manual' }] })).tasks;
  const confirm = { confirm: task.branch };
  const dir = task.path;
  await assert.rejects(call(task.id, 'review', { text: 'no shell input' }));
  await assert.rejects(call(task.id, 'finish', confirm));
  await call(task.id, 'stop');
  await assert.rejects(call(task.id, 'finish', { confirm: 'wrong' }));
  await writeFile(path.join(dir, 'index.txt'), 'delta\n');
  await writeFile(path.join(dir, '新文件'), 'untracked file content');
  const response = await manager.handle({
    method: 'POST', path: '', headers: { 'content-type': 'application/json' }, body: {},
  }, task.id, 'diff');
  assert.ok('diff' in response && response.diff.includes('+delta') && response.changes.includes('新文件'));
  assert.ok(!JSON.stringify(response).includes('untracked file content'));
  assert.ok(!(await readFile(path.join(folder, 'tasks.json'), 'utf8')).includes('delta'));
  await assert.rejects(call(task.id, 'finish', confirm));
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'done');
  await mkdir(path.join(dir, 'private'));
  await writeFile(path.join(dir, 'private', 'important'), 'retain');
  await assert.rejects(call(task.id, 'finish', confirm));
  await rm(path.join(dir, 'private'), { recursive: true });
  git(dir, 'switch', '-qc', 'foreign');
  await assert.rejects(call(task.id, 'finish', confirm));
  git(dir, 'switch', '-q', task.branch);
  assert.equal((await call(task.id, 'finish', confirm)).task.state, 'archived');
  assert.equal(git(repo, 'show', task.branch + ':index.txt'), 'delta');
  assert.equal(await readFile(path.join(repo, 'index.txt'), 'utf8'), 'unrelated\n');
});

test('manual actions cannot hide a batch failure while its exit code is pending', async t => {
  const { create, call, manager, terminals, list } = await fixture(t);
  manager.shutdown(); // Drive the monitor explicitly to exercise the interval between ticks.
  const [task] = (await create({ mode: 'batch', service: 'git --version' })).tasks;
  const agent = terminals[task.terminal_id!];
  agent.state = 'waiting';
  await manager.tick();
  assert.equal((await list())[0].state, 'waiting');
  for (const start of [true, false]) {
    await assert.rejects(call(task.id, 'verify', { start }), /单次执行/);
  }
  for (const state of ['review', 'accepted', 'failed']) {
    await assert.rejects(call(task.id, 'state', { state }), /单次执行/);
  }
  assert.equal(Object.keys(terminals).length, 1);
  agent.state = 'exited';
  await manager.tick();
  assert.equal((await list())[0].state, 'waiting');
  Object.assign(agent, { alive: false, state: 'exited', exitstatus: 7 });
  // Even after the process exits there is a gap before the next monitor tick.
  await assert.rejects(call(task.id, 'verify', { start: true }), /单次执行/);
  await assert.rejects(call(task.id, 'state', { state: 'accepted' }), /单次执行/);
  await manager.tick();
  const [failed] = await list();
  assert.equal(failed.state, 'failed');
  assert.match(failed.detail, /退出码 7/);
  assert.equal(failed.verification, null);
  await assert.rejects(call(task.id, 'state', { state: 'waiting' }), /请先启动任务/);
});

test('only successful batch exit starts a service and requires both HTTP and browser checks', async t => {
  const { create, checks, notices, manager, list, terminals } = await fixture(t);
  const [task, failed] = (await create({
    mode: 'batch', auto: true, service: 'git --version', route: '/health',
    jobs: [{ agent: 'codex' }, { agent: 'codex' }],
  })).tasks;
  const agent = terminals[task.terminal_id!];
  agent.state = 'done';
  Object.assign(terminals[failed.terminal_id!], { alive: false, state: 'exited', exitstatus: 1 });
  await manager.tick();
  assert.equal(Object.keys(terminals).length, 2);
  assert.equal((await list()).find(item => item.id === failed.id)?.state, 'failed');
  Object.assign(agent, { state: 'exited', exitstatus: 0, alive: false });
  await manager.tick();
  assert.equal(Object.keys(terminals).length, 3);
  const http = createServer((request, response) => {
    response.writeHead(request.url === '/health' ? 200 : 404).end('ok');
  }).listen(task.port, '127.0.0.1');
  t.after(() => { http.close(); });
  await once(http, 'listening');
  for (let i = 0; i < 100 && !notices.length; i++) await delay(50);
  assert.deepEqual(checks, [task.url]);
  assert.deepEqual(notices, ['done']);
  assert.equal((await list()).find(row => row.id === task.id)?.verification?.title, 'Works');
});

test('a new batch cannot automatically validate against a service from the previous run', async t => {
  const { create, call, manager, list, terminals, checks, serviceStarts } = await fixture(t);
  const [task] = (await create({ mode: 'batch', auto: true, service: 'git --version' })).tasks;
  const http = createServer((_req, res) => res.end('version 1'));
  t.after(() => { http.close(); });
  async function complete() {
    Object.assign(terminals[task.terminal_id!], { alive: false, state: 'exited', exitstatus: 0 });
    await manager.tick();
    if (!http.listening) {
      http.listen(task.port, '127.0.0.1');
      await once(http, 'listening');
    }
    for (let i = 0; i < 100 && (await list())[0].state === 'checking'; i++) await delay(40);
    return (await list())[0];
  }
  const first = await complete();
  assert.equal(first.state, 'review');
  const server = terminals[first.service_id!];
  await call(task.id, 'review', { restart: true, text: 'version 2' });
  const next = await complete();
  assert.deepEqual(serviceStarts, ['checking']);
  assert.equal(next.verification, null);
  assert.match(next.detail, /服务仍在运行/);
  assert.deepEqual(checks, [task.url]);
  assert.equal(terminals[first.service_id!], server);
  assert.equal(server.alive, true);
  await call(task.id, 'verify', { start: false });
  for (let i = 0; i < 100 && (await list())[0].state === 'checking'; i++) await delay(40);
  assert.deepEqual(checks, [task.url, task.url]);
});

test('corrupt tasks file remains untouched', async t => {
  const { folder, service, browser, list } = await fixture(t);
  const file = path.join(folder, 'tasks.json');
  await writeFile(file, '[{}]');
  const restored = new Tasks(service, browser);
  t.after(() => restored.shutdown());
  await assert.rejects(list(restored), /任务记录损坏/);
  assert.equal(await readFile(file, 'utf8'), '[{}]');
});
