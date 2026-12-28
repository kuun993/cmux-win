import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start, waitFor } from './harness.ts';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { readFileSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import xterm from '@xterm/xterm';
import { UnicodeGraphemesAddon } from '@xterm/addon-unicode-graphemes';

const win = process.platform === 'win32';
test('three local tabs wait for manual recovery and only the chosen directory is reopened', async t => {
  const {api, data: temp, stop, launch} = await start(t);
  // PowerShell expands the runner's 8.3 TEMP path when resolving $PWD.
  const data = realpathSync.native(temp);
  const shell = {kind:'shell', shell_profile:'powershell', local_cwd:data};
  const {workspace, terminal:a} = await api('workspaces', shell);
  const path = 'workspaces/' + workspace.id + '/terminals';
  const {terminal:b} = await api(path, shell);
  const {terminal:c} = await api(path, shell);
  const sub = join(data, '项目 with spaces');
  await mkdir(sub);
  const send = (id:string, command:string) => api('terminals/'+id+'/input', {data:command+'\r'});
  const cd = win ? "Set-Location -LiteralPath '.\\项目 with spaces'"
    : "cd '项目 with spaces' && printf '\\033]9;9;%s\\007' \"$PWD\"";
  await send(a.id, cd);
  const recovery = async () => (await api('state')).terminals[a.id].recovery;
  try {
    await waitFor(async () => (await recovery()).cwd === sub);
  } catch (error) {
    const {cwd, observed} = await recovery();
    const {text} = await api('terminals/'+a.id+'/output');
    t.diagnostic(JSON.stringify({cwd, observed, expected: sub,
      promptReports: text.match(/\x1b\]9;9;[^\x07\x1b]*/g), cdFailed: text.includes('Set-Location :')}));
    throw error;
  }
  const session = 'session_26bbac3f-4e4a-4763-9585-decbd2b5c1ba';
  writeFileSync(join(data,'hook.cjs'), [
    "const input = JSON.stringify({hook_event_name:'SessionStart',cwd:process.cwd(),prompt:'private-message',session_id:'"+session+"'});",
    "require('node:child_process').execFileSync(process.env.CMUX_WIN_EXE, ['cli','agent-hook','kimi'], {input});",
    "setInterval(()=>{},1000);",
  ].join('\n'));
  await send(b.id, 'node hook.cjs');
  await waitFor(async () => (await api('state')).terminals[b.id].program === 'kimi-code');
  await stop();
  await launch();
  const state = await api('state');
  assert.deepEqual(state.workspaces[0].layout.tabs, [a.id, b.id, c.id]);
  assert.equal((await api('resources')).alive, 0);
  assert.equal(state.terminals[a.id].recovery.cwd, sub);
  assert.equal(state.terminals[a.id].recovery.observed, true);
  assert.equal(state.terminals[b.id].recovery.cwd, data);
  assert.equal(state.terminals[b.id].recovery.resume_command, 'kimi --session ' + session);
  assert.doesNotMatch(readFileSync(join(data,'state.json'),'utf8'), /private-message/);
  assert.equal(state.terminals[c.id].recovery.cwd, data);
  await api('terminals/'+a.id+'/start', {});
  await assert.rejects(api('terminals/'+a.id+'/start', {}), /409/);
  await send(a.id, 'node -e "require(\'node:fs\').writeFileSync(\'here\',process.cwd())"');
  await waitFor(() => existsSync(join(sub, 'here')));
  assert.equal(readFileSync(join(sub,'here'),'utf8'), sub);
  assert.equal((await api('resources')).alive, 1);
  await stop();
  await rm(sub,{recursive:true});
  await launch();
  await assert.rejects(api('terminals/'+a.id+'/start', {}), /目录/);
  assert.equal((await api('state')).terminals[a.id].recovery.cwd, sub);
  await api('terminals/'+a.id+'/start', {mode:'home'});
  assert.equal((await api('resources')).alive, 1);
});

test('each new PTY starts at its requested grid and only explicit tab names survive restart', async t => {
  const {api, data, stop, launch} = await start(t);
  await api('config', {restore_sessions:true, restore_history:false});
  writeFileSync(join(data, 'grid.cjs'), [
    "require('node:fs').writeFileSync(process.argv[2], process.stdout.columns+'x'+process.stdout.rows);",
    "process.stdout.write('\\x1b]0;temporary-cli-caption\\x07');",
  ].join('\n'));
  // CMD uses /K for custom commands. Use a shell that exits after the probe.
  const custom = {kind:'custom', shell_profile:'powershell', local_cwd:data, command:'node grid.cjs first', title:'Session'};
  const {workspace,terminal} = await api('workspaces', {...custom, grid:{cols:163,rows:43}});
  const path = 'workspaces/'+workspace.id+'/terminals';
  const {terminal:b} = await api(path, {...custom, command:'node grid.cjs second', grid:{cols:97,rows:29}});
  await waitFor(async () => {
    const {terminals} = await api('state');
    return terminals[terminal.id].state === 'exited' && terminals[b.id].state === 'exited';
  });
  assert.equal(readFileSync(join(data, 'first'), 'utf8'), '163x43');
  assert.equal(readFileSync(join(data, 'second'), 'utf8'), '97x29');
  await assert.rejects(api(path, {...custom, grid:{cols:0,rows:20}}), /400/);
  const rename = (name: string) => api('terminals/'+terminal.id+'/rename', {name});
  await rename('  退货单  ');
  const saved = readFileSync(join(data, 'state.json'), 'utf8');
  assert.ok(!saved.includes('temporary-cli-caption'));
  await stop();
  await launch();
  const state = await api('state');
  assert.equal(state.terminals[terminal.id].tab_name, '退货单');
  assert.equal(state.terminals[terminal.id].cli_title, '');
  assert.equal(state.terminals[b.id].tab_name, '');
  assert.equal(state.workspaces[0].name, 'Session');
  assert.equal(state.terminals[terminal.id].spec.command, custom.command);
  await rename('');
  assert.ok(!readFileSync(join(data, 'state.json'), 'utf8').includes('退货单'));
});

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
test('an interactive shell tracks a quiet child until exit, even in an inactive workspace', async t => {
  const { api, cli, data } = await start(t);
  writeFileSync(join(data, 'quiet.cjs'), [
    "const fs = require('node:fs');",
    "fs.writeFileSync('started', 'ok');",
    "setInterval(() => { if (fs.existsSync('finish')) process.exit(0); }, 60);",
  ].join('\n'));
  const {terminal} = await api('workspaces', {kind:'shell', shell_profile:'powershell', local_cwd:data});
  const {terminal:other} = await api('workspaces', {kind:'shell', local_cwd:data});
  const state = async (id: string) => (await api('state')).terminals[id].state;
  cli('send', terminal.id, 'node quiet.cjs');
  await delay(600);
  assert.equal(await state(terminal.id), 'idle');
  cli('send', terminal.id, '\\r');
  await waitFor(() => existsSync(join(data, 'started')));
  await waitFor(async () => await state(terminal.id) === 'working', 4);
  assert.equal((await api('state')).terminals[terminal.id].activity_source, 'process');
  await delay(900);
  assert.equal(await state(terminal.id), 'working');
  assert.equal(await state(other.id), 'idle');
  writeFileSync(join(data, 'finish'), '');
  await waitFor(async () => await state(terminal.id) === 'idle', 4);
});
test('a shell routes real hook commands to its own tab and keeps payloads out of state', async t => {
  const { api, cli, data } = await start(t);
  const {terminal} = await api('workspaces', {kind:'shell', shell_profile:'powershell', local_cwd:data});
  const {terminal:other} = await api('workspaces', {kind:'shell', local_cwd:data});
  const events = [
    ['claude', 'SessionStart', 'idle'],
    ['claude', 'UserPromptSubmit', 'working'],
    ['claude', 'PermissionRequest', 'blocked'],
    ['claude', 'SubagentStop', 'blocked'],
    ['claude', 'PostToolUse', 'working'],
    ['claude', 'Stop', 'done'],
    ['claude', 'Stop', 'done'],
    ['claude', 'SessionEnd', 'idle'],
    ['gemini', 'BeforeAgent', 'working'],
    ['gemini', 'AfterAgent', 'done'],
    ['codex', 'UserPromptSubmit', 'working'],
    ['codex', 'Interrupt', 'idle'],
    ['kimi', 'TurnStarted', 'working'],
    ['kimi', 'StopFailure', 'error'],
    ['kimi', 'SessionEnd', 'idle'],
  ];
  writeFileSync(join(data, 'events.cjs'), [
    "const fs = require('node:fs');",
    "const {execFileSync} = require('node:child_process');",
    "const events = " + JSON.stringify(events) + ";",
    "let index = 0;",
    "require('node:readline').createInterface({input:process.stdin}).on('line',()=>{",
    "  if(index === events.length) process.exit(0);",
    "  const [app, hook_event_name] = events[index];",
    "  const input = JSON.stringify({hook_event_name, prompt:'private-hook-content'});",
    "  const output = execFileSync(process.env.CMUX_WIN_EXE, ['cli','agent-hook',app], {input});",
    "  if(output.length) throw Error('unexpected hook output');",
    "  fs.writeFileSync('step' + ++index, 'ok');",
    "});",
    "fs.writeFileSync('step0', 'ok');",
  ].join('\n'));
  cli('send', terminal.id, 'node events.cjs\\r');
  await waitFor(() => existsSync(join(data, 'step0')));
  for (const [i, [app, event, expected]] of events.entries()) {
    await api('terminals/' + terminal.id + '/input', {data:'next\r'});
    await waitFor(() => existsSync(join(data, 'step' + (i + 1))));
    const snapshot = await api('state');
    const current = snapshot.terminals[terminal.id];
    assert.equal(current.state, expected, app + ' ' + event);
    assert.equal(current.activity_source, event === 'SessionEnd' ? 'terminal' : 'program');
    assert.equal(current.alive, true);
    assert.equal(snapshot.terminals[other.id].state, 'idle');
    assert.doesNotMatch(JSON.stringify(snapshot), /private-hook-content/);
  }
  assert.deepEqual((await api('state')).notifications.map((n: any) => [n.program, n.state]), [
    ['claude-code', 'blocked'], ['claude-code', 'done'], ['gemini-cli', 'done'], ['kimi-code', 'error'],
  ]);
  await api('terminals/' + terminal.id + '/input', {data:'exit\r'});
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
// This also runs in the Windows PTY job. Wait for xterm to parse the first
// prompt before allowing the child to redraw, so ConPTY cannot skip that frame.
test('real PTY redraws a fixed-width prompt in xterm without stale input or status rows', async t => {
  const {api, url, data} = await start(t);
  writeFileSync(join(data, 'redraw.cjs'), String.raw`
    const out = process.stdout;
    const border = '-'.repeat(out.columns - 1);
    const prompt = [border, '> input', border, 'Never Ask'].join('\r\n');
    process.stdin.setRawMode(true);
    process.stdin.on('data', key => {
      if (key.toString() !== 'g') return;
      out.write('\x1b[?2026h\x1b[4A\r' +
        ['Ran a command','Result','Ready',...prompt.split('\r\n')]
          .map(line => '\x1b[2K'+line).join('\r\n') + '\x1b[?2026l');
    });
    out.write('history\r\n'.repeat(60)+'Working\r\n'+prompt);
  `);
  const {terminal} = await api('workspaces', {kind:'shell', local_cwd:data});
  const ws = new WebSocket(url.replace('http','ws') + '/ws/terminal/' + terminal.id);
  ws.binaryType = 'arraybuffer';
  const screen = new xterm.Terminal({allowProposedApi:true, rows:35, cols:130});
  screen.loadAddon(new UnicodeGraphemesAddon());
  t.after(() => { ws.close(); screen.dispose(); });
  let ready = false;
  ws.onmessage = event => {
    if (typeof event.data !== 'string') return screen.write(new Uint8Array(event.data));
    const info = JSON.parse(event.data).terminal;
    if (info.pty_backend === 'conpty') screen.options.windowsPty = {backend:'conpty'};
    ready = true;
  };
  const lines = () => {
    const buffer = screen.buffer.active;
    return Array.from({length:buffer.length}, (_, i) => buffer.getLine(i)!.translateToString(true));
  };
  await waitFor(() => ready);
  assert.equal(screen.options.windowsPty?.backend, win ? 'conpty' : undefined);
  ws.send(JSON.stringify({type:'input', data:'node redraw.cjs\r'}));
  await waitFor(() => lines().includes('Never Ask'));
  assert.ok(lines().includes('Working'));
  ws.send(JSON.stringify({type:'input', data:'g'}));
  await waitFor(() => lines().includes('Ready') && lines().lastIndexOf('Never Ask') > lines().indexOf('Ready'));
  const visible = lines().filter(line => line && !line.startsWith('-'));
  assert.deepEqual(visible.slice(-5), ['Ran a command','Result','Ready','> input','Never Ask']);
  assert.equal(visible.filter(line => line === '> input').length, 1);
  assert.equal(visible.filter(line => line === 'Never Ask').length, 1);
  assert.ok(!visible.includes('Working'));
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

// The Windows test profile uses cmd /K, which stays open after echo.
function echoAndExit(marker: string) {
  return win ? `echo ${marker} & exit 0` : `echo ${marker}`;
}

test('a late terminal reply after exit keeps the output socket open and never enters a restarted process', async t => {
  const { api, url } = await start(t);
  const { terminal } = await api('workspaces', { kind: 'custom', command: echoAndExit('cmux_gone') });
  await waitFor(async () => (await api('state')).terminals[terminal.id].state === 'exited');
  const endpoint = url.replace('http', 'ws') + '/ws/terminal/' + terminal.id;
  const ws = new WebSocket(endpoint);
  t.after(() => ws.close());
  const [init] = await once(ws, 'message');
  const info = JSON.parse(init.data).terminal;
  assert.equal(info.alive, false);
  ws.send(JSON.stringify({ type: 'input', data: '\x1b[1;1R' }));
  ws.send(Buffer.from('late input'));
  await assert.rejects(api('terminals/' + terminal.id + '/input', { data: 'late input' }), /409/);
  await delay(180);
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.ok(info.output_stream);
  assert.equal(info.buffer_start, 0);
  assert.ok(info.buffer_length > 0);
  await api('terminals/' + terminal.id + '/restart', {});
  await waitFor(() => ws.readyState === WebSocket.CLOSED);
  await waitFor(async () => (await api('state')).terminals[terminal.id].state === 'exited');
  const next = new WebSocket(endpoint);
  t.after(() => next.close());
  const [again] = await once(next, 'message');
  const now = JSON.parse(again.data).terminal;
  assert.equal(now.output_stream, info.output_stream);
  assert.ok(now.buffer_length > info.buffer_length);
  assert.doesNotMatch((await api('terminals/' + terminal.id + '/output')).text, /late input/);
});

test('short SSH attempts stay reconnecting until a process survives startup', { skip: win }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cmux-ssh-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  writeFileSync(join(dir, 'ssh'), '#!/bin/sh\nif test -e "$0.ready"; then echo connected; exec cat; fi\nexit 255\n', {mode: 0o700});
  const path = process.env.PATH;
  process.env.PATH = dir + ':' + path;
  const app = await start(t, { profiles: [{id:'local', name:'test', ssh_target:'fixture.invalid'}] })
    .finally(() => { process.env.PATH = path; });
  const {terminal} = await app.api('workspaces', {kind:'ssh', profile_id:'local'});
  await waitFor(async () => (await app.api('state')).terminals[terminal.id].state === 'reconnecting');
  const ws = new WebSocket(app.url.replace('http', 'ws') + '/ws/state');
  t.after(() => ws.close());
  const events: any[] = [];
  ws.onmessage = event => {
    const data = JSON.parse(event.data);
    if (data.terminal?.id === terminal.id) events.push(data.terminal);
  };
  await waitFor(() => events.some(e => !e.alive && e.state_detail.includes('2/5')));
  assert.ok(events.every(e => e.state === 'reconnecting'));
  writeFileSync(join(dir, 'ssh.ready'), '');
  await waitFor(() => events.some(e => e.alive && e.state === 'idle'));
});

test('a multiline kimi resume launcher survives tab removal and service restart without running again', async t => {
  const {api, data, stop, launch} = await start(t);
  const marker = join(data, 'launches.txt');
  const script = win
    ? "function kimi { Add-Content launches.txt $args[0] }\nkimi resume"
    : 'kimi() { echo "$1" >> launches.txt; }\nkimi resume';
  const run = {kind:'custom', shell_profile:'powershell', local_cwd:data, command:script, remember_command:true};
  const {workspace, terminal, command_saved} = await api('workspaces', run);
  assert.equal(command_saved, true);
  await waitFor(async () => (await api('state')).terminals[terminal.id].state === 'exited');
  assert.equal(readFileSync(marker, 'utf8').trim(), 'resume');
  assert.equal(terminal.spec.command, script);
  assert.doesNotMatch(terminal.title, /[\r\n]/);
  await api('workspaces/' + workspace.id, undefined, 'DELETE');
  await stop();
  await launch();
  assert.equal((await api('state')).workspaces.length, 0);
  assert.equal((await api('custom-command/powershell')).command, script);
  assert.equal((await api('custom-command/cmd')).command, '');
  await assert.rejects(api('workspaces', {...run, command:'   '}), /400/);
  await api('workspaces', {...run, command:'echo temporary', remember_command:false});
  assert.equal((await api('custom-command/powershell')).command, script);
  assert.equal(readFileSync(marker, 'utf8').trim(), 'resume');
  await api('custom-command/powershell', undefined, 'DELETE');
  assert.equal((await api('custom-command/powershell')).command, '');
});

test('empty workspaces keep separate custom launchers through rename and restart', async t => {
  const {api, data, stop, launch} = await start(t);
  const run = {kind:'custom', shell_profile:'powershell', local_cwd:data, remember_command:true};
  const close = async ({workspace:w, terminal:t}:any) => {
    await waitFor(async () => (await api('state')).terminals[t.id].state === 'exited');
    await api('workspaces/' + w.id + '/tabs/' + w.layout.id + '/' + t.id, undefined, 'DELETE');
  };
  const command = (win ? 'Add-Content once.txt once' : 'echo once >> once.txt') + '\necho saved_first';
  const a = await api('workspaces', {...run, title:'  采购订单  ', command});
  assert.equal(a.workspace.name, '采购订单');
  assert.equal(a.terminal.title, '采购订单');
  const first = 'workspaces/' + a.workspace.id;
  await api(first + '/rename', {name:'采购订单（本地）'});
  await close(a);
  const b = await api('workspaces', {...run, title:'另一项目', command:'echo saved_second'});
  const second = 'workspaces/' + b.workspace.id;
  await close(b);
  await stop();
  await launch();
  const state = await api('state');
  assert.equal(state.workspaces[0].name, '采购订单（本地）');
  assert.equal(state.workspaces[0].layout, null);
  assert.equal(state.workspaces[0].has_saved_command, true);
  assert.deepEqual(state.terminals, {});
  assert.ok(!JSON.stringify(state).includes('saved_first'));
  const saved = await api(first + '/custom-command');
  assert.equal(saved.shell_profile, run.shell_profile);
  assert.equal(saved.local_cwd, data);
  assert.equal(saved.command, command);
  assert.ok(!readFileSync(join(data, 'state.json'), 'utf8').includes('saved_first'));
  assert.equal((await api(second + '/custom-command')).command, 'echo saved_second');
  assert.equal(readFileSync(join(data, 'once.txt'), 'utf8').trim(), 'once');
  await assert.rejects(api(first + '/terminals', {...run, command:'   '}), /400/);
  assert.equal((await api(first + '/custom-command')).command, command);
  await close(await api(first + '/terminals', {...run, command:'echo temporary', remember_command:false}));
  assert.equal((await api(first + '/custom-command')).command, '');
  assert.equal((await api('custom-command/powershell')).command, 'echo saved_second');
  await api(second + '/custom-command', undefined, 'DELETE');
  assert.equal((await api(second + '/custom-command')).command, '');
  await stop();
  await launch();
  assert.ok((await api('state')).workspaces.every((w:any) => !w.has_saved_command));
  await api(first, undefined, 'DELETE');
  await assert.rejects(api(first + '/custom-command'), /404/);
});

test('a workspace save failure reports the running command without requesting a retry', async t => {
  const {api, data} = await start(t);
  const path = join(data, 'state.json');
  await rm(path, {force:true});
  await mkdir(path);
  const command = echoAndExit('started_once');
  const result = await api('workspaces', {
    kind:'custom', title:'保存失败', command, remember_command:true,
  });
  assert.equal(result.command_saved, false);
  const tid = result.terminal.id;
  await waitFor(async () => (await api('state')).terminals[tid].state === 'exited');
  assert.match((await api('terminals/' + tid + '/output?strip=1')).text, /started_once/);
  assert.deepEqual(Object.keys((await api('state')).terminals), [tid]);
  const url = 'workspaces/' + result.workspace.id + '/custom-command';
  await assert.rejects(api(url, undefined, 'DELETE'), /无法保存工作区/);
  assert.equal((await api(url)).command, command);
});

test('overlapping stop requests schedule only one service transition', async t => {
  const {api} = await start(t);
  const {instance} = await api('ready');
  assert.ok(instance);
  const replies = await Promise.all([api('shutdown', {}), api('shutdown', {})]);
  assert.ok(replies.every(reply => reply.instance === instance));
  assert.equal(replies.filter(reply => reply.pending === false).length, 1);
  assert.equal(replies.filter(reply => reply.pending === true).length, 1);
});
