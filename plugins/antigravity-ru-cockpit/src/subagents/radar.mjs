import { calculateSubagentMetrics } from './metrics.mjs';
import { parseModelAndEffort } from './models.mjs';
import {
  computeSubagentStatus,
  sortSubagentCards,
  summarizeSubagentsByModel,
  summarizeSubagentStatuses,
} from './status.mjs';
import { buildSubagentTree } from './tree.mjs';

/**
 * Единая точка сборки радара субагентов для /api/snapshot:
 * - дерево дочерних субагентов / Роя / workflow (до 5 уровней),
 * - живые статусы и модели каждого помощника,
 * - сводные счётчики по статусам и по моделям (для активных и для завершённых).
 */
export function buildSubagentsRadar({
  brainDir,
  rootConversationId,
  rootEntry = null,
  reader,
  nowMs = Date.now(),
} = {}) {
  const tree = buildSubagentTree({
    brainDir,
    rootConversationId,
    rootEntry,
    reader,
  });

  const killedSet = new Set(tree.killedSwarmNames || []);
  const cards = [];

  for (const node of tree.nodes) {
    const metrics = calculateSubagentMetrics(node.entry, { nowMs });
    const statusInfo = computeSubagentStatus(node, {
      nowMs,
      entry: node.entry,
      metrics,
      killedSwarmNames: killedSet,
    });
    const modelInfo = parseModelAndEffort(
      metrics.model || node.entry?.lastPlanner?.model || '',
      node.requestedModel,
      node.agentTypeName,
    );

    cards.push({
      id: node.id,
      depth: node.depth,
      source: node.source,
      role: node.role,
      agentTypeName: node.agentTypeName || '',
      status: statusInfo.status,
      statusLabel: statusInfo.label,
      phase: statusInfo.phase,
      activityHint: statusInfo.activityHint,
      modelLabel: modelInfo.modelLabel,
      effortLabel: modelInfo.effortLabel,
      displayModel: modelInfo.displayModel,
      tier: modelInfo.tier,
      isBrowser: modelInfo.isBrowser,
      ctxLeftStr: metrics.ctxLeftStr,
      ctxUsedPct: metrics.ctxUsedPct,
      memoryLevel: metrics.memoryLevel,
      spentTokensStr: metrics.spentTokensStr,
      burnRatePerMin: metrics.burnRatePerMin,
      burnRateStr: metrics.burnRateStr,
      highBurnRate: Boolean(statusInfo.highBurnRate),
      lastActivityMs: Number(node.entry?.lastMtimeMs || node.entry?.lastStepAtMs || node.spawnedAtMs || 0),
    });
  }

  const sorted = sortSubagentCards(cards);
  const summary = summarizeSubagentStatuses(sorted);
  const byModel = summarizeSubagentsByModel(sorted);

  return {
    summary,
    activeByModel: byModel.activeByModel,
    doneByModel: byModel.doneByModel,
    allByModel: byModel.allByModel,
    items: sorted,
  };
}
