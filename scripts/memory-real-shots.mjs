// S4 记忆页分面真机实拍（webkit-2388 = Tauri 同款渲染层，连用户跑着的 dev 1420 + IPC 桩）。
// 有数据形态（__PI_MEM_DATA__）：探中文徽标渲染、profile: 零泄漏、chip-badge/chip-merged 令牌色、
// 画像区三行、待撤销 merged 标注、向量头条数。空形态回退探空态文案。深浅双主题。
// 用法：node scripts/memory-real-shots.mjs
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

async function shootData(theme) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.on('pageerror', (e) => {
    const s = String(e)
    if (!s.includes('__TAURI')) console.log('PAGEERR', s.slice(0, 160))
  })
  await page.addInitScript(`localStorage.setItem('pi-workbench:theme', ${JSON.stringify(theme)})`)
  await page.addInitScript('window.__PI_MEM_DATA__ = true')
  await page.addInitScript(STUB_SCRIPT)
  await page.goto(`${BASE}/#/library?view=memory`, { waitUntil: 'commit' })
  await page.waitForSelector('.mem-list .mem-card', { timeout: 15000 })
  await page.waitForTimeout(600)

  const probe = await page.evaluate(() => {
    const q = (s) => document.querySelector(s)
    const qa = (s) => [...document.querySelectorAll(s)]
    const root = getComputedStyle(document.documentElement)
    const chips = qa('.mem-list .chip')
    const badge = qa('.mem-list .chip-badge')
    const mergedChip = q('.trash-panel .chip-merged')
    const list = q('.mem-list')
    return {
      cardCount: qa('.mem-list .mem-card').length,
      chipTexts: chips.map((c) => c.textContent.trim()),
      profilePrefTitle: chips.find((c) => c.textContent.trim() === '偏好')?.getAttribute('title') ?? '',
      rawLeak: chips.some((c) => /profile:|merged:into=/.test(c.textContent)),
      badgeBg: badge.length ? getComputedStyle(badge[0]).backgroundColor : '',
      badgeColor: badge.length ? getComputedStyle(badge[0]).color : '',
      listBg: list ? getComputedStyle(list).backgroundColor : '',
      mergedText: mergedChip?.textContent.trim() ?? '',
      mergedColor: mergedChip ? getComputedStyle(mergedChip).color : '',
      mergedBorder: mergedChip ? getComputedStyle(mergedChip).borderTopColor : '',
      profRows: qa('.prof-panel .prof-row').map((r) => ({
        label: r.querySelector('.prof-label')?.textContent.trim() ?? '',
        value: r.querySelector('.prof-value')?.textContent.trim() ?? '',
      })),
      trashVisible: !!q('.trash-panel'),
      vecSub: q('.vec-sub')?.textContent.trim() ?? '',
      vecWarn: !!q('.vec-warn'),
      tokens: {
        accentSoft: root.getPropertyValue('--accent-soft').trim(),
        accent: root.getPropertyValue('--accent').trim(),
        warn: root.getPropertyValue('--warn').trim(),
        bgElev: root.getPropertyValue('--bg-elev').trim(),
      },
    }
  })

  const tk = probe.tokens
  const checks = [
    ['四条卡片全渲染', probe.cardCount === 4],
    ['中文徽标齐全（偏好/禁忌/客观事实/助手决定/自动抽取）',
      ['偏好', '禁忌', '客观事实', '助手决定', '自动抽取'].every((x) => probe.chipTexts.includes(x))],
    ['profile: 英文串零泄漏', !probe.rawLeak],
    ['原始 tag 收进 title', probe.profilePrefTitle === 'profile:preference=汇报用电报体，先结论后细节'],
    ['chip-badge 底 = --accent-soft', probe.badgeBg !== '' && sameColor(rgbOf(probe.badgeBg), parseToken(tk.accentSoft))],
    ['chip-badge 底与列表底两档分离（非白上白）',
      probe.listBg !== '' && !sameColor(rgbOf(probe.badgeBg), parseToken(tk.bgElev))],
    ['chip-badge 字 = --accent', sameColor(rgbOf(probe.badgeColor), parseToken(tk.accent))],
    ['待撤销区 merged 徽标 = 「已并入新结论」且 warn 色描边',
      probe.trashVisible &&
      probe.mergedText === '已并入新结论' &&
      sameColor(rgbOf(probe.mergedColor), parseToken(tk.warn)) &&
      sameColor(rgbOf(probe.mergedBorder), parseToken(tk.warn))],
    ['画像区三行（偏好/禁忌/常用工作方式），goal 空不渲染',
      probe.profRows.length === 3 &&
      probe.profRows.map((r) => r.label).join('|') === '偏好|禁忌|常用工作方式' &&
      probe.profRows[0].value === '汇报用电报体，先结论后细节'],
    ['向量头 = 4 条向量 · bge-m3，无「索引未建」告警',
      probe.vecSub.includes('4 条向量') && probe.vecSub.includes('bge-m3') && !probe.vecWarn],
  ]
  console.log(`\n== data theme=${theme} ==`)
  for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  console.log(`  badgeBg=${probe.badgeBg} soft=${tk.accentSoft} listBg=${probe.listBg}`)
  console.log(`  merged=${probe.mergedColor}/${probe.mergedBorder} warn=${tk.warn}`)
  console.log(`  chips=[${probe.chipTexts.join(',')}] vecSub=${probe.vecSub}`)

  await page.screenshot({ path: path.join(OUT, `60-memory-real-${theme}.png`), fullPage: true })
  const allOk = checks.every(([, ok]) => ok)
  await page.close()
  return allOk
}

async function shootEmpty(theme) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  await page.addInitScript(`localStorage.setItem('pi-workbench:theme', ${JSON.stringify(theme)})`)
  await page.addInitScript(STUB_SCRIPT)
  await page.goto(`${BASE}/#/library?view=memory`, { waitUntil: 'commit' })
  await page.waitForSelector('.vec-panel', { timeout: 15000 })
  await page.waitForTimeout(600)

  const probe = await page.evaluate(() => ({
    empty: !!document.querySelector('.empty-state'),
    hintText: document.querySelector('.empty-hint')?.textContent.trim() ?? '',
    profPanel: !!document.querySelector('.prof-panel'),
    trashPanel: !!document.querySelector('.trash-panel'),
    vecWarn: !!document.querySelector('.vec-warn'),
    vecSub: document.querySelector('.vec-sub')?.textContent.trim() ?? '',
  }))
  const checks = [
    ['空态在场且提示走习惯引导', probe.empty && probe.hintText.includes('告诉我你的习惯和偏好')],
    ['无画像区/无待撤销区', !probe.profPanel && !probe.trashPanel],
    ['向量头回退「同义改写也能召回」且带索引未建告警',
      probe.vecSub.includes('同义改写也能召回') && probe.vecWarn],
  ]
  console.log(`\n== empty theme=${theme} ==`)
  for (const [name, ok] of checks) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  console.log(`  hint=${probe.hintText}`)
  await page.screenshot({ path: path.join(OUT, `61-memory-empty-${theme}.png`), fullPage: true })
  const allOk = checks.every(([, ok]) => ok)
  await page.close()
  return allOk
}

const results = []
results.push(await shootData('dark'))
results.push(await shootData('light'))
results.push(await shootEmpty('dark'))
await browser.close()
const allOk = results.every(Boolean)
console.log(`\n汇总：${allOk ? '全绿' : '有挂项'}`)
process.exit(allOk ? 0 : 1)
