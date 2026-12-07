import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  detectWrittenHandoffInTranscript,
  registerPendingHandoffChecked,
} from '../src/handoffs/relay.mjs';
import { ensureDirSync, resolveDataDir } from '../src/state/atomic-json.mjs';
import {
  getSessionState,
  isHandoffInterruptActive,
  snoozeSessionHandoff,
  updateSessionState,
} from '../src/state/sessions.mjs';
import { loadSettings, MAX_THRESHOLD_PCT } from '../src/state/settings.mjs';
import { calculateContextMetrics } from '../src/telemetry/context.mjs';
import { resolveBrainDir, resolveTranscriptPath, TranscriptReader } from '../src/telemetry/reader.mjs';

const HANDOFF_INTENT_RE =
  /(хэндофф|хендофф|handoff|передай|передач|новую\s+сессию|новый\s+чат|new\s+session|save\s+session|эстафет|option\s*1|вариант\s*1|^\s*1[\.\)\s]*$)/i;
const SWARM_SUBAGENT_HEADER_RE =
  /(You have just started|one agent in a swarm|recorded on the board as #\d+)/i;

function logHookError(dataDir, hookName, err) {
  try {
    ensureDirSync(dataDir);
    const line = `[${new Date().toISOString()}] ${hookName}: ${err?.stack || err?.message || String(err)}\n`;
    fs.appendFileSync(path.join(dataDir, 'hooks_errors.log'), line, 'utf8');
  } catch {
    // ignore
  }
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

/**
 * Обработчик PostInvocation:
 * 1) При нажатии кнопки Handoff перехватывает длинный рабочий ход на лету и велит выполнить навык handoff.
 * 2) Страховочный авто-регистратор: если при активной кнопке агент записал файл HANDOFF_*.md,
 *    но не вызвал MCP `cockpit_register_handoff`, регистрирует файл автоматически.
 * 3) При достижении порога контекста (по умолчанию 70% от 512k) один раз предлагает выбор
 *    (сделать хэндофф или отложить на +10%).
 */
export function handlePostInvocation(payload = {}, options = {}) {
  const dataDir = options.dataDir
    ? path.resolve(options.dataDir)
    : resolveDataDir(process.argv, options.env || process.env);
  const brainDir = options.brainDir
    ? path.resolve(options.brainDir)
    : resolveBrainDir(options.env || process.env);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();

  const conversationId = String(payload.conversationId || '').trim();
  const transcriptPath = String(payload.transcriptPath || '').trim();
  const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const lastUserInput = String(payload.lastUserInput || '').trim();

  if (!conversationId && !transcriptPath) return {};

  const reader = options.reader || new TranscriptReader();
  const entry = reader.readIncremental(brainDir, conversationId || 'unknown', transcriptPath || null);
  if (!entry) return {};

  // Не вмешиваемся в фоновых субагентов / воркеров Роя
  if (!entry.hasExplicitUserInput && SWARM_SUBAGENT_HEADER_RE.test((entry.initialSystemMessages || []).join('\n'))) {
    return {};
  }

  const settings = loadSettings(dataDir);
  const convKey = conversationId || entry.conversationId;
  let state = getSessionState(dataDir, convKey, settings.handoffThresholdPct);

  if (workspacePaths[0] && !state.workspacePath) {
    state = updateSessionState(
      dataDir,
      convKey,
      { workspacePath: workspacePaths[0] },
      settings.handoffThresholdPct,
    );
  }

  // 1. Активный перехват по кнопке Handoff Now
  if (isHandoffInterruptActive(state, nowMs)) {
    const resolvedTranscript = transcriptPath || resolveTranscriptPath(brainDir, convKey);
    const writtenHandoff = detectWrittenHandoffInTranscript(
      resolvedTranscript,
      Number(state.handoffInterruptAtMs || 0),
    );
    if (writtenHandoff) {
      // Страховочная авто-регистрация, если агент уже записал файл, но не вызвал MCP-инструмент
      registerPendingHandoffChecked(dataDir, {
        handoffPath: writtenHandoff,
        projectRoot: workspacePaths[0] || state.workspacePath || '',
        sourceConversationId: convKey,
      });
      return {};
    }

    const alreadyInjected = Number(state.handoffInterruptInjectedAtMs || 0) > 0;
    const isDirectButtonTurn =
      lastUserInput.includes('STOP CURRENT WORK') ||
      lastUserInput.includes('СТОП ТЕКУЩЕЙ РАБОТЫ') ||
      (HANDOFF_INTENT_RE.test(lastUserInput) && !state.handoffPromptPending);

    if (!alreadyInjected) {
      updateSessionState(
        dataDir,
        convKey,
        {
          handoffInterruptInjectedAtMs: nowMs,
          handoffPromptPending: false,
        },
        settings.handoffThresholdPct,
      );

      if (!isDirectButtonTurn) {
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage:
                  'EMERGENCY STOP FROM COCKPIT HANDOFF BUTTON: immediately stop the current task right now (do not make further code edits, do not run project tests, do not spawn subagents). Move all remaining steps into "Where We\'re Going", run the `handoff` skill in Button/Auto-Relay Mode (3 tool turns: gather -> write_file -> index.py + cockpit_register_handoff), and stop completely in this session.',
              },
            },
          ],
        };
      }
    }
    return {};
  }

  // 2. Если ранее показан порог и пользователь продолжил без слов хэндоффа — откладываем на +10%
  if (state.handoffPromptPending && lastUserInput) {
    const prevPromptUserInput = String(state.promptedAtUserInput || '').trim();
    const isNewUserReply = !prevPromptUserInput || lastUserInput !== prevPromptUserInput;
    if (isNewUserReply) {
      if (HANDOFF_INTENT_RE.test(lastUserInput)) {
        state = updateSessionState(
          dataDir,
          convKey,
          { handoffPromptPending: false },
          settings.handoffThresholdPct,
        );
      } else {
        state = snoozeSessionHandoff(
          dataDir,
          convKey,
          settings.handoffThresholdPct,
          settings.snoozeStepPct,
        );
      }
    }
  }

  const ctx = calculateContextMetrics(entry);
  if (ctx.isEmpty) return {};

  const effectiveThreshold = Number(state.effectiveThresholdPct) || settings.handoffThresholdPct;
  const lastPrompted = Number(state.lastPromptedAtPct) || 0;

  if (ctx.ctxUsedPct >= effectiveThreshold && lastPrompted < effectiveThreshold) {
    updateSessionState(
      dataDir,
      convKey,
      {
        lastPromptedAtPct: effectiveThreshold,
        handoffPromptPending: true,
        promptedAtUserInput: lastUserInput,
      },
      settings.handoffThresholdPct,
    );

    const nextPct = Math.min(MAX_THRESHOLD_PCT, effectiveThreshold + (settings.snoozeStepPct || 10));
    const nextK = Math.round(((nextPct / 100) * ctx.ctxMax) / 1000);
    const pctStr = ctx.ctxUsedPct.toFixed(1);

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `SESSION CONTEXT THRESHOLD REACHED (${effectiveThreshold}%+, currently ${pctStr}%, ${ctx.ctxUsedStr} / ${ctx.ctxMaxStr}). Pause after this step and offer the user 2 choices: 1) Run the \`handoff\` skill + \`cockpit_register_handoff\` (or click "Handoff Now" in Session Cockpit) to move to a fresh session; 2) Continue here (snooze threshold by +${settings.snoozeStepPct || 10}% to ${nextPct}% / ${nextK}k). Wait for the user's answer.`,
          },
        },
      ],
    };
  }

  return {};
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  const dataDir = resolveDataDir(process.argv, process.env);
  try {
    const payload = await readStdinJson();
    const out = handlePostInvocation(payload, { dataDir });
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (err) {
    logHookError(dataDir, 'post-invocation.mjs', err);
    process.stdout.write('{}\n');
  }
}
