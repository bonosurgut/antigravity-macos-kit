import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatBytes, validateSafeUserPath } from '../src/path-guard.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

describe('finder-reveal MCP App plugin', () => {
  it('formatBytes formats bytes, KB and MB cleanly', () => {
    assert.equal(formatBytes(512), '512 Б');
    assert.equal(formatBytes(2048), '2 КБ');
    assert.equal(formatBytes(39626), '38.7 КБ');
    assert.equal(formatBytes(2 * 1024 * 1024), '2 МБ');
  });

  it('validateSafeUserPath allows existing files inside homeDir and blocks outside / symlink escape / executables', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'finder-reveal-test-'));
    try {
      const fakeHome = path.join(tmpRoot, 'home');
      const outside = path.join(tmpRoot, 'outside');
      fs.mkdirSync(fakeHome, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });

      const docFile = path.join(fakeHome, 'report.docx');
      fs.writeFileSync(docFile, 'hello world');
      const shFile = path.join(fakeHome, 'script.sh');
      fs.writeFileSync(shFile, '#!/bin/sh\necho hi\n');
      const secretOutside = path.join(outside, 'secret.txt');
      fs.writeFileSync(secretOutside, 'nope');
      const escapeLink = path.join(fakeHome, 'escape.txt');
      fs.symlinkSync(secretOutside, escapeLink);

      const okDoc = validateSafeUserPath(docFile, { homeDir: fakeHome });
      assert.equal(okDoc.ok, true);
      assert.equal(okDoc.name, 'report.docx');
      assert.equal(okDoc.canOpen, true);
      assert.equal(okDoc.shortDir, '~');

      const okSh = validateSafeUserPath(shFile, { homeDir: fakeHome });
      assert.equal(okSh.ok, true);
      assert.equal(okSh.canOpen, false); // executable cannot be opened directly

      const badOutside = validateSafeUserPath(secretOutside, { homeDir: fakeHome });
      assert.equal(badOutside.ok, false);

      const badSymlink = validateSafeUserPath(escapeLink, { homeDir: fakeHome });
      assert.equal(badSymlink.ok, false);

      const badMissing = validateSafeUserPath(path.join(fakeHome, 'nope.docx'), { homeDir: fakeHome });
      assert.equal(badMissing.ok, false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('MCP stdio server lists tools within 64-char limit, serves ui:// resource, and executes show_file_card', () => {
    const pluginJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    const mcpJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'mcp_config.json'), 'utf8'));
    const serverKey = Object.keys(mcpJson.mcpServers)[0];
    const existingFile = path.join(PLUGIN_ROOT, 'plugin.json');

    const messages = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'ui://finder-reveal/card.html' } },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'show_file_card', arguments: { path: existingFile, label: 'Test plugin.json' } },
      },
    ];

    const res = spawnSync(process.execPath, [path.join(PLUGIN_ROOT, 'src', 'server.mjs')], {
      input: `${messages.map((m) => JSON.stringify(m)).join('\n')}\n`,
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);

    const responses = res.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    const byId = new Map(responses.map((r) => [r.id, r]));
    const tools = byId.get(2)?.result?.tools || [];
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['open_file', 'reveal_in_finder', 'show_file_card']);

    for (const tool of tools) {
      const fullName = `mcp_${pluginJson.name}_${serverKey}_${tool.name}`;
      assert.match(fullName, /^[a-zA-Z0-9_-]{1,64}$/, `Tool name too long (${fullName.length}): ${fullName}`);
    }

    const showTool = tools.find((t) => t.name === 'show_file_card');
    assert.equal(showTool._meta?.ui?.resourceUri, 'ui://finder-reveal/card.html');
    const revealTool = tools.find((t) => t.name === 'reveal_in_finder');
    assert.deepEqual(revealTool._meta?.ui?.visibility, ['app']);

    const resource = byId.get(3)?.result?.contents?.[0];
    assert.equal(resource?.mimeType, 'text/html;profile=mcp-app');
    assert.ok(resource?.text?.includes('<!doctype html>'));

    const callRes = byId.get(4)?.result;
    assert.equal(callRes?.isError, undefined);
    assert.equal(callRes?.structuredContent?.ok, true);
    assert.equal(callRes?.structuredContent?.label, 'Test plugin.json');
    assert.equal(callRes?.structuredContent?.path, fs.realpathSync(existingFile));
  });
});
