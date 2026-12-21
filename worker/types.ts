export interface RequestData {
  method: string;
  path: string; // '/api/tasks', '/api/browser/...' (no query)
  headers: Record<string, string>; // lower-case
  body: any; // parsed JSON or Buffer
}
export interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body: any; // JSON or Buffer
}
export interface Service {
  dataDir: string;
  port: number;
  // Private pipe calls to the parent. Rejects on failure.
  call(method: string, body?: any): Promise<any>;
}
