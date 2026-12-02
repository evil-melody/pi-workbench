---
name: k8s-ownership-and-cleanup
description: Design or debug "delete the record, but the objects are still there" problems for CRD/operator workloads — deciding who owns Job/Pod/Secret, which TTL or RequeueAfter window applies, and how to make deletion actually cascade. Use when a user says "删了没清干净 / CR 还在 / Pod 还在 / Secret 残留", when an operator leaves failed CRs behind forever, or when adding a delete endpoint that also owns cluster-side objects.
agent_created: true
---

# K8s ownership & cleanup (CR / Job / Pod / Secret)

Core insight: **"delete" is a cross-plane operation.** A DB row, a CR, a Job, a Pod and a
Secret are five independent objects written by (often) three different owners. Deleting one
does *not* affect the others unless you built an ownership link or a cleanup schedule.
A user reporting "删了没清干净" is reporting a missing *design decision*, not a bug in the
delete call.

## Facts that decide the design

| Fact | Consequence |
|---|---|
| Only `Job` has `ttlSecondsAfterFinished` | Pod / Secret / CR have **no** free TTL — you must build it |
| Unmanaged Job's default delete propagation is `orphanDependents` | Deleting a Job can leave its Pod behind; always pass an explicit propagation policy |
| `DeletePropagationForeground` is what k8s' own TTL controller uses | Use foreground for CR/Job deletes that must reclaim children |
| `Owns(&corev1.Pod{})` only fires for **direct** owner | On a CR→Job→Pod chain it silently never fires; watch by label with `EnqueueRequestsFromMapFunc` instead |
| Secrets have no TTL and no GC unless `ownerReference` is set | A Secret created next to a CR leaks forever unless you adopt it |
| A failed CR with no TTL is permanent garbage | Failure paths need an explicit deadline, not just "keep the scene" |
| A reclaim step gated on a **delivery** (HTTP callback / webhook / notification) | Any delivery retry loop (30s for as long as the peer is down) silently blocks reclamation → a *finished* one-shot object sits in the cluster until the 24h fallback TTL |

## Decision rules

1. **Pick one reclaim path per object, write it down.**
   - Success path: delete the CR with `DeletePropagationForeground` → Job/Pod collected.
   - Failure path: annotate the failure time (`<domain>/failed-at`) and `RequeueAfter` the
     remaining window → delete with foreground cascade at expiry. Parse failure of the
     timestamp ⇒ treat as expired (never leave an undeletable object).
2. **Each object ends on its own condition — never chain A's reclamation to B's delivery.**
   The symptom is a `Succeeded 1` Job visible in the cluster minutes/hours after the work
   finished. Real cause: success was written as one chain
   `read artifacts → write terminal status → callback delivered → delete CR (cascades Job/Pod)`,
   and the callback *must* retry on failure (otherwise the control plane never learns the
   result). So "peer unreachable" blocks the whole recycle chain while the 24h fallback TTL
   quietly keeps the carrier alive.
   Split it: **carrier (Job/Pod) is deleted on "artifacts already read", in the same reconcile
   pass** — that ordering is guaranteed by the controller itself; **CR** still waits for the
   callback (it holds `status.message` and the retry entry point). If the carrier delete
   fails, tighten its TTL to a short explicit window as a fallback instead of relying on the
   24h value.
   > This does **not** contradict "never set `ttlSecondsAfterFinished: 0`": that rule forbids
   > handing reclamation to k8s' TTL controller, which does not know you still have to read
   > the artifacts. An explicit delete *after* reading is order-safe.
3. **Window length = how long the *dependent feature* needs it**, not "how long a human needs
   to look". If a retry endpoint patches the CR's status, the CR must outlive retry
   (e.g. default 24h). Logs live in the Pod, so the Pod may go much earlier (e.g. 30 min).
   Different windows for different objects is correct — do not unify them for tidiness.
4. **Prefer k8s GC over operator-side deletes for stragglers.** Give the Secret an
   `ownerReference` pointing at the CR (idempotent "adopt" call right after the CR is created;
   error if the CR UID is empty) rather than granting the operator extra delete permissions.
5. **API-side delete must clean cluster objects before the DB row**, and must be tolerant:
   NotFound = success; any cluster-side error = log Warn and *still delete the DB row*
   (a "record you can never delete" is worse than a leftover object).
6. **Never assume the requester can see the difference.** Write the cleanup scope into the
   confirm dialog ("also deletes X, Y, Z") — cheapest guard against mis-expectation.

## Verify it, don't assume it

```bash
# after deleting the record
kubectl -n <ns> get <cr> <name>                        # expect NotFound
kubectl -n <ns> get pods -l <owner-label>=<name>       # expect empty (foreground cascade)
kubectl -n <ns> get secret <name>-<suffix>             # expect NotFound (ownerRef GC)

# one-off sweep of historical leftovers (no TTL existed when they were created)
kubectl -n <ns> get <cr>                               # diff against DB: unknown ids = leftovers
kubectl -n <ns> delete <cr> <name> --cascade=foreground
```

Regression guards (write into an **already tracked** test file):
- delete call uses the foreground policy (assert the option, not the outcome);
- missing objects are treated as success;
- empty id is a no-op;
- adopt is idempotent and tolerates a missing Secret / empty UID;
- failure-path window: one case for "just failed → requeue", one for "window elapsed → delete",
  one for "bad timestamp → delete now";
- **one-shot carrier on success**: run the real `Reconcile` against a succeeded workload
  (fake client + `WithStatusSubresource` if the CR has a status subresource; without it
  `Status().Update` fails with `not found` and the probe silently asserts nothing) and assert
  the Job **and** the CR are gone — plus the negative case "job still `Active` ⇒ must NOT be
  deleted".

**Mutation checks (mandatory):**
- flip `Foreground` → `Background` and confirm the guard goes RED;
- remove the success-path carrier delete and confirm the guard goes RED with
  `carrier still in the cluster` (a green test here would mean the guard only checks the CR,
  which the callback path deletes anyway — the exact bug this rule exists for).

A cleanup test that stays green either way is not a guard.
