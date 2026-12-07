import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureDirSync, resolveDataDir } from '../src/state/atomic-json.mjs';
import { getSessionState, updateSessionState } from '../src/state/sessions.mjs';
import { loadSettings } from '../src/state/settings.mjs';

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
 * Обработчик PreInvocation:
 * - запоминает workspacePath сессии;
 * - если агент уже успел перехватить кнопку Handoff на лету в PostInvocation и завершил эстафету (< 2 мин),
 *   гасит дошедшее из очереди сообщение кнопки за 0 токенов, чтобы не создавать дубль хэндоффа.
 */
export function handlePreInvocation(payload = {}, options = {}) {
  const dataDir = options.dataDir
    ? path.resolve(options.dataDir)
    : resolveDataDir(process.argv, options.env || process.env);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();

  const conversationId = String(payload.conversationId || '').trim();
  if (!conversationId) return {};

  const workspacePath =
    Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === 'string'
      ? payload.workspacePaths[0].trim()
      : '';
  const lastUserInput = String(payload.lastUserInput || '').trim();

  const settings = loadSettings(dataDir);
  const state = getSessionState(dataDir, conversationId, settings.handoffThresholdPct);

  const isButtonMsg =
    lastUserInput.includes('STOP CURRENT WORK') || lastUserInput.includes('СТОП ТЕКУЩЕЙ РАБОТЫ');

  if (
    isButtonMsg &&
    Number(state.handoffCompletedAtMs || 0) > 0 &&
    nowMs - Number(state.handoffCompletedAtMs || 0) < 120_000
  ) {
    updateSessionState(
      dataDir,
      conversationId,
      { handoffInterruptAtMs: 0, handoffInterruptInjectedAtMs: 0 },
      settings.handoffThresholdPct,
    );
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage:
              'Handoff was already saved and relayed to a fresh session; current session is stopped.',
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  }

  if (workspacePath && workspacePath !== state.workspacePath) {
    updateSessionState(dataDir, conversationId, { workspacePath }, settings.handoffThresholdPct);
  }

  return {};
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  const dataDir = resolveDataDir(process.argv, process.env);
  try {
    const payload = await readStdinJson();
    const out = handlePreInvocation(payload, { dataDir });
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (err) {
    logHookError(dataDir, 'pre-invocation.mjs', err);
    process.stdout.write('{}\n');
  }
}
