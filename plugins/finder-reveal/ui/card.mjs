import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const state = {
  data: null,
  busy: false,
  statusText: '',
  statusKind: '', // '', 'ok', 'err'
};

let statusTimer = null;

function pickIcon(data) {
  if (!data) return '📄';
  if (data.isDirectory) return '📁';
  const ext = String(data.ext || '').toLowerCase();
  if (ext === '.docx' || ext === '.doc') return '📘';
  if (ext === '.xlsx' || ext === '.xls' || ext === '.csv') return '📊';
  if (ext === '.pdf') return '📕';
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(ext)) return '🖼️';
  if (['.zip', '.tar', '.gz'].includes(ext)) return '🗜️';
  if (['.mp4', '.mov', '.mkv', '.webm'].includes(ext)) return '🎬';
  if (['.mp3', '.wav', '.m4a'].includes(ext)) return '🎵';
  return '📄';
}

function setStatus(text, kind = 'ok', autoClearMs = 2600) {
  state.statusText = text;
  state.statusKind = kind;
  if (statusTimer) clearTimeout(statusTimer);
  render();
  if (autoClearMs > 0) {
    statusTimer = setTimeout(() => {
      state.statusText = '';
      state.statusKind = '';
      render();
    }, autoClearMs);
  }
}

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to textarea fallback
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

const app = new App({ name: 'Finder Reveal', version: '1.0.0' }, {});

async function callAction(toolName, okMessage) {
  if (!state.data?.path || state.busy) return;
  state.busy = true;
  render();
  try {
    const res = await app.callServerTool({
      name: toolName,
      arguments: { path: state.data.path },
    });
    const sc = res?.structuredContent;
    if (res?.isError || sc?.ok === false) {
      const msg = sc?.error || res?.content?.[0]?.text || 'Ошибка выполнения';
      setStatus(msg, 'err', 5000);
    } else {
      setStatus(okMessage, 'ok', 2400);
    }
  } catch (err) {
    setStatus(err?.message || 'Ошибка связи с плагином', 'err', 5000);
  } finally {
    state.busy = false;
    render();
  }
}

function render() {
  const root = document.getElementById('root');
  if (!root) return;

  const d = state.data;
  if (!d) {
    root.innerHTML = '<div class="card"><span class="muted">Загрузка файла…</span></div>';
    return;
  }

  if (d.ok === false) {
    root.innerHTML = '';
    const card = document.createElement('div');
    card.className = 'card card-err';
    card.textContent = d.error || 'Файл не найден';
    root.appendChild(card);
    return;
  }

  root.innerHTML = '';
  const card = document.createElement('div');
  card.className = 'card';

  const info = document.createElement('div');
  info.className = 'info';

  const icon = document.createElement('span');
  icon.className = 'icon';
  icon.textContent = pickIcon(d);

  const meta = document.createElement('div');
  meta.className = 'meta';

  const titleRow = document.createElement('div');
  titleRow.className = 'title-row';

  const title = document.createElement('span');
  title.className = 'title';
  title.textContent = d.label || d.name || d.path;
  title.title = d.path;
  titleRow.appendChild(title);

  if (d.sizeText) {
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = d.sizeText;
    titleRow.appendChild(badge);
  }

  const dir = document.createElement('div');
  dir.className = 'dir';
  dir.textContent = d.shortDir || d.dir || '';
  dir.title = d.path;

  meta.appendChild(titleRow);
  meta.appendChild(dir);
  info.appendChild(icon);
  info.appendChild(meta);

  const actions = document.createElement('div');
  actions.className = 'actions';

  const revealBtn = document.createElement('button');
  revealBtn.type = 'button';
  revealBtn.className = 'btn btn-primary';
  revealBtn.disabled = state.busy;
  revealBtn.textContent = 'Показать в Finder';
  revealBtn.addEventListener('click', () => callAction('reveal_in_finder', 'Открыто в Finder'));
  actions.appendChild(revealBtn);

  if (d.canOpen) {
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'btn btn-secondary';
    openBtn.disabled = state.busy;
    openBtn.textContent = 'Открыть';
    openBtn.addEventListener('click', () => callAction('open_file', 'Файл открыт'));
    actions.appendChild(openBtn);
  }

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn btn-ghost';
  copyBtn.disabled = state.busy;
  copyBtn.textContent = 'Копировать путь';
  copyBtn.addEventListener('click', async () => {
    const ok = await copyText(d.path);
    setStatus(ok ? 'Путь скопирован' : 'Не удалось скопировать', ok ? 'ok' : 'err', 2000);
  });
  actions.appendChild(copyBtn);

  card.appendChild(info);
  card.appendChild(actions);
  root.appendChild(card);

  if (state.statusText) {
    const st = document.createElement('div');
    st.className = `status ${state.statusKind === 'err' ? 'status-err' : 'status-ok'}`;
    st.textContent = state.statusText;
    root.appendChild(st);
  }
}

// Register handlers BEFORE app.connect() per MCP Apps lifecycle rules.
app.ontoolinput = ({ arguments: args }) => {
  if (!state.data && args?.path) {
    state.data = {
      ok: true,
      path: String(args.path),
      name: String(args.path).split('/').pop() || String(args.path),
      label: args.label ? String(args.label) : undefined,
      dir: '',
      sizeText: '',
      canOpen: false,
    };
    render();
  }
};

app.ontoolresult = (result) => {
  if (result?.structuredContent && typeof result.structuredContent === 'object') {
    state.data = result.structuredContent;
  } else if (result?.isError) {
    state.data = { ok: false, error: result?.content?.[0]?.text || 'Ошибка' };
  }
  render();
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

render();

(async () => {
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
})();
