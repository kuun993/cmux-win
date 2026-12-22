// Windows integration checks for the per-user installer and uninstaller.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {join, resolve} from 'node:path';

export function setup(exe: string, args: string[] = [], expected: 'success' | 'refusal' = 'success') {
  const log = resolve('dist', 'setup.log');
  const result = spawnSync(exe, [
    '/VERYSILENT', '/SUPPRESSMSGBOXES', '/SP-', '/NORESTART', '/LANG=english', `/LOG=${log}`, ...args,
  ], {timeout: 180_000});
  try {
    assert.ifError(result.error);
    assert.notEqual(result.status, null);
    assert.equal(result.status === 0, expected === 'success',
      `Expected ${expected} from ${exe} ${args.join(' ')}, exit ${result.status}`);
  } catch (error) {
    if (existsSync(log)) console.error(readFileSync(log, 'utf8').slice(-3000));
    throw error;
  }
}

export function launchStartShortcut() {
  execFileSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
    $ErrorActionPreference = 'Stop'
    $env:CMUX_WIN_NO_OPEN = '1'
    $shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'cmux-win.lnk'
    Start-Process -FilePath $shortcut
  `], {stdio: 'ignore', timeout: 20_000});
}

// The desktop shim launches a second process which polls /api/ready. The
// service writes server.ready *before* that process observes the response.
// Keep it running until the launcher has seen readiness and exited normally.
export function waitForLauncher(app: string, servicePid: number) {
  assert.ok(Number.isSafeInteger(servicePid) && servicePid > 0);
  execFileSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
    $ErrorActionPreference = 'Stop'
    $instances = @(Get-Process -Name cmux-win -ErrorAction SilentlyContinue |
      Where-Object { $_.Path -eq $env:CMUX_TEST_BINARY })
    if ([int]$env:CMUX_TEST_PID -notin $instances.Id) { throw 'The shortcut service exited prematurely' }
    foreach ($instance in $instances) {
      if ($instance.Id -ne [int]$env:CMUX_TEST_PID -and !$instance.WaitForExit(15000)) {
        throw "The shortcut launcher is still running (PID $($instance.Id))"
      }
    }
  `], {
    timeout: 25_000,
    env: {...process.env, CMUX_TEST_BINARY: join(app, 'cmux-win.exe'), CMUX_TEST_PID: String(servicePid)},
  });
}

// Read the targets without invoking any shortcut or registry command.
function registration() {
  const result = execFileSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $user = [Microsoft.Win32.Registry]::CurrentUser
    $record = @{path = $user.OpenSubKey('Environment').GetValue('Path', '')}
    foreach ($prefix in @('', 'Background\')) {
      $key = $user.OpenSubKey('Software\Classes\Directory\' + $prefix + 'shell\cmux-win\command')
      if ($key) { $record['menu' + $prefix] = $key.GetValue('') }
    }
    $app = $user.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Uninstall\cmux-win_is1')
    if ($app) {
      foreach ($field in 'DisplayName', 'DisplayVersion', 'InstallLocation', 'UninstallString') {
        $record[$field] = $app.GetValue($field, '')
      }
    }
    $links = @{
      start = Join-Path ([Environment]::GetFolderPath('Programs')) 'cmux-win.lnk'
      uninstall = Join-Path ([Environment]::GetFolderPath('Programs')) 'Uninstall cmux-win.lnk'
      desktop = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'cmux-win.lnk'
    }
    # WScript.Shell.TargetPath can replace Chinese characters with '?' on
    # en-US runners. Resolve the link through Explorer's Unicode shell API.
    $shell = New-Object -ComObject Shell.Application
    foreach ($link in $links.GetEnumerator()) {
      if (Test-Path -LiteralPath $link.Value) {
        $folder = $shell.NameSpace([IO.Path]::GetDirectoryName($link.Value))
        $item = $folder.ParseName([IO.Path]::GetFileName($link.Value))
        $record[$link.Key] = $item.GetLink.Path
      }
    }
    $record | ConvertTo-Json -Compress
  `], {encoding: 'utf8', timeout: 15_000});
  const {path, ...values}: Record<string, string> = JSON.parse(result);
  return {path: path.toLowerCase().split(';'), values};
}

export function checkInstalled(install: string, version: string, desktop: boolean) {
  const bin = join(install, 'bin');
  const launcher = join(bin, 'cmux-desktop.exe');
  const uninstall = join(install, 'unins000.exe');
  const {path, values} = registration();
  assert.equal(path.filter(entry => entry === bin.toLowerCase()).length, 1, 'Exactly one user PATH entry');
  for (const [prefix, folder] of [['', '%1'], ['Background\\', '%V']]) {
    assert.equal(values['menu' + prefix], `"${launcher}" --folder "${folder}\\."`);
  }
  assert.equal(readFileSync(join(bin, 'current.txt'), 'utf8').trim(), version);
  assert.ok(existsSync(launcher) && existsSync(uninstall));
  assert.equal(values.start, launcher);
  assert.equal(values.uninstall, uninstall);
  assert.equal(values.desktop, desktop ? launcher : undefined);
  assert.match(values.DisplayName, /cmux-win/);
  assert.equal(values.DisplayVersion, version);
  assert.equal(values.InstallLocation.replace(/\\$/, ''), install);
  assert.equal(values.UninstallString, `"${uninstall}"`);
}

export function checkUninstalled(install: string, versions: string[]) {
  const bin = join(install, 'bin');
  const {path, values} = registration();
  assert.ok(!path.includes(bin.toLowerCase()));
  assert.deepEqual(values, {}, 'Unexpected cmux-win registry entries or shortcuts');
  for (const file of ['cmux-win.exe', 'cmux.exe', 'cmux-desktop.exe', 'current.txt', 'previous.txt']) {
    assert.ok(!existsSync(join(bin, file)), file);
  }
  for (const version of versions) {
    for (const file of ['cmux-win.exe', 'installed.json', 'node.exe', 'python.exe']) {
      assert.ok(!existsSync(join(install, version, file)), `${version}/${file}`);
    }
  }
}
