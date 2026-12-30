import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { start, waitFor } from './harness.ts';
import { exercise } from '../windows/soak.ts';
import { checkJupyterHttpForm } from '../windows/smoke.ts';

test('an upgrade cannot reuse a cached workbench from an earlier service', async t => {
  const { url } = await start(t);
  for (const path of ['/?v=0.0.6', '/static/app.js?v=0.0.6', '/static/build/runtime.js?v=0.0.6']) {
    const response = await fetch(url + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store', path);
  }
});

test('the desktop URL follows the service still hosting the workbench', { skip: process.platform === 'win32' }, async t => {
  const { data, call } = await start(t);
  const installed = call('--version');
  let running = '0.0.4';
  const service = createServer((_req, res) => res.end(JSON.stringify({ app: 'cmux-win', version: running })));
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  t.after(() => { service.close(); });
  const address = service.address();
  assert.ok(address && typeof address === 'object');
  // Stand in for the desktop process and capture its URL without opening a GUI.
  writeFileSync(join(data, 'cmux-desktop-host'), '#!/bin/sh\necho "$1"\n', { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { ...process.env, CMUX_WIN_ROOT: data, CMUX_WIN_DATA_DIR: data,
    CMUX_WIN_PORT: String(address.port), CMUX_WIN_WINDOW: 'tauri' };
  delete env.CMUX_WIN_NO_OPEN;
  const open = async () => (await promisify(execFile)('native/service/target/debug/cmux-win', [], { env })).stdout.trim();
  assert.equal(await open(), `http://127.0.0.1:${address.port}/?v=0.0.4`);
  running = '0.0.4&extra=1';
  assert.equal(await open(), `http://127.0.0.1:${address.port}/?v=${installed}`);
});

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
  const before = await api('state');
  await stop();
  assert.equal(existsSync(join(data, 'server.ready')), false);
  await launch();
  assert.equal((await api('resources')).alive, 0);
  const restored = await api('state');
  assert.deepEqual(restored.workspaces.map((w:any) => w.layout), before.workspaces.map((w:any) => w.layout));
  assert.equal(restored.workspaces[0].layout.type, 'split');
  assert.equal(Object.keys(restored.terminals).length, 4);
  await api('terminals/' + copied.terminal_id + '/start', {});
  assert.equal((await api('resources')).alive, 1);
  assert.equal((await api('state')).notifications[0].title, '成功');
  await api('notifications/clear', {});
  assert.deepEqual((await api('state')).notifications, []);
  await api('templates/' + tpl.template.id, undefined, 'DELETE');
  assert.ok(!(await api('templates')).templates.some((row: any) => row.id === tpl.template.id));
});

test('named command templates save without running, reuse by ID and reopen independently', async t => {
  const {api, data, stop, launch} = await start(t);
  const marker = join(data, 'started.txt');
  const shell = 'powershell';
  const cmd = (label:string) => (process.platform === 'win32'
    ? 'Add-Content started.txt ' : 'echo ') + label + (process.platform === 'win32' ? '' : ' >> started.txt') + '\necho done';
  const draft = {name:'采购订单', shell_profile:shell, local_cwd:data, command:cmd('first')};
  const {template} = await api('templates/custom', draft);
  const path = 'templates/' + template.id;
  const open = (extra = {}) => api('workspaces/from-template', {id:template.id, reuse:true, ...extra});
  assert.equal((await api('state')).workspaces.length, 0);
  assert.equal(existsSync(marker), false);
  assert.equal((await api(path + '/command')).command, draft.command);
  assert.ok(!readFileSync(join(data, 'templates.json'), 'utf8').includes('started.txt'));
  await assert.rejects(api(path + '/edit', {...draft, command:'  '}), /400/);
  await assert.rejects(api('templates/custom', {...draft, local_cwd:join(data, 'missing')}), /400/);
  const [a, b] = await Promise.all([open(), open()]);
  assert.equal(a.workspace.id, b.workspace.id);
  assert.equal(a.workspace.template_id, template.id);
  const wid = a.workspace.id;
  const waitExit = (id:string) => waitFor(async () => (await api('state')).terminals[id].state === 'exited');
  await waitExit(a.workspace.layout.tabs[0]);
  await api('workspaces/' + wid + '/rename', {name:'采购单开发'});
  await api(path + '/edit', {...draft, name:'新版', command:cmd('second')});
  assert.equal((await api('state')).terminals[a.workspace.layout.tabs[0]].spec.command, draft.command);
  await api('workspaces/' + wid + '/panes/' + a.workspace.layout.id, undefined, 'DELETE');
  await stop();
  await launch();
  assert.equal((await open()).workspace.id, wid);
  assert.equal((await api('state')).workspaces[0].layout, null);
  assert.equal(readFileSync(marker, 'utf8').trim(), 'first');
  const same = await open({workspace_id:wid});
  assert.equal(same.workspace.name, '采购单开发');
  await waitExit(same.terminal_id);
  await assert.rejects(open({workspace_id:wid}), /400/);
  const extra = await open({reuse:false});
  await waitExit(extra.terminal_id);
  assert.notEqual(extra.workspace.id, wid);
  assert.deepEqual(readFileSync(marker, 'utf8').trim().split(/\r?\n/), ['first','second','second']);
  const copy = (await api(path + '/duplicate', {name:'备份'})).template;
  assert.notEqual(copy.id, template.id);
  await api(path, undefined, 'DELETE');
  const state = await api('state');
  assert.equal(state.workspaces.length, 2);
  assert.ok(state.workspaces.every((w:any) => !w.template_id));
  assert.equal((await api('templates/' + copy.id + '/command')).command, cmd('second'));
});

test('capture migrates an empty remembered command and layout updates preserve the source workspace', async t => {
  const {api, data} = await start(t);
  const run = {kind:'custom', shell_profile:'powershell', local_cwd:data, command:'echo old', remember_command:true};
  const {workspace:w} = await api('workspaces', run);
  await api('workspaces/' + w.id + '/panes/' + w.layout.id, undefined, 'DELETE');
  const {template} = await api('templates/from-workspace', {workspace_id:w.id, name:'从空工作区保存'});
  const path = 'templates/' + template.id;
  const open = (extra = {}) => api('workspaces/from-template', {id:template.id, reuse:true, ...extra});
  assert.equal((await api(path + '/command')).command, 'echo old');
  assert.equal((await open()).workspace.id, w.id);
  assert.ok(!(await api('state')).workspaces[0].has_saved_command);
  await api(path + '/edit', {...run, command:'echo new'});
  assert.equal((await api(path + '/command')).command, 'echo new');
  const other = (await api('workspaces', {kind:'shell'})).workspace;
  await api('workspaces/' + other.id + '/split', {kind:'shell', dir:'col'});
  await api(path + '/edit', {workspace_id:other.id});
  assert.equal((await open()).workspace.id, w.id);
  const result = await open({workspace_id:w.id});
  assert.equal(result.workspace.layout.dir, 'col');
  assert.equal((await api('resources')).alive, 4);
  assert.equal((await api('state')).workspaces[1].template_id, undefined);
  await assert.rejects(api(path + '/edit', {...run, command:'echo should_not_replace_layout'}), /400/);
});

test('dynamic templates reuse only the same remote folder and retain their original folder on reopen', async t => {
  const {api, data} = await start(t);
  writeFileSync(join(data, 'templates.json'), JSON.stringify([{id:'project',name:'{remote_cwd}',
    layout:{type:'leaf',tabs:[{kind:'shell', title:'Project {remote_cwd}'}]}}]));
  const open = (remote_cwd:string, workspace_id?:string) =>
    api('workspaces/from-template', {id:'project', reuse:true, remote_cwd, workspace_id});
  const first = (await open('/dev/a')).workspace;
  const second = (await open('/dev/b')).workspace;
  assert.notEqual(first.id, second.id);
  assert.equal((await open('/dev/a')).workspace.id, first.id);
  await api('workspaces/' + first.id + '/panes/' + first.layout.id, undefined, 'DELETE');
  const reopened = await open('/dev/b', first.id);
  assert.equal((await api('state')).terminals[reopened.terminal_id].title, 'Project /dev/a');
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
  const list = (headers:Record<string,string>)=>fetch(url+'/api/team',{
    method:'POST',headers:{origin:url,'content-type':'application/json','x-cmux-team':'1',...headers},
    body:JSON.stringify({op:'list'}),
  });
  assert.deepEqual(await (await list({})).json(),{entries:[]});
  assert.equal((await list({origin:'https://example.org'})).status,403);
  assert.equal((await list({'x-cmux-team':''})).status,403);
  assert.deepEqual(await (await list({})).json(),{entries:[]});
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
    checkJupyterHttpForm((...args) => run(surface, ...args));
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

test('Jupyter profiles scope temporary authentication to one server and never persist it', async t => {
  const { api, data, stop, launch } = await start(t);
  const token = 'ephemeral-fixture-value';
  const server = createServer((req, res) => {
    if (req.url === '/redirect/api/terminals') {
      res.writeHead(302, {Location:'/user/guest/api/terminals'}).end();
      return;
    }
    if (!['/user/guest/api/terminals','/user/other/api/terminals'].includes(req.url || '') || req.method !== 'GET') {
      res.writeHead(404).end();
    } else if (req.headers.authorization !== 'token ' + token) {
      res.writeHead(403).end('private server errors must not be forwarded');
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify([{name: '12', last_activity: 'ignored'}]));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const jupyter_url = 'http://127.0.0.1:' + address.port + '/user/guest';
  const profile = { id: 'jp', name: 'Notebook', jupyter_url };
  const list = (payload: object) => api('jupyter/terminals', payload);
  const expected = {terminals: [{name:'12'}]};
  await assert.rejects(list({jupyter_url:new URL('/redirect/', jupyter_url).href, token}), /重定向/);
  assert.deepEqual(await list({jupyter_url, token}), expected);
  assert.equal((await api('config')).config.profiles.length, 0);
  for (const flag of [undefined, false, 1, 'true']) {
    await assert.rejects(list({jupyter_url:'http://remote.invalid/', jupyter_allow_http:flag}), /400.*HTTPS/);
  }
  const selected = {profile_id: 'jp'};
  const saved = await api('config', {profiles: [profile], active_profile:'jp', jupyter_auth:{...selected, token}});
  assert.equal(saved.config.profiles[0].jupyter_authenticated, true);
  assert.equal(saved.config.profiles[0].jupyter_url, jupyter_url + '/');
  await assert.rejects(list({...selected, jupyter_url:jupyter_url.replace('/guest','/other')}), /403/);
  assert.deepEqual(await list(selected), expected);
  const other = {...profile, id:'other'};
  await api('config', {profiles:[...saved.config.profiles, other]});
  await assert.rejects(list({profile_id:'other'}), /403/);
  await assert.rejects(list({...selected, token:''}), e => /403/.test(String(e)) && !String(e).includes('private server'));
  const status = await api('status');
  assert.equal(status.profiles.find((p:any) => p.id === 'jp').jupyter_authenticated, true);
  await assert.rejects(api('workspaces', {kind:'ssh', ...selected}), /ssh/);
  await assert.rejects(api('workspaces', {kind:'jupyter', ...selected, jupyter_terminal:'../other'}), /400/);
  for (const value of [saved, status, await api('config'), await api('state'), readFileSync(join(data,'config.json'),'utf8')]) {
    assert.ok(!JSON.stringify(value).includes(token));
  }
  await api('config', {profiles:[{...profile, jupyter_url:jupyter_url + '/other'}]});
  await api('config', {profiles:[profile]});
  await assert.rejects(list(selected), /403/);
  await api('config', {jupyter_auth:{...selected, token}});
  assert.deepEqual(await list(selected), expected);
  await stop();
  await launch();
  assert.equal((await api('config')).config.profiles[0].jupyter_authenticated, false);
  await assert.rejects(list(selected), /403/);
});

test('a slow Jupyter connection leaves other workspaces usable and closing it cancels the pending tab', {timeout: 10000}, async t => {
  const server = createServer((req,res) => {
    if (req.method !== 'POST' || req.url !== '/api/terminals') return res.writeHead(404).end();
    // Hold the create response until the client cancels it.
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const profile = {id:'notebook', name:'Notebook', jupyter_url:'http://127.0.0.1:' + addr.port};
  const {api} = await start(t, {profiles:[profile]});
  const requested = once(server, 'request');
  const {workspace,terminal} = await api('workspaces', {kind:'jupyter', profile_id:profile.id});
  const [, response] = await requested;
  const closed = once(response, 'close');
  assert.equal(terminal.state, 'restoring');
  const sibling = await api('workspaces', {kind:'shell'});
  assert.equal(sibling.terminal.alive, true);
  await assert.rejects(api('config', {profiles:[]}), /409/);
  await api('workspaces/' + workspace.id, undefined, 'DELETE');
  await closed;
  const state = await api('state');
  assert.deepEqual(Object.keys(state.terminals), [sibling.terminal.id]);
  await api('config', {profiles:[]});
});
