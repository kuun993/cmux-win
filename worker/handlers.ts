import { BrowserSessions } from './browser.ts';
import { HttpError, isObject, message } from './common.ts';
import { Files } from './files.ts';
import { Tasks } from './tasks.ts';
import { Team } from './team.ts';
import type { Reply, RequestData, Service } from './types.ts';

interface Session {
  browser: BrowserSessions;
  files: Files;
  tasks?: Tasks;
  team?: Team;
}

const sessions = new Map<Service, Session>();

function session(service: Service) {
  let current = sessions.get(service);
  if (!current) {
    current = { browser: new BrowserSessions(), files: new Files(service) };
    sessions.set(service, current);
  }
  return current;
}

export async function shutdown(): Promise<void> {
  const pending = [...sessions.values()].map(async ({ browser, tasks, team }) => {
    tasks?.shutdown();
    team?.shutdown();
    await browser.shutdown();
  });
  sessions.clear();
  await Promise.all(pending);
}

// Rust binds the HTTP listener to IPv4 loopback and validates Host and Origin.
// Check the desktop and CLI protocols separately on the original request headers.
function sameOrigin(headers: RequestData['headers'], port: number) {
  return ['127.0.0.1:' + port, 'localhost:' + port].includes(headers.host)
    && headers.origin === 'http://' + headers.host
    && (headers['sec-fetch-site'] ?? 'same-origin') === 'same-origin';
}

export async function handle(input: RequestData, service: Service): Promise<Reply> {
  const { headers, path, method, body } = input;
  const responseHeaders: Record<string, string> = { 'cache-control': 'no-store' };
  const file = /^\/api\/files\/([^/]+)$/.exec(path);
  try {
    if (path === '/api/team') {
      if (method !== 'POST' || !sameOrigin(headers, service.port) || headers['x-cmux-team'] !== '1'
          || headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        throw new HttpError(403, '仅允许本机工作台访问协作');
      }
      const current = session(service);
      if (isObject(body) && body.op === 'list') {
        current.tasks ??= new Tasks(service, current.browser);
        const entries = [...current.tasks.entries(), ...(current.team?.entries() ?? [])];
        return {headers:responseHeaders, body:{entries:entries.sort((a,b)=>b.created-a.created)}};
      }
      current.team ??= new Team(service);
      return {headers: responseHeaders, body: await current.team.handle(body)};
    }
    const task = /^\/api\/tasks(?:\/([^/]+)\/([^/]+))?$/.exec(path);
    if (task) {
      const current = session(service);
      current.tasks ??= new Tasks(service, current.browser);
      return { headers: responseHeaders, body: await current.tasks.handle(input, task[1], task[2]) };
    }
    if (method !== 'POST') throw new HttpError(405, '请求方法错误');
    if (file) {
      responseHeaders['x-content-type-options'] = 'nosniff';
      if (!sameOrigin(headers, service.port) || headers['x-cmux-files'] !== '1') {
        throw new HttpError(403, '仅允许本机应用访问文件');
      }
      const result = await session(service).files.handle(file[1], input);
      if (Buffer.isBuffer(result)) {
        responseHeaders['content-type'] = 'application/octet-stream';
        responseHeaders['content-disposition'] = 'attachment';
      }
      return { headers: responseHeaders, body: result };
    }
    const view = path === '/api/browser/view';
    if (!view && path !== '/api/browser') throw new HttpError(404, '未知请求');
    const allowed = view
      ? sameOrigin(headers, service.port) && headers['x-cmux-view'] === '1'
      : headers['x-cmux-browser'] === '1' && !('origin' in headers) && !('sec-fetch-site' in headers);
    if (!allowed || headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      throw new HttpError(403, 'Forbidden');
    }
    if (!isObject(body)) throw new Error('Expected a JSON object.');
    return { headers: responseHeaders, body: await session(service).browser.handle(body, view) };
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 400;
    // Multi-line Playwright call logs can contain typed form values.
    const error = message(e);
    return { status, headers: responseHeaders, body: file ? { error, status } : { error } };
  }
}
