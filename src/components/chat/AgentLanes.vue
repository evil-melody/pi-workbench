<script setup lang="ts">
import { t } from '@/i18n'
/**
 * 专家团调度账本：一次运行一行总账（团名 + 策略 + 状态词 +
 * 完成/未跑通数字），展开才是成员行。
 * 行模型、状态词、折叠、计账全部吃 utils/teamRunLog 的共享函数——本页与
 * 对话流派遣卡是同一本账的两页，不许各写一套。
 * 轮询纪律：优先吃 ChatView 顶层经 props 喂入的日志（覆盖不到时才自轮
 * 4s）——同屏两份轮询 = 两份收敛速度。定时器同时是僵死判定的时钟，
 * 哪怕这一拍不拉数据，nowTick 也得动。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppButton from '@/components/ui/AppButton.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppSelect, { type SelectOption } from '@/components/ui/AppSelect.vue'
import { agentTeamRuns, agentTeamsList, type TeamEntry, type TeamRunEvent } from '@/composables/useAgentOps'
import {
  displayMembers,
  foldMemberRows,
  formatMs,
  groupTeamRuns,
  memberStateLabel,
  memberStateTone,
  plainOutput,
  clampTitle,
  failureReason,
  rosterName,
  settledTallyText,
  tallyMembers,
  teamRunsSettled,
  teamRunStalled,
  type MemberTone,
  type TeamDisplayMember,
  type TeamRunRow,
} from '@/utils/teamRunLog'

const props = defineProps<{
  /** ChatView 单点轮询的团队日志（teamId → 原始行）；覆盖不到才自轮。 */
  teamEvents?: Record<string, TeamRunEvent[]>
  /** 专家 id → 显示名：行名三级回查的第二级（拆解表 label → 名录 → 剥前缀）。 */
  expertNames?: Record<string, string>
  /**
   * 会话作用域：ChatView 的 dispatchRefs（本会话消息流里
   * team_dispatch/team_replay 引用过的 teamId+runId 去重）。非空时下拉只列
   * 本会话派遣过的团、账本只显这些 run；空时回落全局——新会话仍能浏览历史，
   * 不与「关联每个会话」冲突（没派遣就没有专属账本）。
   */
  sessionDispatch?: Array<{ teamId: string; runId: string }>
}>()

const dispatchTeamIds = computed(() => new Set((props.sessionDispatch ?? []).map((d) => d.teamId)))
const dispatchRunIds = computed(() => new Set((props.sessionDispatch ?? []).map((d) => d.runId)))

function clock(at: number): string {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/* ── 团队选择与数据源 ───────────────────────────────────────────── */

const teams = ref<TeamEntry[]>([])
const teamId = ref('')
const selfRuns = ref<TeamRunEvent[]>([])
const loading = ref(false)
// 空态规：读不到 ≠ 真没有。磁盘有团队但 IPC 抛错时旧代码吞错置空，
// 页面撒谎「还没有团队」。
const teamsFailed = ref(false)

/** 外部喂入覆盖了选中团队 → 吃 props，不自轮（单点轮询纪律）。 */
const externalCovered = computed(() => {
  const ev = props.teamEvents
  return !!ev && !!teamId.value && teamId.value in ev
})

const runs = computed<TeamRunEvent[]>(() =>
  externalCovered.value ? props.teamEvents![teamId.value] : selfRuns.value,
)

/**
 * 团队选项重名可辨：截图里「代码小队 · 2次 / 0次」与「深度研究团队 · 3次 / 2次」
 * 各出现两遍——同名不同 id 的旧团队光靠名字+次数分不清点的是哪一个。
 * 补成员数与创建时刻（hint）：成员构成不同就是两支团队，时刻是最后的身份证。
 * 运行中的 run 未收口时不计入 runs——不标出来就是「0 次」谜团。
 */
function teamHint(x: TeamEntry): string {
  const bits = [t('{0} 名成员', [x.members?.length ?? 0])]
  if (x.created_at) bits.push(t('建于 {0}', [new Date(x.created_at).toLocaleDateString()]))
  return bits.join(' · ')
}
/**
 * 会话面 = 本会话派遣过的团队，仅此。回落全局名录是把「智能体」页变成
 * 团队浏览器——用户判：没选团就不该有下拉；账本只对自己的会话负责。
 */
const scopedTeams = computed<TeamEntry[]>(() =>
  teams.value.filter((x) => dispatchTeamIds.value.has(x.id)),
)
/** 多团才需要方向盘；单团的下拉是纯噪音——团名直接落身份行。 */
const multiTeam = computed(() => scopedTeams.value.length > 1)
const teamOptions = computed<SelectOption[]>(() =>
  scopedTeams.value.map((x) => ({
    value: x.id,
    label: x.running
      ? `${x.name || x.id} · ${t('运行中')}`
      : `${x.name || x.id} · ${x.runs} ${t('次')}`,
    hint: teamHint(x),
  })),
)

/** 当前团队身份常驻——不展开下拉也知道在看哪支（同名团队靠成员数/时刻分辨）。 */
const currentTeam = computed(() => scopedTeams.value.find((x) => x.id === teamId.value) ?? null)

/** 本会话在这支团队上的派遣次数——身份行报清作用域，与账本过滤同一口径。 */
const sessionRunCount = computed(
  () => (props.sessionDispatch ?? []).filter((d) => d.teamId === teamId.value).length,
)

/** 最近 6 次运行，新的在前（旧账翻两页足够，看全量去团队页）。
 * 会话派过时只显这些 run——账本与下拉同一个作用域，不各说一套。 */
const teamRuns = computed<TeamRunRow[]>(() =>
  groupTeamRuns(runs.value)
    .filter((r) => !dispatchRunIds.value.size || dispatchRunIds.value.has(r.runId))
    .sort((a, b) => b.at - a.at)
    .slice(0, 6),
)

/* ── 展开态：运行中自动展开，收口默认折一行 ─────────────────────── */
// 本页是事后账本，不是进度面板（进度在对话流派遣卡上）：默认折成一行
// 总账，展开看成员明细。还在跑的运行例外；手动开合过交还方向盘。

const openRuns = ref(new Set<string>())
const userToggled = ref(new Set<string>())
const fullText = ref(new Set<string>())

// 僵死判定的活时钟：4s 一跳，越线当场翻面（判据 now - lastAt > 270s）。
const nowTick = ref(Date.now())

const EXCERPT = 220

interface LedgerMember {
  key: string
  name: string
  lead: boolean
  round: number
  state: TeamDisplayMember['state']
  stateText: string
  durText: string
  subTask: string
  /** 产出剥 Markdown 后的一段（截断与展开全文都从它来）。 */
  outText: string
  clipped: string
  expandable: boolean
  bad: boolean
  /** 失败真因（收起态红字行用）：只给名字看不出为什么错。 */
  reason: string
  /** 状态词胶囊色调（共享表 memberStateTone，与派遣卡同一张）。 */
  tone: MemberTone
}

interface LedgerEntry {
  run: TeamRunRow
  open: boolean
  tone: 'ok' | 'bad' | 'run' | 'dim'
  verdict: string
  /** 策略行：顺序 · 失败即停 · 看门狗 180s（收据 meta 灰字）。 */
  meta: string
  /** 右缘 mono 计数：done/总数 产出。没有成员行时空。 */
  count: string
  /** 失败者名字 + 真因，直接进总账行——红章只给数量读不出是谁错。 */
  faultText: string
  members: LedgerMember[]
}

/**
 * 一次折算把整页要用的东西算完：模板里只读字段。旧写法在模板调四次
 * `runVerdict(run)`，每调用重跑一遍 displayMembers + foldMemberRows——
 * 六个运行十二遍纯函数，白烧。
 */
const ledger = computed<LedgerEntry[]>(() => {
  const full = fullText.value
  const open = openRuns.value
  return teamRuns.value.map((run) => {
    const broken = teamRunStalled(run, nowTick.value)
    const settled = teamRunsSettled(run)
    const rows = foldMemberRows(
      displayMembers(run, (k) => rosterName(props.expertNames, k)),
      { settled, chainBroken: broken },
    )
    let tone: LedgerEntry['tone']
    let verdict: string
    if (run.planOnly) {
      tone = 'dim'
      verdict = t('仅计划（本机无 pi）')
    } else if (!settled && !broken) {
      tone = 'run'
      verdict = t('执行中')
    } else {
      tone = broken || tallyMembers(rows).bad ? 'bad' : 'ok'
      verdict = settledTallyText(rows, broken)
    }
    const tally = tallyMembers(rows)
    const members: LedgerMember[] = rows.map((m) => {
      // 失败行走 failureReason 剥历史 journal 的 `成员「<原始键>」` 前缀。
      const failed = m.state === 'failed' || m.state === 'cancelled' || m.state === 'skipped'
      const outText = m.state === 'failed' ? failureReason(m.output) : plainOutput(m.output)
      return {
        key: m.key,
        name: m.name,
        lead: m.lead,
        round: m.round,
        state: m.state,
        stateText: memberStateLabel(m.state),
        durText: formatMs(m.durationMs),
        subTask: m.subTask,
        outText,
        clipped: outText.length > EXCERPT && !full.has(m.key) ? `${outText.slice(0, EXCERPT)}…` : outText,
        expandable: outText.length > EXCERPT,
        bad: failed,
        reason: failed ? outText : '',
        tone: memberStateTone(m.state),
      }
    })
    // 谁出错、为什么错都写进收起态：红章只报数量，名字藏进展开层就是
    // 「三行红章扎堆却看不出哪次是谁错」。
    const faultNames = members
      .filter((m) => m.state === 'failed' || m.state === 'cancelled')
      .map((m) => m.name)
      .join('、')
    const faultWhy = broken
      ? t('后台进程已停止心跳，调度链断开')
      : members.find((m) => m.state === 'failed')?.reason ?? ''
    return {
      run,
      open: open.has(run.runId),
      tone,
      verdict,
      meta: metaText(run, rows.length),
      count: rows.length ? `${tally.done}/${rows.length}` : '',
      faultText: faultNames ? (faultWhy ? `${faultNames} · ${faultWhy}` : faultNames) : '',
      members,
    }
  })
})

function strategyText(s: string): string {
  const table: Record<string, string> = { sequential: t('顺序'), parallel: t('并行'), debate: t('辩论') }
  return table[s] ?? s ?? ''
}

/** 收据 meta 行：策略 · 失败即停（仅顺序） · 看门狗 180s。与派遣卡同一口径。 */
function metaText(run: TeamRunRow, total: number): string {
  const bits = [strategyText(run.strategy)]
  if (total) bits.push(t('{0} 位', [total]))
  if (run.strategy === 'sequential') bits.push(t('失败即停'))
  bits.push(t('看门狗 180s'))
  return bits.filter(Boolean).join(' · ')
}

watch(
  teamRuns,
  (list) => {
    let changed = false
    const next = new Set(openRuns.value)
    list.forEach((r, i) => {
      // 最新一笔默认展开（账本先看最近的），未收口的无论新老都展开
      // ；手动开合过的交还方向盘。
      const want = i === 0 || !teamRunsSettled(r)
      if (want && !userToggled.value.has(r.runId) && !next.has(r.runId)) {
        next.add(r.runId)
        changed = true
      }
    })
    if (changed) openRuns.value = next
  },
  { immediate: true },
)

function toggleRun(id: string) {
  const tg = new Set(userToggled.value)
  tg.add(id)
  userToggled.value = tg
  const next = new Set(openRuns.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  openRuns.value = next
}

function toggleOutput(key: string) {
  const next = new Set(fullText.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  fullText.value = next
}

/* ── 拉取与轮询 ─────────────────────────────────────────────────── */

async function loadTeams() {
  try {
    const list = await agentTeamsList()
    teams.value = Array.isArray(list) ? list : []
    teamsFailed.value = false
  } catch {
    teams.value = []
    teamsFailed.value = true
  }
  if (!teamId.value && scopedTeams.value.length) {
    teamId.value = (scopedTeams.value.find((x) => x.runs > 0) ?? scopedTeams.value[0]).id
  }
}

/**
 * 作用域守卫：dispatchRefs 后到时（派遣刚发生、消息流还没长出引用行），
 * 选中的团可能掉出会话面。把它拉回会话内第一支——下拉、身份行、账本永不
 * 各说一套（scopedTeams 为空时不动，回落全局浏览态）。
 */
watch(scopedTeams, (list) => {
  if (list.length && !list.some((x) => x.id === teamId.value)) {
    teamId.value = (list.find((x) => x.runs > 0) ?? list[0]).id
  }
})

async function loadRuns() {
  if (!teamId.value || externalCovered.value) {
    selfRuns.value = []
    return
  }
  loading.value = true
  try {
    const list = await agentTeamRuns(teamId.value)
    selfRuns.value = Array.isArray(list) ? list : []
  } catch {
    /* 抖动保留旧行：一次失败不该把已显示的账本清空 */
  } finally {
    loading.value = false
  }
}

async function refreshAll() {
  // 只拉 runs 的话，进行中的调度收口后「N 次」永不更新——计数在 teams 里。
  await loadTeams()
  await loadRuns()
}

watch(teamId, () => void loadRuns())

/**
 * 自选团队里有活口（未收口且没僵死）才自轮拉数据；外部覆盖时 IPC 归 ChatView。
 * 判据含 teams.running：日志还没落第一拍的新运行，teamRuns 是空的，按团队
 * 标态兜底，否则「刚派出」这一段没人轮。
 */
const needsLive = computed(
  () =>
    !externalCovered.value &&
    (teams.value.find((x) => x.id === teamId.value)?.running === true ||
      teamRuns.value.some((r) => !teamRunsSettled(r) && !teamRunStalled(r, nowTick.value))),
)

const POLL_MS = 4_000
let pollTimer: ReturnType<typeof setInterval> | undefined

onMounted(async () => {
  await refreshAll()
  pollTimer = setInterval(() => {
    // 时钟先于拉数据推进：僵死徽标的判据是 now - lastAt，哪怕这一拍不拉
    // 数据（外部覆盖 / 已全部收口），静默越线也要当场翻面。
    nowTick.value = Date.now()
    if (needsLive.value && document.visibilityState === 'visible') void refreshAll()
  }, POLL_MS)
})

onBeforeUnmount(() => {
  if (pollTimer) clearInterval(pollTimer)
})
</script>

<template>
  <div class="agent-lanes is-embed">
    <section class="al-section">
      <div class="al-sec-head">
        <AppIcon name="users" :size="13" />
        <span>{{ t('专家团调度') }}</span>
        <span v-if="scopedTeams.length" class="al-sec-meta">{{ t('{0} 支团队', [scopedTeams.length]) }}</span>
      </div>

      <div v-if="scopedTeams.length" class="al-team-pick">
        <!-- 单团 = 没有可选项，下拉是纯噪音（用户判「不应该有这个下拉」）；
             团名直接落选择行，方向盘只在多团时出现。 -->
        <AppSelect v-if="multiTeam" v-model="teamId" :options="teamOptions" :placeholder="t('选择团队')" width="100%" />
        <strong v-else class="al-team-pick-name">{{ currentTeam?.name || currentTeam?.id }}</strong>
        <AppButton variant="icon" class="al-refresh" :title="t('刷新调度日志')" :aria-label="t('刷新调度日志')" @click="refreshAll">
          <AppIcon name="refresh" :size="13" />
        </AppButton>
      </div>
      <!-- 成员数/创建时刻/会话派遣数并一行：身份一件事只占一行，不重复团名。 -->
      <p v-if="currentTeam" class="al-team-id">
        <span class="al-team-id-meta">{{ teamHint(currentTeam) }}</span>
        <span v-if="sessionRunCount" class="al-team-id-meta">{{ t('本会话派遣 {0} 次', [sessionRunCount]) }}</span>
      </p>

      <p v-if="loading" class="al-empty">{{ t('正在读取调度日志…') }}</p>

      <div v-else-if="ledger.length" class="al-runs">
        <!-- 一次运行一张收据：行首状态词 + 团名 + 右缘 mono 计数（派遣卡同一本账同一形态）。 -->
        <article
          v-for="e in ledger"
          :key="e.run.runId"
          class="al-run receipt"
          :class="{ open: e.open }"
        >
          <AppButton
            variant="menu-item"
            class="al-run-head receipt-head"
            :title="e.run.runId"
            :aria-expanded="e.open"
            @click="toggleRun(e.run.runId)"
          >
            <span class="al-run-tag st" :class="`t-${e.tone}`">
              <AppIcon v-if="e.tone === 'run'" name="spinner" :size="11" class="al-spin" />
              <AppIcon v-else-if="e.tone === 'ok'" name="check-circle" :size="11" />
              <AppIcon v-else-if="e.tone === 'bad'" name="alert-triangle" :size="11" />
              {{ e.verdict }}
            </span>
            <span class="al-run-name">{{ e.run.teamName || t('未署名运行') }}</span>
            <span v-if="e.run.planDegraded" class="al-run-flag" :title="e.run.planError || t('各成员收到同一任务')">{{ t('回退') }}</span>
            <span class="sp" />
            <span v-if="e.count" class="al-run-count mono">{{ e.count }}</span>
            <span v-if="e.run.at" class="al-time">{{ clock(e.run.at) }}</span>
            <AppIcon name="chevron-right" :size="12" class="al-caret" :class="{ open: e.open }" />
          </AppButton>
          <p class="al-run-meta receipt-meta">{{ e.meta }}</p>
          <!-- 谁出错、为什么错写在收起态：红章只报数量读不出是哪次谁错。 -->
          <p v-if="e.faultText" class="al-run-fault">
            <AppIcon name="close" :size="11" />
            <span>{{ e.faultText }}</span>
          </p>

          <div v-show="e.open" class="al-run-body">
            <p v-if="e.run.planDegraded" class="al-note warn">
              {{ t('拆解不可解析，已回退整任务广播：{0}', [e.run.planError || t('各成员收到同一任务')]) }}
            </p>
            <p v-else-if="e.run.planSkipped" class="al-note">{{ t('单成员团队，跳过拆解') }}</p>
            <ul v-if="e.members.length" class="al-lanes row-list">
              <!-- 成员行与派遣卡同一模型：行首状态胶囊 + 名（牵头）/ 副题吃子任务与轮次 / 产出钳一行。 -->
              <li v-for="m in e.members" :key="m.key" class="al-lane row" :class="{ bad: m.bad, run: m.state === 'running' }">
                <span class="al-lane-status st" :class="`t-${m.tone}`">{{ m.stateText }}</span>
                <div class="al-lane-body row-main">
                  <div class="al-lane-head">
                    <span class="al-lane-name">{{ m.name }}</span>
                    <i v-if="m.lead" class="al-lead">{{ t('牵头') }}</i>
                    <span v-if="m.round" class="al-lane-round">{{ t('第 {0} 轮', [m.round]) }}</span>
                  </div>
                  <p v-if="m.subTask" class="al-lane-sub" :title="clampTitle(m.subTask)">{{ m.subTask }}</p>
                  <p v-if="m.outText" class="al-lane-out" :class="{ full: !m.expandable || fullText.has(m.key) }">{{ m.clipped }}</p>
                  <AppButton v-if="m.expandable" variant="text" class="al-more" @click="toggleOutput(m.key)">
                    {{ fullText.has(m.key) ? t('收起') : t('展开全文') }}
                  </AppButton>
                </div>
                <span v-if="m.durText" class="al-lane-dur mono">{{ m.durText }}</span>
              </li>
            </ul>
            <p v-else class="al-note">{{ t('这次运行没有成员行（拆解未落到执行）') }}</p>
          </div>
        </article>
      </div>

      <div v-else class="al-empty-state" :class="{ failed: teamsFailed }">
        <template v-if="teamsFailed">
          <AppIcon name="alert-triangle" :size="16" />
          <p>{{ t('团队清单读取失败（内核没有响应）。') }}</p>
          <AppButton variant="secondary" @click="refreshAll">{{ t('重试') }}</AppButton>
        </template>
        <template v-else>
          <AppIcon name="users" :size="16" />
          <!-- 四态：读取失败 ≠ 本机没团队 ≠ 本会话没派遣 ≠ 有团队没记录。
               会话作用域收窄后「全局有团、本会话没派过」必须说实话，
               不能再拿「还没有团队」掩盖。 -->
          <p v-if="dispatchTeamIds.size && !scopedTeams.length">{{ t('本会话派遣的团队已不在本机名录里（被删除或换了机器）。') }}</p>
          <p v-else-if="!scopedTeams.length && teams.length">{{ t('本会话还没有派遣过团队。选团发消息后，调度记录会在这里按成员分道展示。') }}</p>
          <p v-else-if="!scopedTeams.length">{{ t('还没有团队。专家团队建好后，调度记录会在这里按成员分道展示') }}</p>
          <p v-else>{{ t('该团队还没有调度记录') }}</p>
        </template>
      </div>
    </section>
  </div>
</template>

<style src="./AgentLanes.css" scoped></style>
