<script setup lang="ts">
import { t } from '@/i18n'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppButton from '@/components/ui/AppButton.vue'
import { useCtxMenu } from '@/composables/useCtxMenu'
import { focusFirstMenuItem, onMenuKeydown } from '@/composables/useMenuKeys'
import { usePiEventsInjected } from '@/composables/usePiEvents'
import { activityMessage, type ActivityState } from '@/composables/useActivity'
import { statsSegments, type PiUsage } from '@/composables/piEvents'
import { EVENT_KIND_ICON, eventKindLabel, eventDisplayLabel, type PiEventRow } from '@/utils/piEventKind'
import { aggregateTraceUsage, usageArcs } from '@/utils/traceUsage'
import { parseTodoList } from '@/utils/todoList'
import { loadReplay, type ReplayResult } from '@/composables/useReplay'
import { useRunFocus } from '@/composables/useRunFocus'
import {
  buildRunChains, createRunChainStore, runStatusText, runSummary,
  type RunChain,
} from '@/utils/runChain'
import RunGraph from './RunGraph.vue'
import AgentLanes from './AgentLanes.vue'
import type { PiMsg } from '@/composables/usePi'
import type { TeamRunEvent } from '@/composables/useAgentOps'

const props = defineProps<{
  state: ActivityState
  running: boolean
  /** 从 composer 迁来：本会话用量 / 轮次 / 步数。 */
  usage?: PiUsage | null
  turns?: number
  steps?: number
  /**
   * 团队运行日志（ChatView 顶层 useTeamRunFeed 单点轮询下发）：
   * 轨迹树与对话流派遣卡吃同一份，两边收敛速度一致。
   */
  teamEvents?: Record<string, TeamRunEvent[]>
  /** 任一派遣运行未收口（ChatView teamLive）：结论条的口径开关。 */
  teamLive?: boolean
  /** 专家 id → 显示名：智能体账本成员行名三级回查用。 */
  expertNames?: Record<string, string>
  /** 会话作用域：本会话派遣过的 teamId+runId，下发给 AgentLanes 收窄账本。 */
  sessionDispatch?: Array<{ teamId: string; runId: string }>
  /** 本轮消息：任务条从 assistant 定稿回复里抽 markdown 复选框。 */
  messages?: PiMsg[]
}>()

// 与「智能体浏览器」共用会话级缓冲；面板按需渲染，不另建订阅。
const stream = usePiEventsInjected()
const events = computed<PiEventRow[]>(() => stream?.events.value ?? [])
const stats = computed(() => stream?.stats.value ?? { total: 0, calls: 0, turns: 0, exits: 0 })

// 链路图：与消息里的「运行链路」入口共用一个焦点，点入口直接滚到本轮。
// 事件缓冲是定长环形的，图改走增量累加，避免旧行被淘汰时节点消失、整图缩水。
const chainStore = createRunChainStore()
const chains = computed<RunChain[]>(() => buildRunChains(chainStore.sync(events.value)).slice(-12))

/**
 * 旧轮次默认折成一行：12 张全景图平铺会把事件列表挤到 0 高，
 * 而用户多数时候只看最新一轮。展开过的轮次留在集合里，不被新一轮重置。
 */
const openRuns = ref(new Set<string>())
const latestRunId = computed(() => chains.value[chains.value.length - 1]?.runId ?? '')

/**
 * 结论区：终态 + 原因 + 计数。
 * 之前只写「本轮已结束」+ 三个计数，用户读完仍不知道是成功、失败还是被中断；
 * 现在终态与原因都从最新一轮链路取（链路本身由 run_status / 中断标记累加），
 * 没有链路时退回状态机文案，不凭空判断。
 */
const latestChain = computed(() => chains.value[chains.value.length - 1] ?? null)
const verdict = computed<{ tone: string; title: string; reason: string } | null>(() => {
  const c = latestChain.value
  if (!c) return null
  const tools = c.stages.filter((s) => s.kind === 'tool')
  const failed = tools.filter((s) => s.status === 'failed')
  const bad = c.stages.find((s) => s.status === 'failed')
  const badAt = bad ? c.stages.indexOf(bad) + 1 : 0
  const totals = failed.length
    ? t('{0} 次工具，{1} 次失败', [tools.length, failed.length])
    : t('{0} 次工具，无失败', [tools.length])

  /*
   * 结束标记没落进事件流的兜底：链路停在 run，但会话已经收场（completed /
   * failed / interrupted）。改前这里会显示「进行中」，而同一块面板的
   * phase 文案写着「本轮已结束」——同一件事两个答案。收场后必须有终态；
   * 还在跑就返回 null，让状态机文案继续说「正在处理」。
   */
  const ended =
    props.state.phase === 'completed' ||
    props.state.phase === 'failed' ||
    props.state.phase === 'interrupted'
  let tone: string = c.status
  let lost = false
  if (c.status === 'run') {
    if (!ended) return null
    lost = true
    tone =
      props.state.phase === 'failed'
        ? 'failed'
        : props.state.phase === 'interrupted'
          ? 'cancelled'
          : 'ok'
  }

  const title =
    tone === 'ok'
      ? t('本轮完成')
      : tone === 'failed'
        ? t('本轮失败')
        : tone === 'cancelled'
          ? t('本轮已中断')
          : tone === 'blocked'
            ? t('本轮被拦下')
            : t('本轮超时')

  /*
   * 团队口径：
   * 牵头轮 agent_settled 只代表「模型这一轮说完了」，不代表团队跑完了——
   * 成员还在后台逐拍写日志时，结论条不能写「全部正常结束」。派遣卡就在
   * 对话流里实时刷新，结论条把它指过去，口径与 teamLive 同源。
   */
  let reason: string
  if (tone === 'ok' && props.teamLive) {
    tone = 'dispatched'
    reason = t('团队仍在后台执行 · {0}', [totals])
    // 牵头轮落定 ≠ 团队收工。「已派遣」是过去的动作、读作结束；
    // 成员还在逐拍写日志，结论条要报当下处境——「运行中」才不让人误判完成。
    return { tone, title: t('运行中'), reason }
  }
  if (tone === 'ok') {
    reason = lost
      ? t('未收到结束标记，按会话状态判定 · {0}', [totals])
      : failed.length
        ? t('{0}，其余步骤正常结束', [totals])
        : t('{0}，全部正常结束', [totals])
  } else if (tone === 'failed') {
    const why = (bad?.error || bad?.result || '').replace(/\s+/g, ' ').trim().slice(0, 90)
    reason = why
      ? t('{0} · {1}，停在第 {2} 步', [why, totals, badAt])
      : t('{0} 失败，链路在此时停止 · {1}', [bad?.label || bad?.kind || t('某一步'), totals])
    if (lost) reason = t('未收到结束标记，按会话状态判定 · {0}', [reason])
  } else if (tone === 'cancelled') {
    reason = t('由用户中断 · {0}', [totals])
    if (lost) reason = t('未收到结束标记，按会话状态判定 · {0}', [reason])
  } else if (tone === 'blocked') {
    const why = (bad?.error || '').replace(/\s+/g, ' ').trim()
    reason = why
      ? t('{0} · {1}', [why, totals])
      : t('等待审批未通过，后续步骤没有执行 · {0}', [totals])
  } else {
    reason = t('等待审批超时，后续步骤没有执行 · {0}', [totals])
  }
  return { tone, title, reason }
})

/**
 * 轨迹页内分页：步骤（时间线 + 链路图）/ 智能体（主理人
 * 分道 + 团队调度记录）/ 原始事件（排障明细）/ 用量（图表）。
 * 四类东西性质不同，平铺互抢滚动空间；结论与指标常驻顶部，明细按页看。
 */
type ApTab = 'steps' | 'agents' | 'raw' | 'usage'
const apTab = ref<ApTab>('steps')
const AP_TABS = computed<Array<{ key: ApTab; label: string; icon: string }>>(() => [
  { key: 'steps', label: t('步骤'), icon: 'list' },
  { key: 'agents', label: t('智能体'), icon: 'users' },
  { key: 'raw', label: t('原始事件'), icon: 'activity' },
  { key: 'usage', label: t('用量'), icon: 'chart' },
])

function runOpen(c: RunChain): boolean {
  return c.runId === latestRunId.value || openRuns.value.has(c.runId)
}

function toggleRun(id: string) {
  const next = new Set(openRuns.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  openRuns.value = next
}

/**
 * 折叠行摘要：与全图同源（runSummary），标题不另算一套。
 * 末段状态词拆出来放行首点词，句尾不再重复——
 * runSummary 本体不动，这里只把它的最后一段（runStatusText）让位。
 */
function runLine(c: RunChain): string {
  const s = runSummary(c, Date.now())
  const ms = s.duration
  const dur = ms < 1000 ? `${Math.round(ms)}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s` : `${Math.floor(ms / 60_000)}m`
  const body = s.parts.slice(0, -1).join(' → ')
  return body ? `${body} · ${dur}` : dur
}

/** 状态词色调：failed/blocked/timeout 才算坏；主动中断=灰。 */
function rfTone(c: RunChain): 't-ok' | 't-bad' | 't-run' | 't-dim' {
  if (c.status === 'ok') return 't-ok'
  if (c.status === 'run') return 't-run'
  if (c.status === 'cancelled') return 't-dim'
  return 't-bad'
}

/** 主干开关单例归本面板，RunGraph 吃 props.trunkView——每张图各挂一个会各自为政。 */
const trunkView = ref(false)
const { focusRunId, focusSeq } = useRunFocus()

async function scrollToFocus() {
  if (!focusRunId.value) return
  await nextTick()
  const el = document.querySelector(`[data-run-id="${CSS.escape(focusRunId.value)}"]`)
  const box = document.querySelector<HTMLElement>('.activity-panel')
  if (!el || !box) return
  /*
   * 只滚面板自己。坑：scrollIntoView 会连带滚所有可滚祖先——图区有
   * max-height 后也是滚动容器，新轮次一到整图会被它顶上去。
   */
  const top = el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop
  box.scrollTo({ top: Math.max(0, top - 8), behavior: 'smooth' })
}

watch(focusSeq, scrollToFocus)
// 首次点入口时抽屉是刚展开的：ActivityPanel 挂载晚于 focusSeq 变化，
// 所以挂载后补一次定位，否则只会高亮、不滚到那一轮。
onMounted(() => {
  if (focusRunId.value) void scrollToFocus()
})

const listEl = ref<HTMLElement | null>(null)
/** 有新事件时贴底，保证「当前正在做什么」始终可见。 */
const pinned = ref(true)

function onScroll() {
  const el = listEl.value
  if (!el) return
  pinned.value = el.scrollHeight - el.scrollTop - el.clientHeight < 24
}

watch(
  () => events.value.length,
  async () => {
    if (!pinned.value) return
    await nextTick()
    const el = listEl.value
    if (el) el.scrollTop = el.scrollHeight
  },
)

function clock(at: number): string {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** 步长：`at` 来自桥侧 `pi_ts`，配对成功就是真实间隔；不足 1s 不显示（0.3s 只会诱导盯着看）。 */
function stepDur(ms: number): string {
  if (ms < 1000) return ''
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`
  return `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`
}

/**
 * 折叠态行模型：把 `tool_call` 与同工具名的 `tool_result` 顺序配对算出该步耗时。
 * ponytail: 同名并发调用按「后到的调用配最近的返回」折算，行数不精确时右槽只是少显示
 * 一个时长，不会显示假数据；内核若补 call_id，升级路径就是用它配对。
 */
interface StreamRow {
  key: string
  ev: PiEventRow
  dur: string
}

/**
 * 列表行 = 一条事件，或一串连续 `lifecycle` 折成的聚合行（`agg` 装成员）。
 * 内核每轮成对发 message_start/end、agent_start/end、entry_appended，
 * 平铺就是把轨迹面板刷成噪声墙——聚合才是这类事件的正确密度。
 * `ponytail:` 单条成员不聚合（没有「×N」可折），视图按 `quiet` 压暗。
 */
interface ListRow extends StreamRow {
  agg: StreamRow[] | null
}

const rows = computed<ListRow[]>(() => {
  const started = new Map<string, number>()
  const flat: StreamRow[] = events.value.map((ev, i) => {
    let dur = ''
    if (ev.kind === 'tool_call') started.set(ev.title, ev.at)
    else if (ev.kind === 'tool_result') {
      const t0 = started.get(ev.title)
      if (t0 !== undefined) {
        started.delete(ev.title)
        dur = stepDur(ev.at - t0)
      }
    }
    return { key: `${ev.at}-${i}`, ev, dur }
  })

  const out: ListRow[] = []
  let bucket: StreamRow[] = []
  const flush = () => {
    if (!bucket.length) return
    out.push({ ...bucket[0], agg: bucket.length > 1 ? bucket : null })
    bucket = []
  }
  for (const r of flat) {
    if (r.ev.kind === 'lifecycle') bucket.push(r)
    else {
      flush()
      out.push({ ...r, agg: null })
    }
  }
  flush()
  return out
})

/**
 * 事件名小标签：只在主文不是「人话」时补一行 mono。
 * 工具行（`读取 a.ts`）和文本行自己就说清了在做什么，再贴 `tool_call` 是重复噪声；
 * 生命周期与真未识别的事件名是唯一有用的信息，所以留给它们。
 */
function showTypeTag(ev: PiEventRow): boolean {
  return ev.kind === 'lifecycle' || ev.kind === 'other'
}

/** 展开的行（原始 payload 只在这里出现）。 */
const openKeys = ref(new Set<string>())

function toggle(key: string) {
  const next = new Set(openKeys.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  openKeys.value = next
}

/** 面板头部「···」溢出菜单：重放与重算用量这类低频动作不再常驻占位。 */
const headEl = ref<InstanceType<typeof AppButton> | null>(null)
const menuEl = ref<HTMLElement | null>(null)
const { open: menuOpen, style: menuStyle, openAt, close } = useCtxMenu(200)

function openMenu() {
  // ref 挂在 AppButton（组件）上拿到的是实例代理，没有 getBoundingClientRect——
  // openAt 里直接抛错，菜单从未打开过。锚点取真实 DOM。
  const el = headEl.value?.$el instanceof HTMLElement ? headEl.value.$el : null
  if (!el) return
  openAt(el)
  void nextTick(() => focusFirstMenuItem(menuEl.value))
}

/** A4 重放状态：加载中的旋钮、结果摘要与重建出的消息列表。 */
const replaying = ref(false)
const replayNote = ref('')
const replayError = ref(false)
const replayMessages = ref<PiMsg[]>([])

async function onReplay() {
  if (replaying.value) return
  replaying.value = true
  replayError.value = false
  close()
  try {
    const res: ReplayResult = await loadReplay()
    replayMessages.value = res.messages
    if (res.error) {
      replayError.value = true
      replayNote.value = res.error
    } else {
      replayNote.value = t('已从 journal 重建 {0} 条消息（共 {1} 条事件）', [res.messages.length, res.eventCount])
    }
  } finally {
    replaying.value = false
  }
}

/**
 * 用量：
 * 旧实现读 `governance_usage`——journal 跨会话追加，聚合出来是本机历史总量，
 * 和「当前请求轨迹」说的不是同一件事。现在与步骤/事件两页同源：
 * 只吃轨迹事件流里 assistant 定稿的 usage 报告，按模型聚合。
 * 不再有「重新统计」动作——数据随事件实时到位，无需手动重算。
 */
const traceUsage = computed(() => aggregateTraceUsage(events.value))
const usageArcsList = computed(() => usageArcs(traceUsage.value.entries))

/**
 * donut 单弧路径（角度制，12 点顺时针）。
 * 整环（单模型 100%）必须特判：SVG 弧的起终点重合时什么都不画，
 * 所以用两段半圆弧拼圆。相邻弧统一 butt 线帽——round 会让小份额弧
 * 的圆头压进邻居的弧段，叠色看起来像画错了比例。
 */
function arcPath(a: { start: number; end: number; share: number }): string {
  const r = 42
  if (a.share >= 0.999) {
    return `M 50 ${50 - r} A ${r} ${r} 0 1 1 50 ${50 + r} A ${r} ${r} 0 1 1 50 ${50 - r}`
  }
  const pt = (deg: number) => {
    const rad = ((deg - 90) * Math.PI) / 180
    return `${(50 + r * Math.cos(rad)).toFixed(2)} ${(50 + r * Math.sin(rad)).toFixed(2)}`
  }
  const large = a.end - a.start > 180 ? 1 : 0
  return `M ${pt(a.start)} A ${r} ${r} 0 ${large} 1 ${pt(a.end)}`
}

function fmtTokens(n: number): string {
  return n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}
function fmtCost(n: number): string {
  return n > 0 ? `$${n.toFixed(n >= 1 ? 2 : 4)}` : '$0'
}
/** 构成条段宽（百分比字符串）：总量为 0 时归零宽，不画假比例。 */
function compPct(part: number): string {
  const t0 = traceUsage.value.totalTokens
  return t0 > 0 ? `${((part / t0) * 100).toFixed(2)}%` : '0%'
}

/* ── 从 composer 迁来：本会话统计 ── */

/**
 * dsh 式统计段：轮次/步数 + token + 缓存命中 + 费用，缺数据的段不出现。
 * 两处口径对齐：
 * - 步数：消息行没有工具 chip 时（历史会话/回放）为 0，但事件流里明明有调用，
 * 用事件调用数兜底，避免「图上 5 个工具、头部 0 步」。
 * - token：`usage.last` 可能上报全 0（provider 不回 usage），这时整段不画——
 * 「用量」页同源聚合事件流，两个 0 并排放只会互相打脸。
 */
const segments = computed(() => {
  const u = props.usage ?? null
  const real = u && u.input + u.output + u.cacheRead + u.cacheWrite > 0 ? u : null
  // 轮次同样兜底：live 时消息折算可能尚未落 turn，事件流已有 1 轮 →
  // 上下文写「0 轮 · 7 步」、统计条写「1 轮次」的同屏打脸。
  return statsSegments(
    {
      turns: Math.max(props.turns ?? 0, stats.value.turns),
      steps: Math.max(props.steps ?? 0, stats.value.calls),
    },
    real,
  )
})

/**
 * 指标文本：segments 已做过口径对账（轮/步取消息折算与事件流的较大值），
 * 缺数据的段整段不出现；全文挂在 title 上，窄栏截断也能看到。
 * 坑：同一件事的两种口径（原始计数 vs 对账值）不许同屏并排，会互相打脸。
 */
const metaLine = computed(() => {
  const parts = segments.value.slice()
  if (stats.value.exits > 0) parts.push(t('{0} 次异常退出', [stats.value.exits]))
  return parts.join(' · ')
})

/*
 * 代码库索引状态不放轨迹面板——索引是项目资产的生命周期，不是本次请求
 * 的轨迹，常驻顶部会挤掉结论。动作在项目工作台「项目配置」页（CodebaseIndexCard）。
 */

/* ── 本轮任务清单（原工作流页签升格，right-rail 板 ②）── */

/**
 * 任务来自 Pi 回复里的 markdown 复选框（`- [x]` / `- [ ]`），内核没有独立
 * todo 协议——勾选只活在视图层，不回写。
 */
const tasks = computed(() => parseTodoList(props.messages ?? []))

/** 文本 → 已勾选：初始取 Pi 的勾选；用户改动只覆盖同名条目。 */
const taskChecked = ref<Record<string, boolean>>({})
const taskDirty = ref(new Set<string>())

watch(
  tasks,
  (list) => {
    const next: Record<string, boolean> = {}
    for (const tk of list) {
      next[tk.text] = taskDirty.value.has(tk.text) ? taskChecked.value[tk.text] : tk.done
    }
    taskChecked.value = next
  },
  { immediate: true },
)

const taskDoneCount = computed(() => tasks.value.filter((tk) => taskChecked.value[tk.text]).length)
const taskStripOpen = ref(false)

function toggleTask(tk: (typeof tasks.value)[number]) {
  taskDirty.value.add(tk.text)
  taskChecked.value = { ...taskChecked.value, [tk.text]: !taskChecked.value[tk.text] }
}

function resetTasks() {
  taskDirty.value = new Set()
  taskChecked.value = Object.fromEntries(tasks.value.map((tk) => [tk.text, tk.done]))
}
</script>

<template>
  <div class="activity-panel">
    <!--
      摘要区两行：一行结论 + 一行 inline 指标，每个数字只出现一次。
      事件数归「原始事件」页签的计数徽标，不在头部重复；溢出菜单挂结论条右端。
    -->
    <div class="verdict-strip" :class="verdict ? `v-${verdict.tone}` : `p-${props.state.phase}`">
      <span class="dot" />
      <strong>{{ verdict ? verdict.title : activityMessage(props.state) }}</strong>
      <span v-if="verdict" class="vs-reason">{{ verdict.reason }}</span>
      <span v-if="props.state.tool" class="meta-chip">{{ props.state.tool }}</span>
      <span v-if="props.state.skill" class="meta-chip">{{ props.state.skill }}</span>
      <AppButton
        ref="headEl"
        variant="icon"
        class="panel-menu-btn"
        :title="t('更多操作')"
        :aria-label="t('更多操作')"
        aria-haspopup="menu"
        :aria-expanded="menuOpen"
        @click.stop="openMenu"
      >
        <AppIcon name="more-horizontal" :size="14" />
      </AppButton>
    </div>

    <!-- 任务条：结论条下方的可折叠本轮清单；无清单整条不占高度（零成本回退）。 -->
    <div v-if="tasks.length" class="task-strip">
      <div class="task-strip-head">
        <button
          type="button"
          class="ts-head-btn"
          :aria-expanded="taskStripOpen"
          @click="taskStripOpen = !taskStripOpen"
        >
          <AppIcon name="chevron-right" :size="11" class="ts-caret" :class="{ open: taskStripOpen }" />
          <span>{{ t('本轮任务清单') }}</span>
          <span class="cnt">{{ taskDoneCount }}/{{ tasks.length }}</span>
        </button>
        <AppButton
          v-if="taskDirty.size"
          variant="icon"
          class="ts-reset"
          :title="t('还原 Pi 的勾选结果')"
          :aria-label="t('还原 Pi 的勾选结果')"
          @click="resetTasks"
        >
          <AppIcon name="refresh" :size="12" />
        </AppButton>
      </div>
      <div v-show="taskStripOpen" class="task-rows">
        <div
          v-for="task in tasks"
          :key="task.id"
          class="task-row"
          :class="{ done: !!taskChecked[task.text] }"
          @click="toggleTask(task)"
        >
          <span class="box">
            <AppIcon v-if="taskChecked[task.text]" name="check" :size="9" />
          </span>
          <span :class="{ live: props.running && !taskChecked[task.text] }">{{ task.text }}</span>
        </div>
      </div>
    </div>

    <!-- 页签带：步骤 / 智能体 / 原始事件 / 用量；指标文本与主干开关收进右缘。 -->
    <div class="ap-tabs" role="tablist" :aria-label="t('轨迹视图')">
      <AppButton
        v-for="tb in AP_TABS"
        :key="tb.key"
        variant="secondary"
        class="ap-tab"
        :class="{ on: apTab === tb.key }"
        role="tab"
        :aria-selected="apTab === tb.key"
        @click="apTab = tb.key"
      >
        <AppIcon :name="tb.icon" :size="12" />
        <span>{{ tb.label }}</span>
        <i v-if="tb.key === 'raw' && events.length" class="ap-count">{{ events.length }}</i>
      </AppButton>
      <span class="ap-tab-right">
        <button
          v-if="chains.length"
          class="ap-tab-trunk"
          type="button"
          :aria-pressed="trunkView"
          @click="trunkView = !trunkView"
        >
          {{ trunkView ? t('看全部') : t('只看主干') }}
        </button>
        <span v-if="metaLine" class="ap-tab-metrics" :title="metaLine">{{ metaLine }}</span>
      </span>
    </div>

    <!-- ── 步骤：运行链路树── -->
    <div v-show="apTab === 'steps'" class="ap-pane">
      <!-- 运行链路全景：最新一轮展开；旧轮次默认一行摘要，点开再铺图。 -->
      <div v-if="chains.length" class="run-graphs">
        <template v-for="(c, i) in chains" :key="c.runId">
          <RunGraph
            v-if="runOpen(c)"
            :chain="c"
            :events="teamEvents"
            :trunk-view="trunkView"
            :turn="i + 1"
            :data-run-id="c.runId"
            :class="{ 'is-focused': c.runId === focusRunId }"
          />
          <button
            v-else
            type="button"
            class="run-fold"
            :class="{ 'is-focused': c.runId === focusRunId }"
            :data-run-id="c.runId"
            :aria-expanded="false"
            :title="c.prompt"
            @click="toggleRun(c.runId)"
          >
            <span class="rf-turn">{{ t('第 {0} 轮', [i + 1]) }}</span>
            <span class="rf-status st" :class="rfTone(c)">{{ runStatusText(c.status) }}</span>
            <span class="rf-line">{{ runLine(c) }}</span>
            <AppIcon name="chevron-right" :size="11" class="rf-caret" />
          </button>
        </template>
      </div>
      <p v-else class="pane-empty">
        {{ events.length
          ? t('还没有运行链路。发起一次请求后，这里会长出节点图。')
          : t('尚无步骤。发起一轮对话后，每一步会在这里逐个亮起。') }}
      </p>
    </div>

    <!-- ── 智能体：一次运行一行总账，展开看成员明细。
         行模型/折叠/计账吃 teamRunLog 共享函数，与对话流派遣卡同一口径。── -->
    <div v-show="apTab === 'agents'" class="ap-pane">
      <AgentLanes :team-events="props.teamEvents" :expert-names="props.expertNames" :session-dispatch="props.sessionDispatch" />
    </div>

    <!-- ── 原始事件：排障明细，独立一页。 ── -->
    <div v-show="apTab === 'raw'" class="ap-pane">
      <div v-if="events.length" ref="listEl" class="event-list" @scroll="onScroll">
        <!--
          两条分支共用同一套行解剖（event-head / ic / main / slot / caret）：
          聚合行只是把「一步」换成「N 步」，样式与展开逻辑不该重抄一遍。
        -->
        <template v-for="r in rows" :key="r.key">
          <div v-if="r.agg" class="event-item evt-agg" :class="{ open: openKeys.has(r.key) }">
            <AppButton variant="menu-item" class="event-head" :aria-expanded="openKeys.has(r.key)" @click="toggle(r.key)">
              <span class="event-ic">
                <AppIcon name="clock" :size="13" />
              </span>
              <span class="event-main">
                <span class="event-name"><span class="evt-text">{{ t('系统事件 ×{0}', [r.agg.length]) }}</span></span>
              </span>
              <span class="event-slot">
                <span class="event-time">{{ clock(r.ev.at) }}</span>
                <AppIcon name="chevron-right" :size="11" class="event-caret" />
              </span>
            </AppButton>
            <div v-if="openKeys.has(r.key)" class="evt-agg-body">
              <p v-for="it in r.agg" :key="it.key" class="evt-agg-row">
                <span class="evt-agg-name">{{ eventDisplayLabel(it.ev) }}</span>
                <span v-if="it.ev.type" class="evt-type-tag">{{ it.ev.type }}</span>
                <span class="event-time">{{ clock(it.ev.at) }}</span>
              </p>
            </div>
          </div>

          <div v-else class="event-item" :class="{ open: openKeys.has(r.key), quiet: r.ev.kind === 'lifecycle' }">
            <AppButton variant="menu-item" class="event-head" :aria-expanded="openKeys.has(r.key)" @click="toggle(r.key)">
              <span class="event-ic">
                <AppIcon :name="EVENT_KIND_ICON[r.ev.kind]" :size="13" />
              </span>
              <span class="event-main">
                <span class="event-name">
                  <span class="evt-text">{{ eventDisplayLabel(r.ev) }}</span>
                  <span v-if="showTypeTag(r.ev)" class="evt-type-tag">{{ r.ev.type }}</span>
                </span>
                <span v-if="r.ev.result" class="event-desc">{{ r.ev.result }}</span>
              </span>
              <span class="event-slot">
                <span v-if="r.dur" class="event-dur">{{ r.dur }}</span>
                <span class="event-time">{{ clock(r.ev.at) }}</span>
                <AppIcon name="chevron-right" :size="11" class="event-caret" />
              </span>
            </AppButton>
            <div v-if="openKeys.has(r.key)" class="event-body">
              <p class="event-meta">
                <span class="event-kind">{{ eventKindLabel(r.ev.kind) }}</span>
                <span v-if="r.ev.type" class="event-type">{{ r.ev.type }}</span>
                <span v-if="r.ev.fieldsCount">{{ t('{0} 字段', [r.ev.fieldsCount]) }}</span>
              </p>
              <pre v-if="r.ev.payload" class="event-payload">{{ r.ev.payload }}</pre>
              <p v-else class="usage-empty">{{ t('这条是面板本地记的笔记，内核没有原始记录。') }}</p>
            </div>
          </div>
        </template>
      </div>
      <p v-else class="pane-empty">{{ t('尚无事件。发起一轮对话后，内核事件会在这里按时间排列。') }}</p>
    </div>

    <!-- 用量：当前会话的 donut 份额环 + token 构成条 + 逐模型图例。 -->
    <div v-show="apTab === 'usage'" class="ap-pane">
      <template v-if="traceUsage.entries.length">
        <div class="usage-chart">
          <svg class="uc-donut" viewBox="0 0 100 100" role="img" :aria-label="t('按模型 token 份额')">
            <circle class="uc-track" cx="50" cy="50" r="42" />
            <path
              v-for="(a, i) in usageArcsList"
              :key="a.key"
              class="uc-arc"
              :class="`uc-h${i % 6}`"
              :d="arcPath(a)"
              fill="none"
              stroke-width="14"
            />
            <text class="uc-center-num" x="50" y="47" text-anchor="middle">{{ fmtTokens(traceUsage.totalTokens) }}</text>
            <text class="uc-center-cap" x="50" y="60" text-anchor="middle">{{ t('tokens') }}</text>
          </svg>
          <div class="uc-side">
            <p class="uc-cost">
              <b>{{ fmtCost(traceUsage.totalCost) }}</b>
              <span>{{ t('{0} 次调用', [traceUsage.totalCalls]) }}</span>
            </p>
            <!-- token 构成条：输入 / 输出 / 缓存三段，让「钱花在哪一类 token」一眼可读 -->
            <div class="uc-comp" role="img" :aria-label="t('token 构成')">
              <i class="cc-in" :style="{ '--cc-in': compPct(traceUsage.totalInput) }" />
              <i class="cc-out" :style="{ '--cc-out': compPct(traceUsage.totalOutput) }" />
              <i class="cc-cache" :style="{ '--cc-cache': compPct(traceUsage.totalCache) }" />
            </div>
            <p class="uc-comp-legend">
              <span><i class="sw sw-in" />{{ t('输入 {0}', [fmtTokens(traceUsage.totalInput)]) }}</span>
              <span><i class="sw sw-out" />{{ t('输出 {0}', [fmtTokens(traceUsage.totalOutput)]) }}</span>
              <span><i class="sw sw-cache" />{{ t('缓存 {0}', [fmtTokens(traceUsage.totalCache)]) }}</span>
            </p>
          </div>
        </div>
        <ul class="uc-legend">
          <li v-for="(e, i) in traceUsage.entries" :key="e.key" class="ul-row" :title="`${e.provider}/${e.model}`">
            <i class="ul-dot" :class="`uc-h${i % 6}`" />
            <span class="ul-name">{{ e.model }}</span>
            <span class="ul-bar"><i :class="`uc-h${i % 6}`" :style="{ '--ul-pct': `${Math.max(e.pct, 2)}%` }" /></span>
            <span class="ul-num">{{ fmtTokens(e.tokens) }}<i>{{ e.pct }}%</i><u>{{ e.calls }}×</u></span>
          </li>
        </ul>
      </template>
      <p v-else class="pane-empty">{{ t('本会话还没有模型用量数据。发起一轮对话后，用量图会在这里生成。') }}</p>
    </div>

    <!--
      A4 崩溃重放：journal 落盘了完整事件流，内核崩掉后仍能从盘上重建转写。
      与实时通道共用同一套折算逻辑（applyEvent），重放结果不会与实况分叉。
      入口在面板头部「···」菜单，结果就地显示。
    -->
    <div v-if="replayNote || replayMessages.length" class="replay-zone">
      <p v-if="replayNote" class="replay-note" :class="{ err: replayError }">{{ replayNote }}</p>
      <div v-if="replayMessages.length" class="replay-list">
        <p v-for="m in replayMessages" :key="m.id" class="replay-msg">
          <b>{{ m.tool ? `tool:${m.tool}` : m.role }}</b>
          <span>{{ m.text.slice(0, 160) || t('（无正文）') }}</span>
        </p>
      </div>
    </div>

    <Teleport to="body">
      <div v-if="menuOpen" ref="menuEl" class="ctx-menu" :style="menuStyle" role="menu" @keydown="onMenuKeydown">
        <AppButton
          variant="menu-item"
          class="ctx-menu-item"
          role="menuitem"
          @click="onReplay"
        >
          <AppIcon name="history" :size="15" />
          <span>{{ replaying ? t('重放中…') : t('从 journal 重放会话') }}</span>
        </AppButton>
      </div>
    </Teleport>
  </div>
</template>

<style src="./ActivityPanel.css" scoped></style>
<style src="@/components/ui/ContextMenu.css" scoped></style>
