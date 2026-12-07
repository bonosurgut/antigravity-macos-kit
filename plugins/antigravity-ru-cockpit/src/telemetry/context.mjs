export const DEFAULT_CTX_MAX = 512_000;

/**
 * Форматирует остаток/объём контекста для карточки 512k (например: "512k", "410k", "128k").
 */
export function formatCtxK(tokens) {
  const safe = Math.max(0, Math.round(Number(tokens) || 0));
  if (safe === 0) return '0k';
  if (safe < 1000) return `${safe}`;
  const k = Math.round(safe / 1000);
  if (k >= 1000) {
    const formatted = String(k).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return `${formatted}k`;
  }
  return `${k}k`;
}

/**
 * Форматирует оборот токенов (например: "1.13M", "192k", "450").
 */
export function formatTokensCompact(tokens) {
  const safe = Math.max(0, Math.round(Number(tokens) || 0));
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  }
  if (safe >= 1000) {
    return `${Math.round(safe / 1000)}k`;
  }
  return String(safe);
}

/**
 * Подсчитывает количество сжатий контекста в сессии (автоматических около ~500k или ручных /compact).
 * При сжатии суммарный входной контекст (inputTokens + cacheReadTokens) резко падает минимум на 40% и >= 40k токенов.
 */
export function countContextCompactions(plannerSteps) {
  if (!Array.isArray(plannerSteps) || plannerSteps.length < 2) {
    return { compactionsCount: 0, lastCompaction: null, events: [] };
  }
  let prevCtx = 0;
  const events = [];
  for (const step of plannerSteps) {
    const ctx =
      (Number(step?.inputTokens ?? step?.input_tokens) || 0) +
      (Number(step?.cacheReadTokens ?? step?.cache_read_tokens) || 0);
    if (ctx <= 0) continue;
    if (prevCtx >= 60_000 && ctx < prevCtx * 0.6 && prevCtx - ctx >= 40_000) {
      events.push({
        stepIndex: Number(step?.stepIndex ?? step?.step_index) || 0,
        createdAtMs: Number(step?.createdAtMs) || 0,
        fromTokens: prevCtx,
        toTokens: ctx,
        fromStr: formatCtxK(prevCtx),
        toStr: formatCtxK(ctx),
      });
    }
    prevCtx = ctx;
  }
  return {
    compactionsCount: events.length,
    lastCompaction: events.length > 0 ? events[events.length - 1] : null,
    events,
  };
}

/**
 * Вычисляет показатели занятой и свободной памяти сессии из рабочего потолка 512 000 токенов (до серверного автосжатия).
 * При отсутствии шагов PLANNER_RESPONSE возвращает isEmpty: true и 100% свободной памяти.
 */
export function calculateContextMetrics(sessionEntry, ctxMax = DEFAULT_CTX_MAX) {
  const safeMax = Number(ctxMax) > 0 ? Math.round(Number(ctxMax)) : DEFAULT_CTX_MAX;
  const lastPlanner = sessionEntry?.lastPlanner || null;
  const compactions = countContextCompactions(sessionEntry?.plannerSteps);

  if (!lastPlanner) {
    return {
      ctxUsed: 0,
      ctxLeft: safeMax,
      ctxMax: safeMax,
      ctxUsedPct: 0,
      ctxLeftStr: formatCtxK(safeMax),
      ctxUsedStr: '0k',
      ctxMaxStr: safeMax === 1_000_000 ? '1M' : formatCtxK(safeMax),
      isEmpty: true,
      model: '',
      compactionsCount: 0,
      lastCompaction: null,
      compactionEvents: [],
    };
  }

  const input = Number(lastPlanner.inputTokens ?? lastPlanner.input_tokens) || 0;
  const cache = Number(lastPlanner.cacheReadTokens ?? lastPlanner.cache_read_tokens) || 0;
  const output = Number(lastPlanner.outputTokens ?? lastPlanner.output_tokens) || 0;

  const ctxUsed = Math.max(0, input + cache + output);
  const ctxLeft = Math.max(0, safeMax - ctxUsed);
  const ctxUsedPct = Math.min(100, Math.round((ctxUsed / safeMax) * 1000) / 10);

  return {
    ctxUsed,
    ctxLeft,
    ctxMax: safeMax,
    ctxUsedPct,
    ctxLeftStr: formatCtxK(ctxLeft),
    ctxUsedStr: formatCtxK(ctxUsed),
    ctxMaxStr: safeMax === 1_000_000 ? '1M' : formatCtxK(safeMax),
    isEmpty: false,
    model: String(lastPlanner.model || ''),
    compactionsCount: compactions.compactionsCount,
    lastCompaction: compactions.lastCompaction,
    compactionEvents: compactions.events,
  };
}

/**
 * Определяет семейство активной модели ("claude_gpt" или "gemini") для карточки квот и HUD.
 */
export function detectActiveModelFamily(modelName) {
  const s = String(modelName || '').toLowerCase();
  if (/(claude|opus|sonnet|haiku|fable|gpt|o1|o3|o4)/.test(s)) {
    return 'claude_gpt';
  }
  return 'gemini';
}
