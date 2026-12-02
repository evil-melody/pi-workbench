---
name: headless-chrome-ui-harness
description: Verify real UI/CSS changes visually and metrically WITHOUT a dev server or browser daemon. Use when you must prove a frontend styling change renders correctly (both themes, multiple viewports, no overflow) but cannot run `vite dev` in the background, cannot use agent-browser/Playwright (not installed / network blocked), and the user has not restarted their server yet. Builds a static harness from the already-built dist CSS — either hand-written markup replica (small, self-controlled snippets) or, for React/Vue components, real DOM exported from the project's own test runner (vitest + @testing-library) — then screenshots with local Chrome --headless and measures box geometry with an injected probe + --dump-dom.
agent_created: true
---

# Headless Chrome UI Harness — 无服务端视觉 & 几何验证

## 何时用
- 改了 UI/CSS，需要**自证渲染正确**（规则：「改完必须验证可运行」），但：
  - 不能起后台 dev server（禁止后台任务铁律）；
  - `agent-browser` / Playwright 未安装或装不上；
  - 用户还没重启 dev server，无法凭肉眼确认。
- 需要**多主题 / 多视口 / 无横向溢出**的客观证据，而不是「我觉得改好了」。

## 前提检查
```bash
ls -d "/Applications/Google Chrome.app"                 # macOS 一般自带
which agent-browser || echo "NO agent-browser"          # 没有就走本方案
ls dist/static/css 2>/dev/null | head -3                # 有 CSS 才能继续；空 = dist 被清过了
```

## 步骤

### 0. 先确认 dist 里有 CSS（**构建被中断会清空 dist**）

rsbuild / vite 在构建**开始**就清空输出目录。所以：

- 构建必须在**后台**跑并等完成通知（前台超时被取消 = 构建半途中止）。
- 中止后 `dist/static/` 下可能既没有 CSS 也没有 HTML —— 此时 harness 会拿到 0 字节样式，
  现象是「页面像没上样式」，**不要**误判为组件问题；先跑一次完整构建，再取 CSS。
- 取 CSS 前用 `ls dist/static/css` 或 `find dist -name "*.css"` 自检，为空就直接停手重构建。

### 1. 从**最新构建批次**取 CSS，拼一份 all.css
关键坑：`--emptyOutDir false` 会累积历史 chunk；旧 chunk 可能含**已被你删掉的规则**，混进来会得出错误结论。
```python
import glob, os
allf = glob.glob("dist/<module>/static/css/*.css")
newest = max(allf, key=os.path.getmtime)
t0 = os.path.getmtime(newest)
keep = [f for f in allf if t0 - os.path.getmtime(f) < 200]      # 只留同批次
mains   = sorted([f for f in keep if os.path.basename(f).startswith("main-")],
                 key=os.path.getmtime, reverse=True)[:1]         # main 只留最新一份
others  = [f for f in keep if f not in mains]
open("all.css","w").write("\n".join(open(f,encoding="utf-8",errors="ignore").read()
                                    for f in mains + sorted(others)))
```
拼接后先做**存在性自检**，确认要验证的类在 all.css 里真的存在（否则后面的「渲染正常」是伪证）：
```python
for k in [".login-shell", ".el-input__wrapper", ".el-checkbox__inner", "<你的新类>"]:
    print(k, t.count(k))
```

### 2. 手写 markup 复刻，**必须补齐组件库运行时才生成的类**
这是最容易出错的一步。漏一个类 → 布局完全不同 → 你会去修一个不存在的 bug。

排查方法：把「我以为应该存在但没生效」的规则去**组件库产物**里核对来源：
```bash
python3 -c "
import re;t=open('node_modules/element-plus/dist/index.css',encoding='utf-8',errors='ignore').read()
print(t.count('label-top'))
[print(' *',m.group(0)[-180:]) for m in re.finditer(r'[^{}]{0,90}label-top[^{]{0,50}\{[^}]*\}',t)]"
```
实例（Element Plus 2.11）：
- `.el-form--label-top` **只在 inline 表单**生效；label 置顶靠 **`.el-form-item--label-top`**（EP 依据 `labelPosition==='top'` 运行时加到 `.el-form-item` 上）。源码里只有 `label-position="top"` 就要在 harness 的每个 item 上补 `el-form-item--label-top`。
- 同理：`.el-input--large`、`.el-checkbox__input.is-checked`、`.el-form-item.is-error`、`.el-form-item.is-required.asterisk-left` 都要手工写齐。

主题切换用 hash，避免维护两份 HTML：
```html
<script>
  if (location.hash === '#dark') {
    document.documentElement.classList.add('dark');
    document.documentElement.setAttribute('data-theme', 'dark');
  }
</script>
```
（该脚本必须放在 `<link rel=stylesheet>` **之前/紧随其后但早于渲染**；这里放 head 里即可，无 FOUC 问题因为是静态页。）

### 3. 截图
```bash
CH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
"$CH" --headless=new --disable-gpu --hide-scrollbars \
      --window-size=1440,900 --screenshot=/tmp/prev/light.png "file:///tmp/prev/index.html"
"$CH" --headless=new --disable-gpu --hide-scrollbars \
      --window-size=1440,900 --screenshot=/tmp/prev/dark.png  "file:///tmp/prev/index.html#dark"
```
`CVDisplayLinkCreateWithCGDisplay failed` / `task_policy_set ... invalid argument` 是 macOS 常态噪声，忽略。

### 4. 几何探针（**客观判据，不要靠截图目测**）
`--window-size` 与 `window.innerWidth` **可能不一致**（实测 `--window-size=430` 而 innerWidth=500），`--screenshot` 又按 430 裁图 ⇒ 截图看起来像「溢出」，其实是假阳性。

注入探针 + `--dump-dom` 读取：
```html
<script>
window.addEventListener('load', function () {
  var out = ['viewport=' + innerWidth + 'x' + innerHeight,
             'doc.scrollWidth=' + document.documentElement.scrollWidth];
  ['.shell','.card','.input','.btn'].forEach(function (s) {
    var el = document.querySelector(s); if (!el) { out.push(s + ' MISSING'); return; }
    var r = el.getBoundingClientRect();
    out.push(s + ' x:' + Math.round(r.left) + ' w:' + Math.round(r.width)
             + ' minW:' + getComputedStyle(el).minWidth);
  });
  var d = document.createElement('pre'); d.id = 'probe'; d.textContent = out.join('\n');
  document.body.appendChild(d);
});
</script>
```
```bash
for W in 1440 1024 768 500; do
  "$CH" --headless=new --disable-gpu --hide-scrollbars --window-size=$W,900 \
        --dump-dom "file:///tmp/prev/probe.html#dark" \
  | python3 -c "import sys,re,html;t=sys.stdin.read();m=re.search(r'<pre id=\"probe\">(.*?)</pre>',t,re.S);print(html.unescape(m.group(1)))"
done
```
判定标准：
- **`doc.scrollWidth == viewport`** ⇒ 无横向溢出（比看截图可靠）。
- 关键容器宽度是否等于设计值（例：表单内容列应为 382px）。
- 断点是否切换（品牌栏 `display:none/flex`、卡片 `max-width`）。

### 4.b 计算样式探针（**断言设计 token，比像素采样更可靠**）
想知道「某个控件实际用了什么色 / 什么圆角 / 什么字号」，别采样像素——直接读 `getComputedStyle`。一次 dump 就能整表核对 token，且不受 retina 缩放 / 抗锯齿影响。

```html
<script>
window.addEventListener('load', function () {
  function info(label, el) {
    if (!el) return { label: label, missing: true };
    var cs = getComputedStyle(el), r = el.getBoundingClientRect();
    return { label: label, bg: cs.backgroundColor, color: cs.color,
             border: cs.borderTopColor, bw: cs.borderTopWidth,
             fi: cs.fontSize, fw: cs.fontWeight, radius: cs.borderTopLeftRadius,
             box: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)] };
  }
  var btns = document.querySelectorAll('.login-third__btn');
  var out = [info('card', document.querySelector('.login-card')),
             info('btn0', btns[0]), info('btn1', btns[1]),
             info('title', document.querySelector('.login-head__title'))];
  out.push({ label: 'doc', sw: document.documentElement.scrollWidth,
             iw: window.innerWidth, dark: document.documentElement.classList.contains('dark') });
  var pre = document.createElement('pre');
  pre.id = 'PROBE_OUT';
  pre.textContent = 'P_START' + JSON.stringify(out) + 'P_END';
  document.body.appendChild(pre);
});
</script>
```
```bash
"$CH" --headless=new --disable-gpu --virtual-time-budget=2000 --window-size=1440,900 \
      --dump-dom "file:///tmp/prev/probe.html#dark" > dom.txt
python3 -c "
import re,json
t=open('dom.txt',encoding='utf-8').read()
# 注意：正则必须含 JSON 的方括号，否则会先匹配到脚本源码里那段字面量哨兵（见反模式）
d=json.loads(re.search(r'P_START(\[.*?\])P_END',t,re.S).group(1)
             .replace('&quot;','\"').replace('&amp;','&').replace('&lt;','<').replace('&gt;','>'))
for i in d: print(i)"
```

### 5. 像素采样复核配色
**可选步骤**：优先用 4.b 的 computed style；采样仅在需要「验证图片/渐变等无法从 CSS 读出的像素」时才做。注意本机 `python3` 可能**没有 PIL**（`ModuleNotFoundError: No module named 'PIL'`）——不要为此装包，改用 4.b。
```python
from PIL import Image
im = Image.open("dark.png").convert("RGB")
print(im.getpixel((x, y)))
# 更稳：找某色值的连续区段 → 反推控件真实跨度
target = (22, 22, 42)
for y in range(h):
    xs = [x for x in range(w) if im.getpixel((x, y)) == target]
    if len(xs) > 200: print(y, xs[0], xs[-1], len(xs))
```

### 6. 多状态组件要分文件复刻
一个组件常有多个运行时视图（例：登录页的「第三方登录」默认视图 / 「账密登录」视图 / 注册页）。**每个视图一份 HTML**（`index.html` / `third.html` / `alt.html`），共用同一份 `all.css`，逐张截图。只复刻其中一个视图会漏掉用户实际先看到的那一屏。

### 7. 组件靠手写复刻不出来（React/Vue 单文件组件）→ 让测试框架导出真实 DOM
手写 markup 只适用于「类名自己可控」的小片段。一旦内容由 React/Vue 渲染（条件分支、i18n、Radix/Element 运行时类），复刻必然失真。改用**项目自己的渲染环境**导出真实 DOM：

1. 临时写一个 harness 测试（放项目测试目录，命名 `__visual-harness.test.tsx`，**验证完即删**），复用项目已有基建（vitest + @testing-library/react + i18next + react-query）渲染目标组件，把 `getByTestId('root').innerHTML` 落盘：
   ```tsx
   import { mkdirSync, writeFileSync } from 'node:fs'
   const OUT = '/tmp/ui-harness'
   function page(inner: string, theme: 'light' | 'dark') {
     return `<!DOCTYPE html><html lang="zh"${theme === 'dark' ? ' class="dark"' : ''}>
   <head><meta charset="utf-8"><link rel="stylesheet" href="./all.css"></head>
   <body class="bg-background text-foreground p-4">
   <div style="max-width:700px;margin:0 auto">${inner}</div></body></html>`
   }
   // render 之后：writeFileSync(`${OUT}/input-dark.html`, page(root.innerHTML, 'dark'))
   ```
   **多状态逐个 dump**：交互式组件要 `fireEvent.click(getByRole('button', { name: '响应' }))` 切到每个状态再 dump 一份，否则只验证了第一屏（第 6 条同理）。
2. 宽度按**真实容器**设，不按窗口设：对话框内容列 = `sm:max-w-2xl`(672px) 减 padding ≈ 700px。harness 用固定宽 div 模拟，窗口开大些即可。
3. 明暗主题若走 `<html class="dark">`（Tailwind class 策略），一份 markup 出两张图。
4. i18n 用**用户真实语言**渲染（如 zh），否则截出来的文案不是用户看到的那份。
5. 之后照常走第 3 步（截图）+ 第 4 步（探针），并把关键容器一起量：链条/表格的 `scrollWidth == width` 才算真的没被裁。

**这条路径的最大价值**：能抓出「横向链条被截断、第 6 个阶段跑到屏幕外」这类**从截图上很难判断**的缺陷。实测：`overflow-x-auto` 的链条可视宽 688px、scrollWidth 远超 → 改 `flex-wrap` 后 `scrollWidth == 688 == width`。

## 反模式
- ❌ 用手写 markup 复刻 React/Vue 组件（条件分支 / i18n / Radix 运行时类）→ 失真；改用第 7 条，让测试框架导出真实 DOM。
- ❌ dist 被中断的构建清空后直接开工（all.css 0 字节 → 页面无样式，误判成组件坏了）；先重跑完整构建。
- ❌ 拿**旧** chunk 拼 all.css → 验证的是旧样式。
- ❌ 用 dist 里的 CSS 断言代替源码 grep：Tailwind `content: src/**` 会为**别处仍在用的工具类**生成同名规则，`grep dist` 命中 ≠ 你改的地方还在用。
- ❌ 用截图目测判断溢出 / 断言宽度（`--window-size` 不可靠）。
- ❌ **用缩小后的截图目测颜色**：`Read` 图片工具会降采样，缩略图会出现摩尔纹/相位假象（实测把两个**背景完全相同**的按钮看成「一个发黑、一个正常」）。判色一律用 4.b 的 computed style。
- ❌ 探针哨兵与脚本字面量重名：若脚本里同时出现 `PROBE_START` 和 `PROBE_END` 字面量，`re.search(r'PROBE_START(.*?)PROBE_END')` 会先匹配到**脚本源码本身**，JSON 解析失败。正则写成 `P_START(\[.*?\])P_END`（带方括号）即可。
- ❌ 手写 harness 时省略组件库运行时类，然后去「修」一个不存在的布局 bug。
- ❌ 造一个不存在的类名来「验证」——harness 只复刻现有选择器，不发明选择器。
- ❌ 只复刻组件的一个运行时状态就下结论。


## 交付
harness 只作**验证**用，放在 `/tmp` 即可，不要提交进仓库。最终交付仍以源码改动 + 构建产物断言 + 真实截图为准，并在回复中明确告知用户：**改的是构建期样式，需停 dev server → 重启 → 硬刷新**。
