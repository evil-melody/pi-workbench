<script setup lang="ts">
import { t } from '@/i18n'
/**
 * 多智能体团队（团队编排运行态）。
 * 读取 Rust 后端 `agent_teams_list`；新建走 `agent_team_create`（脱离 Pi 也能建，
 * 建出的团队定义会被 Pi 工具 `team_create`/`team_dispatch` 读取，形成人面 + agent 面闭环）。
 * 成员键带前缀：`e:<expertId>` 才能让调度端读到专家人格并沿用该专家的工具门；
 * 技能 / 连接器只是标签。旧团队存纯标签时按普通成员展示。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { invoke } from '@tauri-apps/api/core'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppButton from '@/components/ui/AppButton.vue'
import AppModal from '@/components/ui/AppModal.vue'
import AppInput from '@/components/ui/AppInput.vue'
import AppSelect from '@/components/ui/AppSelect.vue'
import AppSegmented from '@/components/ui/AppSegmented.vue'
import AppSwitch from '@/components/ui/AppSwitch.vue'
import RuntimeNote from '@/components/runtime/RuntimeNote.vue'
import { describeIpcError } from '@/composables/useRuntime'
import { fmtTokens } from '@/composables/piEvents'
import {
  expertsList,
  expertDraftLoad,
  type ExpertSummary,
  type ExpertDefinition,
} from '@/composables/useExperts'
import { connectorsList, type ConnectorSummary } from '@/composables/useConnectors'
import { clampTitle, failureReason } from '@/utils/teamRunLog'
import {
  agentTeamsList,
  agentTeamCreate,
  agentTeamUpdate,
  agentTeamDelete,
  agentTeamCancelRun,
  agentTeamRuns,
  agentTeamGates,
  agentTeamGateDecide,
  type TeamEntry,
  type TeamGate,
  type TeamRunEvent,
} from '@/composables/useAgentOps'
import { listOf } from '@/utils/ipc'

interface SkillEntry {
  name: string
  description: string
}
interface Candidate {
  key: string
  label: string
  kind: string
  icon: string
}

defineProps<{ embedded?: boolean }>()

const teams = ref<TeamEntry[]>([])
const busy = ref(false)
const status = ref('')
const statusError = ref(false)
const dialog = ref(false)
/** create 新建 / edit 编辑：同一套表单，校验与写入口不同。 */
const dialogMode = ref<'create' | 'edit'>('create')
const editingId = ref<string | null>(null)

const candidates = ref<Candidate[]>([])
const candLoading = ref(false)
const selected = ref<string[]>([])
const formCustom = ref('')
const formName = ref('')
const formStrategy = ref('sequential')
const formLead = ref('')
const formOnFailure = ref('stop')
/** 人工关卡成员（LoopForge human-gate）：开跑前必须有人在面板放行。 */
const formGates = ref<string[]>([])
/** 成员级执行器 / 模型覆盖：显式能力边界 —— 选了什么就真跑什么。 */
const formOverrides = ref<Record<string, { executor?: string; model?: string }>>({})
/** 关卡与执行器是低频配置：默认折叠，只留一行摘要。 */
const advOpen = ref(false)
const advancedCount = computed(
  () => formGates.value.length + Object.keys(formOverrides.value).length,
)

const executorOptions = computed(() => [
  { value: '', label: t('跟随专家定义') },
  { value: 'pi', label: t('Pi（内置内核）') },
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
])

const strategyOptions = computed(() => [
  { value: 'sequential', label: t('顺序') },
  { value: 'parallel', label: t('并行') },
  { value: 'debate', label: t('辩论') },
])
const failureOptions = computed(() => [
  { value: 'stop', label: t('停止后续交接') },
  { value: 'continue', label: t('继续跑其余成员') },
  { value: 'retry', label: t('重试一次再停止') },
])

/** 候选搜索：命中按组归并，空组压成一行计数，不再几十枚平铺成墙。 */
const candQuery = ref('')
/** 分组折叠态：按候选键前缀（e/s/c）各自开合。 */
const groupOpen = ref<Record<string, boolean>>({ e: true, s: true, c: true })
const KIND_LABEL: Record<string, () => string> = {
  e: () => t('专家'),
  s: () => t('技能'),
  c: () => t('连接器'),
}

const groupedCandidates = computed(() => {
  const q = candQuery.value.trim().toLowerCase()
  const hits = q
    ? candidates.value.filter(
        (c) => c.label.toLowerCase().includes(q) || c.key.toLowerCase().includes(q),
      )
    : candidates.value
  const order = ['e', 's', 'c'] as const
  return order.map((p) => {
    const all = candidates.value.filter((c) => c.key.startsWith(p + ':'))
    const items = hits.filter((c) => c.key.startsWith(p + ':'))
    return { prefix: p, label: KIND_LABEL[p](), total: all.length, items }
  })
})

watch(dialog, (open) => {
  if (!open) candQuery.value = ''
})

/** 圈序号：交接顺序一眼可读；超 20 名退化成数字。 */
function ordChar(i: number): string {
  return i < 20 ? String.fromCodePoint(0x2460 + i) : `${i + 1}`
}

/** 已选条内调序：序号即交接顺序，上下键步进交换。 */
function moveMember(key: string, dir: -1 | 1) {
  const i = selected.value.indexOf(key)
  const j = i + dir
  if (i < 0 || j < 0 || j >= selected.value.length) return
  const next = [...selected.value]
  ;[next[i], next[j]] = [next[j], next[i]]
  selected.value = next
}

const strategyText = (s: string | null) =>
  ({ sequential: t('顺序'), parallel: t('并行'), debate: t('辩论') })[s ?? 'sequential'] ?? s ?? t('顺序')
const failureText = (s: string | null) =>
  ({ stop: t('失败即停'), continue: t('失败继续'), retry: t('失败重试') })[s ?? 'stop'] ?? s ?? t('失败即停')

/** 成员键 → 显示名：候选里查得到就用候选名，否则去掉前缀。 */
function labelOf(key: string | null | undefined): string {
  if (!key) return '—'
  const hit = candidates.value.find((c) => c.key === key)
  if (hit) return hit.label
  return key.replace(/^[esc]:/, '')
}

/** 成员引用的专家是否已不存在（候选清单只含现存专家）。清单未加载完时不下结论。 */
function isDangling(key: string): boolean {
  if (!key.startsWith('e:') || !candidates.value.length) return false
  return !candidates.value.some((c) => c.key === key)
}

const customMembers = computed(() =>
  formCustom.value
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean),
)
const memberKeys = computed(() => Array.from(new Set([...selected.value, ...customMembers.value])))
const leadOptions = computed(() =>
  memberKeys.value.map((key) => ({ value: key, label: labelOf(key) })),
)

// 成员变化后牵头人失效就清空，避免提交一个不在团队里的牵头人。
watch(memberKeys, (keys) => {
  if (formLead.value && !keys.includes(formLead.value)) formLead.value = ''
})

async function refresh() {
  busy.value = true
  status.value = ''
  statusError.value = false
  try {
    teams.value = await agentTeamsList()
  } catch (e) {
    status.value = describeIpcError(e, t('加载团队'))
    statusError.value = true
  }
  busy.value = false
}

async function loadCandidates() {
  candLoading.value = true
  try {
    const [exps, skills, cons] = await Promise.all([
      expertsList().catch(() => [] as ExpertSummary[]),
      listOf(invoke<SkillEntry[]>('skills_list', { root: null })),
      connectorsList().catch(() => [] as ConnectorSummary[]),
    ])
    const list: Candidate[] = []
    for (const e of exps) list.push({ key: `e:${e.id}`, label: e.name || e.id, kind: t('专家'), icon: 'sparkles' })
    for (const s of skills) list.push({ key: `s:${s.name}`, label: s.name, kind: t('技能'), icon: 'puzzle' })
    for (const c of cons) list.push({ key: `c:${c.id}`, label: c.title || c.server_name, kind: t('连接器'), icon: 'plug' })
    candidates.value = list
  } catch {
    candidates.value = []
  }
  candLoading.value = false
}

function openDialog() {
  if (!candidates.value.length) void loadCandidates()
  dialogMode.value = 'create'
  editingId.value = null
  selected.value = []
  formCustom.value = ''
  formName.value = ''
  formStrategy.value = 'sequential'
  formLead.value = ''
  formOnFailure.value = 'stop'
  formGates.value = []
  formOverrides.value = {}
  advOpen.value = false
  manualOpen.value = false
  status.value = ''
  statusError.value = false
  dialog.value = true
}

/** 手动补充输入行的开合（有存量手动成员时强制可见）。 */
const manualOpen = ref(false)

/** 牵头人判定：显式选了牵头人，或未选时第一位顶上。 */
function isLead(key: string): boolean {
  return formLead.value ? formLead.value === key : selected.value[0] === key
}

/** 移出手动补充项：重写逗号串，保持 formCustom 与视图一致。 */
function removeCustom(name: string) {
  formCustom.value = customMembers.value.filter((v) => v !== name).join(', ')
}

/** 编辑：把现有定义回填到同一套表单，候选清单未加载完也不丢成员。 */
function openEdit(team: TeamEntry) {
  if (!candidates.value.length) void loadCandidates()
  dialogMode.value = 'edit'
  editingId.value = team.id
  const prefixed = team.members.filter((m) => /^[esc]:/.test(m))
  const plain = team.members.filter((m) => !/^[esc]:/.test(m))
  selected.value = [...prefixed]
  formCustom.value = plain.join(', ')
  formName.value = team.name
  formStrategy.value = team.strategy ?? 'sequential'
  formLead.value = team.lead ?? team.members[0] ?? ''
  formOnFailure.value = team.on_failure ?? 'stop'
  formGates.value = (team.gates ?? []).filter((g) => team.members.includes(g))
  formOverrides.value = { ...(team.member_overrides ?? {}) }
  // 已有配置时直接展开，让用户看得见自己配过什么；没配置保持折叠。
  advOpen.value = formGates.value.length > 0 || Object.keys(formOverrides.value).length > 0
  manualOpen.value = plain.length > 0
  status.value = ''
  statusError.value = false
  dialog.value = true
}

function toggle(key: string) {
  const i = selected.value.indexOf(key)
  if (i >= 0) {
    selected.value.splice(i, 1)
    // 成员移出团队时同步撤掉它的关卡与覆盖，避免留下孤儿配置。
    formGates.value = formGates.value.filter((g) => g !== key)
    const next = { ...formOverrides.value }
    delete next[key]
    formOverrides.value = next
  } else {
    selected.value.push(key)
  }
}

function toggleGate(key: string) {
  const i = formGates.value.indexOf(key)
  if (i >= 0) formGates.value.splice(i, 1)
  else formGates.value.push(key)
}

function setExecutor(key: string, value: string) {
  const cur = formOverrides.value[key] ?? {}
  const next = { ...formOverrides.value }
  if (!value && !cur.model) delete next[key]
  else next[key] = { ...cur, executor: value || undefined }
  formOverrides.value = next
}

function setModel(key: string, value: string) {
  const cur = formOverrides.value[key] ?? {}
  const next = { ...formOverrides.value }
  if (!value && !cur.executor) delete next[key]
  else next[key] = { ...cur, model: value.trim() || undefined }
  formOverrides.value = next
}

const memberCount = computed(() =>
  teams.value.filter((x) => !x.deleted).reduce((n, x) => n + (x.members?.length ?? 0), 0),
)
const activeTeams = computed(() => teams.value.filter((x) => !x.deleted))
const deletedTeams = computed(() => teams.value.filter((x) => x.deleted))

async function submit() {
  const name = formName.value.trim()
  if (!name) {
    status.value = t('请填写团队名')
    return
  }
  // 成员不重复：手动补充项自身重复，或与已选成员撞车，都要明确拦下。
  const rawCustom = formCustom.value
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean)
  const dup = rawCustom.find((v, i) => rawCustom.indexOf(v) !== i)
  if (dup) {
    status.value = t('成员重复：{0}', [dup])
    return
  }
  const clash = rawCustom.find((v) => selected.value.includes(v))
  if (clash) {
    status.value = t('成员重复：{0}', [clash])
    return
  }
  const members = memberKeys.value
  if (!members.length) {
    status.value = t('请至少选择 / 填写一名成员')
    return
  }
  const lead = formLead.value || members[0]
  if (!members.includes(lead)) {
    status.value = t('牵头人必须是团队成员')
    return
  }
  // 关卡与覆盖只认团队里的成员，防止提交过程中成员变动留下脏配置。
  const gates = formGates.value.filter((g) => members.includes(g))
  const overrides: Record<string, { executor?: string; model?: string }> = {}
  for (const [k, v] of Object.entries(formOverrides.value)) {
    if (!members.includes(k)) continue
    if (v.executor || v.model) overrides[k] = v
  }
  try {
    let saved: TeamEntry
    const editId = dialogMode.value === 'edit' && editingId.value ? editingId.value : null
    if (editId) {
      saved = await agentTeamUpdate(
        editId,
        name,
        members,
        formStrategy.value,
        lead,
        formOnFailure.value,
        gates,
        overrides,
      )
    } else {
      saved = await agentTeamCreate(
        name,
        members,
        formStrategy.value,
        lead,
        formOnFailure.value,
        gates,
        overrides,
      )
    }
    dialog.value = false
    await refresh()
    // refresh() 会清空 status，成功文案必须放在它之后，否则保存成功却看不到反馈。
    status.value = editId
      ? t('已保存团队「{0}」；正在运行的实例继续按旧定义跑完', [saved.name])
      : t('已创建团队「{0}」', [saved.name])
    statusError.value = false
  } catch (e) {
    status.value = describeIpcError(e, t('保存团队'))
    statusError.value = true
  }
}

// ── 删除：软删除定义，历史运行记录保留；正在运行先提示并允许先取消 ──

const deleteTarget = ref<TeamEntry | null>(null)
const deleteBusy = ref(false)
const deleteNotice = ref('')

function requestDelete(team: TeamEntry) {
  deleteTarget.value = team
  deleteNotice.value = ''
  deleteBusy.value = false
}

async function cancelActiveForDelete() {
  const team = deleteTarget.value
  if (!team?.active_run_id) return
  try {
    await agentTeamCancelRun(team.id, team.active_run_id)
    deleteNotice.value = t('已请求取消运行，成员子进程会在数秒内停止；随后可删除。')
  } catch (e) {
    deleteNotice.value = describeIpcError(e, t('取消团队运行'))
  }
}

async function confirmDelete() {
  const team = deleteTarget.value
  if (!team) return
  deleteBusy.value = true
  try {
    await agentTeamDelete(team.id)
    deleteTarget.value = null
    await refresh()
    status.value = t('已删除团队「{0}」，历史运行记录保留可查', [team.name])
    statusError.value = false
  } catch (e) {
    deleteNotice.value = describeIpcError(e, t('删除团队'))
  }
  deleteBusy.value = false
}

// ── 运行记录：真实调度日志（team_dispatch 写入），打开时轮询显示成员进度 ──

interface RunRow {
  label: string
  ok: boolean | null
  duration: string
  note: string
  output: string
  lead: boolean
  /** 该行是被取消的成员：显示「已取消」，不计失败。 */
  cancelled?: boolean
  /** 该行来自节点重放（replay_of）：日志里标「重放」徽标，区分真跑与回放。 */
  replay?: boolean
  /** 成员键（含 e: 前缀）：一键重放时作为 team_replay 的 member 参数。 */
  member?: string
  /** 该成员消耗的 token（成本汇总）。 */
  tokens?: number
  /** 差异化派发：该成员独享的子任务（牵头拆解命中时非空）。 */
  subTask?: string
  /** 事件时间：运行记录按它重排，交接才不会沉底。 */
  at?: number
}

const router = useRouter()

/** 成本汇总：一次运行所有成员 token 合计。 */
function runTokens(rows: RunRow[]): number {
  return rows.reduce((n, r) => n + (r.tokens ?? 0), 0)
}

/** 一键重放：带 team/member/run 深链到对话页，由 ChatView 发 prompt 触发 team_replay 工具。 */
function replayNode(member: string | undefined, runId: string) {
  if (!member || !runsTeam.value) return
  void router.push({
    path: '/chat',
    query: { teamReplay: runsTeam.value.id, member, run: runId },
  })
}

const runsOpen = ref(false)
const runsTeam = ref<TeamEntry | null>(null)
const runsEvents = ref<TeamRunEvent[]>([])
const runsLoading = ref(false)
/** 运行记录弹窗内的操作反馈（取消请求等），不动工具栏状态。 */
const runsNotice = ref('')
const cancelling = ref('')
/** 待放行的人工关卡：扩展阻塞在 awaitGate 时这里会出现条目。 */
const pendingGates = ref<TeamGate[]>([])
const gateBusy = ref('')
let runsTimer: number | undefined

async function loadRuns() {
  if (!runsTeam.value) return
  runsLoading.value = true
  try {
    runsEvents.value = await agentTeamRuns(runsTeam.value.id)
  } catch {
    runsEvents.value = []
  }
  runsLoading.value = false
  // 关卡与日志同源轮询：一次拉取同时刷新「等谁放行」和「谁在等」。
  try {
    pendingGates.value = await agentTeamGates(runsTeam.value.id)
  } catch {
    pendingGates.value = []
  }
}

function openRuns(team: TeamEntry) {
  runsTeam.value = team
  runsOpen.value = true
  runsEvents.value = []
  pendingGates.value = []
  runsNotice.value = ''
  void loadRuns()
  window.clearInterval(runsTimer)
  // 成员是独立子进程：轮询是最省事的「实时」方案，关闭弹窗即停。
  runsTimer = window.setInterval(loadRuns, 2500)
}

/** 关卡放行 / 驳回：写 decision 文件后扩展在 500ms 内感知并继续。 */
async function decideGate(gate: TeamGate, decision: 'approve' | 'reject') {
  if (!runsTeam.value) return
  gateBusy.value = `${gate.runId}:${gate.member}`
  runsNotice.value = ''
  try {
    await agentTeamGateDecide(runsTeam.value.id, gate.member, decision, gate.runId)
    runsNotice.value = decision === 'approve'
      ? t('已放行 {0}，成员即将开跑', [gate.label])
      : t('已驳回 {0}，该成员本次不执行', [gate.label])
    statusError.value = false
    await loadRuns()
  } catch (e) {
    runsNotice.value = describeIpcError(e, t('关卡决策'))
  }
  gateBusy.value = ''
}

/** 取消一次运行：后端落标记文件，Extension 轮询后 kill 成员子进程。 */
async function cancelRun(runId: string) {
  if (!runsTeam.value) return
  cancelling.value = runId
  runsNotice.value = ''
  try {
    await agentTeamCancelRun(runsTeam.value.id, runId)
    runsNotice.value = t('已请求取消，成员子进程会在数秒内停止；已产出内容会保留在记录里。')
    await loadRuns()
  } catch (e) {
    runsNotice.value = describeIpcError(e, t('取消团队运行'))
  }
  cancelling.value = ''
}

function closeRuns() {
  runsOpen.value = false
  window.clearInterval(runsTimer)
  runsTimer = undefined
}

onBeforeUnmount(() => window.clearInterval(runsTimer))

const runsGrouped = computed(() => {
  const map = new Map<string, TeamRunEvent[]>()
  for (const e of runsEvents.value) {
    const id = e.run_id ?? '—'
    if (!map.has(id)) map.set(id, [])
    map.get(id)!.push(e)
  }
  return Array.from(map.entries())
    .reverse()
    .map(([runId, events]) => {
      const rows: RunRow[] = []
      const cancelled = events.some((e) => e.cancelled)
      const ends = events.filter((e) => e.type === 'member_end' || (!e.type && e.member))
      for (const e of ends) {
        const retries = events.filter(
          (x) =>
            x.type === 'member_retry' &&
            x.member === e.member &&
            (x.round ?? 0) === (e.round ?? 0),
        ).length
        const facts: string[] = []
        if (e.round) facts.push(t('第 {0} 轮', [e.round]))
        if (retries) facts.push(t('重试 {0} 次', [retries]))
        if (e.cancelled) facts.push(t('已取消'))
        if (e.skipped) facts.push(t('关卡未放行，未执行'))
        if (e.replay_of) facts.push(t('重放 #{0}', [e.replay_of]))
        rows.push({
          label: e.label ?? labelOf(e.member),
          ok: e.ok ?? false,
          duration: e.duration_ms != null ? `${(e.duration_ms / 1000).toFixed(1)}s` : '',
          note: facts.join(' · '),
          replay: !!e.replay_of,
          member: e.member,
          tokens: e.tokens,
          // 失败行剥历史 journal 的 `成员「<原始键>」` 前缀（键不上屏）。
          output: e.ok === false ? failureReason(e.output ?? '') : (e.output ?? ''),
          lead: !!e.lead,
          cancelled: !!e.cancelled,
          subTask: typeof e.sub_task === 'string' ? e.sub_task : '',
          at: e.at,
        })
      }
      // 牵头拆解：一次运行一行「谁拿哪段」，降级回退广播也必须显示出来。
      for (const e of events.filter((x) => x.type === 'plan')) {
        const items = Array.isArray(e.items) ? e.items : []
        if (!items.length && !e.degraded && e.skipped !== true) continue
        const text = e.degraded
          ? t('拆解降级：整任务广播给全部成员')
          : e.skipped === true
            ? t('单成员团队，未拆解')
            : items
                .map((i) => `${i.label || i.member}：${i.sub_task}`)
                .join('；')
        rows.push({
          label: t('牵头拆解'),
          ok: !e.degraded,
          duration: '',
          note: e.degraded ? String(e.error ?? '') : '',
          output: text,
          lead: true,
          at: e.at,
        })
      }
      // 已开始没结束的成员 = 正在进行。
      const running = events.filter(
        (e) =>
          e.type === 'member_start' &&
          !ends.some((x) => x.member === e.member && (x.at ?? 0) >= (e.at ?? 0)),
      )
      for (const e of running) {
        rows.push({
          label: e.label ?? labelOf(e.member),
          ok: null,
          duration: '',
          note: t('进行中'),
          output: '',
          lead: !!e.lead,
          at: e.at,
        })
      }
      for (const e of events.filter((x) => x.type === 'handoff')) {
        rows.push({
          label: `${labelOf(e.from)} → ${labelOf(e.to)}`,
          ok: true,
          duration: '',
          note: t('交接'),
          output: '',
          lead: false,
          at: e.at,
        })
      }
      // 人工关卡：待审 = 进行中（等人），决策 = 一行事实。
      for (const e of events.filter((x) => x.type === 'gate_pending')) {
        rows.push({
          label: e.label ?? labelOf(e.member),
          ok: null,
          duration: '',
          note: t('等待放行'),
          output: '',
          lead: !!e.lead,
          at: e.at,
        })
      }
      for (const e of events.filter((x) => x.type === 'gate_decision')) {
        const text =
          e.decision === 'approve' ? t('已放行') : e.decision === 'timeout' ? t('关卡超时') : t('已驳回')
        rows.push({
          label: e.label ?? labelOf(e.member),
          ok: e.decision === 'approve',
          duration: '',
          note: text,
          output: '',
          lead: !!e.lead,
          at: e.at,
        })
      }
      // 取消也是一次有意的收口，不再额外显示一条红色「中断」。
      const aborted = cancelled ? undefined : events.find((e) => e.type === 'run_aborted')
      if (aborted) {
        rows.push({
          label: t('中断'),
          ok: false,
          duration: '',
          note: aborted.reason ?? '',
          output: '',
          lead: false,
          at: aborted.at,
        })
      }
      // 按事件时间重排：交接必须落在两位成员之间，不能统一沉到底部。
      rows.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
      // 只有真实写过收口事件才算「已结束」；进程崩溃 / 应用重启后账本停在半截，
      // 不能默认显示成已结束（旧格式日志没有 type，按已结束处理）。
      const ended = events.some(
        (e) => e.type === 'run_end' || e.note === 'plan-only' || (!e.type && !!e.member),
      )
      // 仍在跑：没写收口事件且最后一条事件在超时窗口内（与后端 running 判定一致）。
      const lastAt = events.reduce((n, e) => Math.max(n, e.at ?? 0), 0)
      const live = !ended && !aborted && !cancelled && Date.now() - lastAt < 120_000
      return { runId, rows, aborted: !!aborted, ended, cancelled, live }
    })
})

onMounted(() => {
  void refresh()
  // 团队卡要标出「专家已被删除」的悬空成员，所以候选清单要在列表阶段就加载。
  void loadCandidates()
})
</script>

<template>
  <section class="agent-ops teams" :class="{ embedded }">
    <RuntimeNote />

    <header class="aops-head">
      <div class="aops-title">
        <h1>{{ t('多智能体团队') }}</h1>
        <p class="muted">{{ t('把几名专家组成一支小队，按步骤协作完成复杂任务。成员复用已配好的专家和技能；建好后，助手遇到多步任务会自动调度。') }}</p>
      </div>
      <div class="aops-meta">
        <span class="badge">{{ t('{0} 支 · {1} 名成员', [activeTeams.length, memberCount]) }}</span>
        <AppButton variant="primary" class="btn primary" @click="openDialog()">
          <AppIcon name="plus" :size="14" />{{ t('新建团队') }}</AppButton>
        <AppButton variant="icon" class="tool-btn" :disabled="busy" :title="t('刷新')" :aria-label="t('刷新团队')" @click="refresh()">
          <AppIcon name="refresh" :size="14" />
        </AppButton>
      </div>
    </header>

    <div v-if="status" class="aops-toolbar">
      <span class="aops-status" :class="{ err: statusError }">{{ status }}</span>
    </div>

    <ul
      v-if="busy && !teams.length"
      class="team-list"
      role="status"
      :aria-label="t('正在加载团队…')"
    >
      <li v-for="n in 3" :key="n" class="sk-card">
        <span class="skeleton sk-line tall w-40"></span>
        <span class="skeleton sk-line w-80"></span>
        <span class="skeleton sk-line w-60"></span>
        <span class="sk-chips">
          <span class="skeleton sk-chip"></span>
          <span class="skeleton sk-chip"></span>
          <span class="skeleton sk-chip"></span>
        </span>
        <span class="skeleton sk-line w-30"></span>
      </li>
    </ul>

    <ul v-else-if="activeTeams.length" class="team-list">
      <li v-for="entry in activeTeams" :key="entry.id" class="team-card">
        <div class="team-top">
          <AppIcon name="users" :size="16" />
          <span class="team-name">{{ entry.name }}</span>
          <span v-if="entry.running" class="strat">{{ t('运行中') }}</span>
          <span class="strat">{{ strategyText(entry.strategy) }}</span>
        </div>
        <div class="team-members">
          <span
            v-for="m in entry.members"
            :key="m"
            class="chip"
            :class="{ lead: m === (entry.lead ?? entry.members[0]), missing: isDangling(m) }"
            :title="isDangling(m) ? t('该专家已不存在，调度会被拦下；请恢复专家或移除该成员') : undefined"
          >
            {{ labelOf(m) }}
          </span>
        </div>
        <div class="team-foot">
          <div class="team-facts">
            <span class="team-fact">{{ t('牵头 {0}', [labelOf(entry.lead ?? entry.members[0])]) }}</span>
            <span v-if="entry.gates?.length" class="team-fact gate-fact">
              {{ t('关卡 {0}', [entry.gates.length]) }}
            </span>
            <span
              v-if="entry.member_overrides && Object.keys(entry.member_overrides).length"
              class="team-fact"
            >
              {{ t('覆盖 {0}', [Object.keys(entry.member_overrides).length]) }}
            </span>
            <span class="team-fact">{{ failureText(entry.on_failure) }}</span>
            <span class="team-fact">{{ t('调度 {0} 次', [entry.runs]) }}</span>
          </div>
          <div class="team-actions">
            <AppButton variant="text" size="sm" class="team-runs" @click="openRuns(entry)">{{ t('运行记录') }}</AppButton>
            <AppButton variant="text" size="sm" @click="openEdit(entry)">{{ t('编辑') }}</AppButton>
            <AppButton variant="danger" size="sm" @click="requestDelete(entry)">{{ t('删除') }}</AppButton>
          </div>
        </div>
      </li>
    </ul>

    <div v-else-if="!statusError" class="empty-state">
      <div class="empty-icon"><AppIcon name="users" :size="20" /></div>
      <p class="empty-title">{{ t('还没有团队') }}</p>
      <p class="empty-hint">{{ t('从专家或技能里挑几名成员组队。建好后，助手遇到多步任务会自动调度。') }}</p>
      <div class="empty-actions">
        <AppButton variant="primary" @click="openDialog()">{{ t('新建团队') }}</AppButton>
      </div>
    </div>

    <section v-if="deletedTeams.length" class="deleted-teams">
      <p class="deleted-title">{{ t('已删除团队（历史运行记录保留）') }}</p>
      <ul class="team-list">
        <li v-for="entry in deletedTeams" :key="entry.id" class="team-card deleted">
          <div class="team-top">
            <AppIcon name="users" :size="16" />
            <span class="team-name">{{ entry.name }}</span>
            <span class="strat">{{ t('已删除') }}</span>
          </div>
          <div class="team-foot">
            <span class="team-fact">{{ t('调度 {0} 次', [entry.runs]) }}</span>
            <AppButton variant="text" size="sm" class="team-runs" @click="openRuns(entry)">{{ t('运行记录') }}</AppButton>
          </div>
        </li>
      </ul>
    </section>

    <AppModal
      :open="dialog"
      :title="dialogMode === 'edit' ? t('编辑团队') : t('新建团队')"
      size="lg"
      @close="dialog = false"
    >
      <label class="aops-row">
        <span>{{ t('团队名') }}</span>
        <AppInput v-model="formName" :placeholder="t('例如 发布小队')" />
      </label>
      <div class="aops-row">
        <span>{{ t('协调策略') }}</span>
        <AppSegmented v-model="formStrategy" :options="strategyOptions" />
      </div>
      <div class="aops-row">
        <span>{{ t('牵头人') }}</span>
        <AppSelect
          v-model="formLead"
          :options="leadOptions"
          :placeholder="t('默认第一位成员')"
        />
      </div>
      <div class="aops-row">
        <span>{{ t('成员失败时') }}</span>
        <AppSegmented v-model="formOnFailure" :options="failureOptions" />
      </div>

      <!-- 成员挑选：已选置顶带交接序号，候选按组折叠 + 搜索收口。 -->
      <div class="member-block">
        <div class="member-block-head">
          <h4>{{ t('成员') }}</h4>
          <span class="mb-cnt">{{ t('来自能力系统 · 已选 {0}', [memberKeys.length]) }}</span>
          <span class="sp" />
          <span class="mb-cnt">{{ t('点击加入，顺序即交接顺序') }}</span>
        </div>

        <div class="picked" :class="{ empty: !selected.length }">
          <span v-if="!selected.length" class="cand-hint">{{ t('还没选成员。至少 1 名才能组队。') }}</span>
          <span v-for="(m, i) in selected" :key="m" class="pick" :class="{ lead: isLead(m) }">
            <button
              type="button"
              class="pick-move"
              :disabled="i === 0"
              :aria-label="t('上移一位')"
              :title="t('上移一位')"
              @click="moveMember(m, -1)"
            >
              ‹
            </button>
            <span class="ord">{{ ordChar(i) }}</span>
            {{ labelOf(m) }}
            <span v-if="isLead(m)" class="lead-tag">{{ t('牵头') }}</span>
            <button
              type="button"
              class="pick-move"
              :disabled="i === selected.length - 1"
              :aria-label="t('下移一位')"
              :title="t('下移一位')"
              @click="moveMember(m, 1)"
            >
              ›
            </button>
            <button type="button" class="pick-x" :aria-label="t('移出 {0}', [labelOf(m)])" @click="toggle(m)">
              <AppIcon name="close" :size="10" />
            </button>
          </span>
          <span v-for="m in customMembers" :key="'c:' + m" class="pick custom">
            {{ m }}
            <span class="lead-tag manual-tag">{{ t('手动') }}</span>
            <button type="button" class="pick-x" :aria-label="t('移出 {0}', [m])" @click="removeCustom(m)">
              <AppIcon name="close" :size="10" />
            </button>
          </span>
        </div>

        <div class="mb-search">
          <AppInput v-model="candQuery" :placeholder="t('搜索成员姓名')" />
          <button
            type="button"
            class="mb-manual-toggle"
            :class="{ on: manualOpen || !!formCustom }"
            @click="manualOpen = !manualOpen"
          >
            {{ t('手动补充') }}
          </button>
        </div>
        <AppInput
          v-if="manualOpen || formCustom"
          v-model="formCustom"
          :placeholder="t('手动输入名称，逗号分隔')"
          class="mb-manual-input"
        />

        <template v-if="candLoading">
          <p class="cand-hint mb-loading">{{ t('读取候选中…') }}</p>
        </template>
        <template v-else-if="!candidates.length">
          <p class="cand-hint mb-loading">{{ t('暂无可用专家 / 技能 / 连接器') }}</p>
        </template>
        <template v-else>
          <div v-for="g in groupedCandidates" :key="g.prefix" class="mb-group" :class="{ collapsed: !groupOpen[g.prefix] }">
            <button type="button" class="mb-group-head" :aria-expanded="groupOpen[g.prefix]" @click="groupOpen[g.prefix] = !groupOpen[g.prefix]">
              <AppIcon :name="groupOpen[g.prefix] ? 'chevron-down' : 'chevron-right'" :size="11" />
              <span>{{ g.label }}</span>
              <span class="mb-gcnt">
                {{ candQuery ? t('命中 {0} / 共 {1}', [g.items.length, g.total]) : g.total }}
              </span>
            </button>
            <div v-show="groupOpen[g.prefix]" class="cand-list">
              <AppButton
                v-for="c in g.items"
                :key="c.key"
                variant="chip"
                class="cand"
                :class="{ on: selected.includes(c.key) }"
                :aria-pressed="selected.includes(c.key)"
                @click="toggle(c.key)"
              >
                {{ c.label }}
                <i class="cand-kind">{{ c.kind }}</i>
              </AppButton>
              <span v-if="candQuery && !g.items.length" class="cand-hint">{{ t('该组无匹配') }}</span>
            </div>
          </div>
        </template>
      </div>

      <!-- 关卡与执行器覆盖：按成员逐行配置，低频项默认折叠。 -->
      <div v-if="memberKeys.length" class="dialog-block">
        <button type="button" class="adv-head" :aria-expanded="advOpen" @click="advOpen = !advOpen">
          <AppIcon :name="advOpen ? 'chevron-down' : 'chevron-right'" :size="12" />
          <span class="dialog-block-label">{{ t('关卡与执行器') }}</span>
          <span v-if="advancedCount" class="adv-badge">{{ t('{0} 项配置', [advancedCount]) }}</span>
          <span v-else class="adv-none">{{ t('默认：无人工关卡，执行器跟随专家定义') }}</span>
        </button>
        <p v-if="advOpen" class="cand-hint">
          {{ t('开「关卡」的成员跑完必须有人在面板放行；执行器默认跟随专家定义，覆盖后真按覆盖跑。') }}
        </p>
        <ul v-show="advOpen" class="member-cfg">
          <li v-for="m in memberKeys" :key="m" class="member-cfg-row">
            <span class="member-cfg-name" :title="m">{{ labelOf(m) }}</span>
            <AppSwitch
              :model-value="formGates.includes(m)"
              :label="t('关卡')"
              label-position="left"
              @update:model-value="toggleGate(m)"
            />
            <AppSelect
              :model-value="formOverrides[m]?.executor ?? ''"
              :options="executorOptions"
              width="150px"
              @update:model-value="setExecutor(m, String($event))"
            />
            <AppInput
              :model-value="formOverrides[m]?.model ?? ''"
              :placeholder="t('模型（可选）')"
              class="member-cfg-model"
              @update:model-value="setModel(m, String($event))"
            />
          </li>
        </ul>
      </div>

      <template #footer>
        <span class="aops-foot-hint">
          {{ dialogMode === 'edit' ? t('改动只对下一次运行生效') : t('至少选择一名成员后可创建') }}
        </span>
        <AppButton variant="text" class="aops-plain" @click="dialog = false">{{ t('取消') }}</AppButton>
        <AppButton variant="primary" class="btn primary" @click="submit()">
          {{ dialogMode === 'edit' ? t('保存') : t('创建') }}
        </AppButton>
      </template>
    </AppModal>

    <AppModal
      :open="!!deleteTarget"
      :title="t('删除团队 · {0}', [deleteTarget?.name ?? ''])"
      size="sm"
      @close="deleteTarget = null"
    >
      <p class="muted">{{ t('删除后团队不再出现在列表里，也不能再被调度；此前的运行记录会保留可查。') }}</p>
      <p v-if="deleteTarget?.running" class="delete-warn">
        {{ t('该团队正在运行。直接删除不会中断正在跑的子进程；建议先取消运行。') }}
      </p>
      <p v-if="deleteNotice" class="muted">{{ deleteNotice }}</p>
      <template #footer>
        <AppButton variant="text" class="aops-plain" :disabled="deleteBusy" @click="deleteTarget = null">{{ t('放弃') }}</AppButton>
        <AppButton
          v-if="deleteTarget?.running"
          variant="secondary"
          :disabled="deleteBusy"
          @click="cancelActiveForDelete()"
        >
          {{ t('先取消运行') }}
        </AppButton>
        <AppButton variant="danger" :disabled="deleteBusy" @click="confirmDelete()">{{ t('仍要删除') }}</AppButton>
      </template>
    </AppModal>

    <AppModal
      :open="runsOpen"
      :title="t('运行记录 · {0}', [runsTeam?.name ?? ''])"
      size="lg"
      @close="closeRuns()"
    >
      <div class="runs-head">
        <span class="muted">{{ t('打开期间每 2.5 秒自动刷新；成员产出来自真实调度日志。') }}</span>
        <AppButton variant="text" size="sm" :disabled="runsLoading" @click="loadRuns()">{{ t('刷新') }}</AppButton>
      </div>
      <p v-if="runsNotice" class="runs-notice">{{ runsNotice }}</p>

      <!-- 人工关卡：扩展阻塞中的成员在这里放行 / 驳回 -->
      <section v-if="pendingGates.length" class="gate-box">
        <p class="gate-title">{{ t('等待放行 · {0}', [pendingGates.length]) }}</p>
        <div v-for="g in pendingGates" :key="`${g.runId}:${g.member}`" class="gate-row">
          <span class="gate-dot"></span>
          <span class="gate-name">{{ g.label }}</span>
          <code class="gate-run">#{{ g.runId }}</code>
          <AppButton
            variant="primary"
            size="sm"
            :disabled="gateBusy === `${g.runId}:${g.member}`"
            @click="decideGate(g, 'approve')"
          >
            {{ t('放行') }}
          </AppButton>
          <AppButton
            variant="danger"
            size="sm"
            :disabled="gateBusy === `${g.runId}:${g.member}`"
            @click="decideGate(g, 'reject')"
          >
            {{ t('驳回') }}
          </AppButton>
        </div>
      </section>
      <p v-if="!runsEvents.length && !runsLoading" class="runs-empty">
        {{ t('还没有调度记录。让助手执行一次多步任务后，这里会按成员显示状态、耗时与产出。') }}
      </p>
      <div v-for="run in runsGrouped" :key="run.runId" class="run-block">
        <div class="run-head">
          <code>#{{ run.runId }}</code>
          <span v-if="runTokens(run.rows)" class="run-tokens" :title="t('本次运行所有成员的 token 消耗合计')">
            {{ t('消耗 {0} tokens', [fmtTokens(runTokens(run.rows))]) }}
          </span>
          <!-- 状态词口径：运行中优先于「未收口」——live 已算出却只喂取消键，
               团队正在跑时被标成「未收口」，用户读作「卡住了」。统一走基座 .st。 -->
          <span v-if="run.cancelled" class="st warn">{{ t('已取消') }}</span>
          <span v-else-if="run.aborted" class="st bad">{{ t('已中断') }}</span>
          <span v-else-if="run.live" class="st run">{{ t('运行中') }}</span>
          <span v-else-if="run.ended" class="st ok">{{ t('已结束') }}</span>
          <span v-else class="st warn">{{ t('未收口') }}</span>
          <AppButton
            v-if="run.live"
            variant="text"
            size="sm"
            class="run-cancel"
            :disabled="cancelling === run.runId"
            @click="cancelRun(run.runId)"
          >
            {{ cancelling === run.runId ? t('取消中…') : t('取消运行') }}
          </AppButton>
        </div>
        <div v-for="(row, i) in run.rows" :key="i" class="run-row">
          <span
            class="run-dot"
            :class="row.cancelled ? 'live' : row.ok === null ? 'live' : row.ok ? 'ok' : 'bad'"
          ></span>
          <span class="run-name">
            {{ row.label }}
            <i v-if="row.lead" class="run-lead">{{ t('牵头') }}</i>
            <i v-if="row.replay" class="run-replay">{{ t('重放') }}</i>
          </span>
          <span v-if="row.note" class="run-note">{{ row.note }}</span>
          <span v-if="row.duration" class="run-dur">{{ row.duration }}</span>
          <span v-if="row.tokens" class="run-row-tokens" :title="t('该成员 token 消耗')">{{ fmtTokens(row.tokens) }}</span>
          <AppButton
            v-if="row.member"
            size="sm"
            variant="text"
            class="run-replay-btn"
            :title="t('节点级重放：只重跑这一名成员，产出写回运行记录')"
            @click="replayNode(row.member, run.runId)"
          >{{ t('重放此节点') }}</AppButton>
          <!-- 子任务与产出都跨列，放在行内元信息之后，不打乱 grid 自动排布。 -->
          <p v-if="row.subTask" class="run-sub" :title="clampTitle(row.subTask)">{{ t('子任务：{0}', [row.subTask]) }}</p>
          <p v-if="row.output" class="run-output" :title="clampTitle(row.output)">{{ row.output }}</p>
        </div>
      </div>
    </AppModal>
  </section>
</template>

<style src="./TeamsView.css" scoped></style>
