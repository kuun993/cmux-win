import assert from 'node:assert/strict';
import test from 'node:test';
import {api, parseInit, parseStateEvent} from '../../frontend/runtime/protocol.ts';
import {Channel, connectState} from '../../frontend/runtime/socket.ts';

const terminal = {id: 't-1', workspace_id: 'w-1', state: 'idle', alive: true, kind: 'shell', spec: {}};

test('init only applies to the current terminal', () => {
  const text = JSON.stringify({type: 'init', terminal});
  assert.deepEqual(parseInit(text, 't-1'), terminal);
  assert.equal(parseInit(text, 't-2'), undefined);
  assert.equal(parseInit('null', 't-1'), undefined);
});

test('unknown events and incomplete snapshots cannot clear live workspaces', () => {
  const state = {
    workspaces: [{id: 'w-1', name: 'project', layout: null}],
    terminals: {'t-1': terminal}, notifications: [], active_workspace: 'w-1'
  };
  const event = {type: 'state', state};
  assert.deepEqual(parseStateEvent(JSON.stringify(event)), event);
  assert.equal(parseStateEvent('truncated'), undefined);
  for (const invalid of [{...event, state: {}}, {type:'unknown'}, {type:'terminal'}, {type:'notifications',notifications:[null]}]) {
    assert.equal(parseStateEvent(JSON.stringify(invalid)), undefined);
  }
  state.terminals['t-2'] = terminal;
  assert.equal(parseStateEvent(JSON.stringify(event)), undefined);
});

test('HTTP errors preserve server messages and invalid responses are rejected', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({error:'终端已关闭'}, {status:409}));
  await assert.rejects(api('/api/state'), /终端已关闭/);
  fetch.mock.mockImplementation(async () => new Response('invalid'));
  await assert.rejects(api('/api/state'), /工作区数据不完整/);
});

test('disconnects never replay input, and disposal cancels stale callbacks', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const old = globalThis.WebSocket;
  t.after(() => {globalThis.WebSocket = old; delete globalThis.location;});
  const sockets = [];
  globalThis.location = {protocol: 'http:', host: '127.0.0.1:12345'};
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(url) { this.url = url; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.onclose(); }
  };
  const received = [];
  const channel = new Channel('/ws/terminal/t', {receive: data => received.push(data)});
  sockets[0].onopen();
  const frame = {type: 'input', data: '中文💡'};
  assert.equal(channel.send(frame), true);
  assert.deepEqual(sockets[0].sent, [frame]);
  sockets[0].close();
  assert.equal(channel.send(frame), false);
  t.mock.timers.tick(500);
  sockets[1].onopen();
  assert.deepEqual(sockets[1].sent, []);
  sockets[0].onmessage({data: 'old'});
  sockets[1].onmessage({data: 'new'});
  assert.deepEqual(received, ['new']);
  sockets[1].close();
  channel.dispose();
  t.mock.timers.tick(5000);
  assert.equal(sockets.length, 2);
  const broadcast = connectState(msg => received.push(msg));
  sockets[2].onmessage({data:'{"type":"wake"}'});
  assert.deepEqual(received.at(-1), {type:'wake'});
  broadcast.dispose();
  t.mock.timers.tick(5000);
  assert.equal(sockets.length, 3);
  const slow = new Channel('/ws/terminal/slow', {receive: data => received.push(data)});
  sockets[3].onopen();
  slow.pause();
  sockets[3].onmessage({data:'after pause'});
  t.mock.timers.tick(10000);
  assert.equal(sockets.length, 4);
  assert.equal(slow.send(frame), false);
  assert.deepEqual(received.at(-1), {type:'wake'});
  slow.resume();
  slow.resume();
  sockets[4].onopen();
  assert.equal(sockets.length, 5);
  assert.deepEqual(sockets[4].sent, []);
  slow.pause();
  slow.dispose();
  slow.resume();
  assert.equal(sockets.length, 5);
});

import {findLeafByTerminal, iterLeaves, summarize} from '../../frontend/runtime/layout.ts';

test('nested workspaces preserve visual order, active pane and state priority', () => {
  const pane = id => ({type: 'leaf', id, active: 0, tabs: [id + '-t']});
  const split = (a, b) => ({type: 'split', dir: 'row', ratio: .5, a, b});
  const ws = {id: 'w', name: 'dev', layout: split(split(pane('a'), pane('b')), pane('c'))};
  assert.deepEqual(iterLeaves(ws.layout).map(leaf => leaf.id), ['a', 'b', 'c']);
  assert.equal(findLeafByTerminal(ws, 'b-t').id, 'b');
  assert.equal(findLeafByTerminal(ws, 'unknown'), null);
  const terms = {'a-t': {state:'paused'}, 'b-t': {state:'blocked'}, 'c-t': {state:'working'}};
  assert.deepEqual(summarize(ws, terms), {count: 3, state: 'blocked'});
  terms['c-t'].state = 'failed';
  assert.equal(summarize(ws, terms).state, 'failed');
  assert.equal(summarize(ws, {'a-t':{state:'restoring'}}).state, 'restoring');
  const paused = {state:'paused', kind:'shell'};
  assert.equal(summarize(ws, {'a-t':paused, 'b-t':paused, 'c-t':paused}).state, 'recoverable');
  assert.equal(summarize(ws, {'a-t':paused, 'b-t':{state:'working'}}).state, 'working');
  const child = {state:'working', activity_source:'process'};
  const program = {state:'idle', activity_source:'program'};
  assert.equal(summarize(ws, {'a-t': child}).state, 'process');
  assert.equal(summarize(ws, {'b-t': program}).state, 'ready');
  for (const state of ['working', 'blocked', 'done', 'error']) {
    program.state = state;
    assert.equal(summarize(ws, {'a-t': child, 'b-t': program}).state, state);
  }
  assert.equal(summarize(ws, {'a-t': {state:'working'}}).state, 'working');
  assert.deepEqual(iterLeaves(null), []);
});
