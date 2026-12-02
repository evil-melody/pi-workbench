<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { t } from '@/i18n'
import AppIcon from '@/components/ui/AppIcon.vue'
import {
  isLongStage,
  runStatusText,
  runSummary,
  stageElapsed,
  stageLabel,
  type RunChain,
  type RunStage,
  type StageStatus,
} from '@/utils/runChain'
import { groupTeamRuns, type TeamMemberRow } from '@/utils/teamRunLog'
import { useTeamRunFeed } from '@/composables/useTeamRunFeed'
import type { TeamRunEvent } from '@/composables/useAgentOps'

/**
 * 运行链路：一次运行 = 一个轮头（run-line）+ 一组缩进树行（tree-line）。
 * 为什么是行列表而不是 SVG 节点卡：抽屉窄轨里节点盒 50px/行、细节块甩到
 * 整图底部，长链路滚动量翻倍。tree-line 用 border-left 状态色承担层级，
 * 一行 = 一步，点行在正下方就地展开细节；截断交 CSS ellipsis，不量字宽。
 * 层级来自桥侧信封 `parentSpanId`（turn 为根、model 挂 turn、tool/gate 挂当前 model）：
 * 工具与审批缩进到发起它的模型下面。
 * `team_dispatch` / `team_replay` 节点下面挂成员叶子：调度在后台跑，成员进度在
 * `.pi/teams/<id>.jsonl`，按返回 `details.run_id` 关联并轮询到收口为止。
 * 请求进入 / 内核拉起 / 轮次结束三段主干不占行：处境已被轮头的状态胶囊 +
 * 总时长表达，重复列行只会把真正的步骤挤出首屏。
 */
const props = defineProps<{
  chain: RunChain
  events?: Record<string, TeamRunEvent[]>
  /** 主干视图开关上提 ActivityPanel 单例——每张图各挂一个会各自为政，
   * 一开关管全图，按钮挂在轨迹页签带右缘。 */
  trunkView?: boolean
  /** 轮次序号（父层按 chains 顺序给）：轮头显「第 N 轮」。 */
  turn?: number
}>()

/** 深度封顶：窄抽屉里再缩就成一条缝。 */
const MAX_DEPTH = 4

const selectedKey = ref<string | null>(null)
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | undefined

const summary = computed(() => runSummary(props.chain, now.value))
const durationText = computed(() => fmt(summary.value.duration))

/** 轮头标题：用户任务原文优先，老记录没 prompt 时退回链路摘要。 */
const chainTitle = computed(() => {
  const body = props.chain.prompt.trim() || summary.value.parts.slice(0, -1).join(' → ')
  if (!props.turn) return body
  return body ? t('第 {0} 轮 · {1}', [props.turn, body]) : t('第 {0} 轮', [props.turn])
})

/** 轮头状态词色调：与折叠行同一张表（.st 六档，不建本地色板）。 */
const chainTone = computed(() => {
  const st = props.chain.status
  if (st === 'ok') return 't-ok'
  if (st === 'run') return 't-run'
  if (st === 'cancelled') return 't-dim'
  return 't-bad'
})

const selectedStage = computed(
  () => props.chain.stages.find((s) => s.key === selectedKey.value) ?? null,
)

const detailEl = ref<HTMLElement | HTMLElement[] | null>(null)

/**
 * 展开体的数据来源：`raw` 是内核原始 payload（缩进 JSON，≤6000 字），
 * 比 `stage.detail`（100 字摘要）与 `stage.result`（300 字摘要）全。
 * 解析失败就退回摘要，不把整块细节丢掉。
 */
function parsedRaw(stage: RunStage): Record<string, unknown> | null {
  if (!stage.raw) return null
  try {
    const v = JSON.parse(stage.raw)
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function pretty(v: unknown): string {
  if (v == null) return ''
  if (typeof v === 'string') return v
  try {
    return JSON.stringify(v, null, 2)
  } catch {
    return String(v)
  }
}

/** 工具返回正文：内核固定形状 `result.content[].text`。 */
function toolStdout(raw: Record<string, unknown> | null): string {
  const result = raw?.result
  if (!result || typeof result !== 'object') return ''
  const content = (result as Record<string, unknown>).content
  if (!Array.isArray(content)) return ''
  return content
    .map((c) => (c && typeof c === 'object' ? String((c as Record<string, unknown>).text ?? '') : ''))
    .filter(Boolean)
    .join('\n')
}

/** 没有内容时写清原因：空白和 `—` 都读不出「是没数据，还是没渲染出来」。 */
function emptyWhy(stage: RunStage, side: 'input' | 'output'): string {
  if (side === 'input') {
    return stage.kind === 'tool'
      ? t('内核没有上报该工具的入参。')
      : t('{0}没有入参。', [stageLabel(stage)])
  }
  if (stage.kind === 'tool') return t('本步无输出：内核没有回传 stdout/stderr。')
  return t('{0}没有输出。', [stageLabel(stage)])
}

/** 展开内容：工具段优先读 raw 里的完整参数与 stdout，其余段用环节摘要。 */
const detail = computed(() => {
  const s = selectedStage.value
  if (!s) return null
  const raw = parsedRaw(s)
  let input = (s.kind === 'tool' ? pretty(raw?.args) || s.detail : s.detail) || ''
  let output = (s.kind === 'tool' ? toolStdout(raw) || s.result : s.result) || ''
  // 专家接管是桥侧合成节点：没有模型 stdout，但人格/工具门已经落盘。
  // 这里展开真事件字段，避免用户看到「没有输出」误以为专家没上场。
  if (s.kind === 'expert' && raw) {
    const list = (key: string) =>
      Array.isArray(raw[key]) ? (raw[key] as unknown[]).map((v) => String(v)).join('、') : ''
    input = [
      t('专家身份：{0}', [String(raw.expertName ?? raw.expertId ?? '')]),
      list('allowedTools') && t('工具白名单：{0}', [list('allowedTools')]),
      list('deniedPatterns') && t('禁止模式：{0}', [list('deniedPatterns')]),
      raw.handoffFrom && t('交接自：{0}', [String(raw.handoffFrom)]),
    ]
      .filter(Boolean)
      .join('\n')
    output = t('已写入人格与工具门')
  }
  return {
    input,
    inputWhy: input ? '' : emptyWhy(s, 'input'),
    output,
    outputWhy: output ? '' : emptyWhy(s, 'output'),
    error: s.error ?? '',
    raw: s.raw ?? '',
  }
})

/**
 * 主干三段落名单 + 主干开关：折叠成功的工具细节，异常环节一个都不藏。
 * 开关归父层单例。
 */
const visibleStages = computed(() =>
  props.chain.stages
    .filter((s) => s.kind !== 'request' && s.kind !== 'kernel' && s.kind !== 'end')
    .filter((s) => !props.trunkView || s.kind !== 'tool' || s.status !== 'ok'),
)

const hasOpen = computed(
  () => props.chain.status === 'run' || props.chain.stages.some((s) => s.endedAt == null),
)

/* ── 树化：深度按桥侧 parentSpanId 链回溯 ─────────────────────────── */

const stageBySpan = computed(() => {
  const m = new Map<string, RunStage>()
  for (const s of props.chain.stages) if (s.spanId) m.set(s.spanId, s)
  return m
})

/**
 * 父链上真实存在的环节数即深度。turn span 不进 stages（桥侧根），
 * 所以 model 天然 0 层、tool/gate 挂 model 得 1 层——与 pi_run.rs 的
 * 「tool/gate 挂当前 model」规则一致。老事件没有信封 → 0 层平铺，不猜。
 * seen 防环：信封是桥写的，理论无环，但渲染路径不能死循环。
 */
function depthOf(stage: RunStage): number {
  let d = 0
  let parent = stage.parentSpanId
  const seen = new Set<string>()
  while (parent && !seen.has(parent)) {
    seen.add(parent)
    const ps = stageBySpan.value.get(parent)
    if (!ps) break
    d += 1
    parent = ps.parentSpanId
  }
  return Math.min(d, MAX_DEPTH)
}

/* ── 团队叶子：team_dispatch / team_replay 节点下的成员行 ─────────── */

/*
 * 单点轮询：父层喂的 `events` 覆盖了我引用的 teamId 就吃外部数据、
 * 自 feed 停轮（refs 给空集）；未覆盖时自轮询顶上，数据到了自动交还。
 * 坑一：两处各自轮询则同屏读数不同相（卡片与轨迹树互相打脸）。
 * 坑二：停轮判据不能是「props 给了对象就停」——纯事件回放/注入场景下
 * 顶层 feed 是空的，早停会把叶子断供。判据必须是覆盖度。
 */
const externalCovers = computed(() => {
  const ev = props.events
  if (!ev) return false
  const ids = new Set(
    props.chain.stages.flatMap((s) => (s.teamRun ? [s.teamRun.teamId] : [])),
  )
  if (!ids.size) return false
  for (const id of ids) {
    const list = ev[id]
    if (!list || !list.length) return false
  }
  return true
})
const teamRefs = computed(() =>
  externalCovers.value ? [] : props.chain.stages.flatMap((s) => (s.teamRun ? [{ ...s.teamRun }] : [])),
)
const teamFeed = useTeamRunFeed(teamRefs)

/** stage.key → 该调度运行；日志未达时 run 为 undefined（渲染成等待注记，不造假）。 */
const teamInfo = computed(() => {
  const out = new Map<string, ReturnType<typeof groupTeamRuns>[number] | undefined>()
  const source = externalCovers.value ? props.events! : teamFeed.value
  for (const s of props.chain.stages) {
    if (!s.teamRun) continue
    const events = source[s.teamRun.teamId]
    out.set(
      s.key,
      events?.length ? groupTeamRuns(events).find((r) => r.runId === s.teamRun!.runId) : undefined,
    )
  }
  return out
})

function memberStatusText(m: TeamMemberRow): string {
  // 在途 ≠ 失败：member_start 已落、member_end 未到的行要先判 running，
  // 直接吃 `m.ok ? 产出 : 未跑通` 会把「正在跑」标成红色「未跑通」。
  if (m.running) return t('执行中')
  if (m.cancelled) return t('已取消')
  if (m.skipped) return t('未执行')
  return m.ok ? t('产出') : t('未跑通')
}

function fmtTk(n: number): string {
  return n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : String(n)
}

function leafMeta(m: TeamMemberRow): string {
  const bits: string[] = []
  if (m.durationMs > 0) bits.push(fmt(m.durationMs))
  if (m.tokens > 0) bits.push(t('{0} tk', [fmtTk(m.tokens)]))
  return bits.join(' · ')
}

type Row =
  | { type: 'lane'; id: string; lane: string }
  | { type: 'handoff'; id: string; from: string; to: string }
  | { type: 'node'; id: string; stage: RunStage; depth: number }
  | { type: 'leaf'; id: string; member: TeamMemberRow; depth: number; branch: string }
  | { type: 'note'; id: string; text: string; why: string; tone: 'warn' | 'dim' | 'run'; depth: number }

function isBackbone(stage: RunStage): boolean {
  return (
    stage.kind === 'request' ||
    stage.kind === 'kernel' ||
    stage.kind === 'expert' ||
    stage.kind === 'end'
  )
}

/**
 * 行序只依赖节点集合，不读 `now`：每秒的耗时刷新只该换文字，
 * 不该动 DOM 结构。团队叶子/注记紧跟它的调度节点：日志逐行到达时行只在
 * 节点下方追加，上面的节点不换位（与 runChain「首次出现定序」同一纪律）。
 */
const rows = computed<Row[]>(() => {
  const out: Row[] = []
  let lastLane: string | null = null
  for (const stage of visibleStages.value) {
    const lane = isBackbone(stage) ? null : stage.agentId || 'main'
    if (lane && lane !== lastLane) {
      if (lastLane && lastLane !== lane) {
        out.push({ type: 'handoff', id: `handoff:${stage.key}`, from: lastLane, to: lane })
      }
      out.push({ type: 'lane', id: `lane:${stage.key}`, lane })
    }
    const depth = depthOf(stage)
    out.push({ type: 'node', id: `node:${stage.key}`, stage, depth })
    // 团队调度节点 → 成员叶子 / 状态注记。
    if (stage.teamRun) {
      const run = teamInfo.value.get(stage.key)
      const d = Math.min(depth + 1, MAX_DEPTH)
      if (!run) {
        out.push({
          type: 'note',
          id: `note:${stage.key}:wait`,
          text: t('调度日志还没有这次运行的行（后台运行中）'),
          why: '',
          tone: 'run',
          depth: d,
        })
      } else {
        if (run.planOnly)
          out.push({ type: 'note', id: `note:${stage.key}:planonly`, text: t('本机无 pi，仅返回计划'), why: '', tone: 'dim', depth: d })
        if (run.planDegraded)
          out.push({
            type: 'note',
            id: `note:${stage.key}:degraded`,
            text: run.planError ? t('拆解降级：整任务广播 · {0}', [run.planError]) : t('拆解降级：整任务广播'),
            why: run.planError,
            tone: 'warn',
            depth: d,
          })
        else if (run.planSkipped)
          out.push({ type: 'note', id: `note:${stage.key}:skipped`, text: t('单成员团队，未拆解'), why: '', tone: 'dim', depth: d })
        if (!run.members.length && !run.closed && !run.planOnly)
          out.push({ type: 'note', id: `note:${stage.key}:running`, text: t('成员运行中…'), why: '', tone: 'run', depth: d })
        const ms = run.members
        ms.forEach((m, i) => {
          out.push({
            type: 'leaf',
            id: `leaf:${stage.key}:${m.key}`,
            member: m,
            depth: d,
            branch: i === ms.length - 1 ? '└' : '├',
          })
        })
      }
    }
    lastLane = lane
  }
  return out
})

/* ── 行文字与图标 ─────────────────────────────────────────────────── */

function fmt(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
  const m = Math.floor(ms / 60_000)
  const s = Math.round((ms % 60_000) / 1000)
  return `${m}m${String(s).padStart(2, '0')}s`
}

/** 工具标签形如 `bash · find ...`：拆成「工具名」与「在干什么」，别让参数挤在标题里被砍。 */
function toolParts(stage: RunStage): [string, string] {
  const label = stage.label ?? t('工具')
  const i = label.indexOf(' · ')
  return i < 0 ? [label, ''] : [label.slice(0, i), label.slice(i + 3)]
}

function stageTitle(stage: RunStage): string {
  return stage.kind === 'tool' ? toolParts(stage)[0] : stageLabel(stage)
}

/** 行文 = 标题 · 这一步在干什么；耗时单独贴右，与页面其它数值同源。 */
function nodeText(stage: RunStage): string {
  const bits: string[] = []
  if (stage.status !== 'ok') bits.push(runStatusText(stage.status))
  if (stage.retries) bits.push(t('重试 {0} 次', [stage.retries]))
  if (isLongStage(stage, now.value)) bits.push(t('已耗时 {0}', [fmt(stageElapsed(stage, now.value))]))
  const body =
    stage.kind === 'tool' ? toolParts(stage)[1] || stage.detail : stage.kind === 'model' ? stage.result : stage.detail || stage.result
  if (body) bits.push(body)
  const sub = bits.join(' · ')
  const title = stageTitle(stage)
  return sub ? `${title} · ${sub}` : title
}

function durText(stage: RunStage): string {
  return fmt(stageElapsed(stage, now.value))
}

/** 状态 → 字形与色调：✓ 完成 / ◉(转圈) 进行 / ✕ 失败 / ⚠ 门禁 / — 中断。 */
const STATUS_GLYPH: Record<StageStatus, { icon: string; cls: string }> = {
  ok: { icon: 'check', cls: 'g-ok' },
  run: { icon: 'spinner', cls: 'g-live' },
  failed: { icon: 'close', cls: 'g-bad' },
  blocked: { icon: 'alert-triangle', cls: 'g-warn' },
  timeout: { icon: 'alert-triangle', cls: 'g-warn' },
  cancelled: { icon: 'minus', cls: 'g-dim' },
}

function glyphOf(stage: RunStage): { icon: string; cls: string } {
  return STATUS_GLYPH[stage.status]
}

function leafGlyph(member: TeamMemberRow): { icon: string; cls: string } {
  if (member.running) return STATUS_GLYPH.run
  if (member.cancelled || member.skipped) return STATUS_GLYPH.cancelled
  return member.ok ? STATUS_GLYPH.ok : STATUS_GLYPH.failed
}

/** 成员叶行文：├ 名字 · 状态 · 子任务。 */
function leafText(m: TeamMemberRow): string {
  const bits = [m.name, memberStatusText(m)]
  if (m.subTask) bits.push(m.subTask)
  return bits.join(' · ')
}

/**
 * 已知的专家角色才有中文头衔；未知 agentId 原样显示，不编身份。
 */
function laneName(id: string): string {
  const table: Record<string, string> = {
    main: t('主理人'),
    'code-crew-team-lead': 'Horizon',
    'code-investigator': 'Vera',
    'code-implementer': 'Max',
    'code-test-writer': 'Tess',
    'code-reviewer': 'Ray',
  }
  return table[id] ?? id
}

function handoffText(from: string, to: string): string {
  return t('交接：{0} → {1}', [laneName(from), laneName(to)])
}

async function select(stage: RunStage) {
  selectedKey.value = selectedKey.value === stage.key ? null : stage.key
  if (!selectedKey.value) return
  await nextTick()
  // 细节块就在行正下方，但长链路里不滚过去的话，点完等于什么都没发生。
  // v-for 内的 ref 是数组，同刻只有一块展开，取首元素。
  const el = Array.isArray(detailEl.value) ? detailEl.value[0] : detailEl.value
  el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
}

watch(hasOpen, (open) => {
  if (timer) clearInterval(timer)
  timer = undefined
  if (!open) return
  timer = setInterval(() => {
    now.value = Date.now()
  }, 1000)
}, { immediate: true })

onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})
</script>

<template>
  <section class="run-graph">
    <div class="run-line">
      <span class="rf-status st" :class="chainTone">{{ runStatusText(chain.status) }}</span>
      <span class="t" :title="chainTitle">{{ chainTitle }}</span>
      <span class="dur">{{ durationText }}</span>
    </div>

    <p v-if="chain.degraded" class="rg-note">
      {{ t('该请求来自没有链路信封的旧记录，按轮次聚合展示，环节耗时不可用。') }}
    </p>

    <div class="rg-rows">
      <template v-for="row in rows" :key="row.id">
        <div v-if="row.type === 'lane'" class="rg-lane-row">
          <span class="rg-lane">{{ laneName(row.lane) }}</span>
        </div>

        <div v-else-if="row.type === 'handoff'" class="rg-handoff-line">
          {{ handoffText(row.from, row.to) }}
        </div>

        <template v-else-if="row.type === 'node'">
          <div
            class="tree-line rg-node"
            :class="[
              `is-${row.stage.status}`,
              isBackbone(row.stage) ? 'is-backbone' : `is-${row.stage.kind}`,
              `d${row.depth}`,
              selectedKey === row.stage.key && 'is-open',
              isLongStage(row.stage, now) && 'is-long',
            ]"
            role="button"
            tabindex="0"
            :aria-expanded="selectedKey === row.stage.key"
            :title="nodeText(row.stage)"
            @click="select(row.stage)"
            @keydown.enter="select(row.stage)"
            @keydown.space.prevent="select(row.stage)"
          >
            <AppIcon
              class="gl"
              :class="[glyphOf(row.stage).cls, { spin: row.stage.status === 'run' }]"
              :name="glyphOf(row.stage).icon"
              :size="12"
            />
            <span class="txt">{{ nodeText(row.stage) }}</span>
            <span class="dur">{{ durText(row.stage) }}</span>
          </div>

          <div v-if="selectedKey === row.stage.key && detail" ref="detailEl" class="tl-detail rg-detail">
            <div class="tl-k">{{ t('输入') }}</div>
            <pre v-if="detail.input" class="rg-pre">{{ detail.input }}</pre>
            <p v-else class="is-why">{{ detail.inputWhy }}</p>
            <div class="tl-k">{{ t('输出') }}</div>
            <pre v-if="detail.output" class="rg-pre">{{ detail.output }}</pre>
            <p v-else class="is-why">{{ detail.outputWhy }}</p>
            <template v-if="detail.error">
              <div class="tl-k">{{ t('失败') }}</div>
              <p class="is-error">{{ detail.error }}</p>
            </template>
            <div class="tl-k">{{ t('原始事件') }}</div>
            <pre v-if="detail.raw" class="rg-raw">{{ detail.raw }}</pre>
            <p v-else class="is-why">{{ t('该步没有原始事件记录。') }}</p>
          </div>
        </template>

        <!-- 成员叶子：team_dispatch / team_replay 节点下的收口行，全文在「智能体」面板。 -->
        <div
          v-else-if="row.type === 'leaf'"
          class="tree-line tree-leaf rg-leaf"
          :class="[row.member.running ? 'is-run' : row.member.ok ? 'is-ok' : 'is-bad', `d${row.depth}`]"
        >
          <AppIcon
            class="gl"
            :class="[leafGlyph(row.member).cls, { spin: row.member.running }]"
            :name="leafGlyph(row.member).icon"
            :size="12"
          />
          <span class="txt" :title="leafText(row.member)">
            <span class="br">{{ row.branch }}</span>
            <span class="rg-leaf-name">{{ row.member.name }}</span>
            · {{ memberStatusText(row.member) }}<template v-if="row.member.subTask"> · {{ row.member.subTask }}</template>
          </span>
          <span class="dur rg-leaf-meta">{{ leafMeta(row.member) }}</span>
        </div>

        <!-- 状态注记：拆解降级 / 跳过 / 仅计划 / 等待日志。缺数据要写原因，不留白。 -->
        <div v-else class="tree-line rg-note-line" :class="[`nt-${row.tone}`, `d${row.depth}`]" :title="row.why">
          <span class="gl">{{ row.tone === 'run' ? '◉' : '!' }}</span>
          <span class="txt">{{ row.text }}</span>
        </div>
      </template>
    </div>
  </section>
</template>

<style src="./RunGraph.css" scoped></style>
