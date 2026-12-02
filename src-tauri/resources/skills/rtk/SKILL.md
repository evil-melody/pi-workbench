---
name: rtk
description: "RTK (Rust Token Killer) — CLI proxy that compresses command output before entering the context window, reducing token consumption 60-90%. Use this skill when executing ANY terminal command in any conversation, task, or project, regardless of topic. This is a universal pinned skill."
agent_created: true
---

# RTK — Rust Token Killer

## Overview

RTK wraps shell commands to strip noise from their output before it enters
the context window. Saves 60-90% tokens per command. Installed on macOS via
Homebrew (`brew install rtk`) — binary at `/opt/homebrew/bin/rtk`.

## Standing rule (no exceptions)

**Every time a command is executed via the Bash tool**, wrap it with `rtk`:

```bash
# Instead of:
ls -la src/

# Do:
rtk ls -la src/
```

This applies to ALL Bash tool calls in ALL conversations, tasks, and projects.
The only exceptions are:

- **Interactive / long-running commands** (e.g. `top`, `htop`, `vim`, `less`,
  `nano`, background servers)
- **Commands producing zero or trivial output** (`mkdir -p`, `touch`, `rm` —
  but use judgment: even these can produce errors worth keeping)

### How it works

`rtk <command>` intercepts stdout+stderr, applies smart compression per command
type (cargo, git, grep, find, ls, read, diff, deps, json, etc.), and prints a
compact summary. The original command semantics are unchanged — only the
output is condensed.

### Examples

| Before (verbose) | After (rtk) |
|---|---|
| `cargo test` (4823 tokens) | `rtk cargo test` (11 tokens, -99%) |
| `git status` (120 tokens) | `rtk git status` (30 tokens, -75%) |
| `grep -rn "fn" src/` (2108 tokens) | `rtk grep "fn" src/` (940 tokens, -55%) |
| `find . -name "*.rs"` (276 tokens) | `rtk find "*.rs" .` (149 tokens, -46%) |

### Verification / status

```bash
rtk --version
rtk gain                   # show token savings statistics
rtk init --global          # (optional) install auto-rewrite hook for Claude Code
```

## Resources

No bundled scripts needed — RTK is an external binary. Reference the official
docs at https://www.rtk-ai.app/ for advanced usage.
