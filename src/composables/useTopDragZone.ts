/**
 * 顶部命中式拖拽带：
 * 旧方案是全局 28px 空 div 占位带（DragStrip）——吃死空间、每条灰缝都看得见。
 * 新方案零占位：document 上一个 mousedown 监听，mac-overlay 标题栏带内
 * （顶部 28px）命中**空白处**就直接调 startDragging()。
 * 三条让位规则（都在纯谓词 hitTopDragZone 里，单测锁死）：
 * · 原生拖拽层让位：侧栏品牌头 .sb-drag、会话顶栏 .hdr-drag 自带
 * data-tauri-drag-region，命中它们交给原生机制，JS 不双刷；
 * · 交互控件让位：带内的按钮 / 输入框 / 下拉点击归属控件本身，不抓窗；
 * · 平台让位：浏览器预览 / Windows / Linux 不挂 mac-overlay，一律不抢。
 */
import { getCurrentWindow } from '@tauri-apps/api/window'
import { isTauriRuntime } from './useRuntime'

/** 顶部拖拽带高度（px）：与 macOS Overlay 标题栏（红绿灯行）对齐。 */
export const TOP_DRAG_H = 28

/** 交互控件选择器：带内命中这些，点击归控件，不让窗口抓走。 */
const INTERACTIVE =
  'button, a, input, textarea, select, summary, [role="button"], [role="combobox"], [role="checkbox"], [role="radio"], [role="switch"], [contenteditable="true"], .app-select, .app-textarea'

export interface DragHitInput {
  clientY: number
  button: number
  /** 只用到 closest()——伪对象即可测，不必真 DOM。 */
  target: { closest?: (selector: string) => unknown } | null
  macOverlay: boolean
}

/** 纯谓词：这次按下该不该交给拖窗。单元测试的全部承载面。 */
export function hitTopDragZone(e: DragHitInput): boolean {
  if (!e.macOverlay) return false
  if (e.button !== 0) return false
  if (e.clientY >= TOP_DRAG_H) return false
  if (!e.target) return false
  // 没有 closest 的目标（document 级）就是真空白，直接抓窗。
  if (typeof e.target.closest !== 'function') return true
  // 原生拖拽层（sb-drag / hdr-drag）自己会抓窗，JS 再调就是双重触发。
  if (e.target.closest('[data-tauri-drag-region]')) return false
  if (e.target.closest(INTERACTIVE)) return false
  return true
}

/** 挂载全局顶部拖拽带（唯一调用点 App.vue）。返回解除函数。 */
export function mountTopDragZone(): () => void {
  if (!isTauriRuntime()) return () => {}
  const onDown = (e: MouseEvent): void => {
    if (
      !hitTopDragZone({
        clientY: e.clientY,
        button: e.button,
        target: e.target as DragHitInput['target'],
        macOverlay: document.documentElement.classList.contains('mac-overlay'),
      })
    ) {
      return
    }
    // 拖窗瞬间禁止起选文字。
    e.preventDefault()
    void getCurrentWindow()
      .startDragging()
      .catch(() => {
        /* 抓窗失败静默：拖不动远好过按钮点不了 */
      })
  }
  document.addEventListener('mousedown', onDown)
  return () => document.removeEventListener('mousedown', onDown)
}
