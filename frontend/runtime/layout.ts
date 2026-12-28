import type {Layout, Workspace, Snapshot, TerminalInfo} from './protocol.ts';

type Pane = Extract<Layout, {type: 'leaf'}>;
const priority = ['failed', 'reconnecting', 'blocked', 'error', 'restoring', 'paused', 'working', 'done', 'process', 'ready', 'idle', 'recoverable', 'exited'];

// A background dev server must not mask an agent's completed turn in a split.
export function displayState(term?: TerminalInfo) {
  if (term?.state === 'paused' && (term.kind === 'shell' || term.kind === 'custom')) return 'recoverable';
  if (term?.state === 'working' && term.activity_source === 'process') return 'process';
  if (term?.state === 'idle' && (term.activity_source === 'program' || term.activity_source === 'proxy')) return 'ready';
  return term?.state ?? 'idle';
}

export function iterLeaves(root?: Layout | null): Pane[] {
  if (!root) return [];
  const leaves: Pane[] = [];
  const stack = [root];
  while (stack.length) {
    const current = stack.pop()!;
    if (current.type === 'leaf') leaves.push(current);
    else stack.push(current.b, current.a);
  }
  return leaves;
}

export function findLeaf(node: Layout | null, id: string) {
  return iterLeaves(node).find(leaf => leaf.id === id) ?? null;
}

export function findLeafByTerminal(ws: Workspace | null, id: string) {
  return iterLeaves(ws?.layout).find(leaf => leaf.tabs.includes(id)) ?? null;
}

export function allWorkspaceTerminals(ws: Workspace | null) {
  return iterLeaves(ws?.layout).flatMap(leaf => leaf.tabs);
}

export function summarize(ws: Workspace, terminals: Snapshot['terminals']) {
  const ids = allWorkspaceTerminals(ws);
  const states = new Set(ids.map(id => displayState(terminals[id])));
  return {count: ids.length, state: priority.find(item => states.has(item)) ?? 'idle'};
}
