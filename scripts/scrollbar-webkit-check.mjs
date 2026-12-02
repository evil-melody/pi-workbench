// 滚动条真机审计（webkit-2388 = Tauri 同款渲染层，连用户跑着的 dev 1420）。
// CSS 属性锁会说谎，逐容器覆盖率不会。
// 用法：node scripts/scrollbar-webkit-check.mjs [--theme light|dark]
import path from 'node:path'
import fs from 'node:fs'
import { loadPlaywright } from './lib/preview.mjs'

const { webkit } = loadPlaywright()
const PORT = process.env.PI_DEV_PORT ?? '1420'
const BASE = `http://localhost:${PORT}`
const OUT = path.resolve('.osb-check')
fs.mkdirSync(OUT, { recursive: true })
const arg = (k, d) => {
  const i = process.argv.indexOf(k)
  return i > -1 ? process.argv[i + 1] : d
}
const THEME = arg('--theme', 'dark')

const ROUTES = [
  ['chat', '/#/chat'],
  ['inbox', '/#/inbox'],
  ['library', '/#/library'],
  ['capabilities-team', '/#/capabilities?tab=team'],
  ['capabilities-market', '/#/capabilities?tab=market'],
  ['capabilities-connector', '/#/capabilities?tab=connector'],
  ['capabilities-browser', '/#/capabilities?tab=browser'],
  ['plugins', '/#/plugins'],
  ['models', '/#/models'],
  ['settings', '/#/settings'],
  ['projects', '/#/projects'],
]

const browser = await webkit.launch({
  headless: true,
  executablePath: path.join(process.env.HOME ?? '', 'Library/Caches/ms-playwright/webkit-2388/pw_run.sh'),
})
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
page.on('pageerror', (e) => {
  const s = String(e)
  if (!s.includes('__TAURI')) console.log('PAGEERR', s.slice(0, 160))
})

// 每页审计：枚举真溢出容器 → 滚动一发 → 验浮条登记且坐标贴合容器边缘。
const AUDIT = async () => page.evaluate(async () => {
  const sleep = (ms = 0) => new Promise((r) => setTimeout(r, ms))
  const raf2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  await raf2(); await sleep(150)
  const scrollers = []
  for (const el of document.getElementsByTagName('*')) {
    if (!(el instanceof HTMLElement) || el === document.documentElement || el === document.body) continue
    if (el.dataset.osbOff !== undefined) continue
    const cs = getComputedStyle(el)
    const ov = el.scrollHeight - el.clientHeight
    const oh = el.scrollWidth - el.clientWidth
    if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && ov > 1) scrollers.push({ el, axis: 'v', delta: ov })
    if ((cs.overflowX === 'auto' || cs.overflowX === 'scroll') && oh > 1) scrollers.push({ el, axis: 'h', delta: oh })
  }
  const name = (el) => {
    const c = [...el.classList].filter(Boolean).slice(0, 3).join('.')
    return (el.tagName.toLowerCase() + (c ? '.' + c : '')).slice(0, 80)
  }
  const rows = []
  for (const { el, axis, delta } of scrollers) {
    el.scrollTop = 60
    el.scrollLeft = 60
    await raf2()
    const r = el.getBoundingClientRect()
    const hit = [...document.querySelectorAll('.pi-osb')].find((b) => {
      if (!b.classList.contains('on')) return false
      const bl = parseFloat(b.style.left), bt = parseFloat(b.style.top)
      return axis === 'v'
        ? Math.abs(bl - (r.right - 8)) <= 12 && bt >= r.top - 2 && bt <= r.bottom
        : Math.abs(bt - (r.bottom - 8)) <= 12 && bl >= r.left - 2 && bl <= r.right
    })
    rows.push({ sel: name(el), axis, delta, covered: !!hit, barW: hit ? parseFloat(hit.style.width) : 0 })
    el.scrollTop = 0
    el.scrollLeft = 0
  }
  const nativeHidden = getComputedStyle(document.body).scrollbarWidth === 'none'
  return { nativeHidden, total: rows.length, uncovered: rows.filter((x) => !x.covered), rows }
})

// 晚溢出探针：容器先在场、内容后到（IPC 返回才溢出）——父链回扫补丁的针对性验证。
// 无补丁时 MO 只见新增子节点，容器本体不登记 → 浮条缺席。
const LATE_PROBE = async () => page.evaluate(async () => {
  const raf2 = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  const host = document.createElement('section')
  host.style.cssText = 'position:fixed;left:30px;bottom:30px;width:220px;height:100px;overflow-y:auto;'
  host.innerHTML = '<div class="lp-a">short</div>'
  document.body.appendChild(host)
  await raf2(); await raf2()
  const pre = document.querySelectorAll('.pi-osb').length
  // 内容后到：只改 host 的子节点，host 自身不在新增子树里
  host.firstElementChild.style.height = '800px'
  await raf2(); await raf2(); await raf2()
  const r = host.getBoundingClientRect()
  const hit = [...document.querySelectorAll('.pi-osb')].find((b) => {
    const bl = parseFloat(b.style.left)
    return Math.abs(bl - (r.right - 8)) <= 12 && b.style.height !== ''
  })
  const bars = document.querySelectorAll('.pi-osb').length
  host.remove()
  return { pre, bars, lateCovered: !!hit }
})

console.log(`THEME=${THEME}  DEV=${BASE}`)
let fail = 0
{
  await page.goto(BASE + '/#/inbox', { waitUntil: 'load' })
  await page.waitForTimeout(800)
  const lp = await LATE_PROBE()
  console.log(`${lp.lateCovered ? '✓' : '✗'} late-overflow: 晚溢出容器浮条 ${lp.lateCovered ? '已接管' : '缺席'} (bars ${lp.pre}→${lp.bars})`)
  if (!lp.lateCovered) fail++
}
for (const [tag, url] of ROUTES) {
  await page.goto(BASE + url, { waitUntil: 'load' })
  await page.waitForTimeout(900)
  if (THEME === 'light') {
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light' })
    await page.waitForTimeout(150)
  }
  const a = await AUDIT()
  const bad = a.uncovered.map((u) => `${u.sel}[${u.axis}]`).join(', ')
  console.log(`${a.nativeHidden ? '✓' : '✗ native未隐藏'} ${tag}: 容器 ${a.total}，未覆盖 ${a.uncovered.length}${bad ? ' → ' + bad : ''}`)
  if (!a.nativeHidden || a.uncovered.length) fail++
  await page.screenshot({ path: path.join(OUT, `${tag}-${THEME}.png`) })
}

// 弹窗场：内容后到溢出是主案发现场，单独开弹窗审计。
await page.goto(BASE + '/#/capabilities?tab=team', { waitUntil: 'load' })
await page.waitForTimeout(900)
if (THEME === 'light') await page.evaluate(() => { document.documentElement.dataset.theme = 'light' })
const openBtn = page.locator('button', { hasText: '新建团队' }).first()
if (await openBtn.count()) {
  await openBtn.click()
  await page.waitForTimeout(700)
  const a = await AUDIT()
  const bad = a.uncovered.map((u) => `${u.sel}[${u.axis}]`).join(', ')
  console.log(`${a.nativeHidden ? '✓' : '✗'} team-dialog: 容器 ${a.total}，未覆盖 ${a.uncovered.length}${bad ? ' → ' + bad : ''}`)
  if (!a.nativeHidden || a.uncovered.length) fail++
  await page.screenshot({ path: path.join(OUT, `team-dialog-${THEME}.png`) })
  await page.keyboard.press('Escape')
} else {
  console.log('✗ team-dialog：找不到「新建团队」按钮')
  fail++
}

await browser.close()
console.log(fail ? `FAIL: ${fail} 处未覆盖` : 'PASS: 全项目滚动容器浮条全覆盖')
process.exit(fail ? 1 : 0)
