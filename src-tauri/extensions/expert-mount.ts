/**
 * Pi extension: 专家按需挂载（工具与技能可见性裁剪）
 *
 * WorkBuddy 原理第 ② 环：命中专家后只把「该专家的工具白名单与领域技能」挂进
 * 会话，其余不进模型上下文——避免上百个工具塞给大模型导致上下文臃肿与幻觉。
 * 本仓此前只有 `agent-tool-gate` 的事后拦截门：全量工具照常进上下文，模型越界
 * 尝试才被 block。这里补上真正的挂载层。
 *
 * 内核 API 实证（pi 0.87.1 dist/core/agent-session.js）：
 *   · `_preparePromptAndToolLoadout(options)`（:1026）把 `options.selectedTools`
 *     同时写成 `agent.state.tools`（工具 schema 进不进模型请求）与
 *     `buildSystemPromptSections(options)`（提示词工具段）——改一个字段两层生效。
 *   · `before_agent_start` 里编辑 `ctx.systemPromptOptions.selectedTools` 是
 *     **当轮生效且不污染常驻装配**的：会话层注释「An explicit edit wins;
 *     otherwise the live loadout is authoritative」（:1284），下一轮的
 *     `selectedToolsBefore` 仍取 `_baseSystemPromptOptions`，专家撤走自动恢复全量。
 *   · `options.skills` 是提示词 skills 段的唯一来源（system-prompt.js:100
 *     `formatSkillsForPrompt(skills, …)`），裁剪数组即让未授权 SKILL.md 不进上下文。
 *
 * 名单口径与 `expertGateDecision` 严格一致（单一真源 = 专家定义 `allowed_tools`）：
 *   · 空名单 = 不限制，挂载层整体跳过，行为与从前一致；
 *   · `gate_status` 始终保留——门自己放行它（否则用户无法自查策略）；
 *   · 声明了 `mcp_servers` 时隐含授权统一入口 `mcp_call`，与门同语义；
 *     server 级过滤仍由门把关——`mcp_call` 的 schema 不枚举 server 清单，
 *     挂载层摘不掉单个 server，不做假声明；
 *   · 其余治理/协作工具（团队、记忆、沙箱、代码库…）**不无条件保留**：
 *     白名单没写就摘掉。挂载留着它们而门照样 block，等于「工具可见但被拦」，
 *     是最难排查的一种不一致。专家要协同就在定义里把 team_dispatch 写进白名单。
 *
 * 粒度边界（明写，不糊）：挂载是**工具级**裁剪。`denied_patterns` 是命令级
 * （bash 只有一个工具壳），细粒度仍由拦截门负责——两层互补不重复。
 *
 * 同时承载自动分诊的 `experts_list`：把本机已发布专家目录暴露给模型。
 * 它是「没有专家上场时」才需要的查询入口——专家已激活时白名单不含它就会被摘，
 * 这与「用户已点名」的事实一致，不是缺陷。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

type ExpertPolicy = {
  expertId: string
  name?: string
  allowedTools?: string[]
  mcpServers?: string[]
  skillRequirements?: string[]
}

const pickStrings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()) : []

/** 读 `<base>/experts/<id>.{draft,published}.json` 的定义；与 agent-tool-gate 同写法。 */
function expertDefFromDir(base: string, expertId: string): Record<string, unknown> | null {
  for (const file of [`${expertId}.draft.json`, `${expertId}.published.json`]) {
    try {
      const def = JSON.parse(readFileSync(path.join(base, 'experts', file), 'utf8'))?.definition
      if (def && typeof def === 'object') return def as Record<string, unknown>
    } catch {
      /* 换下一个文件 */
    }
  }
  return null
}

/**
 * 当前专家策略。与工具门同口径：`PI_EXPERT_ID` 存在即只认成员身份，
 * 不回落到项目策略文件（否则团队子进程会继承上一次交互运行的专家限制）。
 */
function readPolicy(cwd: string): ExpertPolicy | null {
  const base = process.env.PI_CODING_AGENT_DIR
  const expertId = (process.env.PI_EXPERT_ID ?? '').trim()
  if (expertId) {
    if (!base) return null
    const def = expertDefFromDir(base, expertId)
    if (!def) return null
    return {
      expertId,
      name: typeof def.name === 'string' ? def.name : undefined,
      allowedTools: pickStrings(def.allowed_tools),
      mcpServers: pickStrings(def.mcp_servers),
      skillRequirements: (Array.isArray(def.skill_requirements) ? def.skill_requirements : [])
        .map((r: unknown) => (r as { name?: string })?.name)
        .filter((n): n is string => typeof n === 'string' && !!n.trim()),
    }
  }
  if (process.env.PI_EXPERT_ID !== undefined) return null
  try {
    const raw = JSON.parse(readFileSync(path.join(cwd, '.pi', 'policy', 'expert.json'), 'utf8'))
    if (!raw || typeof raw.expertId !== 'string' || !raw.expertId) return null
    const policy: ExpertPolicy = {
      expertId: raw.expertId,
      name: typeof raw.name === 'string' ? raw.name : undefined,
      allowedTools: pickStrings(raw.allowedTools),
      mcpServers: pickStrings(raw.mcpServers),
      skillRequirements: [],
    }
    // 策略文件由 Rust `write_expert_policy` 写入，不含技能需求；按 id 回查定义补齐。
    if (base) {
      const def = expertDefFromDir(base, policy.expertId)
      policy.skillRequirements = (Array.isArray(def?.skill_requirements) ? def!.skill_requirements : [])
        .map((r: unknown) => (r as { name?: string })?.name)
        .filter((n): n is string => typeof n === 'string' && !!n.trim())
    }
    return policy
  } catch {
    return null
  }
}

export type MountPlan = {
  activeTools: string[]
  hiddenTools: string[]
  keptSkills: string[]
  hiddenSkills: string[]
  /** 声明了技能需求但零匹配：技能段整体隐藏并显式说明（不静默消失）。 */
  skillsBlanked: boolean
}

/**
 * 挂载计划：由策略 + 注册表 + 当前装配算出保留与隐藏名单。纯函数，可单测——
 * 挂载层的正确性不能只靠真跑内核验证。
 *
 * 返回 null = 不限制（白名单为空），调用方应整体跳过，连提示都不加。
 *
 * 两个名单分工：`registryToolNames` 是内核注册表全集（校验专家声明的工具名是否
 * 真存在，并允许挂载当前没激活的声明项——「按需挂载」本来就含加法）；
 * `activeToolNames` 是当前装配基线（隐藏清单只能从它里算，否则会把本来
 * 就不在上下文里的工具报成「被本次摘掉」，属于假陈述）。
 */
export function mountPlanFor(input: {
  policy: ExpertPolicy
  registryToolNames: string[]
  activeToolNames: string[]
  skillNames: string[]
}): MountPlan | null {
  const allowed = input.policy.allowedTools ?? []
  if (!allowed.length) return null
  const registry = new Set(input.registryToolNames)
  const keep = new Set<string>()
  for (const name of allowed) if (registry.has(name)) keep.add(name)
  // gate_status 无条件保留（门自己放行它，否则用户无法自查策略）；
  // 声明 MCP 名单时隐含授权统一入口 mcp_call，与 expertGateDecision 同语义。
  if (registry.has('gate_status')) keep.add('gate_status')
  if ((input.policy.mcpServers ?? []).length && registry.has('mcp_call')) keep.add('mcp_call')
  const activeTools = input.registryToolNames.filter((n) => keep.has(n))
  const kept = new Set(activeTools)
  const hiddenTools = input.activeToolNames.filter((n) => !kept.has(n))

  const reqs = input.policy.skillRequirements ?? []
  if (!reqs.length) {
    return { activeTools, hiddenTools, keptSkills: input.skillNames, hiddenSkills: [], skillsBlanked: false }
  }
  const wanted = new Set(reqs.map((r) => r.trim().toLowerCase()))
  const matched = input.skillNames.filter((n) => wanted.has(n.trim().toLowerCase()))
  // 声明了需求但一个都没匹配上：整段隐藏。宁可不给也不给错的领域上下文，
  // 并且必须说出来——静默消失会被读成「专家没配技能」。
  if (!matched.length) {
    return { activeTools, hiddenTools, keptSkills: [], hiddenSkills: input.skillNames, skillsBlanked: true }
  }
  return {
    activeTools,
    hiddenTools,
    keptSkills: matched,
    hiddenSkills: input.skillNames.filter((n) => !wanted.has(n.trim().toLowerCase())),
    skillsBlanked: false,
  }
}

/** 专家目录：只列已发布态（草稿还没过能力核验，不该被分诊召唤）。 */
function listExperts(): Array<{ id: string; name: string; description: string; tags: string[] }> {
  const base = process.env.PI_CODING_AGENT_DIR
  if (!base) return []
  const dir = path.join(base, 'experts')
  if (!existsSync(dir)) return []
  const out: Array<{ id: string; name: string; description: string; tags: string[] }> = []
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.published.json')) continue
    try {
      const def = JSON.parse(readFileSync(path.join(dir, file), 'utf8'))?.definition
      if (!def || typeof def.name !== 'string') continue
      out.push({
        id: file.replace(/\.published\.json$/, ''),
        name: def.name,
        description: typeof def.description === 'string' ? def.description : '',
        tags: pickStrings(def.tags),
      })
    } catch {
      /* 坏文件跳过，不让它拖垮整个目录 */
    }
  }
  return out
}

export default function (pi: any) {
  pi.registerTool({
    name: 'experts_list',
    label: '本机专家目录',
    promptSnippet: '列出本机已发布的领域专家（id/名称/简介/领域）',
    description:
      '列出本机已发布的领域专家（id / 名称 / 简介 / 领域标签）。任务语义落在某位专家的领域内时查询本工具，并按其简介描述的边界与方法执行；用户显式点名仍是主通道。',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    execute: async (): Promise<{ content: string; details: unknown }> => {
      const experts = listExperts()
      if (!experts.length) {
        return { content: '本机还没有已发布的专家。', details: { experts: [] } }
      }
      const lines = experts.map(
        (e) =>
          `- ${e.id} 「${e.name}」${e.tags.length ? ` [${e.tags.join('、')}]` : ''}：${e.description || '（无简介）'}`,
      )
      return {
        content:
          `已发布专家 ${experts.length} 位：\n${lines.join('\n')}\n\n` +
          '匹配用法：任务落在某位专家的领域内时，按该专家简介描述的边界与方法执行；跨领域任务可同时参考多位。',
        details: { experts },
      }
    },
  })

  pi.on('before_agent_start', (_event: any, ctx: any) => {
    const opts = ctx?.systemPromptOptions
    if (!opts) return {}
    const policy = readPolicy(process.cwd())
    if (!policy) return {}
    // 注册表全集：校验白名单里的名字是否真实存在。
    const registryToolNames: string[] =
      typeof pi.getAllTools === 'function'
        ? pi.getAllTools().map((t: any) => String(t?.name ?? '')).filter(Boolean)
        : []
    // 当前装配基线：隐藏清单只能从这里算。
    const activeToolNames: string[] =
      typeof pi.getActiveTools === 'function' ? pi.getActiveTools().map(String) : []
    const skillNames: string[] = Array.isArray(opts.skills)
      ? opts.skills.map((s: any) => String(s?.name ?? ''))
      : []
    // 枚举不到注册表（老内核 / 异常）时绝不裁剪：
    // 空名单会被当成「保留零个工具」，模型直接失能——宁可退回拦截门口径。
    if (!registryToolNames.length) return {}
    const plan = mountPlanFor({ policy, registryToolNames, activeToolNames, skillNames })
    if (!plan) return {}

    // 显式编辑当轮装配：两层（工具 schema + 提示词段）同时生效，且不改常驻 loadout。
    if (Array.isArray(opts.selectedTools)) opts.selectedTools = plan.activeTools
    if (Array.isArray(opts.skills)) {
      const kept = new Set(plan.keptSkills)
      opts.skills = opts.skills.filter((s: any) => kept.has(String(s?.name ?? '')))
    }

    // 挂载说明进 addendum：模型要知道「不是没有工具，是按专家边界收窄了」，
    // 否则它会把「看不见」当成「不存在」，转而用 bash 绕路找那些工具。
    const label = policy.name || policy.expertId
    const bits = [`## 专家挂载（${label}）`, `本次按专家「${label}」的能力边界收窄了上下文：`, `- 保留工具：${plan.activeTools.join('、')}`]
    if (plan.hiddenTools.length) bits.push(`- 隐藏工具（领域外，不要尝试调用或用 bash 绕路）：${plan.hiddenTools.join('、')}`)
    if (plan.skillsBlanked) bits.push('- 该专家声明的技能在本机均未安装，技能上下文为空。')
    else if (plan.hiddenSkills.length) bits.push(`- 隐藏技能（领域外）：${plan.hiddenSkills.join('、')}`)
    const base = typeof opts.appendSystemPrompt === 'string' ? opts.appendSystemPrompt : ''
    opts.appendSystemPrompt = `${base}${base ? '\n' : ''}${bits.join('\n')}`
    return {}
  })
}
