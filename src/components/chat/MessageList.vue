<script setup lang="ts">
import { t } from '@/i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { marked } from 'marked'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppButton from '@/components/ui/AppButton.vue'
import AppInput from '@/components/ui/AppInput.vue'
import AppTextarea from '@/components/ui/AppTextarea.vue'
import QuoteChip from './QuoteChip.vue'
import ArtifactCard from './ArtifactCard.vue'
import CollapsibleRow from './CollapsibleRow.vue'
import MessageAttachments from './MessageAttachments.vue'
import TeamDispatchCard from './TeamDispatchCard.vue'
import { groupTeamRuns } from '@/utils/teamRunLog'
import type { TeamRunEvent } from '@/composables/useAgentOps'
import type { Artifact } from '@/composables/useArtifacts'
import { useArtifactRail } from '@/composables/useArtifactRail'
import { traceOpen } from '@/composables/useChatSession'
import { fmtCost, type PiUsage } from '@/composables/piEvents'
import { changeDelta, diffLines, fileName, type PiFileChange } from '@/utils/fileChanges'
import { fmtClock } from '@/utils/timeAgo'
import {
  clipLines,
  firstLine,
  latestLine,
  relativizeToCwd,
  splitExitCode,
  summarizeToolCall,
  toolArgsBlocks,
  toolRowState,
  type ToolRowSummary,
} from '@/utils/toolSummary'

const props = defineProps<{
  messages: any[]
  streaming: boolean
  /** 本轮由用户点「中断」收场（ChatView 在 abort 成功后置位，下轮流式清零）。 */
  interrupted?: boolean
  /** 编辑重开/刷新末条的回滚+重发在途——锁住所有重开入口，防双击并发。 */
  resending?: boolean
  artifacts: Record<string, Artifact[]>
  root: string
  /**
   * 团队运行日志（ChatView 顶层 useTeamRunFeed 单点轮询下发）：
   * key = teamId，value = 该团队的原始 jsonl 事件行。卡片不自己轮询——
   * 一张卡一条轮询 = 同屏多派遣时 N 倍请求与 N 份收敛速度。
   */
  teamEvents?: Record<string, TeamRunEvent[]>
  /** 专家 id → 显示名（ChatView 的 expertNames 映射）：派遣卡给 queued 成员
   * 补显示名用，裸键名（research-senior-writer）不上屏。 */
  expertNames?: Record<string, string>
  /** 任一派遣运行未收口 = 团队还在后台跑。牵头轮落定不等于任务收口——
   * 末尾轮的收口头在这期间不许转绿「已完成」。 */
  teamLive?: boolean
}>()

const emit = defineEmits<{
  rewind: [msg: { id: string; turnSeq?: number; text: string }]
  'edit-resend': [payload: { id: string; text: string }]
  regen: [msg: any]
  'plan-execute': [msg: any]
  'plan-revise': [msg: any]
  'quote-add': [payload: { text: string; note?: string; source?: string; kind?: 'text' | 'widget' }]
  /** 当前视口所在的 user 提问 id（滚动折算，刻度条的高亮源）。 */
  'active-prompt': [id: string | null]
}>()

/**
 * 「编辑后重开」的就地编辑态：消息 id → 编辑中文本。
 * null = 没有在编辑的行。同一时刻只允许一行在编（两处开着编辑框就是状态灾难）；
 * 提交/取消都由 ChatView 落定，这里只管形态——呈现层不碰 rewindTurn。
 */
const editingId = ref<string | null>(null)
const editingText = ref('')

function startEdit(m: any) {
  // 没有 checkpoint turn（无法 fork）就不进编辑态；回滚在途由按钮 disabled 挡住。
  if (!m.turnSeq) return
  editingId.value = m.id
  editingText.value = typeof m.text === 'string' ? m.text : ''
}

function cancelEdit() {
  editingId.value = null
  editingText.value = ''
}

function commitEdit(m: any) {
  const text = editingText.value
  // 与 composer 同一条合法性：「只发引用/附件」时正文可以是空的，编辑也一样。
  if (!text.trim() && !m.attachments?.length && !m.quotes?.length) return
  editingId.value = null
  emit('edit-resend', { id: m.id, text })
}

/** Enter 提交、Shift+Enter 换行——与 composer 同一套键盘语义；IME 合成中不触发。 */
function onEditEnter(e: KeyboardEvent, m: any) {
  if (e.shiftKey) return
  if (e.isComposing || (e as KeyboardEvent & { keyCode?: number }).keyCode === 229) return
  e.preventDefault()
  commitEdit(m)
}

// 开档栈住在右栏状态层（会话级单例）：卡片点开 = 右栏文件段落档。
const { activeArtifact: open, openArtifact } = useArtifactRail()

/** 点卡 = 开档并拉起右栏——抽屉收着时预览不可见，开了才算「打开」。 */
function onArtifactOpen(a: Artifact) {
  openArtifact(a)
  traceOpen.value = true
}
/** 已展开 diff 的文件改动 id（同一个 turn 里多个文件可同时展开）。 */
const openFiles = ref(new Set<string>())

/**
 * 选区引用浮层：在 assistant 正文里选中文字后浮出「添加到对话」+ 批注框。
 * rect 用视口坐标（fixed 定位），滚动/再次选择即收起——浮层跟着选区走，
 * 选区没了浮层还挂着就是幽灵按钮。
 */
const selPop = ref<{
  text: string
  note: string
  source: string
  top: number
  left: number
} | null>(null)
const selNote = ref('')
/** 浮层根节点：document 级 mousedown 用它区分「点浮层」与「点外面」。 */
const selPopEl = ref<HTMLElement | null>(null)

function closeSelPop() {
  selPop.value = null
  selNote.value = ''
}

/** 点浮层外面即收起（浮层内点击——批注框、按钮——不打断）。 */
function onDocMouseDown(e: MouseEvent) {
  if (!selPop.value) return
  if (selPopEl.value?.contains(e.target as Node)) return
  closeSelPop()
}

/** 纯视口坐标（fixed）：样式几何归 MessageList.css，这里只给定位数值。 */
const selPopStyle = computed(() => {
  const p = selPop.value
  return p ? { top: `${p.top}px`, left: `${p.left}px` } : {}
})

/**
 * 选区落在哪条 assistant 消息上就引用哪条：从 anchorNode 向上找 `.msg-row.assistant`，
 * 用户行/系统行的选区不弹（引用自己的话没有意义，对齐 WorkBuddy 只引用回复）。
 * source 存该行首 24 字，供托盘悬停提示「来自哪条回复」。
 */
function onMouseUp() {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return closeSelPop()
  const range = sel.getRangeAt(0)
  const container = range.commonAncestorContainer
  const el = container.nodeType === Node.ELEMENT_NODE
    ? (container as Element)
    : container.parentElement
  const row = el?.closest?.('.msg-row.assistant') as HTMLElement | null
  if (!row) return closeSelPop()
  const text = sel.toString()
  if (!text.trim()) return closeSelPop()
  const box = range.getBoundingClientRect()
  if (!box.width && !box.height) return closeSelPop()
  const md = row.querySelector('.md')
  const source = (md?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 24)
  // 浮层宽约 260、高约 96：贴着选区下沿，越界就翻到上沿并夹进视口。
  const POP_W = 260
  const POP_H = 96
  const left = Math.min(Math.max(8, box.left), window.innerWidth - POP_W - 8)
  const below = box.bottom + 8
  const top = below + POP_H > window.innerHeight ? Math.max(8, box.top - POP_H - 8) : below
  selPop.value = { text, note: '', source, top, left }
}

/** 确认添加：批注取输入框当前值，空批注不传字段（与 ChatView.onQuoteAdd 同约定）。 */
function commitQuote() {
  if (!selPop.value) return
  const note = selNote.value.trim()
  emit('quote-add', {
    text: selPop.value.text,
    ...(note ? { note } : {}),
    ...(selPop.value.source ? { source: selPop.value.source } : {}),
  })
  // 添加后清选区，否则同一段文字还高亮着、浮层又弹一次。
  window.getSelection()?.removeAllRanges()
  closeSelPop()
}

/** 产物卡/预览层的「添加到对话」——引用产物绝对路径，source 带文件名。 */
function onArtifactQuote(a: Artifact) {
  emit('quote-add', { text: a.path, kind: 'widget', source: a.name })
}

function toggleFile(id: string) {
  const next = new Set(openFiles.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  openFiles.value = next
}

/**
 * 首字未到之前的等待态：已发出、内核还没回任何内容。
 * 没有它，用户发完消息看到的就是「一条孤零零的提问 + 什么都没有」，
 * 无从判断是模型在想、还是根本没送出去。
 */
const waiting = computed(() => {
  if (!props.streaming) return false
  const last = props.messages[props.messages.length - 1]
  // 文件改动进行中（工具执行期）不算「等模型」：改动块本身就是进度。
  return !(last && last.role === 'assistant' && (last.text || last.fileChanges?.length))
})

/**
 * 空块判定：assistant 消息没有任何可展示内容（无思考/文本/工具名/文件改动/
 * 计划/附件/用量/产物）就不并进 turn——journal 回放和流式折算都可能产生
 * 这种空壳，逐块渲染会一片空头像。
 */
function isEmptyRow(m: any): boolean {
  if (m.role !== 'assistant') return false
  // 正文只 trim 后判空：流式折算 / 回放常产出纯空白的 assistant 壳消息，
  // 不 trim 就会漏过、渲染成一个个空蓝圈。
  const text = typeof m.text === 'string' ? m.text.trim() : ''
  return (
    !text &&
    !m.reasoning &&
    !m.tool &&
    !m.plan &&
    !m.usage &&
    !m.fileChanges?.length &&
    !m.attachments?.length &&
    !(props.artifacts?.[m.id] ?? []).length
  )
}

interface Turn {
  kind: 'turn'
  key: string
  /** 按到达顺序渲染的分段（思考 / 正文 / 工具行）。 */
  msgs: any[]
  fileChanges: PiFileChange[]
  usage: PiUsage | null
  plan: { msg: any } | null
  attachments: any[]
  artifacts: Artifact[]
  /** 本轮末尾在等模型（waitCont 并入 turn：同一次回复不重复挂头像）。 */
  wait: boolean
  /**
   * 本轮仍在跑（内核未落定）。dsh 的行状态来自 block 是否 done，Pi 侧
   * 折算层不给 chip 打标记，就用「流式中 + 本轮是最后一行」判定 running。
   */
  live: boolean
  /**
   * 本轮以「用户中断」收场（dsh 中断后给 running root 合成落定的那一步）：
   * 收据位显「已中断」，告诉用户这段回复是被叫停的、可能不完整。
   */
  stopped: boolean
  /**
   * 本轮已落定但派出的团队还没收口——收口头显「团队执行中」不显
   * 「已完成」。判据来自父层 teamLive（ChatView 按日志算，含僵死豁免），
   * 这里只挂到末尾轮：更早的轮次对应的派遣必然已收口。
   */
  teamWaiting: boolean
  /** 本轮正文（聚合好的纯文本，turn 尾部「复制」直接用，不再每渲染扫一遍 msgs）。 */
  text: string
}
interface UserRow {
  kind: 'user'
  key: string
  msg: any
}
interface SystemRow {
  kind: 'system'
  key: string
  msg: any
  /** notice 语义档（`sysNotice`）：决定图标与 tinted 底色。 */
  tone: SysTone
  icon: string
  /** 长文本：默认 2 行 clamp，给「展开」按钮。 */
  long: boolean
}
type Row = Turn | UserRow | SystemRow

/*
 * ── 系统文本 → notice 行（P0-2）────────────────────────────────────────
 * 内核/桥的系统消息是裸句子（「模型请求失败：…rate limit…」「自动重试中（第 3 次，8s 后）…」），
 * 原先渲染成中栏一段无归属的灰字，和一条普通提示长得一模一样。这里按语义分档：
 * 重试进度＝进行中（中性），失败/错误＝danger，未解析/无法/注意＝warn，其余＝中性。
 * `ponytail:` 判定依赖现有文案（src/composables/piEvents.ts 的三条前缀），匹配不上
 * 落中性档；升级路径是折算层直接给结构化 tone 字段而不是靠正则读句子。
 */
type SysTone = 'muted' | 'warn' | 'error'

/** 超过这个长度默认折两行，避免一条限流报错占满中栏。 */
const SYS_CLAMP_LEN = 160

function sysNotice(text: string): { tone: SysTone; icon: string } {
  if (/自动重试中|重试中/.test(text)) return { tone: 'muted', icon: 'refresh' } // i18n-ignore: backend message pattern
  // 超时是「这一轮被掐断」，和失败同级；落中性档会让同一版式里的四种状态看起来只有三种。
  if (/失败|错误|未响应|中断|超时/.test(text)) return { tone: 'error', icon: 'alert-triangle' } // i18n-ignore: backend message pattern
  if (/未解析|无法|注意/.test(text)) return { tone: 'warn', icon: 'alert-triangle' } // i18n-ignore: backend message pattern
  return { tone: 'muted', icon: 'info' }
}

/** 已展开的长 notice 行 key。 */
const openSys = ref(new Set<string>())

function toggleSys(key: string) {
  const next = new Set(openSys.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  openSys.value = next
}

/**
 * turn 聚合渲染（对齐 dsh：一轮回复 = 一个块）。
 * 数据层把一轮拆成 思考/正文/工具 chip/文件改动 多条消息（那是折算与
 * 流式性能的需要），这里按「连续 assistant」并回一个 turn：一个头像、
 * 一个 body，段内按到达顺序排 Think 折叠行 → 正文 → 工具行，
 * 文件改动 / 计划卡 / 附件 / 产物 / 用量统一收到 turn 尾部。
 * 用户与系统消息保持独立行。
 */
const rows = computed<Row[]>(() => {
  const out: Row[] = []
  let cur: Turn | null = null
  const seenChange = new Set<string>()
  // 派遣卡落定后的同轮噪声判据：收据即终点。模型在工具调用后写的思考/正文
  // （「团队已派出，运行 #xxx 已在后台启动。」这类）整段丢弃——存量 journal
  // 的回放照样有，指令管不住历史数据。用量/文件改动是事实账目，不在丢弃范围。
  let postDispatch = false

  for (const m of props.messages) {
    if (m.role === 'system') {
      const text = typeof m.text === 'string' ? m.text : ''
      const note = sysNotice(text)
      cur = null
      postDispatch = false
      out.push({ kind: 'system', key: m.id, msg: m, tone: note.tone, icon: note.icon, long: text.length > SYS_CLAMP_LEN })
      continue
    }
    if (m.role !== 'assistant') {
      cur = null
      postDispatch = false
      out.push({ kind: 'user', key: m.id, msg: m })
      continue
    }
    if (isEmptyRow(m)) continue
    if (
      postDispatch &&
      !m.tool &&
      !m.plan &&
      !m.fileChanges?.length &&
      !m.attachments?.length
    ) {
      // 内核把本轮用量记在**最后一条** assistant 消息上——正是被丢的回声行。
      // 账目吸进 turn 再丢行，用量收据不因静音而消失。
      if (m.usage && cur && !cur.usage) cur.usage = m.usage
      continue
    }
    if (!cur) {
      cur = {
        kind: 'turn',
        key: m.id,
        msgs: [],
        fileChanges: [],
        usage: null,
        plan: null,
        attachments: [],
        artifacts: [],
        wait: false,
        live: false,
        stopped: false,
        teamWaiting: false,
        text: '',
      }
      out.push(cur)
    }
    cur.msgs.push(m)
    if (isDispatchCard(m)) postDispatch = true
    // turn 正文只收「回复文本」：工具 chip 的参数/结果与计划卡都不属于回复内容。
    if (!m.tool && !m.plan && typeof m.text === 'string' && m.text) {
      cur.text = cur.text ? `${cur.text}\n\n${m.text}` : m.text
    }
    for (const c of m.fileChanges ?? []) {
      if (seenChange.has(c.id)) continue
      seenChange.add(c.id)
      cur.fileChanges.push(c)
    }
    if (m.usage) cur.usage = m.usage
    if (m.plan && !cur.plan) cur.plan = { msg: m }
    cur.attachments.push(...(m.attachments ?? []))
    cur.artifacts.push(...(props.artifacts?.[m.id] ?? []))
  }
  if (waiting.value && cur) cur.wait = true
  // dsh 的 TurnStatus 挂在 running 的最后一个 turn 尾部，工具执行期同样在；
  // live 就是这个「本轮未落定」标记（只有末尾 turn 可能是 live）。
  if (cur && props.streaming) cur.live = true
  // 中断回执：abort 成功时 streaming 已经落定为 false，所以判据只能是
  // 「末尾那一轮 + 用户点过中断」（写法照 live，中断只可能发生在末尾轮上）。
  if (cur && props.interrupted) cur.stopped = true
  // 团队还在后台跑 = 末尾轮的任务没收口（写法同上，只有末尾轮可能等）。
  // 与 live 分开是有意的：live 是「内核这轮没落定」，teamWaiting 是「轮落了、
  // 派遣没落」——前者流式态自己会翻，后者要靠父层日志判据喂。
  if (cur && !cur.live && props.teamLive) cur.teamWaiting = true
  return out
})

/** 没有 assistant turn 可并时，等待线才自己占一行（= 旧 waitCont 的反面）。 */
const waitStandalone = computed(
  () => waiting.value && !(rows.value.length && rows.value[rows.value.length - 1].kind === 'turn'),
)

/**
 * Think 行的摘要选择（dsh `ReasoningRow`：`summary = running ? latestLine : firstLine`）。
 * 流式中的末尾消息显最新一行——首行早滚过去了；落定后固定显首行，
 * 摘要才不会再随每帧重渲染跳动。latestLine 抽到 toolSummary 与步骤聚合行共用。
 */
function thinkSummary(row: Turn, m: any): string {
  return row.live && m === row.msgs[row.msgs.length - 1]
    ? latestLine(m.reasoning)
    : firstLine(m.reasoning ?? '')
}

/**
 * turn 操作行的时钟（dsh `MessageIconActions` 的 clock 位）：取本轮最后一条
 * 带 ts 的消息。journal 回放的消息可能整轮都没有 ts，返回空串让模板隐藏时钟——
 * 没有数据源就宁可不显，不编一个假时间。
 */
function turnClock(row: Turn): string {
  for (let i = row.msgs.length - 1; i >= 0; i--) {
    const ts = row.msgs[i].ts
    if (ts) return fmtClock(ts)
  }
  return ''
}

/**
 * 工具行摘要缓存：折叠行显示的是「标题 · 语义摘要」（对齐 dsh ToolRow），
 * 需要 JSON.parse 参数。模板里的函数在每次流式事件都会重跑，不缓存就是
 * 每条 message_update 对全部历史工具行重解析一遍。key = 工具名 + 参数 + 项目根。
 */
const toolSummaryCache = new Map<string, ToolRowSummary>()

function toolRow(m: any): ToolRowSummary {
  const args = typeof m.toolArgs === 'string' ? m.toolArgs : ''
  const key = `${m.tool}\u0000${args}\u0000${props.root}`
  let hit = toolSummaryCache.get(key)
  if (hit === undefined) {
    hit = summarizeToolCall(m.tool ?? '', args, props.root)
    if (toolSummaryCache.size > 400) toolSummaryCache.clear()
    toolSummaryCache.set(key, hit)
  }
  return hit
}

/**
 * 工具行的完整视图（dsh `toolRowModel` + `leadingFor` + `failureLine`）。
 * 状态决定前导图标与行内扫光；失败时摘要换成错误首行——失败行显示
 * 「Read · src/a.ts」没有信息量，报错内容才是用户要点开看的东西。
 */
function toolRowView(m: any, live: boolean) {
  const state = toolRowState({
    toolResult: m.toolResult,
    toolError: m.toolError,
    streaming: live,
  })
  const base = toolRow(m)
  const failed = state === 'error'
  return {
    icon: base.icon,
    title: base.title,
    // ok 不写 data-state：只有 running/error 需要视觉信号
    state: state === 'ok' ? '' : state,
    tone: failed ? 'error' : '',
    summary: failed && m.toolResult ? firstLine(String(m.toolResult)) : base.summary,
  }
}

/**
 * 派遣卡判定：`team_dispatch` 成功行且两个 id 都摘到了才换卡片形态。
 * 失败行（缺 team_id 校验、悬空专家）必须走普通工具行显示错误内容——
 * 派遣卡没有承载错误的形态；run_id 未到（tool_execution_end 前的窗口）
 * 也先走工具行：卡片在没有 run 时只剩「正在启动」空壳，不如原生行诚实。
 */
function isDispatchCard(m: any): boolean {
  return m.tool === 'team_dispatch' && !m.toolError && !!m.toolTeamId && !!m.toolRunId
}

/**
 * 流式正文的显示归一化。
 * 模型在工具轮常发 `"\n\n"` 铺垫正文，`.md.streaming` 是 `pre-wrap` 原文渲染——
 * 换行全部兑现成真实行高，一块正文悬在几十行空白中间，光标被顶到空白底部。
 * 落定后 marked 解析会把连续空白折成一个段落，所以病灶只在流式期。
 * 口径：连续 2+ 空行压成 1 个、尾部空白裁掉——显示层整形，journal 原文不动
 * （回放与引用拿到的仍是模型写的字节）。
 */
function streamText(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '')
}

/** 已「展开剩余 N 行」的工具消息 id（dsh `terminal.expandRest`）。 */
const fullBody = ref(new Set<string>())

function toggleFullBody(id: string) {
  const next = new Set(fullBody.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  fullBody.value = next
}

/**
 * 展开体里的结果文本（dsh DiffBlock/ReadBlock 的 `maxLines: 8`）。
 * 只在展开时被调用（折叠态整段 DOM 不存在），因此不必缓存：截断就是
 * split + slice，比让它撑 260px 的滚动区便宜。
 * 末尾的退出码先摘出来单独成行——正文截到 8 行时，「跑没跑成」这一行
 * 恰恰是最不能被截掉的。
 */
function resultView(m: any): { text: string; hidden: number; exit: string } {
  const raw = typeof m.toolResult === 'string' ? m.toolResult : ''
  const split = splitExitCode(raw)
  if (fullBody.value.has(m.id)) return { text: split.body, hidden: 0, exit: split.exit }
  const clipped = clipLines(split.body)
  return { text: clipped.text, hidden: clipped.hidden, exit: split.exit }
}

/**
 * 展开体的参数块（P0-3a）：bash 的命令、edit/write 的路径 + 内容，
 * 取不到已知字段才回落缩进 JSON。
 */
function argsBlocks(m: any) {
  return toolArgsBlocks(m.tool ?? '', typeof m.toolArgs === 'string' ? m.toolArgs : '', props.root)
}

/**
 * 文件 chip 的增删行数缓存（key = 改动 id）。
 * chip 一行一个，一次 turn 可能十几个文件，而模板函数每条流式事件都重跑；
 * `changeDelta` 要摊平 diff 行，不缓存就是每事件重算全部历史文件的 diff。
 */
const deltaCache = new Map<string, { added: number; deleted: number }>()

function fileDelta(c: PiFileChange) {
  let hit = deltaCache.get(c.id)
  if (hit === undefined) {
    hit = changeDelta(c)
    if (deltaCache.size > 400) deltaCache.clear()
    deltaCache.set(c.id, hit)
  }
  return hit
}

/** 本轮末尾是否在跑（dsh 只有最新 turn 的操作行常驻显示）。 */
function isLastRow(row: Row): boolean {
  return rows.value[rows.value.length - 1] === row
}

/**
 * 「刷新最后一条回复」的数据源：末尾 turn 之前最近的那条 user 消息。
 * 只有最后一轮有刷新键（WorkBuddy 口径）；往回扫时跳过系统 notice（失败提示
 * 插在中间不算新一轮提问），撞到另一条 assistant 说明聚合断了、没有归属提问，
 * 返回 null 让按钮隐藏——没有 user 消息就没人知道「重发什么」。
 * 按钮显隐还看它的 turnSeq：没有 checkpoint 就无法 fork 会话。
 */
const lastTurnPrompt = computed(() => {
  const rowsArr = rows.value
  const last = rowsArr[rowsArr.length - 1]
  if (!last || last.kind !== 'turn') return null
  const i = props.messages.indexOf(last.msgs[0])
  for (let j = i - 1; j >= 0; j--) {
    const m = props.messages[j]
    if (m.role === 'user') return m
    if (m.role === 'assistant') return null
  }
  return null
})

/** turn 汇总行的合计增删：复用 chip 的缓存，同一份 diff 不摊第二次。 */
function turnTotals(cs: PiFileChange[]): { added: number; deleted: number } {
  return cs.reduce(
    (acc, c) => {
      const d = fileDelta(c)
      return { added: acc.added + d.added, deleted: acc.deleted + d.deleted }
    },
    { added: 0, deleted: 0 },
  )
}

/** 本轮步数：与轨迹面板统计区同一个口径（`messages.filter(m => m.tool).length`）。
 * 换成派遣卡的 dispatch 行**不计入**——它已不是工具行，算进步骤数就是
 * 「过程 · 1 步」头挂着一张点不开的空折叠（卡本身就是那一步的完整呈现）。 */
function turnSteps(row: Turn): number {
  return row.msgs.filter((m) => m.tool && !isDispatchCard(m)).length
}

/**
 * 过程折叠。
 * 规则：只要有工具行就折成一行「过程 · N 步工具调用」——中间过程不是主角，
 * 落定后裸露的应该是模型的总结。本轮未落定（live）默认展开（要看进度），
 * 跑完**一律收起**失败不再强制展开，
 * 折叠头用红标把「有失败」顶出来，藏不掉。用户点过就记住，不被流式状态抢开合。
 */
const PROC_MIN_STEPS = 1
const procOpen = ref(new Map<string, boolean>())

function procCollapsible(row: Turn): boolean {
  return turnSteps(row) >= PROC_MIN_STEPS
}

/**
 * 轮次收口头（WorkBuddy 形态）：原「过程」折叠头换成状态行——
 * 落定轮显「已完成 15分20秒 · 3 步工具调用 ›」，运行中显「进行中」，
 * 被叫停显「已中断」。折叠语义不变：落定默认收起，点开看过程。
 * 第四档「团队执行中」：牵头轮落定 ≠ 任务收口——派出的团队还在
 * 后台跑时，收据不许盖「已完成」的绿章。 静/动
 * 两点制后这一档走独立的 state-wait（空心静止点），收口词留给团队真正
 * 落定的那一刻。
 */
function turnHeadState(row: Turn): string {
  if (row.live) return t('进行中')
  if (row.teamWaiting) return t('团队执行中')
  if (row.stopped) return t('已中断')
  return t('已完成')
}

function turnHeadTone(row: Turn): string {
  if (row.live) return 'state-live'
  // 静/动两点制：等待从 state-live 拆出独立档——
  // 实心脉冲 = 内核流式，空心静止 = 团队执行中。
  if (row.teamWaiting) return 'state-wait'
  if (row.stopped) return 'state-stopped'
  return procFailCount(row) ? 'state-fail' : 'state-ok'
}

function turnHeadIcon(row: Turn): string {
  if (row.live) return 'activity'
  if (row.teamWaiting) return 'users'
  if (row.stopped) return 'history'
  return procFailCount(row) ? 'alert-triangle' : 'check'
}

/**
 * 本轮耗时概览：轮内消息到达时刻的首末差（ts 只到消息粒度，工具循环下
 * 这是可信的下界近似）。运行中不显——底部心跳线已经在计时，不重复报表；
 * 不足 1 秒不显——没意义的数字不如没有。
 */
function turnDurText(row: Turn): string {
  // 团队执行中也不显耗时——这行一旦带上「N分N秒」就是张已盖章的收据，
  // 而任务还没收口。收口词与耗时一起留给真正落定的那一刻。
  if (row.live || row.teamWaiting) return ''
  const ts = row.msgs
    .map((m) => m.ts)
    .filter((x) => typeof x === 'number' && Number.isFinite(x) && x > 0)
  if (ts.length < 2) return ''
  const s = Math.round((Math.max(...ts) - Math.min(...ts)) / 1000)
  if (s < 1) return ''
  return s < 60 ? t('{0}秒', [s]) : t('{0}分{1}秒', [Math.floor(s / 60), s % 60])
}

function turnHeadSummary(row: Turn): string {
  const steps = t('{0} 步工具调用', [turnSteps(row)])
  const dur = turnDurText(row)
  return dur ? `${dur} · ${steps}` : steps
}

function procHasError(row: Turn): boolean {
  return row.msgs.some((m) => m.tool && m.toolError)
}

function procFailCount(row: Turn): number {
  return row.msgs.filter((m) => m.tool && m.toolError).length
}

function isProcOpen(row: Turn): boolean {
  const fixed = procOpen.value.get(row.key)
  if (fixed !== undefined) return fixed
  return row.live
}

function toggleProc(row: Turn) {
  const next = new Map(procOpen.value)
  next.set(row.key, !isProcOpen(row))
  procOpen.value = next
}

/** 已点开的 chip 对应的改动（按到达顺序，同一 turn 允许多个同时展开）。 */
function openedChanges(row: Turn): PiFileChange[] {
  return row.fileChanges.filter((c) => openFiles.value.has(c.id))
}

/*
 * 本轮计时（dsh `TurnStatus`）：状态行常驻到本轮落定，计时满 15s 才显示。
 * 一上来就报「0:03」只会诱导用户盯秒表，短回复保持安静。
 */
const turnStart = ref(0)
const nowTick = ref(0)
let tickTimer: ReturnType<typeof setInterval> | null = null

watch(
  () => props.streaming,
  (on) => {
    if (on) {
      turnStart.value = Date.now()
      nowTick.value = turnStart.value
      tickTimer ??= setInterval(() => (nowTick.value = Date.now()), 1000)
    } else if (tickTimer) {
      clearInterval(tickTimer)
      tickTimer = null
    }
  },
)

onBeforeUnmount(() => {
  if (tickTimer) clearInterval(tickTimer)
  ro?.disconnect()
  document.removeEventListener('mousedown', onDocMouseDown)
})

/*
 * 贴底滚动（展示层）：会话是最新在下的形态，新消息到 / 流式增长时要跟着走。
 * 用户手动上翻后不抢滚动；回到距底 48px 内自动恢复贴底。
 */
const listEl = ref<HTMLElement | null>(null)
const PIN_SLACK = 48
let pinned = true

function onMsgsScroll() {
  const el = listEl.value
  if (el) pinned = el.scrollHeight - el.scrollTop - el.clientHeight < PIN_SLACK
  syncActivePrompt()
}

/**
 * 当前位置折算：第一条「下沿越过视口顶边」的 user 行就是当前提问——
 * 阅读一轮回复时，整轮都归属那条提问，高亮不跳。全部滚出顶边（到底了）
 * 就取末条提问；空列表取 null。判定在滚动容器这层做：DOM 与滚动事件
 * 都在这里，父层做就得跨组件量坐标，那是要出错的活。
 */
function currentPromptId(): string | null {
  const el = listEl.value
  if (!el) return null
  const rows = Array.from(el.querySelectorAll<HTMLElement>('.msg-row.user[data-mid]'))
  if (!rows.length) return null
  const top = el.getBoundingClientRect().top
  for (const r of rows) {
    if (r.getBoundingClientRect().bottom > top) return r.dataset.mid ?? null
  }
  return rows[rows.length - 1].dataset.mid ?? null
}

let lastActiveId: string | null | undefined = undefined

function syncActivePrompt() {
  const id = currentPromptId()
  if (id === lastActiveId) return
  lastActiveId = id
  emit('active-prompt', id)
}

/** 刻度条/列表的定位入口——滚动容器自己知道自己该去哪。 */
function scrollToPrompt(id: string) {
  const el = listEl.value
  const row = el?.querySelector<HTMLElement>(`.msg-row.user[data-mid="${CSS.escape(id)}"]`)
  if (!el || !row) return
  // 定位即「从这条提问读起」：行首贴到视口顶，pinned 交还给滚动事件重算
  el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top
  // 程序滚动同样要刷新高亮（scroll 事件在部分平台合成延迟，不等它）
  onMsgsScroll()
}

function scrollToEnd(force = false) {
  const el = listEl.value
  if (!el || (!force && !pinned)) return
  if (force) pinned = true
  el.scrollTop = el.scrollHeight
}

/**
 * 派遣卡的高度信号：最新一次派遣的成员状态与产出长度（卡片逐拍变高）。
 * 反向找**最后一条** dispatch chip 就够了——更早的派遣要么已收口（卡片高度
 * 定格），要么与它同批更新；运行中的只会是最新一次。派出后模型还会继续输出
 * 文本，dispatch 未必是末条消息，所以不能只看 last。
 */
function dispatchSignal(): string {
  const ms = props.messages
  for (let i = ms.length - 1; i >= 0; i--) {
    const m = ms[i]
    if (m.tool !== 'team_dispatch' || !m.toolTeamId || !m.toolRunId) continue
    const list = props.teamEvents?.[m.toolTeamId]
    if (!list?.length) return 'pending'
    const run = groupTeamRuns(list).find((x) => x.runId === m.toolRunId)
    if (!run) return 'pending'
    // 一成员一行 + 每行的状态与产出长度：成员开始/收口/长产出都会改变卡片高度。
    return run.members.map((x) => `${x.key}:${x.running ? 'r' : x.ok ? 'd' : 'f'}:${x.output.length}`).join(',')
  }
  return ''
}

/** 只关心「会改变高度的部分」：条数、末条正文/思考、工具与改动、流式开关。 */
watch(
  () => {
    const last = props.messages[props.messages.length - 1]
    return [
      props.messages.length,
      last?.text?.length ?? 0,
      last?.reasoning?.length ?? 0,
      last?.tool?.id ?? '',
      last?.fileChanges?.length ?? 0,
      // 派遣卡逐拍变高（成员开跑/收口），运行中卡片的增长也要滚进视口，
      // 不然「执行中」的行长在看不见的地方。
      dispatchSignal(),
      props.streaming ? 1 : 0,
    ].join(':')
  },
  () => nextTick(() => {
    scrollToEnd()
    // 高度变了就重折算当前位置——新提问落地、流式把旧行推出视口顶，
    // 高亮都得跟上，不能干等用户下一次手动滚动。
    syncActivePrompt()
  }),
  { flush: 'post' },
)

// 打开历史会话时同样落在最新一条，而不是回放的第一条。
let ro: ResizeObserver | null = null
onMounted(() => {
  nextTick(() => {
    scrollToEnd(true)
    // 打开历史会话首屏就贴底，当前提问多半是末条——不等手动滚动才折算。
    syncActivePrompt()
  })
  // 选区引用浮层：mouseup 在列表容器上（模板绑定），mousedown 关浮层要在 document 上——
  // 点列表外面的空白也得能收起，不能只有列表内响应。
  document.addEventListener('mousedown', onDocMouseDown)
  // 窗口拉窄后内容变高，旧 scrollTop 会悬在半空：视口变化继续贴底。
  // jsdom（单测）没有 ResizeObserver，缺了就不做这一层。
  ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => scrollToEnd())
  if (ro && listEl.value) ro.observe(listEl.value)
})

/** ≥15s 才显示计时（dsh `showClock = elapsedMs >= 15e3`）。 */
const showClock = computed(() => props.streaming && nowTick.value - turnStart.value >= 15000)

const elapsedText = computed(() => {
  const s = Math.max(0, Math.floor((nowTick.value - turnStart.value) / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
})

/**
 * markdown 渲染缓存：渲染函数跑在模板里，MessageList 任何响应式变化
 * （典型：流式期间每条 message_update）都会重渲整列 —— 不缓存的话每条
 * 事件都对全部历史消息重跑 marked.parse，主线程被打满，直接表现为
 * 输入框回显卡顿「打了半天字才蹦出来」。key = 消息 id + 全文，命中即零成本。
 */
const mdCache = new Map<string, string>()

/**
 * 代码块复制键：给 marked 的 `<pre><code>` 包一层容器，把按钮拼进 HTML。
 * 正文是 v-html 注入的，Vue 管不到里面的节点，所以按钮只能在字符串阶段加，
 * 点击走容器上的事件委托（onMdClick）。只匹配 marked 自己的 `<pre><code>` 形态
 * （行内 code 是裸 `<code>`，不会被命中）。
 * ponytail: 用正则而不是自定义 marked renderer——renderer 要自己处理 HTML 转义，
 * 正则只做「包一层」，转义仍归 marked。私有扩展一旦加了语法高亮就得换 renderer。
 */
const CODE_BLOCK = /<pre><code(?: class="language-[^"]*")?>([\s\S]*?)<\/code><\/pre>/g

function decorateCode(html: string): string {
  if (!html.includes('<pre><code')) return html
  return html.replace(
    CODE_BLOCK,
    (_m, body: string) =>
      `<div class="md-code"><button type="button" class="md-copy">${t('复制')}</button><pre tabindex="0"><code>${body}</code></pre></div>`,
  )
}

function render(m: { id: string; text: string }) {
  const key = `${m.id}\u0000${m.text}`
  let html = mdCache.get(key)
  if (html === undefined) {
    html = decorateCode(marked.parse(m.text || '', { breaks: true }) as string)
    if (mdCache.size > 400) mdCache.clear()
    mdCache.set(key, html)
  }
  return html
}

/** 代码块复制（事件委托）：按钮不是 Vue 节点，回显直接改按钮文案 + class。 */
async function onMdClick(e: MouseEvent) {
  const btn = (e.target as HTMLElement | null)?.closest?.('.md-copy') as HTMLElement | null
  if (!btn) return
  const code = btn.parentElement?.querySelector('pre')?.textContent ?? ''
  try {
    await navigator.clipboard.writeText(code)
  } catch {
    return
  }
  btn.textContent = t('已复制')
  btn.classList.add('is-copied')
  setTimeout(() => {
    btn.textContent = t('复制')
    btn.classList.remove('is-copied')
  }, 1500)
}

/** 复制用户消息：短暂回显「已复制」，失败静默（剪贴板被系统拒绝不是对话区的错）。 */
const copiedKey = ref<string | null>(null)
let copyTimer: ReturnType<typeof setTimeout> | null = null
async function copyMsg(key: string, text: string) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    return
  }
  copiedKey.value = key
  if (copyTimer) clearTimeout(copyTimer)
  copyTimer = setTimeout(() => (copiedKey.value = null), 1500)
}

// 刻度条/提问列表的定位入口经 expose 交给 ChatView 中转
defineExpose({ scrollToPrompt })
</script>

<template>
  <div ref="listEl" class="msgs" @scroll.passive="onMsgsScroll" @mouseup="onMouseUp">
    <div v-if="!messages.length" class="empty">
      <span class="empty-icon"><AppIcon name="sparkles" :size="28" /></span>
      <strong>{{ t('向 Pi 下达编码任务') }}</strong>
      <span class="muted">{{ t('选好活动项目后，在下方输入框开始对话。') }}</span>
    </div>

    <template v-for="row in rows" :key="row.key">
      <!-- ── 系统行（notice）：状态图标 + tinted 容器，长文本默认两行（P0-2） ── -->
      <div v-if="row.kind === 'system'" class="msg-row system" :class="`sys-${row.tone}`">
        <div class="sys-body">
          <div class="sys-note">
            <span class="sys-ic" aria-hidden="true"><AppIcon :name="row.icon" :size="14" /></span>
            <!-- pre-wrap：内核文案自带换行，插值必须贴着标签写，否则模板换行会变成正文空行 -->
            <span class="sys-text" :class="{ 'sys-clamp': row.long && !openSys.has(row.key) }">{{ row.msg.text }}</span>
            <AppButton v-if="row.long" variant="text" class="sys-expand" @click="toggleSys(row.key)">
              {{ openSys.has(row.key) ? t('收起') : t('展开') }}
            </AppButton>
          </div>
        </div>
      </div>

      <!-- ── 用户行：右对齐气泡 + 气泡外的复制 / 编辑 / 回到此处 ──
           data-mid： 刻度条的定位锚点（滚动折算与 scrollToPrompt 都查它）。 -->
      <div v-else-if="row.kind === 'user'" class="msg-row user" :data-mid="row.msg.id">
        <span class="msg-rail user-rail" aria-hidden="true">{{ t('人') }}</span>
        <div class="msg-body">
          <!-- 就地编辑态：气泡原位换成可编辑区，编辑期间隐藏操作行。 -->
          <div v-if="editingId === row.msg.id" class="edit-box">
            <AppTextarea
              v-model="editingText"
              class="edit-area"
              :rows="2"
              auto-grow
              :max-rows="8"
              @keydown.enter="onEditEnter($event, row.msg)"
              @keydown.esc="cancelEdit"
            />
            <p class="edit-hint">{{ t('编辑后将从此处重新开始对话') }}</p>
            <div class="edit-actions">
              <AppButton variant="secondary" size="sm" class="edit-cancel" @click="cancelEdit">{{ t('取消') }}</AppButton>
              <AppButton
                variant="primary"
                size="sm"
                class="edit-resend"
                :disabled="!editingText.trim() && !row.msg.attachments?.length && !row.msg.quotes?.length"
                @click="commitEdit(row.msg)"
              >
                <AppIcon name="send" :size="12" />
                <span>{{ t('重新发送') }}</span>
              </AppButton>
            </div>
          </div>
          <template v-else>
            <!-- 「只发引用」合法：text 为空时不渲染空气泡 -->
            <div v-if="typeof row.msg.text === 'string' && row.msg.text" class="txt">{{ row.msg.text }}</div>
            <div class="user-actions">
              <AppButton
                variant="text"
                class="ghost-btn"
                :title="copiedKey === row.key ? t('已复制') : t('复制这条消息')"
                @click="copyMsg(row.key, row.msg.text)"
              >
                <AppIcon :name="copiedKey === row.key ? 'check' : 'copy'" :size="12" />
                <span>{{ copiedKey === row.key ? t('已复制') : t('复制') }}</span>
              </AppButton>
              <!-- 「编辑」：与回到此处同门槛——没有 checkpoint turn 无法 fork，按钮不出现；
                   流式中也不能编辑（本轮还在跑，回滚它等于掐断它）。 -->
              <AppButton
                v-if="row.msg.turnSeq"
                variant="text"
                class="ghost-btn edit-btn"
                :disabled="streaming || resending"
                :title="t('编辑并从此处重新开始对话')"
                @click="startEdit(row.msg)"
              >
                <AppIcon name="edit" :size="12" />
                <span>{{ t('编辑') }}</span>
              </AppButton>
              <!-- 「回到此处」：仅带 checkpoint turn 的 user 消息可回滚。 -->
              <AppButton
                v-if="row.msg.turnSeq"
                variant="text"
                class="ghost-btn rewind-btn"
                :disabled="resending"
                :title="t('回到此处：还原该轮改过的文件，并重开会话到这条消息处')"
                @click="emit('rewind', row.msg)"
              >
                <AppIcon name="history" :size="12" />
                <span>{{ t('回到此处') }}</span>
              </AppButton>
              <!-- dsh 密度策略：按钮常驻、时间 hover 才显，时钟挂末尾。 -->
              <span v-if="row.msg.ts" class="u-clock">{{ fmtClock(row.msg.ts) }}</span>
            </div>
          </template>
          <MessageAttachments v-if="row.msg.attachments?.length" :attachments="row.msg.attachments" />
          <!-- 已发送的引用：历史记录，没有移除键（发出去的话删不掉，与附件同语义） -->
          <div v-if="row.msg.quotes?.length" class="sent-quotes">
            <QuoteChip v-for="q in row.msg.quotes" :key="q.id" :quote="q" />
          </div>
          <div v-if="(artifacts?.[row.msg.id] ?? []).length" class="acstrip">
            <ArtifactCard
              v-for="a in artifacts[row.msg.id]"
              :key="a.path"
              :artifact="a"
              :active="open?.path === a.path"
              @open="onArtifactOpen($event)"
              @quote="onArtifactQuote"
            />
          </div>
        </div>
      </div>

      <!-- ── assistant turn：一个头像、一段回复 ── -->
      <div v-else class="msg-row assistant">
        <div
          class="msg-body"
          :class="{
            'no-rail': !row.live && turnSteps(row) === 0,
            'proc-collapsed': procCollapsible(row) && !isProcOpen(row),
          }"
        >
          <!-- 头像并进 turn 栅格第一格：rail 竖线（left:12.5px）与头像圆心同一次坐标，
               头像留在 .msg-row 的 flex 里时两者的参照系不同，线会整体右偏 38px。 -->
          <div class="msg-avatar">
            <span class="pi-mark">π</span>
          </div>
          <div class="msg-meta">
            <strong>Pi</strong>
          </div>

          <!-- 轮次收口头（WorkBuddy 形态）：结构沿用工具行的 .crow + .crow-head，
               语义从「过程」换成状态——已完成/进行中/已中断 + 耗时 · 步数，
               点开才看中间工具行。折叠规则不变（落定默认收起）。 -->
          <div
            v-if="procCollapsible(row)"
            class="crow proc-head turn-head"
            :class="[{ open: isProcOpen(row) }, turnHeadTone(row)]"
          >
            <AppButton
              variant="menu-item"
              class="crow-head"
              :aria-expanded="isProcOpen(row)"
              @click="toggleProc(row)"
            >
              <span class="crow-ic">
                <AppIcon name="chevron-right" :size="11" class="crow-caret" />
                <AppIcon :name="turnHeadIcon(row)" :size="12" class="crow-icon" />
              </span>
              <span class="crow-main">
                <span class="crow-title">{{ turnHeadState(row) }}</span>
                <span class="crow-sep" aria-hidden="true" />
                <span class="crow-summary">{{ turnHeadSummary(row) }}</span>
                <span v-if="procFailCount(row)" class="proc-fail-tag">
                  {{ t('{0} 次工具失败', [procFailCount(row)]) }}
                </span>
              </span>
            </AppButton>
          </div>

          <template v-for="m in row.msgs" :key="m.id">
            <CollapsibleRow
              v-if="m.reasoning"
              icon="cpu"
              :title="t('思考')"
              :summary="thinkSummary(row, m)"
            >
              <pre class="crow-pre">{{ m.reasoning }}</pre>
            </CollapsibleRow>
            <TeamDispatchCard
              v-if="isDispatchCard(m)"
              :team-id="m.toolTeamId"
              :run-id="m.toolRunId"
              :events="teamEvents?.[m.toolTeamId]"
              :dispatch-pending="row.live"
              :expert-names="expertNames"
            />
            <CollapsibleRow
              v-else-if="m.tool"
              v-bind="toolRowView(m, row.live)"
              :empty-text="m.toolResult ? '' : t('无参数')"
            >
              <template v-for="b in argsBlocks(m)" :key="b.label">
                <p class="crow-label">{{ b.label }}</p>
                <pre class="crow-pre" :class="{ 'crow-code': b.code }">{{ b.text }}</pre>
              </template>
              <template v-if="m.toolResult">
                <p class="crow-label">{{ m.toolError ? t('错误') : t('结果') }}</p>
                <div class="crow-out" :class="{ 'crow-err': m.toolError }">
                  <pre class="crow-pre">{{ resultView(m).text }}</pre>
                  <!-- 退出码单独一行：整段输出里唯一能回答「跑没跑成」的一行 -->
                  <p v-if="resultView(m).exit" class="crow-exit">{{ resultView(m).exit }}</p>
                  <!-- dsh `expandRest`：默认只给 8 行，剩下的按行数主动展开 -->
                  <AppButton
                    v-if="resultView(m).hidden"
                    variant="text"
                    class="crow-btn"
                    @click="toggleFullBody(m.id)"
                  >{{ t('展开剩余 {0} 行', [resultView(m).hidden]) }}</AppButton>
                  <!-- dsh TerminalBlock 的 copy/copied：贴块右上角，hover / 聚焦才浮现 -->
                  <AppButton
                    variant="text"
                    class="crow-btn crow-copy"
                    @click="copyMsg(`r:${m.id}`, m.toolResult)"
                  >
                    {{ copiedKey === `r:${m.id}` ? t('已复制') : t('复制') }}
                  </AppButton>
                </div>
              </template>
            </CollapsibleRow>
            <div
              v-else-if="m.streaming && m.text.trim()"
              class="md streaming"
            >{{ streamText(m.text) }}<span class="cursor">▍</span></div>
            <div v-else-if="m.text.trim() && !m.plan" class="md" v-html="render(m)" @click="onMdClick"></div>
          </template>
          <div v-if="row.fileChanges.length" class="msg-files">
            <div class="files-head">
              <AppIcon name="file-diff" :size="13" />
              <span>{{ t('本轮文件改动 · {0}', [row.fileChanges.length]) }}</span>
              <span class="files-sum">
                +{{ turnTotals(row.fileChanges).added }} −{{ turnTotals(row.fileChanges).deleted }}
              </span>
              <span class="files-note">{{ t('bash 变更不跟踪') }}</span>
            </div>
            <div class="file-chips">
              <AppButton
                v-for="c in row.fileChanges"
                :key="c.id"
                variant="secondary"
                class="file-chip"
                :class="{ on: openFiles.has(c.id) }"
                :title="c.path"
                @click="toggleFile(c.id)"
              >
                <AppIcon :name="c.tool === 'write' ? 'file' : 'edit'" :size="12" />
                <span class="chip-name">{{ fileName(c.path) }}</span>
                <span class="chip-delta">
                  +{{ fileDelta(c).added }} −{{ fileDelta(c).deleted }}
                </span>
              </AppButton>
            </div>
            <div v-for="c in openedChanges(row)" :key="`diff-${c.id}`" class="file-diff-block">
              <p class="file-diff-path">{{ relativizeToCwd(c.path, root) }}</p>
              <!-- unified 单栏也能读出「哪边是删、哪边是增」——图例头带计数，不强行双栏。 -->
              <p class="file-diff-legend">
                <span class="fdl del">{{ t('− 删除 {0}', [fileDelta(c).deleted]) }}</span>
                <span class="fdl add">{{ t('+ 新增 {0}', [fileDelta(c).added]) }}</span>
              </p>
              <pre class="file-diff"><span
                v-for="(ln, i) in diffLines(c)"
                :key="i"
                class="dl"
                :class="ln.kind"
              >{{ ln.kind === 'add' ? '+' : '-' }}{{ ln.text }}</span></pre>
            </div>
          </div>
          <div v-if="row.plan" class="plan-card" :class="row.plan.msg.plan.state">
            <div class="plan-head">
              <AppIcon name="list" :size="13" />
              <span>{{ t('执行计划') }}</span>
              <span class="plan-count">{{ t('{0} 步', [row.plan.msg.plan.steps.length]) }}</span>
            </div>
            <ol class="plan-steps">
              <li v-for="(s, i) in row.plan.msg.plan.steps" :key="i">
                <AppIcon name="check" :size="12" />
                <span class="plan-step-text">{{ s }}</span>
              </li>
            </ol>
            <div v-if="row.plan.msg.plan.state === 'pending'" class="plan-actions">
              <AppButton
                variant="primary"
                class="plan-btn primary"
                :title="t('按此计划执行（将作为新任务下发）')"
                @click="emit('plan-execute', row.plan.msg)"
              >
                <AppIcon name="play" :size="12" />
                <span>{{ t('开始执行') }}</span>
              </AppButton>
              <AppButton variant="secondary" class="plan-btn" :title="t('把计划步骤放回输入框修改')" @click="emit('plan-revise', row.plan.msg)">
                <AppIcon name="edit" :size="12" />
                <span>{{ t('修改计划') }}</span>
              </AppButton>
            </div>
            <div v-else class="plan-running">
              <AppIcon name="zap" :size="12" :class="{ spin: streaming }" />
              <span>{{ t('执行中…') }}</span>
            </div>
          </div>

          <MessageAttachments v-if="row.attachments.length" :attachments="row.attachments" />

          <div v-if="row.artifacts.length" class="acstrip">
            <ArtifactCard
              v-for="a in row.artifacts"
              :key="a.path"
              :artifact="a"
              :active="open?.path === a.path"
              @open="onArtifactOpen($event)"
              @quote="onArtifactQuote"
            />
          </div>

          <!-- 本轮收据：跑完一轮钉一行 quiet mono receipt，只留步数 + 成本。 -->
          <div
            v-if="row.usage && !row.msgs.some((m) => m.streaming) && (turnSteps(row) > 0 || row.usage.cost.total > 0)"
            class="msg-usage"
            :title="t('输入 {0} · 输出 {1} · 缓存读 {2} · 缓存写 {3} · 合计 {4} tokens', [row.usage.input, row.usage.output, row.usage.cacheRead, row.usage.cacheWrite, row.usage.totalTokens])"
          >
            <!-- 零步时不写「0 步」：短回复只有成本，多一个假计数只是噪音。 -->
            {{ turnSteps(row) > 0 ? t('{0} 步 · {1}', [turnSteps(row), fmtCost(row.usage.cost.total)]) : fmtCost(row.usage.cost.total) }}
          </div>
          <!-- 中断回执（dsh：abort 给 running root 合成落定）：用量没上报时
               至少留一行「已中断」，否则被叫停的那轮看起来像凭空消失。 -->
          <div
            v-else-if="row.stopped"
            class="msg-usage msg-stopped"
            :title="t('本轮由用户中止，最后一段输出可能不完整')"
          >{{ t('已中断') }}</div>
          <div
            v-if="!row.live"
            class="turn-actions"
            style="grid-column:1/-1"
            :data-actions-reveal="isLastRow(row) ? 'always' : 'hover'"
          >
            <AppButton
              variant="icon"
              class="ta-btn"
              :disabled="!row.text"
              :title="copiedKey === row.key ? t('已复制') : t('复制本轮回复')"
              :aria-label="copiedKey === row.key ? t('已复制') : t('复制本轮回复')"
              @click="copyMsg(row.key, row.text)"
            >
              <AppIcon :name="copiedKey === row.key ? 'check' : 'copy'" :size="15" />
            </AppButton>
            <!-- 「刷新最后一条回复」：仅末尾轮且归属提问带 checkpoint 时出现。 -->
            <AppButton
              v-if="isLastRow(row) && lastTurnPrompt?.turnSeq"
              variant="icon"
              class="ta-btn regen-btn"
              :disabled="streaming || resending"
              :title="t('刷新最后一条回复')"
              :aria-label="t('刷新最后一条回复')"
              @click="emit('regen', lastTurnPrompt)"
            >
              <AppIcon name="refresh" :size="15" />
            </AppButton>
            <span v-if="turnClock(row)" class="ta-clock">{{ turnClock(row) }}</span>
          </div>

          <!-- 本轮状态行 = rail 尾部的 live 步：心跳环落在竖线上，满 15s 才显示计时。 -->
          <div v-if="row.live" class="turn-status" role="status" aria-live="polite">
            <span class="ts-ic" aria-hidden="true" />
            <span class="ts-text">{{ row.wait ? t('等待模型响应…') : t('正在处理本轮…') }}</span>
            <span v-if="showClock" class="ts-clock">{{ elapsedText }}</span>
          </div>
        </div>
      </div>
    </template>

    <!-- 前面没有 assistant turn 可并时，等待态才自己占一行，只留心环 + 一行字。 -->
    <div v-if="waitStandalone" class="msg-row assistant">
      <div class="msg-body no-rail">
        <div class="turn-status" role="status" aria-live="polite">
          <span class="ts-ic" aria-hidden="true" />
          <span class="ts-text">{{ t('等待模型响应…') }}</span>
          <span v-if="showClock" class="ts-clock">{{ elapsedText }}</span>
        </div>
      </div>
    </div>

    <!-- 产物预览已升右栏文件段（useArtifactRail）：消息流只留卡片入口。 -->

    <!--
      选区引用浮层：Teleport 到 body 是为了跳出 .msgs 的滚动裁剪（overflow 容器里
      fixed 仍受 transform 祖先影响，body 是唯一干净参照系）。selPopStyle 是纯视口
      定位（ 同类豁免：功能性动态坐标，不是装饰样式）。
    -->
    <Teleport to="body">
      <div
        v-if="selPop"
        ref="selPopEl"
        class="sel-pop"
        :style="selPopStyle"
        role="dialog"
        :aria-label="t('添加到对话')"
      >
        <div class="sel-pop-head">
          <AppIcon name="quote" :size="13" />
          <span class="sel-pop-src">{{ selPop.source ? t('引用：{0}…', [selPop.source]) : t('引用选中内容') }}</span>
        </div>
        <AppInput
          v-model="selNote"
          class="sel-pop-note"
          :placeholder="t('添加批注（可选）…')"
          @keydown.enter.prevent="commitQuote"
        />
        <div class="sel-pop-actions">
          <AppButton variant="secondary" size="sm" @click="closeSelPop">{{ t('取消') }}</AppButton>
          <AppButton variant="primary" size="sm" class="sel-pop-add" @click="commitQuote">
            <AppIcon name="plus" :size="12" />
            <span>{{ t('添加到对话') }}</span>
          </AppButton>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style src="./MessageList.css" scoped></style>
