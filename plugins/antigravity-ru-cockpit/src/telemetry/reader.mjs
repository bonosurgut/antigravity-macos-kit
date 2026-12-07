import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_CTX_MAX } from './context.mjs';

/**
 * Определяет корневой каталог журналов Antigravity brain/.
 */
export function resolveBrainDir(env = process.env) {
  if (env.ANTIGRAVITY_BRAIN_DIR && env.ANTIGRAVITY_BRAIN_DIR.trim()) {
    return path.resolve(env.ANTIGRAVITY_BRAIN_DIR.trim());
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

/**
 * Точный резолвер пути журнала:
 * 1) Системный путь Antigravity 2.0: <brainDir>/<id>/.system_generated/logs/transcript.jsonl
 * 2) Запасной плоский путь для компактных фикстур: <brainDir>/<id>/transcript.jsonl
 */
export function resolveTranscriptPath(brainDir, conversationId) {
  if (!brainDir || !conversationId) return null;
  const nestedPath = path.join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  if (fs.existsSync(nestedPath)) {
    return nestedPath;
  }
  const flatPath = path.join(brainDir, conversationId, 'transcript.jsonl');
  if (fs.existsSync(flatPath)) {
    return flatPath;
  }
  return null;
}

/**
 * Находит соседний полный журнал transcript_full.jsonl рядом с transcript.jsonl.
 */
export function resolveFullTranscriptPath(transcriptPath) {
  if (!transcriptPath) return null;
  const candidate = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
  return fs.existsSync(candidate) ? candidate : null;
}

/**
 * Единая распаковка двойной сериализации аргументов tool_calls[].args.
 * Если строковое значение поля начинается с [, { или ", один раз безопасно парсит его через JSON.parse.
 */
export function unwrapToolArgs(rawArgs) {
  if (rawArgs === null || rawArgs === undefined) {
    return {};
  }

  let source = rawArgs;
  if (typeof source === 'string') {
    const trimmed = source.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        source = JSON.parse(trimmed);
      } catch {
        return { raw: rawArgs };
      }
    } else {
      return { raw: rawArgs };
    }
  }

  if (typeof source !== 'object' || Array.isArray(source)) {
    return source;
  }

  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.startsWith('[') || trimmed.startsWith('{') || trimmed.startsWith('"')) {
        try {
          out[key] = JSON.parse(trimmed);
          continue;
        } catch {
          // оставляем исходную строку, если это не валидный JSON
        }
      }
    }
    out[key] = value;
  }
  return out;
}

function safeTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function extractTokenUsage(step) {
  const usage = step.usage || step.token_usage || step.tokenUsage || {};
  const inputTokens =
    Number(
      step.input_tokens ??
        step.inputTokens ??
        usage.input_tokens ??
        usage.inputTokens ??
        0,
    ) || 0;
  const cacheReadTokens =
    Number(
      step.cache_read_tokens ??
        step.cacheReadTokens ??
        usage.cache_read_tokens ??
        usage.cacheReadTokens ??
        0,
    ) || 0;
  const outputTokens =
    Number(
      step.output_tokens ??
        step.outputTokens ??
        usage.output_tokens ??
        usage.outputTokens ??
        0,
    ) || 0;
  const model = String(
    step.model ?? step.model_name ?? step.modelName ?? usage.model ?? '',
  ).trim();

  return { inputTokens, cacheReadTokens, outputTokens, model };
}

function cleanUserTitle(rawContent) {
  if (typeof rawContent !== 'string') return '';
  let text = rawContent;
  const reqMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (reqMatch && reqMatch[1]) {
    text = reqMatch[1];
  }
  text = text
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > 72) {
    return `${text.slice(0, 69)}...`;
  }
  return text;
}

/**
 * Извлекает предполагаемую папку проекта внутри scratch/<slug> из аргументов шагов,
 * если в беседе не привязан workspacePath.
 */
export function extractSuggestedProjectPathFromPath(filePath, scratchRoot) {
  if (typeof filePath !== 'string' || !filePath.trim()) return '';
  const normFile = filePath.replace(/\\/g, '/');
  const normScratch = (
    scratchRoot || path.join(os.homedir(), '.gemini', 'antigravity', 'scratch')
  )
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');

  const lowerFile = normFile.toLowerCase();
  const lowerScratch = normScratch.toLowerCase();

  let rel = '';
  if (lowerFile.startsWith(`${lowerScratch}/`)) {
    rel = normFile.slice(normScratch.length + 1);
  } else {
    const marker = '/.gemini/antigravity/scratch/';
    const idx = lowerFile.indexOf(marker);
    if (idx !== -1) {
      const base = normFile.slice(0, idx + marker.length - 1);
      rel = normFile.slice(idx + marker.length);
      const slug = rel.split('/')[0];
      if (slug && slug !== '_global-handoffs' && !slug.startsWith('.')) {
        const candidate = path.resolve(base, slug);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
          return candidate;
        }
      }
      return '';
    }
    return '';
  }

  const slug = rel.split('/')[0];
  if (!slug || slug === '_global-handoffs' || slug.startsWith('.')) {
    return '';
  }
  const candidate = path.resolve(normScratch, slug);
  try {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  } catch {
    // ignore fs errors
  }
  return '';
}

function detectScratchProjectFromToolCall(name, args, scratchRoot) {
  if (!args || typeof args !== 'object') return '';
  const pathKeys = ['Path', 'path', 'TargetFile', 'filePath', 'Cwd', 'cwd', 'Directory'];
  for (const key of pathKeys) {
    if (typeof args[key] === 'string') {
      const found = extractSuggestedProjectPathFromPath(args[key], scratchRoot);
      if (found) return found;
    }
  }
  if (name === 'run_command' && typeof args.CommandLine === 'string') {
    const cmd = args.CommandLine;
    const match = cmd.match(/[A-Za-z]:[\\/][^"'\s;]*?\.gemini[\\/]antigravity[\\/]scratch[\\/][^\\/"'\s;]+/i);
    if (match && match[0]) {
      const found = extractSuggestedProjectPathFromPath(`${match[0]}/file`, scratchRoot);
      if (found) return found;
    }
  }
  return '';
}

const UUID_V4_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SENDER_UUID_RE = /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![/\\])/gi;
const REQUEST_ID_UUID_RE = /"request_id"\s*:\s*"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"|request_id=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function extractUuids(text) {
  if (typeof text !== 'string' || !text) return [];
  // Исключаем служебные request_id из ответов read_board и системных логов
  const sanitized = text.replace(REQUEST_ID_UUID_RE, '');
  const matches = sanitized.match(UUID_V4_RE);
  if (!matches) return [];
  const unique = [];
  const seen = new Set();
  for (const m of matches) {
    const norm = m.toLowerCase();
    if (!seen.has(norm)) {
      seen.add(norm);
      unique.push(norm);
    }
  }
  return unique;
}

function extractSenderUuids(step, contentStr) {
  const unique = [];
  const seen = new Set();
  const push = (val) => {
    const norm = String(val || '').trim().toLowerCase();
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      unique.push(norm);
    }
  };

  if (typeof step?.sender === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(step.sender.trim())) {
    push(step.sender);
  }
  if (typeof contentStr === 'string' && contentStr.includes('sender=')) {
    SENDER_UUID_RE.lastIndex = 0;
    let m;
    while ((m = SENDER_UUID_RE.exec(contentStr)) !== null) {
      push(m[1]);
    }
  }
  return unique;
}

function createEmptyEntry(conversationId, transcriptPath) {
  return {
    conversationId,
    transcriptPath,
    fullTranscriptPath: resolveFullTranscriptPath(transcriptPath),
    lastSize: 0,
    lastMtimeMs: 0,
    lastValidByteOffset: 0,
    corruptedLinesCount: 0,
    totalStepsCount: 0,
    lineIndex: 0,
    fullLineSizes: [],
    fullLastSize: 0,
    fullLastOffset: 0,
    hasExplicitUserInput: false,
    firstUserChars: 0,
    title: '',
    firstPlanner: null,
    lastPlanner: null,
    lastFinalAnswer: '',
    plannerSteps: [],
    xrayChars: {
      userChars: 0,
      modelChars: 0,
      toolChars: 0,
    },
    toolCallInvocations: [],
    initialSystemMessages: [],
    childLinkEvents: [],
    recentSteps: [],
    consecutiveToolErrors: 0,
    lastPlannerToolCallsCount: 0,
    toolResponsesSinceLastPlanner: 0,
    workspacePaths: [],
    suggestedProjectPath: '',
    firstStepAtMs: 0,
    lastStepAtMs: 0,
    lastStatus: '',
    lastStepType: '',
    lastStepIndex: -1,
  };
}

/**
 * Доиндексирует длины строк (в байтах) соседнего transcript_full.jsonl,
 * чтобы уточнять размеры шагов с truncated_fields без загрузки полного файла в память.
 */
function syncFullTranscriptLineSizes(entry) {
  if (!entry.fullTranscriptPath) {
    entry.fullTranscriptPath = resolveFullTranscriptPath(entry.transcriptPath);
  }
  if (!entry.fullTranscriptPath) return;

  let stat;
  try {
    stat = fs.statSync(entry.fullTranscriptPath);
  } catch {
    return;
  }

  if (stat.size === entry.fullLastSize) return;
  if (stat.size < entry.fullLastOffset) {
    entry.fullLineSizes = [];
    entry.fullLastOffset = 0;
  }

  const delta = stat.size - entry.fullLastOffset;
  if (delta <= 0) {
    entry.fullLastSize = stat.size;
    return;
  }

  const fd = fs.openSync(entry.fullTranscriptPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(delta);
    let readTotal = 0;
    while (readTotal < delta) {
      const n = fs.readSync(fd, buf, readTotal, delta - readTotal, entry.fullLastOffset + readTotal);
      if (n <= 0) break;
      readTotal += n;
    }

    let lineStart = 0;
    let lastNewline = -1;
    for (let i = 0; i < readTotal; i++) {
      if (buf[i] === 0x0a) {
        entry.fullLineSizes.push(i - lineStart);
        lineStart = i + 1;
        lastNewline = i;
      }
    }
    if (lastNewline >= 0) {
      entry.fullLastOffset += lastNewline + 1;
    }
    entry.fullLastSize = stat.size;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Инкрементальный кэширующий ридер журналов transcript.jsonl.
 */
export class TranscriptReader {
  constructor(options = {}) {
    this.cache = new Map();
    this.scratchRoot = options.scratchRoot || null;
  }

  clear() {
    this.cache.clear();
  }

  getCached(conversationId) {
    return this.cache.get(conversationId) || null;
  }

  readIncremental(brainDir, conversationId, explicitTranscriptPath = null) {
    const transcriptPath = explicitTranscriptPath || resolveTranscriptPath(brainDir, conversationId);
    if (!transcriptPath) {
      return null;
    }

    let stat;
    try {
      stat = fs.statSync(transcriptPath);
    } catch {
      return null;
    }

    let entry = this.cache.get(conversationId);
    if (
      entry &&
      entry.transcriptPath === transcriptPath &&
      entry.lastSize === stat.size &&
      entry.lastMtimeMs === stat.mtimeMs
    ) {
      return entry;
    }

    // Если файл уменьшился (усечка / перезапись после /compact) или сменился путь — сбрасываем кэш
    if (!entry || entry.transcriptPath !== transcriptPath || stat.size < entry.lastValidByteOffset) {
      entry = createEmptyEntry(conversationId, transcriptPath);
      this.cache.set(conversationId, entry);
    }

    const bytesToRead = stat.size - entry.lastValidByteOffset;
    if (bytesToRead > 0) {
      const fd = fs.openSync(transcriptPath, 'r');
      let buf;
      let readTotal = 0;
      try {
        buf = Buffer.allocUnsafe(bytesToRead);
        while (readTotal < bytesToRead) {
          const n = fs.readSync(fd, buf, readTotal, bytesToRead - readTotal, entry.lastValidByteOffset + readTotal);
          if (n <= 0) break;
          readTotal += n;
        }
      } finally {
        fs.closeSync(fd);
      }

      // Нарезаем строго по байту 0x0A (\n); оборванный хвост без \n отбрасываем до следующего такта
      let lineStart = 0;
      let lastNewline = -1;
      for (let i = 0; i < readTotal; i++) {
        if (buf[i] === 0x0a) {
          let lineEnd = i;
          if (lineEnd > lineStart && buf[lineEnd - 1] === 0x0d) {
            lineEnd--;
          }
          const lineStr = buf.subarray(lineStart, lineEnd).toString('utf8');
          const currentLineIdx = entry.lineIndex;
          entry.lineIndex += 1;

          if (lineStr.trim().length > 0) {
            this.#processLine(entry, lineStr, currentLineIdx);
          }
          lineStart = i + 1;
          lastNewline = i;
        }
      }

      if (lastNewline >= 0) {
        entry.lastValidByteOffset += lastNewline + 1;
      }
    }

    entry.lastSize = stat.size;
    entry.lastMtimeMs = stat.mtimeMs;
    return entry;
  }

  #processLine(entry, lineStr, lineIdx) {
    let step;
    try {
      step = JSON.parse(lineStr);
    } catch {
      entry.corruptedLinesCount += 1;
      return;
    }

    if (!step || typeof step !== 'object') {
      entry.corruptedLinesCount += 1;
      return;
    }

    entry.totalStepsCount += 1;
    const type = String(step.type || '').toUpperCase();
    const source = String(step.source || '').toUpperCase();
    const status = String(step.status || '').toUpperCase();
    const createdAtMs = safeTimestampMs(step.created_at || step.createdAt);
    const stepIndex = Number.isFinite(Number(step.step_index)) ? Number(step.step_index) : lineIdx;

    if (createdAtMs > 0) {
      if (!entry.firstStepAtMs) entry.firstStepAtMs = createdAtMs;
      if (createdAtMs >= entry.lastStepAtMs) entry.lastStepAtMs = createdAtMs;
    }
    entry.lastStatus = status || entry.lastStatus;
    entry.lastStepType = type;
    entry.lastStepIndex = stepIndex;

    // Если в шаге есть workspace_paths / workspacePaths
    const wsCandidates = step.workspace_paths || step.workspacePaths;
    if (Array.isArray(wsCandidates)) {
      for (const wp of wsCandidates) {
        if (typeof wp === 'string' && wp.trim() && !entry.workspacePaths.includes(wp.trim())) {
          entry.workspacePaths.push(wp.trim());
        }
      }
    }

    // Уточнение реальной длины для усечённых строк по transcript_full.jsonl
    const hasTruncated = Array.isArray(step.truncated_fields) && step.truncated_fields.length > 0;
    let fullLineExtraBytes = 0;
    if (hasTruncated) {
      syncFullTranscriptLineSizes(entry);
      const fullBytes = entry.fullLineSizes[lineIdx];
      const compactBytes = Buffer.byteLength(lineStr, 'utf8');
      if (typeof fullBytes === 'number' && fullBytes > compactBytes) {
        fullLineExtraBytes = fullBytes - compactBytes;
      }
    }

    const contentStr = typeof step.content === 'string' ? step.content : '';
    const thinkingStr = typeof step.thinking === 'string' ? step.thinking : '';

    // Первые 3 системных шага сохраняем для сопоставления дочерних папок brain/<id> в tree.mjs
    if (
      (type === 'SYSTEM_MESSAGE' || source === 'SYSTEM' || contentStr.includes('<SYSTEM_MESSAGE>')) &&
      entry.initialSystemMessages.length < 3 &&
      contentStr.length > 0
    ) {
      entry.initialSystemMessages.push(contentStr.slice(0, 2000));
    }

    // Сигналы связывания потомков (UUIDv4 в ответах GENERIC/TOOL_RESULT и sender= в SYSTEM_MESSAGE)
    const isLinkCandidateStep =
      type === 'GENERIC' ||
      type === 'SYSTEM_MESSAGE' ||
      type === 'TOOL_RESULT' ||
      type.includes('TOOL') ||
      contentStr.includes('sender=') ||
      typeof step.sender === 'string';
    if (isLinkCandidateStep) {
      const uuids = extractUuids(contentStr);
      const senderIds = extractSenderUuids(step, contentStr);
      const hasWorkflowSpawn = entry.toolCallInvocations.some((inv) => inv.name === 'run_workflow');
      if (uuids.length > 0 || senderIds.length > 0 || (hasWorkflowSpawn && type !== 'SYSTEM_MESSAGE')) {
        entry.childLinkEvents.push({
          stepIndex,
          createdAtMs,
          type,
          source,
          status,
          uuids,
          senderIds,
          contentPreview: contentStr.slice(0, 600),
        });
      }
    }

    // Распаковка tool_calls с unwrapToolArgs
    const normalizedToolCalls = [];
    if (Array.isArray(step.tool_calls)) {
      for (const tc of step.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const name = String(tc.name || tc.tool_name || '');
        const unwrappedArgs = unwrapToolArgs(tc.args ?? tc.arguments);
        normalizedToolCalls.push({
          id: tc.id || '',
          name,
          args: unwrappedArgs,
        });
        entry.toolCallInvocations.push({
          id: tc.id || '',
          stepIndex,
          createdAtMs,
          name,
          args: unwrappedArgs,
        });

        // Поиск созданной папки проекта в scratch/, если workspace не задан
        if (entry.workspacePaths.length === 0 && !entry.suggestedProjectPath) {
          const suggested = detectScratchProjectFromToolCall(name, unwrappedArgs, this.scratchRoot);
          if (suggested) {
            entry.suggestedProjectPath = suggested;
          }
        }
      }
    }

    // Распределение символов для Рентгена и учёт типов шагов
    if (source === 'USER_EXPLICIT' || (type === 'USER_INPUT' && source !== 'SYSTEM')) {
      entry.hasExplicitUserInput = true;
      const userLen = contentStr.length + fullLineExtraBytes;
      if (!entry.firstUserChars && userLen > 0) {
        entry.firstUserChars = userLen;
      }
      if (!entry.title && contentStr) {
        entry.title = cleanUserTitle(contentStr);
      }
      entry.xrayChars.userChars += userLen;
    } else if (type === 'PLANNER_RESPONSE') {
      const usage = extractTokenUsage(step);
      const plannerRecord = {
        stepIndex,
        createdAtMs,
        inputTokens: usage.inputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        outputTokens: usage.outputTokens,
        input_tokens: usage.inputTokens,
        cache_read_tokens: usage.cacheReadTokens,
        output_tokens: usage.outputTokens,
        model: usage.model,
        content: contentStr,
        toolCalls: normalizedToolCalls,
      };
      if (!entry.firstPlanner) {
        entry.firstPlanner = plannerRecord;
      }
      entry.lastPlanner = plannerRecord;
      if (contentStr.trim()) {
        entry.lastFinalAnswer = contentStr.trim().slice(0, 12_000);
      }
      entry.lastPlannerToolCallsCount = normalizedToolCalls.length;
      entry.toolResponsesSinceLastPlanner = 0;

      entry.plannerSteps.push({
        stepIndex,
        createdAtMs,
        inputTokens: usage.inputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        outputTokens: usage.outputTokens,
        model: usage.model,
      });

      const toolCallsStrLen = normalizedToolCalls.length > 0 ? JSON.stringify(normalizedToolCalls).length : 0;
      entry.xrayChars.modelChars += contentStr.length + thinkingStr.length + toolCallsStrLen + fullLineExtraBytes;
    } else if (type === 'GENERIC' || type === 'SYSTEM_MESSAGE' || type === 'TOOL_RESULT' || type.includes('TOOL')) {
      entry.xrayChars.toolChars += contentStr.length + fullLineExtraBytes;

      // Счётчик ответов на tool_calls и подряд идущих ошибок инструментов для status.mjs / drain-guard
      if (type !== 'SYSTEM_MESSAGE') {
        entry.toolResponsesSinceLastPlanner += 1;
        const hasErr = status === 'ERROR' || Boolean(step.error);
        if (hasErr) {
          entry.consecutiveToolErrors += 1;
        } else if (status === 'DONE' || status === 'SUCCESS' || status === 'OK' || !status) {
          entry.consecutiveToolErrors = 0;
        }
      }
    } else {
      // Прочие шаги с контентом относим к toolChars (выводы среды)
      if (contentStr.length > 0 || fullLineExtraBytes > 0) {
        entry.xrayChars.toolChars += contentStr.length + fullLineExtraBytes;
      }
    }

    // Сохраняем короткий хвост последних шагов для встроенного просмотрщика отчётов
    entry.recentSteps.push({
      stepIndex,
      type,
      source,
      status,
      createdAt: step.created_at || '',
      contentPreview: contentStr.slice(0, 600),
      toolNames: normalizedToolCalls.map((t) => t.name).filter(Boolean),
    });
    if (entry.recentSteps.length > 25) {
      entry.recentSteps.shift();
    }
  }
}

/**
 * Возвращает список до `limit` свежих корневых сессий из brainDir.
 */
export function listRecentSessions(brainDir, reader = new TranscriptReader(), limit = 10) {
  if (!brainDir || !fs.existsSync(brainDir)) {
    return [];
  }

  let dirents;
  try {
    dirents = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates = [];
  for (const d of dirents) {
    if (!d.isDirectory()) continue;
    const tPath = resolveTranscriptPath(brainDir, d.name);
    if (!tPath) continue;
    try {
      const stat = fs.statSync(tPath);
      candidates.push({ id: d.name, transcriptPath: tPath, mtimeMs: stat.mtimeMs });
    } catch {
      // ignore unreadable entry
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const rootSessions = [];
  const fallbackSessions = [];

  // Проверяем не больше 40 самых свежих папок, чтобы не нагружать диск
  for (const cand of candidates.slice(0, 40)) {
    const entry = reader.readIncremental(brainDir, cand.id, cand.transcriptPath);
    if (!entry) continue;

    const lastPlanner = entry.lastPlanner;
    const ctxUsed = lastPlanner
      ? lastPlanner.inputTokens + lastPlanner.cacheReadTokens + lastPlanner.outputTokens
      : 0;
    const ctxUsedPct = Math.min(100, Math.round((ctxUsed / DEFAULT_CTX_MAX) * 1000) / 10);
    const workspacePath = entry.workspacePaths[0] || '';
    const projectPath = workspacePath || entry.suggestedProjectPath || '';
    const projectName = projectPath ? path.basename(projectPath) : '';

    const item = {
      id: cand.id,
      title: entry.title || `Беседа ${cand.id.slice(0, 8)}`,
      updatedAtMs: Math.round(cand.mtimeMs),
      ctxUsedPct,
      isEmpty: !lastPlanner,
      workspacePath,
      suggestedProjectPath: entry.suggestedProjectPath || '',
      projectName,
    };

    // Корневой считаем беседу с USER_EXPLICIT/USER_INPUT либо совсем пустую свежую беседу (0 шагов)
    if (entry.hasExplicitUserInput || entry.totalStepsCount === 0) {
      rootSessions.push(item);
      if (rootSessions.length >= limit) break;
    } else {
      fallbackSessions.push(item);
    }
  }

  if (rootSessions.length > 0) {
    return rootSessions;
  }
  return fallbackSessions.slice(0, limit);
}

/**
 * Формирует текстовый отчёт о последних шагах сессии/помощника для встроенного drawer.
 */
export function buildSessionReportText(entry) {
  if (!entry) {
    return 'Журнал указанной сессии не найден на диске.';
  }
  const lines = [
    `Сессия: ${entry.conversationId}`,
    `Название: ${entry.title || 'Без заголовка'}`,
    `Всего шагов: ${entry.totalStepsCount} (повреждённых строк: ${entry.corruptedLinesCount})`,
  ];
  if (entry.lastPlanner) {
    const used =
      entry.lastPlanner.inputTokens +
      entry.lastPlanner.cacheReadTokens +
      entry.lastPlanner.outputTokens;
    lines.push(`Модель: ${entry.lastPlanner.model || 'не указана'}`);
    lines.push(`Занято памяти: ${used.toLocaleString('ru-RU')} / 1 000 000 токенов`);
  }
  lines.push('', '--- Последние шаги ---');
  for (const step of entry.recentSteps.slice(-10)) {
    const tools = step.toolNames.length > 0 ? ` [${step.toolNames.join(', ')}]` : '';
    const preview = step.contentPreview ? `\n${step.contentPreview}` : '';
    lines.push(`#${step.stepIndex} ${step.type} (${step.status || 'OK'})${tools}${preview}`);
  }
  return lines.join('\n');
}
