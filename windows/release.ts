// The Windows version resource, installer filename and signed manifest must agree.
import {readdirSync} from 'node:fs';
import {join} from 'node:path';

export function installerName(version: string): string {
  const parts = version.split('.');
  if (parts.length !== 3 || parts.some(p => !/^\d{1,5}$/.test(p) || String(Number(p)) !== p || Number(p) > 65535)) {
    throw new Error('Expected a stable X.Y.Z version with components from 0 to 65535');
  }
  return `cmux-win-${version}-windows-x64.exe`;
}

// Keep the numeric Windows directory and file version separate from the
// release channel. The channel suffix is covered by the signed filename.
export function releaseVersion(build: string) {
  const version = build.replace(/-preview$/, '');
  const filename = installerName(version);
  const preview = build !== version;
  return {version, preview, filename: preview ? filename.replace('-windows-', '-preview-windows-') : filename};
}

export function findInstaller(folder: string): {path: string, version: string} {
  const names = readdirSync(folder).filter(name => /^cmux-win-.*-windows-x64\.exe$/i.test(name));
  if (names.length !== 1) throw new Error('Expected exactly one Windows installer');
  const {version, filename} = releaseVersion(names[0].slice('cmux-win-'.length, -'-windows-x64.exe'.length));
  if (filename !== names[0]) throw new Error('Invalid installer filename');
  return {version, path: join(folder, names[0])};
}

export function rawKey(value: string | undefined): Buffer {
  if (!value || value.length !== 64 || !/^[0-9a-f]+$/.test(value)) {
    throw new Error('Expected 32-byte Ed25519 key in lowercase hex');
  }
  return Buffer.from(value, 'hex');
}
