#!/usr/bin/env python3
"""Measure what /handoff really costs, from Antigravity and Claude Code session logs. Dev tool — the skill never runs it.

Usage: python3 measure-cost.py [--since YYYY-MM-DD]
"""
import glob
import json
import os
import statistics as st
import sys

SINCE = sys.argv[sys.argv.index("--since") + 1] if "--since" in sys.argv else ""
making, onboard = [], []

# 1. Antigravity 2.0 logs (~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl)
for path in glob.glob(os.path.expanduser("~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl")):
    steps = []
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                try:
                    steps.append(json.loads(line))
                except ValueError:
                    continue
    except OSError:
        continue

    def step_ctx(s):
        u = s.get("usage") or s.get("token_usage") or {}
        inp = int(s.get("input_tokens") or s.get("inputTokens") or u.get("input_tokens") or 0)
        cache = int(s.get("cache_read_tokens") or s.get("cacheReadTokens") or u.get("cache_read_tokens") or 0)
        out = int(s.get("output_tokens") or s.get("outputTokens") or u.get("output_tokens") or 0)
        return inp + cache + out, out, cache

    user_idxs = [
        idx for idx, s in enumerate(steps)
        if str(s.get("source", "")).upper() == "USER_EXPLICIT" and str(s.get("type", "")).upper() == "USER_INPUT"
    ]
    for pos, ui in enumerate(user_idxs):
        s = steps[ui]
        ts = str(s.get("created_at") or s.get("createdAt") or "")
        if SINCE and ts < SINCE:
            continue
        content = str(s.get("content") or "")
        next_ui = user_idxs[pos + 1] if pos + 1 < len(user_idxs) else len(steps)
        planners = [
            steps[k] for k in range(ui + 1, next_ui)
            if str(steps[k].get("type", "")).upper() == "PLANNER_RESPONSE"
        ]
        if not planners:
            continue
        wrote_handoff = any(
            "HANDOFF_" in json.dumps(tc)
            for p in planners
            for tc in (p.get("tool_calls") or [])
        )
        if wrote_handoff or "/handoff" in content.lower() or "хэндофф" in content.lower():
            if wrote_handoff:
                metrics = [step_ctx(p) for p in planners]
                making.append((
                    metrics[0][0],
                    len(planners),
                    sum(m[1] for m in metrics),
                    sum(m[2] for m in metrics),
                ))
        if pos == 0 and "HANDOFF_" in content and ("continue" in content.lower() or "продолж" in content.lower()):
            c0, _, _ = step_ctx(planners[0])
            c_last, _, _ = step_ctx(planners[-1])
            onboard.append((c0, c_last))

# 2. Claude Code logs (~/.claude/projects/*/*.jsonl)
for path in glob.glob(os.path.expanduser("~/.claude/projects/*/*.jsonl")):
    rows = []
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if not r.get("isSidechain"):
                    rows.append(r)
    except OSError:
        continue

    def cc_ctx(u):
        return u.get("input_tokens", 0) + u.get("cache_read_input_tokens", 0) + u.get("cache_creation_input_tokens", 0)

    def cc_text(r):
        c = r.get("message", {}).get("content")
        if isinstance(c, str):
            return c
        if isinstance(c, list):
            return " ".join(x.get("text", "") for x in c if isinstance(x, dict) and x.get("type") == "text")
        return ""

    def cc_tool_result(r):
        c = r.get("message", {}).get("content")
        return isinstance(c, list) and any(isinstance(x, dict) and x.get("type") == "tool_result" for x in c)

    def cc_genuine(r):
        return r.get("type") == "user" and not cc_tool_result(r) and not r.get("isMeta") and not cc_text(r).startswith("<")

    def cc_is_trigger(r):
        if r.get("type") == "user" and "<command-name>/handoff</command-name>" in cc_text(r):
            return True
        if r.get("type") == "assistant":
            c = r.get("message", {}).get("content") or []
            return any(isinstance(x, dict) and x.get("type") == "tool_use" and x.get("name") == "Skill"
                       and (x.get("input") or {}).get("skill") == "handoff" for x in c)
        return False

    seen, ev = set(), []
    for r in rows:
        if r.get("type") == "user":
            ev.append(r)
        elif r.get("type") == "assistant" and r.get("message", {}).get("usage"):
            mid = r["message"].get("id")
            if mid not in seen:
                seen.add(mid)
                ev.append(r)
    for i, r in enumerate(ev):
        if not cc_is_trigger(r) or r.get("timestamp", "") < SINCE:
            continue
        us = []
        for r2 in ev[i + 1:]:
            if cc_genuine(r2):
                break
            if r2.get("type") == "assistant":
                us.append(r2["message"]["usage"])
        if us:
            making.append((cc_ctx(us[0]), len(us), sum(u.get("output_tokens", 0) for u in us),
                           sum(u.get("cache_read_input_tokens", 0) for u in us)))
    first = [i for i, r in enumerate(ev) if cc_genuine(r)]
    if first:
        i = first[0]
        t = cc_text(ev[i])
        if "HANDOFF_" in t and ("continue" in t.lower() or "продолж" in t.lower()) and ev[i].get("timestamp", "") >= SINCE:
            us = []
            for r2 in ev[i + 1:]:
                if cc_genuine(r2):
                    break
                if r2.get("type") == "assistant":
                    us.append(r2["message"]["usage"])
            if us:
                onboard.append((cc_ctx(us[0]), cc_ctx(us[-1])))


def show(name, vals):
    v = sorted(vals)
    print(f"  {name:16s} median {st.median(v):>12,.0f}   p90 {v[int(len(v) * .9)]:>12,}   max {v[-1]:>12,}")


print(f"MAKING handoff: n={len(making)}" + (f" since {SINCE}" if SINCE else ""))
if making:
    for k, n in enumerate(["ctx at start", "turns", "output tokens", "cache_read sum"]):
        show(n, [m[k] for m in making])
print(f"ONBOARD after paste: n={len(onboard)}" + (f" since {SINCE}" if SINCE else ""))
if onboard:
    show("ctx end", [o[1] for o in onboard])
    show("growth", [o[1] - o[0] for o in onboard])
