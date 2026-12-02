---
name: vue-blank-page-diagnose
description: Diagnose a Vue 3 + Vite SPA that renders a blank page with no visible error (white screen, no console overlay). Use when the user reports "页面空白/白屏/打不开，没有报错". Covers the empirical render harness that catches runtime/render-time throws that build and dev-transform checks miss.
---

# Vue Blank Page Diagnose

## When to use
- Vue 3 + Vite (or Nuxt SPA) page is blank/white with no visible error.
- "打开一片空白，也没有报错" / "白屏" / "页面打不开".

## Mental model
A blank SPA is almost never "nothing happens". It is one of:
1. **Compile error** → Vite shows red overlay (dev) — user would see it. So if truly "no error", it's usually NOT this.
2. **Module-eval runtime throw** at import time (browser-only code, e.g. `window`/`document`/`localStorage` at module top-level). `vite build` BUNDLES but does NOT execute module top-level code → build passes, dev transform (syntax only) passes, but browser throws on import → lazy route import rejects → route renders nothing.
3. **Render-time throw** in a component's setup/template. Build & transform miss it; only surfaces when the component actually renders in the browser.
4. **Environmental**: stale/broken Vite dev server (HMR stuck), browser cache of old bundle, or `npm run preview` (production = no error overlay, errors only in console).

## Diagnostic sequence (DO THIS, don't just read code)

### Step 1 — rule out compile errors
```
vite build    # or: npm run build
```
If it fails, fix the template/type error. If it passes, the bug is runtime → continue.

### Step 2 — check dev-server module transforms (syntax only)
```
for f in src/main.ts src/App.vue src/views/TargetView.vue src/components/...; do
  code=$(curl -s -o /dev/null -w "%{http_code}" "http://localhost:5173/$f"); echo "$code $f"; done
```
⚠️ CAVEAT: Vite returns its SPA fallback HTML (HTTP 200) for MISSING files under `/src`. A 200 here does NOT prove the file exists. Verify real existence with Glob/Read, not curl.

### Step 3 — empirically render the suspect component (catches render-time throws)
Build/transform cannot execute render. Use Vite middleware mode + SSR to actually render the component and catch throws:

```js
// ssr-probe.mjs  (run from the web project dir so `vite` resolves)
import { createServer } from 'vite';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { createPinia } from 'pinia';

const vite = await createServer({ root: process.cwd(), server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
try {
  const Comp = (await vite.ssrLoadModule('/src/components/Xxx.vue')).default;
  const { useStore } = await vite.ssrLoadModule('/src/stores/xxx.ts');
  const pinia = createPinia();
  const app = createSSRApp(Comp);
  app.use(pinia);
  // optionally seed store state to exercise the data-present branch:
  const store = useStore(pinia);
  store.currentProject = { id: 'p1', name: 'Proj', /* ...shape... */ };
  const html = await renderToString(app);
  console.log('RENDER OK, len=', html.length);
} catch (e) { console.log('RENDER THROW:\n', e.stack || e); }
await vite.close();
```
- Renders the component's setup + template. Any render-time throw surfaces here even though `vite build` passed.
- SSR **skips `onMounted`**, so this represents the INITIAL (empty store) render. To test the data branch, seed the pinia store before `renderToString`.
- Import `vue`/`pinia`/`vue/server-renderer` normally at top (Node loads their ESM builds); only `ssrLoadModule` the project's `.vue`/`.ts` source (Vite transforms those and externalizes deps). Do NOT `ssrLoadModule('vue')` — it wrongly inlines Vue's CJS entry and throws `module is not defined`.
- jsdom is NOT needed for SSR string rendering. (jsdom + full `app.mount` can flush vue-router lazy nav unreliably, so prefer rendering the component directly.)

### Step 4 — if still blank, make errors visible
Add a global runtime error overlay in `main.ts` so silent browser errors become visible:
```ts
function showErrorOverlay(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  const stack = err instanceof Error ? err.stack ?? '' : '';
  let el = document.getElementById('global-error-overlay');
  if (!el) { el = document.createElement('div'); el.id = 'global-error-overlay';
    el.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(20,20,32,.96);color:#ff8080;font:13px/1.6 ui-monospace,monospace;padding:24px;overflow:auto;white-space:pre-wrap';
    document.body.appendChild(el); }
  el.textContent = 'Runtime Error:\n\n' + msg + '\n\n' + stack;
}
app.config.errorHandler = (err) => showErrorOverlay(err);
window.addEventListener('error', (e) => showErrorOverlay(e.error || e.message));
window.addEventListener('unhandledrejection', (e) => showErrorOverlay(e.reason));
```
This converts "blank, no error" into a visible red error the user can paste back.

## What to tell the user
1. Hard refresh (Cmd/Ctrl+Shift+R) or `Ctrl+C` + restart `npm run dev` — fixes stale dev server / cached bundle.
2. Open DevTools Console (F12) and paste the actual error (with the overlay above, it now shows on-page).
3. Confirm the backend API (dev proxy target, e.g. :8000) is reachable.
4. If running `npm run preview` (production), note there is NO Vite error overlay — console is the only signal.
