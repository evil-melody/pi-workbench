---
name: theme-stale-paint-diagnose
description: Diagnose dark/light theme visual breakage in a CSS-variable driven system (Vue/React + Element Plus/Antd/Tailwind tokens). Use when the user reports 浅色下表格/卡片残留深色、深色下输入框/下拉还是白底、暗色下某块变成大灰/大白块、图标在暗色下变全黑看不见、某块区域颜色比周围深/出现色块沟、菜单整块不跟主题、组件库组件（alert/empty/skeleton 等）没适配暗色、ECharts 图表/知识库图表在暗色下轴与文字消失. Separates stale-paint (composited layer not invalidated) from real CSS bugs (含 Tailwind 字面量浅色、半透明白叠底、组件库主题映射写死的组件类级变量、组件库组件缺暗色适配) by sampling screenshot pixels against the token tables (含用 α 反解半透明白), and covers SVG hardcoded fills + multi-container gradient banding + chart theming + token 化替换表.
agent_created: true
---

# Theme Stale-Paint Diagnose

## When to use
- 用户截图反馈：「浅色下这片还是黑的」「深色下 input 还是白底」「下拉是透明的」「切了主题但某块没变」。
- 主题由 **继承型 CSS 变量**（`html.dark { --token: ... }`）驱动，页面主体已正确换肤，**只有局部元素**颜色不对。

## Core idea (先分型，再动手)
局部颜色不对只有两类根因，处理方式完全不同：

| 类型 | 特征 | 修法 |
|---|---|---|
| **A. 残留重绘 (stale paint)** | 该颜色**只存在于另一套主题的 token 集合**里；同一帧内兄弟元素各自解析不同主题的变量（CSS 级联不可能发生） | 强制重绘：主题切换后销毁合成层 |
| **B. 真 CSS bug** | 该颜色由当前主题下的某条规则/变量算出（含硬编码值、变量自引用失效） | 改样式/删自引用 |
| **C. SVG 图标写死 fill** | 图标整体是黑的/看不见，**文字却正常**。SVG 源文件里可见路径 `fill="black"` / `#242635` / `#000` 等硬编码值，压过了组件传给 `<use>` 的 `currentColor` | 可见路径 fill → `currentColor`（**必须保护 `<mask>`/`<clipPath>` 通道**） |
| **D. 多容器各绘梯度 (gradient banding)** | 某块区域**恒定**为某色（沿该区域扫描颜色不变），而相邻区域是渐变色 ⇒ 出现"沟"/"某边更深"。多个容器各自 `background: linear-gradient(...)`，而 gradient 以**元素自身盒**为坐标系 | 只让**最外层容器**画渐变，所有子容器背景透明 |
| **E. 组件库主题映射写死色** | 某个组件（菜单/输入框/按钮/表格）**整块**不跟主题，且该色来自组件库的 SCSS 定制（`$menu: ('bg-color': #242635)`）。编译结果是 `.el-menu{--el-menu-bg-color:#242635}` —— **定义在组件类自身**，特异性压过 `html.dark { --el-menu-bg-color: ... }` 的继承 | 映射里设 `transparent` 或交给作用域样式按主题控制；否则在 `element-ui.scss` 的 `html.dark` 块用**同样的组件选择器**重设 |
| **F. 图表不跟主题** | ECharts 系列/坐标轴/网格/图例/tooltip 颜色写死在 option 里（`#F4F4F4`/`#666666`/`#242635CC`/`#000`），暗色下轴与文字消失 | 抽 `useChartTheme()` token + `watch(theme)` 后 dispose 重建或 `refreshChart()` |
| **G. Tailwind 字面量浅色 / 半透明白** | 暗色下出现**整块近白/大灰块**（面板、页面、卡片、tab 片）。类是 `bg-[#F7F9FB]` 之类的**字面量**或 `bg-[#FBFCFD80]` 这种**半透明白**；半透明白叠在暗底上会算出中间灰（实测 `(149,150,158)`），看起来"不像白但很脏" | 换成语义 token（浅色值保持等价）：见下方 **G 类映射表** |
| **H. 组件库组件缺暗色适配** | 组件库某个组件**从没被适配**（如 `el-alert`），其底色来自组件库的 `--el-color-*-light-9` 浅色 tint（`#f4f4f5`）⇒ 暗色弹窗里一整片白（实测 `(244,244,245)`） | 在暗色块按类型钉底 + 语义色文字，见 **H 类** |
| **I. 品牌页/营销页被全局主题 token 牵着走** | **同一页上深浅两套值混排**：背景是浅色素材（png 背景图、白底），控件却是深色 → 深色输入框压浅色背景、标题消失/变成强调色、按钮字变深。像素证据：标题 = 暗色主题的 `--tw-basic-rgb`（如 `#4fc3f7`）而不是暗色该有的字色；输入框 = `--el-input-bg-color` 暗色值。**根因是登录/落地页跟着 `html.dark` 一起翻主题，但它挂的素材/设计是固定浅色的** | 该页**自成一套局部 token**（见下方 **I 类**），不要复用它页的 `--tw-*`；素材能 CSS 化就 CSS 化（渐变/点阵），不能就按主题出两版 |

## 判定步骤（必须做证据，不要猜）

1. **拿到真实像素**：截图常被缩放，先读真实尺寸再换算坐标。
```bash
/Users/tatsuma/.workbuddy/binaries/python/versions/3.13.12/bin/python3 -m venv ~/.workbuddy/binaries/python/envs/default
~/.workbuddy/binaries/python/envs/default/bin/pip install -q pillow
~/.workbuddy/binaries/python/envs/default/bin/python -c "
from PIL import Image
im=Image.open('<shot>.png').convert('RGB'); print(im.size)
prev=None
for y in range(250,700,2):           # 沿列扫描，打印色带变化
    c=im.getpixel((1620,y))
    if c!=prev: print(y,c); prev=c
"
```
2. **把采样色对上 token 表**：打开 `:root`(浅色) / `html.dark`(深色) 两个 token 块，逐一比对 RGB。
   - 若颜色 `#1E1E32` 只出现在深色块 → 浅色页面出现它 ⇒ **A 类残留**。
   - 若能算出（如 striped 行 = 浅色 `--tw-bg-secondary-rgb` = `#F8FAFC`）⇒ 该部分渲染正常，问题在别处。
3. **查变量自引用**（B 类常见的隐形杀手）：
```bash
grep -rn -- '--[a-z-]*: var(--[a-z-]*)' src/styles | awk -F: '{print $3}' | sort -u
```
`--x: var(--x)` 是**自引用 = guaranteed-invalid**，任何 `background: var(--x)` 会解析失败 → 元素**透明**（下拉面板穿透、弹层露底）。删掉该行即可（值由 `:root`/`html.dark` 统一定义）。
4. **查硬编码**：`border-[#EEEEEE]` / `text-[#333]` / `bg-white` / `#000000` 之类在暗色下会变成刺眼亮线或白块：
```bash
grep -rn --include=*.vue -E '#(EEE|EEEEEE|fff|ffffff|333|666)\b' src | head -40
```
5. **查 SVG 图标（C 类）**——注意是查 `fill`，不是查组件传的 `color`：
```bash
cd src/assets/svg
grep -l 'fill="black"\|fill="#242635"\|fill="#000"\|fill="#333' *.svg     # 候选清单
for f in menu-*.svg; do echo "$f -> $(grep -o 'fill="[^"]*"' $f | sort -u | tr '\n' ',')"; done
# 规律：可见路径 = black/#242635；<mask>/<clipPath> 通道 = white（不可动）
```
6. **查梯度叠加（D 类）**：沿目标区域扫一条线，若该区域颜色**恒定**而邻居是渐变 ⇒ 该区域有实心/自绘背景盖住了全局渐变：
```bash
grep -rn 'linear-gradient' src/styles src/core/layout | head -20
```
再确认是哪些容器都在 `bg-*` 上挂同一个渐变 token（父子各画一份 = 必然断层）。
7. **查组件库主题映射（E 类）**——这是最容易漏的一类。定制文件通常在 `src/styles/element/index.scss`：
```bash
grep -nE "^\s*\\\$(menu|input|button|table|select|datepicker|pagination|collapse):" src/styles/element/index.scss
# 再看编译产物：变量是否挂在组件类自身（= 压过 html.dark 继承）
grep -oh '\.el-menu{[^}]*}' dist/*/static/css/*.css | head -1 | tr ';' '\n'
```
判据：`.el-xxx{--el-xxx-bg-color:#...}` 出现在**组件类规则里**（而不是 `:root`/`html.dark`）⇒ 深色下必然不跟。
8. **查图表（F 类）**：先**枚举全部**图表入口，再逐个确认是否接了主题 —— 漏一个是常态：
```bash
ls src/core/components/charts/                                   # 组件清单
grep -rn "echarts.init\|from 'echarts'" src --include=*.vue      # 裸 echarts（不走封装的）
grep -rln "#242635CC\|#F4F4F4\|#94a3b8\|#e2e8f0\|#f1f5f9" src | grep -v useChartTheme
```
9. **查 Tailwind 字面量浅色（G 类）**——暗色下的"大灰块/大块近白"几乎都出自这里：
```bash
# 一次性列出所有静态（非 hover/active）浅色字面量类，按 token 归组
for p in 'bg-\[#F7F9FB\]' 'bg-\[#FDFEFF\]' 'bg-\[#F4F6F8\]' 'bg-\[#F9F9F9\]' 'bg-\[#E9E9E9\]' 'bg-\[#EBEBEB\]' \
         'border-\[#E5E5E580\]' 'bg-\[#FBFCFD' 'bg-\[#f2f4f7\]'; do
  echo "### $p"; grep -rn --include=*.vue "$p" src | sed 's/:.*//' | sort -u
done
# 顺手查 hover 变体（hover 近白 = 悬停时文字凭空消失）
grep -rn --include=*.vue "hover:bg-\[#F7F9FB\]\|hover:bg-\[#FBFDFE\]\|hover:bg-\[#F9F9F9\]" src
```
**半透明白的定量判定（关键技巧）**：截图色 = `α·白 + (1-α)·底色`。用底色反解 α：
```python
# 实测 (149,150,158)，底色取暗色 --tw-bg-primary #1a1a2e (26,26,46)
a = (149-26)/(255-26)      # ≈ 0.54  → 命中 50% 白：bg-[#FBFCFD80]（0x80=128≈50%）
```
若 α 落在 0.5 附近 ⇒ 是 `.../80` 之类的半透明白；α≈1 而只是没到 255 ⇒ 截图被 P3→sRGB 转换过，别被 4~10 的偏差带跑。
**`white` token 陷阱**：先看 `tailwind.config.js` 有没有把 `white` 重映射到变量：
```bash
grep -n "white:" tailwind.config.js   # white: 'rgb(var(--tw-white-rgb) / <alpha-value>)'
grep -n "tw-white-rgb" src/styles/index.css   # 暗色可能 = 26 26 46（页面底色）
```
后果：暗色下 `bg-white` **不是白**而是页面底色（面板"看起来没底/融进背景"），`text-white` 变成**深色字**。别去改这个 token（会连带动 100+ 处），而是把与卡片层次相关的 `bg-white` 换成 `bg-bg-primary`。
10. **查组件库组件的暗色适配缺口（H 类）**：把「用到的组件库组件」与「暗色块里已覆盖的组件」做差集：
```bash
# ① 项目用到的组件库组件
grep -rhoE "<el-[a-z-]+" src --include=*.vue | sort | uniq -c | sort -rn | head -40
# ② 暗色块已覆盖的
sed -n '/html\.dark/,$p' src/styles/element/element-ui.scss | grep -oE "\.el-[a-z-]+" | sort -u
# 差集里的组件 = 未适配候选（alert / empty / skeleton / alert / descriptions / drawer… 常客）
```
判据：组件库的 `is-light` 类底色 = `--el-color-*-light-9`（近白）；只要暗色块里没有同名选择器，该组件必然白底。

## 修法模板

### A 类：主题切换强制重绘（Chromium/WKWebView 对继承变量 + 合成层不保证失效）
```ts
function forceRepaint() {
  const body = document.body;
  const prev = body.style.display;
  body.style.display = 'none';
  void body.offsetHeight;   // 强制同步重排，丢弃旧合成层
  body.style.display = prev;
}
export function applyTheme(mode) { /* toggle html.dark / data-theme */ forceRepaint(); }
```
> 只在**用户点击切换**时触发；首屏由 FOUC 内联脚本决定，不需要重绘。

### B 类：变量自引用 / 硬编码
```scss
// ✗ 面板透明
.el-popper { --el-bg-color-overlay: var(--el-bg-color-overlay); }
// ✓ 直接继承 :root / html.dark 的定义
.el-popper { background-color: var(--el-bg-color-overlay); }
```
兜底：在 `html.dark` 块里给易残留的控件**显式钉色**（优先级高于组件库单类选择器，但不破坏 `is-disabled` 等复合态）：
```scss
html.dark {
  .el-input__wrapper, .el-textarea__inner, .el-select__wrapper { background-color: var(--el-bg-color); }
}
```

### C 类：SVG 图标批量改 `currentColor`（**保护 mask/clipPath 通道**）
绝不能裸 `sed s/fill="black"/fill="currentColor"/` —— 会破坏 `<mask>`/`<clipPath>` 的遮罩通道。用字符区间保护 + 从后往前替换：
```bash
~/.workbuddy/binaries/python/envs/default/bin/python - <<'EOF'
import re, glob
TARGETS = ['fill="black"', 'fill="#242635"', 'fill="#231815"', 'fill="#F5F5F5"', 'fill="#333333"', 'fill="#000000"', 'fill="#000"']
for path in sorted(glob.glob('*.svg')):
    src = open(path, encoding='utf-8').read(); orig = src
    protected = bytearray(len(src))
    for tag in ('mask', 'clipPath'):                          # 标记保护区
        for m in re.finditer(rf'<{tag}\b[^>]*>.*?</{tag}>', src, re.S):
            for i in range(m.start(), m.end()): protected[i] = 1
    NEW = 'fill="currentColor"'
    for t in TARGETS:
        for m in reversed(list(re.finditer(re.escape(t), src))):   # 从后往前
            if protected[m.start()]: continue
            src = src[:m.start()] + NEW + src[m.end():]
            nb = bytearray(len(src)); nb[:m.start()] = protected[:m.start()]
            nb[m.start()+len(NEW):] = protected[m.end():m.end()+(len(src)-m.start()-len(NEW))]
            protected = nb
    if src != orig: open(path, 'w', encoding='utf-8').write(src)
EOF
```
验证：`grep -l 'fill="black"' *.svg | wc -l` → **0**；且抽样确认 `<mask ... fill="white">` 仍在。
> sprite 是**构建期**生成 ⇒ 必须重启 dev server 才看得到。

### D 类：全屏渐变只画一次
```scss
// ✗ 侧栏、折叠按钮、内容区各画一份 → 进度不同 → 视觉出现"沟"
.sidebarMenu { @apply bg-bg; }        // bg-bg = linear-gradient(135deg, a, b)
// ✓ 子容器透明，渐变唯一画布 = 最外层布局容器
.sidebarMenu { @apply px-0; .el-menu { background: transparent; } }
```
配套：别在子容器上写 `bg-bg` / `bg-bg dark:bg-bg`（Vue 里常见于折叠按钮、菜单容器 div）。
> ⚠️ **去掉一层覆盖会暴露下一层**。把子容器的 `bg-bg` 改成 `transparent` 之后，之前被它盖住的组件库写死色（E 类）会立刻显形。做这一步时**必须顺手检查被暴露的下一层是什么颜色**，否则会从"有沟"变成"深底深字读不清"。

### E 类：组件库主题映射去写死
```scss
// ✗ src/styles/element/index.scss —— 编译成 .el-menu{--el-menu-bg-color:#242635}，压过 html.dark
$menu: ('bg-color': #242635, 'text-color': #ffffff);
// ✓ 背景透明（交给最外层容器画），文字/激活色交给作用域样式按主题控制
$menu: ('bg-color': transparent, 'text-color': #333333, 'item-height': 30px);
```
兜底（映射里必须保留某个值时）：在 `element-ui.scss` 的 `html.dark` 块里用**同样的组件选择器**覆盖：
```scss
html.dark .el-menu { --el-menu-bg-color: transparent; --el-menu-text-color: #a0a0a0; }
```
> 记忆口诀：**组件类上的变量 > `html.dark` 的 `:root` 变量**。凡是"整块组件不跟主题"，先怀疑组件库定制映射。

### F 类：图表主题化（先枚举，再逐个接）
```bash
ls src/core/components/charts/                              # ① 全量清单
grep -rn "echarts.init\|from 'echarts'" src --include=*.vue  # ② 裸 echarts 也要接
```
统一 token（放 `src/core/composables/useChartTheme.ts`）：`axisLine / splitLine / axisLabel / tooltipBg / tooltipText / legend(title) / color[] / compareColor[] / status{} / ringTrack / ringBorder`，并导出 `withAlpha(hex, a)` 给面积色/渐变用。
每个图表组件三件事：
```ts
const { colors, refreshOnThemeChange } = useChartTheme();
// 1) option 内全部颜色换成 colors.value.xxx（computed → 自动响应）
// 2) 本地写死的调色板数组改 computed(() => colors.value.color)，引用处记得 .value
// 3) 切换主题后必须重绘：容器复用 setOption 的用 refreshChart()；自建实例的 dispose 后重建
refreshOnThemeChange(() => { disposeChart(); initChart(); });
```
> ECharts 的 **HTML 字符串型 tooltip** 也要改：`backgroundColor` / `textStyle.color` 写死会让提示框在暗色下变成浅色字。
> 若 series 自带 `itemStyle.color`（写死灰阶），把它删掉、改为给图表组件传 `:palette="chartTheme.color"` 并让 option 输出 `color: props.palette` —— 否则色板注入无效。

### G 类：Tailwind 字面量浅色 → 语义 token（**浅色值保持等价，所以零回归风险**）
映射表（左列是暗色下会变白块的写法，右列是同项目 token；括注为浅色主题下的等价性）：

| 字面量 | 替换为 | 浅色等价性 |
|---|---|---|
| `bg-[#F7F9FB]`（页面/面板底） | `bg-bg` | **完全相同** `247 249 251` |
| `bg-[#F7F8FA]` | `bg-bg` | 近同 |
| `bg-[#FDFEFF]`（卡片底） | `bg-bg-primary` | ≈（`#fff`） |
| `bg-[#F4F6F8]`（次级块） | `bg-bg-secondary` | ≈（`#F8FAFC`） |
| `bg-[#F9F9F9]`（圆片/头像底） | `bg-bg-hover` | ≈（`#F1F5F9`） |
| `bg-[#E9E9E9]` / `bg-[#EBEBEB]`（标签、分隔条） | `bg-tip` | ≈（`#E5E5E5`） |
| `bg-[#f2f4f7]`（流程节点 chip） | `bg-tip` | ≈ |
| `border-[#E5E5E580]` | `border-tip/50` | **等价**（token + 50% alpha） |
| `hover:bg-[#F7F9FB]` / `hover:bg-[#FBFDFE]` | `hover:bg-bg-hover` | ≈ |
| `bg-[#FBFCFD80]`（半透明白块） | `bg-bg-secondary` | ≈ |
| `!bg-[#f2f4f7] !text-[#354052] !border-[#f2f4f7]` | `!bg-tip !text-text-primary !border-tip` | 文字色必须**同时**换，否则暗底深字 |
| `bg-white`（卡片/面板层次） | `bg-bg-primary` | **完全相同**（浅色 `255 255 255`） |

纪律：
- **file-by-file 改**，不要全库 `sed`（用户明确要求最小改动、可回滚）；`replace_all` 只在**同一文件内**用。
- 改完立刻**回读残留**（见验证节），因为改动可能静默丢失（见下方「操作纪律」）。
- 收口范围要明确：控制台模块（core/shared/ty-agent/whaleflux/model）先清零；独立门户（ca-portal/ca-user/admin）若自带浅色设计体系，**先问再动**，别顺手改。
- Tailwind 的 `content` 会把 `src/**` 全量扫描 ⇒ **产物 CSS 里仍能 grep 到这些字面量类**（来自未清理的门户/独立模块），这不代表没改干净；**判据是源码 grep，不是 dist grep**。

### H 类：组件库组件补暗色适配（以 `el-alert` 为例）
```scss
html.dark, html[data-theme='dark'] {
  .el-alert { --el-alert-bg-color: #252542; border: 1px solid var(--el-border-color); }
  .el-alert--info.is-light    { background-color: #252542;                 color: #a0a0a0; }
  .el-alert--primary.is-light { background-color: rgba(79, 195, 247, .12); color: #4fc3f7; }
  .el-alert--success.is-light { background-color: rgba(105, 240, 174, .12); color: #69f0ae; }
  .el-alert--warning.is-light { background-color: rgba(255, 215, 64, .12);  color: #ffd740; }
  .el-alert--error.is-light   { background-color: rgba(255, 82, 82, .12);   color: #ff5252; }
  .el-alert.is-light .el-alert__description { color: inherit; }
}
```
要点：
- 必须写 **`.el-alert--info.is-light`**（组件库的底色规则就在这个复合选择器上，只写 `.el-alert` 会被 `is-light` 覆盖掉）；`html.dark` 前缀保证特异性 `0,3,0` 胜出。
- 组件库在组件类自身声明过 `background-color: var(--el-color-white)`，因此**只改 `--el-color-white` 是不够的**（还有 `--el-alert-bg-color` 一层）。
- **加暗色规则时不要动浅色**：把 `border` 之类的新增声明只放在 `html.dark` 块里，浅色 DOM 完全不变。

### I 类：品牌页 / 营销页 / 认证页自成一套局部 token（登录、注册、欢迎页、落地页）
症状：一页上深浅混排。判据是「实测值 = **另一套主题**的 token」：
```python
# 标题实测 #4fc3f7 —— 这不是"任意蓝"，是暗色主题的 --tw-basic-rgb
# 输入框实测 #1e1e32 —— 这是暗色主题的 --el-input-bg-color
# 而页面底色 #fafcff 来自一张浅色 png 背景图 ⇒ 素材与主题不同源
```

> ⚠️ **动手前必做：先读出项目自己的主调色，不要自造配色。** 只做隔离（局部 token）却随手填一套"我觉得好看"的颜色，会造出比原 bug 更糟的问题——页面整体偏离项目设计语言，用户会说"变的不正常了"。两条现成证据链：
> ```bash
> # ① 项目语义色 token（浅/深各一套，往往不同源！）
> grep -rn "basic-rgb\|--tw-basic" src/styles/*.css src/styles/*.scss tailwind.config.js
> #   enova_front 实例：浅色 --tw-basic-rgb: 36 38 53 (#242635 近黑)，深色 79 195 247 (#4fc3f7 蓝)
> #   ⇒ 浅色主题必须"白底黑强调、不引蓝色调"，深色主题才是蓝。混用即事故。
> # ② 被替换掉的原始实现（配色/尺寸/字号的"事实标准"）
> git show HEAD:src/modules/<x>/views/<Page>/<Page>.vue | sed -n '/<template>/,/<\/template>/p'
> #   enova_front 实例：第三方按钮 border-basic text-basic、标题 text-[32px] leading-[44px]、
> #   输入框 shadow-[0_0_0_1px_#242635_inset]、错误色 #FC0439
> ```
> 顺手对齐：错误色用项目既有的（enova_front = `#FC0439`），别自己挑红；标题/控件尺寸**还原**原值而不是"我觉得 28px 更好"。

做法（**不要**去改全局 `--tw-*`，那会波及整个控制台）——下面以 enova_front 浅色=黑/深色=蓝为例：
```scss
/* 新文件：<Module>/views/<Page>/page.scss，通过 <style lang="scss" src="./page.scss"> 引入 */
.page-scope {
  --pg-radius-card: 20px; --pg-radius-field: 10px;
  /* 浅色（默认）：中性底 + 项目黑强调，无蓝色调 */
  --pg-page-a: #f7f8f9;  --pg-page-b: #eef0f3;
  --pg-brand-a: #fbfbfc; --pg-brand-b: #f3f4f6; --pg-brand-line: #e5e6e9;
  --pg-surface: #ffffff; --pg-surface-line: #e7e8eb;
  --pg-field: #ffffff;   --pg-field-line: #242635;      /* 与项目原实现一致 */
  --pg-field-fill-hover: #fafafb;                        /* hover 改底色，不改描边色 */
  --pg-text-1: #242635;  --pg-text-2: #5b5d6b;  --pg-text-3: #6f717a;  /* ≥4.5:1 */
  --pg-accent: #242635;  --pg-accent-soft: rgba(36, 38, 53, .10);
  --pg-error: #fc0439;   --pg-error-soft: rgba(252, 4, 57, .14);
  --pg-cta-a: #549efe; --pg-cta-b: #5accfd; --pg-cta-c: #0fe5f0;   /* 项目既有品牌渐变，保留 */
  --pg-cta-text: #0d1b2a;                                          /* 白字仅 1.56:1，改深色字 6.4~11.2:1 */
  --pg-cta-glow: 0 8px 20px -12px rgba(36, 38, 53, .38);           /* 中性投影，不写彩色光晕 */
  --pg-logo-filter: none;
  /* 组件库控件基线也在这里统一：高度 / 圆角 */
  --el-component-size-large: 44px; --el-border-radius-base: 10px;
}
html.dark .page-scope, html[data-theme='dark'] .page-scope {
  --pg-page-a: #12121f;  --pg-page-b: #16213e;
  --pg-brand-a: #13131f; --pg-brand-b: #181829; --pg-brand-line: #232338;
  --pg-surface: #1e1e32; --pg-surface-line: #2a2a42;
  --pg-field: #16162a;   --pg-field-line: #34344f;   /* 别用 #2a2a42，压在 #16162a 上太弱看不见 */
  --pg-field-fill-hover: #1b1b30;
  --pg-text-1: #e8e8f0;  --pg-text-2: #a0a0a0;  --pg-text-3: #8b8ba8;  /* #8b8ba8 压 #1e1e32 = 4.95:1 */
  --pg-accent: #4fc3f7;  --pg-accent-soft: rgba(79, 195, 247, .22);   /* 深色沿用项目蓝 */
  --pg-cta-glow: 0 10px 30px -12px rgba(15, 229, 240, .45);            /* 深色保留青系光晕才一致 */
  --pg-logo-filter: brightness(0) invert(1);        /* 深色下深色字标不可见 */
}
```
要点：
- 所有选择器都带 `.page-scope` 前缀 —— 作为全局样式表加载也不会漏到控制台；同时它把特异性抬到 `0,2,0`，足以压过组件库的组件类级变量（见 E 类）。
- **素材能 CSS 化就 CSS 化**：把浅色 png 背景换成 token 渐变 + 低饱和光晕 + 渐隐点阵（`radial-gradient(var(--dot) 1px, transparent 1px)` + `background-size:24px 24px` + `mask-image`），深浅两套天然成立，也不用维护两张图。**光晕色也要跟着主调色走**（浅色中性 `rgba(36,38,53,.05)`，别留一团外来的蓝）。
- **深浅两套要真的分别出图验证**（本 skill 的验证节 + `headless-chrome-ui-harness` skill）。
- **CTA 白字对比度必须实算**，别凭观感：原 `#549EFE→#0FE5F0` 渐变 + 白字只有 **1.56:1**（不可读）。**但不要因此把渐变改暗**——那是用户认可的观感资产。正解是**保亮渐变、把文字改深**（`#0d1b2a` → 6.38 / 9.52 / 11.17:1）。「可读性达标 ≠ 好看」。
- 主题化的 logo 用 `filter: brightness(0) invert(1)`（单色字标通用解）；若品牌 asset 是彩色的，正解是另配深色版并加 env 变量，别硬套滤镜。
- **别复用别页的语义 token，也别给共享页自造一整套跨项目的配色**：本项目控制台浅色主色是 `#242635`、暗色是 `#4fc3f7`；只有 CTA 是项目既有品牌资产，其余交互态（描边/链接/聚焦/勾选/hover）全部归到主调色。
- 死变量清理：换实现后未再被引用的 token（本例 `--pg-field-line-hover`）要删掉两套块里的定义，别留半死代码。
- 内部一律用变量名描述（`--pg-accent`），不要在规则里散落十六进制——否则下次调主色要改十几处。


## 操作纪律（会静默吃掉你的改动）
- **同一文件的多个 `Edit` 必须串行**。并行发 4 个 Edit 到同一文件时，后写覆盖先写，工具**仍返回 success**，改动静默丢失（实测：4 个只活了 2 个）。
  ⇒ 收尾**必须 grep 回读**每个替换目标；发现残留就重做，别相信 success 提示。
- 改前先 `git status --porcelain` 确认基线；**不要动 git 状态**（禁 commit/stash/checkout），只保留工作区改动并汇报。

## 验证（铁律，缺一不可）
1. `vue-tsc --build --force` → EXIT 0；定向 `vite build` → EXIT 0。
   ```bash
   VITE_APP_MODULE=whaleflux VITE_MODE=development npx vite build --mode development --emptyOutDir false
   VITE_APP_MODULE=ty-agent  VITE_MODE=development npx vite build --mode development --emptyOutDir false
   ```
   > ⚠️ 别用 `--mode whaleflux-dev` 这类自造 mode：会走进未定义分支并报 `build.rollupOptions.external` 解析告警。
2. 产物 CSS 断言（`--emptyOutDir false` 时注意旧的同名 chunk 会残留；产物路径是 `dist/<module>/static/css/*.css`，**不是** `dist/<module>/assets/`）：
```bash
grep -o 'el-bg-color-overlay:var(--el-bg-color-overlay)' dist/**/static/css/*.css | wc -l   # 期望 0
grep -oh 'html\.dark \.el-input__wrapper[^}]*}' dist/**/static/css/*.css                 # 期望命中
# 本轮新增的断言：组件库组件暗色块 + 新 token 类是否真的编译出来
python3 - <<'PY'
import glob
txt="".join(open(f,encoding="utf-8",errors="ignore").read() for f in glob.glob("dist/*/static/css/*.css"))
for c in [".el-alert--info.is-light{background-color:#252542",".bg-bg-primary{",".bg-bg{",".bg-tip{",
          r".hover\:bg-bg-hover:hover", r".border-tip\/50{border-color"]:
    print(f"{c:55s}", txt.count(c))   # 期望均 ≥1
PY
```
3. **源码残留归零**（判据是源码，不是 dist）：把第 9 步的字面量清单再跑一遍，只允许剩注释里的引用（`<!-- ... -->`）。
3.b **共享页要按「多模块产物一致」断言**（登录/注册这类被多模块复用的页面）。挑出含目标作用域的 chunk，断言**旧配色残留 = 0** 且**新主调色命中**；各模块应产出**同一个 chunk 哈希**：
```python
import os, glob
for mod in ("ty-agent", "whaleflux", "model"):
    hit = None
    for p in glob.glob(f"dist/{mod}/static/css/*.css"):
        t = open(p, encoding="utf-8", errors="ignore").read()
        if ".login-shell" in t and (hit is None or os.path.getmtime(p) > hit[0]):
            hit = (os.path.getmtime(p), p, t)
    m, p, t = hit
    print(f"{mod:10s} {os.path.basename(p):22s} "
          f"oldBlue={t.count('#1f6feb')} oldBorder={t.count('#c6d2e0')} "          # 期望 0
          f"black={t.count('#242635')} err={t.count('#fc0439')} cta={t.count('#549efe')}")  # 期望 ≥1
```
4. 交付时明确告知用户：**停 dev server → 重启 → 硬刷新（Cmd/Ctrl+Shift+R）**，否则仍会看到旧缓存/旧合成层。

## 反面教材
- 看到浅色下残留深色行就去改表格样式 → 改不动（该帧内不存在能产生深色的规则），浪费多轮。
- 只看截图缩略图目测颜色 → 坐标/行号算错，把"条纹行正常"误判成"所有行都错"。
- 图标不跟主题时去改组件的 `color` / `currentColor` 传参 → 无效，**真正的元凶是 SVG 文件里写死的 `fill`**。
- 用裸 `sed` 批量替换 SVG fill → 打穿 `<mask>` 通道，图标直接消失。必须做区间保护。
- 看到"某块更深"就去调那个容器的背景色值 → 无效；应先判断它是不是**自绘了一份 gradient**（沿区域扫线，颜色恒定即实心）。
- 把 `el-container` 的 `gap-*` 当成横向留白来源 → 只含 `el-header/el-footer` 的容器是 `flex-direction: column`，该 gap 只作用纵向；横向留白要看 `el-main` 的 `px-*`。
- 只改 `html.dark { --el-xxx }` 就以为组件会跟主题 → 组件库 SCSS 定制把同一变量写在**组件类自身**时，继承永远输（E 类）。先去编译产物里看变量挂在哪。
- 凭印象说"图表都改过了" → 必须 `ls src/core/components/charts/` 枚举 + `grep echarts.init` 找裸用法；漏掉的往往正是用户截图里的那一个。
- 暗色下看到"一大块灰白"就以为它是 `bg-white` → **先算 α**：`α = (实测R - 底色R)/(255 - 底色R)`，α≈0.5 说明是**半透明白**（`bg-[#FBFCFD80]`），α≈1 才轮到实心白/字面量。不看 α 会改错文件。
- 只 grep `bg-white` 就宣布"硬编码浅色清完了" → `bg-white` 在本项目已被 remap 成**页面底色**，是"无害"的；真正的白块来自**字面量** `bg-[#F7F9FB]` / `bg-[#FDFEFF]` / `bg-[#F4F6F8]` / 半透明白。必须按**字面量色值清单**扫，不能只扫类名。
- 把「暗色块里写了 `--el-color-primary` 等一批变量」当成"组件库都适配了" → 组件库组件（alert/empty/skeleton/descriptions/drawer）各有自己的 `--el-xxx-*` 变量与 `is-light` 复合选择器；要用**差集**（用到的组件 − 暗色块已覆盖的组件）找漏网之鱼。
- 用 dist CSS 里还能 grep 到 `#F7F9FB` 来判定"没改干净" → Tailwind 全量扫 `src/**`，独立门户文件仍会生成这些类；**源码 grep 才是判据**。
- 同一文件并行发多个 Edit 并相信 success → 后写覆盖先写、改动静默丢失。串行 + 回读。
- **给共享页「美化/重设计」时自造一套外来配色，不与项目主调色对齐** → 用户会说「变的不正常了」。这是 I 类修法里最容易犯的错：隔离做对了，颜色填错了。动手前必须 `grep --tw-basic-rgb` + `git show HEAD:<原文件>` 两条证据链，浅色主题尤其不能引入项目没有的色相（enova_front 浅色=黑、深色=蓝，混用即事故）。
- **用被降采样的截图目测颜色** → 缩略图有摩尔纹/相位假象，实测把两个**背景完全相同**的按钮看成「一个发黑、一个正常」，差点去修不存在的 bug。判色一律用 `headless-chrome-ui-harness` 的 computed-style 探针。
- **用户截图没落盘（mtime/md5 与上一轮完全一致）时靠猜改代码** → 改错了算谁的？先核对截图是否为新文件；确认不是新的，就直接给出 2~3 个候选选项让用户选，或请其重发，而不是"我觉得大概是这里"。
- **把"提高对比度"直接做成"把颜色调暗"** → 用户认可的观感资产（品牌亮渐变、主按钮）不该被压暗。正确做法是改**文字色**（白字→深色字），而非改背景。反向也成立：为了让按钮"高级"而把亮色换成深色系，同样会被打回。

## 附带检查（表单"没对齐"）
用户抱怨"设置页没对齐/太散"时，多半不是颜色而是**表单规范不统一**。先找项目里的标杆页（配置类页面），对齐这三点：
1. label 定宽（如 `w-24` / `flex: 0 0 220px`）+ `flex items-start gap-3`；
2. 控件**定宽**（如 `!w-[280px]` / `320px`）—— 满宽 `!w-full` 会让每行宽度随内容变化，产生"没对齐"的观感；
3. 行高/间距一致，行间用 `border-top` 分隔而不是各写各的卡片。
> 同一模块里若已有一套自己的表单类（如 `mem-*`），**扩展它而不是换成另一套**，避免模块内出现第二种风格。
