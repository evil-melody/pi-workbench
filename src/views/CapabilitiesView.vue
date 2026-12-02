<script setup lang="ts">
import { t } from '@/i18n'
/**
 * 能力中心 —— 专家 / 技能 / 连接器 / 团队 / 技能池 / 浏览器 的统一入口。
 * 顶部：专家 / 技能 / 连接器 胶囊 tab + 搜索 + 右侧操作区
 * 中间：专家是「左列表 + 右编辑器」，技能是卡片网格，连接器是独立的实例管理面板
 * 数据来自 skills_list / experts_list；连接器走 connectors_* 命令（见 useConnectors）。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { onTablistKeydown } from '@/composables/useTablist'
import { invoke } from '@tauri-apps/api/core'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppButton from '@/components/ui/AppButton.vue'
import AppInput from '@/components/ui/AppInput.vue'
import AppSelect from '@/components/ui/AppSelect.vue'
import AppModal from '@/components/ui/AppModal.vue'
import AppCheckbox from '@/components/ui/AppCheckbox.vue'
import ExpertDraftEditor from '@/components/experts/ExpertDraftEditor.vue'
import ExpertImportDialog from '@/components/experts/ExpertImportDialog.vue'
import BatchPublishDialog from '@/components/experts/BatchPublishDialog.vue'
import ConnectorPanel from '@/components/connectors/ConnectorPanel.vue'
import TeamsView from '@/views/TeamsView.vue'
import SkillPoolView from '@/views/SkillPoolView.vue'
import BrowserView from '@/views/BrowserView.vue'
import PluginsView from '@/views/PluginsView.vue'
import { skillsInstall, skillsInstallFromUrl, skillsUninstall } from '@/composables/useSkills'
import { toolsActivate, toolsList } from '@/composables/useTools'
import { describeConnectorError } from '@/composables/useConnectors'
import { expertsList, expertAvatars, loadExpertAvatar, type ExpertSummary } from '@/composables/useExperts'
import { useBatchPublish } from '@/composables/useBatchPublish'
import { agentTeamsList, agentTeamUpdate, type TeamEntry } from '@/composables/useAgentOps'
import { PI_SESSION_ID, activeProjectId } from '@/composables/useProject'
import { listOf } from '@/utils/ipc'

type Tab = 'expert' | 'skill' | 'connector' | 'team' | 'market' | 'browser' | 'plugin'
type SubTab = 'local' | 'hub'

interface SkillEntry {
  name: string
  description: string
  kind: string
  path: string
  via: string
  scope: string
  /** local | url | kernel */
  origin: string
  version?: string
  author?: string
}

interface Row {
  key: string
  name: string
  desc: string
  version: string
  source: string
  installed: boolean
  roleId?: string
  origin?: string
}

// 页签按使用频度排——装配链路上手先挑专家、再组团队、
// 然后接连接器、最后才翻技能；市场池与浏览器是管理位，沉尾。
const TABS = computed<{ key: Tab; label: string; icon: string }[]>(() => [
  { key: 'expert', label: t('专家'), icon: 'sparkles' },
  { key: 'team', label: t('团队'), icon: 'users' },
  { key: 'connector', label: t('连接器'), icon: 'plug' },
  { key: 'skill', label: t('技能'), icon: 'zap' },
  { key: 'plugin', label: t('插件'), icon: 'puzzle' },
  { key: 'market', label: t('市场池'), icon: 'layers' },
  { key: 'browser', label: t('浏览器'), icon: 'monitor' },
])

const route = useRoute()

/** 只接受已知 tab 名，非法 query 一律回落到默认页，避免出现空白能力中心。
 * 默认落「专家」：侧栏入口叫「专家 · 技能 · 连接器 · 插件」，专家是第一位，
 * WorkBuddy 也是进专家——落技能页等于进门就走错了房间。 */
const TAB_KEYS: Tab[] = ['expert', 'team', 'connector', 'skill', 'plugin', 'market', 'browser']
function tabFromQuery(): Tab {
  const q = route.query.tab
  const value = Array.isArray(q) ? q[0] : q
  return TAB_KEYS.includes(value as Tab) ? (value as Tab) : 'expert'
}

const tab = ref<Tab>(tabFromQuery())
const subTab = ref<SubTab>('local')
const hubNotice = ref('')
const keyword = ref('')
const skills = ref<SkillEntry[]>([])
const connectorCount = ref(0)
const busy = ref(false)
const error = ref('')

const activeTools = ref<string[]>([])
const installing = ref(false)
const showInstallModal = ref(false)
/** path：本地 SKILL.md 路径；url：远端 SKILL.md 直链。 */
const installMode = ref<'path' | 'url'>('path')
const installPath = ref('')
const installProjectScope = ref(false)
const installError = ref('')
const installSuccess = ref('')

/**
 * 内嵌 tab：内容来自运行层视图（团队 / 市场池 / 浏览器），
 * 它们各自带工具栏，外层不再重复渲染「刷新 / 新建」等能力中心按钮。
 */
const isEmbeddedTab = computed(
  () => tab.value === 'team' || tab.value === 'market' || tab.value === 'browser' || tab.value === 'plugin',
)

const installedCount = computed(() => {
  if (tab.value === 'expert') return expertItems.value.length
  if (tab.value === 'skill') return skills.value.length
  if (tab.value === 'connector') return connectorCount.value
  return 0
})

/** SkillHub 子页：不内置市场服务端，因此给一条真实可用的「直链安装」链路而不是假列表。 */
const hubFromUrlCount = computed(() => skills.value.filter((s) => s.origin === 'url').length)

/** 专家域：草稿列表是专家 tab 的左侧栏，选中项交给编辑器。 */
const expertItems = ref<ExpertSummary[]>([])
/** 专家策略写进活动项目目录；没有活动项目时落到用户级。 */
const projects = ref<{ id: string; path: string | null }[]>([])
const expertRoot = computed(
  () => projects.value.find((p) => p.id === activeProjectId.value)?.path ?? null,
)
const activeExpert = ref<string | null>(null)
/** 编辑弹窗：点卡片「编辑」才打开，不再让右侧编辑器常驻。 */
const showEditExpert = ref(false)
const expertViewError = ref('')
/** 真头像缓存：与聊天选择器共用 useExperts 模块级 ref，导入的专家显示包内头像。 */
const expertAvatarsMap = expertAvatars()

const rows = computed<Row[]>(() => {
  if (subTab.value === 'hub') return []
  if (tab.value === 'expert' || tab.value === 'connector') return []
  const k = keyword.value.trim().toLowerCase()
  const match = (text: string) => !k || text.toLowerCase().includes(k)
  return skills.value
    .filter((s) => match(s.name) || match(s.description))
    .map((s) => ({
      key: s.name,
      name: s.name,
      desc: s.description || t('（暂无简介）'),
      // 缺失的版本/来源不再写成「未知 / 本地」：那两行是零信息噪声。
      version: s.version || '',
      source: s.via === 'local' ? '' : s.author || s.via || '',
      installed: true,
      origin: s.origin,
    }))
})

const title = computed(() => {
  if (tab.value === 'expert') return t('专家市场')
  if (tab.value === 'connector') return t('连接器')
  if (tab.value === 'team') return t('多智能体团队')
  if (tab.value === 'market') return t('技能市场池')
  if (tab.value === 'browser') return t('浏览器自动化')
  if (tab.value === 'plugin') return t('插件市场')
  return t('技能市场')
})

async function load() {
  busy.value = true
  error.value = ''
  try {
    skills.value = await listOf(invoke<SkillEntry[]>('skills_list', { root: null }))
  } catch {
    skills.value = []
  }
  try {
    const ts = await toolsList().catch(() => ({ active: [] }))
    activeTools.value = ts.active
  } catch {
    activeTools.value = []
  }
  try {
    projects.value = await listOf(invoke<{ id: string; path: string | null }[]>('projects_list'))
  } catch {
    projects.value = []
  }
  try {
    expertItems.value = await expertsList()
    if (activeExpert.value && !expertItems.value.some((e) => e.id === activeExpert.value)) {
      activeExpert.value = null
    }
    expertViewError.value = ''
    // 只拉有真头像的；并发分批，与选择器共用缓存（同一 id 全站只拉一次）。
    const need = expertItems.value.filter((e) => e.has_avatar && !(e.id in expertAvatarsMap.value))
    for (let i = 0; i < need.length; i += 8) {
      await Promise.all(need.slice(i, i + 8).map((e) => loadExpertAvatar(e.id)))
    }
  } catch (e: any) {
    expertItems.value = []
    expertViewError.value = String(e?.message ?? e)
  }
  busy.value = false
}

const expertDraftCount = computed(() => expertItems.value.length)
const publishedExpertCount = computed(() => expertItems.value.filter((e) => e.published).length)

const batchSelected = ref<Set<string>>(new Set())
const showBatchPublish = ref(false)
const { running: batchRunning, items: batchItems, notice: batchNotice, prepare: prepareBatch, publishAll } =
  useBatchPublish()
const batchCount = computed(() => batchSelected.value.size)

function toggleBatch(id: string, checked: boolean) {
  const next = new Set(batchSelected.value)
  checked ? next.add(id) : next.delete(id)
  batchSelected.value = next
}

function openBatchPublish() {
  const drafts = expertItems.value.filter((e) => !e.published)
  const chosen = batchCount.value
    ? expertItems.value.filter((e) => batchSelected.value.has(e.id) && !e.published)
    : drafts
  if (!chosen.length) return
  if (!batchCount.value) batchSelected.value = new Set(chosen.map((e) => e.id))
  prepareBatch(chosen)
  showBatchPublish.value = true
}

async function onBatchConfirm() {
  const chosen = expertItems.value.filter((e) => batchSelected.value.has(e.id))
  await publishAll(chosen, expertRoot.value)
  await load()
  batchSelected.value = new Set()
}

/** 专家搜索：市场卡片多了之后没有筛选就等于没有。 */
const expertKeyword = ref('')
const filteredExperts = computed(() => {
  const k = expertKeyword.value.trim().toLowerCase()
  if (!k) return expertItems.value
  return expertItems.value.filter(
    (e) =>
      e.name.toLowerCase().includes(k) ||
      e.id.toLowerCase().includes(k) ||
      e.description.toLowerCase().includes(k) ||
      e.tags.some((tag) => tag.toLowerCase().includes(k)),
  )
})

/** 打开编辑弹窗：卡片点「编辑」直达，编辑/发布/删除都在弹窗里完成。 */
function editExpert(id: string) {
  activeExpert.value = id
  showEditExpert.value = true
}

function onEditClosed() {
  showEditExpert.value = false
}

/** 新建专家：只登记 id 并打开编辑器；草稿真正落盘发生在编辑器里点保存之后。 */
const showCreateExpert = ref(false)
const newExpertId = ref('')
const createExpertError = ref('')
/** 外部专家导入弹窗。 */
const showImportExpert = ref(false)

function openImportExpert() {
  importNotice.value = ''
  showImportExpert.value = true
}

/** 导入落盘后刷新列表，并选中第一个真正写入的专家。 */
const importNotice = ref('')
function onExpertsImported(ids: string[]) {
  if (ids.length) {
    activeExpert.value = ids[0]
    importNotice.value = t('已导入 {0} 个专家', [ids.length])
  }
  void load()
}

/** 扫描导入顺手建的团队：团队 tab 是 v-if 挂载，回来时自然重载，只需回执。 */
function onTeamsImported(created: string[], errors: string[]) {
  const parts = [importNotice.value, ...created.map((n) => t('已建团队「{0}」', [n])), ...errors]
    .filter(Boolean)
  importNotice.value = parts.join(' · ')
}

/* ── 装配闭环：专家卡直接入队，不跨页找团队对话框 ──
 * 成员键沿用团队名录的 `e:<专家Id>` 约定（与 team_dispatch 同一坐标系）；
 * 已在队的成员置灰禁选——重复追加会破坏成员唯一性（后端不去重）。 */
const teamRoster = ref<TeamEntry[]>([])
const joinTarget = ref<ExpertSummary | null>(null)
const joinTeamId = ref('')
const joinBusy = ref(false)

async function loadTeamRoster() {
  try {
    teamRoster.value = (await agentTeamsList()).filter((x) => !x.deleted)
  } catch {
    teamRoster.value = []
  }
}

const joinOptions = computed(() => {
  const key = joinTarget.value ? `e:${joinTarget.value.id}` : ''
  return teamRoster.value.map((tm) => ({
    value: tm.id,
    label: tm.name,
    hint: tm.members.includes(key) ? t('已在队') : t('{0} 位成员', [tm.members.length]),
  }))
})

function openJoin(e: ExpertSummary) {
  joinTarget.value = e
  joinTeamId.value = ''
  void loadTeamRoster()
}

async function submitJoin() {
  const e = joinTarget.value
  const tm = teamRoster.value.find((x) => x.id === joinTeamId.value)
  if (!e || !tm) return
  if (tm.members.includes(`e:${e.id}`)) return
  joinBusy.value = true
  try {
    await agentTeamUpdate(
      tm.id,
      tm.name,
      [...tm.members, `e:${e.id}`],
      tm.strategy ?? undefined,
      tm.lead ?? undefined,
      tm.on_failure ?? undefined,
      tm.gates,
      tm.member_overrides,
    )
    importNotice.value = t('「{0}」已加入「{1}」', [e.name || e.id, tm.name])
    joinTarget.value = null
    await loadTeamRoster()
  } catch (err) {
    importNotice.value = describeConnectorError(err, t('加入团队失败'))
  } finally {
    joinBusy.value = false
  }
}

function openCreateExpert() {
  newExpertId.value = ''
  createExpertError.value = ''
  showCreateExpert.value = true
}

function confirmCreateExpert() {
  const raw = newExpertId.value.trim()
  if (!raw) return
  const id = raw.toLowerCase().replace(/[^a-z0-9-_]/g, '-').replace(/^-+|-+$/g, '')
  if (!id) {
    createExpertError.value = t('id 至少需要一个英文字母、数字或连字符')
    return
  }
  showCreateExpert.value = false
  if (expertItems.value.some((e) => e.id === id)) {
    // 已存在就直接打开它的编辑弹窗，避免用同一个 id 造出第二份草稿。
    editExpert(id)
    return
  }
  editExpert(id)
}

/** 编辑器保存后同步左侧列表：修订号变了要立刻反映出来。 */
function onExpertSaved() {
  void load()
}

function onExpertPublished() {
  void load()
}

/** 删除后回列表：被删的专家可能是当前编辑项，弹窗一并关掉再刷新。 */
function onExpertDeleted(id: string) {
  if (activeExpert.value === id) {
    activeExpert.value = null
    showEditExpert.value = false
  }
  void load()
}

/** 最近运行状态：ok / interrupted / error 来自 journal 的 agent_settled。 */
function lastRunLabel(e: ExpertSummary): string {
  const status = e.last_run?.status
  if (!status) return ''
  if (status === 'ok') return t('最近运行成功')
  if (status === 'interrupted') return t('最近运行中断')
  return t('最近运行失败')
}

// 胶囊只装状态词（基座纪律：色彩不做唯一区分，短词跟色），完整语义进 title。
function lastRunShort(e: ExpertSummary): string {
  const status = e.last_run?.status
  if (!status) return ''
  if (status === 'ok') return t('成功')
  if (status === 'interrupted') return t('中断')
  return t('失败')
}

function lastRunTone(e: ExpertSummary): string {
  const status = e.last_run?.status
  if (status === 'ok') return 'ok'
  if (status === 'interrupted') return 'warn'
  return 'bad'
}

function onConnectorNotice(text: string) {
  hubNotice.value = text
  error.value = ''
}

function onConnectorError(e: unknown) {
  error.value = describeConnectorError(e, t('连接器操作失败'))
  hubNotice.value = ''
}

watch(tab, (next) => {
  if (next === 'expert' || next === 'skill') void load()
})

// 兼容来自 /agent-ops/* 的重定向：query 变化时同步切换 tab。
watch(
  () => route.query.tab,
  (q) => {
    const value = Array.isArray(q) ? q[0] : q
    if (value && TAB_KEYS.includes(value as Tab)) tab.value = value as Tab
  },
)

async function installSkill() {
  const value = installPath.value.trim()
  if (!value) return
  installing.value = true
  installError.value = ''
  installSuccess.value = ''
  try {
    const res =
      installMode.value === 'url'
        ? await skillsInstallFromUrl(value, undefined, installProjectScope.value)
        : await skillsInstall(value, undefined, installProjectScope.value)
    installSuccess.value = t('「{0}」已安装{1}{2}', [res.entry.name, res.entry.origin === 'url' ? t('（来自远端链接）') : '', res.needs_restart ? t('，重启内核后生效') : ''])
    hubNotice.value = installSuccess.value
    installPath.value = ''
    await load()
  } catch (e: any) {
    installError.value = String(e?.message ?? e)
  }
  installing.value = false
}

function openInstall(mode: 'path' | 'url') {
  installMode.value = mode
  installError.value = ''
  installSuccess.value = ''
  showInstallModal.value = true
}

/** 卸载确认：window.confirm 是原生阻断框，且样式/焦点不可控，
 * 改为 AppModal 确认流——pendingUninstall 非空即打开。 */
const pendingUninstall = ref<string | null>(null)

function uninstallSkill(name: string) {
  pendingUninstall.value = name
}

async function confirmUninstall() {
  const name = pendingUninstall.value
  if (!name) return
  pendingUninstall.value = null
  try {
    await skillsUninstall(name)
    hubNotice.value = t('「{0}」已卸载，重启内核后生效', [name])
    error.value = ''
  } catch (e: any) {
    error.value = String(e?.message ?? e)
    hubNotice.value = ''
  }
  await load()
}

function switchSub(next: SubTab) {
  subTab.value = next
  hubNotice.value = ''
  if (next === 'hub') void load()
}

onMounted(load)
</script>

<template>
  <section class="wd-market">
    <!-- 标题与说明同带、分类与工具并一带（板 capabilities.html 的 G1 两带制）。 -->
    <div class="market-page-head">
      <div>
        <h1 class="market-title">{{ title }}</h1>
        <p class="market-sub">{{ t('把专家、团队、技能与连接器装进当前项目，随时在对话里调用。') }}</p>
      </div>
      <span v-if="tab === 'expert' || tab === 'skill' || tab === 'connector'" class="installed-badge">
        {{ tab === 'expert'
            ? t('草稿 {0} · 已发布 {1}', [expertDraftCount, publishedExpertCount])
            : t('我安装的 {0}', [installedCount]) }}
      </span>
    </div>

    <header class="market-header">
      <nav class="market-tabs" data-osb-off role="tablist" :aria-label="t('能力分类')" @keydown="onTablistKeydown">
        <AppButton
          v-for="t in TABS"
          :key="t.key"
          variant="tab"
          role="tab"
          :aria-selected="t.key === tab"
          :tabindex="t.key === tab ? 0 : -1"
          class="market-tab"
          :class="{ active: t.key === tab }"
          @click="tab = t.key"
        >
        {{ t.label }}
        </AppButton>
      </nav>

      <div class="market-tools">
        <AppInput v-if="tab === 'skill'" v-model="keyword" :placeholder="t('搜索技能')" />
        <AppInput v-if="tab === 'expert'" v-model="expertKeyword" :placeholder="t('搜索专家')" />
        <AppButton v-if="!isEmbeddedTab" variant="secondary" @click="load">{{ t('刷新') }}</AppButton>
        <AppButton v-if="tab === 'expert'" variant="secondary" @click="openImportExpert">{{ t('+ 导入专家') }}</AppButton>
        <AppButton
          v-if="tab === 'expert'"
          variant="secondary"
          :disabled="expertDraftCount === publishedExpertCount || batchRunning"
          @click="openBatchPublish"
        >{{ t('批量发布') }}<span v-if="batchCount" class="batch-count">{{ batchCount }}</span></AppButton>
        <AppButton v-if="tab === 'expert'" variant="primary" @click="openCreateExpert">{{ t('+ 新建专家') }}</AppButton>
        <AppButton
          v-else-if="tab === 'skill'"
          variant="primary"
          @click="openInstall(subTab === 'hub' ? 'url' : 'path')"
        >
          {{ subTab === 'hub' ? t('+ 从链接安装') : t('+ 添加技能') }}
        </AppButton>
      </div>
    </header>

    <nav v-if="tab === 'skill'" class="sub-tabs" data-osb-off role="tablist" :aria-label="t('技能来源')" @keydown="onTablistKeydown">
      <AppButton
        variant="tab"
        role="tab"
        :aria-selected="subTab === 'local'"
        :tabindex="subTab === 'local' ? 0 : -1"
        class="sub-tab"
        :class="{ active: subTab === 'local' }"
        @click="switchSub('local')"
      >{{ t('本地技能') }}</AppButton>
      <AppButton
        variant="tab"
        role="tab"
        :aria-selected="subTab === 'hub'"
        :tabindex="subTab === 'hub' ? 0 : -1"
        class="sub-tab"
        :class="{ active: subTab === 'hub' }"
        @click="switchSub('hub')"
      >
        SkillHub
      </AppButton>
    </nav>

    <!-- 头部固定，只有内容区滚动；弹窗留在 wrapper 外避免被裁。 -->
    <div class="market-body">

    <!-- 团队：多智能体团队编排 -->
    <section v-if="tab === 'team'" class="agent-ops-embedded-shell">
      <TeamsView embedded />
    </section>

    <!-- 技能池 / 共享市场 -->
    <section v-else-if="tab === 'market'" class="agent-ops-embedded-shell">
      <SkillPoolView embedded />
    </section>

    <!-- 浏览器自动化：与对话右侧「智能体浏览器」同源，此处提供会话与直达入口 -->
    <section v-else-if="tab === 'browser'" class="agent-ops-embedded-shell">
      <BrowserView embedded />
    </section>

    <!-- 插件：扩展与 Pi 托管包管理，从一级页收编进来（侧栏路由 /plugins 保留兜底） -->
    <section v-else-if="tab === 'plugin'" class="agent-ops-embedded-shell">
      <PluginsView embedded />
    </section>

    <!-- 连接器：实例管理面板（列表 + 启停 + 编辑 + 会话级选择） -->
    <section v-else-if="tab === 'connector'" class="connector-shell">
      <ConnectorPanel
        :session-id="PI_SESSION_ID"
        @count="connectorCount = $event"
        @notice="onConnectorNotice"
        @error="onConnectorError"
      />
    </section>

    <!-- 专家：卡片网格只管看与选，编辑进弹窗。 -->
    <section v-else-if="tab === 'expert'" class="expert-grid-shell">
      <div v-if="expertViewError" class="market-counts">{{ expertViewError }}</div>
      <div v-else-if="busy && !expertItems.length" class="market-counts">{{ t('正在读取专家目录…') }}</div>
      <p v-else-if="importNotice" class="expert-list-notice">{{ importNotice }}</p>

      <div v-if="!expertItems.length && !busy" class="empty-state">
        <div class="empty-icon"><AppIcon name="sparkles" :size="20" /></div>
        <p class="empty-title">{{ t('还没有专家') }}</p>
        <p class="empty-hint">{{ t('专家是带一套工作方法的 AI 助手：告诉它角色、边界和交付物，它就能按你的规矩干活。从 WorkBuddy 一键导入，或自己建一个。') }}</p>
        <div class="empty-actions">
          <AppButton variant="primary" @click="openCreateExpert">{{ t('新建专家') }}</AppButton>
          <AppButton variant="secondary" @click="openImportExpert">{{ t('从 WorkBuddy 导入') }}</AppButton>
        </div>
      </div>

      <div v-else-if="!filteredExperts.length" class="empty-state">
        <div class="empty-icon"><AppIcon name="search" :size="20" /></div>
        <p class="empty-title">{{ t('没有匹配的专家') }}</p>
        <p class="empty-hint">{{ t('保留搜索词，可清除后重试。') }}</p>
      </div>

      <div v-else class="market-grid">
        <article v-for="e in filteredExperts" :key="e.id" class="market-card expert-card" :data-selected="batchSelected.has(e.id)">
          <div class="expert-card-head">
            <AppCheckbox
              class="expert-pick"
              :model-value="batchSelected.has(e.id)"
              :label="t('选中发布')"
              :disabled="e.published"
              @update:model-value="toggleBatch(e.id, $event)"
            />
            <span class="expert-avatar" aria-hidden="true">
              <img v-if="expertAvatarsMap[e.id]" :src="expertAvatarsMap[e.id]!" alt="" />
              <template v-else>{{ (e.name || e.id).trim().charAt(0).toUpperCase() }}</template>
            </span>
            <div class="expert-card-id">
              <strong class="card-name" :title="e.name || e.id">{{ e.name || e.id }}</strong>
              <span class="expert-card-sub mono-cell">{{ e.id }}</span>
            </div>
            <span v-if="e.published" class="tag-published st ok">{{ t('已发布') }}</span>
            <span v-else class="tag-draft st">{{ t('草稿') }}</span>
          </div>
          <p class="card-desc">{{ e.description || t('（暂无简介）') }}</p>
          <div class="expert-card-tags">
            <span v-for="tag in e.tags.slice(0, 3)" :key="tag" class="ed-chip">{{ tag }}</span>
            <span class="tag-source" :data-source="e.source">
              {{ e.source === 'imported' ? t('导入') : t('本地创建') }}
            </span>
          </div>
          <div class="expert-card-foot">
            <span class="meta">{{ e.tool_count ? t('{0} 个工具', [e.tool_count]) : t('不限工具') }}</span>
            <span class="expert-foot-right">
              <span v-if="e.last_run" class="expert-run st" :class="lastRunTone(e)" :title="lastRunLabel(e)">{{ lastRunShort(e) }}</span>
              <AppButton variant="secondary" size="sm" class="expert-join-btn" @click="openJoin(e)">
                <AppIcon name="users" :size="13" />
                {{ t('入队') }}
              </AppButton>
              <AppButton variant="secondary" size="sm" class="expert-edit-btn" @click="editExpert(e.id)">
                <AppIcon name="edit" :size="13" />
                {{ t('编辑') }}
              </AppButton>
            </span>
          </div>
        </article>
      </div>

      <BatchPublishDialog
        :open="showBatchPublish"
        :items="batchItems"
        :notice="batchNotice"
        :running="batchRunning"
        @cancel="showBatchPublish = false"
        @confirm="onBatchConfirm"
      />
    </section>

    <template v-else>
      <!-- 计数已在 tab 徽标与「我安装的」里，这行只在加载/异常时说事。 -->
      <div v-if="busy || hubNotice || error" class="market-counts">
        {{ busy ? t('正在读取能力目录…') : hubNotice || error }}
      </div>

      <!-- SkillHub：不内置市场服务端，给一条真实可用的直链安装链路 -->
      <section v-if="subTab === 'hub'" class="hub-panel">
        <h2>{{ t('从任意 SKILL.md 直链安装') }}</h2>
        <p class="hub-lead">{{ t('本应用不内置远端技能市场服务端：任何能给出 SKILL.md 直链的来源（raw 链接、自建市场、 gist）都能在此一键安装。下载后会与本地导入走同一套校验与落盘规则，装到') }}<code>{{ t('skills/<名称>/SKILL.md') }}</code>{{ t('，内核重启后生效。') }}</p>
        <div class="hub-actions">
          <AppButton variant="primary" @click="openInstall('url')">{{ t('+ 从链接安装') }}</AppButton>
          <span class="hub-stat">{{ t('已通过链接安装 {0} 个，本地导入 {1} 个', [hubFromUrlCount, skills.filter((s) => s.origin === 'local').length]) }}</span>
        </div>
        <p v-if="hubNotice" class="hub-notice">{{ hubNotice }}</p>
      </section>

      <div v-if="!rows.length" class="empty-state">
        <div class="empty-icon"><AppIcon name="puzzle" :size="20" /></div>
        <p class="empty-title">{{ keyword ? t('没有匹配的结果') : t('还没有技能') }}</p>
        <p class="empty-hint">
          {{ keyword ? t('保留搜索词，可清除后重试。') : t('技能是本地 SKILL.md 文件，可从链接安装或放入用户级技能目录后刷新。') }}
        </p>
        <div class="empty-actions">
          <AppButton variant="primary" @click="openInstall(subTab === 'hub' ? 'url' : 'path')">
            {{ subTab === 'hub' ? t('从链接安装') : t('添加技能') }}
          </AppButton>
          <AppButton variant="secondary" @click="load">{{ t('刷新') }}</AppButton>
        </div>
      </div>

      <div v-else class="market-grid">
        <article
          v-for="r in rows"
          :key="r.key"
          class="market-card"
        >
          <AppButton
            v-if="subTab === 'local'"
            variant="icon"
            class="card-install"
            :title="t('卸载该技能')"
            @click.stop="uninstallSkill(r.name)"
          >
            <AppIcon name="trash" :size="15" />
          </AppButton>
          <span v-else class="card-install-state">
            <AppIcon name="check" :size="14" />
          </span>
          <div class="card-top">
            <strong class="card-name" :title="r.name">{{ r.name }}</strong>
          </div>
          <p class="card-desc">{{ r.desc }}</p>
          <div v-if="r.origin === 'url' || r.version || r.source" class="card-foot">
            <span v-if="r.origin === 'url'" class="meta origin-url">{{ t('来自链接') }}</span>
            <span v-if="r.version" class="meta">{{ t('版本 {0}', [r.version]) }}</span>
            <span v-if="r.source" class="meta">{{ t('来源 {0}', [r.source]) }}</span>
          </div>
        </article>
      </div>
    </template>

    </div>

    <AppModal
      v-model:open="showCreateExpert"
      :title="t('新建专家')"
      size="sm"
      @close="showCreateExpert = false"
    >
      <div class="install-form">
        <label>
          <span>{{ t('专家 id') }}</span>
          <AppInput
            v-model="newExpertId"
            :placeholder="t('例如：code-review（英文、唯一标识）')"
            mono
            @keydown.enter="confirmCreateExpert"
          />
        </label>
        <p v-if="createExpertError" class="form-error">{{ createExpertError }}</p>
        <p class="form-hint">{{ t('只登记 id 并打开编辑器，此时还没有落盘；在编辑器里点「保存草稿」后才会写入， 再走一次显式确认才会发布到 Pi 的角色文件。') }}</p>
      </div>
      <template #footer>
        <AppButton variant="secondary" @click="showCreateExpert = false">{{ t('取消') }}</AppButton>
        <AppButton
          variant="primary"
          :disabled="!newExpertId.trim()"
          @click="confirmCreateExpert"
        >{{ t('打开编辑器') }}</AppButton>
      </template>
    </AppModal>

    <ExpertImportDialog
      :open="showImportExpert"
      :existing-ids="expertItems.map((e) => e.id)"
      @close="showImportExpert = false"
      @imported="onExpertsImported"
      @teams-created="onTeamsImported"
    />

    <!-- 专家编辑弹窗：整表单进 720px 对话框，列表页保持干净。 -->
    <AppModal
      :open="showEditExpert && !!activeExpert"
      :title="t('编辑专家')"
      size="page"
      @close="onEditClosed"
    >
      <div class="ed-modal-shell">
        <ExpertDraftEditor
          v-if="activeExpert"
          :expert-id="activeExpert"
          :project-root="expertRoot"
          @saved="onExpertSaved"
          @published="onExpertPublished"
          @deleted="onExpertDeleted"
        />
      </div>
    </AppModal>

    <AppModal
      v-model:open="showInstallModal"
      :title="installMode === 'url' ? t('从链接安装技能') : t('添加技能')"
      size="md"
      @close="showInstallModal = false"
    >
      <div class="install-form">
        <label>
          <span>{{ installMode === 'url' ? t('SKILL.md 直链') : t('技能路径') }}</span>
          <AppInput
            v-model="installPath"
            :placeholder="installMode === 'url' ? 'https://…/SKILL.md' : t('粘贴 SKILL.md 或技能目录的绝对路径')"
            mono
          />
        </label>
        <label class="scope-check">
          <AppCheckbox
            v-model="installProjectScope"
            :label="t('安装到当前项目（无项目时落到用户级）')"
          />
        </label>
        <p v-if="installError" class="form-error">{{ installError }}</p>
        <p v-if="installSuccess" class="form-success">{{ installSuccess }}</p>
        <p class="form-hint">
          {{ installMode === 'url'
              ? t('只接受 http/https 直链，单文件上限 1 MiB；下载后会校验 frontmatter，不合法不会落盘。')
              : t('路径需指向 SKILL.md 文件或包含 SKILL.md 的目录。') }}
        </p>
      </div>
      <template #footer>
        <AppButton variant="secondary" @click="showInstallModal = false">{{ t('取消') }}</AppButton>
        <AppButton variant="primary" :disabled="installing || !installPath.trim()" @click="installSkill">
          {{ installing ? t('安装中…') : t('安装') }}
        </AppButton>
      </template>
    </AppModal>

    <!-- 卸载确认（原 window.confirm 原生阻断框） -->
    <AppModal
      :open="!!pendingUninstall"
      :title="t('卸载技能')"
      size="sm"
      @close="pendingUninstall = null"
    >
      <p class="form-hint">{{ t('确定卸载技能「{0}」？将删除其 SKILL.md，内核重启后生效。此操作不可撤销。', [pendingUninstall]) }}</p>
      <template #footer>
        <AppButton variant="secondary" @click="pendingUninstall = null">{{ t('取消') }}</AppButton>
        <AppButton variant="danger" @click="confirmUninstall">{{ t('确认卸载') }}</AppButton>
      </template>
    </AppModal>

    <!-- 装配闭环：专家卡直接入队，成员键 `e:<id>` 与名录同系 -->
    <AppModal
      :open="!!joinTarget"
      :title="t('加入团队')"
      size="sm"
      @close="joinTarget = null"
    >
      <p class="form-hint">{{ t('把「{0}」追加为团队成员；下次调度生效。', [joinTarget?.name || joinTarget?.id || '']) }}</p>
      <label class="install-field">
        <span>{{ t('选择团队') }}</span>
        <AppSelect v-model="joinTeamId" :options="joinOptions" :placeholder="t('选一个团队')" />
      </label>
      <p v-if="!teamRoster.length" class="form-hint">{{ t('还没有团队——先去「团队」页签建一个。') }}</p>
      <template #footer>
        <AppButton variant="secondary" @click="joinTarget = null">{{ t('取消') }}</AppButton>
        <AppButton variant="primary" :disabled="!joinTeamId || joinBusy || !teamRoster.length" @click="submitJoin">{{ t('加入') }}</AppButton>
      </template>
    </AppModal>
  </section>
</template>

<style src="./CapabilitiesView.css" scoped></style>
