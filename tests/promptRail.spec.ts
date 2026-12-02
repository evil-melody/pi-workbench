// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import PromptRail from '@/components/chat/PromptRail.vue'

/**
 * #68 M6 刻度条呈现层锁（2026-11-27 用户定稿形态重写）：
 * 双阈值、当前项高亮、每颗刻度挂一个 hover 气泡（.pr-tip）、跳转事件载荷。
 *
 * 旧「整列 hover 弹一块列表（.pr-list/.pr-item）」与顶栏入口（open prop）
 * 已下线——大块弹出压正文（用户原话「突出那么一大块、太丑」），气泡显隐
 * 归 CSS :hover，jsdom 没有布局引擎，这里锁的是**结构**：气泡在刻度内、
 * 正文落气泡、空正文兜底「（无正文）」。
 *
 * jsdom 没有 ResizeObserver，也没有布局——组件对这两种缺失都有守卫
 * （RO 缺就不观察；宽度只读一次 getBoundingClientRect），这里用假 host
 * 元素把宽度灌成想要的值。
 */
function fakeHost(width: number): HTMLElement {
  const el = document.createElement('div')
  el.getBoundingClientRect = () => ({ width, height: 600, top: 0, left: 0, right: width, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
  return el
}

const prompts = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `u${i + 1}`, text: `提问 ${i + 1}`, ts: undefined }))

function mount(
  props: Partial<{ prompts: any[]; activeId: string | null; host: HTMLElement | null }>,
) {
  const emits: Array<{ event: string; args: any[] }> = []
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () =>
      h(PromptRail, {
        prompts: props.prompts ?? [],
        activeId: props.activeId ?? null,
        host: props.host ?? fakeHost(800),
        onJump: (...a: any[]) => emits.push({ event: 'jump', args: a }),
      }),
  })
  app.mount(host)
  return { host, emits }
}

describe('#68 M6 刻度列阈值', () => {
  it('≥4 条提问且容器够宽 → 一提问一颗刻度', async () => {
    const { host } = mount({ prompts: prompts(5) })
    await nextTick()
    expect(host.querySelectorAll('.pr-tick').length).toBe(5)
  })

  it('不足 4 条 → 刻度列不常驻（哨兵挂载，零点击穿）', async () => {
    const { host } = mount({ prompts: prompts(3) })
    await nextTick()
    expect(host.querySelector('.prompt-rail')).toBeTruthy()
    expect(host.querySelectorAll('.pr-tick').length).toBe(0)
  })

  it('容器太窄（<560）→ 刻度列隐藏，哪怕提问很多', async () => {
    const { host } = mount({ prompts: prompts(8), host: fakeHost(520) })
    await nextTick()
    expect(host.querySelectorAll('.pr-tick').length).toBe(0)
  })

  it('当前提问的刻度带 active 标记（大一档由 CSS 承担）', async () => {
    const { host } = mount({ prompts: prompts(4), activeId: 'u3' })
    await nextTick()
    const ticks = host.querySelectorAll('.pr-tick')
    expect(ticks.length).toBe(4)
    expect(ticks[2].classList.contains('active')).toBe(true)
    expect(Array.from(ticks).filter((x) => x.classList.contains('active')).length).toBe(1)
  })
})

describe('#68 M6 hover 气泡（替代旧列表）', () => {
  it('每颗刻度挂一枚 .pr-tip 气泡，正文落气泡', async () => {
    const { host } = mount({ prompts: prompts(4) })
    await nextTick()
    const tips = host.querySelectorAll('.pr-tick .pr-tip')
    expect(tips.length).toBe(4)
    expect(tips[0].textContent).toContain('提问 1')
    expect(tips[3].textContent).toContain('提问 4')
  })

  it('旧列表形态已下线：.pr-list / .pr-item 不再出现', async () => {
    const { host } = mount({ prompts: prompts(6) })
    await nextTick()
    expect(host.querySelector('.pr-list')).toBeNull()
    expect(host.querySelector('.pr-item')).toBeNull()
  })

  it('空正文落「（无正文）」兜底，气泡不摆空壳', async () => {
    const { host } = mount({ prompts: [{ id: 'u1', text: '' }, { id: 'u2', text: '有正文' }], activeId: 'u1' })
    await nextTick()
    // 2 条 < MIN_PROMPTS：刻度列不常驻，气泡也不该存在（阈值管整个列）
    expect(host.querySelectorAll('.pr-tick').length).toBe(0)
    const { host: host2 } = mount({
      prompts: [{ id: 'u1', text: '' }, { id: 'u2', text: '有正文' }, { id: 'u3', text: 'x' }, { id: 'u4', text: 'y' }],
    })
    await nextTick()
    const tips = host2.querySelectorAll('.pr-tick .pr-tip')
    expect(tips[0].textContent).toContain('（无正文）')
    expect(tips[1].textContent).toContain('有正文')
  })

  it('刻度不带原生 title：tooltip 与气泡叠两层是病灶', async () => {
    const { host } = mount({ prompts: prompts(4) })
    await nextTick()
    for (const tick of host.querySelectorAll('.pr-tick')) {
      expect(tick.getAttribute('title')).toBeNull()
    }
  })
})

describe('#68 M6 跳转', () => {
  it('点刻度 → emit jump 带提问 id', async () => {
    const { host, emits } = mount({ prompts: prompts(4), activeId: 'u4' })
    await nextTick()
    ;(host.querySelectorAll('.pr-tick')[1] as HTMLElement).click()
    await nextTick()
    const jump = emits.filter((e) => e.event === 'jump')
    expect(jump.length).toBe(1)
    expect(jump[0].args[0]).toBe('u2')
  })
})
