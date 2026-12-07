import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { resolveDataDir } from './state/atomic-json.mjs';
import { registerPendingHandoffChecked } from './handoffs/relay.mjs';

const SERVER_INFO = {
  name: 'antigravity-cockpit-handoff',
  version: '0.3.0',
};

const TOOLS = [
  {
    name: 'cockpit_register_handoff',
    description:
      'Register a completed handoff markdown file so Session Cockpit automatically opens a fresh session in the same project workspace and passes the restore prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        handoffPath: {
          type: 'string',
          description: 'Absolute POSIX path to the written handoff .md file.',
        },
        projectRoot: {
          type: 'string',
          description: 'Absolute path to the project root folder (optional if inferable from handoffPath).',
        },
        title: {
          type: 'string',
          description: 'Short title for the new conversation (optional; parsed from the file if omitted).',
        },
        chainTag: {
          type: 'string',
          description: 'Handoff chain tag (optional; parsed from the file if omitted).',
        },
        seq: {
          type: 'integer',
          description: 'Sequence number in the chain (optional; parsed from the file if omitted).',
        },
        sourceConversationId: {
          type: 'string',
          description: 'Current conversation ID (optional; defaults to ANTIGRAVITY_CONVERSATION_ID).',
        },
      },
      required: ['handoffPath'],
    },
  },
];

export function handleJsonRpcMessage(msg, { dataDir, env = process.env } = {}) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;

  // Уведомления без id не требуют ответа
  if (id === undefined || id === null) {
    return null;
  }

  if (method === 'initialize') {
    const requestedVersion = String(params?.protocolVersion || '2024-11-05');
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: requestedVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: TOOLS },
    };
  }

  if (method === 'tools/call') {
    const toolName = String(params?.name || '');
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};

    if (toolName !== 'cockpit_register_handoff') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
        },
      };
    }

    const sourceConversationId = String(
      args.sourceConversationId || env.ANTIGRAVITY_CONVERSATION_ID || '',
    ).trim();

    const res = registerPendingHandoffChecked(dataDir, {
      handoffPath: args.handoffPath,
      projectRoot: args.projectRoot,
      title: args.title,
      chainTag: args.chainTag,
      seq: args.seq,
      sourceConversationId,
    });

    if (!res.ok) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(res) }],
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              handoffId: res.item.id,
              handoffPath: res.item.handoffPath,
              projectRoot: res.item.projectRoot,
              title: res.item.title,
              chainTag: res.item.chainTag,
              seq: res.item.seq,
              message:
                'Handoff registered. Session Cockpit will automatically launch a fresh session in this project workspace. Stop working in the current session.',
            }),
          },
        ],
      },
    };
  }

  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32601,
      message: `Method not found: ${String(method || '')}`,
    },
  };
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  const dataDir = resolveDataDir(process.argv, process.env);
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    try {
      const response = handleJsonRpcMessage(parsed, { dataDir, env: process.env });
      if (response) {
        process.stdout.write(`${JSON.stringify(response)}\n`);
      }
    } catch (err) {
      if (parsed?.id !== undefined && parsed?.id !== null) {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32603, message: err?.message || String(err) },
          })}\n`,
        );
      }
    }
  });
}
