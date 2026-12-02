---
name: agent-front-add-backend
description: >
  This skill should be used when integrating a new external Go backend service
  (returns envelope { code, message, data }) into the agent-front admin package.
  Triggers: "接入新后端", "新增服务到前端", "前端接 XX 服务", adding an Alova instance + request
  helper, wiring env vars + gateway route + router + sidebar, or mirroring how
  knowledge-service / multimedia-service are consumed by admin.
agent_created: true
---

# Add a new backend service to agent-front (admin)

The admin package (`packages/admin`) already integrates several independent Go
backends (knowledge-service, model-service, governance-service, multimedia-service).
Any new backend that returns the same `{ code, message, data }` envelope is
wired in **exactly the same way**. Follow these steps in order.

## 1. Environment variables
`packages/admin/.env.development` (dev) and `.env.production` (prod).
Dev value goes through the Vite `/api` proxy → gateway `proxy.go:8081` → backend.
```bash
# dev
VITE_XXX_API_URL=/api/xxx/v1
# prod (mirror knowledge: drop /api + /v1)
VITE_XXX_API_URL=/xxx
```

## 2. Gateway route (dev only)
Root `proxy.go` has a `routes` regex map consumed by `OAuthMiddleware`.
Add one line so `/api/xxx/*` reaches the backend port:
```go
"^/api/xxx/": "http://127.0.0.1:80XX",
```
Without this the request falls through to the default `dev.whaleflux.com` host.

## 3. Alova instance + request helper
In `packages/admin/src/services/api.ts`, add an instance mirroring `knowledgeApi`
(envelope unwrap → return `data`; throw on `code !== 0` or `!response.ok`) and a
`xxxRequest<T>(method, url, data?)` helper mirroring `knowledgeRequest`
(use `meta: { isXxx: true }`, dispatch GET/DELETE/PUT/PATCH/POST).
Import `MockToken` for the `Bearer` header.

## 4. Shared types
Create `packages/shared/src/types/xxx.ts` with all DTOs (snake_case to match
backend JSON). Add `export * from './xxx';` to `packages/shared/src/types/index.ts`.
**Avoid name collisions** with existing exports (e.g. `./user` already exports
`AuditLog` → rename to `MultimediaAuditLog`). Run `pnpm typecheck` (shared) after.

## 5. Service module
In `packages/admin/src/services/index.ts`, add the new type names to the top
`import type { ... } from "@shared/types"` block, then append an
`export const xxxService = { ... }` object whose methods call `xxxRequest<T>(...)`
grouped by domain (mirror `knowledgeService` / `multimediaService`).

## 6. Router + sidebar
- `packages/admin/src/router/index.ts`: add a child route under the admin layout,
  `component: () => import("@/pages/Xxx/index.vue")`.
- `packages/admin/src/components/layout/AdminLayout.vue`: add an item to `navItems`
  (pick a `lucide-vue-next` icon) and import that icon at the top.

## 7. Pages
Create `packages/admin/src/pages/Xxx/index.vue` (tab container) + `tabs/*.vue`.
Reuse `NeuModal.vue`, `useToast()` (`@/composables/useToast`), and the
Tailwind tokens already in use (`bg-bg-card`, `border-border`, `text-text-primary/muted`,
`accent-blue/green/purple`, `text-red-500`, `text-amber-500`).
For optional ECharts use `echarts` + `vue-echarts` (already deps).

## Graceful degradation for stub endpoints
Backends frequently ship routes as stubs that return `code 60003/60052`
+ `"... not implemented"`. Create a small `helpers.ts` exporting:
```ts
export function isStubError(e: unknown): boolean {
  const msg = (e as { message?: string })?.message ?? String(e);
  return /not implemented|6000[0-9]/.test(msg);
}
```
Wrap every action in a `guard()` that, on stub error, shows an inline
「能力未实现（后端桩）」notice instead of a toast/error — never crash.

## Verify
```bash
CI=true pnpm --filter @taiyuan/admin typecheck   # vue-tsc --noEmit (covers templates)
CI=true pnpm build:admin                           # full vite build
```
Both must pass before reporting done.
