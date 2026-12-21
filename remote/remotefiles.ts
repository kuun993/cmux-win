#!/usr/bin/env node
/** Standalone optional file service. Run with Node 24 or newer. */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, realpathSync } from 'node:fs';
import { link, lstat, mkdir, open, readFile, realpath, unlink } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';

interface Options {
  roots: string[];
  tokenFile: string;
}

function json(res: ServerResponse, status: number, data: object) {
  const bytes = Buffer.from(JSON.stringify(data));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': bytes.length });
  res.end(bytes);
}

async function authorize(req: IncomingMessage, tokenFile: string) {
  const token = (await readFile(tokenFile, 'utf8').catch(() => '')).trim();
  if (!token || !/^[\x20-\x7e]+$/.test(token)) return 503;
  const actual = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from('Bearer ' + token);
  return expected.length === actual.length && timingSafeEqual(expected, actual) ? 200 : 401;
}

function contained(roots: string[], name: string) {
  return roots.some(root => {
    const relative = path.relative(root, name);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  });
}

// Resolve the longest existing ancestor before creating upload directories.
// A dangling link must not be treated as an ordinary missing path.
async function allowed(roots: string[], name: string) {
  if (!name || name.includes('\0')) return null;
  const target = path.resolve(name);
  let current = target;
  while (true) {
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (info) {
      const base = await realpath(current).catch(() => null);
      if (!base) return null;
      const result = path.resolve(base, path.relative(current, target));
      return contained(roots, result) ? result : null;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function download(res: ServerResponse, roots: string[], raw: string) {
  const file = await allowed(roots, raw);
  const handle = file && await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!file || !handle) return json(res, 404, { error: 'file not found' });
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return json(res, 404, { error: 'file not found' });
    const name = encodeURIComponent(path.basename(file)).replaceAll("'", '%27');
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': "attachment; filename*=UTF-8''" + name,
    });
    await pipeline(handle.createReadStream(), res);
  } finally {
    await handle.close();
  }
}

// Linking the complete staging file publishes it atomically without overwriting
// an existing file, even when simultaneous uploads use identical names.
async function publish(temp: string, target: string) {
  const { dir, name, ext } = path.parse(target);
  for (let n = 0; ; n++) {
    const candidate = n ? path.join(dir, name + '-' + n + ext) : target;
    try {
      await link(temp, candidate);
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

async function upload(req: IncomingMessage, res: ServerResponse, roots: string[], raw: string) {
  if (!raw) return json(res, 400, { error: 'path required' });
  const target = await allowed(roots, raw);
  if (!target) return json(res, 403, { error: 'path not allowed' });
  if ((await lstat(target).catch(() => null))?.isDirectory())
    return json(res, 400, { error: 'target is a directory' });
  const length = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(length) || length <= 0) return json(res, 400, { error: 'empty body' });
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true });
  if ((await realpath(parent)) !== parent) return json(res, 403, { error: 'path not allowed' });
  const temp = path.join(parent, '.cmux-' + randomUUID() + '.part');
  const handle = await open(temp, 'wx', 0o600);
  let file: string;
  try {
    const output = handle.createWriteStream();
    await pipeline(req, output);
    if (output.bytesWritten !== length) return json(res, 400, { error: 'incomplete body' });
    file = await publish(temp, target);
  } finally {
    await handle.close();
    await unlink(temp).catch(() => {});
  }
  json(res, 200, { path: file, size: length });
}

function reject(socket: Duplex, status: number) {
  socket.end('HTTP/1.1 ' + status + ' Error\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

async function tunnel(req: IncomingMessage, socket: Duplex, head: Buffer, tokenFile: string) {
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method !== 'GET' || url.pathname !== '/tunnel' || req.headers.upgrade?.toLowerCase() !== 'tunnel')
    return reject(socket, 400);
  const auth = await authorize(req, tokenFile);
  if (auth !== 200) return reject(socket, auth);
  const raw = url.searchParams.get('port') || '';
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port < 1 || port > 65535) return reject(socket, 400);
  if (socket.destroyed) return;
  let connected = false;
  const upstream = createConnection({ host: '127.0.0.1', port });
  socket.on('close', () => upstream.destroy());
  upstream.setTimeout(10000, () => upstream.destroy(new Error('timeout')));
  upstream.on('error', () => connected ? socket.destroy() : reject(socket, 502));
  upstream.once('connect', () => {
    connected = true;
    upstream.setTimeout(0);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tunnel\r\n\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
}

export function createFileServer(options: Options) {
  const roots = options.roots.filter(root => root.trim()).map(root => {
    try { return realpathSync(root); }
    catch { return path.resolve(root); }
  });
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url || '/', 'http://localhost');
    const auth = await authorize(req, options.tokenFile);
    if (auth !== 200) return json(res, auth, { error: auth === 503 ? 'token missing' : 'unauthorized' });
    const raw = url.searchParams.get('path') || '';
    if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, roots });
    if (req.method === 'GET' && url.pathname === '/download') return download(res, roots, raw);
    if (req.method === 'PUT' && url.pathname === '/upload') return upload(req, res, roots, raw);
    return json(res, 404, { error: 'not found' });
  }
  const server = createServer((req, res) => {
    handle(req, res).catch((error: NodeJS.ErrnoException) => {
      if (res.headersSent || res.destroyed) return res.destroy();
      if (error.code === 'EACCES' || error.code === 'EPERM') return json(res, 403, { error: 'permission denied' });
      json(res, 500, { error: 'file operation failed' });
    });
  });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    tunnel(req, socket, head, options.tokenFile).catch(() => reject(socket, 400));
  });
  return server;
}

if (import.meta.main) {
  const host = process.env.CMUX_FILES_HOST || '0.0.0.0';
  const port = Number(process.env.CMUX_FILES_PORT || 18793);
  const server = createFileServer({
    tokenFile: process.env.CMUX_FILES_TOKEN_FILE || path.join(homedir(), '.codex/ws-token'),
    roots: (process.env.CMUX_FILES_ROOTS ?? '/home,/tmp,/apps,/workspace').split(','),
  });
  server.listen(port, host, () => console.error('cmux-win remote files listening on ' + host + ':' + port));
}
