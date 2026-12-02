/**
 * 浏览器预览的公共启动件：起静态服务、找 Chrome、载 playwright-core。
 *
 * visual-check.mjs 与 simulate-run-chain.mjs 都要「用本机 Chrome 打开 dist 产物」，
 * 这段启动样板抽出来只留一份，避免两处各写一套找浏览器 / 起服务的逻辑。
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean)

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
}

/** playwright-core 可能装在项目里，也可能装在某个全局 workspace；两处都试。 */
export function loadPlaywright() {
  const tried = []
  for (const id of ['playwright-core', 'playwright']) {
    try {
      return require(id)
    } catch {
      tried.push(id)
    }
  }
  // 常见全局 workspace 回退：环境变量显式指定时也走这里。
  const extra = process.env.PLAYWRIGHT_PATH
  if (extra) {
    try {
      return require(path.join(extra, 'playwright-core'))
    } catch {
      tried.push(extra)
    }
  }
  console.error(
    `未找到 ${tried.join(' / ')}。请先安装：pnpm add -D playwright-core\n` +
      `或用 PLAYWRIGHT_PATH=<node_modules 目录> 指向已有安装。`,
  )
  process.exit(2)
}

/** 本机可用 Chrome/Chromium 的可执行文件；找不到返回 null。 */
export function findChrome() {
  return CHROME_CANDIDATES.find((p) => {
    try {
      return fs.statSync(p).isFile()
    } catch {
      return false
    }
  })
}

/** 静态服务 dist 目录，返回 `{ server, url }`。 */
export function serveDist(distDir, port) {
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0])
    if (p === '/') p = '/index.html'
    const file = path.join(distDir, p)
    // 防目录穿越：解析后必须仍在 dist 内。
    if (!path.resolve(file).startsWith(path.resolve(distDir))) {
      res.writeHead(403)
      res.end('forbidden')
      return
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' })
      res.end(data)
    })
  })
  return new Promise((r) => server.listen(port, () => r({ server, url: `http://localhost:${port}` })))
}

/**
 * 运行链路树的行形体检（HTML tree-line 版，SVG 节点卡下线后的替身）。
 *
 * 行列表没有 getBBox 那套矩形几何，可读性病灶换了形态：文字墙顶破单行、
 * 右缘耗时被挤出容器、行高漂移把整棵树挤成文氏图。四项计数全 0 才算可读；
 * visual-check 与 simulate-run-chain 共用一份，避免两套判定标准漂移。
 *
 * · tall：tree-line 实高越过 1.6 倍单行预算（ellipsis 失效被挤成两行）；
 * · squeezed：.txt 有溢出量但计算样式没给截断（文字裸奔上屏）；
 * · durOut：右缘 mono 耗时探出树容器内边距（等宽数字被挤压换行前兆）；
 * · overflow：树容器横向滚动量（窄轨里溢出即不可读）。
 */
export async function inspectRunGraph(graph) {
  return graph.evaluate((root) => {
    const rows = [...root.querySelectorAll('.tree-line')]
    let tall = 0
    let squeezed = 0
    let durOut = 0
    const rootRect = root.getBoundingClientRect()
    for (const r of rows) {
      const cs = getComputedStyle(r)
      const lh = parseFloat(cs.lineHeight) || 20
      const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom)
      if (r.getBoundingClientRect().height > lh + pad + lh * 0.6) tall += 1
      const txt = r.querySelector('.txt')
      if (txt) {
        const tcs = getComputedStyle(txt)
        if (txt.scrollWidth > txt.clientWidth + 1 && tcs.textOverflow !== 'ellipsis') squeezed += 1
      }
      const dur = r.querySelector('.dur')
      if (dur) {
        const dr = dur.getBoundingClientRect()
        if (dr.right > rootRect.right - 1) durOut += 1
      }
    }
    const overflow = root.scrollWidth - root.clientWidth
    return { nodes: rows.length, tall, squeezed, durOut, overflow }
  })
}

