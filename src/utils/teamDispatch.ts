/**
 * Team dispatch instruction: turn "delegate this turn" into a tool call the model can execute.
 * The old frontend prefixed the prompt with `/team dispatch <id> <task>`. Pi routes
 * registered commands through the command channel, which emits no message_start /
 * message_end / agent_settled. The frontend kept streaming until the 180s idle
 * watchdog, showing "waiting for model response" with zero steps while the team
 * was in fact running in the background .
 * Going through the team_dispatch tool instead: the tool returns a run id at once,
 * the model stays silent after the call, agent_settled arrives normally and
 * the dispatch card in the chat stream is the whole user-facing result.
 * 成员进度的去处写死在指令里：对话流的派遣卡逐拍实时刷新，轨迹面板
 * 「智能体」二级页留历史运行。坑：指令里指向的面板必须真实存在——
 * 模型会照抄进正文，指错了用户按话找不到面板。指令与工具回显两处
 * 口径必须同步改。
 */
/**
 * 一轮发送的三态路由：
 * - plain：不带任何附加 → 原文直发，桥清策略回全局门。
 * - expert：带专家 → send 携带 expertId，桥落专家策略 + 切人格，挂载层裁剪工具；
 * 多位时勾选顺序即接力顺序（其余进 relayRemaining，逐轮落定交接）。
 * - team：带专家团 → 指令包逼模型调 team_dispatch 原生工具，成员后台跑；
 * **团队优先于专家**——团队轮的牵头绝不挂专家身份，否则白名单没写
 * team_dispatch 就被挂载层摘掉派遣工具。
 */
export type SendRoute =
  | { kind: 'plain' }
  | { kind: 'expert'; expertId: string }
  | { kind: 'team'; teamId: string }

export function resolveSendRoute(experts: readonly string[], teamId: string): SendRoute {
  const team = teamId.trim()
  if (team) return { kind: 'team', teamId: team }
  const expert = experts[0]?.trim() ?? ''
  if (expert) return { kind: 'expert', expertId: expert }
  return { kind: 'plain' }
}

/** 任务体的分界标记（含指令尾部的空行）。回放剥壳（splitPromptBody）与推荐主题抽取（agent-suggest）都按它切。 */
export const DISPATCH_TASK_MARK = '\n\n--- USER TASK ---\n'

export function teamDispatchInstruction(teamId: string, task: string): string {
  const id = teamId.trim()
  if (!id) return task
  return [
    `You are the team lead. First call the team_dispatch tool: team_id="${id}", task = the user text below.`,
    'team_dispatch is a NATIVE tool already registered in this session — invoke it directly like read/bash. It is NOT an MCP server: do not call mcp_list_tools or mcp_call looking for it, and do not use bash to find it.',
    'The tool returns a run id immediately and members run in the background. Do not call a non-existent Agent tool, do not wait for member output, and do not write member results yourself.',
    'Call it exactly once. Even if it reports an error or a duplicate, do not retry and do not run bash to do the members\' work yourself — report the message and stop.',
    'After the call, STOP. Write no closing message at all: no acknowledgement, no run id, no "team dispatched" sentence. The dispatch card in the chat stream is the user-facing result and it updates live on its own. Any text after the tool call is noise.',
    '',
    '--- USER TASK ---',
    task,
  ].join('\n')
}
