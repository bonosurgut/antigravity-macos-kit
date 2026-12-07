import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe, withFileLock, writeJsonAtomic } from './atomic-json.mjs';
import { clampThresholdPct, DEFAULT_SETTINGS, MAX_THRESHOLD_PCT } from './settings.mjs';

export const HANDOFF_INTERRUPT_TTL_MS = 10 * 60 * 1000;
export const PENDING_HANDOFF_MAX_AGE_MS = 12 * 3600 * 1000;

export function getSessionsStatePath(dataDir) {
  return path.join(dataDir, 'sessions_state.json');
}

export function getPendingHandoffsPath(dataDir) {
  return path.join(dataDir, 'pending_handoffs.json');
}

export function getPendingHandoffsLockPath(dataDir) {
  return path.join(dataDir, 'pending_handoffs.lock');
}

export function createDefaultSessionState(defaultThreshold = DEFAULT_SETTINGS.handoffThresholdPct) {
  return {
    effectiveThresholdPct: clampThresholdPct(defaultThreshold),
    lastPromptedAtPct: 0,
    handoffPromptPending: false,
    promptedAtUserInput: '',
    handoffInterruptAtMs: 0,
    handoffInterruptInjectedAtMs: 0,
    handoffCompletedAtMs: 0,
    workspacePath: '',
    updatedAt: new Date().toISOString(),
  };
}

export function isHandoffInterruptActive(state, nowMs = Date.now()) {
  const ts = Number(state?.handoffInterruptAtMs || 0);
  if (!Number.isFinite(ts) || ts <= 0) return false;
  const age = nowMs - ts;
  return age >= -60_000 && age < HANDOFF_INTERRUPT_TTL_MS;
}

export function loadAllSessionsState(dataDir) {
  const data = readJsonSafe(getSessionsStatePath(dataDir), {});
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

export function getSessionState(dataDir, conversationId, defaultThreshold = DEFAULT_SETTINGS.handoffThresholdPct) {
  const defaults = createDefaultSessionState(defaultThreshold);
  if (!conversationId) return defaults;
  const all = loadAllSessionsState(dataDir);
  const raw = all[conversationId];
  if (!raw || typeof raw !== 'object') return defaults;
  return {
    ...defaults,
    ...raw,
    effectiveThresholdPct: clampThresholdPct(raw.effectiveThresholdPct, defaults.effectiveThresholdPct),
  };
}

export function updateSessionState(
  dataDir,
  conversationId,
  patch = {},
  defaultThreshold = DEFAULT_SETTINGS.handoffThresholdPct,
) {
  if (!conversationId) {
    return createDefaultSessionState(defaultThreshold);
  }
  const all = loadAllSessionsState(dataDir);
  const current = getSessionState(dataDir, conversationId, defaultThreshold);
  const next = {
    ...current,
    ...patch,
    effectiveThresholdPct:
      patch.effectiveThresholdPct !== undefined
        ? clampThresholdPct(patch.effectiveThresholdPct, current.effectiveThresholdPct)
        : current.effectiveThresholdPct,
    updatedAt: new Date().toISOString(),
  };
  all[conversationId] = next;
  writeJsonAtomic(getSessionsStatePath(dataDir), all);
  return next;
}

export function snoozeSessionHandoff(
  dataDir,
  conversationId,
  defaultThreshold = DEFAULT_SETTINGS.handoffThresholdPct,
  stepPct = DEFAULT_SETTINGS.snoozeStepPct,
) {
  const current = getSessionState(dataDir, conversationId, defaultThreshold);
  const nextThreshold = Math.min(MAX_THRESHOLD_PCT, current.effectiveThresholdPct + stepPct);
  return updateSessionState(
    dataDir,
    conversationId,
    {
      effectiveThresholdPct: nextThreshold,
      handoffPromptPending: false,
    },
    defaultThreshold,
  );
}

/**
 * Нормализация пути под macOS (POSIX): резолвим реальный путь (с учётом симлинков вроде /var -> /private/var)
 * и убираем хвостовой слэш, сохраняя регистр символов.
 */
export function normalizeProjectRoot(projectRoot) {
  if (!projectRoot || typeof projectRoot !== 'string') return '';
  const trimmed = projectRoot.trim();
  if (!trimmed || trimmed === 'global') return '';
  let resolved = path.resolve(trimmed);
  try {
    if (fs.existsSync(resolved)) {
      resolved = fs.realpathSync(resolved);
    }
  } catch {
    // оставляем path.resolve
  }
  return resolved.replace(/\/+$/, '');
}

export function sameProjectRoot(a, b) {
  const na = normalizeProjectRoot(a);
  const nb = normalizeProjectRoot(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // На стандартной APFS macOS файловая система регистронезависима
  return process.platform === 'darwin' && na.toLowerCase() === nb.toLowerCase();
}

export function loadPendingHandoffs(dataDir) {
  const data = readJsonSafe(getPendingHandoffsPath(dataDir), { items: [] });
  if (!data || typeof data !== 'object' || !Array.isArray(data.items)) {
    return { items: [] };
  }
  return data;
}

function normalizeFilePath(filePath) {
  const resolved = path.resolve(String(filePath || '').trim());
  try {
    if (fs.existsSync(resolved)) {
      return fs.realpathSync(resolved);
    }
  } catch {
    // ignore
  }
  return resolved;
}

export function registerPendingHandoff(
  dataDir,
  {
    projectRoot = '',
    handoffPath = '',
    title = '',
    chainTag = '',
    seq = 1,
    sourceConversationId = '',
  } = {},
) {
  return withFileLock(getPendingHandoffsLockPath(dataDir), () => {
    const store = loadPendingHandoffs(dataDir);
    const normPath = normalizeFilePath(handoffPath);

    // Идемпотентность: если этот же файл уже зарегистрирован и ещё не использован — возвращаем его
    const existing = store.items.find(
      (it) => !it.consumed && normalizeFilePath(it.handoffPath) === normPath,
    );
    if (existing) {
      return existing;
    }

    const item = {
      id: crypto.randomUUID(),
      projectRoot: normalizeProjectRoot(projectRoot),
      handoffPath: normPath,
      title: String(title || '').trim(),
      chainTag: String(chainTag || '').trim(),
      seq: Math.max(1, Number(seq) || 1),
      sourceConversationId: String(sourceConversationId || '').trim(),
      createdAtEpochMs: Date.now(),
      launchingByUiAtMs: 0,
      launchedConversationId: '',
      consumed: false,
    };

    store.items = [item, ...store.items].slice(0, 50);
    writeJsonAtomic(getPendingHandoffsPath(dataDir), store);
    return item;
  });
}

export function markPendingHandoffLaunchingByUi(dataDir, handoffId, launchedConversationId = '') {
  return withFileLock(getPendingHandoffsLockPath(dataDir), () => {
    const store = loadPendingHandoffs(dataDir);
    let target = null;
    for (const item of store.items) {
      if (handoffId ? item.id === handoffId : !item.consumed) {
        item.launchingByUiAtMs = Date.now();
        if (launchedConversationId) {
          item.launchedConversationId = String(launchedConversationId);
          item.consumed = true;
        }
        target = item;
        break;
      }
    }
    if (target) {
      writeJsonAtomic(getPendingHandoffsPath(dataDir), store);
    }
    return target;
  });
}

export function getActivePendingHandoff(
  dataDir,
  projectRoot = '',
  maxAgeMs = PENDING_HANDOFF_MAX_AGE_MS,
  nowMs = Date.now(),
) {
  const store = loadPendingHandoffs(dataDir);
  const normRoot = normalizeProjectRoot(projectRoot);
  for (const item of store.items) {
    if (item.consumed) continue;
    if (nowMs - Number(item.createdAtEpochMs || 0) > maxAgeMs) continue;
    if (normRoot && item.projectRoot && !sameProjectRoot(item.projectRoot, normRoot)) continue;
    return item;
  }
  return null;
}
