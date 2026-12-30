import type {CliAgent} from './task-agents.ts';

// Shared by the desktop and worker. A limit counts dispatches, not individual CLI calls.
export const defaultRounds = 3;
export const maxRounds = 8;

// The remote machine may use a different path syntax from the desktop.
export function remoteAbsolutePath(path:string) {
  return /^(?:\/|[A-Za-z]:[\\/])/.test(path) && !/[\r\n\t\0]/.test(path);
}

export interface Target {
  key: string;
  agent: CliAgent;
  name: string;
  directory: string;
  remote?: {profile_id:string; binding:unknown[]};
  existing?: {
    id: string;
    workspace: string;
    title: string;
    unavailable?: 'busy' | 'no-id';
    // The tab's reported directory can differ from the directory chosen for this run.
    originalDirectory?: string;
  };
}

export function isKimi(target:Target) {
  return target.agent==='kimi';
}

export function sourceKey(target:Target) {
  return target.remote ? 'remote:'+target.remote.profile_id : target.agent;
}

// Two tabs can point to the same conversation. New agents have no identity yet.
export function conversation(target:Target) {
  const session = target.existing;
  return session?.id ? JSON.stringify([target.remote?.binding ?? target.agent, session.id]) : undefined;
}

export type Member = {target:Target; role:string; session?:string};
type Assignment = {
  id:string; state:'idle'|'waiting'|'running'|'done'|'failed'|'cancelled'; task:string; result:string;
};
export type Worker = Member & Assignment;
export type Phase = 'planning'|'dispatch'|'working'|'review'|'deciding'|'done'|'partial'|'failed'|'cancelled';
export const finished = new Set<Phase>(['done','partial','failed','cancelled']);
export type TeamRun = {
  id:string; goal:string; phase:Phase; lead:Member; workers:Worker[]; confirm:boolean;
  round:number; limit:number; objective:string; summary:string; error:string;
  history:{round:number; objective:string; assignments:Assignment[]}[];
};
