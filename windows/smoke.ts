// Install, exercise and uninstall the actual artifact on a fresh Windows CI runner.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {appendFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync} from 'node:fs';
import {createConnection, createServer} from 'node:net';
import {join, resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {checkInstalled, checkUninstalled, launchStartShortcut, setup, waitForLauncher} from './maintenance-smoke.ts';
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

async function waitFor(condition: () => boolean | Promise<boolean>, description = 'the installed service') {
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline) {
    if (await condition()) return;
    await sleep(200);
  }
  throw new Error('Timed out waiting for ' + description);
}

// Exercise the shipped form through the CLI without saving a server or making a remote request.
export function checkJupyterHttpForm(browser: (...args: string[]) => unknown) {
  const address = 'input[name=jupyter_url]';
  const consent = '#jupyter-allow-http';
  browser('click', '#btn-profiles');
  browser('click', '#profile-new');
  browser('select', '#profile-kind', 'jupyter');
  browser('fill', address, 'http://lab.invalid:8888/');
  browser('wait', '--selector', '#jupyter-http-warning');
  browser('wait', '--selector', consent + ':not(:checked)');
  browser('check', consent);
  browser('fill', address, 'http://second.invalid:8888/');
  browser('wait', '--selector', consent + ':not(:checked)');
  browser('click', '#profile-cancel');
}

async function main() {
  const {LOCALAPPDATA: local, APPDATA: roaming, GITHUB_EVENT_NAME: event} = process.env;
  assert.ok(process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true' && local && roaming &&
    (event === 'push' || event === 'pull_request' || event === 'merge_group'),
    'Use a fresh Windows GitHub Actions runner');
  const disposable = event !== 'push';
  const standard = join(local, 'Programs', 'cmux-win');
  const install = disposable ? join(local, 'Programs', 'cmux 安装测试') : standard;
  const other = join(local, 'Programs', 'cmux other');
  const data = join(local, 'cmux-win');
  for (const dir of [standard, install, other, data]) {
    assert.ok(!existsSync(dir), `Existing directory: ${dir}`);
  }
  checkUninstalled(install, []);
  const {path: installer, version} = findInstaller(resolve('dist'));
  const bin = join(install, 'bin');
  const app = join(install, version);
  const [port, proxyPort] = await freePorts();
  const endpoint = `http://127.0.0.1:${port}`;
  const config = JSON.stringify({port, proxy_port: proxyPort, shell_profile: 'cmd'});
  const templates = '{"templates":[]}';
  const state = join(data, 'state.json');
  const ready = join(data, 'server.ready');
  const flag = join(data, 'auto-update.enabled');
  mkdirSync(data);
  writeFileSync(join(data, 'config.json'), config);
  writeFileSync(join(data, 'templates.json'), templates);
  writeFileSync(state, '{"workspaces":[]}');

  function assertData(expectedState: string) {
    assert.equal(read(join(data, 'config.json')), config);
    assert.equal(read(join(data, 'templates.json')), templates);
    assert.equal(read(state), expectedState);
  }
  function cli(dir: string, command: string, ...args: string[]) {
    return execFileSync(join(dir, 'bin', command + '.exe'), args, {
      cwd: local, encoding: 'utf8', timeout: 45_000, env: {...process.env, CMUX_WIN_NO_OPEN: '1'},
    }).trim();
  }
  function rejectUpdate(action: string) {
    const result = spawnSync(join(bin, 'cmux-win.exe'), ['update', action], {
      cwd: local, encoding: 'utf8', timeout: 40_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    return result.stderr;
  }
  async function uninstall(dir: string, versions: string[]) {
    const before = read(state);
    const exe = join(dir, 'unins000.exe');
    setup(exe);
    // Inno's second process removes the executable after its parent exits.
    await waitFor(() => !existsSync(exe), 'uninstaller cleanup');
    checkUninstalled(dir, versions);
    assertData(before);
  }
  const call = cli.bind(null, install);
  if (disposable) {
    // The actual Python release uses a different launcher and update key.
    const legacy = resolve('dist/legacy', installerName('0.0.1'));
    const previous = resolve('dist/previous', installerName('0.0.0'));
    const broken = resolve('dist/broken', installerName(version));
    for (const file of [legacy, previous, broken]) assert.ok(statSync(file).isFile(), file);
    setup(legacy);
    assert.equal(cli(standard, 'cmux-win', '--version'), '0.0.1');
    const note = {id: 'upgrade', title: '来自 0.0.1'};
    const saved = JSON.stringify({workspaces: [], notifications: [note]});
    writeFileSync(state, saved);
    assert.ok(!existsSync(ready) && await stopped(port));
    setup(installer);
    checkInstalled(standard, version, false);
    assert.equal(read(join(standard, 'bin', 'previous.txt')).trim(), '0.0.1');
    assertData(saved);
    cli(standard, 'cmux-win');
    const pid = Number(read(ready));
    try {
      assert.equal(JSON.parse(cli(standard, 'cmux', 'status')).version, version);
      const response = await fetch(endpoint + '/api/state', {signal: AbortSignal.timeout(10_000)});
      assert.ok(response.ok);
      assert.deepEqual((await response.json() as {notifications: unknown[]}).notifications, [note]);
    } finally {
      cli(standard, 'cmux-win', 'stop');
    }
    await waitFor(() => processExited(pid) && stopped(port));
    await uninstall(standard, ['0.0.1', version]);
    console.log('Upgraded the published 0.0.1 installation and restored its saved notification');

    writeFileSync(state, '{"workspaces":[]}');
    setup(previous, [`/DIR=${install}`, '/TASKS=desktopicon']);
    checkInstalled(install, '0.0.0', true);
    assert.equal(call('cmux-win', '--version'), '0.0.0');
    setup(broken, [], 'refusal');
    checkInstalled(install, '0.0.0', true);
    assert.equal(call('cmux-win', '--version'), '0.0.0');
    assertData('{"workspaces":[]}');
    // A pre-migration launcher must be replaced even though it already exists.
    writeFileSync(join(bin, 'cmux.exe'), 'stale launcher');
  }

  setup(installer);
  checkInstalled(install, version, disposable);
  assert.match(call('cmux', '--help'), /cmux status/);
  assertData('{"workspaces":[]}');
  setup(installer, [`/DIR=${other}`], 'refusal');
  assert.ok(!existsSync(other));
  const panels = join(app, 'static/build/panels.js');
  const originalPanels = readFileSync(panels);
  unlinkSync(panels);
  if (disposable) writeFileSync(join(bin, 'current.txt'), 'corrupt pointer');
  setup(installer);
  assert.deepEqual(readFileSync(panels), originalPanels);
  checkInstalled(install, version, disposable);
  if (disposable) assert.equal(read(join(bin, 'previous.txt')).trim(), '0.0.0');
  assertData('{"workspaces":[]}');
  console.log('Same-version repair restored the missing application file in place');
  for (const file of ['cmux-win.exe', 'cmux-desktop-host.exe', 'cmux-pty.exe', 'node.exe', 'node-LICENSE.txt',
    'worker.mjs', 'node_modules/playwright-core/cli.js', 'static/build/runtime.js', 'static/build/panels.js',
    'static/build/licenses.txt']) {
    assert.ok(statSync(join(app, file)).isFile(), file);
  }
  for (const file of ['config.json', 'state.json', 'templates.json']) assert.ok(!existsSync(join(app, file)), file);
  const meta = JSON.parse(read(join(app, 'installed.json')));
  assert.equal(meta.version, version);
  rawKey(meta.public_key);
  assert.equal(meta.manual_only, disposable);
  assert.equal(call('cmux-win', '--version'), version);
  assert.match(call('cmux-win', 'update', 'status'), /automatic updates: off/);
  if (disposable) {
    for (const action of ['enable', 'install']) {
      assert.match(rejectUpdate(action), /手动安装/);
      assert.ok(!existsSync(flag));
    }
  } else {
    assert.match(call('cmux-win', 'update', 'enable'), /automatic updates: on/);
  }
  assert.match(call('cmux-win', 'update', 'disable'), /automatic updates: off/);

  async function checkUpdate(channel: string) {
    const response = await fetch(endpoint + '/api/update', {signal: AbortSignal.timeout(10_000)});
    assert.ok(response.ok);
    const info = await response.json() as Record<string, unknown>;
    assert.partialDeepStrictEqual(info, {
      installed: true, version, current: version, channel, automatic: false, manual_only: disposable, install_dir: install,
    });
    assert.equal(typeof info.report, 'string');
  }
  const start = performance.now();
  call('cmux-win');
  const cold = Math.round(performance.now() - start);
  console.log('Cold service launch (no WebView), ms', cold);
  let restartedPid = 0;
  try {
    const pid = read(ready);
    const status = JSON.parse(call('cmux', 'status'));
    assert.ok(status.ready && status.version === version && status.port === port);
    setup(join(install, 'unins000.exe'), [], 'refusal');
    assert.equal(read(ready), pid);
    checkInstalled(install, version, disposable);
    await checkUpdate('stable');
    call('cmux-win', 'update', 'channel', 'preview');
    await checkUpdate('preview');
    const change = await fetch(endpoint + '/api/update', {
      method: 'POST', body: JSON.stringify({action: 'channel', channel: 'stable'}),
      headers: {'Content-Type': 'application/json'}, signal: AbortSignal.timeout(10_000),
    });
    assert.ok(change.ok, await change.text());
    await checkUpdate('stable');
    assert.equal(status.pty_backend, 'rust');
    assert.equal(status.config_file, join(data, 'config.json'));
    assert.equal(JSON.parse(call('cmux-win', 'cli', 'status')).version, version);
    assert.match(call('cmux', 'browser', '--help'), /cmux browser/);
    assert.match(call('cmux', 'profiles'), /default/);
    assert.ok('checks' in JSON.parse(call('cmux', 'doctor')));
    assert.equal(JSON.parse(call('cmux', 'resources')).alive, 0);
    const desktop = join(app, 'cmux-desktop-host.exe');
    execFileSync(desktop, ['--check-renderer'], {cwd: app, timeout: 15_000});
    console.log('Installed Windows Terminal control passed its native probe. Starting WebView2 smoke test.');
    // The bridge waits for two animation frames. Keep those frames running
    // if another window covers the test window on the hosted desktop.
    const browserArgs = [process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS,
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'].filter(Boolean).join(' ');
    execFileSync(desktop, ['--smoke', `${endpoint}/?v=${version}`], {
      cwd: app, timeout: 60_000,
      env: {...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: browserArgs},
    });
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
    checkJupyterHttpForm((...args) => call('cmux', 'browser', page.surface, ...args));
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
    assert.equal(JSON.parse(call('cmux', 'resources')).alive, 0);
    const restored = await fetch(endpoint + '/api/state').then(r => r.json()) as {
      terminals: Record<string, {id: string; state: string; recovery?: {cwd: string}}>
    };
    const tab = Object.values(restored.terminals).find(t => t.recovery?.cwd === project);
    assert.ok(tab && tab.state === 'paused');
    const opened = await fetch(endpoint + '/api/terminals/' + tab.id + '/start', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:'{}', signal:AbortSignal.timeout(15_000),
    });
    assert.ok(opened.ok, await opened.text());
    assert.equal(JSON.parse(call('cmux', 'resources')).alive, 1);
  } finally {
    call('cmux-win', 'stop');
  }
  await waitFor(() => processExited(restartedPid) && stopped(port));
  if (disposable) {
    launchStartShortcut();
    await waitFor(() => existsSync(ready), 'Start menu shortcut');
    const launched = Number(read(ready));
    try {
      waitForLauncher(app, launched);
      assert.equal(JSON.parse(call('cmux', 'status')).version, version);
      console.log('Started the service through the Start menu shortcut in a Unicode path');
    } finally {
      call('cmux-win', 'stop');
    }
    await waitFor(() => processExited(launched) && stopped(port), 'shortcut service exit');
    const before = readFileSync(state);
    // Simulate an opt-in inherited from a previous installation.
    writeFileSync(flag, '');
    assert.match(call('cmux-win', 'update', 'status'), /automatic updates: off/);
    // Even an existing, runnable older installation must have the same update key.
    const oldMetadata = join(install, '0.0.0', 'installed.json');
    const original = read(oldMetadata);
    assert.equal(JSON.parse(original).public_key, meta.public_key);
    try {
      writeFileSync(oldMetadata, JSON.stringify({...JSON.parse(original), public_key: '0'.repeat(64)}));
      rejectUpdate('rollback');
      assert.equal(call('cmux-win', '--version'), version);
      assert.ok(existsSync(flag));
    } finally {
      writeFileSync(oldMetadata, original);
    }
    assert.match(call('cmux-win', 'update', 'rollback'), /Selected 0\.0\.0/);
    assert.equal(call('cmux-win', '--version'), '0.0.0');
    assert.match(call('cmux-win', 'update', 'status'), /automatic updates: off/);
    assert.ok(!existsSync(flag));
    assert.deepEqual(readFileSync(state), before);
    console.log('In-place upgrade and rollback preserved workspaces');
  }

  await uninstall(install, disposable ? ['0.0.0', version] : [version]);
  console.log('Windows installer, service, CLI, restart and uninstall passed for', version);
}

if (import.meta.main) await main();
