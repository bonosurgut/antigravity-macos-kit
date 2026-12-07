import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAppDataDir, resolveHomeDir } from '../state/atomic-json.mjs';
import { normalizeProjectRoot, sameProjectRoot } from '../state/sessions.mjs';
import { inferProjectRootFromHandoffPath, readHandoffText } from './relay.mjs';

const PSEUDO_PROJECT_IDS = new Set([
  'outside-of-project',
  'default-cli-project',
  'unknown',
  'none',
]);

export function fileUriToLocalPath(rawUri) {
  if (!rawUri || typeof rawUri !== 'string') return '';
  const trimmed = rawUri.trim();
  if (!trimmed) return '';
  if (!trimmed.toLowerCase().startsWith('file://')) return trimmed;
  try {
    return fileURLToPath(trimmed);
  } catch {
    return decodeURIComponent(trimmed.replace(/^file:\/\//i, ''));
  }
}

export function resolveDefaultProjectsDirs(env = process.env) {
  const home = resolveHomeDir(env);
  const appDataDir = resolveAppDataDir(env);
  return [
    path.join(home, '.gemini', 'config', 'projects'),
    path.join(appDataDir, 'projects'),
  ];
}

function readProjectsFromDirs(dirs) {
  const projects = [];
  const seenIds = new Set();

  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of entries) {
      if (!d.isFile() || !d.name.endsWith('.json')) continue;
      const fullPath = path.join(dir, d.name);
      try {
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        const id = String(parsed?.id || path.basename(d.name, '.json')).trim();
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);

        const isSidecar = Boolean(parsed?.sidecar?.sidecarId || parsed?.sidecar);
        const resources = Array.isArray(parsed?.projectResources?.resources)
          ? parsed.projectResources.resources
          : [];
        const folderPaths = [];
        for (const res of resources) {
          const uri = res?.gitFolder?.folderUri || res?.folderUri || '';
          const local = fileUriToLocalPath(uri);
          if (local) folderPaths.push(normalizeProjectRoot(local));
        }

        projects.push({
          id,
          name: String(parsed?.name || '').trim(),
          isSidecar,
          folderPaths,
        });
      } catch {
        // пропускаем битый json
      }
    }
  }

  return projects;
}

function isUsableProjectId(candidateId, projects) {
  const id = String(candidateId || '').trim();
  if (!id || PSEUDO_PROJECT_IDS.has(id.toLowerCase())) return false;
  const known = projects.find((p) => p.id === id);
  if (known) {
    return !known.isSidecar;
  }
  // Если каталог проектов пустой (например, в тесте без projectsDir), допускаем не-псевдо ID
  return projects.length === 0;
}

function findProjectByLocalPaths(localPaths, projects) {
  const normalizedCandidates = localPaths
    .map((p) => normalizeProjectRoot(p))
    .filter(Boolean);
  if (normalizedCandidates.length === 0) return '';

  // 1. Точное совпадение папки проекта
  for (const cand of normalizedCandidates) {
    for (const proj of projects) {
      if (proj.isSidecar || PSEUDO_PROJECT_IDS.has(proj.id.toLowerCase())) continue;
      if (proj.folderPaths.some((fp) => sameProjectRoot(fp, cand))) {
        return proj.id;
      }
    }
  }

  // 2. Вложенная папка (если handoff лежит в подпапке проекта)
  for (const cand of normalizedCandidates) {
    let best = null;
    for (const proj of projects) {
      if (proj.isSidecar || PSEUDO_PROJECT_IDS.has(proj.id.toLowerCase())) continue;
      for (const fp of proj.folderPaths) {
        if (!fp) continue;
        const prefix = `${fp}/`;
        const matches =
          cand.startsWith(prefix) ||
          (process.platform === 'darwin' && cand.toLowerCase().startsWith(prefix.toLowerCase()));
        if (matches && (!best || fp.length > best.len)) {
          best = { id: proj.id, len: fp.length };
        }
      }
    }
    if (best) return best.id;
  }

  return '';
}

function extractProjectIdFromMetadata(meta) {
  if (!meta || typeof meta !== 'object') return '';
  return String(
    meta?.response?.conversationMetadata?.metadata?.projectId ||
      meta?.response?.conversation_metadata?.metadata?.project_id ||
      meta?.conversationMetadata?.metadata?.projectId ||
      meta?.metadata?.projectId ||
      meta?.projectId ||
      '',
  ).trim();
}

/**
 * Определяет реальный projectId для запуска новой сессии строго в той же рабочей папке,
 * отвергая служебный sidecar-проект и псевдо-ID `outside-of-project`.
 */
export async function resolveTargetProjectId({
  explicitProjectId = '',
  sourceConversationId = '',
  workspaceUris = [],
  workspacePath = '',
  handoffPath = '',
  projectsDir = '',
  projectsDirs = null,
  getConversationMetadata = null,
  env = process.env,
} = {}) {
  const dirs = Array.isArray(projectsDirs)
    ? projectsDirs
    : projectsDir
      ? [projectsDir]
      : resolveDefaultProjectsDirs(env);
  const projects = readProjectsFromDirs(dirs);

  if (isUsableProjectId(explicitProjectId, projects)) {
    return String(explicitProjectId).trim();
  }

  if (sourceConversationId && typeof getConversationMetadata === 'function') {
    try {
      const meta = await getConversationMetadata(sourceConversationId);
      const fromMeta = extractProjectIdFromMetadata(meta);
      if (isUsableProjectId(fromMeta, projects)) {
        return fromMeta;
      }
    } catch {
      // фоллбэк на сопоставление по путям
    }
  }

  const candidatePaths = [];
  if (Array.isArray(workspaceUris)) {
    for (const uri of workspaceUris) {
      const local = fileUriToLocalPath(uri);
      if (local) candidatePaths.push(local);
    }
  }
  if (workspacePath) {
    candidatePaths.push(workspacePath);
  }
  if (handoffPath) {
    const info = readHandoffText(handoffPath, 4096);
    if (info.ok && info.projectRoot) {
      candidatePaths.push(info.projectRoot);
    }
    const inferred = inferProjectRootFromHandoffPath(handoffPath);
    if (inferred) candidatePaths.push(inferred);
  }

  return findProjectByLocalPaths(candidatePaths, projects);
}

/**
 * Извлекает ID новой беседы из ответа `agentapi new-conversation` / `sidecar.startConversation`.
 */
export function extractNewConversationId(result) {
  if (!result || typeof result !== 'object') return '';
  return String(
    result?.conversationId ||
      result?.conversation_id ||
      result?.response?.newConversation?.conversationId ||
      result?.response?.newConversation?.conversation_id ||
      result?.response?.new_conversation?.conversation_id ||
      result?.response?.new_conversation?.conversationId ||
      result?.newConversation?.conversationId ||
      result?.new_conversation?.conversation_id ||
      '',
  ).trim();
}
