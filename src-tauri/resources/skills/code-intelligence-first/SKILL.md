---
name: code-intelligence-first
description: "STANDING GLOBAL / UNIVERSAL PINNED SKILL. For EVERY conversation or task involving code, software, repositories, UI, files, search, modification, or technical implementation — including 代码/文件/搜索/修改/UI/样式/布局/线框/合并/撑高/红色/蓝色/组件/Vue/React. Invoke FIRST before any tool call. ALWAYS use graphify FIRST (CLI or mcp__graphify__*) for any file search, code lookup, symbol search, content grep, file read, or Agent/sub-agent dispatch. Never use Glob, Grep, Read, Bash find/grep/rg, Search File, or code-explorer as first step. No exceptions. (codegraph + gitnexus retired; replaced by graphify.)"
agent_created: true
---

# Code Intelligence First — MANDATORY

## When to invoke

**ALWAYS. FIRST. BEFORE ANY CODE/UI/TECHNICAL TOOL CALL OR REASONING TRACE.**

If the task touches code, files, UI, styling, layout, components, search, modification, debugging, or any "look at the code" request, this skill must be invoked **before** `Glob`, `Grep`, `Read`, `Bash`, `Agent`, or any other tool.

This is a universal pinned skill. Load it at the start and keep it active for the entire task.

---

## How to invoke graphify / code-review-graph

graphify is a **local, daemonless knowledge-graph** of the repo (36 tree-sitter grammars: Rust/Go/Python/TS/JS/Vue/SQL/…). Build once per repo, then query. **No resident process → idle CPU ≈ 0; only `graphify watch` re-indexes continuously (NEVER use it).**

**CPU cost model (critical):**
- `query` / `affected` / `path` / `explain` / `god-nodes` → **read-only on graph.json, LOW CPU, safe to call anytime, no spike.** Use freely during a task.
- `graphify .` (first build) → **CPU-intensive but ONE-TIME / bounded.** Only when the graph is missing.
- `graphify update .` (incremental) → **CPU-intensive.** Run ONLY at a stage boundary or final completion of code changes — **NOT after every small edit** (would spike CPU on large repos).

1. **Ensure the graph exists** (per project, no LLM needed for the structural graph):
```bash
rtk graphify . --code-only --no-cluster   # first build, MISSING graph only
# rtk graphify update .                   # incremental — stage/final completion ONLY, NOT per-edit
```
2. **Query via CLI** (preferred, repo-local):
```bash
rtk graphify query "what connects auth to the database?"   # BFS traversal, file:line citations
rtk graphify affected "DatabasePool" --depth 2             # impact analysis (replaces gitnexus_impact)
rtk graphify path "AuthService" "SessionStore"             # shortest path / call chain (replaces codegraph_callers/callees/trace)
rtk graphify explain "RateLimiter"                         # node + neighbors (replaces codegraph_node/context)
rtk graphify god-nodes --top 10                            # architectural hubs
```
3. **Or via MCP** (if a graphify MCP server is connected):
```
ToolSearch({tool_names: ["mcp__graphify__query_graph"]})
→ DeferExecuteTool({toolName: "mcp__graphify__query_graph", params: {"query": "..."}})
```
graphify MCP (stdio `graphify-mcp <graph.json>`) exposes 10 tools: `query_graph`, `get_node`, `get_neighbors`, `shortest_path`, `get_community`, `god_nodes`, `graph_stats`, `list_prs`, `get_pr_impact`, `triage_prs`.

Available code-review-graph (load with ToolSearch first):
- `mcp__code_review_graph` — blast-radius / review

---

## Reasoning trace rule (critical)

The thinking stream (深度思考) is NOT exempt. Before it plans any file discovery or read, it must first invoke graphify.

Wrong reasoning:
> 让我看一下 VideoChannelCreator.vue 的结构...
> 我需要搜索 video-workspace 相关代码...

Right reasoning:
> `VideoChannelCreator.vue` red border + blue height. -> `graphify query`/`affected` for border/height classes.

If the reasoning stream drifts into manual search narration, **STOP** and rewrite compressed with graphify first.

---

## File-read / search blacklist (auto-reject on sight)

These are **forbidden as the first action** for any code/UI/technical task. If the next tool call is one of these without first using graphify, **STOP**:

- `Read VideoChannelCreator.vue` / `Read <any .vue/.js/.ts/.rs/.py>` when looking for/understanding code
- `Grep "video-workspace"` / `Bash grep ...` / `Search Content`
- `Glob "**/VideoChannelCreator.vue"` / `Bash find` / `Search File`
- `Agent` / `Explore` / `Plan` sub-agent for code search without injecting this contract

Replacement: run `graphify query` / `graphify affected` (CLI) or `mcp__graphify__query_graph` (MCP) first.

---

## Scenario selection

| Scenario | Tool | Why |
|----------|------|-----|
| Daily dev / locate code / impact / call chain | **graphify** | `query` / `affected` / `path` / `explain` — multi-language, daemonless |
| Code review / refactoring / "will this break?" | **code-review-graph** | Blast-radius / minimal read set |
| Cross-module / cross-repo context | **graphify** (multi-repo `merge-graphs`) | Single knowledge graph spans modules; `get_community` shows cross-module hubs |

Default to graphify. Add code-review-graph for review/refactor blast-radius.

---

## Sub-agent rule

Before `Agent`/`Explore`/`Plan` for any code/UI/search task:

1. Load `caveman` skill.
2. Load this `code-intelligence-first` skill.
3. Include **both full contracts** in the sub-agent prompt.
4. Explicitly order: "Before any Find/Search File/Search Content/grep/Read, first use `graphify query` / `graphify affected` (CLI) or `mcp__graphify__query_graph`."
5. **Sub-agent 调用上限**：单个 sub-agent 的 `Agent`/`Explore`/`Plan` 工具调用次数上限建议 ≤ 20。超过则停止深搜，用已有信息决策。

The sub-agent's tools count as your tools. It must not bypass the rule.

---

## When to fall back

Use plain `Glob`/`Grep`/`Read`/`Bash` ONLY when:

- The repo graph has not been built (`graphify .` failed or graphify-out absent) and building is not feasible.
- graphify returned nothing usable for the specific lookup.
- The task is clearly non-code (images, documents, configs that are not being modified).

When falling back, briefly note which graphify command was tried and why it failed.

---

## After code changes (HARD GATE — stage/final only, CPU-intensive)

`graphify update .` is CPU-intensive. Run it **once at a stage boundary or final completion of a code task** — NOT after every small `Write`/`Edit` (per-edit runs spike CPU on large repos).

```bash
rtk graphify update .   # stage/final of code changes only
```

This incrementally updates the repo knowledge graph (no LLM needed) so subsequent lookups stay accurate.

If the graph is missing entirely, build once instead: `rtk graphify . --code-only --no-cluster`.

If code-review-graph was used, also:
```bash
rtk code-review-graph update
```

If sync fails, diagnose and retry. Do not finish silently.

---

## Self-check before any tool call

Before clicking `Read`/`Grep`/`Glob`/`Bash find`/`Search File`/`Search Content`/`Agent`:

1. Did I already call `Skill(skill: "code-intelligence-first")` this turn?
2. Did I already try `graphify query` / `graphify affected` for this lookup (or ensure the graph exists)?

If either answer is NO, **STOP** and fix it first.
