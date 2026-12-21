import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { chromium } from 'playwright-core';
import { start, waitFor } from './harness.ts';

const options = {
  skip: process.env.CMUX_WIN_BROWSER_TEST !== '1' && process.env.CMUX_BROWSER_TEST !== '1',
  timeout: 60000,
};

async function desktop(t: TestContext, agent?: string) {
  // Spawn only the local fixture when the task panel requests a Codex process.
  const original = { ...process.env };
  if (agent) {
    process.env.CMUX_WIN_CODEX_JS = agent;
    process.env.CMUX_WIN_NODE = process.execPath;
  }
  const app = await start(t).finally(() => {
    for (const key of ['CMUX_WIN_CODEX_JS', 'CMUX_WIN_NODE']) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });
  const browser = await chromium.launch();
  t.after(async () => browser.close());
  const page = await browser.newPage({ viewport: { width: 1050, height: 730 } });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(9000);
  await page.goto(app.url);
  await page.waitForFunction('window.workspaceTasks && window.workspaceFiles');
  return { ...app, page, errors };
}

async function repository(data: string) {
  const repo = join(data, '项目 源');
  await mkdir(repo);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo });
  git('init', '-q', '-b', 'main');
  await writeFile(join(repo, 'index.txt'), 'old\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  return repo;
}

test('desktop task creation, live feedback, escaped diff and review cancellation through Rust', options, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cmux-agent-'));
  t.after(() => rm(folder, { force: true, recursive: true }));
  const agent = join(folder, 'local-agent.cjs');
  await writeFile(agent, [
    'require("node:fs").writeFileSync("index.txt", "<b>new</b>\\n");',
    'process.stdin.resume();',
  ].join('\n'));
  const { page, data, api, errors } = await desktop(t, agent);
  const repo = await repository(data);
  await page.evaluate('window.cmuxDesktop={api:{choose_directory:async()=> ' + JSON.stringify(repo) + '}}');
  await page.evaluate('workspaceTasks.open({create:true,repo:"D:/项目 1",prompt:"Edit <b>x</b>"})');
  assert.equal(await page.inputValue('#task-prompt'), 'Edit <b>x</b>');
  assert.equal(await page.evaluate('document.activeElement.id'), 'task-prompt');
  await page.click('[data-do=browse]');
  await waitFor(async () => (await page.inputValue('#task-repo')) === repo);
  await page.click('[data-do=add]');
  await page.fill('.task-job:last-child input', '第二项');
  await page.selectOption('.task-job:last-child select', 'manual');
  await page.click('.task-job:first-child [data-do=remove]');
  assert.equal(await page.inputValue('.task-job input'), '第二项');
  assert.equal(await page.inputValue('.task-job select'), 'manual');
  await page.fill('.task-job input', '');
  await page.selectOption('.task-job select', 'codex');
  await page.click('#task-create button[type=submit]');
  await page.waitForSelector('#task-main .task-prompt');
  const [task] = (await api('tasks')).tasks;
  assert.equal(task.prompt, 'Edit <b>x</b>');
  assert.ok(task.alive, task.detail);
  await waitFor(async () => (await readFile(join(task.path, 'index.txt'), 'utf8')).includes('new'));
  await api('tasks/' + task.id + '/state', { state: 'review' });
  await page.waitForSelector('#task-main .task-pill[data-status=review]');
  await page.click('[data-do=diff]');
  await page.waitForSelector('#task-diff pre');
  const diff = await page.textContent('#task-diff pre');
  assert.match(diff!, /\+<b>new<\/b>/);
  assert.equal(await page.locator('#task-diff b, .task-prompt b').count(), 0);
  await page.selectOption('#task-state', 'accepted');
  await page.fill('#task-feedback', 'review draft');
  await page.locator('#task-feedback').evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 4));
  await api('tasks/' + task.id + '/state', { state: 'waiting' });
  await page.waitForSelector('#task-main .task-pill[data-status=waiting]');
  assert.deepEqual(await page.evaluate(() => {
    const el = document.activeElement as HTMLTextAreaElement;
    return [el.id, el.value, el.selectionStart, el.selectionEnd];
  }), ['task-feedback', 'review draft', 1, 4]);
  assert.equal(await page.inputValue('#task-state'), 'accepted');
  assert.equal(await page.textContent('#task-diff pre'), diff);
  const reviews: string[] = [];
  page.on('request', req => { if (req.url().endsWith('/review')) reviews.push(req.url()); });
  await page.click('[data-do=review]');
  await page.waitForSelector('#dialog-cancel:focus');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#modal-dialog', { state: 'hidden' });
  assert.equal(await page.inputValue('#task-feedback'), 'review draft');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#workspace-tasks', { state: 'hidden' });
  await page.click('[data-tool=tasks]');
  assert.equal(await page.textContent('.task-prompt'), task.prompt);
  await page.click('[data-do=stop]');
  await page.click('#dialog-confirm');
  await page.waitForSelector('#task-main .task-pill[data-status=paused]');
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-tool=tasks]:focus');
  assert.equal((await api('tasks')).tasks[0].alive, false);
  assert.deepEqual(reviews, []);
  assert.deepEqual(errors, []);
});

test('closing a pending task read cannot overwrite a reopened panel', options, async t => {
  const { page, errors } = await desktop(t);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/tasks', async route => {
    await held;
    await route.continue().catch(() => {});
  }, { times: 1 });
  const pending = page.waitForRequest('**/api/tasks');
  await page.evaluate('void (window.initial = workspaceTasks.open({create:true,prompt:"previous"}))');
  await pending;
  try {
    await page.evaluate('workspaceTasks.close()');
    await page.evaluate('Promise.all([window.initial,workspaceTasks.open({create:true,prompt:"next"})])');
  } finally {
    release();
  }
  assert.equal(await page.inputValue('#task-prompt'), 'next');
  assert.equal(await page.textContent('#task-error'), '');
  assert.deepEqual(errors, []);
});

test('desktop files preserve edits and support drag, clipboard, upload and download', options, async t => {
  const { page, data, errors } = await desktop(t);
  const left = join(data, 'left'), right = join(data, 'right');
  await Promise.all([mkdir(left), mkdir(right)]);
  const note = join(left, '文档.txt');
  await writeFile(note, 'old\r\n');
  await writeFile(join(left, 'drag.txt'), 'drag');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.route('**/api/doctor', route => route.fulfill({ json: { home: left, wsl_distros: ['Ubuntu 24.04'] } }));
  await page.evaluate('workspaceFiles.open()');
  const source = page.locator('.wf-pane').first(), dest = page.locator('.wf-pane').last();
  await waitFor(async () => await source.getByLabel('根目录', { exact: true }).inputValue() === left);
  await dest.getByLabel('文件环境').selectOption('wsl');
  await waitFor(async () => await dest.getByLabel('WSL 发行版').inputValue() === 'Ubuntu 24.04');
  await dest.getByLabel('文件环境').selectOption('local');
  await dest.getByLabel('根目录', { exact: true }).fill(right);
  await dest.getByRole('button', { name: '打开', exact: true }).click();
  await dest.getByText('空目录').waitFor();
  await source.getByText('文档.txt', { exact: true }).click();
  const editor = page.locator('#workspace-files textarea');
  await editor.waitFor();
  assert.equal(await editor.inputValue(), 'old\n');
  await editor.fill('new\n');
  await page.keyboard.press('Control+s');
  await page.getByText('已保存', { exact: true }).waitFor();
  assert.equal(await readFile(note, 'utf8'), 'new\r\n');
  await writeFile(note, 'outside');
  await editor.fill('unsaved');
  await page.keyboard.press('Control+s');
  await page.getByText('文件已变更').waitFor();
  assert.equal(await readFile(note, 'utf8'), 'outside');
  assert.equal(await editor.inputValue(), 'unsaved');
  page.once('dialog', dialog => { void dialog.accept(); });
  await page.keyboard.press('Escape');
  await editor.waitFor({ state: 'hidden' });
  await source.getByText('drag.txt', { exact: true }).dragTo(dest.locator('.wf-list'));
  await dest.getByText('drag.txt', { exact: true }).waitFor();
  assert.equal(await readFile(join(right, 'drag.txt'), 'utf8'), 'drag');
  await source.getByText('文档.txt', { exact: true }).focus();
  await page.keyboard.press('Control+c');
  await dest.locator('.wf-list').focus();
  await page.keyboard.press('Control+v');
  await dest.getByText('文档.txt', { exact: true }).waitFor();
  assert.equal(await readFile(join(right, '文档.txt'), 'utf8'), 'outside');
  const blob = Buffer.from('\0abc');
  await dest.locator('input[type=file]').setInputFiles({ name: '测试.bin', mimeType: 'application/octet-stream', buffer: blob });
  await dest.getByText('测试.bin', { exact: true }).waitFor();
  const download = page.waitForEvent('download');
  await dest.getByRole('button', { name: '下载 测试.bin' }).click();
  assert.deepEqual(await readFile(await (await download).path()), blob);
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    const png = await new Promise<Blob>(resolve => canvas.toBlob(blob => resolve(blob!)));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  });
  await dest.locator('.wf-list').focus();
  await page.keyboard.press('Control+v');
  const png = dest.locator('.wf-name').filter({ hasText: '.png' });
  await png.waitFor();
  assert.deepEqual((await readFile(join(right, await png.innerText()))).subarray(0, 4), Buffer.from([137, 80, 78, 71]));
  await png.click();
  await page.locator('.wf-view img').waitFor();
  await page.getByRole('button', { name: '复制图片' }).click();
  await page.getByText('已复制图片到系统剪贴板').waitFor();
  await page.keyboard.press('Escape');
  for (const width of [820, 390, 1440]) {
    await page.setViewportSize({ width, height: 720 });
    assert.ok(await page.locator('.wf-pane').evaluateAll(items => items.every(el => el.scrollWidth <= el.clientWidth + 1)));
  }
  assert.deepEqual(errors, []);
});

test('successful batch task starts its local service and opens the verified Chromium page', options, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cmux-batch-'));
  t.after(() => rm(folder, { force: true, recursive: true }));
  const agent = join(folder, 'local-agent.cjs');
  const server = [
    'const http = require("node:http");',
    'if (process.env.PORT !== process.argv[2]) process.exit(1);',
    'http.createServer((req, res) => res.writeHead(req.url === "/health" ? 200 : 404,',
    '  {"Content-Type":"text/html"}).end("<title>Task fixture</title>OK"))',
    '  .listen(Number(process.env.PORT), "127.0.0.1");',
  ].join('\n');
  await writeFile(agent, [
    'if (process.argv[2] !== "exec" || !process.argv[3].endsWith("Local batch")) process.exit(1);',
    'require("node:fs").writeFileSync("serve.cjs", ' + JSON.stringify(server) + ');',
  ].join('\n'));
  const { page, data, api, errors } = await desktop(t, agent);
  const repo = await repository(data);
  await page.evaluate('workspaceTasks.open({create:true})');
  await page.fill('#task-repo', repo);
  await page.fill('#task-prompt', 'Local batch');
  await page.selectOption('.task-job select', 'codex');
  await page.selectOption('#task-mode', 'batch');
  await page.click('#task-create summary');
  await page.fill('#task-service', JSON.stringify(process.execPath) + ' serve.cjs {port}');
  await page.fill('#task-route', '/health');
  await page.check('#task-auto');
  await page.click('#task-create button[type=submit]');
  await page.click('#dialog-confirm');
  await page.waitForSelector('#task-main .task-success, #task-main .task-warning', { timeout: 25000 });
  assert.match(await page.innerText('#task-main'), /HTTP 200 · complete · Task fixture/);
  const [task] = (await api('tasks')).tasks;
  assert.equal(task.alive, false);
  assert.equal(task.serving, true);
  assert.equal(task.verification.url, task.url);
  await page.click('[data-do=browser]');
  await page.waitForSelector('#wb-screen:visible');
  assert.equal(await page.inputValue('#wb-surfaces'), task.verification.surface);
  await page.click('#wb-hide');
  await page.click('[data-tool=tasks]');
  await page.click('[data-do=stop]');
  await page.click('#dialog-confirm');
  await page.waitForSelector('#task-main .task-pill[data-status=paused]');
  assert.equal((await api('tasks')).tasks[0].serving, false);
  assert.deepEqual(errors, []);
});
