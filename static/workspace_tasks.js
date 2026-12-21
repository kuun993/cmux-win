/* global api, confirmDialog, escapeHtml, refreshState, focusTerminal, showDialog */
(() => {
  'use strict';

  const status = {
    running: '执行中', waiting: '等待授权或输入', paused: '已暂停', checking: '验证中',
    review: '待审阅', accepted: '已验收', failed: '异常', archived: '已收尾',
  };
  const root = document.createElement('div');
  root.id = 'workspace-tasks';
  root.className = 'hidden';
  root.innerHTML = `
    <section class="task-window" role="dialog" aria-modal="true" aria-labelledby="task-heading">
      <header><strong id="task-heading">开发任务</strong>
        <span id="task-counts"></span>
        <button type="button" class="btn small primary" data-do="new">＋ 新建任务</button>
        <button type="button" class="btn small subtle" data-do="close" aria-label="关闭开发任务">关闭</button>
      </header>
      <div id="task-error" role="alert"></div>
      <div class="task-columns">
        <aside><select class="modal-input" id="task-filter" aria-label="任务筛选">
          <option value="">当前任务</option>
          ${Object.entries(status).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}
        </select><div id="task-list"></div></aside>
        <section id="task-main"></section>
      </div>
    </section>`;
  document.body.appendChild(root);

  const $ = sel => root.querySelector(sel);
  const main = $('#task-main');
  const esc = escapeHtml;
  const button = (action, label, cls = '') =>
    `<button type="button" class="btn small ${cls}" data-do="${action}">${label}</button>`;
  const post = (path, body = {}) => api('/api/tasks' + path, {method: 'POST', body});
  const pill = key => `<span class="task-pill" data-status="${esc(key)}">${esc(status[key] || key)}</span>`;
  let data = {tasks: [], agents: []};
  let selected, timer, pending = false, previousFocus, revision = 0;
  const current = () => data.tasks.find(t => t.id === selected);
  const error = message => { $('#task-error').textContent = message; };

  function renderList() {
    const active = data.tasks.filter(t => t.state !== 'archived');
    const counts = Object.entries(status).map(([key, label]) => {
      const n = active.filter(t => t.state === key).length;
      return n ? `${n} ${label}` : '';
    }).filter(Boolean);
    $('#task-counts').textContent = counts.join(' · ') || '从一个需求开始';
    const filter = $('#task-filter').value;
    const rows = filter ? data.tasks.filter(t => t.state === filter) : active;
    $('#task-list').innerHTML = rows.map(t => `
      <button type="button" data-id="${esc(t.id)}" aria-pressed="${selected === t.id}">
        <strong>${esc(t.title)}</strong>
        <small>${pill(t.state)} <code>:${t.port}</code></small>
      </button>`).join('') || '<p>暂无匹配任务</p>';
  }

  function addJob() {
    const jobs = $('#task-jobs');
    if (jobs.children.length >= 8) return;
    const row = document.createElement('div');
    row.className = 'task-job';
    const available = data.agents.filter(a => a.available && a.name !== 'manual');
    const next = available[jobs.children.length % available.length];
    row.innerHTML = `<select class="modal-input" aria-label="选择 Agent">
      ${data.agents.map(a => `<option value="${esc(a.name)}" ${a.available ? '' : 'disabled'}
        ${next?.name === a.name ? 'selected' : ''}>${esc(a.label)}${a.available ? '' : ' · 未安装'}</option>`).join('')}
      </select><input class="modal-input" maxlength="6000" aria-label="独立任务"
        placeholder="独立任务，留空使用上方需求">
      ${button('remove', '移除', 'subtle')}`;
    jobs.append(row);
  }

  function renderCreate(options = {}) {
    selected = null;
    renderList();
    const manualOnly = !data.agents.some(a => a.available && a.name !== 'manual');
    main.innerHTML = `<form id="task-create">
      <h2>新建开发任务</h2>
      <p>每行从当前 HEAD 创建独立分支、相邻工作树和终端，分配专属 PORT。原目录的未提交改动留在原处。</p>
      ${data.git ? '' : '<p class="task-warning">未找到 Git，请安装并加入 PATH 后重启应用。</p>'}
      <label>本机 Git 仓库<input required class="modal-input" id="task-repo" placeholder="D:\\Projects\\my-app"
        value="${esc(options.repo || data.tasks[0]?.repo || '')}"></label>
      <label>开发需求<textarea required class="modal-input" id="task-prompt" maxlength="6000" rows="3"
        placeholder="描述目标和验收标准">${esc(options.prompt || '')}</textarea></label>
      <div class="task-row"><strong>分派任务</strong>${button('add', '＋ 并行 Agent', 'subtle')}</div>
      <div id="task-jobs"></div>
      <p>${manualOnly ? '未检测到可用的 AI CLI。请安装 Codex、Claude Code 或 Gemini CLI 并加入 PATH 后重启。' : ''}
        本机终端仅打开 Shell，需求不会写入命令行。</p>
      <label>执行方式<select id="task-mode" class="modal-input">
        <option value="interactive">交互式 · 等待输入或手动送审</option>
        <option value="batch">单次执行 · 成功退出后送审</option>
      </select></label>
      <details><summary>启动服务与浏览器验证（可选）</summary>
        <label>受信服务命令<input id="task-service" class="modal-input" maxlength="1000"
          placeholder="npm run dev -- --host 127.0.0.1 --port {port}"></label>
        <label>本机验证路径<input id="task-route" class="modal-input" value="/" maxlength="500"></label>
        <label class="task-auto"><input type="checkbox" id="task-auto">Agent 报告完成或单次执行成功后，自动运行命令并打开浏览器</label>
        <p>命令在每个任务目录运行，使用 PORT 或 {port}。仅对受信项目启用。交互式需 CLI 发出完成信号，自动验证建议使用单次执行。</p>
      </details>
      <p>本机会保存需求和服务命令。AI 任务会交给已安装的 CLI 执行，请勿填写密钥。</p>
      <button class="btn primary" type="submit" ${data.git ? '' : 'disabled'}>创建并启动</button>
    </form>`;
    addJob();
    main.scrollTop = 0;
    $(options.repo ? '#task-prompt' : '#task-repo').focus();
  }

  function renderTask(task) {
    const {branch, port, path, verification, state} = task;
    const archived = state === 'archived';
    const alive = task.alive || task.serving;
    const selectable = ['running', 'waiting', 'review', 'accepted', 'failed'];
    main.innerHTML = `
      <div class="task-row"><h2>${esc(task.title)}</h2>${pill(state)}</div>
      <p class="task-prompt">${esc(task.prompt)}</p>
      <dl>
        <dt>仓库</dt><dd>${esc(task.repo)}</dd>
        <dt>分支</dt><dd>${esc(branch)} · 基线 ${esc(task.base.slice(0, 8))}</dd>
        <dt>工作树</dt><dd>${esc(path)}</dd>
        <dt>端口</dt><dd>PORT=${port} · ${esc(task.url)}</dd>
      </dl>
      <p class="${state === 'failed' ? 'task-warning' : ''}">${esc(task.detail || '')}</p>
      ${archived ? '' : `
        <div class="task-row">
          ${button('open', '打开工作区', 'primary')}
          ${task.alive ? '' : button('start', '启动任务')}
          ${button('files', '工作树文件')}
          ${alive ? button('stop', '停止任务', 'subtle') : ''}
        </div>
        <div class="task-row">
          <select class="modal-input" id="task-state" aria-label="手动任务状态">
            <option value="" disabled selected>切换状态…</option>
            ${selectable.map(k => `<option value="${k}">${status[k]}</option>`).join('')}
          </select>
          ${button('state', '标记状态')}
          ${state === 'review' ? button('accept', '确认验收', 'primary') : ''}
        </div>
        <section class="task-area">
          <div class="task-row"><strong>代码审阅</strong>
            ${button('diff', '变更与 Diff')}
            ${data.gh ? button('pr', '查询 PR') : '<small>安装 GitHub CLI 后可查询 PR</small>'}
          </div>
          <div id="task-pr"></div><div id="task-diff"></div>
          ${task.agent === 'manual' ? '' : `<label>交回 ${esc(task.agent)} 修改
            <textarea id="task-feedback" rows="2" maxlength="3000" class="modal-input"
              placeholder="填写审阅意见，建议附文件名和行号"></textarea></label>
            ${button('review', task.mode === 'batch' ? '重新执行并修改' : '发送审阅意见')}`}
        </section>
        <section class="task-area">
          <strong>服务与验收</strong>
          <p>${esc(task.service || '可在工作区手动启动本机服务')}${task.auto ? ' · 已启用自动验证' : ''}</p>
          ${verification ? `<p class="task-success">HTTP ${esc(verification.http_status)} · ${esc(verification.ready_state)} ·
              ${esc(verification.title || verification.url)}</p>` : ''}
          <div class="task-row">
            ${task.service && !task.serving ? button('serve', '启动并验证') : ''}
            ${task.serving ? button('logs', '服务终端') : ''}
            ${button('verify', '仅验证')}
            ${button('browser', '打开浏览器')}
          </div>
        </section>
        <section class="task-area">
          <p>收尾会移除干净的工作树并保留分支。请先提交需要保留的改动，再停止任务。</p>
          ${button('finish', '收尾并保留分支', 'danger-outline')}
        </section>`}`;
  }

  function showDiff(result) {
    const content = [result.changes, result.commits, result.diff || '相对基线无已跟踪文件变更'].filter(Boolean).join('\n\n');
    const lines = content.split('\n');
    $('#task-diff').innerHTML = `<p>当前提交 ${esc(result.head)} · 含基线后的提交和本地改动。未跟踪文件仅列名称。</p>
      <pre tabindex="0">${lines.map(line => line.startsWith('+') || line.startsWith('-')
        ? `<span class="${line[0] === '+' ? 'task-add' : 'task-delete'}">${esc(line)}</span>`
        : esc(line)).join('\n')}</pre>`;
  }

  async function refresh(options) {
    const sequence = ++revision;
    const next = await api('/api/tasks');
    if (sequence !== revision || root.classList.contains('hidden')) return;
    const previous = current();
    if (!options && JSON.stringify(data) === JSON.stringify(next)) return;
    data = next;
    if (options) {
      selected = options.id || data.tasks.find(t => t.state !== 'archived')?.id;
      if (options.create || !current()) return renderCreate(options);
    }
    renderList();
    const task = current();
    if (!task || (!options && JSON.stringify(previous) === JSON.stringify(task))) return;
    const preserve = !options && previous?.id === task.id;
    const draft = preserve ? $('#task-feedback')?.value : '';
    const feedbackFocused = preserve && document.activeElement === $('#task-feedback');
    const scroll = preserve ? main.scrollTop : 0;
    const diff = preserve && task.state !== 'running' && $('#task-diff');
    const pr = preserve && $('#task-pr');
    renderTask(task);
    if (diff) $('#task-diff')?.replaceWith(diff);
    if (pr) $('#task-pr')?.replaceWith(pr);
    if (draft && $('#task-feedback')) $('#task-feedback').value = draft;
    if (feedbackFocused) $('#task-feedback')?.focus();
    main.scrollTop = scroll;
  }

  function close() {
    clearInterval(timer);
    ++revision;
    root.classList.add('hidden');
    main.replaceChildren();
    $('#task-list').replaceChildren();
    data = {tasks: [], agents: []};
    previousFocus?.focus();
  }

  async function open(options = {}) {
    if (root.classList.contains('hidden')) previousFocus = document.activeElement;
    root.classList.remove('hidden');
    $('#task-filter').value = '';
    error('');
    clearInterval(timer);
    try {
      await refresh(options);
      if (current()) $('[data-do="close"]').focus();
    } catch (e) {
      error(e.message);
    }
    if (!root.classList.contains('hidden')) {
      timer = setInterval(() => {
        if (!pending) refresh().catch(e => error(e.message));
      }, 2200);
    }
  }

  async function run(fn) {
    if (pending) return;
    pending = true;
    ++revision;
    error('');
    root.setAttribute('aria-busy', 'true');
    try {
      await fn();
    } catch (e) {
      error(e.message);
      await refresh().catch(() => {});
    } finally {
      pending = false;
      root.removeAttribute('aria-busy');
    }
  }

  async function create() {
    const body = {
      repo: $('#task-repo').value, prompt: $('#task-prompt').value, mode: $('#task-mode').value,
      jobs: Array.from($('#task-jobs').children, row => ({
        agent: row.querySelector('select').value, prompt: row.querySelector('input').value,
      })),
      route: $('#task-route').value, service: $('#task-service').value.trim(), auto: $('#task-auto').checked,
    };
    if (body.auto && !await confirmDialog('允许自动执行服务命令？',
        `将对 ${body.jobs.length} 个工作树执行 ${body.service}。仅对受信项目启用。`, '允许并创建')) return;
    const result = await post('', body);
    $('#task-filter').value = '';
    await refreshState();
    await refresh({id: result.tasks[0].id});
    if (result.warning) error(result.warning);
  }

  async function action(name) {
    const task = current();
    if (!task) return;
    const send = (op, body) => post(`/${task.id}/${op}`, body);
    if (name === 'open' || name === 'logs') {
      const target = name === 'logs' ? task : (await send('open')).task;
      close();
      await refreshState();
      await focusTerminal(name === 'logs' ? target.service_id : target.terminal_id, target.workspace_id);
      return;
    }
    if (name === 'browser') {
      const surface = task.verification?.surface;
      if (surface) {
        try {
          await window.workspaceBrowser.open({surface});
          close();
          return;
        } catch (_) { /* Browser may have been closed since verification. */ }
      }
      await window.workspaceBrowser.open({url: task.url, workspace_id: task.workspace_id, task_id: task.id});
      close();
      return;
    }
    if (name === 'files') {
      await window.workspaceFiles.open({path: task.path});
      close();
      return;
    }
    if (name === 'diff') return showDiff(await send('diff'));
    if (name === 'pr') {
      const {prs} = await send('pr');
      $('#task-pr').textContent = prs.map(pr => `#${pr.number} ${pr.title} · ${pr.isDraft ? '草稿' : pr.state} ${pr.reviewDecision} ${pr.url}`)
        .join('\n') || '未查询到该分支的 PR';
      return;
    }
    if (name === 'review') {
      const text = $('#task-feedback').value.trim();
      if (!text) throw new Error('请先填写审阅意见');
      const restart = task.mode === 'batch';
      const note = restart ? '将结合原需求重新启动 Agent。' : '请先确认 Agent 在等待文本输入，发送后会自动按回车。';
      if (!await confirmDialog('将意见交回 ' + task.agent + '？', note + (task.auto ? ' 完成后会自动执行 ' + task.service : ''),
          '发送意见', false)) return;
      await send('review', {text, restart});
      $('#task-feedback').value = '';
    } else if (name === 'serve' || name === 'verify') {
      if (name === 'serve' && !await confirmDialog('运行服务并验证？', task.service, '运行', false)) return;
      await send('verify', {start: name === 'serve'});
    } else if (name === 'accept' || name === 'state') {
      const state = name === 'accept' ? 'accepted' : $('#task-state').value;
      if (!state) throw new Error('请选择任务状态');
      await send('state', {state});
    } else if (name === 'start' || name === 'stop') {
      const start = name === 'start';
      const description = start ? task.prompt + (task.auto ? ' 完成后会自动执行 ' + task.service : '')
        : '将结束此任务的 Agent、终端和服务进程，磁盘文件保留。';
      if (!await confirmDialog(start ? '重新启动任务？' : '停止任务？', description, start ? '启动' : '停止', !start)) return;
      await send(name);
    } else if (name === 'finish') {
      if (task.alive || task.serving) throw new Error('请先停止任务');
      const answer = await showDialog({
        title: '确认移除工作树？', description: '仅移除 ' + task.path + '，保留本地分支和提交。',
        fields: [{name: 'confirm', label: '输入分支名确认 ' + task.branch}],
        confirmText: '确认收尾', danger: true,
      });
      if (!answer) return;
      await send('finish', answer);
    }
    await refresh();
  }

  $('#task-filter').onchange = renderList;
  root.addEventListener('submit', event => {
    event.preventDefault();
    run(create);
  });
  root.addEventListener('click', event => {
    const btn = event.target.closest('button');
    const op = btn?.dataset.do;
    if (event.target === root || op === 'close') return close();
    if (!btn || btn.type === "submit" || pending) return;
    if (btn.dataset.id) {
      if (btn.dataset.id !== selected) run(() => refresh({id: btn.dataset.id}));
      return;
    }
    if (op === 'new') return run(() => renderCreate());
    if (op === 'add') return addJob();
    if (op === 'remove') return btn.closest('.task-job').remove();
    run(() => action(op));
  });
  root.addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.key === 'Escape') return close();
    if (event.key !== 'Tab') return;
    const targets = Array.from(root.querySelectorAll('button, input, select, textarea, summary, [tabindex="0"]'))
      .filter(el => !el.disabled && el.getClientRects().length);
    if (event.shiftKey && event.target === targets[0]) {
      event.preventDefault();
      targets.at(-1)?.focus();
    } else if (!event.shiftKey && event.target === targets.at(-1)) {
      event.preventDefault();
      targets[0]?.focus();
    }
  });
  window.workspaceTasks = {open, close};
})();
