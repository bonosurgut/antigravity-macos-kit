/**
 * Форматирует обратный отсчёт до сброса лимита (например: "4ч 54м", "6д 18ч", "12м").
 */
export function formatResetCountdown(resetAtEpochMs, nowMs = Date.now()) {
  const target = Number(resetAtEpochMs);
  if (!Number.isFinite(target) || target <= 0) return '';
  const diffMs = Math.max(0, target - nowMs);
  const totalMinutes = Math.floor(diffMs / 60_000);

  if (totalMinutes <= 0) return '< 1m';
  if (totalMinutes < 60) return `${totalMinutes}m`;

  const totalHours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (totalHours < 24) {
    return mins > 0 ? `${totalHours}h ${mins}m` : `${totalHours}h`;
  }

  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

/**
 * Определяет семейство квот модели для группировки в карточке «Лимиты Antigravity».
 */
export function classifyQuotaFamily(modelIdOrLabel) {
  const s = String(modelIdOrLabel || '').toLowerCase();
  if (/(claude|opus|sonnet|haiku|fable|gpt|o1\b|o3\b|o4\b)/.test(s)) {
    return 'claude_gpt';
  }
  if (/(gemini|orchestrator)/.test(s)) {
    return 'gemini';
  }
  return null;
}

function toEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function toRemainingPct(rawFraction, rawPct) {
  if (rawPct !== undefined && rawPct !== null && Number.isFinite(Number(rawPct))) {
    return Math.max(0, Math.min(100, Math.round(Number(rawPct))));
  }
  if (rawFraction !== undefined && rawFraction !== null && Number.isFinite(Number(rawFraction))) {
    const num = Number(rawFraction);
    const pct = num <= 1 ? num * 100 : num;
    return Math.max(0, Math.min(100, Math.round(pct)));
  }
  return null;
}

function makeWindowRecord(remainingPct, resetAtEpochMs, nowMs) {
  if (remainingPct === null) return null;
  const reset = resetAtEpochMs > 0 ? resetAtEpochMs : 0;
  return {
    remainingPct,
    resetAtEpochMs: reset,
    resetInStr: reset > 0 ? formatResetCountdown(reset, nowMs) : '',
  };
}

function mergeConservativeWindow(existing, candidate) {
  if (!candidate) return existing;
  if (!existing) return candidate;
  // Берём более низкий остаток, чтобы никогда не завышать запас лимита
  if (candidate.remainingPct < existing.remainingPct) {
    return candidate;
  }
  if (candidate.remainingPct === existing.remainingPct && candidate.resetAtEpochMs > 0 && !existing.resetAtEpochMs) {
    return candidate;
  }
  return existing;
}

function extractExplicitPool(rawPool, nowMs) {
  if (!rawPool || typeof rawPool !== 'object') return null;
  const h5Src = rawPool.h5 || rawPool.fiveHour || rawPool.five_hour || rawPool.shortWindow || null;
  const d7Src = rawPool.d7 || rawPool.weekly || rawPool.sevenDay || rawPool.seven_day || null;

  const h5 = h5Src
    ? makeWindowRecord(
        toRemainingPct(h5Src.remainingFraction ?? h5Src.remaining_fraction, h5Src.remainingPct ?? h5Src.remaining_pct),
        toEpochMs(h5Src.resetTime ?? h5Src.reset_time ?? h5Src.resetAtEpochMs),
        nowMs,
      )
    : null;

  const d7 = d7Src
    ? makeWindowRecord(
        toRemainingPct(d7Src.remainingFraction ?? d7Src.remaining_fraction, d7Src.remainingPct ?? d7Src.remaining_pct),
        toEpochMs(d7Src.resetTime ?? d7Src.reset_time ?? d7Src.resetAtEpochMs),
        nowMs,
      )
    : null;

  if (!h5 && !d7) return null;
  return { h5, d7 };
}

/**
 * Нормализует сырой ответ GetUserStatus локального LanguageServerService в структуру пулов квот.
 * Никогда не выбрасывает необработанное исключение и не рисует фиктивные 100% при отсутствии данных.
 */
export function parseUserStatusQuotas(rawResponse, options = {}) {
  const activeModelFamily = options.activeModelFamily === 'claude_gpt' ? 'claude_gpt' : 'gemini';
  const nowMs = Number(options.nowMs) > 0 ? Number(options.nowMs) : Date.now();

  const unavailable = (reasonCode = 'LS_UNAVAILABLE_OR_SCHEMA_CHANGED') => ({
    available: false,
    reasonCode,
    activeModelFamily,
    planName: '',
    gemini: null,
    claude_gpt: null,
    updatedAtMs: nowMs,
  });

  if (!rawResponse || typeof rawResponse !== 'object') {
    return unavailable();
  }

  const userStatus = rawResponse.userStatus || rawResponse.user_status || rawResponse;
  if (!userStatus || typeof userStatus !== 'object') {
    return unavailable();
  }

  const planName = String(
    userStatus.userTier?.name ||
      userStatus.planStatus?.planInfo?.planName ||
      '',
  ).trim();

  const pools = {
    gemini: { h5: null, d7: null },
    claude_gpt: { h5: null, d7: null },
  };

  // Вариант 0: родной сводный ответ RetrieveUserQuotaSummary (содержит и 5ч, и недельный 7д лимит!)
  const summaryGroups =
    rawResponse?.response?.groups ||
    rawResponse?.groups ||
    userStatus?.quotaSummary?.groups ||
    null;

  if (Array.isArray(summaryGroups)) {
    for (const grp of summaryGroups) {
      if (!grp || typeof grp !== 'object') continue;
      const grpHint = `${grp.displayName || ''} ${grp.description || ''}`;
      let grpFamily = classifyQuotaFamily(grpHint);
      const buckets = Array.isArray(grp.buckets) ? grp.buckets : [];

      for (const b of buckets) {
        if (!b || typeof b !== 'object' || b.disabled === true) continue;
        const bucketId = String(b.bucketId || b.bucket_id || '');
        const family =
          grpFamily ||
          (/^3p[-_]/i.test(bucketId) ? 'claude_gpt' : classifyQuotaFamily(`${bucketId} ${b.displayName || ''}`));
        if (!family) continue;

        const resetMs = toEpochMs(b.resetTime ?? b.reset_time ?? b.resetAtEpochMs);
        const winLabel = String(
          b.window || b.refreshWindowLabel || b.refresh_window_label || bucketId || b.displayName || '',
        ).toLowerCase();

        let pct = toRemainingPct(
          b.remainingFraction ?? b.remaining_fraction,
          b.remainingPct ?? b.remaining_pct,
        );
        // В proto3 нулевой float32 remainingFraction=0 опускается при omitempty, когда бак выжжен в 0%
        if (
          pct === null &&
          resetMs > 0 &&
          b.remainingAmount === undefined &&
          b.remaining_amount === undefined &&
          Boolean(winLabel)
        ) {
          pct = 0;
        }
        if (pct === null) continue;

        const isWeekly =
          /(weekly|week|7d|168h)/.test(winLabel) || (resetMs > 0 && resetMs - nowMs > 24 * 3600 * 1000);
        const rec = makeWindowRecord(pct, resetMs, nowMs);
        if (isWeekly) {
          pools[family].d7 = mergeConservativeWindow(pools[family].d7, rec);
        } else {
          pools[family].h5 = mergeConservativeWindow(pools[family].h5, rec);
        }
      }
    }
  }

  // Вариант 1: явные поля quotaPools / quotas (если присутствуют в ответе)
  const explicitPools = userStatus.quotaPools || userStatus.quota_pools || userStatus.quotas || null;
  if (explicitPools && typeof explicitPools === 'object') {
    const g = extractExplicitPool(explicitPools.gemini || explicitPools.google, nowMs);
    const c = extractExplicitPool(explicitPools.claude_gpt || explicitPools.claudeGpt || explicitPools.claude, nowMs);
    if (g) {
      pools.gemini.h5 = mergeConservativeWindow(pools.gemini.h5, g.h5);
      pools.gemini.d7 = mergeConservativeWindow(pools.gemini.d7, g.d7);
    }
    if (c) {
      pools.claude_gpt.h5 = mergeConservativeWindow(pools.claude_gpt.h5, c.h5);
      pools.claude_gpt.d7 = mergeConservativeWindow(pools.claude_gpt.d7, c.d7);
    }
  }

  // Вариант 2: реальный формат Antigravity 2.0 (cascadeModelConfigData.clientModelConfigs[])
  const modelConfigs =
    userStatus.cascadeModelConfigData?.clientModelConfigs ||
    userStatus.cascade_model_config_data?.client_model_configs ||
    [];

  if (Array.isArray(modelConfigs)) {
    for (const cfg of modelConfigs) {
      if (!cfg || typeof cfg !== 'object') continue;
      const family = classifyQuotaFamily(cfg.modelId || cfg.model_id || cfg.label);
      if (!family) continue;

      const qi = cfg.quotaInfo || cfg.quota_info || null;
      if (qi && typeof qi === 'object') {
        const pct = toRemainingPct(
          qi.remainingFraction ?? qi.remaining_fraction,
          qi.remainingPct ?? qi.remaining_pct,
        );
        const resetMs = toEpochMs(qi.resetTime ?? qi.reset_time ?? qi.resetAtEpochMs);
        if (pct !== null) {
          const isWeeklyByHorizon = resetMs > 0 && resetMs - nowMs > 24 * 3600 * 1000;
          const win = makeWindowRecord(pct, resetMs, nowMs);
          if (isWeeklyByHorizon) {
            pools[family].d7 = mergeConservativeWindow(pools[family].d7, win);
          } else {
            pools[family].h5 = mergeConservativeWindow(pools[family].h5, win);
          }
        }

        // Опциональное отдельное недельное окно внутри quotaInfo
        const weeklySrc = qi.weekly || qi.sevenDay || qi.d7 || cfg.weeklyQuotaInfo || cfg.weekly_quota_info || null;
        if (weeklySrc && typeof weeklySrc === 'object') {
          const wPct = toRemainingPct(
            weeklySrc.remainingFraction ?? weeklySrc.remaining_fraction,
            weeklySrc.remainingPct ?? weeklySrc.remaining_pct,
          );
          const wReset = toEpochMs(weeklySrc.resetTime ?? weeklySrc.reset_time ?? weeklySrc.resetAtEpochMs);
          const wWin = makeWindowRecord(wPct, wReset, nowMs);
          pools[family].d7 = mergeConservativeWindow(pools[family].d7, wWin);
        } else if (qi.weeklyRemainingFraction !== undefined || qi.weekly_remaining_fraction !== undefined) {
          const wPct = toRemainingPct(qi.weeklyRemainingFraction ?? qi.weekly_remaining_fraction, null);
          const wReset = toEpochMs(qi.weeklyResetTime ?? qi.weekly_reset_time);
          const wWin = makeWindowRecord(wPct, wReset, nowMs);
          pools[family].d7 = mergeConservativeWindow(pools[family].d7, wWin);
        }

        // Опциональный массив окон quotaInfo.windows[]
        const windowsArr = qi.windows || qi.quotaWindows || qi.quota_windows || null;
        if (Array.isArray(windowsArr)) {
          for (const w of windowsArr) {
            if (!w || typeof w !== 'object') continue;
            const wPct = toRemainingPct(w.remainingFraction ?? w.remaining_fraction, w.remainingPct ?? w.remaining_pct);
            const wReset = toEpochMs(w.resetTime ?? w.reset_time ?? w.resetAtEpochMs);
            if (wPct === null) continue;
            const label = String(w.windowType || w.type || w.name || '').toLowerCase();
            const isWeekly =
              /week|7d|168h/.test(label) || (wReset > 0 && wReset - nowMs > 24 * 3600 * 1000);
            const rec = makeWindowRecord(wPct, wReset, nowMs);
            if (isWeekly) {
              pools[family].d7 = mergeConservativeWindow(pools[family].d7, rec);
            } else {
              pools[family].h5 = mergeConservativeWindow(pools[family].h5, rec);
            }
          }
        }
      }
    }
  }

  const geminiFinal = pools.gemini.h5 || pools.gemini.d7 ? pools.gemini : null;
  const claudeFinal = pools.claude_gpt.h5 || pools.claude_gpt.d7 ? pools.claude_gpt : null;

  if (!geminiFinal && !claudeFinal) {
    return unavailable('LS_UNAVAILABLE_OR_SCHEMA_CHANGED');
  }

  return {
    available: true,
    reasonCode: null,
    activeModelFamily,
    planName,
    gemini: geminiFinal,
    claude_gpt: claudeFinal,
    updatedAtMs: nowMs,
  };
}

/**
 * Создаёт кэширующий провайдер квот (TTL 30с, принудительный сброс по кнопке «Обновить»).
 */
export function createQuotasProvider({ lsClient, cacheTtlMs = 30_000, nowFn = () => Date.now() }) {
  let cachedRaw = null;
  let cachedAtMs = 0;

  return async function getQuotas({ activeModelFamily = 'gemini', forceRefresh = false } = {}) {
    const nowMs = nowFn();
    const isFresh = !forceRefresh && cachedRaw !== null && nowMs - cachedAtMs < cacheTtlMs;

    if (!isFresh) {
      let rpcRes = await lsClient.callRpc('RetrieveUserQuotaSummary', {});
      // Если более старый сервер или тестовый стаб не поддерживает RetrieveUserQuotaSummary (и это не обрыв сети), откатываемся к GetUserStatus
      if (!rpcRes.ok && rpcRes.errorCode !== 'NETWORK_OR_TIMEOUT') {
        rpcRes = await lsClient.callRpc('GetUserStatus', {});
      }
      if (!rpcRes.ok) {
        return {
          available: false,
          reasonCode: 'LS_UNAVAILABLE_OR_SCHEMA_CHANGED',
          activeModelFamily: activeModelFamily === 'claude_gpt' ? 'claude_gpt' : 'gemini',
          planName: '',
          gemini: null,
          claude_gpt: null,
          updatedAtMs: nowMs,
        };
      }
      cachedRaw = rpcRes.data;
      cachedAtMs = nowMs;
    }

    return parseUserStatusQuotas(cachedRaw, { activeModelFamily, nowMs });
  };
}
