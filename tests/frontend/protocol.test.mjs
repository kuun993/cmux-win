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
  assert.deepEqual(iterLeaves(null), []);
});
