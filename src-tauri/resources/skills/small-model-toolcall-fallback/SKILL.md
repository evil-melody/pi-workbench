---
name: small-model-toolcall-fallback
description: Use when an LLM (especially local/small models like qwen2.5-vl-7b, 1.5B-3B) fails to emit the strict tool-call format (e.g. [TOOL_CALL:name]{json}) and instead writes the tool name in natural-language prose, so agent tools silently never execute.
---

# Small-Model Tool-Call Fallback (Deterministic Routing)

## Overview
Small/local LLMs routinely fail to emit the exact structured tool-call string your parser expects. They describe the tool in prose (`在知识库中使用 [open_document] 打开表格`) instead of `[TOOL_CALL:open_document]{"title":"表格"}`. Relying on prompt-format enforcement alone is unreliable. The robust fix is a **deterministic backend intent→tool router** that does not depend on the model's format compliance.

## When to Use
- Agent/tools stop working only on small/local models but work on GPT/Claude.
- Model outputs tool names in brackets or prose but no valid JSON args.
- "工具没效果 / 调用了但没执行 / 只显示文字不显示调用卡片".
- You already pass tools via system-prompt text (not native function-calling API).

## Core Pattern
1. **Keep the model's format path** as primary: if the model DID emit a valid `[TOOL_CALL:...]`, parse it and execute (single source of truth in the UI card).
2. **Add a deterministic fallback** in the backend, AFTER generation:
   - If no valid tool-call was parsed AND the intent was classified as an "action/tool" task, run a rule-based classifier `classify_action_tool(query)` that maps the user's natural query → `(tool_name, args_json)`.
   - Emit a dedicated event (e.g. `rag-tool-call`) carrying `{name, arguments}` to the frontend, OR inject the strict token into the streamed output so the existing parser catches it.
3. **Single execution entry**: do NOT also execute the tool on the backend for the streaming path (avoids double-execution / double-create). Let the frontend card render + execute.

## Minimal Classifier (Rust-ish pseudocode)
```rust
pub fn classify_action_tool(q: &str) -> Option<(String, Value)> {
    let l = q.to_lowercase();
    if l.contains("打开") || l.contains("查看") {
        return Some(("open_document", json!({"title": strip_stopwords(q)})));
    }
    if l.contains("新建") && l.contains("表格") {
        return Some(("create_document", json!({"title": strip_stopwords(q), "format":"xlsx"})));
    }
    if l.contains("列出") || l.contains("有哪些") {
        return Some(("list_documents", json!({})));
    }
    // ... search / delete / rename / install_skill / create_note
    None
}
```
`strip_stopwords` removes action verbs + particles (打开/一张/吧/请/我) to leave the entity (e.g. 表格).

## Frontend Side
- Listen for the dedicated event; on receipt, build the same ToolInvocation card and run it — identical UX to a model-emitted call.
- Replace the streamed prose with a clean status line (`正在打开「表格」…`) so no garbage text shows.
- For **file-creation** tools: never send empty base64 — the backend will write a 0-byte corrupt file. Generate valid blank content client-side (e.g. exceljs for xlsx) and upload that.

## Common Mistakes
- **Double execution**: backend runs tool AND frontend card runs it → duplicate create_note. Fix: backend emits event only; frontend executes.
- **Empty base64**: `base64::decode("")` → 0 bytes, no error, corrupt file. Always generate real content.
- **Edit intents in the classifier**: let existing query-based edit extraction handle `edit_document`; don't synthesize empty edit args (conflicts with that path).

## References
- Semantic routing: https://github.com/AJHinter/semantic-router
- LangChain ToolSelector / tool calling: https://python.langchain.com/docs/concepts/tool_calling/
