import { t } from '@/i18n'
import type { TeamRunEvent } from '@/composables/useAgentOps'

/**
 * 团队调度日志（`.pi/teams/<id>.jsonl` 经 IPC 下发的行）→ 按 run 归并的模型。
 * 单一真源：轨迹树的成员叶子（RunGraph）与智能体分道面板（AgentLanes）读
 * 同一份日志，分组口径必须一致——曾因两处各写一套解析，真实日志的
 * `member_start` 被当成结果行渲染过一次。
 * 纯函数、不依赖 Tauri，可直接单测。
 */

export interface TeamMemberRow {
  key: string
  /** 原始成员键（`e:<专家Id>` 之类）：key 掺了轮次，回查拆解表要靠它。 */
  member: string
  /** 成员显示名（日志 `label` 缺省时回退成员键）。 */
  name: string
  ok: boolean
  cancelled: boolean
  /** 关卡驳回 / 未执行。 */
  skipped: boolean
  output: string
  at: number
  round: number
  /** 差异化派发：该成员独享的子任务（拆解表命中时非空）。 */
  subTask: string
  durationMs: number
  tokens: number
  /**
   * `member_start` 已到、`member_end` 未到：在途。
   * 对话流派遣卡靠它显示「执行中」——调度是后台化的，工具行秒回运行号，
   * 成员进度只能从这两类事件拼出来。
   */
  running: boolean
}

export interface TeamPlanRow {
  member: string
  label: string
  sub_task: string
}

export interface TeamRunRow {
  runId: string
  at: number
  strategy: string
  real: boolean
  /** 无 pi 时的计划态运行（note==='plan-only'）。 */
  planOnly: boolean
  /** 牵头拆解表；空数组 = 没拆（单成员跳过或旧日志没有 plan 事件）。 */
  subTasks: TeamPlanRow[]
  /** 拆解失败回退整任务广播——面板必须明写，不能让用户以为拆过了。 */
  planDegraded: boolean
  /** 单成员团队跳过拆解。 */
  planSkipped: boolean
  planError: string
  members: TeamMemberRow[]
  /** 是否已收口（run_end / run_aborted / plan-only）。轮询器按它停表。 */
  closed: boolean
  /** 该 run 最后一条事件的時刻，用于「运行中」判定（与后端 120s 窗口一致）。 */
  lastAt: number
  /** run_start 的团名（`team` 字段）；缺 = 旧日志没有该行。 */
  teamName: string
  /** run_start 的牵头成员键。 */
  lead: string
  /** run_start 声明的成员键全集（保序）：还没开跑的成员也要出现在卡片上。 */
  memberKeys: string[]
  /** 派发的任务原文（run_start.task，已截断落日志）。 */
  task: string
}

/**
 * 一次调度的成员行归并：`member_start` 开在途行，`member_end` 收口它。
 * 起止两行必须合成一行——分两轮 push 会让
 * 同一成员出现两次。收口行覆盖在途行的
 * 显示名/子任务；end 先到 start 后到（乱序日志）也并成同一条，按 member 键。
 */
function upsertMember(run: TeamRunRow, e: TeamRunEvent, running: boolean): TeamMemberRow {
  const member = String(e.member)
  const name = str(e.label) || member
  // 键含轮次：辩论策略同一成员跑多轮，每轮留一行（运行记录要读出
  // 上下文）；起止合并只发生在**同一轮**内。
  const round = num(e.round)
  let row = run.members.find((m) => m.key === `${run.runId}-${member}-${round}`)
  if (!row) {
    row = {
      key: `${run.runId}-${member}-${round}`,
      member,
      name,
      ok: false,
      cancelled: false,
      skipped: false,
      output: '',
      at: num(e.at),
      round: num(e.round),
      subTask: str(e.sub_task),
      durationMs: 0,
      tokens: 0,
      running,
    }
    run.members.push(row)
  }
  if (name) row.name = name
  if (e.sub_task !== undefined) row.subTask = str(e.sub_task)
  if (e.round !== undefined) row.round = num(e.round)
  if (e.at !== undefined) row.at = num(e.at)
  if (running) return row
  row.running = false
  row.ok = e.ok === true
  row.cancelled = e.cancelled === true
  row.skipped = e.skipped === true
  row.output = str(e.output)
  row.durationMs = num(e.duration_ms)
  row.tokens = num(e.tokens)
  return row
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d)

/**
 * 按 runId 归并。行序即日志追加序；结果行只认 `member_end`（或旧日志/桩
 * 没有 `type` 字段时按「有产出即结果行」放行）——`gate` / `retry` 同样带
 * `member` 字段，全渲染会让每个成员出现两次。`member_start` 开**在途行**
 * （running=true），与后续 `member_end` 并成同一条（见 upsertMember）。
 */
export function groupTeamRuns(events: TeamRunEvent[]): TeamRunRow[] {
  const map = new Map<string, TeamRunRow>()
  for (const e of events) {
    const id = str(e.run_id)
    if (!id) continue
    let run = map.get(id)
    if (!run) {
      run = {
        runId: id,
        at: num(e.at),
        strategy: '',
        real: false,
        planOnly: false,
        subTasks: [],
        planDegraded: false,
        planSkipped: false,
        planError: '',
        members: [],
        closed: false,
        lastAt: 0,
        teamName: '',
        lead: '',
        memberKeys: [],
        task: '',
      }
      map.set(id, run)
    }
    const at = num(e.at)
    if (at && (!run.at || at < run.at)) run.at = at
    if (at > run.lastAt) run.lastAt = at
    if (typeof e.strategy === 'string' && e.strategy) run.strategy = e.strategy
    if (e.real === true) run.real = true
    if (e.note === 'plan-only') {
      run.planOnly = true
      run.closed = true
    }
    if (e.type === 'run_end' || e.type === 'run_aborted') run.closed = true
    // 运行起点行：团名/牵头/成员全集/任务原文——派遣卡的头部数据。
    if (e.type === 'run_start') {
      if (typeof e.team === 'string' && e.team) run.teamName = e.team
      if (typeof e.lead === 'string' && e.lead) run.lead = e.lead
      if (Array.isArray(e.members)) {
        run.memberKeys = (e.members as unknown[]).filter((m): m is string => typeof m === 'string')
      }
      if (typeof e.task === 'string' && e.task) run.task = e.task
      continue
    }
    // 牵头拆解：表命中就记「谁拿哪段」，degraded / skipped 各自显式记账。
    if (e.type === 'plan') {
      if (Array.isArray(e.items)) {
        run.subTasks = (e.items as Array<Record<string, unknown>>)
          .filter((i) => typeof i?.member === 'string' && typeof i?.sub_task === 'string')
          .map((i) => ({
            member: String(i.member),
            label: str(i.label) || String(i.member),
            sub_task: String(i.sub_task),
          }))
      }
      if (e.degraded === true) {
        run.planDegraded = true
        run.planError = str(e.error)
      }
      if (e.skipped === true) run.planSkipped = true
      continue
    }
    if (typeof e.member === 'string') {
      // 在途行只认显式 member_start；旧日志的无 type 行走结果分支（原口径不变）。
      if (e.type === 'member_start') upsertMember(run, e, true)
      else if (e.type === 'member_end' || e.type === undefined) upsertMember(run, e, false)
    }
  }
  return [...map.values()]
}

/** 账面数字：bad = failed ∪ cancelled ∪ skipped。 */
export interface MemberTally {
  running: number
  done: number
  queued: number
  bad: number
}

export function tallyMembers(rows: TeamDisplayMember[]): MemberTally {
  return {
    running: rows.filter((x) => x.state === 'running').length,
    done: rows.filter((x) => x.state === 'done').length,
    queued: rows.filter((x) => x.state === 'queued').length,
    bad: rows.filter((x) => x.state === 'failed' || x.state === 'cancelled' || x.state === 'skipped').length,
  }
}

/**
 * 运行中摘要：只列非零档，全零（刚派出）显待执行数——
 * 「0 执行中 · 0 完成」等于把「发生了什么」抹成零。
 */
export function liveTallyText(rows: TeamDisplayMember[]): string {
  const n = tallyMembers(rows)
  const parts: string[] = []
  if (n.running) parts.push(t('{0} 执行中', [n.running]))
  if (n.done) parts.push(t('{0} 完成', [n.done]))
  if (n.bad) parts.push(t('{0} 未跑通', [n.bad]))
  if (!parts.length) parts.push(t('{0} 待执行', [n.queued]))
  return parts.join(' · ')
}

/** 收口结局词：断链「调度中断」；有坏行「N 未跑通」；全成功才「已完成」。 */
export function settledTallyText(rows: TeamDisplayMember[], chainBroken: boolean): string {
  if (chainBroken) return t('调度中断')
  const bad = tallyMembers(rows).bad
  return bad ? t('{0} 未跑通', [bad]) : t('已完成')
}

/**
 * 成员行的展示态：派遣卡右列与轨迹叶子共用同一口径，判定不留白。
 * 这里只有**真实行**的四种态；「声明了但还没开跑」的 queued 不靠猜——
 * 收口行缺产出（ok=false, output=''）与未开跑长得一样，判成 queued 就把
 * 失败抹成了等待。卡片按 run_start 的 memberKeys ∪ 真实行合成展示行，
 * 没开跑的键才给 queued。
 */
export type MemberState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'skipped'

export function memberState(m: TeamMemberRow): MemberState {
  if (m.cancelled) return 'cancelled'
  if (m.skipped) return 'skipped'
  if (m.running) return 'running'
  return m.ok ? 'done' : 'failed'
}

/**
 * 统一展示行：派遣卡与智能体账本同一套行模型——
 * run_start 声明的成员全集 ∪ 已有真实行，未开跑的补 queued（不判 running，
 * 没起动进程却说「执行中」是造假）。行名三级回查：拆解表 label ∥ 专家名录 ∥
 * 剥 `e:` 前缀——拆解行落盘晚，窗口期不许上裸键名。
 * 两处各写一份曾导致口径漂移（卡折叠断链、分道页不折叠=收口后仍显「执行中」），
 * 抽到单一函数。
 */
export interface TeamDisplayMember {
  key: string
  member: string
  name: string
  state: MemberState
  subTask: string
  output: string
  durationMs: number
  tokens: number
  lead: boolean
  round: number
}

/** 专家名录查显示名：`e:<id>` 键剥前缀回查，非专家键给空串。 */
export function rosterName(names: Record<string, string> | undefined, memberKey: string): string {
  return memberKey.startsWith('e:') ? names?.[memberKey.slice(2)] ?? '' : ''
}

export function displayMembers(run: TeamRunRow, nameOf?: (memberKey: string) => string): TeamDisplayMember[] {
  const out: TeamDisplayMember[] = run.members.map((m) => ({
    key: m.key,
    member: m.member,
    name: m.name || nameOf?.(m.member) || m.member,
    state: memberState(m),
    subTask: m.subTask || run.subTasks.find((p) => p.member === m.member)?.sub_task || '',
    output: m.output,
    durationMs: m.durationMs,
    tokens: m.tokens,
    lead: m.member === run.lead,
    round: m.round,
  }))
  for (const k of run.memberKeys) {
    if (run.members.some((m) => m.member === k)) continue
    out.push({
      key: `${run.runId}-${k}-pending`,
      member: k,
      name: run.subTasks.find((p) => p.member === k)?.label || nameOf?.(k) || k.replace(/^e:/, ''),
      state: 'queued',
      subTask: run.subTasks.find((p) => p.member === k)?.sub_task || '',
      output: '',
      durationMs: 0,
      tokens: 0,
      lead: k === run.lead,
      round: 0,
    })
  }
  return out
}

/**
 * 收口折叠：不留「在途态」。running 永远不再动 → 折 failed（跑了没跑完）；
 * queued 只在断链时折 skipped（调度死了，根本没轮到）。正常收口的 run 里
 * queued 是账面上的未执行成员（sequential 失败即停），不算失败——把策略性
 * 跳过 hijack 成「调度中断」是另一种撒谎。
 */
export function foldMemberRows(
  rows: TeamDisplayMember[],
  opts: { settled: boolean; chainBroken: boolean },
): TeamDisplayMember[] {
  if (!opts.settled && !opts.chainBroken) return rows
  return rows.map((x) =>
    x.state === 'running'
      ? { ...x, state: 'failed' as const }
      : x.state === 'queued' && opts.chainBroken
        ? { ...x, state: 'skipped' as const }
        : x,
  )
}

/**
 * 成员态的显示词：智能体账本与轨迹树一张表——那一行的产出内容就挂在旁边，
 * 状态词用「产出」与内容不打架。
 */
export function memberStateLabel(state: MemberState): string {
  const table: Record<MemberState, string> = {
    queued: t('待执行'),
    running: t('执行中'),
    done: t('产出'),
    failed: t('未跑通'),
    cancelled: t('已取消'),
    skipped: t('未执行'),
  }
  return table[state]
}

/**
 * 收据卡（派遣卡成员行）专用显示词：效果图定稿 done 显「完成」——卡片是
 * 「谁交了活」的收据，产出默认收起，「产出」当状态词反而像没交付。
 * 两套措辞都出自本模块，组件不许私写第三套。
 */
export function rowStateLabel(state: MemberState): string {
  return state === 'done' ? t('完成') : memberStateLabel(state)
}

/**
 * 成员态的色调：派遣卡与账本的胶囊颜色也从这张表来，
 * 两处不许各写一套。skipped/queued 是 dim 不是 bad——没轮到的成员染红
 * 等于把他跑挂的锅扣到他头上；红点（账面坏行）
 * 按 tally 语义另算，与状态词色是两层。
 */
export type MemberTone = 'ok' | 'bad' | 'run' | 'dim'

export function memberStateTone(state: MemberState): MemberTone {
  switch (state) {
    case 'done':
      return 'ok'
    case 'failed':
    case 'cancelled':
      return 'bad'
    case 'running':
      return 'run'
    default:
      return 'dim'
  }
}

/** 毫秒 → 「9s / 1m 30s」；0 与负数显空（没耗时不占版面）。 */
export function formatMs(ms: number): string {
  if (ms <= 0) return ''
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  return `${Math.floor(s / 60)}m${s % 60 ? ` ${s % 60}s` : ''}`
}

/**
 * 成员产出的纯文本化。成员末端产出不长，不值得挂 marked；剥掉行内标记、代码围栏
 * 与标题井号，压成一段人话。journal 原文不动，只动显示层。
 */
export function plainOutput(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```\w*\n?|```/g, ''))
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 失败真因的显示层。
 * 扩展旧版把失败 output 写成 `成员「<原始键>」<原因>`，键是 `e:`/`s:`/`c:`
 * 前缀的内部标识，不是给人读的。新版扩展已只写原因（agent-teams.ts），但
 * 历史 journal 里的旧形状还在——显示层剥掉前缀，剩下的纯原因由调用方拼名字。
 */
// 前缀字面量走 unicode 转义：i18n strict 把 TS 里的裸 CJK 当硬编码文案，
// 但这是数据形状匹配（旧 journal 的 `成员「键」` 前缀），不是 UI 文案。
const LEGACY_MEMBER_PREFIX = /^\u6210\u5458\s*\u300c[^\u300d]*\u300d\s*/
export function failureReason(output: string): string {
  return plainOutput(output).replace(LEGACY_MEMBER_PREFIX, '')
}

/**
 * 长文钳行的 title 判据。
 * CSS clamp 截断的行把全文挂进 title——截断不丢信息；短行不挂，
 * 免得每行都弹 tooltip 成噪音。派遣卡与智能体账本共用一个口径。
 */
export const CLAMP_CHARS = 120
export function clampTitle(text: string): string {
  return text.length > CLAMP_CHARS ? text : ''
}

/**
 * 一次调度是否收口：closed（run_end/aborted/plan-only）之外，还要求
 * run_start 声明的成员全部落定——日志尾行偶缺 run_end（进程被杀），
 * 成员全收口即视为收口，卡片不至于永远转圈。
 */
export function teamRunsSettled(run: TeamRunRow): boolean {
  if (run.closed) return true
  if (!run.memberKeys.length) return false
  return run.members.length >= run.memberKeys.length && run.members.every((m) => !m.running)
}

/**
 * 日志静默多久算「调度进程没了」（ms）。
 * 实证 ：内核在 `agent_settled` 后 95s 退出（journal `process_exit`），
 * 后台 dispatch 链随之蒸发——run 停在 `member_start`，`member_end`/`run_end`
 * 永远不会落盘，派遣卡就按「还有人在跑」无限转圈。
 * 判据口径：成员进程期间扩展每 45s 写一行 `heartbeat`（只 bump
 * 日志时刻，不进成员行），45s < 120s（Rust open_run 窗口）< 270s——正常
 * 长跑永远不会触到这里。能静默过 270s 的只剩「调度链整个没了」：进程被杀
 * 后心跳与 member_end 都不会落盘，宁可慢一点收口，也不能把还在跑的团队
 * 误判成死的——那是把「进行中」报成「结束」，与抹平失败同罪。
 */
export const RUN_SILENCE_MS = 270_000

/**
 * 运行是否已「僵死」：未收口且日志静默超过阈值 = 调度进程没了。
 * 与 `teamRunsSettled` 分开是有意的：收口是「跑完了」，僵死是「跑不下去了」。
 * 卡片要收口（停转圈），但结局标必须显坏不显好——僵死绝不是「已完成」。
 * `now` 由调用方传入，纯函数可单测；`lastAt` 为 0（旧日志没有时刻）时不判，
 * 缺时间戳不能当成死亡证据。
 */
export function teamRunStalled(run: TeamRunRow, now: number): boolean {
  if (run.closed) return false
  if (!run.lastAt) return false
  return now - run.lastAt > RUN_SILENCE_MS
}
