import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { handlePostInvocation } from '../hooks/post-invocation.mjs';
import { handlePreInvocation } from '../hooks/pre-invocation.mjs';
import { handlePreToolUse } from '../hooks/pre-tool-guard.mjs';
import { handleSessionStart } from '../hooks/session-start.mjs';
import { handleJsonRpcMessage } from '../src/mcp-server.mjs';
import {
  extractNewConversationId,
  resolveTargetProjectId,
} from '../src/handoffs/project-resolver.mjs';
import {
  buildHandoffRestorePrompt,
  listProjectHandoffs,
  parseHandoffHeader,
  registerPendingHandoffChecked,
} from '../src/handoffs/relay.mjs';
import {
  claimPendingHandoffForLaunch,
  getActivePendingHandoff,
  getSessionState,
  markPendingHandoffLaunchingByUi,
  releasePendingHandoffLaunch,
  updateSessionState,
} from '../src/state/sessions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSampleHandoffContent(title = 'Implement macOS auto-handoff') {
  return [
    `# ${title}`,
    '',
    '**Date:** 2026-12-06',
    '**Status:** IN PROGRESS',
    '**Chain:** `cockpit-macos` seq `2`',
    '**Parent:** `HANDOFF_cockpit-macos_init_2026-12-05.md`',
    '**Prior chain:** `HANDOFF_cockpit-macos_init_2026-12-05.md` > this',
    '',
    '## The Goal',
    'Enable one-click auto-handoff on macOS without a Windows Russifier.',
    '',
    '## Where We Are',
    '- Implemented relay, resolver, MCP server, hooks, and English sidecar UI.',
    '',
    '## Where We\'re Going',
    '1. Verify end-to-end launch in a live Antigravity workspace.',
    '',
    '## Quick Start',
    '- **Must-read (≤3):** `/Users/demo/.gemini/config/plugins/antigravity-ru-cockpit/sidecars/cockpit/main.mjs`',
    '- **Verify first:** `node --test tests/handoff-macos.test.mjs`',
    '- **Next action:** Click Handoff Now in the Session Cockpit side panel.',
    '',
  ].join('\n');
}

describe('Session Cockpit macOS Auto-Handoff', () => {
  it('parseHandoffHeader & buildHandoffRestorePrompt match handoffnew format', () => {
    const content = makeSampleHandoffContent();
    const meta = parseHandoffHeader(content, 'HANDOFF_cockpit-macos_relay_2026-12-06.md');
    assert.equal(meta.title, 'Implement macOS auto-handoff');
    assert.equal(meta.status, 'IN PROGRESS');
    assert.equal(meta.date, '2026-12-06');
    assert.equal(meta.chainTag, 'cockpit-macos');
    assert.equal(meta.seq, 2);

    const prompt = buildHandoffRestorePrompt('/Users/test/proj/plans/handoffs/HANDOFF_cockpit-macos_relay_2026-12-06.md', {
      chainTag: meta.chainTag,
      seq: meta.seq,
    });
    assert.match(prompt, /Read `\/Users\/test\/proj\/plans\/handoffs\/HANDOFF_cockpit-macos_relay_2026-12-06\.md` \(seq 2, cockpit-macos\) and continue from "Where We're Going"\./);
    assert.match(prompt, /Summarize in 5-8 lines/);
    assert.match(prompt, /Read ONLY the "Must-read" files from Quick Start/);
    assert.match(prompt, /Then wait for my go-ahead\./);
  });

  it('MCP server (src/mcp-server.mjs) runs over stdio, validates file size, and registers handoff', () => {
    const tmp = makeTempDir('cockpit-mcp-');
    try {
      const dataDir = path.join(tmp, 'data');
      const projDir = path.join(tmp, 'my-project');
      const handoffDir = path.join(projDir, 'plans', 'handoffs');
      fs.mkdirSync(handoffDir, { recursive: true });

      const tinyFile = path.join(handoffDir, 'HANDOFF_tiny.md');
      fs.writeFileSync(tinyFile, '# too short\n', 'utf8');

      const goodFile = path.join(handoffDir, 'HANDOFF_cockpit-macos_relay_2026-12-06.md');
      fs.writeFileSync(goodFile, makeSampleHandoffContent(), 'utf8');

      const requests = [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'cockpit_register_handoff', arguments: { handoffPath: tinyFile } },
        },
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'cockpit_register_handoff',
            arguments: { handoffPath: goodFile, projectRoot: projDir, sourceConversationId: 'conv-src-1' },
          },
        },
      ];

      const proc = spawnSync(
        process.execPath,
        [path.join(PLUGIN_ROOT, 'src', 'mcp-server.mjs'), `--data-dir=${dataDir}`],
        {
          input: `${requests.map((r) => JSON.stringify(r)).join('\n')}\n`,
          encoding: 'utf8',
          timeout: 5000,
        },
      );
      assert.equal(proc.status, 0, proc.stderr);

      const responses = proc.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(responses.length, 4);
      assert.equal(responses[0].result.serverInfo.name, 'antigravity-cockpit-handoff');
      assert.equal(responses[1].result.tools[0].name, 'cockpit_register_handoff');
      assert.equal(responses[2].result.isError, true);
      assert.equal(responses[3].result.isError, undefined);

      const pending = getActivePendingHandoff(dataDir, projDir);
      assert.ok(pending, 'Pending handoff should be registered');
      assert.equal(pending.chainTag, 'cockpit-macos');
      assert.equal(pending.seq, 2);
      assert.equal(pending.sourceConversationId, 'conv-src-1');

      const list = listProjectHandoffs(projDir);
      assert.equal(list.length, 1);
      assert.equal(list[0].title, 'Implement macOS auto-handoff');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resolveTargetProjectId handles gitFolder & plain folderUri, rejects sidecar and outside-of-project', async () => {
    const tmp = makeTempDir('cockpit-proj-');
    try {
      const projectsDir = path.join(tmp, 'projects');
      const repoA = path.join(tmp, 'WorkspaceA');
      const repoB = path.join(tmp, 'WorkspaceB');
      const handoffFile = path.join(repoB, 'plans', 'handoffs', 'HANDOFF_test_2026-12-06.md');
      fs.mkdirSync(projectsDir, { recursive: true });
      fs.mkdirSync(repoA, { recursive: true });
      fs.mkdirSync(path.dirname(handoffFile), { recursive: true });
      fs.writeFileSync(handoffFile, makeSampleHandoffContent(), 'utf8');

      fs.writeFileSync(
        path.join(projectsDir, 'sidecar-1.json'),
        JSON.stringify({
          id: 'sidecar-1',
          name: 'antigravity-ru-cockpit/cockpit',
          projectResources: {},
          sidecar: { sidecarId: 'antigravity-ru-cockpit/cockpit' },
        }),
      );
      fs.writeFileSync(
        path.join(projectsDir, 'proj-a.json'),
        JSON.stringify({
          id: 'proj-a',
          name: 'WorkspaceA',
          projectResources: {
            resources: [{ gitFolder: { folderUri: pathToFileURL(repoA).href, defaultBranch: 'main' } }],
          },
        }),
      );
      fs.writeFileSync(
        path.join(projectsDir, 'proj-b.json'),
        JSON.stringify({
          id: 'proj-b',
          name: 'WorkspaceB',
          projectResources: {
            resources: [{ folderUri: pathToFileURL(repoB).href }],
          },
        }),
      );

      // 1. Metadata returns sidecar-1 -> rejected, resolved via handoffPath -> proj-b
      const res1 = await resolveTargetProjectId({
        sourceConversationId: 'conv-1',
        handoffPath: handoffFile,
        projectsDir,
        getConversationMetadata: () => ({
          response: { conversationMetadata: { metadata: { projectId: 'sidecar-1' } } },
        }),
      });
      assert.equal(res1, 'proj-b');

      // 2. Metadata returns outside-of-project -> resolved via workspaceUris -> proj-a
      const res2 = await resolveTargetProjectId({
        sourceConversationId: 'conv-2',
        workspaceUris: [pathToFileURL(repoA).href],
        projectsDir,
        getConversationMetadata: () => ({
          response: { conversationMetadata: { metadata: { projectId: 'outside-of-project' } } },
        }),
      });
      assert.equal(res2, 'proj-a');

      // 3. No matching paths + outside-of-project -> returns empty string (never pseudo-ID)
      const res3 = await resolveTargetProjectId({
        sourceConversationId: 'conv-3',
        projectsDir,
        getConversationMetadata: () => ({
          response: { conversationMetadata: { metadata: { projectId: 'outside-of-project' } } },
        }),
      });
      assert.equal(res3, '');

      assert.equal(
        extractNewConversationId({ response: { newConversation: { conversationId: 'conv-new-1' } } }),
        'conv-new-1',
      );
      assert.equal(
        extractNewConversationId({ response: { new_conversation: { conversation_id: 'conv-new-2' } } }),
        'conv-new-2',
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('SessionStart hook picks up fallback relay once, skips duplicate when UI launched < 15s ago, isolates projects', () => {
    const tmp = makeTempDir('cockpit-ss-');
    try {
      const dataDir = path.join(tmp, 'data');
      const projA = path.join(tmp, 'ProjA');
      const projB = path.join(tmp, 'ProjB');
      fs.mkdirSync(path.join(projA, 'plans', 'handoffs'), { recursive: true });
      fs.mkdirSync(projB, { recursive: true });

      const handoffFile = path.join(projA, 'plans', 'handoffs', 'HANDOFF_cockpit-macos_test_2026-12-06.md');
      fs.writeFileSync(handoffFile, makeSampleHandoffContent(), 'utf8');

      const reg = registerPendingHandoffChecked(dataDir, {
        handoffPath: handoffFile,
        projectRoot: projA,
        sourceConversationId: 'conv-old',
      });
      assert.equal(reg.ok, true);

      // Другой проект не должен захватить эстафету
      const otherOut = handleSessionStart(
        { conversationId: 'conv-b', workspacePaths: [projB] },
        { dataDir },
      );
      assert.deepEqual(otherOut, {});

      // Исходная сессия не должна захватить свою же эстафету
      const sameOut = handleSessionStart(
        { conversationId: 'conv-old', workspacePaths: [projA] },
        { dataDir },
      );
      assert.deepEqual(sameOut, {});

      // Новая сессия в ProjA захватывает эстафету (без metadata — обход паники ScrubInternalFields)
      const newOut = handleSessionStart(
        { conversationId: 'conv-new', workspacePaths: [projA] },
        { dataDir },
      );
      assert.equal(newOut.injectSteps.length, 1);
      assert.equal(newOut.injectSteps[0].systemMessage.metadata, undefined);
      assert.match(newOut.injectSteps[0].systemMessage.systemMessage, /PENDING PROJECT HANDOFF DETECTED/);
      assert.match(newOut.injectSteps[0].systemMessage.systemMessage, /seq 2, cockpit-macos/);

      // Повторное открытие в ProjA уже не получает дубль
      const secondOut = handleSessionStart(
        { conversationId: 'conv-new-2', workspacePaths: [projA] },
        { dataDir },
      );
      assert.deepEqual(secondOut, {});

      // Проверка защиты от дубля при запуске через UI (launchingByUiAtMs < 15s)
      const handoffFile2 = path.join(projA, 'plans', 'handoffs', 'HANDOFF_cockpit-macos_test2_2026-12-06.md');
      fs.writeFileSync(handoffFile2, makeSampleHandoffContent('Second handoff'), 'utf8');
      const reg2 = registerPendingHandoffChecked(dataDir, {
        handoffPath: handoffFile2,
        projectRoot: projA,
        sourceConversationId: 'conv-old-2',
      });
      markPendingHandoffLaunchingByUi(dataDir, reg2.item.id);

      const uiLaunchedOut = handleSessionStart(
        { conversationId: 'conv-from-ui', workspacePaths: [projA] },
        { dataDir },
      );
      assert.deepEqual(uiLaunchedOut, {}); // skipInject сработал
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('PreToolUse, PostInvocation (interrupt + auto-detect fallback + threshold), and PreInvocation duplicate suppressor work', () => {
    const tmp = makeTempDir('cockpit-hooks-');
    try {
      const dataDir = path.join(tmp, 'data');
      const brainDir = path.join(tmp, 'brain');
      const convId = 'conv-active-1';
      const projDir = path.join(tmp, 'MyApp');
      const handoffDir = path.join(projDir, 'plans', 'handoffs');
      fs.mkdirSync(handoffDir, { recursive: true });

      const logDir = path.join(brainDir, convId, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const transcriptPath = path.join(logDir, 'transcript.jsonl');

      const stepUser = {
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        user_input: 'Keep working',
        created_at: new Date().toISOString(),
      };
      const stepPlanner = {
        type: 'PLANNER_RESPONSE',
        usage: { input_tokens: 380_000, output_tokens: 2000 },
        model: 'gemini-4-neon-high',
        created_at: new Date().toISOString(),
      };
      fs.writeFileSync(transcriptPath, `${JSON.stringify(stepUser)}\n${JSON.stringify(stepPlanner)}\n`, 'utf8');

      // 1. В норме PreToolUse пропускает субагентов (поле decision: 'allow' обязательно по контракту PreToolUse)
      assert.deepEqual(handlePreToolUse({ conversationId: convId }, { dataDir }), { decision: 'allow' });
      assert.deepEqual(handlePreToolUse({}, { dataDir }), { decision: 'allow' });

      // 2. При нажатии кнопки Handoff Now PreToolUse блокирует субагентов, а PostInvocation впрыскивает экстренную остановку
      const nowMs = Date.now();
      updateSessionState(dataDir, convId, { handoffInterruptAtMs: nowMs, workspacePath: projDir });

      const deny = handlePreToolUse({ conversationId: convId }, { dataDir, nowMs });
      assert.equal(deny.decision, 'deny');

      const postInterrupt = handlePostInvocation(
        { conversationId: convId, transcriptPath, workspacePaths: [projDir], lastUserInput: 'Keep working' },
        { dataDir, brainDir, nowMs },
      );
      assert.equal(postInterrupt.injectSteps?.length, 1);
      assert.equal(postInterrupt.injectSteps[0].systemMessage.metadata, undefined);
      assert.match(postInterrupt.injectSteps[0].systemMessage.systemMessage, /EMERGENCY STOP FROM COCKPIT HANDOFF BUTTON/);

      // 3. Страховочный авто-регистратор: агент записал HANDOFF_*.md, но не вызвал MCP
      const fallbackHandoff = path.join(handoffDir, 'HANDOFF_cockpit-macos_fallback_2026-12-06.md');
      fs.writeFileSync(fallbackHandoff, makeSampleHandoffContent('Fallback auto-detected'), 'utf8');
      fs.appendFileSync(
        transcriptPath,
        `${JSON.stringify({ type: 'TOOL_CALL', tool: 'write_file', args: { Path: fallbackHandoff } })}\n`,
        'utf8',
      );

      handlePostInvocation(
        { conversationId: convId, transcriptPath, workspacePaths: [projDir], lastUserInput: 'STOP CURRENT WORK' },
        { dataDir, brainDir, nowMs: nowMs + 1000 },
      );

      const autoRegistered = getActivePendingHandoff(dataDir, projDir);
      assert.ok(autoRegistered, 'PostInvocation fallback should auto-register written handoff');
      assert.equal(autoRegistered.handoffPath, fs.realpathSync(fallbackHandoff));

      // 4. После завершения эстафеты PreInvocation гасит запоздавшее сообщение кнопки за 0 токенов
      const stateAfter = getSessionState(dataDir, convId);
      assert.ok(stateAfter.handoffCompletedAtMs > 0);
      const suppressed = handlePreInvocation(
        { conversationId: convId, lastUserInput: 'STOP CURRENT WORK. Immediately stop...' },
        { dataDir, nowMs: nowMs + 5000 },
      );
      assert.equal(suppressed.terminationBehavior, 'terminate');
      assert.equal(suppressed.injectSteps?.[0]?.systemMessage?.metadata, undefined);

      // 5. Проверка порога 70% и авто-откладывания (+10% -> 80%) в отдельной беседе
      const convId2 = 'conv-threshold-1';
      const logDir2 = path.join(brainDir, convId2, '.system_generated', 'logs');
      fs.mkdirSync(logDir2, { recursive: true });
      const tp2 = path.join(logDir2, 'transcript.jsonl');
      fs.writeFileSync(
        tp2,
        `${JSON.stringify(stepUser)}\n${JSON.stringify({
          type: 'PLANNER_RESPONSE',
          usage: { input_tokens: 370_000, output_tokens: 2000 },
          model: 'gemini-4-neon-high',
          created_at: new Date().toISOString(),
        })}\n`,
        'utf8',
      );
      const thOut = handlePostInvocation(
        { conversationId: convId2, transcriptPath: tp2, workspacePaths: [projDir], lastUserInput: 'Keep going' },
        { dataDir, brainDir, nowMs },
      );
      assert.equal(thOut.injectSteps?.length, 1);
      assert.equal(thOut.injectSteps[0].systemMessage.metadata, undefined);
      assert.match(thOut.injectSteps[0].systemMessage.systemMessage, /SESSION CONTEXT THRESHOLD REACHED/);

      // Следующая обычная реплика без слов хэндоффа сдвигает порог с 70% до 80%
      const snoozeOut = handlePostInvocation(
        { conversationId: convId2, transcriptPath: tp2, workspacePaths: [projDir], lastUserInput: 'Fix the CSS next' },
        { dataDir, brainDir, nowMs: nowMs + 2000 },
      );
      assert.deepEqual(snoozeOut, {});
      assert.equal(getSessionState(dataDir, convId2).effectiveThresholdPct, 80);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('atomic launch claim prevents duplicate new conversations when multiple panels race, and auto-detects sourceConversationId', () => {
    const tmp = makeTempDir('cockpit-race-');
    try {
      const dataDir = path.join(tmp, 'data');
      const projDir = path.join(tmp, 'ProjectX');
      const handoffDir = path.join(projDir, 'plans', 'handoffs');
      fs.mkdirSync(handoffDir, { recursive: true });
      const handoffFile = path.join(handoffDir, 'HANDOFF_race-test_demo_2026-12-07.md');
      fs.writeFileSync(handoffFile, makeSampleHandoffContent('Race test'), 'utf8');

      // Исходная вкладка нажала Handoff Now (записан handoffInterruptAtMs)
      const nowMs = Date.now();
      updateSessionState(dataDir, 'conv-source-1', {
        workspacePath: projDir,
        handoffInterruptAtMs: nowMs,
      });

      // MCP-вызов пришёл без sourceConversationId — должен сам определить conv-source-1 и погасить прерывание
      const reg = registerPendingHandoffChecked(dataDir, {
        handoffPath: handoffFile,
        projectRoot: projDir,
      });
      assert.equal(reg.ok, true);
      assert.equal(reg.item.sourceConversationId, 'conv-source-1');
      assert.equal(getSessionState(dataDir, 'conv-source-1').handoffInterruptAtMs, 0);

      // Две панели Cockpit одновременно пытаются запустить новую сессию: выигрывает ровно одна
      const claim1 = claimPendingHandoffForLaunch(dataDir, { handoffId: reg.item.id, nowMs });
      const claim2 = claimPendingHandoffForLaunch(dataDir, { handoffId: reg.item.id, nowMs: nowMs + 50 });
      const claimByPath = claimPendingHandoffForLaunch(dataDir, { handoffPath: handoffFile, nowMs: nowMs + 100 });
      assert.equal(claim1.claimed, true);
      assert.equal(claim2.claimed, false);
      assert.equal(claim2.reason, 'already_launching');
      assert.equal(claimByPath.claimed, false);
      assert.equal(claimByPath.reason, 'already_launching');

      // При сбое запуска release освобождает блокировку для повтора
      releasePendingHandoffLaunch(dataDir, reg.item.id);
      const claimRetry = claimPendingHandoffForLaunch(dataDir, { handoffId: reg.item.id, nowMs: nowMs + 200 });
      assert.equal(claimRetry.claimed, true);

      // После успешного создания чата повторный захват навсегда запрещён
      markPendingHandoffLaunchingByUi(dataDir, reg.item.id, 'conv-created-99');
      const claimAfterDone = claimPendingHandoffForLaunch(dataDir, { handoffId: reg.item.id, nowMs: nowMs + 999_999 });
      assert.equal(claimAfterDone.claimed, false);
      assert.equal(claimAfterDone.reason, 'already_consumed');
      assert.equal(claimAfterDone.item?.launchedConversationId, 'conv-created-99');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('all JSON manifests are valid and no Windows-only commands remain', () => {
    const jsonFiles = ['plugin.json', 'hooks.json', 'mcp_config.json', 'sidecars/cockpit/sidecar.json'];
    for (const rel of jsonFiles) {
      const full = path.join(PLUGIN_ROOT, rel);
      assert.doesNotThrow(() => JSON.parse(fs.readFileSync(full, 'utf8')), `Invalid JSON: ${rel}`);
    }

    const sidecarJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'sidecars/cockpit/sidecar.json'), 'utf8'));
    assert.equal(sidecarJson.agent_permissions.allows_user_interactions, true);

    const pluginJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    const mcpJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'mcp_config.json'), 'utf8'));
    const toolsList = handleJsonRpcMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    for (const serverKey of Object.keys(mcpJson.mcpServers || {})) {
      for (const tool of toolsList.result.tools) {
        const fullName = `mcp_${pluginJson.name}_${serverKey}_${tool.name}`;
        assert.match(
          fullName,
          /^[a-zA-Z0-9_-]{1,64}$/,
          `Full MCP tool name exceeds Antigravity 64-char limit (${fullName.length}): ${fullName}`,
        );
      }
    }

    const checkFiles = [
      'src/state/atomic-json.mjs',
      'src/state/settings.mjs',
      'src/state/sessions.mjs',
      'src/state/clipboard.mjs',
      'src/handoffs/relay.mjs',
      'src/handoffs/project-resolver.mjs',
      'src/mcp-server.mjs',
      'hooks/session-start.mjs',
      'hooks/pre-invocation.mjs',
      'hooks/post-invocation.mjs',
      'hooks/pre-tool-guard.mjs',
      'sidecars/cockpit/main.mjs',
      'sidecars/cockpit/app.html',
    ];
    for (const rel of checkFiles) {
      const text = fs.readFileSync(path.join(PLUGIN_ROOT, rel), 'utf8');
      assert.equal(/powershell\.exe/i.test(text), false, `Found powershell.exe in ${rel}`);
      assert.equal(/[A-Za-z]:\\Users\\/i.test(text), false, `Found Windows path in ${rel}`);
      if (rel.startsWith('hooks/')) {
        assert.equal(
          /\buser_markdown\s*:/.test(text),
          false,
          `Hook ${rel} must not emit systemMessage.metadata.user_markdown (triggers Antigravity ScrubInternalFields panic)`,
        );
      }
      if (rel.endsWith('.mjs')) {
        execFileSync(process.execPath, ['--check', path.join(PLUGIN_ROOT, rel)], { encoding: 'utf8' });
      }
    }
  });
});
