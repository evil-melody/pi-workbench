<script setup lang="ts">
import { t } from '@/i18n'
/**
 * 过程抽屉：轨迹 / 会话树。工作流升格为轨迹面板内的任务条（task-strip）；
 * 连接器与并行工作区是对话页外的复制品，入口收进顶栏 ⋯ 菜单跳转。
 * 页签唯一入口在中栏 header（`.ct-tabs`），抽屉只渲染内容，不自带页签、
 * 不自带抽屉头——两套并排会重叠，头行是纯重复且只吃滚动空间。
 * 会话态收起 = 再点一次当前页签（ChatView.toggleDrawerTab）。
 * 关着时内容不挂载（面板自带轮询，挂着白烧 IPC）。
 */
import { computed, watch } from 'vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppButton from '@/components/ui/AppButton.vue'
import SessionTree from '@/components/chat/SessionTree.vue'
import ActivityPanel from '@/components/chat/ActivityPanel.vue'
import ArtifactPreview from '@/components/chat/ArtifactPreview.vue'
import { useArtifactRail } from '@/composables/useArtifactRail'
import type { ActivityState } from '@/composables/useActivity'
import type { PiUsage } from '@/composables/piEvents'
import type { PiMsg } from '@/composables/usePi'
import type { TeamRunEvent } from '@/composables/useAgentOps'
import { useRunFocus } from '@/composables/useRunFocus'

const props = defineProps<{
  open: boolean
  state: ActivityState
  running: boolean
  messages: PiMsg[]
  /** 从 composer 迁出的统计，透传给「轨迹」tab。 */
  usage?: PiUsage | null
  turns?: number
  steps?: number
  /** 外部指定的页签（顶栏 ⋯ 菜单「会话分支」直接落到这一页）。 */
  focusTab?: string
  /** 仓库根目录：文件段预览据此解析相对路径。 */
  root?: string
  /**
   * 团队运行日志（ChatView 顶层单点轮询）：透传给 ActivityPanel → RunGraph，
   * 与对话流派遣卡同一份数据。RunGraph 不许自建 feed——两份轮询收敛
   * 速度不同，同屏读数会互相矛盾。
   */
  teamEvents?: Record<string, TeamRunEvent[]>
  /** 任一派遣运行未收口（ChatView teamLive）：结论条据此不写「全部正常结束」。 */
  teamLive?: boolean
  /** 专家 id → 显示名：透传给 AgentLanes 做行名三级回查。 */
  expertNames?: Record<string, string>
  /** 会话作用域：本会话派遣过的 teamId+runId，透传给 AgentLanes 收窄账本。 */
  sessionDispatch?: Array<{ teamId: string; runId: string }>
}>()

const emit = defineEmits<{
  close: []
  'focus-tab': [tab: string]
  'quote-add': [payload: { text: string; note?: string; source?: string; kind?: 'text' | 'widget' }]
}>()

// 右栏两段制的「文件」段：开档栈与段态都在状态层，抽屉只按段态渲染。
const { railSeg, openArtifacts, activeArtifact, closeArtifact, setActiveArtifact } = useArtifactRail()

type Tab = 'tree' | 'activity'
const TAB_KEYS: Tab[] = ['tree', 'activity']

const { focusSeq } = useRunFocus()
watch(focusSeq, () => emit('focus-tab', 'activity'))

/** 当前页签由中栏 tab 条（focusTab）单向驱动；抽屉内不再有第二套可点页签。 */
const tab = computed<Tab>(() => {
  const v = props.focusTab
  return v && TAB_KEYS.includes(v as Tab) ? (v as Tab) : 'activity'
})

/** 段带只在有开档时出现——没开档就没文件段，段带是纯多余的一行（零成本回退）。 */
const showSegs = computed(() => openArtifacts.value.length > 0)
/** 文件段真正占屏：正文要内滚，父容器就不能再跟着滚。 */
const filesActive = computed(() => railSeg.value === 'files' && !!activeArtifact.value)
</script>

<template>
  <aside class="trace-drawer" :class="{ open }" :aria-hidden="!open">
    <!-- 段带：过程 | 文件（right-rail 板 ②）。无开档整条隐藏 = 现形态零成本回退。 -->
    <div v-if="open && showSegs" class="td-segs" role="tablist" :aria-label="t('右栏分段')">
      <AppButton
        variant="tab"
        class="td-seg"
        :class="{ on: railSeg === 'process' }"
        :aria-selected="railSeg === 'process'"
        @click="railSeg = 'process'"
      >
        <AppIcon name="activity" :size="12" />
        <span>{{ t('过程') }}</span>
      </AppButton>
      <AppButton
        variant="tab"
        class="td-seg"
        :class="{ on: railSeg === 'files' }"
        :aria-selected="railSeg === 'files'"
        @click="railSeg = 'files'"
      >
        <AppIcon name="file" :size="12" />
        <span>{{ t('文件') }}</span>
        <i class="td-seg-cnt">{{ openArtifacts.length }}</i>
      </AppButton>
    </div>

    <div v-if="open" class="td-body" :class="{ 'files-live': filesActive }">
      <!-- 文件叠页签：开几个挂几个，点切档、✕ 关档；关完段带自动收起回过程段。 -->
      <div v-if="railSeg === 'files' && openArtifacts.length" class="td-ftabs" data-osb-off>
        <div v-for="a in openArtifacts" :key="a.path" class="td-ftab-wrap" :class="{ on: a.path === activeArtifact?.path }">
          <AppButton
            variant="tab"
            class="td-ftab"
            :title="a.path"
            @click="setActiveArtifact(a.path)"
          >
            <span class="nm">{{ a.name }}</span>
          </AppButton>
          <AppButton
            variant="icon"
            class="td-ftab-x"
            :title="t('关闭 {0}', [a.name])"
            :aria-label="t('关闭 {0}', [a.name])"
            @click.stop="closeArtifact(a.path)"
          >
            <AppIcon name="close" :size="11" />
          </AppButton>
        </div>
      </div>

      <ArtifactPreview
        v-if="railSeg === 'files' && activeArtifact"
        :key="activeArtifact.path"
        :artifact="activeArtifact"
        :root="root ?? ''"
        @close="closeArtifact(activeArtifact!.path)"
        @quote="emit('quote-add', { text: $event.path, kind: 'widget', source: $event.name })"
      />
      <SessionTree v-else-if="tab === 'tree'" :auto-refresh="tab === 'tree'" />
      <ActivityPanel
        v-else-if="tab === 'activity'"
        :state="state"
        :running="running"
        :usage="usage"
        :turns="turns"
        :steps="steps"
        :team-events="teamEvents"
        :team-live="teamLive"
        :expert-names="expertNames"
        :session-dispatch="sessionDispatch"
        :messages="messages"
      />
    </div>
  </aside>
</template>

<style src="./TraceDrawer.css" scoped></style>
