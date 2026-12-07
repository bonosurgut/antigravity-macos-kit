import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const result = await esbuild.build({
  entryPoints: [path.join(ROOT, 'ui', 'card.mjs')],
  bundle: true,
  format: 'iife',
  target: ['es2022'],
  minify: true,
  write: false,
});

const jsCode = result.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');

const html = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Finder Reveal</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: transparent;
    color: var(--color-text-primary, #1f2937);
    font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
    font-size: 13px;
    line-height: 1.35;
  }
  #root { padding: 4px 0; }
  .card {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px 12px;
    padding: 10px 12px;
    border-radius: 10px;
    border: 1px solid var(--color-border-primary, rgba(128, 128, 128, 0.28));
    background: var(--color-background-secondary, rgba(128, 128, 128, 0.08));
  }
  .card-err {
    color: var(--color-text-danger, #b91c1c);
    border-color: var(--color-border-danger, rgba(185, 28, 28, 0.35));
    background: var(--color-background-danger, rgba(185, 28, 28, 0.08));
  }
  .info {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex: 1 1 220px;
  }
  .icon { font-size: 20px; line-height: 1; flex: 0 0 auto; }
  .meta { min-width: 0; flex: 1 1 auto; }
  .title-row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .title {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .badge {
    flex: 0 0 auto;
    font-size: 11px;
    padding: 1px 6px;
    border-radius: 999px;
    color: var(--color-text-secondary, #6b7280);
    border: 1px solid var(--color-border-secondary, rgba(128, 128, 128, 0.25));
  }
  .dir {
    font-size: 11.5px;
    color: var(--color-text-secondary, #6b7280);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    margin-top: 1px;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    flex: 0 0 auto;
  }
  .btn {
    appearance: none;
    cursor: pointer;
    border-radius: 7px;
    font-family: inherit;
    font-size: 12.5px;
    font-weight: 500;
    padding: 6px 11px;
    transition: opacity 0.12s ease, background-color 0.12s ease;
  }
  .btn:disabled { opacity: 0.55; cursor: default; }
  .btn-primary {
    border: 1px solid var(--color-border-info, rgba(138, 180, 248, 0.45));
    background: var(--color-background-info, rgba(138, 180, 248, 0.16));
    color: var(--color-text-info, #8ab4f8);
    font-weight: 600;
  }
  .btn-primary:hover:not(:disabled) {
    filter: brightness(1.14);
  }
  .btn-secondary {
    border: 1px solid var(--color-border-primary, rgba(128, 128, 128, 0.35));
    background: var(--color-background-primary, transparent);
    color: var(--color-text-primary, inherit);
  }
  .btn-secondary:hover:not(:disabled) { opacity: 0.82; }
  .btn-ghost {
    border: 1px solid transparent;
    background: transparent;
    color: var(--color-text-secondary, #6b7280);
    padding: 6px 8px;
  }
  .btn-ghost:hover:not(:disabled) {
    color: var(--color-text-primary, inherit);
    background: var(--color-background-tertiary, rgba(128, 128, 128, 0.12));
  }
  .status {
    margin-top: 5px;
    padding: 0 4px;
    font-size: 12px;
  }
  .status-ok { color: var(--color-text-success, #15803d); }
  .status-err { color: var(--color-text-danger, #b91c1c); }
  .muted { color: var(--color-text-secondary, #6b7280); }
</style>
</head>
<body>
<div id="root"></div>
<script>${jsCode}</script>
</body>
</html>
`;

const distDir = path.join(ROOT, 'ui', 'dist');
fs.mkdirSync(distDir, { recursive: true });
const outFile = path.join(distDir, 'card.html');
fs.writeFileSync(outFile, html, 'utf8');
console.log(`Built ${outFile} (${Buffer.byteLength(html, 'utf8')} bytes)`);
