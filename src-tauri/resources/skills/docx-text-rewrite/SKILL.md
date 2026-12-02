---
name: docx-text-rewrite
description: Rewrite/translate only the TEXT inside a .docx (or .doc) while preserving ALL formatting — paragraph layout, fonts, bold/red highlights, line breaks, tables, textboxes. Use when a user says "only change the words, don't touch the layout/formatting" on a Word doc, especially resumes/CVs or branded templates.
---

# docx-text-rewrite — format-preserving text edit

## When to use
- User wants text rewritten (polish, translate, re-target to a job description, etc.) but **explicitly fears layout breakage** ("只改文字，别改排版").
- The doc is a `.docx`/`.doc` with rich formatting: bold labels, red metric highlights, soft line breaks (`w:br`), textboxes, tables.

## Hard-won lessons (read before coding)
1. **Route via `tencent-docs-routing` then `tencent-local-office-edit`** for any local Office content work. But the MCP editor's `doc_find`/`doc_replace_text` is unreliable for: (a) long paragraphs split across multiple `<w:r>` runs, and (b) docs that store every paragraph **twice** via `mc:AlternateContent` (`mc:Choice` + `mc:Fallback`). Prefer **direct `word/document.xml` rewrite with lxml** for anything non-trivial.
2. **Dual-branch trap**: many Word docs (esp. resumes exported from design tools) wrap each textbox in `<mc:AlternateContent>` with identical `Choice` and `Fallback` copies. Editing only one branch leaves stale duplicate text. **Rewrite both** — simply iterate every `w:p` in the document; both branches' paragraphs will be visited and matched.
3. **Only change `w:t` text.** Keep `w:pPr` (paragraph props) and each run's `w:rPr` (formatting) untouched. Rebuild a run only when you must split/merge for bold/red segments; copy the source run's `rPr` via `copy.deepcopy`.
4. **Line breaks `w:br` are invisible layout** — preserve them. They live *inside* a run, interleaved with `w:t`. Map each old break offset to the new text by anchoring to the **longest trailing substring of the old prefix that still survives verbatim in the new text** (labels like "项目描述：" / "项目业绩：" are preserved). Drop only leading/trailing breaks.
5. **Boundary break bug**: when splitting segments at a break offset, use `s <= bp <= e` handling, NOT strict `s < bp < e`, or a break sitting exactly on a segment boundary is silently dropped.
6. **Bold/red templates**: for mixed paragraphs, define a `BOLD_SPEC` keyed by old-text substring → `{b:[...], br:[...], r:[red metric substrings], o:[bullet glyph]}`. Match the spec by **containment (`key in old_text`) + merge all hits**, because long textboxes pack 描述+业绩 into one paragraph whose text doesn't start with any single key. Rebuild runs from the new text using the spec; copy `rPr` from the longest old run of the matching style (`b`/`br`/`r`/`o`). Fall back per-style to the nearest available template.
7. **lxml env**: managed Python (`/Users/tatsuma/.workbuddy/binaries/python/versions/3.13.12/bin/python3`) has no lxml; create venv `/Users/tatsuma/.workbuddy/binaries/python/envs/default` and `pip install lxml`.

## Canonical script shape (`xml_rewrite.py`)
- `PAIRS = [(old_text, new_text), ...]` — every `old_text` must be **exactly** the concatenated `w:t` of a real paragraph (dump them first with lxml).
- `rewrite_paragraph(p, old, new, spec, stats)`:
  - `txt = ''.join(t for t in p.iter(W+'t'))`; skip if not in targets.
  - `uniform = len({vis_sig(r) for r in runs}) == 1`.
  - If uniform: keep runs, redistribute new text proportionally across existing runs (each keeps its `rPr`).
  - Else: `build_segments(new, spec)` → list of `(style, text)`; `emit()` rebuilds runs, inserting `w:br` at mapped offsets, using `rPr` templates per style.
  - Remove old runs (`w:r`/`w:hyperlink`/`w:fldSimple`/`w:proofErr`) but **keep `w:pPr`**.
- Repackage zip preserving all other parts' metadata.

## Verification (run after every rewrite)
- `verify2.py`: for each pair, assert old text gone, new text present, and `w:br` count per occurrence matches old (by text identity, NOT paragraph index — indices shift after rewrite).
- `final_verify.py`: Choice vs Fallback `w:p` text multisets equal; `zipfile.testzip()` OK; spot-check bold runs exist.
- `final_red_check.py`: every `BOLD_SPEC` red substring appears inside *some* red (`FF0000`) run of its paragraph.
- Open with `python-docx` `Document(path)` — must not raise (content is in textboxes so `d.paragraphs` may be empty; that's fine, the parse succeeding is the signal).

## Gotchas
- `doc_replace_text` error `range [a,b) covers <text>` ⇒ paragraph spans multiple runs; switch to XML rewrite.
- Never rely on paragraph *index* for before/after comparison — rewrite changes run counts; compare by text content.
- Keep a `.bak.docx` before touching anything.
