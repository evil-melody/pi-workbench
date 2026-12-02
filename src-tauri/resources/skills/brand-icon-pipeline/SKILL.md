---
name: brand-icon-pipeline
description: 从一张吉祥物/Logo 图生成全套平台应用图标（macOS icns / Windows ico / Android mipmap / favicon / 前端品牌图）并接上真实渲染回归。当用户说「用这张图做图标」「替换应用图标」「图标要圆角」「桌面/Dock 图标不对」「品牌图有白底/不透明」「logo 不清楚」时使用。
agent_created: true
---

# 品牌图标流水线

一个真源 → 全套平台图标。所有尺寸由脚本派生，禁止手工另存图标（下次重跑会被覆盖，尺寸/圆角必然不一致）。

## 何时用

- 用户给一张图，要「做成所有 icon / 圆角放 Dock 和桌面」
- 应用图标还是旧的、与新版品牌图不一致
- 界面里的品牌图有白底方块、发糊、位置不对

## 步骤

### 1. 抠图（源图带背景时）

用 `buddy-image-processing` 技能：先 `connect_cloud_service` 拿凭证，再

```bash
python3 <SKILL_DIR>/scripts/buddy-image-processing.py image-edit \
  --operation matting --image-file "<绝对路径>" --token "<clientTempToken>"
```

产出落到 `assets/brand/mascot-transparent.png`（真源，别再改）。验证：`alpha extrema` 最小值必须是 0。

### 2. 生成全套

`scripts/make-icons.py`（本技能附带，拷进目标仓库的 `scripts/`）：

```bash
python3 scripts/make-icons.py --src assets/brand/mascot-transparent.png --repo .
```

| 目标 | 产物 |
|---|---|
| macOS / Dock / 桌面 | `src-tauri/icons/icon.icns`（16→1024） |
| Windows | `src-tauri/icons/icon.ico` + `Square*Logo.png` + `StoreLogo.png` |
| 通用位图 | `icons/{32x32,64x64,128x128,128x128@2x,icon}.png` |
| Android | `icons/android/mipmap-*`（启动图标圆角/圆形 + 自适应前景 + 背景色） |
| 浏览器 | `public/favicon.png` + `index.html` 的 `<link rel="icon">` |
| 界面内 | `src/assets/mascot.png`（走打包器，带 hash） |

### 3. 界面接入

```ts
import mascotUrl from '@/assets/mascot.png'   // 或 @/assets/logo.png
```
```vue
<img :src="mascotUrl" alt="" />
```

## 设计参数（macOS）

| 参数 | 值 |
|---|---|
| 圆角 | 边长 × 22.37%（Big Sur 后系统**不**替应用裁圆角，必须自己画） |
| 主体高度占比 | 74%（80% 时边角贴边，显脏） |
| 底部留白 | 10% |
| 内描边 | `rgba(255,255,255,0.67)`，宽 `size/256`（暗色 Dock 上能认出边界） |

`iconutil` 缺失时跳过 icns 并明说，别静默产出半个结果。

## 两个必踩的坑

1. **模板静态 `src="/x.png"` 会被当项目根路径解析。**
   Vue 的 asset 转换把绝对路径交给打包器，仓库根一旦有同名文件就**静默覆盖** `public/` 里那张。真实案例：根目录遗留的不透明原图顶掉了透明版，首页 logo 带一圈白底方块，而 typecheck/build 全绿。
   → 品牌图放 `src/assets/` 用 `import`；同时删掉仓库根与 `public/` 的同名文件。

2. **透明底必须用像素证明。**
   把原图画进 canvas 读左上角像素 alpha，`!== 0` 即失败。肉眼在浅色主题下看不出白底。

## 回归断言（加进项目的真实渲染脚本）

- 主图标 1024 方形且 `colorType=6`（读 PNG 头：offset 16/20 宽高、25 色彩类型）
- 32×32 同样带 alpha
- `icon.icns` / `icon.ico` 存在且体积合理
- 界面品牌图长边 ≥ 2× 显示尺寸
- 品牌图透明（四角 alpha = 0）
- 品牌图只有一处（旧小图必须下线）

## 收尾

- 真机验证：`pnpm tauri build` 后看 Dock / 桌面 / 任务栏。**系统图标缓存会让旧图标残留**，必要时重建 .app 或清理缓存再判断。
- 文档化参数与坑（本项目写在 `docs/BRAND.md`）。
