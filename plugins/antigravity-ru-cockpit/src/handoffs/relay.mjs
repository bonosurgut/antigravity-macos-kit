import fs from 'node:fs';
import path from 'node:path';
import {
  resolveGlobalHandoffsDir,
  withFileLock,
  writeJsonAtomic,
} from '../state/atomic-json.mjs';
import {
  getPendingHandoffsLockPath,
  getPendingHandoffsPath,
  isHandoffInterruptActive,
  loadAllSessionsState,
  loadPendingHandoffs,
  normalizeProjectRoot,
  PENDING_HANDOFF_MAX_AGE_MS,
  registerPendingHandoff,
  sameProjectRoot,
  updateSessionState,
} from '../state/sessions.mjs';
import { loadSettings } from '../state/settings.mjs';

export const MIN_HANDOFF_BYTES = 200;
export const UI_LAUNCH_DEDUP_WINDOW_MS = 15_000;

export const PROJECT_HANDOFF_REL_DIRS = Object.freeze([
  'docs/superpowers/handoffs',
  'plans/handoffs',
  'docs/handoffs',
  '.agents/handoffs',
  '.claude/handoffs',
]);

/**
 * Пытается вывести корень проекта из пути файла хэндоффа (например,
 * `/Users/.../MyApp/plans/handoffs/HANDOFF_...md` -> `/Users/.../MyApp`).
 */
export function inferProjectRootFromHandoffPath(handoffPath) {
  if (!handoffPath || typeof handoffPath !== 'string') return '';
  const resolved = path.resolve(handoffPath);
  const norm = resolved.replace(/\\/g, '/');
  if (norm.includes('/_global-handoffs/')) return '';

  for (const rel of PROJECT_HANDOFF_REL_DIRS) {
    const marker = `/${rel}/`;
    const idx = norm.lastIndexOf(marker);
    if (idx > 0) {
      return norm.slice(0, idx);
    }
  }
  return '';
}

/**
 * Разбирает заголовок и метаданные файла хэндоффа.
 * Поддерживает и формат handoffnew (`# Title`, `**Chain:** ...`, `**Status:** ...`),
 * и YAML frontmatter (`--- ... ---`).
 */
export function parseHandoffHeader(content = '', fallbackFileName = '') {
  const text = String(content || '');
  const meta = {
    title: '',
    status: '',
    date: '',
    chainTag: '',
    seq: 1,
    projectRoot: '',
  };

  // 1. YAML frontmatter (если есть)
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch) {
    const fm = fmMatch[1];
    const readFm = (key) => {
      const m = fm.match(new RegExp(`^${key}\\s*:\\s*(.+)$`, 'm'));
      return m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
    };
    meta.title = readFm('title') || meta.title;
    meta.status = readFm('status') || meta.status;
    meta.chainTag = readFm('chain') || meta.chainTag;
    const seqVal = Number(readFm('seq'));
    if (Number.isFinite(seqVal) && seqVal >= 1) meta.seq = seqVal;
    const pr = readFm('project_root');
    if (pr && pr !== 'global') meta.projectRoot = pr;
  }

  // 2. Markdown-заголовок и поля формата handoffnew (`**Date:**`, `**Status:**`, `**Chain:**`)
  if (!meta.title) {
    const h1 = text.match(/^#\s+(.+)$/m);
    if (h1) meta.title = h1[1].trim();
  }
  if (!meta.date) {
    const dm = text.match(/^\*\*Date:\*\*\s*(.+)$/m);
    if (dm) meta.date = dm[1].trim().replace(/`/g, '');
  }
  if (!meta.status) {
    const sm = text.match(/^\*\*Status:\*\*\s*(.+)$/m);
    if (sm) meta.status = sm[1].trim().replace(/`/g, '');
  }

  const chainLine = text.match(/^\*\*Chain:\*\*\s*(.+)$/m);
  if (chainLine) {
    const rawChain = chainLine[1].trim();
    const tagMatch = rawChain.match(/^`?([^\s`]+)`?\s+seq\s+`?(\d+)`?/i);
    if (tagMatch) {
      meta.chainTag = meta.chainTag || tagMatch[1].trim();
      meta.seq = Math.max(1, Number(tagMatch[2]) || 1);
    } else if (!meta.chainTag) {
      meta.chainTag = rawChain.replace(/`/g, '').split(/\s+/)[0] || '';
    }
  }

  // 3. Фоллбэк из имени файла: HANDOFF_{chain}_{slug}_{YYYY-MM-DD}.md
  if (!meta.title && fallbackFileName) {
    meta.title = fallbackFileName
      .replace(/\.md$/i, '')
      .replace(/^HANDOFF_/i, '')
      .replace(/^\d{8}-\d{6}-/, '')
      .replace(/[_-]+/g, ' ')
      .trim();
  }

  return meta;
}

export function readHandoffText(handoffPath, maxBytes = 8192) {
  try {
    const resolved = path.resolve(String(handoffPath || '').trim());
    if (!fs.existsSync(resolved)) {
      return { ok: false, error: `File not found: ${resolved}` };
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      return { ok: false, error: `Not a file: ${resolved}` };
    }
    const len = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(resolved, 'r');
    try {
      fs.readSync(fd, buf, 0, len, 0);
    } finally {
      fs.closeSync(fd);
    }
    const content = buf.toString('utf8');
    const parsed = parseHandoffHeader(content, path.basename(resolved));
    return {
      ok: true,
      path: resolved,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      content,
      ...parsed,
      projectRoot: parsed.projectRoot || inferProjectRootFromHandoffPath(resolved),
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Собирает стартовое сообщение для новой сессии в стиле `Paste prompt` из навыка handoff.
 */
export function buildHandoffRestorePrompt(handoffPath, { chainTag = '', seq = 1 } = {}) {
  const safePath = String(handoffPath || '').trim();
  const chainSuffix = chainTag ? ` (seq ${Math.max(1, Number(seq) || 1)}, ${chainTag})` : '';
  return [
    `Read \`${safePath}\`${chainSuffix} and continue from "Where We're Going".`,
    '',
    'Before starting work:',
    '1. Summarize in 5-8 lines: goal, current state, what was tried and failed',
    '2. Read ONLY the "Must-read" files from Quick Start; open other files when the task reaches them',
    '3. State what you\'ll verify first and your planned first action',
    'Then wait for my go-ahead.',
  ].join('\n');
}

/**
 * Проверяет файл хэндоффа и регистрирует его в очереди pending_handoffs.json.
 * Заодно завершает флаг прерывания (handoffInterruptAtMs) исходной сессии.
 */
export function registerPendingHandoffChecked(
  dataDir,
  {
    handoffPath = '',
    projectRoot = '',
    title = '',
    chainTag = '',
    seq = 0,
    sourceConversationId = '',
  } = {},
) {
  const rawPath = String(handoffPath || '').trim();
  if (!rawPath) {
    return { ok: false, error: 'handoffPath is required.' };
  }

  const info = readHandoffText(rawPath, 16_384);
  if (!info.ok) {
    return { ok: false, error: info.error };
  }
  if (info.size < MIN_HANDOFF_BYTES) {
    return {
      ok: false,
      error: `Handoff file is too small (${info.size} bytes < ${MIN_HANDOFF_BYTES} bytes). Write the full handoff first.`,
    };
  }

  const finalProjectRoot = normalizeProjectRoot(projectRoot || info.projectRoot || '');
  const finalTitle = String(title || info.title || path.basename(info.path)).trim();
  const finalChainTag = String(chainTag || info.chainTag || '').trim();
  const finalSeq = Math.max(1, Number(seq || info.seq) || 1);

  let resolvedSourceConvId = String(sourceConversationId || '').trim();
  if (!resolvedSourceConvId) {
    const allStates = loadAllSessionsState(dataDir);
    let bestId = '';
    let bestTs = 0;
    for (const [cid, st] of Object.entries(allStates)) {
      if (!isHandoffInterruptActive(st)) continue;
      if (finalProjectRoot && st?.workspacePath && !sameProjectRoot(st.workspacePath, finalProjectRoot)) {
        continue;
      }
      const ts = Number(st?.handoffInterruptAtMs || 0);
      if (ts > bestTs) {
        bestTs = ts;
        bestId = cid;
      }
    }
    if (bestId) {
      resolvedSourceConvId = bestId;
    }
  }

  const item = registerPendingHandoff(dataDir, {
    projectRoot: finalProjectRoot,
    handoffPath: info.path,
    title: finalTitle,
    chainTag: finalChainTag,
    seq: finalSeq,
    sourceConversationId: resolvedSourceConvId,
  });

  if (resolvedSourceConvId) {
    const settings = loadSettings(dataDir);
    updateSessionState(
      dataDir,
      resolvedSourceConvId,
      {
        handoffInterruptAtMs: 0,
        handoffInterruptInjectedAtMs: 0,
        handoffPromptPending: false,
        handoffCompletedAtMs: Date.now(),
      },
      settings.handoffThresholdPct,
    );
  }

  return {
    ok: true,
    item,
  };
}

/**
 * Атомарно под файловым локом захватывает свежую эстафету в SessionStart (резервный слой 2).
 * Если сессию только что запустила сама панель (< 15 сек), возвращает skipInject: true.
 */
export function consumePendingHandoffForSession(
  dataDir,
  { conversationId = '', projectRoot = '', workspacePaths = [], nowMs = Date.now() } = {},
) {
  const convId = String(conversationId || '').trim();
  if (!convId) return { found: false };

  const candidateRoots = [
    ...(Array.isArray(workspacePaths) ? workspacePaths : []),
    projectRoot,
  ]
    .map((p) => normalizeProjectRoot(p))
    .filter(Boolean);

  return withFileLock(getPendingHandoffsLockPath(dataDir), () => {
    const store = loadPendingHandoffs(dataDir);
    let matchedIndex = -1;

    for (let i = 0; i < store.items.length; i += 1) {
      const item = store.items[i];
      if (!item || item.consumed) continue;
      if (nowMs - Number(item.createdAtEpochMs || 0) > PENDING_HANDOFF_MAX_AGE_MS) continue;
      if (item.sourceConversationId && item.sourceConversationId === convId) continue;

      // Если запись привязана к проекту — требуем совпадение с папкой новой сессии
      if (item.projectRoot) {
        if (candidateRoots.length === 0) continue;
        const rootMatches = candidateRoots.some((r) => sameProjectRoot(r, item.projectRoot));
        if (!rootMatches) continue;
      }

      if (!item.handoffPath || !fs.existsSync(item.handoffPath)) continue;
      matchedIndex = i;
      break;
    }

    if (matchedIndex === -1) {
      return { found: false };
    }

    const item = store.items[matchedIndex];
    const launchingAgeMs =
      Number(item.launchingByUiAtMs || 0) > 0 ? nowMs - Number(item.launchingByUiAtMs) : Infinity;
    const launchedByUiRecently = launchingAgeMs >= -5000 && launchingAgeMs < UI_LAUNCH_DEDUP_WINDOW_MS;

    item.consumed = true;
    if (!item.launchedConversationId) {
      item.launchedConversationId = convId;
    }
    writeJsonAtomic(getPendingHandoffsPath(dataDir), store);

    return {
      found: true,
      skipInject: launchedByUiRecently,
      id: item.id,
      handoffPath: item.handoffPath,
      projectRoot: item.projectRoot,
      title: item.title || '',
      chainTag: item.chainTag || '',
      seq: item.seq || 1,
    };
  });
}

/**
 * Возвращает список последних файлов хэндоффа текущего проекта (или _global-handoffs).
 */
export function listProjectHandoffs(projectRoot = '', { limit = 12, env = process.env } = {}) {
  const dirs = [];
  const normRoot = normalizeProjectRoot(projectRoot);
  if (normRoot) {
    for (const rel of PROJECT_HANDOFF_REL_DIRS) {
      const candidate = path.join(normRoot, rel);
      if (fs.existsSync(candidate)) dirs.push(candidate);
    }
  }
  const globalDir = resolveGlobalHandoffsDir(env);
  if (!normRoot && fs.existsSync(globalDir)) {
    dirs.push(globalDir);
  }

  const seen = new Set();
  const entries = [];

  for (const dir of dirs) {
    let files = [];
    try {
      files = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of files) {
      if (!d.isFile()) continue;
      if (!d.name.endsWith('.md')) continue;
      if (d.name.toUpperCase() === 'INDEX.MD') continue;
      const fullPath = path.join(dir, d.name);
      if (seen.has(fullPath)) continue;
      seen.add(fullPath);

      const info = readHandoffText(fullPath, 4096);
      if (!info.ok || info.size < 50) continue;
      entries.push({
        path: info.path,
        fileName: d.name,
        title: info.title || d.name,
        status: info.status || '',
        date: info.date || '',
        chainTag: info.chainTag || '',
        seq: info.seq || 1,
        mtimeMs: info.mtimeMs,
        size: info.size,
      });
    }
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries.slice(0, limit);
}

/**
 * Страховочный детектор для PostInvocation: ищет в последних строках транскрипта
 * файл хэндоффа (HANDOFF_*.md или внутри .../handoffs/*.md), записанный агентом после sinceMs.
 */
export function detectWrittenHandoffInTranscript(transcriptPath, sinceMs = 0) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return '';
  try {
    const raw = fs.readFileSync(transcriptPath, 'utf8');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const tail = lines.slice(-60);
    for (let i = tail.length - 1; i >= 0; i -= 1) {
      const line = tail[i];
      if (!line.includes('handoff') && !line.includes('HANDOFF_')) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const stepStr = JSON.stringify(parsed);
      const matches = stepStr.match(/\/[^\s"'\\]+(?:HANDOFF_[^\s"'\\]*\.md|\/handoffs\/[^\s"'\\]+\.md)/g);
      if (!matches) continue;
      for (let j = matches.length - 1; j >= 0; j -= 1) {
        const candidate = matches[j];
        if (path.basename(candidate).toUpperCase() === 'INDEX.MD') continue;
        if (!fs.existsSync(candidate)) continue;
        const st = fs.statSync(candidate);
        if (!st.isFile() || st.size < MIN_HANDOFF_BYTES) continue;
        if (sinceMs > 0 && st.mtimeMs < sinceMs - 5000) continue;
        return candidate;
      }
    }
  } catch {
    return '';
  }
  return '';
}
