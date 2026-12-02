// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import MessageList from '@/components/chat/MessageList.vue'

/**
 * 工具行的真实挂载用例（呈现层验收：折叠行显示语义摘要，参数 JSON 只在展开体里）。
 *
 * 摘要算法本身在 toolSummary.spec.ts 里逐条对拍；这里锁的是「MessageList 真的
 * 用上了它」——上一版直接把 `{"command":"ls -la /abs/path"}` 摊在行上，
 * 纯函数测试完全测不出这种接错线的情况。
 */
const ROOT = '/Users/me/repo'

const msgs = [
  { id: 'u1', role: 'user', text: '跑个命令' },
  {
    id: 't1',
    role: 'assistant',
    text: '',
    tool: 'bash',
    toolCallId: 'c1',
    toolArgs: `{"command":"ls -la ${ROOT}/src","description":"列目录"}`,
    toolResult: 'total 8',
  },
  {
    id: 't2',
    role: 'assistant',
    text: '',
    tool: 'read',
    toolCallId: 'c2',
    toolArgs: `{"path":"${ROOT}/src/a.ts"}`,
  },
  {
    id: 't3',
    role: 'assistant',
    text: '',
    tool: 'mcp__db__query',
    toolCallId: 'c3',
    toolArgs: '{"sql":"select 1"}',
    toolError: 'boom',
  },
  {
    id: 't4',
    role: 'assistant',
    text: '',
    fileChanges: [
      {
        id: 'call-1',
        tool: 'edit' as const,
        path: `${ROOT}/src/a.ts`,
        edits: [{ oldText: 'a', newText: 'b' }],
        content: null,
      },
    ],
  },
]

function mountList(streaming = false, list = msgs, extra: Record<string, unknown> = {}) {
  const errors: unknown[] = []
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(MessageList, { messages: list, streaming, artifacts: {}, root: ROOT, ...extra }),
  })
  app.config.errorHandler = (e) => errors.push(e)
  app.mount(host)
  return { host, errors }
}

/** 过程折叠头同样复用 `.crow`，但它是本轮工具的汇总行，不算工具行。 */
const toolRowsOf = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('.crow:not(.proc-head)')]
const titleOf = (row: HTMLElement) => row.querySelector('.crow-title')?.textContent ?? ''
const summaryOf = (row: HTMLElement) => row.querySelector('.crow-summary')?.textContent ?? ''

describe('MessageList 工具行', () => {
  it('折叠行是「标题 · 摘要」，整列不出现参数 JSON', async () => {
    const { host, errors } = mountList()
    await nextTick()

    expect(errors).toEqual([])
    // #42：折叠头换成轮次收口头——「已完成 · N 步工具调用」（WorkBuddy 形态），
    // 不再是「过程 · N 步工具调用」；折叠语义不变（≥1 步即折，落定默认收起）。
    expect(host.querySelector('.proc-head .crow-title')?.textContent).toBe('已完成')
    expect(host.querySelector('.proc-head .crow-summary')?.textContent).toBe('3 步工具调用')
    // 本轮含一条失败工具（t3 boom）：tint 走 state-fail，但收口词仍是「已完成」
    // （轮确实跑完了，红色只交给图标与「1 次工具失败」标）
    expect(host.querySelector('.proc-head')?.className).toContain('state-fail')
    expect(host.querySelector('.proc-fail-tag')?.textContent).toContain('1 次工具失败')
    const rows = toolRowsOf(host)
    expect(rows.map(titleOf)).toEqual(['Bash', 'Read', 'Tool call'])
    // bash 取 description（dsh SUMMARY_KEYS 顺序），read 取 path 且削掉工作区前缀
    expect(rows.map(summaryOf)).toEqual(['列目录', 'src/a.ts', 'mcp__db__query · select 1'])
    expect(host.textContent).not.toContain('"command"')
    expect(host.textContent).not.toContain(ROOT)
  })

  it('#78：teamLive 时末尾轮收口头显「团队执行中」不显「已完成」，且不盖耗时章', async () => {
    // 2026-11-28 截图病灶：牵头轮落定（streaming=false）而团队还在后台跑，
    // 收据已显绿色「已完成」——用户读成「任务收工了」。轮落了 ≠ 派遣落了。
    const { host } = mountList(false, msgs, { teamLive: true })
    await nextTick()
    const head = host.querySelector('.proc-head')
    expect(head?.querySelector('.crow-title')?.textContent).toBe('团队执行中')
    // B1-b②（静/动两点制）：等待档独立走 state-wait（空心静止点），
    // 与 state-live（实心脉冲）分道——不 state-ok 盖章的语义不变。
    // 图标仍换团队（users）而非 check。
    expect(head?.className).toContain('state-wait')
    expect(head?.className).not.toContain('state-live')
    expect(head?.className).not.toContain('state-ok')
    // 耗时/步数收据在等待态不出现——「N分N秒 · 3 步工具调用」是收口账目
    expect(head?.querySelector('.crow-summary')?.textContent).toBe('3 步工具调用')
    expect(host.textContent).not.toContain('已完成')
  })

  it('#78：streaming 优先于 teamLive（内核流式时显「进行中」）', async () => {
    const { host } = mountList(true, msgs, { teamLive: true })
    await nextTick()
    const head = host.querySelector('.proc-head')
    expect(head?.querySelector('.crow-title')?.textContent).toBe('进行中')
    expect(head?.className).toContain('state-live')
  })

  it('展开体里参数按语义分块（命令原文 + 结果同列），复制贴结果块右上角', async () => {
    const { host } = mountList()
    await nextTick()
    const bash = toolRowsOf(host).find((r) => titleOf(r) === 'Bash')!
    bash.querySelector<HTMLButtonElement>('.crow-head')!.click()
    await nextTick()

    const labels = [...bash.querySelectorAll('.crow-label')].map((n) => n.textContent)
    expect(labels).toEqual(['命令', '结果'])
    const body = bash.querySelector('.crow-body')!.textContent ?? ''
    // 花括号只该出现在「取不到已知字段」的回落里；bash 的命令块不该有
    expect(body).not.toContain('"command"')
    expect(body).toContain('ls -la /Users/me/repo/src')
    expect(bash.querySelector('.crow-out')!.textContent).toContain('total 8')
    expect(bash.querySelector('.crow-out .crow-copy')).not.toBeNull()
  })

  it('未知工具取不到已知字段才回落缩进 JSON（dsh deriveBody 兜底仍在）', async () => {
    const { host } = mountList()
    await nextTick()
    // 失败行由 CollapsibleRow 自动展开（F8），这里直接读展开体
    const unknown = toolRowsOf(host).find((r) => titleOf(r) === 'Tool call')!
    await nextTick()

    expect(unknown.querySelector('.crow-label')!.textContent).toBe('参数')
    expect(unknown.querySelector('.crow-body')!.textContent).toContain('{\n  "sql": "select 1"')
  })

  it('执行失败的工具行带 error 语义色，未知工具保留原始工具名', async () => {
    const { host } = mountList()
    await nextTick()
    const failed = toolRowsOf(host).find((r) => titleOf(r) === 'Tool call')!
    expect(failed.className).toContain('is-error')
    expect(failed.querySelector('.crow-icon')).not.toBeNull()
  })

  it('本轮未落定：无结果的工具行标 running，失败的标 error，已完成的无状态', async () => {
    const { host } = mountList(true)
    await nextTick()
    const rows = toolRowsOf(host)
    expect(rows[0].getAttribute('data-state')).toBeNull()
    expect(rows[1].getAttribute('data-state')).toBe('running')
    expect(rows[2].getAttribute('data-state')).toBe('error')
    // 状态行是 role=status 的实时播报区，本轮跑完就消失（操作行取而代之）
    expect(host.querySelector('.turn-status')?.getAttribute('aria-live')).toBe('polite')
    expect(host.querySelector('.turn-actions')).toBeNull()
  })

  it('落定后操作行出现，本轮正文可一把复制', async () => {
    const { host } = mountList()
    await nextTick()
    const actions = host.querySelector('.turn-actions')!
    expect(actions).not.toBeNull()
    expect(actions.getAttribute('data-actions-reveal')).toBe('always')
    expect(host.querySelector('.turn-status')).toBeNull()
    expect(actions.querySelector<HTMLButtonElement>('.ta-btn')?.disabled).toBe(true)
  })

  it('#42 轮次收口头：运行中显「进行中」，落定显「已完成」并带耗时', async () => {
    // 带 ts 的夹具：首末消息相差 95s → 「1分35秒 · N 步工具调用」
    const timed = [
      { id: 'u1', role: 'user', text: '计时轮', ts: 1_700_000_000_000 },
      { id: 'a1', role: 'assistant', text: '', ts: 1_700_000_010_000, tool: 'bash', toolCallId: 'c1', toolArgs: '{"command":"sleep 95"}', toolResult: 'ok' },
      { id: 'a2', role: 'assistant', text: '', ts: 1_700_000_105_000, tool: 'read', toolCallId: 'c2', toolArgs: '{"path":"x"}', toolResult: 'ok' },
      { id: 'a3', role: 'assistant', text: '总结正文', ts: 1_700_000_105_000 },
    ]
    const live = mountList(true, timed)
    expect(live.host.querySelector('.proc-head .crow-title')?.textContent).toBe('进行中')
    expect(live.host.querySelector('.proc-head')?.className).toContain('state-live')
    // 运行中不显耗时——底部心跳线已经在计时，不重复报表
    expect(live.host.querySelector('.proc-head .crow-summary')?.textContent).toBe('2 步工具调用')

    const done = mountList(false, timed)
    expect(done.host.querySelector('.proc-head .crow-title')?.textContent).toBe('已完成')
    expect(done.host.querySelector('.proc-head')?.className).toContain('state-ok')
    expect(done.host.querySelector('.proc-head .crow-summary')?.textContent).toBe('1分35秒 · 2 步工具调用')
  })

  it('系统文本渲染成 notice 行：失败进 danger 档，重试进度保持中性档', async () => {
    const { host } = mountList(false, [
      { id: 's1', role: 'system', text: '模型请求失败：上游 429 rate limit exceeded' },
      { id: 's2', role: 'system', text: '模型请求失败，自动重试中（第 3 次，8s 后）…' },
      { id: 's3', role: 'system', text: '计划模式：未解析到分步计划，已按普通回复处理。' },
    ])
    await nextTick()
    const notes = [...host.querySelectorAll<HTMLElement>('.msg-row.system')]
    expect(notes).toHaveLength(3)
    // 「失败」在前、「重试中」优先于失败档：重试是进行中，不该染成报错色
    expect(notes[0].className).toContain('sys-error')
    expect(notes[1].className).toContain('sys-muted')
    expect(notes[2].className).toContain('sys-warn')
    expect(host.querySelector('.sys-line')).toBeNull()
    expect(host.querySelectorAll('.sys-ic svg')).toHaveLength(3)
    expect(host.querySelector('.sys-note')).not.toBeNull()
  })

  it('文件改动：汇总行 + chip 只显末端名，点开 chip 才出该文件的 diff', async () => {
    const { host } = mountList()
    await nextTick()
    const files = host.querySelector('.msg-files')!
    expect(files.querySelector('.files-head')?.textContent).toContain('本轮文件改动 · 1')
    expect(files.querySelector('.files-sum')?.textContent).toContain('+1')
    expect(files.querySelector('.file-diff-block')).toBeNull()

    const chip = files.querySelector<HTMLButtonElement>('.file-chip')!
    expect(chip.textContent).toContain('a.ts')
    expect(chip.textContent).not.toContain(ROOT)

    chip.click()
    await nextTick()
    const block = files.querySelector('.file-diff-block')!
    // 展开体里的路径削掉工作区前缀，diff 行是 +b / -a
    expect(block.querySelector('.file-diff-path')?.textContent).toBe('src/a.ts')
    expect(block.querySelector('.file-diff')?.textContent).toContain('+b')
  })

  it('派遣卡即终点：同轮其后的思考/回声正文整段丢弃', async () => {
    // 真机截图病灶：旧指令让模型在工具调用后写「团队已派出，运行 #xxx 已在后台
    // 启动。」+ 一行思考——收据卡已经把结果承载了，多一句都是噪声。指令管新轮，
    // 聚合层管存量 journal 回放。
    const list: any[] = [
      { id: 'u1', role: 'user', text: '派团队检查' },
      {
        id: 'd1',
        role: 'assistant',
        text: '',
        tool: 'team_dispatch',
        toolCallId: 'c1',
        toolArgs: '{"team_id":"crew-frontend"}',
        toolTeamId: 'crew-frontend',
        toolRunId: 'live-1',
      },
      { id: 'n1', role: 'assistant', reasoning: 'The team has been dispatched and the run id is #live-1.', text: '' },
      {
        id: 'n2',
        role: 'assistant',
        text: '团队已派出，运行 #live-1 已在后台启动。',
        // 内核把本轮用量记在最后一条 assistant 上——正是被丢的回声行
        usage: {
          input: 100,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 120,
          cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
        },
      },
    ]
    const { host } = mountList(false, list)
    await nextTick()
    const text = host.querySelector('.msgs')?.textContent ?? ''
    expect(host.querySelector('.tdc')).not.toBeNull()
    expect(text).not.toContain('已在后台启动')
    expect(text).not.toContain('run id is')
    // 文本丢了，账目不能跟着丢：用量收据仍要落本轮尾部
    expect(host.querySelector('.msg-usage')?.textContent).toContain('$0.003')
  })

  it('派遣前的正文不吃连坐：只有卡后的才被丢', async () => {
    const list: any[] = [
      { id: 'u1', role: 'user', text: '派团队检查' },
      { id: 'p1', role: 'assistant', text: '先看现状。' },
      {
        id: 'd1',
        role: 'assistant',
        text: '',
        tool: 'team_dispatch',
        toolCallId: 'c1',
        toolArgs: '{"team_id":"crew-frontend"}',
        toolTeamId: 'crew-frontend',
        toolRunId: 'live-1',
      },
      { id: 'n2', role: 'assistant', text: '团队已派出，运行 #live-1 已在后台启动。' },
    ]
    const { host } = mountList(false, list)
    await nextTick()
    const text = host.querySelector('.msgs')?.textContent ?? ''
    expect(text).toContain('先看现状。')
    expect(text).not.toContain('已在后台启动')
  })
})
