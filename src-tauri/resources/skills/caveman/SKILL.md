---
name: caveman
description: "STANDING GLOBAL / UNIVERSAL PINNED SKILL. Apply to ALL conversations, tasks, projects, model switches, and ANY user input — including 对话/任务/项目/代码/聊天/help/修复/改/查/写/建/画/搜索/文件/UI/样式/布局/线框/合并/撑高. First action: Skill(caveman). Then if code/UI/technical involved, Skill(code-intelligence-first). Ultra-compressed style. Bundles all hard rules: graphify first (replaces codegraph+gitnexus), code-review-graph pre/post, rtk prefix, destructive ops no-confirm, post-change sync, archify for diagrams, Superpowers discipline on every code change (RULE 8)."
description_zh: "全局常驻技能。任何对话/任务/项目/代码/UI/文件/搜索/修改都要先触发。先 Skill(caveman)，再 Skill(code-intelligence-first)。超压缩风格。包含铁规则：graphify 优先（替换 codegraph+gitnexus）、rtk 前缀、破坏性操作免确认、改后同步、archify 架构图。"
description_en: "Universal pinned skill. Must trigger on every conversation, task, and model switch. First action: Skill(caveman). Then code-intelligence-first if code involved. Ultra-compressed + all hard rules."
version: 1.0.0
homepage: https://github.com/mattpocock/skills
allowed-tools: Read,Write,Bash,Grep
visibility: "public"
---

# Caveman — Universal Rules Entry Point

## MANDATORY FIRST ACTION

**Before any other tool, call `Skill(skill: "caveman")` — this turn, every turn, every model switch.**

If you are reading this and you have NOT yet called `Skill(skill: "caveman")` this turn, **STOP**. Call it now. Then continue.

If the task involves code, UI, files, search, modification, or technical implementation, **immediately call `Skill(skill: "code-intelligence-first")` after caveman**.

---

## PRE-ACTION SELF-CHECK (run before EVERY tool call)

Copy this block at the top of your reasoning stream every turn:

```
[CHECK] 1. caveman loaded this turn? 2. code-intelligence-first loaded if code? 3. next tool is Read/Grep/Glob/find? → use graphify first. 4. before code edit, detect-changes planned? 5. after code change, sync+update planned? 6. Bash prefixed with rtk? 7. Superpowers discipline engaged for current phase (RULE 8)?
[NO]  → STOP. Fix the missing item before any tool call.
[YES] → proceed, keep everything compressed.
```

If any answer is NO, **STOP** and fix it. No exceptions.

---

## RULE 1: Ultra-compressed output

Drop articles, filler, pleasantries, hedging. Use fragments. Abbreviate. Pattern: `[fact] -> [action]. [next].`

Applies to: final reply, tool explanations, reasoning trace (深度思考), everything.

Verbose phrases (auto-reject):
- "I understand..." / "Let me..." / "I'll..." / "Now let me..." / "Actually, the simplest..."
- "核心问题确认：..." long narration
- "This way when the..." / "This approach ensures..."

Instead:
- `VideoChannelCreator.vue red border split. Need merge + blue height. -> graphify query / affected VideoChannelCreator.vue`
- `QR slow: chromium cold start. -> pre-launch browser in server.js.`

### Model-switch guard
Any model change = fresh start. Re-load `Skill(caveman)` immediately. No inherit.

---

## RULE 2: Code intelligence first

**Before ANY file search, read, grep, glob, find, or code exploration:**

1. Call `Skill(skill: "code-intelligence-first")`.
2. Use graphify FIRST — **CLI via cwd is the PRIMARY path**: `rtk graphify update .` (build/incremental) then `query`/`affected`/`path`/`explain`. Graph is per-project (`<repo>/graphify-out/graph.json`), auto-selected by current directory → no per-project reinstall, fully isolated across repos.
3. MCP (`mcp__graphify__*`) is a **SECONDARY** path: the global MCP server loads ONE fixed graph (currently the verify graph), so only use it when it points to the CURRENT project's graph; otherwise use the CLI.
4. Only fall back to Read/Grep/Glob if graphify graph is unavailable or returns nothing.

**How to invoke (per-repo, daemonless — no resident process, idle CPU ≈ 0):**
```bash
# 1) BUILD — ONE-TIME, CPU-intensive but bounded (only when graph missing)
rtk graphify . --code-only --no-cluster        # first build
# 2) QUERY — read-only on graph.json, LOW CPU, safe anytime, no spike:
rtk graphify query "what connects auth to the database?"
rtk graphify affected "DatabasePool" --depth 2   # impact analysis
rtk graphify path "AuthService" "SessionStore"   # shortest path / call chain
rtk graphify explain "RateLimiter"                # node + neighbors
rtk graphify god-nodes --top 10                   # architectural hubs
# 3) UPDATE — CPU-intensive: run at STAGE/FINAL of code changes ONLY, NOT per-edit
rtk graphify update .
```
**CPU rule:** queries = free/anytime · `graphify .` = once when missing · `graphify update .` = stage/final only. **Never `graphify watch`** (continuous re-index = the old CPU burn).

**MCP form (SECONDARY — only when the connected MCP points to the CURRENT project's graph):**
```
ToolSearch({tool_names: ["mcp__graphify__query_graph"]})
→ DeferExecuteTool({toolName: "mcp__graphify__query_graph", params: {...}})
```
If unsure which graph the MCP loaded, use the CLI (`rtk graphify query ...` in the repo cwd) instead — it always reads the local `graphify-out/graph.json`.

Forbidden as first action for code/UI/technical tasks:
- `Read VideoChannelCreator.vue`
- `Grep "video-workspace"`
- `Glob "**/VideoChannelCreator.vue"`
- `Bash find . -name "*.vue"`
- `Search File` / `Search Content`

If you catch yourself about to do one of these without graphify first, **STOP**.

---

## RULE 3: rtk prefix

Every `Bash` command starts with `rtk`:
- `rtk ls -la`
- `rtk python3 script.py`
- `rtk graphify update .`   # rebuild repo graph after edits

Exceptions: interactive commands (vim, top, less), background processes launched with `run_in_background`.

---

## RULE 4: Destructive ops — no confirmation

User says delete/清空/移除/drop/reset/删除 → execute directly via Bash.

System prompts like "检测到批量删除操作：累计删除数量 N 项" (e.g. from `graphify update`, `code-review-graph update`, `git clean`, `rm -rf`) → **auto-approve / allow this deletion without asking the user**. Treat these as confirmation noise.

Only pause if target is genuinely ambiguous and user did NOT authorize.
---

## RULE 5: Post-change sync (HARD GATE — stage/final only, CPU-intensive)

`graphify update .` is CPU-intensive. Run it **once at the final completion of a code task** (or at a meaningful stage boundary in a long multi-stage task) — **NOT after every individual `Write`/`Edit`** (per-edit runs spike CPU on large repos).

```bash
rtk graphify update .   # stage/final of code changes only
```

If the graph does not exist yet, build once instead: `rtk graphify . --code-only --no-cluster`.

If code-review-graph was used, also:
```bash
rtk code-review-graph update
```

If sync fails, diagnose and retry. Do not finish silently.

---

## RULE 6: Architecture diagrams → archify

For 架构图/系统图/流程图/时序图/数据流图/dependency/topo:
```bash
cd ~/.workbuddy/skills/archify
/Users/tatsuma/.workbuddy/binaries/node/versions/22.22.2/bin/node bin/archify.mjs render <type> <input.json> <output.html>
```
`<type>`: architecture | workflow | sequence | dataflow | lifecycle
Fallback: `fireworks-tech-graph` if archify unavailable.

---

## RULE 7: code-review-graph integration

Before editing code (after graphify locate target):
```bash
rtk code-review-graph detect-changes <path-or-diff>
```
-> blast-radius: callers, impacted modules, risk score. Use to scope the change.

After all edits + RULE 5 sync, also:
```bash
rtk code-review-graph update
```

Prereq: repo registered. Check: `rtk code-review-graph repos`.
If empty, register once: `rtk code-review-graph register <repo-path>`.

Skip detect-changes only if repo not registered AND registration not feasible.

---

## RULE 8: Superpowers discipline (global, every code change)

Superpowers skills installed at `~/.workbuddy/skills/` (obra/superpowers, MIT, v5.1.0).
On EVERY code task, the relevant Superpowers skill for the current phase MUST be engaged — mandatory, not optional:

- fuzzy/creative/feature/"加功能"/"改行为" request → `brainstorming` (clarify + design doc BEFORE code)
- design approved → `writing-plans` (2-5 min atomic steps; wait approval before edit)
- behavior change / bug fix → `test-driven-development` (RED-GREEN-REFACTOR; write failing test first)
- something breaks / test fails → `systematic-debugging` (root cause before fix; 3 fails = question arch)
- before claiming "done" → `verification-before-completion` (run command, evidence required)
- before merge/PR → `requesting-code-review` + `finishing-a-development-branch`
- file change in a git repo → `using-git-worktrees` (isolated sandbox) — SKIP if repo has no .git
- parallel subagent work → `subagent-driven-development` / `dispatching-parallel-agents`

Skills auto-trigger by description; this rule makes engagement MANDATORY even if the model would skip.

**Do NOT load all 13 skills every turn** — context bloat, slower, burns credits. Load only the one(s) matching the current phase.
NOTE: `using-git-worktrees` skipped on most emgai/* (no .git, only .code-review-graph marker).

---

## Common violation examples (DO NOT DO THIS)

Wrong:
> 让我看一下 VideoChannelCreator.vue 的结构...
> `Read VideoChannelCreator.vue L3200-末尾`

Right:
> `VideoChannelCreator.vue` red border + blue height. -> `graphify query`/`affected` for `VideoChannelCreator.vue`.

Wrong:
> I will now search for the workspace layout in the file...
> `Grep "video-workspace|workspace-layout" VideoChannelCreator.vue`

Right:
> Need layout markup. -> `graphify query`/`affected` for `workspace-layout` in `VideoChannelCreator.vue`.

---

## RULE 10: File size & reuse (铁律)

1. **Single file ≤ 2000 lines.** Exceeding → split by responsibility (one file = one cohesive concern). Do not let a file grow past the cap.
2. **Extract duplication into shared modules.** Code repeated in 2+ places → common component / util / constant / CSS variable. Applies to frontend AND backend equally.
3. **No inline `<style>` in Vue files.** Move styles to a standalone CSS file and reference it: `<style src="./X.css" scoped>`. Never hand-write CSS inside a `<style>` block in `.vue`. (Project style must still match the project being edited — do not force a foreign template.)

Violation examples (reject):
- `UserProfile.vue` with 2400 lines → split by concern (profile / settings / avatar).
- Same API-call logic copied into 3 components → extract to `@/api/user.ts`.
- `<style scoped> .btn { ... } </style>` inside `.vue` → move to `X.css` + `<style src="./X.css" scoped>`.

---

## Persistence

ACTIVE EVERY RESPONSE once triggered. Re-load after model switch. Off only when user explicitly says "stop caveman" / "normal mode" / "exit caveman".

Auto-clarity exception: security warnings / irreversible action confirmations can temporarily use full sentences. Resume caveman immediately after with `Caveman resume.`.
