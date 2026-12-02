#!/usr/bin/env node
/**
 * UI 回归验证：用本机 Chrome 渲染 `dist` 产物，对关键路由截图并做程序化几何断言。
 *
 * 为什么需要它：`vue-tsc` / `vite build` 只能证明「类型对、能打包」，
 * 证明不了「按钮没被压成方块」「下拉菜单没被挤成竖排」这类纯视觉回归。
 * 本项目真实发生过一次全局 CSS 污染（agent-ops.css 的 .tool-btn 把能力中心的
 * 带文字按钮压成 30×30），三道静态闸门全绿却没有拦住——只有真实渲染能发现。
 *
 * 用法：
 *   pnpm build && node scripts/visual-check.mjs
 *   CHROME_PATH=/path/to/chrome node scripts/visual-check.mjs   # 自定义浏览器
 *
 * 依赖：playwright-core（项目依赖或全局均可）。本机需安装 Chrome/Chromium。
 * 产物：截图写入 `.visual-check/`（已 gitignore 友好，可自行清理）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIST = path.join(ROOT, 'dist')
const OUT = path.join(ROOT, '.visual-check')
const PORT = Number(process.env.VISUAL_CHECK_PORT ?? 4321)

// 起服务 / 找 Chrome / 载 playwright 与 simulate-run-chain.mjs 共用一份实现。
const { findChrome, loadPlaywright, serveDist, inspectRunGraph } = await import('./lib/preview.mjs')
const { PI_STUB_SCRIPT: STUB_SCRIPT } = await import('./lib/pi-stub.mjs')

/** 断言收集器：全部通过才算成功，任一失败以非零码退出，可直接接 CI。 */
const results = []
function assert(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail ?? ''}`)
}

/**
 * 读 PNG 头部拿尺寸与色彩类型（6 = RGBA，即带 alpha 通道）。
 * 应用图标是二进制产物，静态类型检查完全覆盖不到，只能直接查文件。
 */
function readPng(file) {
  try {
    const b = fs.readFileSync(file)
    if (b.readUInt32BE(0) !== 0x89504e47) return null
    return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), colorType: b[25] }
  } catch {
    return null
  }
}

/** 打包用的应用图标：尺寸够 + 带 alpha + icns/ico 都在。 */
function checkIcons() {
  const icons = path.join(ROOT, 'src-tauri', 'icons')
  const main = readPng(path.join(icons, 'icon.png'))
  assert(
    '应用主图标为 1024 方形且带 alpha',
    Boolean(main && main.w === 1024 && main.h === 1024 && main.colorType === 6),
    main ? `${main.w}x${main.h} colorType=${main.colorType}` : 'icon.png 读取失败',
  )
  const small = readPng(path.join(icons, '32x32.png'))
  assert(
    '小尺寸图标同样带 alpha（Dock/任务栏不留白底）',
    Boolean(small && small.w === 32 && small.colorType === 6),
    small ? `${small.w}x${small.h} colorType=${small.colorType}` : '32x32.png 读取失败',
  )
  for (const [name, min] of [['icon.icns', 100_000], ['icon.ico', 50_000]]) {
    const p = path.join(icons, name)
    const size = fs.existsSync(p) ? fs.statSync(p).size : 0
    assert(`存在 ${name}`, size > min, `${Math.round(size / 1024)}KB`)
  }
}

/**
 * 令牌漂移门禁：--r-md / --font-mono 从未定义，却曾在 4+11 处被引用；
 * 前者圆角塌成直角，后者丢失中文字体回退。此处静态锁死，避免回潮。
 */
function checkTokenDrift() {
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)],
    )
  const bad = []
  for (const file of walk(path.join(ROOT, 'src')).filter((f) => f.endsWith('.css'))) {
    const css = fs.readFileSync(file, 'utf8')
    const name = path.relative(ROOT, file)
    if (/var\(--r-md/.test(css)) bad.push(`${name}: r-md`)
    if (/var\(--font-mono/.test(css)) bad.push(`${name}: font-mono`)
    if (/font-family:\s*ui-monospace/.test(css)) bad.push(`${name}: mono stack`)
  }
  assert('精细化：无未定义圆角/等宽令牌漂移', bad.length === 0, bad.slice(0, 3).join(', '))
}

async function main() {
  if (!fs.existsSync(path.join(DIST, 'index.html'))) {
    console.error('dist/index.html 不存在，请先执行 pnpm build。')
    process.exit(2)
  }
  const chrome = findChrome()
  if (!chrome) {
    console.error(
      '未找到 Chrome/Chromium。请安装，或设置 CHROME_PATH=<可执行文件路径> 后重试。',
    )
    process.exit(2)
  }

  const { chromium } = loadPlaywright()
  fs.mkdirSync(OUT, { recursive: true })
  checkIcons()
  checkTokenDrift()
  const server = (await serveDist(DIST, PORT)).server
  // --disable-gpu：这套脚本在同一台机器连跑时，GPU 进程会偶发崩溃，表现为
  // 任意一步抛 “Target page ... has been closed”。关掉 GPU 走软件渲染后 123/123 稳定。
  const browser = await chromium.launch({ executablePath: chrome, args: ['--disable-gpu'] })
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })

  const errors = []
  // 带上出错时所在路由，否则「1 条页面异常」无法定位到具体页面。
  page.on('pageerror', (e) => errors.push(`${page.url().split('#')[1] ?? page.url()} → ${e.message}`))

  const go = async (hash, wait = 800) => {
    await page.goto(`http://localhost:${PORT}/${hash}`, { waitUntil: 'load' })
    await page.waitForTimeout(wait)
  }
  const shot = async (name) => {
    // animations:'disabled'：降级态骨架屏的 spinner 是无限动画，会把截图一直拖到超时
    // （实测卡在 04-capabilities-skill，日志停在 fonts loaded 之后）。冻结动画到结束态再拍。
    await page.screenshot({ path: path.join(OUT, `${name}.png`), animations: 'disabled' })
  }

  // ── 1. 导航结构：单列侧栏（#35 对齐 WorkBuddy 形态）─────────
  await go('#/chat')
  // 单列侧栏：主导航在 .sb-nav 下带文字行；设置行同用 .sb-item 但在 .sb-foot，不计入。
  const navTitles = await page.locator('.sidebar .sb-nav .sb-item').evaluateAll((els) =>
    els.map((e) => e.getAttribute('title') ?? ''),
  )
  // 插件并入能力中心「插件」页签，侧栏除名；「模型」一级页管全量配置，
  // 对话 composer 挂快捷切换器——两处并存，语义不同。
  const EXPECTED_NAV = ['对话', '收件箱', '资料库', '专家 · 技能 · 连接器 · 插件', '模型']
  assert(
    '主导航文案与预期完全一致',
    JSON.stringify(navTitles) === JSON.stringify(EXPECTED_NAV),
    JSON.stringify(navTitles),
  )
  assert('主导航仅 5 项', navTitles.length === 5, `count=${navTitles.length}`)
  assert(
    '#35：单列侧栏——旧双层（图标轨+会话面板）已下线',
    (await page.locator('.sidebar .rail').count()) === 0 &&
      (await page.locator('.sidebar .side-panel').count()) === 0 &&
      (await page.locator('.sidebar .sb-nav').count()) === 1,
    `rail=${await page.locator('.rail').count()} panel=${await page.locator('.side-panel').count()}`,
  )
  assert(
    '#35：单列含新建任务行、「项目和任务」分组与项目列表，且无「最近」段',
    (await page.locator('.sidebar .sb-new').count()) === 1 &&
      (await page.locator('.sidebar .sb-section').count()) === 1 &&
      (await page.locator('.sidebar .ws-list').count()) === 1 &&
      !(await page.locator('.sidebar').innerText()).includes('最近'),
    '',
  )
  assert(
    '#35：底部无帐号/积分块，只有主题与设置两键',
    (await page.locator('.sidebar .sb-foot').innerText()).includes('设置') &&
      !(await page.locator('.sidebar').innerText()).includes('帐号'),
    '',
  )
  // #81：底部两键并成一行——主题键与设置键纵中心重合、等宽平分（±2px 容差）。
  // 曾两键堆叠占两行，侧栏底部白截；几何锁盯的是「同一行」这个事实本身。
  const footGeo = await page.locator('.sidebar .sb-foot > *').evaluateAll((els) =>
    els.map((e) => {
      const r = e.getBoundingClientRect()
      return { midY: r.top + r.height / 2, width: r.width }
    }),
  )
  assert(
    '#81：底部两键同行等宽——midY 重合且宽度差 ≤2px',
    footGeo.length === 2 &&
      Math.abs(footGeo[0].midY - footGeo[1].midY) <= 4 &&
      Math.abs(footGeo[0].width - footGeo[1].width) <= 2,
    JSON.stringify(footGeo),
  )

  // 精细化：长文本收口。侧栏品牌名曾注入长文本溢出 1013px（nowrap 无 ellipsis）。
  // 注入后立刻还原，避免污染后续导航/截图断言。
  const bnameClip = await page.evaluate(() => {
    const el = document.querySelector('.sb-title')
    if (!el) return null
    const old = el.textContent
    el.textContent = '超长文本压力测试'.repeat(12)
    // text-overflow:ellipsis 只改渲染不裁 scrollWidth，故只断言样式生效。
    const ok = getComputedStyle(el).textOverflow === 'ellipsis'
    el.textContent = old
    return ok
  })
  assert('精细化：侧栏品牌名超长文本有 ellipsis 收口', bnameClip === true, String(bnameClip))
  // #35：折叠键开合——收起后列宽 56px 且只剩图标；再展开恢复文字与项目分组。
  const collapseBtn = page.locator('.sidebar .sb-collapse')
  await collapseBtn.click()
  await page.waitForTimeout(400)
  const miniBox = await page.locator('.sidebar').boundingBox()
  const miniText = await page.locator('.sidebar').innerText()
  assert(
    '#35：折叠态——56px 图标轨，文字与项目分组隐藏',
    miniBox !== null && Math.abs(miniBox.width - 56) <= 1 && !miniText.includes('项目和任务'),
    `w=${miniBox?.width}`,
  )
  await shot('01b-sidebar-mini')
  await collapseBtn.click()
  await page.waitForTimeout(400)
  const wideBox = await page.locator('.sidebar').boundingBox()
  assert(
    '#35：展开态回到 248px 且分组重现',
    wideBox !== null && Math.abs(wideBox.width - 248) <= 1 && (await page.locator('.sidebar .ws-list').isVisible()),
    `w=${wideBox?.width}`,
  )
  await shot('01-hero')

  // ── 2. 下拉菜单不得被触发器宽度钳死（曾把选项压成竖排） ───────────────
  const trigger = page.locator('.bar-right .app-select .trigger').first()
  if (await trigger.count()) {
    await trigger.click()
    await page.waitForTimeout(300)
    const t = await trigger.boundingBox()
    const m = await page.locator('.bar-right .app-select .menu').first().boundingBox()
    assert(
      '下拉菜单宽于触发器',
      Boolean(t && m && m.width > t.width),
      `trigger=${t ? Math.round(t.width) : '?'}px menu=${m ? Math.round(m.width) : '?'}px`,
    )
    await shot('02-hero-mode-open')
  }

  // ── 3. 首页输入框必须可输入（曾有 :disabled="!cwd" 把整块锁死） ─────────
  await go('#/chat')
  const input = page.locator('.hero-input-wrap .app-textarea').first()
  const inputDisabled = await input.isDisabled().catch(() => null)
  assert(
    '首页输入框未绑定目录时仍可输入',
    inputDisabled === false,
    `disabled=${inputDisabled}`,
  )
  // 真敲几个字：只查 disabled 属性证明不了「字进得去」。
  await input.click()
  await page.keyboard.type('冒烟测试')
  const typed = await input.inputValue().catch(() => '')
  assert('首页输入框能收到键入内容', typed.includes('冒烟测试'), `value="${typed}"`)

  // ── 4. 工作目录是**一个**控件（项目与目录合并），且模型入口在首屏 ──────
  const wsTriggers = await page.locator('.hero-input-wrap .ws-trigger').count()
  assert('首页工作目录只有一个入口', wsTriggers === 1, `count=${wsTriggers}`)
  const legacyPick = await page.locator('.bar-pick').count()
  assert('旧的独立「换目录」按钮已合并下线', legacyPick === 0, `count=${legacyPick}`)
  const wsText = (await page.locator('.hero-input-wrap .ws-trigger').first().innerText().catch(() => '')).trim()
  assert('未绑定目录时入口写着「选择工作目录」', wsText.includes('工作目录'), `text="${wsText}"`)

  // 真点开菜单：Teleport 到 body，留在 Hero 里会被 overflow 裁掉
  await page.locator('.hero-input-wrap .ws-trigger').first().click()
  await page.waitForTimeout(150)
  const menuLoc = page.locator('.ws-menu').first()
  const menuVisible = await menuLoc.isVisible().catch(() => false)
  const menuText = (await menuLoc.innerText().catch(() => '')).trim()
  assert('目录菜单能真的展开', menuVisible, `visible=${menuVisible}`)
  assert(
    '菜单里既有项目列表也有「选择本地目录…」',
    menuText.includes('选择本地目录'),
    `text="${menuText.replace(/\s+/g, ' ').slice(0, 60)}"`,
  )
  // 只看 isVisible 会漏：它不检查是否在屏内。Teleport + fixed 定位一旦没算坐标，
  // 菜单会落在页面末尾（y = 视口高），断言全绿而用户什么都看不到。
  const menuBox = await menuLoc.boundingBox()
  const trigBox = await page.locator('.hero-input-wrap .ws-trigger').first().boundingBox()
  const vp = page.viewportSize() ?? { width: 1440, height: 900 }
  assert(
    '目录菜单位于视口内（不是甩到页面末尾）',
    Boolean(
      menuBox &&
        menuBox.y >= 0 &&
        menuBox.y + menuBox.height <= vp.height + 1 &&
        menuBox.x >= 0 &&
        menuBox.x + menuBox.width <= vp.width + 1,
    ),
    menuBox
      ? `menu=(${Math.round(menuBox.x)},${Math.round(menuBox.y)}) ${Math.round(menuBox.width)}x${Math.round(menuBox.height)} vp=${vp.width}x${vp.height}`
      : 'no box',
  )
  assert(
    '目录菜单水平对齐触发器',
    Boolean(menuBox && trigBox && Math.abs(menuBox.x - trigBox.x) <= 48),
    menuBox && trigBox
      ? `menu.x=${Math.round(menuBox.x)} trigger.x=${Math.round(trigBox.x)}`
      : 'no box',
  )
  await shot('01d-hero-workspace-menu')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(120)
  const menuClosed = await page.locator('.ws-menu').count()
  assert('Escape 能收起目录菜单', menuClosed === 0, `count=${menuClosed}`)
  // 落地页 composer 必须挂模型快捷切换器（用户点名刚需）；侧栏「模型」页管全量配置。
  const hasModel = await page.locator('.model-switcher').count()
  assert('首页 composer 有模型选择器', hasModel === 1, `count=${hasModel}`)
  // 模型名旁边重复打印 provider·model 是纯噪音，已移除
  const dupHint = await page.locator('.ms-hint').count()
  assert('模型名后不再重复显示 provider', dupHint === 0, `count=${dupHint}`)
  // 附件按钮只有提示态、没有实际能力，已移除
  const attachBtn = await page.locator('.hero-input-wrap .bar-btn').count()
  assert('首页不再有无功能的附件按钮', attachBtn === 0, `count=${attachBtn}`)

  // ── 4b. 首页品牌锚：吉祥物图 + 引导文案 ──────────────────────────
  // #122：文本 π 方块还原为旧 mascot 机器人图（与侧栏头部同一张真源）。
  assert(
    '#122：首页品牌锚是吉祥物图（旧 π 文本块下线）',
    (await page.locator('.hero-mark').count()) === 0 &&
      (await page.locator('.hero-art .hero-mascot').count()) === 1 &&
      (await page.locator('.hero-mascot').getAttribute('src')) !== null,
  )
  assert(
    '首页引导文案对齐效果图',
    (await page.locator('.hero-title').innerText()).includes('今天想做点什么') &&
      (await page.locator('.hero-sub').innerText()).includes('描述任务'),
  )

  // ── 4c. 三枚建议 chip 单行铺在输入框上方 ────────────────────────────
  const chips = page.locator('.hero-chips .chip-pill')
  const chipTexts = (await chips.allTextContents()).map((s) => s.replace(/\s+/g, '').trim())
  assert(
    '首页建议为效果图三枚 chip',
    chipTexts.length === 3 &&
      ['检查当前项目问题', '梳理本周待办', '写一个单元测试'].every((s, i) => chipTexts[i].includes(s)),
    chipTexts.join(' | '),
  )
  const chipGeo = await page.evaluate(() => {
    const boxes = [...document.querySelectorAll('.hero-chips .chip-pill')].map((el) => {
      const r = el.getBoundingClientRect()
      return { top: Math.round(r.top), bottom: Math.round(r.bottom) }
    })
    const composer = document.querySelector('.hero-composer')?.getBoundingClientRect()
    return { boxes, composerTop: composer ? Math.round(composer.top) : 0 }
  })
  assert(
    '建议 chip 同一行且在输入框上方',
    chipGeo.boxes.length === 3 &&
      chipGeo.boxes.every((b) => b.top === chipGeo.boxes[0].top && b.bottom === chipGeo.boxes[0].bottom) &&
      chipGeo.boxes[0].bottom <= chipGeo.composerTop,
    JSON.stringify(chipGeo),
  )

  // ── 5. 侧栏底部不再放实时用量卡：数据恒为 0、无操作价值，占掉项目列表空间 ──
  const sidebarText = await page.locator('.sidebar').innerText().catch(() => '')
  assert(
    '侧栏已移除实时用量卡',
    (await page.locator('.usage-card').count()) === 0 && !sidebarText.includes('实时用量'),
    `card=${await page.locator('.usage-card').count()}`,
  )
  await shot('01b-hero-input')

  // ── 5b. 深色主题下首页背景随之切换（品牌图是透明底，不该露出白色方块） ──
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
  await page.waitForTimeout(250)
  await shot('01c-hero-dark')
  // 批 1 F8 把首页的装饰渐变撤了（底色收敛为纯 --bg），守卫随之改量 backgroundColor：
  // 要守的还是同一件事——切到深色时首页整体变暗，透明品牌图不露白底方块。
  const darkBg = await page
    .locator('.chat-hero')
    .evaluate((el) => getComputedStyle(el).backgroundColor)
    .catch(() => '')
  const [darkR, darkG, darkB] = darkBg.match(/\d+/g)?.map(Number) ?? [255, 255, 255]
  assert('深色主题下首页背景随之切换', darkR + darkG + darkB < 200, darkBg.slice(0, 64))
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
  await page.waitForTimeout(150)

  // ── 6. 全局 CSS 污染回归守卫 ────────────────────────────────────────
  // 能力中心与资料库的工具条按钮是带文字的 AppButton；agent-ops.css 曾把同类按钮压成 30×30。
  await go('#/capabilities')
  const capBtn = await page.locator('.market-tools .app-btn').first().boundingBox()
  assert(
    '能力中心按钮未被压成图标方块',
    Boolean(capBtn && capBtn.width > 40),
    `width=${capBtn ? Math.round(capBtn.width) : 'n/a'}px`,
  )
  // 侧栏入口叫「专家 · 技能 · 连接器 · 插件」，无 query 进来必须落专家页；
  // 落技能页等于进门走错房间（WorkBuddy 亦默认专家）。
  const defaultTab = await page.locator('.market-tab.active').first().innerText().catch(() => '')
  assert('能力中心默认页是「专家」', defaultTab.includes('专家'), defaultTab)
  // 能力中心板对齐（真机几何）：两带制页头、七页签并一带无截断、激活态有色相。
  const capGeom = await page.evaluate(() => {
    const tabs = document.querySelector('.market-tabs')
    const tools = document.querySelector('.market-tools')
    const head = document.querySelector('.market-page-head')
    const badge = document.querySelector('.installed-badge')
    const on = document.querySelector('.market-tab.active')
    const cs = on ? getComputedStyle(on) : null
    return {
      sub: document.querySelector('.market-sub')?.innerText?.slice(0, 20) ?? '',
      badgeInHead: Boolean(head && badge && head.contains(badge)),
      oneBand: Boolean(tabs && tools && Math.abs(tabs.getBoundingClientRect().top - tools.getBoundingClientRect().top) < 12),
      tabOverflow: tabs ? tabs.scrollWidth - tabs.clientWidth : -1,
      tabCount: document.querySelectorAll('.market-tab').length,
      onBg: cs?.backgroundColor ?? '',
      onColor: cs?.color ?? '',
      onText: on?.innerText?.trim() ?? '',
    }
  })
  assert(
    '能力中心：副标题 + 计数落页头右缘（G1 两带制）',
    capGeom.sub.includes('装进当前项目') && capGeom.badgeInHead,
    JSON.stringify(capGeom),
  )
  assert(
    '能力中心：七页签与工具并一带且无截断（scrollWidth ≤ clientWidth）',
    capGeom.oneBand && capGeom.tabCount === 7 && capGeom.tabOverflow <= 1,
    JSON.stringify(capGeom),
  )
  assert(
    '能力中心：激活页签 mint 软底深绿字（非白上白）',
    capGeom.onText.includes('专家') &&
      capGeom.onBg.startsWith('rgba(') &&
      capGeom.onBg !== 'rgba(0, 0, 0, 0)' &&
      capGeom.onColor !== 'rgb(255, 255, 255)' && capGeom.onColor !== capGeom.onBg,
    JSON.stringify(capGeom),
  )
  // 滚动只落内容区：垫高卡制造溢出 → 滚 body → 页签条必须原地不动。
  const capScroll = await page.evaluate(() => {
    const body = document.querySelector('.market-body')
    const tabs = document.querySelector('.market-tabs')
    if (!body || !tabs) return { ok: false }
    const before = tabs.getBoundingClientRect().top
    for (let i = 0; i < 30; i++) {
      const d = document.createElement('div')
      d.className = 'market-card'
      d.textContent = 'probe'
      body.appendChild(d)
    }
    const overflow = body.scrollHeight - body.clientHeight
    body.scrollTop = 200
    const after = tabs.getBoundingClientRect().top
    return { ok: true, overflow, moved: Math.abs(after - before), shellTop: document.querySelector('.wd-market').scrollTop }
  })
  assert(
    '能力中心：只内容区滚动，页签条固定不动',
    capScroll.ok && capScroll.overflow > 100 && capScroll.moved < 2 && capScroll.shellTop === 0,
    JSON.stringify(capScroll),
  )

  // ── 7. 运行层视图内图标按钮仍是 28×28（作用域限定后未被误伤） ────────
  await go('#/capabilities?tab=team')
  const octoBtn = await page.locator('.agent-ops .tool-btn').first().boundingBox()
  if (octoBtn) {
    assert('运行层图标按钮保持 28px', Math.round(octoBtn.width) === 28, `width=${Math.round(octoBtn.width)}px`)
  }
  // 专家团关卡（LoopForge human-gate）：团队卡要有关卡/覆盖徽章，
  // 运行记录里要有待审关卡与放行/驳回入口。
  // 主巡检页没装桩（它测的是无 IPC 时的降级形态），徽章断言要有真数据，
  // 所以单开一个装了桩的页面——看不见数据的断言测的只是空态。
  const pageTeam = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await pageTeam.addInitScript(STUB_SCRIPT)
  await pageTeam.goto(`http://localhost:${PORT}/#/capabilities?tab=team`, { waitUntil: 'load' })
  await pageTeam.waitForTimeout(700)
  const teamCard = pageTeam.locator('.team-card').first()
  const teamText = (await teamCard.innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    '专家团：团队卡显示关卡与执行器覆盖徽章',
    teamText.includes('关卡') && teamText.includes('覆盖'),
    teamText.slice(0, 160),
  )
  const teamGeom = await pageTeam.evaluate(() => {
    const meta = document.querySelector('.aops-meta')
    const create = document.querySelector('.aops-meta .btn.primary')
    const facts = document.querySelector('.team-card .team-facts')
    const acts = document.querySelector('.team-card .team-actions')
    const fr = facts?.getBoundingClientRect(), ar = acts?.getBoundingClientRect()
    return {
      createInMeta: Boolean(meta && create && meta.contains(create)),
      toolbarEmpty: !document.querySelector('.aops-toolbar'),
      splitRows: Boolean(fr && ar && ar.top > fr.bottom - 2),
      factsText: facts?.innerText?.slice(0, 40) ?? '',
      actsText: acts?.innerText?.slice(0, 30) ?? '',
    }
  })
  assert(
    '团队页：新建按钮在页头带内、事实与操作分行（真机几何）',
    teamGeom.createInMeta && teamGeom.splitRows && teamGeom.factsText.includes('牵头') && teamGeom.actsText.includes('运行记录'),
    JSON.stringify(teamGeom),
  )
  // 团队弹窗真机几何（板 team-dialog.html）：打开新建弹窗 → 已选条空提示、
  // 搜索行在、分组头带计数、候选不平铺成墙（分组折叠 + 搜索命中收敛）。
  await pageTeam.locator('.aops-meta .btn.primary').click()
  await pageTeam.waitForSelector('.modal-panel.lg', { timeout: 4000 })
  await pageTeam.waitForTimeout(400)
  const dlgGeom = await pageTeam.evaluate(() => {
    const panel = document.querySelector('.modal-panel.lg')
    if (!panel) return { ok: false }
    const groups = [...panel.querySelectorAll('.mb-group')]
    const picked = panel.querySelector('.picked')
    const search = panel.querySelector('.mb-search')
    const segs = [...panel.querySelectorAll('.app-segmented')].length
    const body = panel.querySelector('.modal-body')
    return {
      ok: true,
      pickedEmpty: picked ? picked.innerText.includes('还没选成员') : false,
      hasSearch: Boolean(search),
      segCount: segs,
      groupHeads: groups.map((g) => g.querySelector('.mb-group-head')?.innerText.replace(/\s+/g, ' ').trim() ?? ''),
      candTotal: panel.querySelectorAll('.cand').length,
      bodyScrolls: body ? body.scrollHeight > body.clientHeight || getComputedStyle(body).overflowY === 'auto' : false,
      footHint: panel.querySelector('.modal-footer')?.innerText.includes('至少选择一名成员') ?? false,
    }
  })
  assert(
    '团队弹窗：空提示 + 搜索行 + 两分段 + 分组计数 + 底栏提示（真机几何）',
    dlgGeom.ok && dlgGeom.pickedEmpty && dlgGeom.hasSearch && dlgGeom.segCount === 2 &&
      dlgGeom.groupHeads.length === 3 && dlgGeom.groupHeads[0].includes('专家') &&
      dlgGeom.candTotal > 0 && dlgGeom.footHint,
    JSON.stringify(dlgGeom),
  )
  // 搜索收敛：输「研究」→ 命中组计数变化、无匹配组压一行。
  await pageTeam.locator('.mb-search .app-input').fill('pdf')
  await pageTeam.waitForTimeout(250)
  const dlgSearch = await pageTeam.evaluate(() => {
    const panel = document.querySelector('.modal-panel.lg')
    const groups = [...panel.querySelectorAll('.mb-group')]
    return {
      heads: groups.map((g) => g.querySelector('.mb-group-head')?.innerText.replace(/\s+/g, ' ').trim() ?? ''),
      visibleCands: [...panel.querySelectorAll('.cand')].filter((c) => c.offsetParent).length,
    }
  })
  assert(
    '团队弹窗：搜索命中收敛（组头带命中数，可见候选只留匹配项）',
    dlgSearch.heads.some((h) => h.includes('命中')) && dlgSearch.visibleCands <= 2,
    JSON.stringify(dlgSearch),
  )
  // 点选候选 → 已选条出序号胶囊；再点第二位 → ② 交接顺序。
  await pageTeam.locator('.mb-search .app-input').fill('')
  await pageTeam.waitForTimeout(200)
  const firstCand = pageTeam.locator('.mb-group:not(.collapsed) .cand').first()
  await firstCand.click()
  await pageTeam.locator('.mb-group:not(.collapsed) .cand').nth(1).click()
  await pageTeam.waitForTimeout(250)
  const dlgPick = await pageTeam.evaluate(() => {
    const picks = [...document.querySelectorAll('.modal-panel.lg .pick')]
    return {
      count: picks.length,
      ordinals: picks.map((p) => p.querySelector('.ord')?.textContent?.trim() ?? ''),
      leadFirst: picks[0] ? picks[0].classList.contains('lead') : false,
      candMarked: document.querySelectorAll('.modal-panel.lg .cand.on').length,
    }
  })
  assert(
    '团队弹窗：已选胶囊带圈序号①②且首位标牵头',
    dlgPick.count === 2 && dlgPick.ordinals.join(',') === '①,②' && dlgPick.leadFirst && dlgPick.candMarked === 2,
    JSON.stringify(dlgPick),
  )
  await pageTeam.keyboard.press('Escape')
  await pageTeam.waitForTimeout(300)
  await teamCard.locator('.team-runs').first().click()
  await pageTeam.waitForTimeout(500)
  const gateBox = pageTeam.locator('.gate-box')
  const gateText = (await gateBox.innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    '专家团：运行记录显示待放行关卡（放行/驳回）',
    (await gateBox.count()) === 1 && gateText.includes('等待放行') && gateText.includes('放行') && gateText.includes('驳回'),
    gateText.slice(0, 120),
  )
  // 成本汇总：运行卡头部显示本次运行 token 合计（成员 4200 + 1800 = 6000）。
  const tokenText = (await pageTeam.locator('.run-tokens').first().innerText().catch(() => ''))
  assert(
    '专家团：运行卡显示 token 消耗合计',
    tokenText.includes('6') && tokenText.toLowerCase().includes('token'),
    tokenText,
  )
  const rowTokens = await pageTeam.locator('.run-row-tokens').count()
  assert('专家团：成员行显示各自 token 消耗', rowTokens >= 2, `rows=${rowTokens}`)
  await pageTeam.screenshot({ path: path.join(OUT, '03b-capabilities-team-gate.png') })
  // 放行一次：decision 下发形状必须带 team/member，扩展那边靠它配对。
  await gateBox.locator('button').filter({ hasText: '放行' }).first().click()
  await pageTeam.waitForTimeout(400)
  const gateDecides = await pageTeam.evaluate(() =>
    window.__PI_STUB__.argCalls.filter((c) => c.cmd === 'agent_team_gate_decide'),
  )
  assert(
    '专家团：放行下发 gate_decide（团队 + 成员齐全）',
    gateDecides.length === 1 && Boolean(gateDecides[0].args.team_id) && Boolean(gateDecides[0].args.member),
    JSON.stringify(gateDecides),
  )
  // 节点级重放（LoopForge replay）：成员行有「重放此节点」按钮；点它深链到对话页，
  // ChatView 消费 query 后必须发一条含 team_replay 的 prompt（工具无反向 RPC，走 agent）。
  const replayBtns = pageTeam.locator('.run-replay-btn')
  assert(
    '专家团：成员运行行带「重放此节点」按钮',
    (await replayBtns.count()) >= 1,
    `count=${await replayBtns.count()}`,
  )
  await replayBtns.first().click()
  await pageTeam
    .waitForFunction(
      () =>
        (window.__PI_STUB__?.argCalls ?? []).some((c) => {
          if (c.cmd !== 'pi_send') return false
          try {
            return JSON.parse(c.args.json).message.includes('team_replay')
          } catch {
            return false
          }
        }),
      { timeout: 6000 },
    )
    .catch(() => {})
  const replayPrompt = await pageTeam.evaluate(() => {
    const sends = (window.__PI_STUB__?.argCalls ?? []).filter((c) => c.cmd === 'pi_send')
    for (let i = sends.length - 1; i >= 0; i--) {
      try {
        const msg = JSON.parse(sends[i].args.json).message
        if (msg.includes('team_replay')) return msg
      } catch {}
    }
    return ''
  })
  assert(
    '专家团：重放深链落对话页并发 team_replay prompt',
    pageTeam.url().includes('/chat') && replayPrompt.includes('team_replay'),
    `${pageTeam.url()} | ${replayPrompt.slice(0, 100)}`,
  )
  await pageTeam.close()
  const capTitle = await page.evaluate(() => {
    const outer = document.querySelector('.wd-market .market-title')
    const inner = document.querySelector('.agent-ops.embedded .aops-title h1')
    return {
      outer: outer ? parseFloat(getComputedStyle(outer).fontSize) : 0,
      innerDisplay: inner ? getComputedStyle(inner).display : 'missing',
    }
  })
  assert(
    '精细化：七个能力页标题统一在标签栏上方且不重复',
    capTitle.outer >= 25 && capTitle.innerDisplay === 'none',
    JSON.stringify(capTitle),
  )
  await shot('03-capabilities-team')

  // ── 5b. #123：插件页签收编能力中心（侧栏除名，深链 ?tab=plugin 落位） ──
  await go('#/capabilities?tab=plugin')
  const pluginTab = await page.locator('.market-tab.active').first().innerText().catch(() => '')
  assert(
    '#123：?tab=plugin 落插件页签且内嵌插件市场壳（页签带在场）',
    pluginTab.includes('插件') &&
      (await page.locator('.wd-community.embedded .market-tabbar').count()) === 1,
    pluginTab,
  )
  assert(
    '#123：嵌入态藏起重复页标题（外层 .market-title 是唯一标题源）',
    await page.evaluate(() => {
      const h1 = document.querySelector('.wd-community.embedded .page-title')
      return !h1 || getComputedStyle(h1).display === 'none'
    }),
  )
  await shot('03c-capabilities-plugin')

  // ── 8. 逐路由截图（结构巡检，不做几何断言） ─────────────────────────
  const routes = [
    ['04-capabilities-skill', '#/capabilities?tab=skill'],
    ['05-capabilities-market', '#/capabilities?tab=market'],
    ['06-capabilities-browser', '#/capabilities?tab=browser'],
    ['07-capabilities-connector', '#/capabilities?tab=connector'],
    ['08-library', '#/library'],
    ['09-library-memory', '#/library?view=memory'],
    ['10-projects', '#/projects'],
    ['11-settings', '#/settings'],
  ]
  for (const [name, hash] of routes) {
    await go(hash)
    await shot(name)
  }

  // ── 8b. 设置页结构（1:1 WorkBuddy：分组侧栏 + 顶部搜索）──────────────
  // routes 末位就是 #/settings，直接在当前页断言。
  assert('设置：侧栏顶部搜索框', (await page.locator('.settings-search input').count()) === 1)
  const settingsGroups = (await page.locator('.settings-nav-group').allInnerTexts()).map((s) => s.trim())
  assert(
    '设置：三组侧栏分组与截图一致',
    JSON.stringify(settingsGroups) === JSON.stringify(['设置', '功能', '数据与安全']),
    JSON.stringify(settingsGroups),
  )
  const settingsNav = (await page.locator('.settings-nav button').allInnerTexts()).map((s) => s.trim())
  // 去重后只留真实设置：跳卡（个人主页/智能体/助理/数据导入/数据管理）删，
  // 同内容合并（外观←个性化、桌面←设备连接、工具←对话流），模型页归主侧栏。
  const EXPECTED_SETTINGS_NAV = [
    '通用', '用量统计', '外观', '快捷键', '关于',
    '记忆与进化', '桌面与启动', '工具激活',
    '高级权限',
  ]
  assert(
    '设置：跳卡去重后 9 项真实分区（无重复入口）',
    JSON.stringify(settingsNav) === JSON.stringify(EXPECTED_SETTINGS_NAV),
    JSON.stringify(settingsNav),
  )
  // 搜索联动：输「字号」只剩外观分区，右侧自动跟进到该分区。
  await page.locator('.settings-search input').fill('字号')
  await page.waitForTimeout(250)
  assert('设置：搜索过滤分组', (await page.locator('.settings-nav button').count()) === 1)
  assert(
    '设置：过滤后右侧跟进选中分区',
    (await page.locator('.settings-main h2').first().innerText()).trim() === '外观',
  )
  assert('设置：外观含字号字段', (await page.locator('.settings-main .field.inline').count()) === 2)
  // #63 即时生效：字号选择落 --fs-scale、主题选择落 data-theme——不设「保存」按钮，
  // 改完即预览（设置页无提交语义，反悔就再改回去）。
  const fontField = page.locator('.settings-main .field.inline', { hasText: '字号' })
  await fontField.locator('.app-select .trigger').click()
  await page.locator('.app-select .menu .opt', { hasText: '特大' }).click()
  const scaleAfter = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--fs-scale').trim(),
  )
  assert('设置：字号选「特大」即改 --fs-scale=1.2', scaleAfter === '1.2', scaleAfter)
  const themeField = page.locator('.settings-main .field.inline', { hasText: '主题' })
  await themeField.locator('.app-select .trigger').click()
  await page.locator('.app-select .menu .opt', { hasText: '深色' }).click()
  assert(
    '设置：主题选「深色」即落 data-theme=dark',
    (await page.evaluate(() => document.documentElement.dataset.theme)) === 'dark',
  )
  // 复位走 evaluate 而不是再拉两轮下拉：复位是测试卫生（防污染后续几何断言与深色截图区），
  // 不是断言本体；下拉二次弹层在深色下等位不稳，前向链路已由上面两条锁覆盖。
  await page.evaluate(() => {
    localStorage.removeItem('pi-workbench:theme')
    localStorage.removeItem('pi-workbench:font-scale')
    document.documentElement.dataset.theme = 'light'
    document.documentElement.style.setProperty('--fs-scale', '1')
  })
  await page.locator('.settings-search input').fill('')
  await page.waitForTimeout(200)
  // 字段对齐：控件列左缘统一（旧 space-between 让控件随标签字数漂移 19px）。
  const fieldLefts = await page.locator('.settings-main .field.inline').evaluateAll((rows) =>
    rows.map((row) => {
      const control = row.children[1] ?? row.querySelector('.app-check')
      return Math.round(control.getBoundingClientRect().left)
    }),
  )
  assert(
    '设置：内联字段控件左缘严格成列',
    fieldLefts.every((x) => x === fieldLefts[0]),
    JSON.stringify(fieldLefts),
  )
  // 精细化：88px 标签列超长文本须截断，不越界压到右侧控件（实测曾溢出 811px）。
  const fieldLabelClip = await page.evaluate(() => {
    const el = document.querySelector('.settings-main .field.inline > span:first-child')
    if (!el) return null
    const old = el.textContent
    el.textContent = '超长设置项名称压力测试'.repeat(8)
    const ok = getComputedStyle(el).textOverflow === 'ellipsis'
    el.textContent = old
    return ok
  })
  assert('精细化：设置标签超长文本有 ellipsis 收口', fieldLabelClip === true, String(fieldLabelClip))
  // 新增入口必须有真实内容：记忆是真实开关 + 本地记忆入口，用量是 journal 真统计。
  await page.locator('.settings-nav button').filter({ hasText: '记忆与进化' }).click()
  await page.waitForTimeout(150)
  const memoryPane = await page.locator('.settings-main').innerText()
  assert(
    '设置：记忆与进化有真实开关与本地入口',
    memoryPane.includes('本地记忆') && (await page.locator('.settings-main .app-check').count()) >= 1,
    memoryPane.slice(0, 80),
  )
  // 有数据形态装桩新开页：主巡检页无 Tauri 通道，IPC 必失败——
  // 在它上面量统计卡测的是错误横幅，不是真数据。
  const usagePage = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await usagePage.addInitScript(STUB_SCRIPT)
  await usagePage.goto(`http://localhost:${PORT}/#/settings`, { waitUntil: 'load' })
  await usagePage.waitForTimeout(500)
  await usagePage.locator('.settings-nav button').filter({ hasText: '用量统计' }).click()
  await usagePage.waitForTimeout(300)
  const usagePane = await usagePage.locator('.settings-main').innerText()
  assert(
    '设置：用量统计读 journal 真数据（三卡 + 按模型账目表 + 时间窗）',
    (await usagePage.locator('.settings-main .usage-card').count()) === 3 &&
      (await usagePage.locator('.settings-main .usage-tr').count()) === 2 &&
      (await usagePage.locator('.settings-main .usage-bar .app-select').count()) === 1 &&
      usagePane.includes('claude-sonnet-4') && usagePane.includes('232k') &&
      !usagePane.includes('套餐与积分'),
    usagePane.slice(0, 160),
  )
  // 时间窗切换：选近 7 天走 governance_usage(since_ms)，桩同形返回，行仍在——
  // 断言「切换后重新拉取」看 IPC 实参而不是静态文案。
  await usagePage.locator('.settings-main .usage-bar .app-select').first().click()
  await usagePage.waitForTimeout(120)
  await usagePage.locator('[role="option"]').filter({ hasText: '近 7 天' }).first().click()
  await usagePage.waitForTimeout(250)
  const sinceCall = await usagePage.evaluate(() => {
    const calls = window.__PI_STUB__?.argCalls ?? []
    return calls.filter((c) => c.cmd === 'governance_usage').map((c) => c.args?.since_ms)
  })
  assert(
    '设置：时间窗切换把 since_ms 传给 governance_usage',
    sinceCall.length >= 2 && sinceCall.some((v) => typeof v === 'number' && v > 0),
    JSON.stringify(sinceCall),
  )
  await usagePage.close()
  // #63 危险区隔离：高级权限在侧栏标红（唯一 danger 项），分区顶部横幅先讲代价。
  await page.locator('.settings-nav button').filter({ hasText: '高级权限' }).click()
  await page.waitForTimeout(150)
  const dangerNav = page.locator('.settings-nav button.danger')
  const dangerBanner = await page.locator('.settings-danger-banner').innerText().catch(() => '')
  assert(
    '设置：高级权限侧栏标红且 danger 项唯一',
    (await dangerNav.count()) === 1 && (await dangerNav.innerText()).includes('高级权限'),
    `count=${await dangerNav.count()}`,
  )
  assert(
    '设置：危险分区顶部横幅先讲代价且带警示图标',
    dangerBanner.includes('危险设置') && (await page.locator('.settings-danger-banner svg').count()) >= 1,
    dangerBanner.slice(0, 80),
  )
  await page.locator('.settings-nav button').filter({ hasText: '通用' }).first().click()
  await page.waitForTimeout(150)
  await page.waitForTimeout(200)

  // ── 8c. 模型去重：设置弹窗无「模型」分区，主侧栏模型页是唯一入口 ──
  // 旧版把 ModelsView 嵌进设置弹窗，与主侧栏「模型」页功能重复；
  // 用户判「不要重复功能」——删嵌入分区与死 embedded prop，不留跳转卡。
  const modelNavCount = await page.locator('.settings-nav button').filter({ hasText: '模型' }).count()
  assert('模型去重：设置弹窗侧栏无「模型」分区', modelNavCount === 0, `count=${modelNavCount}`)
  assert(
    '模型去重：设置弹窗正文不嵌模型管理面',
    (await page.locator('.settings-main .page-shell.embedded').count()) === 0 &&
      (await page.locator('.settings-main .kernel-card').count()) === 0,
  )
  await page.locator('.settings-nav button').filter({ hasText: '通用' }).first().click()
  await page.waitForTimeout(200)

  // 无桩页正好验远端目录的 degraded 分支：目录拉不到必须显式报错 + 重试入口，
  // 不能静默空白（空白会被读成「这家 provider 就是没模型」）。
  const pageNoStub = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await pageNoStub.goto(`http://localhost:${PORT}/#/models?tab=remote`, { waitUntil: 'load' })
  await pageNoStub.waitForTimeout(700)
  assert(
    '目录：无 IPC 时显式 degraded 并给重试入口',
    (await pageNoStub.locator('.cp-error').count()) === 1 &&
      (await pageNoStub.locator('.cp-error button').count()) === 1,
  )
  assert(
    '目录：degraded 时左列说明是「目录不可用」而不是「没有匹配」',
    (await pageNoStub.locator('.cp-list .cp-hint').innerText()).includes('目录不可用'),
  )
  await pageNoStub.close()

  // 有数据形态要真渲染，另开装了桩的页面（同 8 段专家团的做法——
  // 看不见数据的断言测的只是空态）。#34 后目录面板住在「模型」页远端页签。
  const pageCat = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const catErrors = []
  pageCat.on('pageerror', (e) => catErrors.push(e.message))
  pageCat.on('console', (m) => {
    if (m.type() === 'error') catErrors.push(m.text())
  })
  await pageCat.addInitScript(STUB_SCRIPT)
  await pageCat.goto(`http://localhost:${PORT}/#/models?tab=remote`, { waitUntil: 'load' })
  await pageCat.waitForTimeout(900)
  assert(
    '#34：远端页签激活且本地页签内容不可见',
    (await pageCat.locator('.mv-tab.active').innerText()).includes('远端服务') &&
      !(await pageCat.locator('.mv-local').isVisible()),
  )

  assert('目录：面板已挂载', (await pageCat.locator('.catalog-panel').count()) === 1)
  assert(
    '目录：提示写明写入 models.json 与不代管 auth.json 的边界',
    (await pageCat.locator('.cp-desc').innerText()).includes('--list-models'),
  )
  // 左列 = 已配置条目（openrouter / groq）在前 + 目录未配置的（anthropic / azure / deepseek）。
  // 未配置的只显名字不显拨杆：状态还不存在，给拨杆就是假状态。
  const rowCount = await pageCat.locator('.cp-item').count()
  assert('目录：左列同时列出已配置与目录未配置的 provider', rowCount === 5, `count=${rowCount}`)
  const switchCount = await pageCat.locator('.cp-item .app-switch').count()
  assert('目录：只有已配置的 2 行有拨杆', switchCount === 2, `count=${switchCount}`)
  const nameCount = await pageCat.locator('.cp-item .cp-item-name').count()
  assert('目录：未配置的 3 行只显示名字', nameCount === 3, `count=${nameCount}`)
  assert(
    '目录：未写入的行给说明而不是空着',
    (await pageCat.locator('.cp-item-note').count()) >= 3,
  )

  // 计数口径：openrouter 勾了 2 条、目录有 5 条 → 2/5。
  const firstItem = pageCat.locator('.cp-item').first()
  assert('目录：N/M 计数按勾选/目录总数', (await firstItem.locator('.cp-item-count').innerText()).includes('2/5'))

  // 选中 openrouter 后右列列出 5 条模型，其中 2 条带 (free)。
  await firstItem.click()
  await pageCat.waitForTimeout(300)
  const modelRows = await pageCat.locator('.cp-model').count()
  assert('目录：右列列出该 provider 全部模型', modelRows === 5, `count=${modelRows}`)
  const freeTags = await pageCat.locator('.cp-free').allInnerTexts()
  assert('目录：free 标注只给 :free 后缀', freeTags.length === 2 && freeTags.every((s) => s === '(free)'), JSON.stringify(freeTags))
  assert(
    '目录：零价路由器条目不标 free',
    !(await pageCat.locator('.cp-model').filter({ hasText: 'openrouter/auto' }).locator('.cp-free').count()),
  )
  assert(
    '目录：已保存的勾选呈选中态',
    (await pageCat.locator('.cp-model .app-check input:checked').count()) === 2,
  )
  // 条数说明的两个数字要分别验：总数恒等于目录条数（不随筛选缩水，
  // 缩水会让用户以为 provider 的模型被删了），显示数随筛选/只看 free 变。
  const countNums = async () =>
    ((await pageCat.locator('.cp-count').innerText()).match(/\d+/g) || []).map(Number)
  assert('目录：未筛选时条数是 5 总 / 5 显', JSON.stringify(await countNums()) === '[5,5]', await pageCat.locator('.cp-count').innerText())

  // 「只看 free」拨杆：5 条 → 2 条。
  await pageCat.locator('.cp-toolbar .app-switch').click()
  await pageCat.waitForTimeout(250)
  assert('目录：只看 free 收到 2 条', (await pageCat.locator('.cp-model').count()) === 2)
  assert('目录：只看 free 时总数不变仍是 5', JSON.stringify(await countNums()) === '[5,2]', await pageCat.locator('.cp-count').innerText())
  await pageCat.locator('.cp-toolbar .app-switch').click()
  await pageCat.waitForTimeout(250)

  // 筛选：deepseek 命中 1 条（openrouter 下的 deepseek/deepseek-v4-flash）。
  await pageCat.locator('input.cp-filter').first().fill('deepseek')
  await pageCat.waitForTimeout(250)
  assert('目录：筛选按模型 id 命中', (await pageCat.locator('.cp-model').count()) === 1)
  assert('目录：筛选后总数仍 5、显示数 1', JSON.stringify(await countNums()) === '[5,1]', await pageCat.locator('.cp-count').innerText())
  await pageCat.locator('input.cp-filter').first().fill('')
  await pageCat.waitForTimeout(250)

  // azure：目录 baseUrl 为空串的条目必须禁用并说明原因，不能静默丢弃。
  await pageCat.locator('.cp-item').filter({ hasText: 'azure' }).click()
  await pageCat.waitForTimeout(300)
  const deadRow = pageCat.locator('.cp-model.dead')
  assert('目录：空端点条目仍在列表里（不静默丢）', (await deadRow.count()) === 1)
  assert(
    '目录：空端点条目禁用勾选并写明要用模型卡',
    (await deadRow.locator('.app-check input').isDisabled()) &&
      (await deadRow.locator('.cp-dead-reason').innerText()).includes('Base URL'),
  )
  assert(
    '目录：空端点的 provider 计数给 0/1 而不是假装有一个可用模型',
    (await pageCat.locator('.cp-item').filter({ hasText: 'azure' }).locator('.cp-item-count').innerText()).includes('0/1'),
  )

  // 左列筛选：deepseek 只剩 1 行目录项。
  await pageCat.locator('input.cp-list-filter').first().fill('deepseek')
  await pageCat.waitForTimeout(250)
  assert('目录：左列可按 provider 名筛选', (await pageCat.locator('.cp-item').count()) === 1)
  await pageCat.locator('input.cp-list-filter').first().fill('')
  await pageCat.waitForTimeout(250)

  assert('目录：底部有保存 provider 列表入口', (await pageCat.locator('.cp-footer button').count()) === 1)
  assert(
    '目录：与手工模型卡并存（叠加不是替换）',
    (await pageCat.locator('.model-card').count()) >= 1 && (await pageCat.locator('.catalog-panel').count()) === 1,
  )
  assert(
    '#34：远端面板同页带 Pi 内核卡（内核自检不再藏在设置里）',
    (await pageCat.locator('.kernel-card').count()) === 1,
  )

  // ── #60 模型页：徽章收编基座胶囊 + 行内测试即时回显 ──────────────
  // 手工卡默认展开（expandedIds 初始含默认模型）——第一张就是断言靶。
  const mCard = pageCat.locator('.model-card').first()
  assert(
    '#60：默认徽章收编基座胶囊（.st run = 当前在用，不是绿成功）',
    (await mCard.locator('.badge.st.run').count()) === 1 &&
      (await mCard.locator('.badge.st.run').innerText()).trim() === '默认',
    await mCard.locator('.model-badges').innerText().catch(() => ''),
  )
  // 行内测试成功：绿胶囊贴行尾，全义边界句子落 title（胶囊只装状态词纪律）。
  await mCard.locator('.form-actions .app-btn', { hasText: '测试连接' }).click()
  await pageCat.waitForFunction(
    () => !!document.querySelector('[data-testid="model-test-ok"]'),
    { timeout: 4000 },
  )
  const mOkTitle = await mCard.locator('[data-testid="model-test-ok"]').getAttribute('title')
  assert(
    '#60：测试成功行尾绿胶囊「可达」+ title 写明探测边界',
    (await mCard.locator('[data-testid="model-test-ok"]').innerText()).trim() === '可达' &&
      (mOkTitle ?? '').includes('仅探测 Base URL'),
    mOkTitle ?? '',
  )
  // 行内测试失败：红胶囊 + 底部整句双显（原因不能只藏进 title）。
  const mUrlInput = mCard.locator('.field', { hasText: 'Base URL' }).locator('input.app-input')
  await mUrlInput.fill('')
  await mCard.locator('.form-actions .app-btn', { hasText: '测试连接' }).click()
  await pageCat.waitForFunction(
    () => !!document.querySelector('[data-testid="model-test-bad"]'),
    { timeout: 4000 },
  )
  const mErrLine = await pageCat.locator('.form-message.err').innerText().catch(() => '')
  assert(
    '#60：测试失败红胶囊「不通」+ 底部整句原因',
    (await mCard.locator('[data-testid="model-test-bad"]').innerText()).trim() === '不通' &&
      mErrLine.includes('Base URL 不能为空'),
    mErrLine,
  )
  // 状态机可复位：补回端点再测，绿胶囊翻回来、红胶囊消失。
  await mUrlInput.fill('https://api.openai.com/v1')
  await mCard.locator('.form-actions .app-btn', { hasText: '测试连接' }).click()
  await pageCat.waitForFunction(
    () => !!document.querySelector('[data-testid="model-test-ok"]'),
    { timeout: 4000 },
  )
  assert(
    '#60：再次测试收敛——绿胶囊翻回且红胶囊撤下',
    (await mCard.locator('[data-testid="model-test-ok"]').count()) === 1 &&
      (await mCard.locator('[data-testid="model-test-bad"]').count()) === 0,
  )
  // 凭据脱敏：API Key 默认 password 掩码，眼睛键才明文（截图/肩窥不泄）。
  const keyInput = mCard.locator('.password-row input.app-input')
  assert(
    '#60：API Key 默认掩码且眼睛键可翻明文',
    (await keyInput.getAttribute('type')) === 'password' &&
      (await mCard.locator('.eye-btn').count()) === 1,
  )
  await keyInput.fill('sk-secret-123')
  await mCard.locator('.eye-btn').click()
  assert(
    '#60：点眼睛后明文回显且键标「隐藏」',
    (await keyInput.getAttribute('type')) === 'text' &&
      (await keyInput.inputValue()) === 'sk-secret-123' &&
      (await mCard.locator('.eye-btn').getAttribute('title')) === '隐藏',
  )
  await mCard.locator('.eye-btn').click()
  assert(
    '#60：再点翻回掩码（状态机可复位）',
    (await keyInput.getAttribute('type')) === 'password',
  )

  // 模型页板对齐（装桩页切本地 tab）：提示块底色与卡底拉开，两个目录收进卡片。
  await pageCat.locator('.mv-tab').first().click()
  await pageCat.waitForTimeout(200)
  const mvGeom = await pageCat.evaluate(() => {
    const tip = document.querySelector('.lm-tip')
    const card = document.querySelector('.lm-section')
    const tipCs = tip ? getComputedStyle(tip) : null
    const cardCs = card ? getComputedStyle(card) : null
    return {
      tipText: tip?.innerText?.slice(0, 40) ?? '',
      tipBg: tipCs?.backgroundColor ?? '',
      tipColor: tipCs?.color ?? '',
      sections: document.querySelectorAll('.lm-section').length,
      cardRadius: cardCs?.borderRadius ?? '',
    }
  })
  assert(
    '模型页：上下文提示吃 mint 软底 + 两个目录收进卡片',
    mvGeom.tipText.includes('12k') &&
      mvGeom.tipBg !== 'rgba(0, 0, 0, 0)' &&
      mvGeom.tipBg !== 'rgb(255, 255, 255)' &&
      mvGeom.sections === 2 &&
      mvGeom.cardRadius !== '0px',
    JSON.stringify(mvGeom),
  )
  assert('目录：装桩页无页面异常', catErrors.length === 0, catErrors.slice(0, 3).join(' | '))
  await shot('12-models-remote-catalog')
  await pageCat.close()

  // ── 8d. #54 步骤收据一行：chips + 共 N 步 + 耗时 + 本轮 token ────
  // 独立装桩页（同 8c 的做法）：桩默认不带工具 chip——既有断言按「无 chip」
  // 形状写的。这里开 stub.chip 让收据真的有步数与用量。
  // 旗标 addInitScript 必须在桩**之前**：桩对象在 IIFE 初始化那一刻就读
  // scripted/active 旗标（page4 起的既有页都这个顺序）。顺序反了会得到
  // 「点了发送但 pi_send 根本没发出去」的静默空态——hero 无活动项目时发送走
  // #31 自动创建工作区，而 project_add 桩要等页面 JS 就绪后才谈得上。
  const pageStrip = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const stripErrors = []
  pageStrip.on('pageerror', (e) => stripErrors.push(e.message))
  pageStrip.on('console', (m) => {
    if (m.type() === 'error') stripErrors.push(m.text())
  })
  await pageStrip.addInitScript('window.__PI_SCRIPTED__ = true; window.__PI_REPLAY_ACTIVE__ = true')
  await pageStrip.addInitScript(STUB_SCRIPT)
  await pageStrip.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await pageStrip.waitForTimeout(600)
  // 桩在发送那一刻才读旗标，页面加载后直接设，不必抢初始化时机。
  await pageStrip.evaluate(() => {
    window.__PI_STUB__.chip = true
  })
  await pageStrip.locator('.hero-input-wrap .app-textarea').first().click()
  await pageStrip.keyboard.type('一行收据')
  await pageStrip.locator('.hero-send').click()
  await pageStrip.waitForTimeout(900) // 落定（桩 320ms 收尾）后再读，行不会闪

  assert(
    '#54：收据一行——chip 行 + 共 N 步 + 本轮 token（桩 message_end 用量 162）',
    (await pageStrip.locator('.step-strip').count()) === 1 &&
      (await pageStrip.locator('.step-sum').innerText()) === '共 1 步' &&
      (await pageStrip.locator('.step-tok').innerText()) === '162 tokens' &&
      await pageStrip.evaluate(() =>
        [...document.querySelectorAll('.step-chip .step-name')].some((el) => el.textContent.trim() === 'bash'),
      ),
    `sum=${await pageStrip.locator('.step-sum').innerText().catch(() => 'missing')} tok=${await pageStrip.locator('.step-tok').innerText().catch(() => 'missing')}`,
  )
  assert(
    '#54：收据只有一行（.step-line 是 strip 唯一子项，旧三行形态不回潮）',
    await pageStrip.evaluate(() => {
      const strip = document.querySelector('.step-strip')
      return !!strip && strip.children.length === 1 && strip.firstElementChild?.classList.contains('step-line')
    }),
  )
  // 回归锁：#17 的推理/返回两行整体下线——消息流里本来就有（Think 折叠行与
  // 工具行），composer 上方再挂两行灰字是第三张嘴。
  assert(
    '#54：推理行与返回行整体下线（.step-reason/.step-return 恒 0）',
    (await pageStrip.locator('.step-reason').count()) === 0 &&
      (await pageStrip.locator('.step-return').count()) === 0,
  )

  // #42 轮次收口头（WorkBuddy 形态）：落定轮的折叠头必须是状态行——
  // 「已完成 · 1 步工具调用」+ 失败标，旧的「过程」标题下线；
  // 头和正文之间留出呼吸（sp-5=20px，断言 ≥12 卡住「挤成一坨」回归）。
  const turnHead = pageStrip.locator('.msgs .crow.proc-head').first()
  const headText = (await turnHead.innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    '#42：落定轮收口头显「已完成」（旧「过程」头不再出现）',
    headText.includes('已完成') && !headText.includes('过程') && headText.includes('1 步工具调用'),
    headText,
  )
  assert(
    '#42：失败轮带「1 次工具失败」标',
    (await pageStrip.locator('.msgs .proc-fail-tag').first().innerText().catch(() => '')).includes('1 次工具失败'),
  )
  assert(
    '#42：收口头与正文之间留白 ≥12px（不挤成一坨）',
    await pageStrip.evaluate(() => {
      const head = document.querySelector('.msgs .crow.proc-head')
      const md = document.querySelector('.msgs .msg-body > .md')
      if (!head || !md) return false
      return md.getBoundingClientRect().top - head.getBoundingClientRect().bottom >= 12
    }),
  )
  // 新一轮发出后，收据跟着新轮走（chip 计数与 token 都重新锚定 run-test-2）。
  // 旧 #17 在这里断「推理/返回清空」——两行已下线，载体换成收据锚定：
  // 桩第二轮同样 1 次 bash + 162 tokens，数值不串台即锚正确（跨轮累加会翻番）。
  await pageStrip.locator('.composer .app-textarea').first().click()
  await pageStrip.keyboard.type('再来一轮')
  await pageStrip.locator('.composer .send').click()
  await pageStrip.waitForTimeout(900)
  assert(
    '#54：第二轮收据不跨轮累加（共 1 步 / 162 tokens，锚最新 run）',
    (await pageStrip.locator('.step-sum').innerText()) === '共 1 步' &&
      (await pageStrip.locator('.step-tok').innerText()) === '162 tokens',
    `sum=${await pageStrip.locator('.step-sum').innerText().catch(() => 'missing')} tok=${await pageStrip.locator('.step-tok').innerText().catch(() => 'missing')}`,
  )
  assert('#54：装桩页无页面异常', stripErrors.length === 0, stripErrors.slice(0, 3).join(' | '))
  await pageStrip.close()

  // burst 页：真实内核的**连发簇时序**（thinking/text/toolcall 挤同一个 60ms 帧）。
  // 上面的 stagger 页把类型错开成独享帧，恰好掩盖了旧单槽「异型覆盖」在真实
  // 时序下丢 toolcall_start 与 thinking 积累的缺陷——用户真机「没显示返回内容」
  // 就是这么来的。本页复现该时序，锁死帧缓冲的保序语义。
  const pageBurst = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const burstErrors = []
  pageBurst.on('pageerror', (e) => burstErrors.push(e.message))
  pageBurst.on('console', (m) => {
    if (m.type() === 'error') burstErrors.push(m.text())
  })
  await pageBurst.addInitScript('window.__PI_SCRIPTED__ = true; window.__PI_REPLAY_ACTIVE__ = true')
  await pageBurst.addInitScript(STUB_SCRIPT)
  await pageBurst.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await pageBurst.waitForTimeout(600)
  await pageBurst.evaluate(() => {
    window.__PI_STUB__.burst = true
  })
  await pageBurst.locator('.hero-input-wrap .app-textarea').first().click()
  await pageBurst.keyboard.type('连发时序回归')
  await pageBurst.locator('.hero-send').click()
  await pageBurst.waitForTimeout(900) // 簇在 120ms 同步灌入，落定后消息流两路必须齐全
  // #54 后推理/返回的载体在消息流：Think 折叠行（合并后的思考首行）与
  // 失败工具行（error 态自动展开，.crow-out 带结果首行）。旧 step-reason/
  // step-return 两行在 composer 上方已整体下线，这里锁的是「帧保序的信息
  // 没有丢」——簇时序下 toolcall_start 与 thinking 积累都到了该到的地方。
  // 轮次「过程」头与 Think 行共用 .crow 类族（CollapsibleRow.css 放开作用域两边共用
  // 规则），整页 .crow-summary 的 first() 会撞在过程头上——摘要必须收进 Think 行内定位。
  // #76：Think 行标题中文化「思考」——锁跟着改，防止英文工具腔再漏上屏。
  const thinkRow = pageBurst.locator('.msgs .crow').filter({ hasText: '思考' })
  assert(
    '#54 burst：连发簇下 Think 行仍出现且取合并后的思考首行',
    (await thinkRow.count()) === 1 &&
      (await thinkRow.locator('.crow-summary').first().innerText()).includes('先读需求确定改动范围'),
    await thinkRow.locator('.crow-summary').first().innerText().catch(() => 'missing'),
  )
  assert(
    '#54 burst：toolcall_start 未被覆盖，失败工具行自动展开并带出结果首行',
    (await pageBurst.locator('.msgs .crow.is-error').count()) === 1 &&
      (await pageBurst.locator('.msgs .crow-out .crow-pre').first().innerText()).includes('FAIL tests/x.spec.ts'),
    await pageBurst.locator('.msgs .crow-out').first().innerText().catch(() => 'missing'),
  )
  assert(
    '#54 burst：chip 行出现 bash（帧保序的直接证据）',
    await pageBurst.evaluate(() =>
      [...document.querySelectorAll('.step-chip .step-name')].some((el) => el.textContent.trim() === 'bash'),
    ),
  )
  assert(
    '#54 burst：回归锁——composer 上方不再有推理/返回两行',
    (await pageBurst.locator('.step-reason').count()) === 0 &&
      (await pageBurst.locator('.step-return').count()) === 0,
  )
  // ── #54 流式大空白（用户截图「中间为何空那么一大堆」）────────────────
  // 模型在工具轮常发 "\n\n" 铺垫正文，.md.streaming 是 pre-wrap 原文渲染——
  // 换行全兑现成真实行高，一块正文悬在几十行空白中间。streamText() 在显示层
  // 把连续 2+ 空行压成 1 个、尾部空白裁掉（journal 原文不动）。
  // 断言走「几何 + 对照」双锁：病灶版高度 ~48 行，修复版 ~3 行；同一段文本
  // 落定后走 marked（折叠本来就在），修复版流式高度必须 ≈ 落定高度——
  // 不是「压成一行」的一边倒断言，中间态与终态对齐才是口径。
  await pageBurst.evaluate(() => {
    const emit = window.__PI_STUB__.emitPi
    const t0 = Date.now()
    const base = { runId: 'run-stream-blank', runStartedAt: t0, agentId: 'main' }
    emit({ type: 'run_start', ...base, prompt: '流式空白回归', pi_ts: t0 })
    const blanks = '铺垫正文。\n\n\n\n\n\n\n\n第二行。\n\n\n\n第三行。\n\n\n\n\n\n'
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: blanks }, ...base, pi_ts: t0 + 10 })
  })
  await pageBurst.waitForTimeout(250) // 60ms 合帧 + 渲染余量，仍在流式期
  const blankMd = pageBurst.locator('.msgs .md.streaming').last()
  const blankView = await blankMd.evaluate((el) => {
    const cs = getComputedStyle(el)
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5
    return { text: el.textContent ?? '', height: Math.round(el.getBoundingClientRect().height), lineHeight: lh }
  })
  assert(
    '#54：流式期连续空行压成单空行（"\n\n\n\n…" 不上屏）',
    blankView.text.includes('铺垫正文。') &&
      blankView.text.includes('第二行。') &&
      blankView.text.includes('第三行。') &&
      !/\n{3,}/.test(blankView.text),
    JSON.stringify({ text: blankView.text, height: blankView.height }),
  )
  assert(
    '#54：流式期尾部空白裁掉（光标紧贴正文，不悬在空白底部）',
    // 光标 ▍ 就在同一个 div 尾部——先剥掉它再判尾空白，否则「\n\n\n▍」永远过锁。
    !/\s$/.test(blankView.text.replace(/▍$/, '')),
    JSON.stringify(blankView.text.slice(-12)),
  )
  assert(
    '#54：流式块高度受控（病灶版 ~48 行 ≈ 700px，修复版 ≤ 8 行）',
    blankView.height > 0 && blankView.height <= blankView.lineHeight * 8,
    `height=${blankView.height} lh=${blankView.lineHeight.toFixed(1)}`,
  )
  // 对照锁：同一段文本落定后走 marked（折叠是正常语义），终态高度同样受控——
  // 双向锁住「流式期与终态都不许长出几十行空白」，不是「压成一行」的一边倒断言。
  await pageBurst.evaluate(() => {
    const emit = window.__PI_STUB__.emitPi
    const t0 = Date.now()
    const base = { runId: 'run-stream-blank', runStartedAt: t0, agentId: 'main' }
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '铺垫正文。\n\n\n\n\n\n\n\n第二行。\n\n\n\n第三行。\n\n\n\n\n\n' }] }, ...base, pi_ts: t0 })
    emit({ type: 'agent_settled', ...base, runEndedAt: t0 + 1, runStatus: 'ok', pi_ts: t0 + 1 })
  })
  await pageBurst.waitForTimeout(300)
  const settledView = await pageBurst.evaluate(() => {
    const el = [...document.querySelectorAll('.msgs .md:not(.streaming)')].find((x) => (x.textContent ?? '').includes('铺垫正文'))
    if (!el) return null
    const cs = getComputedStyle(el)
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.5
    return { height: Math.round(el.getBoundingClientRect().height), lineHeight: lh }
  })
  assert(
    '#54：落定终态高度同样受控（流式修复不是裁成一行，两端都不长空白）',
    !!settledView && settledView.height > 0 && settledView.height <= settledView.lineHeight * 8,
    JSON.stringify({ stream: blankView.height, settled: settledView }),
  )
  assert('#54 burst：连发页无页面异常', burstErrors.length === 0, burstErrors.slice(0, 3).join(' | '))
  await pageBurst.close()

  // ── 8e. #31 首页无项目/目录 → 自动创建临时工作区 ────────────────────
  // 参考形态（用户截图）：没选项目也能直接把任务发出去，产物有落点。
  // 桩经 __PI_NO_ACTIVE__ 回到「无活动项目」的真初始态（scripted 页默认预绑
  // p-flow-b，测不到这条兜底路）；hero 发送后编排必须自己走完
  // 建目录 → 登记项目 → 激活 → 内核重启 → 补发暂存文本 的整链。
  const pageScratch = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const scratchErrors = []
  pageScratch.on('pageerror', (e) => scratchErrors.push(e.message))
  pageScratch.on('console', (m) => {
    if (m.type() === 'error') scratchErrors.push(m.text())
  })
  await pageScratch.addInitScript('window.__PI_SCRIPTED__ = true; window.__PI_NO_ACTIVE__ = true')
  await pageScratch.addInitScript(STUB_SCRIPT)
  await pageScratch.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await pageScratch.waitForTimeout(600)
  // hero 改造后落地页不带常驻提示行：自动创建的声明挪到发送后的 notice。
  assert(
    '#31：无活动项目时停在落地页（发送前无自动创建提示）',
    (await pageScratch.locator('.chat-hero').count()) === 1 &&
      (await pageScratch.locator('.notice').count()) === 0,
    `hero=${await pageScratch.locator('.chat-hero').count()} notice=${await pageScratch.locator('.notice').count()}`,
  )
  await pageScratch.locator('.hero-input-wrap .app-textarea').first().click()
  await pageScratch.keyboard.type('没选目录也直接发')
  await pageScratch.locator('.hero-send').click()
  await pageScratch.waitForTimeout(1200) // 建目录→登记→激活→重启内核→补发→桩落定，链最长
  assert(
    '#31：发送后 notice 声明自动创建临时工作区',
    (await pageScratch.locator('.notice').innerText()).includes('已自动创建临时工作区'),
    await pageScratch.locator('.notice').innerText().catch(() => 'missing'),
  )
  const scratchCalls = await pageScratch.evaluate(() => window.__PI_STUB__.calls)
  assert(
    '#31：发送拉起自动创建工作区命令',
    scratchCalls.includes('workspace_scratch_create'),
    scratchCalls.slice(0, 12).join(','),
  )
  const addArgs = await pageScratch.evaluate(
    () => (window.__PI_STUB__.argCalls ?? []).find((c) => c.cmd === 'project_add')?.args ?? null,
  )
  assert(
    '#31：新目录登记为项目（名字带「临时工作区」、path 是 scratch 目录）',
    Boolean(addArgs && addArgs.name.includes('临时工作区') && addArgs.path === '/cfg/workspaces/scratch-1'),
    JSON.stringify(addArgs),
  )
  assert(
    '#31：项目被激活（watch(cwd) 补发编排的前置）',
    scratchCalls.includes('project_set_active'),
    scratchCalls.slice(-8).join(','),
  )
  const scratchSent = await pageScratch.evaluate(() => String(window.__PI_STUB__.lastSent ?? ''))
  assert(
    '#31：暂存的文本在工作区就位后补发给内核',
    scratchSent.includes('没选目录也直接发'),
    scratchSent.slice(0, 80),
  )
  assert(
    '#31：补发后离开落地页进入会话流（产物扫描 root=cwd 天然可用）',
    (await pageScratch.locator('.chat-hero').count()) === 0 &&
      (await pageScratch.locator('.msgs').count()) === 1,
    `hero=${await pageScratch.locator('.chat-hero').count()} msgs=${await pageScratch.locator('.msgs').count()}`,
  )
  assert(
    '#31：落点提示可见（不静默——用户必须知道产物落在哪）',
    (await pageScratch.locator('.notice').innerText().catch(() => '')).includes('临时工作区'),
    await pageScratch.locator('.notice').innerText().catch(() => 'missing'),
  )
  assert('#31：自动创建页无页面异常', scratchErrors.length === 0, scratchErrors.slice(0, 3).join(' | '))
  await pageScratch.screenshot({ path: path.join(OUT, '17e-scratch-workspace.png'), animations: 'disabled' })
  await pageScratch.close()

  // ── 9. 全流程：目录 / 项目切换必须真的走得通 ────────────────────────
  // 浏览器预览里 Tauri IPC 不存在，项目列表永远为空 —— 「点了没反应」这类缺陷
  // 正是这样从前面所有断言底下溜过去的。这里注入一份复刻桌面端的 store：
  // 一个没绑目录的项目（模板建的） + 一个已绑目录的项目。
  const flowErrors = []
  const page2 = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page2.on('pageerror', (e) => flowErrors.push(e.message))
  // Vue 把渲染期异常吞进 console.error，只看 pageerror 会漏掉整类崩溃。
  page2.on('console', (m) => {
    if (m.type() === 'error') flowErrors.push(m.text())
  })
const PI_STUB_SCRIPT = STUB_SCRIPT
  // 运行记录：桩默认不实现 pi_journal_sessions，补三条真实形状数据给会话树样式断言。
  const SESSIONS_PATCH = `
(() => {
  const orig = window.__TAURI_INTERNALS__.invoke
  const cwd = '/Users/tatsuma/Documents/GIT/pi-workbench'
  const rows = ['检查当前项目的问题', '只回复 OK', '请分析当前项目'].map((title, i) => ({
    index: i,
    cwd,
    title,
    prompts: 2,
    events: 4,
    started_at_ms: Date.now() - (i + 1) * 86_400_000,
    ended_at_ms: Date.now() - (i + 1) * 86_400_000 + 60_000,
  }))
  window.__TAURI_INTERNALS__.invoke = (cmd, args) =>
    cmd === 'pi_journal_sessions' ? Promise.resolve(rows) : orig(cmd, args)
})()
`
  await page2.addInitScript(PI_STUB_SCRIPT)
  await page2.addInitScript(SESSIONS_PATCH)
  await page2.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await page2.waitForTimeout(700)

  // #81+#45：工作区会话树——文件夹行 + 行首 caret 指示 + 点标题行开合（独立 chevron 键下线）。
  const firstGroup = page2.locator('.sidebar .ws-group').first()
  await firstGroup.waitFor({ timeout: 5000 })
  assert('#81：工作区行带文件夹图标', (await firstGroup.locator('.ws-folder').count()) === 1, '')
  const headOrder = await firstGroup.locator('.ws-head').evaluate((el) =>
    Array.from(el.children).map((c) => (c.classList ? c.classList.value : c.tagName)),
  )
  const caretIdx = headOrder.findIndex((c) => c.includes('ws-caret'))
  const folderIdx = headOrder.findIndex((c) => c.includes('ws-folder'))
  const nameIdx = headOrder.findIndex((c) => c.includes('ws-name'))
  const countIdx = headOrder.findIndex((c) => c.includes('ws-count'))
  assert(
    '#45：caret 在行首（文件夹之前），名称在前计数在后（无独立 chevron 按钮）',
    caretIdx === 0 && folderIdx === 1 && nameIdx > folderIdx && (countIdx < 0 || countIdx > nameIdx),
    JSON.stringify(headOrder),
  )
  assert(
    '#45：组行内没有 AppButton 形态的展开键（点标题行开合）',
    (await firstGroup.locator('.ws-head button.ws-caret').count()) === 0,
  )
  await firstGroup.locator('.ws-head').click()
  await page2.waitForTimeout(250)
  const runRows = page2.locator('.sidebar .ws-runs .rh-item')
  assert(
    '#88：会话行恢复 ··· 按钮（点击出菜单），A 徽标与时间都不显示',
    (await runRows.count()) > 0 &&
      (await page2.locator('.sidebar .ws-runs .rh-more-btn').count()) === (await runRows.count()) &&
      (await page2.locator('.sidebar .ws-runs .rh-avatar').count()) === 0 &&
      (await page2.locator('.sidebar .ws-runs .rh-time').count()) === 0,
    `rows=${await runRows.count()}`,
  )
  // #45：子行内嵌组行 li（DOM 层级 = 视觉层级），再点标题行收起
  assert(
    '#45：运行记录内嵌在组行 li 内（不再是兄弟行）',
    (await firstGroup.locator('.ws-runs').count()) === 1,
  )
  await firstGroup.locator('.ws-head').click()
  await page2.waitForTimeout(200)
  assert('#45：再点标题行收起', (await firstGroup.locator('.ws-runs').count()) === 0)

  /** 落地页与会话流各有一个工作目录入口：取当前真正在的那个。 */
  const pickerLabel = async (p) => {
    const heroPicker = p.locator('.hero-input-wrap .ws-trigger').first()
    if (await heroPicker.count()) return (await heroPicker.innerText().catch(() => '')).trim()
    return (await p.locator('.chat-header .ws-trigger').first().innerText().catch(() => '')).trim()
  }

  const flowInput = page2.locator('.hero-input-wrap .app-textarea').first()
  const wrapBefore = await page2
    .locator('.hero-input-wrap')
    .evaluate((el) => getComputedStyle(el).borderBottomColor)
    .catch(() => '')
  await flowInput.click()
  await page2.waitForTimeout(200)
  // 「点一下输入框中间冒出个细框」= AppTextarea 自带 focus 环没被上层规则压掉。
  const taShadow = await flowInput.evaluate((el) => getComputedStyle(el).boxShadow).catch(() => '')
  const wrapAfter = await page2
    .locator('.hero-input-wrap')
    .evaluate((el) => getComputedStyle(el).borderBottomColor)
    .catch(() => '')
  assert('输入框聚焦后不再套一层细框（textarea 自身 focus 环已压掉）', taShadow === 'none', `boxShadow=${taShadow}`)
  assert(
    '输入框聚焦反馈仍在（外层容器边框变色）',
    wrapBefore !== '' && wrapAfter !== wrapBefore,
    `${wrapBefore} → ${wrapAfter}`,
  )

  await page2.locator('.hero-input-wrap .ws-trigger').first().click()
  await page2.waitForTimeout(250)
  const flowMenu = page2.locator('.ws-menu').first()
  const flowMenuText = (await flowMenu.innerText().catch(() => '')).replace(/\s+/g, ' ')
  if (process.env.DBG_MENU) {
    const dbg = await page2.evaluate(() => ({
      hasStub: typeof window.__PI_STUB__,
      hasTauri: typeof window.__TAURI_INTERNALS__,
      url: location.href,
    }))
    console.log('DBG state:', JSON.stringify(dbg))
    console.log('DBG flowErrors:', flowErrors.slice(0, 4).join(' || ').slice(0, 400))
  }
  assert('全流程：目录菜单能展开', await flowMenu.isVisible().catch(() => false), `visible`)
  assert(
    '全流程：没绑目录的项目在菜单里列出并说明缺什么',
    flowMenuText.includes('产品需求全流程') && flowMenuText.includes('未绑定目录'),
    flowMenuText.slice(0, 72),
  )
  await page2.screenshot({ path: path.join(OUT, '30-flow-menu.png') })

  // 点没绑目录的项目：必须就地拉起目录选择器并落库，而不是静默什么都不发生
  const flowOpt = page2
    .locator('.ws-menu .ws-opt')
    .filter({ hasText: '产品需求全流程' })
    .first()
  await flowOpt.click()
  await page2.waitForTimeout(600)
  const bound = await page2.evaluate(() => window.__PI_STUB__.bound)
  const flowCalls = await page2.evaluate(() => window.__PI_STUB__.calls)
  assert(
    '全流程：点没绑目录的项目会拉起目录选择器并绑定目录',
    Boolean(bound && bound.id === 'p-flow-a' && bound.path === '/tmp/flow-demo-repo'),
    JSON.stringify(bound),
  )
  assert(
    '全流程：绑定后项目被激活（不再只是「点了没反应」）',
    flowCalls.includes('project_set_active'),
    flowCalls.slice(-6).join(','),
  )
  // 选完项目必须**仍然停在落地页**（用户原话：「选择了项目应该还停留在原来的界面」）。
  // 老版式在这里就把落地页撤掉、换成左右两侧的工作台栏，中间只剩一条空对话。
  const heroAfterBind = await page2.locator('.chat-hero').count()
  const heroLabelAfterBind = (
    await page2.locator('.hero-input-wrap .ws-trigger').first().innerText().catch(() => '')
  ).trim()
  assert('全流程：绑定目录后仍停在落地页', heroAfterBind === 1, `hero=${heroAfterBind}`)
  assert(
    '全流程：落地页的工作目录入口显示刚绑定的项目',
    heroLabelAfterBind.includes('产品需求全流程'),
    `label="${heroLabelAfterBind}"`,
  )
  const colsOnHero = await page2.locator('.chat > .left, .chat > .right').count()
  assert('全流程：落地页两侧不再有文件树 / 终端 / 浏览器侧栏', colsOnHero === 0, `count=${colsOnHero}`)
  await page2.screenshot({ path: path.join(OUT, '31-flow-bound.png') })

  // 侧栏切项目：/chat 已挂载（router.push 不会重新挂载），必须靠共享状态跟着换
  await page2.locator('.sidebar .ws-list li').filter({ hasText: 'pi-workbench' }).first().click()
  await page2.waitForTimeout(700)
  const labelAfterSidebar = (await pickerLabel(page2)).trim()
  assert(
    '全流程：侧栏切项目后对话页跟着换工作目录',
    labelAfterSidebar.includes('pi-workbench'),
    `label="${labelAfterSidebar}"`,
  )
  await page2.screenshot({ path: path.join(OUT, '32-flow-sidebar-switch.png') })

  // 发出第一条消息 —— 到这里才切到会话流（消息 + 输入框 + 按需展开的过程抽屉）
  const heroInput = page2.locator('.hero-input-wrap .app-textarea').first()
  await heroInput.click()
  await page2.keyboard.type('把项目说明补全')
  await page2.locator('.hero-send').click()
  await page2.waitForTimeout(700)
  assert(
    '全流程：发出第一条消息后离开落地页',
    (await page2.locator('.chat-hero').count()) === 0,
    `hero=${await page2.locator('.chat-hero').count()}`,
  )
  const chatHeaderLabel = (
    await page2.locator('.chat-header .ws-trigger').first().innerText().catch(() => '')
  ).trim()
  assert(
    '全流程：会话流头部显示当前项目',
    chatHeaderLabel.includes('pi-workbench'),
    `label="${chatHeaderLabel}"`,
  )
  // 历史提问 / 压缩 / 导出 / 转写 / 导入五个工具按钮占满顶栏且操作价值低，
  // 已从中栏移除；导航仍可由提问刻度条 hover 进入。
  assert(
    '精细化：顶栏不再挤五个会话工具按钮',
    (await page2.locator('.io-group, .io-btn, .prompts-btn').count()) === 0,
    `io=${await page2.locator('.io-group, .io-btn, .prompts-btn').count()}`,
  )

  // 发出去了就得看得见「在跑」：回答首字到达前必须有 live 步，
  // agent 步骤条也要直接在对话区可见，而不是藏进默认收起的抽屉里。
  // 批 1 F5：等待态不再是自渲染的 `.msg-row.waiting`，收敛为 rail 尾部的 live 步。
  const waitingBubble = await page2.locator('.turn-status').count()
  assert(
    '等待模型响应：回答首字到达前有 live 步占位',
    waitingBubble === 1,
    `count=${waitingBubble}`,
  )
  const stepStrip = await page2.locator('.step-strip').count()
  assert(
    'agent 轨迹：步骤条在对话区直接可见（不必先点开抽屉）',
    stepStrip === 1,
    `count=${stepStrip}`,
  )

  // 头部（P1-6 收紧）：pill 与控制组各是一行控件（内部 trigger 28px + 内衬 2px +
  // 边框 2px = 34px，上限 36），header = 10 + 10 内衬 + 一行控件 + 下边框 ≤ 64。
  // 原来 ≤ 44 / ≤ 104 是在给「两行 header」发通行证，噪声就是这么留下来的。
  const headerBox = await page2.locator('.chat-header').first().boundingBox()
  const pillBox = await page2.locator('.header-pill').first().boundingBox()
  assert(
    '头部：上下文 pill 是一行控件高度（≤36）',
    !!pillBox && pillBox.height <= 36,
    `pill height=${pillBox?.height}`,
  )
  const ctrlBox = await page2.locator('.chat-controls').first().boundingBox()
  assert(
    '头部：控制组是一行控件高度（≤36）',
    !!ctrlBox && ctrlBox.height <= 36,
    `controls height=${ctrlBox?.height}`,
  )
  // flex-wrap:nowrap 后单行是唯一形态：两组控件的垂直中心必须重合。
  assert(
    '头部：选择器组与控制组同在一行（中心线重合）',
    !!pillBox && !!ctrlBox && Math.abs(pillBox.y + pillBox.height / 2 - (ctrlBox.y + ctrlBox.height / 2)) <= 1,
    `pill mid=${pillBox ? (pillBox.y + pillBox.height / 2).toFixed(1) : 'n/a'} controls mid=${
      ctrlBox ? (ctrlBox.y + ctrlBox.height / 2).toFixed(1) : 'n/a'
    }`,
  )
  assert(
    '头部：header 单行（≤64）',
    !!headerBox && headerBox.height <= 64,
    `header height=${headerBox?.height}`,
  )
  // 旧形态下线：系统裸文本（.sys-line）与结果区的复制按钮列（.crow-aside）都不该再出现。
  assert(
    '中栏：旧的系统裸文本行（.sys-line）已下线',
    (await page2.locator('.sys-line').count()) === 0,
    `count=${await page2.locator('.sys-line').count()}`,
  )
  assert(
    '工具展开体：旧的参数/结果 label 列（.crow-aside）已下线',
    (await page2.locator('.crow-aside').count()) === 0,
    `count=${await page2.locator('.crow-aside').count()}`,
  )

  // 底部状态不再用浮在输入框上方的大卡片，而是收进 composer 里的一条细 status 行。
  assert(
    '底部：旧的 activity-dock 大卡片已下线',
    (await page2.locator('.activity-dock').count()) === 0,
    `count=${await page2.locator('.activity-dock').count()}`,
  )
  assert(
    '底部：composer 内置状态行存在',
    (await page2.locator('.composer-status').count()) === 1,
    `count=${await page2.locator('.composer-status').count()}`,
  )

  // 布局（2026-11-22 用户改判）：对话消息列与输入框等宽——两者共用 --chat-pad 内衬，
  // 内容边线必须落在同一条竖直线上（旧口径「消息全宽 / composer 收窄」已废弃）。
  const widthGeom = await page2.evaluate(() => {
    const center = document.querySelector('.center')
    const msgs = document.querySelector('.msgs')
    const shell = document.querySelector('.composer .composer-shell')
    const strip = document.querySelector('.step-strip')
    if (!center || !msgs || !shell) return null
    const cr = center.getBoundingClientRect()
    const mr = msgs.getBoundingClientRect()
    const sr = shell.getBoundingClientRect()
    const st = strip ? strip.getBoundingClientRect() : null
    // msgs 是滚动容器：clientRect 的 right 含纵向滚动条，内容右缘要先减掉条宽。
    const sb = mr.width - msgs.clientWidth
    return {
      center: Math.round(cr.width),
      msgsLeft: Math.round(mr.left + parseFloat(getComputedStyle(msgs).paddingLeft)),
      msgsRight: Math.round(mr.right - sb - parseFloat(getComputedStyle(msgs).paddingRight)),
      shellLeft: Math.round(sr.left),
      shellRight: Math.round(sr.right),
      stripLeft: st ? Math.round(st.left + parseFloat(getComputedStyle(strip).paddingLeft)) : null,
      stripRight: st ? Math.round(st.right - parseFloat(getComputedStyle(strip).paddingRight)) : null,
    }
  })
  assert(
    '布局：输入框与消息列等宽（左右边线对齐 ≤2px）',
    !!widthGeom &&
      Math.abs(widthGeom.msgsLeft - widthGeom.shellLeft) <= 2 &&
      Math.abs(widthGeom.msgsRight - widthGeom.shellRight) <= 2,
    JSON.stringify(widthGeom),
  )
  assert(
    '布局：步骤行与消息列同对齐线',
    !!widthGeom &&
      widthGeom.stripLeft !== null &&
      Math.abs(widthGeom.msgsLeft - widthGeom.stripLeft) <= 2 &&
      Math.abs(widthGeom.msgsRight - widthGeom.stripRight) <= 2,
    JSON.stringify(widthGeom),
  )
  // #131：内容列真机几何锁。令牌改了对不对要看渲染——1440 视口下中栏 ~1200，
  // 旧封顶 760 两侧各白扔 ~220px（用户判「太窄」）；新封顶 920 必须真落到 920。
  assert(
    '#131：消息列内容宽落到 920 档（≥880 且 ≤925，不是旧 760）',
    !!widthGeom &&
      widthGeom.msgsRight - widthGeom.msgsLeft >= 880 &&
      widthGeom.msgsRight - widthGeom.msgsLeft <= 925,
    `content=${widthGeom ? widthGeom.msgsRight - widthGeom.msgsLeft : 'null'}`,
  )

  // 内核不可用时必须**看得见**：失败要落进消息流，不能只在顶部飘一条 6 秒提示。
  // 用户原话「回车或者点击发送的时候没任何反应」——静默失败正是这个 bug 的形状。
  // 先手动收尾上一轮（真实内核必发 agent_settled；非 scripted 桩不会自收），
  // 否则上一轮流式卡着，这条消息会按 G6 语义进队列而不是走 dispatch 失败路径。
  await page2.evaluate(() => window.__PI_STUB__.emitSettled())
  await page2.waitForTimeout(150)
  await page2.evaluate(() => {
    window.__PI_STUB__.failSend = true
  })
  const failInput = page2.locator('.composer .app-textarea').first()
  await failInput.click()
  await page2.keyboard.type('内核挂了会怎样')
  // 用回车而不是点按钮：上一轮流式没有结束事件，发送按钮此刻是禁用态。
  await page2.keyboard.press('Enter')
  await page2.waitForTimeout(600)
  const msgsText = (await page2.locator('.msgs').innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    '内核不可用：错误落进消息流（不再「点了没反应」）',
    msgsText.includes('内核未响应') || msgsText.includes('下发失败'),
    msgsText.slice(-110),
  )
  await page2.screenshot({ path: path.join(OUT, '36-kernel-unavailable.png') })
  const sysAlign = await page2.evaluate(() => {
    const x = (sel) => {
      const el = document.querySelector(sel)
      return el ? Math.round(el.getBoundingClientRect().x) : null
    }
    const w = (sel) => {
      const el = document.querySelector(sel)
      return el ? Math.round(el.getBoundingClientRect().width) : null
    }
    return { note: x('.msgs .sys-note'), center: x('.center'), notice: x('.chat .notice'), noticeW: w('.chat .notice'), centerW: w('.center') }
  })
  assert(
    'G1：系统提示条通栏铺满 center（告警带非浮片，左缘贴栏缘）',
    sysAlign.notice !== null &&
      Math.abs(sysAlign.notice - sysAlign.center) <= 1 &&
      Math.abs(sysAlign.noticeW - sysAlign.centerW) <= 1,
    JSON.stringify(sysAlign),
  )
  await page2.evaluate(() => {
    window.__PI_STUB__.failSend = false
  })

  // —— G3「回到此处」：带 checkpoint 的 user 消息可回滚（还原文件 + 重开会话）——
  const rewindBtn = page2.locator('.rewind-btn').first()
  assert(
    'G3：成功发送的 user 消息带「回到此处」按钮',
    (await rewindBtn.count()) >= 1,
    `count=${await rewindBtn.count()}`,
  )
  await rewindBtn.click()
  await page2.waitForTimeout(250)
  const modalText = (await page2.locator('.modal-panel').first().innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    'G3：回滚确认弹窗明示「无法撤销」与 bash 边界',
    modalText.includes('回到此处') && modalText.includes('无法撤销') && modalText.includes('bash'),
    modalText.slice(0, 120),
  )
  // #76 M3：确认框摊开产物态——checkpoint_preview 拉取，restore/delete 分组列出（桩返回 2 还原 + 1 删除）
  const previewCalls = await page2.evaluate(() => window.__PI_STUB__.previewed ?? null)
  assert(
    '#76 G3：打开确认框即调用 checkpoint_preview 且带目标轮 seq',
    !!previewCalls && typeof previewCalls.seq === 'number',
    JSON.stringify(previewCalls),
  )
  assert(
    '#76 G3：弹窗分类清单——将还原（2）/将被删除（1）与文件名摊开',
    modalText.includes('将还原到该轮之前（2）') &&
      modalText.includes('将被删除（1）') &&
      modalText.includes('auth.ts') &&
      modalText.includes('db.ts') &&
      modalText.includes('gen.ts'),
    modalText.slice(0, 260),
  )
  await page2.screenshot({ path: path.join(OUT, '37-rewind-confirm.png') })
  await page2.locator('.modal-panel .btn.danger').first().click()
  await page2.waitForTimeout(400)
  const rewindCalls = await page2.evaluate(() => window.__PI_STUB__.rewound ?? null)
  assert(
    'G3：确认后调用 checkpoint_rewind 且报告落进消息流',
    !!rewindCalls && (await page2.locator('.msgs').innerText()).includes('已回到第'),
    JSON.stringify(rewindCalls),
  )
  await page2.screenshot({ path: path.join(OUT, '38-rewind-done.png') })

  const colsAfterSend = await page2.locator('.chat > .left, .chat > .right').count()
  assert('全流程：会话流里也没有常驻工作台侧栏', colsAfterSend === 0, `count=${colsAfterSend}`)

  const drawerBefore = await page2.locator('.trace-drawer.open').count()
  await page2.locator('.trace-toggle').first().click()
  await page2.waitForTimeout(320)
  const drawerAfter = await page2.locator('.trace-drawer.open').count()
  const drawerTabs = await page2.locator('.ct-tabs .td-tab').allInnerTexts()
  assert(
    '全流程：过程抽屉默认收起、点击展开',
    drawerBefore === 0 && drawerAfter === 1,
    `${drawerBefore} → ${drawerAfter}`,
  )
  assert(
    'B4：ct-tabs 只剩一键「轨迹」',
    drawerTabs.length === 1 && drawerTabs[0].replace(/\s+/g, '').startsWith('轨迹'),
    drawerTabs.map((t) => t.replace(/\s+/g, '')).join('/'),
  )
  assert('B4：顶栏「···」收纳键在场', (await page2.locator('.ct-more').count()) === 1)
  await page2.screenshot({ path: path.join(OUT, '33-flow-chat-trace.png') })

  // 轨迹精细化（2026-11-25 用户「白色太丑」）：大白状态卡下线，换成一行结论条；
  // 步骤卡断言在 page5（链路必存在处）。
  assert(
    '轨迹：旧白色大状态卡已下线',
    (await page2.locator('.trace-drawer .status-card').count()) === 0,
  )
  const vd = await page2.locator('.trace-drawer .verdict-strip').first()
  assert(
    '轨迹：结论条一行显示终态（单行、非竖排三块）',
    (await vd.count()) === 1 && (await vd.boundingBox()).height <= 44,
    JSON.stringify(await vd.boundingBox()),
  )

  // —— B3 任务条：工作流页签升格为结论条下方的可折叠清单（right-rail 板 ②）——
  // 弹药必须是定稿 assistant 回复里的 markdown 复选框；流式态不参与解析。
  await page2.evaluate(() => {
    const emit = (rec) => window.__PI_STUB__.emitPi(rec)
    const runId = 'run-todo-strip'
    const t0 = Date.now()
    emit({ type: 'message_start', message: { role: 'assistant', content: [] }, runId, agentId: 'main', pi_ts: t0 })
    emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: '本轮计划：\n\n- [x] 定位挂载点\n- [x] 盘点五页签\n- [ ] 出右栏重构板' },
      runId,
      agentId: 'main',
      pi_ts: t0 + 10,
    })
    emit({ type: 'message_end', message: { role: 'assistant', content: [] }, runId, agentId: 'main', pi_ts: t0 + 60 })
    // 不收尾消息就卡 streaming，parseTodoList 跳过流式行——清单永远空。
    emit({ type: 'agent_settled', runId, runStatus: 'ok', pi_ts: t0 + 62 })
  })
  await page2.waitForTimeout(300)
  const tStrip = page2.locator('.trace-drawer .task-strip')
  assert(
    'B3：结论条下方任务条出现，计数 2/3',
    (await tStrip.count()) === 1 && (await tStrip.locator('.cnt').innerText()) === '2/3',
    `strip=${await tStrip.count()} cnt=${await tStrip.locator('.cnt').innerText().catch(() => '-')}`,
  )
  assert('B3：默认折叠，清单不占高度', !(await tStrip.locator('.task-rows').isVisible()))
  await tStrip.locator('.ts-head-btn').click()
  await page2.waitForTimeout(150)
  assert(
    'B3：展开后三行任务，done 行实心勾两枚',
    (await tStrip.locator('.task-row').count()) === 3 &&
      (await tStrip.locator('.task-rows').isVisible()) &&
      (await tStrip.locator('.task-row.done').count()) === 2,
    `rows=${await tStrip.locator('.task-row').count()} done=${await tStrip.locator('.task-row.done').count()}`,
  )
  // 手勾第三条 → dirty：计数进 3/3，还原键浮现（脏改动可一键回 Pi 原始勾选）。
  await tStrip.locator('.task-row').nth(2).click()
  await page2.waitForTimeout(150)
  assert(
    'B3：手动勾选变 3/3 且还原键浮现',
    (await tStrip.locator('.cnt').innerText()) === '3/3' && (await tStrip.locator('.ts-reset').count()) === 1,
    `cnt=${await tStrip.locator('.cnt').innerText().catch(() => '-')}`,
  )
  await tStrip.locator('.ts-reset').click()
  await page2.waitForTimeout(150)
  assert(
    'B3：还原回 Pi 原始 2/3，还原键隐去',
    (await tStrip.locator('.cnt').innerText()) === '2/3' && (await tStrip.locator('.ts-reset').count()) === 0,
  )
  await page2.screenshot({ path: path.join(OUT, '33b-task-strip.png') })
  assert(
    'B3：工作流平级页签退役（ct-tabs 剩一键）',
    (await page2.locator('.ct-tabs .td-tab').count()) === 1,
    `tabs=${await page2.locator('.ct-tabs .td-tab').count()}`,
  )

  // 顶栏拖拽（用户「上面无法拖拽这个窗口」）：macOS Overlay 下 chat-header
  // 要有带 Tauri 属性的拖拽层，且盖在控件之下（控件 z-index 更高，按钮不被抢）。
  const hdrDrag = await page2.evaluate(() => {
    const h = document.querySelector('.chat-header')
    const d = h?.querySelector('.hdr-drag[data-tauri-drag-region]')
    const pill = h?.querySelector('.header-pill')
    if (!h || !d || !pill) return null
    const hs = getComputedStyle(h)
    return {
      pos: hs.position,
      dragPos: getComputedStyle(d).position,
      dragZ: getComputedStyle(d).zIndex,
      pillZ: getComputedStyle(pill).zIndex,
      covers: (() => {
        const a = d.getBoundingClientRect(), b = h.getBoundingClientRect()
        return Math.abs(a.width - b.width) <= 2 && Math.abs(a.height - b.height) <= 2
      })(),
    }
  })
  assert(
    '顶栏拖拽：header 有铺满的 Tauri 拖拽层且控件在其上',
    hdrDrag && hdrDrag.pos === 'relative' && hdrDrag.dragPos === 'absolute' &&
      Number(hdrDrag.dragZ) < Number(hdrDrag.pillZ) && hdrDrag.covers,
    JSON.stringify(hdrDrag),
  )

  // —— B4：连接器 / 并行工作区从对话页裁出（right-rail 板 ③：复制品不进抽屉）——
  // 顶栏旧入口下线锁：wt-toggle 是死键，页面里必须查无此人。
  assert('B4：并行工作区顶栏旧入口已下线', (await page2.locator('.wt-toggle').count()) === 0)
  // ⋯ 菜单结构：三项 + 两条「去哪儿」注记（会话分支=本地切页签，另两项=跳转）。
  await page2.locator('.ct-more').click()
  await page2.waitForTimeout(200)
  const moreMenu = page2.locator('.ctx-menu')
  const moreMenuTexts = await moreMenu.locator('.ctx-menu-item').allInnerTexts()
  assert(
    'B4：⋯ 菜单三项（会话分支 / 连接器 / 并行工作区）',
    (await moreMenu.count()) === 1 &&
      moreMenuTexts.length === 3 &&
      moreMenuTexts[0].includes('会话分支') &&
      moreMenuTexts[1].includes('连接器') &&
      moreMenuTexts[2].includes('并行工作区'),
    moreMenuTexts.map((t) => t.replace(/\s+/g, '/')).join(' | '),
  )
  assert(
    'B4：跳转项带去处注记（能力中心 / 项目工作台）',
    (await moreMenu.locator('.ctx-menu-sub').count()) === 2 &&
      (await moreMenu.locator('.ctx-menu-sub').nth(0).innerText()) === '能力中心' &&
      (await moreMenu.locator('.ctx-menu-sub').nth(1).innerText()) === '项目工作台',
    '',
  )
  await page2.screenshot({ path: path.join(OUT, '33b-more-menu.png') })
  // 「会话分支」= 本地切页签：抽屉落 tree 页，SessionTree 渲染（跳转锁在深链/#100 段）。
  await moreMenu.locator('.ctx-menu-item').first().click()
  await page2.waitForTimeout(400)
  assert(
    'B4：⋯「会话分支」抽屉落会话树页',
    (await page2.locator('.trace-drawer.open').count()) === 1 &&
      (await page2.locator('.trace-drawer .sess').count()) === 1,
    `sess=${await page2.locator('.trace-drawer .sess').count()}`,
  )
  await page2.screenshot({ path: path.join(OUT, '33c-drawer-tree.png') })
  // 回轨迹页（ct-tabs 唯一键），给后续账本段恢复所需形态。
  await page2.locator('.ct-tabs .td-tab').first().click()
  await page2.waitForTimeout(300)
  assert(
    'B4：点轨迹键切回轨迹页',
    (await page2.locator('.ct-tab.on').innerText()).includes('轨迹'),
    await page2.locator('.ct-tab.on').innerText().catch(() => '-'),
  )

  // 专家团调度账本（#53 全面改造，用户「这里完全看不懂」）：内容来自内核事件 +
  // 团队日志，必须真渲染一次，不能只靠类型检查。#43：顶层页签并入轨迹——
  // 上面 trace-toggle 重开时已落在轨迹页，直接切二级『智能体』。
  // 桩数据三笔（agent_team_runs）按 run.at 新在前排序：
  //   8f3a1c 前端专家团/sequential/收口有坏行 → 红「1 未跑通」（最新，自动展开）
  //   7c21de 无 run_start 无团名/plan-only    → 「未署名运行」+ dim「仅计划」
  //   5b9e44 后端专家团/降级广播/全成功        → 绿「已完成」+ 展开有警示注记
  // #131：会话面砍掉全局回落后，账本必须有会话派遣才长得出来——先垫一轮
  // 三笔 dispatch 工具行（对准桩里真实 run_id），dispatchRefs 才有内容，
  // useTeamRunFeed 覆盖 crew-frontend。断言纪律：弹药先于断言。
  await page2.evaluate(() => {
    const emit = (rec) => window.__PI_STUB__.emitPi(rec)
    const t0 = Date.now()
    const base = { runId: 'run-lanes-seed', agentId: 'main' }
    emit({ type: 'message_start', message: { role: 'assistant', content: [] }, ...base, pi_ts: t0 })
    const dispatch = (span, teamRun) => {
      const args = { team_id: 'crew-frontend', task: '账本种子派遣' }
      emit({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', toolCall: { id: span, name: 'team_dispatch' } }, ...base, pi_ts: t0 + 1 })
      emit({ type: 'tool_execution_start', toolCallId: span, toolName: 'team_dispatch', args, ...base, pi_ts: t0 + 2 })
      emit({
        type: 'tool_execution_end',
        toolCallId: span, toolName: 'team_dispatch', isError: false, args,
        result: { content: [{ type: 'text', text: '已在后台派发' }], details: { run_id: teamRun, team_id: 'crew-frontend', real: true, async: true } },
        ...base, pi_ts: t0 + 3,
      })
    }
    dispatch('ls-1', '8f3a1c')
    dispatch('ls-2', '7c21de')
    dispatch('ls-3', '5b9e44')
    emit({ type: 'message_end', message: { role: 'assistant', content: [] }, ...base, pi_ts: t0 + 4 })
    emit({ type: 'agent_settled', ...base, pi_ts: t0 + 5 })
  })
  await page2.waitForTimeout(600)
  await page2.locator('.trace-drawer .ap-tab').filter({ hasText: '智能体' }).first().click()
  await page2.waitForTimeout(400)
  const lanes = page2.locator('.trace-drawer .agent-lanes').first()
  assert(
    '#53：账本嵌入轨迹后渲染且无独立标题头（#43 embed 态）',
    (await lanes.count()) === 1 &&
      (await lanes.locator('.al-head').count()) === 0 &&
      (await lanes.locator('.al-sec-head').first().innerText()).includes('专家团调度'),
    'panel missing or head not hidden',
  )
  const ledgerRuns = lanes.locator('.al-run')
  assert(
    '#53：一次运行一行总账（三笔新在前，无 run_start 的补「未署名运行」兜底）',
    (await ledgerRuns.count()) === 3 &&
      (await ledgerRuns.nth(0).locator('.al-run-name').innerText()) === '前端专家团' &&
      (await ledgerRuns.nth(1).locator('.al-run-name').innerText()) === '未署名运行' &&
      (await ledgerRuns.nth(2).locator('.al-run-name').innerText()) === '后端专家团',
    `runs=${await ledgerRuns.count()}`,
  )
  // 裸 run 号（用户截图「#3763f796 完全看不懂」）从标题降为 title 悬停可见。
  const head0 = ledgerRuns.nth(0).locator('.al-run-head')
  assert(
    '#53：裸 run 号退出正文只活在 title 悬停（8f3a1c 不在总账文字里）',
    (await head0.getAttribute('title')) === '8f3a1c' &&
      !(await head0.innerText()).includes('8f3a1c'),
    `title=${await head0.getAttribute('title')} text=${await head0.innerText()}`,
  )
  // 收口词走共享计账 settledTallyText：有坏行显「N 未跑通」不显「已完成」。
  // trace-panels 版：策略词从头部胶囊降为收据 meta 灰字，计数进右缘 mono。
  assert(
    '#53：失败运行总账标红「1 未跑通」、策略行灰字含「顺序」、右缘 mono 计数 1/2',
    (await ledgerRuns.nth(0).locator('.al-run-tag.t-bad').innerText()).includes('1 未跑通') &&
      (await ledgerRuns.nth(0).locator('.al-run-meta').innerText()).includes('顺序') &&
      (await ledgerRuns.nth(0).locator('.al-run-count').innerText()) === '1/2',
    `tag=${await ledgerRuns.nth(0).locator('.al-run-tag').innerText().catch(() => 'missing')} count=${await ledgerRuns.nth(0).locator('.al-run-count').innerText().catch(() => 'missing')}`,
  )
  // #70：红章只报数量，谁出错此前藏在展开层——收起态就要点名。
  assert(
    '#70：失败运行收起态直接点名「实现者」（不展开就知道谁错）',
    (await ledgerRuns.nth(0).locator('.al-run-fault').innerText()).includes('实现者') &&
      (await ledgerRuns.nth(2).locator('.al-run-fault').count()) === 0,
    await ledgerRuns.nth(0).locator('.al-run-fault').innerText().catch(() => 'missing'),
  )
  // 团队身份：#131 后单团没有下拉——团名直接落选择行（strong），身份行只挂成员数/时刻。
  assert(
    '#131：单团态无下拉，团名落选择行 + 身份行显成员数（无第三处团名）',
    (await lanes.locator('.al-team-pick .app-select').count()) === 0 &&
      (await lanes.locator('.al-team-pick-name').innerText()) === '前端专家团' &&
      (await lanes.locator('.al-team-id-meta').first().innerText()).includes('名成员') &&
      (await lanes.locator('.al-team-id-name').count()) === 0,
    await lanes.locator('.al-team-id').innerText().catch(() => 'missing'),
  )
  assert(
    '#53：仅计划运行显 dim「仅计划（本机无 pi）」',
    (await ledgerRuns.nth(1).locator('.al-run-tag.t-dim').innerText()).includes('仅计划'),
    `tag=${await ledgerRuns.nth(1).locator('.al-run-tag').innerText().catch(() => 'missing')}`,
  )
  // 展开策略：最新一笔自动展开（账本先看最近的），旧账折着一行总账——
  // 「六行拆解长文墙」病灶从根上切除。
  assert(
    '#53：最新一笔自动展开、旧账默认折叠',
    (await ledgerRuns.nth(0).locator('.al-run-body').isVisible()) &&
      !(await ledgerRuns.nth(1).locator('.al-run-body').isVisible()),
    `open0=${await ledgerRuns.nth(0).locator('.al-run-body').isVisible()}`,
  )
  // 成员行与派遣卡同一模型（displayMembers ∪ foldMemberRows）：两行、坏行标红、
  // 牵头徽标给 run_start 声明的 lead。
  const lanes0 = ledgerRuns.nth(0).locator('.al-lane')
  assert(
    '#53：展开态按成员分行（2 行、失败行标坏）',
    (await lanes0.count()) === 2 && (await ledgerRuns.nth(0).locator('.al-lane.bad').count()) === 1,
    `rows=${await lanes0.count()}`,
  )
  assert(
    '#53：牵头成员带「牵头」徽标',
    (await lanes0.nth(0).locator('.al-lead').innerText()) === '牵头',
    await lanes0.nth(0).locator('.al-lane-name').innerText().catch(() => 'missing'),
  )
  // 拆解子任务并进成员行（旧 .al-plan 长文墙下线，DOM=视觉）。
  const subTexts = (await ledgerRuns.nth(0).locator('.al-lane-sub').allTextContents()).map((s) => s.trim())
  assert(
    '#53：拆解子任务并进成员行（谁拿哪段还在，墙没了）',
    subTexts.length === 2 &&
      subTexts[0].includes('定改动面与接口契约') &&
      subTexts[1].includes('按契约写分道视图'),
    subTexts.join('|'),
  )
  // 产出剥 Markdown（plainOutput）：井号/星号/反引号这类源码符号不许上屏。
  const outTexts = (await ledgerRuns.nth(0).locator('.al-lane-out').allTextContents()).map((s) => s.trim())
  assert(
    '#53：产出区纯文本（无 Markdown 符号上屏）',
    outTexts.length === 2 && outTexts.every((s) => !/[#*`]/.test(s)) && outTexts[0].includes('拆分为三个改动点'),
    outTexts.join('|'),
  )
  // 状态词一张表（memberStateLabel）：成功行「产出」、失败行「未跑通」。
  const statusTexts = (await ledgerRuns.nth(0).locator('.al-lane-status').allTextContents()).map((s) => s.replace(/\s+/g, ' ').trim())
  assert(
    '#53：成员状态词与派遣卡同表（「产出」/「未跑通」）',
    statusTexts.length === 2 && statusTexts[0].startsWith('产出') && statusTexts[1].includes('未跑通'),
    statusTexts.join('|'),
  )
  // 降级运行（5b9e44）手动展开：警示注记必须说破「整任务广播」，不许静默。
  await ledgerRuns.nth(2).locator('.al-run-head').click()
  await page2.waitForTimeout(200)
  assert(
    '#53：拆解降级展开后挂警示注记「整任务广播」',
    (await ledgerRuns.nth(2).locator('.al-note.warn').innerText()).includes('整任务广播'),
    await ledgerRuns.nth(2).locator('.al-note').innerText().catch(() => 'missing'),
  )
  assert(
    '#53：降级运行成员全成功 → 总账绿标「已完成」（降级≠失败）',
    (await ledgerRuns.nth(2).locator('.al-run-tag.t-ok').innerText()).includes('已完成'),
  )
  // 回归锁：旧工程仪表盘的黑话件整体下线，不许回潮。
  assert(
    '#53：拆解长文墙/交接链/阶段条/脚注整体下线（.al-plan/.al-handoff/.al-chains/.al-phase/.al-footnote 恒 0）',
    (await lanes.locator('.al-plan, .al-plan-row, .al-handoff, .al-chains, .al-phase, .al-footnote').count()) === 0,
  )
  const overflow1440 = await lanes.evaluate((el) => el.scrollWidth - el.clientWidth)
  assert('#53：账本 1440 无横向溢出', overflow1440 <= 1, `overflow=${overflow1440}`)
  await page2.screenshot({ path: path.join(OUT, '47-agent-lanes-1440.png') })

  // 过程页签两态：宽窗（>1100）常驻右侧 380 面板、中栏仍可见（两栏）；窄窗（≤1100）
  // 退回单栏、抽屉接管中栏（center 被隐藏）。两态都不得是 overlay 悬浮。
  const asideShape = () =>
    page2.evaluate(() => {
      const d = document.querySelector('.trace-drawer.open')
      const center = document.querySelector('.chat .center')
      const c = document.querySelector('.chat')
      const cr = c?.getBoundingClientRect()
      return {
        w: d ? Math.round(d.getBoundingClientRect().width) : 0,
        centerW: center ? Math.round(center.getBoundingClientRect().width) : 0,
        centerDisp: center ? getComputedStyle(center).display : '',
        chatW: cr ? Math.round(cr.width) : 0,
        pos: d ? getComputedStyle(d).position : '',
        cols: c ? getComputedStyle(c).gridTemplateColumns.split(' ').length : 0,
      }
    })
  // relative 仍是流内定位（抽屉要挂浮出收起键的锚点），fixed/absolute 才算脱离布局盖头。
  const notOverlay = (g) => g.pos !== 'fixed' && g.pos !== 'absolute'
  const gA1440 = await asideShape()
  assert(
    '过程页签：1440 宽窗右侧 380 面板、中栏仍在（两栏）',
    notOverlay(gA1440) &&
      gA1440.cols === 2 &&
      Math.abs(gA1440.w - 380) <= 1 &&
      gA1440.centerDisp !== 'none' &&
      gA1440.centerW > 0,
    JSON.stringify(gA1440),
  )
  await page2.setViewportSize({ width: 1920, height: 1000 })
  await page2.waitForTimeout(250)
  const gA1920 = await asideShape()
  assert(
    '过程页签：1920 右栏仍封顶 380，中栏吃掉剩余宽度',
    notOverlay(gA1920) &&
      gA1920.cols === 2 &&
      Math.abs(gA1920.w - 380) <= 1 &&
      gA1920.centerW > 1000,
    JSON.stringify(gA1920),
  )
  await page2.screenshot({ path: path.join(OUT, '47b-agent-lanes-1920.png') })
  for (const width of [1076, 1075, 851]) {
    await page2.setViewportSize({ width, height: 900 })
    await page2.waitForTimeout(250)
    const g = await asideShape()
    assert(
      `过程页签：${width} 窄窗抽屉接管中栏（单栏、center 隐藏、无 overlay）`,
      notOverlay(g) && g.cols === 1 && g.centerDisp === 'none' && g.w > 0 && Math.abs(g.w - g.chatW) <= 1,
      JSON.stringify(g),
    )
  }
  await page2.setViewportSize({ width: 1440, height: 900 })
  await page2.waitForTimeout(200)

  await page2.setViewportSize({ width: 390, height: 844 })
  await page2.waitForTimeout(250)
  const overflow390 = await lanes.evaluate((el) => el.scrollWidth - el.clientWidth)
  assert('#53：账本 390 无横向溢出', overflow390 <= 1, `overflow=${overflow390}`)
  await page2.screenshot({ path: path.join(OUT, '48-agent-lanes-390.png') })
  // 窄窗抽屉接管中栏时 center 被隐藏，页签条量不到几何；先收起（DOM 直派，
  // display:none 下 Playwright 点不动）再量中栏页签。
  await page2.evaluate(() => document.querySelector('.trace-toggle')?.dispatchEvent(new MouseEvent('click', { bubbles: true })))
  await page2.waitForTimeout(250)
  const tdNarrow = await page2.evaluate(() => {
    const box = document.querySelector('.ct-tabs')
    const tabs = [...(box?.querySelectorAll('.td-tab') ?? [])]
    const last = tabs[tabs.length - 1]
    return {
      count: tabs.length,
      shrink: last ? getComputedStyle(last).flexShrink : '',
      lastW: last?.offsetWidth ?? 0,
      lastScroll: last?.scrollWidth ?? 0,
      overflow: box ? box.scrollWidth - box.clientWidth : -1,
      lastRight: last ? Math.round(last.getBoundingClientRect().right) : 0,
      boxRight: box ? Math.round(box.getBoundingClientRect().right) : 0,
    }
  })
  // B4：ct-tabs 只剩一键，窄窗不再需要横向滚动——键不压缩、不裁切、不溢出。
  assert(
    '精细化：390 中栏单页签不压缩不溢出',
    tdNarrow.count === 1 &&
      tdNarrow.shrink === '0' &&
      tdNarrow.lastW >= tdNarrow.lastScroll - 1 &&
      tdNarrow.overflow <= 1,
    JSON.stringify(tdNarrow),
  )
  await page2.setViewportSize({ width: 1440, height: 900 })
  await page2.waitForTimeout(200)

  // 过程面板之外的工具（文件 / 终端 / 浏览器）归项目详情页。
  // 从侧栏项目行的「工作台」入口过去 —— 这条入口本身也是这版新加的。
  // 全流程：侧栏项目行的工作台入口能进项目详情页。
  // 计划项种子必须在进页**之前**灌：ProjectWorkspace 只在 onMounted 拉一次快照，
  // 进页后再改 __PI_STUB__.wi，视图根本看不到新数据。
  await page2.evaluate(() => {
    const now = Date.now()
    window.__PI_STUB__.wi = [
      {
        id: 'wi-seed-1',
        project_id: 'p-flow-b',
        title: '补轨迹面板空态',
        status: 'todo',
        assignee: '',
        priority: 'p1',
        tags: ['ui'],
        revision: 'r-seed-1',
        created_at: now,
        updated_at: now,
      },
      {
        id: 'wi-seed-2',
        project_id: 'p-flow-b',
        title: '舰队看板轮询',
        status: 'doing',
        assignee: 'me',
        priority: 'p0',
        tags: [],
        revision: 'r-seed-2',
        created_at: now,
        updated_at: now,
      },
    ]
  })
  await page2
    .locator('.sidebar .ws-list li')
    .filter({ hasText: 'pi-workbench' })
    .locator('.ws-open')
    .first()
    .click()
  await page2.waitForTimeout(700)
  assert(
    '全流程：侧栏项目行的工作台入口能进项目详情页',
    page2.url().includes('/projects/'),
    page2.url(),
  )
  const pwTabs = (await page2.locator('.pw-tab').allInnerTexts()).map((t) => t.trim())
  assert(
    '项目详情页：文件 / 终端 / 浏览器 / 并行工作区四个工具面都在',
    ['文件', '终端', '浏览器', '并行工作区'].every((l) => pwTabs.includes(l)),
    pwTabs.join('/'),
  )
  // #44：代码库索引卡从轨迹面板逐出，落在「项目配置」页（进页默认 tab）。
  // 桩 project_index_status 返回 indexed/3130 节点——卡片渲染状态行 + 「重建」按钮。
  assert(
    '#44：项目配置页渲染代码库索引卡（已索引态 + 重建入口）',
    (await page2.locator('.pw-body .ci-card.ci-ready').count()) === 1 &&
      (await page2.locator('.pw-body .ci-card .ci-text').innerText()).includes('3130') &&
      (await page2.locator('.pw-body .ci-card .ci-act').innerText()).includes('重建'),
    `card=${await page2.locator('.pw-body .ci-card').count()}`,
  )
  await page2.locator('.pw-body .ci-card .ci-act').click()
  await page2.waitForTimeout(300)
  const idxCalls = await page2.evaluate(() =>
    window.__PI_STUB__.argCalls.filter((c) => c.cmd === 'project_index_codebase'),
  )
  assert('#44：点「重建」下发 project_index_codebase', idxCalls.length >= 1, JSON.stringify(idxCalls))
  // 头部「并行工作区」按钮：绑了目录的项目才有（app.path 分支要测到真渲染）。
  assert(
    '项目详情页：头部有「并行工作区」直达按钮',
    (await page2.locator('.pw-open-wt').count()) === 1,
    '',
  )

  // ── 设计基座 2026-11-27（#62）：头部两行制 + 卡骨架统一 + 空态给动作 ──
  // 第一行「来路与处境」（返回 + 面包屑 + 元信息胶囊），第二行「身份与动作」
  // （图标标题 + 档位 + 入口键）。旧版 .pw-head sticky 之外 .pw-meta 还独占
  // 一条横贯带——头部吃掉两条带子。
  const pwHeader = await page2.evaluate(() => {
    const q = (s) => document.querySelector(s)
    const midY = (el) => {
      const r = el.getBoundingClientRect()
      return (r.top + r.bottom) / 2
    }
    const back = q('.pw-topbar .pw-back')
    const crumb = q('.pw-crumb')
    const meta = q('.pw-topbar .pw-meta')
    const title = q('.pw-head .pw-title')
    const chat = q('.pw-head .pw-open-chat')
    const topbar = q('.pw-topbar')
    const head = q('.pw-head')
    if (!back || !crumb || !meta || !title || !chat || !topbar || !head) return null
    return {
      backMid: midY(back),
      crumbMid: midY(crumb),
      metaMid: midY(meta),
      titleMid: midY(title),
      chatMid: midY(chat),
      topbarBottom: topbar.getBoundingClientRect().bottom,
      headTop: head.getBoundingClientRect().top,
      metaLeft: meta.getBoundingClientRect().left,
      crumbRight: crumb.getBoundingClientRect().right,
      // 旧结构尸检：返回键不该仍在第二行，元信息不该仍嵌在头部块里。
      backInHead: document.querySelectorAll('.pw-head .pw-back').length,
      metaInHead: document.querySelectorAll('.pw-head .pw-meta').length,
      wrapped: !!q('.pw-header'),
    }
  })
  assert(
    '#62：头部整块包裹 .pw-header 且旧双带结构下线',
    pwHeader !== null && pwHeader.wrapped && pwHeader.backInHead === 0 && pwHeader.metaInHead === 0,
    JSON.stringify(pwHeader && { w: pwHeader.wrapped, b: pwHeader.backInHead, m: pwHeader.metaInHead }),
  )
  assert(
    '#62：顶栏三件同行（返回/面包屑/元信息中线差 ≤4px）',
    pwHeader !== null &&
      Math.abs(pwHeader.backMid - pwHeader.crumbMid) <= 4 &&
      Math.abs(pwHeader.crumbMid - pwHeader.metaMid) <= 4,
    pwHeader ? JSON.stringify({ b: pwHeader.backMid, c: pwHeader.crumbMid, m: pwHeader.metaMid }) : 'null',
  )
  assert(
    '#62：元信息推右缘（left ≥ 面包屑右缘，处境胶囊不贴来路）',
    pwHeader !== null && pwHeader.metaLeft >= pwHeader.crumbRight - 1,
    pwHeader ? JSON.stringify({ ml: pwHeader.metaLeft, cr: pwHeader.crumbRight }) : 'null',
  )
  assert(
    '#62：两行上下堆叠（顶栏底缘 ≤ 身份行顶缘）且身份行动作同行',
    pwHeader !== null &&
      pwHeader.topbarBottom <= pwHeader.headTop + 1 &&
      Math.abs(pwHeader.titleMid - pwHeader.chatMid) <= 4,
    pwHeader ? JSON.stringify({ tb: pwHeader.topbarBottom, ht: pwHeader.headTop }) : 'null',
  )
  assert(
    '#62：面包屑给出路——链回列表、当前项是项目名',
    (await page2.locator('.pw-crumb-link').innerText()).includes('项目列表') &&
      (await page2.locator('.pw-crumb-current').innerText()).includes('pi-workbench'),
  )
  // 卡骨架统一：同页两张文档流卡（指令预算 / 代码库索引）边框同档。
  // 旧版预算卡裸写 var(--border)，与索引卡 var(--border-soft) 差一档。
  const cardBorders = await page2.evaluate(() => {
    const b = (s) => {
      const el = document.querySelector(s)
      return el ? getComputedStyle(el).borderTopColor : null
    }
    return { budget: b('.pw-budget'), ci: b('.ci-card') }
  })
  assert(
    '#62：配置页两张卡边框同档（预算 = 索引卡）',
    cardBorders.budget !== null && cardBorders.budget === cardBorders.ci,
    JSON.stringify(cardBorders),
  )
  // 工作区卡沿用派遣卡骨架：状态徽标收编基座 .st 胶囊，本地四段色彩体系下线。
  const badgeMigration = await page2.evaluate(() => ({
    legacy: document.querySelectorAll('.wtp-badge').length,
    st: document.querySelectorAll('.wtp-card .st').length,
  }))
  assert(
    '#62：工作树徽标迁基座 .st 且旧 .wtp-badge 清零（并行工作区 tab 在场时）',
    badgeMigration.legacy === 0,
    JSON.stringify(badgeMigration),
  )

  // #62 空态给动作：未绑定目录的项目，工具面空态自带出口，不再指路「先在上面点」。
  // 新开一页：桩 addInitScript 每页重跑，p-flow-a 回到未绑定初态——
  // page2 在目录菜单链路里已把它绑上（L1242），借道只会测到已绑定分支。
  const pageWt = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await pageWt.addInitScript(STUB_SCRIPT)
  await pageWt.goto(`http://localhost:${PORT}/#/projects/p-flow-a`, { waitUntil: 'load' })
  await pageWt.waitForTimeout(600)
  await pageWt.locator('.pw-tab').filter({ hasText: '文件' }).first().click()
  await pageWt.waitForTimeout(300)
  assert(
    '#62：未绑定项目的工具面空态给两键（选择目录 / 在对话中打开）',
    (await pageWt.locator('.pw-pane .empty-state').count()) === 1 &&
      (await pageWt.locator('.pw-empty-bind').count()) === 1 &&
      (await pageWt.locator('.pw-empty-chat').count()) === 1,
    `empty=${await pageWt.locator('.pw-pane .empty-state').count()}`,
  )
  assert(
    '#62：未绑定时头部无路径胶囊、无并行工作区键（app.path 分支为假）',
    (await pageWt.locator('.pw-chip-path').count()) === 0 &&
      (await pageWt.locator('.pw-open-wt').count()) === 0,
  )
  // 空态键就是真出口：点「选择目录」走同一条 bindDirectory 链，头部随之翻态。
  await pageWt.locator('.pw-empty-bind').click()
  await pageWt.waitForTimeout(700)
  const wtBound = await pageWt.evaluate(() => window.__PI_STUB__.bound)
  assert(
    '#62：空态「选择目录」拉起选择器并落库（与头部胶囊同一条链）',
    Boolean(wtBound && wtBound.id === 'p-flow-a' && wtBound.path === '/tmp/flow-demo-repo'),
    JSON.stringify(wtBound),
  )
  assert(
    '#62：绑定后空态退场、路径胶囊与并行工作区键上场（头部翻态）',
    (await pageWt.locator('.pw-pane .empty-state').count()) === 0 &&
      (await pageWt.locator('.pw-chip-path').count()) === 1 &&
      (await pageWt.locator('.pw-open-wt').count()) === 1,
  )
  assert(
    '#62：绑定成功回显落进页面（不静默）',
    (await pageWt.locator('.pw-ok').innerText()).includes('/tmp/flow-demo-repo'),
    await pageWt.locator('.pw-ok').innerText().catch(() => 'missing'),
  )
  await pageWt.screenshot({ path: path.join(OUT, '33f-project-unbound-empty.png') })
  await pageWt.close()

  // 内嵌工作树面板：tab 切换后应真渲染面板。
  // B4：对话页的复制品裁掉后，舰队/冲突预测/卡片全数收进这里——原抽屉段断言迁居于此。
  await page2.locator('.pw-tab').filter({ hasText: '并行工作区' }).first().click()
  await page2.waitForTimeout(400)
  assert(
    '项目详情页：并行工作区 tab 内嵌工作树面板',
    (await page2.locator('.pw-body .wtp').count()) === 1,
    `wtp=${await page2.locator('.pw-body .wtp').count()}`,
  )
  const wtPane = page2.locator('.pw-body .wtp').first()
  const wtPaneText = (await wtPane.innerText().catch(() => '')).replace(/\s+/g, ' ')
  const wtBranchInput = wtPane.locator('input[placeholder*="新分支名"]')
  assert(
    'B4：面板含分支创建入口与并行舰队',
    (await wtBranchInput.count()) >= 1 && wtPaneText.includes('并行舰队'),
    `input=${await wtBranchInput.count()} text=${wtPaneText.slice(0, 80)}`,
  )
  assert(
    'B4：卡片渲染出分支、状态徽章与端口',
    wtPaneText.includes('main') && wtPaneText.includes('feat/pi-kernel') && wtPaneText.includes('端口'),
    wtPaneText.slice(0, 160),
  )
  // 舰队看板：wt_fleet_list 桩回放一条 done/failed 的舰队，看板卡必须出现。
  assert(
    'B4：舰队看板渲染 lane 状态',
    wtPaneText.includes('舰队看板') && wtPaneText.includes('给轨迹面板补空态') && wtPaneText.includes('task-1'),
    wtPaneText.slice(0, 240),
  )
  // 冲突预测：wt_conflicts 桩给一对 high + 一对 medium，横幅必须亮灯。
  assert(
    'B4：冲突预测横幅显示行相撞与同文件',
    wtPaneText.includes('冲突预测') && wtPaneText.includes('行相撞') && wtPaneText.includes('同文件'),
    wtPaneText.slice(0, 300),
  )
  // 「在此对话」禁用判据：props.cwd === w.path —— 嵌入态 cwd=app.path=/tmp/flow-demo-repo，
  // 两个桩分支的 path 都不等于它，两张卡的按钮都应可点。
  const enterBtns = wtPane.locator('.wtp-card', { hasText: 'feat/pi-kernel' }).locator('button', { hasText: '在此对话' })
  assert(
    'B4：非当前目录的卡片「在此对话」可点',
    (await enterBtns.count()) === 1 && !(await enterBtns.first().isDisabled()),
    `count=${await enterBtns.count()}`,
  )
  await page2.screenshot({ path: path.join(OUT, '33d-project-worktree.png') })

  // 计划项细修：筛选条 + 就地编辑（种子已在进页前灌好）。
  await page2.locator('.pw-tab').filter({ hasText: '计划项' }).first().click()
  await page2.waitForTimeout(350)
  const wiRows = page2.locator('.pw-body .pw-list .pw-row')
  assert(
    '计划项：种子数据渲染出两行',
    (await wiRows.count()) === 2,
    `rows=${await wiRows.count()}`,
  )
  assert('计划项：筛选条渲染', (await page2.locator('.pw-filterbar').count()) === 1, '')
  await page2.locator('.pw-filterbar .app-select .trigger').first().click()
  await page2.waitForTimeout(150)
  await page2.locator('.app-select .menu .opt').filter({ hasText: '进行中' }).first().click()
  await page2.waitForTimeout(250)
  assert(
    '计划项：按状态筛选只剩一行',
    (await wiRows.count()) === 1 && (await page2.locator('.pw-filterbar').innerText()).includes('1 / 2'),
    `rows=${await wiRows.count()} bar="${(await page2.locator('.pw-filterbar').innerText()).replace(/\s+/g, ' ')}"`,
  )
  // 复位到「全部」再编辑（筛选是视图态，不该影响编辑链路）。
  await page2.locator('.pw-filterbar .app-select .trigger').first().click()
  await page2.waitForTimeout(150)
  await page2.locator('.app-select .menu .opt').filter({ hasText: '全部' }).first().click()
  await page2.waitForTimeout(200)
  await page2.locator('.pw-row-main').filter({ hasText: '补轨迹面板空态' }).first().click()
  await page2.waitForTimeout(250)
  const editFields = await page2.locator('.modal-panel .pw-edit-field').count()
  assert('计划项：点行弹出就地编辑（5 个字段）', editFields === 5, `fields=${editFields}`)
  const titleInput = page2.locator('.modal-panel .pw-edit-field').first().locator('.app-input')
  await titleInput.fill('补轨迹面板空态（已修订）')
  await page2.locator('.modal-panel .modal-footer .pw-primary').click()
  await page2.waitForTimeout(400)
  const wiUpdate = await page2.evaluate(() =>
    window.__PI_STUB__.argCalls.filter((c) => c.cmd === 'project_update_work_item'),
  )
  assert(
    '计划项：保存走乐观锁修订下发',
    wiUpdate.length === 1 &&
      JSON.stringify(wiUpdate[0].args.patch?.tags) === '["ui"]' &&
      wiUpdate[0].args.expected_revision === 'r-seed-1',
    JSON.stringify(wiUpdate),
  )
  assert(
    '计划项：编辑后列表回显新标题',
    (await page2.locator('.pw-row-main strong').filter({ hasText: '（已修订）' }).count()) === 1,
    '',
  )
  await page2.screenshot({ path: path.join(OUT, '33d-project-workitems.png') })

  await page2.locator('.pw-tab').filter({ hasText: '文件' }).first().click()
  await page2.waitForTimeout(350)
  assert(
    '项目详情页：文件面渲染出文件树 + 编辑面板',
    (await page2.locator('.fws-tree').count()) === 1 && (await page2.locator('.fedit').count()) === 1,
    '',
  )
  await page2.screenshot({ path: path.join(OUT, '34-project-files.png') })
  const pwInset = await page2.evaluate(() => {
    const x = (sel) => {
      const el = document.querySelector(sel)
      return el ? Math.round(el.getBoundingClientRect().x) : null
    }
    return { tabs: x('.pw-tabs'), body: x('.pw.tool .pw-body') }
  })
  assert(
    '精细化：工具页签与内容区左缘对齐',
    pwInset.tabs !== null && Math.abs(pwInset.tabs - pwInset.body) <= 1,
    JSON.stringify(pwInset),
  )
  await page2.locator('.pw-tab').filter({ hasText: '终端' }).first().click()
  await page2.waitForTimeout(350)
  assert('项目详情页：终端面渲染', (await page2.locator('.pw-body .term').count()) === 1, '')
  await page2.locator('.pw-tab').filter({ hasText: '浏览器' }).first().click()
  await page2.waitForTimeout(350)
  assert('项目详情页：浏览器面渲染', (await page2.locator('.pw-body .agent-browser').count()) === 1, '')
  await page2.screenshot({ path: path.join(OUT, '35-project-browser.png') })

  // B4 深链消亡：「并行工作区」按钮改切本页 tab（面板就在本页），不再跳对话页。
  await page2.locator('.pw-tab').filter({ hasText: '配置' }).first().click()
  await page2.waitForTimeout(250)
  await page2.locator('.pw-open-wt').click()
  await page2.waitForTimeout(400)
  assert(
    'B4：「并行工作区」按钮切本页 worktree 页签',
    page2.url().includes('/projects/') &&
      (await page2.locator('.pw-tab.on').innerText()).includes('并行工作区') &&
      (await page2.locator('.pw-body .wtp').count()) === 1,
    page2.url(),
  )
  // 交接链：面板「在此对话」→ pendingWorktree → 对话页换内核工作目录。
  // 切入后 cwd=worktree 路径、消息只剩系统标记 —— 会话态在场，
  // 下面的 remount 锁（活动项目不变 → 工作目录保持）因此仍然成立。
  await page2.locator('.pw-body .wtp .wtp-card', { hasText: 'feat/pi-kernel' })
    .locator('button', { hasText: '在此对话' })
    .first()
    .click()
  await page2.waitForTimeout(900)
  assert(
    'B4：「在此对话」经交接位落到对话页',
    page2.url().includes('/chat') && (await page2.locator('.chat-controls').count()) === 1,
    page2.url(),
  )
  const afterEnter = await page2.evaluate(() => window.__PI_STUB__.argCalls)
  const piStarts = afterEnter.filter((c) => c.cmd === 'pi_start')
  assert(
    'B4：切入后重启内核且末次带 worktree 路径',
    piStarts.length > 0 && String(piStarts[piStarts.length - 1]?.args?.cwd ?? '').includes('feat-pi-kernel'),
    JSON.stringify(piStarts.slice(-2)),
  )
  assert(
    'B4：系统标记「会话已切入 worktree」进消息流',
    (await page2.locator('.msgs').innerText()).includes('会话已切入 worktree'),
    '',
  )
  assert(
    'B4：切入后抽屉自动收起（对话区让位新工作区）',
    (await page2.locator('.trace-drawer.open').count()) === 0,
  )
  await page2.screenshot({ path: path.join(OUT, '33e-worktree-handoff.png') })
  // ⋯ 菜单跳转锁（会话态顶栏在场）：点「连接器」→ 能力中心落连接器页签。
  await page2.locator('.ct-more').click()
  await page2.waitForTimeout(200)
  await page2.locator('.ctx-menu .ctx-menu-item').nth(1).click()
  await page2.waitForTimeout(600)
  assert(
    'B4：⋯「连接器」跳能力中心且落连接器页签',
    page2.url().includes('/capabilities') &&
      page2.url().includes('tab=connector') &&
      (await page2.locator('.market-tab.active').innerText()).includes('连接器') &&
      (await page2.locator('.connector-shell').count()) === 1,
    page2.url(),
  )
  // ⋯ 菜单「并行工作区」跳项目工作台且 query.tab 落位（ProjectWorkspace 消费深链）。
  // hash 切回 /chat 会重挂 ChatView → hero 态（无顶栏），hero 发一条建立会话态。
  await page2.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await page2.waitForTimeout(600)
  await page2.locator('.hero-input-wrap .app-textarea').first().click()
  await page2.keyboard.type('建立会话态给顶栏')
  await page2.locator('.hero-send').click()
  await page2.waitForTimeout(650)
  await page2.locator('.ct-more').click()
  await page2.waitForTimeout(200)
  await page2.locator('.ctx-menu .ctx-menu-item').nth(2).click()
  await page2.waitForTimeout(700)
  assert(
    'B4：⋯「并行工作区」跳项目工作台且 worktree 页签落位',
    page2.url().includes('/projects/') &&
      page2.url().includes('tab=worktree') &&
      (await page2.locator('.pw-tab.on').innerText()).includes('并行工作区') &&
      (await page2.locator('.pw-body .wtp').count()) === 1,
    page2.url(),
  )

  // 从项目页回对话页：ChatView 会重新挂载，但共享的活动项目**没变**
  // （ref 不变 → watcher 不触发），工作目录必须靠自己补同步。
  await page2.goto(`http://localhost:${PORT}/#/projects/p-flow-b`, { waitUntil: 'load' })
  await page2.waitForTimeout(700)
  await page2.locator('.pw-open-chat').click()
  await page2.waitForTimeout(700)
  const labelAfterRemount = (await pickerLabel(page2)).trim()
  assert(
    '全流程：从项目页返回对话页后工作目录仍然保持',
    labelAfterRemount.includes('pi-workbench'),
    `label="${labelAfterRemount}"`,
  )

  // 「新会话」必须真的回到落地页：消息与流式状态都在 ChatView 实例里，
  // 同路由 push 不会重挂载 —— 换了 key 之后才清得掉。
  await page2.locator('.hero-input-wrap .app-textarea').first().click()
  await page2.keyboard.type('再来一轮')
  await page2.locator('.hero-send').click()
  await page2.waitForTimeout(650)
  const beforeNewChat = await page2.locator('.chat-hero').count()
  await page2.locator('.sidebar .sb-new').click()
  await page2.waitForTimeout(650)
  const afterNewChat = await page2.locator('.chat-hero').count()
  assert(
    '全流程：「新会话」回到落地页',
    beforeNewChat === 0 && afterNewChat === 1,
    `${beforeNewChat} → ${afterNewChat}`,
  )

  // ── 9b. 已有功能「真渲染」验证：证明 UI 接到的是真实 IPC 形状而非空壳 ──
  // 这一步直接回应「是不是只加了壳子没干活」——桩返回真实清单，断言视图真的渲染出内容。
  await page2.goto(`http://localhost:${PORT}/#/plugins`, { waitUntil: 'load' })
  await page2.waitForTimeout(600)
  const pluginRows = await page2.locator('.market-row').count()
  assert('插件市场：渲染出真实扩展行（非空壳）', pluginRows >= 3, `rows=${pluginRows}`)
  // 页头走全局 page-head 基座——标题在上、副标题独立一行在下，右侧入口带；
  // 列表首行必须抬进首屏（top < 400）。自造横幅 .community-banner/.community-hero
  // 与计数胶囊 .cb-count 禁用。
  const bannerGeo = await page2.evaluate(() => {
    const head = document.querySelector('.page-head')
    const h1 = document.querySelector('.page-head .page-title')
    const sub = document.querySelector('.page-head .page-sub')
    const acts = document.querySelector('.page-head .page-actions')
    const row = document.querySelector('.market-row')
    if (!head || !h1 || !sub || !acts || !row) return null
    const a = h1.getBoundingClientRect()
    const b = sub.getBoundingClientRect()
    const c = acts.getBoundingClientRect()
    return {
      subBelowTitle: b.top >= a.bottom - 1,
      subLeftAligned: Math.abs(b.left - a.left) <= 1,
      actionsRightOfSub: c.left > b.right,
      // page-head 基座是 align-items: flex-end——入口底缘与副标题底缘对齐。
      actionsBottomAligned: Math.abs(c.bottom - b.bottom) <= 4,
      rowTop: row.getBoundingClientRect().top,
      deadBanner:
        document.querySelectorAll('.community-banner, .community-hero, .cb-count').length,
    }
  })
  assert(
    '#plug：页头两带制（标题+独立副标题+右侧入口）且列表上移首屏',
    !!bannerGeo &&
      bannerGeo.subBelowTitle &&
      bannerGeo.subLeftAligned &&
      bannerGeo.actionsRightOfSub &&
      bannerGeo.actionsBottomAligned &&
      bannerGeo.rowTop < 400 &&
      bannerGeo.deadBanner === 0,
    JSON.stringify(bannerGeo),
  )
  // 一带制：页签/搜索/筛选/刷新同排，批量运维键收进「高级」页签。
  // 同排判据 = 纵中心重合（各件高度不同，顶差是高度差的副产品）。
  const tabbarGeo = await page2.evaluate(() => {
    const bar = document.querySelector('.market-tabbar')
    if (!bar) return null
    const parts = ['.market-tabs', '.market-search', '.market-tags', '.tab-refresh']
      .map((s) => document.querySelector(s))
      .filter(Boolean)
    const tops = parts.map((el) => {
      const r = el.getBoundingClientRect()
      return (r.top + r.bottom) / 2
    })
    return {
      count: parts.length,
      spread: Math.max(...tops) - Math.min(...tops),
      deadToolbar: document.querySelectorAll('.market-toolbar, .market-tools').length,
    }
  })
  assert(
    '#plug：页签带一带制（四件同排，中心差 ≤ 6px）',
    !!tabbarGeo && tabbarGeo.count === 4 && tabbarGeo.spread <= 6 && tabbarGeo.deadToolbar === 0,
    JSON.stringify(tabbarGeo),
  )
  const pluginLook = await page2.evaluate(async () => {
    const row = document.querySelector('.market-row')
    const list = document.querySelector('.market-list:not(.sk-list)')
    // 浮条引擎真机锁：喂一个必然溢出的探针容器，MutationObserver 必须自动登记
    // 并挂上浮条；滚动事件必须让浮条显形且位移。业务数据多少不影响此锁。
    const probe = document.createElement('div')
    probe.style.cssText = 'position:fixed;left:-9999px;top:0;width:200px;height:120px;overflow-y:auto;'
    probe.innerHTML = '<div style="height:600px"></div>'
    document.body.appendChild(probe)
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    probe.scrollTop = 100
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    const bars = [...document.querySelectorAll('.pi-osb')]
    const vis = bars.find((b) => b.classList.contains('on'))
    const look = {
      radius: row ? parseFloat(getComputedStyle(row).borderTopLeftRadius) : 0,
      shadow: row ? getComputedStyle(row).boxShadow : 'none',
      gap: list ? parseFloat(getComputedStyle(list).rowGap) : 0,
      nativeHidden: getComputedStyle(document.body).scrollbarWidth === 'none',
      osbCount: bars.length,
      osbW: vis ? parseFloat(getComputedStyle(vis).width) : 0,
      osbMoved: vis ? parseFloat(vis.style.top) > 0 : false,
    }
    probe.remove()
    return look
  })
  assert(
    '精细化：插件行是独立卡片；原生条隐藏、DOM 浮条引擎自动接管（5px 且随滚动位移）',
    pluginLook.radius >= 8 &&
      pluginLook.shadow !== 'none' &&
      pluginLook.gap > 0 &&
      pluginLook.nativeHidden &&
      pluginLook.osbCount >= 1 &&
      pluginLook.osbW === 5 &&
      pluginLook.osbMoved,
    JSON.stringify(pluginLook),
  )
  // 行面状态词常驻（.st 贴在标题行右缘），次级动作收进 ⋯ 菜单。
  // 逐行判据：可更新包行带两枚 .st（scope + warn），所以按行核而不是全局计数相等。
  const rowChrome = await page2.evaluate(() =>
    [...document.querySelectorAll('.market-row')].map((r) => ({
      st: r.querySelectorAll('.row-title .st').length,
      more: r.querySelectorAll('.row-more').length,
    })),
  )
  assert(
    '插件市场：每行状态词常驻且恰好一枚 ⋯ 键',
    rowChrome.length >= 3 && rowChrome.every((c) => c.st >= 1 && c.more === 1),
    JSON.stringify(rowChrome),
  )
  await page2.screenshot({ path: path.join(OUT, '39-plugins-real.png') })

  // #78 扩展管理开关：加载层（物理搬运）/ 工具层（defaultTools）/ 卸载三层各自可点，
  // 内置扩展只读、URL 装的能删——桩维护同一份内存状态，断言 UI 真收敛。
  // 工具层开关与卸载收进行卡「⋯」菜单，判据先开菜单再点菜单项。
  const pExt = (name) => page2.locator('.market-row').filter({ hasText: name })
  async function openRowMenuFor(name) {
    await pExt(name).locator('.row-more').click()
    await page2.waitForTimeout(200)
    return page2.locator('.ctx-menu')
  }
  const builtinMenu = await openRowMenuFor('长期记忆')
  assert(
    '#78：内置扩展 ⋯ 菜单内卸载项禁用',
    (await builtinMenu.locator('.ctx-menu-item').filter({ hasText: '卸载' }).first().isDisabled()),
    'builtin uninstall disabled',
  )
  await page2.keyboard.press('Escape')
  await page2.waitForTimeout(150)
  const urlMenu = await openRowMenuFor('链接安装的扩展')
  assert(
    '#78：外装扩展 ⋯ 菜单内卸载项可用',
    !(await urlMenu.locator('.ctx-menu-item').filter({ hasText: '卸载' }).first().isDisabled()),
    'installed uninstall enabled',
  )
  await page2.keyboard.press('Escape')
  await page2.waitForTimeout(150)
  await pExt('浏览器会话').locator('.row-load').click()
  await page2.waitForTimeout(250)
  const extToggles = await page2.evaluate(() => window.__PI_STUB__.extToggles ?? [])
  assert(
    '#78：加载开关调 extensions_set_enabled 且 UI 收敛为「加载」',
    extToggles.some((x) => x.id === 'agent-browser-session.ts' && x.enabled === false) &&
      (await pExt('浏览器会话').locator('.row-load').innerText()).includes('加载') &&
      // 状态词常驻标题行——已停用 = .st.dim（灰，中性态非行动）。
      (await pExt('浏览器会话').locator('.row-title .st.dim').count()) === 1 &&
      (await pExt('浏览器会话').count()) === 1,
    JSON.stringify(extToggles),
  )
  const urlMenu2 = await openRowMenuFor('链接安装的扩展')
  await urlMenu2.locator('.ctx-menu-item').filter({ hasText: '卸载' }).first().click()
  await page2.waitForTimeout(250)
  const extRemoved = await page2.evaluate(() => window.__PI_STUB__.extRemoved ?? [])
  assert(
    '#78：卸载调 extensions_remove 且该行从清单消失',
    extRemoved.includes('from-url.ts') && (await pExt('链接安装的扩展').count()) === 0,
    JSON.stringify(extRemoved),
  )
  // 批量运维键收进「高级」页签，一行一动作。
  await page2.locator('.market-tab').filter({ hasText: '高级' }).click()
  await page2.waitForTimeout(250)
  const allOffBtn = page2.locator('.adv-ops .adv-row').filter({ hasText: '批量加载开关' }).locator('.app-btn')
  assert('#78：高级页签「全部停用」动作行存在', (await allOffBtn.count()) === 1, `btn=${await allOffBtn.count()}`)
  await allOffBtn.click()
  await page2.waitForTimeout(300)
  const toggledAll = await page2.evaluate(() => window.__PI_STUB__.extToggles ?? [])
  assert(
    '#78：一键全关下发每条扩展的停用调用',
    toggledAll.filter((x) => x.enabled === false).length >= 2,
    JSON.stringify(toggledAll.slice(-4)),
  )
  await page2.screenshot({ path: path.join(OUT, '39b-plugins-switches.png') })

  // #96 DSH 融入：可更新数量落在「高级」页签动作带，添加入口落页头右侧。
  await page2.goto(`http://localhost:${PORT}/#/plugins`, { waitUntil: 'load' })
  await page2.waitForTimeout(600)
  await page2.locator('.market-tab').filter({ hasText: '高级' }).click()
  await page2.waitForTimeout(250)
  const updRow = page2.locator('.adv-ops .adv-row').filter({ hasText: 'Pi 托管包更新' })
  assert(
    '#96：高级页签更新行动作带显示可更新数量（桩 1 项）',
    (await updRow.count()) === 1 && (await updRow.innerText()).includes('1 个插件可更新'),
    await updRow.innerText().catch(() => '-'),
  )
  await page2.locator('.market-tab').filter({ hasText: '发现' }).click()
  await page2.waitForTimeout(250)
  assert(
    '#96：托管包行渲染（桩 2 项，源+落盘路径来自 pi list 形状）',
    (await page2.locator('.pkg-list .pkg-row').count()) === 2 &&
      (await page2.locator('.pkg-row').filter({ hasText: 'npm:pi-web-access' }).count()) === 1,
    `rows=${await page2.locator('.pkg-row').count()}`,
  )
  assert(
    '#96：可更新行带「更新」按钮与版本对比',
    (await page2.locator('.pkg-row').filter({ hasText: 'npm:pi-web-access' }).locator('.row-load').count()) === 1 &&
      (await page2.locator('.pkg-row').filter({ hasText: '0.47.0 → 最新 0.48.0' }).count()) === 1,
    'update button + current→latest line',
  )
  // 添加插件弹窗：入口在页头右侧带；任意源输入 + 安装模式 + 引导折叠 + 可信警告条。
  await page2.locator('.page-head .page-actions .hero-link').first().click()
  await page2.waitForTimeout(300)
  assert(
    '#96：弹窗含源输入/模式选择/警告条',
    (await page2.locator('.modal-panel .add-source').count()) === 1 &&
      (await page2.locator('.modal-panel .add-mode').count()) === 1 &&
      (await page2.locator('.modal-panel .trust-bar').count()) === 1,
    'input/mode/trust present',
  )
  await page2.locator('.modal-panel .guide-toggle').click()
  await page2.waitForTimeout(150)
  assert(
    '#96：「插件安装引导和示例」折叠展开出三种源示例',
    (await page2.locator('.modal-panel .guide-body p').count()) === 3,
    `lines=${await page2.locator('.modal-panel .guide-body p').count()}`,
  )
  await page2.locator('.modal-panel .add-source').fill('some-community-ext')
  await page2.locator('.modal-panel .add-submit').click()
  await page2.waitForTimeout(400)
  const pkgInstalls = await page2.evaluate(() => window.__PI_STUB__.pkgInstalls ?? [])
  assert(
    '#96：安装透传 pi_pkg_install 且新包行进清单',
    pkgInstalls.includes('some-community-ext') &&
      (await page2.locator('.pkg-row').filter({ hasText: 'some-community-ext' }).count()) === 1,
    JSON.stringify(pkgInstalls),
  )
  // 单包更新透传：点 web-access 的更新键 → pi_pkg_update_one。
  await page2.locator('.pkg-row').filter({ hasText: 'npm:pi-web-access' }).locator('.row-load').click()
  await page2.waitForTimeout(400)
  const pkgUpdates = await page2.evaluate(() => window.__PI_STUB__.pkgUpdates ?? [])
  assert(
    '#96：行内更新透传 pi_pkg_update_one <source>',
    pkgUpdates.includes('npm:pi-web-access'),
    JSON.stringify(pkgUpdates),
  )
  await page2.screenshot({ path: path.join(OUT, '39d-plugins-pkgflow.png') })

  // #101 生态四卡：真实 npm 包，一键 `npm:<pkg>` 透传；已装的显示「已安装」。
  await page2.goto(`http://localhost:${PORT}/#/plugins`, { waitUntil: 'load' })
  await page2.waitForTimeout(600)
  const ecoCards = page2.locator('.eco-card')
  assert(
    '#101：发现 tab 渲染四张生态卡',
    (await ecoCards.count()) === 4 &&
      (await ecoCards.filter({ hasText: 'pi-web-access' }).count()) === 1 &&
      (await ecoCards.filter({ hasText: 'pi-mcp-adapter' }).count()) === 1,
    `cards=${await ecoCards.count()}`,
  )
  assert(
    '#101：已装生态包卡片按钮显示「已安装」且禁用',
    (await ecoCards.filter({ hasText: 'pi-web-access' }).locator('.eco-install').innerText()).includes('已安装') &&
      (await ecoCards.filter({ hasText: 'pi-web-access' }).locator('.eco-install').isDisabled()),
    await ecoCards.filter({ hasText: 'pi-web-access' }).locator('.eco-install').innerText(),
  )
  await ecoCards.filter({ hasText: 'pi-plan-mode' }).locator('.eco-install').click()
  await page2.waitForTimeout(400)
  const ecoInstalls = await page2.evaluate(() => window.__PI_STUB__.pkgInstalls ?? [])
  assert(
    '#101：一键安装走 npm: 前缀透传',
    ecoInstalls.includes('npm:pi-plan-mode') &&
      (await page2.locator('.pkg-row').filter({ hasText: 'npm:pi-plan-mode' }).count()) === 1,
    JSON.stringify(ecoInstalls.slice(-3)),
  )
  await page2.screenshot({ path: path.join(OUT, '39e-plugins-eco.png') })

  // 生态卡重排（2026-11-25 用户「太空、层级散」）：VS Code Marketplace 形态——
  // 图标块 + 名称/源一行、说明钳制、能力点 chips、底栏按钮钉卡底。
  // 几何闸门：同排卡等高、安装键底边对齐（按钮不再悬空）。
  const ecoGeo = await page2.evaluate(() => {
    const cards = [...document.querySelectorAll('.eco-card')]
    if (!cards.length) return null
    const hs = cards.map((c) => Math.round(c.getBoundingClientRect().height))
    const btns = cards.map((c) => c.querySelector('.eco-install')?.getBoundingClientRect())
    const tops = cards.map((c) => Math.round(c.getBoundingClientRect().top))
    const bottoms = btns.filter(Boolean).map((b) => Math.round(b.bottom))
    const spread = (a) => Math.max(...a) - Math.min(...a)
    return {
      n: cards.length,
      hSpread: spread(hs),
      rowGroups: [...new Set(tops)].length,
      btnAlignPerRow: [...new Set(tops)].every((top) => {
        const bs = cards
          .filter((c) => Math.round(c.getBoundingClientRect().top) === top)
          .map((c) => Math.round(c.querySelector('.eco-install').getBoundingClientRect().bottom))
        return Math.max(...bs) - Math.min(...bs) <= 2
      }),
      hasIcon: !!cards[0].querySelector('.eco-ic'),
      hasFeats: cards.every((c) => c.querySelectorAll('.eco-feat').length > 0),
      footBorder: getComputedStyle(cards[0].querySelector('.eco-foot')).borderTopWidth !== '0px',
    }
  })
  assert(
    '生态卡：同排等高、安装键底边对齐、图标/能力点/底栏分隔线在位',
    ecoGeo && ecoGeo.n === 4 && ecoGeo.hSpread <= 2 && ecoGeo.btnAlignPerRow &&
      ecoGeo.hasIcon && ecoGeo.hasFeats && ecoGeo.footBorder,
    JSON.stringify(ecoGeo),
  )

  // #77 M5 推荐源：扩展在 agent_before_settle 写 custom entry，桥转 entry_appended，
  // 前端 composer 上方出三条 chip；填入不自动发、换一批轮转、关闭隐藏。
  await page2.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await page2.waitForFunction(() => (window.__PI_STUB__?.listeners?.['pi://event'] ?? []).length > 0, null, { timeout: 5000 }).catch(() => {})
  // 首页无会话态 composer：先发一条进会话（hero-send 走 stub 桩自动选目录）。
  await page2.locator('.hero-input-wrap .app-textarea').first().click()
  await page2.keyboard.type('开个会话')
  await page2.locator('.hero-send').click()
  await page2.waitForTimeout(700)
  await page2.evaluate(() => window.__PI_STUB__.emitPi({
    type: 'entry_appended',
    entry: { type: 'custom', customType: 'pi_suggest', data: { suggestions: ['接着做甲', '给甲补测试', '换个角度查甲'] } },
  }))
  await page2.waitForTimeout(250)
  const sChips = page2.locator('.suggest-chip')
  assert('#77：entry_appended 产出三条推荐 chip', (await sChips.count()) === 3, `chips=${await sChips.count()}`)
  assert('#77：推荐 chip 显示真实文本', (await sChips.first().innerText()).includes('接着做甲'), await sChips.first().innerText())
  // #41 药丸形态（用户参考截图）：宽度按文本收缩、全圆角、无撑满；
  // 长文本仍不许截断（旧整行卡的「不截断」纪律原样保留）。
  const suggestCard = await page2.evaluate(() => {
    const el = document.querySelector('.suggest-chip')
    const panel = document.querySelector('.suggest-chips')
    if (!el || !panel) return null
    const cs = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    const p = panel.getBoundingClientRect()
    return {
      whiteSpace: cs.whiteSpace,
      textOverflow: cs.textOverflow,
      scrollW: el.scrollWidth,
      clientW: el.clientWidth,
      width: Math.round(r.width),
      panelWidth: Math.round(p.width),
      radius: cs.borderRadius,
      hasArrow: !!el.querySelector('.suggest-arrow'),
    }
  })
  assert(
    '#41：推荐项为药丸（文本宽收缩、全圆角、↗ 尾标）且文本不截断',
    !!suggestCard
      && suggestCard.whiteSpace === 'normal'
      && suggestCard.textOverflow !== 'ellipsis'
      && suggestCard.scrollW <= suggestCard.clientW + 1
      && suggestCard.width < suggestCard.panelWidth - 40,
    JSON.stringify(suggestCard),
  )
  assert(
    '#41：药丸全圆角且带 ↗ 尾标',
    !!suggestCard && parseInt(suggestCard.radius, 10) >= 999 / 2 && suggestCard.hasArrow,
    JSON.stringify(suggestCard),
  )
  // #90：浮层覆盖在输入框上方，不占消息列高度（对齐 workbuddy 遮盖弹窗）。
  const suggestBox = await page2.evaluate(() => {
    const el = document.querySelector('.suggest-chips')
    const box = document.querySelector('.composer .input-wrap')
    if (!el || !box) return null
    const cs = getComputedStyle(el)
    const r = el.getBoundingClientRect()
    const b = box.getBoundingClientRect()
    return { pos: cs.position, z: cs.zIndex, bottom: Math.round(r.bottom), composerTop: Math.round(b.top) }
  })
  assert(
    '#90：推荐 chip 为浮层且覆盖输入框上沿',
    !!suggestBox && suggestBox.pos === 'absolute' && suggestBox.bottom <= suggestBox.composerTop + 8,
    JSON.stringify(suggestBox),
  )
  await sChips.first().click()
  await page2.waitForTimeout(150)
  const draftAfterPick = await page2.locator('.composer textarea').first().inputValue().catch(() => '')
  const sentAfterPick = await page2.evaluate(() => window.__PI_STUB__.lastSent ?? '')
  assert('#77：点 chip 填入草稿且不自动发送', draftAfterPick.includes('接着做甲') && !sentAfterPick.includes('接着做甲'), `draft=${draftAfterPick.slice(0, 40)} sent=${sentAfterPick.slice(0, 40)}`)
  await page2.locator('.suggest-act').first().click()
  await page2.waitForTimeout(150)
  assert('#77：换一批轮转顺序', (await sChips.first().innerText()).includes('给甲补测试'), await sChips.first().innerText())
  await page2.locator('.suggest-act').nth(1).click()
  await page2.waitForTimeout(150)
  assert('#77：关闭推荐后 chip 消失', (await sChips.count()) === 0, `chips=${await sChips.count()}`)
  await page2.screenshot({ path: path.join(OUT, '39c-suggest-chip.png') })

  // #96（2026-11-28 用户图二「横条太丑，去掉还要能拖」）：全局 28px 占位带
  // （DragStrip）下线，拖窗改命中式 useTopDragZone——mac-overlay 带内空白
  // mousedown 直接 startDragging()，零死空间。四条让位判据各下一锁：
  // 带内空白抓窗 / 原生拖拽层（hdr-drag）让位不双刷 / 带内控件归控件 / 带外不抢。
  // 探针强行给 clientY（判据读事件坐标不读几何位置），差值计数免疫历史污染。
  assert('#96：占位拖拽带下线（.drag-strip 恒 0，灰缝根除）', (await page2.locator('.drag-strip').count()) === 0)
  const dragProbe = await page2.evaluate(() => {
    const count = () => (window.__PI_STUB__.calls || []).filter((c) => c === 'plugin:window|start_dragging').length
    document.documentElement.classList.add('mac-overlay')
    const fire = (el, y) => el?.dispatchEvent(new MouseEvent('mousedown', { clientY: y, button: 0, bubbles: true, cancelable: true }))
    const out = {}
    // 断言纪律：被断言行先垫弹药——原生层/控件两个「让位」锁必须有靶子
    // 才不是永真假锁（弹药缺失时下面判据直接判负，不许静默通过）。
    out.ammo = { hdr: !!document.querySelector('.hdr-drag'), ctl: !!document.querySelector('.sb-new') }
    let n = count(); fire(document.body, 10); out.blankIn = count() - n
    n = count(); fire(document.querySelector('.hdr-drag'), 10); out.nativeLayer = out.ammo.hdr ? count() - n : -1
    n = count(); fire(document.querySelector('.sb-new'), 10); out.control = out.ammo.ctl ? count() - n : -1
    n = count(); fire(document.body, 200); out.blankOut = count() - n
    const sidebar = document.querySelector('.sidebar')
    out.select = sidebar ? getComputedStyle(sidebar).userSelect : ''
    document.documentElement.classList.remove('mac-overlay')
    return out
  })
  assert('#96：mac-overlay 带内空白按下 → 抓窗（start_dragging +1）', dragProbe.blankIn === 1, JSON.stringify(dragProbe))
  assert('#96：带内命中原生拖拽层（hdr-drag）JS 让位，不双刷', dragProbe.nativeLayer === 0, JSON.stringify(dragProbe))
  assert('#96：带内控件（侧栏新会话键）点击归控件，不抓窗', dragProbe.control === 0, JSON.stringify(dragProbe))
  assert('#96：带外（y≥28）按下不抢——正文一切照常', dragProbe.blankOut === 0, JSON.stringify(dragProbe))
  assert('#70：侧栏禁文本选中（拖窗手滑不再全选成米色块）', dragProbe.select === 'none', dragProbe.select)
  await page2.locator('.chat-controls .trace-toggle').first().click()
  await page2.waitForTimeout(200)
  const asideBefore = await page2.locator('.chat.aside-open').count()
  assert('#79：过程抽屉可展开', asideBefore === 1, `aside=${asideBefore}`)
  await page2.goto(`http://localhost:${PORT}/#/plugins`, { waitUntil: 'load' })
  await page2.waitForTimeout(400)
  // #96 跨页锁换代：旧「拖拽带仍在」量的是死元素；命中式挂在 App.vue
  // 全局监听，切页不掉——插件页带内空白照样抓窗、占位带恒无。
  const pluginsDrag = await page2.evaluate(() => {
    const count = () => (window.__PI_STUB__.calls || []).filter((c) => c === 'plugin:window|start_dragging').length
    document.documentElement.classList.add('mac-overlay')
    const el = document.querySelector('.app-page') || document.body
    const n = count()
    el.dispatchEvent(new MouseEvent('mousedown', { clientY: 10, button: 0, bubbles: true, cancelable: true }))
    const got = count() - n
    const strip = document.querySelectorAll('.drag-strip').length
    document.documentElement.classList.remove('mac-overlay')
    return { got, strip }
  })
  assert('#96：切到插件页命中带仍生效（全局监听不随路由掉）', pluginsDrag.got === 1 && pluginsDrag.strip === 0, JSON.stringify(pluginsDrag))
  await page2.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await page2.waitForTimeout(500)
  assert('#79：切页再回来过程抽屉保持展开', (await page2.locator('.chat.aside-open').count()) === 1, `aside=${await page2.locator('.chat.aside-open').count()}`)
  // 恢复干净态：抽屉是模块级会话态，不关会挡住后续测试的 composer 点击。
  // td-close 已随抽屉头下线：收起 = 再点当前页签。
  await page2.locator('.ct-tabs .ct-tab.on').first().click().catch(() => {})
  await page2.waitForTimeout(150)

  // #100 → B4 收编：会话树入口从顶栏平级页签收进 ⋯ 菜单「会话分支」（板 ③）。
  // 顶栏只在会话态渲染（hero 落地页没有 chat-controls），先重发一条建立会话态。
  await page2.locator('.hero-input-wrap .app-textarea').first().click()
  await page2.keyboard.type('给会话树留个节点')
  await page2.locator('.hero-send').click()
  await page2.waitForTimeout(650)
  const treeBtnOld = page2.locator('.chat-controls .tree-toggle')
  assert('#100→B4：顶栏「会话树」旧直达键已下线', (await treeBtnOld.count()) === 0)
  await page2.locator('.ct-more').click()
  await page2.waitForTimeout(200)
  await page2.locator('.ctx-menu .ctx-menu-item').first().click()
  await page2.waitForTimeout(500)
  assert(
    '#100→B4：⋯「会话分支」后抽屉展开且落会话树页',
    (await page2.locator('.chat.aside-open').count()) === 1 &&
      (await page2.locator('.trace-drawer .sess').count()) === 1,
    `sess=${await page2.locator('.trace-drawer .sess').count()}`,
  )
  const stRows = page2.locator('.sess .row')
  assert(
    '#100：树渲染桩内 4 节点（带分叉小树）',
    (await stRows.count()) === 4,
    `rows=${await stRows.count()}`,
  )
  // 内核硬约束：fork 只接受 user message——assistant 行的分叉键必须禁用并写明原因。
  const e2 = stRows.filter({ hasText: '回答甲' })
  const e1 = stRows.filter({ hasText: '第一个问题' })
  assert(
    '#100：assistant 行分叉键禁用且提示 user-only 约束',
    (await e2.locator('.fork').isDisabled()) &&
      (await e2.locator('.fork').getAttribute('title')) === 'Pi 内核只允许从用户消息分叉',
    `title=${await e2.locator('.fork').getAttribute('title').catch(() => '-')}`,
  )
  await e1.locator('.fork').click()
  await page2.waitForTimeout(400)
  const forkCalls = await page2.evaluate(() => window.__PI_STUB__.forkCalls ?? [])
  assert('#100：user 行分叉下发 fork <entryId>', forkCalls.includes('e1'), JSON.stringify(forkCalls))
  await page2.screenshot({ path: path.join(OUT, '39f-session-tree-entry.png') })
  // B4 收口：tree 页签态下 ct-tabs 唯一键不带 .on（判据是 activity 段激活），
  // 旧「点 .ct-tab.on 收起」选择器落空。两步制：先点轨迹切段，再点一下收起。
  await page2.locator('.ct-tabs .td-tab').click()
  await page2.waitForTimeout(250)
  await page2.locator('.ct-tabs .td-tab').click()
  await page2.waitForTimeout(250)
  assert('B4：轨迹键两步收起（tree 态也能出抽屉）', (await page2.locator('.chat.aside-open').count()) === 0)

  await page2.goto(`http://localhost:${PORT}/#/library`, { waitUntil: 'load' })
  await page2.waitForTimeout(600)
  const libNodes = await page2.locator('.tree-node').count()
  assert('资料库：目录树渲染出节点（非空壳）', libNodes >= 2, `nodes=${libNodes}`)
  const libTreeText = await page2.locator('.lib-tree').innerText().catch(() => '')
  // 只数节点会被「节点在、内容空」骗过：目录名与文件名必须真的显示出来。
  assert('资料库：目录树显示目录名与文件名', libTreeText.includes('docs') && libTreeText.includes('会议纪要.md'), JSON.stringify(libTreeText.slice(0, 80)))
  const libQuota = await page2.locator('.lib-quota').count()
  assert('资料库：配额卡渲染', libQuota === 1, `quota=${libQuota}`)
  // 字段名对不上时卡片仍在，但字节会显示成 undefined、占用条固定 0%。
  const quotaText = await page2.locator('.lib-quota').innerText().catch(() => '')
  assert('资料库：配额显示真实份数与字节', quotaText.includes('2 份') && quotaText.includes('6.0 KiB') && quotaText.includes('100.00 MiB'), JSON.stringify(quotaText))
  const quotaWidth = await page2.locator('.lib-quota .quota-bar > span').first().evaluate((el) => (el ? el.style.getPropertyValue('--quota-w') : '')).catch(() => '')
  assert('资料库：占用比例按 6144/100MiB 渲染（非 0）', parseFloat(quotaWidth) > 0, `--quota-w=${quotaWidth}`)
  await page2.screenshot({ path: path.join(OUT, '40-library-real.png') })

  // 页头对齐板：搜索 field 落 page-actions（回车切搜索页签并出命中），
  // 目录树底挂「最近」分组 + mint 注记；选中态只加浅底不加色块。
  const libHead = await page2.evaluate(() => {
    const head = document.querySelector('.wd-library .page-head')
    const search = head?.querySelector('.lib-head-search input, input') ?? null
    const recent = document.querySelector('.tree-recent')
    const callout = document.querySelector('.tree-callout')
    const active = document.querySelector('.lib-tree .tree-node.active')
    const cs = callout ? getComputedStyle(callout) : null
    return {
      headBase: !!head,
      searchInHead: !!search,
      recentGroup: !!recent && (recent.querySelectorAll('.tree-node').length ?? 0) >= 1,
      recentText: recent?.innerText ?? '',
      calloutBg: cs?.backgroundColor ?? '',
      calloutText: callout?.textContent ?? '',
      activeBg: active ? getComputedStyle(active).backgroundColor : '',
    }
  })
  assert(
    '资料库：页头走 page-head 基座且搜索 field 在动作带',
    libHead.headBase && libHead.searchInHead,
    JSON.stringify({ h: libHead.headBase, s: libHead.searchInHead }),
  )
  assert(
    '资料库：目录树底「最近」分组渲染（桩 1 条：会议纪要.md）',
    libHead.recentGroup && libHead.recentText.includes('会议纪要.md'),
    JSON.stringify(libHead.recentText.slice(0, 40)),
  )
  assert(
    '资料库：mint 注记吃 accent-soft 底且讲清本地/云端边界',
    libHead.calloutBg !== 'rgba(0, 0, 0, 0)' && libHead.calloutText.includes('云端记忆'),
    JSON.stringify({ bg: libHead.calloutBg, t: libHead.calloutText.slice(0, 30) }),
  )
  // 回车检索：页头 field 提交 → 切搜索页签 → 命中卡出场。
  const headInput = page2.locator('.lib-header .page-actions input').first()
  await headInput.fill('会议')
  await headInput.press('Enter')
  await page2.waitForTimeout(400)
  assert(
    '资料库：页头搜索回车切搜索页签并出命中（桩 1 条）',
    (await page2.locator('.lib-tab.active').innerText()).includes('搜索') &&
      (await page2.locator('.hit-node').count()) === 1,
    `tab=${await page2.locator('.lib-tab.active').innerText().catch(() => '-')}`,
  )
  await page2.locator('.lib-tab').filter({ hasText: '资料库' }).first().click()
  await page2.waitForTimeout(300)

  // #72 资料库空态从「只指路」改成「给动作」：点空态里的新建草稿键要真开弹窗。
  const libEmptyCreate = page2.locator('.lib-preview-empty .preview-empty-create')
  assert('资料库：空态给「新建草稿」动作键', (await libEmptyCreate.count()) === 1, `btn=${await libEmptyCreate.count()}`)
  await libEmptyCreate.click()
  await page2.waitForTimeout(200)
  assert(
    '#72：资料库空态新建草稿键接通既有弹窗',
    (await page2.locator('.modal-panel').count()) === 1 &&
      (await page2.locator('.modal-panel').innerText()).includes('新建草稿'),
    await page2.locator('.modal-panel').innerText().catch(() => 'missing'),
  )
  await page2.locator('.modal-panel .modal-close, .modal-panel [aria-label="关闭"]').first().click().catch(() => {})

  // ── 设计基座 2026-11-27（#61）：资料库记忆升入口 + 双视图 + 行尾 ⋯ ──
  // 五个同级页签里「记忆」是另一层概念——升为轨道末档；文档默认列表、
  // 素材默认网格；预览头八个同权键裁到保存/删除两个 + ⋯ 收六项。
  const libTabs = page2.locator('.lib-tabs .lib-tab')
  assert(
    '#61：页签五档且「记忆」在末档',
    (await libTabs.count()) === 5 &&
      (await libTabs.nth(4).innerText()).includes('记忆'),
    JSON.stringify((await libTabs.allTextContents()).map((s) => s.trim())),
  )
  // 记忆档是真入口不是死链：切过去渲染内嵌记忆视图，且资料库自己的树退场。
  await libTabs.nth(4).click()
  await page2.waitForTimeout(400)
  assert(
    '#61：记忆档落内嵌记忆视图且资料库主体退场',
    (await page2.locator('.lib-memory-shell .memory.embedded').count()) === 1 &&
      (await page2.locator('.lib-body').count()) === 0,
  )
  await libTabs.nth(0).click()
  await page2.waitForTimeout(300)
  // 双视图开关挂在目录头右缘。
  assert(
    '#61：目录头挂列表/网格开关',
    (await page2.locator('.tree-head .tv-btn').count()) === 2 &&
      (await page2.locator('.tree-head .tv-btn.on').count()) === 1,
  )
  // 默认列表：树行在、网格不在。
  assert(
    '#61：默认列表视图（树渲染、网格不渲染）',
    (await page2.locator('.lib-tree .tree-node').count()) >= 2 &&
      (await page2.locator('.lib-grid').count()) === 0,
  )
  // 切网格：扁平资产卡，封面图标 + 行尾 ⋯。
  await page2.locator('.tree-head .tv-btn').nth(1).click()
  await page2.waitForTimeout(300)
  const gridCards = page2.locator('.lib-grid .lib-grid-card')
  assert(
    '#61：网格视图渲染资产卡（2 张、各带封面与 ⋯）',
    (await gridCards.count()) === 2 &&
      (await gridCards.first().locator('.lg-cover').count()) === 1 &&
      (await gridCards.first().locator('.lg-more').count()) === 1,
    `cards=${await gridCards.count()}`,
  )
  // 类型驱动默认视图：素材（docx 草稿）走网格，文档（md）走列表。
  // 先点素材卡——选中即定型，网格保持。
  await gridCards.nth(1).click()
  await page2.waitForTimeout(400)
  assert(
    '#61：选中素材后停留网格（类型驱动默认视图）',
    (await page2.locator('.lib-grid').count()) === 1 &&
      (await page2.locator('.lib-grid-card.active .lg-name').innerText()).includes('需求.doc'),
  )
  // 草稿素材的预览头：草稿胶囊走基座 .st warn，动作只剩保存/删除/⋯ 三件。
  const pvHead = page2.locator('.lib-preview .preview-head')
  assert(
    '#61：预览头胶囊收编基座 .st（草稿 warn）',
    (await pvHead.locator('.preview-flag.st.warn').innerText()).includes('草稿'),
  )
  assert(
    '#61：动作三级分档——行面只剩保存/删除/⋯（旧六个文字键下线）',
    (await pvHead.locator('.preview-actions .app-btn').count()) === 3 &&
      (await pvHead.locator('.preview-more').count()) === 1 &&
      (await pvHead.getByText('重命名').count()) === 0 &&
      (await pvHead.getByText('修订').count()) === 0,
    `btns=${await pvHead.locator('.preview-actions .app-btn').count()}`,
  )
  // 行尾 ⋯ 菜单：六项收纳（重命名/移动/发布/停用/修订/原件），发布项因草稿在场。
  await pvHead.locator('.preview-more').click()
  await page2.waitForTimeout(250)
  const menuItems = page2.locator('.ctx-menu .ctx-menu-item')
  const menuTexts = (await menuItems.allTextContents()).map((s) => s.trim())
  assert(
    '#61：⋯ 菜单六项且含草稿专属「发布」',
    (await page2.locator('.ctx-menu').count()) === 1 &&
      menuTexts.length === 6 &&
      menuTexts.includes('重命名') && menuTexts.includes('移动') &&
      menuTexts.includes('发布') && menuTexts.includes('修订') && menuTexts.includes('原件'),
    JSON.stringify(menuTexts),
  )
  // 菜单项只发意图：点「重命名」拉起既有弹窗，菜单自身收起。
  await menuItems.filter({ hasText: '重命名' }).first().click()
  await page2.waitForTimeout(300)
  assert(
    '#61：菜单动作接通既有弹窗且菜单收口',
    (await page2.locator('.ctx-menu').count()) === 0 &&
      (await page2.locator('.modal-panel').count()) === 1 &&
      (await page2.locator('.modal-header').innerText()).includes('重命名'),
  )
  await page2.locator('.modal-panel .app-btn', { hasText: '取消' }).click()
  await page2.waitForTimeout(200)
  // 类型驱动的另一半：选中文档（md）自动翻回列表视图。
  await page2.locator('.lib-grid-card').nth(0).click()
  await page2.waitForTimeout(400)
  assert(
    '#61：选中文档自动翻回列表视图',
    (await page2.locator('.lib-grid').count()) === 0 &&
      (await page2.locator('.tree-scroll > .tree-list .tree-node.active').innerText()).includes('会议纪要.md'),
  )
  // 板口径：目录选中态只加浅底不加色块——底色中性灰（无紫偏）、字色回主墨。
  // 树底「最近」组同一资产也亮，选择器收在主目录列表（tree-recent 之外）。
  const activeStyle = await page2.locator('.tree-scroll > .tree-list .tree-node.active').evaluate((el) => {
    const cs = getComputedStyle(el)
    const root = getComputedStyle(document.documentElement)
    return { bg: cs.backgroundColor, color: cs.color, text: root.getPropertyValue('--text').trim(), accent: root.getPropertyValue('--accent').trim() }
  })
  const rgbOf = (s) => (s.match(/\d+/g) ?? []).map(Number)
  const [ar, , ab] = rgbOf(activeStyle.bg)
  const hexToRgb = (h) => {
    const m = h.replace('#', '')
    return [parseInt(m.slice(0, 2), 16), parseInt(m.slice(2, 4), 16), parseInt(m.slice(4, 6), 16)]
  }
  const sameColor = (a, b) => a.length === 3 && b.length === 3 && a.every((v, i) => Math.abs(v - b[i]) <= 3)
  assert(
    '#lib：目录选中态中性浅底（底色无紫偏、字色=主墨非 accent）',
    activeStyle.bg !== 'rgba(0, 0, 0, 0)' &&
      Math.abs(ar - ab) <= 8 &&
      sameColor(rgbOf(activeStyle.color), hexToRgb(activeStyle.text)) &&
      !sameColor(rgbOf(activeStyle.color), hexToRgb(activeStyle.accent)),
    JSON.stringify(activeStyle),
  )
  await page2.screenshot({ path: path.join(OUT, '40g-library-61.png') })

  await page2.goto(`http://localhost:${PORT}/#/capabilities?tab=skill`, { waitUntil: 'load' })
  await page2.waitForTimeout(500)
  const skillCards = await page2.locator('.market-card').count()
  assert('能力中心：技能列表渲染', skillCards >= 1, `cards=${skillCards}`)
  await page2.screenshot({ path: path.join(OUT, '41-capabilities-real.png') })

  // ── 9c. 专家中心：提示词可编辑、执行配置只读可查、persona 预览走后端编译 ──
  await page2.goto(`http://localhost:${PORT}/#/capabilities?tab=expert`, { waitUntil: 'load' })
  await page2.waitForTimeout(600)
  // 先塞一份带执行配置的草稿：只读区块要渲染出真值，而不是「未设置」。
  await page2.evaluate(() => {
    window.__PI_STUB__.drafts['code-reviewer'] = {
      definition: {
        name: 'code-reviewer',
        description: '审查改动',
        role: '只读审查，不改代码。',
        methodology: '先看 diff 再看测试',
        boundaries: '不碰生产配置',
        deliverables: '风险清单',
        tags: ['评审'],
        examples: [],
        skill_requirements: [{ name: 'pdf' }],
        allowed_tools: ['read', 'grep'],
        denied_patterns: ['git push'],
        stop_condition: '给出结论即停',
        max_iterations: 12,
        tool_mapping: [{ from: 'external_lint', to: 'bash', decision: 'mapped' }],
        executor: 'claude',
        model: 'sonnet',
        rules: '禁止改测试文件',
        mcp_servers: ['codebase'],
      },
      revision: 2,
      digest: 'c'.repeat(16),
      updated_at: Date.now(),
      source: 'local',
    }
  })
  await page2.locator('.market-tools .app-btn', { hasText: '新建专家' }).first().click()
  await page2.waitForTimeout(300)
  assert('专家创建：弹出新建对话框', (await page2.locator('.modal-backdrop .modal-panel').count()) === 1)
  await page2.locator('.modal-body .app-input').first().fill('code-reviewer')
  await page2.locator('.modal-footer .app-btn', { hasText: '打开编辑器' }).first().click()
  await page2.waitForTimeout(900)

  // 执行配置只读区：有分隔头、没有任何勾选控件（工具门不再是可编辑文本）。
  const roHead = await page2.locator('.ed-readonly-head').count()
  const toolBoxes = await page2.locator('.ed-tools .app-check').count()
  const edChipTexts = (await page2.locator('.ed-chip').allInnerTexts()).map((s) => s.trim())
  assert(
    '专家中心：执行配置只读区存在且无工具勾选',
    roHead === 1 && toolBoxes === 0,
    `head=${roHead} boxes=${toolBoxes}`,
  )
  assert(
    '专家中心：工具门 / 拒绝模式 / MCP / 技能以只读芯片展示',
    edChipTexts.includes('read') && edChipTexts.includes('grep') && edChipTexts.includes('git push') && edChipTexts.includes('codebase') && edChipTexts.includes('pdf'),
    edChipTexts.slice(0, 8).join(','),
  )
  const roPane = (await page2.locator('.ed-col').innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    '专家中心：执行器 / 模型 / 硬规则 / 迭代上限只读可见',
    roPane.includes('claude') && roPane.includes('sonnet') && roPane.includes('禁止改测试文件') && roPane.includes('12'),
    roPane.slice(0, 200),
  )
  // persona 预览来自后端 expert_persona_preview（桩返回编译后的 full，含硬规则段）。
  const personaPre = (await page2.locator('.ed-pre').innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    '专家中心：persona 预览走后端编译（含硬规则段）',
    personaPre.includes('你是「code-reviewer」') && personaPre.includes('## 硬规则'),
    personaPre.slice(0, 120),
  )
  // 提示词字段仍可编辑：改名称 → 保存 → 列表回显。
  await page2.locator('.ed-field .app-input').nth(1).fill('代码评审专家')
  await page2.locator('.ed-head-actions .app-btn', { hasText: '保存草稿' }).first().click()
  await page2.waitForTimeout(800)
  const savedExperts = await page2.evaluate(() => window.__PI_STUB__.experts)
  assert(
    '专家中心：保存草稿并保留只读执行配置的工具数',
    savedExperts.length === 1 && savedExperts[0].tool_count === 2,
    JSON.stringify(savedExperts.map((e) => [e.id, e.tool_count])),
  )
  // 编辑在弹窗里完成：关掉弹窗回到卡片网格，列表页不再有常驻表单。
  await page2.locator('.modal-panel.page .modal-close').first().click()
  await page2.waitForTimeout(400)
  const editModalGone = await page2.locator('.modal-panel.page').count()
  assert('专家编辑：弹窗关闭后列表页无残留表单', editModalGone === 0, `panels=${editModalGone}`)
  const cardCount = await page2.locator('.expert-card').count()
  assert('专家市场：卡片网格渲染（WorkBuddy 式）', cardCount === 1, `cards=${cardCount}`)
  const batchBtn = page2.locator('.market-tools button', { hasText: '批量发布' }).first()
  assert('专家市场：批量发布入口存在', (await batchBtn.count()) === 1)
  assert('专家市场：有草稿时批量发布可点（未勾选默认全选）', await batchBtn.isEnabled())
  const looseGt = await page2.evaluate(() => {
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let n = 0
    while (w.nextNode()) if (w.currentNode.textContent?.trim() === '>') n++
    return n
  })
  assert('模板注释闭合后无裸露 > 文本', looseGt === 0, `loose=${looseGt}`)
  const pickCount = await page2.locator('.expert-card .expert-pick').count()
  assert('专家卡片：勾选框渲染', pickCount === 1, `picks=${pickCount}`)
  // 草稿专家可勾选：批量发布走四步链路，完成后卡片转「已发布」。
  await page2.locator('.expert-card .expert-pick .box').first().click()
  await batchBtn.click()
  await page2.waitForTimeout(250)
  const batchModal = await page2.locator('.modal-panel', { hasText: '批量发布专家' }).count()
  assert('批量发布：确认弹窗列出待发布专家', batchModal === 1, `modals=${batchModal}`)
  await page2.locator('.modal-footer .app-btn', { hasText: '确认批量发布' }).first().click()
  await page2.waitForTimeout(600)
  const batchNotice = (await page2.locator('.bp-notice').innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert('批量发布：汇总成功 1 个', batchNotice.includes('成功 1 个'), batchNotice)
  const publishedAfter = await page2.evaluate(() => window.__PI_STUB__.experts.filter((e) => e.published).length)
  assert('批量发布：草稿转已发布', publishedAfter === 1, `published=${publishedAfter}`)
  await page2.locator('.modal-footer .app-btn', { hasText: '关闭' }).first().click()
  // 发布改了共享桩状态；还原草稿供后续召唤菜单的「未发布禁用」断言使用。
  await page2.evaluate(() => {
    window.__PI_STUB__.experts.forEach((e) => { e.published = false })
  })
  await page2.locator('.market-tools .app-btn', { hasText: '刷新' }).first().click()
  await page2.waitForTimeout(500)
  const cardText = (await page2.locator('.expert-card').first().innerText().catch(() => '')).replace(/\s+/g, ' ')
  // 设计基座 2026-11-27：运行状态收编基座胶囊——innerText 只装短状态词「成功」，
  // 完整语义「最近运行成功」落 title（胶囊只装状态词的基座纪律）。
  const runTag = page2.locator('.expert-card .expert-run').first()
  assert(
    '专家卡片：名称/简介/工具数/来源一眼可见',
    cardText.includes('代码评审专家') && cardText.includes('审查改动') &&
      cardText.includes('2 个工具') && cardText.includes('本地创建'),
    cardText.slice(0, 160),
  )
  assert(
    '专家卡片：运行胶囊短词「成功」+ title 全义（基座 .st ok）',
    (await runTag.innerText()).trim() === '成功' &&
      (await runTag.getAttribute('title')) === '最近运行成功' &&
      (await runTag.evaluate((el) => el.classList.contains('ok') && el.classList.contains('st'))),
    `${await runTag.innerText().catch(() => 'missing')}|${await runTag.getAttribute('title').catch(() => '')}`,
  )
  // 装配闭环：脚部「入队」键在场（点击拉起团队选择弹窗，断言在下一条）。
  assert('#cap：专家卡脚部有入队键', (await page2.locator('.expert-card .expert-join-btn').count()) === 1)
  // 入队全链：点入队 → 弹窗 → 选「前端专家团」→ 加入 → 回执 + 桩内成员追加。
  await page2.locator('.expert-card .expert-join-btn').first().click()
  await page2.waitForSelector('.modal-panel .app-select', { timeout: 4000 })
  assert('#cap：入队弹窗拉起且列出团队名录', (await page2.locator('.modal-panel .app-select .trigger').count()) === 1)
  await page2.locator('.modal-panel .app-select .trigger').click()
  await page2.waitForTimeout(200)
  const optTexts = (await page2.locator('.modal-panel .app-select .menu .opt').allInnerTexts()).map((s) => s.replace(/\s+/g, ' '))
  assert(
    '#cap：选项带成员数 hint（未入队显「N 位成员」）',
    optTexts.some((s) => s.includes('前端专家团') && s.includes('2 位成员')),
    optTexts.join('|'),
  )
  await page2.locator('.modal-panel .app-select .menu .opt').first().click()
  await page2.locator('.modal-footer .app-btn', { hasText: '加入' }).click()
  await page2.waitForFunction(
    () => !!document.querySelector('.expert-list-notice')?.textContent?.includes('已加入'),
    { timeout: 4000 },
  ).catch(() => {})
  const joinNotice = (await page2.locator('.expert-list-notice').innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert('#cap：入队回执「已加入」落列表区', joinNotice.includes('「代码评审专家」已加入「前端专家团」'), joinNotice)
  const joinTeamMembers = await page2.evaluate(
    () => (window.__PI_STUB__.teams ?? []).find((x) => x.id === 'crew-frontend')?.members ?? [],
  )
  assert(
    '#cap：桩内团队成员追加 e:code-reviewer（键形与名录同系）',
    joinTeamMembers.includes('e:code-reviewer'),
    JSON.stringify(joinTeamMembers),
  )
  // 已在队回归：再开弹窗，同队 hint 翻成「已在队」。
  await page2.locator('.expert-card .expert-join-btn').first().click()
  await page2.waitForSelector('.modal-panel .app-select', { timeout: 4000 })
  await page2.locator('.modal-panel .app-select .trigger').click()
  await page2.waitForTimeout(200)
  const optTexts2 = (await page2.locator('.modal-panel .app-select .menu .opt').allInnerTexts()).map((s) => s.replace(/\s+/g, ' '))
  assert('#cap：重复入队 hint 翻「已在队」', optTexts2.some((s) => s.includes('已在队')), optTexts2.join('|'))
  await page2.locator('.modal-panel .modal-close').first().click()
  await page2.waitForTimeout(200)
  // 点「编辑」重新拉起弹窗（用户「要编辑某个专家直接点编辑就好弹窗」）。
  await page2.locator('.expert-card .expert-edit-btn').first().click()
  await page2.waitForTimeout(500)
  const reopen = await page2.locator('.modal-panel.page .ed').count()
  assert('专家卡片：点「编辑」弹窗重开且表单在内', reopen === 1, `ed=${reopen}`)
  await page2.locator('.modal-panel.page .modal-close').first().click()
  await page2.waitForTimeout(300)
  await page2.screenshot({ path: path.join(OUT, '41b-expert-cards.png') })

  // ── 9d. WorkBuddy 缓存一键导入：扫描 → 勾选 → 批量预览 → 导入 + 顺手建团 ──
  await page2.locator('.market-tools .app-btn', { hasText: '导入专家' }).first().click()
  await page2.waitForTimeout(700)
  const packRows = page2.locator('.import-pack-list .import-pack')
  const packCount = await packRows.count()
  assert('导入扫描：缓存清单渲染出包（非空壳）', packCount === 3, `rows=${packCount}`)
  const scanRoot = (await page2.locator('.import-root code').innerText().catch(() => '')).trim()
  assert('导入扫描：显示扫描目录（~ 缩写，回答「路径在哪」）', scanRoot.includes('~/.workbuddy/plugins/cache/experts'), scanRoot)
  const crewRow = (await page2.locator('.import-pack', { hasText: '代码之舟' }).innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert('导入扫描：团队包带「团队」徽标与牵头人', crewRow.includes('团队') && crewRow.includes('牵头'), crewRow)
  const brokenDisabled = await page2.locator('.import-pack.off', { hasText: 'broken-pack' }).count()
  assert('导入扫描：解析失败的包置灰且不可勾', brokenDisabled === 1, `off=${brokenDisabled}`)
  await page2.screenshot({ path: path.join(OUT, '41c-import-scan.png') })
  // 默认全选好包、坏包不勾：预览按钮应带 2 个包
  await page2.locator('.modal-footer .app-btn', { hasText: '预览' }).first().click()
  await page2.waitForTimeout(700)
  const importCards = await page2.locator('.import-card').count()
  assert('导入预览：跨包合并出 3 位专家卡片', importCards === 3, `cards=${importCards}`)
  const teamTag = await page2.locator('.import-card .import-badge.team').count()
  assert('导入预览：团队包成员标注「团队」来源', teamTag === 2, `tags=${teamTag}`)
  // 回归：未映射工具带 suggestion 时前端自动采纳，不该卡住导入按钮（截图「导不进去」真因）。
  const pendingBlock = await page2.locator('.import-pending').count()
  assert('导入预览：有建议的未映射工具自动采纳，无待处理阻塞', pendingBlock === 0, `pendingBlocks=${pendingBlock}`)
  const applyBtn = page2.locator('.modal-footer .app-btn', { hasText: '导入' }).first()
  assert('导入预览：导入按钮可用（不再因建议工具卡死）', await applyBtn.isEnabled())
  const autoMapped = await page2.evaluate(() => {
    const s = window.__PI_STUB__
    const card = document.querySelector('.import-card')
    return { unmapped: s?.scanPackages?.find((p) => p.slug === 'solo-reviewer')?.experts?.[0]?.unmapped_tools?.[0] ?? null }
  })
  assert('导入预览：Read 工具带后端建议 read', autoMapped.unmapped?.suggestion === 'read', JSON.stringify(autoMapped))
  // 无建议的 Grep/Glob：默认「忽略（内核没有）」，不再显示「待决定」逼用户猜。
  const toolRows = await page2.locator('.import-tool-row').allInnerTexts()
  const grepRow = toolRows.find((t) => t.includes('Grep')) ?? ''
  const globRow = toolRows.find((t) => t.includes('Glob')) ?? ''
  assert(
    '导入预览：内核没有的 Grep/Glob 默认标注忽略，无「待决定」',
    grepRow.includes('忽略') && globRow.includes('忽略') &&
      !grepRow.includes('待决定') && !globRow.includes('待决定'),
    `grep=${grepRow.replace(/\s+/g, ' ')} | glob=${globRow.replace(/\s+/g, ' ')}`,
  )
  await page2.screenshot({ path: path.join(OUT, '41d-import-detail.png') })
  await page2.locator('.modal-footer .app-btn', { hasText: '导入' }).first().click()
  await page2.waitForTimeout(900)
  const importedIds = await page2.evaluate(() => window.__PI_STUB__.experts.map((e) => e.id))
  assert(
    '导入落盘：3 位专家进入清单',
    ['code-crew-team-lead', 'code-crew-first-engineer', 'solo-reviewer'].every((id) => importedIds.includes(id)),
    JSON.stringify(importedIds),
  )
  const stubTeams = await page2.evaluate(() => window.__PI_STUB__.teams ?? [])
  const crewTeam = stubTeams.find((tm) => tm.name === '代码之舟')
  assert(
    '导入建团：团队包顺手建团，成员带 e: 前缀且牵头人在册',
    !!crewTeam && crewTeam.members.length === 2 && crewTeam.members.every((m) => m.startsWith('e:')) && crewTeam.lead === 'e:code-crew-team-lead',
    JSON.stringify(crewTeam ?? null),
  )
  const notice = (await page2.locator('.expert-list-notice').innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert('导入回执：专家数与建团结果同条展示', notice.includes('已导入 3 个专家') && notice.includes('代码之舟'), notice)
  const srcTags = await page2.locator('.expert-card .tag-source').allInnerTexts()
  assert('导入专家卡片：来源标「导入」', srcTags.filter((s) => s.trim() === '导入').length === 3, JSON.stringify(srcTags))
  // 回归（截图真因）：团队成员导入后各自有名字，不再整团塌成包名重复一排。
  const cardNames = (await page2.locator('.expert-card .card-name').allInnerTexts()).map((s) => s.trim())
  assert(
    '导入专家卡片：成员名各自独立、无同名堆叠',
    new Set(cardNames).size === cardNames.length && cardNames.includes('团队牵头人') && cardNames.includes('主任工程师'),
    JSON.stringify(cardNames),
  )
  await page2.screenshot({ path: path.join(OUT, '41e-import-done.png') })

  // ── 9e. 首页召唤形态（1:1 WorkBuddy + 菜单）：+ 号收 添加文件/模式/专家/技能/连接器/角色，
  // 专家子菜单 = 搜索 + 头像名册 + 「召唤更多专家」底栏。独立的专家/角色触发器已砍
  // （用户截图病灶「这俩是不是重复」：触发器与 chip 双源展示），选中态只以 chip 呈现。──
  await page2.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await page2.waitForTimeout(700)
  // goto 会重跑桩脚本、把活动项目清空；角色是项目级配置，不先绑目录「角色」行
  // 永远禁用，它的当前值分支就测不到。走侧栏点击（router.push，不重载）。
  await page2.locator('.sidebar .ws-list li').filter({ hasText: 'pi-workbench' }).first().click()
  await page2.waitForTimeout(700)
  const plusBtn = page2.locator('.hero-input-wrap .cpm-trigger')
  assert('首页：+ 召唤菜单挂在输入框工具条', (await plusBtn.count()) === 1, `count=${await plusBtn.count()}`)
  assert('首页：旧独立专家触发器已移除', (await page2.locator('.ep-trigger').count()) === 0)
  assert('首页：旧角色选择器已移除', (await page2.locator('.role-switcher').count()) === 0)
  await plusBtn.click()
  await page2.waitForTimeout(300)
  const cpmRows = page2.locator('.cpm-menu .cpm-row')
  assert('#93：+ 菜单七行能力入口（含引用对话中的文件）', (await cpmRows.count()) === 7, `rows=${await cpmRows.count()}`)
  const rootLabels = (await cpmRows.locator('.cpm-row-label').allInnerTexts()).map((s) => s.trim())
  assert(
    '+ 菜单：行名与 WorkBuddy 对齐',
    ['添加文件', '引用对话中的文件', '模式', '专家', '技能', '连接器', '角色'].every((n) => rootLabels.includes(n)),
    JSON.stringify(rootLabels),
  )
  // 1:1 WorkBuddy 规格：紧凑宽 320 / 六行 × 46 / 图标 18 / 首行浅底 + 三列严格对齐。
  const cpmBox = await page2.locator('.cpm-menu').boundingBox()
  assert(
    '+ 菜单：面板尺寸（320 宽，七行封顶 ≤580 高）',
    !!cpmBox && Math.abs(cpmBox.width - 320) <= 2 && cpmBox.height <= 580,
    cpmBox ? `${Math.round(cpmBox.width)}×${Math.round(cpmBox.height)}` : 'no box',
  )
  const cpmGeom = await page2.locator('.cpm-menu .cpm-row').evaluateAll((rows) =>
    rows.slice(0, 7).map((row) => {
      const icon = row.querySelector('.app-icon')
      const label = row.querySelector('.cpm-row-label')
      const arrow = row.querySelector('.cpm-row-arrow')
      return {
        iconX: icon ? Math.round(icon.getBoundingClientRect().left) : null,
        iconW: icon ? Math.round(icon.getBoundingClientRect().width) : null,
        labelX: label ? Math.round(label.getBoundingClientRect().left) : null,
        arrowX: arrow ? Math.round(arrow.getBoundingClientRect().right) : null,
        h: Math.round(row.getBoundingClientRect().height),
        primary: row.classList.contains('primary'),
      }
    }),
  )
  assert(
    '+ 菜单：七行等高 46px',
    cpmGeom.every((r) => r.h === 46),
    JSON.stringify(cpmGeom.map((r) => r.h)),
  )
  assert(
    '+ 菜单：图标列 18px 且左缘严格成列',
    cpmGeom.every((r) => r.iconW === 18 && r.iconX === cpmGeom[0].iconX),
    JSON.stringify(cpmGeom.map((r) => [r.iconX, r.iconW])),
  )
  assert(
    '+ 菜单：标签左缘严格成列',
    cpmGeom.every((r) => r.labelX === cpmGeom[1].labelX),
    JSON.stringify(cpmGeom.map((r) => r.labelX)),
  )
  assert(
    '+ 菜单：箭头右缘严格成列',
    cpmGeom.slice(1).every((r) => r.arrowX === cpmGeom[1].arrowX),
    JSON.stringify(cpmGeom.map((r) => r.arrowX)),
  )
  assert('+ 菜单：首行「添加文件」主操作浅底', cpmGeom[0].primary === true)
  // 主列「角色」行必须回显当前角色：模式/专家都有值，角色曾经光秃秃只剩箭头。
  // 注意用 label 精确匹配——角色值本身可能含「专家」字样，hasText 会撞行。
  const roleRow = page2
    .locator('.cpm-col-main .cpm-row')
    .filter({ has: page2.locator('.cpm-row-label:text-is("角色")') })
  const roleValueInit = (await roleRow.locator('.cpm-row-value').innerText().catch(() => '')).trim()
  assert('+ 菜单：「角色」行回显当前角色名', roleValueInit === '通用助手', `"${roleValueInit}"`)
  // #93：引用文件双列面板——左列高亮、右列文件列表（stub 返回空 → 空态）。
  const fileRow = page2.locator('.cpm-col-main .cpm-row').filter({ has: page2.locator('.cpm-row-label:text-is("引用对话中的文件")') })
  await fileRow.click()
  await page2.waitForTimeout(250)
  assert('#93：引用文件二级面板双列并列', (await page2.locator('.cpm-col-main:visible').count()) === 1 && (await page2.locator('.cpm-col-fly:visible').count()) === 1, '')
  // flyout 模式没有返回头（标题只在 drill-in 渲染）：断左行高亮 + 右列出文件面板内容。
  assert('#93：引用文件行高亮 + 右列渲染', (await fileRow.evaluate((el) => el.classList.contains('on'))) && ((await page2.locator('.cpm-col-fly .cpm-empty').count()) + (await page2.locator('.cpm-col-fly .cpm-file').count())) > 0, '')
  assert('#93：文件列表面板有空态或文件行', (await page2.locator('.cpm-col-fly .cpm-empty').count()) + (await page2.locator('.cpm-col-fly .cpm-file').count()) > 0, '')
  await page2.locator('.cpm-back').click().catch(() => {})
  await page2.waitForTimeout(150)
  // 「模式」行曾经是提交上箭头的复用，语义错；换成滑杆图标后用 data-icon 锁死。
  const modeIcon = await page2
    .locator('.cpm-menu .cpm-row', { hasText: '模式' })
    .first()
    .locator('.app-icon')
    .first()
    .getAttribute('data-icon')
    .catch(() => '')
  assert('+ 菜单：「模式」用滑杆图标（不是提交箭头）', modeIcon === 'sliders', modeIcon)
  // 专家子菜单：搜索 + 名册（9c 建 1 位 + 9d 导入 3 位 = 4 位）+ 召唤更多底栏。
  await page2.locator('.cpm-menu .cpm-row', { hasText: '专家' }).click()
  await page2.waitForTimeout(400)
  // WorkBuddy flyout 形态：子面板在右侧并列弹出，主列常驻——不是整屏替换。
  const flyBox = await page2.locator('.cpm-menu').boundingBox()
  assert(
    '+ 菜单：flyout 态总宽（主 320 + 子 300 ≈626）',
    !!flyBox && Math.abs(flyBox.width - 626) <= 4,
    flyBox ? `${Math.round(flyBox.width)}` : 'no box',
  )
  assert(
    '+ 菜单：flyout 态主列仍可见（六行没有被替换）',
    (await page2.locator('.cpm-col-main .cpm-row:visible').count()) === 7,
  )
  assert('+ 菜单：flyout 态无返回头（drill-in 才有）', (await page2.locator('.cpm-col-fly .cpm-sub-head').count()) === 0)
  // 列级几何：主列 302 + 缝 6 + 子列 300 = 内容盒 608（border-box）。
  // 曾犯过主列写 304 而 JS 总宽忘算边框 2px——子列右缘被 overflow:hidden 裁掉。
  const flyEdge = await page2.locator('.cpm-menu').evaluate((el) => {
    const menu = el.getBoundingClientRect()
    const main = el.querySelector('.cpm-col-main')
    const fly = el.querySelector('.cpm-col-fly')
    const cs = getComputedStyle(el)
    const innerRight = menu.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight)
    return {
      mainW: Math.round(main.getBoundingClientRect().width),
      // 子列右缘与菜单内容盒右缘的缝隙：0 = 严丝合缝，>1 = 被裁
      slack: Math.round(innerRight - fly.getBoundingClientRect().right),
    }
  })
  assert('+ 菜单：flyout 主列宽 302（与 JS 常量含边框对齐）', flyEdge.mainW === 302, `mainW=${flyEdge.mainW}`)
  assert('+ 菜单：flyout 子列右缘贴内容盒不被裁', flyEdge.slack >= -1 && flyEdge.slack <= 1, `slack=${flyEdge.slack}px`)
  const epRows = page2.locator('.cpm-menu .cpm-expert')
  assert(
    '专家子菜单：搜索框 + 全量名册 + 召唤更多底栏',
    (await page2.locator('.cpm-menu .cpm-search').count()) === 1 &&
      (await epRows.count()) === 4 &&
      (await page2.locator('.cpm-menu .cpm-more').count()) === 1,
    `search=${await page2.locator('.cpm-menu .cpm-search').count()} rows=${await epRows.count()}`,
  )
  assert('专家子菜单：底栏文案「召唤更多专家」', (await page2.locator('.cpm-menu .cpm-more').innerText()).includes('召唤更多专家'))
  // 发布态真实差异：草稿标「草稿」且 aria-disabled、不可召唤；导入成品标「已发布」可选。
  const draftRows = page2.locator('.cpm-menu .cpm-expert.draft')
  const liveRows = page2.locator('.cpm-menu .cpm-expert:not(.draft)')
  assert('专家子菜单：草稿标灰且禁用（未发布不可召唤）',
    (await draftRows.count()) === 1 && (await draftRows.first().getAttribute('aria-disabled')) === 'true',
    `drafts=${await draftRows.count()}`)
  assert('专家子菜单：已发布专家标「已发布」且可召唤',
    (await liveRows.count()) === 3 && (await liveRows.first().innerText()).includes('已发布'),
    `live=${await liveRows.count()}`)
  await draftRows.first().dispatchEvent('click')
  await page2.waitForTimeout(150)
  assert('专家子菜单：点草稿不产生 chip（发布门禁生效）',
    (await page2.locator('.hero-input-wrap .cpm-chip').count()) === 0)
  // 召唤页签：个人专家与专家团同一入口；专家团空态明示，不能静默无内容。
  const tabs = page2.locator('.cpm-menu .cpm-tab')
  assert('召唤子菜单：专家 / 专家团双页签', (await tabs.count()) === 2, `tabs=${await tabs.count()}`)
  await tabs.nth(1).click()
  await page2.waitForTimeout(200)
  const teamRows = page2.locator('.cpm-menu .cpm-expert')
  // 名录顺序不保证（导入链头插「代码之舟」在前）——按团名定位，不赌 first()。
  const crewFront = teamRows.filter({ hasText: '前端专家团' })
  assert('专家团页签：列出可召唤团队（含种子团与导入团）', (await teamRows.count()) >= 2 && (await crewFront.count()) === 1, `rows=${await teamRows.count()}`)
  // 团队是绑定选择（与专家同语义）：点选后以 chip 回显，绝不把 /team dispatch <id> 塞进输入框
  // （用户截图病灶：输入框出现一串内部 id）。
  await crewFront.click()
  await page2.waitForTimeout(250)
  assert('专家团：点选后菜单收起', (await page2.locator('.cpm-menu').count()) === 0)
  const teamChip = (await page2.locator('.hero-input-wrap .cpm-chip.team').first().innerText().catch(() => '')).trim()
  assert('专家团：选中以 chip 回显团名（不是内部 id）', teamChip.includes('前端专家团'), teamChip)
  // 团队 chip 必须与专家 chip 同一形态（同一选择语义）——先记下几何，等专家 chip 出现后比对。
  const chipGeom = (loc) =>
    loc.evaluate((el) => {
      const cs = getComputedStyle(el)
      const r = el.getBoundingClientRect()
      return {
        h: Math.round(r.height),
        radius: cs.borderRadius,
        fontSize: cs.fontSize,
        gap: cs.gap,
        padding: cs.padding,
        bg: cs.backgroundColor,
      }
    })
  const teamChipGeom = await chipGeom(page2.locator('.hero-input-wrap .cpm-chip.team').first())
  assert(
    '专家团：输入框保持干净（没有 /team dispatch 泄漏）',
    !(await page2.locator('.hero-input-wrap .app-textarea').first().inputValue()).includes('/team'),
  )
  // chip 移除键 = 解绑。
  // #45 dispatch 分道（用户定案）：专家与专家团互斥——选一个自动解绑另一个。
  // 团队轮的牵头绝不能挂专家白名单（否则 team_dispatch 被挂载层裁掉）。
  await plusBtn.click()
  await page2.waitForTimeout(200)
  await page2.locator('.cpm-menu .cpm-row', { hasText: '专家' }).click()
  await page2.waitForTimeout(300)
  await page2.locator('.cpm-menu .cpm-expert').first().click()
  await page2.waitForTimeout(250)
  assert(
    '#45 互斥：选专家后团队 chip 自动解绑',
    (await page2.locator('.hero-input-wrap .cpm-chip.team').count()) === 0 &&
      (await page2.locator('.hero-input-wrap .cpm-chip').count()) === 1,
    `chips=${await page2.locator('.hero-input-wrap .cpm-chip').count()}`,
  )
  await plusBtn.click()
  await page2.waitForTimeout(200)
  await page2.locator('.cpm-menu .cpm-row', { hasText: '专家' }).click()
  await page2.waitForTimeout(300)
  await page2.locator('.cpm-menu .cpm-tab').nth(1).click()
  await page2.waitForTimeout(200)
  await page2.locator('.cpm-menu .cpm-expert').first().click()
  await page2.waitForTimeout(250)
  assert(
    '#45 互斥：再选团队，专家 chip 自动解绑',
    (await page2.locator('.hero-input-wrap .cpm-chip.team').count()) === 1 &&
      (await page2.locator('.hero-input-wrap .cpm-chip:not(.team)').count()) === 0,
    `team=${await page2.locator('.hero-input-wrap .cpm-chip.team').count()} other=${await page2.locator('.hero-input-wrap .cpm-chip:not(.team)').count()}`,
  )
  await page2.locator('.hero-input-wrap .cpm-chip.team .cpm-chip-x').first().click()
  await page2.waitForTimeout(250)
  assert('专家团：chip 移除键解绑', (await page2.locator('.hero-input-wrap .cpm-chip.team').count()) === 0)
  // 召唤后菜单收起；重开一次验证页签仍独立（不残留上一次的团队视图）。
  await plusBtn.click()
  await page2.waitForTimeout(200)
  await page2.locator('.cpm-menu .cpm-row', { hasText: '专家' }).click()
  await page2.waitForTimeout(300)
  assert('召唤页签：重开后默认回到专家名册', (await page2.locator('.cpm-menu .cpm-expert').count()) === 4)
  // 列表区独立滚动、搜索固定：巨面板的结构性锁。
  const listScrolls = await page2.locator('.cpm-menu .cpm-list').evaluate((el) => {
    const cs = getComputedStyle(el)
    return cs.overflowY === 'auto' || cs.overflowY === 'scroll'
  }).catch(() => false)
  assert('专家子菜单：列表区独立滚动（搜索/底栏不跟着滚）', listScrolls, `overflowY=${listScrolls}`)
  // 单选语义：点一项 = 选中并收起菜单，chip 回显名字（状态只此一处）。
  const pureName = (loc) => loc.evaluate((el) => (el.firstChild?.textContent ?? '').trim())
  const firstName = await pureName(epRows.first().locator('.cpm-expert-name'))
  await epRows.first().click()
  await page2.waitForTimeout(250)
  assert('专家子菜单：点选后菜单收起', (await page2.locator('.cpm-menu').count()) === 0)
  const chipText = (await page2.locator('.hero-input-wrap .cpm-chip').first().innerText().catch(() => '')).trim()
  assert('首页：选中专家以 chip 回显', chipText.includes(firstName), `${chipText} vs ${firstName}`)
  // 团队 chip 与专家 chip 必须同形态（同一「绑定选择」语义的两枚徽章）：
  // 高度/圆角/字号/间距/底色逐项一致，用户才不会看出「一个是正式的一个是附带的」。
  const expertChipGeom = await chipGeom(page2.locator('.hero-input-wrap .cpm-chip').first())
  const chipSame = Object.keys(expertChipGeom).every(
    (k) => String(expertChipGeom[k]) === String(teamChipGeom[k]),
  )
  assert('专家团：chip 与专家 chip 同形态', chipSame, `${JSON.stringify(expertChipGeom)} vs ${JSON.stringify(teamChipGeom)}`)
  // chip 移除键 = 清除选择（不再需要「再点开选同一项取消」的隐藏交互）。
  await page2.locator('.hero-input-wrap .cpm-chip-x').first().click()
  await page2.waitForTimeout(250)
  assert('首页：chip 移除键清除专家选择', (await page2.locator('.hero-input-wrap .cpm-chip').count()) === 0)
  // 搜索过滤：关键字命中一位。
  await plusBtn.click()
  await page2.waitForTimeout(200)
  await page2.locator('.cpm-menu .cpm-row', { hasText: '专家' }).click()
  await page2.waitForTimeout(300)
  await page2.locator('.cpm-menu .cpm-search').fill('牵头人')
  await page2.waitForTimeout(250)
  assert('专家子菜单：搜索过滤名册', (await page2.locator('.cpm-menu .cpm-expert').count()) === 1, `rows=${await page2.locator('.cpm-menu .cpm-expert').count()}`)
  // 「召唤更多专家」跳能力中心专家 tab。
  await page2.locator('.cpm-menu .cpm-more').click()
  await page2.waitForTimeout(600)
  assert('专家子菜单：「召唤更多专家」跳能力中心', page2.url().includes('/capabilities') && page2.url().includes('tab=expert'), page2.url())
  await page2.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await page2.waitForTimeout(700)
  // 模式行：三选一互斥，选中以 mode chip 回显；默认态不占 chip。
  await plusBtn.click()
  await page2.waitForTimeout(200)
  await page2.locator('.cpm-menu .cpm-row', { hasText: '模式' }).click()
  await page2.waitForTimeout(300)
  const modeRows = page2.locator('.cpm-col-fly .cpm-row')
  const modeNames = (await modeRows.locator('.cpm-row-label').allInnerTexts()).map((s) => s.trim())
  assert(
    '模式子菜单：默认/计划/仅问答 三选一',
    (await modeRows.count()) === 3 && modeNames.includes('默认（Agent）') && modeNames.includes('计划（Plan）') && modeNames.includes('仅问答（Ask）'),
    JSON.stringify(modeNames),
  )
  assert('模式子菜单：默认态选中（Agent 高亮）', (await page2.locator('.cpm-col-fly .cpm-row.on').count()) === 1)
  await page2.locator('.cpm-menu .cpm-row', { hasText: '计划' }).click()
  await page2.waitForTimeout(250)
  const modeChip = (await page2.locator('.hero-input-wrap .cpm-chip.mode').innerText().catch(() => '')).trim()
  assert('模式：选计划后 chip 回显', modeChip.includes('计划'), modeChip)
  await plusBtn.click()
  await page2.waitForTimeout(200)
  await page2.locator('.cpm-menu .cpm-row', { hasText: '模式' }).click()
  await page2.waitForTimeout(250)
  await page2.locator('.cpm-menu .cpm-row', { hasText: '默认' }).click()
  await page2.waitForTimeout(250)
  assert('模式：切回默认后 chip 消失', (await page2.locator('.hero-input-wrap .cpm-chip.mode').count()) === 0)
  // 技能行：点击把 /skill:<name> 插进草稿（内核斜杠命令通道，前端不自造第二套）。
  await plusBtn.click()
  await page2.waitForTimeout(200)
  await page2.locator('.cpm-menu .cpm-row', { hasText: '技能' }).click()
  await page2.waitForTimeout(300)
  const skillRows = page2.locator('.cpm-col-fly .cpm-row')
  assert('技能子菜单：列出 skills_list 全部技能', (await skillRows.count()) === 2, `rows=${await skillRows.count()}`)
  await page2.locator('.cpm-menu .cpm-row', { hasText: 'pdf' }).click()
  await page2.waitForTimeout(250)
  const heroDraft = await page2.locator('.hero-input-wrap .app-textarea').first().inputValue()
  assert('技能：点击把 /skill:pdf 插进草稿', heroDraft.includes('/skill:pdf'), heroDraft)
  await page2.locator('.hero-input-wrap .app-textarea').first().fill('')
  // 连接器行：勾选走 set_selection + apply_scope 真实链路。
  await plusBtn.click()
  await page2.waitForTimeout(200)
  await page2.locator('.cpm-menu .cpm-row', { hasText: '连接器' }).click()
  await page2.waitForTimeout(300)
  const connRows = page2.locator('.cpm-menu .cpm-conn')
  assert('连接器子菜单：列出已导入连接器', (await connRows.count()) === 2, `rows=${await connRows.count()}`)
  // 原生 input 被视觉盒盖住（无障碍惯例）：点 label 容器触发勾选。
  await connRows.first().locator('.app-check').click()
  await page2.waitForTimeout(300)
  const connSel = await page2.evaluate(() => window.__PI_STUB__.connSel ?? [])
  assert('连接器：勾选落 set_selection', connSel.length === 1, JSON.stringify(connSel))
  // Esc 分层：子面板态第一次回根菜单，第二次才关菜单。
  await page2.keyboard.press('Escape')
  await page2.waitForTimeout(200)
  assert('Esc 第一次：连接器子面板退回根菜单', (await page2.locator('.cpm-menu').count()) === 1)
  await page2.keyboard.press('Escape')
  await page2.waitForTimeout(200)
  assert('Esc 第二次：菜单收起', (await page2.locator('.cpm-menu').count()) === 0)
  await page2.screenshot({ path: path.join(OUT, '42-hero-plus-menu.png'), animations: 'disabled' })
  // 窄屏回落：视口放不下两列（<760）时菜单转 drill-in——子列独占、返回头出现、
  // 主列隐藏，且整卡不出视口。WorkBuddy 在手机上也是这个形态。
  await page2.setViewportSize({ width: 390, height: 844 })
  await page2.waitForTimeout(400)
  await plusBtn.click()
  await page2.waitForTimeout(300)
  await page2.locator('.cpm-menu .cpm-row', { hasText: '专家' }).click()
  await page2.waitForTimeout(500)
  const drillGeom = await page2.locator('.cpm-menu').evaluate((el) => {
    const menu = el.getBoundingClientRect()
    const main = el.querySelector('.cpm-col-main')
    return {
      w: Math.round(menu.width),
      inViewport: menu.left >= 0 && menu.right <= window.innerWidth,
      mainHidden: !main || getComputedStyle(main).display === 'none',
      drill: el.classList.contains('is-drill'),
      backHead: !!el.querySelector('.cpm-col-fly .cpm-sub-head'),
      backTitle: el.querySelector('.cpm-sub-title')?.textContent?.trim() ?? '',
    }
  })
  assert('窄屏 390：菜单转 drill-in 且整卡在视口内', drillGeom.inViewport && drillGeom.drill, JSON.stringify(drillGeom))
  assert('窄屏 390：drill-in 态主列隐藏、返回头出现', drillGeom.mainHidden && drillGeom.backHead && drillGeom.backTitle === '专家', JSON.stringify(drillGeom))
  assert('窄屏 390：drill-in 宽度回落 320（不再撑 626）', Math.abs(drillGeom.w - 320) <= 2, `w=${drillGeom.w}`)
  await page2.locator('.cpm-back').click()
  await page2.waitForTimeout(300)
  const backRoot = await page2.locator('.cpm-menu').evaluate((el) => ({
    drill: el.classList.contains('is-drill'),
    mainVisible: getComputedStyle(el.querySelector('.cpm-col-main')).display !== 'none',
  }))
  assert('窄屏 390：返回键退回根菜单', !backRoot.drill && backRoot.mainVisible, JSON.stringify(backRoot))
  await page2.screenshot({ path: path.join(OUT, '42b-plus-menu-drill-390.png'), animations: 'disabled' })
  await page2.keyboard.press('Escape')
  await page2.waitForTimeout(200)
  await page2.setViewportSize({ width: 1440, height: 900 })
  await page2.waitForTimeout(300)
  // 输入框宽度：hero 用独立的 --hero-col（≤720），不跟消息列铺满（用户「输入框太宽」）。
  const heroCardBox = await page2.locator('.hero-card').first().boundingBox()
  assert(
    '首页：hero 卡片收窄在 760px 以内',
    !!heroCardBox && heroCardBox.width <= 760,
    heroCardBox ? `${Math.round(heroCardBox.width)}px` : 'no box',
  )

  // ── 9f. 选定专家后的运行流程（用户「把每个专家选择后的流程全部都跑一次」）──
  // 选上只是半条命：另半条是「发送真的带上了专家身份」。pi_send 命令里必须有
  // expertId——桥据此 load_expert → write_expert_policy（工具门+MCP 名单）→
  // persona 注入 → expert_start 落链路。任何一环断了，专家就是摆设。
  // hero 与会话态 composer 是两处挂载点，各跑一遍「选 → 发 → 透传」。
  const lastExpertSend = (p) =>
    p.evaluate(() => {
      const sends = (window.__PI_STUB__?.argCalls ?? []).filter((c) => c.cmd === 'pi_send')
      for (let i = sends.length - 1; i >= 0; i--) {
        try {
          const req = JSON.parse(sends[i].args.json)
          if (req.expertId) return req
        } catch {}
      }
      return null
    })
  const waitForExpertSend = (p, id) =>
    p
      .waitForFunction(
        (want) =>
          (window.__PI_STUB__?.argCalls ?? []).some((c) => {
            if (c.cmd !== 'pi_send') return false
            try {
              return JSON.parse(c.args.json).expertId === want
            } catch {
              return false
            }
          }),
        id,
        { timeout: 8000 },
      )
      .catch(() => {})
  // 通过 + 菜单选专家的小流程（hero 挂载点）。
  const heroPickExpert = async (name) => {
    await page2.locator('.hero-input-wrap .cpm-trigger').click()
    await page2.waitForTimeout(200)
    await page2.locator('.cpm-menu .cpm-row', { hasText: '专家' }).click()
    await page2.waitForTimeout(300)
    await page2.locator('.cpm-menu .cpm-expert').filter({ hasText: name }).first().click()
    await page2.waitForTimeout(250)
  }

  // hero 路径：选「独立评审员」→ 打字 → 发送 → pi_send 必须带 expertId。
  await heroPickExpert('独立评审员')
  const heroChip = (await page2.locator('.hero-input-wrap .cpm-chip').first().innerText().catch(() => '')).trim()
  assert('首页：chip 回显所选专家名', heroChip.includes('独立评审员'), heroChip)
  await page2.locator('.hero-input-wrap .app-textarea').first().fill('用独立评审员看一眼改动')
  await page2.locator('.hero-send').click()
  await waitForExpertSend(page2, 'solo-reviewer')
  const heroSendReq = await lastExpertSend(page2)
  assert(
    '首页：选定专家后发送，pi_send 带 expertId（桥据此落策略/persona）',
    !!heroSendReq &&
      heroSendReq.expertId === 'solo-reviewer' &&
      heroSendReq.type === 'prompt' &&
      String(heroSendReq.message).includes('用独立评审员看一眼改动'),
    JSON.stringify(heroSendReq ?? null).slice(0, 180),
  )
  // 专家是一次性选择：发出后离开落地页，chip 随 hero 消费掉（下一条普通消息不继承）。
  await page2.waitForTimeout(700)
  assert('首页：专家消息发出后进入会话流', (await page2.locator('.chat-hero').count()) === 0)
  // 非 scripted 桩不自动收尾：不收这轮，会话态第二条会进 follow_up 队列而不是新派发。
  await page2.evaluate(() => window.__PI_STUB__.emitSettled())
  await page2.waitForTimeout(300)

  // 会话态路径：composer 工具条上的同一个 + 菜单，换一位专家再跑一遍。
  const sessPlus = page2.locator('.composer .cpm-trigger')
  assert('会话态：输入框工具条同样挂着 + 召唤菜单', (await sessPlus.count()) === 1, `count=${await sessPlus.count()}`)
  assert('会话态：发出后 chip 保留（专家持续生效，WorkBuddy 语义）', (await page2.locator('.composer .cpm-chip').first().innerText().catch(() => '')).includes('独立评审员'))
  await sessPlus.click()
  await page2.waitForTimeout(200)
  await page2.locator('.cpm-menu .cpm-row', { hasText: '专家' }).click()
  await page2.waitForTimeout(300)
  await page2.locator('.cpm-menu .cpm-expert').filter({ hasText: '团队牵头人' }).first().click()
  await page2.waitForTimeout(250)
  const sessChip = (await page2.locator('.composer .cpm-chip').first().innerText().catch(() => '')).trim()
  assert('会话态：chip 回显所选专家名', sessChip.includes('团队牵头人'), sessChip)
  await page2.locator('.composer .app-textarea').first().fill('让牵头人排一下验收顺序')
  await page2.locator('.composer .send').click()
  await waitForExpertSend(page2, 'code-crew-team-lead')
  const sessSendReq = await lastExpertSend(page2)
  assert(
    '会话态：选定专家后发送同样带 expertId',
    !!sessSendReq &&
      sessSendReq.expertId === 'code-crew-team-lead' &&
      String(sessSendReq.message).includes('让牵头人排一下验收顺序'),
    JSON.stringify(sessSendReq ?? null).slice(0, 180),
  )
  // 持续生效：换专家后 chip 跟着换；用户不点移除键就不会消失。
  await page2.waitForTimeout(500)
  assert('会话态：换专家后 chip 保持新身份', (await page2.locator('.composer .cpm-chip').first().innerText().catch(() => '')).includes('团队牵头人'))
  await page2.evaluate(() => window.__PI_STUB__.emitSettled())
  await page2.waitForTimeout(200)

  // ── 9f2. 引用体系（#65）：assistant 选区 → 浮层 → 托盘 → 下发 → 气泡回显 ──
  // 选区引用是 WorkBuddy「添加到对话」的核心通路：摘一段回复、带批注、随下一条
  // 消息下发。Pi 侧走独立 [引用 / quotes] 块 + 独立富字段，不污染附件通道。
  // 非 scripted 桩不自回：手工灌一轮 assistant 回复，才有可选中的正文（形状照 replyScripted）。
  await page2.evaluate(() => {
    const emit = (rec) => window.__PI_STUB__.emitPi(rec)
    const runId = 'run-quote'
    const t0 = Date.now()
    const usage = { input: 120, output: 42, cacheRead: 0, cacheWrite: 0, totalTokens: 162, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
    emit({ type: 'message_start', message: { role: 'assistant', content: [] }, runId, agentId: 'main', pi_ts: t0 })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '收到，已处理。' }, usage, runId, agentId: 'main', pi_ts: t0 + 10 })
    emit({ type: 'message_end', message: { role: 'assistant', content: [], usage }, runId, agentId: 'main', pi_ts: t0 + 60 })
    emit({ type: 'agent_settled', runId, runStatus: 'ok', pi_ts: t0 + 62 })
  })
  await page2.waitForTimeout(300)
  const lastPiSendArg = (p, want) =>
    p.evaluate((w) => {
      const calls = (window.__PI_STUB__?.argCalls ?? []).filter((c) => c.cmd === 'pi_send')
      for (let i = calls.length - 1; i >= 0; i--) {
        try {
          const j = JSON.parse(calls[i].args.json)
          if (!w || String(j.message ?? '').includes(w)) return j
        } catch {}
      }
      return null
    }, want)
  // Range 选中 .md 里的目标子串（v-html 节点 Vue 管不到，只能 DOM 直选）。
  const selectIn = (p, loc, sub) =>
    loc.evaluate((el, s) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      let n
      while ((n = walker.nextNode())) {
        const i = n.data.indexOf(s)
        if (i < 0) continue
        const r = document.createRange()
        r.setStart(n, i)
        r.setEnd(n, i + s.length)
        const sel = window.getSelection()
        sel.removeAllRanges()
        sel.addRange(r)
        n.parentElement.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
        return true
      }
      return false
    }, sub)

  // 负例：用户气泡的选区不弹浮层（引用自己的话没有意义，只允许引用回复）。
  const userTxt = page2.locator('.msgs .msg-row.user .txt').last()
  assert('引用：能在会话里找到用户气泡', (await userTxt.count()) === 1, `count=${await userTxt.count()}`)
  await selectIn(page2, userTxt, '让牵头人排一下验收顺序')
  await page2.waitForTimeout(150)
  assert('引用：用户气泡选区不弹「添加到对话」', (await page2.locator('.sel-pop').count()) === 0)

  // 正例：assistant 正文选区 → 浮层出现，带批注框与「添加到对话」。
  const mdLast = page2.locator('.msgs .msg-row.assistant .md').last()
  assert('引用：能在会话里找到 assistant 正文', (await mdLast.count()) === 1 && (await mdLast.innerText()).includes('已处理'), `text=${(await mdLast.innerText().catch(() => '')).slice(0, 30)}`)
  await selectIn(page2, mdLast, '已处理')
  await page2.waitForTimeout(200)
  const pop = page2.locator('.sel-pop')
  assert('引用：assistant 选区浮出「添加到对话」浮层', (await pop.count()) === 1, `count=${await pop.count()}`)
  const popInView = await pop.evaluate((el) => {
    const r = el.getBoundingClientRect()
    return r.top >= 0 && r.left >= 0 && r.bottom <= window.innerHeight + 1 && r.right <= window.innerWidth + 1
  }).catch(() => false)
  assert('引用：浮层完整落在视口内', popInView === true, '浮层越界')
  assert('引用：浮层来源提示带原文开头', (await pop.locator('.sel-pop-src').innerText()).includes('引用：收到'))

  // 批注框 → 添加 → 托盘 chip（可移除态），批注单独一行。
  // AppInput 的根节点就是 <input>，class 透传落在 input 本体上（没有内层 input）。
  await pop.locator('.sel-pop-note').fill('重点看这里')
  await pop.locator('.sel-pop-add').click()
  await page2.waitForTimeout(150)
  assert('引用：添加后浮层收起', (await page2.locator('.sel-pop').count()) === 0)
  const qChip = page2.locator('.composer .quote-tray .quote-chip')
  assert('引用：托盘出现引用卡', (await qChip.count()) === 1, `count=${await qChip.count()}`)
  assert('引用：卡内显示原文截断', (await qChip.locator('.quote-text').innerText()).trim() === '已处理')
  assert('引用：卡内显示批注', (await qChip.locator('.quote-note').innerText()).includes('重点看这里'))
  assert('引用：卡 title 带完整原文', (await qChip.getAttribute('title')) === '已处理')
  const qChipW = await qChip.evaluate((el) => Math.round(el.getBoundingClientRect().width))
  assert('引用：卡宽不超 320', qChipW <= 320, `w=${qChipW}`)

  // 空草稿 + 有引用：发送键可用（「只发引用」合法）。
  assert('引用：空草稿但有引用时发送键可用', (await page2.locator('.composer .send').isDisabled()) === false)

  // 发送：pi_send 必须带 [引用 / quotes] 块 + quotes 富字段（回放还原靠它）。
  await page2.locator('.composer .send').click()
  await page2.waitForTimeout(400)
  const quoteReq = await lastPiSendArg(page2, '[引用 / quotes]')
  assert(
    '引用：下发带引用块与富字段',
    !!quoteReq &&
      Array.isArray(quoteReq.quotes) &&
      quoteReq.quotes.length === 1 &&
      quoteReq.quotes[0].kind === 'text' &&
      quoteReq.quotes[0].text === '已处理' &&
      quoteReq.quotes[0].note === '重点看这里' &&
      String(quoteReq.message).includes('- [1] 已处理') &&
      String(quoteReq.message).includes('批注: 重点看这里'),
    JSON.stringify(quoteReq ?? null).slice(0, 220),
  )
  // 内核回显前 pushUser 已落气泡：引用卡应出现在 user 行（历史记录，无移除键）。
  const sentChip = page2.locator('.msgs .msg-row.user .sent-quotes .quote-chip')
  assert('引用：气泡回显引用卡', (await sentChip.count()) === 1, `count=${await sentChip.count()}`)
  assert('引用：气泡引用卡无移除键（历史记录不可删）', (await sentChip.locator('.quote-x').count()) === 0)
  // 空正文 + 有引用：不许渲染空气泡（截图核查抓出的 artifact——引用卡上方一个白 pill）。
  const sentRow = page2.locator('.msgs .msg-row.user').filter({ has: page2.locator('.sent-quotes') }).last()
  assert('引用：只发引用时不出现空正文气泡', (await sentRow.locator('.txt').count()) === 0, `txt=${await sentRow.locator('.txt').count()}`)
  await page2.evaluate(() => window.__PI_STUB__.emitSettled())
  await page2.waitForTimeout(300)
  await page2.screenshot({ path: path.join(OUT, '43-quote-flow.png') })

  // ── 9f3. M10 拖拽上传（#66）：窗口级 drag-* 事件 → 遮罩 → 松手落托盘 ──
  // 真实链路：Tauri 原生通道给绝对路径，前端复用 attachment_add 落盘副本。
  // 粘贴字节（剪贴板二进制无路径）属 #69 的 Rust attachment_add_bytes，不在此列。
  await page2.evaluate(() => window.__PI_STUB__.emitTauri('tauri://drag-enter', { paths: [], position: { x: 100, y: 100 } }))
  await page2.waitForTimeout(120)
  const veil = page2.locator('.drop-veil')
  assert('拖拽：enter 后遮罩出现', (await veil.count()) === 1, `count=${await veil.count()}`)
  assert('拖拽：遮罩带可落提示', (await veil.innerText()).includes('松开鼠标'))
  const veilBox = await veil.boundingBox()
  assert(
    '拖拽：遮罩覆盖对话区（inset 8px 不贴边）',
    veilBox !== null && veilBox.width > 800 && veilBox.height > 500,
    veilBox ? `${Math.round(veilBox.width)}x${Math.round(veilBox.height)}` : 'null',
  )
  await page2.evaluate(() => window.__PI_STUB__.emitTauri('tauri://drag-leave', null))
  await page2.waitForTimeout(120)
  assert('拖拽：leave 后遮罩收起', (await page2.locator('.drop-veil').count()) === 0)
  // 松手落两个文件：一张图 + 一个文档，托盘应并列两张卡。
  await page2.evaluate(() =>
    window.__PI_STUB__.emitTauri('tauri://drag-drop', {
      paths: ['/tmp/demo-shot.png', '/tmp/demo-spec.md'],
      position: { x: 200, y: 200 },
    }),
  )
  await page2.waitForTimeout(400)
  const dropChips = page2.locator('.composer .att-tray .att-chip')
  assert('拖拽：drop 后托盘出现两张附件卡', (await dropChips.count()) === 2, `count=${await dropChips.count()}`)
  assert('拖拽：drop 后遮罩收起', (await page2.locator('.drop-veil').count()) === 0)
  const dropNames = await page2.locator('.composer .att-tray .att-name').allInnerTexts()
  assert(
    '拖拽：托盘回显文件名',
    dropNames.includes('demo-shot.png') && dropNames.includes('demo-spec.md'),
    dropNames.join(','),
  )
  assert(
    '拖拽：图片走 image 卡（缩略图）、文档走 file 卡（图标）',
    (await page2.locator('.composer .att-chip.image .att-thumb').count()) === 1 &&
      (await page2.locator('.composer .att-chip.file > .app-icon').count()) === 1,
)
  const dropAdds = await page2.evaluate(() =>
    (window.__PI_STUB__?.argCalls ?? []).filter((c) => c.cmd === 'attachment_add').map((c) => c.args.src),
  )
  assert(
    '拖拽：每个路径都走 attachment_add（复用选文件同一落盘通道）',
    dropAdds.includes('/tmp/demo-shot.png') && dropAdds.includes('/tmp/demo-spec.md'),
    JSON.stringify(dropAdds).slice(0, 160),
  )
  assert('拖拽：空草稿 + 拖入附件时发送键可用', (await page2.locator('.composer .send').isDisabled()) === false)
  await page2.screenshot({ path: path.join(OUT, '44-drag-drop.png') })
  // 清场：别让拖进来的附件污染后面的连接器导入段。
  await page2.evaluate(() => {
    document.querySelectorAll('.composer .att-chip .att-x').forEach((b) => b.click())
  })
  await page2.waitForTimeout(200)
  assert('拖拽：移除键清空托盘', (await page2.locator('.composer .att-tray .att-chip').count()) === 0)

  // ── 9f4. M9 Widget 操作（#66）：产物卡 hover 引用 → 预览/代码切换 → 复制/保存 ──
  // 真实链路：artifacts_scan 从会话文本抽产物路径 → 卡片 → 点卡开预览 → 工具条动作。
  // 剪贴板走 Chromium 授权；保存走 plugin:dialog|save → artifact_save_as。
  await page2.context().grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {})
  await page2.evaluate(() => {
    const emit = (rec) => window.__PI_STUB__.emitPi(rec)
    const runId = 'run-widget'
    const t0 = Date.now()
    const usage = { input: 120, output: 42, cacheRead: 0, cacheWrite: 0, totalTokens: 162, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
    emit({ type: 'message_start', message: { role: 'assistant', content: [] }, runId, agentId: 'main', pi_ts: t0 })
    emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: '看板做好了：/tmp/demo-widget.html，配图 /tmp/demo-shot.png。' },
      usage, runId, agentId: 'main', pi_ts: t0 + 10,
    })
    emit({ type: 'message_end', message: { role: 'assistant', content: [], usage }, runId, agentId: 'main', pi_ts: t0 + 60 })
    emit({ type: 'agent_settled', runId, runStatus: 'ok', pi_ts: t0 + 62 })
  })
  // 扫描有 500ms 防抖：等 byMessage 落卡。
  await page2.waitForTimeout(1400)
  const acards = page2.locator('.msgs .acstrip .acard')
  assert('Widget：会话文本里的产物路径长出卡片', (await acards.count()) === 2, `count=${await acards.count()}`)
  const acNames = (await page2.locator('.msgs .acstrip .acard .name').allInnerTexts()).join(',')
  assert('Widget：卡名回显文件名', acNames.includes('demo-widget.html') && acNames.includes('demo-shot.png'), acNames)
  // hover 才浮现「添加到对话」快捷键（触屏态常驻，Chromium headless 走 hover:hover）。
  const htmlCard = page2.locator('.msgs .acstrip .acard-wrap').filter({ hasText: 'demo-widget.html' })
  await htmlCard.hover()
  await page2.waitForTimeout(150)
  const actBtn = htmlCard.locator('.acard-acts .acard-act')
  assert('Widget：hover 产物卡浮现引用键', (await actBtn.count()) === 1 && (await actBtn.isVisible()) === true)
  await actBtn.click()
  await page2.waitForTimeout(200)
  const wChip = page2.locator('.composer .quote-tray .quote-chip')
  assert('Widget：hover 引用落托盘', (await wChip.count()) === 1, `count=${await wChip.count()}`)
  // widget 引用显文件名而非整条绝对路径（完整路径在 title）。
  assert('Widget：托盘引用显产物名', (await wChip.locator('.quote-text').innerText()).trim() === 'demo-widget.html')
  assert('Widget：引用 title 带完整路径', (await wChip.getAttribute('title')) === '/tmp/demo-widget.html')
  // 移除引用，再开预览走工具条。
  await wChip.locator('.quote-x').click()
  await page2.waitForTimeout(150)
  await htmlCard.locator('.acard').click()
  await page2.waitForTimeout(500)
  // 右栏文件段：点卡 = 开档 + 拉抽屉，面板住 .trace-drawer 里（弹窗形态已退役）。
  const rail = page2.locator('.trace-drawer .ar-panel')
  assert('Widget：点卡开右栏文件段', (await rail.count()) === 1)
  // html 走 iframe 沙箱渲染（allow-same-origin 只为父→子注入滚动条隐藏，仍禁脚本），源码切换键应出现。
  assert('Widget：html 预览走 sandbox iframe（无 allow-scripts）', (await rail.locator('iframe.frame[sandbox="allow-same-origin"]').count()) === 1)
  const frameInjected = await rail.locator('iframe.frame').evaluate((f) => !!f.contentDocument?.getElementById('pi-osb-hide'))
  assert('Widget：iframe 内已注入原生条隐藏', frameInjected)
  const seg = rail.locator('.ar-seg .ar-seg-btn')
  assert('Widget：文本类产物挂预览/代码切换（两键）', (await seg.count()) === 2, `count=${await seg.count()}`)
  await seg.nth(1).click()
  await page2.waitForTimeout(200)
  const codeEl = rail.locator('.ar-code')
  assert('Widget：切代码视图显示源码原文', (await codeEl.count()) === 1 && (await codeEl.innerText()).includes('demo widget'))
  assert('Widget：代码视图下 iframe 收起', (await rail.locator('iframe.frame').count()) === 0)
  await seg.nth(0).click()
  await page2.waitForTimeout(200)
  assert('Widget：切回预览 iframe 再现', (await rail.locator('iframe.frame').count()) === 1)
  // 「复制代码」：剪贴板应拿到源码全文。
  await rail.locator('.ar-act', { hasText: '复制' }).click()
  await page2.waitForTimeout(300)
  const clip = await page2.evaluate(() => navigator.clipboard.readText().catch(() => ''))
  assert('Widget：复制代码写入剪贴板', clip.includes('demo widget'), clip.slice(0, 60))
  assert('Widget：复制后按钮回显「已复制」', (await rail.locator('.ar-act', { hasText: '已复制' }).count()) === 1)
  // 「引用」键（文件段通路）：经 quote-add 回传同样落托盘。
  await rail.locator('.ar-act', { hasText: '引用' }).click()
  await page2.waitForTimeout(200)
  assert('Widget：文件段引用键落托盘', (await page2.locator('.composer .quote-tray .quote-chip').count()) === 1)
  assert('Widget：文件段引用键回显「已添加」', (await rail.locator('.ar-act', { hasText: '已添加' }).count()) === 1)
  await page2.screenshot({ path: path.join(OUT, '45-widget-preview.png'), animations: 'disabled' })
  // 「保存」：dialog|save 给去向 → artifact_save_as 落盘调用。
  await rail.locator('.ar-act', { hasText: '保存' }).click()
  await page2.waitForTimeout(400)
  const savedCall = await page2.evaluate(() => window.__PI_STUB__?.saved ?? null)
  assert(
    'Widget：保存走 dialog→artifact_save_as（src=产物, dest=对话框去向）',
    !!savedCall && savedCall.src === '/tmp/demo-widget.html' && String(savedCall.dest).includes('demo-widget.html'),
    JSON.stringify(savedCall ?? null),
  )
  // ── B2 段带形态：开第二档 → 计数徽标 → 叠页签切档 → 段带切过程/切回 ──
  const imgCard = page2.locator('.msgs .acstrip .acard-wrap').filter({ hasText: 'demo-shot.png' })
  await imgCard.locator('.acard').click()
  await page2.waitForTimeout(500)
  const segs = page2.locator('.trace-drawer .td-segs')
  assert('B2：两档开栈后段带浮现', (await segs.count()) === 1)
  assert('B2：段带计数徽标=开档栈长度', (await segs.locator('.td-seg-cnt').innerText()).trim() === '2')
  const ftabs = page2.locator('.trace-drawer .td-ftab-wrap')
  assert('B2：叠页签两枚且后开者为 active', (await ftabs.count()) === 2 && (await ftabs.nth(1).evaluate((el) => el.classList.contains('on'))) === true)
  // 点第一枚切回 html：active 跟随，面板换档（iframe 再现）。
  await ftabs.nth(0).locator('.td-ftab').click()
  await page2.waitForTimeout(400)
  assert('B2：点叠页签切档', (await rail.locator('iframe.frame').count()) === 1)
  // 段带点「过程」：面板卸载、叠页签收起，但段带与开档栈都留着。
  await segs.locator('.td-seg').nth(0).click()
  await page2.waitForTimeout(300)
  assert('B2：切过程段撤面板保栈', (await page2.locator('.trace-drawer .ar-panel').count()) === 0 && (await segs.count()) === 1 && (await page2.locator('.trace-drawer .td-ftab-wrap').count()) === 0)
  // 段带点回「文件」：复原到 active 档。
  await segs.locator('.td-seg').nth(1).click()
  await page2.waitForTimeout(400)
  assert('B2：切回文件段复原当前档', (await page2.locator('.trace-drawer .ar-panel').count()) === 1)
  // 文件段占屏时外层不滚，滚动权在 ar-body 内（td-body overflow hidden 通道）。
  const tdOverflow = await page2.locator('.trace-drawer .td-body').evaluate((el) => getComputedStyle(el).overflowY)
  assert('B2：文件段下 td-body 交出滚动权', tdOverflow === 'hidden', `overflowY=${tdOverflow}`)
  // 图片产物：无源码切换（字节流没有代码可言），但有「复制图片」与保存。
  await ftabs.nth(1).locator('.td-ftab').click()
  await page2.waitForTimeout(400)
  assert('B2：图片预览不挂代码切换', (await page2.locator('.trace-drawer .ar-panel .ar-seg').count()) === 0)
  assert('B2：图片预览走 <img> 且给 data URL', (await page2.locator('.trace-drawer .ar-panel img.img[src^="data:image/"]').count()) === 1)
  await page2.locator('.trace-drawer .ar-panel .ar-act', { hasText: '保存' }).click()
  await page2.waitForTimeout(300)
  const savedImg = await page2.evaluate(() => window.__PI_STUB__?.saved ?? null)
  assert('B2：图片同样走 artifact_save_as 保存', !!savedImg && savedImg.src === '/tmp/demo-shot.png', JSON.stringify(savedImg ?? null))
  // 关档 = 头部关闭键；关 active（img）回落相邻 html，段带计数同步。
  await page2.locator('.trace-drawer .ar-panel .ar-close').click()
  await page2.waitForTimeout(300)
  assert('B2：关 active 档回落相邻', (await page2.locator('.trace-drawer .ar-panel').count()) === 1 && (await segs.locator('.td-seg-cnt').innerText()).trim() === '1')
  // 叠页签 ✕ 关最后一档：段带整条消失 = 零成本回退。
  await page2.locator('.trace-drawer .td-ftab-wrap .td-ftab-x').click()
  await page2.waitForTimeout(300)
  assert('B2：关完栈段带整条消失', (await page2.locator('.trace-drawer .td-segs').count()) === 0 && (await page2.locator('.trace-drawer .ar-panel').count()) === 0)
  // 清场：引用托盘残留会污染下一段；产物卡由会话数据驱动，无需清。
  await page2.evaluate(() => {
    document.querySelectorAll('.composer .quote-chip .quote-x').forEach((b) => b.click())
  })
  await page2.waitForTimeout(150)

  // ── 9f5. M8 MCP 加载进度（#66）：握手态驱动的对话流临时条 ──
  // 真实链路：后端启动 restore() 逐个同步握手，connectors_list 暴露 discovering/ready/offline；
  // 前端轮询收敛。stub 用 __PI_SEED_CONNS__ 在 app 启动前种状态：前 N 次回 discovering，
  // 之后收敛 settled——断言「正在连接 → 已就绪 → 自毁」完整时间线。
  // 另开一页验证失败分支：有 offline 项时汇总条不自动消失。
  const pageMcp = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  pageMcp.on('pageerror', (e) => flowErrors.push(e.message))
  await pageMcp.addInitScript(`window.__PI_REPLAY_MODE__ = true; window.__PI_REPLAY_ACTIVE__ = true; window.__PI_SEED_CONNS__ = { states: {}, pending: 2 }`)
  await pageMcp.addInitScript(PI_STUB_SCRIPT)
  await pageMcp.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  const strip = pageMcp.locator('.mcp-strip')
  await strip.waitFor({ state: 'visible', timeout: 8000 })
  assert('MCP进度：握手期出现临时条', (await strip.count()) === 1)
  const connText = await strip.locator('.mcp-text').innerText()
  assert('MCP进度：连接态文案「正在连接 N/总数 · 握手中 M」', connText.includes('正在连接 MCP 服务 0/2') && connText.includes('握手中 2'), connText)
  // 默认收起，点开展开分组：未连组列出两位。
  assert('MCP进度：分组默认收起', (await strip.locator('.mcp-groups').count()) === 0)
  await strip.locator('.mcp-head').click()
  await pageMcp.waitForTimeout(150)
  const pendItems = strip.locator('.mcp-group.pend .mcp-item')
  assert('MCP进度：展开后未连分组列出握手中的服务', (await pendItems.count()) === 2, `count=${await pendItems.count()}`)
  const pendNames = (await pendItems.allInnerTexts()).join(',')
  assert('MCP进度：未连分组回显连接器名', pendNames.includes('GitHub') && pendNames.includes('Notion'), pendNames)
  // 收敛：settled 全 ready → 成功条「所有 MCP 服务已就绪」
  await pageMcp.waitForSelector('.mcp-strip.done', { timeout: 8000 })
  const doneText = await pageMcp.locator('.mcp-strip.done .mcp-text').innerText()
  assert('MCP进度：全就绪显示「所有 MCP 服务已就绪」', doneText.includes('所有 MCP 服务已就绪'), doneText)
  await pageMcp.screenshot({ path: path.join(OUT, '46-mcp-ready.png'), animations: 'disabled' })
  // 临时条自毁：就绪态驻留约 3s 后消失，且不落进消息历史。
  await pageMcp.waitForSelector('.mcp-strip', { state: 'detached', timeout: 8000 })
  assert('MCP进度：就绪后临时条自动消失（不落历史）', (await pageMcp.locator('.mcp-strip').count()) === 0)
  assert('MCP进度：临时条不在消息流内部', (await pageMcp.locator('.msgs .mcp-strip').count()) === 0)
  await pageMcp.close()
  // 失败分支：有 offline 项 → 汇总条「已连 N，异常 M」且不自动消失（需要用户处理）。
  const pageMcpBad = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  pageMcpBad.on('pageerror', (e) => flowErrors.push(e.message))
  await pageMcpBad.addInitScript(`window.__PI_REPLAY_MODE__ = true; window.__PI_REPLAY_ACTIVE__ = true; window.__PI_SEED_CONNS__ = { states: { 'c-github': 'offline' }, pending: 1 }`)
  await pageMcpBad.addInitScript(PI_STUB_SCRIPT)
  await pageMcpBad.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await pageMcpBad.waitForSelector('.mcp-strip.failed', { timeout: 8000 })
  const failText = await pageMcpBad.locator('.mcp-strip.failed .mcp-text').innerText()
  assert('MCP进度：有异常项显示「已连 N，异常 M」汇总', failText.includes('已连 1') && failText.includes('异常 1'), failText)
  await pageMcpBad.locator('.mcp-strip.failed .mcp-head').click()
  await pageMcpBad.waitForTimeout(150)
  assert('MCP进度：失败态展开列出已连与异常两组', (await pageMcpBad.locator('.mcp-group.ok').count()) === 1 && (await pageMcpBad.locator('.mcp-group.bad').count()) === 1)
  await pageMcpBad.waitForTimeout(3600)
  assert('MCP进度：失败汇总不自动消失（需用户处理）', (await pageMcpBad.locator('.mcp-strip.failed').count()) === 1)
  await pageMcpBad.screenshot({ path: path.join(OUT, '47-mcp-failed.png'), animations: 'disabled' })
  await pageMcpBad.close()

  // ── 9g. 连接器导入源（Cordis 思想：适配器只归一化，导入恒走 connectors_create 主路径）──
  // 用户原话「把其他的到时插件（接口，抽象化）这种接入进来」：WorkBuddy 的
  // ~/.workbuddy/mcp.json（mcpServers 字典，带 type/url/disabled）形状与本地
  // 完全不同，后端 parse_workbuddy_mcp 归一成规范候选，前端逐项走手工新建
  // 同一条域路径——校验/唯一性/握手零旁路。断言三件事：坏项被挡在门外、
  // 好项归一正确、落库调用与 connectorsCreate 入参完全同构。
  await page2.goto(`http://localhost:${PORT}/#/capabilities?tab=connector`, { waitUntil: 'load' })
  await page2.waitForTimeout(600)
  const importBtn = page2.locator('.cp-toolbar .app-btn', { hasText: '从 WorkBuddy 导入' })
  assert('连接器导入：工具条挂「从 WorkBuddy 导入」', (await importBtn.count()) === 1, `count=${await importBtn.count()}`)
  await importBtn.click()
  await page2.waitForTimeout(600)
  const ciItems = page2.locator('.modal-panel .ci-item')
  assert('连接器导入：弹窗列出全部候选（含不可导入项）', (await ciItems.count()) === 4, `items=${await ciItems.count()}`)
  const ciRoot = (await page2.locator('.modal-panel .ci-root code').innerText().catch(() => '')).trim()
  assert('连接器导入：显示源路径（~ 缩写）', ciRoot === '~/.workbuddy/mcp.json', ciRoot)
  // 不可导入的两项：缺命令 + 与本地重名冲突——置灰、无勾选框、给人话原因。
  const ciOff = await page2.locator('.modal-panel .ci-item.off').count()
  const ciOffText = (await page2.locator('.modal-panel .ci-item.off').allInnerTexts()).join(' | ')
  assert(
    '连接器导入：缺命令/重名冲突项置灰并说明原因',
    ciOff === 2 && ciOffText.includes('缺少启动命令') && ciOffText.includes('不能重复导入'),
    ciOffText.slice(0, 160),
  )
  // 源侧停用的可导入项要带徽标（disabled:true → 「源侧已停用」），但仍可勾。
  const ciOffBadge = (await page2.locator('.modal-panel .ci-src-off').allInnerTexts()).join(',')
  assert('连接器导入：源侧停用项显示徽标但不阻止导入', ciOffBadge.includes('源侧已停用'), ciOffBadge)
  // 默认全选可导入项 = 2 个勾选框。
  const ciChecks = page2.locator('.modal-panel .ci-item .app-check')
  assert('连接器导入：可导入项默认全选（2 个勾选框）', (await ciChecks.count()) === 2, `checks=${await ciChecks.count()}`)
  await page2.screenshot({ path: path.join(OUT, '43-connector-import.png'), animations: 'disabled' })
  await page2.locator('.modal-footer .app-btn', { hasText: '导入所选' }).click()
  await page2.waitForTimeout(800)
  // 逐项走 connectors_create：入参与手工新建完全同构（规范 ConnectorInput，凭据空）。
  const connCreates = await page2.evaluate(() =>
    (window.__PI_STUB__?.argCalls ?? [])
      .filter((c) => c.cmd === 'connectors_create')
      .map((c) => c.args.input),
  )
  assert(
    '连接器导入：每项走 connectors_create 主路径（无批量旁路）',
    connCreates.length === 2 &&
      connCreates.some((i) => i.server_name === 'graphify' && i.transport === 'stdio' && i.command === '/Users/test/.local/bin/graphify-mcp') &&
      connCreates.some((i) => i.server_name === 'team-memory' && i.transport === 'streamable-http' && i.url === 'http://127.0.0.1:18950/mcp'),
    JSON.stringify(connCreates).slice(0, 240),
  )
  assert(
    '连接器导入：凭据不迁移（authorization_token 恒空）',
    connCreates.every((i) => !i.authorization_token),
    JSON.stringify(connCreates.map((i) => i.authorization_token)),
  )
  // 全部导入成功后弹窗自动收，列表刷新出两位新连接器。
  await page2.waitForTimeout(500)
  assert('连接器导入：成功后弹窗关闭', (await page2.locator('.modal-panel .ci-list').count()) === 0)
  const cpItems = (await page2.locator('.cp-item').allInnerTexts()).join(' | ')
  assert(
    '连接器导入：列表回显导入结果',
    cpItems.includes('graphify') && cpItems.includes('team-memory'),
    cpItems.slice(0, 120),
  )
  await page2.screenshot({ path: path.join(OUT, '43b-connector-imported.png'), animations: 'disabled' })
  const dangerIcons = await page2.evaluate(
    () => document.querySelectorAll('.cp-item-actions .cp-mini.danger').length,
  )
  assert('精细化：删除图标未确认前不显示 danger 描边', dangerIcons === 0, `count=${dangerIcons}`)

  const fatal = flowErrors.filter((t) => /Cannot read properties|is not a function|undefined is not/.test(t))
  assert('全流程：无渲染期崩溃', fatal.length === 0, fatal.slice(0, 2).join(' | ').slice(0, 120))
  await page2.close()

  // ── 9c. G4 会话持久化：新开一页（独立桩状态，active=pi-workbench + journal 回放数据），
  // 验证开页自动重建上次会话——user 气泡显示原文（preamble 已剥），assistant 文本回来，
  // 且别的项目段一条都不出现（多项目 journal 不分家）。──
  const page3 = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page3.on('pageerror', (e) => flowErrors.push(e.message))
  await page3.addInitScript(`window.__PI_REPLAY_MODE__ = true; window.__PI_REPLAY_ACTIVE__ = true`)
  await page3.addInitScript(PI_STUB_SCRIPT)
  await page3.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await page3.waitForTimeout(900)
  const replayText = (await page3.locator('.msgs').innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    'G4：开页自动回放上次会话（user 原文 + assistant 文本）',
    replayText.includes('上次让我改索引') && replayText.includes('上次的回复：索引已修好。'),
    replayText.slice(0, 100),
  )
  assert(
    'G4：回放的 user 气泡剥掉了 preamble 前缀（不露项目上下文）',
    replayText.includes('上次让我改索引') && !replayText.includes('pi-workbench 的上下文'),
    replayText.slice(0, 100),
  )
  assert(
    'G4：多项目 journal 不分家——别的项目段不回放',
    !replayText.includes('别的项目探过去的历史消息'),
    replayText.slice(0, 100),
  )
  await page3.screenshot({ path: path.join(OUT, '42-g4-replay.png') })
  await page3.close()

  // ── 9d. G5 Plan 模式：scripted 桩（pi_send 后按内容推流式回复），
  // 验证「+ 菜单开计划模式 → 先出计划卡 → 点开始执行才动工具」的完整链路，
  // 以及 user 气泡不露计划指令、执行后模式自动回落默认（防无限计划循环）。
  // 计划开关不再是顶栏按钮：收进输入框 + 菜单的模式行，chip 回显激活态。──
  const page4 = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page4.on('pageerror', (e) => flowErrors.push(e.message))
  await page4.addInitScript(`window.__PI_SCRIPTED__ = true; window.__PI_REPLAY_ACTIVE__ = true`)
  await page4.addInitScript(PI_STUB_SCRIPT)
  await page4.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await page4.waitForTimeout(800)

  // 会话态经 + 菜单选模式的通路（hero 与 composer 同组件，这里只走 composer）
  const p4PickMode = async (label) => {
    await page4.locator('.composer .cpm-trigger').click()
    await page4.waitForTimeout(200)
    await page4.locator('.cpm-menu .cpm-row', { hasText: '模式' }).click()
    await page4.waitForTimeout(150)
    await page4.locator('.cpm-menu .cpm-row', { hasText: label }).click()
    await page4.waitForTimeout(200)
  }

  // 第一条普通消息：离开落地页，会话态工具条挂着 + 菜单
  const p4Hero = page4.locator('.hero-input-wrap .app-textarea').first()
  await p4Hero.click()
  await page4.keyboard.type('先打个招呼')
  await page4.locator('.hero-send').click()
  await page4.waitForTimeout(900)
  assert(
    'G5：首条普通消息后进入会话流（+ 菜单可见）',
    (await page4.locator('.composer .cpm-trigger').count()) === 1,
    `count=${await page4.locator('.composer .cpm-trigger').count()}`,
  )

  // 开计划模式 → chip 回显激活态 → 发任务 → 先出计划卡（3 步 checklist）
  await p4PickMode('计划')
  assert(
    'G5：计划模式经 + 菜单开启后 chip 回显（激活态有视觉区分）',
    (await page4.locator('.composer .cpm-chip.mode').count()) === 1 &&
      (await page4.locator('.composer .cpm-chip.mode').innerText()).includes('计划'),
    await page4.locator('.composer .cpm-chip.mode').innerText().catch(() => 'none'),
  )
  const p4Composer = page4.locator('.composer .app-textarea').first()
  await p4Composer.click()
  await page4.keyboard.type('修一下索引死锁')
  await page4.locator('.composer .send').click()
  await page4.waitForTimeout(900)
  const p4Steps = await page4.locator('.plan-steps li').count()
  assert(
    'G5：plan 轮先出计划卡（3 步 checklist）',
    (await page4.locator('.plan-card').count()) === 1 && p4Steps === 3,
    `cards=${await page4.locator('.plan-card').count()} steps=${p4Steps}`,
  )
  const sentPlan = await page4.evaluate(() => window.__PI_STUB__.lastSent ?? '')
  assert(
    'G5：下发的正文带计划指令前缀（内核先出计划不动工具）',
    sentPlan.includes('[计划模式]'),
    sentPlan.slice(0, 60),
  )
  const p4Msgs = (await page4.locator('.msgs').innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    'G5：user 气泡不露计划指令（只显示原文）',
    p4Msgs.includes('修一下索引死锁') && !p4Msgs.includes('请先不要调用任何工具'),
    p4Msgs.slice(0, 80),
  )
  assert(
    'G5：计划卡带「开始执行 / 修改计划」两个动作',
    (await page4.getByTitle('按此计划执行（将作为新任务下发）').count()) === 1 &&
      (await page4.getByTitle('把计划步骤放回输入框修改').count()) === 1,
    `exec=${await page4.getByTitle('按此计划执行（将作为新任务下发）').count()} revise=${await page4.getByTitle('把计划步骤放回输入框修改').count()}`,
  )
  await page4.screenshot({ path: path.join(OUT, '43-plan-card.png') })

  // 点开始执行 → 计划卡转 executing，下发执行 prompt（已批准步骤 + 原始任务），开关自动关闭
  await page4.getByTitle('按此计划执行（将作为新任务下发）').click()
  await page4.waitForTimeout(900)
  const sentExec = await page4.evaluate(() => window.__PI_STUB__.lastSent ?? '')
  assert(
    'G5：确认后下发执行 prompt（已批准步骤 + 原始任务）',
    sentExec.includes('计划已确认') &&
      sentExec.includes('原始任务：修一下索引死锁') &&
      sentExec.includes('1. 定位索引死锁根因'),
    sentExec.slice(0, 90),
  )
  assert(
    'G5：执行后模式自动回落默认（chip 消失，防无限计划循环）',
    (await page4.locator('.composer .cpm-chip.mode').count()) === 0,
    'mode chip still there',
  )
  assert(
    'G5：计划卡进入 executing 态（按钮收起、显示执行中）',
    (await page4.locator('.plan-card.executing').count()) === 1 &&
      (await page4.locator('.plan-running').count()) === 1,
    `exec=${await page4.locator('.plan-card.executing').count()}`,
  )
  const p4Msgs2 = (await page4.locator('.msgs').innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    'G5：执行轮回复落进消息流',
    p4Msgs2.includes('已按批准的计划执行'),
    p4Msgs2.slice(-80),
  )
  await page4.screenshot({ path: path.join(OUT, '44-plan-executing.png') })
  await page4.close()

  // ── 9e. G6 消息队列 + mid-turn steer：slow 桩（首轮 1.4s 才 settled）创造
  // streaming 窗口——执行中发第二条进 follow_up 队列、点插话进 steer 队列，
  // 队列 chip 以内核 queue_update 回推为权威；本轮结束后按 steer→followUp
  // 顺序自动消费，且每条都在对话流里得到回复。清空可把文本恢复回输入框。──
  const page5 = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page5.on('pageerror', (e) => flowErrors.push(e.message))
  await page5.addInitScript(`window.__PI_SCRIPTED__ = true; window.__PI_REPLAY_ACTIVE__ = true; window.__PI_SLOW__ = true`)
  await page5.addInitScript(PI_STUB_SCRIPT)
  await page5.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await page5.waitForTimeout(800)

  // 第一条：慢任务，制造 streaming 窗口
  const p5Hero = page5.locator('.hero-input-wrap .app-textarea').first()
  await p5Hero.click()
  await page5.keyboard.type('长任务：重构索引模块')
  await page5.locator('.hero-send').click()
  await page5.waitForTimeout(500)
  const p5Composer = page5.locator('.composer .app-textarea').first()
  await p5Composer.click()
  await page5.keyboard.type('顺便把测试补上')
  // 运行中发送键的位置切换为停止键（对齐主流输入区：同一个圆圈，不并排第二个按钮）。
  assert(
    'G6：运行中发送键位置显示停止键',
    (await page5.locator('.composer .stop').count()) === 1 &&
      (await page5.locator('.composer .send').count()) === 0,
    `stop=${await page5.locator('.composer .stop').count()} send=${await page5.locator('.composer .send').count()}`,
  )

  // 第二条：Enter 排队入队（follow_up）；发送键此刻是停止，不再承担排队。
  await page5.keyboard.press('Enter')
  await page5.waitForTimeout(400)
  const p5RpcTypes = await page5.evaluate(() => window.__PI_STUB__.rpcTypes ?? [])
  assert(
    'G6：streaming 中提交走内核 follow_up 入队',
    p5RpcTypes.includes('follow_up'),
    p5RpcTypes.slice(-4).join(','),
  )
  const p5QueueText = (await page5.locator('.queue-strip').innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    'G6：队列 strip 显示排队中的消息（本轮结束后执行）',
    p5QueueText.includes('排队') && p5QueueText.includes('顺便把测试补上'),
    p5QueueText.slice(0, 80),
  )
  const p5UserBubbles = await page5.locator('.msg-row.user').count()
  assert(
    'G6：排队消息同时落 user 气泡（对话流不断层）',
    p5UserBubbles === 2,
    `bubbles=${p5UserBubbles}`,
  )

  // 插话：steer 队列（下次 LLM 调用前注入）
  await p5Composer.click()
  await page5.keyboard.type('先别动配置')
  await page5.locator('.steer').click()
  await page5.waitForTimeout(300)
  const p5RpcTypes2 = await page5.evaluate(() => window.__PI_STUB__.rpcTypes ?? [])
  assert(
    'G6：插话按钮走内核 steer 注入',
    p5RpcTypes2.includes('steer'),
    p5RpcTypes2.slice(-4).join(','),
  )
  const p5QueueText2 = (await page5.locator('.queue-strip').innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    'G6：插话消息进 steer 段（下一轮模型调用前注入）',
    p5QueueText2.includes('插话') && p5QueueText2.includes('先别动配置'),
    p5QueueText2.slice(0, 100),
  )
  await page5.screenshot({ path: path.join(OUT, '45-queue-steer.png') })

  // 本轮结束：内核按 steer → followUp 顺序自动消费，队列清空、两条都得到回复
  await page5.waitForTimeout(4500)
  assert(
    'G6：本轮结束后队列自动消费完（strip 消失）',
    (await page5.locator('.queue-strip').count()) === 0,
    `strip=${await page5.locator('.queue-strip').count()}`,
  )
  const p5Msgs = (await page5.locator('.msgs').innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    'G6：队列消息按序得到回复（steer 优先于 followUp）',
    p5Msgs.includes('已处理：先别动配置') && p5Msgs.includes('已处理：顺便把测试补上'),
    p5Msgs.slice(-100),
  )
  if (process.env.DBG_PLAN) {
    const dbg = await page5.evaluate(() => ({
      rows: [...document.querySelectorAll('.msg-row.assistant')].map((el) => ({
        usage: !!el.querySelector('.msg-usage'),
        cursor: !!el.querySelector('.cursor'),
        tail: (el.textContent ?? '').slice(0, 24),
      })),
      liveSteps: document.querySelectorAll('.turn-status').length,
      q: window.__PI_STUB__.q,
    }))
    console.log('DBG drained:', JSON.stringify(dbg))
  }
  await page5.screenshot({ path: path.join(OUT, '46-queue-drained.png') })

  // 清空可撤销：再发一个慢任务，流式中排一条 → 清空 → 文本恢复回输入框（不白打一遍字）
  const p5Composer2 = page5.locator('.composer .app-textarea').first()
  await p5Composer2.click()
  await page5.keyboard.type('第二批慢任务')
  await page5.locator('.composer .send').click()
  await page5.waitForTimeout(350)
  await p5Composer2.click()
  await page5.keyboard.type('再排一条')
  // 运行中发送键位置是停止键，排队走 Enter（与手动使用一致）。
  await page5.keyboard.press('Enter')
  await page5.waitForTimeout(300)
  assert(
    'G6：清空前队列里有一条待执行',
    (await page5.locator('.queue-item').count()) === 1,
    `items=${await page5.locator('.queue-item').count()}`,
  )
  await page5.locator('.queue-clear').click()
  await page5.waitForTimeout(300)
  assert(
    'G6：清空后队列 strip 消失',
    (await page5.locator('.queue-strip').count()) === 0,
    `strip=${await page5.locator('.queue-strip').count()}`,
  )
  const p5DraftRestored = await page5.locator('.composer .app-textarea').first().inputValue()
  assert(
    'G6：被清出的文本恢复回输入框',
    p5DraftRestored.includes('再排一条'),
    p5DraftRestored.slice(0, 60),
  )
  // 清空后主任务照常收尾，被清的条目不再被执行（对话流里不出现它的回复）
  await page5.waitForTimeout(2600)
  const p5Msgs2 = (await page5.locator('.msgs').innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    'G6：清空后条目不再执行（无「已处理：再排一条」）',
    !p5Msgs2.includes('已处理：再排一条'),
    p5Msgs2.slice(-80),
  )
  await page5.screenshot({ path: path.join(OUT, '46-queue-clear.png') })

  // 请求链路：气泡下不再有内联入口（右侧轨迹面板已完整覆盖，内联那行是重复占高）。
  // 入口统一收进面板：点 .trace-toggle 展开抽屉，图的断言不变。
  const runEntries = page5.locator('.msgs .run-entry')
  assert(
    '请求链路：气泡下不再重复渲染「运行链路」入口',
    (await runEntries.count()) === 0,
    `entries=${await runEntries.count()}`,
  )
  await page5.locator('.trace-toggle').click()
  await page5.waitForTimeout(500)
  assert('请求链路：点面板入口展开轨迹抽屉', (await page5.locator('.trace-drawer.open').count()) === 1)

  // 注入一轮带团队调度的事件（2026-11-25 融合：一步一框的步骤列表与图同数据源、
  // 信息重复，整块下线；树化 + 成员叶子后这张图就是唯一的「每一步到哪了」视图）。
  // 三种调度形态各来一次，全部对准桩里真实存在的 run_id（agent_team_runs）：
  //   8f3a1c 拆解表命中 + 2 成员收口（叶子）
  //   5b9e44 拆解降级 + 整任务广播 2 成员（警示注记 + 叶子）
  //   7c21de 本机无 pi 仅计划（dim 注记，无叶子）
  await page5.evaluate(() => {
    const emit = (rec) => window.__PI_STUB__.emitPi(rec)
    const t0 = Date.now()
    const runId = 'run-team-tree'
    const base = { runId, runStartedAt: t0, agentId: 'main' }
    emit({ type: 'run_start', ...base, prompt: '派团队修死锁', pi_ts: t0 })
    emit({ type: 'turn_start', ...base, spanId: 'tt', spanKind: 'turn', spanStartedAt: t0 + 1, pi_ts: t0 + 1 })
    emit({ type: 'message_start', message: { role: 'assistant', content: [] }, ...base, spanId: 'tm', parentSpanId: 'tt', spanKind: 'model', spanStartedAt: t0 + 10, pi_ts: t0 + 10 })
    emit({ type: 'tool_execution_start', toolCallId: 'tb', toolName: 'bash', args: { command: 'pnpm test' }, ...base, spanId: 'tb', parentSpanId: 'tm', spanKind: 'tool', spanStartedAt: t0 + 20, pi_ts: t0 + 20 })
    emit({ type: 'tool_execution_end', toolCallId: 'tb', toolName: 'bash', isError: true, result: { content: [{ type: 'text', text: 'exit code 1' }] }, ...base, spanId: 'tb', parentSpanId: 'tm', spanKind: 'tool', spanStartedAt: t0 + 20, spanEndedAt: t0 + 40, pi_ts: t0 + 40 })
    const dispatch = (span, teamRun) => {
      const args = { team_id: 'crew-frontend', task: '按拆解表派发' }
      // toolcall_start 必垫：消息流 chip 由它建，backfillTeamRun 才把
      // team_id/run_id 摘进 PiMsg——dispatchRefs 空转 = 账本没有会话作用域。
      // （旧版靠全局回落蒙对，回落砍掉后这里就是真链路缺口。）
      emit({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', toolCall: { id: span, name: 'team_dispatch' } }, ...base, spanId: span, parentSpanId: 'tm', spanKind: 'tool', spanStartedAt: t0 + 50, pi_ts: t0 + 50 })
      emit({ type: 'tool_execution_start', toolCallId: span, toolName: 'team_dispatch', args, ...base, spanId: span, parentSpanId: 'tm', spanKind: 'tool', spanStartedAt: t0 + 50, pi_ts: t0 + 50 })
      emit({
        type: 'tool_execution_end',
        toolCallId: span,
        toolName: 'team_dispatch',
        args,
        result: { content: [{ type: 'text', text: '已在后台派发团队任务' }], details: { run_id: teamRun, real: true } },
        ...base,
        spanId: span,
        parentSpanId: 'tm',
        spanKind: 'tool',
        spanStartedAt: t0 + 50,
        spanEndedAt: t0 + 60,
        pi_ts: t0 + 60,
      })
    }
    dispatch('td1', '8f3a1c')
    dispatch('td2', '5b9e44')
    dispatch('td3', '7c21de')
    emit({ type: 'message_end', message: { role: 'assistant', content: [] }, ...base, spanId: 'tm', parentSpanId: 'tt', spanKind: 'model', spanStartedAt: t0 + 10, spanEndedAt: t0 + 70, pi_ts: t0 + 70 })
    emit({ type: 'agent_settled', ...base, spanId: 'tt', spanKind: 'turn', spanStartedAt: t0 + 1, spanEndedAt: t0 + 80, runEndedAt: t0 + 80, runStatus: 'ok', pi_ts: t0 + 80 })
  })
  // 叶子数据走 agent_team_runs 轮询（首拍即时触发），留 IPC + 两帧渲染余量
  await page5.waitForTimeout(800)

  const graph = page5.locator('.trace-drawer .run-graph').last()
  const graphNodes = await graph.locator('.rg-node').count()
  const failedNodes = await page5.locator('.trace-drawer .rg-node.is-failed').count()
  // 旧轮次默认折叠成一行（防止长会话把事件列表挤成 0 高），所以只断言当前这一轮：
  // 该轮的每个环节都要有节点，且失败环节单独标红。
  assert('请求链路：抽屉里按节点渲染整条链路', graphNodes >= 5, `nodes=${graphNodes}`)
  assert('请求链路：失败环节独立标红，不被算成完成', failedNodes >= 1, `failed=${failedNodes}`)

  // 树化：层级来自桥侧 parentSpanId——模型挂 turn（turn 不进 stages）得 0 层，
  // 工具挂模型得 1 层。HTML 行列表版用 margin-left 缩进档：类名 d{depth} 与
  // 实际左偏移双锁——缩进方向错了就是整棵树读反了。
  const depthGeom = await graph.evaluate((root) =>
    [...root.querySelectorAll('.rg-node')].map((n) => {
      const cls = typeof n.className === 'object' ? (n.className.baseVal ?? '') : String(n.className)
      const d = Number(cls.match(/\bd(\d)\b/)?.[1] ?? -1)
      return { d, ml: parseFloat(getComputedStyle(n).marginLeft), txtLeft: Math.round(n.querySelector('.txt')?.getBoundingClientRect().left ?? 0) }
    }),
  )
  const modelG = depthGeom.filter((n) => n.d === 0)
  const toolG = depthGeom.filter((n) => n.d === 1)
  assert(
    '轨迹：工具缩进在发起它的模型之下（parentSpanId 树化，d 档 + margin + 文字左缘三重锁）',
    modelG.length > 0 &&
      toolG.length > 0 &&
      modelG.every((n) => n.ml === 0) &&
      toolG.every((n) => n.ml > 0) &&
      Math.min(...toolG.map((n) => n.txtLeft)) > Math.max(...modelG.map((n) => n.txtLeft)),
    JSON.stringify(depthGeom),
  )

  // 成员叶子：8f3a1c 两位 + 5b9e44 降级广播两位 = 至少 4 片，名称取日志真实成员。
  const leafNames = (await graph.locator('.rg-leaf-name').allTextContents()).map((s) => s.trim())
  assert(
    '轨迹：团队调度节点下挂成员收口叶子',
    leafNames.length >= 4 && leafNames.includes('架构师') && leafNames.includes('实现者'),
    `leaves=${leafNames.join('|')}`,
  )
  // 拆解降级必须写成警示注记，不能静默回退成「看起来拆过了」
  const noteWarn = (await graph.locator('.rg-note-line.nt-warn').allTextContents()).map((s) => s.trim()).join('|')
  assert('轨迹：拆解降级挂警示注记（不静默）', noteWarn.includes('拆解降级'), noteWarn)
  // 仅计划运行挂 dim 注记：无 pi 要说原因，不留白
  const noteDim = (await graph.locator('.rg-note-line.nt-dim').allTextContents()).map((s) => s.trim()).join('|')
  assert('轨迹：仅计划运行挂「本机无 pi」注记', noteDim.includes('本机无 pi'), noteDim)
  // 日志已到的运行不许挂等待注记——缺数据才留注记
  const noteWait = (await graph.locator('.rg-note-line.nt-run').allTextContents()).join('|')
  assert('轨迹：日志已到的运行不挂等待注记', !noteWait.includes('调度日志还没有'), noteWait)

  // 二级页签（2026-11-25 用户「这俩块应该分不同 tab」）：步骤 / 原始事件 / 用量
  // 各自一页，不再平铺互抢滚动空间；抽屉头 td-head 已下线（纯重复行）。
  // #43：顶层「智能体」并入这里成为第四页（embed 态）。
  assert(
    '轨迹：抽屉头 td-head 已下线',
    (await page5.locator('.trace-drawer .td-head').count()) === 0,
  )
  const apTabsTxt = await page5.locator('.trace-drawer .ap-tab').allInnerTexts()
  assert(
    '轨迹：二级页签为步骤/智能体/原始事件/用量四页',
    ['步骤', '智能体', '原始事件', '用量'].every((l) => apTabsTxt.some((x) => x.replace(/\s+/g, '').startsWith(l))),
    apTabsTxt.join('/'),
  )
  assert(
    '轨迹：默认在步骤页，原始事件列表不在步骤页',
    (await page5.locator('.trace-drawer .ap-tab.on').innerText()).includes('步骤') &&
      (await page5.locator('.trace-drawer .ap-pane .event-list:visible').count()) === 0,
  )
  await page5.locator('.trace-drawer .ap-tab', { hasText: '原始事件' }).click()
  await page5.waitForTimeout(200)
  assert(
    '轨迹：切到原始事件页后事件列表可见',
    (await page5.locator('.trace-drawer .ap-pane .event-list:visible').count()) === 1,
  )
  await page5.locator('.trace-drawer .ap-tab', { hasText: '用量' }).click()
  await page5.waitForTimeout(200)
  // 用量页 = 当前会话图表（2026-11-25 图表化）：数据与步骤/事件页同源
  // （轨迹事件流 message_end 的 usage），不再读 governance_usage（那是本机历史总量），
  // 「重新统计用量」手动重算也已下线——数据随事件实时到位。
  // 桩自带轮次只有 unknown 模型：注入三条不同形状的定稿行，验逐模型横条、
  // 份额比例与 0-token 保底（聚合口径另有 tests/traceUsage.spec.ts 纯函数覆盖）。
  await page5.evaluate(() => {
    const mk = (provider, model, tokens) =>
      window.__PI_STUB__.emitPi({
        type: 'message_end',
        message: {
          role: 'assistant',
          provider,
          model,
          content: [],
          usage: {
            input: Math.round(tokens * 0.7),
            output: Math.round(tokens * 0.3),
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: tokens,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
        pi_ts: Date.now(),
      })
    mk('openrouter', 'agnes-2.5-flash', 3000)
    mk('ollama', 'qwen2.5-0.5b-instruct', 60)
    mk('openrouter', 'agnes-uncounted', 0)
  })
  await page5.waitForTimeout(300)
  assert(
    '轨迹：用量页画 donut 份额环与 token 构成条',
    (await page5.locator('.trace-drawer .uc-donut').count()) === 1 &&
      (await page5.locator('.trace-drawer .uc-comp').count()) === 1,
  )
  assert(
    '轨迹：环段只给有计量的模型画（0-token 不进环）',
    (await page5.locator('.trace-drawer .uc-arc').count()) >= 2,
    `arcs=${await page5.locator('.trace-drawer .uc-arc').count()}`,
  )
  const ubars = await page5.evaluate(() => {
    const rows = [...document.querySelectorAll('.trace-drawer .ul-row')]
    return rows.map((r) => {
      const track = r.querySelector('.ul-bar')
      const fill = r.querySelector('.ul-bar i')
      if (!track || !fill) return null
      return {
        name: r.querySelector('.ul-name')?.textContent ?? '',
        tw: Math.round(track.getBoundingClientRect().width),
        fw: Math.round(fill.getBoundingClientRect().width),
      }
    })
  })
  assert(
    '轨迹：逐模型图例按份额画横条（非纯文本表）',
    ubars.length >= 3 && ubars.every((x) => x && x.tw > 0 && x.fw > 0 && x.fw <= x.tw),
    JSON.stringify(ubars),
  )
  assert(
    '轨迹：0 token 的模型不消失（保底宽，「有调用没计量」要看得见）',
    ubars.some((x) => x && x.name.includes('agnes-uncounted') && x.fw > 0),
    JSON.stringify(ubars.filter((x) => x?.name.includes('uncounted'))),
  )
  // 「···」溢出菜单仍在，条目只剩 journal 重放（重新统计算子随 governance 口径下线）。
  await page5.locator('.trace-drawer .panel-menu-btn').click()
  await page5.waitForTimeout(200)
  assert(
    '轨迹：溢出菜单只留 journal 重放入口',
    (await page5.locator('.ctx-menu-item', { hasText: '从 journal 重放会话' }).count()) === 1 &&
      (await page5.locator('.ctx-menu-item', { hasText: '重新统计用量' }).count()) === 0,
  )
  await page5.keyboard.press('Escape')
  await page5.waitForTimeout(150)
  await page5.screenshot({ path: path.join(OUT, '47-trace-usage-tab.png') })
  // #43：智能体二级页嵌入形态完整验证——真团队日志（8f3a1c/5b9e44/7c21de）驱动
  // 账本渲染（#53 改造后无标题头、无主理人段），内衬归零（外层 .activity-panel 已有 12px）。
  // ChatView 单点轮询覆盖了 crew-frontend（上面 run-team-tree 三轮派遣引用过），
  // 本页吃 props 喂入——外部覆盖断链时账本自己会掉回自轮路径，这里顺带锁住。
  await page5.locator('.trace-drawer .ap-tab', { hasText: '智能体' }).click()
  await page5.waitForTimeout(400)
  const embLanes = page5.locator('.trace-drawer .agent-lanes.is-embed')
  assert(
    '轨迹：智能体页嵌入态渲染调度账本且隐去标题头与主理人段',
    (await embLanes.count()) === 1 &&
      (await embLanes.locator('.al-head').count()) === 0 &&
      (await embLanes.locator('.al-section').count()) === 1 &&
      (await embLanes.locator('.al-run').count()) === 3,
    `embed=${await embLanes.count()} runs=${await embLanes.locator('.al-run').count()}`,
  )
  // 最新一笔（8f3a1c）自动展开 → 成员行在场；旧账折着只有总账行。
  // 计数必须锁在第一笔上：v-show 折叠的 5b9e44 成员行仍在 DOM（2+2=4），
  // 整页 .al-lane 数出来是四片，断言就失去「谁展开了」的判别力。
  assert(
    '#53：嵌入态最新运行自动展开出成员行（与抽屉外账本同一模型）',
    (await embLanes.locator('.al-run').first().locator('.al-lane').count()) === 2 &&
      (await embLanes.locator('.al-run').first().locator('.al-run-tag.t-bad').innerText()).includes('1 未跑通'),
    `lanes=${await embLanes.locator('.al-run').first().locator('.al-lane').count()}`,
  )
  const embPad = await embLanes.evaluate((el) => getComputedStyle(el).padding)
  assert('轨迹：嵌入态内衬归零', embPad === '0px', `padding=${embPad}`)
  await page5.screenshot({ path: path.join(OUT, '47b-trace-agents-embed.png') })
  // 切回步骤页，后续断言（若有）仍在默认视图。
  await page5.locator('.trace-drawer .ap-tab', { hasText: '步骤' }).click()
  await page5.waitForTimeout(150)
  const geo = await inspectRunGraph(graph)
  assert('请求链路：树行不顶破单行（无文字墙）', geo.tall === 0, `tall=${geo.tall}`)
  assert('请求链路：溢出文字一律 ellipsis 截断（不裸奔）', geo.squeezed === 0, `squeezed=${geo.squeezed}`)
  assert('请求链路：右缘耗时不探出容器', geo.durOut === 0, `durOut=${geo.durOut}`)
  assert('请求链路：图不产生横向溢出', geo.overflow <= 1, `overflow=${geo.overflow}`)
  await page5.locator('.trace-drawer .rg-node.is-failed').first().click()
  await page5.waitForTimeout(150)
  const detailCount = await page5.locator('.trace-drawer .rg-detail').count()
  const rawLen = (await page5.locator('.trace-drawer .rg-raw').innerText().catch(() => '')).length
  assert('请求链路：点节点展开输入/输出/原始事件', detailCount === 1 && rawLen > 10, `raw=${rawLen}`)

  // 抖动闸门：追加事件、每秒耗时刷新都不许挪动既有节点或滚动容器。
  // 曾经的回归是图每帧从环形缓冲全量重建，旧行被淘汰时节点消失、整图缩水一帧上移。
  const shake = await page5.evaluate(async () => {
    const panel = document.querySelector('.trace-drawer .activity-panel')
    if (panel) panel.scrollTop = 0
    // 图区自己也是滚动容器（max-height + overflow:auto）：上一步点节点触发的
    // scrollIntoView 平滑滚动会落在这里，基准同样归零，否则量到的是那段动画。
    const rgBox = document.querySelector('.trace-drawer .run-graphs')
    if (rgBox) rgBox.scrollTop = 0
    const sample = () => {
      const graphs = [...document.querySelectorAll('.trace-drawer .run-graph')]
      const g = graphs.at(-1)
      return {
        run: g?.getAttribute('data-run-id'),
        // 相对 .run-graphs 容器顶部：上方内容的增减会改变视口 top，
        // 但那不是「追加事件推动图」——相对图区容器的位移才守住原闸门意图。
        top: g && rgBox ? Math.round((g.getBoundingClientRect().top - rgBox.getBoundingClientRect().top) * 10) / 10 : null,
        scrollTop: Math.round((panel?.scrollTop ?? 0) * 10) / 10,
        rowsH: g ? Math.round(g.getBoundingClientRect().height) : 0,
        nodes: [...(g?.querySelectorAll('.rg-node') ?? [])].map((n) => ({
          k: n.querySelector('.txt')?.textContent ?? '',
          y: Math.round(n.getBoundingClientRect().top),
        })),
      }
    }
    const emit = (rec) => window.__PI_STUB__.emitPi(rec)
    const runId = 'run-jitter-guard'
    const t0 = Date.now()
    const base = { runId, runStartedAt: t0 }
    emit({ type: 'run_start', ...base, agentId: 'main', prompt: '抖动闸门', pi_ts: t0 })
    // 等新轮次的图挂上、且连续两帧位置一致再取基准：轮次切换会把上一轮从展开图折成一行，
    // 折叠发生在切换后的下一拍，一帧就采样会把「折叠」算成「追加事件挪了图」。
    let before = sample()
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => requestAnimationFrame(r))
      const s = sample()
      if (s.run === runId && s.top === before.top && s.top != null) break
      before = s
    }
    for (let i = 0; i < 3; i++) {
      const t = Date.now()
      const span = { ...base, agentId: 'main', spanId: `guard-${i}`, spanKind: 'tool' }
      emit({ type: 'tool_execution_start', toolCallId: `guard-${i}`, toolName: 'bash', args: { command: 'ls' }, ...span, spanStartedAt: t, pi_ts: t })
      emit({ type: 'tool_execution_end', toolCallId: `guard-${i}`, toolName: 'bash', args: { command: 'ls' }, result: { content: [{ type: 'text', text: 'ok' }] }, ...span, spanStartedAt: t, spanEndedAt: t + 10, pi_ts: t + 10 })
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    }
    const after = sample()
    // 跨过一次每秒耗时刷新：只允许文字变，几何与滚动必须原地不动。
    await new Promise((r) => setTimeout(r, 1300))
    const ticked = sample()
    return { runId, before, after, ticked }
  })
  const samePrefix = (a, b) =>
    a.nodes.length <= b.nodes.length &&
    a.nodes.every((n, i) => n.k === b.nodes[i].k && n.y === b.nodes[i].y)
  assert(
    '请求链路：追加事件既有节点不重排（顺序与坐标不变）',
    shake.after.run === shake.runId && shake.after.nodes.length > shake.before.nodes.length && samePrefix(shake.before, shake.after),
    `before=${shake.before.nodes.map((n) => n.y).join(',')} after=${shake.after.nodes.map((n) => n.y).join(',')}`,
  )
  assert(
    '请求链路：追加事件不推动滚动容器与图位置',
    shake.after.scrollTop === shake.before.scrollTop && shake.after.top === shake.before.top,
    `scroll=${shake.before.scrollTop}→${shake.after.scrollTop} top=${shake.before.top}→${shake.after.top}`,
  )
  assert(
    '请求链路：每秒耗时刷新只改文字，不触发布局',
    shake.ticked.nodes.length === shake.after.nodes.length &&
      shake.ticked.rowsH === shake.after.rowsH &&
      shake.ticked.top === shake.after.top &&
      shake.ticked.scrollTop === shake.after.scrollTop &&
      samePrefix(shake.after, shake.ticked),
    `rowsH=${shake.after.rowsH}→${shake.ticked.rowsH} top=${shake.after.top}→${shake.ticked.top}`,
  )

  await page5.screenshot({ path: path.join(OUT, '49-run-graph-1440.png') })
  await page5.close()

  // ── 9e2. #33 对话流团队派遣卡（WorkBuddy 截图形态）：成功派遣行不再是
  // 一行折叠工具条，而是头像堆叠 + 成员一行的实时卡。数据链是
  // 「工具行秒回 run_id → 后台逐拍落 .pi/teams/<id>.jsonl → ChatView 单点
  // 轮询喂给卡片」，所以这里用桩的 liveLog 逐拍追加，走真实的 4s 轮询窗口。
  // 断言四件事：头部实时标、起止并一行、收口停圈、SuggestChips 抑制与恢复、
  // 卡片增长贴底跟随（用户原话「页面应该等待滚动显示」）。
  const pageTdc = await browser.newPage({ viewport: { width: 1440, height: 420 } })
  pageTdc.on('pageerror', (e) => flowErrors.push(e.message))
  await pageTdc.addInitScript(`window.__PI_SCRIPTED__ = true; window.__PI_REPLAY_ACTIVE__ = true`)
  await pageTdc.addInitScript(PI_STUB_SCRIPT)
  await pageTdc.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await pageTdc.waitForTimeout(600)
  await pageTdc.locator('.hero-input-wrap .app-textarea').first().click()
  await pageTdc.keyboard.type('派团队重构分道视图')
  await pageTdc.locator('.hero-send').click()
  // 默认回合 320ms 落定
  await pageTdc.waitForTimeout(700)
  // runId 信封必带：步骤条的 `currentRunToolCalls` 按信封 runId 过滤，裸事件
  // （无 runId）走 buildLegacy——步骤条整条不渲染，#47 的「派遣卡在时两行隐藏」
  // 就没有承载体（strip=0 的假失败，2026-11-27 首跑）。
  const tdcEmit = (rec) => pageTdc.evaluate((r) => window.__PI_STUB__.emitPi({ runId: 'tdc-run-1', ...r }), rec)
  // 先垫一段长文本再派遣：文本必须在卡片**之前**——text_delta 在 chip 之后到达
  // 会新建流式消息排在卡片下面，卡片就不是末条元素，贴底断言测的是别的东西。
  await tdcEmit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: '先看现状。\n\n第二行。\n\n第三行。\n\n第四行。\n\n第五行。\n\n第六行。\n\n第七行。\n\n第八行。\n\n第九行。\n\n第十行。' },
    pi_ts: Date.now(),
  })
  await tdcEmit({ type: 'message_end', message: { role: 'assistant', content: [] }, pi_ts: Date.now() })
  // #47 去重锁的弹药：给派遣轮垫一条思考——没有它，step-reason 本来就空，
  // 「派遣卡在时推理行必须隐藏」的断言就成了永真假锁（断言纪律：禁松断言）。
  // 必须垫在 toolcall_start **之前**且自带 thinking_end：流式件排在 chip 之后
  // 会复活流式态，把派遣卡永久钉在 live，后面的收口断言就全废了。
  await tdcEmit({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_delta', delta: '按指令派团队，拆解交给牵头人。' },
    pi_ts: Date.now(),
  })
  await tdcEmit({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_end', content: '按指令派团队，拆解交给牵头人。' },
    pi_ts: Date.now(),
  })
  // #78 断言弹药：垫一条**普通**工具行。`turnSteps` 把派遣卡排除在外（#33 口径），
  // 只有派遣行的轮子 turnSteps=0 → `procCollapsible` 为假 → `.turn-head` 压根不渲染，
  // 「团队执行中」就没有承载体（断言纪律：被断言行先垫弹药，2026-11-27 首跑教训）。
  await tdcEmit({
    type: 'message_update',
    assistantMessageEvent: { type: 'toolcall_start', toolCall: { id: 'tdc-read', name: 'read' } },
    pi_ts: Date.now(),
  })
  await tdcEmit({
    type: 'tool_execution_start',
    toolCallId: 'tdc-read', toolName: 'read',
    args: { path: 'src/views/TeamsView.vue' },
    pi_ts: Date.now(),
  })
  await tdcEmit({
    type: 'tool_execution_end',
    toolCallId: 'tdc-read', toolName: 'read', isError: false,
    result: { content: [{ type: 'text', text: 'ok' }], details: {} },
    pi_ts: Date.now(),
  })
  await tdcEmit({
    type: 'message_update',
    assistantMessageEvent: { type: 'toolcall_start', toolCall: { id: 'tdc-1', name: 'team_dispatch' } },
    pi_ts: Date.now(),
  })
  await tdcEmit({
    type: 'tool_execution_start',
    toolCallId: 'tdc-1', toolName: 'team_dispatch',
    args: { team_id: 'crew-frontend', task: '重构分道视图并补后端日志读取' },
    pi_ts: Date.now(),
  })
  await tdcEmit({
    type: 'tool_execution_end',
    toolCallId: 'tdc-1', toolName: 'team_dispatch', isError: false,
    result: { content: [{ type: 'text', text: '已派出团队「前端专家团」，运行 #live-1 已在后台启动。' }], details: { run_id: 'live-1', team_id: 'crew-frontend', real: true, async: true } },
    pi_ts: Date.now(),
  })
  // 落定必须在全部 message_update 之后：text_delta 会复活流式态，先发的
  // agent_settled 等于没发——streaming 卡 true 时 row.live 恒真，
  // dispatchPending 把派遣卡永久钉在「执行中」，收口断言永远等不到 ok 标。
  await tdcEmit({ type: 'agent_settled', pi_ts: Date.now() })
  await pageTdc.waitForTimeout(400)
  // #47 结论条语义（用户原话「不应该显示直接结束 了吧」）：牵头轮落定 ≠ 团队
  // 跑完。run_start 未到 = 未收口 = teamLive，轨迹抽屉的结论条必须显
  // 「已派遣 · 团队仍在后台执行」，不许写「本轮完成 … 全部正常结束」。
  await pageTdc.locator('.trace-toggle').click()
  await pageTdc.waitForTimeout(500)
  const vdTdc = pageTdc.locator('.trace-drawer .verdict-strip')
  const vdTdcText = (await vdTdc.innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    '#71：团队未收口时结论条显「运行中」不显「本轮完成」',
    (await vdTdc.count()) === 1 && vdTdcText.includes('运行中') && !vdTdcText.includes('本轮完成') && !vdTdcText.includes('已派遣'),
    vdTdcText,
  )
  assert(
    '#71：运行中态给后台口径（团队仍在后台执行）',
    vdTdcText.includes('团队仍在后台执行'),
    vdTdcText,
  )
  await pageTdc.screenshot({ path: path.join(OUT, '52-tdc-dispatched-verdict.png') })
  await pageTdc.locator('.trace-toggle').click()
  await pageTdc.waitForTimeout(300)
  const tdc = pageTdc.locator('.msgs .tdc')
  assert('#33：成功的 team_dispatch 行渲染成派遣卡', (await tdc.count()) === 1, `tdc=${await tdc.count()}`)
  // 首拍前（liveLog 空）：整卡「正在启动」，不猜成员也不编「执行中」
  assert('#33：日志未到显「正在启动…」', (await tdc.locator('.tdc-live-tag').innerText()).includes('正在启动'))
  // #47 去重 → #54 口径（用户原话「消息还是乱七八糟」+「上面一点东西可以不用」）：
  // 推理/返回两行已全局下线，四张嘴问题从根上裁掉——这里锁的是派遣卡在场时
  // 步骤条仍只有一行收据（chip 行），且消息流的思考/结果各自只出现一次。
  assert(
    '#54：派遣卡在场时步骤条只有一行收据（无推理/返回复述）',
    (await pageTdc.locator('.step-strip').count()) === 1 &&
      (await pageTdc.locator('.step-reason').count()) === 0 &&
      (await pageTdc.locator('.step-return').count()) === 0 &&
      (await pageTdc.locator('.step-strip > *').count()) === 1,
    `strip=${await pageTdc.locator('.step-strip').count()} children=${await pageTdc.locator('.step-strip > *').count()}`,
  )
  // 垫的思考弹药仍在（L3759 注释）：Think 行是它唯一的落点，出现且只有一条。
  assert(
    '#47：派遣轮的思考只落消息流思考行一处（#76 后标题显「思考」）',
    (await pageTdc.locator('.msgs .crow', { hasText: '思考' }).count()) === 1,
  )
  const tdcNearBottom = async () => pageTdc.evaluate(() => {
    const el = document.querySelector('.msgs')
    if (!el) return -1
    return Math.round(el.scrollHeight - el.scrollTop - el.clientHeight)
  })
  // 成员区自动展开（运行中的卡片折叠着 = 用户只看到一行转圈，真机截图实证）：
  // live 态到达即展开，不需要手动 click——也就不再有「click 滚离底部松贴底锁」
  // 的旧坑，逐拍增长全程走自动跟随。
  await pageTdc.waitForTimeout(200)
  assert('#33：运行中成员区自动展开', await tdc.locator('.tdc-body').isVisible())
  // 策略行 v-if="run"：日志未到（run=null）时它压根不渲染，断言必须排在 run_start 之后。
  // 病灶④的噪声丢弃锁在 messageListToolRow.spec.ts（带弹药的结构锁）——
  // 这里不重复断言：派遣轮本身没有卡后文本，无弹药的负断言是永真假锁。
  // 收据头几何锁：类别胶囊、团名、实时标、caret 同行；展开体与标题左缘对齐。
  const tdcGeo = await tdc.evaluate((root) => {
    const box = (sel) => {
      const el = root.querySelector(sel)
      return el ? el.getBoundingClientRect() : null
    }
    return {
      kind: box('.tdc-kind'),
      title: box('.tdc-title'),
      tag: box('.tdc-live-tag'),
      caret: box('.tdc-caret'),
      body: box('.tdc-body'),
    }
  })
  const sameRow = (a, b) => !!a && !!b && Math.abs((a.top + a.bottom) / 2 - (b.top + b.bottom) / 2) <= 4
  assert(
    '#33：派遣头四件同行（胶囊/标题/实时标/caret）',
    sameRow(tdcGeo.kind, tdcGeo.title) && sameRow(tdcGeo.title, tdcGeo.tag) && sameRow(tdcGeo.tag, tdcGeo.caret),
    JSON.stringify(Object.fromEntries(Object.entries(tdcGeo).map(([k, v]) => [k, v && Math.round((v.top + v.bottom) / 2)]))),
  )
  assert(
    '#33：类别胶囊不侵入标题',
    !!tdcGeo.kind && !!tdcGeo.title && tdcGeo.kind.right <= tdcGeo.title.left + 1,
    `kindR=${Math.round(tdcGeo.kind?.right)} titleL=${Math.round(tdcGeo.title?.left)}`,
  )
  // 展开体铺满卡片内容缘（在类别胶囊正下方），标题被胶囊右推，故对齐基准是胶囊左缘
  // （=卡片内容缘），不是标题左缘。
  assert(
    '#33：展开体左缘对齐卡片内容缘（胶囊左缘）',
    !!tdcGeo.body && !!tdcGeo.kind && Math.abs(tdcGeo.body.left - tdcGeo.kind.left) <= 2,
    `bodyL=${Math.round(tdcGeo.body?.left)} kindL=${Math.round(tdcGeo.kind?.left)}`,
  )
  const appendLive = (row) => pageTdc.evaluate((r) => {
    window.__PI_STUB__.liveLog = [...(window.__PI_STUB__.liveLog ?? []), { run_id: 'live-1', at: Date.now(), ...r }]
  }, row)
  // 第一拍：run_start——头部换成团名 + 成员数；全员未开跑时实时标显
  // 「2 待执行」——旧口径的「0 执行中 · 0 完成」把「发生了什么」抹成零。
  await appendLive({ type: 'run_start', team: '前端专家团', strategy: 'sequential', lead: '架构师', members: ['架构师', '实现者'], task: '重构分道视图并补后端日志读取' })
  await pageTdc.waitForTimeout(4400)
  const tdcHead = await tdc.locator('.tdc-title').innerText()
  assert('#33：run_start 到达后显团名', tdcHead.includes('前端专家团'), tdcHead.replace(/\s+/g, ' '))
  // 效果图口径：运行中右槽是灰 mono 计数「done/总数」，不是零值档文字标
  assert('#33：全员未开跑显「0/2 完成」', (await tdc.locator('.tdc-count').innerText()).includes('0/2 完成'), await tdc.locator('.tdc-count').innerText())
  assert('#33：类别胶囊到位', (await tdc.locator('.tdc-kind').count()) === 1)
  const stratText = (await tdc.locator('.tdc-strategy').innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    '派遣卡：头部策略行（顺序·N 位·失败即停·看门狗，对齐效果图 receipt-meta）',
    stratText.includes('顺序') && /\d+ 位/.test(stratText) && stratText.includes('失败即停') && stratText.includes('看门狗'),
    stratText,
  )
  // SuggestChips 抑制：派遣未收口时延续问题是伪命题（本轮 agent_settled 已发，
  // 推荐照常到达——芯片必须被藏住，不能挂在跑着的团队上面）。
  await tdcEmit({ type: 'entry_appended', entry: { type: 'custom', customType: 'pi_suggest', data: { suggestions: ['接着做甲', '给甲补测试'] } }, pi_ts: Date.now() })
  await pageTdc.waitForTimeout(300)
  assert('#33：团队未收口前 SuggestChips 不出现', (await pageTdc.locator('.suggest-chip').count()) === 0)
  // 第二拍：架构师开跑——起止必须并成同一行（双渲染回归锁的对话流版本）
  await appendLive({ type: 'member_start', member: '架构师', label: '架构师', round: 1, sub_task: '审查全项目问题报告稿：核查证据可复核性（文件路径/行号）、问题定级合理性、描述准确性与覆盖完整性，逐条给出 PASS 或 REVISE 决定并给出修改意见。' })
  await pageTdc.waitForTimeout(4400)
  const archRows = tdc.locator('.tdc-row', { hasText: '架构师' })
  assert('#33：member_start 后架构师只有一行（起止并一行）', (await archRows.count()) === 1, `rows=${await archRows.count()}`)
  // 真机长子任务几何锁：百字拆解必须压成单行，不许叠成文字墙。
  const subGeo = await archRows.first().evaluate((row) => {
    const el = row.querySelector('.tdc-sub')
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { h: Math.round(r.height), clipped: el.scrollWidth > el.clientWidth + 2, span: Math.round(r.width) }
  })
  assert('派遣卡：长子任务压单行（不叠成文字墙）', !!subGeo && subGeo.h <= 22 && subGeo.clipped, JSON.stringify(subGeo))
  assert('#33：在途成员显「执行中」且转圈', (await archRows.first().locator('.tdc-status').innerText()).includes('执行中') && (await archRows.first().locator('.tdc-spin').count()) === 1)
  assert('#33：收据计数随 done 走（架构师未收口仍「0/2 完成」）', (await tdc.locator('.tdc-count').innerText()).includes('0/2 完成'), await tdc.locator('.tdc-count').innerText())
  // #78（2026-11-28 截图「团队明明还在跑，这边收据已经收了」）：牵头轮已落定
  // （streaming=false）而派遣未收口——轮次收口头不许盖绿章「已完成」，composer
  // 状态行也不许退回「Enter 发送」，两处都要停在等待态。
  // B1-b②（静/动两点制）：等待档从 state-live 拆出独立 state-wait——
  // 判据跟形态同步改，锁的语义（不盖绿章、停活体色）一字不动。
  const turnHeadTdc = pageTdc.locator('.msgs .proc-head.turn-head')
  const headState = async () => (await turnHeadTdc.locator('.crow-title').innerText()).trim()
  assert(
    '#78：派遣未收口时轮次收口头显「团队执行中」（不显「已完成」）',
    (await turnHeadTdc.count()) === 1 &&
      (await headState()) === '团队执行中' &&
      (await turnHeadTdc.getAttribute('class')).includes('state-wait') &&
      !(await turnHeadTdc.getAttribute('class')).includes('state-ok'),
    `head=${await headState().catch(() => 'missing')} cls=${await turnHeadTdc.getAttribute('class')}`,
  )
  assert(
    '#78：等待态不盖耗时章（收据行只有步数）',
    (await turnHeadTdc.locator('.crow-summary').innerText()).includes('1 步工具调用') &&
      !(await turnHeadTdc.locator('.crow-summary').innerText()).match(/秒|分/),
    await turnHeadTdc.locator('.crow-summary').innerText().catch(() => 'missing'),
  )
  const composerStTdc = pageTdc.locator('.input-wrap .composer-status')
  assert(
    '#78：composer 状态行停在「团队执行中…」并带转圈（发送键变绿不等于收工）',
    (await composerStTdc.count()) === 1 &&
      (await composerStTdc.innerText()).includes('团队执行中') &&
      (await composerStTdc.locator('.spinner').count()) === 1 &&
      (await composerStTdc.getAttribute('class')).includes('waiting'),
    `txt=${await composerStTdc.innerText().catch(() => 'missing')} cls=${await composerStTdc.getAttribute('class')}`,
  )
  assert('#78：等待态发送键确已变绿（证明「绿键」不是收口信号，状态行才是）', (await pageTdc.locator('.input-wrap .send').count()) === 1)
  // S1：团队后台态（streaming=false）发送钮旁并存停止键——中途停有落点；
  // 发送键语义已切「插话给团队」。
  assert(
    'S1：团队执行态停止键与发送键并存且 title 为插话',
    (await pageTdc.locator('.input-wrap .stop.stop-side').count()) === 1 &&
      (await pageTdc.locator('.input-wrap .send').getAttribute('title')) === '插话给团队',
    `stopSide=${await pageTdc.locator('.input-wrap .stop.stop-side').count()}`,
  )
  // 第三拍：架构师收口——同一行换成产出态，不新增行；头部档只列非零项
  await appendLive({ type: 'member_end', member: '架构师', label: '架构师', round: 1, ok: true, output: '## REVISE 复核\n\n4/4 项已修正并逐条实测复核，其中 2 处属**真人给出的修正与实测存在口径差异**（src/views/MdView.vue 的 "title"、"MdView (Vue3+Tauri2) 全项目问题检查报告"，"date":"2026-11-29"，"sections":"[架构…', duration_ms: 90000, tokens: 4200, sub_task: '审查全项目问题报告稿：核查证据可复核性（文件路径/行号）、问题定级合理性、描述准确性与覆盖完整性，逐条给出 PASS 或 REVISE 决定并给出修改意见。' })
  await pageTdc.waitForTimeout(4400)
  assert('#33：收口仍是一行，右列换「完成」（收据词表）', (await archRows.count()) === 1 && (await archRows.first().locator('.tdc-status').innerText()).includes('完成'))
  // 长产出默认收起：成员主行保持单行，点行尾键才出全文。
  // S3：成功成员展开体是 markdown 容器（.tdc-out-md），不再是纯文本 .tdc-out。
  assert('派遣卡：默认不出产出全文（一成员一行）', (await archRows.first().locator('.tdc-out-md, .tdc-out').count()) === 0)
  await archRows.first().locator('.tdc-out-toggle').click()
  const outGeo = await archRows.first().evaluate((row) => {
    const el = row.querySelector('.tdc-out-md')
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { h: Math.round(r.height), wrapped: el.scrollWidth <= el.clientWidth + 2, text: (el.textContent || '').length, h2: !!el.querySelector('h2,h3,strong,li,pre') }
  })
  // 几何锁：多行、不横向溢出、长文本在场；且确实渲染出了结构元素（非纯文本一坨）
  assert('派遣卡：点开产出全文可读且结构化（换行不裁断）', !!outGeo && outGeo.h > 22 && outGeo.wrapped && outGeo.text > 80 && outGeo.h2, JSON.stringify(outGeo))
  const rowGeo = await archRows.first().evaluate((row) => {
    const sub = row.querySelector('.tdc-sub')
    const r = sub?.getBoundingClientRect()
    return { h: r ? Math.round(r.height) : 0, clipped: !!sub && sub.scrollWidth > sub.clientWidth + 2 }
  })
  assert('派遣卡：长子任务与状态同行且省略', rowGeo.h <= 22 && rowGeo.clipped, JSON.stringify(rowGeo))
  // sequential 第二拍间隙：架构师已收口、实现者还没开跑（queued）——头部走
  // 效果图收据计数「done/总数」，零值档文字标不存在。
  const tdcCount3 = await tdc.locator('.tdc-count').innerText()
  assert('#33：间隙态收据计数「1/2 完成」', tdcCount3.includes('1/2 完成'), tdcCount3)
  // 末拍：实现者收口 + run_end——整卡停圈绿色「已完成」；推荐抑制解除
  await appendLive({ type: 'member_start', member: '实现者', label: '实现者', round: 1, sub_task: '按契约写分道视图' })
  await appendLive({ type: 'member_end', member: '实现者', label: '实现者', round: 1, ok: true, output: '分道视图已落地。', duration_ms: 60000, tokens: 2300, sub_task: '按契约写分道视图' })
  await appendLive({ type: 'run_end', strategy: 'sequential' })
  await pageTdc.waitForTimeout(4400)
  assert('#33：run_end 后整卡收口显「已完成」', (await tdc.locator('.tdc-live-tag.ok').innerText()).includes('已完成'))
  // #78 反转锁：团队真收口后，等待态必须让位给收口态——否则「团队执行中」
  // 就成了永久红灯，比原来的假绿更糟。收口头转绿章、composer 退回快捷键提示。
  // B1-b②：等待档拆成 state-wait，不常驻判据同时排除 live 与 wait 两档。
  assert(
    '#78：run_end 后轮次收口头转「已完成」+ state-ok（等待态不常驻）',
    (await headState()) === '已完成' &&
      (await turnHeadTdc.getAttribute('class')).includes('state-ok') &&
      !(await turnHeadTdc.getAttribute('class')).includes('state-live') &&
      !(await turnHeadTdc.getAttribute('class')).includes('state-wait'),
    `head=${await headState().catch(() => 'missing')} cls=${await turnHeadTdc.getAttribute('class')}`,
  )
  assert(
    '#78：run_end 后 composer 退回快捷键提示（等待标记清除）',
    !(await composerStTdc.innerText()).includes('团队执行中') &&
      !(await composerStTdc.getAttribute('class')).includes('waiting'),
    `txt=${await composerStTdc.innerText().catch(() => 'missing')} cls=${await composerStTdc.getAttribute('class')}`,
  )
  assert('#33：收口后 SuggestChips 恢复', (await pageTdc.locator('.suggest-chip').count()) === 2, `chips=${await pageTdc.locator('.suggest-chip').count()}`)
  // #51 收口结论常驻行（用户「结论要直接在这边显示，而不是到智能体那边看」）：
  // 全成功的卡收口后常驻「全部 N 位成员完成」，且在成员区之外——折叠着也看得见。
  const vOk = tdc.locator('.tdc-verdict')
  assert(
    '#51：成功卡收口结论常驻「全部 2 位成员完成」（不展开、不开抽屉）',
    (await vOk.count()) === 1 &&
      (await vOk.isVisible()) &&
      (await vOk.locator('.tdc-verdict-sum').innerText()).includes('全部 2 位成员完成') &&
      (await vOk.locator('.tdc-verdict-list').count()) === 0,
    await vOk.innerText().catch(() => 'missing'),
  )
  // 结论行不住在折叠体里（.tdc-body 之外）——折叠头下面直接可见。
  assert(
    '#51：结论行在成员区之外（折叠态也常驻）',
    await tdc.evaluate((root) => {
      const v = root.querySelector('.tdc-verdict')
      const body = root.querySelector('.tdc-body')
      return !!v && !!body && !body.contains(v)
    }),
  )
  // 病灶③：跑完必须把结果摊在卡上（sequential 尾棒 = 终稿）。产出埋进成员行
  // 等于没有——用户判退项「没有把结果汇总出来最后显示」。
  const fin = tdc.locator('.tdc-final')
  const finText = (await fin.innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    '派遣卡：收口摊出「结果汇总」（sequential 取末位 done 成员终稿）',
    (await fin.count()) === 1 && await fin.isVisible() && finText.includes('结果汇总') && finText.includes('分道视图已落地'),
    finText,
  )
  // 用户定序：汇总压整卡最底——结论行、成员列表在上，终稿收尾。
  const tdcOrder = await tdc.evaluate((root) =>
    [...root.querySelectorAll('.tdc-verdict, .tdc-body, .tdc-final')].map((e) => e.className),
  )
  assert(
    '派遣卡：区块序 = 结论 → 成员区 → 结果汇总（汇总在最底）',
    tdcOrder.join('|') === 'tdc-verdict ok|tdc-body|tdc-final',
    tdcOrder.join('|'),
  )
  // 滚动跟随：卡片展开体是末条元素，成员行逐拍变高必须滚进视口（贴底距离 < 一屏）。
  // 视口故意压到 420px 让消息流必然溢出，否则「距底」没有判别力。
  const tdcBottomGap = await tdcNearBottom()
  assert('#33：派遣卡增长后仍贴底（等待滚动显示）', tdcBottomGap >= 0 && tdcBottomGap < 420, `gap=${tdcBottomGap}`)

  // 失败结局回归锁（2026-11-26 真机截图：轨迹树里队长「未跑通」红标，对话流
  // 卡片却先「0 执行中 · 0 完成」再切绿色「已完成」——失败被抹成成功，
  // 用户原话「又是这样。一下就没了」）。sequential + stop 策略下成员失败
  // 即刻 run_aborted，卡片必须收口成红色「1 未跑通」，不许绿、不许转圈。
  await tdcEmit({
    type: 'message_update',
    assistantMessageEvent: { type: 'toolcall_start', toolCall: { id: 'tdc-2', name: 'team_dispatch' } },
    pi_ts: Date.now(),
  })
  await tdcEmit({
    type: 'tool_execution_start',
    toolCallId: 'tdc-2', toolName: 'team_dispatch',
    args: { team_id: 'crew-frontend', task: '排查死锁并修复' },
    pi_ts: Date.now(),
  })
  await tdcEmit({
    type: 'tool_execution_end',
    toolCallId: 'tdc-2', toolName: 'team_dispatch', isError: false,
    result: { content: [{ type: 'text', text: '已派出团队「代码小队」，运行 #live-2 已在后台启动。' }], details: { run_id: 'live-2', team_id: 'crew-frontend', real: true, async: true } },
    pi_ts: Date.now(),
  })
  await tdcEmit({ type: 'agent_settled', pi_ts: Date.now() })
  await pageTdc.evaluate((r) => {
    window.__PI_STUB__.liveLog = [
      ...(window.__PI_STUB__.liveLog ?? []),
      // #76：member_end 用旧 journal 形状——原始键 `e:chief` + `成员「键」原因` 前缀
      // （扩展曾这么写，2026-11-28 截图病灶）。label 仍带人名，显示层必须点名不泄键。
      { run_id: 'live-2', at: Date.now() - 3000, type: 'run_start', team: '代码小队', strategy: 'sequential', lead: 'e:chief', members: ['e:chief', 'e:dev'] },
      { run_id: 'live-2', at: Date.now() - 2000, type: 'member_start', member: 'e:chief', label: '代码小队队长' },
      { run_id: 'live-2', at: Date.now() - 1000, type: 'member_end', member: 'e:chief', label: '代码小队队长', ok: false, output: '成员「e:chief」超时（>90s）被回收' },
      { run_id: 'live-2', at: Date.now() - 900, type: 'run_aborted', reason: '成员失败，按 stop 策略停止后续交接' },
    ]
  })
  await pageTdc.waitForTimeout(4400)
  const tdc2 = pageTdc.locator('.msgs .tdc').nth(1)
  assert('#33：失败收口显红色「1 未跑通」（不抹成已完成）', (await tdc2.locator('.tdc-live-tag.bad').innerText()).includes('1 未跑通'), await tdc2.locator('.tdc-live-tag').innerText())
  assert('#33：失败卡不显绿色对勾', (await tdc2.locator('.tdc-live-tag.ok').count()) === 0)
  // #51：失败结论直接写在卡上——谁没跑通、为什么（member_end.output 带真因），
  // 不许用户再去智能体页翻。明细行 = 「名字：原因首行」。
  const vBad = tdc2.locator('.tdc-verdict.bad')
  const vBadSum = (await vBad.locator('.tdc-verdict-sum').innerText()).replace(/\s+/g, ' ')
  const vBadDetails = (await vBad.locator('.tdc-verdict-list li').allTextContents()).map((s) => s.replace(/\s+/g, ' ').trim())
  assert(
    '#51：失败卡结论「1 位成员未跑通 · 0 完成」（sequential 失败即停，第二人没轮到）',
    (await vBad.count()) === 1 && vBadSum.includes('1 位成员未跑通') && vBadSum.includes('0 完成'),
    vBadSum,
  )
  assert(
    '#51：失败卡明细点名「代码小队队长：超时（>90s）被回收」（原因来自产出真因）',
    vBadDetails.length === 1 && vBadDetails[0].startsWith('代码小队队长：') && vBadDetails[0].includes('超时'),
    vBadDetails.join('|'),
  )
  // #76（2026-11-28 截图）：夹具的 output 是旧 journal 形状「成员「e:chief」超时…」——
  // 显示层必须剥掉前缀只留原因，整张卡（含展开成员行）不许漏出原始键。
  const tdc2Full = (await tdc2.innerText()).replace(/\s+/g, ' ')
  assert(
    '#76：失败原因剥前缀——卡内无「e:」原始键也无「成员「」包裹（名字只点一次）',
    !tdc2Full.includes('e:') && !tdc2Full.includes('成员「'),
    tdc2Full.slice(0, 200),
  )
  assert(
    '#76：明细原因 = 剥前缀后的纯原因（不重复点名）',
    vBadDetails[0] === '代码小队队长：超时（>90s）被回收',
    vBadDetails[0],
  )

  // ── 第十九轮真机截图回归锁 ①：空白流式块不渲染游离光标 ──
  // 内核在工具调用之间发 "\n" 文本块，旧模板 `m.streaming && m.text` 给空串
  // 也建流式块 → 卡上方孤零零一条 ▍竖线（2026-11-26 截图病灶）。判据改 trim()
  // 后空白块整块不渲染；等待信号由本轮状态行承载，不需要光标空壳。
  await tdcEmit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: '\n' },
    pi_ts: Date.now(),
  })
  await pageTdc.waitForTimeout(400)
  assert('#33：空白流式块不渲染游离光标', (await pageTdc.locator('.msgs .cursor').count()) === 0)
  // 收尾把这条空消息结掉，不污染后续断言
  await tdcEmit({ type: 'message_end', message: { role: 'assistant', content: [] }, pi_ts: Date.now() })
  await tdcEmit({ type: 'agent_settled', pi_ts: Date.now() })
  await pageTdc.waitForTimeout(300)

  // 第十九轮真机截图回归锁 ②：派遣卡不计入「过程 · N 步」。整轮只有 team_dispatch
  // 一个工具时，旧口径 turnSteps=1 → 「过程 · 1 步工具调用」头下挂着一张点不开
  // 的空折叠 + 裸露明细行（截图里卡下的重复行）。卡本身就是那一步的完整呈现。
  // #78 后计数基准从 0 抬到 1：第一回合为给等待态找承载体垫了一条普通工具行（read），
  // 那一个折叠头属于它；派遣-only 的第二回合与纯文本的第三回合必须都不新增。
  // 派遣若被算进步骤，这里就是 2 个——原回归形态照样被抓。
  const procHeadsNow = await pageTdc.locator('.msgs .crow.proc-head').count()
  assert(
    '#33：派遣-only 轮不出现「过程」折叠头（全页仅 #78 弹药那 1 个）',
    procHeadsNow === 1,
    `heads=${procHeadsNow}`,
  )

  // 第十九轮真机截图回归锁 ③：陈旧孤儿 run = 僵死，卡片停转圈显红「调度中断」。
  // 真机 run #855efdb3：内核 agent_settled 后 95s 退出，后台 dispatch 链蒸发——
  // run 停在 member_start，尾行永不落盘，旧口径按「还在跑」无限转圈。
  await tdcEmit({
    type: 'message_update',
    assistantMessageEvent: { type: 'toolcall_start', toolCall: { id: 'tdc-3', name: 'team_dispatch' } },
    pi_ts: Date.now(),
  })
  await tdcEmit({
    type: 'tool_execution_start',
    toolCallId: 'tdc-3', toolName: 'team_dispatch',
    args: { team_id: 'crew-frontend', task: '写竞品研究简报' },
    pi_ts: Date.now(),
  })
  await tdcEmit({
    type: 'tool_execution_end',
    toolCallId: 'tdc-3', toolName: 'team_dispatch', isError: false,
    result: { content: [{ type: 'text', text: '已派出团队「研究团队」，运行 #live-3 已在后台启动。' }], details: { run_id: 'live-3', team_id: 'crew-frontend', real: true, async: true } },
    pi_ts: Date.now(),
  })
  await tdcEmit({ type: 'agent_settled', pi_ts: Date.now() })
  const STALE = Date.now() - 400_000 // > RUN_SILENCE_MS(270s)：调度进程已死的时刻
  await pageTdc.evaluate((t) => {
    window.__PI_STUB__.liveLog = [
      ...(window.__PI_STUB__.liveLog ?? []),
      { run_id: 'live-3', at: t, type: 'run_start', team: '研究团队', strategy: 'sequential', lead: '主编', members: ['主编', '作者'] },
      { run_id: 'live-3', at: t, type: 'member_start', member: '主编', label: '研究主编' },
    ]
  }, STALE)
  await pageTdc.waitForTimeout(4400)
  const tdc3 = pageTdc.locator('.msgs .tdc').nth(2)
  const tdc3Tag = await tdc3.locator('.tdc-live-tag').innerText()
  assert('#33：僵死孤儿 run 显红「调度中断」（不显已完成、不无限转圈）', tdc3Tag.includes('调度中断') && (await tdc3.locator('.tdc-live-tag.bad').count()) === 1, tdc3Tag)
  assert('#33：僵死卡停转圈', (await tdc3.locator('.tdc-spin').count()) === 0)
  // 断链折叠：在途的主编折 failed（跑了没跑完）、没轮到的作者折 skipped
  assert('#33：僵死在途成员折「未跑通」', (await tdc3.locator('.tdc-row.is-failed').count()) === 1)
  assert('#33：僵死未开跑成员折「未执行」', (await tdc3.locator('.tdc-row.is-skipped').count()) === 1)
  // #51：僵死结论同样常驻卡上——「调度中断 · 后台进程已停止」+ 坏行点名，
  // 断链的「未跑完（调度链断开）」口径不许藏在抽屉智能体页里。
  const vBroken = tdc3.locator('.tdc-verdict.bad')
  const vBrokenSum = (await vBroken.locator('.tdc-verdict-sum').innerText()).replace(/\s+/g, ' ')
  const vBrokenDetails = (await vBroken.locator('.tdc-verdict-list li').allTextContents()).map((s) => s.replace(/\s+/g, ' ').trim())
  assert(
    '#51：僵死卡结论「调度中断 · 后台进程已停止」',
    (await vBroken.count()) === 1 && vBrokenSum.includes('调度中断') && vBrokenSum.includes('后台进程已停止'),
    vBrokenSum,
  )
  assert(
    '#51：僵死卡明细点名坏行（研究主编：未跑完（调度链断开）/ 作者：未执行）',
    vBrokenDetails.length === 2 &&
      vBrokenDetails.some((d) => d.startsWith('研究主编：') && d.includes('未跑完（调度链断开）')) &&
      vBrokenDetails.some((d) => d.startsWith('作者：') && d.includes('未执行')),
    vBrokenDetails.join('|'),
  )

  await pageTdc.screenshot({ path: path.join(OUT, '56-team-dispatch-card.png') })
  await pageTdc.close()

  // ── 9f. #67 M1/M2：编辑重开 + 刷新末条（scripted 桩，回复自动落定）。
  // 锁的是完整链路：就地编辑 → checkpoint 回滚 → 截断 → 重派；刷新末条 →
  // 撤该轮 → 同文本重派；回滚失败必须落「对话编辑/重发失败」进消息流。──
  const page6 = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page6.on('pageerror', (e) => flowErrors.push(e.message))
  await page6.addInitScript(`window.__PI_SCRIPTED__ = true; window.__PI_REPLAY_ACTIVE__ = true`)
  await page6.addInitScript(PI_STUB_SCRIPT)
  await page6.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await page6.waitForTimeout(800)

  // 两轮对话：第一条从 hero 发（拿到 turnSeq=1），第二条从 composer 发（turnSeq=2）
  const p6Hero = page6.locator('.hero-input-wrap .app-textarea').first()
  await p6Hero.click()
  await page6.keyboard.type('第一条任务')
  await page6.locator('.hero-send').click()
  // hero 发送要走「收集项目上下文 + 落 journal + 流式回复」整链，固定 900ms 赶不上；
  // 等用户行真正落进消息流再发第二条，否则 probe 会在气泡出现前取到 null。
  await page6.waitForSelector('.msg-row.user', { timeout: 8000 })
  const p6Composer = page6.locator('.composer .app-textarea').first()
  await p6Composer.click()
  await page6.keyboard.type('第二条任务')
  await page6.locator('.composer .send').click()
  // 首行已带 data-mid，waitForSelector 会秒过；这里要等的是「第二行出现」。
  await page6.waitForFunction(() => document.querySelectorAll('.msg-row.user').length >= 2, { timeout: 8000 })
  await page6.waitForTimeout(300)

  const p6UserRows = page6.locator('.msg-row.user')
  assert(
    '#67：两条带 checkpoint 的 user 消息各有一个「编辑」入口',
    (await p6UserRows.count()) === 2 && (await page6.locator('.edit-btn').count()) === 2,
    `rows=${await p6UserRows.count()} edit=${await page6.locator('.edit-btn').count()}`,
  )
  // 病灶②（真机截图：用户泡躺在左边）：用户行栅格镜像成「内容列 + 右轨」，
  // 气泡必须贴内容列右缘，且整体偏行盒中线右侧——几何断言，不吃 CSS 属性锁。
  const p6BubbleAlign = await page6.evaluate(() => {
    const rows = document.querySelectorAll('.msg-row.user')
    const row = rows[rows.length - 1]
    const body = row?.querySelector('.msg-body')
    const txt = row?.querySelector('.txt')
    const rail = row?.querySelector('.user-rail')
    if (!row || !body || !txt || !rail) return null
    const r = row.getBoundingClientRect()
    const b = body.getBoundingClientRect()
    const t = txt.getBoundingClientRect()
    const rl = rail.getBoundingClientRect()
    return {
      gapRight: Math.round(b.right - t.right),
      centerOff: Math.round((t.left + t.right) / 2 - (r.left + r.right) / 2),
      railRight: Math.round(rl.right) <= Math.round(r.right) + 1 && rl.left > t.left,
    }
  })
  assert(
    '用户泡右置：气泡贴内容列右缘、偏行盒中线右侧、人轨在最右',
    !!p6BubbleAlign && p6BubbleAlign.gapRight <= 4 && p6BubbleAlign.centerOff > 20 && p6BubbleAlign.railRight,
    JSON.stringify(p6BubbleAlign),
  )

  // M1：编辑第一条 → 就地编辑区替换气泡 → 改文本 → 重新发送
  await p6UserRows.first().locator('.edit-btn').click()
  await page6.waitForTimeout(200)
  const editBox = page6.locator('.edit-box')
  const editHint = (await page6.locator('.edit-hint').innerText().catch(() => '')).trim()
  assert(
    '#67 M1：编辑态原位替换气泡并提示「编辑后将从此处重新开始对话」',
    (await editBox.count()) === 1 &&
      editHint.includes('编辑后将从此处重新开始对话') &&
      (await p6UserRows.first().locator('.txt').count()) === 0,
    `box=${await editBox.count()} hint=${editHint}`,
  )
  await page6.screenshot({ path: path.join(OUT, '50-edit-inline.png') })
  const p6EditArea = editBox.locator('.edit-area')
  await p6EditArea.fill('改过的任务')
  await editBox.locator('.edit-resend').click()
  await page6.waitForTimeout(1000)
  const p6Rewind1 = await page6.evaluate(() => window.__PI_STUB__.rewound ?? null)
  const p6MsgsAfterEdit = (await page6.locator('.msgs').innerText()).replace(/\s+/g, ' ')
  assert(
    '#67 M1：确认后回滚到第 1 轮（checkpoint_rewind seq=1）',
    !!p6Rewind1 && Number(p6Rewind1.seq) === 1,
    JSON.stringify(p6Rewind1),
  )
  assert(
    '#67 M1：该轮起全部消息被截断，编辑后文本重新出现在流里',
    p6MsgsAfterEdit.includes('改过的任务') &&
      !p6MsgsAfterEdit.includes('第一条任务') &&
      !p6MsgsAfterEdit.includes('第二条任务'),
    p6MsgsAfterEdit.slice(0, 120),
  )
  const p6SentAfterEdit = await page6.evaluate(() => window.__PI_STUB__.lastSent ?? '')
  assert(
    '#67 M1：重发下发的是编辑后文本（内核收到的正文含新措辞）',
    p6SentAfterEdit.includes('改过的任务'),
    p6SentAfterEdit.slice(0, 80),
  )
  await page6.screenshot({ path: path.join(OUT, '51-edit-resent.png') })

  // M2：末尾轮操作行有刷新键 → 点击 → 撤该轮 + 同文本重派
  assert(
    '#67 M2：仅末尾轮操作行出现刷新键',
    (await page6.locator('.regen-btn').count()) === 1,
    `count=${await page6.locator('.regen-btn').count()}`,
  )
  await page6.locator('.regen-btn').click()
  await page6.waitForTimeout(1000)
  const p6Rewind2 = await page6.evaluate(() => window.__PI_STUB__.rewound ?? null)
  const p6MsgsAfterRegen = (await page6.locator('.msgs').innerText()).replace(/\s+/g, ' ')
  assert(
    '#67 M2：刷新末条回滚到最后一条提问（seq=3，M1 重发后的新轮）',
    !!p6Rewind2 && Number(p6Rewind2.seq) === 3,
    JSON.stringify(p6Rewind2),
  )
  assert(
    '#67 M2：同文本重发后提问仍在、回复重新生成',
    p6MsgsAfterRegen.includes('改过的任务') && p6MsgsAfterRegen.includes('收到，已处理'),
    p6MsgsAfterRegen.slice(-120),
  )
  await page6.screenshot({ path: path.join(OUT, '52-regen-last.png') })

  // 失败路径：回滚 rejection 必须落「对话编辑失败」进消息流（静默失败是旧病灶）
  await page6.evaluate(() => {
    window.__PI_STUB__.failRewind = true
  })
  await page6.locator('.msg-row.user').first().locator('.edit-btn').click()
  await page6.waitForTimeout(200)
  await page6.locator('.edit-box .edit-area').fill('会失败的编辑')
  await page6.locator('.edit-box .edit-resend').click()
  await page6.waitForTimeout(600)
  const p6MsgsFail = (await page6.locator('.msgs').innerText()).replace(/\s+/g, ' ')
  assert(
    '#67：回滚失败落进消息流（「对话编辑失败，请稍后重试」，不静默）',
    p6MsgsFail.includes('对话编辑失败'),
    p6MsgsFail.slice(-100),
  )
  await page6.evaluate(() => {
    window.__PI_STUB__.failRewind = false
  })
  await page6.close()

  // ── 9g. #68 M6：提问导航刻度条（右侧竖条，2026-11-27 定稿形态）。
  // 阈值（≥4 轮 + 宿主 ≥560）只约束刻度列常驻；hover 单颗出气泡预览；
  // 滚动折算与定位归 MessageList；独立回放窗口（?replay= 深链）不出导航。──
  const page6b = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page6b.on('pageerror', (e) => flowErrors.push(e.message))
  await page6b.addInitScript(`window.__PI_SCRIPTED__ = true; window.__PI_REPLAY_ACTIVE__ = true`)
  await page6b.addInitScript(PI_STUB_SCRIPT)
  await page6b.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await page6b.waitForTimeout(800)

  // 六轮对话（hero 发第一条，composer 补五条）：前三轮验证阈值下刻度列不出现，
  // 第六轮过线后一提问一刻度。内容高度足以溢出滚动容器，跳转对齐断言才成立。
  const p6bHero = page6b.locator('.hero-input-wrap .app-textarea').first()
  await p6bHero.click()
  await page6b.keyboard.type('第一条任务')
  await page6b.locator('.hero-send').click()
  await page6b.waitForTimeout(900)
  const p6bComposer = page6b.locator('.composer .app-textarea').first()
  for (let i = 2; i <= 6; i++) {
    await p6bComposer.click()
    await page6b.keyboard.type(`第${['二', '三', '四', '五', '六'][i - 2]}条任务`)
    await page6b.locator('.composer .send').click()
    await page6b.waitForTimeout(900)
    if (i === 3) {
      assert(
        '#68 M6：不足 4 轮 → 刻度列不常驻（哨兵挂载、刻度为零）',
        (await page6b.locator('.prompt-rail').count()) === 1 &&
          (await page6b.locator('.pr-tick').count()) === 0,
        `rail=${await page6b.locator('.prompt-rail').count()} ticks=${await page6b.locator('.pr-tick').count()}`,
      )
    }
  }
  assert(
    '#68 M6：≥4 轮后一提问一刻度，且当前提问的刻度唯一',
    (await page6b.locator('.pr-tick').count()) === 6 &&
      (await page6b.locator('.pr-tick.active').count()) === 1,
    `ticks=${await page6b.locator('.pr-tick').count()} active=${await page6b.locator('.pr-tick.active').count()}`,
  )

  // 几何：刻度列与 user 气泡不相叠、不越出 .center 右缘——absolute 挂 center
  // 的净收益要经得起量，抽屉/窄栏下挤进正文就是缺陷。贴底的末条一定在视口内，
  // 拿它量横向间隙（首条此时已滚出，boundingBox 可能为 null）。
  const p6bGeom = await page6b.evaluate(() => {
    const tick = document.querySelector('.pr-tick')
    const rows = document.querySelectorAll('.msg-row.user')
    const row = rows[rows.length - 1]
    const center = document.querySelector('.center')
    if (!tick || !row || !center) return null
    const t = tick.getBoundingClientRect()
    const r = row.getBoundingClientRect()
    const c = center.getBoundingClientRect()
    return { gap: t.left - r.right, over: t.right - c.right }
  })
  assert(
    '#68 M6：刻度列贴在正文右侧，不与气泡重叠、不越出容器',
    !!p6bGeom && p6bGeom.gap >= 8 && p6bGeom.over <= 0,
    JSON.stringify(p6bGeom),
  )

  // hover 单颗刻度 → 该颗的气泡浮现（CSS :hover 驱动，visibility 翻转）；
  // 移出即收起。旧「整列 hover 弹一块列表」已下线（2026-11-27 用户：
  // 「突出那么一大块、太丑」）——.pr-list 永不再出现本身就是回归锁。
  const p6bTick2 = page6b.locator('.pr-tick').nth(1)
  await p6bTick2.hover()
  await page6b.waitForTimeout(250)
  const p6bTip = p6bTick2.locator('.pr-tip')
  assert(
    '#68：hover 单颗刻度出气泡，正文落气泡（三行截断归 CSS）',
    (await p6bTip.count()) === 1 &&
      (await p6bTip.isVisible()) &&
      (await p6bTip.innerText()).includes('第二条任务'),
    `tips=${await p6bTip.count()} text=${await p6bTip.innerText().catch(() => 'missing')}`,
  )
  assert(
    '#68：旧列表形态已下线（.pr-list 不再出现）',
    (await page6b.locator('.pr-list').count()) === 0,
  )
  // 气泡在刻度左侧且带右向尖角（::after 方块）——几何锁：气泡右缘不越过刻度左缘
  const p6bTipGeom = await page6b.evaluate(() => {
    const tick = document.querySelectorAll('.pr-tick')[1]
    const tip = tick?.querySelector('.pr-tip')
    if (!tick || !tip) return null
    const t = tick.getBoundingClientRect(), b = tip.getBoundingClientRect()
    return { gap: t.left - b.right, h: b.height, w: b.width }
  })
  assert(
    '#68：气泡压在刻度左侧（间隙 8–14px）且宽 ~260',
    !!p6bTipGeom && p6bTipGeom.gap >= 6 && p6bTipGeom.gap <= 14 && p6bTipGeom.w >= 240,
    JSON.stringify(p6bTipGeom),
  )
  await page6b.mouse.move(200, 200)
  await page6b.waitForTimeout(250)
  assert(
    '#68：移出刻度后气泡收起（hover 态不粘滞）',
    !(await p6bTip.isVisible()),
    `visible=${await p6bTip.isVisible()}`,
  )

  // 点第一条刻度 → MessageList.scrollToPrompt：该 user 行首贴到视口顶，高亮跟过去
  await page6b.locator('.pr-tick').first().click()
  await page6b.waitForTimeout(300)
  const p6bAlign = await page6b.evaluate(() => {
    const msgs = document.querySelector('.msgs')
    const row = msgs?.querySelector('.msg-row.user[data-mid]')
    if (!msgs || !row) return null
    return {
      delta: Math.abs(row.getBoundingClientRect().top - msgs.getBoundingClientRect().top),
      activeIdx: Array.from(document.querySelectorAll('.pr-tick')).findIndex((t) =>
        t.classList.contains('active'),
      ),
    }
  })
  await page6b.mouse.move(200, 200)
  await page6b.waitForTimeout(150)
  assert(
    '#68 M6：点刻度定位——首条 user 行贴到视口顶，当前刻度切到第一条',
    !!p6bAlign && p6bAlign.delta <= 3 && p6bAlign.activeIdx === 0,
    JSON.stringify(p6bAlign),
  )
  await page6b.screenshot({ path: path.join(OUT, '53-prompt-rail.png') })

  // 手动滚回底部 → 滚动折算把高亮带走（不是只跟程序滚动）
  await page6b.evaluate(() => {
    const msgs = document.querySelector('.msgs')
    msgs.scrollTop = msgs.scrollHeight
  })
  await page6b.waitForTimeout(300)
  const p6bActiveAfterBottom = await page6b.evaluate(
    () => Array.from(document.querySelectorAll('.pr-tick')).findIndex((t) => t.classList.contains('active')),
  )
  assert(
    '#68 M6：手动滚动同步高亮——滚到底后当前刻度离开第一条',
    p6bActiveAfterBottom > 0,
    `activeIdx=${p6bActiveAfterBottom}`,
  )


  // 宽度阈值：窗口收到 600px（≤900 断点侧栏自动收成 68px 图标轨，.center ≈532
  // < 560）→ 刻度列隐藏；拉回来 ResizeObserver 即时重算再出现（哨兵常驻的意义
  // 就在这里——v-if 会把观察者连同组件卸掉，变宽的事件永远不会发生）。
  await page6b.setViewportSize({ width: 600, height: 900 })
  await page6b.waitForTimeout(400)
  const p6bNarrowTicks = await page6b.locator('.pr-tick').count()
  await page6b.setViewportSize({ width: 1440, height: 900 })
  await page6b.waitForTimeout(400)
  assert(
    '#68 M6：宿主宽度阈值——.center < 560 隐藏刻度列，拉宽后即时恢复',
    p6bNarrowTicks === 0 && (await page6b.locator('.pr-tick').count()) === 6,
    `narrow=${p6bNarrowTicks} wide=${await page6b.locator('.pr-tick').count()}`,
  )
  await page6b.close()

  // 回放窗口门槛：?replay= 深链独立窗口里导航整体不出现——回放的是一份
  // 历史档案，在里面跳提问没有语义。消息照常重建，唯独导航缺席。
  const page6c = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page6c.on('pageerror', (e) => flowErrors.push(e.message))
  await page6c.addInitScript(`window.__PI_REPLAY_MODE__ = true; window.__PI_REPLAY_ACTIVE__ = true`)
  await page6c.addInitScript(PI_STUB_SCRIPT)
  await page6c.goto(`http://localhost:${PORT}/#/chat?replay=1`, { waitUntil: 'load' })
  await page6c.waitForTimeout(900)
  const p6cText = (await page6c.locator('.msgs').innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    '#68：独立回放窗口（?replay= 深链）消息重建但导航不出现',
    p6cText.includes('上次让我改索引') &&
      (await page6c.locator('.prompt-rail').count()) === 0,
    `msgs=${p6cText.slice(0, 60)} rail=${await page6c.locator('.prompt-rail').count()}`,
  )
  await page6c.close()

  // ── 9h. #69 M10 粘贴字节：剪贴板图片（无磁盘路径）→ base64 →
  // attachment_add_bytes → 同一附件托盘。锁三件事：图片粘贴出图卡、
  // 纯文本粘贴不占托盘（默认行为不拦）、焦点不在对话区不抢粘贴。──
  const page7 = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page7.on('pageerror', (e) => flowErrors.push(e.message))
  await page7.addInitScript(`window.__PI_SCRIPTED__ = true; window.__PI_REPLAY_ACTIVE__ = true`)
  await page7.addInitScript(PI_STUB_SCRIPT)
  await page7.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await page7.waitForTimeout(800)

  // 1×1 PNG 的最小合法字节头就够——桩不校验内容，真机 Rust 侧只量长度。
  const p7Paste = async (sel, mime) =>
    page7.evaluate(
      ([s, m]) => {
        const el = document.querySelector(s)
        if (!el) return false
        el.focus()
        const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
        const dt = new DataTransfer()
        if (m) dt.items.add(new File([bytes], 'clip', { type: m }))
        else dt.setData('text/plain', '纯文本')
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
        return true
      },
      [sel, mime],
    )

  const p7HeroArea = '.hero-input-wrap .app-textarea'
  await p7Paste(p7HeroArea, 'image/png')
  await page7.waitForTimeout(300)
  const p7Chips = page7.locator('.att-chip')
  assert(
    '#69 M10：hero 粘贴图片 → 附件托盘出图卡（粘贴字节与拖拽同一通道收口）',
    (await p7Chips.count()) === 1 &&
      (await p7Chips.first().getAttribute('class'))?.includes('image') &&
      (await p7Chips.locator('.att-name').innerText()).includes('粘贴图片'),
    `chips=${await p7Chips.count()} name=${await p7Chips.locator('.att-name').innerText().catch(() => '')}`,
  )
  // 纯文本粘贴：不 preventDefault、不产卡——默认行为归 textarea 自己。
  await p7Paste(p7HeroArea, null)
  await page7.waitForTimeout(200)
  assert(
    '#69 M10：纯文本粘贴不占附件托盘（判定只认 image/* 条目）',
    (await p7Chips.count()) === 1,
    `chips=${await p7Chips.count()}`,
  )
  // 会话态 composer 同样挂得上的判定（窗口级监听、两态共用）。
  await page7.locator(p7HeroArea).fill('粘贴测试任务')
  await page7.locator('.hero-send').click()
  await page7.waitForTimeout(900)
  await p7Paste('.composer .app-textarea', 'image/webp')
  await page7.waitForTimeout(300)
  assert(
    '#69 M10：会话态 composer 粘贴同样落托盘（窗口级监听两态共用）',
    (await page7.locator('.composer .att-chip').count()) === 1,
    `chips=${await page7.locator('.composer .att-chip').count()}`,
  )
  await page7.screenshot({ path: path.join(OUT, '54-paste-attach.png') })
  await page7.close()

  // ── 9i. #69 M7 队列重排：慢桩流式窗口里排 2 条 followUp + 1 条 steer，
  // 四个入口（↑↓ / 拖拽 / 编辑 / 删除）全部走 clear→快照→变更→重发编排。
  // 断言抓「内核回推后的 strip 状态」而非前端副账——跨段移动 = 类型转换
  // （排队项拖进插话段就变下次注入），编辑只换正文、标记块原样带回，
  // 删除项不再被执行，消费顺序 = 重排后的新序。──
  const page8 = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page8.on('pageerror', (e) => flowErrors.push(e.message))
  await page8.addInitScript(`window.__PI_SCRIPTED__ = true; window.__PI_REPLAY_ACTIVE__ = true; window.__PI_SLOW__ = true`)
  await page8.addInitScript(PI_STUB_SCRIPT)
  await page8.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await page8.waitForTimeout(800)

  const p8Hero = page8.locator('.hero-input-wrap .app-textarea').first()
  await p8Hero.click()
  await page8.keyboard.type('慢任务重排')
  await page8.locator('.hero-send').click()
  await page8.waitForTimeout(300)
  const p8Composer = page8.locator('.composer .app-textarea').first()
  // 流式窗口（首轮 4s 才 settled）里塞三条：两条排队、一条插话
  for (const text of ['排甲', '排乙']) {
    await p8Composer.click()
    await page8.keyboard.type(text)
    await page8.keyboard.press('Enter')
    await page8.waitForTimeout(200)
  }
  await p8Composer.click()
  await page8.keyboard.type('插丙')
  await page8.locator('.steer').click()
  await page8.waitForTimeout(250)

  const p8Texts = async () => (await page8.locator('.queue-item-text').allInnerTexts()).map((s) => s.trim())
  const p8SegTexts = async (seg) =>
    (await page8.locator(`.queue-seg.${seg} .queue-item-text`).allInnerTexts()).map((s) => s.trim())

  assert(
    '#69 M7：入队后 strip 顺序 = steer 段在前（与内核消费顺序同序）',
    JSON.stringify(await p8Texts()) === JSON.stringify(['插丙', '排甲', '排乙']),
    `items=${JSON.stringify(await p8Texts())}`,
  )

  // 入口一：点「排甲」的上移（扁平 1 → 0）——跨过插话项 = 类型转换，排甲进 steer 段
  const p8Up = page8.locator('.queue-item').nth(1).locator('.queue-act').nth(0)
  await p8Up.click()
  await page8.waitForTimeout(300)
  assert(
    '#69 M7：跨段上移 = 排队项转插话（段归属跟随落点邻居）',
    JSON.stringify(await p8SegTexts('steer')) === JSON.stringify(['排甲', '插丙']) &&
      JSON.stringify(await p8SegTexts('followup')) === JSON.stringify(['排乙']),
    `steer=${JSON.stringify(await p8SegTexts('steer'))} fu=${JSON.stringify(await p8SegTexts('followup'))}`,
  )
  const p8RpcAfterMove = await page8.evaluate(() => window.__PI_STUB__.rpcTypes ?? [])
  assert(
    '#69 M7：重排走 clear+重发编排（clear_queue 出现在 RPC 流）',
    p8RpcAfterMove.includes('clear_queue'),
    p8RpcAfterMove.slice(-6).join(','),
  )

  // 入口二：拖拽——末条「排乙」（扁平 2）拖到「插丙」（扁平 1）上。
  // 合成事件直发（drag 处理器只吃索引，不依赖真实指针轨迹），确定性优先。
  await page8.evaluate(() => {
    const items = [...document.querySelectorAll('.queue-item')]
    items[2].dispatchEvent(new Event('dragstart'))
    items[1].dispatchEvent(new Event('dragover'))
    items[1].dispatchEvent(new Event('drop'))
  })
  await page8.waitForTimeout(300)
  assert(
    '#69 M7：拖拽重排后三条全落插话段（新序 排甲→排乙→插丙）',
    JSON.stringify(await p8SegTexts('steer')) === JSON.stringify(['排甲', '排乙', '插丙']) &&
      (await page8.locator('.queue-seg.followup').count()) === 0,
    `steer=${JSON.stringify(await p8SegTexts('steer'))} fuSeg=${await page8.locator('.queue-seg.followup').count()}`,
  )
  await page8.screenshot({ path: path.join(OUT, '55-queue-reorder.png') })

  // 入口三：编辑「插丙」（扁平 2）——弹窗预填纯正文，保存只换文本
  await page8.locator('.queue-item').nth(2).locator('.queue-act').nth(2).click()
  await page8.waitForTimeout(250)
  const p8EditArea = page8.locator('.modal-backdrop .app-textarea').first()
  assert(
    '#69 M7：编辑弹窗预填正文（不含 buildPrompt 标记语法）',
    (await p8EditArea.inputValue().catch(() => '')) === '插丙',
    `val=${await p8EditArea.inputValue().catch(() => 'ERR')}`,
  )
  await p8EditArea.fill('插丙改')
  await page8.locator('.modal-backdrop .v-primary').first().click()
  await page8.waitForTimeout(300)
  assert(
    '#69 M7：编辑保存后 strip 显示新文本（queue_update 回推收敛）',
    (await p8Texts()).includes('插丙改') && !(await p8Texts()).includes('插丙'),
    `items=${JSON.stringify(await p8Texts())}`,
  )

  // 入口四：删除「排乙」（扁平 1）
  await page8.locator('.queue-item').nth(1).locator('.queue-act').nth(3).click()
  await page8.waitForTimeout(300)
  assert(
    '#69 M7：删除后条目数与顺序收敛（剩 排甲→插丙改）',
    JSON.stringify(await p8Texts()) === JSON.stringify(['排甲', '插丙改']),
    `items=${JSON.stringify(await p8Texts())}`,
  )

  // 本轮结束：内核按重排后的新序消费（steer 段 排甲→插丙改），被删的排乙不再执行
  await page8.waitForTimeout(6000)
  assert(
    '#69 M7：消费完队列清空（strip 消失）',
    (await page8.locator('.queue-strip').count()) === 0,
    `strip=${await page8.locator('.queue-strip').count()}`,
  )
  const p8Msgs = (await page8.locator('.msgs').innerText().catch(() => '')).replace(/\s+/g, ' ')
  assert(
    '#69 M7：回复按新序落地（排甲 先于 插丙改）',
    p8Msgs.includes('已处理：排甲') &&
      p8Msgs.includes('已处理：插丙改') &&
      p8Msgs.indexOf('已处理：排甲') < p8Msgs.indexOf('已处理：插丙改'),
    p8Msgs.slice(-120),
  )
  assert(
    '#69 M7：被删条目不再执行（无「已处理：排乙」）',
    !p8Msgs.includes('已处理：排乙'),
    p8Msgs.slice(-80),
  )
  await page8.close()

  // ── 10. 首帧不白屏 + 无自我重载 ─────────────────────────
  // 用户报过「界面一直闪、白屏和有内容交替」。两个根因都在渲染入口：
  //   1) 首帧底色靠 JS 加载后的 CSS 才生效，重载时先涂一帧纯白；
  //   2) Vite HMR 写死独立端口，第二个实例抢不到 WS，客户端反复重连触发整页 reload。
  // 这里一条运行时闸门 + 一条配置闸门，任一回归都会让 verify:ui 变红。
  const viteCfg = fs.readFileSync(path.join(ROOT, 'vite.config.ts'), 'utf8')
  assert(
    'HMR 不写死独立端口（多实例并行时不会互抢 WS 导致整页 reload）',
    !/hmr\s*:\s*\{[^}]*\bport\s*:/.test(viteCfg),
    'vite.config.ts hmr.port',
  )

  // 滚动条闸门：CSS 路线三轮真机判退死刑（WKWebView 对伪元素与标准属性双双免疫，
  // thumb 恒 12px 系统灰）。视觉全部交给 DOM 浮条：scrollbar-hide.css 双路隐藏
  // 原生条 + overlayScroll.ts 浮条引擎接管。base.css 禁再出现任何条视觉声明。
  const baseCssRaw = fs.readFileSync(path.join(ROOT, 'src/styles/base.css'), 'utf8')
  const baseCss = baseCssRaw.replace(/\/\*[\s\S]*?\*\//g, '')
  const hideCss = fs.readFileSync(path.join(ROOT, 'src/styles/scrollbar-hide.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const osbTs = fs.readFileSync(path.join(ROOT, 'src/composables/overlayScroll.ts'), 'utf8')
  const osbCss = fs.readFileSync(path.join(ROOT, 'src/composables/overlay-scroll.css'), 'utf8')
  const mainTs = fs.readFileSync(path.join(ROOT, 'src/main.ts'), 'utf8')
  assert(
    '滚动条：原生条双路隐藏——scrollbar-width:none 盖标准引擎 + ::-webkit-scrollbar 归零盖 WebKit，互不冲突',
    /\*\s*\{\s*scrollbar-width:\s*none\s*;?\s*\}/.test(hideCss) &&
      /\*::-webkit-scrollbar\s*\{\s*width:\s*0\s*;\s*height:\s*0/.test(hideCss) &&
      mainTs.includes("import './styles/scrollbar-hide.css'"),
    'styles/scrollbar-hide.css 双路隐藏 + main.ts 接线',
  )
  assert(
    '滚动条：base.css 禁回潮——无 @supports 分流、无 thin、无伪元素配色（CSS 路线已证死）',
    !/@supports/.test(baseCss) &&
      !/scrollbar-width:\s*thin/.test(baseCss) &&
      !/scrollbar-color/.test(baseCss) &&
      !/::-webkit-scrollbar/.test(baseCss),
    'styles/base.css 无滚动条视觉声明',
  )
  assert(
    '滚动条：DOM 浮条引擎齐备——.pi-osb 样式 + initOverlayScrollbars 在 mount 后调用',
    /\.pi-osb\s*\{/.test(osbCss) &&
      /export function initOverlayScrollbars/.test(osbTs) &&
      /mount\('#app'\)[\s\S]*initOverlayScrollbars\(\)/.test(mainTs),
    'overlayScroll.ts + overlay-scroll.css + main.ts 接线',
  )
  // #71 状态词口径静态锁：团队运行中的徽标必须报「运行中」而不是「未收口」，
  // 且走基座 .st 胶囊（零重复铁律）。DOM 锁需桩多拍日志成本高，源码锁守住口径。
  const teamsSrc = fs.readFileSync(path.join(ROOT, 'src/views/TeamsView.vue'), 'utf8')
  const liveBadge = teamsSrc.match(/v-else-if="run\.live"[^>]*>\{\{\s*t\('([^']+)'\)\s*\}\}/)?.[1] ?? ''
  assert('#71：TeamsView 运行中团队徽标报「运行中」', liveBadge === '运行中', liveBadge)
  assert(
    '#71：TeamsView 运行徽标收编 .st 基座（旧 .run-badge 清零）',
    !teamsSrc.includes('run-badge') &&
      teamsSrc.includes('class="st run"') &&
      teamsSrc.includes('class="st ok"'),
    'TeamsView.vue .st badge',
  )
  const feedSrc = fs.readFileSync(path.join(ROOT, 'src/composables/useTeamRunFeed.ts'), 'utf8')
  assert(
    '#71：feed 停轮口径与卡片/账本统一走 teamRunsSettled',
    feedSrc.includes('teamRunsSettled(run)') && !feedSrc.includes('return run.closed ||'),
    'useTeamRunFeed settled',
  )

  // #72 双主题同步的架构保证：状态词 .st 的色调必须全部走令牌（O6 判据随
  // G3 点词制 2026-11-28 重写：常态档 = 色点 + 词、无底色，令牌核查从底色族
  // 换成墨色族；唯一保留填充的 .st.bad 仍核 --danger-soft）。令牌在 base.css
  // 的 dark 根与 [data-theme='light'] 两档都有定义——改组件不再需要手动改两遍
  // 色值。任何一档硬编码都会让「双主题同步」悄悄破功。
  const uiKitCss = fs.readFileSync(path.join(ROOT, 'src/styles/ui-kit.css'), 'utf8')
  const themeCss = fs.readFileSync(path.join(ROOT, 'src/styles/base.css'), 'utf8')
  const stBlock = uiKitCss.match(/\.st\s*\{[\s\S]*?\n\}/)?.[0] ?? ''
  const stToneBlock = uiKitCss.match(/\.st\.ok[\s\S]*?\.st\.dim[^{]*\{[\s\S]*?\n\}/)?.[0] ?? ''
  const stUsesTokens =
    stBlock.includes('var(--bg-hover)') &&
    ['--ok', '--danger-soft', '--warn-ink', '--live', '--text-faint'].every(
      (tk) => stToneBlock.includes(`var(${tk})`),
    )
  assert('#72：状态词 .st 全档走令牌（G3 点词制 + 双主题同步架构保证）', stUsesTokens, 'ui-kit.css .st tokens')
  // 每个状态令牌在 dark/light 两档都得有定义，缺一档就是「同步」漏了一个主题。
  const statusTokens = ['--ok:', '--danger:', '--warn:', '--warn-ink:', '--accent:', '--live:', '--ok-soft:', '--danger-soft:', '--warn-soft:', '--accent-dim:']
  const missingInDark = statusTokens.filter((tk) => !themeCss.includes(tk))
  assert(
    '#72：状态令牌在 base.css 两档齐备（dark 根 + light 覆盖）',
    missingInDark.length === 0 &&
      (themeCss.match(/\[data-theme='light'\]/g) ?? []).length >= 1,
    `missing=${missingInDark.join(',')}`,
  )

  // #70 团队下拉重名可辨：同名不同 id 的团队此前 label 只有「名字 · 次数」，
  // 真机出现两组重名完全分不清。源码锁住 hint 分支，防回潮。
  const lanesSrc = fs.readFileSync(path.join(ROOT, 'src/components/chat/AgentLanes.vue'), 'utf8')
  assert(
    '#70：团队选项带身份 hint（成员数/创建时刻）——重名可辨',
    lanesSrc.includes('hint: teamHint(x)') &&
      /function teamHint[\s\S]*?\{0\} 名成员/.test(lanesSrc) &&
      lanesSrc.includes('x.created_at'),
    'AgentLanes teamOptions hint',
  )

  // #72 全页面文案实证修正（11:28 巡检截图）：内部黑话/状态词当按钮/空态只指路。
  // 纯文案改动无 DOM 形态变化，源码锁守住防回潮；交互多的资料库空态另有 DOM 锁。
  const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

  assert(
    '滚动条：局部组件禁重复声明 thin（全局已统一，局部屏蔽伪元素）',
    !/scrollbar-width:\s*thin/.test(read('src/components/chat/SuggestChips.css')) &&
      !/scrollbar-width:\s*thin/.test(read('src/views/SettingsView.css')),
    'SuggestChips.css / SettingsView.css',
  )

  // 模型页板对齐：上下文提示收 mint 注记件，两个目录收进卡片（板 models.html 形态）。
  const mvSrc = read('src/views/ModelsView.vue')
  const mvCss = read('src/views/ModelsView.css')
  assert(
    '模型页：上下文提示用 mint 注记件 + 两个目录用 card 包裹',
    mvSrc.includes('class="lm-tip"') &&
      mvSrc.includes('section class="card lm-section"') &&
      !/上下文低于 12k[^<]*<\/p>/.test(mvSrc.replace(/<span>[\s\S]*?<\/span>/g, '')) &&
      /\.lm-tip\s*\{[^}]*background:\s*var\(--accent-soft\)/.test(mvCss) &&
      /\.lm-section\s*\{[^}]*overflow:\s*hidden/.test(mvCss),
    'ModelsView.vue / ModelsView.css',
  )

  // 能力中心板对齐：两带制页头 + 页签选中态可见（板 capabilities.html）。
  const capSrc = read('src/views/CapabilitiesView.vue')
  const capCss = read('src/views/CapabilitiesView.css')
  assert(
    '能力中心：标题/说明/计数同带 + 分类与工具并一带（G1 两带制）',
    capSrc.includes('class="market-page-head"') &&
      capSrc.includes('class="market-sub"') &&
      /\.market-page-head\s*\{[^}]*justify-content:\s*space-between/.test(capCss) &&
      /\.market-header\s*\{[^}]*justify-content:\s*space-between/.test(capCss),
    'CapabilitiesView.vue / CapabilitiesView.css',
  )
  assert(
    '能力中心：页签选中态 mint 软底 + accent 字（禁 bg-elev 白上白）',
    /\.market-tab\.active\s*\{[^}]*background:\s*var\(--accent-soft\)[^}]*color:\s*var\(--accent\)/.test(capCss) &&
      !/\.market-tab\.active\s*\{[^}]*background:\s*var\(--bg-elev\)/.test(capCss),
    'CapabilitiesView.css .market-tab.active',
  )

  // 团队页精细化：新建并页头 meta 带；事实行与操作行分层（板 capabilities 团队卡口径）。
  const tmSrc = read('src/views/TeamsView.vue')
  const tmCss = read('src/views/TeamsView.css')
  assert(
    '团队页：新建团队并页头 meta 带，事实/操作分行',
    tmSrc.includes('<div class="aops-meta">') &&
      /<div class="aops-meta">[\s\S]*?新建团队[\s\S]*?<\/div>/.test(tmSrc) &&
      tmSrc.includes('<div class="team-facts">') &&
      tmSrc.includes('<div class="team-actions">') &&
      /\.team-foot\s*\{[^}]*flex-direction:\s*column/.test(tmCss),
    'TeamsView.vue / TeamsView.css',
  )

  // 能力中心滚动：头部固定，只有内容区滚；滚动条继承全局双路径（禁局部重复声明）。
  const capScrollCss = read('src/views/CapabilitiesView.css')
  const opsCss = read('src/styles/agent-ops.css')
  assert(
    '能力中心：页面壳不滚 + 内容区滚 + 内嵌视图不叠滚动条',
    /\.wd-market\s*\{[^}]*overflow:\s*hidden/.test(capScrollCss) &&
      /\.wd-market\s*\{[^}]*display:\s*flex/.test(capScrollCss) &&
      /\.market-body\s*\{[^}]*overflow-y:\s*auto/.test(capScrollCss) &&
      /\.agent-ops\.embedded\s*\{[^}]*overflow:\s*visible/.test(opsCss) &&
      !/\.market-body[\s\S]{0,200}scrollbar-width/.test(capScrollCss),
    'CapabilitiesView.css / agent-ops.css',
  )

  // 收件箱板对齐（inbox.html）：产物带卡底为主区，计划去卡底整区压灰为配置区；
  // 失败标题与原因同 danger 墨；补跑键带文字。
  const ibSrc = read('src/views/InboxView.vue')
  const ibCss = read('src/views/InboxView.css')
  assert(
    '收件箱：计划区去卡底 + 0.88 灰档 + 行表自框（配置区语义）',
    /\.ib-panel\[data-zone='jobs'\]\s*\{[^}]*background:\s*transparent/.test(ibCss) &&
      /\.ib-panel\[data-zone='jobs'\]\s*\{[^}]*opacity:\s*0\.88/.test(ibCss) &&
      /\.ib-panel\[data-zone='jobs'\] \.ib-jobs\s*\{[^}]*border:/s.test(ibCss),
    'InboxView.css .ib-panel[data-zone=jobs]',
  )
  assert(
    '收件箱：失败行原因与标题同 danger 墨 + 补跑键带文字',
    /\.ib-item\.failure \.ib-item-body\s*\{[^}]*color:\s*var\(--danger\)/.test(ibCss) &&
      ibSrc.includes('class="ib-rerun"') &&
      ibSrc.includes("t('补跑')"),
    'InboxView.vue / InboxView.css',
  )

  // 团队弹窗板对齐（team-dialog.html）：候选禁平铺成墙——已选置顶带序号、
  // 搜索 + 分组折叠、短选项用分段控件、手动补充收进搜索行尾。
  assert(
    '团队弹窗：分段控件替代下拉 + 成员块搜索分组 + 已选序号条',
    tmSrc.includes('AppSegmented') &&
      !/AppSelect v-model="formStrategy"/.test(tmSrc) &&
      !/AppSelect v-model="formOnFailure"/.test(tmSrc) &&
      tmSrc.includes('class="member-block"') &&
      tmSrc.includes('groupedCandidates') &&
      tmSrc.includes('mb-search') &&
      tmSrc.includes('class="pick"') &&
      tmSrc.includes('ordChar') &&
      !/v-for="c in candidates"/.test(tmSrc),
    'TeamsView.vue',
  )
  const tmCssSrc = read('src/views/TeamsView.css')
  assert(
    '团队弹窗：已选胶囊 mint 软底 + 候选选中态同族（禁实心双重强调）',
    /\.pick\s*\{[^}]*background:\s*var\(--accent-soft\)/.test(tmCssSrc) &&
      /\.cand\.on\s*\{[^}]*background:\s*var\(--accent-soft\)/.test(tmCssSrc),
    'TeamsView.css',
  )

  const pagesFixed = [
    ['src/views/ProjectsView.vue', 'wd-p-filter', '项目页状态筛选器有可见标签'],
    ['src/views/CapabilitiesView.vue', '专家是带一套工作方法的 AI 助手', '专家市场空态去四段人格黑话'],
    ['src/views/ModelsView.vue', '在这里配置引擎和模型', '模型页说明改主动句'],
    ['src/views/InboxView.vue', '定时计划', '收件箱区分产物与定时计划'],
    ['src/views/PluginsView.vue', "p.loaded ? t('停用')", '插件加载键用动作词不写状态词'],
    ['src/components/panels/LibraryPanel.vue', 'preview-empty-create', '资料库空态给新建草稿动作'],
  ]
  for (const [file, needle, label] of pagesFixed) {
    assert(`#72：${label}`, read(file).includes(needle), `${file} :: ${needle}`)
  }

  // 插件页版式基座：页头走全局 page-head、工具带收敛成 market-tabbar、
  // 行卡次级动作收 ⋯ 菜单、批量运维收「高级」页签。旧自造件禁回潮。
  const plugSrc = read('src/views/PluginsView.vue') + read('src/views/PluginsView.css')
  assert(
    '插件页：旧自造横幅/工具带/行内三键/管理条不回潮',
    !/community-banner|community-hero|cb-count|cb-actions/.test(plugSrc) &&
      !/market-toolbar|market-tools|row-install|row-remove|market-admin|update-chip|admin-add|admin-refresh/.test(plugSrc) &&
      !/text-btn|tab-badge|row-tag/.test(plugSrc) &&
      plugSrc.includes('page-head') && plugSrc.includes('market-tabbar') &&
      plugSrc.includes('row-more') && plugSrc.includes('adv-ops'),
    'PluginsView 源码口径',
  )
  // 空态规：空态必须在列表前（禁沉底），无搜索词时给 ghost 示例条教形态。
  assert(
    '插件页：空态前置且带 ghost 示例条（禁沉底、禁指路过时入口）',
    plugSrc.indexOf('!rows.length && !managedRows.length') <
      plugSrc.indexOf('v-if="rows.length" class="market-list"') &&
      plugSrc.includes('ghost-row') && plugSrc.includes('empty-actions') &&
      !plugSrc.includes('点顶栏'),
    'PluginsView 空态口径',
  )

  // 资料库页版式基座：页头走全局 page-head（搜索落动作带）、目录树底挂
  // 「最近」分组 + mint 注记、选中态中性浅底。旧自造页头与工具带禁回潮。
  const libSrc = read('src/components/panels/LibraryPanel.vue') + read('src/components/panels/LibraryPanel.css')
  assert(
    '资料库：page-head 基座 + 树底最近分组与 mint 注记 + 选中态中性底',
    libSrc.includes('class="page-head lib-header"') && libSrc.includes('lib-head-search') &&
      libSrc.includes('tree-recent') && libSrc.includes('tree-callout') &&
      /\.tree-node\.active\s*\{[^}]*background:\s*var\(--bg-active\)/.test(libSrc) &&
      !/\.tree-node\.active\s*\{[^}]*accent/.test(libSrc) &&
      !/class="lib-title"|\.lib-tools\s*\{/.test(libSrc),
    'LibraryPanel 源码口径',
  )

  // #74 漏网页扫尾（11:47 巡检截图）：内嵌页签说明/空态把工具名与内部术语
  // 直接摊给用户（memory_recall / SKILL.md / team_dispatch / browser_fetch / kind:id）。
  // 纯文案改动无 DOM 形态变化，源码锁守住防回潮。
  const jargonFixed = [
    ['src/views/MemoryView.vue', '记下的经验会留到下次对话继续用', '记忆说明去 memory_recall/RAG'],
    ['src/views/MemoryView.vue', '告诉我你的习惯和偏好', '记忆空态去 /memory 命令'],
    ['src/views/SkillPoolView.vue', '在这里发布可复用的技能', '技能市场说明去 SKILL.md'],
    ['src/views/SkillPoolView.vue', '发布第一个技能，让助手下次直接拿来用', '技能市场空态去 /skills-market'],
    ['src/views/TeamsView.vue', '把几名专家组成一支小队', '团队说明去 team_dispatch'],
    ['src/views/TeamsView.vue', '从专家或技能里挑几名成员组队', '团队空态去 /team'],
    ['src/views/TeamsView.vue', '还没有调度记录。让助手执行一次多步任务后', '调度空态去 team_dispatch'],
    ['src/views/BrowserView.vue', '在这里打开网页看内容', '浏览器说明去工具名'],
    ['src/views/BrowserView.vue', '输入网址点「打开」即可查看', '浏览器空态去 /browser'],
    ['src/views/ModelsView.vue', "t('上下文窗口')", '本地引擎下拉补上下文标签'],
    ['src/views/ProjectWorkspace.vue', '类型:标识 名称', '绑定能力格式去 kind:id'],
    ['src/views/ProjectWorkspace.vue', '本次会话只借用这些能力（每行一条 类型:标识）', '会话能力占位符去 kind:id'],
  ]
  for (const [file, needle, label] of jargonFixed) {
    assert(`#74：${label}`, read(file).includes(needle), `${file} :: ${needle}`)
  }

  // #76（2026-11-28 截图：收口摘要写「研究主编：成员「e:research-chief-editor」
  // 超时」——原始键原样上屏且名字点两遍）。扩展源头只写原因；历史 journal 的
  // 旧形状由显示层 failureReason 剥前缀，四个渲染点 + Think 中文化各锁一条。
  const leakGuard = [
    ['src-tauri/extensions/agent-teams.ts', 'output: r.error ?? ', '扩展失败 output 只写原因'],
    ['src/components/chat/TeamDispatchCard.vue', 'failureReason(x.output)', '派遣卡收口明细走显示层'],
    ['src/components/chat/AgentLanes.vue', "m.state === 'failed' ? failureReason(m.output)", '账本成员产出走显示层'],
    ['src/views/TeamsView.vue', 'e.ok === false ? failureReason(', '团队页运行行走显示层'],
    ['src/components/chat/MessageList.vue', ":title=\"t('思考')\"", 'Think 行标题中文化'],
    ['src/components/chat/TeamDispatchCard.css', '.tdc-sub', '派遣卡子任务单行摘要'],
    ['src/components/chat/TeamDispatchCard.vue', 'tdc-strategy', '派遣卡头部策略行'],
    ['src/components/chat/AgentLanes.css', '.al-lane-sub', '账本子任务单行截断（trace-panels 板口径）'],
    ['src/components/chat/AgentLanes.css', '-webkit-line-clamp: 1', '账本产出钳一行'],
  ]
  for (const [file, needle, label] of leakGuard) {
    assert(`#76：${label}`, read(file).includes(needle), `${file} :: ${needle}`)
  }

  // #93（2026-11-28 真机：选深度研究团队发送，模型 thinking 自述 team_dispatch
  // 不在函数列表并编造 run 号）。根因不是挂载丢——探针实证 schema 29 工具全程
  // 在场——是 25 个扩展工具全缺 promptSnippet，内核文字清单只列四个内置，
  // 弱模型按清单判「有没有」。check:extensions 已加硬规则，这里锁源码现状防回潮。
  const extDir = path.join(ROOT, 'src-tauri/extensions')
  const regToolFiles = fs.readdirSync(extDir).filter((f) => f.endsWith('.ts') && f !== 'zz-probe.ts')
  const snippetMiss = []
  for (const f of regToolFiles) {
    const src = read(`src-tauri/extensions/${f}`)
    for (const m of src.matchAll(/registerTool\(\{[\s\S]*?name:\s*['"]([\w-]+)['"]/g)) {
      const head = src.slice(m.index, m.index + 600)
      if (!head.includes('promptSnippet')) snippetMiss.push(`${f}:${m[1]}`)
    }
  }
  assert('#93：全部 registerTool 带 promptSnippet（文字工具清单缺名=模型幻觉根因）',
    snippetMiss.length === 0, `缺 snippet: ${snippetMiss.join(', ')}`)
  assert('#93：check:extensions 有 promptSnippet 硬规则',
    read('scripts/check-extensions.mjs').includes("propertyValue(obj, 'promptSnippet')"),
    '静态闸门规则在场')

  // #93 图一（G6 空态三分型，2026-11-28 截图：已建深度研究团队但账本页显「还没有团队」）：
  // 读取失败被吞成空数组，「读不到」撒谎「真没有」。两处读取点各锁分型在场。
  assert('#93 图一：AgentLanes 空态分型——失败态带重试（读不到≠真没有）',
    lanesSrc.includes('teamsFailed.value = true') &&
      lanesSrc.includes("t('团队清单读取失败（内核没有响应）。')") &&
      read('src/components/chat/AgentLanes.css').includes('.al-empty-state.failed'),
    'AgentLanes failed 分型')
  assert('#93 图一：ComposerPlusMenu 团队 tab 空态分型——失败态带重试',
    read('src/components/chat/ComposerPlusMenu.vue').includes('teamsFailed.value = true') &&
      read('src/components/chat/ComposerPlusMenu.vue').includes("@click=\"loadTeams\">{{ t('重试') }}"),
    'cpm 团队 failed 分型')

  // B2（重设计 2026-11-28 §14 板）轨迹与账本施工形态静态锁：
  // 指标并页签带、主干开关上提单例、折叠轮状态词提行首、策略降灰字、回退章进收起态。
  const apVue = read('src/components/chat/ActivityPanel.vue')
  const apCss = read('src/components/chat/ActivityPanel.css')
  assert('#94 B2①：指标带下线并页签带（meta-strip 死，ap-tab-metrics 接管）',
    !apVue.includes('class="meta-strip"') &&
      !apCss.includes('.meta-strip') &&
      apVue.includes('class="ap-tab-metrics"') &&
      apCss.includes('.ap-tab-metrics'),
    'meta-strip 零残留 + metrics 在场')
  assert('#94 B2②：主干开关出 RunGraph 进 ActivityPanel 单例（trunkView prop 下发）',
    !read('src/components/chat/RunGraph.vue').includes('rg-trunk') &&
      !read('src/components/chat/RunGraph.css').includes('.rg-trunk') &&
      apVue.includes('class="ap-tab-trunk"') &&
      apVue.includes(':trunk-view="trunkView"') &&
      read('src/components/chat/RunGraph.vue').includes('trunkView?: boolean'),
    '开关单例化')
  assert('#94 B2③：折叠轮状态词提行首 .rf-status.st（G3 点词制，runSummary 本体不动）',
    apVue.includes('class="rf-status st"') && apVue.includes('runStatusText(c.status)') &&
      apCss.includes('.run-fold'),
    'rf-status 行首点词')
  const lanesCssB2 = read('src/components/chat/AgentLanes.css')
  // trace-panels 版：策略词彻底出头部——.al-chip 下线，灰字走收据 meta 行（无胶囊底）。
  assert('#94 B2④⑤：策略降灰字（.al-chip 死、.al-run-meta 无底色）+ 回退章进收起态',
    !lanesCssB2.includes('.al-chip') &&
      !read('src/components/chat/AgentLanes.vue').includes('al-chip') &&
      /\.al-run-meta\s*\{[^}]*\}/.test(lanesCssB2) &&
      !/\.al-run-meta\s*\{[^}]*background:/m.test(lanesCssB2) &&
      lanesCssB2.includes('.al-run-flag') &&
      read('src/components/chat/AgentLanes.vue').includes('class="al-run-flag"'),
    'al-chip 零残留 + meta 灰字 + flag 章')

  // #95（2026-11-28 真机图一：智能体页签下拉列全部 8 支团队，本会话从没碰过
  // 「代码小队·0次」这类噪音）。账本与下拉必须吃会话作用域：ChatView 的
  // dispatchRefs 一路透传 TraceDrawer → ActivityPanel → AgentLanes；非空时
  // 下拉只列派过的团、账本只显派过的 run；空时回落全局（新会话仍能浏览）。
  assert('#95：AgentLanes 吃 sessionDispatch 双层过滤（团队面 + run 面）',
    lanesSrc.includes('sessionDispatch?: Array<{ teamId: string; runId: string }>') &&
      lanesSrc.includes('const scopedTeams = computed') &&
      lanesSrc.includes('dispatchTeamIds.value.has(x.id)') &&
      lanesSrc.includes('dispatchRunIds.value.has(r.runId)'),
    'AgentLanes 会话作用域')
  assert('#131：团队面砍掉全局回落（智能体页不是团队浏览器，没派遣就没有下拉）',
    !/scopedTeams[\s\S]*?:\s*teams\.value,\s*\n\s*\)/.test(lanesSrc) &&
      lanesSrc.includes('teams.value.filter((x) => dispatchTeamIds.value.has(x.id))') &&
      lanesSrc.includes('const multiTeam = computed'),
    '回落已死 + multiTeam 判据在场')
  assert('#95：dispatchRefs 全链透传（ChatView → TraceDrawer → ActivityPanel → AgentLanes）',
    read('src/views/ChatView.vue').includes(':session-dispatch="dispatchRefs"') &&
      read('src/components/chat/TraceDrawer.vue').includes(':session-dispatch="sessionDispatch"') &&
      read('src/components/chat/ActivityPanel.vue').includes(':session-dispatch="props.sessionDispatch"'),
    '透传链')
  assert('#95：空态第四型——全局有团但本会话没派遣要说实话（不复用「还没有团队」撒谎）',
    lanesSrc.includes("t('本会话还没有派遣过团队。选团发消息后，调度记录会在这里按成员分道展示。')") &&
      read('src/i18n/en-US/chat.ts').includes('本会话还没有派遣过团队'),
    '四态空态')
  assert('#131：空态第五型——派遣过但团已不在名录（被删/换机），不许报「还没派遣」',
    lanesSrc.includes("t('本会话派遣的团队已不在本机名录里（被删除或换了机器）。')") &&
      read('src/i18n/en-US/chat.ts').includes('本会话派遣的团队已不在本机名录里'),
    '五态空态')
  // #131：二级页签激活态必须两主题都看得见——浅色档 --bg-elev 与 --bg-panel
  // 同为白，白上白隐形（用户判「不知道在哪个 tab」）。激活档锁 mint 软底。
  assert('#131：ap-tab 激活态吃 accent-soft（禁回退 bg-elev 白上白）',
    /\.ap-tab\.on\s*\{[^}]*background:\s*var\(--accent-soft\)/.test(apCss) &&
      !/\.ap-tab\.on\s*\{[^}]*var\(--bg-elev\)/.test(apCss),
    'ActivityPanel.css .ap-tab.on accent-soft')

  // B1-b（重设计 2026-11-28 §13）消息流施工形态静态锁：轮头章节线、静/动两点制、
  // 产出单行收据、气泡 mint 杠。B1-a 落地页改造经用户复核判回退（11-28 截图），锁一并撤销。
  const msgCss = read('src/components/chat/MessageList.css')
  assert(
    'B1-b①：轮头章节线（turn-head 通栏上分隔线）',
    /\.turn-head\s*\{[^}]*border-top:\s*1px solid var\(--border-soft\)/.test(msgCss),
    'MessageList.css .turn-head border-top',
  )
  assert(
    'B1-b②：静/动两点制——state-live 脉冲、state-wait 静止（等待档独立拆出）',
    /\.turn-head\.state-live \.crow-icon\s*\{[^}]*animation:\s*st-pulse/.test(msgCss) &&
      msgCss.includes('.turn-head.state-wait .crow-icon') &&
      read('src/components/chat/MessageList.vue').includes("return 'state-wait'"),
    'MessageList.css state-live 脉冲 / state-wait 静止 + .vue 判据',
  )
  const tdcCss = read('src/components/chat/TeamDispatchCard.css')
  assert(
    'B1-b③：收据形态（状态胶囊 + 姓名·子任务 + 产出按需展开）',
    /grid-template-columns:\s*auto minmax\(0, 1fr\) auto/.test(tdcCss) &&
      /\.tdc-main\s*\{[^}]*white-space:\s*nowrap/.test(tdcCss) &&
      /\.tdc-out\.full\s*\{/.test(tdcCss) &&
      // S3：成功成员展开体是 markdown 容器，且与结果汇总共用同一组 :deep 元素族
      /\.tdc-out-md\s*\{/.test(tdcCss) &&
      /\.tdc-out-md :deep\(/.test(tdcCss) &&
      read('src/components/chat/TeamDispatchCard.vue').includes('v-if="r.output && openOutputs.has(r.key)"'),
    'TeamDispatchCard.css 收据栅格 / .tdc-main 单行 / .tdc-out.full / .tdc-out-md + :deep 族 / .vue 按需展开',
  )
  // S3 二轮（用户判「太丑」）：展开体是报告不是收据——正文字阶、缩进隶属杠、
  // 标题分层、码芯片离底、pre 底换 --bg，全部锁死防回退成 12px 砖墙。
  assert(
    'S3②：展开体报告形态（fs-body 字阶 / out-line 缩进+左杠 / h1h2 抬档 / code 吃 bg-hover / pre 吃 --bg）',
    /\.tdc-out-md\s*\{[^}]*font-size:\s*var\(--fs-body\)/.test(tdcCss) &&
      /\.tdc-out-line\s*\{[^}]*grid-column:\s*2 \/ -1/.test(tdcCss) &&
      /\.tdc-out-line\s*\{[^}]*border-left:\s*2px solid/.test(tdcCss) &&
      /:deep\(h2\)[\s\S]*?\{\s*margin:[^}]*font-size:\s*var\(--fs-section\)/.test(tdcCss) &&
      /\.tdc-out-md :deep\(code\)[\s\S]*?\{[^}]*background:\s*var\(--bg-hover\)/.test(tdcCss) &&
      /\.tdc-out-md :deep\(pre\)[^]*?\{[^}]*background:\s*var\(--bg\)[^}]*\}/.test(tdcCss) &&
      /\.tdc-final-body\s*\{[^}]*font-size:\s*var\(--fs-body\)/.test(tdcCss),
    'TeamDispatchCard.css 报告字阶 / 缩进杠 / 标题分层 / 码芯片 / pre 底色',
  )
  assert(
    'S3②：对话列宽令牌放宽（消息流与 composer 共同吃 920 封顶）',
    /--chat-col:\s*clamp\(480px,\s*78vw,\s*920px\)/.test(read('src/styles/base.css')),
    'base.css --chat-col 78vw/920px',
  )
  // 设置去重 + 悬浮滚动条：跳卡入口与合并项禁回退。
  const settingsDedupSrc = read('src/views/SettingsView.vue')
  const deadTabs = ['profile', 'personalize', 'agent', 'assistant', 'dataImport', 'dataManage', 'device', 'flow', 'model']
  assert(
    '设置去重：跳卡与合并项全清（8 项真实分区）',
    deadTabs.every((x) => !new RegExp(`id: '${x}'`).test(settingsDedupSrc)) &&
      !settingsDedupSrc.includes('jumpInfo') &&
      !settingsDedupSrc.includes("tab === 'appearance' || tab === 'personalize'") &&
      !settingsDedupSrc.includes("tab === 'desktop' || tab === 'device'") &&
      !settingsDedupSrc.includes("tab === 'tools' || tab === 'flow'"),
    'SettingsView.vue 源码',
  )
  // 模型去重：设置弹窗与模型页功能只留一份，禁回退成 embedded 双入口。
  const settingsSrc = read('src/views/SettingsView.vue')
  const modelsSrc = read('src/views/ModelsView.vue')
  assert(
    '模型去重：设置弹窗无模型分区 + 主侧栏模型页唯一入口',
    !settingsSrc.includes('ModelsView') &&
      !settingsSrc.includes("| 'model'") &&
      !settingsSrc.includes("tab === 'model'") &&
      !modelsSrc.includes('defineProps<{ embedded?: boolean }>()'),
    'SettingsView.vue / ModelsView.vue 源码',
  )
  // 结论块分界（用户判「每个进度之间分不清」）：板 chat-run.html 的
  // .receipt .row 有 padding+border-bottom、.verdict 有软底——三样都锁死。
  assert(
    '结论块分界：成员行底分隔线 + 行内 pad + 结论条软底 + 展开体 strong 左杠',
    /\.tdc-row\s*\{[^}]*padding:\s*var\(--sp-2\)/.test(tdcCss) &&
      /\.tdc-row\s*\{[^}]*border-bottom:\s*1px solid var\(--border\)/.test(tdcCss) &&
      /\.tdc-row:last-child\s*\{\s*border-bottom:\s*0/.test(tdcCss) &&
      /\.tdc-verdict\.ok\s*\{[^}]*background:\s*var\(--ok-soft\)/.test(tdcCss) &&
      /\.tdc-verdict\.bad\s*\{[^}]*background:\s*var\(--danger-soft\)/.test(tdcCss) &&
      /\.tdc-out-line\s*\{[^}]*border-left:\s*2px solid var\(--border-strong\)/.test(tdcCss),
    'TeamDispatchCard.css 行分隔/结论软底/strong 左杠',
  )
  assert(
    'B1-b④：用户气泡左 3px mint 杠（材质上档，扫读锚点）',
    /\.txt\s*\{[^}]*border-left:\s*3px solid var\(--accent\)/.test(msgCss),
    'MessageList.css .txt border-left mint',
  )

  const flash = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  await flash.addInitScript(`localStorage.setItem('pi-workbench:theme','dark')`)
  await flash.addInitScript(`window.__PI_REPLAY_MODE__ = true; window.__PI_REPLAY_ACTIVE__ = true`)
  await flash.addInitScript(PI_STUB_SCRIPT)
  await flash.addInitScript(() => {
    const key = '__vc_loads'
    sessionStorage.setItem(key, String(Number(sessionStorage.getItem(key) ?? 0) + 1))
    const frames = []
    const t0 = performance.now()
    const tick = () => {
      frames.push(getComputedStyle(document.documentElement).backgroundColor)
      if (performance.now() - t0 < 1500) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    window.__vcFrames = frames
  })
  await flash.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'commit' })
  await flash.waitForTimeout(1400)
  const flashFrames = await flash.evaluate(() => window.__vcFrames ?? [])
  const whiteFrames = flashFrames.filter((c) => c === 'rgb(255, 255, 255)' || c === 'rgba(0, 0, 0, 0)')
  assert(
    '首帧底色为主题底色（不出现白屏帧）',
    flashFrames.length > 0 && whiteFrames.length === 0,
    `frames=${flashFrames.length} white=${whiteFrames.length} first=${flashFrames[0] ?? 'none'}`,
  )
  const loadsBefore = await flash.evaluate(() => Number(sessionStorage.getItem('__vc_loads')))
  await flash.reload({ waitUntil: 'load' })
  await flash.waitForTimeout(900)
  const loadsAfter = await flash.evaluate(() => Number(sessionStorage.getItem('__vc_loads')))
  const mounted = await flash.locator('.app-shell').count()
  assert(
    '重载一次只加载一次（没有 reload 循环），且挂载后容器有内容',
    loadsBefore === 1 && loadsAfter === 2 && mounted === 1,
    `loads=${loadsBefore}→${loadsAfter} shell=${mounted}`,
  )
  await flash.close()

  // ── 页面壳定律：宽屏下内容页按语义档封顶，档内边线对齐、档间中心对齐。──
  // 阅读列 880（inbox/plugins/projects）· 栅格列 1120（capabilities/models/workspace）
  // · 通用列 1280（library）。各档 margin auto 居中，视觉中轴同一条。
  const wide = await browser.newPage({ viewport: { width: 1800, height: 950 } })
  await wide.addInitScript(PI_STUB_SCRIPT)
  const shellPages = [
    ['收件箱', '#/inbox', '.inbox-view', 880],
    ['插件', '#/plugins', '.wd-community', 880],
    ['能力中心', '#/capabilities', '.wd-market', 1120],
    ['资料库', '#/library', '.wd-library', 1280],
    ['项目', '#/projects', '.wd-p-center', 880],
    ['模型', '#/models', '.page-inner', 1120],
    ['项目工作台', '#/projects/p-flow-b', '.pw', 1120],
  ]
  const edges = []
  for (const [name, hash, sel, expected] of shellPages) {
    await wide.goto(`http://localhost:${PORT}/${hash}`, { waitUntil: 'load' })
    await wide.waitForTimeout(500)
    const box = await wide.evaluate((s) => {
      const el = document.querySelector(s)
      if (!el) return null
      const r = el.getBoundingClientRect()
      const cs = getComputedStyle(el)
      return {
        left: Math.round(r.left),
        right: Math.round(r.right),
        width: Math.round(r.width),
        capped: cs.maxWidth !== 'none',
      }
    }, sel)
    edges.push({ name, expected, ok: !!box && box.capped && Math.abs(box.width - expected) <= 2, ...box })
  }
  assert(
    '页面壳：七个内容页按语义档封顶（880/1120/1280）',
    edges.every((e) => e.ok),
    JSON.stringify(edges.map((e) => `${e.name}:${e.width ?? 'none'}/${e.expected}`)),
  )
  for (const tier of [880, 1120, 1280]) {
    const group = edges.filter((e) => e.expected === tier)
    if (group.length < 2) continue
    const first = group[0]
    assert(
      `页面壳：${tier} 档内容边线同一条对齐线（≤2px）`,
      group.every((e) => e.ok && Math.abs(e.left - first.left) <= 2 && Math.abs(e.right - first.right) <= 2),
      JSON.stringify(group.map((e) => `${e.name}:${e.left}→${e.right}`)),
    )
  }
  const axis = (edges[0].left + edges[0].right) / 2
  assert(
    '页面壳：各档视觉中轴对齐（≤2px）',
    edges.every((e) => e.ok && Math.abs((e.left + e.right) / 2 - axis) <= 2),
    JSON.stringify(edges.map((e) => `${e.name}:${(e.left + e.right) / 2}`)),
  )

  // ── 设计基座 2026-11-27：收件箱未读驱动 ─────────────────────────
  // 失败未读置顶 → 未读成功 → 已读沉底；失败行带胶囊与补跑键；
  // 任务状态词收编基座 .st（色彩非唯一区分，旁边必有文字）。
  await wide.goto('http://localhost:' + PORT + '/#/inbox', { waitUntil: 'load' })
  await wide.waitForTimeout(600)
  const ibRows = wide.locator('.ib-list .ib-item')
  assert('#ib：种子三条目渲染', (await ibRows.count()) === 3, String(await ibRows.count()))
  const ibZones = await wide.locator('.ib-panel').evaluateAll((els) =>
    els.map((el) => el.getAttribute('data-zone')),
  )
  assert('#ib：两区分层标记（运行产物 / 定时计划）', ibZones.join(',') === 'results,jobs', ibZones.join(','))
  const ibTitles = (await ibRows.allTextContents()).map((s) => s.replace(/\s+/g, ' ').trim())
  assert(
    '#ib：未读驱动排序（失败未读→未读成功→已读沉底）',
    ibTitles[0].includes('依赖巡检') && ibTitles[1].includes('每日代码库简报') && ibTitles[2].includes('每日代码库简报'),
    ibTitles.join('|'),
  )
  assert(
    '#ib：失败行挂基座胶囊「失败」',
    (await ibRows.nth(0).locator('.ib-item-flag.st.bad').innerText()).includes('失败'),
  )
  assert('#ib：失败行有带文字补跑键', (await ibRows.nth(0).locator('.ib-rerun').count()) === 1 &&
    (await ibRows.nth(0).locator('.ib-rerun').innerText()).includes('补跑'))
  // 板几何：计划区透明底 + 0.88 灰档；失败行原因 danger 墨；产物行 < 80（板 69–72 档）。
  const ibGeom = await wide.evaluate(() => {
    const jobs = document.querySelector(".ib-panel[data-zone='jobs']")
    const failBody = document.querySelector('.ib-item.failure .ib-item-body')
    const item = document.querySelector('.ib-item')
    return {
      jobsBg: jobs ? getComputedStyle(jobs).backgroundColor : '',
      jobsOp: jobs ? parseFloat(getComputedStyle(jobs).opacity) : 1,
      failColor: failBody ? getComputedStyle(failBody).color : '',
      itemH: item ? Math.round(item.getBoundingClientRect().height) : 0,
    }
  })
  assert(
    '#ib：计划区无卡底且压灰 + 失败原因 danger 墨 + 产物行收紧',
    ibGeom.jobsBg === 'rgba(0, 0, 0, 0)' && ibGeom.jobsOp <= 0.9 &&
      ibGeom.failColor.includes('220') && ibGeom.itemH <= 80,
    JSON.stringify(ibGeom),
  )
  assert(
    '#ib：成功行不挂失败胶囊不挂补跑键',
    (await ibRows.nth(1).locator('.ib-item-flag').count()) === 0 &&
      (await ibRows.nth(1).locator('.ib-rerun').count()) === 0,
  )
  // 就地处置：补跑 → 桩按后端语义收敛（job 转 done + 新 result 未读入账）。
  await ibRows.nth(0).locator('.ib-rerun').click()
  await wide.waitForFunction(() => document.querySelectorAll('.ib-list .ib-item').length === 4, { timeout: 4000 }).catch(() => {})
  assert('#ib：补跑后条目数收敛为 4（旧告警留档 + 新结果入账）', (await ibRows.count()) === 4, String(await ibRows.count()))
  assert(
    '#ib：补跑后任务状态胶囊转基座绿「已完成」',
    (await wide.locator('.ib-jobs .ib-chip.st.ok').first().innerText()).includes('已完成'),
  )
  // 全部已读：未读计数消失，排序整组沉底（不再有 w=2/3 档）。
  await wide.locator('.ib-head-actions .ib-btn', { hasText: '全部标记已读' }).click()
  await wide.waitForFunction(() => document.querySelectorAll('.ib-item.unread').length === 0, { timeout: 4000 }).catch(() => {})
  assert(
    '#ib：全部已读后计数与未读圆点清零',
    (await wide.locator('.ib-panel-count').first().innerText()).includes('共 4 条') &&
      (await wide.locator('.ib-item.unread').count()) === 0,
    await wide.locator('.ib-panel-count').first().innerText().catch(() => 'missing'),
  )
  await wide.close()

  // ── 专家团派遣不再卡住：走 team_dispatch 工具，非 /team 命令 ───────
  // 独立页面：命令通道不产 agent 事件，前端会等 180s；工具调用走正常 agent 轮次。
  const teamPage = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  // scripted 模式：stub 预绑工作目录并记录 pi_send 正文（非 scripted 首次发送要先走
  // #31 自动创建工作区或弹窗绑目录）
  await teamPage.addInitScript('window.__PI_SCRIPTED__ = true')
  await teamPage.addInitScript(PI_STUB_SCRIPT)
  await teamPage.goto(`http://localhost:${PORT}/#/chat`, { waitUntil: 'load' })
  await teamPage.waitForTimeout(700)
  await teamPage.locator('.hero-input-wrap .cpm-trigger').click()
  await teamPage.waitForTimeout(200)
  await teamPage.locator('.cpm-menu .cpm-row', { hasText: '专家' }).click()
  await teamPage.waitForTimeout(250)
  await teamPage.locator('.cpm-menu .cpm-tab').nth(1).click()
  await teamPage.waitForTimeout(200)
  await teamPage.locator('.cpm-menu .cpm-expert').first().click()
  await teamPage.waitForTimeout(200)
  assert('#86：专家团选中后 chip 回显', (await teamPage.locator('.hero-input-wrap .cpm-chip.team').count()) === 1, '')
  await teamPage.locator('.hero-input-wrap .app-textarea').first().fill('检查当前项目问题')
  await teamPage.locator('.hero-send').click()
  await teamPage.waitForFunction(() => String(window.__PI_STUB__?.lastSent ?? '').length > 0, { timeout: 6000 }).catch(() => {})
  const teamSent = await teamPage.evaluate(() => String(window.__PI_STUB__?.lastSent ?? ''))
  assert('#86：派遣走 team_dispatch 工具指令', teamSent.includes('team_dispatch tool'), teamSent.slice(0, 160))
  assert('#86：不再下发 /team 命令（命令通道无 settled 会卡 180s）', !teamSent.includes('/team dispatch'), teamSent.slice(0, 160))
  await teamPage.close()

  // 浏览器预览下 Tauri IPC 缺失属预期；只提示，不作为失败项。
  if (errors.length) {
    console.log(`\n提示：捕获 ${errors.length} 条页面异常（浏览器预览无 Tauri IPC 时属预期）`)
    for (const line of errors.slice(0, 5)) console.log('  ' + line)
  }

  await browser.close()
  server.close()

  const failed = results.filter((r) => !r.ok)
  console.log(`\n截图输出：${OUT}`)
  console.log(`断言：${results.length - failed.length}/${results.length} 通过`)
  process.exit(failed.length ? 1 : 0)
}

main().catch((e) => {
  console.error('visual-check 失败：', e)
  process.exit(1)
})
