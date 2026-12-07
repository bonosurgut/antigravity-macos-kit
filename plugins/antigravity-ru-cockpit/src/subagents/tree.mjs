import fs from 'node:fs';
import { resolveTranscriptPath, TranscriptReader } from '../telemetry/reader.mjs';

export const MAX_DEPTH = 5;

const COMPLETION_TEXT_RE =
  /(completed|finished|\[done\]|\bdone\b|заверш|готов|result|итог|отчёт|status[=:\s]+done|subagent.*finished|task.*complete)/i;
const WAITING_TEXT_RE =
  /(waiting|need\s+input|awaiting|captcha|verify\s+you\s+are\s+human|ожидает|нужен\s+вход|войдите)/i;
const SWARM_BOARD_NOTIFY_RE = /\[swarm\]\s+new\s+board\s+message/i;
const READ_BOARD_PAYLOAD_RE = /"messages"\s*:\s*\[[\s\S]*"head"\s*:\s*\d+/;
const SPAWN_RESPONSE_HINT_RE = /(spawn|added|worker|subagent|conversationid|conversation_id|\bid=|\bsub=)/i;
const STARTED_SENDER_RE =
  /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[^\n]*?(?:You have just started|Your assignment)/i;

const SPAWN_TOOL_NAMES = new Set(['invoke_subagent', 'swarm', 'run_workflow']);

function normalizeId(id) {
  return String(id || '').trim().toLowerCase();
}

function expandSwarmRosterNames(args) {
  const baseName = String(args?.name || '').trim();
  if (!baseName) return [];
  const tasks = Array.isArray(args?.tasks) ? args.tasks : [];
  if (tasks.length > 0) {
    return tasks.map((_, idx) => `${baseName}-${idx + 1}`);
  }
  const n = Number(args?.n) || 0;
  if (n > 1) {
    return Array.from({ length: n }, (_, idx) => `${baseName}-${idx + 1}`);
  }
  return [baseName];
}

function isSwarmBroadcastEvent(event) {
  return SWARM_BOARD_NOTIFY_RE.test(String(event?.contentPreview || ''));
}

function isReadBoardResponseEvent(event) {
  const text = String(event?.contentPreview || '');
  return READ_BOARD_PAYLOAD_RE.test(text) || /"messages"\s*:\s*\[\s*\{\s*"seq"\s*:\s*\d+/i.test(text);
}

function isCompletionSystemMessage(event) {
  if (!event) return false;
  const text = String(event.contentPreview || '');
  const status = String(event.status || '').toUpperCase();
  if (status === 'ERROR') return false;
  if (isSwarmBroadcastEvent(event)) return false;
  if (WAITING_TEXT_RE.test(text)) return false;
  if (COMPLETION_TEXT_RE.test(text)) return true;
  return event.type === 'SYSTEM_MESSAGE' && (event.senderIds?.length || 0) > 0 && status === 'DONE';
}

function extractRoleFromInitialSystemMessages(initialSystemMessages) {
  const joined = (initialSystemMessages || []).join('\n');
  if (!joined) return '';
  const patterns = [
    /recorded on the board as #\d+ for @([a-z0-9][a-z0-9_-]{0,31})/i,
    /\bYou are ([a-z0-9][a-z0-9_-]{0,31}),\s+one agent in a swarm/i,
    /\bRole:\s*([^\n\r]{2,64})/i,
  ];
  for (const re of patterns) {
    const m = joined.match(re);
    if (m && m[1]) return m[1].trim();
  }
  return '';
}

function extractDeclaredParentId(initialSystemMessages) {
  for (const msg of initialSystemMessages || []) {
    if (typeof msg !== 'string' || !msg) continue;
    const m = msg.match(STARTED_SENDER_RE);
    if (m && m[1]) return normalizeId(m[1]);
  }
  return '';
}

function hasWordMatch(text, token) {
  if (!text || !token) return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9_-])${escaped}(?:$|[^a-z0-9_-])`, 'i').test(text);
}

function loadBrainCandidates(brainDir, reader) {
  const candidates = [];
  if (!brainDir || !fs.existsSync(brainDir)) return candidates;

  let dirents;
  try {
    dirents = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return candidates;
  }

  for (const d of dirents) {
    if (!d.isDirectory()) continue;
    const tPath = resolveTranscriptPath(brainDir, d.name);
    if (!tPath) continue;
    const entry = reader.readIncremental(brainDir, d.name, tPath);
    if (!entry) continue;
    let birthtimeMs = 0;
    try {
      const stat = fs.statSync(tPath);
      birthtimeMs = Math.round(stat.birthtimeMs || stat.ctimeMs || stat.mtimeMs || 0);
    } catch {
      // ignore
    }
    const initialMsgs = entry.initialSystemMessages || [];
    candidates.push({
      id: normalizeId(d.name),
      rawId: d.name,
      entry,
      startMs: entry.firstStepAtMs || birthtimeMs || entry.lastMtimeMs || 0,
      initialSysText: initialMsgs.join('\n'),
      declaredParentId: extractDeclaredParentId(initialMsgs),
      declaredRole: extractRoleFromInitialSystemMessages(initialMsgs),
    });
  }
  return candidates;
}

function discoverDirectChildren({
  parentId,
  parentEntry,
  brainDir,
  reader,
  visited,
  brainCandidates,
  candidateById,
}) {
  if (!parentEntry) {
    return { children: [], killedSwarmNames: new Set() };
  }

  const invocations = Array.isArray(parentEntry.toolCallInvocations)
    ? parentEntry.toolCallInvocations
    : [];
  const linkEvents = Array.isArray(parentEntry.childLinkEvents)
    ? parentEntry.childLinkEvents
    : [];
  const plannerStepIndices = Array.isArray(parentEntry.plannerSteps)
    ? parentEntry.plannerSteps
        .map((s) => Number(s.stepIndex))
        .filter((n) => Number.isFinite(n))
        .sort((a, b) => a - b)
    : [];

  const spawnCalls = [];
  const killedSwarmNames = new Set();

  for (const inv of invocations) {
    const toolName = String(inv.name || '').trim();
    if (!SPAWN_TOOL_NAMES.has(toolName)) continue;
    const args = inv.args && typeof inv.args === 'object' ? inv.args : {};

    if (toolName === 'invoke_subagent') {
      const role = String(
        args.Role || args.role || args.Name || args.name || args.TypeName || args.typeName || 'Subagent',
      ).trim();
      const agentTypeName = String(args.TypeName || args.typeName || args.type || '').trim();
      const requestedModel = String(args.Model || args.model || 'inherit').trim() || 'inherit';
      spawnCalls.push({
        source: 'invoke_subagent',
        stepIndex: Number(inv.stepIndex) || 0,
        createdAtMs: Number(inv.createdAtMs) || 0,
        role,
        swarmNames: [],
        expectedCount: 1,
        agentTypeName,
        requestedModel,
        matchedIds: [],
        workflowCompleted: false,
      });
    } else if (toolName === 'swarm') {
      const action = String(args.action || '').trim().toLowerCase();
      if (action === 'kill') {
        const kName = String(args.name || '').trim();
        if (kName) killedSwarmNames.add(kName.toLowerCase());
      } else if (action === 'add') {
        const rosterNames = expandSwarmRosterNames(args);
        const role = rosterNames[0] || String(args.name || 'Swarm Worker').trim();
        const requestedModel = String(args.model || '').trim() || 'inherit';
        spawnCalls.push({
          source: 'swarm',
          stepIndex: Number(inv.stepIndex) || 0,
          createdAtMs: Number(inv.createdAtMs) || 0,
          role,
          swarmNames: rosterNames,
          expectedCount: Math.max(1, rosterNames.length),
          agentTypeName: 'swarm',
          requestedModel,
          brief: String(args.brief || ''),
          matchedIds: [],
          workflowCompleted: false,
        });
      }
    } else if (toolName === 'run_workflow') {
      const desc = String(args.Description || args.description || 'Workflow').trim();
      spawnCalls.push({
        source: 'run_workflow',
        stepIndex: Number(inv.stepIndex) || 0,
        createdAtMs: Number(inv.createdAtMs) || 0,
        role: desc,
        swarmNames: [],
        expectedCount: Number.POSITIVE_INFINITY,
        agentTypeName: 'workflow',
        requestedModel: 'inherit',
        matchedIds: [],
        workflowCompleted: false,
      });
    }
  }

  const discoveredById = new Map();
  const completionBySender = new Map();

  for (const ev of linkEvents) {
    if (ev.type === 'SYSTEM_MESSAGE' || (ev.senderIds && ev.senderIds.length > 0)) {
      for (const sid of ev.senderIds || []) {
        const normSid = normalizeId(sid);
        if (!normSid || normSid === parentId) continue;
        if (isCompletionSystemMessage(ev)) {
          completionBySender.set(normSid, true);
        }
      }
    }
  }

  const belongsToOtherParent = (normId) => {
    const cand = candidateById.get(normId);
    return Boolean(cand?.declaredParentId && cand.declaredParentId !== parentId);
  };

  const registerChild = (childId, meta) => {
    const normId = normalizeId(childId);
    if (!normId || normId === parentId || visited.has(normId)) return false;
    if (belongsToOtherParent(normId)) return false;

    const existing = discoveredById.get(normId);
    if (existing) {
      if (existing.role === 'Subagent' && meta.role && meta.role !== 'Subagent') {
        existing.role = meta.role;
      }
      if (!existing.swarmName && meta.swarmName) existing.swarmName = meta.swarmName;
      if (!existing.agentTypeName && meta.agentTypeName) existing.agentTypeName = meta.agentTypeName;
      if (meta.hasParentDoneSignal && existing.source !== 'swarm') {
        existing.hasParentDoneSignal = true;
      }
      if (meta.workflowCompleted) existing.workflowCompleted = true;
      return false;
    }

    const src = meta.source || 'invoke_subagent';
    discoveredById.set(normId, {
      id: normId,
      source: src,
      role: meta.role || 'Subagent',
      swarmName: meta.swarmName || '',
      agentTypeName: meta.agentTypeName || '',
      requestedModel: meta.requestedModel || 'inherit',
      spawnedAtMs: Number(meta.spawnedAtMs) || 0,
      hasParentDoneSignal: src !== 'swarm' && Boolean(meta.hasParentDoneSignal || completionBySender.get(normId)),
      workflowCompleted: Boolean(meta.workflowCompleted),
    });
    return true;
  };

  const sortedSpawns = [...spawnCalls].sort((a, b) => a.stepIndex - b.stepIndex);

  // Step 0: explicit declaredParentId in initial system message (swarm workers)
  for (const cand of brainCandidates) {
    if (cand.id === parentId || visited.has(cand.id) || cand.entry.hasExplicitUserInput) continue;
    if (cand.declaredParentId !== parentId) continue;

    const declaredLower = cand.declaredRole.toLowerCase();
    let matchedCall = null;
    if (declaredLower) {
      matchedCall = sortedSpawns.find(
        (c) =>
          c.source === 'swarm' &&
          c.swarmNames.some((rn) => rn.toLowerCase() === declaredLower) &&
          c.matchedIds.length < c.expectedCount,
      );
      if (!matchedCall) {
        matchedCall = sortedSpawns.find(
          (c) =>
            c.source === 'swarm' &&
            c.swarmNames.some((rn) => rn.toLowerCase() === declaredLower),
        );
      }
    }
    if (!matchedCall) {
      matchedCall = sortedSpawns.find((c) => c.source === 'swarm' && c.matchedIds.length < c.expectedCount);
    }

    const roleName =
      cand.declaredRole || matchedCall?.swarmNames[0] || matchedCall?.role || `Worker ${cand.id.slice(0, 8)}`;
    if (matchedCall && !matchedCall.matchedIds.includes(cand.id)) {
      matchedCall.matchedIds.push(cand.id);
    }
    registerChild(cand.id, {
      source: matchedCall?.source || 'swarm',
      role: roleName,
      swarmName: cand.declaredRole || roleName,
      agentTypeName: matchedCall?.agentTypeName || 'swarm',
      requestedModel: matchedCall?.requestedModel || 'inherit',
      spawnedAtMs: matchedCall?.createdAtMs || cand.startMs,
    });
  }

  // Step A: match tool responses strictly within the spawn turn boundaries
  const toolResponseEvents = linkEvents.filter(
    (ev) =>
      (ev.type === 'GENERIC' || ev.type === 'TOOL_RESULT' || ev.type.includes('TOOL')) &&
      !isReadBoardResponseEvent(ev),
  );

  const spawnsByStep = new Map();
  for (const call of sortedSpawns) {
    const arr = spawnsByStep.get(call.stepIndex) || [];
    arr.push(call);
    spawnsByStep.set(call.stepIndex, arr);
  }

  for (const [turnStepIndex, turnCalls] of spawnsByStep.entries()) {
    const nextPlannerStep =
      plannerStepIndices.find((idx) => idx > turnStepIndex) ?? Number.POSITIVE_INFINITY;
    const matchingResponses = toolResponseEvents.filter(
      (ev) => ev.stepIndex > turnStepIndex && ev.stepIndex < nextPlannerStep,
    );
    if (matchingResponses.length === 0) continue;

    for (const call of turnCalls) {
      if (call.source === 'run_workflow') {
        const doneEv = matchingResponses.find(
          (ev) => ev.status === 'DONE' || ev.status === 'SUCCESS' || ev.status === 'OK',
        );
        if (doneEv) {
          call.workflowCompleted = true;
          call.completedAtMs = doneEv.createdAtMs || call.completedAtMs || 0;
        }
      }
    }

    const turnUuidPairs = [];
    for (const ev of matchingResponses) {
      const candidateUuids = [...new Set([...(ev.uuids || []), ...(ev.senderIds || [])])];
      for (const uid of candidateUuids) {
        const normUid = normalizeId(uid);
        if (!normUid || normUid === parentId || visited.has(normUid)) continue;
        if (belongsToOtherParent(normUid)) continue;
        turnUuidPairs.push({ normUid, ev });
      }
    }

    for (const { normUid, ev } of turnUuidPairs) {
      if (discoveredById.has(normUid)) continue;
      const diskCand = candidateById.get(normUid);
      const evText = String(ev.contentPreview || '');

      let targetCall = null;
      const roleHint = (diskCand?.declaredRole || '').toLowerCase();
      for (const call of turnCalls) {
        if (call.matchedIds.length >= call.expectedCount) continue;
        if (
          call.source === 'swarm' &&
          ((roleHint && call.swarmNames.some((rn) => rn.toLowerCase() === roleHint)) ||
            call.swarmNames.some((rn) => hasWordMatch(evText, rn)))
        ) {
          targetCall = call;
          break;
        }
      }
      if (!targetCall) {
        targetCall = turnCalls.find((c) => c.matchedIds.length < c.expectedCount) || null;
      }
      if (!targetCall) continue;

      if (targetCall.source === 'swarm' && !diskCand && !SPAWN_RESPONSE_HINT_RE.test(evText)) {
        continue;
      }

      const swarmIdx = targetCall.matchedIds.length;
      const swarmName =
        diskCand?.declaredRole ||
        targetCall.swarmNames[swarmIdx] ||
        targetCall.swarmNames[0] ||
        '';
      targetCall.matchedIds.push(normUid);
      registerChild(normUid, {
        source: targetCall.source,
        role: swarmName || targetCall.role,
        swarmName,
        agentTypeName: targetCall.agentTypeName,
        requestedModel: targetCall.requestedModel,
        spawnedAtMs: targetCall.createdAtMs || ev.createdAtMs,
        workflowCompleted: targetCall.workflowCompleted,
      });
    }
  }

  // Step B: incoming SYSTEM_MESSAGE with sender=<uuid>
  for (const ev of linkEvents) {
    if (!ev.senderIds || ev.senderIds.length === 0) continue;
    const isBroadcast = isSwarmBroadcastEvent(ev);

    for (const sid of ev.senderIds) {
      const normSid = normalizeId(sid);
      if (!normSid || normSid === parentId || visited.has(normSid)) continue;
      if (belongsToOtherParent(normSid)) continue;

      if (discoveredById.has(normSid)) {
        const existing = discoveredById.get(normSid);
        if (existing.source !== 'swarm' && completionBySender.get(normSid)) {
          existing.hasParentDoneSignal = true;
        }
        continue;
      }

      if (isBroadcast) continue;

      const diskCand = candidateById.get(normSid);
      const candEntry = diskCand?.entry || (brainDir ? reader.readIncremental(brainDir, normSid) : null);
      const declaredRole =
        diskCand?.declaredRole ||
        (candEntry ? extractRoleFromInitialSystemMessages(candEntry.initialSystemMessages) : '');

      let unmatchedSpawn = null;
      if (declaredRole) {
        unmatchedSpawn = sortedSpawns.find(
          (c) =>
            c.stepIndex <= ev.stepIndex &&
            c.matchedIds.length < c.expectedCount &&
            c.swarmNames.some((rn) => rn.toLowerCase() === declaredRole.toLowerCase()),
        );
      }
      if (!unmatchedSpawn) {
        unmatchedSpawn = sortedSpawns.find(
          (c) =>
            c.source !== 'swarm' &&
            c.stepIndex <= ev.stepIndex &&
            c.matchedIds.length < c.expectedCount,
        );
      }
      if (!unmatchedSpawn && !declaredRole) {
        unmatchedSpawn = sortedSpawns.find(
          (c) => c.stepIndex <= ev.stepIndex && c.matchedIds.length < c.expectedCount,
        );
      }

      if (candEntry && !candEntry.hasExplicitUserInput) {
        const inferredRole =
          declaredRole ||
          unmatchedSpawn?.role ||
          unmatchedSpawn?.swarmNames[0] ||
          candEntry.title ||
          `Subagent ${normSid.slice(0, 8)}`;
        if (unmatchedSpawn) unmatchedSpawn.matchedIds.push(normSid);
        registerChild(normSid, {
          source: unmatchedSpawn?.source || 'invoke_subagent',
          role: inferredRole,
          swarmName: declaredRole || unmatchedSpawn?.swarmNames[0] || '',
          agentTypeName: unmatchedSpawn?.agentTypeName || '',
          requestedModel: unmatchedSpawn?.requestedModel || 'inherit',
          spawnedAtMs: unmatchedSpawn?.createdAtMs || candEntry.firstStepAtMs || ev.createdAtMs,
          hasParentDoneSignal: Boolean(completionBySender.get(normSid)),
        });
      } else if (!candEntry && unmatchedSpawn) {
        unmatchedSpawn.matchedIds.push(normSid);
        registerChild(normSid, {
          source: unmatchedSpawn.source,
          role: unmatchedSpawn.swarmNames[0] || unmatchedSpawn.role,
          swarmName: unmatchedSpawn.swarmNames[0] || '',
          agentTypeName: unmatchedSpawn.agentTypeName,
          requestedModel: unmatchedSpawn.requestedModel,
          spawnedAtMs: unmatchedSpawn.createdAtMs || ev.createdAtMs,
          hasParentDoneSignal: Boolean(completionBySender.get(normSid)),
        });
      }
    }
  }

  // Step C: fallback time-window matching for swarm / run_workflow children
  const explicitlyClaimedByOthers = new Set();
  for (const cand of brainCandidates) {
    if (cand.id === parentId) continue;
    const hasSpawn = (cand.entry?.toolCallInvocations || []).some((inv) => SPAWN_TOOL_NAMES.has(inv.name));
    if (!hasSpawn) continue;
    for (const ev of cand.entry?.childLinkEvents || []) {
      if (
        (ev.type === 'GENERIC' || ev.type === 'TOOL_RESULT' || ev.type.includes('TOOL')) &&
        !isReadBoardResponseEvent(ev)
      ) {
        for (const uid of ev.uuids || []) {
          explicitlyClaimedByOthers.add(normalizeId(uid));
        }
      }
    }
  }

  const windowSpawns = sortedSpawns.filter((c) => {
    if (c.source === 'run_workflow') return true;
    if (c.source === 'swarm') return c.matchedIds.length < c.expectedCount;
    return false;
  });

  if (windowSpawns.length > 0 && brainCandidates.length > 0) {
    for (const cand of brainCandidates) {
      if (cand.id === parentId || visited.has(cand.id) || discoveredById.has(cand.id)) continue;
      if (cand.entry.hasExplicitUserInput) continue;
      if (cand.declaredParentId && cand.declaredParentId !== parentId) continue;
      if (explicitlyClaimedByOthers.has(cand.id)) continue;

      const sysText = cand.initialSysText;
      const candStart = cand.startMs;

      for (const call of windowSpawns) {
        if (call.source === 'swarm' && call.matchedIds.length >= call.expectedCount) continue;
        const hasTimeWindow = call.createdAtMs > 0 && candStart > 0;
        const windowStart = call.createdAtMs - 5_000;
        const windowEnd = call.completedAtMs
          ? Math.max(call.completedAtMs, call.createdAtMs) + 120_000
          : call.source === 'run_workflow'
            ? call.createdAtMs + 600_000
            : call.createdAtMs + 120_000;
        const inTimeWindow = hasTimeWindow && candStart >= windowStart && candStart <= windowEnd;

        let matchedSwarmName = '';
        if (call.source === 'swarm') {
          for (const rn of call.swarmNames) {
            if (hasWordMatch(sysText, rn) || hasWordMatch(sysText, `@${rn}`)) {
              matchedSwarmName = rn;
              break;
            }
          }
        }

        const mentionsParentId = Boolean(parentId && sysText.toLowerCase().includes(parentId));
        const mentionsSwarmBoard = /(\[swarm\]|swarm message board|recorded on the board|one agent in a swarm)/i.test(
          sysText,
        );

        const matchedByRole = Boolean(matchedSwarmName) && (inTimeWindow || !hasTimeWindow || mentionsParentId);
        const matchedByBoardAndWindow =
          call.source === 'swarm' && (mentionsParentId || (mentionsSwarmBoard && inTimeWindow));
        const matchedByWorkflowWindow = call.source === 'run_workflow' && inTimeWindow;
        const matchedBySwarmWindow = call.source === 'swarm' && inTimeWindow && !cand.entry.hasExplicitUserInput;

        if (matchedByRole || matchedByBoardAndWindow || matchedByWorkflowWindow || matchedBySwarmWindow) {
          const inferredRole =
            matchedSwarmName ||
            cand.declaredRole ||
            (call.source === 'swarm' ? call.swarmNames[call.matchedIds.length] || call.role : call.role);
          call.matchedIds.push(cand.id);
          registerChild(cand.id, {
            source: call.source,
            role: inferredRole,
            swarmName: matchedSwarmName || (call.source === 'swarm' ? inferredRole : ''),
            agentTypeName: call.agentTypeName,
            requestedModel: call.requestedModel,
            spawnedAtMs: call.createdAtMs || candStart,
            workflowCompleted: call.workflowCompleted,
          });
          break;
        }
      }
    }
  }

  return {
    children: Array.from(discoveredById.values()),
    killedSwarmNames,
  };
}

export function buildSubagentTree({
  brainDir,
  rootConversationId,
  rootEntry = null,
  reader = new TranscriptReader(),
} = {}) {
  const rootId = normalizeId(rootConversationId);
  if (!rootId || rootId === 'empty-session') {
    return {
      rootId: rootId || '',
      nodes: [],
      descendantIds: [],
      killedSwarmNames: [],
      maxDepthReached: 0,
    };
  }

  const effectiveRootEntry = rootEntry || (brainDir ? reader.readIncremental(brainDir, rootConversationId) : null);
  if (!effectiveRootEntry) {
    return {
      rootId,
      nodes: [],
      descendantIds: [],
      killedSwarmNames: [],
      maxDepthReached: 0,
    };
  }

  const brainCandidates = loadBrainCandidates(brainDir, reader);
  const candidateById = new Map(brainCandidates.map((c) => [c.id, c]));
  const visited = new Set([rootId]);
  const allKilledSwarmNames = new Set();
  const nodes = [];
  const descendantIds = [];
  let maxDepthReached = 0;

  const queue = [{ id: rootId, depth: 0, entry: effectiveRootEntry }];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || !current.entry) continue;
    if (current.depth >= MAX_DEPTH) continue;

    const { children, killedSwarmNames } = discoverDirectChildren({
      parentId: current.id,
      parentEntry: current.entry,
      brainDir,
      reader,
      visited,
      brainCandidates,
      candidateById,
    });

    for (const kName of killedSwarmNames) {
      allKilledSwarmNames.add(kName);
    }

    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);

      const nextDepth = current.depth + 1;
      if (nextDepth > maxDepthReached) maxDepthReached = nextDepth;

      const diskCand = candidateById.get(child.id);
      const diskId = diskCand?.rawId || child.id;
      const childEntry = diskCand?.entry || (brainDir ? reader.readIncremental(brainDir, diskId) : null);

      const node = {
        id: diskId,
        normalizedId: child.id,
        parentId: current.id,
        depth: nextDepth,
        source: child.source,
        role: child.role,
        swarmName: child.swarmName || '',
        agentTypeName: child.agentTypeName || '',
        requestedModel: child.requestedModel || 'inherit',
        spawnedAtMs: child.spawnedAtMs || childEntry?.firstStepAtMs || 0,
        hasParentDoneSignal: Boolean(child.hasParentDoneSignal),
        workflowCompleted: Boolean(child.workflowCompleted),
        isKilled: false,
        entry: childEntry,
      };

      nodes.push(node);
      descendantIds.push(diskId);

      if (nextDepth < MAX_DEPTH && childEntry) {
        queue.push({ id: child.id, depth: nextDepth, entry: childEntry });
      }
    }
  }

  for (const node of nodes) {
    if (node.source === 'swarm') {
      const sName = String(node.swarmName || node.role || '').trim().toLowerCase();
      if (sName && allKilledSwarmNames.has(sName)) {
        node.isKilled = true;
      }
    }
  }

  return {
    rootId,
    nodes,
    descendantIds,
    killedSwarmNames: Array.from(allKilledSwarmNames),
    maxDepthReached,
  };
}
