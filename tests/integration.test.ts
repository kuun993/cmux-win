import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { start, waitFor } from './harness.ts';
import { exercise } from '../windows/soak.ts';

test(
  '20 independent Git worktrees, shells, ports, completion and cleanup',
  { timeout: 120_000 },
  async (t) => {
    const { api, port } = await start(t);
    const result = await exercise(port);
    assert.equal(result.alive, 20);
    assert.equal((await api('resources')).total, 0);
    assert.equal((await api('state')).workspaces.length, 0);
  }
);

test('templates, notifications and CLI stay consistent after a service restart', async (t) => {
  const { api, cli, data, launch, stop } = await start(t);
  const w = (await api('workspaces', { kind: 'shell', title: '开发' })).workspace;
  await api('workspaces/' + w.id + '/split', { dir: 'row', kind: 'shell', pane_id: w.layout.id });
  const tpl = await api('templates/from-workspace', { workspace_id: w.id, name: '双栏' });
  assert.equal(tpl.template.layout.type, 'split');
  const copied = await api('workspaces/from-template', { id: tpl.template.id });
  assert.notEqual(copied.workspace.id, w.id);
  assert.equal(copied.workspace.layout.a.tabs[0], copied.terminal_id);
  assert.equal((await api('resources')).alive, 4);
  const note = await api('notify', { title: '成功', message: '完成', terminal_id: copied.terminal_id });
  assert.equal(note.notification.workspace_id, copied.workspace.id);
  assert.match(cli('list'), /双栏/);
  await stop();
  assert.equal(existsSync(join(data, 'server.ready')), false);
  await launch();
  assert.equal((await api('resources')).alive, 4);
  assert.equal((await api('state')).notifications[0].title, '成功');
  await api('notifications/clear', {});
  assert.deepEqual((await api('state')).notifications, []);
  await api('templates/' + tpl.template.id, undefined, 'DELETE');
  assert.ok(!(await api('templates')).templates.some((row: any) => row.id === tpl.template.id));
});

test('a malformed template or an incomplete tab does not leave a running sibling', async (t) => {
  const { api, data } = await start(t);
  const bad = {
    id: 'bad',
    name: 'bad',
    layout: { type: 'leaf', tabs: [{ kind: 'shell' }, { kind: 'custom', command: '' }] },
  };
  writeFileSync(join(data, 'templates.json'), JSON.stringify([bad]));
  await assert.rejects(api('workspaces/from-template', { id: bad.id }));
  assert.equal((await api('resources')).alive, 0);
  assert.deepEqual((await api('state')).workspaces, []);
});

test('loopback and browser origin policy, worker file guard and binary transfers', async (t) => {
  const { url, data, api } = await start(t);
  const files = url + '/api/files/';
  const headers = { 'content-type': 'application/json', origin: url, 'x-cmux-files': '1' };
  for (const origin of ['null', 'https://example.org', 'http://localhost:3000']) {
    assert.equal(
      (
        await fetch(url + '/api/workspaces', {
          method: 'POST',
          headers: { ...headers, origin },
          body: '{"kind":"shell"}',
        })
      ).status,
      403
    );
  }
  assert.equal((await api('resources')).alive, 0);
  for (const path of ['browser', 'browser/view', 'files/open']) {
    assert.equal(
      (
        await fetch(url + '/api/' + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
      ).status,
      403
    );
  }
  const open = await fetch(files + 'open', { method: 'POST', headers, body: JSON.stringify({ path: data }) });
  assert.equal(open.status, 200);
  const { root } = await open.json();
  const name = '归档 测试.dat';
  const bytes = Buffer.alloc(153000, 122);
  const up = await fetch(files + 'upload', {
    method: 'POST',
    headers: {
      ...headers,
      'content-type': 'application/octet-stream',
      'x-cmux-root': root,
      'x-cmux-path': encodeURIComponent(name),
    },
    body: bytes,
  });
  assert.equal(up.status, 200, await up.text());
  assert.deepEqual(readFileSync(join(data, name)), bytes);
  const down = await fetch(files + 'download', {
    method: 'POST',
    headers,
    body: JSON.stringify({ root, path: name }),
  });
  assert.equal(down.status, 200);
  assert.deepEqual(Buffer.from(await down.arrayBuffer()), bytes);
});

test('replacing a running shell disconnects the old socket without replaying input', async (t) => {
  const { url, api } = await start(t);
  const { terminal } = await api('workspaces', { kind: 'shell' });
  const ws = new WebSocket(url.replace('http', 'ws') + '/ws/' + terminal.id);
  t.after(() => ws.close());
  let ready = false;
  ws.onmessage = () => (ready = true);
  await waitFor(() => ready);
  await api('terminals/' + terminal.id + '/restart', {});
  await waitFor(() => ws.readyState === WebSocket.CLOSED);
  assert.equal((await api('resources')).alive, 1);
});

test(
  'CLI controls an actual Chromium surface and exports a screenshot',
  { skip: !process.env.CMUX_BROWSER_TEST },
  async (t) => {
    const { url, cli, data } = await start(t);
    function run(...args: string[]) {
      return JSON.parse(cli('browser', ...args));
    }
    const { surface, http_status } = run('open', url);
    assert.equal(http_status, 200);
    const snapshot = run('snapshot', '--surface', surface);
    assert.equal(snapshot.ready_state, 'complete');
    assert.match(snapshot.title, /cmux-win/);
    assert.equal(run(surface, 'eval', 'document.title').result, snapshot.title);
    const file = join(data, '界面.png');
    assert.equal(run('screenshot', '--surface', surface, '-o', file).path, file);
    assert.equal(readFileSync(file).subarray(1, 4).toString(), 'PNG');
    assert.equal(run('close', '--surface', surface).closed, true);
  }
);

test('source builds expose update status but cannot change installed update settings', async (t) => {
  const { url, api, data } = await start(t);
  const view = await api('update');
  assert.equal(view.installed, false);
  assert.ok(view.version);
  assert.equal(view.automatic, false);
  await assert.rejects(api('update', {action: 'enable'}), /400/);
  await assert.rejects(api('update', {action: 'install'}), /400/);
  const foreign = await fetch(url + '/api/update', {
    method: 'POST', headers: {origin: 'https://example.org', 'content-type': 'application/json'},
    body: JSON.stringify({action: 'enable'}),
  });
  assert.equal(foreign.status, 403);
  assert.equal(existsSync(join(data, 'auto-update.enabled')), false);
});
