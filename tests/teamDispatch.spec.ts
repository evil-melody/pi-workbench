import { describe, expect, it } from 'vitest'
import { resolveSendRoute, teamDispatchInstruction } from '@/utils/teamDispatch'

describe('resolveSendRoute（三态分道，用户定案 2026-11-27）', () => {
  it('不带任何附加 = plain', () => {
    expect(resolveSendRoute([], '')).toEqual({ kind: 'plain' })
    expect(resolveSendRoute([], '   ')).toEqual({ kind: 'plain' })
  })

  it('带专家 = expert，取首位身份', () => {
    expect(resolveSendRoute(['code-reviewer'], '')).toEqual({ kind: 'expert', expertId: 'code-reviewer' })
  })

  it('带专家团 = team，即使专家同时挂着也不下发专家身份（团队优先）', () => {
    expect(resolveSendRoute([], 'team-9')).toEqual({ kind: 'team', teamId: 'team-9' })
    // 选择面已互斥，这里是发送层的防御底线：混状输入下团队赢，牵头不带 expertId
    expect(resolveSendRoute(['code-reviewer'], 'team-9')).toEqual({ kind: 'team', teamId: 'team-9' })
  })

  it('团队 id 与专家 id 都先去空白', () => {
    expect(resolveSendRoute([' abc '], '')).toEqual({ kind: 'expert', expertId: 'abc' })
    expect(resolveSendRoute([], ' t1 ')).toEqual({ kind: 'team', teamId: 't1' })
  })
})

describe('teamDispatchInstruction', () => {
  it('empty team id returns the task unchanged, no instruction injected', () => {
    expect(teamDispatchInstruction('', 'check the project')).toBe('check the project')
    expect(teamDispatchInstruction('   ', 'check the project')).toBe('check the project')
  })

  it('with an id, asks for the team_dispatch tool rather than the /team command', () => {
    const out = teamDispatchInstruction('abc123', 'check the project')
    expect(out).toContain('team_dispatch tool')
    expect(out).toContain('abc123')
    expect(out).toContain('check the project')
    expect(out).not.toContain('/team dispatch')
  })

  it('forbids the lead from faking member output or calling an Agent tool', () => {
    const out = teamDispatchInstruction('abc123', 'task')
    expect(out).toContain('do not write member results')
    expect(out).toContain('Agent tool')
  })

  it('#40 防 MCP 混淆：明示原生工具并禁 mcp 查找（2026-11-27 实证牵头模型找了一圈 MCP 就放弃）', () => {
    const out = teamDispatchInstruction('abc123', 'task')
    expect(out).toContain('NATIVE tool')
    expect(out).toContain('NOT an MCP server')
    expect(out).toContain('mcp_list_tools')
  })

  it('尾句静音：工具调用后一个字都不许写，派遣卡就是用户看到的全部', () => {
    const out = teamDispatchInstruction('abc123', 'task')
    expect(out).toContain('After the call, STOP')
    expect(out).toContain('Write no closing message at all')
    expect(out).toContain('updates live on its own')
    expect(out).not.toContain('ONE short sentence')
    expect(out).not.toContain('agent lanes panel')
    expect(out).not.toContain('tell the user the run id')
  })

  it('USER TASK 壳：任务体固定在标记行之后，回放剥壳按同一标记切', async () => {
    const { DISPATCH_TASK_MARK } = await import('@/utils/teamDispatch')
    const out = teamDispatchInstruction('abc123', '帮我改 foo.ts')
    expect(out.endsWith(`${DISPATCH_TASK_MARK}帮我改 foo.ts`)).toBe(true)
    expect(out).toContain('--- USER TASK ---')
  })
})
