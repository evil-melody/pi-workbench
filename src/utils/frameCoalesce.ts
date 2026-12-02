/**
 * 流式合帧的帧缓冲（usePi 的 60ms 节流专用）。
 * 坑：内核的 `message_update` 连发成簇（毫秒级先后到达），单槽
 * 「异型后到覆盖」会把簇里的结构性事件静默丢弃：
 * - `toolcall_start` 被后续 `toolcall_delta` 覆盖 → chip 永不建立 →
 *   紧随其后的 `tool_execution_end` 找不到落点，返回内容被丢；
 * - 已累加的 `thinking_delta` 段被 `thinking_end` 覆盖 → 整帧只剩末条。
 * 方案：**有序帧缓冲**——连续同型增量合并累加（保渲染性能），类型切换
 * 追加而不是覆盖，flush 按到达顺序逐条应用，一条不丢。
 */

/** 帧缓冲条目就是原始事件记录（合并时替换 assistantMessageEvent 为累加副本）。 */
export type Frame = unknown[]

/** 可合并的纯增量类型：只有这两类的 delta 是「越积越长」的文本流。 */
const DELTA_MERGEABLE = new Set(['text_delta', 'thinking_delta'])

/**
 * 把一条 `message_update` 记录并入帧尾。
 * 规则：与帧尾同类型且双方都是可合并增量（text/thinking 的 delta 均为字符串）
 * 时，替换帧尾为 delta 累加的新记录（外层信封取最新，usage 等累计字段跟新值走）；
 * 否则原样追加。外层记录缺 `assistantMessageEvent` 时也追加——applyEvent 仍要
 * 镜像它的 usage 累计，不许因为「没有内层事件」把它吞掉。
 */
export function coalesceIntoFrame(frame: Frame, rec: any): void {
  const ev = rec?.assistantMessageEvent
  if (!ev || typeof ev !== 'object') {
    frame.push(rec)
    return
  }
  const last = frame.length ? frame[frame.length - 1] : null
  const le = (last as any)?.assistantMessageEvent
  if (
    le &&
    le.type === ev.type &&
    DELTA_MERGEABLE.has(ev.type) &&
    typeof le.delta === 'string' &&
    typeof ev.delta === 'string'
  ) {
    frame[frame.length - 1] = { ...rec, assistantMessageEvent: { ...ev, delta: le.delta + ev.delta } }
    return
  }
  frame.push(rec)
}
