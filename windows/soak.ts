// Exercise independent real shells on an empty, disposable cmux-win instance.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {parseArgs} from 'node:util';

type Task = {
  id: string, workspace_id: string, terminal_id: string, port: number,
  path: string, branch: string, alive: boolean,
};
type Metrics = {alive: number, rounds: number, seconds: number, activate_p95_ms: number};

export async function exercise(port: number, seconds = 0, count = 20): Promise<Metrics> {
  if (!Number.isInteger(port) || port < 1 || port > 65535 ||
      !Number.isFinite(seconds) || seconds < 0 || seconds > 7 * 86400 ||
      !Number.isInteger(count) || count < 1 || count > 64) {
    throw new Error('Specify a valid --port, 1–64 workspaces and at most seven days');
  }
  async function api<T>(path: string, data?: object): Promise<T> {
    const response = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
      method: data ? 'POST' : 'GET', headers: {'Content-Type': 'application/json'},
      body: data && JSON.stringify(data), signal: AbortSignal.timeout(30_000), redirect: 'error',
    });
    if (!response.ok) throw new Error(`${path} failed: HTTP ${response.status} ${await response.text()}`);
    return await response.json() as T;
  }

  const state = await api<{workspaces: unknown[]}>('state');
  if (!Array.isArray(state.workspaces) || state.workspaces.length) {
    throw new Error('Use an empty disposable instance only');
  }
  const root = mkdtempSync(join(tmpdir(), 'cmux-soak-'));
  const repo = join(root, 'Source Project');
  const sessions: Task[] = [];
  const reply = process.platform === 'win32' ? '%CMUX_WIN%_%PORT%' : '${CMUX_WIN}_$PORT';
  try {
    execFileSync('git', ['init', '--quiet', repo]);
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@localhost',
      'commit', '-q', '--allow-empty', '-m', 'fixture'], {cwd: repo});
    const start = performance.now();
    for (let offset = 0; offset < count; offset += 8) {
      const jobs = Array.from({length: Math.min(count - offset, 8)}, (_, i) =>
        ({agent: 'manual', prompt: `Fixture ${offset + i}`}));
      const result = await api<{tasks: Task[], warning?: string}>('tasks', {repo, prompt: 'Fixture', jobs});
      sessions.push(...result.tasks);
      assert.ok(!result.warning && result.tasks.every(job => job.alive), result.warning);
    }
    assert.equal(sessions.length, count);
    for (const key of ['port', 'workspace_id', 'terminal_id', 'path', 'branch'] as const) {
      assert.equal(new Set(sessions.map(row => row[key])).size, count, `Duplicate ${key}`);
    }
    for (const job of sessions) assert.ok(statSync(join(job.path, '.git')).isFile());
    const diff = await api<{changes: string}>(`tasks/${sessions[0].id}/diff`, {});
    assert.ok(diff.changes.includes(sessions[0].branch));

    for (let round = 1; ; round++) {
      const samples: number[] = [];
      for (const [i, task] of sessions.entries()) {
        const before = performance.now();
        assert.ok((await api<{ok: boolean}>(`workspaces/${task.workspace_id}/activate`, {})).ok);
        samples.push(performance.now() - before);
        const data = `echo CMUX_R${round}_T${i}_${reply}\r`;
        assert.ok((await api<{ok: boolean}>(`terminals/${task.terminal_id}/input`, {data})).ok);
      }
      const deadline = performance.now() + 30_000;
      for (const [i, task] of sessions.entries()) {
        while (true) {
          const {text} = await api<{text: string}>(`terminals/${task.terminal_id}/output?strip=1`);
          if (text.includes(`CMUX_R${round}_T${i}_1_${task.port}`)) {
            for (let j = 0; j < count; j++) {
              if (i !== j) assert.ok(!text.includes(`CMUX_R${round}_T${j}_1_`), 'Mixed shell output');
            }
            break;
          }
          if (performance.now() > deadline) throw new Error(`No shell reply in workspace ${i} round ${round}`);
          await sleep(100);
        }
      }
      const usage = await api<{alive: number}>('resources');
      assert.equal(usage.alive, count);
      const elapsed = (performance.now() - start) / 1000;
      const p95 = samples.sort((a, b) => a - b)[Math.ceil(0.95 * count) - 1];
      const metrics = {...usage, seconds: Number(elapsed.toFixed(1)), rounds: round, activate_p95_ms: Number(p95.toFixed(1))};
      console.log('PTY soak', JSON.stringify(metrics));
      if (elapsed >= seconds) return metrics;
      await sleep(Math.min(60, seconds - elapsed) * 1000);
    }
  } finally {
    const errors: unknown[] = [];
    for (const task of sessions.reverse()) {
      try {
        await api(`tasks/${task.id}/stop`, {});
        await api(`tasks/${task.id}/finish`, {confirm: task.branch});
      } catch (error) {
        errors.push(error);
      }
    }
    rmSync(root, {recursive: true, force: true, maxRetries: 5});
    if (errors.length) throw new AggregateError(errors, 'Failed to clean up temporary workspaces');
  }
}

if (import.meta.main) {
  const {values} = parseArgs({options: {port: {type: 'string'}, hours: {type: 'string'}, count: {type: 'string'}}});
  await exercise(Number(values.port), Number(values.hours ?? '0') * 3600, Number(values.count ?? '20'));
}
