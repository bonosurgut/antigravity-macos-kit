import {
  calculateContextMetrics,
  DEFAULT_CTX_MAX,
  formatTokensCompact,
} from '../telemetry/context.mjs';

export const BURN_RATE_ALERT_THRESHOLD_PER_MIN = 150_000;
export const CONSECUTIVE_ERRORS_ALERT_THRESHOLD = 3;

export function calculateSubagentMetrics(sessionEntry, options = {}) {
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const ctxMax = Number(options.ctxMax) > 0 ? Number(options.ctxMax) : DEFAULT_CTX_MAX;

  const ctx = calculateContextMetrics(sessionEntry, ctxMax);
  const steps = Array.isArray(sessionEntry?.plannerSteps) ? sessionEntry.plannerSteps : [];

  let heavyTokens = 0;
  let cacheTokens = 0;
  let heavyLast3Min = 0;
  const cutoff3Min = nowMs - 180_000;

  for (const s of steps) {
    const stepHeavy = (Number(s.inputTokens) || 0) + (Number(s.outputTokens) || 0);
    const stepCache = Number(s.cacheReadTokens) || 0;
    heavyTokens += stepHeavy;
    cacheTokens += stepCache;
    if ((Number(s.createdAtMs) || 0) >= cutoff3Min) {
      heavyLast3Min += stepHeavy;
    }
  }

  const spentTokens = heavyTokens + cacheTokens;
  const spentTokensStr = formatTokensCompact(spentTokens);
  const burnRatePerMin = Math.round(heavyLast3Min / 3);
  const burnRateStr = burnRatePerMin > 0 ? `${formatTokensCompact(burnRatePerMin)}/m` : '';

  const consecutiveToolErrors = Number(sessionEntry?.consecutiveToolErrors) || 0;
  const drainByErrors = consecutiveToolErrors >= CONSECUTIVE_ERRORS_ALERT_THRESHOLD;
  const drainByBurnRate = burnRatePerMin >= BURN_RATE_ALERT_THRESHOLD_PER_MIN;
  const drainAlert = drainByErrors || drainByBurnRate;

  let memoryLevel = 'ok';
  if (ctx.ctxUsedPct >= 90) memoryLevel = 'danger';
  else if (ctx.ctxUsedPct >= 80) memoryLevel = 'warn';

  return {
    ctxUsed: ctx.ctxUsed,
    ctxLeft: ctx.ctxLeft,
    ctxMax: ctx.ctxMax,
    ctxUsedPct: ctx.ctxUsedPct,
    ctxLeftStr: ctx.ctxLeftStr,
    ctxUsedStr: ctx.ctxUsedStr,
    ctxMaxStr: ctx.ctxMaxStr,
    isEmpty: ctx.isEmpty,
    model: ctx.model,
    memoryLevel,
    spentTokens,
    spentTokensStr,
    burnRatePerMin,
    burnRateStr,
    consecutiveToolErrors,
    drainByErrors,
    drainByBurnRate,
    highBurnRate: drainByBurnRate,
    drainAlert,
  };
}
