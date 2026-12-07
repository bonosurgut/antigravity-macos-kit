---
name: handoff
description: >-
  Use when context is running low, work is pausing, ending the day, when the Session Cockpit "Handoff Now" button fires ("STOP CURRENT WORK", "Button / Auto-Relay Mode"), or when you need to capture session state so a fresh session can continue without re-investigation. Triggers on "/handoff", "do a handoff", "create a handoff", "run handoff", "save session", "save session progress", "session handoff", "running out of context", "wrap up", "wrap up for the day", "done for the day", "end of day", "pausing work", "continue in a fresh session", "STOP CURRENT WORK", "сделай хэндофф", "сохрани хэндофф", "сохрани контекст", "передай контекст", "хэндофф сессии", "завершаем сессию". Do NOT trigger when the user is only discussing, asking about, or editing an existing handoff file — ask first if ambiguous.
user-invocable: true
argument-hint: "[optional reason or next-session focus, e.g. context low, or 'next: prototype auth']"
---

# Session Handoff

Git-native: git + an in-repo handoff chain + `INDEX.md` + optional Session Cockpit auto-relay (`cockpit_register_handoff`). No issue tracker, no vector memory, no subagents.
`/handoff` (or clicking **Handoff Now** in Session Cockpit) alone is sufficient — the user provides nothing else.

**Arguments:** Any framing hint passed in the user's message — either a stop reason (e.g. `context low`, `end of day`) or a **next-session focus** (what the next session will be used for). When a next-session focus is given, keep all required sections and never-cut items, but tailor emphasis, `## Where We're Going`, and `## Quick Start` toward that goal (compress unrelated detail to file paths). The conversation itself remains ground truth.

**Guards:**
- **Not plan mode** — this skill writes files; exit plan mode first if active.
- **Not shadowing** — never produce handoff-like documents freeform; only this skill writes handoffs (chain tracking, index, close/relay flow).
- **Not when discussing** — run only when the user (or the Cockpit button) asks to CREATE a handoff now. Ambiguous ("what does handoff do", "edit the handoff") → ask.
- **Button / Auto-Relay Mode** (`STOP CURRENT WORK` or `Handoff Now` from Session Cockpit) — stop the current task immediately (no further code edits, project tests, or subagents), move unfinished steps into `## Where We're Going`, do not pause for questions, register the file via `cockpit_register_handoff`, and stop completely in this session.

## Cost Model — why the steps below are shaped this way

Every tool turn of this skill re-reads the WHOLE conversation, and every line of the file is paid again by the next session that reads it. Measured over 94 runs (2026-09-24): median 11 turns at ~490K context = ~5.8M tokens re-read per handoff; the next session grew by +69K (p90 +156K) just onboarding.

- **Budget: 3 tool turns to the report** — gather (`run_command`), write (`write_file`), index (`run_command`, parallel with `cockpit_register_handoff` in Auto-Relay Mode). Run the inline workspace commands below in Standard Sandbox Mode so they never fail on sandbox boundaries outside the workspace or burn an extra retry turn. The file is written once: no `read_file` back, no `edit_file` passes.
- **Best moment: ~200–350K context** (out of Antigravity's ~512K pre-compaction ceiling), not at the limit — same steps, roughly half the cost.
- **Length follows the session, ceiling 250 lines:** light session (one task, few approaches) ~40–100; heavy session (many approaches, measurements, decisions) 150–250. Never pad. Length is paid three times: writing, every later turn, the next session's start.

## Step 1: Gather — ONE `run_command` call (sandboxed)

Run this inline snippet in `run_command`, setting `TAG=""` (or `TAG="your-chain-tag"` when continuing a chain; reference copy in [gather.sh](./scripts/gather.sh)):

```bash
TAG=""
ROOT=$(git rev-parse --show-toplevel 2>/dev/null)
if [ -z "$ROOT" ]; then
  ROOT="$(pwd)"
  echo "ROOT: $ROOT"
  echo "NOT_GIT: yes"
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
```

Pass `TAG` when the session began with a `Read … (seq N, {tag}) and continue` prompt, or when you suspect a continuation.

**`NOT_GIT: yes` handling:**
- Manual `/handoff` → ask the user where the handoff should live before writing.
- **Button / Auto-Relay Mode** → do not stop to ask; use `<ROOT>/docs/handoffs` if a project folder is open, or `/Users/$USER/.gemini/antigravity/scratch/_global-handoffs` if no project workspace is open.

**Chain tag and parent** (first that applies):
1. Session began with a `(seq N, {tag})` prompt → that tag; parent = that file; seq = N+1. The parent is already in your context — do NOT re-read it.
2. A version tag or feature branch — ONLY if this session's work is part of that version line / branch. Can't point to anything this session did toward it → skip to 3.
3. `FRESH_STANDALONE_TAG` from the gather output; seq 1; parent none.

Same tag found, but continuation unclear → new chain (seq 1) and list the sibling under Related Handoffs. In manual mode when in doubt → ask: "Is this a continuation of `{file}`? (default: new chain)". In Button / Auto-Relay Mode → default to new chain without asking. For a continuation whose parent is NOT in context, the gather excerpt of its "Where We're Going" is enough for "Since Last Handoff" — don't read the full parent.

Project rules (`GEMINI.md`, `AGENTS.md`, `CLAUDE.md`) are already in context — don't re-read them. Antigravity has no `MEMORY.md` — don't search for it.

## Step 2: Mine the conversation — no tools

Long session → walk it in 3–4 chronological chunks (early / mid / late); the middle is where details get lost. Collect:
- goal; work done (files, functions, real numbers); **every approach tried, including failed ones + why**
- decisions + rejected alternatives; measurements (raw numbers); data file paths; gotchas
- the user's corrections, preferences, frustrations (their words); open questions; next steps

If the user specified a next-session focus in Arguments, prioritize decisions, constraints, and reasoning that bear directly on that next task.

For each item: **does it already live in a durable artifact** (commit message, diff, spec, plan, `DECISIONS.md`, data file)? Yes → one line with its absolute path. No → write it out. This is the main size lever.

Write what the conversation contains. Don't open files to enrich the handoff — detail the session didn't produce is the next session's job.

## Step 3: Write the file — ONE `write_file` call

- **Where:** `HANDOFF_DIR` from gather (`write_file` creates parent directories automatically). **Name:** `HANDOFF_{chain_tag}_{slug}_{YYYY-MM-DD}.md`, slug = 2–4 kebab words, collision → `_2`.
- **Date & time** from `<ADDITIONAL_METADATA>` in context, never from `date`. Use `YYYY-MM-DD` for the filename and `INDEX.md`, and `YYYY-MM-DD HH:MM` for `**Date:**` and the snapshot warning inside the file. None in context → ask the user.
- **All paths absolute** (`/Users/.../file.md`) — the next session may start in a different directory. **Mask secrets** as `***`.
- **Keep structural metadata keys (`**Date:**`, `**Status:**`, `**Chain:**`, `**Parent:**`, `**Prior chain:**`) and `## ...` section headings in English** so `gather` and Session Cockpit parse chains reliably; write the body prose in the user's preferred language (e.g. Russian if set in `GEMINI.md`).

**The file is exactly these sections, in this order — ceiling 250 lines (see Cost Model for light vs heavy):**

```markdown
# {one-line summary}

**Date:** {YYYY-MM-DD HH:MM}
**Status:** {COMPLETED | IN PROGRESS | BLOCKED}
**Chain:** `{chain_tag}` seq `{N}`
**Parent:** `{parent_filename}` | `none — first in chain`
**Prior chain:** `{file1}` > … > this | `none — first in chain`

> **Point-in-time snapshot ({YYYY-MM-DD HH:MM}):** Everything below was true when written, but repo and external state may have moved on — verify live state (branches, commits, files, PRs, issues) before acting.

## Since Last Handoff          ← only if seq > 1: parent's plan vs what happened, 3–5 bullets
## Related Handoffs            ← only if a sibling shares the tag: `{file}` — topic, separate stream
## The Goal                    ← 2–4 sentences: objective, why it matters, end state
## Where We Are                ← 8–15 bullets: file + function names, real numbers, what works / doesn't
## What We Tried               ← EVERY approach, chronological: hypothesis → result (numbers) → why
## Key Decisions               ← each non-obvious decision + WHY + the rejected alternative
## Evidence & Data             ← numbers that live nowhere else (tables ok); everything else = a path
## Files Changed               ← one line per file: absolute path — what and why
## User Feedback & Preferences ← corrections, preferences, frustrations — in the user's words
## Where We're Going           ← ordered next steps, 3–7
## Risks & Open Questions      ← or "None"
## Suggested Skills            ← `skill-name` — why the next session needs it; or "None"
## Quick Start
- **Must-read (≤3):** {absolute paths — only files the next step cannot start without}
- **Verify first:** {command or check}
- **Next action:** {the single most important thing}
```

**Over 250 lines → cut in this order:** Evidence tables that already exist in a file (→ path), then Files Changed detail, then Where We Are detail.
**Never cut:** What We Tried (failed approaches), rejected alternatives, measurements that live nowhere else, User Feedback — the most expensive things to rediscover.
**Under ~100 lines after a heavy session** → you summarized instead of extracting; add specifics (numbers, paths, the user's exact words) before writing.

**Check BEFORE `write_file`** (no re-read after): `**Date:**` has `YYYY-MM-DD HH:MM` and the point-in-time snapshot warning is right below the header; Where We Are names files and functions; What We Tried has one entry per approach; numbers, not adjectives ("28.6", not "high"); at least one rejected alternative; Quick Start has a concrete action (tailored to the next-session focus if one was given); no secrets; the parent file appears in the gather output.

## Step 4: Index + Register — ONE parallel turn

Run this inline Python call in `run_command` (substituting the 7 arguments; reference copy in [index.py](./scripts/index.py)):

```bash
python3 -c '
import os, sys
LIMIT = 200
def clip(s, n):
    s = " ".join(s.split())
    return s if len(s) <= n else s[:max(n - 1, 0)].rstrip() + "…"
path, tag, seq, date, status, topic, nxt = sys.argv[1:]
if not os.path.isfile(path): sys.exit(f"ERROR: handoff file not found: {path}")
name, index = os.path.basename(path), os.path.join(os.path.dirname(path), "INDEX.md")
build = lambda t, x: f"- [{tag} seq {seq} — {t}]({name}) — {date}; {status}; next: {x}"
room = max(LIMIT - len(build("", "")), 20)
t_len = min(len(topic), max(room // 2, room - len(nxt)))
line = build(clip(topic, t_len), clip(nxt, room - len(clip(topic, t_len))))
new = not os.path.exists(index)
with open(index, "a", encoding="utf-8") as f:
    if new: f.write("# Handoff Index\n\n")
    f.write(line + "\n")
with open(path, encoding="utf-8") as f:
    lines = sum(1 for _ in f)
print(f"INDEX: {\"created \" if new else \"\"}{index}\nAPPENDED ({len(line)} chars): {line}\nHANDOFF_LINES: {lines}")
' "{absolute handoff path}" "{chain_tag}" "{N}" "{YYYY-MM-DD}" "{STATUS}" "{topic}" "{next action}"
```

**In Button / Auto-Relay Mode (or when the user asked to transition automatically):** in the **same parallel turn** alongside `index.py`, call the MCP tool `cockpit_register_handoff` with:
- `handoffPath`: `{absolute handoff path}`
- `projectRoot`: `{ROOT}`
- `title`: `{one-line summary}`
- `chainTag`: `{chain_tag}`
- `seq`: `{N}`

Session Cockpit will detect the registration within 2 seconds, launch a fresh session on `gemini-4-neon-high` in the same project workspace with the starter prompt below, and switch to it automatically.

It appends `- [{tag} seq {N} — {topic}]({filename}) — {date}; {status}; next: {next}` to `INDEX.md` next to the handoff (creates the file if missing), clips the line to ≤200 characters itself, and prints the handoff's line count. Never `read_file` `INDEX.md`; never build the line by hand.

**Handoff pointers go to `INDEX.md` only — never to global `GEMINI.md` / `AGENTS.md`.** Global rules load into every session and are size-capped; the starter prompt already carries the path.

## Step 5: Report (and close flow for manual mode)

**In Button / Auto-Relay Mode:**
Report in 4 lines: clickable `[filename](file:///abs/path)` + absolute path in backticks + `HANDOFF_LINES`; chain (`{chain_tag}` seq `{N}`); auto-relay status (`cockpit_register_handoff` called → Session Cockpit opening fresh session); the Next Action. **Do NOT ask "Close this session?" and stop completely in this session.**

**In manual `/handoff` mode:**
Report in 4 lines: clickable `[filename](file:///abs/path)` + absolute path in backticks + line count; chain (tag, seq, new / continuation); anything you had to ask or guess; the Next Action. Then ask (in the user's language):

> **Handoff complete.** Close this session?
> - **(Recommended) Yes** — commit this session's files and output the paste prompt for a fresh session (**New Conversation**).
> - **No** — keep working; say "close session" when done.
>
> *(Say "close without commit" to skip the commit.)*

## Close Flow (manual mode only)

**Yes** — two tool turns, ONE commit:
1. ONE `run_command`: append the block below to the handoff, then `git status -s`.
   ```markdown
   ## Session Closed
   **Closed at:** {date}
   **Commit:** `git log --grep "Handoff: {handoff_filename}"` (the block is committed together with the work, so it can't hold its own hash)
   ```
2. ONE `run_command`: `git add` only this session's files (the handoff, `INDEX.md`, files this session changed), commit, print `git log --oneline -1`. Unrelated dirty files → mention, don't commit; in doubt → list them and ask first. Working tree clean → say so.
   ```
   session: {slug} [{chain_tag}]

   {one-line summary of what this session accomplished}

   Handoff: {handoff_filename}
   Chain: {chain_tag} seq {N}
   ```
3. Output the paste prompt, then instruct to open **New Conversation** and paste it (or call `cockpit_register_handoff` if the user wants Session Cockpit to launch it automatically).

**Close without commit** — step 1 with `**Commit:** none — closed without commit`, then the paste prompt. Warn that changes are uncommitted so other sessions may see dirty state.

**No** — confirm the handoff is saved and continue normally; on a later "close session" / "done" / "wrap up" / "закрывай сессию", run this close flow.

**Starter / Paste prompt (also used automatically by Session Cockpit):**
```
-------------------------------------------------------
PASTE THIS INTO YOUR NEXT SESSION:
-------------------------------------------------------
Read `{absolute path to handoff}` (seq {N}, {chain_tag}) and continue from "Where We're Going".

Before starting work:
1. Summarize in 5-8 lines: goal, current state, what was tried and failed
2. Read ONLY the "Must-read" files from Quick Start; open other files when the task reaches them
3. State what you'll verify first and your planned first action
Then wait for my go-ahead.
-------------------------------------------------------
```

## Archiving finished chains

When a work stream is done: find its files with `grep -l 'Chain:.*{chain_tag}' {HANDOFF_DIR}/HANDOFF_*.md`, move them to `{HANDOFF_DIR}/archive/` (don't delete — old decisions stay useful).
