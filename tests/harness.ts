import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';

async function ports() {
  const servers = [createServer(), createServer()];
  try {
    return await Promise.all(
      servers.map(async (srv) => {
        srv.listen(0, '127.0.0.1');
        await once(srv, 'listening');
        return (srv.address() as AddressInfo).port;
      })
    );
  } finally {
    servers.forEach((server) => server.close());
  }
}

export async function waitFor(test: () => Promise<boolean> | boolean, seconds = 15) {
  const until = Date.now() + seconds * 1000;
  do {
    if (await test()) return;
    await delay(60);
  } while (Date.now() < until);
  throw new Error('Timed out waiting for ' + test.toString().slice(0, 160));
}

export async function start(t: TestContext, config: Record<string, unknown> = {}) {
  const [port, proxy_port] = await ports();
  const url = 'http://127.0.0.1:' + port;
  const data = mkdtempSync(join(tmpdir(), 'cmux 终端-'));
  const env = {
    ...process.env,
    CMUX_WIN_PORT: String(port),
    CMUX_WIN_ROOT: process.cwd(),
    CMUX_WIN_DATA_DIR: data,
    CMUX_WIN_NO_OPEN: '1',
  };
  const executable = resolve(
    'native/service/target/debug/cmux-win' + (process.platform === 'win32' ? '.exe' : '')
  );
  writeFileSync(
    join(data, 'config.json'),
    JSON.stringify({
      port,
      proxy_port,
      shell_profile: process.platform === 'win32' ? 'cmd' : 'powershell',
      ...config,
    })
  );
  const call = (...args: string[]) =>
    execFileSync(executable, args, { env, encoding: 'utf8', timeout: 45_000 }).trim();
  const cli = (...args: string[]) => call('cli', ...args);
  async function api(
    path: string,
    body?: any,
    method: string = body === undefined ? 'GET' : 'POST'
  ): Promise<any> {
    const r = await fetch(url + '/api/' + path, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45_000),
    });
    if (!r.ok) throw new Error(path + ' ' + r.status + ' ' + (await r.text()));
    return r.json();
  }
  let proc: ReturnType<typeof spawn> | undefined;
  let errors = '';
  async function launch() {
    const child = spawn(executable, ['serve'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    proc = child;
    child.stderr.on('data', (d) => (errors += d));
    await waitFor(async () => {
      if (child.exitCode !== null)
        throw new Error('Service failed: ' + (errors || readFileSync(join(data, 'server.log'), 'utf8')));
      try {
        return (await api('ready')).app === 'cmux-win';
      } catch {
        return false;
      }
    });
  }
  async function stop() {
    if (!proc || proc.exitCode !== null) return;
    await api('shutdown', {}).catch(() => proc?.kill());
    await waitFor(() => proc?.exitCode !== null || !!proc?.signalCode, 8);
  }
  t.after(async () => {
    try {
      await stop();
    } finally {
      if (proc?.exitCode === null) proc.kill();
      rmSync(data, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
    }
  });
  await launch();
  return { url, port, proxy_port, data, api, call, cli, launch, stop };
}
