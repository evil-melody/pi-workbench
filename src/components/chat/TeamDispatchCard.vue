<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { marked } from 'marked'
import { t } from '@/i18n'
import { sanitizeHtml } from '@/utils/sanitizeHtml'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppButton from '@/components/ui/AppButton.vue'
import {
  displayMembers,
  clampTitle,
  failureReason,
  foldMemberRows,
  formatMs,
  groupTeamRuns,
  memberStateLabel,
  memberStateTone,
  plainOutput,
  rosterName,
  rowStateLabel,
  settledTallyText,
  tallyMembers,
  teamRunsSettled,
  teamRunStalled,
  type TeamDisplayMember,
  type TeamRunRow,
} from '@/utils/teamRunLog'
import type { TeamRunEvent } from '@/composables/useAgentOps'

/**
 * 对话流团队派遣卡：收据形态——胶囊头 + 灰计数「done/总数」+ 一成员一行，
 * 收口摊出「结果汇总」终稿。
 * 数据链路：`team_dispatch` 工具行秒回运行号（后台调度），成员进度在
 * `.pi/teams/<id>.jsonl`。父层（ChatView 经 useTeamRunFeed 轮询一次）把
 * 该团队的原始事件行喂进来，这里只做归并与呈现——**不自己起第二条轮询**，
 * 双轮询 = 两份收敛速度（RunGraph 与 AgentLanes 共用同一份解析是同一条纪律）。
 * 缺行不造假：日志还没轮到第一拍时 run 为 undefined，整卡显示「正在启动」，
 * 不猜成员名也不编「执行中」。
 */
const props = defineProps<{
  teamId: string
  runId: string
  /** 该团队的原始日志行（父层轮询喂入；首拍前为空数组）。 */
  events: TeamRunEvent[] | undefined
  /** 工具行仍在跑（team_execution_end 未到）——头部转圈的兜底信号。 */
  dispatchPending?: boolean
  /** 专家 id → 显示名：拆解表未到时 queued 行也要给人看名字，不许上裸键名
   * */
  expertNames?: Record<string, string>
}>()

const open = ref(false)

const run = computed<TeamRunRow | undefined>(() => {
  const rows = groupTeamRuns(props.events ?? [])
  return rows.find((r) => r.runId === props.runId)
})

/**
 * 僵死判定的活时钟：阈值 270s，靠 30s 一跳的 tick 让 computed 在静默越线后
 * 自己翻面（不 tick 的话卡片要等下一次 events 变化才醒——而 events 永远不会再变，
 * 那正是「无限转圈」的成因）。只在可能有僵死的运行期间计时，收口即停表。
 */
const now = ref(Date.now())
let clockTimer: ReturnType<typeof setInterval> | null = null
watch(
  run,
  (r) => {
    const needsClock = !!r && !teamRunsSettled(r)
    if (needsClock && !clockTimer) clockTimer = setInterval(() => (now.value = Date.now()), 30_000)
    if (!needsClock && clockTimer) {
      clearInterval(clockTimer)
      clockTimer = null
    }
  },
  { immediate: true },
)
onBeforeUnmount(() => {
  if (clockTimer) clearInterval(clockTimer)
  clockTimer = null
})

const settled = computed(() => (run.value ? teamRunsSettled(run.value) : false))
/**
 * 调度进程没了（日志静默超阈值）：收口但结局是坏的，绝不切绿色「已完成」。
 * 坑：僵死行既不算失败也不算成功，只看 failedCount 的收口会把它报成成功。
 */
const stalled = computed(() => (run.value ? teamRunStalled(run.value, now.value) : false))

/**
 * 展示行走 teamRunLog 的共享模型：run_start 声明的成员全集 ∪ 已有
 * 真实行，未开跑补 queued；行名三级回查（拆解表 label ∥ 专家名录 ∥ 剥前缀）。
 * 坑：派遣卡与智能体账本各写一份则折叠与命名口径必然漂移，统一吃
 * displayMembers/foldMemberRows。
 */
type DisplayRow = TeamDisplayMember

const baseRows = computed<DisplayRow[]>(() => {
  const r = run.value
  if (!r) return []
  return displayMembers(r, (k) => rosterName(props.expertNames, k))
})

/**
 * 调度链断了 = 僵死：日志静默超阈值，尾行永远不会来。断链绝不是完成：
 * 显红「调度中断」，不切绿色「已完成」。
 * 反过来，run_end / run_aborted 已落盘的不算断链——账目完整，残余未开跑
 * 成员是策略性跳过（sequential 失败即停），报成「调度中断」是反向撒谎。
 */
const chainBroken = computed(() => stalled.value)

const rows = computed<DisplayRow[]>(() =>
  foldMemberRows(baseRows.value, { settled: settled.value, chainBroken: chainBroken.value }),
)
/** 收口前整卡都算「在跑」：头部计数与转圈跟着它走，不看单行。断链即停转。 */
const live = computed(() => props.dispatchPending === true || (!settled.value && !chainBroken.value))

// 头部数字走 teamRunLog 的共享计账：只数真实在途（queued 不冒充
// 「执行中」），失败/取消必进头部——只数 running/done 会把失败抹平成
// 「0 执行中 · 0 完成」。
const tally = computed(() => tallyMembers(rows.value))
const doneCount = computed(() => tally.value.done)
const failedCount = computed(() => tally.value.bad)
const settledLabel = computed(() => settledTallyText(rows.value, chainBroken.value))

/**
 * 收口结果汇总：最终交付产出直接摊在卡上——sequential 尾棒就是终稿，
 * 并行/辩论的牵头汇总行是终稿。用户判退过「跑完了看不到结果」：
 * 产出藏在成员行折叠里等于没有。默认钳 10 行，点「展开」读全文。
 */
const finalRow = computed<TeamDisplayMember | null>(() => {
  const r = run.value
  if (!r || live.value || chainBroken.value) return null
  const done = rows.value.filter((x) => x.state === 'done' && x.output.trim())
  if (!done.length) return null
  if (r.strategy !== 'sequential') {
    const leadRow = [...done].reverse().find((x) => x.lead)
    if (leadRow) return leadRow
  }
  return done[done.length - 1]
})
const finalHtml = computed(() =>
  finalRow.value ? sanitizeHtml(marked.parse(finalRow.value.output, { breaks: true }) as string) : '',
)
/** 钳 10 行的近似当量：短产出不出展开键，长报告才需要「展开全文」。 */
const FINAL_CLAMP_CHARS = 600
const finalLong = computed(() => (finalRow.value?.output.length ?? 0) > FINAL_CLAMP_CHARS)
const finalOpen = ref(false)

const finalCopied = ref(false)
let finalCopyTimer: ReturnType<typeof setTimeout> | null = null
async function copyFinal() {
  const text = finalRow.value?.output
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    return
  }
  finalCopied.value = true
  if (finalCopyTimer) clearTimeout(finalCopyTimer)
  finalCopyTimer = setTimeout(() => (finalCopied.value = false), 1500)
}
onBeforeUnmount(() => {
  if (finalCopyTimer) clearTimeout(finalCopyTimer)
})

/**
 * 收口结论行：收口后常驻一行（不依赖展开态）——总账 + 坏行明细
 * （名字：原因首行，最多 3 条），全成就报「全部 N 位成员完成」。
 * 只给光秃秃的数字不够：失败的是谁、为什么，得当场说清。
 * 原因数据在 member_end.output 里（扩展写卡死/超时等原因句）。
 */
const verdict = computed<{ tone: 'bad' | 'ok'; sum: string; details: string[]; more: number } | null>(() => {
  if (!run.value || live.value) return null
  const bad = rows.value.filter((x) => x.state === 'failed' || x.state === 'cancelled' || x.state === 'skipped')
  if (chainBroken.value) {
    return {
      tone: 'bad',
      sum: t('调度中断 · 后台进程已停止'),
      // 断链里 queued→skipped 的成员根本没轮到，说「未跑完」是反向撒谎——
      // 只有真跑过没跑完的（running→failed）才配这句，其余用状态词。
      details: bad
        .slice(0, 3)
        .map((x) => `${x.name}：${x.state === 'failed' ? t('未跑完（调度链断开）') : memberStateLabel(x.state)}`),
      more: Math.max(0, bad.length - 3),
    }
  }
  if (bad.length) {
    const details = bad.slice(0, 3).map((x) => {
      // failureReason 剥掉历史 journal 的 `成员「<原始键>」` 前缀——
      // 名字在这行开头已经点过，原因里再嵌一遍内部键（e:research-chief-editor）
      // 就是截图里那行天书。
      const why = failureReason(x.output)
      return `${x.name}：${why ? why.slice(0, 80) : memberStateLabel(x.state)}`
    })
    return {
      tone: 'bad',
      sum: t('{0} 位成员未跑通 · {1} 完成', [bad.length, doneCount.value]),
      details,
      more: Math.max(0, bad.length - 3),
    }
  }
  return { tone: 'ok', sum: t('全部 {0} 位成员完成', [rows.value.length]), details: [], more: 0 }
})

/**
 * 运行中自动展开成员区：卡片是「谁在干什么」的唯一对话内视图，折叠着等于没有
 * 用户手动开合过就交还方向盘——自动态跟人抢展开是坏体验。
 */
const userToggled = ref(false)
watch(live, (on) => {
  if (on && !userToggled.value) open.value = true
}, { immediate: true })
function toggleOpen() {
  userToggled.value = true
  open.value = !open.value
}

/** 成员键定色，样式只挂类名。 */
/**
 * 成员产出显示层：失败行剥历史前缀，其余剥 Markdown 残渣；默认只给收据，点开才出全文。
 */
/** 调度策略值翻成界面词，未知值原样保留。 */
function strategyLabel(value: string | undefined): string {
  if (value === 'sequential') return t('顺序')
  if (value === 'parallel') return t('并行')
  return value || t('顺序')
}

function rowOutput(r: { state: string; output: string }): string {
  return r.state === 'failed' ? failureReason(r.output) : plainOutput(r.output)
}

/**
 * 展开态全文：成员产出本身就是 markdown 报告，剥成纯文本再 pre-wrap 会糊成
 * 一坨（用户判词「完全没法阅读」）。失败行走原因句（短，不需要版式）；
 * 其余过 marked 渲染。产出来自子进程 stdout，不可信内容一律先消毒再 v-html。
 */
function rowOutputHtml(output: string): string {
  return sanitizeHtml(marked.parse(output, { breaks: true }) as string)
}

/** 行尾「产出」点开才出全文，一成员默认只占一行。 */
const openOutputs = ref<Set<string>>(new Set())
function toggleOutput(key: string) {
  const next = new Set(openOutputs.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  openOutputs.value = next
}

</script>

<template>
  <div class="tdc" :class="{ live }" style="grid-column:1/-1">
    <AppButton
      variant="menu-item"
      class="tdc-head"
      :aria-expanded="open"
      @click="toggleOpen"
    >
      <span class="tdc-kind st" :class="live ? 't-run' : 't-ok'">{{ t('专家团') }}</span>
      <span class="tdc-title">
        <!-- 团名套 span：裸文本在 flex 里是匿名项，裁了没有 ellipsis -->
        <span class="tdc-team">{{ run?.teamName || t('团队派遣') }}</span>
      </span>
      <span v-if="!run" class="tdc-live-tag st">{{ t('正在启动…') }}</span>
      <!-- 运行中右槽走效果图的灰 mono 计数「2/3 完成」（done/总数），转圈标让位——
           进度是数字，不是动画。 -->
      <span v-else-if="live" class="tdc-count mono">{{ doneCount }}/{{ rows.length }} {{ t('完成') }}</span>
      <span v-else class="tdc-live-tag st" :class="chainBroken || failedCount ? 'bad' : 'ok'">
        <AppIcon :name="chainBroken || failedCount ? 'alert-triangle' : 'check-circle'" :size="12" />
        {{ settledLabel }}
      </span>
      <AppIcon name="chevron-right" :size="13" class="tdc-caret" :class="{ open }" />
    </AppButton>

    <p v-if="run" class="tdc-strategy">
      {{ strategyLabel(run.strategy) }} · {{ t('{0} 位', [rows.length]) }} · {{ t('失败即停') }} · {{ t('看门狗 180s') }}
    </p>

    <!-- 收口结论常驻行：不展开、不开抽屉就能看到「谁没跑通、为什么」。 -->
    <div v-if="verdict" class="tdc-verdict" :class="verdict.tone">
      <p class="tdc-verdict-sum">
        <AppIcon :name="verdict.tone === 'ok' ? 'check-circle' : 'alert-triangle'" :size="12" />
        {{ verdict.sum }}
      </p>
      <ul v-if="verdict.details.length" class="tdc-verdict-list">
        <li v-for="d in verdict.details" :key="d">{{ d }}</li>
        <li v-if="verdict.more" class="tdc-verdict-more">{{ t('另有 {0} 项，展开成员行查看', [verdict.more]) }}</li>
      </ul>
    </div>

    <div v-show="open" class="tdc-body">
      <p v-if="run?.planDegraded" class="tdc-note warn">
        {{ t('拆解不可解析，已回退整任务广播：{0}', [run.planError || t('各成员收到同一任务')]) }}
      </p>
      <p v-else-if="run?.planSkipped" class="tdc-note">
        {{ t('单成员团队，跳过拆解') }}
      </p>
      <ul v-if="rows.length" class="tdc-list">
        <li v-for="r in rows" :key="r.key" class="tdc-row" :class="`is-${r.state}`">
          <span class="tdc-status st" :class="`t-${memberStateTone(r.state)}`">
            <AppIcon v-if="r.state === 'running'" name="spinner" :size="12" class="tdc-spin" />
            <AppIcon v-else-if="r.state === 'done'" name="check-circle" :size="12" />
            <AppIcon v-else-if="r.state === 'failed'" name="alert-triangle" :size="12" />
            {{ rowStateLabel(r.state) }}
          </span>
          <span class="tdc-main">
            <span class="tdc-name">{{ r.name }}<i v-if="r.lead" class="tdc-lead">{{ t('牵头') }}</i></span>
            <template v-if="r.subTask">
              <span class="tdc-sep"> · </span>
              <span class="tdc-sub" :title="clampTitle(r.subTask)">{{ r.subTask }}</span>
            </template>
          </span>
          <span class="tdc-right">
            <span v-if="r.durationMs > 0" class="tdc-time">{{ formatMs(r.durationMs) }}</span>
            <AppButton
              v-if="r.output"
              variant="text"
              size="sm"
              class="tdc-out-toggle"
              :aria-expanded="openOutputs.has(r.key)"
              :aria-label="openOutputs.has(r.key) ? t('收起') : t('展开全文')"
              :title="openOutputs.has(r.key) ? t('收起') : t('展开全文')"
              @click.stop="toggleOutput(r.key)"
            ><AppIcon name="chevron-right" :size="11" :class="{ open: openOutputs.has(r.key) }" /></AppButton>
          </span>
          <div v-if="r.output && openOutputs.has(r.key)" class="tdc-out-line">
            <!-- 失败行是原因短句，纯文本即可；成功行是 markdown 报告，渲染出版式。 -->
            <p v-if="r.state === 'failed'" class="tdc-out full">{{ rowOutput(r) }}</p>
            <div v-else class="tdc-out-md" v-html="rowOutputHtml(r.output)" />
          </div>
        </li>
      </ul>
      <p v-else-if="run" class="tdc-note">{{ t('成员行还没有到达（后台刚接单）') }}</p>
      <p v-else class="tdc-note">{{ t('调度日志还没有这次运行的行（后台运行中）') }}</p>
    </div>

    <!-- 收口结果汇总压在整卡最底：过程（结论 + 成员行）在上，终稿收尾。
         「跑完了看不到结果」是用户判退项——产出埋成员行等于没有。 -->
    <div v-if="finalRow" class="tdc-final">
      <div class="tdc-final-head">
        <AppIcon name="doc" :size="12" />
        <span class="tdc-final-title">{{ t('结果汇总') }}</span>
        <span class="tdc-final-from">{{ finalRow.name }}</span>
        <AppButton
          variant="text"
          size="sm"
          class="tdc-final-act"
          :title="t('复制结果全文')"
          @click="copyFinal"
        >
          <AppIcon :name="finalCopied ? 'check' : 'copy'" :size="11" />
          <span>{{ finalCopied ? t('已复制') : t('复制') }}</span>
        </AppButton>
      </div>
      <div class="tdc-final-body" :class="{ open: finalOpen }" v-html="finalHtml" />
      <AppButton
        v-if="finalLong"
        variant="text"
        size="sm"
        class="tdc-final-toggle"
        :aria-expanded="finalOpen"
        @click="finalOpen = !finalOpen"
      >{{ finalOpen ? t('收起') : t('展开全文') }}</AppButton>
    </div>
  </div>
</template>

<style src="./TeamDispatchCard.css" scoped></style>
