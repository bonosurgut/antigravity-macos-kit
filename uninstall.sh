#!/usr/bin/env bash
set -euo pipefail

GEMINI_DIR="${HOME}/.gemini"
PLUGINS_DIR="${GEMINI_DIR}/config/plugins"
SKILLS_DIR="${GEMINI_DIR}/config/skills"
GEMINI_MD="${GEMINI_DIR}/GEMINI.md"

REMOVE_HANDOFF=0
for arg in "$@"; do
  case "$arg" in
    --with-handoff) REMOVE_HANDOFF=1 ;;
    -h|--help)
      cat <<'HELP'
Использование: ./uninstall.sh [--with-handoff]

Удаляет плагины antigravity-ru-cockpit и finder-reveal и убирает добавленный
блок правила из ~/.gemini/GEMINI.md (если он был добавлен через install.sh).
Флаг --with-handoff также удаляет скилл ~/.gemini/config/skills/handoff.
HELP
      exit 0
      ;;
    *)
      echo "Неизвестный параметр: $arg (см. --help)" >&2
      exit 1
      ;;
  esac
done

rm -rf "${PLUGINS_DIR}/antigravity-ru-cockpit" "${PLUGINS_DIR}/finder-reveal"
echo "Удалены плагины antigravity-ru-cockpit и finder-reveal."

if (( REMOVE_HANDOFF == 1 )); then
  rm -rf "${SKILLS_DIR}/handoff"
  echo "Удалён скилл handoff."
fi

if [[ -f "$GEMINI_MD" ]]; then
  cp "$GEMINI_MD" "${GEMINI_MD}.bak-antigravity-kit-uninstall"
  node - "$GEMINI_MD" <<'NODE'
import fs from 'node:fs';

const [geminiPath] = process.argv.slice(2);
const START = '<!-- antigravity-macos-kit:finder-reveal:start -->';
const END = '<!-- antigravity-macos-kit:finder-reveal:end -->';
const text = fs.readFileSync(geminiPath, 'utf8');
const sIdx = text.indexOf(START);
const eIdx = text.indexOf(END);
if (sIdx !== -1 && eIdx !== -1 && eIdx > sIdx) {
  let before = text.slice(0, sIdx).replace(/\n---\s*$/, '').replace(/\s*$/, '');
  const after = text.slice(eIdx + END.length).replace(/^\s*/, '');
  const next = [before, after].filter(Boolean).join('\n\n') + (before || after ? '\n' : '');
  fs.writeFileSync(geminiPath, next, 'utf8');
  console.log(`Удалён блок правила из ${geminiPath}`);
}
NODE
fi

echo "Удаление завершено. Перезапустите Antigravity."
