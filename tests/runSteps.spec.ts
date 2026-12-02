import { describe, expect, it } from 'vitest'
import { currentRunToolCalls, currentRunTokens } from '../src/utils/runSteps'
import type { PiEventRow } from '../src/utils/piEventKind'

const row = (kind: PiEventRow['kind'], at: number, runId?: string): PiEventRow => ({
  kind,
  title: kind,
  detail: '',
  at,
  ...(runId ? { runId } : {}),
})

describe('本轮工具调用', () => {
  it('按 runId 聚合：turn_start 晚到也不会把调用切光', () => {
    const evs = [
      row('tool_call', 10, 'r1'),
      row('tool_call', 20, 'r1'),
      row('turn_start', 30, 'r1'),
    ]
    expect(currentRunToolCalls(evs).map((e) => e.at)).toEqual([10, 20])
  })

  it('跨轮不串台：只取最后一次调用的 runId', () => {
    const evs = [
      row('tool_call', 10, 'r1'),
      row('settled', 20),
      row('tool_call', 30, 'r2'),
      row('tool_call', 40, 'r2'),
    ]
    expect(currentRunToolCalls(evs).map((e) => e.at)).toEqual([30, 40])
  })

  it('无信封老事件：按最后落定之后取，仍不依赖 turn_start', () => {
    const evs = [row('tool_call', 10), row('settled', 20), row('tool_call', 30)]
    expect(currentRunToolCalls(evs).map((e) => e.at)).toEqual([30])
  })

  it('无调用返回空；无落定则全部算本轮', () => {
    expect(currentRunToolCalls([row('turn_start', 10)])).toEqual([])
    expect(currentRunToolCalls([row('tool_call', 10), row('tool_call', 20)]).length).toBe(2)
  })
})

// ── #54 本轮 token 收据（2026-11-27 用户「只需显示当前消耗多少 token」） ──

const usage = (tokens: number): PiEventRow => ({
  kind: 'other',
  title: 'message_end',
  detail: '',
  at: 0,
  usageReport: {
    provider: 'p',
    model: 'm',
    input: tokens,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: tokens,
    costTotal: 0,
  },
})

const withRun = (r: PiEventRow, runId: string, at: number): PiEventRow => ({ ...r, runId, at })

describe('本轮 token 消耗', () => {
  it('累加同 run 内 message_end 的 usageReport', () => {
    const evs = [
      withRun(usage(100), 'r1', 10),
      row('tool_call', 20, 'r1'),
      withRun(usage(50), 'r1', 30),
    ]
    expect(currentRunTokens(evs)).toBe(150)
  })

  it('跨轮不串台：旧 run 的用量不进本轮收据', () => {
    const evs = [
      withRun(usage(999), 'r1', 10),
      row('tool_call', 20, 'r1'),
      row('settled', 25, 'r1'),
      row('tool_call', 30, 'r2'),
      withRun(usage(70), 'r2', 40),
    ]
    expect(currentRunTokens(evs)).toBe(70)
  })

  it('无 tool_call（纯问答轮）返回 0：收据段隐藏不画假数字', () => {
    const evs = [withRun(usage(100), 'r1', 10)]
    expect(currentRunTokens(evs)).toBe(0)
  })

  it('事件没有 runId 信封返回 0：拿全会话累计冒充本轮是撒谎', () => {
    const evs = [row('tool_call', 10), usage(100)]
    expect(currentRunTokens(evs)).toBe(0)
  })

  it('provider 不回 usage（全 0）时为 0，模板隐藏', () => {
    const evs = [
      row('tool_call', 10, 'r1'),
      withRun(usage(0), 'r1', 20),
    ]
    expect(currentRunTokens(evs)).toBe(0)
  })
})
