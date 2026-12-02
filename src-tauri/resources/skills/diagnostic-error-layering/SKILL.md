---
name: diagnostic-error-layering
description: Use when an API/service reports the same opaque error for many different root causes (e.g. "connect failed", "not enough storage", "operation failed") and the real cause is only visible in server logs, OR when a hard-prerequisite step "logs an error and continues" so the visible failure points at its consequence (e.g. a self-bootstrapping operator that silently 403s on CRD creation, then dies with "failed to wait for caches to sync"), OR when a read/list call succeeds but the next write call is rejected as unauthenticated (the list endpoint may be anonymous-readable — always pick a probe that must fail anonymously). Rewrites the error path so each failure class is distinguishable, keeps the underlying error visible, converts silent downgrades into fail-fast with a copy-pasteable remedy, and never leaks credentials.
agent_created: true
---

# Diagnostic error layering

## When to use

- A user reports an error whose text can't distinguish causes, and you have to read server logs to know what actually happened.
- The same message covers unrelated failures (missing config / auth failure / network timeout / resource missing / permission denied).
- You introduced `fmt.Sprintf("<fixed text>")` in an error response while `logger.Errorf` right above holds the real `err`.
- An error message omits the resolved value (absolute path, region, cluster, resolved host) needed to locate the problem.

Symptom pattern in the API layer:

```go
if err != nil {
    logger.ErrorfWithCtx(c, "... error: %v", err)              // real cause is here
    return nil, cerror.NewCommonEApiError("connect failed", …)  // user sees this
}
```

## Principle

An error message is the first-line diagnosis tool. One message per failure class;
the underlying error always travels with it; resolved/derived values are included;
credentials never are.

## Procedure

1. **Inventory the failure classes** for the operation, from the code path:
   not-found / wrong-state / config-missing / credentials-missing / connect-failed /
   protocol-unsupported / path-missing / permission-denied. They must be mutually exclusive.
2. **Promote constant sub-errors to sentinels** in the low-level package so callers can branch:
   ```go
   var (
       ErrNoUser = errors.New("no user configured")
       ErrNoAuth = errors.New("no auth method provided (password or key required)")
   )
   ```
   Return the sentinel itself (`return nil, ErrNoAuth`) — never `fmt.Errorf("...")` with the same text,
   otherwise `errors.Is` on the caller side silently stops working.
3. **Branch at the call site** into distinct messages; keep the original error appended:
   ```go
   if errors.Is(err, pkgs.ErrNoAuth) {
       return fmt.Errorf("<op> credentials not configured: %v", err)
   }
   return fmt.Errorf("<op> connect failed: %s: %v", address, err)
   ```
4. **Add resolved context**: absolute path after path-join, resolved host:port, region, cluster,
   instance id — whatever the user must know to act. Extract a pure formatter so it is unit-testable:
   ```go
   func remoteOpError(op, absPath, reqPath, basePath string, err error) string
   ```
5. **All sibling operations share the formatter** (browse / mkdir / delete / stat / open / upload),
   so the layer is consistent instead of fixing only the one reported.
6. **Never leak secrets**: pass through only host:port, path, protocol, ids. Do not include
   password / token / key / connection strings in either the response or the log.
7. **Test it** — pure-function tests are enough and cheap:
   - underlying cause text appears in the output;
   - each failure class yields its own distinguishing phrase;
   - two classes are not collapsible into one message;
   - same-path case does not print redundant context.

## Two independent links must not be used to prove each other

The most expensive misdiagnosis in this family: a user says *"step A works, so the credentials
must be fine — why does step B fail?"* when A and B use **different transports, different
address fields, and different ports**.

Real case (NFS storage): mounting runs `mount -t nfs <host>:<path>` on a **target node** via the
kernel — no SSH account at all. File browsing/upload runs **SFTP over SSH** from the control-plane
service, using `ssh_host` + `ssh_port` (+ user/password|key). `host` and `ssh_host` may be two
different machines (data port vs management port). So "mount succeeded" proves nothing about SSH.

When you hit this shape:

1. **Enumerate every path that touches the resource** and tabulate it — transport, execution
   location, which config field, which credential:
   `mount (kernel NFS, on node, host, no creds)` vs `capacity stat (SSH, in service, ssh_host, creds)`
   vs `file ops (SFTP, in service, ssh_host, creds)`. The table is the deliverable; it usually
   ends the debate immediately.
2. **Log the resolved target on every request**, including *which config record* was selected and
   from where (`source=embedded` vs `source=table_fallback`), plus **all** competing address fields
   (`host=… ssh_host=… port=…`). This is what separates "picked the wrong server" from "picked the
   right server, it refused us" — and it must never contain credentials.
3. **Check whether the selection criteria differ between paths.** A lookup that lost a filter
   (e.g. `region`) on one path but not the other will silently pick a *different* server, producing
   exactly the "A works, B doesn't" symptom.
4. **Order classification branches specific-first.** A broad substring match swallows narrower
   classes: `ssh: handshake failed: ssh: unable to authenticate, …` starts with `handshake failed`,
   so matching that first reports "wrong port" for what is actually an auth failure — sending the
   user in the wrong direction. Put the specific class above the generic one and **test that pair**.
5. **DNS/connection-level honesty.** Distinguish "TCP connected but the peer closed during
   protocol negotiation" (`handshake failed: EOF` / server-side
   `kex_exchange_identification: Connection closed by remote host`) from "connection refused" and
   "timeout". The first means something *is* listening — suspect wrong port, source-IP
   restrictions / fail2ban, or concurrency limits (`MaxStartups`), rather than "the server is down".

### Corollary: the probe endpoint itself may be lying

The same trap lives *inside one service*. If the "step A works" evidence is a **read** call, check
whether that endpoint actually requires authentication — many products let anonymous callers list
resources (returning only public ones, i.e. an empty list for private data). Then "A succeeded"
is not weak evidence for credentials; it is **no evidence at all**, and the failure gets pushed
onto the next write call, where it looks like a different problem.

Real case (Harbor registry, same bug reported twice): `GET /api/v2.0/projects` does **not** call
`RequireAuthenticated` — anonymous gets `200` plus an empty list — while `POST /api/v2.0/projects`
does, and its **only** 401 path is that check. So stale credentials produced
`ensure harbor project X failed: create project failed: 401`, i.e. "creating projects is broken",
and the "list worked" observation kept pushing the investigation toward "does the project exist?".

Rules:

1. **Pick a probe that must fail anonymously.** Prefer an identity/whoami-style endpoint
   (`GET /users/current` in Harbor: 401 anonymous, and `200` returns `username` + `sysadmin_flag`).
   Only a `200` there proves the credential is accepted.
2. **Run the probe before the mutating step**, and *stop* if it fails — otherwise the credential
   error keeps being reported at whichever write happens to come next.
3. **Record the verified identity in the message** ("身份预检已通过：用户=admin 系统管理员=true").
   If the write is still rejected as unauthenticated afterwards, the message must say the result is
   self-contradictory and point at an intermediary (proxy/gateway rewriting `Authorization`, or a
   different instance behind the same name) instead of sending the user back to the config file.
4. **Name the trap in the message.** Users (and future you) will otherwise re-derive the false
   "list worked" conclusion. One clause is enough: "the list endpoint answers 200 for anonymous,
   so a successful query does not prove the credentials are valid."
5. **Make config resolution observable without printing secrets.** Log `env name -> struct field`
   for every applied override (never the value). This splits "the env never matched, so the baked
   default was used" from "the env matched and the value is wrong" — two completely different fixes.

## Silent downgrade — the worst failure mode

A variant that costs hours: a startup/self-healing step **logs an error and continues**, and the
process then dies (or misbehaves) somewhere unrelated, so the visible error points at the
*consequence* instead of the cause.

Real case: an operator self-bootstraps its own CRDs at startup. RBAC was missing, so the
bootstrap got `403` — but the code only logged one ERROR and kept going. `controller-runtime`
then timed out syncing the informer cache and exited with:

```
failed to wait for imagebuildjob caches to sync kind source: *v1.ImageBuildJob
```

Nobody looks at ClusterRole when reading that line. The operator looked healthy-ish for a while
and the real cause (RBAC not updated because `rollout restart` doesn't touch cluster-scoped
objects) was invisible.

Rule:

- If the step is a **hard prerequisite** for the process to function, its failure must be
  **fail-fast**: print the cause plus a copy-pasteable remedy, then exit.
  "Log and continue" is only correct when the process genuinely still works — verify that claim
  before choosing it.
- Make the remedy **actionable**, not descriptive. Branch on the error class and emit the exact
  command:
  ```go
  if apierrors.IsForbidden(err) {
      fmt.Fprintf(&b, "  kubectl patch clusterrole %s --type=json -p='[{\"op\":\"add\",\"path\":\"/rules/-\",\"value\":%s}]'\n",
          managerRoleName, rbacRuleJSON)
  }
  ```
  Extract it as a pure `Remediation(err error) string` so it is unit-testable, and test every
  branch (forbidden / not-found / generic → never empty).
- When a "skip" flag exists (e.g. `INSTALL_CRDS=false`), do **not** turn it into "skip all
  checks": keep a **read-only preflight** so the same cause still surfaces at startup.
- Cluster-scoped objects (CRD, ClusterRole, webhook config) are **not** updated by rebuilding an
  image or restarting a Deployment. Any docs about self-bootstrapping must say this explicitly —
  it is the most common false assumption in the field.

## Gotchas

- `%v` on a wrapped error preserves the chain; `err.Error()` at a distant layer loses it.
- Fixed text placed *before* the real error still hides it if it is thrown away (`fmt.Sprintf("x failed")` with no `%v`).
- Client-side fixed text is worse than server-side: it turns a 5-second diagnosis into a log hunt.
- Error codes and HTTP status should stay stable while messages get richer — do not change the code a UI branches on.
- **A "generic" protocol error code is a message-loss bug you can partly undo.** OpenSSH's
  `sftp-server` folds most errno values into `SSH_FX_FAILURE`, so `EEXIST` / `EPERM` / `ENOSPC`
  all render as `sftp: "Failure"`. You cannot recover the errno, but you *can* pre-check the
  distinguishable cases (target already exists → make the op idempotent; parent missing → name the
  missing parent) and attach the known candidate meanings to whatever is left. Do not silently
  retry — but do consider a documented escalation path (e.g. retry via `sudo mkdir`) and report
  every attempt in the error.
- **Idempotency is a diagnostic fix**: "create X" failing because X already exists is not a real
  failure. Making it a success removes the single most common opaque error without hiding anything.
- A "credentials not configured" case is usually a different team/action than "connect failed": keep them apart.
- **A panic is the extreme case of losing the layer**: `nil` dereference collapses every failure
  class into "process died, restarting". Guard nil before the *cause* is discarded — see the
  value-receiver trap in `go-value-receiver-nil-panic`.

## Verification

Run the touched package's tests plus a build. Then confirm the new response text by reading the
formatter's output for one representative error per class.
