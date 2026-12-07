import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function resolveHomeDir(env = process.env) {
  return String(env.HOME || os.homedir()).trim() || os.homedir();
}

export function resolveAppDataDir(env = process.env) {
  const explicit = String(env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (explicit) return path.resolve(explicit);

  const execData = String(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || '').trim();
  if (execData) {
    for (let dir = path.resolve(execData); dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (path.basename(dir) === 'sidecar_data') {
        return path.dirname(dir);
      }
    }
  }
  return path.join(resolveHomeDir(env), '.gemini', 'antigravity');
}

export function resolveDataDir(argv = process.argv, env = process.env) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (val) return path.resolve(val);
    } else if (arg === '--data-dir' && argv[i + 1]) {
      return path.resolve(String(argv[i + 1]));
    }
  }
  const envDir = String(env.PLUGIN_DATA || '').trim();
  if (envDir) return path.resolve(envDir);
  return path.join(resolveAppDataDir(env), 'plugin_data', 'antigravity-ru-cockpit');
}

export function resolveGlobalHandoffsDir(env = process.env) {
  return path.join(resolveAppDataDir(env), 'scratch', '_global-handoffs');
}

export function ensureDirSync(dirPath) {
  if (!dirPath) return;
  fs.mkdirSync(dirPath, { recursive: true });
}

export function readJsonSafe(filePath, fallbackValue) {
  try {
    if (!fs.existsSync(filePath)) return fallbackValue;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || !raw.trim()) return fallbackValue;
    return JSON.parse(raw);
  } catch {
    return fallbackValue;
  }
}

export function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  ensureDirSync(dir);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  const content = `${JSON.stringify(value, null, 2)}\n`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function sleepSync(ms) {
  const end = Date.now() + ms;
  const buf = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < end) {
    Atomics.wait(buf, 0, 0, Math.min(20, end - Date.now()));
  }
}

/**
 * Простая кросс-процессная файловая блокировка (lock-файл с O_EXCL) для безопасной
 * одновременной работы sidecar, MCP-сервера и хуков.
 */
export function withFileLock(lockPath, fn, { timeoutMs = 2500, staleMs = 15_000 } = {}) {
  ensureDirSync(path.dirname(lockPath));
  const deadline = Date.now() + timeoutMs;
  let fd = null;

  while (Date.now() < deadline) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n`, 'utf8');
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      sleepSync(25);
    }
  }

  try {
    return fn();
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
  }
}
