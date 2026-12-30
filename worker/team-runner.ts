// One process per turn. Only an explicitly selected provider receives its prompt.
// Never replay keystrokes into a shell, parse a terminal screen or grant approval.
import {spawn} from 'node:child_process';
import {homedir} from 'node:os';
import {labels, teamCommands, type CliAgent} from './task-commands.ts';
import {batchInvocation, parseBatchReply} from './team-adapters.ts';
import type {Service} from './types.ts';

import {conversation, isKimi, type Target} from './team-protocol.ts';
export type {Target} from './team-protocol.ts';
export interface Reply { text:string; session?:string }
export type Execute = (target: Target, prompt:string, signal:AbortSignal, session?:string) => Promise<Reply>;

export async function targets(service: Service): Promise<Target[]> {
  const commands = teamCommands();
  const list: Target[] = [];
  for (const agent of Object.keys(commands) as CliAgent[]) {
    if (commands[agent]) list.push({key:agent,agent,name:labels[agent],directory:''});
  }
  if (commands.codex) {
    for (const p of await service.call('team-profiles')) {
      if (!p.remote_host) continue;
      list.push({key:'remote:'+p.id, agent:'codex', name:p.name,directory:p.default_remote_cwd || '',
        remote:{profile_id:p.id,binding:[p.remote_host,p.remote_port,p.remote_ingress_host,p.tls]}});
    }
  }
  if (!list.length) return list;
  const sessions:Target[] = [];
  const busy = new Set<string>();
  for (const row of await service.call('team-sessions')) {
    const key = row.agent === 'remote' ? 'remote:'+row.profile : row.agent;
    const base = list.find(t=>t.key===key);
    if (!base || (base.remote && JSON.stringify(row.binding)!==JSON.stringify(base.remote.binding))) continue;
    const id = row.session || '';
    const target:Target = {...base, key:'session:'+row.terminal+':'+key+':'+id, directory:row.directory || '',
      existing:{id, workspace:row.workspace || '', title:row.title,
        unavailable:row.busy?'busy':!id?'no-id':undefined}};
    sessions.push(target);
    const identity = conversation(target);
    if (row.busy && identity) busy.add(identity);
  }
  // Another tab for the same thread can still be running.
  for (const target of sessions) {
    const identity = conversation(target);
    if (identity && busy.has(identity)) target.existing!.unavailable = 'busy';
  }
  return list.concat(sessions.sort((a,b)=>a.existing!.workspace.localeCompare(b.existing!.workspace)
    || a.existing!.title.localeCompare(b.existing!.title) || a.key.localeCompare(b.key)));
}

export function parseReply(stdout: string, kimi: boolean): Reply {
  let text = '', session: string | undefined;
  let completed = false;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (kimi) {
      if (event?.role === 'assistant' && !event.tool_calls?.length && typeof event.content === 'string') {
        text = event.content;
      }
      if (event?.role === 'meta' && event.type === 'session.resume_hint') session = event.session_id;
    } else {
      if (event?.type === 'thread.started') session = event.thread_id;
      if (event?.type === 'item.completed' && event.item?.type === 'agent_message') text = event.item.text;
      if (event?.type === 'turn.completed') completed = true;
      if (event?.type === 'turn.failed') throw new Error('Codex turn failed');
    }
  }
  if ((!kimi && !completed) || typeof text !== 'string' || !text.trim()) throw new Error('No final reply');
  if (typeof session !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(session)) session = undefined;
  if (text.length > 64000) throw new Error('Reply exceeds 64000 characters');
  return {text:text.trim(),session};
}

function execute(agent:CliAgent, argv:string[], cwd:string, env:NodeJS.ProcessEnv, input:string, signal:AbortSignal) {
  signal.throwIfAborted();
  return new Promise<string>((resolve,reject) => {
    const child = spawn(argv[0],argv.slice(1),{cwd,env,windowsHide:true,stdio:['pipe','pipe','ignore']});
    let bytes = 0;
    const chunks:Buffer[] = [];
    const stop = () => child.kill();
    signal.addEventListener('abort',stop,{once:true});
    child.stdout.on('data',(chunk:Buffer) => {
      bytes += chunk.length;
      if (bytes <= 8*1024*1024) chunks.push(chunk);
      else child.kill();
    });
    child.stdin.on('error', () => {}); // CLI may reject the request before reading stdin.
    child.stdin.end(input);
    child.on('error', () => reject(new Error(labels[agent]+' 启动失败，请检查安装和工作目录')));
    child.on('close',code => {
      signal.removeEventListener('abort',stop);
      if (signal.aborted) reject(new Error('Stopped or timed out'));
      else if (bytes > 8*1024*1024) reject(new Error('CLI output exceeds 8 MiB'));
      else if (agent==='gemini' && code===55) reject(new Error('请先在 Gemini CLI 中检查该项目的信任设置'));
      else if (code !== 0) reject(new Error(labels[agent]+' 退出码 '+code+'，请检查登录状态、目录权限和会话是否可用'));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

export function runner(service: Service): Execute {
  return async (target, prompt, signal, session) => {
    const kimi = isKimi(target);
    if (target.existing) {
      // Re-read immediately before *each* turn, including after a manual review.
      const live = (await targets(service)).find(t=>t.key===target.key);
      if (!live?.existing || live.agent!==target.agent || live.existing.unavailable || !session || live.existing.id!==session ||
          live.directory!==(target.existing.originalDirectory ?? target.directory) ||
          JSON.stringify(live.remote)!==JSON.stringify(target.remote)) {
        throw new Error('已有会话已关闭、切换或正在使用，已停止续接');
      }
    }
    const command = teamCommands()[target.agent];
    if (!command) throw new Error(labels[target.agent]+' 已不可用，请刷新并重新选择');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^CMUX_WIN_(TERMINAL_ID|GENERATION|CODEX_ROUTE|EXE)$|^CODEX_THREAD_ID$/i.test(key)));
    const limit = AbortSignal.any([signal,AbortSignal.timeout(30*60*1000)]);
    if (target.agent==='claude' || target.agent==='gemini') {
      const {args,input} = batchInvocation(target.agent,prompt,session);
      const stdout = await execute(target.agent,[...command,...args],target.directory,env,input,limit);
      return parseBatchReply(stdout,target.agent);
    }
    const route = target.remote && await service.call('team-route',{...target.remote,cwd:target.directory});
    try {
      const args = kimi ? ['--output-format','stream-json',...(session ? ['--session',session] : []),'-p',prompt]
        : ['exec','--json'];
      if (!kimi) {
        if (route) {
          env.CMUX_WIN_CODEX_ROUTE = route.route;
          args.push('--remote','ws://127.0.0.1:'+route.port,'--remote-auth-token-env','CMUX_WIN_CODEX_ROUTE');
        }
        if (session) args.push('resume',session);
        args.push('-');
      }
      const stdout = await execute(target.agent,[...command,...args],route ? homedir() : target.directory,
        env,kimi ? '' : prompt,limit);
      return parseReply(stdout,kimi);
    } finally {
      if (route) await service.call('team-route',{release:route.lease});
    }
  };
}
