import { execFileSync } from 'node:child_process';

/**
 * Копирует строку в системный буфер обмена macOS через /usr/bin/pbcopy.
 */
export function copyTextToClipboard(text) {
  const value = String(text ?? '');
  if (!value) return { ok: false, error: 'Empty text' };
  try {
    execFileSync('/usr/bin/pbcopy', [], {
      input: value,
      encoding: 'utf8',
      timeout: 3000,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}
