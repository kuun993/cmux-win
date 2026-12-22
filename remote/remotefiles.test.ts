import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createFileServer } from './remotefiles.ts';

async function listen(t: TestContext, server: Server) {
  t.after(() => { server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'cmux-remote-')));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const root = path.join(dir, 'allowed');
  const tokenFile = path.join(dir, 'fixture');
  await mkdir(root);
  await writeFile(tokenFile, 'test-only\n');
  const port = await listen(t, createFileServer({ roots: [root], tokenFile }));
  const url = 'http://127.0.0.1:' + port;
  const headers = { authorization: 'Bearer test-only' };
  const upload = (file: string, body: string) =>
    fetch(url + '/upload?path=' + encodeURIComponent(file), { method: 'PUT', headers, body });
  const download = (file: string) => fetch(url + '/download?path=' + encodeURIComponent(file), { headers });
  return { dir, root, tokenFile, url, headers, upload, download, port };
}

test('reload credentials and confine downloads and uploads to allowed roots', async t => {
  const { root, tokenFile, url, headers, upload, download } = await fixture(t);
  assert.equal((await fetch(url + '/health')).status, 401);
  assert.deepEqual(await (await fetch(url + '/health', { headers })).json(), { ok: true, roots: [root] });
  assert.equal((await download(tokenFile)).status, 404);
  assert.equal((await upload(tokenFile, 'x')).status, 403);
  assert.equal((await upload(path.join(root, 'empty'), '')).status, 400);
  await writeFile(tokenFile, 'rotated');
  assert.equal((await fetch(url + '/health', { headers })).status, 401);
  await rm(tokenFile);
  assert.equal((await fetch(url + '/health', { headers })).status, 503);
});

test('refuse symlinks leaving the configured root', { skip: process.platform === 'win32' }, async t => {
  const { dir, root, upload, download } = await fixture(t);
  const link = path.join(root, 'link');
  await symlink(dir, link);
  assert.equal((await download(path.join(link, 'fixture'))).status, 404);
  assert.equal((await upload(path.join(link, 'new', 'file'), 'secret')).status, 403);
  const broken = path.join(root, 'missing');
  await symlink(path.join(dir, 'broken'), broken);
  assert.equal((await upload(path.join(broken, 'file'), 'secret')).status, 403);
});

test('publish concurrent uploads without overwriting existing files', async t => {
  const { root, upload, download } = await fixture(t);
  const folder = path.join(root, 'new folder');
  const target = path.join(folder, '你好.txt');
  const results = await Promise.all(['first', 'second', 'third'].map(async body => {
    const result = await upload(target, body);
    assert.equal(result.status, 200);
    const record = await result.json() as { path: string; size: number };
    assert.equal(record.size, body.length);
    const response = await download(record.path);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), body);
    return record.path;
  }));
  assert.equal(new Set(results).size, 3);
  assert.deepEqual((await readdir(folder)).sort(), ['你好-1.txt', '你好-2.txt', '你好.txt']);
});

test('upgrade only authenticated preview requests and preserve bytes following headers', async t => {
  const { port } = await fixture(t);
  const upstream = await listen(t, createServer(socket => socket.pipe(socket)));
  async function request(token: string, target: number) {
    const socket = connect(port, '127.0.0.1');
    socket.write('GET /tunnel?port=' + target + ' HTTP/1.1\r\nHost: localhost\r\n' +
      'Authorization: Bearer ' + token + '\r\nConnection: Upgrade\r\nUpgrade: tunnel\r\n\r\nhello');
    let data = '';
    for await (const chunk of socket) {
      data += chunk;
      if (data.endsWith('hello')) break;
    }
    return data;
  }
  assert.match(await request('wrong', upstream), /^HTTP\/1.1 401/);
  assert.match(await request('test-only', 0), /^HTTP\/1.1 400/);
  const response = await request('test-only', upstream);
  assert.match(response, /^HTTP\/1.1 101/);
  assert.ok(response.endsWith('\r\n\r\nhello'));
});
