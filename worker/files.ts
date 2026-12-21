import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { HttpError, isObject, Serial, type Fields } from './common.ts';
import { disk, sshDisk, transferLimit, textLimit, type DiskResult, type Ssh } from './disk.ts';
import type { RequestData, Service } from './types.ts';

function relative(value: unknown, empty = false) {
  if (empty && value === '') return value;
  if (typeof value !== 'string' || value.length > 4096) throw new Error('相对路径无效');
  for (const part of value.split('/')) {
    if (!part || /[ .]$|[\\:*?"<>|\x00-\x1f]/.test(part)
        || /^(CON|NUL|AUX|PRN|COM[1-9]|LPT[1-9])(?:\..*)?$/i.test(part)) {
      throw new Error('请使用目录内有效的相对路径');
    }
  }
  return value;
}

export function wslPaths(distro: unknown, value: string) {
  if (typeof distro !== 'string' || !/^[\p{L}\p{N}_][\p{L}\p{N}_. +()-]{0,127}$/u.test(distro)
      || /[. ]$/.test(distro)) throw new Error('请选择 WSL 发行版');
  let name = value.replaceAll('\\', '/');
  if (name.startsWith('//')) {
    const [host, selected, ...rest] = name.slice(2).split('/');
    if (!['wsl$', 'wsl.localhost'].includes(host.toLowerCase())
        || selected?.toLowerCase() !== distro.toLowerCase()) {
      throw new Error('WSL 路径与所选发行版不匹配');
    }
    name = '/' + rest.join('/');
  }
  if (/^[a-z]:\//i.test(name)) name = '/mnt/' + name[0].toLowerCase() + name.slice(2);
  if (!name.startsWith('/')) throw new Error('请输入 WSL 绝对路径');
  const tail = relative(name.slice(1).replace(/\/+$/, ''), true);
  return {
    location: '\\\\wsl.localhost\\' + distro + '\\' + tail.replaceAll('/', '\\'),
    display: '/' + tail,
  };
}

interface Profile extends Ssh {
  id: string;
  name: string;
  tmux: boolean;
  integration: boolean;
  remote_host: string;
  remote_port: number;
  remote_ingress_host: string;
  tls: boolean;
}

interface Root {
  location: string;
  display: string;
  profile?: Profile;
}

async function profile(service: Service, id: unknown) {
  const profiles: Profile[] = await service.call('profiles');
  const item = profiles.find(p => p.id === id);
  if (!item) throw new Error('服务器配置不存在');
  return item;
}

async function openRoot(service: Service, data: Fields): Promise<Root> {
  if ('terminal_id' in data) {
    const id = data.terminal_id;
    if (Object.keys(data).length !== 1 || typeof id !== 'string') throw new Error('终端参数无效');
    const { terminals } = await service.call('state');
    if (!Object.hasOwn(terminals, id)) throw new Error('终端已关闭');
    const spec = terminals[id].spec;
    if (spec.kind === 'ssh' || spec.kind === 'codex') {
      const p = await profile(service, spec.profile_id);
      const binding = spec.kind === 'ssh'
        ? [p.ssh_target, p.ssh_port, p.tmux, ...(p.integration ? ['helper'] : [])]
        : [p.remote_host, p.remote_port, p.remote_ingress_host, p.tls];
      if (spec.binding && JSON.stringify(spec.binding) !== JSON.stringify(binding)) {
        throw new Error('服务器配置已变更，请重新选择目录');
      }
      data = { path: spec.remote_cwd || '~', profile_id: p.id };
    } else {
      data = { path: spec.local_cwd };
      if (spec.shell_profile === 'wsl') data.distro = spec.wsl_distro;
    }
  }

  const name = data.path || ('profile_id' in data ? '~' : '');
  if (typeof name !== 'string' || !name || name.length > 4096 || /[\x00-\x1f]/.test(name)) {
    throw new Error('请输入根目录的绝对路径');
  }
  if ('profile_id' in data) {
    if (!data.profile_id || 'distro' in data || !(name === '~' || name.startsWith('/'))
        || name.split('/').includes('..')) throw new Error('请选择 SSH 服务器并输入远端绝对路径');
    const p = await profile(service, data.profile_id);
    if (!p.ssh_target || p.ssh_target.startsWith('-')) throw new Error(p.name + ' 未配置 ssh');
    return { location: name, display: name, profile: p };
  }
  if ('distro' in data) return wslPaths(data.distro, name);
  if (!path.isAbsolute(name) || /^[\\/]{2}/.test(name) || name.split(/[\\/]/).includes('..')
      || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(name))) {
    throw new Error('请输入本机绝对路径，WSL 目录请先选择发行版');
  }
  const location = path.resolve(name);
  return { location, display: location };
}

export class Files {
  private roots = new Map<string, Root & { touched: number }>();
  private saves = new Serial();
  private service: Service;

  constructor(service: Service) {
    this.service = service;
  }

  private lookup(token: unknown) {
    const entry = typeof token === 'string' && this.roots.get(token);
    if (!entry || performance.now() - entry.touched > 7200_000) throw new HttpError(403, '目录已过期，请重新打开');
    entry.touched = performance.now();
    return entry;
  }

  private async run(root: Root, action: string, name: string, data: Buffer = Buffer.alloc(0), revision?: string) {
    const args = { action, path: name, root: root.location, textLimit, transferLimit, revision };
    let result: DiskResult | Buffer;
    if (root.profile) {
      const current = await profile(this.service, root.profile.id);
      if (current.ssh_target !== root.profile.ssh_target || current.ssh_port !== root.profile.ssh_port) {
        throw new HttpError(409, 'SSH 目标已变更，请重新打开目录');
      }
      try {
        result = await sshDisk(current, args, data);
      } catch {
        throw new HttpError(502, 'SSH 操作失败，请刷新核对文件，并确认免交互登录和远端 Node.js 可用');
      }
    } else {
      result = await disk(args, data);
    }
    if (Buffer.isBuffer(result)) return result;
    if (result.error) throw new HttpError(result.status ?? 400, result.error);
    if (action === 'list' && result.entries) {
      for (const item of result.entries) {
        try {
          if (relative(item.name).includes('/')) item.blocked = true;
        } catch {
          item.blocked = true;
        }
      }
    }
    return result;
  }

  async handle(action: string, { headers, body }: RequestData) {
    const mime = headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (action === 'upload') {
      if (mime !== 'application/octet-stream' || !Buffer.isBuffer(body)) throw new Error('请上传文件');
      const root = this.lookup(headers['x-cmux-root']);
      const name = relative(decodeURIComponent(headers['x-cmux-path'] ?? ''));
      if (body.length > transferLimit) throw new HttpError(413, '文件超过大小限制');
      return this.run(root, action, name, body);
    }
    if (mime !== 'application/json' || !isObject(body)) throw new Error('请求参数无效');
    if (action === 'open') {
      const root = await openRoot(this.service, body);
      const result = await this.run(root, 'list', '');
      if (Buffer.isBuffer(result) || !Array.isArray(result.entries)) throw new Error('目录列表无效');
      if (root.profile && root.location === '~') {
        if (typeof result.directory !== 'string' || !result.directory.startsWith('/')) {
          throw new Error('请手动输入 SSH 目录');
        }
        root.location = root.display = result.directory;
      }
      if (this.roots.size >= 64) {
        const [oldest] = [...this.roots].sort((a, b) => a[1].touched - b[1].touched);
        this.roots.delete(oldest[0]);
      }
      const token = randomBytes(24).toString('base64url');
      this.roots.set(token, { ...root, touched: performance.now() });
      return {
        ...result, root: token, path: root.display,
        windows_path: root.location === root.display ? null : root.location,
      };
    }
    const root = this.lookup(body.root);
    if (action === 'close') {
      this.roots.delete(String(body.root));
      return {};
    }
    const name = relative('path' in body ? body.path : '', action === 'list' || action === 'copy');
    if (action === 'copy') {
      const source = this.lookup(body.source);
      const from = relative(body.from_path);
      const bytes = await this.run(source, 'download', from);
      if (!Buffer.isBuffer(bytes)) throw new Error('文件内容无效');
      const dest = (name ? name + '/' : '') + path.posix.basename(from);
      return this.run(root, 'upload', relative(dest), bytes);
    }
    if (action === 'save') {
      const { revision, text } = body;
      if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)
          || typeof text !== 'string' || /[\0\r]/.test(text)) throw new Error('文件版本或文本无效');
      const bytes = Buffer.from(text);
      if (bytes.length > textLimit) throw new HttpError(413, '文件超过大小限制');
      return this.saves.run(() => this.run(root, action, name, bytes, revision));
    }
    if (['list', 'read', 'download', 'mkdir'].includes(action)) return this.run(root, action, name);
    throw new Error('未知文件操作');
  }
}
