import type { PiEventRow } from './piEventKind'

/**
 * 轨迹用量聚合：从当前会话的事件流里把每次模型调用的 usage 累起来。
 * 口径声明：
 * 旧的用量表读 `governance_usage`——那是对整个 journal 文件做聚合，
 * journal 跨会话追加，画出来的永远是「本机历史总量」，不是本次请求。
 * 这里只吃轨迹面板自己在飞的事件行：数据面与步骤/事件两页完全同源，
 * 「用量」和「这条轨迹」说的就是同一件事。
 * 数据源是 `message_end` 行上折算层摘好的 `usageReport`
 * （见 piEventKind.ts——payload 有 6000 字截断，视图层不能自己解析 payload）。
 * 纯函数，可单测。
 */

export interface TraceModelUsage {
  /** provider/model 复合键——同名模型可以挂在不同 provider 下。 */
  key: string
  provider: string
  model: string
  calls: number
  tokens: number
  input: number
  output: number
  cache: number
  cost: number
  /** token 份额（0-100，四舍五入）；总量为 0 时全 0。 */
  pct: number
}

export interface TraceUsage {
  /** 按 tokens 降序——主力模型在最上面。 */
  entries: TraceModelUsage[]
  totalTokens: number
  totalCalls: number
  totalCost: number
  totalInput: number
  totalOutput: number
  totalCache: number
}

export const EMPTY_TRACE_USAGE: TraceUsage = {
  entries: [],
  totalTokens: 0,
  totalCalls: 0,
  totalCost: 0,
  totalInput: 0,
  totalOutput: 0,
  totalCache: 0,
}

export function aggregateTraceUsage(rows: readonly PiEventRow[]): TraceUsage {
  if (!rows.length) return EMPTY_TRACE_USAGE
  const byModel = new Map<string, TraceModelUsage>()
  for (const r of rows) {
    const u = r.usageReport
    if (!u) continue
    const key = `${u.provider}/${u.model}`
    let e = byModel.get(key)
    if (!e) {
      e = { key, provider: u.provider, model: u.model, calls: 0, tokens: 0, input: 0, output: 0, cache: 0, cost: 0, pct: 0 }
      byModel.set(key, e)
    }
    e.calls += 1
    e.tokens += u.totalTokens
    e.input += u.input
    e.output += u.output
    e.cache += u.cacheRead + u.cacheWrite
    e.cost += u.costTotal
  }
  if (!byModel.size) return EMPTY_TRACE_USAGE
  const entries = [...byModel.values()].sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key))
  const totalTokens = entries.reduce((s, e) => s + e.tokens, 0)
  for (const e of entries) {
    e.pct = totalTokens > 0 ? Math.round((e.tokens / totalTokens) * 100) : 0
  }
  return {
    entries,
    totalTokens,
    totalCalls: entries.reduce((s, e) => s + e.calls, 0),
    totalCost: entries.reduce((s, e) => s + e.cost, 0),
    totalInput: entries.reduce((s, e) => s + e.input, 0),
    totalOutput: entries.reduce((s, e) => s + e.output, 0),
    totalCache: entries.reduce((s, e) => s + e.cache, 0),
  }
}

/**
 * donut 弧段：只给「有计量」的模型生成弧。
 * 0 token 的模型不画弧但必须留在图例里——「调用了 30 次却没计量」这件事
 * 本身是要看得见的信息，画成消失就是撒谎。start/end 是角度（度，12 点方向顺时针）。
 */
export interface UsageArc {
  key: string
  start: number
  end: number
  /** 份额（0-1）：单模型 100% 时 donut 退化为整环，视图按整环画。 */
  share: number
}

export function usageArcs(entries: readonly TraceModelUsage[]): UsageArc[] {
  const total = entries.reduce((s, e) => s + e.tokens, 0)
  if (total <= 0) return []
  let angle = 0
  const out: UsageArc[] = []
  for (const e of entries) {
    if (e.tokens <= 0) continue
    const sweep = (e.tokens / total) * 360
    out.push({ key: e.key, start: angle, end: angle + sweep, share: e.tokens / total })
    angle += sweep
  }
  return out
}
