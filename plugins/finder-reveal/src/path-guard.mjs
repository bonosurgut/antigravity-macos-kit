import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SAFE_OPEN_EXTENSIONS = new Set([
  '.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt', '.pdf',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg',
  '.mp4', '.mov', '.mkv', '.webm', '.mp3', '.wav', '.m4a',
  '.md', '.txt', '.csv', '.json', '.yaml', '.yml', '.html', '.htm',
  '.zip', '.tar', '.gz',
]);

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} КБ`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} МБ`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}

export function shortenHome(absPath, homeDir = os.homedir()) {
  const normHome = path.resolve(homeDir);
  if (absPath === normHome) return '~';
  if (absPath.startsWith(normHome + path.sep)) {
    return `~/${absPath.slice(normHome.length + 1)}`;
  }
  return absPath;
}

/**
 * Validates that targetPath is a real existing file or directory inside homeDir
 * (resolving symlinks so a symlink inside ~ cannot escape outside ~).
 */
export function validateSafeUserPath(targetPath, { homeDir = os.homedir() } = {}) {
  const raw = String(targetPath || '').trim();
  if (!raw) {
    return { ok: false, error: 'Путь к файлу не указан.' };
  }

  let expanded = raw;
  if (expanded === '~' || expanded.startsWith('~/')) {
    expanded = path.join(homeDir, expanded.slice(2));
  }
  if (!path.isAbsolute(expanded)) {
    return { ok: false, error: 'Нужен абсолютный путь к файлу.' };
  }

  if (!fs.existsSync(expanded)) {
    return { ok: false, error: `Файл или папка не найдены: ${raw}` };
  }

  let realTarget;
  let realHome;
  try {
    realTarget = fs.realpathSync(expanded);
    realHome = fs.realpathSync(homeDir);
  } catch (err) {
    return { ok: false, error: `Не удалось проверить путь: ${err?.message || String(err)}` };
  }

  const isInsideHome = realTarget === realHome || realTarget.startsWith(realHome + path.sep);
  if (!isInsideHome) {
    return { ok: false, error: 'Разрешено открывать только файлы внутри домашней папки пользователя.' };
  }

  const stat = fs.statSync(realTarget);
  const isDirectory = stat.isDirectory();
  const ext = isDirectory ? '' : path.extname(realTarget).toLowerCase();
  const canOpen = isDirectory || SAFE_OPEN_EXTENSIONS.has(ext);

  return {
    ok: true,
    path: realTarget,
    name: path.basename(realTarget),
    dir: path.dirname(realTarget),
    shortDir: shortenHome(path.dirname(realTarget), realHome),
    sizeBytes: isDirectory ? null : stat.size,
    sizeText: isDirectory ? 'папка' : formatBytes(stat.size),
    isDirectory,
    ext,
    canOpen,
  };
}
