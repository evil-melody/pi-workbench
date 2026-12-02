<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="Pi Workbench：以 Pi 为唯一内核的 Agent 桌面工作台，项目/资料库/专家/团队/技能/连接器/记忆全部做成可管理的一等公民">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white" alt="Tauri 2">
  <img src="https://img.shields.io/badge/Vue-3-4FC08D?logo=vuedotjs&logoColor=white" alt="Vue 3">
  <img src="https://img.shields.io/badge/Rust-stable-DEA584?logo=rust&logoColor=white" alt="Rust">
  <img src="https://img.shields.io/badge/Pi%20kernel-0.87.1-85E0CE" alt="Pi 内核 0.87.1">
  <img src="https://img.shields.io/badge/license-Apache--2.0-green" alt="Apache-2.0 License">
</p>

**一个窗口把 Agent 全家桶管起来**：流式对话之外，项目、资料库、专家、团队、技能、连接器、记忆都是一等公民；能力以 **Pi extension** 插件化接入，同一份磁盘状态既是模型可调用的工具，也是人可直接管理的界面。文件与执行全部本机，桥侧只透传事件、不合成。

<p align="center">
  <img src="./assets/readme/workflow.svg" width="100%" alt="工作流：下达任务 → Pi 内核 RPC 执行 → 团队拆解调度 → 记忆/技能/收件箱沉淀回访">
</p>

## 一眼看懂

| 你想做的事 | Pi Workbench 怎么做 |
|---|---|
| 把任务交给 Pi | 一句话下达，可附图 / 文件 / 引用；流式输出，每轮末尾一行「N 步 · 耗时 · token」收据，没数据不画假数字 |
| 让专家接手 | 角色注入每轮系统提示，只有**已发布**专家可召唤；按需挂载按白名单裁剪当轮工具与技能上下文 |
| 派团队干大活 | `team_dispatch` 先拆解成成员子任务，独立子进程顺序 / 并行跑；派遣卡、轨迹树、调度账本是**同一本账** |
| 看每一步怎么走的 | 轨迹面板四页签：运行链路树（按 `parentSpanId` 缩进）/ 调度账本 / 原始事件 / 用量条形图 |
| 接外部工具（MCP） | 连接器面板挂 MCP Gateway：动态 `tools/list` 聚合 + `tools/call` 转发；握手进度条可展开已连 / 未连 / 异常分组 |
| 装插件和技能 | Pi 托管包 npm / git / 本地目录一键透传；技能 frontmatter 安装期预检——内核对畸形技能静默跳过，校验必须前移 |
| 定时跑任务 | 收件箱 + 主动任务账本：到点复用常驻内核执行，失败 60s × 次数退避重试，预授权改动即时生效并记审计 |
| 让 Pi 记住你 | 长期记忆挂 `before_agent_start` 召回注入；删除进 24 小时待撤销态；画像由保留标签折叠成只读视图 |
| 管项目和资料 | 卡片式项目，进工作台后 Pi 以项目目录为 cwd；资料库五 tab，docx / xlsx 直接渲染预览 |
| 配模型 | 本地引擎接管本机 llama.cpp（探测 / 下载 / 接入一条链）；远端走 Pi 官方 Provider 目录勾选，行内测试键验连通 |
| 改界面不回归 | 三道真实渲染闸：`verify:ui` 643 断言 / `verify:pages` 90 张巡检 / `verify:flow` 102 项 E2E |

## 这是什么

Pi Workbench 是 Tauri 2 桌面应用：Vue 3 前端负责工作台界面，Rust 后端负责进程桥、调度、运行层状态与文件操作，Agent 能力全部交给 [Pi](https://pi.dev)（极简 agent harness）的 **RPC 模式 + extension 插件**——Pi 是唯一内核，不自建第二套。

```
Vue 工作区  ──invoke──>  Tauri(Rust)  ──stdio JSON──>  pi --mode rpc（微内核）
   │                          │                              │
   │                          ├─ proactive.rs  主动任务账本 / 调度 / 收件箱
   │                          ├─ mcp.rs        MCP Gateway（stdio JSON-RPC 客户端）
   │                          ├─ agent_ops.rs  运行层状态（团队 / 记忆 / 技能池 / 浏览器会话）
   │                          └─ fs / terminal / projects / library / connectors
   └──event<──────────────────┘   Pi 事件流（message_update / tool_execution_start·end / agent_settled …，桥侧只透传+补元信息，不合成）
```

- **内核启动**：`pi --mode rpc --no-session --extension <…>`，扩展清单以 `src-tauri/pi-manifest.json#extensions` 为**单一真源**（当前 13 个，数量以 `pnpm check:extensions` 为准），启动时校验清单钉住的 pi 版本与实际内核版本一致
- **运行层状态**：`agent_ops.rs` 与 `agent-*.ts` 读写同一份 `.pi/<kind>/` 磁盘状态——人面面板与 agent 工具面永远对得上
- **凭据边界**：API Key 只写 `models.json`（0600）；Pi 自身的 `auth.json` 不代管（内部凭据存储无外部可验规范）；优先级 runtime `--api-key` > `auth.json` > `models.json` > env

---

## 功能模块

### 对话与消息流

- **流式输出**：Pi RPC 事件 60ms 合帧（有序帧缓冲：连续同型增量合并、类型切换追加保序）——真实内核 3ms 内连发的 `toolcall_start` / `thinking` 不会被吃掉
- **轮次收口头四档**：进行中（实心脉冲点）｜团队执行中（空心静止点，不盖绿章不显耗时）｜已中断｜已完成（「15分20秒 · 3 步工具调用 ›」）；有工具失败时红色只给图标与「N 次工具失败」标，收口词保持「已完成」——跑完但有错 ≠ 根本没跑完
- **过程折叠**：一轮里的工具 / 思考行默认收进轮头，失败行与正文不动；折叠头红点把「有几步跑砸了」顶在摘要行尾
- **引用体系**：选中 assistant 正文浮出「添加到对话」，引用卡进 composer 托盘；下发带 `quotes` 富字段落 journal，回放两条通道（富字段优先 / 块解析兜底）都能还原
- **三条入站通道收口同一托盘**：选文件 / 拖拽 / 粘贴图片（剪贴板无路径，读 base64 走 Rust 落同一托管目录，32MiB 上限）——「只拖图不写字」合法
- **编辑重开**：用户气泡原位换成可编辑区，编辑后从该轮重新开始对话；附件 / 引用 / 产物照常带上
- **composer `+` 菜单**：1:1 WorkBuddy 召唤形态——添加文件 / 模式 / 专家 / 技能 / 连接器 / 角色六行，flyout 双列并排，窄屏回落 drill-in；专家与专家团**互斥**（选一个自动解绑另一个）
- **一行收据**：composer 上方只留工具 chips + 共 N 步 + 本轮耗时 + 本轮 token（按 `runId` 切本轮累加，provider 不回 usage 就整段隐藏）

### 专家与团队

| 概念 | 机制 |
|---|---|
| 专家角色 | `role-inject.ts` 每轮把当前角色追加到系统提示；切换即时生效（重写 `.pi/roles/current.md`），不重启内核 |
| 发布制 | 只有**已发布**专家可召唤——运行期 `load_expert` 只认 `.published.json`，草稿标灰禁用；列表页可勾选多份草稿批量发布，每份仍单独走「申请授权 → 确认 → proof → 发布」，单项失败不挡其余 |
| 按需挂载 | `expert-mount.ts` 按白名单裁剪当轮工具与技能上下文，暴露 `experts_list` 供自动分诊 |
| 团队拆解 | 调度前牵头人先做一次独立子进程纯规划，输出 `[{member, sub_task}]`；成员按各自子任务差异化派发，失败回退整任务广播并明写 `degraded`（不静默） |
| 后台调度 | `team_dispatch` 只同步写 `run_start` 返回运行号，成员在独立子进程跑；两级看门狗（静默 180s / 硬顶 30min）回收卡死成员，心跳行续住三层超时 |
| 单点轮询 | 运行日志由 ChatView 顶层 `useTeamRunFeed` 单点轮询（4s），沿 props 下发给派遣卡与轨迹树共用同一份事件——两处不同相曾是病灶 |

### 轨迹面板（中栏四页签）

| 页签 | 内容 |
|---|---|
| 步骤 | 运行链路树：节点按桥侧 `parentSpanId` 缩进，工具 / 审批挂在发起它的模型下面；`team_dispatch` 节点下挂成员收口叶子，拆解降级 / 仅计划 / 等待日志各出一行状态注记，缺数据写原因不留白 |
| 智能体 | 专家团调度账本：一运行一行总账（团名 + 策略词 + 状态词 + 时刻），展开才是成员行；行模型 / 折叠 / 计账 / 状态词全吃 `utils/teamRunLog.ts` 共享函数，与派遣卡同一本账；失败者名字进收起态，红章只报数量不够 |
| 原始事件 | 排障明细，带计数徽标与自动贴底 |
| 用量 | 按模型份额横向条形图 + 总量行，0 token 模型保底宽不消失 |

顶层「智能体」入口已下线，并入轨迹二级页签；派遣卡收口结论常驻（折叠头下、成员区外）：坏行「N 位未跑通 · M 完成」+ 明细「名字：原因首行」。

### 收件箱与主动任务

- **账本与调度**：`proactive.rs` 维护 `proactive.json` 与单调度线程，到点复用常驻 Pi 内核执行，结论写入收件箱 + 系统通知；账本跨重启存活，崩在 `running` 的任务启动时标 `interrupted` 并自动重排
- **退避重试**：失败按 60s × 次数退避，上限 3 次；调度以「计划时刻 + 周期」推进，1000 周期压测零漂移
- **预授权**：任务卡上编辑 bash 前缀与单次风险额度，改动即时生效；写入根固定项目目录，越界直接 block 并记 `proactive-audit.jsonl`
- **页面形态**：列表由未读驱动——失败未读置顶 → 未读成功 → 已读沉底；失败行挂 `.st bad` 胶囊并给**就地补跑键**，补跑后旧告警留档、新结果入账
- **后台驻留**：主窗口首次关闭询问「驻留 / 退出」并持久化；托盘菜单提供打开、暂停、下次任务状态、彻底退出；内核空闲 5 分钟回收，到点自动重拉

### 项目与工作台

- 卡片式项目列表：归档 / 绑定目录 / 预算与工作项；进入工作台后 Pi 以该项目目录为 cwd 启动
- **首页兜底**：没选项目直接发送——`workspace_scratch_create` 建临时工作区并自动登记为项目，暂存文本 / 专家 / 附件由 `watch(cwd)` 补发编排消费，创建失败不静默（还原草稿并亮原因）
- 头部两行制整块 sticky：第一行「来路与处境」（返回 + 面包屑 + 元信息推右），第二行「身份与动作」；空态直接挂「选择目录 / 在对话中打开」两键
- 代码库索引卡在项目「配置」页：索引是项目资产的生命周期，不是本次请求的轨迹

### 能力中心

页签按**使用频度**排：专家 / 团队 / 连接器 / 技能 / 市场池 / 浏览器。前四个是能力市场，后两个是运行层面板。装配闭环：专家卡脚部直接挂「加入团队」入队键，弹窗选团队名录落库——不要求跨页找入口。

- **连接器**：MCP server 增删与启停，工具注入白名单；删除图标未二次确认前保持中性无红框
- **技能**：磁盘扫描（`~/.pi/agent/skills/` + 项目 `.pi/skills/`）与内核 `get_commands` 双来源；安装需重启内核生效
- **浏览器**：会话面板（open / fetch / screenshot 工具的运行层）

### 插件

- **两层开关分开**：加载层把 `.ts` 在 `extensions/` 与 `extensions-disabled/` 间搬运（pi 0.87.1 无条件自动加载 agent 目录，**文件位置即唯一真源**；内置扩展只读、只停不删，防 seed 复活）；工具层写 `defaultTools`
- **Pi 托管包透传**：npm / git / 本地目录包的源语法、落盘与持久化全部交给 `pi install|remove|update` 原样透传（`pi_pkg.rs` 只 spawn 子进程并解析 `pi list` 输出，零复刻 pi 语义）；可更新检测走平台标准工具（npm 比版本、git 比 `ls-remote`）
- **生态四卡**一键 `npm:<pkg>` 安装：pi-web-access / pi-subagents / pi-mcp-adapter / pi-plan-mode，卡形态对齐 VS Code Marketplace
- 工具条「全部停用 / 恢复」一键排查扩展冲突，改动重启内核生效

### 资料库与记忆

- 资料库 / 搜索 / 最近 / 输出 / **记忆** 五 tab；目录头双视图开关——文档默认列表、素材默认网格，选中文件类型驱动默认档
- 预览头动作三级分档：保存（主动作）/ 删除（危险）留行面，其余六项收进行尾 `⋯`；状态旗统一基座 `.st` 胶囊
- Office 预览：docx / xlsx 直接渲染，pptx / pdf 降级提示用「原件」打开（12 MiB 上限）
- **记忆**：删除进 24 小时待撤销态，可跳过窗口立即永久删除（二次确认 + `memory-audit.jsonl` 留痕）；到期由调度 tick 自动硬失效；词面召回评测基线见 `eval/memory-recall-100.jsonl`（`pnpm eval:memory`）

### 模型

| 形态 | 机制 |
|---|---|
| 本地引擎 | 接管本机 llama.cpp（不随应用打包）：探测 / 精选目录下载 / 启动接入一条链，下载源在设置页配置 |
| 远端服务 | Pi 内核自检卡 + 手工模型卡 + Provider 目录（数据源 Pi 官方 `pi.dev`，与内核同一份）；三段式排布，行内测试键可达 `.st ok` / 不通 `.st bad` |
| 写盘口径 | provider 级**永不写** `baseUrl`/`api`（下沉模型级，防污染协议通道）；free 只认 `:free` 后缀；空 `baseUrl` 条目禁用勾选不静默丢弃 |
| 生效方式 | 保存触发 `pi_restart` 原地重启内核，新 provider / model / api-key 在新进程生效；API Key 默认掩码，行尾眼睛键切换 |

设置页「模型」分区内嵌完整 ModelsView（唯一真源一份），侧栏导航除名；`/models` 路由保留作深链兜底。

### 侧栏与设置

- **侧栏**：品牌头 →「新会话」→ 主菜单（对话 / 收件箱 / 插件 / 能力 / 资料库，收件箱行尾未读角标）→ 可开合「项目和任务」分组 → 底部一行并排主题与设置键；折叠成 56px 图标轨，窄屏自动收起记来路、回宽屏恢复
- **设置**：1:1 WorkBuddy 三组侧栏 18 项 + 顶部搜索（按分区标题与说明文案过滤，命中浮出）；**危险区隔离**——完全访问侧栏项标红 + 分区顶部红横幅把代价写在开关前；**即时生效零保存**——字号四档即改 `--fs-scale`、主题即改 `data-theme`

### 视觉基座

- **令牌层**对齐 ag-ui Dojo CopilotCloud palette：底色暖灰紫（浅 `#e4e4ec`）、强调 mint（`#1b936f` / `#85e0ce`）只服务主行动；活体蓝 `--live`（`#4a6fd8` / `#9db8ff`）专管进行 / 等待——行动色与状态色永不同行竞争
- **状态点词制**：常态状态 = 色点 + 词无药丸底，填充胶囊只留失败 / 中断一档
- **页面壳定律**：所有内容页壳统一 `max-width: var(--page-max)` 居中，切页不跳位；对话页内容列共用 `--chat-pad` 与 `--chat-col` 对齐线
- 深浅双主题全令牌层同步；字号七档等比缩放、44px 命中区、6px 圆头细滚动条、焦点环全站统一
- 以上均有 `visual-check` 几何 / 静态断言守护；重设计草图集见 [docs/REDESIGN-SKETCH-2026-11-28.html](docs/REDESIGN-SKETCH-2026-11-28.html)

---

## 构成

### 技术栈

| 层 | 技术 |
|---|---|
| 桌面框架 | Tauri 2（Rust：桥接 / 调度 / 运行层 / 文件 / MCP Gateway / 目录拉取） |
| 前端 | Vue 3 + Vite + TypeScript，i18n 中英双语（`check:i18n:strict` 守键=原文） |
| Agent 内核 | [Pi](https://pi.dev) `@earendil-works/pi-coding-agent` 0.87.1，RPC 模式 + 13 个 extension |
| 工具接入 | MCP Gateway（stdio JSON-RPC）+ Pi extension 工具面 |
| 验证 | 无头 Chrome 真实渲染巡检（visual-check 643 断言）+ Playwright 流程 E2E + vitest / cargo test |

### 扩展清单（`src-tauri/extensions/`，单一真源 `pi-manifest.json`）

| 扩展 | 职责 |
|---|---|
| `sandbox-env.ts` | 声明式沙箱环境 + 企业能力接缝（`sandbox_list` / `sandbox_run`，fail-closed） |
| `role-inject.ts` | 角色注入（`before_agent_start` → addendum 段） |
| `agent-teams.ts` | 团队编排（create / dispatch / status） |
| `agent-memory.ts` | 长期记忆（store / recall） |
| `agent-skill-pool.ts` | 技能池（publish / list / install） |
| `agent-browser-session.ts` | 浏览器会话（open / fetch / screenshot） |
| `agent-codebase.ts` | 代码库索引（index / status） |
| `agent-guard.ts` | 工具守卫（bash 命令拦截） |
| `agent-tool-gate.ts` | 硬审批（`ctx.ui.confirm` → 前端批准横幅） |
| `agent-mcp-bridge.ts` | MCP 桥接（`mcp__` 工具转发） |
| `agent-suggest.ts` | 延续建议（appendEntry → 三条推荐） |
| `expert-mount.ts` | 专家按需挂载（白名单裁剪 + `experts_list`） |
| `tool-result-normalize.ts` | 工具结果 content 归一化（防压缩路径中断整轮） |

### 目录结构

```
├── docs/
│   ├── ARCHITECTURE.md              # 产品结构与工程契约
│   ├── AGENT-OPS.md                 # 运行层：团队 / 记忆 / 技能池 / 浏览器会话
│   ├── PAGE-FUNCTION-AUDIT.md       # 逐页功能审计与已知问题
│   ├── IMPLEMENTATION-PLAN.md       # 内核能力落地路线
│   ├── REDESIGN-SKETCH-2026-11-28.html  # UI 重设计草图集（G1–G6 规则 + 逐页线框 + 批次）
│   ├── roles.md                     # 专家角色机制与新增角色的写法
│   └── alignments/                  # 历史对齐记录（归档）
├── assets/readme/                   # README 视觉素材
├── eval/                            # 记忆召回评测基线
├── src/                             # Vue 前端
│   ├── views/                       # 14 路由页面
│   ├── components/chat/             # 消息流 / 派遣卡 / 账本 / 轨迹树 / composer
│   ├── composables/                 # usePi / useTeamRunFeed / 帧合帧
│   ├── utils/                       # teamRunLog 共享账本 / workMode / sanitizeHtml
│   └── styles/                      # base.css 令牌层 + ui-kit.css 设计基座
├── scripts/                         # visual-check / patrol / flow / i18n 校验 + preview.mjs
└── src-tauri/
    ├── extensions/                  # Pi 扩展（见上表）
    ├── resources/                   # 随包专家 / 团队 / 技能（seed 只补缺失）
    ├── capabilities/default.json    # Tauri ACL
    └── src/
        ├── pi_bridge.rs             # Pi RPC 桥（启动 / 复用 / 重启 / 注入扩展）
        ├── mcp.rs                   # MCP Gateway
        ├── proactive.rs             # 主动任务账本 / 调度 / 收件箱
        ├── agent_ops.rs             # 运行层状态（与 extension 共根）
        ├── roles.rs / skills.rs / tools.rs / models.rs / capabilities.rs
        ├── pi_pkg.rs                # Pi 托管包透传（spawn + 解析，零复刻语义）
        └── fs.rs / terminal.rs / projects.rs / library.rs / connectors.rs
```

---

## 快速开始

环境：**Node.js ≥ 20**、**pnpm**、**Rust 工具链**（`~/.cargo/bin` 不在默认 PATH 时先 export）、Tauri 2 系统依赖（见 [Tauri 前置条件](https://tauri.app/start/prerequisites/)）。

```bash
# 必须装 agent harness，不是计算 π 的那个同名包！
npm install -g @earendil-works/pi-coding-agent
pi --version          # 期望 0.87.x

pnpm install
npm run app:dev       # 拉起桌面 App（前置校验 pi/cargo/端口，缺什么直接报）
```

> ⚠️ `npm i -g pi` 装到的是 `pi-number`（圆周率计算器）。它同样创建 `pi` 可执行文件，
> 但任何参数只打印 `3` 就退出且不支持 RPC——表现为「应用能启动、内核无反应」。
> 正确包：`@earendil-works/pi-coding-agent`。

| 命令 | 作用 |
|---|---|
| `npm run app:dev` / `app:build` | 桌面开发 / 打包（macOS .app/.dmg，Windows .msi） |
| `npm run app:dev:web` | 浏览器开发服务器：只验证 UI，内核不可用（页面会提示） |
| `npm run app:check` / `app:preflight` | 环境 → cargo check → 前端构建全量校验 / 只跑前置检查 |
| `pnpm build` / `pnpm typecheck` | 前端产物 / vue-tsc 类型检查 |
| `npm run verify:ui` | 真实渲染巡检：无头 Chrome 跑 dist，643 条几何 / 静态 / DOM 断言 |
| `npm run verify:pages` | 全页自动巡检：全路由 × 明暗 × 3 断点 ≈ 90 张截图 + 缺陷探测（溢出 / 破图 / 超小字 / 文字裁切 / 空壳页） |
| `npm run verify:flow` | 端到端流程：协议 / 门控 / 记忆 / 检查点 harness + 真内核 E2E + 专家协作链路（102 项断言） |
| `pnpm check:i18n:strict` / `check:extensions` / `eval:memory` | 双语死键清零 / 扩展清单核对 / 记忆召回评测 |

两个 verify 命令前置 `vite build` 是刻意的：它们服务 `dist` 而不是源码，改完直接跑会测到陈旧 bundle 假失败（2026-11-25 实测踩过）。`verify:pages` 的文字探测用 Range 实测字形宽度不用 `scrollWidth`——后者把尾部 padding 计入并向上取整，成片假阳性。

## 已知边界

- **沙箱**：仅 Pi extension 工具接缝（`sandbox_list` / `sandbox_run`）；无 Rust 模块、无 UI 面板，目录为空时工具如实报 0
- **MCP 工具可见性**：MCP server 跑在 Tauri 侧，白名单目前只保证工具名进内核配置，真正可见还需一条 Tauri→Pi 桥接
- **触达通道**：外部 IM / 邮件 / webhook 未接入；应用真正退出期间不调度（无系统级守护进程）
- **凭据**：不代管 Pi 的 `auth.json`；用户若在 Pi 侧配过，那边优先
- **Office 预览**：docx / xlsx 渲染，pptx / pdf 降级提示用原件打开；12 MiB 上限
- **向量检索**：记忆召回是词面匹配 + 保留标签折叠，本轮不接向量库
- **技能**：安装后需点「重启内核」，`pi_start` 才重新枚举目录
- **Pi 托管包**：端到端加载需在 `pnpm tauri dev` 内人工确认（代码与语法校验已过）

下一步路线见 [docs/IMPLEMENTATION-PLAN.md](docs/IMPLEMENTATION-PLAN.md)：Pi RPC 全双工 → 会话树 UI → MCP 工具注入 → 沙箱执行重定向 → 环境快照绑定会话节点。

## License

仓库根的 [`LICENSE`](./LICENSE) 为 **Apache-2.0**。
