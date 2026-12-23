import {parseStateEvent, type StateEvent, type TerminalInput} from './protocol.ts';

interface Handlers {
  ready?: (reconnected: boolean) => void;
  disconnected?: () => void;
  receive: (data: string | ArrayBuffer) => void;
}

// One owner per connection, with no timers or queued input surviving disposal.
export class Channel {
  private socket?: WebSocket;
  private timer?: ReturnType<typeof setTimeout>;
  private connected = false;
  private paused = false;
  private failures = 0;
  private readonly path: string;
  private readonly handlers: Handlers;

  constructor(path: string, handlers: Handlers) {
    this.path = path;
    this.handlers = handlers;
    this.connect();
  }

  private connect() {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = this.socket = new WebSocket(protocol + '//' + location.host + this.path);
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.failures = 0;
      this.handlers.ready?.(this.connected);
      this.connected = true;
    };
    socket.onmessage = event => {
      if (this.socket === socket) this.handlers.receive(event.data);
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      const delay = Math.min(8000, 500 * 2 ** Math.min(this.failures++, 4));
      this.timer = setTimeout(() => this.connect(), delay);
      this.handlers.disconnected?.();
    };
  }

  send(event: TerminalInput): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(event));
    return true;
  }

  // WebSocket has no receive-side flow control. Leave the PTY running and
  // reattach at the last accepted stream offset when rendering catches up.
  pause() {
    const socket = this.socket;
    if (!socket) return;
    this.paused = true;
    this.socket = undefined;
    socket.close();
    this.handlers.disconnected?.();
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.connect();
  }

  dispose() {
    this.paused = false;
    clearTimeout(this.timer);
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
  }
}

export function connectState(receive: (event: StateEvent) => void): Channel {
  return new Channel('/ws/state', {receive(data) {
    if (typeof data !== 'string') return;
    const event = parseStateEvent(data);
    if (event) receive(event);
  }});
}
