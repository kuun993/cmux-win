// Install, exercise and uninstall the actual artifact on a fresh Windows CI runner.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {createConnection, createServer} from 'node:net';
import {join, resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {findInstaller, installerName, rawKey} from './release.ts';
import {exercise} from './soak.ts';

function read(path: string) {
  return readFileSync(path, 'utf8');
}

async function freePorts() {
  const listeners = [createServer(), createServer()];
  try {
    return await Promise.all(listeners.map(async listener => {
      listener.listen(0, '127.0.0.1');
      await once(listener, 'listening');
      const address = listener.address();
      assert.ok(address && typeof address === 'object');
      return address.port;
    }));
  } finally {
    await Promise.all(listeners.map(listener => listener[Symbol.asyncDispose]()));
  }
}

async function stopped(port: number) {
  const client = createConnection(port, '127.0.0.1');
  try {
    await once(client, 'connect');
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw error;
    return true;
  } finally {
    client.destroy();
  }
}

function processExited(pid: number) {
  try {
    process.kill(pid, 0); // Probe only. The service may still be flushing state after closing its socket.
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    return true;
  }
}

async function waitFor(condition: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline) {
    if (await condition()) return;
    await sleep(200);
  }
  throw new Error('Timed out waiting for the installed service');
}

function registry() {
  const result = execFileSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
    $ErrorActionPreference = 'Stop'
    $user = [Microsoft.Win32.Registry]::CurrentUser
    $record = @{path = $user.OpenSubKey('Environment').GetValue('Path', '')}
    foreach ($prefix in @('', 'Background\')) {
      $key = $user.OpenSubKey('Software\Classes\Directory\' + $prefix + 'shell\cmux-win\command')
      if ($key) { $record['menu' + $prefix] = $key.GetValue('') }
    }
    $record | ConvertTo-Json -Compress
  `], {encoding: 'utf8', timeout: 15_000});
  const values: Record<string, string> = JSON.parse(result);
  return {path: values.path.toLowerCase().split(';'), values};
}

async function main() {
  const {LOCALAPPDATA: local, APPDATA: roaming} = process.env;
  assert.ok(process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true' && local && roaming,
    'Use a fresh Windows GitHub Actions runner');
  const install = join(local, 'Programs', 'cmux-win');
  const data = join(local, 'cmux-win');
  assert.ok(!existsSync(install) && !existsSync(data), 'Existing installation or data directory');
  const {path: installer, version} = findInstaller(resolve('dist'));
  const bin = join(install, 'bin');
  const app = join(install, version);
  const shortcut = join(roaming, 'Microsoft/Windows/Start Menu/Programs/cmux-win.lnk');
  const [port, proxyPort] = await freePorts();
  const config = JSON.stringify({port, proxy_port: proxyPort, shell_profile: 'cmd'});
  const templates = '{"templates":[]}';
  const state = join(data, 'state.json');
  mkdirSync(data);
  writeFileSync(join(data, 'config.json'), config);
  writeFileSync(join(data, 'templates.json'), templates);
  writeFileSync(state, '{"workspaces":[]}');

  function call(command: string, ...args: string[]) {
    return execFileSync(join(bin, command + '.exe'), args, {
      cwd: local, encoding: 'utf8', timeout: 45_000, env: {...process.env, CMUX_WIN_NO_OPEN: '1'},
    }).trim();
  }
  const options = ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/SP-', '/NORESTART'];
  const previous = resolve('dist/previous', installerName('0.0.0'));
  if (existsSync(previous)) {
    execFileSync(previous, options, {timeout: 180_000});
    assert.equal(call('cmux-win', '--version'), '0.0.0');
    // A pre-migration launcher must be replaced even though it already exists.
    writeFileSync(join(bin, 'cmux.exe'), 'stale launcher');
  }
  const log = installer + '.log';
  try {
    execFileSync(installer, [...options, `/LOG=${log}`], {timeout: 180_000});
  } catch (error) {
    if (existsSync(log)) console.error(read(log).slice(-3000));
    throw error;
  }
  const registered = registry();
  assert.ok(registered.path.includes(bin.toLowerCase()));
  for (const [prefix, folder] of [['', '%1'], ['Background\\', '%V']]) {
    assert.equal(registered.values['menu' + prefix], `"${join(bin, 'cmux-desktop.exe')}" --folder "${folder}\\."`);
  }
  assert.ok(existsSync(join(bin, 'cmux-desktop.exe')) && existsSync(shortcut));
  assert.equal(read(state), '{"workspaces":[]}');
  assert.equal(read(join(data, 'templates.json')), templates);
  for (const file of ['cmux-win.exe', 'cmux-desktop-host.exe', 'cmux-pty.exe', 'node.exe', 'node-LICENSE.txt',
    'worker.mjs', 'node_modules/playwright-core/cli.js', 'static/build/runtime.js', 'static/build/panels.js',
    'static/build/licenses.txt']) {
    assert.ok(statSync(join(app, file)).isFile(), file);
  }
  for (const file of ['config.json', 'state.json', 'templates.json']) assert.ok(!existsSync(join(app, file)), file);
  const meta = JSON.parse(read(join(app, 'installed.json')));
  assert.equal(meta.version, version);
  rawKey(meta.public_key);
  assert.equal(call('cmux-win', '--version'), version);
  assert.match(call('cmux-win', 'update', 'status'), /automatic updates: off/);
  assert.match(call('cmux-win', 'update', 'enable'), /automatic updates: on/);
  assert.match(call('cmux-win', 'update', 'disable'), /automatic updates: off/);

  const endpoint = `http://127.0.0.1:${port}`;
  const ready = join(data, 'server.ready');
  const start = performance.now();
  call('cmux-win');
  const cold = Math.round(performance.now() - start);
  console.log('Cold service launch (no WebView), ms', cold);
  let restartedPid = 0;
  try {
    const pid = read(ready);
    const status = JSON.parse(call('cmux', 'status'));
    assert.ok(status.ready && status.version === version && status.port === port);
    assert.equal(status.pty_backend, 'rust');
    assert.equal(status.config_file, join(data, 'config.json'));
    assert.equal(JSON.parse(call('cmux-win', 'cli', 'status')).version, version);
    assert.match(call('cmux', 'browser', '--help'), /cmux browser/);
    assert.match(call('cmux', 'profiles'), /default/);
    assert.ok('checks' in JSON.parse(call('cmux', 'doctor')));
    assert.equal(JSON.parse(call('cmux', 'resources')).alive, 0);
    execFileSync(join(app, 'cmux-desktop-host.exe'), ['--smoke', `${endpoint}/?v=${version}`],
      {cwd: app, timeout: 60_000});
    assert.equal(read(ready), pid);
    assert.ok(JSON.parse(call('cmux', 'status')).ready);
    console.log('Tauri rendered the workbench, tested hotkeys and tray, and closed without stopping the service');
    const metrics = await exercise(port);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Cold service launch (no WebView) ${cold} ms. ` +
        `${metrics.alive} independent CMD sessions. Workspace activation API p95 ${metrics.activate_p95_ms} ms.\n`);
    }

    const project = join(local, 'Project & space');
    mkdirSync(project);
    call('cmux-win', '--folder', project);
    assert.match(call('cmux', 'list'), /Project & space/);
    const page = JSON.parse(call('cmux', 'browser', 'open', endpoint));
    assert.equal(page.http_status, 200);
    const snapshot = JSON.parse(call('cmux', 'browser', 'snapshot', '--surface', page.surface));
    assert.equal(snapshot.ready_state, 'complete');
    assert.match(snapshot.title, /cmux-win/);
    assert.match(snapshot.snapshot, /cmux-win/);
    assert.ok(JSON.parse(call('cmux', 'browser', 'close', '--surface', page.surface)).closed);
    const index = await fetch(endpoint + '/', {signal: AbortSignal.timeout(10_000)});
    assert.ok(index.ok && (await index.text()).includes('/static/app.js?v=' + version));
    const vendor = await fetch(endpoint + '/static/vendor/xterm.js', {signal: AbortSignal.timeout(10_000)});
    assert.ok(vendor.ok && (await vendor.bytes()).length > 10_000);
    const restart = await fetch(endpoint + '/api/restart', {
      method: 'POST', body: '{}', headers: {'Content-Type': 'application/json'}, signal: AbortSignal.timeout(10_000),
    });
    assert.ok(restart.ok && (await restart.json() as {ok: boolean}).ok);
    await waitFor(() => {
      try {
        const value = read(ready);
        if (value === pid || !/^[1-9]\d*$/.test(value)) return false;
        restartedPid = Number(value);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return false;
      }
    });
    assert.equal(JSON.parse(call('cmux', 'status')).version, version);
    assert.match(call('cmux', 'list'), /Project & space/);
    assert.equal(JSON.parse(call('cmux', 'resources')).alive, 1);
  } finally {
    call('cmux-win', 'stop');
  }
  await waitFor(() => processExited(restartedPid) && stopped(port));
  if (existsSync(previous)) {
    const before = readFileSync(state);
    call('cmux-win', 'update', 'enable');
    // Even an existing, runnable older installation must have the same update key.
    const oldMetadata = join(install, '0.0.0', 'installed.json');
    const original = read(oldMetadata);
    assert.equal(JSON.parse(original).public_key, meta.public_key);
    try {
      writeFileSync(oldMetadata, JSON.stringify({version: '0.0.0', public_key: '0'.repeat(64)}));
      const rejected = spawnSync(join(bin, 'cmux-win.exe'), ['update', 'rollback'], {
        cwd: local, encoding: 'utf8', timeout: 40_000,
      });
      assert.ifError(rejected.error);
      assert.equal(rejected.status, 1);
      assert.equal(call('cmux-win', '--version'), version);
      assert.match(call('cmux-win', 'update', 'status'), /automatic updates: on/);
    } finally {
      writeFileSync(oldMetadata, original);
    }
    assert.match(call('cmux-win', 'update', 'rollback'), /Selected 0\.0\.0/);
    assert.equal(call('cmux-win', '--version'), '0.0.0');
    assert.match(call('cmux-win', 'update', 'status'), /automatic updates: off/);
    assert.deepEqual(readFileSync(state), before);
    console.log('In-place upgrade and rollback preserved workspaces');
  }

  execFileSync(join(install, 'unins000.exe'), options, {timeout: 120_000});
  const unregistered = registry();
  assert.ok(!unregistered.path.includes(bin.toLowerCase()));
  assert.ok(!Object.keys(unregistered.values).some(name => name.startsWith('menu')));
  assert.ok(!existsSync(shortcut));
  assert.equal(read(join(data, 'config.json')), config);
  assert.equal(read(join(data, 'templates.json')), templates);
  assert.ok(existsSync(state));
  console.log('Windows installer, service, CLI, restart and uninstall passed for', version);
}

if (import.meta.main) await main();
