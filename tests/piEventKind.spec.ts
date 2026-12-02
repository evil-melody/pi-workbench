import { describe, expect, it } from 'vitest'
import { classifyEvent, eventDisplayLabel } from '@/utils/piEventKind'

describe('classifyEvent', () => {
  it('识别点分与下划线的事件名写法', () => {
    for (const type of ['turn/start', 'turn_start', 'turnStart']) {
      expect(classifyEvent({ type })?.kind).toBe('turn_start')
    }
    for (const type of ['tool/call', 'tool_call', 'toolStart']) {
      expect(classifyEvent({ type })?.kind).toBe('tool_call')
    }
    for (const type of ['tool/result', 'tool_result', 'toolEnd']) {
      expect(classifyEvent({ type })?.kind).toBe('tool_result')
    }
  })

  it('message_update 只有增量字段时不进事件流，顶层文本快照仍归 message', () => {
    // 增量在 assistantMessageEvent 里，顶层没有 text/delta：折算成空 title 会在轨迹
    // 面板里留下一串「只剩时间」的空行，且每 token 一条会冲垮 usePiEvents 的定长缓冲。
    expect(
      classifyEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } }),
    ).toBeNull()
    // 顶层带完整文本的 message_update 仍是 message 类别。
    expect(classifyEvent({ type: 'message_update', text: 'hi' })?.kind).toBe('message')
  })

  it('agent_settled 与 process_exit 各归其位', () => {
    expect(classifyEvent({ type: 'agent_settled' })?.kind).toBe('settled')
    expect(classifyEvent({ type: 'process_exit' })?.kind).toBe('exit')
  })

  it('按字段形状推断工具调用（内核改事件名也能用）', () => {
    expect(classifyEvent({ tool: 'read', status: 'started' })?.kind).toBe('tool_call')
    expect(classifyEvent({ toolName: 'shell', status: 'running' })?.kind).toBe('tool_call')
    expect(classifyEvent({ name: 'grep', args: { p: 'src' } })?.kind).toBe('tool_call')
  })

  it('按字段形状推断工具结果', () => {
    expect(classifyEvent({ tool: 'read', output: 'file body', status: 'success' })?.kind).toBe('tool_result')
    expect(classifyEvent({ tool_name: 'grep', result: '2 hits' })?.kind).toBe('tool_result')
  })

  it('工具名与输出进标题与详情', () => {
    const row = classifyEvent({ tool: 'read_file', args: { path: 'a.ts' }, output: 'ok' })
    expect(row?.title).toContain('read_file')
    expect(row?.detail).toContain('a.ts')
    expect(row?.detail).toContain('ok')
  })

  it('详情超长时截断，避免刷屏', () => {
    const row = classifyEvent({ tool: 't', output: 'x'.repeat(500) })
    expect(row).not.toBeNull()
    expect((row?.detail.length ?? 0)).toBeLessThan(200)
  })

  it('非对象与空记录返回 null（不进事件流）', () => {
    expect(classifyEvent(null)).toBeNull()
    expect(classifyEvent(undefined)).toBeNull()
    // 无信息量的裸标量（不是桥定义的结束信号）直接丢弃
    expect(classifyEvent('heartbeat')).toBeNull()
    expect(classifyEvent(42)).toBeNull()
    expect(classifyEvent({})).toBeNull()
  })

  it('过程标量字符串中的结束信号折叠为 exit / settled 事件', () => {
    expect(classifyEvent('process_exit')?.kind).toBe('exit')
    expect(classifyEvent('agent_settled')?.kind).toBe('settled')
  })

  it('未知事件不静默丢弃，归入 other 但带原始 type', () => {
    const row = classifyEvent({ type: 'some_future_event', payload: 1 })
    expect(row?.kind).toBe('other')
    expect(row?.title).toContain('some_future_event')
  })

  it('识别桥侧合成的工具事件（type 为 tool_call / tool_result）', () => {
    const call = classifyEvent({
      type: 'tool_call',
      toolName: 'read',
      toolArgs: { path: '/tmp/a.rs' },
      pi_ts: 1_700_000_000_000,
      pi_seq: 3,
    })
    expect(call?.kind).toBe('tool_call')
    expect(call?.title).toBe('read')
    expect(call?.detail).toContain('a.rs')

    const done = classifyEvent({
      type: 'tool_result',
      toolName: 'read',
      toolArgs: 'fn main() {}',
      pi_ts: 1_700_000_000_050,
      pi_seq: 4,
    })
    expect(done?.kind).toBe('tool_result')
    expect(done?.title).toBe('read')
    expect(done?.detail).toContain('fn main()')
  })

  it('有 pi_ts 时以桥的到达时刻为准，避免 IPC 乱序打乱时间线', () => {
    const row = classifyEvent({ type: 'agent_settled', pi_ts: 1_700_000_000_123 })
    expect(row?.at).toBe(1_700_000_000_123)
  })

  it('无 pi_ts 时退回本地时刻', () => {
    const before = Date.now()
    const row = classifyEvent({ type: 'agent_settled' })
    expect(row?.at).toBeGreaterThanOrEqual(before)
  })

  it('折叠态主文是「工具 + 对象」，类别词不再当主文', () => {
    const row = classifyEvent({
      type: 'tool_call',
      toolName: 'read',
      toolArgs: { path: 'src/utils/piEventKind.ts' },
    })
    expect(row?.label).toBe('读取 piEventKind.ts')
  })

  it('bash 命令原样进主文（它本身就是人话）', () => {
    const row = classifyEvent({
      type: 'tool_call',
      toolName: 'bash',
      args: { command: 'pnpm test 2>&1 | head -100' },
    })
    expect(row?.label).toContain('bash')
    expect(row?.label).toContain('pnpm test')
  })

  it('多行输出折算成「· N 行」的量词', () => {
    const row = classifyEvent({
      type: 'tool_result',
      toolName: 'read',
      toolArgs: { path: 'README.md' },
      output: 'a\nb\nc\nd',
    })
    expect(row?.label).toBe('读取 README.md · 4 行')
  })

  it('未识别事件折叠态只给事件名与字段数，不塞 payload', () => {
    const row = classifyEvent({ type: 'some_future_event', payload: 1, extra: true })
    expect(row?.label).toBe('未识别事件 some_future_event · 3 字段')
    expect(row?.label).not.toContain('{')
    expect(row?.fieldsCount).toBe(3)
  })

  it('结果次行只收纯文本首行；对象输出留空给展开体', () => {
    const text = classifyEvent({ type: 'tool_result', toolName: 'grep', output: '2 hits\nsrc/a.ts:1' })
    expect(text?.result).toBe('2 hits')

    const obj = classifyEvent({ type: 'tool_result', toolName: 'read', output: { lines: ['a'] } })
    expect(obj?.result).toBe('')
  })

  it('展开体的 payload 是可解析的原始记录', () => {
    const rec = { type: 'tool_call', toolName: 'read', toolArgs: { path: 'a.ts' } }
    const row = classifyEvent(rec)
    expect(JSON.parse(row?.payload ?? '')).toMatchObject(rec)
  })

  it('新增视图字段不改动原有四件套的语义', () => {
    const row = classifyEvent({ tool: 'read_file', args: { path: 'a.ts' }, output: 'ok' })
    expect(row?.kind).toBe('tool_result')
    expect(row?.title).toContain('read_file')
    expect(row?.detail).toContain('a.ts')
    expect(row?.detail).toContain('ok')
    expect((row?.detail.length ?? 0)).toBeLessThan(200)
  })

  it('内核生命周期事件归入 lifecycle（不再刷「未识别事件」）', () => {
    for (const type of [
      'message_start',
      'message_end',
      'agent_start',
      'agent_end',
      'entry_appended',
      'auto_retry_start',
      'auto_retry_end',
    ]) {
      expect(classifyEvent({ type })?.kind).toBe('lifecycle')
    }
    // 驼峰与连字符写法同源
    expect(classifyEvent({ type: 'message-start' })?.kind).toBe('lifecycle')
    expect(classifyEvent({ type: 'entryAppended' })?.kind).toBe('lifecycle')
  })

  it('lifecycle 不吞掉既有类别：真正的未知事件仍归 other', () => {
    expect(classifyEvent({ type: 'some_future_event', payload: 1 })?.kind).toBe('other')
    expect(classifyEvent({ type: 'tool_call', toolName: 'read' })?.kind).toBe('tool_call')
    expect(classifyEvent({ type: 'turn_start' })?.kind).toBe('turn_start')
    expect(classifyEvent({ type: 'agent_settled' })?.kind).toBe('settled')
  })

  it('eventDisplayLabel：主文给中文语义，事件名不再是「未识别事件」长串', () => {
    const lc = classifyEvent({ type: 'message_start' })
    expect(lc).not.toBeNull()
    expect(eventDisplayLabel(lc!)).toBe('消息开始')

    const other = classifyEvent({ type: 'some_future_event', payload: 1 })
    expect(eventDisplayLabel(other!)).toBe('some_future_event')

    const call = classifyEvent({ type: 'tool_call', toolName: 'read', toolArgs: { path: 'a.ts' } })
    expect(eventDisplayLabel(call!)).toBe('读取 a.ts')
  })

  it('eventDisplayLabel 覆盖写法变体：归一后仍取到中文语义', () => {
    const row = classifyEvent({ type: 'session_open' })
    expect(row?.kind).toBe('lifecycle')
    expect(eventDisplayLabel(row!)).toBe('打开会话')

    const named = classifyEvent({ type: 'message-start', pi_ts: 1 })
    expect(eventDisplayLabel(named!)).toBe('消息开始')
  })

  it('团队调度关联：入参 team_id 与返回 details.run_id 截断前摘出', () => {
    // 内核 tool_execution_* 的真实形状（pi docs/json.md 实证）：
    // start 带 args.team_id，end 带 result.details.run_id。
    const start = classifyEvent({
      type: 'tool_execution_start',
      toolCallId: 'tc1',
      toolName: 'team_dispatch',
      args: { team_id: 'team-abc', task: '干活' },
    })
    expect(start?.toolTeamId).toBe('team-abc')
    // start 没有 result，不写 toolRunId
    expect(start?.toolRunId).toBeUndefined()

    const end = classifyEvent({
      type: 'tool_execution_end',
      toolCallId: 'tc1',
      toolName: 'team_dispatch',
      args: { team_id: 'team-abc', task: '干活' },
      result: {
        content: [{ type: 'text', text: '已在后台派发' }],
        details: { run_id: 'run-77', real: true },
      },
    })
    expect(end?.toolTeamId).toBe('team-abc')
    expect(end?.toolRunId).toBe('run-77')
  })

  it('team_replay 长 content 不吞掉 details：摘取发生在 payload 截断前', () => {
    // 重放返回的 content 很长，缩进 JSON 超 6000 字截断——details
    // 排在 content 后面，从 payload 串里解析必然丢。
    const fat = 'x'.repeat(7000)
    const end = classifyEvent({
      type: 'tool_execution_end',
      toolCallId: 'tc2',
      toolName: 'team_replay',
      args: { team_id: 'team-abc', run_id: 'run-77', member: 'dev' },
      result: {
        content: [{ type: 'text', text: fat }],
        details: { run_id: 'run-88', replay_of: 'run-77', member: 'dev', ok: true },
      },
    })
    expect(end?.payload).toContain('已截断')
    expect(end?.toolTeamId).toBe('team-abc')
    expect(end?.toolRunId).toBe('run-88')
  })

  it('缺 team_id / run_id 时不写字段，不从文案里猜', () => {
    // 普通工具没有 team_id
    const plain = classifyEvent({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'ls' } })
    expect(plain?.toolTeamId).toBeUndefined()
    // 有 team_id 但返回没有 details.run_id：不猜「运行 #xxxx」
    const noRun = classifyEvent({
      type: 'tool_execution_end',
      toolName: 'team_dispatch',
      args: { team_id: 'team-abc' },
      result: { content: [{ type: 'text', text: '已在后台派发团队任务，运行 #ab12cd34' }] },
    })
    expect(noRun?.toolTeamId).toBe('team-abc')
    expect(noRun?.toolRunId).toBeUndefined()
    // 有 run_id 但入参缺 team_id：同样不凑一对
    const noTeam = classifyEvent({
      type: 'tool_execution_end',
      toolName: 'team_dispatch',
      args: { task: '干活' },
      result: { details: { run_id: 'run-99' } },
    })
    expect(noTeam?.toolTeamId).toBeUndefined()
    expect(noTeam?.toolRunId).toBe('run-99')
  })

  it('tool_call 侧不摘 run_id（result 只在 end 事件上）', () => {
    const call = classifyEvent({
      type: 'tool_call',
      toolName: 'team_replay',
      toolArgs: { team_id: 'team-x' },
    })
    expect(call?.toolTeamId).toBe('team-x')
    expect(call?.toolRunId).toBeUndefined()
  })
})
