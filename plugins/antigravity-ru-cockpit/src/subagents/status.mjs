export const RUNNING_ACTIVITY_WINDOW_MS = 45_000;

export const STATUS_META = {
  error: { code: 'error', label: 'Error', shortLabel: 'error', priority: 0 },
  running: { code: 'running', label: 'Running', shortLabel: 'running', priority: 1 },
  waiting: { code: 'waiting', label: 'Waiting', shortLabel: 'waiting', priority: 2 },
  done: { code: 'done', label: 'Done', shortLabel: 'done', priority: 3 },
};

function formatElapsedShort(elapsedMs) {
  const sec = Math.max(0, Math.floor((Number(elapsedMs) || 0) / 1000));
  if (sec < 5) return '';
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
}

export function computeSubagentStatus(node, options = {}) {
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const entry = node?.entry || options.entry || null;
  const metrics = options.metrics || null;

  const killedSwarmSet =
    options.killedSwarmNames instanceof Set
      ? options.killedSwarmNames
      : new Set(
          Array.isArray(options.killedSwarmNames)
            ? options.killedSwarmNames.map((n) => String(n || '').trim().toLowerCase())
            : [],
        );

  const lastStatus = String(entry?.lastStatus || '').toUpperCase();
  const consecutiveToolErrors =
    Number(metrics?.consecutiveToolErrors ?? entry?.consecutiveToolErrors ?? 0) || 0;
  const hasToolErrorStreak = Boolean(metrics?.drainByErrors) || consecutiveToolErrors >= 3;
  const highBurnRate = Boolean(metrics?.highBurnRate ?? metrics?.drainByBurnRate);

  // 1. Error (только реальная ошибка шага или серия ошибок инструментов, не расход токенов)
  if (lastStatus === 'ERROR' || hasToolErrorStreak) {
    return {
      status: 'error',
      ...STATUS_META.error,
      phase: 'error',
      highBurnRate: false,
      activityHint: consecutiveToolErrors >= 3 ? `${consecutiveToolErrors} consecutive errors` : 'Error',
    };
  }

  // 2. Done
  const swarmNameLower = String(node?.swarmName || node?.role || '').trim().toLowerCase();
  const isSwarmNode = node?.source === 'swarm';
  const isKilledSwarm =
    Boolean(node?.isKilled) ||
    (isSwarmNode && Boolean(swarmNameLower) && killedSwarmSet.has(swarmNameLower));
  const hasParentDoneSignal = !isSwarmNode && Boolean(node?.hasParentDoneSignal);

  const toolCallsCount = Number(entry?.lastPlannerToolCallsCount) || 0;
  const toolResponsesCount = Number(entry?.toolResponsesSinceLastPlanner) || 0;
  const hasPendingToolCalls = toolCallsCount > toolResponsesCount;

  const isWorkflowDone =
    node?.source === 'run_workflow' &&
    Boolean(node?.workflowCompleted) &&
    !hasPendingToolCalls &&
    lastStatus !== 'RUNNING' &&
    lastStatus !== 'IN_PROGRESS';

  if (isKilledSwarm || hasParentDoneSignal || isWorkflowDone) {
    return {
      status: 'done',
      ...STATUS_META.done,
      phase: 'done',
      highBurnRate: false,
      activityHint: 'Completed',
    };
  }

  // 3. Running
  const lastMtimeMs = Number(entry?.lastMtimeMs) || 0;
  const spawnedAtMs = Number(node?.spawnedAtMs) || 0;
  const elapsedMs = lastMtimeMs > 0 ? Math.max(0, nowMs - lastMtimeMs) : 0;
  const isRecentlyModified = lastMtimeMs > 0 && elapsedMs < RUNNING_ACTIVITY_WINDOW_MS;
  const isJustSpawned = !entry && spawnedAtMs > 0 && nowMs - spawnedAtMs < RUNNING_ACTIVITY_WINDOW_MS;

  if (
    lastStatus === 'RUNNING' ||
    lastStatus === 'IN_PROGRESS' ||
    hasPendingToolCalls ||
    isRecentlyModified ||
    isJustSpawned
  ) {
    if (!entry || (Number(entry.totalStepsCount) || 0) === 0) {
      return {
        status: 'running',
        ...STATUS_META.running,
        phase: 'starting',
        highBurnRate,
        activityHint: 'Starting...',
      };
    }
    const dur = elapsedMs >= 5_000 ? formatElapsedShort(elapsedMs) : '';
    const base = hasPendingToolCalls ? 'Running tool' : 'Thinking';
    return {
      status: 'running',
      ...STATUS_META.running,
      phase: hasPendingToolCalls ? 'tool' : 'thinking',
      highBurnRate,
      activityHint: dur ? `${base} · ${dur}` : base,
    };
  }

  // 4. Waiting
  return {
    status: 'waiting',
    ...STATUS_META.waiting,
    phase: 'waiting_idle',
    highBurnRate: false,
    activityHint: isSwarmNode ? 'Idle on swarm board' : 'Waiting for input',
  };
}

export function sortSubagentCards(items) {
  const list = Array.isArray(items) ? [...items] : [];
  list.sort((a, b) => {
    const pa = STATUS_META[a?.status]?.priority ?? 99;
    const pb = STATUS_META[b?.status]?.priority ?? 99;
    if (pa !== pb) return pa - pb;

    const ta = Number(a?.lastActivityMs) || 0;
    const tb = Number(b?.lastActivityMs) || 0;
    if (ta !== tb) return tb - ta;

    const da = Number(a?.depth) || 1;
    const db = Number(b?.depth) || 1;
    if (da !== db) return da - db;

    return String(a?.role || a?.id || '').localeCompare(String(b?.role || b?.id || ''), 'en');
  });
  return list;
}

export function summarizeSubagentStatuses(items) {
  const summary = { running: 0, waiting: 0, done: 0, error: 0, total: 0 };
  if (!Array.isArray(items)) return summary;
  for (const item of items) {
    const st = item?.status;
    if (st === 'running' || st === 'waiting' || st === 'done' || st === 'error') {
      summary[st] += 1;
    } else {
      summary.waiting += 1;
    }
    summary.total += 1;
  }
  return summary;
}

function groupModels(list) {
  const counts = new Map();
  for (const item of list) {
    const label = String(item?.displayModel || item?.modelLabel || 'Unknown').trim() || 'Unknown';
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return Array.from(counts.entries())
    .map(([model, count]) => ({ model, count }))
    .sort((a, b) => b.count - a.count || a.model.localeCompare(b.model, 'en'));
}

/**
 * Группирует активных (running/waiting/error) и завершённых (done) субагентов по моделям.
 */
export function summarizeSubagentsByModel(items) {
  const list = Array.isArray(items) ? items : [];
  const active = list.filter((it) => it.status !== 'done');
  const done = list.filter((it) => it.status === 'done');
  return {
    activeByModel: groupModels(active),
    doneByModel: groupModels(done),
    allByModel: groupModels(list),
  };
}
