<script setup lang="ts">
import { t } from '@/i18n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { invoke } from '@tauri-apps/api/core'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppButton from '@/components/ui/AppButton.vue'
import AppModal from '@/components/ui/AppModal.vue'
import AppInput from '@/components/ui/AppInput.vue'
import ThemeToggle from './ThemeToggle.vue'
import RunHistory from '@/components/chat/RunHistory.vue'
// 活动项目是共享状态：这里切了，对话页的 watcher 会跟着换工作目录。
import { activateProject, activeProjectId, loadActiveProject } from '@/composables/useProject'
import { startNewSession } from '@/composables/useChatSession'
import { listRunHistory, pendingReplayIndex } from '@/composables/useReplay'
import { openPalette } from '@/composables/useGlobalSearch'
import { refreshUnread, unreadCount, useProactive } from '@/composables/useProactive'
import { focusFirstMenuItem, onMenuKeydown } from '@/composables/useMenuKeys'
// 菜单定位与贴底翻转与运行记录菜单同源，避免两处各写一版。
import { menuStyleFor, settleMenu } from '@/composables/useCtxMenu'
// 与首页共用同一份透明吉祥物：品牌图只有一处真源。
import mascotUrl from '@/assets/mascot.png'
import { listOf } from '@/utils/ipc'

interface Project {
  id: string
  name: string
  /** null = 用模板建的项目还没绑目录。 */
  path: string | null
  updated_at?: number
}

const router = useRouter()
const route = useRoute()

const projects = ref<Project[]>([])
const sortMode = ref<'updated' | 'name'>('updated')
/** 项目行会话计数：参考图的项目名旁徽标（22/2）。一次取全量 journal 按 cwd 分组。 */
const runCounts = ref<Record<string, number>>({})

const sortedProjects = computed(() => {
  if (sortMode.value === 'name') {
    return [...projects.value].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  }
  return [...projects.value].sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))
})

const mainNav = computed(() => [
  { name: 'chat', path: '/chat', title: t('对话'), icon: 'chat' },
  { name: 'inbox', path: '/inbox', title: t('收件箱'), icon: 'inbox' },
  // 「项目」不再占导航位：项目就在下方「项目和任务」分组里，入口重复反而多一层跳转。
  // 路由 /projects 保留——工作台返回按钮与深链仍落到它。
  { name: 'library', path: '/library', title: t('资料库'), icon: 'book' },
  // 插件并入能力中心「插件」页签：扩展与专家/技能/连接器同属「给 Pi 装配能力」的东西，
  // 拆两处管理反而要跳来跳去。路由 /plugins 保留作深链兜底。
  { name: 'capabilities', path: '/capabilities', title: t('专家 · 技能 · 连接器 · 插件'), icon: 'grid' },
  // 模型是对话的直接依赖，且对话侧已裁掉选择器——一级页是唯一入口。
  { name: 'models', path: '/models', title: t('模型'), icon: 'cpu' },
])

function isActive(path: string) {
  return route.path.startsWith(path)
}

/**
 * 单列折叠：整列收成 56px 图标轨，文字与项目分组隐藏。
 * 用户点品牌头折叠键开合；≤900px 自动收起，回到宽屏时若收起是窄屏所致就恢复——
 * 单向「收起后永不复原」会让回归页后续侧栏断言全挂，
 * 手动折叠不记来路，因此不受窗口宽窄牵连。
 */
const mini = ref(false)
let miniByNarrow = false
let narrowQuery: MediaQueryList | null = null

function syncNarrow(e: MediaQueryList | MediaQueryListEvent) {
  if (e.matches) {
    miniByNarrow = true
    mini.value = true
  } else if (miniByNarrow) {
    miniByNarrow = false
    mini.value = false
  }
}

/** 「项目和任务」分组开合：默认展开——项目是主工作对象，藏起来等于没有。 */
const sectionOpen = ref(true)

/**
 * 桌面通知没有可靠的点击回调，用「通知后应用重新获得焦点」作为点击代理。
 * 后端只保留 90 秒内的定位目标，取一次即清，普通切窗口不会误跳。
 */
async function onWindowFocus() {
  const { takeFocus } = useProactive()
  const target = await takeFocus()
  if (!target) return
  await router.push({ name: 'inbox', query: { job: target.job_id, item: target.inbox_id } })
}

async function refreshProjects() {
  projects.value = await listOf(invoke<Project[]>('projects_list'))
  await loadActiveProject()
  // 计数是辅助信息：取不到就隐藏徽标，不拦项目列表。
  const runs = await listRunHistory()
  const counts: Record<string, number> = {}
  for (const p of projects.value) {
    if (!p.path) continue
    counts[p.id] = runs.filter((r) => r.cwd === p.path).length
  }
  runCounts.value = counts
}

/** 切项目后回对话页：`/chat` 已挂载时不会重新挂载，靠共享 ref 让对话页跟着换目录。 */
async function setActiveProject(id: string) {
  await activateProject(id)
  router.push('/chat')
}

/**
 * 运行记录展开/收缩。
 * 会话内记忆即可，不必持久化——侧栏默认收起是干净的第一印象。
 */
const expanded = ref(new Set<string>())

function toggleExpand(id: string) {
  const next = new Set(expanded.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expanded.value = next
}

/**
 * 项目组行点击 = 开合运行记录 + 设为当前项目。
 * 无目录的项目没有记录可开合，点击只激活。
 */
function onGroupClick(p: Project) {
  if (p.path) toggleExpand(p.id)
  void setActiveProject(p.id)
}

/**
 * 打开一条运行记录：先切到所属项目（对话页的回放一致性校验按活动目录过滤），
 * 再往共享信箱塞段号，最后跳对话页——信箱由对话页 watch 消费。
 */
async function openRecord(p: Project, index: number) {
  if (p.id !== activeProjectId.value) await activateProject(p.id)
  pendingReplayIndex.value = index
  router.push('/chat')
}

/**
 * 进项目工作台。
 * 对话页只做对话；配置、文件、终端、浏览器都在项目工作台里 ——
 * 想用那些工具就得有一条明确的路过去，而不是把它们堆回对话两侧。
 */
function openWorkspace(id: string) {
  router.push(`/projects/${id}`)
}

/**
 * 新会话：先在 journal 落一条显式会话边界（否则运行记录会把新提问并进上一条），
 * 再轮次加一 → 对话页重挂载（消息与流式状态都在组件里，push 同路由清不掉）。
 * 桥会在内核存活时重启它——内核是内存态，不重启会把上一段对话带进新会话。
 */
async function newChat() {
  const dir = projects.value.find((p) => p.id === activeProjectId.value)?.path ?? null
  await invoke('pi_new_session', { cwd: dir }).catch(() => {})
  startNewSession()
  router.push('/chat')
}

/*
 * 项目行「···」菜单（对齐 WorkBuddy 项目右键菜单）：
 * 打开文件夹 / 重命名 / 从列表中移除。菜单本体用公共 ContextMenu 样式，
 * Teleport 到 body 避开侧栏 overflow 裁切（与 RunHistory 菜单同款策略）。
 */
type ProjectMenu = { project: Project; style: Record<string, string> } | null
const projectMenu = ref<ProjectMenu>(null)
const projectMenuEl = ref<HTMLElement | null>(null)
/** 菜单打开来源（「···」按钮）：Esc 关闭后焦点回到这里。 */
let menuReturnFocus: HTMLElement | null = null

function openProjectMenu(p: Project, el: Event) {
  const trigger = el.currentTarget as HTMLElement
  const anchor = (trigger.closest('li') as HTMLElement | null) ?? trigger
  menuReturnFocus = trigger
  projectMenu.value = { project: p, style: menuStyleFor(anchor, 180) }
  void nextTick(() => {
    if (projectMenu.value) projectMenu.value.style = settleMenu(anchor, projectMenu.value.style)
    focusFirstMenuItem(projectMenuEl.value)
  })
}

function closeProjectMenu() {
  projectMenu.value = null
}

function onDocClick(e: MouseEvent) {
  if (projectMenu.value && !(e.target as HTMLElement).closest('.ctx-menu')) closeProjectMenu()
}

function onKey(e: KeyboardEvent) {
  if (e.key !== 'Escape' || !projectMenu.value) return
  closeProjectMenu()
  menuReturnFocus?.focus()
  menuReturnFocus = null
}

/** 在系统文件管理器里显示项目目录（后端 reveal_item_in_dir）。 */
async function revealProject(p: Project) {
  closeProjectMenu()
  await invoke('project_reveal', { id: p.id }).catch((e) =>
    console.error('打开文件夹失败', e), // i18n-ignore: developer log
  )
}

/* ── 重命名（AppModal + AppInput，与资料库面板同款交互）──────── */
const renameOpen = ref(false)
const renameName = ref('')
let renameTarget: Project | null = null

function startRename(p: Project) {
  closeProjectMenu()
  renameTarget = p
  renameName.value = p.name
  renameOpen.value = true
}

async function submitRename() {
  if (!renameTarget) return
  const name = renameName.value.trim()
  if (!name || name === renameTarget.name) {
    renameOpen.value = false
    return
  }
  await invoke('project_rename', { id: renameTarget.id, name })
  renameOpen.value = false
  await refreshProjects()
}

/* ── 从列表中移除（确认弹窗；只摘引用，不删目录文件）────────── */
const removeOpen = ref(false)
let removeTarget: Project | null = null

function startRemove(p: Project) {
  closeProjectMenu()
  removeTarget = p
  removeOpen.value = true
}

async function submitRemove() {
  if (!removeTarget) return
  await invoke('project_remove', { id: removeTarget.id })
  removeOpen.value = false
  // 后端已同步清掉指向被移除项目的活动指针，这里把共享状态刷回来。
  await loadActiveProject()
  await refreshProjects()
}

onMounted(() => {
  narrowQuery = window.matchMedia('(max-width: 900px)')
  syncNarrow(narrowQuery)
  narrowQuery.addEventListener('change', syncNarrow)
  refreshProjects()
  // 未读角标：进应用就取一次；后续由 proactive://changed 事件驱动刷新。
  useProactive()
  refreshUnread()
  window.addEventListener('focus', onWindowFocus)
  document.addEventListener('click', onDocClick)
  document.addEventListener('keydown', onKey)
})

onBeforeUnmount(() => {
  narrowQuery?.removeEventListener('change', syncNarrow)
  window.removeEventListener('focus', onWindowFocus)
  document.removeEventListener('click', onDocClick)
  document.removeEventListener('keydown', onKey)
})

defineExpose({ refreshProjects })
</script>

<template>
  <aside class="sidebar" :class="{ mini }">
    <!-- 品牌头：红绿灯浮在左上，整头让位；拖拽层绝对铺满、控件抬上层。 -->
    <div class="sb-head">
      <div class="sb-drag" data-tauri-drag-region aria-hidden="true" />
      <img class="sb-mascot" :src="mascotUrl" alt="" />
      <span class="sb-title">Pi Workbench</span>
      <AppButton
        variant="icon"
        class="sb-collapse"
        :title="mini ? t('展开侧栏') : t('收起侧栏')"
        :aria-expanded="!mini"
        @click="mini = !mini"
      >
        <AppIcon name="layout-sidebar" :size="16" />
      </AppButton>
    </div>

    <!-- 新建任务位：侧栏第一行。 -->
    <button class="sb-new" :title="t('新会话')" @click="newChat">
      <AppIcon name="plus" :size="16" />
      <span class="sb-label">{{ t('新会话') }}</span>
    </button>

    <nav class="sb-nav" :aria-label="t('导航')">
      <router-link
        v-for="n in mainNav"
        :key="n.name"
        :to="n.path"
        class="sb-item"
        :class="{ active: isActive(n.path) }"
        :title="n.title"
      >
        <AppIcon :name="n.icon" :size="17" />
        <span class="sb-label">{{ n.title }}</span>
        <span v-if="n.name === 'inbox' && unreadCount" class="sb-badge" :title="t('{0} 条未读', [unreadCount])">{{ unreadCount > 99 ? '99+' : unreadCount }}</span>
      </router-link>
    </nav>

    <!-- 「项目和任务」分组（WorkBuddy 参考图中段）：组头可开合，
         搜索/排序/新建项目三键收进组头右列；组行与运行记录树原样保留。 -->
    <div class="sb-section">
      <div class="sb-section-head">
        <button class="sb-section-toggle" :aria-expanded="sectionOpen" @click="sectionOpen = !sectionOpen">
          <AppIcon class="sb-caret" :class="{ open: sectionOpen }" name="chevron-right" :size="12" />
          <span class="sb-label">{{ t('项目和任务') }}</span>
        </button>
        <div class="ws-actions">
          <AppButton variant="icon" :title="t('全局搜索 (⌘K)')" @click="openPalette()">
            <AppIcon name="search" :size="14" />
          </AppButton>
          <AppButton
            variant="icon"
            :title="sortMode === 'updated' ? t('按名称排序') : t('按最近更新排序')"
            @click="sortMode = sortMode === 'updated' ? 'name' : 'updated'"
          >
            <AppIcon name="sort" :size="14" />
          </AppButton>
          <AppButton variant="icon" :title="t('新建项目')" @click="router.push('/projects')">
            <AppIcon name="folder-plus" :size="14" />
          </AppButton>
        </div>
      </div>
      <ul v-show="sectionOpen" class="ws-list">
        <template v-for="p in sortedProjects" :key="p.id">
          <!-- 点标题行开合运行记录；行首 caret 只是状态指示。 -->
          <li class="ws-group" :class="{ active: p.id === activeProjectId }">
            <!-- 点标题行开合运行记录；标题行之外（子行区）点击不参与开合，双层背景也随之消失 -->
            <div class="ws-head" :aria-expanded="p.path ? expanded.has(p.id) : undefined" @click="onGroupClick(p)">
            <AppIcon
              v-if="p.path"
              class="ws-caret"
              :class="{ open: expanded.has(p.id) }"
              name="chevron-right"
              :size="12"
            />
            <span v-else class="ws-caret-sp" />
            <AppIcon class="ws-folder" name="folder" :size="14" />
            <span class="ws-name" :title="p.name">{{ p.name }}</span>
            <span v-if="runCounts[p.id]" class="ws-count" :title="t('{0} 条会话记录', [runCounts[p.id]])">{{ runCounts[p.id] }}</span>
            <AppButton
              variant="icon"
              class="ws-more"
              :title="t('更多操作')"
              aria-haspopup="menu"
              :aria-expanded="projectMenu?.project.id === p.id"
              @click.stop="openProjectMenu(p, $event)"
            >
              <AppIcon name="more-horizontal" :size="14" />
            </AppButton>
            <AppButton
              variant="icon"
              class="ws-open"
              :title="t('打开项目工作台（配置 / 文件 / 终端 / 浏览器）')"
              @click.stop="openWorkspace(p.id)"
            >
              <AppIcon name="external" :size="12" />
            </AppButton>
            </div>
            <!-- 内嵌在组行里：视觉层级与 DOM 层级一致。 -->
            <div v-if="p.path && expanded.has(p.id)" class="ws-runs">
              <RunHistory :cwd="p.path" @open="openRecord(p, $event)" />
            </div>
          </li>
        </template>
        <li v-if="!projects.length" class="ws-empty">{{ t('暂无项目') }}</li>
      </ul>
    </div>

    <!-- 底部只留主题与设置：帐号块不存在（本机无账户体系），不放用量/套餐。 -->
    <div class="sb-foot">
      <ThemeToggle :collapsed="mini" />
      <router-link
        class="sb-item"
        :class="{ active: isActive('/settings') }"
        to="/settings"
        :title="t('设置')"
      >
        <AppIcon name="settings" :size="17" />
        <span class="sb-label">{{ t('设置') }}</span>
      </router-link>
    </div>
  </aside>

    <!-- 项目行「···」菜单：Teleport 到 body，公共 ctx-menu 样式 -->
    <Teleport to="body">
      <div v-if="projectMenu" ref="projectMenuEl" class="ctx-menu" :style="projectMenu.style" role="menu" @keydown="onMenuKeydown">
        <AppButton
          v-if="projectMenu.project.path"
          variant="menu-item"
          class="ctx-menu-item"
          role="menuitem"
          @click="revealProject(projectMenu.project)"
        >
          <AppIcon name="folder-open" :size="15" />
          <span>{{ t('打开文件夹') }}</span>
        </AppButton>
        <AppButton
          variant="menu-item"
          class="ctx-menu-item"
          role="menuitem"
          @click="startRename(projectMenu.project)"
        >
          <AppIcon name="edit" :size="15" />
          <span>{{ t('重命名') }}</span>
        </AppButton>
        <AppButton
          variant="menu-item"
          class="ctx-menu-item danger"
          role="menuitem"
          @click="startRemove(projectMenu.project)"
        >
          <AppIcon name="trash" :size="15" />
          <span>{{ t('从列表中移除') }}</span>
        </AppButton>
      </div>
    </Teleport>

    <!-- 重命名 -->
    <AppModal :open="renameOpen" :title="t('重命名项目')" size="sm" @close="renameOpen = false">
      <label class="ws-dialog-row">
        <span>{{ t('新名称') }}</span>
        <AppInput v-model="renameName" :placeholder="renameTarget?.name ?? ''" @keydown.enter="submitRename" />
      </label>
      <template #footer>
        <AppButton variant="secondary" class="ws-btn" @click="renameOpen = false">{{ t('取消') }}</AppButton>
        <AppButton variant="primary" class="ws-btn primary" @click="submitRename">{{ t('保存') }}</AppButton>
      </template>
    </AppModal>

    <!-- 从列表中移除：只摘项目引用，目录里的文件不动 -->
    <AppModal :open="removeOpen" :title="t('从列表中移除项目')" size="sm" @close="removeOpen = false">
      <p class="ws-dialog-text">{{ t('将从工作区列表移除「{0}」。绑定的目录与里面的文件不会被删除。', [removeTarget?.name]) }}</p>
      <template #footer>
        <AppButton variant="secondary" class="ws-btn" @click="removeOpen = false">{{ t('取消') }}</AppButton>
        <AppButton variant="danger" class="ws-btn danger" @click="submitRemove">{{ t('移除') }}</AppButton>
      </template>
    </AppModal>
</template>

<style src="@/components/ui/ContextMenu.css" scoped></style>
<style src="./Sidebar.css" scoped></style>
