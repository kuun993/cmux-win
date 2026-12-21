import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start, waitFor } from './harness.ts';
import { join } from 'node:path';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const win = process.platform === 'win32';
test('real terminal reports shell-expanded values and keeps tabs and splits isolated', async (t) => {
  const { api, cli, data } = await start(t);
  const state = JSON.parse(cli('status'));
  assert.equal(state.pty_backend, 'rust');
  assert.equal(state.ready, true);
  const { workspace: w, terminal: term } = await api('workspaces', {
    kind: 'shell',
    local_cwd: data,
    title: '本地 终端',
  });
  assert.equal(term.alive, true);
  assert.match(cli('list'), /本地 终端/);
  const tab = await api('workspaces/' + w.id + '/terminals', { kind: 'shell', pane_id: w.layout.id });
  const split = await api('workspaces/' + w.id + '/split', {
    kind: 'shell',
    pane_id: w.layout.id,
    dir: 'col',
  });
  assert.equal(split.workspace.layout.dir, 'col');
  const input = win ? 'echo CMD_%CMUX_WIN%' : 'echo CMD_$CMUX_WIN';
  cli('send', term.id, input + '\\r');
  await waitFor(async () => (await api('terminals/' + term.id + '/output?strip=1')).text.includes('CMD_1'));
  assert.match(cli('read', term.id), /CMD_1/);
  assert.doesNotMatch(cli('read', tab.terminal.id), /CMD_1/);
  await api('workspaces/' + w.id + '/tabs/' + w.layout.id + '/' + tab.terminal.id, undefined, 'DELETE');
  await api('workspaces/' + w.id + '/panes/' + split.workspace.layout.b.id, undefined, 'DELETE');
  assert.deepEqual((await api('state')).workspaces[0].layout, w.layout);
  cli('close', w.id);
  assert.equal((await api('resources')).alive, 0);
});
test('terminal websocket reads initial metadata, applies sizes, supports binary and JSON input', async (t) => {
  const { api, url } = await start(t);
  const { terminal } = await api('workspaces', { kind: 'shell' });
  const ws = new WebSocket(url.replace('http', 'ws') + '/ws/terminal/' + terminal.id);
  t.after(() => ws.close());
  ws.binaryType = 'arraybuffer';
  let info: any,
    output = '';
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') info = JSON.parse(e.data);
    else output += Buffer.from(e.data).toString();
  };
  await once(ws, 'open');
  await waitFor(() => !!info);
  assert.equal(info.type, 'init');
  assert.equal(info.terminal.id, terminal.id);
  ws.send(JSON.stringify({ type: 'resize', rows: 40, cols: 112 }));
  ws.send(JSON.stringify({ type: 'input', data: win ? 'echo SOCK_%CMUX_WIN%' : 'echo SOCK_$CMUX_WIN' }));
  ws.send(Buffer.from('\r'));
  await waitFor(() => output.includes('SOCK_1'));
  if (!win) {
    ws.send(JSON.stringify({ type: 'input', data: 'stty size\r' }));
    await waitFor(() => output.includes('40 112'));
  }
  ws.close();
});
test('command recovery never executes on startup, even from the backup', async (t) => {
  const { api, data, stop, launch } = await start(t);
  const marker = join(data, 'once.txt');
  const { terminal, workspace } = await api('workspaces', {
    kind: 'custom',
    command: 'echo once >> once.txt',
    local_cwd: data,
  });
  await waitFor(() => existsSync(marker) && readFileSync(marker, 'utf8').includes('once'));
  await api('workspaces/' + workspace.id + '/rename', { name: '恢复' });
  await stop();
  writeFileSync(join(data, 'state.json'), '{broken');
  await launch();
  const restored = (await api('state')).terminals[terminal.id];
  assert.equal(restored.alive, false);
  assert.equal(restored.state, 'paused');
  await assert.rejects(api('terminals/' + terminal.id + '/restart', {}), /409/);
  await assert.rejects(api('terminals/' + terminal.id + '/input', { data: 'who' }), /409/);
  assert.equal(readFileSync(marker, 'utf8').trim(), 'once');
  await api('terminals/' + terminal.id + '/start', {});
  await waitFor(() => readFileSync(marker, 'utf8').trim().split(/\r?\n/).length === 2);
  await assert.rejects(api('terminals/' + terminal.id + '/start', {}), /409/);
});
test('Windows custom exit status 255 must not trigger an SSH retry', { skip: !win }, async (t) => {
  const { api, stop, launch, data } = await start(t, {
    profiles: [{ id: 'test', name: 'Fixture', ssh_target: 'fixture' }],
  });
  // A saved custom command cannot impersonate SSH or restart itself.
  const { terminal } = await api('workspaces', { kind: 'custom', command: 'exit 255' });
  await waitFor(async () => (await api('state')).terminals[terminal.id].exitstatus === 255);
  await stop();
  assert.ok(existsSync(join(data, 'state.json')));
  await launch();
  assert.equal((await api('state')).terminals[terminal.id].state, 'paused');
});
test('native terminal process and all its children stop on workspace removal', async (t) => {
  const { api } = await start(t);
  const { terminal, workspace } = await api('workspaces', { kind: 'shell' });
  const token = 'PID_REPLY_';
  const cmd = win
    ? 'powershell -NoProfile -Command "Write-Host (\'PID_REPLY_\'+$PID); Start-Sleep 60"'
    : 'echo PID_REPLY_$$; sleep 60';
  await api('terminals/' + terminal.id + '/input', { data: cmd + '\r' });
  let pid = 0;
  await waitFor(async () => {
    const r = await api('terminals/' + terminal.id + '/output?strip=1');
    pid = Number(r.text.match(new RegExp(token + '(\\d+)'))?.[1]);
    return !!pid;
  });
  await api('workspaces/' + workspace.id, undefined, 'DELETE');
  await waitFor(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
  await delay(50);
  assert.equal((await api('resources')).total, 0);
});

test('capturing launcher output returns while the detached service stays ready', async (t) => {
  const { stop, call, cli, data } = await start(t);
  await stop();
  try {
    // execFileSync captures both pipes and times out if the daemon inherits either.
    call();
    const ready = join(data, 'server.ready');
    const pid = readFileSync(ready, 'utf8');
    assert.equal(JSON.parse(cli('status')).ready, true);
    call();
    assert.equal(readFileSync(ready, 'utf8'), pid);
  } finally {
    call('stop');
    await waitFor(() => !existsSync(join(data, 'server.ready')));
  }
});
