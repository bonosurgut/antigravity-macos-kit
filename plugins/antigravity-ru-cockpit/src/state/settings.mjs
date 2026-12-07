import path from 'node:path';
import { readJsonSafe, writeJsonAtomic } from './atomic-json.mjs';

export const MIN_THRESHOLD_PCT = 50;
export const MAX_THRESHOLD_PCT = 95;

export const DEFAULT_SETTINGS = Object.freeze({
  handoffThresholdPct: 70,
  snoozeStepPct: 10,
  newSessionModel: 'gemini-4-neon-high',
});

export function clampThresholdPct(value, fallback = DEFAULT_SETTINGS.handoffThresholdPct) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(MIN_THRESHOLD_PCT, Math.min(MAX_THRESHOLD_PCT, Math.round(num)));
}

export function getSettingsPath(dataDir) {
  return path.join(dataDir, 'settings.json');
}

export function loadSettings(dataDir) {
  const raw = readJsonSafe(getSettingsPath(dataDir), {});
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const snooze = Number(obj.snoozeStepPct);
  return {
    handoffThresholdPct: clampThresholdPct(obj.handoffThresholdPct, DEFAULT_SETTINGS.handoffThresholdPct),
    snoozeStepPct: Number.isFinite(snooze) && snooze >= 5 && snooze <= 25 ? Math.round(snooze) : DEFAULT_SETTINGS.snoozeStepPct,
    newSessionModel: String(obj.newSessionModel || DEFAULT_SETTINGS.newSessionModel).trim() || DEFAULT_SETTINGS.newSessionModel,
  };
}

export function saveSettings(dataDir, patch = {}) {
  const current = loadSettings(dataDir);
  const next = {
    ...current,
    ...(patch.handoffThresholdPct !== undefined
      ? { handoffThresholdPct: clampThresholdPct(patch.handoffThresholdPct, current.handoffThresholdPct) }
      : {}),
    ...(patch.snoozeStepPct !== undefined
      ? {
          snoozeStepPct: Math.max(5, Math.min(25, Math.round(Number(patch.snoozeStepPct) || current.snoozeStepPct))),
        }
      : {}),
    ...(patch.newSessionModel !== undefined && String(patch.newSessionModel).trim()
      ? { newSessionModel: String(patch.newSessionModel).trim() }
      : {}),
  };
  writeJsonAtomic(getSettingsPath(dataDir), next);
  return next;
}
