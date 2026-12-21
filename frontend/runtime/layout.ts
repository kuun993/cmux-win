import type {Layout, Workspace, Snapshot} from './protocol.ts';

type Pane = Extract<Layout, {type: 'leaf'}>;
const priority = ['failed', 'reconnecting', 'blocked', 'paused', 'working', 'done', 'idle', 'exited'];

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
  const states = new Set(ids.map(id => terminals[id]?.state ?? 'idle'));
  return {count: ids.length, state: priority.find(item => states.has(item)) ?? 'idle'};
}
