import { spawn } from 'node:child_process';
import { once } from 'node:events';

export const textLimit = 1024 * 1024;
export const transferLimit = 32 * textLimit;
export const jsonLimit = 8 * textLimit;

export interface Entry {
  name: string;
  directory: boolean;
  blocked: boolean;
  size: number;
}
export interface DiskResult {
  status?: number;
  error?: string;
  entries?: Entry[];
  directory?: string;
  truncated?: boolean;
  size?: number;
  text?: string;
  newline?: string;
  revision?: string | null;
  readonly?: boolean;
}

interface Operation {
  root: string;
  action: string;
  path: string;
  revision?: string;
  textLimit: number;
  transferLimit: number;
}

// Sent as JavaScript over SSH as well as used locally. Keep imports and helper
// functions inside this function so the remote host needs only the Node runtime.
export async function disk(args: Operation, data: Buffer): Promise<DiskResult | Buffer> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const { homedir } = await import('node:os');
  const { randomBytes, createHash } = await import('node:crypto');
  const { action, revision, textLimit, transferLimit } = args;
  const error = (status: number, error: string) => ({ status, error });
  const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const tooLarge = error(413, '文件超过传输上限');
  const blocked = error(403, '无法访问链接或特殊文件');

  async function read(file: string, limit: number) {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    const handle = await fs.open(file, flags);
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error('Invalid file');
      const buffer = Buffer.allocUnsafe(Math.min(info.size, limit) + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > info.size) throw new Error('File changed');
      return buffer.subarray(0, offset);
    } finally {
      await handle.close();
    }
  }

  try {
    let target = args.root === '~' ? homedir() : path.normalize(args.root);
    // A trailing slash causes lstat() to dereference directory symlinks on POSIX.
    if (target.endsWith(path.sep) && target !== path.parse(target).root) target = target.slice(0, -1);
    let info = await fs.lstat(target);
    if (info.isSymbolicLink() || !info.isDirectory()) return error(400, '请选择有效目录');
    const parts = args.path ? args.path.split('/') : [];
    for (const [index, part] of parts.entries()) {
      target = path.join(target, part);
      try {
        info = await fs.lstat(target);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT' && index === parts.length - 1
            && (action === 'mkdir' || action === 'upload')) break;
        throw e;
      }
      if (info.isSymbolicLink() || !(info.isDirectory() || info.isFile())) return blocked;
      if (index === parts.length - 1 && (action === 'upload' || action === 'mkdir')) {
        return error(409, '已有同名文件或目录，未覆盖');
      }
    }
    if (action === 'list') {
      const entries: Entry[] = [];
      let truncated = false;
      for await (const entry of await fs.opendir(target)) {
        if (entries.length === 2000) {
          truncated = true;
          break;
        }
        try {
          const stat = await fs.lstat(path.join(target, entry.name));
          const directory = stat.isDirectory();
          entries.push({
            name: entry.name, directory, size: stat.size,
            blocked: stat.isSymbolicLink() || !(directory || stat.isFile()),
          });
        } catch {
          // Files can disappear while the directory is being enumerated.
        }
      }
      entries.sort((a, b) => Number(b.directory) - Number(a.directory)
        || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
      return { entries, truncated, directory: target };
    }
    if (action === 'mkdir') {
      await fs.mkdir(target);
      return {};
    }
    if (action !== 'upload' && !info.isFile()) return error(400, '请选择文件');
    if (action === 'download') {
      if (info.size > transferLimit) return tooLarge;
      const blob = await read(target, transferLimit);
      return blob.length > transferLimit ? tooLarge : blob;
    }

    let original: Buffer | undefined;
    if (action === 'upload') {
      if (data.length > transferLimit) return tooLarge;
    } else {
      original = await read(target, textLimit);
      const truncated = original.length > textLimit;
      if (truncated) original = original.subarray(0, 65536);
      if (original.includes(0)) return error(415, '二进制文件，请下载查看');
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(original, { stream: truncated });
      } catch {
        return error(415, '仅预览 UTF-8 文本，请下载查看');
      }
      const crlf = text.includes('\r\n');
      const rest = text.replaceAll('\r\n', '');
      const readonly = truncated || rest.includes('\r') || (crlf && rest.includes('\n'));
      if (action === 'read') {
        return {
          text: text.replaceAll('\r\n', '\n'), readonly, truncated,
          revision: readonly ? null : digest(original), newline: crlf ? 'CRLF' : 'LF',
        };
      }
      if (action !== 'save' || readonly || digest(original) !== revision) {
        return error(409, '文件已变更，请复制保留编辑内容后重新打开');
      }
      if (crlf) data = Buffer.from(data.toString().replaceAll('\n', '\r\n'));
      if (original.subarray(0, 3).equals(Buffer.from([239, 187, 191]))) {
        data = Buffer.concat([original.subarray(0, 3), data]);
      }
      if (data.length > textLimit) return error(413, '保存的文本不能超过 1 MiB');
    }

    const temp = path.join(path.dirname(target), '.cmux-' + randomBytes(16).toString('hex'));
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(data);
        if (original) await handle.chmod(info.mode & 0o777);
      } finally {
        await handle.close();
      }
      if (!original) {
        // Publish the complete upload atomically, without replacing an existing name.
        await fs.link(temp, target);
        return { size: data.length };
      }
      if (!(await fs.lstat(target)).isFile() || !(await read(target, textLimit)).equals(original)) {
        return error(409, '文件已被其他程序修改');
      }
      await fs.rename(temp, target);
      return { revision: digest(data), size: data.length };
    } finally {
      await fs.unlink(temp).catch(() => {});
    }
  } catch (e) {
    switch ((e as NodeJS.ErrnoException).code) {
      case 'EEXIST': return error(409, '已有同名文件或目录，未覆盖');
      case 'ENOENT': return error(404, '文件或目录不存在，请刷新');
      case 'EACCES': case 'EPERM': return error(403, '没有访问权限');
      case 'ELOOP': return blocked;
      default: return error(400, '文件操作失败，请确认路径、权限和磁盘空间');
    }
  }
}

export interface Ssh {
  ssh_target: string;
  ssh_port: number;
}

// Only static program text enters the login shell. Paths, revisions and file
// contents travel over stdin, and the peer verifies the complete frame size.
const remoteProgram = [
  'const chunks = [];',
  'for await (const chunk of process.stdin) chunks.push(chunk);',
  'const bytes = Buffer.concat(chunks), split = bytes.indexOf(10);',
  'const args = JSON.parse(bytes.subarray(0, split).toString());',
  'const data = bytes.subarray(split + 1);',
  'if (data.length !== args.length) process.exit(1);',
  'const result = await (' + disk.toString() + ')(args, data);',
  'const meta = Buffer.isBuffer(result) ? {size:result.length} : result;',
  'process.stdout.write(JSON.stringify(meta)+"\\n");',
  'if (Buffer.isBuffer(result)) process.stdout.write(result);',
].join('\n');

export async function sshDisk(ssh: Ssh, args: Operation, data: Buffer): Promise<DiskResult | Buffer> {
  const child = spawn('ssh', [
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ConnectTimeout=15',
    ...(ssh.ssh_port ? ['-p', String(ssh.ssh_port)] : []),
    '-T', '-o', 'BatchMode=yes', '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no',
    ssh.ssh_target, "node --input-type=module -e '" + remoteProgram.replaceAll("'", "'\\''") + "'",
  ], { windowsHide: true, timeout: 60_000, stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = once(child, 'close');
  const chunks: Buffer[] = [];
  let size = 0;
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > jsonLimit + transferLimit + 1) child.kill();
    else chunks.push(chunk);
  });
  child.stdin.on('error', () => child.kill());
  child.stdin.write(JSON.stringify({ ...args, length: data.length }) + '\n');
  child.stdin.end(data);
  if ((await closed)[0] !== 0) throw new Error('SSH failed');
  const output = Buffer.concat(chunks);
  const split = output.indexOf(10);
  if (split < 0 || split > jsonLimit) throw new Error('Invalid SSH metadata');
  const meta: DiskResult = JSON.parse(output.subarray(0, split).toString());
  const payload = output.subarray(split + 1);
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) throw new Error('Invalid SSH response');
  if (args.action === 'download' && !meta.error) {
    if (payload.length !== meta.size || payload.length > transferLimit) throw new Error('Invalid SSH download');
    return payload;
  }
  if (payload.length) throw new Error('Unexpected SSH data');
  return meta;
}
