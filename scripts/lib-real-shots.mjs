// 批⑪资料库真机实拍（webkit-2388 = Tauri 同款渲染层，连用户跑着的 dev 1420 + IPC 桩）。
// 五差探针：页头搜索 field / 树底「最近」组 / mint 注记 / 选中态中性浅底 / 回车检索链路。
// 用法：node scripts/lib-real-shots.mjs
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
// 令牌可能是 #rrggbb 或 rgba(...) 形态——按形态解析。
const parseToken = (s) => {
  const v = String(s).trim()
  if (v.startsWith('#')) {
    const h = v.replace('#', '')
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16))
  }
  return rgbOf(v)
}
const sameColor = (a, b) => a.length === 3 && b.length === 3 && a.every((x, i) => Math.abs(x - b[i]) <= 3)

async function shoot(theme) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.on('pageerror', (e) => {
    const s = String(e)
    if (!s.includes('__TAURI')) console.log('PAGEERR', s.slice(0, 160))
  })
  await page.addInitScript(`localStorage.setItem('pi-workbench:theme', ${JSON.stringify(theme)})`)
  await page.addInitScript(STUB_SCRIPT)
  await page.goto(`${BASE}/#/library`, { waitUntil: 'commit' })
  await page.waitForSelector('.lib-header .page-title', { timeout: 15000 })
  await page.waitForTimeout(600)

  // 真形树初始只有折叠的 docs 目录：先展开，再点文件行，选中态才亮。
  await page.locator('.tree-scroll > .tree-list .tree-node.dir').first().click()
  await page.waitForTimeout(400)
  await page.locator('.tree-scroll > .tree-list .tree-node:not(.dir)').first().click()
  await page.waitForTimeout(400)

  const probe = await page.evaluate(() => {
    const q = (s) => document.querySelector(s)
    const head = q('.lib-header')
    const search = q('.lib-head-search')
    const recent = q('.tree-recent')
    const callout = q('.tree-callout')
    const active = q('.tree-scroll > .tree-list .tree-node.active')
    const root = getComputedStyle(document.documentElement)
    const sr = search?.getBoundingClientRect()
    return {
      headIsBase: !!head?.classList.contains('page-head'),
      searchTag: search?.tagName ?? '',
      searchW: sr ? Math.round(sr.width) : 0,
      searchInHead: !!head?.contains(search),
      recentText: recent?.textContent?.trim().slice(0, 60) ?? '',
      recentItems: recent ? recent.querySelectorAll('.tree-node').length : 0,
      calloutText: callout?.textContent?.trim().slice(0, 80) ?? '',
      calloutBg: callout ? getComputedStyle(callout).backgroundColor : '',
      accentSoft: root.getPropertyValue('--accent-soft').trim(),
      activeBg: active ? getComputedStyle(active).backgroundColor : '',
      activeColor: active ? getComputedStyle(active).color : '',
      textToken: root.getPropertyValue('--text').trim(),
      accentToken: root.getPropertyValue('--accent').trim(),
      bgActiveToken: root.getPropertyValue('--bg-active').trim(),
      treeScrollOvers: (() => {
        const ts = q('.tree-scroll')
        return ts ? { y: getComputedStyle(ts).overflowY, delta: ts.scrollHeight - ts.clientHeight } : null
      })(),
      libToolsLeft: document.querySelectorAll('.lib-tools').length,
    }
  })

  const ab = rgbOf(probe.activeBg)
  const ac = parseToken(probe.accentToken)
  const checks = [
    ['页头挂 page-head 基座', probe.headIsBase],
    ['搜索 field 在页头内且 ≈190px', probe.searchInHead && probe.searchTag === 'INPUT' && Math.abs(probe.searchW - 190) <= 2],
    [`树底「最近」组在场且有条目 (${probe.recentItems})`, probe.recentItems >= 1],
    ['mint 注记 = accent-soft 底', probe.calloutBg !== '' && sameColor(rgbOf(probe.calloutBg), parseToken(probe.accentSoft))],
    ['选中态底色 = --bg-active 中性浅底（无紫偏）',
      probe.activeBg !== 'rgba(0, 0, 0, 0)' &&
      sameColor(ab, parseToken(probe.bgActiveToken)) &&
      Math.abs(ab[0] - ab[2]) <= 8 && !sameColor(ab, ac)],
    ['选中字色 = 主墨且 ≠ accent', (() => {
      const c = rgbOf(probe.activeColor)
      return sameColor(c, parseToken(probe.textToken)) && !sameColor(c, ac)
    })()],
    ['tree-scroll 统一滚动容器', probe.treeScrollOvers?.y === 'auto'],
    ['旧 lib-tools 零残留', probe.libToolsLeft === 0],
  ]
  console.log(`\n== theme=${theme} ==`)
  for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  console.log(`  calloutBg=${probe.calloutBg} accentSoft=${probe.accentSoft}`)
  console.log(`  activeBg=${probe.activeBg} (token --bg-active=${probe.bgActiveToken}) activeColor=${probe.activeColor}`)
  console.log(`  recent: ${probe.recentText}`)
  console.log(`  callout: ${probe.calloutText}`)

  await page.screenshot({ path: path.join(OUT, `45-library-real-${theme}.png`), fullPage: true })

  // 回车检索链路：页头输入 → Enter → 切搜索页签 → 命中回显
  await page.fill('.lib-head-search', '会议')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(500)
  const searchState = await page.evaluate(() => ({
    tab: document.querySelector('.lib-tab.active')?.textContent?.trim() ?? '',
    hits: document.querySelectorAll('.hit-node').length,
  }))
  const enterOk = searchState.tab.includes('搜索') && searchState.hits === 1
  console.log(`${enterOk ? 'PASS' : 'FAIL'}  回车检索：切搜索页签且命中 1 条 (${searchState.tab}/${searchState.hits})`)
  await page.screenshot({ path: path.join(OUT, `46-library-search-${theme}.png`), fullPage: true })

  // 浮条复验：先切回资料库页签（搜索页签下 tree-scroll 已卸载），桩数据不溢出
  // （delta=0 属正确空跑），塞高内容制造必然溢出，验 .pi-osb 接管。
  await page.locator('.lib-tab', { hasText: '资料库' }).first().click()
  await page.waitForTimeout(400)
  const osb = await page.evaluate(async () => {
    const sleep = (ms = 0) => new Promise((r) => setTimeout(r, ms))
    const raf2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    const ts = document.querySelector('.tree-scroll')
    if (!ts) return { found: false }
    const pad = document.createElement('div')
    // tree-scroll 是纵向 flex 容器：垫必须禁收缩，否则被压回容器高度，溢出恒 0。
    pad.style.cssText = 'height:1200px;flex:none'
    ts.appendChild(pad)
    await raf2(); await sleep(120)
    const delta = ts.scrollHeight - ts.clientHeight
    ts.scrollTop = 80
    await raf2(); await sleep(150)
    const r = ts.getBoundingClientRect()
    const bar = [...document.querySelectorAll('.pi-osb')].find((b) => {
      if (!b.classList.contains('on')) return false
      const bl = parseFloat(b.style.left), bt = parseFloat(b.style.top)
      return Math.abs(bl - (r.right - 8)) <= 12 && bt >= r.top - 2 && bt <= r.bottom
    })
    const covered = !!bar
    ts.scrollTop = 0
    pad.remove()
    return { found: true, delta, covered }
  })
  const osbOk = osb.found && osb.delta > 1 && osb.covered
  console.log(`${osbOk ? 'PASS' : 'FAIL'}  浮条接管 tree-scroll (溢出=${osb.delta}px 覆盖=${osb.covered})`)

  const allOk = checks.every(([, ok]) => ok) && enterOk && osbOk
  await page.close()
  return allOk
}

const darkOk = await shoot('dark')
const lightOk = await shoot('light')
await browser.close()
console.log(`\n汇总：dark=${darkOk ? '全绿' : '有挂项'} light=${lightOk ? '全绿' : '有挂项'}`)
process.exit(darkOk && lightOk ? 0 : 1)
