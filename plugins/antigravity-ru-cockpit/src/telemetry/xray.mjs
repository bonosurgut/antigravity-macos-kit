import { calculateContextMetrics } from './context.mjs';

/**
 * Округление массива неотрицательных весов до целых процентов методом наибольшего остатка (Гамильтона).
 * Гарантирует точное тождество суммы === 100 для любых входных чисел.
 */
export function hamiltonRound100(weights) {
  if (!Array.isArray(weights) || weights.length === 0) {
    return [];
  }
  const clean = weights.map((w) => {
    const n = Number(w);
    return Number.isFinite(n) && n > 0 ? n : 0;
  });
  const total = clean.reduce((acc, v) => acc + v, 0);
  if (total <= 0) {
    return clean.map((_, idx) => (idx === 0 ? 100 : 0));
  }

  const exact = clean.map((v) => (v / total) * 100);
  const floors = exact.map((v) => Math.floor(v));
  let remainder = 100 - floors.reduce((acc, v) => acc + v, 0);

  const order = exact
    .map((v, idx) => ({ idx, frac: v - floors[idx], weight: clean[idx] }))
    .sort((a, b) => {
      if (b.frac !== a.frac) return b.frac - a.frac;
      if (b.weight !== a.weight) return b.weight - a.weight;
      return a.idx - b.idx;
    });

  for (let i = 0; i < remainder; i++) {
    floors[order[i % order.length].idx] += 1;
  }
  return floors;
}

/**
 * Вычисляет 4 категории Рентгена памяти сессии:
 * 1) rules (Правила и навыки)
 * 2) user (Запросы владельца)
 * 3) model (Ответы и размышления ИИ)
 * 4) tools (Выводы команд и прочитанные файлы)
 * Сумма долей rulesPct + userPct + modelPct + toolsPct всегда равна строго 100.
 */
export function calculateXray(sessionEntry, contextMetrics = null) {
  const ctx = contextMetrics || calculateContextMetrics(sessionEntry);
  if (!sessionEntry || ctx.isEmpty || ctx.ctxUsed <= 0) {
    return {
      isEmpty: true,
      totalTokens: 0,
      rulesPct: 100,
      userPct: 0,
      modelPct: 0,
      toolsPct: 0,
      rulesTokens: 0,
      userTokens: 0,
      modelTokens: 0,
      toolsTokens: 0,
    };
  }

  const ctxUsed = ctx.ctxUsed;
  const firstPlanner = sessionEntry.firstPlanner || sessionEntry.lastPlanner;
  const firstUserChars = Math.max(0, Number(sessionEntry.firstUserChars) || 0);
  const firstPromptTokensEst = Math.ceil(firstUserChars / 3.5);
  const firstStepPrompt =
    (Number(firstPlanner?.inputTokens ?? firstPlanner?.input_tokens) || 0) +
    (Number(firstPlanner?.cacheReadTokens ?? firstPlanner?.cache_read_tokens) || 0);

  const baseSystemTokens = Math.min(ctxUsed, Math.max(0, firstStepPrompt - firstPromptTokensEst));
  const dialogTokens = Math.max(0, ctxUsed - baseSystemTokens);

  const userChars = Math.max(0, Number(sessionEntry.xrayChars?.userChars) || 0);
  const modelChars = Math.max(0, Number(sessionEntry.xrayChars?.modelChars) || 0);
  const toolChars = Math.max(0, Number(sessionEntry.xrayChars?.toolChars) || 0);
  const totalChars = userChars + modelChars + toolChars;

  let rulesRaw = baseSystemTokens;
  let userRaw = 0;
  let modelRaw = 0;
  let toolsRaw = 0;

  if (dialogTokens > 0 && totalChars > 0) {
    userRaw = dialogTokens * (userChars / totalChars);
    modelRaw = dialogTokens * (modelChars / totalChars);
    toolsRaw = dialogTokens * (toolChars / totalChars);
  } else if (dialogTokens > 0) {
    // Если текстовых длин не зафиксировано, относим остаток к системному фундаменту
    rulesRaw = ctxUsed;
  }

  const [rulesPct, userPct, modelPct, toolsPct] = hamiltonRound100([
    rulesRaw,
    userRaw,
    modelRaw,
    toolsRaw,
  ]);

  const rulesTokens = Math.round(rulesRaw);
  const userTokens = Math.round(userRaw);
  const modelTokens = Math.round(modelRaw);
  const toolsTokens = Math.max(0, ctxUsed - rulesTokens - userTokens - modelTokens);

  return {
    isEmpty: false,
    totalTokens: ctxUsed,
    rulesPct,
    userPct,
    modelPct,
    toolsPct,
    rulesTokens,
    userTokens,
    modelTokens,
    toolsTokens,
  };
}
