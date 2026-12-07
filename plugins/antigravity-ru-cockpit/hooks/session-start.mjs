import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  buildHandoffRestorePrompt,
  consumePendingHandoffForSession,
} from '../src/handoffs/relay.mjs';
import { ensureDirSync, resolveDataDir } from '../src/state/atomic-json.mjs';

function logHookError(dataDir, hookName, err) {
  try {
    ensureDirSync(dataDir);
    const line = `[${new Date().toISOString()}] ${hookName}: ${err?.stack || err?.message || String(err)}\n`;
    fs.appendFileSync(path.join(dataDir, 'hooks_errors.log'), line, 'utf8');
  } catch {
    // ignore logging failure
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
 * Обработчик SessionStart:
 * - если есть свежая неперехваченная эстафета хэндоффа в этой же папке и UI не запускал её < 15с назад,
 *   автоматически впрыскивает стартовое сообщение чтения хэндоффа (резервный слой 2).
 * - поле `metadata.user_markdown` намеренно не используется: текущий Antigravity LS падает в
 *   ScrubInternalFields (`type mismatch: cannot convert string to message`) на непустой map metadata.
 */
export function handleSessionStart(payload = {}, options = {}) {
  const dataDir = options.dataDir
    ? path.resolve(options.dataDir)
    : resolveDataDir(process.argv, options.env || process.env);

  const conversationId = String(payload.conversationId || '').trim();
  const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
  const cwd = String(payload.cwd || '').trim();
  const projectRoot = workspacePaths[0] || cwd || '';

  const injectSteps = [];

  if (conversationId) {
    const grabbed = consumePendingHandoffForSession(dataDir, {
      conversationId,
      projectRoot,
      workspacePaths,
      nowMs: options.nowMs,
    });

    if (grabbed.found && !grabbed.skipInject) {
      const restorePrompt = buildHandoffRestorePrompt(grabbed.handoffPath, {
        chainTag: grabbed.chainTag,
        seq: grabbed.seq,
      });
      injectSteps.push({
        systemMessage: {
          systemMessage: `PENDING PROJECT HANDOFF DETECTED: ${grabbed.handoffPath}\n\n${restorePrompt}`,
        },
      });
    }
  }

  return injectSteps.length > 0 ? { injectSteps } : {};
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  const dataDir = resolveDataDir(process.argv, process.env);
  try {
    const payload = await readStdinJson();
    const out = handleSessionStart(payload, { dataDir });
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (err) {
    logHookError(dataDir, 'session-start.mjs', err);
    process.stdout.write('{}\n');
  }
}
