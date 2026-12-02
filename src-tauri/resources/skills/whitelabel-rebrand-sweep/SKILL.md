---
name: whitelabel-rebrand-sweep
description: 把一个既有的上游开源项目（Go/React/Vue 任一栈）整套改成自己的白标产品——模块名、品牌名、i18n 文案、主题视觉——并在禁止 git 写操作的前提下用 build/typecheck/lint 留验证证据。当用户说「改造成我们的产品」「换成我们的名字/仓库」「rebrand」「白标」「品牌替换」「i18n 产品名替换」「沿用当前项目名」「前端科技感/换肤扩散到关键页」，或要求把某个主题/视觉风格从一页扩散到整个后台时使用。含产品名真实源头定位法、locale JSON 外科手术插 key（保住混淆 key + 最小 diff）、共享原语式主题扩散（card/data-table/shell 一次覆盖）、以及同文件批量 Edit 丢改动的坑。
agent_created: true
---

# 白标 Rebrand Sweep

把一个上游项目改造成自有品牌的完整流程。**核心风险不是改文案，而是「改了但用户看不到」和「顺手改坏了运行时标识」。**

## When to use

- 「把 new-api 改造成 emergingai-token-proxy」「换成我们仓库的名字」
- 「web/src 产品名 i18n 替换」
- 「科技感主题从登录页扩散到 dashboard/关键页」
- 任何「品牌名 + 模块名 + 视觉」三件套的整体替换

## 0. 先定位「产品名到底从哪来」——别只改前端

**踩过的坑**：只改前端 fallback，界面显示完全不变。因为显示名是**后端下发**的。

定位清单（按优先级实测，别猜）：

| 层 | 检查点 | 说明 |
|---|---|---|
| 后端常量 | `grep -rn 'var SystemName\|= "OldName"' --include='*.go'` | 通常是权威源头，经 `/api/status` 下发 |
| 下发点 | `grep -rn '"system_name"' controller/` | 确认 status 接口真的吐这个字段 |
| 持久化 | `grep -rn 'OptionMap\["SystemName"\]' model/` | 首次初始化从常量**播种到 DB**；已有库需在设置页改 |
| 前端兜底 | `DEFAULT_SYSTEM_NAME` / 各处 `|| 'OldName'` | 只在 status 未加载时生效，**必须收敛到一个常量** |
| 会话/存储 key | `auth-session`、`cache-version` | 🔴 **绝不能改**，改了等于把用户全部登出 |
| 外部集成标识 | parser id、platform id、第三方 store 名 | 改了就断链 |

判断规则：
1. 先 `ls data/` — 目录空 ⇒ 首启建库，改常量即生效；有库 ⇒ 必须提示用户在设置里改。
2. 把多处硬编码 fallback 收敛成**一个常量**（前后端各一个，互相注明 mirror）。
3. 品牌名不做翻译，但按项目 i18n 约定仍要进 locale 文件（品牌 key 各语言同值）。

## 1. 执行顺序（低风险先动）

1. 只读盘点 + 出方案文档（`docs/rebrand-plan.md`，分 Phase A–G，标注哪个 Phase 高风险）
2. License / NOTICE
3. 建**全仓 tar 快照**回退点：`tar czf /tmp/before.tgz --exclude=node_modules --exclude=.git .`
4. Go module 重命名（改 `go.mod` module 行 + 子模块 `relaykit/go.mod` + `require` + `replace` + 全仓 import）
5. infra/文档品牌 sweep（**排除源码与 i18n**，避免误伤测试 fixture 与上游 URL）
6. 后端常量（§0）
7. 前端产品名 + i18n（§2）
8. 视觉主题扩散（§3）
9. 验证（§4）

**module 重命名后的验证陷阱**：若 `main.go` 有 `//go:embed web/dist`，`go build ./...` 会因 `dist` 不存在而失败，**这不是重命名错误**。先建前端产物，或只编译业务包 `go build ./common/... ./controller/... ./model/...` 等。

## 2. locale JSON 外科手术插 key（别用 json.dumps 全量重写）

全量 `json.load` → `json.dump` 会**重排 key、破坏混淆 key、改掉缩进**，产生巨大 diff。

做法：**按行文本插入**。

```python
KEY_RE = re.compile(r'^    ("(?:[^"\\]|\\.)*"):\s')

# 1) 扫描既有 key 的行号，保持原顺序
# 2) 目标位置 = 第一个「字典序大于新 key」的既有 key 所在行之前
# 3) 从后往前插入（保证前面的行号不失效）
# 4) 若没有更大的 key，插到末尾闭合括号前，并给前一行补逗号
```

必做校验（写完立刻断言）：
- `json.loads` 能解析
- key 计数 = 原值 + 预期增量
- **混淆 key 仍在**（有的项目把某 key 写成 `\u0061` 转义来规避朴素 grep，重写会把它解密成明文 → 产生意外 diff）
- 尾换行保留
- `diff <(backup) <(new) | grep -c '^>'` = 新增数、`'^<'` = **0**

⚠️ 别顺手跑项目的 `i18n:sync` 类脚本 —— 它通常会重排**全部** locale 文件。先确认它是否在 build/test 链里（看 `package.json` scripts），不在就别跑。

## 3. 主题/视觉扩散：改共享原语，不逐页改

一页一页改样式 = 不可维护。**找共享表面（surface primitive）**：

| 目标 | 改哪里 | 覆盖面 |
|---|---|---|
| 全部卡片 | `components/ui/card.tsx` | 一次覆盖所有 Card |
| 全部数据表 | `components/data-table/**` 的容器 class | usage-logs/channels/users/tokens… |
| 全部控制台页 | `AuthenticatedLayout` 加环境背景层 | dashboard/wallet/settings… |
| 全部公共页 | `PublicLayout` | home/about/… |
| 全部页面标题 | `SectionPageLayout` | 所有用它的页 |

关键实现要点：
- **环境层（网格/极光）**：`absolute inset-0` + `pointer-events-none` + `aria-hidden`，**静态无动画**（`prefers-reduced-motion` 下仍可见）。宿主必须是 `position: relative`。若后续兄弟节点是静态定位，会把环境层盖住 → 用一层 `relative` 包裹内容。
- **不要靠改半透明背景做玻璃拟态去换可视效果**（对比度会被破坏）。更安全的做法：**只加不透明装饰**（顶部 1px 高光、标题竖条、发光 box-shadow），背景 token 与文字 token 保持不动 → 自动满足 WCAG AA。
- 装饰用 `@utility`（Tailwind v4）抽成工具类复用，颜色取 `var(--primary)` / `var(--chart-2)`，别硬编码色值。
- ⚠️ Tailwind v4 `@utility` 里的嵌套 `&::before` **会正常编译**，但用 `grep -o 'name{[^}]*}'` 验证会在第一个 `}` 截断 → 看起来像没生成。要 grep `name:before` / `name::before`。
- 加 `position: relative` 的工具类前，先确认目标组件没有调用方传 `absolute/fixed/sticky`：`grep -rnE "<Card[^>]*className=['\"][^'\"]*(absolute|fixed|sticky)"`。
- 顺手清掉**引用但未定义**的死 class（`grep -rn '<classname>' src/` 只有一处即死）。

## 4. 验证链（每阶段必跑，禁止口头声称通过）

```bash
# 前端
cd web && bun run build          # 产物存在性
bun run typecheck                # 类型（Vue 项目用 vue-tsc --noEmit）
bun x oxlint -c .oxlintrc.json <改动的每个文件>   # 只跑改动文件
# 后端
go build ./...
# 启动脚本（若环境缺依赖）
bash -n run-local.sh             # 语法
```

**lint 有历史债时，必须证明「不是我引入的」**：只对改动文件跑，然后逐条看 file:line 是否落在自己改的行上。报告要写清「余下 N 条为预存，位置 X:line 是原有写法」。用 `--format=github` 拿到 `file=...,line=...` 干净输出（避免 ANSI 色码让 grep 失配）。

**启动脚本依赖缺失时**：别急着让用户装。加**回退链**（PATH → 已知绝对路径 → 报错提示），并用 stub 干跑验证：

```bash
mkdir -p /tmp/fakebin
printf '#!/bin/sh\ncase "$1" in version) echo "go version go1.25.1 darwin/arm64";; *) echo "[dry-run] go $*";; esac\n' > /tmp/fakebin/go
chmod +x /tmp/fakebin/go
PATH=/tmp/fakebin:$PATH SKIP_BUILD=1 ./run-local.sh   # 前台跑完，不会被服务阻塞
```

## 5. 工具坑（会造成静默错误）

1. 🔴 **同一文件的多条 Edit 放在同一条消息里会丢改动**。并发写同一路径 → 部分编辑静默丢弃，工具仍报 success。**改同一文件必须串行**；跨文件可并行。**因此批量编辑后必须跑 typecheck/build，靠编译错误把丢掉的改动抓回来。**
2. macOS **BSD grep 不支持 BRE `\|` 交替**：`grep -n 'a\|b' f` 静默无输出 → 会误判「key 不存在」。**一律 `grep -E`**。
3. zsh 下 `grep --include=*.go` 不加引号报 `no matches found`；用 ripgrep / Grep 工具。
4. 递归 grep 整个 `src/` 容易被 SIGTERM 掐断 → 用 ripgrep 或缩小路径。
5. 仓库可能要 `.gitignore` 把整个前端目录排除掉（`git ls-files web | wc -l` = 0）→ **无法用 `git show HEAD:path` 取原版对比**。改用「只对改动文件跑 lint + 逐条核对行号」来证明是预存问题。

## 6. 绝对不能改（写进报告）

- 会话/存储/缓存 key（`auth-session*`、`cache-version`）→ 改 = 全员登出
- parser id / 前端持久化 id
- 上游业务概念名（如「New API channel」是**上游网关类型**，不是你的产品名）
- 上游 URL（releases API、插件市场、docs 域名、ratio config）
- 第三方系统里已存在的资源名（store/product）
- 测试 fixture 里的字符串

## 7. 报告模板

```
## 结论：<一句话>
## 改动（N 文件）
1. <文件> — <改了什么/为什么>
## 验证证据
- <命令> → EXIT 0 / 关键输出
- lint：余下 N 条为预存（列出 file:line + 原始写法）
## 有意保留（勿改）
- <项> — <原因>
## 未做 / 待决策
## git：全程只读，改动留在工作区未提交
```

## 铁律

- **禁止任何 git 写操作**（add/commit/stash/checkout/reset）——包括为了对比而 stash。只读 `status/diff/log/show` 可以。
- 改动落地前先建 tar 快照，写清回退命令。
- 不做「看起来完成了」的汇报：每条完成声明都要有命令输出支撑。
