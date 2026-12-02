---
name: ui-visual-regression
description: "用真实浏览器渲染构建产物做 UI 回归验证——截图巡检 + 几何断言 + 打桩 IPC 的全流程交互断言。当 typecheck/build 全绿但用户仍报「样式错乱 / 按钮变形 / 文字竖排 / 布局崩了 / 点了没反应」，或改动了全局 CSS、新增页面、重构布局、改了目录/项目等状态编排后使用。静态检查抓不到纯视觉回归与渲染期崩溃，必须真实渲染。"
agent_created: true
---

# UI 视觉回归验证

## 何时用（触发条件）

- 用户反馈「样式错乱」「按钮变形」「文字竖排」「点不动看起来像卡死」，而 `typecheck` / `build` 全绿。
- 改动了**全局样式文件**（非 scoped 的 `.css` 被入口 import）——这是最高危场景。
- 新增页面 / 重构布局 / 调整 UI Kit 组件后。
- 交付前想给出「不只是编译过了」的证据。

**核心判断**：静态检查证明不了「按钮没被压成方块」。真实发生过：一个功能模块的样式表**全局**定义了 `.tool-btn { width:30px; height:30px }`，把另一个页面的带文字按钮压成方块、文字竖排——三道静态闸门全绿却没拦住。只有真实渲染能发现。

## 最小可行方案（无第三方依赖编排）

不装 Playwright 浏览器，直接用**本机已装的 Chrome** + `playwright-core`：

```js
// 1) 起一个只服务 dist 的静态 http server（Node 内置 http，防目录穿越）
// 2) chromium.launch({ executablePath: <本机 Chrome> })
// 3) page.goto(`http://localhost:PORT/#/route`)，SPA 用 hash 路由
// 4) 几何断言 + 截图
```

参考实现（可直接复制改造）：`pi-workbench/scripts/visual-check.mjs`，已挂 `pnpm verify:ui`。

## 关键坑（都踩过）

1. **浏览器路径**：不要假设 `playwright` 自带浏览器已下载。按候选列表探测本机 Chrome：
   - macOS: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`
   - Linux: `/usr/bin/google-chrome`、`/usr/bin/chromium`、`/usr/bin/chromium-browser`
   - 允许 `CHROME_PATH` 环境变量覆盖。

2. **`playwright-core` 装在别处**：ESM 项目里 `import 'playwright-core'` 不走 `NODE_PATH`。用
   `createRequire(import.meta.url)` 包一层 `require('playwright-core')`，CJS 解析规则才会认 `NODE_PATH`。

   实践顺序（照这个走，别一上来就改项目 `package.json`）：
   - **先看脚本有没有自带逃生口**。`scripts/visual-check.mjs` 认 `PLAYWRIGHT_PATH=<node_modules 目录>`，
     指向任意已有安装即可，**不必给项目装依赖**：
     `PLAYWRIGHT_PATH=~/.workbuddy/binaries/node/workspace/node_modules node scripts/visual-check.mjs`
   - 没有逃生口时，把 `playwright-core` 装到**隔离工作区**（不要污染项目 / 全局）：
     `cd <isolated-workspace> && npm install playwright-core`，然后 `NODE_PATH=<该 workspace>/node_modules`。
   - **`npm install` 报 `ENOTEMPTY: directory not empty, rename ...`**：目标 `node_modules/<pkg>` 里
     有上次中断留下的残目录。先 `rm -rf` 那个包目录再装；装完验证
     `ls <workspace>/node_modules/playwright-core/package.json` 存在再跑脚本——报错被 `| tail -6`
     截断时很容易误判成「装好了」。
   - **`playwright-core` 不是项目依赖就一定会被 prune**：`pnpm install` 之后它消失，`verify:ui` 直接
     报「未找到 playwright-core」。这是预期行为，不是脚本坏了——用上面的路径方式重跑即可。

3. **断言要落到几何，不要只看图**：`boundingBox()` 是能自动拦住回归的关键。
   ```js
   const b = await page.locator('.market-tools .tool-btn').first().boundingBox()
   assert('按钮未被压成图标方块', b.width > 40, `width=${b.width}px`)
   ```

4. **交互缺陷要真交互，不能只查属性**：`disabled` 属性为 `false` 证明不了「字进得去」。
   ```js
   await input.click(); await page.keyboard.type('冒烟测试')
   assert('输入框能收到键入内容', (await input.inputValue()).includes('冒烟测试'))
   ```
   同理，Tauri/Electron 桌面应用在**浏览器预览**下 IPC 全缺，恰好是验证「降级文案是否诚实」的最佳环境：
   断言页面上**不该出现**占位假数据（如硬编码余额 `96.28`、角标「演示」）。
   纯截图需要人眼比对，几何断言能进 CI、能防回归。

5. **下拉/弹层类的缺陷要看「相对宽度」**：菜单被钳成触发器宽度时选项会竖排。
   断言 `menu.width > trigger.width`，而不是断言绝对像素。

5b. **`isVisible()` 不看是否在屏内 —— 浮层必须断言 `boundingBox()`**。
   真实踩过：`position: fixed` 的菜单忘了算坐标，按静态位置落到了**页面末尾**（视口下方 y = 视口高）。
   `isVisible()` 返回 `true`（它有非空尺寸）、`innerText()` 也读得到内容 → 断言全绿，用户**什么都看不到**。
   ```js
   const box = await page.locator('.ws-menu').first().boundingBox()
   const vp = page.viewportSize()
   assert('菜单位于视口内', box.y >= 0 && box.y + box.height <= vp.height + 1
     && box.x >= 0 && box.x + box.width <= vp.width + 1,
     `menu=(${box.x},${box.y}) ${box.width}x${box.height} vp=${vp.width}x${vp.height}`)
   assert('菜单水平对齐触发器', Math.abs(box.x - triggerBox.x) <= 48, `menu.x=${box.x}`)
   ```
   凡是 Teleport / portal / fixed 定位的浮层（下拉、气泡、右键菜单、tooltip），
   一律加「在视口内 + 对齐锚点」两条几何断言。
   **注意**：这类 bug 只有**打开浮层后截图**才能发现——所以交互类断言之后要补一张 `await shot(...)`，
   否则报告里只有文字，看不出「元素在屏外」。

6. **浏览器预览缺后端 IPC 属预期**：非桌面运行时下 `invoke` / fetch 会抛错，
   `pageerror` 收集到异常**不应判为失败**，只提示。要把「环境性错误」和「渲染性错误」分开。

7. **作用域污染要成对断言**：修复全局类名污染时，既要断言「受害页面恢复正常」，
   也要断言「原页面没被误伤」（例：能力中心按钮 52px、运行层图标按钮仍 30px）。

8. **「点了没反应」只能靠全流程交互断言抓住**（本类缺陷最贵的一课）。
   真实事故：菜单渲染里 `shortPath(p.path)` 对 **`path = null`** 的项目调 `.replace()` 抛
   `TypeError`，Vue 捕获后**只往 `console.error` 打一行**（DOM 里连菜单都不出现），
   用户侧表现就是「点了没反应」。而当时的断言只覆盖了「空项目列表」这个分支 → 全绿放过。
   做法：
   - **复刻真实 store**：先从磁盘读真实数据（桌面应用的数据目录，如
     `~/Library/Application Support/<bundle-id>/*.json`），把**真实形状**（尤其是 `null` 字段、
     空数组）喂进打桩 IPC。`null` 字段往往是渲染崩溃的头号来源。
   - **打桩 Tauri IPC**（`window.__TAURI_INTERNALS__.invoke` + `transformCallback`），
     并**给未覆盖的命令返回真实形状**（`role_list: []`、`fs_read_dir: []`…）。
     统一返回 `null` 的空桩会自己造出 `Cannot read properties of null (reading 'length')`，
     把真缺陷淹掉；还要补 `window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener(){} }`，
     否则路由切换（组件卸载 → 退订事件）会抛 `unregisterListener of undefined`。
   - **双通道收错误**：`page.on('pageerror')` + `page.on('console', m => m.type()==='error')`。
     只看前者会漏掉一整类「Vue 渲染期异常」。
   - 断言链条按用户视角写：**点下去 → 应当发生的副作用真的发生了**（打了哪个 IPC、参数对不对）
     → 界面进入下一状态（Hero 卸载 / 头部文案变化）。只断言「元素存在」等于没断言。

9. **纯前端交互逻辑用 jsdom 真挂载组件**（比反复重启浏览器快得多）：
   `vitest` + `@vitejs/plugin-vue`（vitest 的独立配置默认不带 vue 插件，要显式加）+
   文件头 `// @vitest-environment jsdom`；用 `vue` 自带的 `createApp(...).mount(el)` 挂载
   （不必引入 `@vue/test-utils`），并**接管 `app.config.errorHandler` 收集渲染异常** ——
   否则「崩了但断言照样绿」。对 `Teleport to="body"` 的浮层用 `document.querySelector` 找节点。
   配套 `vi.mock('@tauri-apps/plugin-dialog', …)` 把原生弹窗换成可控返回值。

## 输出物

- 截图目录（默认加进 `.gitignore`）。
- 断言汇总：`PASS/FAIL 名称 观测值`，全部通过才 exit 0，可直接接 CI。
- 汇报时给出**观测值**而非「已修复」：`trigger=72px menu=172px`、`width=52px（曾被压成 30px）`。

## 边界

- 它验证**版式、导航结构、控件几何、错误降级文案**。
- 它**不**验证真实读写落盘（需要真实运行时）、也不替代真机点检。
- 交付时必须区分：「程序化断言已通过」≠「端到端功能可用」。
