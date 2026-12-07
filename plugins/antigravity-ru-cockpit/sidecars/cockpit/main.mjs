import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp } from 'sidecar_sdk';

import {
  extractNewConversationId,
  fileUriToLocalPath,
  resolveTargetProjectId,
} from '../../src/handoffs/project-resolver.mjs';
import {
  buildHandoffRestorePrompt,
  parseHandoffHeader,
  readHandoffText,
} from '../../src/handoffs/relay.mjs';
import { LanguageServerClient } from '../../src/ls/client.mjs';
import { createQuotasProvider } from '../../src/ls/quotas.mjs';
import { resolveAppDataDir, resolveDataDir } from '../../src/state/atomic-json.mjs';
import { copyTextToClipboard } from '../../src/state/clipboard.mjs';
import {
  claimPendingHandoffForLaunch,
  getActivePendingHandoff,
  getSessionState,
  HANDOFF_LAUNCH_LOCK_MS,
  isHandoffInterruptActive,
  markPendingHandoffLaunchingByUi,
  releasePendingHandoffLaunch,
  updateSessionState,
} from '../../src/state/sessions.mjs';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '../../src/state/settings.mjs';
import { buildSubagentsRadar } from '../../src/subagents/radar.mjs';
import { calculateContextMetrics, detectActiveModelFamily } from '../../src/telemetry/context.mjs';
import { listRecentSessions, TranscriptReader } from '../../src/telemetry/reader.mjs';
import { calculateXray } from '../../src/telemetry/xray.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SOURCE_TAB_PRIORITY_MS = 15_000;
const activeLaunchKeys = new Set();

/**
 * Запускает новую беседу через agentapi с указанной моделью (по умолчанию gemini-4-neon-high),
 * заголовком (--title) и строгим указанием projectId рабочей папки (без утечки sidecar-проекта).
 */
export function invokeNewConversation(
  sidecar,
  message,
  { model = DEFAULT_SETTINGS.newSessionModel, projectId = '', title = '' } = {},
) {
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  if (exe) {
    const env = { ...process.env };
    if (projectId) {
      env.ANTIGRAVITY_PROJECT_ID = projectId;
    } else {
      delete env.ANTIGRAVITY_PROJECT_ID;
    }
    const args = ['agentapi', 'new-conversation', '--model', model];
    if (title) {
      args.push('--title', String(title).slice(0, 80));
    }
    args.push(message);
    const out = execFileSync(exe, args, { encoding: 'utf8', env });
    return out.trim() ? JSON.parse(out) : {};
  }
  return sidecar.startConversation(message, { model, projectId: projectId || undefined });
}

const appDataDir = resolveAppDataDir(process.env);
const dataDir = resolveDataDir(process.argv, process.env);
const brainDir = path.join(appDataDir, 'brain');
const appHtmlPath = path.join(__dirname, 'app.html');

const reader = new TranscriptReader();
const lsClient = new LanguageServerClient({ env: process.env });
const getQuotas = createQuotasProvider({ lsClient });

const sidecar = new SidecarApp();

sidecar.page('/', () => fs.readFileSync(appHtmlPath, 'utf8'));

sidecar.api('/api/snapshot', async (data = {}) => {
  const requestedConvId = String(
    data.conversationId || sidecar.config?.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '',
  ).trim();

  let targetId = requestedConvId;
  if (!targetId) {
    const recent = listRecentSessions(brainDir, reader, 1);
    targetId = recent[0]?.id || 'empty-session';
  }

  const entry = targetId !== 'empty-session' ? reader.readIncremental(brainDir, targetId) : null;
  const settings = loadSettings(dataDir);
  const sessState =
    targetId !== 'empty-session'
      ? getSessionState(dataDir, targetId, settings.handoffThresholdPct)
      : null;

  const wsUris = Array.isArray(data.workspaceUris) ? data.workspaceUris : [];
  const wsFromUri = wsUris.length > 0 ? fileUriToLocalPath(wsUris[0]) : '';
  const workspacePath =
    wsFromUri ||
    sessState?.workspacePath ||
    entry?.workspacePaths?.[0] ||
    entry?.suggestedProjectPath ||
    '';
  const projectName = workspacePath ? path.basename(workspacePath) : entry?.title || 'Current Session';

  const context = calculateContextMetrics(entry);
  const xray = calculateXray(entry, context);
  const activeModelFamily = detectActiveModelFamily(context.model);
  const quotas = await getQuotas({
    activeModelFamily,
    forceRefresh: Boolean(data.forceRefreshQuotas),
  });

  // Проверяем очередь эстафет (только при известной папке проекта; первые 15 сек — только исходной вкладке)
  const activePending = workspacePath ? getActivePendingHandoff(dataDir, workspacePath) : null;
  let readyToLaunchNewSession = false;
  let pendingHandoff = null;
  if (activePending && !activePending.consumed) {
    const nowMs = Date.now();
    const launchingAge =
      Number(activePending.launchingByUiAtMs || 0) > 0
        ? nowMs - Number(activePending.launchingByUiAtMs)
        : Infinity;
    const isAlreadyLaunching = launchingAge >= -5000 && launchingAge < HANDOFF_LAUNCH_LOCK_MS;
    const createdAge = nowMs - Number(activePending.createdAtEpochMs || 0);
    const belongsToThisTab =
      !activePending.sourceConversationId || activePending.sourceConversationId === targetId;

    if (!isAlreadyLaunching && (belongsToThisTab || createdAge > SOURCE_TAB_PRIORITY_MS)) {
      readyToLaunchNewSession = true;
      pendingHandoff = activePending;
    }
  }

  const subagents = buildSubagentsRadar({
    brainDir,
    rootConversationId: targetId,
    rootEntry: entry,
    reader,
  });

  return {
    version: 3,
    generatedAtMs: Date.now(),
    conversationId: targetId,
    projectName,
    workspacePath,
    activeModelFamily: quotas?.activeModelFamily || activeModelFamily,
    context,
    xray,
    quotas,
    subagents,
    settings,
    sessionState: {
      effectiveThresholdPct: sessState?.effectiveThresholdPct || settings.handoffThresholdPct,
      handoffInterruptActive: sessState ? isHandoffInterruptActive(sessState) : false,
      handoffPromptPending: Boolean(sessState?.handoffPromptPending),
    },
    readyToLaunchNewSession,
    pendingHandoff,
  };
});

sidecar.api('/api/handoff/request', async (data = {}) => {
  const convId = String(data.conversationId || '').trim();
  if (!convId || convId === 'empty-session') {
    return { ok: false, error: 'No active conversation ID' };
  }
  const settings = loadSettings(dataDir);
  const workspacePath = String(data.workspacePath || '').trim();
  const patch = {
    handoffInterruptAtMs: Date.now(),
    handoffInterruptInjectedAtMs: 0,
    handoffCompletedAtMs: 0,
    handoffPromptPending: false,
  };
  if (workspacePath) patch.workspacePath = workspacePath;

  const updated = updateSessionState(dataDir, convId, patch, settings.handoffThresholdPct);
  return { ok: true, state: updated };
});

sidecar.api('/api/handoff/mark-launching', async (data = {}) => {
  const handoffId = String(data.handoffId || '').trim();
  const launchedConversationId = String(data.launchedConversationId || '').trim();
  const item = markPendingHandoffLaunchingByUi(dataDir, handoffId, launchedConversationId);
  return { ok: Boolean(item), item };
});

sidecar.api('/api/handoff/start-conversation', async (data = {}) => {
  const settings = loadSettings(dataDir);
  const model = String(data.model || settings.newSessionModel || DEFAULT_SETTINGS.newSessionModel).trim();
  const handoffId = String(data.handoffId || '').trim();
  const handoffPath = String(data.handoffPath || '').trim();

  // Атомарный захват эстафеты на сервере: даже если 2+ панели Cockpit пришлют запрос
  // в одну миллисекунду, новую сессию создаст ровно один победитель.
  let claimedHandoffId = '';
  if (handoffId || handoffPath) {
    const claim = claimPendingHandoffForLaunch(dataDir, { handoffId, handoffPath });
    if (!claim.claimed && claim.reason !== 'not_found') {
      return {
        ok: true,
        alreadyHandled: true,
        reason: claim.reason,
        conversationId: claim.item?.launchedConversationId || '',
      };
    }
    if (claim.claimed && claim.item?.id) {
      claimedHandoffId = claim.item.id;
    }
  }

  const dedupeKey = claimedHandoffId || handoffId || handoffPath;
  if (dedupeKey && activeLaunchKeys.has(dedupeKey)) {
    return { ok: true, alreadyHandled: true, reason: 'in_flight', conversationId: '' };
  }
  if (dedupeKey) activeLaunchKeys.add(dedupeKey);

  try {
    let title = String(data.title || '').trim();
    let chainTag = String(data.chainTag || '').trim();
    let seq = Math.max(1, Number(data.seq) || 1);

    if (handoffPath) {
      const info = readHandoffText(handoffPath, 4096);
      if (info.ok) {
        if (!title) title = info.title || '';
        if (!chainTag) chainTag = info.chainTag || '';
        if (!data.seq && info.seq) seq = info.seq;
      } else if (!title) {
        title = parseHandoffHeader('', path.basename(handoffPath)).title || '';
      }
    }

    const message =
      String(data.message || '').trim() ||
      (handoffPath ? buildHandoffRestorePrompt(handoffPath, { chainTag, seq }) : '');

    if (!message) {
      if (claimedHandoffId) releasePendingHandoffLaunch(dataDir, claimedHandoffId);
      return { ok: false, error: 'Empty start message for new session.' };
    }

    const resolvedProjectId = await resolveTargetProjectId({
      explicitProjectId: data.projectId ? String(data.projectId) : '',
      sourceConversationId: data.sourceConversationId ? String(data.sourceConversationId) : '',
      workspaceUris: Array.isArray(data.workspaceUris) ? data.workspaceUris : [],
      workspacePath: data.workspacePath ? String(data.workspacePath) : '',
      handoffPath,
      getConversationMetadata: (cid) => sidecar.getConversationMetadata(cid),
      env: process.env,
    });

    const started = invokeNewConversation(sidecar, message, {
      model,
      projectId: resolvedProjectId,
      title,
    });
    const newConvId = extractNewConversationId(started);

    if (claimedHandoffId) {
      markPendingHandoffLaunchingByUi(dataDir, claimedHandoffId, newConvId || 'launched');
    }

    return {
      ok: true,
      conversationId: newConvId,
      projectId: resolvedProjectId,
      model,
      title,
    };
  } catch (err) {
    if (claimedHandoffId) releasePendingHandoffLaunch(dataDir, claimedHandoffId);
    throw err;
  } finally {
    if (dedupeKey) activeLaunchKeys.delete(dedupeKey);
  }
});

sidecar.api('/api/settings', async (data = {}) => {
  const next = saveSettings(dataDir, {
    handoffThresholdPct: data.handoffThresholdPct,
    snoozeStepPct: data.snoozeStepPct,
    newSessionModel: data.newSessionModel,
  });
  const convId = String(data.conversationId || '').trim();
  if (convId && convId !== 'empty-session' && data.handoffThresholdPct !== undefined) {
    updateSessionState(
      dataDir,
      convId,
      {
        effectiveThresholdPct: next.handoffThresholdPct,
        lastPromptedAtPct: 0,
        handoffPromptPending: false,
      },
      next.handoffThresholdPct,
    );
  }
  return { ok: true, settings: next };
});

sidecar.api('/api/clipboard', async (data = {}) => {
  return copyTextToClipboard(String(data.text || ''));
});

await sidecar.run();
