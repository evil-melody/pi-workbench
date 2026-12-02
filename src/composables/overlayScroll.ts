/**
 * 全局 overlay 细滚动条。WKWebView（Tauri 渲染层）无视一切滚动条 CSS
 * （三轮真机像素实证：::-webkit-scrollbar / scrollbar-color 全被忽略，
 * 系统 12px 条永远透出）。唯一可靠路径：原生条全局隐藏（scrollbar-hide.css），
 * 每个滚动容器配一枚 fixed DOM 浮条——5px 主题色、静止淡出、可拖、点轨跳位。
 *
 * 零侵入：自动发现 overflow auto/scroll 且真实溢出的元素，MutationObserver
 * 随路由/弹窗增量登记，脱离文档自动回收。纵横向各自一条浮条。
 */
import './overlay-scroll.css'

const THICK = 5
const EDGE = 2
const MIN_THUMB = 28
const FADE_MS = 1000
/* 微溢出噪声：几 px 的舍入差画一条近通栏的浮条，看着像误报的系统条。 */
const MIN_OVERFLOW = 8

interface Bar {
  dom: HTMLElement
  axis: 'v' | 'h'
  fade: number
  held: boolean
}
interface Entry {
  el: HTMLElement
  v?: Bar
  h?: Bar
}

const entries = new Map<HTMLElement, Entry>()
let queued = false

function overflow(el: HTMLElement, axis: 'v' | 'h') {
  return axis === 'v' ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth
}

function canScroll(el: HTMLElement): null | { v: boolean; h: boolean } {
  if (el === document.documentElement || el === document.body) return null
  if (el.dataset.osbOff !== undefined) return null
  const cs = getComputedStyle(el)
  const v = (cs.overflowY === 'auto' || cs.overflowY === 'scroll') && overflow(el, 'v') >= MIN_OVERFLOW
  const h = (cs.overflowX === 'auto' || cs.overflowX === 'scroll') && overflow(el, 'h') >= MIN_OVERFLOW
  return v || h ? { v, h } : null
}

function makeBar(el: HTMLElement, axis: 'v' | 'h'): Bar {
  const dom = document.createElement('div')
  dom.className = 'pi-osb'
  dom.setAttribute('aria-hidden', 'true')
  document.body.appendChild(dom)
  const bar: Bar = { dom, axis, fade: 0, held: false }
  wireBar(el, bar)
  return bar
}

function ensureEntry(el: HTMLElement): Entry | null {
  const cap = canScroll(el)
  if (!cap) return null
  let en = entries.get(el)
  if (!en) {
    en = { el }
    entries.set(el, en)
  }
  if (cap.v && !en.v) en.v = makeBar(el, 'v')
  if (cap.h && !en.h) en.h = makeBar(el, 'h')
  if (!cap.v && en.v) {
    en.v.dom.remove()
    en.v = undefined
  }
  if (!cap.h && en.h) {
    en.h.dom.remove()
    en.h = undefined
  }
  if (!en.v && !en.h) entries.delete(el)
  return en
}

function dropEntry(el: HTMLElement) {
  const en = entries.get(el)
  if (!en) return
  for (const b of [en.v, en.h]) if (b) {
    window.clearTimeout(b.fade)
    b.dom.remove()
  }
  entries.delete(el)
}

/** 浮条几何：thumb 按可视占比、位置按滚动比例贴容器边缘（fixed 视口坐标）。 */
function syncBar(el: HTMLElement, bar: Bar) {
  const ov = overflow(el, bar.axis)
  const r = el.getBoundingClientRect()
  const track = bar.axis === 'v' ? r.height : r.width
  if (ov < MIN_OVERFLOW || track < MIN_THUMB + 8) {
    bar.dom.classList.remove('on')
    return
  }
  const full = bar.axis === 'v' ? el.scrollHeight : el.scrollWidth
  const thumb = Math.max(MIN_THUMB, Math.round(track * (track / full)))
  const pos = bar.axis === 'v' ? el.scrollTop : el.scrollLeft
  const off = Math.round((pos / ov) * (track - thumb))
  const s = bar.dom.style
  if (bar.axis === 'v') {
    s.height = `${thumb}px`
    s.width = `${THICK}px`
    s.left = `${Math.round(r.right - THICK - EDGE)}px`
    s.top = `${Math.round(r.top + off)}px`
  } else {
    s.width = `${thumb}px`
    s.height = `${THICK}px`
    s.left = `${Math.round(r.left + off)}px`
    s.top = `${Math.round(r.bottom - THICK - EDGE)}px`
  }
}

function syncAll() {
  for (const en of entries.values()) {
    if (!en.el.isConnected) {
      dropEntry(en.el)
      continue
    }
    if (en.v) syncBar(en.el, en.v)
    if (en.h) syncBar(en.el, en.h)
  }
}

function queueSync() {
  if (queued) return
  queued = true
  requestAnimationFrame(() => {
    queued = false
    syncAll()
  })
}

function reveal(el: HTMLElement) {
  const en = entries.get(el)
  if (!en) return
  for (const b of [en.v, en.h]) if (b) {
    window.clearTimeout(b.fade)
    b.dom.classList.add('on')
    syncBar(el, b)
  }
}

function fadeBar(bar: Bar) {
  window.clearTimeout(bar.fade)
  bar.fade = window.setTimeout(() => {
    if (!bar.held) bar.dom.classList.remove('on')
  }, FADE_MS)
}

function fadeAll(el: HTMLElement) {
  const en = entries.get(el)
  if (!en) return
  for (const b of [en.v, en.h]) if (b) fadeBar(b)
}

/** 拖 thumb / 点轨：pointer 沿轴映射回 scroll 偏移。 */
function wireBar(el: HTMLElement, bar: Bar) {
  const { dom } = bar
  dom.addEventListener('pointerenter', () => reveal(el))
  dom.addEventListener('pointerleave', () => fadeAll(el))
  dom.addEventListener('pointerdown', (e) => {
    e.preventDefault()
    e.stopPropagation()
    dom.setPointerCapture(e.pointerId)
    bar.held = true
    reveal(el)
    const start = bar.axis === 'v' ? e.clientY : e.clientX
    const startScroll = bar.axis === 'v' ? el.scrollTop : el.scrollLeft
    const k = (bar.axis === 'v' ? el.scrollHeight : el.scrollWidth) / (bar.axis === 'v' ? el.clientHeight : el.clientWidth)
    const move = (ev: PointerEvent) => {
      const cur = bar.axis === 'v' ? ev.clientY : ev.clientX
      const next = startScroll + (cur - start) * k
      if (bar.axis === 'v') el.scrollTop = next
      else el.scrollLeft = next
    }
    const up = () => {
      dom.removeEventListener('pointermove', move)
      dom.removeEventListener('pointerup', up)
      dom.removeEventListener('pointercancel', up)
      bar.held = false
      fadeAll(el)
    }
    dom.addEventListener('pointermove', move)
    dom.addEventListener('pointerup', up)
    dom.addEventListener('pointercancel', up)
  })
}

function onScrollCapture(e: Event) {
  const t = e.target
  if (!(t instanceof HTMLElement) || !entries.has(t)) return
  reveal(t)
  fadeAll(t)
}

function onOverCapture(e: PointerEvent) {
  const t = e.target as Element | null
  if (!t) return
  for (const en of entries.values()) if (en.el.contains(t)) reveal(en.el)
}

function onOutCapture(e: PointerEvent) {
  const rel = e.relatedTarget as Element | null
  for (const en of entries.values()) {
    if (rel && (en.el === rel || en.el.contains(rel))) continue
    fadeAll(en.el)
  }
}

let observer: MutationObserver | null = null
let scanQueued = false
const pending = new Set<Element>()

/** 每帧预算：大列表插入时 getComputedStyle 遍历限量，超额顺延下一帧。 */
const FRAME_BUDGET = 2500
/** 新增节点沿父链补扫的层数：内容后到的溢出多半发生在中高层容器。 */
const ANCESTOR_UP = 6

function discover(root: Element, budget: { left: number }): boolean {
  if (root instanceof HTMLElement) {
    if (budget.left-- <= 0) return false
    ensureEntry(root)
  }
  const nodes = root.querySelectorAll('*')
  const n = nodes.length
  if (budget.left < n) {
    budget.left = 0
    return false
  }
  budget.left -= n
  for (let i = 0; i < n; i++) {
    const el = nodes[i]
    if (el instanceof HTMLElement) ensureEntry(el)
  }
  return true
}

function flushScan() {
  scanQueued = false
  const budget = { left: FRAME_BUDGET }
  const redo: Element[] = []
  for (const r of pending) {
    if (!r.isConnected) continue
    if (!discover(r, budget)) redo.push(r)
  }
  pending.clear()
  for (const en of [...entries.values()]) if (!en.el.isConnected) dropEntry(en.el)
  syncAll()
  if (redo.length) queueScan(redo)
}

function queueScan(roots: Element[]) {
  for (const r of roots) pending.add(r)
  if (scanQueued) return
  scanQueued = true
  requestAnimationFrame(flushScan)
}

/** 沿父链补扫有限层：真正溢出的常是中高层容器，不在新增子树/属性目标里。 */
function withAncestors(node: Element, out: Element[]) {
  out.push(node)
  let p = node.parentElement
  for (let up = 0; p && p !== document.body && up < ANCESTOR_UP; up++, p = p.parentElement) out.push(p)
}

function onMutate(muts: MutationRecord[]) {
  const roots: Element[] = []
  for (const m of muts) {
    if (m.type === 'childList') m.addedNodes.forEach((n) => n instanceof Element && withAncestors(n, roots))
    else if (m.target instanceof Element) withAncestors(m.target, roots)
  }
  roots.length ? queueScan(roots) : queueSync()
}

let inited = false

/** 应用入口挂载一次；重复调用无害。 */
export function initOverlayScrollbars() {
  if (inited) return
  inited = true
  const all = document.getElementsByTagName('*')
  const n = all.length
  for (let i = 0; i < n; i++) if (all[i] instanceof HTMLElement) ensureEntry(all[i] as HTMLElement)
  syncAll()
  document.addEventListener('scroll', onScrollCapture, true)
  document.addEventListener('pointerover', onOverCapture, true)
  document.addEventListener('pointerout', onOutCapture, true)
  window.addEventListener('resize', queueSync)
  observer = new MutationObserver(onMutate)
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] })
}
