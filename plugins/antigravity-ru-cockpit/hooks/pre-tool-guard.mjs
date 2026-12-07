import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveDataDir } from '../src/state/atomic-json.mjs';
import { getSessionState, isHandoffInterruptActive } from '../src/state/sessions.mjs';
import { loadSettings } from '../src/state/settings.mjs';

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
 * Минимальный сторож PreToolUse: во время активной экстренной остановки по кнопке Handoff
 * блокирует запуск новых субагентов, чтобы агент не плодил фоновую работу вместо сохранения хэндоффа.
 */
export function handlePreToolUse(payload = {}, options = {}) {
  const dataDir = options.dataDir
    ? path.resolve(options.dataDir)
    : resolveDataDir(process.argv, options.env || process.env);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const conversationId = String(payload.conversationId || '').trim();
  if (!conversationId) return { decision: 'allow' };

  const settings = loadSettings(dataDir);
  const state = getSessionState(dataDir, conversationId, settings.handoffThresholdPct);

  if (isHandoffInterruptActive(state, nowMs)) {
    return {
      decision: 'deny',
      reason:
        'Handoff Now is active: spawning subagents or workflows is blocked. Finish writing the handoff file and call cockpit_register_handoff instead.',
    };
  }

  return { decision: 'allow' };
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  const dataDir = resolveDataDir(process.argv, process.env);
  try {
    const payload = await readStdinJson();
    const out = handlePreToolUse(payload, { dataDir });
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch {
    process.stdout.write('{"decision":"allow"}\n');
  }
}
