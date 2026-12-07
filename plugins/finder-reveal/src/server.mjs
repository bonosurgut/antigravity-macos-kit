import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { validateSafeUserPath } from './path-guard.mjs';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const APP_RESOURCE_URI = 'ui://finder-reveal/card.html';

const INLINE_CARD_META = {
  ui: { resourceUri: APP_RESOURCE_URI },
};

const APP_ONLY_META = {
  ui: { visibility: ['app'] },
};

function resolveCardHtmlPath(options = {}) {
  if (options.cardHtmlPath) return path.resolve(options.cardHtmlPath);
  if (process.env.FINDER_REVEAL_HTML && process.env.FINDER_REVEAL_HTML.trim()) {
    return path.resolve(process.env.FINDER_REVEAL_HTML.trim());
  }
  return path.resolve(__dirname, '..', 'ui', 'dist', 'card.html');
}

function loadCardHtml(htmlPath) {
  if (fs.existsSync(htmlPath)) {
    return fs.readFileSync(htmlPath, 'utf8');
  }
  return '<!doctype html><html><body style="font-family:system-ui;padding:12px;">Card UI not built. Run npm run build:ui.</body></html>';
}

async function defaultRunOpen(args) {
  await execFileAsync('/usr/bin/open', args, { timeout: 10_000 });
}

export function createFinderRevealServer(options = {}) {
  const cardHtmlPath = resolveCardHtmlPath(options);
  const runOpen = options.runOpen || defaultRunOpen;
  const pathOptions = options.homeDir ? { homeDir: options.homeDir } : {};

  const server = new McpServer({
    name: 'finder-reveal',
    version: '1.0.0',
  });

  server.registerResource(
    'Finder Reveal Card',
    APP_RESOURCE_URI,
    {
      title: 'Finder Reveal Card',
      description: 'Compact inline artifact card with Reveal in Finder button.',
      mimeType: RESOURCE_MIME_TYPE,
    },
    async () => ({
      contents: [
        {
          uri: APP_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: loadCardHtml(cardHtmlPath),
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    }),
  );

  server.registerTool(
    'show_file_card',
    {
      title: 'Показать карточку файла с кнопкой Finder',
      description:
        'Render a compact inline card in chat for a generated artifact or file with one-click "Reveal in Finder", "Open", and "Copy path" buttons.',
      inputSchema: {
        path: z.string().describe('Absolute POSIX path to the file or folder inside the user home directory.'),
        label: z.string().optional().describe('Optional short title shown instead of the raw filename.'),
      },
      _meta: INLINE_CARD_META,
    },
    async (args = {}) => {
      const check = validateSafeUserPath(args.path, pathOptions);
      if (!check.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: check.error }],
          structuredContent: { ok: false, error: check.error, path: String(args.path || '') },
        };
      }
      const displayLabel = String(args.label || '').trim() || check.name;
      const payload = {
        ...check,
        label: displayLabel,
      };
      return {
        content: [
          {
            type: 'text',
            text: `Artifact card ready: ${displayLabel} (${check.path}, ${check.sizeText})`,
          },
        ],
        structuredContent: payload,
      };
    },
  );

  server.registerTool(
    'reveal_in_finder',
    {
      title: 'Показать в Finder',
      description: 'Reveal a validated local file or folder in macOS Finder (open -R).',
      inputSchema: {
        path: z.string().describe('Absolute path to reveal in Finder.'),
      },
      _meta: APP_ONLY_META,
    },
    async (args = {}) => {
      const check = validateSafeUserPath(args.path, pathOptions);
      if (!check.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: check.error }],
          structuredContent: { ok: false, error: check.error },
        };
      }
      try {
        await runOpen(['-R', check.path]);
        return {
          content: [{ type: 'text', text: `Revealed in Finder: ${check.path}` }],
          structuredContent: { ok: true, path: check.path },
        };
      } catch (err) {
        const message = `Не удалось открыть Finder: ${err?.message || String(err)}`;
        return {
          isError: true,
          content: [{ type: 'text', text: message }],
          structuredContent: { ok: false, error: message },
        };
      }
    },
  );

  server.registerTool(
    'open_file',
    {
      title: 'Открыть файл',
      description: 'Open a validated non-executable document/media file or folder with the default macOS app.',
      inputSchema: {
        path: z.string().describe('Absolute path to open.'),
      },
      _meta: APP_ONLY_META,
    },
    async (args = {}) => {
      const check = validateSafeUserPath(args.path, pathOptions);
      if (!check.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: check.error }],
          structuredContent: { ok: false, error: check.error },
        };
      }
      if (!check.canOpen) {
        const message = `Прямой запуск файла типа «${check.ext || 'без расширения'}» запрещён в целях безопасности — используйте «Показать в Finder».`;
        return {
          isError: true,
          content: [{ type: 'text', text: message }],
          structuredContent: { ok: false, error: message },
        };
      }
      try {
        await runOpen([check.path]);
        return {
          content: [{ type: 'text', text: `Opened: ${check.path}` }],
          structuredContent: { ok: true, path: check.path },
        };
      } catch (err) {
        const message = `Не удалось открыть файл: ${err?.message || String(err)}`;
        return {
          isError: true,
          content: [{ type: 'text', text: message }],
          structuredContent: { ok: false, error: message },
        };
      }
    },
  );

  return server;
}

const isMainModule =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMainModule) {
  const server = createFinderRevealServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
