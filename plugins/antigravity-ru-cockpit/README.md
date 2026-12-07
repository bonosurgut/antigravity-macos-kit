# Session Cockpit (macOS)

English-interface macOS adaptation of `antigravity-ru-cockpit` without `app.asar` patching / Russifier.

## Features
1. **Session Handoff (Auto-Relay):**
   - Click **Handoff Now** (or the threshold banner button) in the right side panel.
   - Stops the current task, runs the `handoff` skill (3 turns: `gather` → `write_file` → `index.py` + `cockpit_register_handoff`).
   - Automatically prepares the starter prompt (`Read \`<file>\` (seq N, tag) and continue from "Where We're Going"...`), creates a fresh session on `gemini-4-neon-high` in the same project workspace via `agentapi new-conversation`, and switches to it.
   - Includes a fallback `SessionStart` hook in case a new conversation is opened manually in the same folder, plus a **Recent Handoffs** list with one-click **Start here ↗**.
2. **Context Window (`512k`):** live percentage, remaining tokens, compaction counter/history drawer, and Context X-Ray (`Rules / You / AI / Files/Tools`).
3. **Subscription Quotas (`5h / 7d`):** remaining percentage, progress bars, and reset times for **Gemini** and **Claude** pools.
