// Invoked only after Authenticode verification in the protected release job.
import {createPrivateKey, createPublicKey, hash, sign, verify} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {basename, join} from 'node:path';
import {findInstaller, rawKey} from './release.ts';

export function signInstaller(folder: string, seed: string | undefined, publicKey: string | undefined): void {
  const {path} = findInstaller(folder);
  // RFC 8410 PKCS#8 header for an Ed25519 private key containing a 32-byte seed.
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), rawKey(seed)]),
    format: 'der', type: 'pkcs8',
  });
  const signer = createPublicKey(key);
  if (signer.export({format: 'jwk'}).x !== rawKey(publicKey).toString('base64url')) {
    throw new Error('The signing key does not match the embedded update key');
  }
  const digest = hash('sha256', readFileSync(path));
  const manifest = Buffer.from(`${digest}  ${basename(path)}\n`, 'ascii');
  const signature = sign(null, manifest, key);
  if (!verify(null, manifest, signer, signature)) throw new Error('Release signature verification failed');
  writeFileSync(join(folder, 'SHA256SUMS'), manifest);
  writeFileSync(join(folder, 'SHA256SUMS.sig'), signature);
}

if (import.meta.main) {
  signInstaller('dist', process.env.CMUX_UPDATE_PRIVATE_KEY, process.env.CMUX_UPDATE_PUBLIC_KEY);
}
