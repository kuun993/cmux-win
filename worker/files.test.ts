import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { handle, shutdown } from './handlers.ts';
import { wslPaths } from './files.ts';
import type { Service } from './types.ts';

async function fixture(t: TestContext) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'cmux-files-'));
  t.after(async () => {
    await shutdown();
    await rm(folder, { recursive: true, force: true });
  });
  const root = path.join(folder, 'my project');
  const name = '笔记.txt';
  await mkdir(root);
  const note = path.join(root, name);
  await writeFile(note, '\ufeffhello\r\n');
  const profile = { id: 'demo', ssh_target: 'test-host', ssh_port: 2202, tmux: false, integration: false };
  const terminals = {
    tab: { spec: { kind: 'shell', local_cwd: root } },
    ssh: { spec: { kind: 'ssh', profile_id: 'demo', binding: ['test-host', 2202, false] } },
    stale: { spec: { kind: 'ssh', profile_id: 'demo', binding: ['old-host', 22, false] } },
  };
  const service: Service = {
    port: 8001, dataDir: folder,
    async call(name) {
      if (name === 'state') return { terminals };
      if (name === 'profiles') return [{ ...profile }];
      throw new Error(name);
    },
  };
  const headers = {
    host: '127.0.0.1:8001', origin: 'http://127.0.0.1:8001',
    'x-cmux-files': '1', 'content-type': 'application/json',
  };
  function request(action: string, body: unknown, extra: Record<string, string> = {}) {
    return handle({ method: 'POST', path: '/api/files/' + action, body, headers: { ...headers, ...extra } }, service);
  }
  async function call(action: string, body: object, status = 200) {
    const response = await request(action, body);
    assert.equal(response.status ?? 200, status, response.body.error);
    assert.equal(response.headers?.['cache-control'], 'no-store');
    return response.body;
  }
  function upload(root: string, file: string, bytes: Buffer) {
    return request('upload', bytes, {
      'content-type': 'application/octet-stream', 'x-cmux-root': root, 'x-cmux-path': encodeURIComponent(file),
    });
  }
  return { request, call, upload, folder, root, note, name, profile };
}

test('same-origin file handles, terminal bindings and traversal checks', async t => {
  const { request, call, upload, root, folder, name } = await fixture(t);
  const invalidHeaders: Record<string, string>[] = [{ origin: 'null' }, { 'x-cmux-files': '' }, { 'sec-fetch-site': 'cross-site' },
    { host: 'example.org', origin: 'http://example.org' }];
  for (const extra of invalidHeaders) {
    assert.equal((await request('open', { path: root }, extra)).status, 403);
  }
  for (const body of [{}, { path: '.' }, { terminal_id: 'none' }, { terminal_id: 'stale' },
    { terminal_id: 'tab', path: folder }, { path: '\\\\host\\share' }]) await call('open', body, 400);
  const opened = await call('open', { terminal_id: 'tab' });
  assert.equal(opened.entries[0].name, name);
  for (const invalid of ['../escape', 'x\\escape', '/tmp', 'C:/escape', 'a//b', 'a:stream', 'AUX',
    'a/.', 'b.', 'b ', 'a\nx', '\\test', '']) {
    assert.equal((await upload(opened.root, invalid, Buffer.from('bad'))).status, 400);
  }
  await symlink(folder, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await upload(opened.root, 'link/escape', Buffer.from('bad'))).status, 403);
  await call('list', { root: opened.root, path: 'link' }, 403);
  await call('close', { root: opened.root });
  await call('list', { root: opened.root }, 403);
  await call('list', { root }, 403);
});

test('BOM, newline preservation, competing saves, size and binary restrictions', async t => {
  const { call, root, name, note } = await fixture(t);
  const target = { root: (await call('open', { path: root })).root, path: name };
  const initial = await call('read', target);
  assert.equal(initial.text, 'hello\n');
  assert.equal(initial.newline, 'CRLF');
  const saved = await call('save', { ...target, revision: initial.revision, text: '再见\n' });
  assert.equal(await readFile(note, 'utf8'), '\ufeff再见\r\n');
  await Promise.all([
    call('save', { ...target, revision: saved.revision, text: 'one' }),
    call('save', { ...target, revision: saved.revision, text: 'two' }, 409),
  ]);
  await writeFile(note, 'external');
  await call('save', { ...target, revision: saved.revision, text: 'stale' }, 409);
  assert.equal(await readFile(note, 'utf8'), 'external');
  const large = '中'.repeat(400000);
  await call('save', { ...target, revision: initial.revision, text: large }, 413);
  await writeFile(note, large);
  const preview = await call('read', target);
  assert.ok(preview.readonly && preview.truncated && large.startsWith(preview.text));
  await writeFile(note, 'a\r\nb\n');
  assert.equal((await call('read', target)).revision, null);
  for (const bytes of [Buffer.from('\0binary'), Buffer.from([255, 254])]) {
    await writeFile(note, bytes);
    await call('read', target, 415);
  }
});

test('binary uploads, copy and download are exact and never overwrite', async t => {
  const { call, request, upload, root } = await fixture(t);
  const source = (await call('open', { path: root })).root;
  await call('mkdir', { root: source, path: '输出' });
  const dest = (await call('open', { path: path.join(root, '输出') })).root;
  const file = '资料 #.bin';
  const data = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  assert.equal((await upload(source, file, data)).body.size, 256);
  assert.equal((await upload(source, file, Buffer.alloc(0))).status, 409);
  const transfer = { source, from_path: file, root: dest, path: '' };
  await call('copy', transfer);
  await call('copy', transfer, 409);
  const result = await request('download', { root: dest, path: file });
  assert.deepEqual(result.body, data);
  assert.equal(result.headers?.['content-type'], 'application/octet-stream');
  assert.equal(result.headers?.['content-disposition'], 'attachment');
});

test('WSL paths are scoped to the selected distribution', () => {
  assert.deepEqual(wslPaths('Ubuntu', '/home/张 三'), {
    location: '\\\\wsl.localhost\\Ubuntu\\home\\张 三', display: '/home/张 三',
  });
  assert.equal(wslPaths('Ubuntu', '\\\\wsl$\\Ubuntu\\home\\张 三').display, '/home/张 三');
  assert.equal(wslPaths('Ubuntu 24.04', 'D:\\项目\\src').display, '/mnt/d/项目/src');
  for (const [distro, name] of [['..', '/home'], ['a\\b', '/'], ['Ubuntu', '/a/../b'],
    ['test', '\\\\server\\dir'], ['Ubuntu', '\\\\wsl$\\Debian\\home']]) {
    assert.throws(() => wslPaths(distro, name));
  }
});

test('SSH stdin protocol runs the remote filesystem program and detects changes of target',
  { skip: process.platform === 'win32' }, async t => {
    const { call, root, folder, name, profile } = await fixture(t);
    const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
    t.after(() => { Object.assign(process.env, saved); });
    await writeFile(path.join(folder, 'ssh'), [
      '#!/bin/sh', 'while [ "$#" -gt 2 ]; do shift; done',
      '[ "$1" = test-host ] || exit 2', 'exec /bin/sh -c "$2"',
    ].join('\n'), { mode: 0o700 });
    process.env.HOME = root;
    process.env.PATH = folder + path.delimiter + saved.PATH;
    const home = await call('open', { terminal_id: 'ssh' });
    assert.equal(home.path, root);
    assert.equal(home.entries[0].name, name);
    const remote = path.join(root, "project ' $HOME");
    await mkdir(remote);
    const key = (await call('open', { path: remote, profile_id: 'demo' })).root;
    const source = (await call('open', { path: root })).root;
    await call('copy', { source, from_path: name, root: key, path: '' });
    const target = { root: key, path: name };
    const doc = await call('read', target);
    await call('save', { ...target, revision: doc.revision, text: '来自远端' });
    assert.deepEqual(await call('download', target), Buffer.from('\ufeff来自远端'));
    profile.ssh_target = 'other.test';
    await call('read', target, 409);
  });
