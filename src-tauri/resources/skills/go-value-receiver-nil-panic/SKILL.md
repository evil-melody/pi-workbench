---
name: go-value-receiver-nil-panic
description: Diagnose and fix Go nil-pointer panics caused by methods on a nil pointer, value-receiver methods on a nil *T (SIGSEGV at method entry), `defer x.Close()` placed before the error check, and unconditional `return *ptr, err` on failure paths. Use when a service panics with "invalid memory address or nil pointer dereference" and the stack points into a getter/accessor or a defer line, especially when the receiver comes from an optional JSON field.
agent_created: true
---

# Go nil-receiver and nil-deref panic patterns

## When to use

A service crashes with:

```
panic: runtime error: invalid memory address or nil pointer dereference
[signal SIGSEGV: segmentation violation code=0x1 addr=0x0 pc=0x...]
```

and the stack's top frame is a **method call** (often a getter) or a **defer** line.
Typical trigger: a struct field deserialized from an optional JSON field is absent in
legacy/partial records, so the pointer is nil at runtime.

## The four traps

### 1. Value receiver on a nil pointer

```go
// BAD — the method body dereferences the receiver at entry
func (s StorageInfo) GetNFSConfig() cconfig.NFSConfig {
    json.Unmarshal([]byte(s.StorageConfig), &cfg)   // s is NaN — SIGSEGV here
    ...
}

var p *StorageInfo
p.GetNFSConfig()   // compiles fine, panics at runtime
```

Go auto-dereferences `p` for a value receiver, so this **compiles** and dies silently.
Fix both ends:

```go
// GOOD — pointer receiver + explicit nil guard
func (s *StorageInfo) GetNFSConfig() cconfig.NFSConfig {
    var cfg cconfig.NFSConfig
    if s == nil {
        logger.Errorf("GetNFSConfig: nil receiver, return empty config")
        return cfg
    }
    ...
}
```

Receivers that are only ever called on pointers (or addressable values) can be switched
without breaking callers — verify with a repo-wide build, and grep for method-expression
usage (`T.Method` as a function value) which does break.

Returning a zero value is safer than panicking, but it *hides* the bug: the caller then
fails with empty config. Pair the guard with a caller-side explicit check + clear error.

### 2. `defer x.Close()` before the error check

```go
sess, err := ssh.GetSession(info)
defer sess.Close()      // BAD — sess is nil when err != nil → panics on return
if err != nil { ... }
```

```go
sess, err := ssh.GetSession(info)
if err != nil { return ... }   // GOOD — check first
defer sess.Close()
```

Grep for `defer` lines followed by an `if err != nil` on the same resource — the ordering is
almost always wrong in at least one place.

**Also guard the `Close()` method itself** (nil-receiver check). The call-site ordering is a
property of *every* caller, and in practice only some get fixed — one grep on a real repo found
**7 sites with the identical defect while 1 had already been "fixed"**. A `Close()` that returns
immediately on a nil receiver turns all of them into harmless no-ops:

```go
func (s *CSession) Close() {
    if s == nil { return }   // don't rely on every call site being written correctly
    ...
}
```

Structural audit (catches ordering, not just the panic report):

```sh
grep -rn -B7 "defer .*\.Close()" --include=*.go ./internal ./pkg
# every hit must show `if err != nil { ... return }` ABOVE the defer
```

### 3. Unconditional `return *ptr, err`

```go
ret, err := helper(...)     // helper returns (nil, err) on failure
return *ret, err            // BAD — dereference before the caller sees err
```

```go
ret, err := helper(...)
if err != nil { return 0, err }
if ret == nil { return 0, nil }
return *ret, nil
```

An error return value must be consumed before any function returns a dereferenced result.

### 4. Partial rebuild of a struct that is written back

Not a panic but the same family: rebuilding a struct instead of mutating the existing value
silently drops fields when the result is persisted.

```go
h.info = &ProtocolInfo{StorageInfo: si}            // BAD — protocol_spec lost on write-back
existing := decode(h.ORM.ProtocolInfo)
existing.StorageInfo = si                          // GOOD
h.info = &existing
```

## Procedure

1. **Read the panic line**, not the goroutine name. `addr=0x0` + top frame in an accessor
   means nil receiver; top frame on a `defer` line means trap 2.
2. **Find where the pointer comes from.** For JSON-derived structs, grep the writer: if the
   producer never sets the field, legacy rows have it absent forever. Fix the producer **and**
   guard the reader.
3. **Guard at the root** (pointer receiver + nil check) so every caller benefits, then make
   the *business* layer report a real error — a zero-value config fed into a connection
   attempt produces a confusing "no such host".
4. **Centralise the fallback.** If several call sites need "field missing → look it up from
   DB", extract one function and share it; duplicating it is how one copy keeps an old bug
   (e.g. a lookup that lost its `region` filter).
5. **Fix all siblings in one pass.** Once you have found one instance of a trap, run the
   structural grep for that trap repo-wide and fix every hit before reporting done.
   Half-fixes are the norm here: the same `defer`-before-`err` block is usually copy-pasted
   across every handler that opens the same resource, and the next user-triggered path will
   crash on the copy you left behind.
6. **Test with RED first.** Reproduce the panic in a test before fixing:
   ```go
   var s *StorageInfo
   _ = s.GetNFSConfig()   // RED: panics
   ```
   Then assert the contract: nil → zero value / explicit error, never a panic.
   For the fallback path, assert both "fills when missing" and "does not query when present"
   (the second one needs an *empty* DB to prove the fast path).
7. **Verify**: package tests + a repo-wide `go build ./...` (receiver changes are
   compile-time visible), plus `gofmt -l` on touched files.

## Gotchas

- `go test` reports a panicking test as `[FAIL]` with the stack — that *is* a valid RED.
  Do not skip the reproduction just because "it's obviously nil".
- A panic in a background worker/goroutine takes down the **whole process**
  (daemon scheduler, cron loop). Treat it as P0 even if the triggering request looks harmless.
- The panic frame is often one layer *below* where the nil came from. Fixing only the top
  frame leaves the other call sites of the same accessor exposed — grep all call sites.
- Nil-safe getters plus a swallowed error can turn a crash into a silent wrong result.
  Always add the caller-side `if err != nil`.
