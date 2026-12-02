// ALIGN-27 Codex 口径真机实拍（webkit-2388 = Tauri 同款渲染层，连用户跑着的 dev 1420 + IPC 桩）。
// 浅色会话列翻白后的三档递进必须量像素：白列(#fff) → hover 芯片/气泡(#f2f3f6) → 代码块(#edeef2)。
// 深色主题零改动 = 同弹药下所有底色回到深色档。headless 默认 overlay 滚动条不绘制，必须 webkit。
// 用法：node scripts/align27-real-shots.mjs
import path from 'node:path'
import fs from 'node:fs'
import { loadPlaywright } from './lib/preview.mjs'
import { PI_STUB_SCRIPT as STUB_SCRIPT } from './lib/pi-stub.mjs'

const { webkit } = loadPlaywright()
const PORT = process.env.PI_DEV_PORT ?? '1420'
const BASE = `http://localhost:${PORT}`
const OUT = path.resolve('.visual-check')
fs.mkdirSync(OUT, { recursive: true })

const browser = await webkit.launch({
  headless: true,
  executablePath: path.join(process.env.HOME ?? '', 'Library/Caches/ms-playwright/webkit-2388/pw_run.sh'),
})

const rgbOf = (s) => (String(s).match(/\d+(\.\d+)?/g) || []).slice(0, 3).map(Number)
const parseToken = (s) => {
  const v = String(s).trim()
  if (v.startsWith('#')) {
    const h = v.replace('#', '')
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16))
  }
  return rgbOf(v)
}
const sameColor = (a, b) => a.length === 3 && b.length === 3 && a.every((x, i) => Math.abs(x - b[i]) <= 3)
const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]

async function shoot(theme) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.on('pageerror', (e) => {
    const s = String(e)
    if (!s.includes('__TAURI')) console.log('PAGEERR', s.slice(0, 160))
  })
  await page.addInitScript(`localStorage.setItem('pi-workbench:theme', ${JSON.stringify(theme)})`)
  await page.addInitScript('window.__PI_SCRIPTED__ = true; window.__PI_REPLAY_ACTIVE__ = true; window.__PI_MD_AMMO__ = true')
  await page.addInitScript(STUB_SCRIPT)
  await page.goto(`${BASE}/#/chat`, { waitUntil: 'commit' })
  await page.waitForSelector('.hero-input-wrap .app-textarea', { timeout: 15000 })
  // 工具行开座（chip 模式）：过程行 .crow-ic 才会渲染——盖线件的底色必须实拍到。
  await page.evaluate(() => { window.__PI_STUB__.chip = true })
  // 喂真机同款长文本弹药：markdown 全形态（h2 / 行内 code / 围栏块 / 表格）走 scripted 回复。
  await page.locator('.hero-input-wrap .app-textarea').first().click()
  await page.keyboard.type('验收对话区版式：给我一份带代码块和表格的报告')
  await page.locator('.hero-send').first().click()
  await page.waitForSelector('.msgs .md pre', { timeout: 20000 })
  await page.waitForTimeout(900)

  const probe = await page.evaluate(() => {
    const q = (s) => document.querySelector(s)
    const bg = (s) => {
      const el = q(s)
      return el ? getComputedStyle(el).backgroundColor : null
    }
    const root = getComputedStyle(document.documentElement)
    return {
      centerBg: bg('.center:not(.hero)'),
      bubbleBg: bg('.msg-row.user .txt'),
      bubbleBorder: (() => {
        const el = q('.msg-row.user .txt')
        return el ? getComputedStyle(el).borderLeftWidth + ' ' + getComputedStyle(el).borderLeftColor : null
      })(),
      codeBg: bg('.md code'),
      preBg: bg('.md pre'),
      thBg: bg('.md th'),
      crowIcBg: bg('.crow-ic') ?? bg('.turn-status .ts-ic'),
      composerBg: bg('.composer'),
      tokens: {
        bg: root.getPropertyValue('--bg').trim(),
        bgPanel: root.getPropertyValue('--bg-panel').trim(),
        bgHover: root.getPropertyValue('--bg-hover').trim(),
        accent: root.getPropertyValue('--accent').trim(),
      },
      hasMd: {
        h2: !!q('.md h2'),
        code: !!q('.md code'),
        pre: !!q('.md pre'),
        th: !!q('.md th'),
      },
    }
  })

  const tk = probe.tokens
  const C = {
    center: rgbOf(probe.centerBg),
    bubble: rgbOf(probe.bubbleBg),
    code: rgbOf(probe.codeBg),
    pre: rgbOf(probe.preBg),
    th: rgbOf(probe.thBg),
    crow: rgbOf(probe.crowIcBg),
    panel: parseToken(tk.bgPanel),
    hover: parseToken(tk.bgHover),
    bg: parseToken(tk.bg),
  }
  const checks = []
  if (theme === 'light') {
    checks.push(
      ['markdown 全形态上屏（h2/code/pre/th）', probe.hasMd.h2 && probe.hasMd.code && probe.hasMd.pre && probe.hasMd.th],
      ['会话列翻白 = --bg-panel(#fff)', sameColor(C.center, C.panel)],
      ['用户气泡 = --bg-hover 档', sameColor(C.bubble, C.hover)],
      ['气泡 mint 左杠保留（3px + --accent）',
        !!probe.bubbleBorder && probe.bubbleBorder.startsWith('3px') &&
        sameColor(rgbOf(probe.bubbleBorder.slice(3)), parseToken(tk.accent))],
      ['行内 code = --bg-hover 档', sameColor(C.code, C.hover)],
      ['代码块 = --bg 档（比白列深两档）', sameColor(C.pre, C.bg)],
      ['表头 = --bg-hover 档', sameColor(C.th, C.hover)],
      ['过程行盖线件跟白列同值', sameColor(C.crow, C.panel)],
      ['三档递进：列 > 芯片 > 块（亮度单调下降）', lum(C.center) > lum(C.hover) && lum(C.hover) > lum(C.bg)],
      ['composer 带透明（无灰接缝）', probe.composerBg === 'rgba(0, 0, 0, 0)' || probe.composerBg === 'transparent'],
    )
  } else {
    checks.push(
      ['markdown 全形态上屏', probe.hasMd.h2 && probe.hasMd.code && probe.hasMd.pre && probe.hasMd.th],
      ['深色零改动：列 = --bg 深档（覆盖不生效）', sameColor(C.center, C.bg)],
      ['深色零改动：气泡 = --bg-elev 档（比列亮）', lum(C.bubble) > lum(C.center)],
      ['深色零改动：代码块 = --bg-elev 档', lum(C.pre) > lum(C.center)],
      ['深色零改动：盖线件跟列同值', sameColor(C.crow, C.bg)],
      ['深色零改动：composer 仍吃 --bg', sameColor(rgbOf(probe.composerBg), C.bg)],
    )
  }
  console.log(`\n== theme=${theme} ==`)
  for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  console.log(`  center=${probe.centerBg} bubble=${probe.bubbleBg} code=${probe.codeBg} pre=${probe.preBg} th=${probe.thBg}`)
  console.log(`  crow=${probe.crowIcBg} composer=${probe.composerBg}`)
  console.log(`  tokens: bg=${tk.bg} panel=${tk.bgPanel} hover=${tk.bgHover}`)

  await page.screenshot({ path: path.join(OUT, `62-align27-chat-${theme}.png`), fullPage: false })
  const allOk = checks.every(([, ok]) => ok)
  await page.close()
  return allOk
}

let pass = 0
let total = 0
for (const theme of ['light', 'dark']) {
  const ok = await shoot(theme)
  total++
  if (ok) pass++
}
await browser.close()
console.log(`\n结果：${pass}/${total} 主题全绿`)
process.exit(pass === total ? 0 : 1)
