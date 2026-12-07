#!/usr/bin/env bash
# Handoff state gatherer: everything Step 1 needs in ONE call.
# Usage: bash gather.sh [chain_tag]
# Portable (macOS BSD + Linux): git, ls, grep, awk, head, od only.

TAG="${1:-}"

ROOT=$(git rev-parse --show-toplevel 2>/dev/null)
if [ -z "$ROOT" ]; then
  ROOT="$(pwd)"
  echo "ROOT: $ROOT"
  echo "NOT_GIT: yes — ask the user where the handoff should live before writing"
else
  echo "ROOT: $ROOT"
  echo "BRANCH: $(git -C "$ROOT" branch --show-current)"
  echo "LATEST_V_TAG: $(git -C "$ROOT" tag --sort=-creatordate 2>/dev/null | grep -E '^v[0-9]' | head -1)"
  echo "--- recent commits"
  git -C "$ROOT" log --oneline -15
  echo "--- uncommitted (first 30)"
  git -C "$ROOT" status -s | head -30
  echo "--- diff stat"
  git -C "$ROOT" diff --stat | tail -1
fi

DIR=""
for d in docs/superpowers/handoffs plans/handoffs docs/handoffs .agents/handoffs .claude/handoffs; do
  if [ -d "$ROOT/$d" ]; then DIR="$ROOT/$d"; break; fi
done
if [ -z "$DIR" ]; then
  if [ -d "$ROOT/docs/superpowers" ]; then DIR="$ROOT/docs/superpowers/handoffs"; else DIR="$ROOT/plans/handoffs"; fi
  echo "HANDOFF_DIR: $DIR (does not exist yet — create it)"
else
  echo "HANDOFF_DIR: $DIR"
fi

echo "FRESH_STANDALONE_TAG: standalone-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"

if [ -d "$DIR" ]; then
  echo "--- newest handoffs (max 5): file | chain | status"
  ls -t "$DIR"/HANDOFF_*.md 2>/dev/null | head -5 | while read -r f; do
    ch=$(grep -m1 '^\*\*Chain:\*\*' "$f" | sed 's/^\*\*Chain:\*\* *//')
    st=$(grep -m1 '^\*\*Status:\*\*' "$f" | sed 's/^\*\*Status:\*\* *//')
    echo "$(basename "$f") | $ch | $st"
  done
  if [ -f "$DIR/INDEX.md" ]; then echo "INDEX: $DIR/INDEX.md ($(grep -c '^- \[' "$DIR/INDEX.md") entries)"; else echo "INDEX: none"; fi
fi

if [ -n "$TAG" ] && [ -d "$DIR" ]; then
  echo "--- chain candidates for '$TAG' (auto-handoffs excluded), by seq ascending"
  C=$(for f in "$DIR"/HANDOFF_*.md; do
    [ -f "$f" ] || continue
    grep -q "Chain:.*$TAG" "$f" && ! grep -q '^\*\*Auto:\*\* true' "$f" || continue
    s=$(grep -m1 '^\*\*Chain:\*\*' "$f" | grep -oE 'seq `?[0-9]+' | grep -oE '[0-9]+')
    echo "${s:-0} $f"
  done | sort -n | cut -d' ' -f2-)
  if [ -z "$C" ]; then
    echo "none"
  else
    echo "$C" | while read -r f; do echo "$(basename "$f") | $(grep -m1 '^\*\*Chain:\*\*' "$f" | sed 's/^\*\*Chain:\*\* *//')"; done
    LAST=$(echo "$C" | tail -1)
    echo "--- newest candidate's 'Where We're Going' (max 15 lines): $(basename "$LAST")"
    awk '/^## Where We.re Going/{f=1;next} /^## /{f=0} f' "$LAST" | grep -v '^[[:space:]]*$' | head -15
  fi
fi
