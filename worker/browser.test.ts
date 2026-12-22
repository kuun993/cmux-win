import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { handle, shutdown } from './handlers.ts';
import type { Service } from './types.ts';

const service: Service = { dataDir: '', port: 8001, async call() { throw new Error('Unexpected RPC'); } };
const cliHeaders = { 'x-cmux-browser': '1', 'content-type': 'application/json' };
const viewHeaders = {
  host: '127.0.0.1:8001', origin: 'http://127.0.0.1:8001', 'x-cmux-view': '1', 'content-type': 'application/json',
};

function post(view: boolean, body: unknown, extra: Record<string, string> = {}) {
  const headers = { ...(view ? viewHeaders : cliHeaders), ...extra };
  return handle({ method: 'POST', path: '/api/browser' + (view ? '/view' : ''), body, headers }, service);
}

async function call(view: boolean, action: string, fields = {}, status = 200) {
  const response = await post(view, { action, ...fields });
  assert.equal(response.status ?? 200, status, response.body.error);
  assert.equal(response.headers?.['cache-control'], 'no-store');
  return response.body;
}

test('CLI and desktop reject foreign requests, dangerous URLs and unsupported desktop actions', async t => {
  t.after(shutdown);
  const invalid: Record<string, string>[] = [
    { origin: 'null' }, { origin: 'http://127.0.0.1:1' }, { 'sec-fetch-site': 'cross-site' },
    { host: 'example.org', origin: 'http://example.org' }, { 'x-cmux-view': '' },
  ];
  for (const extra of invalid) assert.equal((await post(true, { action: 'list' }, extra)).status, 403);
  const blocked: Record<string, string>[] = [
    { origin: '' }, { 'sec-fetch-site': 'same-origin' }, { 'x-cmux-browser': '' }, { 'content-type': 'text/plain' },
  ];
  for (const extra of blocked) assert.equal((await post(false, { action: 'list' }, extra)).status, 403);
  for (const action of ['eval', 'click', 'fill', 'screenshot', 'snapshot']) await call(true, action, {}, 403);
  for (const url of ['file:///tmp/test', 'javascript:alert(1)', 'http://localhost:0', 'http://user@localhost/']) {
    await call(false, 'open', { url }, 400);
  }
  assert.equal((await post(false, [])).status, 400);
  assert.deepEqual(await call(true, 'list'), { surfaces: [] });
});

test('Chromium surfaces preserve CLI refs, isolate pages, transfer control and report navigation status',
  { skip: process.env.CMUX_WIN_BROWSER_TEST !== '1' && process.env.CMUX_BROWSER_TEST !== '1', timeout: 45000 }, async t => {
    const server = createServer((request, response) => {
      if (request.url !== '/page') response.writeHead(404).end('missing');
      else response.setHeader('Content-Type', 'text/html; charset=utf-8').end(
        '<!doctype html><title>Example</title><label>姓名<input id="name"></label>' +
        '<button onclick="document.querySelector(\'p\').textContent=document.querySelector(\'input\').value">' +
        'OK</button><p></p><a href="/absent">error</a>',
      );
    }).listen(0, '127.0.0.1');
    t.after(async () => {
      await shutdown();
      server.close();
    });
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = 'http://127.0.0.1:' + address.port + '/page';
    const pending = call(true, 'list', { known: [] });
    const { surface, http_status } = await call(false, 'open', { url, profile_id: 'demo' });
    assert.equal(http_status, 200);
    assert.equal((await pending).surfaces[0].surface, surface);
    const snap = await call(false, 'snapshot');
    assert.equal(snap.title, 'Example');
    assert.equal(snap.ready_state, 'complete');
    assert.match(snap.snapshot, /姓名/);
    const button = /button "OK" \[ref=(\w+)\]/.exec(snap.snapshot);
    assert.ok(button);
    await call(false, 'fill', { target: '#name', value: '测试' });
    await call(false, 'click', { target: '@' + button[1] });
    await call(false, 'wait', { text: '测试' });
    assert.match((await call(false, 'screenshot')).png, /^iVBORw0KGgo/);
    assert.match((await call(false, 'eval', { expression: 'NaN' }, 400)).error, /JSON/);
    const other = await call(true, 'open', { url });
    assert.equal((await call(false, 'url')).surface, surface);
    assert.equal((await call(false, 'eval', {
      surface: other.surface, expression: 'document.querySelector("input").value',
    })).result, '');
    await call(true, 'text', { surface, text: 'wrong' }, 400);
    await call(true, 'pause', { surface });
    await call(false, 'close', { surface }, 400);
    await call(false, 'eval', { expression: 'document.title' }, 400);
    const frame = await call(true, 'frame', { surface });
    assert.ok(frame.paused && frame.jpeg.startsWith('/9j/'));
    assert.ok(!JSON.stringify((await call(true, 'list')).surfaces).includes('测试'));
    await call(true, 'point', { surface, x: -1, y: 10 }, 400);
    await call(true, 'point', { surface, x: 100, y: 17 });
    await call(true, 'key', { surface, key: 'Control+a' });
    await call(true, 'text', { surface, text: '人工接管' });
    await call(true, 'resume', { surface });
    await call(false, 'click', { target: 'button' });
    await call(false, 'wait', { text: '人工接管' });
    await call(false, 'click', { target: 'a' });
    assert.equal((await call(true, 'verify', { surface })).http_status, 404);
    const waiting = call(false, 'wait', { surface, target: '#never' }, 400);
    await delay(100);
    await call(true, 'close', { surface });
    await waiting;
    await call(true, 'close', { surface: other.surface });
    await call(false, 'open', { url: url + '/absent' }, 400);
    assert.deepEqual(await call(true, 'list'), { surfaces: [] });
  });
