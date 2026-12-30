import {t} from './i18n.ts';

// Version 1 is the existing local service protocol. Keep the wire names stable
// so that an open window can reconnect during a side-by-side upgrade.
export interface Workspace {
  id: string;
  name: string;
  task_id?: string;
  has_saved_command?: boolean;
  template_id?: string;
  layout: Layout | null;
}
export type Layout =
  | {type: 'leaf'; id: string; tabs: string[]; active: number}
  | {type: 'split'; dir: 'row' | 'col'; ratio: number; a: Layout; b: Layout};

export interface TerminalInfo {
  id: string;
  workspace_id: string;
  kind: 'shell' | 'custom' | 'ssh' | 'codex' | 'jupyter' | 'task';
  state: string;
  alive: boolean;
  activity_source?: 'terminal' | 'process' | 'program' | 'proxy';
  program?: string | null;
  tab_name?: string;
  cli_title?: string;
  recovery?: {cwd: string; observed: boolean; program: string; resume_command: string | null; has_session: boolean} | null;
  // Present on terminal socket init only. Older services replay without offsets.
  pty_backend?: 'conpty';
  output_stream?: string;
  buffer_start?: number;
  buffer_length?: number;
  replay_modes?: number[];
  replay_modes_off?: number[];
  replay_sizes?: [offset: number, cols: number, rows: number][];
  terminal_scrollback?: number;
  has_restored_output?: boolean;
  preview_urls?: string[];
  spec: {profile_id?: string; thread_id?: string; thread_empty?: boolean; jupyter_terminal?: string; task_id?: string; local_cwd?: string; shell_profile?: string};
}
interface Notice {
  id: string;
  program?: string | null;
  title: string;
  workspace_id: string | null;
  terminal_id: string | null;
}
export interface Snapshot {
  workspaces: Workspace[];
  terminals: Record<string, TerminalInfo>;
  notifications: Notice[];
  active_workspace: string | null;
}
export type StateEvent =
  | {type: 'wake'}
  | {type: 'config'; scrollback: number}
  | {type: 'state'; state: Snapshot}
  | {type: 'terminal'; terminal: TerminalInfo}
  | {type: 'notify'; notification: Notice}
  | {type: 'notifications'; notifications: Notice[]}
  | {type: 'active_workspace'; id: string};

export type TerminalInput = {type: 'input'; data: string} | {type: 'resize'; cols: number; rows: number};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function decode(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}
function layout(node: unknown, depth = 0): boolean {
  if (!record(node) || depth > 128) return false;
  if (node.type === 'leaf')
    return typeof node.id === 'string' && Array.isArray(node.tabs)
      && node.tabs.every(id => typeof id === 'string') && Number.isInteger(node.active);
  return node.type === 'split' && layout(node.a, depth + 1) && layout(node.b, depth + 1);
}
function validSnapshot(s: unknown): s is Snapshot {
  return record(s) && Array.isArray(s.workspaces) && s.workspaces.every(w =>
    record(w) && typeof w.id === 'string' && (w.layout === null || layout(w.layout)))
    && record(s.terminals) && Object.entries(s.terminals).every(([k, v]) => terminal(v) && k === v.id)
    && Array.isArray(s.notifications) && s.notifications.every(notice)
    && (s.active_workspace === null || typeof s.active_workspace === 'string');
}
function terminal(value: unknown): value is TerminalInfo {
  return record(value) && typeof value.id === 'string' && typeof value.state === 'string'
    && typeof value.workspace_id === 'string' && typeof value.alive === 'boolean'
    && typeof value.kind === 'string' && record(value.spec)
    && (value.preview_urls === undefined || (Array.isArray(value.preview_urls)
      && value.preview_urls.every(url => typeof url === 'string')));
}
function notice(value: unknown): value is Notice {
  return record(value) && typeof value.title === 'string' && typeof value.id === 'string';
}
export function parseInit(text: string, expectedId: string): TerminalInfo | undefined {
  const msg = decode(text);
  if (record(msg) && msg.type === 'init' && terminal(msg.terminal) && msg.terminal.id === expectedId)
    return msg.terminal;
}

export function parseStateEvent(text: string): StateEvent | undefined {
  const msg = decode(text);
  if (!record(msg)) return;
  switch (msg.type) {
    case 'wake': return {type: 'wake'};
    case 'config': {
      const config = record(msg.config) ? msg.config.config : null;
      if (record(config) && typeof config.terminal_scrollback === 'number')
        return {type: 'config', scrollback: config.terminal_scrollback};
      break;
    }
    case 'state': {
      if (validSnapshot(msg.state)) return {type: 'state', state: msg.state};
      break;
    }
    case 'terminal':
      if (terminal(msg.terminal)) return {type: 'terminal', terminal: msg.terminal};
      break;
    case 'notify':
      if (notice(msg.notification)) return {type: 'notify', notification: msg.notification};
      break;
    case 'notifications':
      if (Array.isArray(msg.notifications) && msg.notifications.every(notice))
        return {type: 'notifications', notifications: msg.notifications};
      break;
    case 'active_workspace':
      if (typeof msg.id === 'string') return {type: 'active_workspace', id: msg.id};
  }
}

export interface Shell {id: string; label: string; available: boolean}
export interface Profile {
  id: string;
  name: string;
  ssh_target?: string;
  jupyter_url?: string;
  jupyter_allow_http?: boolean;
  jupyter_authenticated?: boolean;
}
interface Doctor {
  shell_profiles: Shell[];
  wsl_distros: string[];
  history_supported: boolean;
  restore_history: boolean;
  history_clear_failed?: boolean;
  recovered: string;
  checks: {id: string; name: string; ok: boolean; help: string}[];
}
interface Resources {
  total: number; alive: number; reconnecting: number; forwards: number; memory?: number; buffers: number;
}
export interface UpdateStatus {
  installed: boolean;
  version: string;
  current: string;
  install_dir: string | null;
  channel: 'stable' | 'preview';
  automatic: boolean;
  manual_only: boolean;
  report: string;
  available?: string;
}
type Responses = {
  [path: `/api/terminals/${string}/codex-history`]: {
    messages: {role: 'user' | 'assistant'; text: string}[];
    cursor: string | null;
  };
  '/api/state': Snapshot;
  '/api/port-forward': {local_port: number; port: number; lease?: string} |
    {confirm_codex: [string, [string, number, string, boolean], number]; name: string};
  '/api/port-forward/close': {ok: boolean};
  '/api/jupyter/terminals': {terminals: {name: string}[]};
  '/api/workspaces': {workspace: Workspace; terminal: TerminalInfo};
  '/api/doctor': Doctor;
  '/api/doctor/ssh': Record<string, boolean>;
  '/api/resources': Resources;
  '/api/config': {ok: boolean; history_cleared?: boolean};
  '/api/update': UpdateStatus;
};
interface Options { method?: 'GET' | 'POST' | 'DELETE'; body?: unknown; signal?: AbortSignal }

export async function api<K extends keyof Responses>(url: K, opts: Options = {}): Promise<Responses[K]> {
  const response = await fetch(url, {
    method: opts.method ?? 'GET',
    headers: {'Content-Type': 'application/json'},
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
  });
  const result: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message = record(result) && typeof result.error === 'string' ? result.error : 'HTTP ' + response.status;
    throw new Error(message);
  }
  if (url === '/api/state' && !validSnapshot(result)) throw new Error(t('工作区数据不完整', 'Incomplete workspace data'));
  if (!record(result)) throw new Error(t('服务没有返回有效的数据', 'Invalid response from the service'));
  return result as Responses[K];
}
