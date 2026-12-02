<script setup lang="ts">
import { t } from '@/i18n'
import { computed, onMounted, ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { useRouter } from 'vue-router'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppModal from '@/components/ui/AppModal.vue'
import AppButton from '@/components/ui/AppButton.vue'
import AppInput from '@/components/ui/AppInput.vue'
import AppSelect, { type SelectOption } from '@/components/ui/AppSelect.vue'
import AppCheckbox from '@/components/ui/AppCheckbox.vue'
import { describeIpcError } from '@/composables/useRuntime'
import { useBackground, type CloseAction } from '@/composables/useBackground'
import { onTablistKeydown } from '@/composables/useTablist'
import { setLocalePreference } from '@/i18n'
import {
  currentFontScale,
  currentTheme,
  setFontScale,
  setTheme,
  watchSystemTheme,
  type FontScale,
  type Theme,
} from '@/theme'
import { APP_NAME, APP_VERSION, PI_VERSION } from '@/version'

/**
 * 只留本机真实设置：跳到资料库/能力/对话的说明卡全删（入口在侧栏），
 * 同内容的分区合并（外观←个性化、桌面←设备连接、工具←对话流）。
 */
type Tab =
  | 'general'
  | 'usage'
  | 'appearance'
  | 'shortcuts'
  | 'about'
  | 'memory'
  | 'device'
  | 'flow'
  | 'desktop'
  | 'tools'
  | 'permissions'

interface SettingsNavItem {
  id: Tab
  label: string
  icon: string
  /** 危险区标记：侧栏红字警示 + 分区顶部横幅，不可逆开关提前把代价说清楚。 */
  danger?: boolean
}

interface SettingsNavGroup {
  label: string
  items: SettingsNavItem[]
}

const navGroups = computed<SettingsNavGroup[]>(() => [
  {
    label: t('设置'),
    items: [
      { id: 'general', label: t('通用'), icon: 'settings' },
      { id: 'usage', label: t('用量统计'), icon: 'chart' },
      { id: 'appearance', label: t('外观'), icon: 'sun' },
      { id: 'shortcuts', label: t('快捷键'), icon: 'list' },
      { id: 'about', label: t('关于'), icon: 'info' },
    ],
  },
  {
    label: t('功能'),
    items: [
      { id: 'memory', label: t('记忆与进化'), icon: 'book' },
      { id: 'desktop', label: t('桌面与启动'), icon: 'monitor' },
      { id: 'tools', label: t('工具激活'), icon: 'tool' },
    ],
  },
  {
    label: t('数据与安全'),
    items: [
      { id: 'permissions', label: t('高级权限'), icon: 'lock', danger: true },
    ],
  },
])

const allNavItems = computed(() => navGroups.value.flatMap((g) => g.items))
const currentTitle = computed(() => allNavItems.value.find((i) => i.id === tab.value)?.label ?? '')

/** 顶部搜索：命中标题或说明的分区收进侧栏；无命中给空态。空组不渲染标题。 */
const searchQuery = ref('')
const filteredGroups = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  if (!q) return navGroups.value
  return navGroups.value
    .map((g) => ({
      ...g,
      items: g.items.filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          (navDescriptions[item.id] ?? '').toLowerCase().includes(q) ||
          g.label.toLowerCase().includes(q),
      ),
    }))
    .filter((g) => g.items.length)
})
const filteredNav = computed(() => filteredGroups.value.flatMap((g) => g.items))
// 当前分区被搜索滤掉时跳到首个命中项，右侧内容永远对得上侧栏选中态。
watch(filteredNav, (list) => {
  if (list.length && !list.some((item) => item.id === tab.value)) tab.value = list[0].id
})

/* 搜索关键词是检索数据，非 UI 文案：中英双份词元参与匹配。 */
const navDescriptions: Partial<Record<Tab, string>> = {
  general: '界面语言 归档 下载源 language archive download', // i18n-ignore
  usage: '用量 token 消耗 历史 统计 cost usage history', // i18n-ignore
  appearance: '主题 字号 浅色 深色 theme font size appearance', // i18n-ignore
  shortcuts: '键盘 命令面板 ⌘K keyboard', // i18n-ignore
  about: '版本 内核 桌面壳 version', // i18n-ignore
  memory: '记忆 进化 归档 云端 本地 memory evolution archive', // i18n-ignore
  desktop: '关窗 后台 驻留 登录项 启动 close window launch at login', // i18n-ignore
  tools: '白名单 工具 tool allowlist', // i18n-ignore
  permissions: '完全访问 风险 审批 full access risky approval', // i18n-ignore
}

type LanguageChoice = 'system' | 'zh-CN' | 'en-US'
type ThemeChoice = 'system' | Theme

/**
 * 设置页视角的 AppSettings：模型字段（models / catalog_providers /
 * managed_providers / default_model_id / pi_bin）的唯一编辑者是「模型」页的
 * ModelSettingsPanel；本页只声明自己拥有的字段，fullSettings 用 ...rawSettings
 * 把磁盘上的模型字段原样带回，不碰它们——双源写盘会互相覆盖。
 */
interface AppSettings {
  [key: string]: unknown
  theme?: string
  language?: string | null
  /** 会话产物自动归档；null/缺省 = 开启。 */
  auto_archive_artifacts?: boolean | null
  /** 本地模型下载源；null/缺省 = 默认镜像。 */
  download_source?: string | null
  /** 完全访问权限：true = 风险命令免审批；缺省按 false。 */
  full_access?: boolean
}

interface DownloadSourceInfo {
  endpoint: string
  mode: 'mirror' | 'official' | 'custom'
  origin: 'settings' | 'env' | 'default'
  mirror: string
  official: string
  active_tasks: number
}

const tab = ref<Tab>('general')
const router = useRouter()

/** macOS 显示 ⌘，其它平台显示 Ctrl（与 App.vue 的平台判定同一口径）。 */
const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/i.test(navigator.platform)

/** 快捷键只列真实存在的消费点（CommandPalette / composer 回车 / Esc），不臆造。 */
const shortcutRows = computed<{ keys: string; label: string }[]>(() => [
  { keys: IS_MAC ? '⌘K' : 'Ctrl+K', label: t('打开命令面板') },
  { keys: t('Enter'), label: t('发送消息（输入框）') },
  { keys: t('Shift+Enter'), label: t('换行') },
  { keys: t('Esc'), label: t('关闭菜单、弹窗与命令面板') },
])

/** 设置改为弹窗后，关闭即回到进入前的页面；直接打开该路由时退回会话页。 */
function closeSettings() {
  if (window.history.length > 1) router.back()
  else router.push('/chat')
}
// message / error 是全页共享的反馈位：模型分区迁出后，本页仍有余留写点
// （toggleTool、changeFullAccess、persistDownloadSource、load），不能删。
// saving / testing / loading 只服务模型表单，随分区一并迁走。
const message = ref('')
const error = ref('')
const toolError = ref('')

/* ── 语言 ────────────────────────────────────────────────── */
const language = ref<LanguageChoice>('system')
/** 会话产物自动归档：默认开启，关闭后后端也不再接收归档任务。 */
const autoArchive = ref(true)
const rawSettings = ref<AppSettings | null>(null)

/* ── 外观（1:1 WorkBuddy 设置「外观」：浅色/深色/跟随系统）────────── */
/** theme.ts 的 localStorage 选择是生效源；'system' = 清掉显式选择跟系统走。 */
const themeChoice = ref<ThemeChoice>('system')

const themeOptions = computed<SelectOption[]>(() => [
  { value: 'system', label: t('跟随系统'), hint: t('按系统深浅色自动切换') },
  { value: 'light', label: t('浅色') },
  { value: 'dark', label: t('深色') },
])

function readThemeChoice(): ThemeChoice {
  const saved = localStorage.getItem('pi-workbench:theme')
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

function applyThemeChoice(value: string) {
  const choice = value === 'light' || value === 'dark' ? value : 'system'
  themeChoice.value = choice
  if (choice === 'system') {
    localStorage.removeItem('pi-workbench:theme')
    const sys = currentTheme()
    document.documentElement.dataset.theme = sys
    // 窗口底色也要同步：theme.ts 的 syncWindowTheme 是私有函数，这里直接补一次 IPC。
    invoke('window_set_theme', { theme: sys }).catch(() => undefined)
  } else {
    setTheme(choice)
  }
}

/* ── 字号（1:1 WorkBuddy 设置「字号」：全站走同一阶梯，改因子等比缩放）── */
const fontScale = ref<FontScale>('md')

const fontScaleOptions = computed<SelectOption[]>(() => [
  { value: 'sm', label: t('小'), hint: t('约 90% 缩放') },
  { value: 'md', label: t('标准'), hint: t('默认大小') },
  { value: 'lg', label: t('大'), hint: t('约 110% 缩放') },
  { value: 'xl', label: t('特大'), hint: t('约 120% 缩放') },
])

function applyFontScaleChoice(value: string) {
  const choice: FontScale = value === 'sm' || value === 'lg' || value === 'xl' ? value : 'md'
  fontScale.value = choice
  setFontScale(choice)
}

/* ── 权限（1:1 WorkBuddy 设置「权限」：默认 / 完全访问）────────────── */
/** 消费点在 agent-tool-gate：开启后交互路径的风险命令免审批；灾难黑名单与受保护路径仍拦。 */
const fullAccess = ref(false)
const fullAccessSaving = ref(false)

async function changeFullAccess(value: boolean) {
  fullAccessSaving.value = true
  const prev = fullAccess.value
  fullAccess.value = value
  try {
    const settings = { ...fullSettings(), full_access: value }
    await invoke('settings_save', { settings })
    rawSettings.value = settings
  } catch (e) {
    fullAccess.value = prev
    error.value = describeIpcError(e, t('保存权限设置'))
  } finally {
    fullAccessSaving.value = false
  }
}

/* ── 本地模型下载源 ──────────────────────────────────────── */
const downloadMode = ref<'mirror' | 'official' | 'custom'>('mirror')
const downloadCustom = ref('')
const downloadSource = ref<DownloadSourceInfo | null>(null)
const downloadNote = ref('')

const downloadSourceOptions = computed<SelectOption[]>(() => [
  { value: 'mirror', label: t('国内镜像（推荐）'), hint: 'hf-mirror.com' },
  { value: 'official', label: t('直连官方'), hint: 'huggingface.co' },
  { value: 'custom', label: t('自定义'), hint: t('填写兼容 HuggingFace 的镜像地址') },
])

const downloadSourceLabel = computed(() => {
  const s = downloadSource.value
  if (!s) return '—'
  const name =
    s.mode === 'mirror' ? t('国内镜像') : s.mode === 'official' ? t('直连官方') : t('自定义')
  return `${s.endpoint}（${name}）`
})

async function refreshDownloadSource() {
  try {
    const info = await invoke<DownloadSourceInfo>('local_download_source')
    downloadSource.value = info
    downloadMode.value = info.mode
    if (info.mode === 'custom') downloadCustom.value = info.endpoint
    return info
  } catch {
    return null
  }
}

/**
 * 下载源是任务级快照：这里只改「新任务」的源，正在跑的任务继续用启动时的地址。
 * 因此在途任务数 > 0 时把话说清楚，避免用户以为已经换源。
 */
async function persistDownloadSource(endpoint: string) {
  downloadNote.value = ''
  try {
    const settings = { ...fullSettings(), download_source: endpoint }
    await invoke('settings_save', { settings })
    rawSettings.value = settings
    const info = await refreshDownloadSource()
    if (info && info.active_tasks > 0) {
      downloadNote.value = t(
        '有 {n} 个任务正在用原地址继续下载，新任务才使用 {source}。如需立即换源，请到模型页取消后重新下载。',
        { n: info.active_tasks, source: endpoint },
      )
    }
  } catch (e) {
    error.value = describeIpcError(e, t('保存设置'))
  }
}

function changeDownloadSource(value: string) {
  const mode = value === 'official' ? 'official' : value === 'custom' ? 'custom' : 'mirror'
  downloadMode.value = mode
  if (mode === 'custom') {
    if (!downloadCustom.value) downloadCustom.value = downloadSource.value?.endpoint ?? ''
    return
  }
  const endpoint =
    mode === 'mirror'
      ? (downloadSource.value?.mirror ?? 'https://hf-mirror.com')
      : (downloadSource.value?.official ?? 'https://huggingface.co')
  void persistDownloadSource(endpoint)
}

function applyCustomSource() {
  const url = downloadCustom.value.trim()
  if (!url) {
    error.value = t('下载源地址不能为空')
    return
  }
  void persistDownloadSource(url)
}

const languageOptions = computed<SelectOption[]>(() => [
  { value: 'system', label: t('跟随系统'), hint: t('按系统语言自动选择中文或英文') },
  { value: 'zh-CN', label: t('简体中文') },
  { value: 'en-US', label: 'English' },
])

/**
 * settings_save 是整包覆盖：先把读到的原始设置存下来，保存时整体回写。
 * 融合后本页不再声明任何模型字段——models / catalog_providers /
 * managed_providers / default_model_id / pi_bin 由 ...rawSettings 从磁盘原样带回，
 * 唯一编辑者是「模型」页的 ModelSettingsPanel（它保存前同样先读回磁盘再合并）。
 */
function fullSettings(): AppSettings {
  return {
    ...(rawSettings.value ?? {}),
    language: language.value === 'system' ? null : language.value,
    auto_archive_artifacts: autoArchive.value,
    full_access: fullAccess.value,
  }
}

/** 自动归档是独立开关，改完立即落盘；失败时回滚勾选状态。 */
async function changeAutoArchive(value: boolean) {
  autoArchive.value = value
  try {
    const settings = fullSettings()
    await invoke('settings_save', { settings })
    rawSettings.value = settings
  } catch (e) {
    autoArchive.value = !value
    error.value = describeIpcError(e, t('保存设置'))
  }
}

async function changeLanguage(value: string) {
  language.value = value === 'zh-CN' || value === 'en-US' ? value : 'system'
  setLocalePreference(language.value === 'system' ? null : language.value)
  try {
    const settings = fullSettings()
    await invoke('settings_save', { settings })
    rawSettings.value = settings
    await invoke('tray_relocalize').catch(() => undefined)
  } catch (e) {
    error.value = describeIpcError(e, t('保存设置'))
  }
}

/* ── 后台与启动（关窗行为 / 登录项）────────────────────────── */
const { info: bgInfo, refresh: refreshBackground, setCloseAction, setAutostart } =
  useBackground()
const bgError = ref('')

const closeActionOptions = computed<SelectOption[]>(() => [
  { value: 'ask', label: t('每次询问'), hint: t('首次关闭后记住选择') },
  { value: 'background', label: t('驻留后台继续执行'), hint: t('关窗只隐藏，定时任务照常调度') },
  { value: 'quit', label: t('直接退出'), hint: t('停止调度并清理预授权策略') },
])

async function loadBackground() {
  bgError.value = ''
  try {
    await refreshBackground()
  } catch (e) {
    bgError.value = describeIpcError(e, t('读取后台设置'))
  }
}

async function changeCloseAction(value: string) {
  bgError.value = ''
  try {
    await setCloseAction(value as CloseAction)
  } catch (e) {
    bgError.value = describeIpcError(e, t('更新关窗行为'))
    await loadBackground()
  }
}

async function toggleAutostart(value: boolean) {
  bgError.value = ''
  try {
    await setAutostart(value)
  } catch (e) {
    bgError.value = describeIpcError(e, t('更新登录项'))
    await loadBackground()
  }
}

async function load() {
  try {
    const s = await invoke<AppSettings>('settings_load')
    rawSettings.value = s
    language.value = s.language === 'zh-CN' || s.language === 'en-US' ? s.language : 'system'
    autoArchive.value = s.auto_archive_artifacts !== false
    fullAccess.value = s.full_access === true
    themeChoice.value = readThemeChoice()
    fontScale.value = currentFontScale()
    message.value = ''
    error.value = ''
  } catch (e) {
    error.value = describeIpcError(e, t('读取设置'))
  }
}

/* ── 用量统计（本机 journal 历史，跨会话累计）───────────────────── */
interface UsageEntryRow {
  provider: string
  model: string
  calls: number
  input: number
  output: number
  cache_read: number
  cache_write: number
  total_tokens: number
  cost_total: number
}
interface UsageSummaryData {
  entries: UsageEntryRow[]
  total_calls: number
  total_tokens: number
  total_cost: number
  first_ts_ms: number | null
  last_ts_ms: number | null
}
const EMPTY_USAGE: UsageSummaryData = {
  entries: [],
  total_calls: 0,
  total_tokens: 0,
  total_cost: 0,
  first_ts_ms: null,
  last_ts_ms: null,
}

/** 时间窗：全部 / 近 7 天 / 近 30 天。since_ms 交给后端过滤，前端不自己筛事件。 */
const usageRange = ref('all')
const usageRangeOptions = computed<SelectOption[]>(() => [
  { value: 'all', label: t('全部时间') },
  { value: '7d', label: t('近 7 天') },
  { value: '30d', label: t('近 30 天') },
])
const usage = ref<UsageSummaryData>(EMPTY_USAGE)
const usageError = ref('')
const usageLoading = ref(false)

async function loadUsage() {
  usageLoading.value = true
  usageError.value = ''
  const days = usageRange.value === '7d' ? 7 : usageRange.value === '30d' ? 30 : 0
  const since_ms = days ? Date.now() - days * 86_400_000 : null
  try {
    usage.value = await invoke<UsageSummaryData>('governance_usage', { since_ms })
  } catch (e) {
    usage.value = EMPTY_USAGE
    usageError.value = describeIpcError(e, t('读取用量统计'))
  } finally {
    usageLoading.value = false
  }
}

/** token 数按 k 缩写：1234 → 1.2k；保留原始数字给 title 兜底。 */
function formatTokens(n: number): string {
  if (n < 1000) return String(n)
  const k = (n / 1000).toFixed(1).replace(/\.0$/, '')
  return `${k}k`
}

/** 计价表单位由内核给定，前端不臆造币种符号。 */
function formatCost(n: number): string {
  return n > 0 ? n.toFixed(2) : '—'
}

function formatUsageTime(ms: number | null): string {
  return ms ? new Date(ms).toLocaleDateString() : '—'
}

// Tools tab
const tools = ref<{ name: string; description: string; active: boolean }[]>([])
const toolSet = ref<{ active: string[] }>({ active: [] })

async function loadTools() {
  // 浏览器预览下 invoke 会 reject；不接住就是未处理的 Promise，页面直接抛异常。
  try {
    const set = await invoke<{ active: string[]; catalog: string[] }>('tools_list')
    toolSet.value = set
    tools.value = set.catalog.map((name) => ({
      name,
      description: toolDescription(name),
      active: set.active.includes(name),
    }))
  } catch (e) {
    tools.value = []
    toolError.value = describeIpcError(e, t('读取工具列表'))
  }
}

function toolDescription(name: string) {
  const map: Record<string, string> = {
    read: t('读取项目文件内容'),
    bash: t('执行 Shell 命令'),
    edit: t('编辑项目文件'),
    write: t('写入新文件'),
    search: t('在项目中搜索'),
    browser: t('操作智能体浏览器'),
    python: t('执行 Python 代码'),
  }
  return map[name] ?? name
}

async function toggleTool(name: string, nextActive: boolean) {
  try {
    const set = await invoke<{ active: string[]; catalog: string[] }>('tools_activate', {
      tools: [name],
      enable: nextActive,
    })
    toolSet.value = set
    tools.value = tools.value.map((x) => ({ ...x, active: set.active.includes(x.name) }))
    toolError.value = ''
    // 白名单只在启动时读入，改完重启内核才生效；内核没在跑时后端会跳过。
    const restarted = await invoke<boolean>('pi_restart').catch(() => false)
    message.value = restarted ? t('工具白名单已更新，内核已重启生效') : t('工具白名单已更新')
  } catch (e) {
    toolError.value = describeIpcError(e, t('更新工具白名单'))
  }
}

onMounted(() => {
  load()
  loadTools()
  void loadBackground()
  void refreshDownloadSource()
  void loadUsage()
})
</script>

<template>
  <AppModal :open="true" :title="t('设置')" size="page" @close="closeSettings">
    <div class="settings-body">
      <aside class="settings-tabs">
        <!-- 1:1 WorkBuddy 设置页：侧栏顶部搜索框，按分区标题/说明过滤 -->
        <div class="settings-search">
          <AppIcon name="search" :size="14" />
          <input
            v-model="searchQuery"
            type="search"
            :placeholder="t('搜索设置')"
            :aria-label="t('搜索设置')"
          />
        </div>
        <div class="settings-nav" data-osb-off role="tablist" :aria-label="t('设置分区')" @keydown="onTablistKeydown">
          <template v-for="group in filteredGroups" :key="group.label">
            <p class="settings-nav-group">{{ group.label }}</p>
            <AppButton
              v-for="item in group.items"
              :key="item.id"
              variant="tab"
              role="tab"
              :aria-selected="tab === item.id"
              :tabindex="tab === item.id ? 0 : -1"
              :class="{ active: tab === item.id, danger: item.danger }"
              @click="tab = item.id"
            >
              <AppIcon :name="item.icon" :size="16" />
              <span>{{ item.label }}</span>
            </AppButton>
          </template>
          <p v-if="!filteredNav.length" class="settings-nav-empty">{{ t('没有匹配的分区') }}</p>
        </div>
      </aside>

      <main class="settings-main">
        <section v-if="tab === 'general'" class="settings-section">
          <h2>{{ currentTitle }}</h2>
          <p class="section-desc">{{ t('界面语言只影响 Pi Workbench 的界面与系统提示，不改变模型输出。切换语言不会重启内核。') }}</p>
          <label class="field inline">
            <span>{{ t('界面语言') }}</span>
            <AppSelect
              :model-value="language"
              :options="languageOptions"
              width="220px"
              @update:model-value="changeLanguage"
            />
          </label>
          <label class="field inline">
            <AppCheckbox
              :model-value="autoArchive"
              :label="t('会话结束后自动把产物归档进资料库')"
              @update:model-value="changeAutoArchive"
            />
          </label>
          <label class="field inline">
            <span>{{ t('模型下载源') }}</span>
            <AppSelect
              :model-value="downloadMode"
              :options="downloadSourceOptions"
              width="220px"
              @update:model-value="changeDownloadSource"
            />
          </label>
          <label v-if="downloadMode === 'custom'" class="field full">
            <span>{{ t('自定义下载源（兼容 HuggingFace 的镜像地址）') }}</span>
            <div class="password-row">
              <AppInput v-model="downloadCustom" placeholder="https://hf-mirror.com" class="flex" />
              <AppButton type="button" variant="secondary" @click="applyCustomSource">
                {{ t('应用') }}
              </AppButton>
            </div>
          </label>
          <p class="bg-hint">
            {{ t('当前下载源：{source}。切换只影响新任务，正在下载的任务继续使用启动时的地址。', { source: downloadSourceLabel }) }}
          </p>
          <p v-if="downloadNote" class="form-message">{{ downloadNote }}</p>
          <p v-if="error" class="form-message err">{{ error }}</p>
        </section>

        <section v-else-if="tab === 'appearance'" class="settings-section">
          <h2>{{ currentTitle }}</h2>
          <p class="section-desc">{{ t('界面配色与字号立即生效并持久保存；「跟随系统」会随系统深浅色自动切换。') }}</p>
          <label class="field inline">
            <span>{{ t('主题') }}</span>
            <AppSelect
              :model-value="themeChoice"
              :options="themeOptions"
              width="220px"
              @update:model-value="applyThemeChoice"
            />
          </label>
          <label class="field inline">
            <span>{{ t('字号') }}</span>
            <AppSelect
              :model-value="fontScale"
              :options="fontScaleOptions"
              width="220px"
              @update:model-value="applyFontScaleChoice"
            />
          </label>
        </section>

        <section v-else-if="tab === 'permissions'" class="settings-section">
          <h2>{{ currentTitle }}</h2>
          <!-- 危险区隔离：放开审批是削弱防线，代价先于开关说清楚。 -->
          <p class="settings-danger-banner" role="note">
            <AppIcon name="alert-triangle" :size="14" />
            {{ t('危险设置：开启后 Agent 不再逐条请示，误操作的后果由你承担。') }}
          </p>
          <p class="section-desc">{{ t('Agent 执行风险操作（删除文件、提权、写项目外路径等）时的确认方式。') }}</p>
          <label class="field inline">
            <AppCheckbox
              :model-value="fullAccess"
              :disabled="fullAccessSaving"
              :label="t('完全访问权限：风险操作不再逐条询问')"
              @update:model-value="changeFullAccess"
            />
          </label>
          <p class="bg-hint">
            {{ fullAccess
              ? t('已开启：风险命令直接执行。灾难命令（rm -rf / 强推远端 / curl 管道执行 / 写块设备）与受保护路径（/etc、~/.ssh、.env 等）仍然强制拦截。')
              : t('默认模式：风险命令需要逐条审批（90 秒无响应自动拒绝）。灾难命令与受保护路径始终拦截。') }}
          </p>
        </section>

        <section v-else-if="tab === 'tools'" class="settings-section">
          <h2>{{ currentTitle }}</h2>
          <p class="section-desc">{{ t('以下工具会写入 Pi 内核的 defaultTools 白名单。改动保存后需重启内核生效。') }}</p>
          <p v-if="message" class="form-message ok">{{ message }}</p>
          <p v-if="toolError" class="form-message err">{{ toolError }}</p>
          <div class="tools-list">
            <div v-for="t in tools" :key="t.name" class="tool-row">
              <AppCheckbox v-model="t.active" :label="t.name" @update:model-value="(v) => toggleTool(t.name, v)" />
              <span class="tool-desc">{{ t.description }}</span>
            </div>
          </div>
        </section>

        <section v-else-if="tab === 'desktop'" class="settings-section">
          <h2>{{ currentTitle }}</h2>
          <p class="section-desc">{{ t('关闭主窗口后如何处理，以及是否随系统登录自动启动。驻留后台时调度器保持运行， 托盘菜单可随时打开主窗口、暂停主动任务或彻底退出。') }}</p>

          <div class="bg-card">
            <label class="field full">
              <span>{{ t('关闭主窗口时') }}</span>
              <AppSelect
                :model-value="bgInfo?.close_action ?? 'ask'"
                :options="closeActionOptions"
                width="100%"
                @update:model-value="changeCloseAction"
              />
            </label>
            <p class="bg-hint">{{ t('首次关闭会询问一次，选择后按此执行；选「每次询问」则保持弹窗。') }}</p>

            <div class="bg-row">
              <AppCheckbox
                :model-value="bgInfo?.autostart ?? false"
                :label="t('登录时自动启动 Pi Workbench')"
                @update:model-value="toggleAutostart"
              />
              <p class="bg-hint">{{ t('开启后随系统登录静默启动，不弹主窗口；托盘菜单可打开主窗口或退出。 登录项默认关闭，需要时在这里显式开启。') }}</p>
            </div>

            <div class="bg-row">
              <span class="bg-label">{{ t('当前状态') }}</span>
              <span class="bg-status">
                {{ bgInfo?.paused ? t('主动任务已暂停') : t('主动任务运行中') }} ·
                {{ bgInfo?.autostart ? t('登录项已开启') : t('登录项已关闭') }}
              </span>
            </div>

            <p class="bg-hint">{{ t('彻底退出：托盘菜单「退出」、Dock 右键退出或 Cmd+Q。退出时会停止调度、 停止内核并清理预授权策略文件；驻留态重复启动只会聚焦已有窗口。') }}</p>
            <p v-if="bgError" class="form-message err">{{ bgError }}</p>
          </div>
        </section>

        <section v-else-if="tab === 'shortcuts'" class="settings-section">
          <h2>{{ currentTitle }}</h2>
          <p class="section-desc">{{ t('当前可用的键盘快捷键。') }}</p>
          <div class="tools-list">
            <div v-for="s in shortcutRows" :key="s.keys" class="tool-row">
              <code class="sc-keys">{{ s.keys }}</code>
              <span class="tool-desc">{{ s.label }}</span>
            </div>
          </div>
        </section>

        <section v-else-if="tab === 'memory'" class="settings-section">
          <h2>{{ currentTitle }}</h2>
          <p class="section-desc">{{ t('记忆把对话里有长期价值的信息沉淀下来，后续会话会自动召回。') }}</p>
          <div class="bg-card">
            <label class="field inline">
              <AppCheckbox
                :model-value="autoArchive"
                :label="t('会话结束后自动把产物归档进资料库')"
                @update:model-value="changeAutoArchive"
              />
            </label>
            <p class="bg-hint">{{ t('云端记忆依赖账户体系，当前版本不提供；本地记忆保存在资料库。') }}</p>
            <div class="settings-jump-actions">
              <AppButton variant="secondary" @click="router.push('/library?view=memory')">
                <AppIcon name="book" :size="14" />
                <span>{{ t('打开本地记忆') }}</span>
              </AppButton>
            </div>
          </div>
        </section>

        <!-- 用量统计：本机 journal 跨会话真实累计，替换假的「套餐与积分」。 -->
        <section v-else-if="tab === 'usage'" class="settings-section">
          <h2>{{ currentTitle }}</h2>
          <p class="section-desc">{{ t('本机历史用量，按模型统计 token 消耗与调用次数。数据来自内核 journal，跨会话累计。') }}</p>
          <div class="usage-bar">
            <AppSelect
              :model-value="usageRange"
              :options="usageRangeOptions"
              width="140px"
              :aria-label="t('统计时间范围')"
              @update:model-value="(v) => { usageRange = String(v); void loadUsage() }"
            />
            <span class="usage-span">
              {{ t('统计区间：{0} — {1}', [formatUsageTime(usage.first_ts_ms), formatUsageTime(usage.last_ts_ms)]) }}
            </span>
          </div>
          <p v-if="usageError" class="form-message err">{{ usageError }}</p>
          <p v-else-if="usageLoading && !usage.total_calls" class="usage-empty">{{ t('正在读取用量…') }}</p>
          <template v-else-if="usage.total_calls">
            <div class="usage-cards">
              <div class="usage-card">
                <span class="usage-card-label">{{ t('总 tokens') }}</span>
                <strong :title="String(usage.total_tokens)">{{ formatTokens(usage.total_tokens) }}</strong>
              </div>
              <div class="usage-card">
                <span class="usage-card-label">{{ t('调用次数') }}</span>
                <strong>{{ usage.total_calls }}</strong>
              </div>
              <div class="usage-card">
                <span class="usage-card-label">{{ t('成本（计价表单位）') }}</span>
                <strong>{{ formatCost(usage.total_cost) }}</strong>
              </div>
            </div>
            <div class="usage-table" role="table">
              <div class="usage-th" role="row">
                <span>{{ t('模型') }}</span><span>{{ t('调用') }}</span><span>{{ t('tokens') }}</span>
                <span>{{ t('输入') }}</span><span>{{ t('输出') }}</span><span>{{ t('缓存') }}</span>
              </div>
              <div v-for="e in usage.entries" :key="`${e.provider}/${e.model}`" class="usage-tr" role="row">
                <span class="usage-model" :title="`${e.provider} / ${e.model}`">{{ e.model }}</span>
                <span>{{ e.calls }}</span>
                <span :title="String(e.total_tokens)">{{ formatTokens(e.total_tokens) }}</span>
                <span :title="String(e.input)">{{ formatTokens(e.input) }}</span>
                <span :title="String(e.output)">{{ formatTokens(e.output) }}</span>
                <span :title="String(e.cache_read + e.cache_write)">{{ formatTokens(e.cache_read + e.cache_write) }}</span>
              </div>
            </div>
          </template>
          <p v-else class="usage-empty">{{ t('这个时间窗还没有用量记录。开始一轮对话后这里会累计。') }}</p>
        </section>

        <section v-else-if="tab === 'about'" class="settings-section">
          <h2>{{ currentTitle }}</h2>
          <div class="about-cards">
            <div class="about-card">
              <span class="about-label">{{ t('应用') }}</span>
              <span class="about-value">{{ APP_NAME }} v{{ APP_VERSION }}</span>
            </div>
            <div class="about-card">
              <span class="about-label">{{ t('Pi 内核') }}</span>
              <span class="about-value">pi-coding-agent {{ PI_VERSION }}</span>
            </div>
            <div class="about-card">
              <span class="about-label">{{ t('桌面壳') }}</span>
              <span class="about-value">Tauri 2</span>
            </div>
            <div class="about-card">
              <span class="about-label">{{ t('吉祥物') }}</span>
              <span class="about-value">{{ t('Pi 机器猫（3D 卡通）') }}</span>
            </div>
          </div>
        </section>
      </main>
    </div>
    <template #footer>
      <AppButton variant="secondary" @click="closeSettings">{{ t('关闭') }}</AppButton>
    </template>
  </AppModal>
</template>

<style src="./SettingsView.css" scoped></style>
