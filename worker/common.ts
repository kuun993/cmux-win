export type Fields = Record<string, unknown>;

export function isObject(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !Buffer.isBuffer(value);
}

export class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function message(error: unknown, fallback = '操作失败') {
  return error instanceof Error ? error.message.split('\n')[0] || fallback : fallback;
}

// Chain only operations on the same resource. A failure must not poison the queue.
export class Serial {
  private tail = Promise.resolve();
  busy = false;

  run<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(async () => {
      this.busy = true;
      try {
        return await operation();
      } finally {
        this.busy = false;
      }
    });
    this.tail = next.then(() => {}, () => {});
    return next;
  }
}
