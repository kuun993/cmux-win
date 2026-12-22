// Private duplex pipe, never an additional listening port. Parent request IDs
// and worker callback IDs occupy separate fields so they cannot cross-resolve.
import { createInterface } from 'node:readline';
import { handle, shutdown } from './handlers.ts';
import type { Service } from './types.ts';

const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
let next = 0;
function send(msg: object) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}
const service: Service = {
  dataDir: process.argv[2],
  port: Number(process.argv[3]),
  call(method, body) {
    return new Promise((resolve, reject) => {
      const call = ++next;
      waiting.set(call, { resolve, reject });
      send({ call, method, body });
    });
  },
};
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.call !== undefined) {
    const done = waiting.get(msg.call);
    waiting.delete(msg.call);
    if (msg.error) done?.reject(new Error(msg.error));
    else done?.resolve(msg.body);
    return;
  }
  if (msg.binary) msg.input.body = Buffer.from(msg.input.body, 'base64');
  const id = msg.id;
  void handle(msg.input, service)
    .then((reply) => {
      const binary = Buffer.isBuffer(reply.body);
      send({ id, ...reply, binary, body: binary ? reply.body.toString('base64') : reply.body });
    })
    .catch(() => send({ id, status: 500, body: { error: '工作进程请求失败' } }));
});
input.once('close', () => {
  setTimeout(() => process.exit(1), 2500).unref();
  void shutdown().finally(() => process.exit(0));
});
