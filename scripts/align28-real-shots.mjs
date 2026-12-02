// ALIGN-28 真机实拍（webkit-2388 = Tauri 同款渲染层，连用户跑着的 dev 1420 + IPC 桩）。
// 验三处：① 资料库记忆页底部横条消失（微溢出阈值 + overflow-x:hidden）；
// ② memory 视图 LibraryPanel 标题头不渲染、其它视图仍在；③ 模型/工作台选中态 accent-soft 非白上白。
// 用法：node scripts/align28-real-shots.mjs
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

async function newPage(theme) {
  const page = await browser.newPage({ viewport: { width: 1155, height: 771 } })
  page.on('pageerror', (e) => {
    const s = String(e)
    if (!s.includes('__TAURI')) console.log('PAGEERR', s.slice(0, 160))
  })
  await page.addInitScript(`localStorage.setItem('pi-workbench:theme', ${JSON.stringify(theme)})`)
  await page.addInitScript('window.__PI_SCRIPTED__ = true; window.__PI_REPLAY_ACTIVE__ = true')
  await page.addInitScript(STUB_SCRIPT)
  return page
}

async function shootMemory(theme) {
  const page = await newPage(theme)
  await page.goto(`${BASE}/#/library?view=memory`, { waitUntil: 'commit' })
  await page.waitForSelector('.lib-memory-shell', { timeout: 15000 })
  await page.waitForTimeout(1200)

  const probe = await page.evaluate(() => {
    const q = (s) => document.querySelector(s)
    const bars = [...document.querySelectorAll('.pi-osb')].map((b) => {
      const r = b.getBoundingClientRect()
      const cs = getComputedStyle(b)
      return { axis: parseFloat(cs.width) > parseFloat(cs.height) ? 'h' : 'v', y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
    })
    const shell = q('.lib-memory-shell')
    return {
      bars,
      libHeader: !!q('.lib-header'),
      libTitle: q('.lib-title')?.textContent.trim() ?? '',
      memoryHead: !!q('.memory .aops-head'),
      innerText: q('.wd-library')?.innerText.slice(0, 120) ?? '',
      shellOverflow: shell ? shell.scrollWidth - shell.clientWidth : -1,
      tokens: (() => {
        const r = getComputedStyle(document.documentElement)
        return { soft: r.getPropertyValue('--accent-soft').trim(), accent: r.getPropertyValue('--accent').trim() }
      })(),
    }
  })

  const checks = [
    ['记忆视图无横向浮条（通栏灰线消失）', probe.bars.filter((b) => b.axis === 'h').length === 0],
    ['LibraryPanel 标题头不渲染', !probe.libHeader],
    ['MemoryView 自身说明头仍在（信息不丢）', probe.memoryHead],
  ]
  console.log(`\n== memory theme=${theme} ==`)
  for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  console.log(`  bars=${JSON.stringify(probe.bars)} header=${probe.libHeader} overflow=${probe.shellOverflow}`)
  console.log(`  text=${probe.innerText.replace(/\n/g, '|').slice(0, 90)}`)
  await page.screenshot({ path: path.join(OUT, `63-align28-memory-${theme}.png`) })
  const ok = checks.every(([, c]) => c)
  await page.close()
  return ok
}

async function shootHeader(theme) {
  const page = await newPage(theme)
  await page.goto(`${BASE}/#/library`, { waitUntil: 'commit' })
  await page.waitForSelector('.lib-header', { timeout: 15000 })
  await page.waitForTimeout(400)
  const probe = await page.evaluate(() => ({
    header: !!document.querySelector('.lib-header'),
    title: document.querySelector('.lib-header .page-title')?.textContent.trim() ?? '',
    tabs: document.querySelectorAll('.lib-tab').length,
  }))
  const checks = [
    ['资产库视图标题头仍在（只砍记忆视图）', probe.header && probe.title === '资料库'],
    ['页签栏仍在', probe.tabs >= 4],
  ]
  console.log(`\n== library theme=${theme} ==`)
  for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  await page.screenshot({ path: path.join(OUT, `63-align28-library-${theme}.png`) })
  const ok = checks.every(([, c]) => c)
  await page.close()
  return ok
}

async function shootTabs(theme, route, sel) {
  const page = await newPage(theme)
  await page.goto(`${BASE}/#/${route}`, { waitUntil: 'commit' })
  await page.waitForSelector(sel, { timeout: 15000 })
  await page.waitForTimeout(400)
  const probe = await page.evaluate((s) => {
    const el = document.querySelector(s)
    const root = getComputedStyle(document.documentElement)
    return {
      bg: el ? getComputedStyle(el).backgroundColor : null,
      color: el ? getComputedStyle(el).color : null,
      soft: root.getPropertyValue('--accent-soft').trim(),
      accent: root.getPropertyValue('--accent').trim(),
    }
  }, sel)
  // rgba accent-soft 底解析为 rgba(...)，与令牌色同族即通过；白底(255,255,255)必挂。
  const checks = [
    ['选中态非白底', !sameColor(rgbOf(probe.bg), [255, 255, 255])],
    ['选中态吃 accent 字', sameColor(rgbOf(probe.color), parseToken(probe.accent))],
  ]
  console.log(`\n== ${route} ${sel} theme=${theme} ==`)
  for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  console.log(`  bg=${probe.bg} color=${probe.color} soft=${probe.soft}`)
  await page.screenshot({ path: path.join(OUT, `63-align28-${route.replace('/', '-')}-${theme}.png`) })
  const ok = checks.every(([, c]) => c)
  await page.close()
  return ok
}

let pass = 0
let total = 0
for (const theme of ['light', 'dark']) {
  for (const run of [
    () => shootMemory(theme),
    () => shootHeader(theme),
    () => shootTabs(theme, 'models', '.mv-tab.active'),
    () => shootTabs(theme, 'projects/p-flow-b', '.pw-tab.on'),
  ]) {
    total++
    if (await run()) pass++
  }
}
await browser.close()
console.log(`\n结果：${pass}/${total} 场景全绿`)
process.exit(pass === total ? 0 : 1)
