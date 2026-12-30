import assert from 'node:assert/strict';
import {generateKeyPairSync, hash, verify} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test, type TestContext} from 'node:test';
import {build, stampIndex} from '../windows/build.ts';
import {findInstaller, installerName, rawKey, releaseVersion} from '../windows/release.ts';
import {signInstaller} from '../windows/sign.ts';
import {exercise} from '../windows/soak.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'cmux-release-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const name = 'cmux-win-1.10.0-windows-x64.exe';
  const data = Buffer.from('fixture installer');
  writeFileSync(join(dir, name), data);
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const jwk = privateKey.export({format: 'jwk'});
  const seed = Buffer.from(jwk.d!, 'base64url').toString('hex');
  const pub = Buffer.from(jwk.x!, 'base64url').toString('hex');
  return {dir, name, data, publicKey, seed, pub};
}

test('setup follows the Windows language without prompting and keeps both translations', () => {
  const script = readFileSync(new URL('../windows/installer.iss', import.meta.url), 'utf8');
  const [setup, languages] = script.split('[Languages]');
  assert.match(setup, /^ShowLanguageDialog=no$/m);
  assert.match(setup, /^LanguageDetectionMethod=uilanguage$/m);
  assert.match(languages, /^Name: "english";/m);
  assert.match(languages, /^Name: "chinesesimp";/m);
});

test('accept only stable Windows versions and disposable preview upgrades', async () => {
  assert.equal(installerName('0.65535.1'), 'cmux-win-0.65535.1-windows-x64.exe');
  for (const version of ['1.0', '1.02.0', '1.2.3-rc1', '1.0.0/evil', '1.0.0\n', '65536.0.0', '1.+1.0']) {
    assert.throws(() => installerName(version), /stable/);
  }
  for (const invalid of [undefined, 'a'.repeat(63), 'B'.repeat(64), 'z'.repeat(64), '0'.repeat(63) + '\n']) {
    assert.throws(() => rawKey(invalid), /Ed25519/);
  }
  await assert.rejects(build('1.2.3', false, false), /vX.Y.Z/);
  await assert.rejects(build('v0.0.0', true, true), /--test-upgrade/);
  await assert.rejects(build('v1.2.3', false, true), /--test-upgrade/);
});

test('every packaged asset and the displayed version use the installation version', () => {
  const original = readFileSync(new URL('../static/index.html', import.meta.url), 'utf8');
  for (const version of ['0.0.0', '1.10.0']) {
    const html = stampIndex(original, version);
    assert.ok(html.includes(`id="app-version">v${version}<`));
    const paths = [...html.matchAll(/"\/static\/[^"]+\?v=([^"]+)"/g)];
    assert.ok(paths.length >= 10);
    assert.ok(paths.every(path => path[1] === version));
  }
});

test('release uses raw Ed25519 signature over SHA-256 and exact versioned filename', t => {
  const {dir, data, name, pub, seed, publicKey} = fixture(t);
  signInstaller(dir, seed, pub);
  const checksum = readFileSync(join(dir, 'SHA256SUMS'));
  const signature = readFileSync(join(dir, 'SHA256SUMS.sig'));
  assert.equal(checksum.toString(), `${hash('sha256', data)}  ${name}\n`);
  assert.equal(signature.length, 64);
  assert.ok(verify(null, checksum, publicKey, signature));
  for (const altered of [checksum.toString().replace('1.10.0', '1.8.0'), `${'0'.repeat(64)}  ${name}\n`]) {
    assert.ok(!verify(null, Buffer.from(altered), publicKey, signature));
  }
  signature[0] ^= 1;
  assert.ok(!verify(null, checksum, publicKey, signature));
});

test('signed previews bind their channel to the filename without changing the Windows version', t => {
  const {dir, name, data, pub, seed, publicKey} = fixture(t);
  const preview = releaseVersion('1.10.0-preview');
  assert.equal(preview.filename, 'cmux-win-1.10.0-preview-windows-x64.exe');
  assert.throws(() => releaseVersion('1.10.0-preview-preview'));
  rmSync(join(dir, name));
  writeFileSync(join(dir, preview.filename), data);
  assert.equal(findInstaller(dir).version, '1.10.0');
  signInstaller(dir, seed, pub);
  const manifest = readFileSync(join(dir, 'SHA256SUMS'));
  const signature = readFileSync(join(dir, 'SHA256SUMS.sig'));
  assert.ok(verify(null, manifest, publicKey, signature));
  assert.ok(!verify(null, Buffer.from(manifest.toString().replace('-preview', '')), publicKey, signature));
});

test('incorrect release key or ambiguous artifact fails before writing either file', t => {
  const {dir, seed, pub} = fixture(t);
  assert.throws(() => signInstaller(dir, seed, '0'.repeat(64)), /does not match/);
  writeFileSync(join(dir, installerName('1.8.0')), '');
  assert.throws(() => signInstaller(dir, seed, pub), /exactly one/);
  assert.ok(!existsSync(join(dir, 'SHA256SUMS')));
  assert.ok(!existsSync(join(dir, 'SHA256SUMS.sig')));
});

test('reject an installer with a malformed version', t => {
  const {dir, name} = fixture(t);
  rmSync(join(dir, name));
  assert.throws(() => findInstaller(dir), /exactly one/);
  writeFileSync(join(dir, name.replace('1.10.0', '1.01.0')), '');
  assert.throws(() => findInstaller(dir), /stable/);
});

test('soak refuses invalid settings and never mutates a nonempty service', async t => {
  await assert.rejects(exercise(0), /--port/);
  await assert.rejects(exercise(18791, Number.NaN), /seven days/);
  await assert.rejects(exercise(18791, 0, 65), /workspaces/);
  const requests: string[] = [];
  const app = createServer((req, res) => {
    requests.push(req.method + ' ' + req.url);
    res.end(JSON.stringify({workspaces: [{id: 'existing'}]}));
  });
  t.after(() => app[Symbol.asyncDispose]());
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const address = app.address();
  assert.ok(address && typeof address === 'object');
  await assert.rejects(exercise(address.port), /empty disposable/);
  assert.deepEqual(requests, ['GET /api/state']);
});
