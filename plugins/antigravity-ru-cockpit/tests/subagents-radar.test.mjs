import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { parseModelAndEffort } from '../src/subagents/models.mjs';
import { buildSubagentsRadar } from '../src/subagents/radar.mjs';
import { TranscriptReader } from '../src/telemetry/reader.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeTranscript(brainDir, convId, lines) {
  const dir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(fp, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  return fp;
}

describe('Subagents Radar (models, active/done grouping, statuses)', () => {
  it('parseModelAndEffort formats model families and effort levels in English', () => {
    const h = parseModelAndEffort('gemini-4-hydrogen-high', 'flash', 'research');
    assert.equal(h.displayModel, 'Gemini 4 Hydrogen (High)');
    assert.equal(h.tier, 'coder');

    const n = parseModelAndEffort('gemini-4-neon-xhigh');
    assert.equal(n.displayModel, 'Gemini 4 Neon (XHigh)');

    const c = parseModelAndEffort('claude-opus-5.5-high');
    assert.equal(c.displayModel, 'Claude Opus 5.5 (High)');
    assert.equal(c.tier, 'flagship');

    const b = parseModelAndEffort('', 'flash', 'browser');
    assert.equal(b.isBrowser, true);
    assert.equal(b.displayModel, 'Flash');
  });

  it('buildSubagentsRadar discovers active & done subagents and groups them by model', () => {
    const tmp = makeTempDir('cockpit-sub-');
    try {
      const brainDir = path.join(tmp, 'brain');
      const nowMs = Date.now();
      const rootId = '11111111-1111-4111-8111-111111111111';
      const subDone1 = '22222222-2222-4222-8222-222222222222';
      const subDone2 = '33333333-3333-4333-8333-333333333333';
      const subRun = '44444444-4444-4444-8444-444444444444';

      writeTranscript(brainDir, rootId, [
        {
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          user_input: 'Analyze repo and run checks',
          created_at: new Date(nowMs - 60_000).toISOString(),
        },
        {
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          usage: { input_tokens: 15_000, output_tokens: 400 },
          tool_calls: [
            { name: 'invoke_subagent', args: { Role: 'Code Inspector', TypeName: 'research', Model: 'flash' } },
            { name: 'invoke_subagent', args: { Role: 'Spec Reviewer', TypeName: 'self', Model: 'pro' } },
            { name: 'invoke_subagent', args: { Role: 'Browser Agent', TypeName: 'browser', Model: 'flash' } },
          ],
          created_at: new Date(nowMs - 55_000).toISOString(),
        },
        {
          type: 'TOOL_RESULT',
          status: 'DONE',
          content: `{"conversationId":"${subDone1}"}`,
          created_at: new Date(nowMs - 54_000).toISOString(),
        },
        {
          type: 'TOOL_RESULT',
          status: 'DONE',
          content: `{"conversationId":"${subDone2}"}`,
          created_at: new Date(nowMs - 54_000).toISOString(),
        },
        {
          type: 'TOOL_RESULT',
          status: 'DONE',
          content: `{"conversationId":"${subRun}"}`,
          created_at: new Date(nowMs - 54_000).toISOString(),
        },
        {
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `[Message] sender=${subDone1} content=Analysis finished.`,
          created_at: new Date(nowMs - 30_000).toISOString(),
        },
        {
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `[Message] sender=${subDone2} content=Review completed.`,
          created_at: new Date(nowMs - 25_000).toISOString(),
        },
      ]);

      writeTranscript(brainDir, subDone1, [
        {
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-hydrogen-high',
          usage: { input_tokens: 20_000, output_tokens: 1000 },
          created_at: new Date(nowMs - 40_000).toISOString(),
        },
      ]);

      writeTranscript(brainDir, subDone2, [
        {
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-neon-high',
          usage: { input_tokens: 35_000, output_tokens: 1500 },
          created_at: new Date(nowMs - 35_000).toISOString(),
        },
      ]);

      writeTranscript(brainDir, subRun, [
        {
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-hydrogen-high',
          status: 'RUNNING',
          usage: { input_tokens: 12_000, output_tokens: 300 },
          tool_calls: [{ name: 'browser_click', args: {} }],
          created_at: new Date(nowMs - 5_000).toISOString(),
        },
      ]);

      const reader = new TranscriptReader();
      const radar = buildSubagentsRadar({
        brainDir,
        rootConversationId: rootId,
        reader,
        nowMs,
      });

      assert.equal(radar.summary.total, 3);
      assert.equal(radar.summary.running, 1);
      assert.equal(radar.summary.done, 2);
      assert.equal(radar.summary.error, 0);

      // Running subagent comes first
      assert.equal(radar.items[0].role, 'Browser Agent');
      assert.equal(radar.items[0].status, 'running');
      assert.equal(radar.items[0].displayModel, 'Gemini 4 Hydrogen (High)');

      // Active breakdown by model
      assert.deepEqual(radar.activeByModel, [{ model: 'Gemini 4 Hydrogen (High)', count: 1 }]);

      // Done breakdown by model
      assert.deepEqual(radar.doneByModel, [
        { model: 'Gemini 4 Hydrogen (High)', count: 1 },
        { model: 'Gemini 4 Neon (High)', count: 1 },
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
