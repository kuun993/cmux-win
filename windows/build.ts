// Build a per-user Windows x64 installer from a clean checkout with Node.js 24.
import {execFileSync} from 'node:child_process';
import {generateKeyPairSync, hash} from 'node:crypto';
import {copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {rawKey, releaseVersion} from './release.ts';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist');
const target = join(dist, 'cargo');
const inno = 'https://github.com/jrsoftware/issrc/releases/download/is-6_7_4/innosetup-6.7.4.exe';
const innoSha = 'a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c';
const binaries = ['cmux-win.exe', 'cmux-desktop-host.exe', 'cmux-pty.exe'];

function run(command: string, ...args: string[]) {
  execFileSync(command, args, {cwd: root, stdio: 'inherit'});
}

async function download(url: string, digest: string, path: string) {
  const response = await fetch(url, {signal: AbortSignal.timeout(120_000)});
  if (!response.ok) throw new Error(`Download of ${path} returned HTTP ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (hash('sha256', data) !== digest) throw new Error(`Unexpected SHA-256 for ${path}`);
  writeFileSync(path, data, {flag: 'wx'});
}

// CI.Microsoft.Terminal.Wpf repack of microsoft/terminal @ 9ae724aa.
// Only use the pinned native control, without the managed WPF wrapper.
async function installTerminalControl(work: string, app: string) {
  const file = join(work, 'terminal.nupkg');
  await download('https://api.nuget.org/v3-flatcontainer/ci.microsoft.terminal.wpf/1.25.260303002/ci.microsoft.terminal.wpf.1.25.260303002.nupkg',
    '3e639a019607432552f8bb3385b51d065ff8cb19608d4c7e17528c9481a10545', file);
  // Use the same PowerShell as the Windows runner. Its legacy powershell.exe
  // can lack Get-FileHash. Only fall back if PowerShell 7 is not installed.
  const args = ['-NoProfile', '-NonInteractive', '-File', join(root, 'windows', 'terminal-control.ps1'),
    '-Package', file, '-Destination', join(app, 'Microsoft.Terminal.Control.dll')];
  try {
    run('pwsh.exe', ...args);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    run('powershell.exe', ...args);
  }
  const license = 'Windows-Terminal-LICENSE.txt';
  copyFileSync(join(root, 'windows', license), join(app, license));
}

async function installCompiler(work: string) {
  const setup = join(work, 'inno.exe');
  await download(inno, innoSha, setup);
  await download('https://raw.githubusercontent.com/jrsoftware/issrc/is-6_7_4/Files/Languages/Unofficial/ChineseSimplified.isl',
    '7d544b9bb1d142cfa11f2e5d3cc8abe2e55f8e066c5124e3772675aa236e1278', join(work, 'ChineseSimplified.isl'));
  run(setup, '/VERYSILENT', '/SUPPRESSMSGBOXES', '/SP-', '/NORESTART', '/CURRENTUSER', '/PORTABLE=1',
    `/DIR=${join(work, 'inno')}`);
  return join(work, 'inno', 'ISCC.exe');
}

function buildComponents() {
  // npm.cmd needs cmd.exe. All shell arguments below are constants.
  run('cmd.exe', '/d', '/c', 'npm.cmd', 'ci', '--ignore-scripts', '--no-fund', '--no-audit');
  run('cmd.exe', '/d', '/c', 'npm.cmd', 'run', 'build');
  for (const crate of ['native/desktop', 'native/pty', 'native/service', 'windows/launcher']) {
    run('cargo', 'build', '--locked', '--release', '--manifest-path', `${crate}/Cargo.toml`, '--target-dir', target);
  }
}

export function stampIndex(html: string, version: string) {
  return html.replace(/(id="app-version">v)[^<]+/, (_, prefix) => prefix + version)
    .replace(/(\/static\/[^"]+\?v=)[^"]+/g, (_, prefix) => prefix + version);
}

function stage(work: string) {
  const app = join(work, 'app');
  mkdirSync(join(app, 'static', 'build'), {recursive: true});
  // Only package tracked application assets and freshly built components.
  const files = execFileSync('git', ['ls-files', '-z', '--', 'static/', 'LICENSE', 'config.example.json',
    'cmux-win.ico'], {cwd: root, encoding: 'utf8'});
  for (const file of files.split('\0').filter(Boolean)) {
    const dest = join(app, file);
    mkdirSync(dirname(dest), {recursive: true});
    copyFileSync(join(root, file), dest);
  }
  for (const name of ['runtime.js', 'panels.js', 'licenses.txt']) {
    const file = join('static', 'build', name);
    copyFileSync(join(root, file), join(app, file));
  }
  for (const name of binaries) copyFileSync(join(target, 'release', name), join(app, name));
  for (const name of ['launcher.exe', 'desktop.exe']) copyFileSync(join(target, 'release', name), join(work, name));

  copyFileSync(process.execPath, join(app, 'node.exe'));
  copyFileSync(join(dirname(process.execPath), 'LICENSE'), join(app, 'node-LICENSE.txt'));
  copyFileSync(join(dist, 'worker.mjs'), join(app, 'worker.mjs'));
  const playwright = join('node_modules', 'playwright-core');
  cpSync(join(root, playwright), join(app, playwright), {recursive: true});
  return app;
}

export async function build(tag: string, preview: boolean, testUpgrade: boolean) {
  if (!tag.startsWith('v')) throw new Error('Expected vX.Y.Z');
  const build = tag.slice(1);
  const {version} = releaseVersion(build);
  if (testUpgrade && (!preview || version === '0.0.0')) {
    throw new Error('--test-upgrade requires --preview and a newer version');
  }
  const publicKey = preview
    ? Buffer.from(generateKeyPairSync('ed25519').publicKey.export({format: 'jwk'}).x!, 'base64url').toString('hex')
    : rawKey(process.env.CMUX_UPDATE_PUBLIC_KEY).toString('hex');
  if (process.platform !== 'win32' || process.arch !== 'x64' || !process.versions.node.startsWith('24.')) {
    throw new Error('Build on Windows with Node.js 24 x64');
  }

  buildComponents();
  const work = mkdtempSync(join(tmpdir(), 'cmux-build-'));
  try {
    const app = stage(work);
    await installTerminalControl(work, app);
    const index = join(app, 'static', 'index.html');
    const html = readFileSync(index, 'utf8');
    const compiler = await installCompiler(work);
    const launcherHash = hash('sha256', readFileSync(join(work, 'launcher.exe')));
    const desktopHash = hash('sha256', readFileSync(join(work, 'desktop.exe')));
    function compile(label: string, folder: string) {
      const {version: release, filename} = releaseVersion(label);
      mkdirSync(folder, {recursive: true});
      writeFileSync(index, stampIndex(html, release));
      writeFileSync(join(work, 'current.txt'), release, 'ascii');
      writeFileSync(join(app, 'installed.json'), JSON.stringify({version: release, public_key: publicKey, manual_only: preview}));
      run(compiler, '/Qp', `/DStage=${work}`, `/DVersion=${release}`, `/O${folder}`,
        `/DLauncherHash=${launcherHash}`, `/DDesktopHash=${desktopHash}`, `/F${filename.slice(0, -4)}`, join(import.meta.dirname, 'installer.iss'));
      console.log(join(folder, filename));
    }
    if (testUpgrade) compile('0.0.0', join(dist, 'previous'));
    compile(build, dist);
    if (testUpgrade) {
      // Exercise a failed runtime check before the installer switches the active version.
      rmSync(join(app, 'node_modules/playwright-core/cli.js'));
      compile(build, join(dist, 'broken'));
    }
  } finally {
    rmSync(work, {recursive: true, force: true, maxRetries: 3});
  }
}

if (import.meta.main) {
  const {positionals, values} = parseArgs({
    allowPositionals: true, options: {preview: {type: 'boolean'}, 'test-upgrade': {type: 'boolean'}},
  });
  if (positionals.length !== 1) throw new Error('Expected vX.Y.Z [--preview] [--test-upgrade]');
  await build(positionals[0], !!values.preview, !!values['test-upgrade']);
}
