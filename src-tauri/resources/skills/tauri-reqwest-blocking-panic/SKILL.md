---
name: tauri-reqwest-blocking-panic
description: "Diagnose and fix the Rust/Tauri panic 'Cannot drop a runtime in a context where blocking is not allowed' (tokio blocking/shutdown.rs). Use this when a Tauri or tokio app panics at runtime shutdown with that exact message, or when auditing reqwest::blocking usage inside async commands. The real cause is almost always a reqwest::blocking::Client being created and dropped on an entered tokio worker thread, not a dedicated std::thread runtime, which is safe."
agent_created: true
---

# Tauri / tokio "Cannot drop a runtime" panic

## When to use

- A Tauri (or any tokio) app panics with `thread 'tokio-rt-worker' panicked at .../runtime/blocking/shutdown.rs:51: Cannot drop a runtime in a context where blocking is not allowed`.
- Any code path mixes `reqwest::blocking` with async `#[tauri::command]` handlers or `tokio::task::spawn` tasks.
- Auditing existing code for safe blocking-client usage before a release.

## Root cause (verified by minimal reproduction)

`reqwest::blocking::Client` builds and owns its **own** tokio runtime internally. When
that client is **dropped on a thread where some tokio runtime is currently entered**
(i.e. inside an async worker / `#[tauri::command]` body / `tokio::task::spawn` task),
its internal runtime's `BlockingPool::shutdown` calls `try_enter_blocking_region`,
which fails because `CONTEXT.runtime.is_entered()` is true → panic.

What is SAFE (does NOT panic):
- Dropping the blocking client inside a **bare `std::thread`** (no runtime entered).
- Dropping the blocking client inside `tokio::task::spawn_blocking` (runs on the
  blocking pool, not an entered async worker).
- A **dedicated `tokio::runtime` created inside a `std::thread`** and dropped there —
  that runtime is NOT entered on the std::thread, so its own shutdown is safe.

What PANICS:
- Creating and dropping `reqwest::blocking::Client` directly inside an async
  command / `tokio::task::spawn` task body (the entered worker).

> Do NOT assume the panic comes from a "dedicated runtime's BlockingPool". A dedicated
> runtime dropped in a `std::thread` is safe. Reproduce first (see script) before
> rewriting the runtime architecture — the dedicated-runtime theory is a red herring.

## Fix patterns

Pick one per call site:

1. **Wrap the blocking call in `spawn_blocking`** (preferred when the enclosing
   function is already `async`):
   ```rust
   let result = tokio::task::spawn_blocking(move || {
       let client = reqwest::blocking::Client::builder().build().unwrap();
       // ... use client ...
       client.get(url).send() // client dropped here, on blocking-pool thread = safe
   }).await.unwrap();
   ```
2. **Isolate in a bare `std::thread` + join** (preferred when the enclosing function
   is sync and you cannot `.await`):
   ```rust
   let result: Option<serde_json::Value> = std::thread::spawn(move || {
       let client = reqwest::blocking::Client::builder().build().ok()?;
       client.get(url).send().ok()?.json::<serde_json::Value>().ok()
   }).join().unwrap_or(None);
   ```
3. **Convert to async `reqwest`** (`reqwest::Client`, `.await`) — eliminates the
   internal runtime entirely. Best for hot paths, but requires the function and its
   callers to be `async`.

For Tauri commands: wrap the sync function in
`tauri::async_runtime::spawn_blocking(move || the_sync_fn()).await`.

## Verification checklist

- Reproduce first with `references/repro.rs` (compile + run) to confirm which pattern
  panics and which is safe on the exact tokio/reqwest versions in use.
- After fixing, `cargo build` and confirm the binary no longer contains the old panic
  trigger (e.g. `strings`/`grep` for the removed code path) and contains the new error
  markers.
- When the full GUI flow cannot be run headlessly, the minimal reproduction IS the
  sufficient proof that the pattern is fixed.

## Common trap in this project

`check_model_partial_download` (commands/mod.rs) and `get_mlx_model_total_bytes`
(model_manager.rs) used `reqwest::blocking` and were reached from Tauri async workers
(frontend polls "partial download" state) → repeated panics that look like the MLX
download itself is broken. Wrap those in `spawn_blocking`. The MLX download
(`download_mlx_model`) itself uses **async** reqwest and is safe once run directly on
the Tauri runtime.
