---
name: repo-debrand-rename
description: 把一个仓库里的外部项目/平台命名（上游产品名、参考仓库名、复制来的模块前缀）整体替换为本项目自有的中性命名，覆盖文件、目录、标识符、路由、CSS 类前缀、配置清单与文档，并用四道闸门验证不回归。当用户说「不要用 xxx 这种名称」「这是单独的一个项目」「去掉外部项目痕迹」，或要把 fork/参考实现改造成独立项目时使用。
agent_created: true
---

# repo-debrand-rename —— 去外部命名重命名

## 何时用

- 用户明确表达：「不要用类似这种 octop / dsh 的名称」「这是单独的一个项目」「去掉外部平台痕迹」。
- 仓库里有从别处复制来的模块前缀、文档名、extensions 文件名、CSS 类前缀。
- 目标：**行为不变，只改命名**；改完必须四道闸门全绿。

## 铁律

1. **先盘点，再动手。** 没拿到完整清单就开始 sed，一定会漏（漏在配置清单里就会「文件存在但没人加载」）。
2. **不要批量 `git` 操作**（`git mv` / `commit` / `stash`）除非用户明确要求。用普通 `mv`/`rm`，把状态留在工作区。
3. **注释只改措辞、不改逻辑。** 把品牌名换成中性描述（如「参考实现」→「既有规范」「内核的」），不要留下 `xxx`→`xxx` 式的空替换。
4. **文档正文不要编造。** 去标识化时把无法复原的出处改成中性表述，并在归档 README 里说明「原始出处需查版本历史」，不要伪造路径。
5. **改完必须验证**，并给出 before/after 证据。

## 步骤

### 1) 盘点（一次性拿全清单）

```bash
# 文件级清单 + 每个文件的命中次数（按次数排序 = 工作量排序）
grep -rniE "<brand1>|<brand2>|<brand3>" -l . \
  | grep -vE "node_modules|target/|dist/|\.git/|<build-out>/" | sort
grep -rniE "<brand1>|<brand2>" -c . \
  | grep -vE "node_modules|target/|dist/|\.git/" | grep -v ":0$" | sort -t: -k2 -rn
```

清单要覆盖 7 类落点，缺一类就会留下「幽灵引用」：

| 类别 | 典型位置 | 漏掉的后果 |
|---|---|---|
| 源文件/目录名 | `src/<brand>.rs`、`extensions/<brand>-*.ts` | 编译/打包时找不到 |
| 标识符 | 函数/命令/结构体名 | 前后端契约断裂 |
| **配置清单** | `capabilities.json`、`Cargo.toml`、tauri resources 白名单 | **静默不加载**（最难发现） |
| 路由/URL | 前端 router、重定向 | 404 / 死链 |
| CSS 类前缀 | 全局样式表 | 样式串味（改完看不见，靠真实渲染才发现） |
| 文档/README | 标题、正文、文件名 | 用户第一眼就看到旧名 |
| 构建产物 & 运行时数据目录 | `target/...`、`~/Library/Application Support/<app>/` | 旧名副本污染 UI 列表 |

### 2) 文件与目录改名

```bash
mv old.ts new.ts
mkdir -p newdir && mv olddir/* newdir/ && rmdir olddir
# 文档批量去前缀
mkdir -p docs/alignments && for f in docs/<BRAND>-*.md; do
  mv "$f" "docs/alignments/$(basename "$f" | sed 's/^<BRAND>-//')"
done
```

### 3) 文本替换：优先 python，不用 sed

```bash
python3 - <<'PY'
import pathlib
MAP = [
  ("<brand>-module", "agent-module"),   # 长模式在前
  ("<brand>_cmd", "agent_cmd"),
  ("<brand>-", "agent-"),
  ("<Brand>", "中性词"),
  ("<BRAND>", "NEUTRAL"),
]
for p in list(pathlib.Path("src").rglob("*")) + [pathlib.Path("README.md")]:
    if p.is_file() and p.suffix in {".ts", ".vue", ".rs", ".css", ".json", ".md"}:
        t = p.read_text(encoding="utf-8"); o = t
        for a, b in MAP: t = t.replace(a, b)
        if t != o: p.write_text(t, encoding="utf-8")
PY
```

为什么不用 sed：
- BSD/macOS `sed` **不支持 `\b` 词边界**（`s/\.octo\b/…/g` 静默不匹配，改完才发现没生效）；
- 替换里带 `/`、`&`、中文标点时转义极易出错；
- python 能 print 出 `MISS`（没命中的模式）与改动文件列表，可复核。

对**全局样式表**：根类 + 子元素前缀成套改（如根 `.agent-ops`、子 `.aops-*`），
并在文件头写明「不要在这里定义 `badge` / `tool-btn` 这类通用名的全局规则」。

### 4) 同步所有「单一真源」与兜底

```bash
grep -rn "<old-name>" <manifest.json> <bridge>.rs <defaults>.rs   # 清单 / 兜底 / 单测夹具
```
- 扩展/插件清单里的文件名字符串；
- 代码里的**硬编码兜底数组**（`unwrap_or_else(|| vec!["old.ts"])`）；
- 单测夹具字符串（改了不改夹具，测试会红）；
- 入口 `import './styles/<old>.css'`；
- 路由重定向表；
- 验证脚本里写死的路由 / 期望文案。

### 5) 清理遗留副本（否则旧名会从 UI 里冒出来）

```bash
rm -f target/debug/extensions/<old>.ts                      # 构建产物里的旧副本
rm -f "$HOME/Library/Application Support/<app-id>/extensions/<old>*.ts"   # 运行时播种目录
```
清单里没有的旧副本不会被内核加载，但会出现在插件页列表里。清理后**重启应用**，播种逻辑按新清单补齐新名文件。

### 6) 四道闸门验证（缺一不可）

```bash
export PATH="$HOME/.cargo/bin:$PATH"   # cargo 通常不在默认 PATH
cargo check && cargo test              # Rust
pnpm run typecheck && pnpm build       # 前端类型 + 构建
pnpm test                              # 单测
node scripts/visual-check.mjs          # 真实渲染（若有）：几何断言 + 页面异常计数
grep -rniE "<old-brand>" src src-tauri/src scripts README.md docs || echo ALL_CLEAN
```

**判别标准**：真实渲染脚本的「页面异常条数」降到 0，且残留复检只剩构建产物目录。

## 相邻陷阱：Rust/Tauri 项目「所有 https 请求失败」

改命名时若顺手看到出网报错 `error sending request for url (https://…)`，
**先查 TLS feature，不要查网络**：

```bash
cargo tree -f "{p} {f}" | grep reqwest                          # 期望看到 rustls / native-tls
grep -cE '^name = "(rustls|native-tls|openssl)"' Cargo.lock     # 0 就是没有 TLS 后端
```

`reqwest = { default-features = false, features = ["json"] }` 会连带关掉 `default-tls`，
于是**任何** https 都发不出去。修：

```toml
reqwest = { version = "0.13", default-features = false,
            features = ["json", "rustls", "system-proxy", "http2"] }
```

`rustls` 走系统信任库（企业自签 CA 可过）、`system-proxy` 读系统代理（公司网络必需）。

## 上报口径

交付时按「结论 → 根因 → 证据 → 未修项」四段写：
- 命名对照表（旧 → 新），一行一类；
- 附件证据：`cargo tree` 特性对比 / 断言观测值 / 测试计数；
- 未修项要编号（A/B/C…），写清原因与建议，不要用「后续优化」这类模糊说法。
