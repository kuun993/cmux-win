import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { once } from 'node:events';
import { homedir } from 'node:os';
import path from 'node:path';
import { labels, type Agent, type CliAgent } from './task-agents.ts';
export { labels, type Agent, type CliAgent };

const batch = { codex: 'exec', kimi: '-p', claude: '-p', gemini: '-p' };
const codexScript = '@openai/codex/bin/codex.js';
const npmEntries: Record<string, string[]> = {
  codex: [codexScript],
  kimi: ['@moonshot-ai/kimi-code/dist/main.mjs'],
  claude: ['@anthropic-ai/claude-code/bin/claude.exe', '@anthropic-ai/claude-code/cli.js'],
  gemini: ['@google/gemini-cli/bundle/gemini.js', '@google/gemini-cli/dist/index.js'],
  npm: ['npm/bin/npm-cli.js'],
};
type Commands = Record<Agent, string[] | undefined>;
interface Tree {
  id: string;
  branch: string;
  path: string;
  repo: string;
  base: string;
}

function isFile(file: string) {
  return statSync(file, { throwIfNoEntry: false })?.isFile();
}

export function which(name: string) {
  const folders = path.basename(name) === name ? (process.env.PATH ?? '').split(path.delimiter) : ['.'];
  const extensions = process.platform === 'win32' && !path.extname(name)
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';') : [''];
  for (const folder of folders) {
    if (!folder) continue;
    for (const ext of extensions) {
      const file = path.resolve(folder.replace(/^"|"$/g, ''), name + ext);
      try {
        accessSync(file, constants.X_OK);
        if (isFile(file)) return file;
      } catch {
        // Missing or not executable. Try the next PATH entry.
      }
    }
  }
}

// Never route prompt text through a Windows batch file or command interpreter.
function executable(name: string) {
  const file = which(name);
  if (!file) return;
  if (!/\.(bat|cmd|ps1)$/i.test(file)) return [file];
  if (!Object.hasOwn(npmEntries, name)) return;
  for (const entry of npmEntries[name]) {
    const target = path.join(path.dirname(file), 'node_modules', entry);
    if (entry.endsWith('.exe')) {
      if (which(target)) return [target];
    } else if (isFile(target)) return [process.execPath, target];
  }
}

function codex() {
  const override = process.env.CMUX_WIN_CODEX_JS;
  const native = !override && which('codex.exe');
  if (native) return [native];
  const node = process.env.CMUX_WIN_NODE || which('node') || process.execPath;
  const home = homedir();
  const candidates = [
    override,
    path.join(path.dirname(node), 'node_modules', codexScript),
    ...['AppData/Local/Programs/Codex', 'AppData/Roaming/npm', '.npm-global/lib']
      .map(folder => path.join(home, folder, 'node_modules', codexScript)),
  ];
  const script = candidates.find(file => file && isFile(file));
  if (script && !/\.(bat|cmd|ps1)$/i.test(node)) return [node, path.resolve(script)];
  return executable('codex');
}

export function teamCommands(): Record<CliAgent, string[] | undefined> {
  return {
    codex: codex(), kimi: executable('kimi'), claude: executable('claude'), gemini: executable('gemini'),
  };
}

export function agentCommands(): Commands {
  return {
    ...teamCommands(),
    manual: executable(process.platform === 'win32' ? 'cmd.exe' : 'sh'),
  };
}

export function text(value: unknown, limit = 6000) {
  if (typeof value !== 'string' || /[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f]/.test(value)) {
    throw new Error('输入包含无效控制字符');
  }
  if (!value.trim() || Array.from(value).length > limit) throw new Error('请输入 1 至 ' + limit + ' 个字符');
  return value.trim();
}

// Split the previous POSIX-style command field into argv, with no shell expansion.
function argumentsOf(command: string) {
  const args: string[] = [];
  let quote = '', arg = '', started = false;
  for (let index = 0; index < command.length; index++) {
    const ch = command[index];
    if (!quote && /[ \t\n\r]/.test(ch)) {
      if (started) args.push(arg);
      started = false;
      arg = '';
      continue;
    }
    started = true;
    if (ch === quote) quote = '';
    else if (!quote && (ch === '"' || ch === "'")) quote = ch;
    else if (ch === '\\' && quote !== "'") {
      const next = command[++index];
      if (!next) throw new Error('服务命令转义不完整');
      if (quote && next !== '"' && next !== '\\') arg += '\\';
      arg += next;
    } else arg += ch;
  }
  if (quote) throw new Error('服务命令引号未闭合');
  if (started) args.push(arg);
  return args;
}

export function serviceArgv(command: string, port: number) {
  const [name, ...args] = argumentsOf(text(command, 1000));
  const argv = name && executable(name);
  if (!argv) throw new Error('找不到服务程序，请使用 PATH 中的可执行文件或 npm');
  return [...argv, ...args.map(arg => arg.replaceAll('{port}', String(port)))];
}

export function agentArgv(commands: Commands,
  task: { agent: Agent; mode: string; port: number; prompt: string }, review?: string) {
  const name = task.agent;
  const argv = commands[name];
  if (!argv) throw new Error(labels[name] + ' 不可用，请检查安装和 PATH');
  if (name === 'manual') return argv;
  const args = task.mode === 'batch' ? [batch[name]] : (name === 'gemini' ? ['-i'] : []);
  let prompt = '开发任务（服务端口 PORT=' + task.port + '）\n' + task.prompt;
  if (review) prompt += '\n请结合当前工作树按审阅意见修改：\n' + review;
  return [...argv, ...args, prompt];
}

async function run(cwd: string, program: 'git' | 'gh', args: string[]) {
  const binary = which(program);
  if (!binary || /\.(bat|cmd|ps1)$/i.test(binary)) throw new Error('未找到 ' + program);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, {
    GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_LFS_SKIP_SMUDGE: '1',
    GIT_NO_LAZY_FETCH: '1', GH_PROMPT_DISABLED: '1',
  });
  const child = spawn(binary, args, {
    cwd, env, timeout: 60_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Continue draining the pipes after reaching the display limit.
  const output: Buffer[] = [], errors: Buffer[] = [];
  let size = 0, errorSize = 0;
  const limit = 256_000;
  child.stdout.on('data', (chunk: Buffer) => {
    if (size < limit) output.push(chunk.subarray(0, limit - size));
    size += chunk.length;
  });
  child.stderr.on('data', (chunk: Buffer) => {
    if (errorSize < 500) errors.push(chunk.subarray(0, 500 - errorSize));
    errorSize += chunk.length;
  });
  if ((await once(child, 'close'))[0] !== 0) {
    if (program === 'gh') throw new Error('无法查询 PR，请检查 gh 登录状态和仓库远端');
    throw new Error(Buffer.concat(errors).toString().trim() || 'Git 操作失败');
  }
  return Buffer.concat(output).toString().replace(/\n+$/, '') + (size > limit ? '\n… 已截断' : '');
}

function git(cwd: string, ...args: string[]) {
  return run(cwd, 'git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', ...args,
  ]);
}

export async function repository(input: unknown) {
  const raw = text(input, 2048);
  if (/^[\\/]{2}/.test(raw) || !path.isAbsolute(raw)
      || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(raw))) {
    throw new Error('请选择本机 Git 仓库的绝对目录');
  }
  const repo = await realpath(await git(raw, 'rev-parse', '--show-toplevel'));
  return { repo, base: await git(repo, 'rev-parse', '--verify', 'HEAD^{commit}') };
}

export async function worktree(task: Tree) {
  const dir = task.path;
  if (dir !== path.join(path.dirname(task.repo), 'cmux-' + task.id)
      || !(await lstat(path.join(dir, '.git'))).isFile()
      || await realpath(dir) !== dir || (await repository(dir)).repo !== dir
      || await git(dir, 'branch', '--show-current') !== task.branch) {
    throw new Error('工作树或分支已改变，请先核对 Git 状态');
  }
  const common = async (root: string) => realpath(await git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  if (await common(dir) !== await common(task.repo)) throw new Error('工作树与原仓库不匹配');
  return dir;
}

export async function finish(task: Tree) {
  const dir = await worktree(task);
  if (await git(dir, 'status', '--porcelain', '--untracked-files=all', '--ignored=matching')) {
    throw new Error('仍有未提交、未跟踪或忽略的文件，请先处理或保留工作树');
  }
  // Keep the branch and never prune unrelated worktrees.
  await git(task.repo, 'worktree', 'remove', dir);
}

export async function addTree(task: Tree) {
  await git(task.repo, 'worktree', 'add', '-b', task.branch, task.path, task.base);
}

export async function changes(task: Tree) {
  const dir = await worktree(task);
  return {
    head: await git(dir, 'rev-parse', '--short', 'HEAD'),
    changes: await git(dir, 'status', '--short', '--branch', '--untracked-files=all'),
    commits: await git(dir, 'log', '-20', '--oneline', task.base + '..HEAD'),
    diff: await git(dir, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', task.base, '--'),
  };
}

export async function pullRequests(task: Tree) {
  const data = await run(await worktree(task), 'gh', [
    'pr', 'list', '--head', task.branch, '--state', 'all', '--limit', '5',
    '--json', 'number,title,url,state,isDraft,reviewDecision',
  ]);
  return { prs: JSON.parse(data) };
}
