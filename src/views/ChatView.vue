<template>
  <div class="chat" :class="{ hero: showHero, 'aside-open': traceOpen }">
      <div v-if="dragOver" class="drop-veil" aria-hidden="true">
        <span class="drop-hint"><AppIcon name="download" :size="18" />{{ t('松开鼠标附加文件或图片') }}</span>
      </div>
      <section ref="centerEl" class="center" :class="{ hero: showHero }">
      <p v-if="notice" class="notice" role="status">
        <AppIcon name="info" :size="13" />
        <span>{{ notice }}</span>
      </p>
      <ChatHero
        v-if="showHero"
        :projects="projects"
        :cwd="cwd"
        :busy="heroPicking"
        v-model:expert="expertQueue"
        v-model:team="teamQueue"
        v-model:mode="workMode"
        :attachments="pendingAttachments"
        @send="submitHero"
        @pick-project="setActiveProject"
        @pick-directory="onPickDirectory"
        @bind-directory="onBindDirectory"
        @pick-mode="setMode"
        @attach="onAttach"
        @remove-attachment="removeAttachment"
        @insert="onComposerInsert"
      />

      <template v-else>
        <header class="chat-header">
          <div class="hdr-drag" data-tauri-drag-region aria-hidden="true" />
          <div class="header-pill" data-osb-off>
            <WorkspacePicker
              :projects="projects"
              :cwd="cwd"
              @pick-project="setActiveProject"
              @pick-directory="onPickDirectory"
              @bind-directory="onBindDirectory"
            />
          </div>
          <div class="chat-controls">
          <div class="ct-tabs" data-osb-off role="tablist" :aria-label="t('过程面板')">
          <AppButton
            variant="secondary"
            class="ct-tab trace-toggle td-tab"
            :class="{ on: traceOpen && drawerTab === 'activity' }"
            :aria-selected="traceOpen && drawerTab === 'activity'"
            :title="t('轨迹')"
            @click="toggleDrawerTab('activity')"
          >
            <AppIcon name="activity" :size="14" />
            <span>{{ t('轨迹') }}</span>
            <i v-if="trackCalls" class="trace-badge">{{ trackCalls }}</i>
          </AppButton>
          </div>
          <AppButton
            ref="moreBtnEl"
            variant="icon"
            class="ct-more"
            :title="t('更多面板')"
            :aria-label="t('更多面板')"
            aria-haspopup="menu"
            :aria-expanded="moreOpen"
            @click.stop="openMoreMenu"
          >
            <AppIcon name="more-horizontal" :size="14" />
          </AppButton>
        </div>
        </header>
        <Teleport to="body">
          <div v-if="moreOpen" ref="moreMenuEl" class="ctx-menu" :style="moreStyle" role="menu" @keydown="onMenuKeydown">
            <AppButton variant="menu-item" class="ctx-menu-item" role="menuitem" @click="gotoTreeBranch">
              <AppIcon name="branch" :size="14" />
              <span>{{ t('会话分支') }}</span>
            </AppButton>
            <div class="ctx-menu-sep" />
            <AppButton variant="menu-item" class="ctx-menu-item" role="menuitem" @click="gotoConnectors">
              <AppIcon name="plug" :size="14" />
              <span>{{ t('连接器') }}</span>
              <span class="ctx-menu-sub">{{ t('能力中心') }}</span>
            </AppButton>
            <AppButton variant="menu-item" class="ctx-menu-item" role="menuitem" @click="gotoWorktree">
              <AppIcon name="layers" :size="14" />
              <span>{{ t('并行工作区') }}</span>
              <span class="ctx-menu-sub">{{ t('项目工作台') }}</span>
            </AppButton>
          </div>
        </Teleport>

        <p v-if="!IN_TAURI" class="nokernel">{{ t('浏览器模式：Pi 内核未接入，对话不可用。请运行') }}<code>npm run app:dev</code>{{ t('启动桌面 App。') }}</p>
        <McpProgressStrip />

        <MessageList
          ref="msgListEl"
          :messages="messages"
          :streaming="streaming"
          :interrupted="abortedTurn"
          :resending="resending"
          :artifacts="artifacts"
          :root="cwd"
          :team-events="teamEvents"
          :expert-names="expertNames"
          :team-live="teamLive"
          @rewind="onRewindRequest"
          @edit-resend="onEditResend"
          @regen="onRegen"
          @plan-execute="onPlanExecute"
          @plan-revise="onPlanRevise"
          @quote-add="onQuoteAdd"
          @active-prompt="activePromptId = $event"
        />
        <PromptRail
          v-if="!queryReplayActive"
          :prompts="promptItems"
          :active-id="activePromptId"
          :host="centerEl"
          @jump="msgListEl?.scrollToPrompt($event)"
        />

        <div v-if="stepsVisible" class="step-strip" role="status">
          <div class="step-line">
            <span class="step-groups">
              <span v-for="g in stepGroups" :key="g.title" class="step-chip" :title="g.detail">
                <span class="step-name">{{ g.title }}</span>
                <span v-if="g.count > 1" class="step-count">×{{ g.count }}</span>
              </span>
              <span v-if="!stepGroups.length" class="step-muted">{{ t('等待内核上报步骤…') }}</span>
            </span>
            <span class="step-times">
              <span class="step-sum">{{ t('共 {0} 步', [stepTotal]) }}</span>
              <span v-if="runSpanText" class="step-dur">{{ runSpanText }}</span>
              <span v-if="stepTokensText" class="step-tok">{{ stepTokensText }}</span>
            </span>
          </div>
        </div>

        <ApprovalDialog />

        <AppModal :open="!!rewindTarget" :title="t('回到此处？')" size="md">
          <p class="rewind-warn">{{ t('将把第 {0} 轮起改动的文件还原到该轮之前，并重开会话到这条消息处。 之后的对话内容会被移除，', [rewindTarget?.turnSeq]) }}<strong>{{ t('此操作无法撤销') }}</strong>。
          </p>
          <div v-if="rewindPreviewLoading" class="rewind-preview-loading">{{ t('正在核对受影响产物…') }}</div>
          <template v-else-if="rewindPreview">
            <div v-if="rewindPreview.restore.length" class="rewind-group">
              <div class="rewind-group-title">{{ t('将还原到该轮之前（{0}）', [rewindPreview.restore.length]) }}</div>
              <ul class="rewind-list">
                <li v-for="f in rewindPreview.restore" :key="'r' + f.path" :title="f.path">
                  <span class="rewind-file">{{ baseName(f.path) }}</span>
                  <span class="rewind-seq">{{ t('第 {0} 轮起', [f.from_seq]) }}</span>
                </li>
              </ul>
            </div>
            <div v-if="rewindPreview.delete.length" class="rewind-group">
              <div class="rewind-group-title danger">{{ t('将被删除（{0}）', [rewindPreview.delete.length]) }}</div>
              <ul class="rewind-list">
                <li v-for="f in rewindPreview.delete" :key="'d' + f.path" :title="f.path">
                  <span class="rewind-file">{{ baseName(f.path) }}</span>
                  <span class="rewind-seq">{{ t('第 {0} 轮新建', [f.from_seq]) }}</span>
                </li>
              </ul>
            </div>
            <div v-if="!rewindPreview.restore.length && !rewindPreview.delete.length" class="rewind-preview-empty">
              {{ t('该轮起没有文件改动记录') }}
            </div>
          </template>
          <p class="rewind-note">{{ t('注意：bash 命令产生的文件变更不在还原范围（对齐 Claude Code checkpoint 的限制）。') }}</p>
          <template #footer>
            <AppButton variant="secondary" class="btn" :disabled="rewinding" @click="rewindTarget = null">{{ t('取消') }}</AppButton>
            <AppButton variant="danger" class="btn danger" :disabled="rewinding" @click="onRewindConfirm">
              {{ rewinding ? t('还原中…') : t('确认回滚') }}
            </AppButton>
          </template>
        </AppModal>

        <!-- 编辑排队项——只改正文，附件/引用标记块经 splitPromptBody→buildPrompt 原样带回 -->
        <AppModal :open="queueEditAt !== null" :title="t('编辑队列消息')" size="sm" @close="queueEditAt = null">
          <AppTextarea v-model="queueEditDraft" :rows="4" :auto-grow="true" :invalid="queueEditInvalid" />
          <p v-if="queueEditInvalid" class="queue-edit-err">{{ t('修改后的内容不能为空') }}</p>
          <template #footer>
            <AppButton variant="secondary" class="btn" @click="queueEditAt = null">{{ t('取消') }}</AppButton>
            <AppButton variant="primary" class="btn" :disabled="queueEditSaving" @click="queueEditSave">
              {{ queueEditSaving ? t('保存中…') : t('保存') }}
            </AppButton>
          </template>
        </AppModal>

        <form class="composer" @submit.prevent="submit">
          <!-- 队列 strip：流式中的提交进 follow_up 队列，插话在工具跑完后注入。 -->
          <QueueStrip :queue="queue" @op="runQueueOp" @edit-open="queueEditOpen" @clear="onClearQueue" />

          <!-- 轮次落定后扩展产出的延续问题；填入不自动发，可换一批/关闭。 -->
          <SuggestChips
            :items="visibleSuggestions"
            @pick="pickSuggestion"
            @rotate="rotateSuggestions"
            @close="suggestDismissed = true"
          />

          <!-- 一体容器：正文在上、操作条在下，外框只出现一次（与落地页同一组件） -->
          <ComposerShell class="input-wrap">
            <template #tray>
              <AttachmentTray :attachments="pendingAttachments" @remove="removeAttachment" />
              <!-- 引用托盘：与附件并列，同一容器规则（换行、间距）；chip 本体共用 QuoteChip -->
              <div v-if="pendingQuotes.length" class="quote-tray">
                <QuoteChip v-for="q in pendingQuotes" :key="q.id" :quote="q" removable @remove="removeQuote" />
              </div>
            </template>

            <AppTextarea
              v-model="draft"
              :placeholder="t('发消息给 Pi…')"
              :rows="1"
              auto-grow
              :max-rows="8"
              @keydown.enter="onEnter"
            />

            <template #left>
              <!-- 1:1 WorkBuddy 召唤形态：+ 号收 添加文件/模式/专家/技能/连接器/角色，
                   附件按钮与独立的专家/角色触发器一并取消。 -->
              <ComposerPlusMenu
                :cwd="cwd"
                :expert="expertQueue"
                :team="teamQueue"
                :mode="workMode"
                :can-attach="IN_TAURI"
                @attach="onAttach"
                @insert="onComposerInsert"
                @update:expert="expertQueue = $event"
                @update:team="teamQueue = $event"
                @update:mode="workMode = $event"
              />
              <!-- 插话：仅流式中且有草稿时出现，steer 注入当前轮。 -->
              <AppButton
                v-if="streaming && (draft.trim() || pendingAttachments.length || pendingQuotes.length)"
                type="button"
                variant="icon"
                class="steer"
                :title="t('插话：本轮工具跑完后、下次模型调用前注入（steer）')"
                @click="onSteer"
              >
                <AppIcon name="zap" :size="14" />
              </AppButton>
              <!-- 模型 / 思考档贴在输入框上：模型切换写 default_model_id 并重启内核。 -->
              <div class="composer-meta">
                <ModelSwitcher compact width="auto" />
                <ModeSwitcher :model-value="thinkingLevel" width="auto" @update:model-value="setMode" />
              </div>
            </template>

            <template #right>
              <ComposerStatus class="composer-tools-status" :state="activity" :running="streaming" :waiting="teamLive" />
              <!-- 主轮次在跑：这个位置是停止（中止本轮）。
                   团队在后台跑、主内核收口：发送钮改语义为「插话给团队」，
                   旁边并存一枚停止钮——中途想停有落点，想修方向也有落点。 -->
              <AppButton
                v-if="streaming"
                type="button"
                class="stop"
                :title="t('停止本轮')"
                @click="abort"
              >
                <AppIcon name="stop" :size="14" />
              </AppButton>
              <template v-else>
                <AppButton
                  v-if="teamLive"
                  type="button"
                  variant="icon"
                  class="stop stop-side"
                  :title="t('停止团队')"
                  @click="onStopAll"
                >
                  <AppIcon name="stop" :size="14" />
                </AppButton>
                <AppButton
                  type="submit"
                  variant="primary"
                  class="send"
                  :title="teamLive ? t('插话给团队') : t('发送')"
                  :disabled="(!draft.trim() && pendingAttachments.length === 0 && pendingQuotes.length === 0) || !cwd"
                >
                  <AppIcon name="send" :size="15" />
                </AppButton>
              </template>
            </template>
          </ComposerShell>
        </form>
      </template>

    </section>

    <!-- 过程面板是会话区的兄弟栏；窄窗下由 CSS 退回中栏独占。 -->
    <TraceDrawer
      v-if="traceOpen"
      :open="traceOpen"
      :state="activity"
      :running="streaming"
      :messages="messages"
      :usage="usage.last"
      :turns="chatCounts.turns"
      :steps="chatCounts.steps"
      :team-events="teamEvents"
      :team-live="teamLive"
      :expert-names="expertNames"
      :session-dispatch="dispatchRefs"
      :focus-tab="drawerTab"
      :root="cwd"
      @close="traceOpen = false"
      @focus-tab="openDrawerTab"
      @quote-add="onQuoteAdd"
    />
  </div>
</template>

<script setup lang="ts">
import { t } from '@/i18n'
import { computed, nextTick, onMounted, onUnmounted, provide, ref, watch } from 'vue'
import { traceOpen, drawerTab, expertQueue, pendingWorktree } from '@/composables/useChatSession'
import { useCtxMenu } from '@/composables/useCtxMenu'
import { focusFirstMenuItem, onMenuKeydown } from '@/composables/useMenuKeys'
import { useArtifactRail } from '@/composables/useArtifactRail'
import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import { open as pickFiles } from '@tauri-apps/plugin-dialog'
import { useRoute, useRouter } from 'vue-router'
import MessageList from '@/components/chat/MessageList.vue'
import ApprovalDialog from '@/components/chat/ApprovalDialog.vue'
import ComposerStatus from '@/components/chat/ComposerStatus.vue'
import ComposerShell from '@/components/chat/ComposerShell.vue'
import ChatHero from '@/components/chat/ChatHero.vue'
import ModeSwitcher from '@/components/chat/ModeSwitcher.vue'
import ModelSwitcher from '@/components/chat/ModelSwitcher.vue'
import WorkspacePicker from '@/components/chat/WorkspacePicker.vue'
import TraceDrawer from '@/components/chat/TraceDrawer.vue'
import ComposerPlusMenu from '@/components/chat/ComposerPlusMenu.vue'
import QuoteChip from '@/components/chat/QuoteChip.vue'
import type { WorkMode } from '@/utils/workMode'
import { resolveSendRoute, teamDispatchInstruction } from '@/utils/teamDispatch'
import { expertsList } from '@/composables/useExperts'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppButton from '@/components/ui/AppButton.vue'
import AppModal from '@/components/ui/AppModal.vue'
import AppTextarea from '@/components/ui/AppTextarea.vue'
import PromptRail from '@/components/chat/PromptRail.vue'
import QueueStrip from '@/components/chat/QueueStrip.vue'
import SuggestChips from '@/components/chat/SuggestChips.vue'
import { describeIpcError } from '@/composables/useRuntime'
import { IN_TAURI, usePi, buildPrompt, splitPromptBody, type PiAttachment, type PiQuote, type RewindPreview } from '@/composables/usePi'
import { fmtCost, fmtTokens, queueEntries, type QueueMutation } from '@/composables/piEvents'
import { useArtifacts } from '@/composables/useArtifacts'
import { libraryArchiveSession, libraryCreate } from '@/composables/useLibrary'
import { agentMemoryList, agentMemoryStore, agentTeamCancelRun, agentTeamSteer } from '@/composables/useAgentOps'
import { extractMemoryCandidates, dedupeCandidates } from '@/composables/useMemoryExtract'
import { useActivity } from '@/composables/useActivity'
import { PI_EVENTS, usePiEvents } from '@/composables/usePiEvents'
import { shouldShowHero } from '@/composables/chatStage'
import { setThinkingMode, thinkingLevel } from '@/composables/useThinkingMode'
import { traceLog } from '@/composables/useWebLog'
import { pickDirectoryGuarded, PICK_TIMEOUT_NOTE } from '@/composables/useDirPicker'
import { trimPreamble } from '@/composables/contextBudget'
import { withTimeout } from '@/composables/asyncGuard'
import {
  activateProject,
  activeProjectId,
  createProject,
  indexProjectCodebase,
  loadActiveProject,
  PI_SESSION_ID,
  refreshCodebaseStatus,
  taskContextPreamble,
} from '@/composables/useProject'
import {
  activeReplayIndex,
  loadReplay,
  parseReplayQuery,
  pendingReplayIndex,
} from '@/composables/useReplay'
import { buildExecPrompt, withAskInstruction, withPlanInstruction } from '@/utils/planMode'
import AttachmentTray from '@/components/chat/AttachmentTray.vue'
import McpProgressStrip from '@/components/chat/McpProgressStrip.vue'
import { useRunFocus } from '@/composables/useRunFocus'
import { useTeamRunFeed } from '@/composables/useTeamRunFeed'
import { groupTeamRuns, teamRunsSettled, teamRunStalled } from '@/utils/teamRunLog'
import { listOf } from '@/utils/ipc'
import { currentRunToolCalls, currentRunTokens } from '@/utils/runSteps'

const { messages, streaming, usage, ensure, start, stop, send, noteUser, pushUser, pushSystem, rpc, abortTurn, suppressExitNotice, timeoutTick, beginTurn, rewindTurn, previewTurn, planPending, suggestions, queue, followUp, steerTurn, clearQueue, applyQueueOp } = usePi()

const cwd = ref('')
/** 路由 query：独立回放窗口的 replay 段号 / cwd 从这里读（见 consumeReplayQuery）。 */
const route = useRoute()
const router = useRouter()
/** 过程抽屉（轨迹 / 会话树）是否展开。会话级态，切页保留、新会话清。 */
// traceOpen / drawerTab / expertQueue 从 useChatSession 导入（见上方 import 区）。
// 右栏段态与会话级 UI 态同寿命：切过程视图时文件段要让位。
const { railSeg } = useArtifactRail()
/**
 * 打开抽屉并强制落到指定页签。
 * 抽屉/页签是模块级会话态，深链进来时可能已停在同一页签且 open=true——
 * 同值赋值不触发 watch，抽屉会留在上一次的轨迹页签。制造一次边沿强制落位。
 */
async function openDrawerTab(target: string) {
  // 中栏页签都是「过程」的视图：点它 = 要看过程——文件段态先让位，
  // 否则点击看起来没反应。复位放这里而非抽屉内：切页签会先关抽屉
  // （组件卸载，内部 watcher 死亡），边沿跨不过卸载窗口。
  railSeg.value = 'process'
  if (traceOpen.value) traceOpen.value = false
  drawerTab.value = undefined
  await nextTick()
  drawerTab.value = target
  traceOpen.value = true
}
/** 中栏 tab 条：点当前页签收起抽屉，点别的页签切换内容（抽屉里不再有第二套页签）。 */
function toggleDrawerTab(target: string) {
  if (traceOpen.value && drawerTab.value === target) {
    traceOpen.value = false
    return
  }
  void openDrawerTab(target)
}

/*
 * 顶栏「···」菜单（right-rail 板 ③）：会话树收编 = 本地切抽屉页签；
 * 连接器 / 并行工作区是别处已有的复制品 = 链接过去，不在对话页重挂。
 */
const moreBtnEl = ref<InstanceType<typeof AppButton> | null>(null)
const moreMenuEl = ref<HTMLElement | null>(null)
const { open: moreOpen, style: moreStyle, openAt: openMoreAt, close: closeMore } = useCtxMenu(200)

function openMoreMenu() {
  // ref 挂 AppButton 上拿到的是实例代理，锚点取真实 DOM（ActivityPanel 同款坑）。
  const el = moreBtnEl.value?.$el instanceof HTMLElement ? moreBtnEl.value.$el : null
  if (!el) return
  openMoreAt(el)
  void nextTick(() => focusFirstMenuItem(moreMenuEl.value))
}

function gotoTreeBranch() {
  closeMore()
  void openDrawerTab('tree')
}
function gotoConnectors() {
  closeMore()
  void router.push({ path: '/capabilities', query: { tab: 'connector' } })
}
function gotoWorktree() {
  closeMore()
  const id = activeProjectId.value
  void router.push(id ? { path: `/projects/${id}`, query: { tab: 'worktree' } } : { path: '/projects' })
}

/**
 * 把会话切进某个 worktree。
 * Pi 的 cwd 在进程启动时固定、协议里没有 set_cwd，所以换工作区只能停内核重起；
 * 旧对话里全是主仓路径，换区必须清上下文，否则模型会照着旧路径改文件。
 */
async function enterWorktree(payload: { path: string; branch: string }) {
  const { path, branch } = payload
  traceOpen.value = false
  await stop().catch(() => {})
  messages.value = []
  cwd.value = path
  // 留一条系统标记：消息清空后仍停在会话态（不会退回落地页），
  // 且用户能看出「上下文从这一刻换了工作区」。
  // 内核重启交给 watch(cwd) —— cwd 变了就重起（Pi 的 cwd 只能在进程启动时定）。
  pushSystem(t('会话已切入 worktree：{branch}（新会话，工作目录 {path}）', { branch, path }))
}
const { focusSeq } = useRunFocus()
const { state: activity, interrupt } = useActivity(messages, streaming)

/**
 * 团队运行日志的唯一订阅点：从消息流聚合 (teamId, runId) 引用全集，
 * events 单点轮询后同时下发派遣卡（MessageList）与轨迹树（RunGraph）。
 * 坑：两处若各自起轮询，同一份磁盘日志收敛速度不同，同屏读数会互相矛盾。
 */
const dispatchRefs = computed(() => {
  const out: { teamId: string; runId: string }[] = []
  const seen = new Set<string>()
  for (const m of messages.value) {
    if (m.tool !== 'team_dispatch' && m.tool !== 'team_replay') continue
    if (m.toolError || !m.toolTeamId || !m.toolRunId) continue
    const k = `${m.toolTeamId}:${m.toolRunId}`
    if (seen.has(k)) continue
    seen.add(k)
    out.push({ teamId: m.toolTeamId, runId: m.toolRunId })
  }
  return out
})
const teamEvents = useTeamRunFeed(dispatchRefs)

/**
 * 未收口的派遣运行（团队还在跑的那批）。扩展在 dispatch() 第一行**同步**写
 * run_start 后才返回工具结果，所以 run_id 到手即意味着磁盘有行；缺行
 * 按「还在启动」算（卡片同口径显示「正在启动…」），不据此判终结。
 * 僵死 = 调度链已断，不是「还在跑」——推荐芯片不能被一次死运行永久压掉。
 */
const liveDispatchRefs = computed(() =>
  dispatchRefs.value.filter((r) => {
    const list = teamEvents.value[r.teamId]
    if (!list?.length) return true
    const run = groupTeamRuns(list).find((x) => x.runId === r.runId)
    if (!run) return true
    return !teamRunsSettled(run) && !teamRunStalled(run, Date.now())
  }),
)
const teamLive = computed(() => liveDispatchRefs.value.length > 0)

// 会话级事件流：轨迹面板与智能体浏览器共享一条订阅，避免重复消费同一事件。
const piEvents = usePiEvents(300)
provide(PI_EVENTS, piEvents)
onMounted(() => {
  void piEvents.ensure()
  // 接力提示要用专家名，而不是裸 id。
  void expertsList()
    .then((list) => {
      expertNames.value = Object.fromEntries(list.map((e) => [e.id, e.name]))
    })
    .catch(() => {})
  // 拖拽上传：窗口级监听，hero 与会话态共用（落地页也要能拖文件进来）。
  void initDragDrop()
  // 粘贴字节：同样窗口级——hero 与会话态共用一份判定与落盘。
  window.addEventListener('paste', onPasteImage)
})

/**
 * 落地页 or 会话流。
 * 判据只看「有没有消息」——**不看工作目录**。选完项目仍然停在落地页，
 * 用户按下回车、消息进列表之后才切到会话流（详见 `@/composables/chatStage`）。
 */
const showHero = computed(() => shouldShowHero(messages.value.length, streaming.value))

/** 气泡下「运行链路」入口 → 展开过程抽屉；图在轨迹页签里渲染（见 TraceDrawer）。 */
watch(focusSeq, () => {
  if (!showHero.value) traceOpen.value = true
})

/**
 * dsh 式统计行的两个计数：轮次 = 用户消息条数，步数 = 带工具的消息条数。
 * 放在 ChatView 而不是 ComposerStatus 里，是为了不让状态条反过来依赖消息列表
 * （它只管输入框附近的状态，数据由上层喂）。
 */
const chatCounts = computed(() => ({
  turns: messages.value.filter((m) => m.role === 'user').length,
  steps: messages.value.filter((m) => m.tool).length,
}))

/**
 * 本轮是否被用户中止（dsh 中断收据的数据源）。MessageList 只在「末尾 turn +
 * 这个标记为真」时渲染「已中断」；下一轮开始流式即清零，不会串到别的轮次上。
 */
const abortedTurn = ref(false)
watch(
  streaming,
  (on, was) => {
    if (on && !was) abortedTurn.value = false
  },
)

/**
 * 中断本轮：优先内核原生 `abort`（优雅中止，进程/会话树/上下文全保留）；
 * 仅当内核已无应答（abort 自身失败）才退回复古的 `pi_stop` 杀进程兜底，
 * 并抑制伴生的「内核进程已退出」系统消息——那是用户主动停的，不该报警。
 */
async function abort() {
  // 用户主动中断：接力队列一起作废，别在停手后自动换下一位继续跑。
  relayRemaining.value = []
  relayPrev.value = ''
  interrupt()
  try {
    await abortTurn()
    abortedTurn.value = true
    traceLog('abort:graceful')
  } catch (e) {
    traceLog('abort:fallback-stop', String(e))
    suppressExitNotice()
    await stop().catch(() => {})
  }
}

/**
 * 停止键统一入口：主轮次在跑先中止本轮；团队有未收口运行，逐支写取消标记
 * （扩展轮询到即 kill 成员子进程，已排队成员记「已取消」不再 spawn）。
 * 两条通道互不排斥——一次点击把「眼前这轮」和「后台那批」都停下来。
 */
async function onStopAll() {
  if (streaming.value) await abort()
  const refs = liveDispatchRefs.value
  if (!refs.length) return
  relayRemaining.value = []
  relayPrev.value = ''
  await Promise.all(
    refs.map((r) => agentTeamCancelRun(r.teamId, r.runId).catch(() => {})),
  )
  traceLog('team:cancel', refs.map((r) => `${r.teamId}:${r.runId}`).join(','))
}

const draft = ref('')

/**
 * 推荐 chip：扩展在轮次落定后经 entry_appended 写入三条延续问题。
 * 填入草稿不自动发——用户保留改写权；「换一批」本地轮转顺序（无源可换，
 * 不伪装成新生成）；关闭只藏当前批，下一条推荐到达自动复位。
 */
const suggestOffset = ref(0)
const suggestDismissed = ref(false)
const visibleSuggestions = computed(() => {
  const items = suggestions.value
  if (!items.length || suggestDismissed.value) return []
  // 团队还在跑就藏延续问题——成员没收口，「接下来问什么」是伪命题；
  // run_end 后内核才发 entry_appended，suggestions 天然晚于卡片，这里补的是
  // 「上一轮的 chip 挂着不消失」的窗口（本轮 dispatch 未落定）。
  if (teamLive.value) return []
  const n = items.length
  const off = suggestOffset.value % n
  return [...items.slice(off), ...items.slice(0, off)]
})
watch(suggestions, () => {
  suggestOffset.value = 0
  suggestDismissed.value = false
})
function pickSuggestion(text: string) {
  onComposerInsert(text)
}
function rotateSuggestions() {
  suggestOffset.value++
}

const projects = ref<{ id: string; name: string; path: string | null }[]>([])

/** 首页「没目录也先发」的暂存文本（见 `submitHero`）：工作区就位后由 `watch(cwd)` 补发。 */
const pendingHero = ref('')
/** 暂存的专家：目录选完补发时一起带上，不然「先选目录」会吞掉首页选的专家。 */
const pendingHeroExperts = ref<string[]>([])
/** 暂存的附件（含 webview src）：目录取消时原样放回托盘，不让人重拖一遍。 */
const pendingHeroAtts = ref<PendingAttachment[]>([])
/** 父级正在为首页拉起目录：只用于让 Hero 显示等待态。 */
const heroPicking = ref(false)
/** 非阻塞提示：不再用 `alert()` 打断（Tauri 里会卡住整个 webview）。 */
const notice = ref('')
let noticeTimer: ReturnType<typeof setTimeout> | null = null

function warn(msg: string) {
  notice.value = msg
  if (noticeTimer) clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => {
    notice.value = ''
    noticeTimer = null
  }, 6000)
}

/**
 * 多模态输入侧：选图/文件 → 落盘到 app_config_dir/attachments → 缩略图预览 →
 * 发送时把路径引用块交给 Pi。Pi RPC 当前只接受字符串 prompt，故走引用路径绕行。
 * 浏览器模式下无 Tauri IPC，附件能力不可用，按钮置灰并提示。
 */
interface PendingAttachment {
  id: string
  name: string
  kind: 'image' | 'file'
  path: string
  size?: number
  /** Tauri webview 里显示本地图需经 convertFileSrc 转成可加载的 src。 */
  src: string
}

const pendingAttachments = ref<PendingAttachment[]>([])

/**
 * 待发送引用：从 assistant 正文选区摘出来的文本片段（可带批注）。
 * 与附件同层并列在托盘里，发送时以 `[引用 / quotes]` 块随 prompt 下发。
 */
const pendingQuotes = ref<PiQuote[]>([])

/** 本轮最近一次下发的原文与附件：超时后回填输入框，用户回车即可续上。 */
const lastDispatch = ref<{ text: string; attachments: PiAttachment[]; quotes: PiQuote[] } | null>(null)

/** 发送载荷只带内核/回放需要的字段，不把 webview src 写进 journal。 */
function attachmentsPayload(): PiAttachment[] {
  return pendingAttachments.value.map(({ id, name, kind, path, size }) => ({ id, name, kind, path, size }))
}

function isImageName(name: string) {
  return /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(name)
}

/** 收进待发送托盘的公共落子：选文件/拖拽/粘贴三条通道共用（铁律：重复逻辑抽离）。 */
function pushTrayAttachment(info: { path: string; name: string; size: number }) {
  pendingAttachments.value.push({
    id: `att${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    name: info.name,
    kind: isImageName(info.name) ? 'image' : 'file',
    path: info.path,
    size: info.size,
    src: convertFileSrc(info.path),
  })
}

/**
 * 把一个磁盘路径收进待发送托盘（选文件与拖拽共用同一条落盘路径）。
 * 复制进托管目录：用户原文件可能被删/移动，落盘副本更稳。
 * 返回 true 表示已入托盘；失败时给可读原因并返回 false。
 */
async function addAttachmentPath(p: string): Promise<boolean> {
  try {
    const info = await invoke<{ path: string; name: string; size: number }>('attachment_add', { src: p })
    pushTrayAttachment(info)
    return true
  } catch (e: any) {
    warn(t('附件添加失败：{0}', [e?.message ?? e]))
    return false
  }
}

/**
 * 粘贴字节：剪贴板图片没有磁盘路径，读成 base64 走
 * `attachment_add_bytes` 落同一托管目录——托盘与回放分不出图是拖进来
 * 的还是粘进来的，不需要第二套渲染。
 * 监听挂 window 而不是 hero/composer 两个 textarea：托盘状态本来就在这里，
 * 分开绑是重复代码；判定条件是「焦点在对话输入区 + 剪贴板里有图片」，
 * 纯文本粘贴不拦（走默认通道），其他页面的输入框粘贴不抢（target 不在
 * 对话区直接放过）。
 */
async function addAttachmentBytes(blob: Blob, mime: string): Promise<boolean> {
  if (!IN_TAURI) {
    warn(t('附件需要桌面 App：请运行 npm run app:dev 启动后再用'))
    return false
  }
  try {
    const buf = new Uint8Array(await blob.arrayBuffer())
    // 分块转二进制串：大图一次性 fromCharCode(...buf) 会爆参数栈。
    let bin = ''
    for (let i = 0; i < buf.length; i += 0x8000) {
      bin += String.fromCharCode(...buf.subarray(i, i + 0x8000))
    }
    const info = await invoke<{ path: string; name: string; size: number }>(
      'attachment_add_bytes',
      { data: btoa(bin), ext: mime.split('/')[1]?.split(';')[0] ?? '' },
    )
    pushTrayAttachment(info)
    return true
  } catch (e: any) {
    warn(t('附件添加失败：{0}', [e?.message ?? e]))
    return false
  }
}

function onPasteImage(e: ClipboardEvent) {
  const el = e.target as HTMLElement | null
  if (!el || el.tagName !== 'TEXTAREA') return
  // 只认对话输入区：hero 与会话态 composer，别的 textarea（专家草稿/记忆）不抢粘贴。
  if (!el.closest('.hero-input-wrap') && !el.closest('.composer')) return
  const items = e.clipboardData?.items
  if (!items) return
  const imgs: File[] = []
  for (const it of items) {
    if (it.kind === 'file' && it.type.startsWith('image/')) {
      const f = it.getAsFile()
      if (f) imgs.push(f)
    }
  }
  // 没有图片就是纯文本粘贴——不 preventDefault，默认行为继续。
  if (!imgs.length) return
  e.preventDefault()
  for (const f of imgs) void addAttachmentBytes(f, f.type)
}

async function onAttach() {
  if (!IN_TAURI) {
    warn(t('附件需要桌面 App：请运行 npm run app:dev 启动后再用'))
    return
  }
  const selected = await pickFiles({
    multiple: true,
    title: t('选择要附带的图片或文件'),
  })
  if (!selected || selected.length === 0) return
  const paths = Array.isArray(selected) ? selected : [selected]
  for (const p of paths) await addAttachmentPath(p)
}

/**
 * 拖拽上传：文件从系统拖进窗口 → 松手即入附件托盘。
 * 走 Tauri 原生 drag-drop 通道（`getCurrentWebview().onDragDropEvent`）而不是
 * HTML5 drop 事件：webview 里 OS 文件拖拽根本不给 DataTransfer（只有文件名没有
 * 路径），原生通道直接给绝对路径列表，正好喂给 attachment_add。粘贴图片走
 * 窗口 paste 事件 + `attachment_add_bytes`。
 * 监听只挂一次（onMounted 注册 / onUnmounted 摘除），drop 之外的事件类型
 * enter/over/leave 只翻转高亮态，不碰数据。
 */
const dragOver = ref(false)
let unlistenDrag: (() => void) | null = null
/** 组件已卸载但监听还在路上：动态 import + onDragDropEvent 都是异步的，
 * 快速切路由时若不补这一刀，回调会在下一次挂载后重复触发（一次 drop 落两份附件）。 */
let dragDisposed = false

async function initDragDrop() {
  if (!IN_TAURI) return
  try {
    const { getCurrentWebview } = await import('@tauri-apps/api/webview')
    const un = await getCurrentWebview().onDragDropEvent((e) => {
      if (e.payload.type === 'drop') {
        dragOver.value = false
        for (const p of e.payload.paths) void addAttachmentPath(p)
        return
      }
      if (e.payload.type === 'enter') dragOver.value = true
      else if (e.payload.type === 'leave') dragOver.value = false
    })
    if (dragDisposed) un()
    else unlistenDrag = un
  } catch {
    // 拖拽通道挂不上不是致命错误：选文件按钮还在，静默降级。
  }
}

function removeAttachment(id: string) {
  pendingAttachments.value = pendingAttachments.value.filter((a) => a.id !== id)
}

function removeQuote(id: string) {
  pendingQuotes.value = pendingQuotes.value.filter((q) => q.id !== id)
}

/** MessageList 选区浮层/产物卡点「添加到对话」→ 落托盘。批注空就不存批注字段。 */
function onQuoteAdd(payload: { text: string; note?: string; source?: string; kind?: 'text' | 'widget' }) {
  const text = payload.text.trim()
  if (!text) return
  pendingQuotes.value.push({
    id: `q${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    kind: payload.kind ?? 'text',
    text,
    ...(payload.note?.trim() ? { note: payload.note.trim() } : {}),
    ...(payload.source ? { source: payload.source } : {}),
  })
}

/** 轨迹 tab 徽标：内核真实上报的工具调用次数（stats 是 computed，模板不自动解包）。 */
const trackCalls = computed(() => piEvents.stats.value.calls)

/**
 * 本轮 agent 步骤。
 * 轨迹抽屉默认是收起的，但「agent 现在在干什么」不该藏起来 —— 用户要的是
 * 对话区就能看见轨迹。之前是一排重复的 `⚡bash` chip（同名各占一格、只留最近
 * 4 条），信息密度低又跨轮串台；现在按「最后一次 turn_start 之后」取本轮工具
 * 调用，同名合并计数，右槽给总步数与累计时长。
 * 时长直接用内核事件已有的 `at`（到达毫秒）首尾相减，不新增状态通道。
 */
const runToolCalls = computed(() => currentRunToolCalls(piEvents.events.value))

/** 同名工具合并计数，按次数从多到少；上限 6 组，再多就只留在轨迹抽屉里。 */
const stepGroups = computed(() => {
  const map = new Map<string, { title: string; count: number; detail: string }>()
  for (const e of runToolCalls.value) {
    const hit = map.get(e.title)
    if (hit) hit.count += 1
    else map.set(e.title, { title: e.title, count: 1, detail: e.detail })
  }
  return [...map.values()].sort((a, b) => b.count - a.count).slice(0, 6)
})

const stepTotal = computed(() => runToolCalls.value.length)

/** 本轮累计时长（<1 步没有区间，返回空串由模板隐藏）。 */
const runSpanText = computed(() => {
  const cs = runToolCalls.value
  if (cs.length < 2) return ''
  const s = Math.max(0, cs[cs.length - 1].at - cs[0].at) / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
})

const stepsVisible = computed(() => streaming.value || stepTotal.value > 0)

/**
 * 本轮 token 收据段：
 * 与 chips/步数同一行，口径按 runId 切本轮、累加 message_end 的 usageReport。
 * provider 不回 usage 或事件没信封时为 0——整段隐藏，不画「0 tokens」假数字。
 */
const stepTokensText = computed(() => {
  const n = currentRunTokens(piEvents.events.value)
  if (!n) return ''
  return n >= 10_000 ? `${(n / 1000).toFixed(1)}k tokens` : `${n} tokens`
})

const { byMessage: artifacts, scan: scanArtifacts, auto: autoArtifacts } = useArtifacts(cwd)

/* ── 会话产物自动归档 ────────────────────────────────────────
 * 触发点：每次运行落定（streaming true → false），成功与失败都走这里。
 * 归档是旁路：任何错误只提示，不改变会话状态。 */
let archiveArmed = false

function localDate(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 临时工作区名的时间戳：MM-DD HH:mm，同分钟连点也不影响（项目 id 才是唯一键）。 */
function formatStamp(at: number): string {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

async function archiveArtifacts() {
  try {
    // 落定后补扫一次：auto 扫描有 500ms 防抖，这里要拿最新结果。
    await scanArtifacts(messages.value)
    const paths = [...new Set(Object.values(artifacts.value).flat().map((a) => a.path))]
    if (paths.length) {
      const title =
        (messages.value.find((m) => m.role === 'user')?.text ?? '').trim().slice(0, 40) ||
        t('会话')
      const report = await libraryArchiveSession(PI_SESSION_ID, title, localDate(), paths)
      if (report.failed) warn(t('资料库自动归档失败，可在资料库重试'))
    }
    // Hindsight retain：纯对话没有产物文件也要沉淀，否则资料库永远空着。
    await archiveConversationNote()
    await distillMemoryFromTurn()
  } catch {
    // 归档失败不能影响会话本身：提示留在顶部，会话继续可用。
    warn(t('资料库自动归档失败，可在资料库重试'))
  }
}

/** 把一轮问答写成 markdown 存进资料库「对话沉淀/日期」。只有真内容才存。 */
async function archiveConversationNote() {
  const first = messages.value.find((m) => m.role === 'user' && m.text?.trim())
  if (!first) return
  const pairs = messages.value.filter((m) => m.text?.trim() && !m.tool)
  if (pairs.length < 2) return
  const body = pairs
    .map((m) => `## ${m.role === 'user' ? t('用户') : t('Pi')}\n\n${m.text}`)
    .join('\n\n')
  const title = first.text.trim().slice(0, 40).replace(/[\\/:*?"<>|]/g, '_') || t('会话')
  try {
    await libraryCreate(`对话沉淀/${localDate()}`, `${title}.md`, `# ${title}\n\n${body}\n`) // i18n-ignore: 资料库目录是数据路径，非 UI 文案
  } catch {
    // 与产物归档同策略：旁路失败不打断会话。
  }
}

/** 已抽过的用户消息：同一次会话里不重复写记忆。 */
const distilledIds = new Set<string>()

/** Mem0/Hindsight 的 retain 轻量版：只从新增的用户消息里抽显式事实。 */
async function distillMemoryFromTurn() {
  if (!IN_TAURI) return
  const fresh = messages.value.filter(
    (m) => m.role === 'user' && m.text?.trim() && !m.queued && !distilledIds.has(m.id),
  )
  if (!fresh.length) return
  try {
    const existing = (await agentMemoryList()).map((e) => e.text)
    const candidates = dedupeCandidates(
      fresh.flatMap((m) => extractMemoryCandidates(m.text)),
      existing,
    )
    // dedupeCandidates 内部已用 seen 去重（含同批候选之间），这里直接写。
    for (const c of candidates) await agentMemoryStore(c.text, c.tags)
  } catch {
    // 抽取是旁路：失败静默，下次落定还能再试（id 未标记）。
    return
  }
  for (const m of fresh) distilledIds.add(m.id)
}
let stopArtifacts: (() => void) | null = null

/**
 * 载入项目清单与活动项目。
 * 顺序不能反：活动项目一变就会触发下面的 watcher，而 watcher 要在本地清单里
 * 查这个项目的目录 —— 清单还没就位的话，它只能当「查不到」处理。
 */
async function loadActive() {
  projects.value = await listOf(invoke<any[]>('projects_list'))
  await loadActiveProject()
  // 重新挂载时活动项目往往**没变**（共享 ref 不变 → watcher 不触发），
  // 所以这里必须自己补一次，否则从项目页回到对话页就会停在空白首页。
  await syncCwdFromActive(activeProjectId.value)
}

/** 切活动项目：走共享状态，Sidebar 里点的和这里点的是同一条路。 */
async function setActiveProject(id: string) {
  await activateProject(id)
}

/**
 * 活动项目 → 工作目录。
 * 没有目录的项目**不能静默成功** —— 那正是「换了项目但界面毫无反应」的来源：
 * 直接拉起目录选择器给它绑一个，用户点一下就有了下一条可走的路。
 */
async function syncCwdFromActive(id: string | null) {
  const p = projects.value.find((x) => x.id === id)
  if (!p) return
  if (p.path) {
    cwd.value = p.path
    await maybeIndexProject(id)
    return
  }
  // 已经在问用户要目录了就别重复弹（watcher 与挂载时的那次会撞在一起）
  if (heroPicking.value) return
  warn(t('项目「{0}」还没有工作目录，选一个文件夹后就能开工。', [p.name]))
  await pickHeroDirectory(p.id)
}

watch(activeProjectId, (id) => {
  void syncCwdFromActive(id)
})

/**
 * 项目落到有目录之后：先读后端落库的索引状态，只有「从未索引过」（none）
 * 才真正去遍历文件并生成 codebase-memory-mcp 的索引 db —— 这是用户之前
 * 最在意的「只转圈、不干活」问题的正解。已索引/失败过的都不会重复触发。
 */
async function maybeIndexProject(id: string | null) {
  if (!id) return
  const status = await refreshCodebaseStatus(id).catch(() => null)
  if (status && status.status === 'none') {
    void indexProjectCodebase(id).catch((e) => warn(t('代码库索引失败：{0}', [String(e)])))
  }
}

/** 已有项目补绑目录：落库 → 本地清单同步 → 激活。 */
async function onBindDirectory(payload: { id: string; dir: string }) {
  try {
    await invoke('project_set_path', { id: payload.id, path: payload.dir })
    const p = projects.value.find((x) => x.id === payload.id)
    if (p) p.path = payload.dir
    await activateProject(payload.id)
    // 绑定的就是当前活动项目时 id 没变，watcher 不会再触发 —— 这里直接落定。
    cwd.value = payload.dir
    // 换目录 = 换工作区，必须重新建索引（旧的索引已对不上新目录）。
    void indexProjectCodebase(payload.id).catch((e) => warn(t('代码库索引失败：{0}', [String(e)])))
  } catch (e) {
    warn(t('绑定工作目录失败：{0}', [String(e)]))
  }
}

async function onPickDirectory(dir: string) {
  if (!dir) return
  const name = dir.replace(/\\/g, '/').split('/').filter(Boolean).pop() || t('新项目')
  try {
    const snapshot = await createProject(name, '', undefined, dir)
    const p = {
      id: snapshot.project.id,
      name: snapshot.project.name,
      path: snapshot.project.path || dir,
    }
    if (!projects.value.some((x) => x.id === p.id)) {
      projects.value.push(p)
    }
    await setActiveProject(p.id)
  } catch (e) {
    warn(t('创建项目失败：{0}', [String(e)]))
  }
}

/**
 * 首页发送。
 * 未绑定工作目录时**不拦着用户打字，也不再弹目录选择器**把这句话先记下来，
 * 自动创建一个临时工作区（`workspace_scratch_create`）并登记成项目激活，
 * `watch(cwd)` 里把这句补发出去——任务立即跑起来、产物有落点，形态对齐参考图。
 * 手动选目录的入口（WorkspacePicker / 「选择本地目录」）原样保留，自动创建只是默认路。
 * 这段编排必须放在本组件 —— 首页 Hero 在 `cwd` 一旦就位就会卸载，
 * 它自己没有机会「建完再发」。
 */
async function submitHero(text: string) {
  // 专家是持续选择：与 WorkBuddy 一致，选中后每条消息都带同一身份，直到用户移除 chip。
  const experts = expertQueue.value.slice()
  // 附件托盘状态一直在父级，「只拖图不写字」也从这里下发。
  const atts = attachmentsPayload()
  if (!text.trim() && !atts.length) return
  if (!cwd.value) {
    pendingHero.value = text
    pendingHeroExperts.value = experts
    // 暂存完整对象（含 webview src）：创建失败时能原样放回托盘。
    pendingHeroAtts.value = pendingAttachments.value.slice()
    pendingAttachments.value = []
    await createScratchWorkspace()
    return
  }
  pendingAttachments.value = []
  await dispatchToPi(text, atts.length ? atts : undefined, experts)
}

/**
 * 无项目/目录时自动开工作区：建目录 → 登记为项目 → 激活。
 * 之后的一切走现成编排：`watch(cwd)` 在内核重启后消费 pendingHero（文本、
 * 专家、附件一起补发），产物扫描（useArtifacts，root=cwd）天然可用。
 * 不设超时护栏：`workspace_scratch_create` 是 async 命令（线程池执行），
 * 没有原生选择器那种「永不返回」的挂死面，与兄弟函数 `onPickDirectory` 同纪律。
 * 失败不静默——退回还原现场（暂存清空、附件回托盘），并把原因原样亮出来；
 * 草稿语义在 ChatHero：无 cwd 时不清空输入框，用户可以直接重发。
 */
async function createScratchWorkspace() {
  if (heroPicking.value) return
  heroPicking.value = true
  try {
    const dir = await invoke<string>('workspace_scratch_create')
    const name = t('临时工作区 {0}', [formatStamp(Date.now())])
    const snapshot = await createProject(name, t('首页未选择项目时自动创建'), undefined, dir)
    const p = {
      id: snapshot.project.id,
      name: snapshot.project.name,
      path: snapshot.project.path || dir,
    }
    if (!projects.value.some((x) => x.id === p.id)) projects.value.push(p)
    await setActiveProject(p.id)
    warn(t('已自动创建临时工作区，产物会落在这里。'))
  } catch (e) {
    restorePendingHero()
    warn(t('自动创建工作区失败：{0}', [String(e)]))
  } finally {
    heroPicking.value = false
  }
}

/**
 * 未发出的暂存还原：目录选择取消/超时，或 自动创建工作区失败（文本本来就还留在
 * hero 草稿里）。取消不该让用户白选一次专家——它和草稿是同一轮未发送的输入。
 */
function restorePendingHero() {
  pendingHero.value = ''
  if (pendingHeroExperts.value.length) {
    expertQueue.value = pendingHeroExperts.value
    pendingHeroExperts.value = []
  }
  // 取消目录选择：暂存的附件放回托盘（与草稿同语义——没发出去就还在）。
  if (pendingHeroAtts.value.length) {
    pendingAttachments.value = pendingHeroAtts.value.slice()
    pendingHeroAtts.value = []
  }
}

/**
 * 给已有项目补绑目录（原生选择器）： 之后，首页「没目录直接发」改走
 * `createScratchWorkspace` 自动创建，这里只剩「项目存在但缺目录」的兜底路
 * （`syncCwdFromActive` 调用）。新建项目的目录入口在 WorkspacePicker「选择本地目录…」。
 */
async function pickHeroDirectory(bindProjectId: string) {
  if (heroPicking.value) return
  heroPicking.value = true
  try {
    const { dir, timedOut } = await pickDirectoryGuarded()
    if (timedOut) {
      restorePendingHero()
      warn(PICK_TIMEOUT_NOTE())
      return
    }
    if (!dir) {
      restorePendingHero()
      warn(t('没有选择工作目录。'))
      return
    }
    await onBindDirectory({ id: bindProjectId, dir })
  } finally {
    heroPicking.value = false
  }
}

/** 下发到内核：项目上下文前缀（预算裁剪后）+ 用户原文 + 附件引用块。 */
/**
 * 专家接力：勾选顺序即执行顺序。第一位随本轮 prompt 下发，
 * 之后每轮落定（streaming=false）把上一位产出作为下一位的输入再发。
 * 取消/中断时清空队列，避免停了之后还自动续跑。
 */
/** 本轮绑定的专家团（0/1 项）：chip 持续展示，发送时转成 team_dispatch 工具指令。
 * 以前点团队把命令塞进输入框，用户看见一串内部 id。 */
const teamQueue = ref<string[]>([])
const relayRemaining = ref<string[]>([])
const relayPrev = ref('')
const expertNames = ref<Record<string, string>>({})

function expertLabel(id: string) {
  return expertNames.value[id] ?? id
}

async function runRelay() {
  const [next, ...rest] = relayRemaining.value
  if (!next) return
  const from = relayPrev.value
  relayRemaining.value = rest
  relayPrev.value = next
  const last = [...messages.value]
    .reverse()
    .find((m) => m.role === 'assistant' && m.text?.trim())
  if (!last?.text?.trim()) {
    pushSystem(t('交接中止：上一位专家没有产出'))
    relayRemaining.value = []
    return
  }
  pushSystem(t('交接：{0} → {1}', [from ? expertLabel(from) : t('上一位'), expertLabel(next)]))
  const body = `${t('上一位专家的产出：')}\n\n${last.text.trim()}\n\n${t('请在此基础上继续。')}`
  if (!(await ensureKernelReady())) {
    relayRemaining.value = []
    return
  }
  try {
    await send(body, undefined, { id: next, handoffFrom: from || undefined })
    traceLog('expert:relay', `${from}->${next}`)
  } catch (e) {
    pushSystem(t('交接失败：{0}', [String(e)]))
    relayRemaining.value = []
  }
}

watch(streaming, (on) => {
  if (!on) void runRelay()
})

/**
 * 团队派遣看门狗：指令发了 ≠ 派遣成了。
 * 实证 ：牵头模型把 team_dispatch 当 MCP 接口去找（mcp_list_tools
 * 返回空后就放弃），整轮零工具调用落定，用户只看到一句「未能执行调度」——
 * 团队没了。轮次落定时扫本轮消息，缺 team_dispatch 调用就落系统消息，
 * 把「没派出去」说明白，不让静默失败伪装成正常回复。
 */
const dispatchWatch = ref<{ teamId: string; fromIndex: number } | null>(null)
watch(streaming, (on) => {
  if (on) return
  const w = dispatchWatch.value
  if (!w) return
  dispatchWatch.value = null
  // 用户主动中断不算派遣失败：中断收据已经在别处落，这条系统消息是噪音
  if (abortedTurn.value) return
  const tail = messages.value.slice(w.fromIndex)
  if (!tail.some((m) => m.tool === 'team_dispatch')) {
    pushSystem(t('团队派遣未执行：本轮没有出现 team_dispatch 调用。直接重发本条消息即可再试；反复发生请换更强的牵头模型。'))
  }
})

// 运行落定才归档：回放/初始化时 streaming 一直是 false，不会误触发。
watch(streaming, (on) => {
  if (on) {
    archiveArmed = true
    return
  }
  if (!archiveArmed) return
  archiveArmed = false
  void archiveArtifacts()
})

/**
 * 下发前对齐内核：模型 / 工具白名单只在进程启动时读，`pi_start` 按启动签名判断
 * 复用还是重建。少了这一步，「本地模型已接入但没点重启」会静默沿用旧 provider，
 * 消息发给了错的模型，界面没有任何提示。
 */
async function ensureKernelReady(): Promise<boolean> {
  if (!cwd.value) {
    warn(t('请先选择项目或工作目录'))
    return false
  }
  try {
    await start(cwd.value)
    return true
  } catch (e) {
    pushSystem(t('内核启动失败：{0}', [String(e)]))
    warn(String(e))
    traceLog('dispatch:start-fail', String(e))
    return false
  }
}

async function dispatchToPi(
  text: string,
  attachments?: PiAttachment[],
  experts?: string[],
  quotes?: PiQuote[],
) {
  // 三态分道：不带 = 纯文本；带专家 = 挂载 + 接力；带专家团 = team_dispatch。
  // 团队优先于专家——route 是 team 时 firstExpert 恒 undefined，专家身份不下发，
  // 否则策略白名单会把牵头的 team_dispatch 工具裁掉（「团队没了」根因）。
  const teamId = teamQueue.value[0] ?? ''
  const route = resolveSendRoute(experts ?? [], teamId)
  const [firstExpert, ...restExperts] = route.kind === 'expert' ? experts ?? [] : []
  relayRemaining.value = restExperts
  relayPrev.value = firstExpert ?? ''
  traceLog(`dispatch:${route.kind}`, text.slice(0, 50))
  // 记下本轮原文：超时收口后放回输入框。
  lastDispatch.value = { text, attachments: attachments ?? [], quotes: quotes ?? [] }
  // 乐观 UI：用户消息**先**落列表、落地页立刻切走。前缀收集是锦上添花，
  // 它若挂起（invoke 遇主线程被堵可能永不返回），绝不能挡住「消息至少看得见」——
  // 之前 pushUser 排在 await 之后，卡住时表现为「终端有日志、页面毫无反应」。
  pushUser(text, attachments, quotes)
  // 先落 journal 再收前缀：这段窗口内刷新 / 切会话，回放仍能还原这条消息。
  // 落盘失败也不阻断——send 会自行合成（journaled=false 时不跳过）。
  const noted = await noteUser(text, attachments, quotes)
  // 发送前对齐内核（模型配置变更后不走旧进程），失败已落系统消息，消息气泡保留。
  if (!(await ensureKernelReady())) return
  // 前缀收集加硬超时：3.5s 拿不到就空前缀发送。上下文少了可以忍，界面卡死不能忍。
  const rawPreamble = await withTimeout(taskContextPreamble(), 3_500, '').catch(() => '')
  const { preamble } = trimPreamble(rawPreamble)
  const body = preamble ? `${preamble}\n\n---\n\n${text}` : text
  // /：工作模式前缀拼在最外（preamble 之前，回放时被 `---` 切分剥掉）。
  // plan 挂待确认计划，该轮 assistant 回复落定时解析成计划卡；ask 只出不做。
  // 注意 user 气泡仍显示原文（pushUser 在上面已用 text 落过），不露指令。
  const finalBody =
    workMode.value === 'plan'
      ? withPlanInstruction(body)
      : workMode.value === 'ask'
        ? withAskInstruction(body)
        : body
  // 团队绑定：指令让模型调 team_dispatch 工具（立即返回运行号，成员后台跑）。
  // 不能拼 `/team dispatch` 命令——命令通道不产 agent 事件，前端等 settled 会卡 180s。
  // 与模式前缀同理——user 气泡已是原文，这里只改下发体。
  const dispatchBody = route.kind === 'team' ? teamDispatchInstruction(route.teamId, finalBody) : finalBody
  // 看门狗装弹：记下本轮起点，落定时查 team_dispatch 是否真被调用
  if (route.kind === 'team') dispatchWatch.value = { teamId: route.teamId, fromIndex: messages.value.length }
  if (workMode.value === 'plan') planPending.value = { task: text }
  // 开轮快照（Rust 记会话树叶子 + 打 marker），seq 挂到刚 push 的 user 消息上。
  // 失败不阻断发送——少一次回滚机会可以忍，消息发不出去不能忍。
  const turnSeq = await beginTurn(text)
  const userMsg = messages.value[messages.value.length - 1]
  if (turnSeq > 0 && userMsg && userMsg.role === 'user') userMsg.turnSeq = turnSeq
  try {
    await send(dispatchBody, attachments, firstExpert ? { id: firstExpert } : undefined, noted, quotes)
    traceLog('dispatch:sent')
  } catch (e) {
    const msg = String(e)
    // 内核已死（process_exit 之后）不该让用户手动救：自动拉起再补发一次。
    if (msg.includes(t('pi 未启动')) && cwd.value) {
      traceLog('dispatch:kernel-restart')
      try {
        await start(cwd.value)
        await send(dispatchBody, attachments, firstExpert ? { id: firstExpert } : undefined, noted, quotes)
        traceLog('dispatch:sent:after-restart')
        return
      } catch (e2) {
        pushSystem(t('内核自动重启后仍下发失败：{0}', [String(e2)]))
        warn(String(e2))
        traceLog('dispatch:fail', String(e2))
        return
      }
    }
    // 失败必须落进消息流：只在顶部飘一条 6 秒 notice，用户看到的就是「点了没反应」。
    pushSystem(t('内核未响应：{0}', [msg]))
    warn(msg)
    traceLog('dispatch:fail', msg)
  }
}

/**
 * 回合空闲超时收口（判据见 usePi.idleTimeoutMs）：
 * 消息回填输入框 → 内核自检 → 不可用就重新拉起。
 * 与用户主动取消（abort：中断收据）是两条可区分的路径。
 */
watch(timeoutTick, async () => {
  const last = lastDispatch.value
  if (last && !draft.value.trim()) {
    draft.value = last.text
    if (last.attachments.length && pendingAttachments.value.length === 0) {
      pendingAttachments.value = last.attachments.map((a) => ({
        ...a,
        id: `att${Date.now()}_${a.id}`,
        src: a.kind === 'image' ? convertFileSrc(a.path) : '',
      }))
    }
    // 引用同样恢复回托盘：超时收口不能把用户摘的片段吞掉。
    if (last.quotes.length && pendingQuotes.value.length === 0) {
      pendingQuotes.value = last.quotes.map((q) => ({ ...q, id: `q${Date.now()}_${q.id}` }))
    }
  }
  // usePi 已尽力 abort 掉这一轮。get_tree 有回包 = 内核还活着、本轮已收口；
  // 没回包 = 内核不可用，重新拉起，否则下一次发送会撞上残留状态。
  try {
    await rpc('get_tree', {}, 5_000)
    traceLog('turn:timeout-kernel-alive')
  } catch (e) {
    traceLog('turn:timeout-kernel-dead', String(e))
    suppressExitNotice()
    await stop().catch(() => {})
    try {
      if (cwd.value) await start(cwd.value)
      pushSystem(t('内核无响应，已重新拉起。'))
    } catch (e2) {
      pushSystem(t('内核重启失败：{0}', [String(e2)]))
    }
  }
})

/**
 * 「回到此处」：确认后还原该轮 edit/write 改过的文件 + fork 会话树到该
 * prompt 之前，前端消息列表从该条 user 消息起截断（prompt 重新可编辑/重发）。
 * 边界：bash 产生的变更不在快照范围（对齐 Claude Code checkpoint 明示限制），
 * 确认框与结果消息里都要写清楚。
 */
const rewinding = ref(false)
const rewindTarget = ref<{ id: string; turnSeq: number; text: string } | null>(null)

/**
 * 提问导航刻度条的数据面：messages 里 user 行的投影（id/text/ts）。
 * 显示与否不归这里——轮数阈值与容器宽度阈值在 PromptRail 内判；
 * 当前位置（activePromptId）由 MessageList 滚动折算上报，这里只中转。
 */
const centerEl = ref<HTMLElement | null>(null)
const msgListEl = ref<InstanceType<typeof MessageList> | null>(null)
const activePromptId = ref<string | null>(null)
const promptItems = computed(() =>
  messages.value
    .filter((m) => m.role === 'user')
    .map((m) => ({ id: m.id, text: m.text, ts: m.ts })),
)

function onRewindRequest(msg: { id: string; turnSeq?: number; text: string }) {
  const seq = msg.turnSeq
  if (!seq || rewinding.value) return
  rewindTarget.value = { id: msg.id, turnSeq: seq, text: msg.text }
}

/*
 * 确认框打开即 dry-run 预览（checkpoint_preview 只读不落盘）。
 * 请求序号守卫：弹窗快速开关/换目标时旧响应不能覆盖新预览——
 * 带着 seq 回来对不上就丢。失败降级为 null：确认框照常可确认，
 * 预览是辅助信息，不能反过来拦住回退。
 */
const rewindPreview = ref<RewindPreview | null>(null)
const rewindPreviewLoading = ref(false)
let rewindPreviewSeq = 0

watch(rewindTarget, async (target) => {
  if (!target) {
    rewindPreview.value = null
    rewindPreviewLoading.value = false
    return
  }
  const mySeq = ++rewindPreviewSeq
  rewindPreview.value = null
  rewindPreviewLoading.value = true
  try {
    const pv = await previewTurn(target.turnSeq)
    if (mySeq === rewindPreviewSeq) rewindPreview.value = pv
  } catch {
    // 降级静默：预览拿不到就不列，边界提示仍在
  } finally {
    if (mySeq === rewindPreviewSeq) rewindPreviewLoading.value = false
  }
})

/** 文件路径只显示文件名——全路径在 title 里。 */
function baseName(p: string): string {
  return p.split('/').pop() || p
}

async function onRewindConfirm() {
  const target = rewindTarget.value
  if (!target) return
  rewinding.value = true
  try {
    const rep = await rewindTurn(target.turnSeq)
    const idx = messages.value.findIndex((m) => m.id === target.id)
    if (idx >= 0) messages.value.splice(idx)
    const parts: string[] = []
    parts.push(
      rep.restored.length
        ? t('已还原 {0} 个文件', [rep.restored.length])
        : t('该轮没有改动过文件'),
    )
    if (rep.removed.length) parts.push(t('已删除 {0} 个新建文件', [rep.removed.length]))
    parts.push(
      rep.fork_entry_id ? t('会话已重开到该消息处（新分支）') : t('会话树未能重开（仅还原了文件）'),
    )
    if (rep.failed.length) parts.push(t('{0} 项失败：{1}', [rep.failed.length, rep.failed.join('；')]))
    pushSystem(t('已回到第 {0} 轮之前：{1}。', [target.turnSeq, parts.join('；')]))
    traceLog('rewind:done', String(target.turnSeq))
  } catch (e) {
    pushSystem(t('回滚失败：{0}', [String(e)]))
    traceLog('rewind:fail', String(e))
  } finally {
    rewinding.value = false
    rewindTarget.value = null
  }
}

/**
 * / 共用底座：把「某条 user 消息起的整轮」撤掉并重新派发。
 * 与 「回到此处」同一 checkpoint 机制（还原文件 + fork 会话树），差别在
 * 撤完之后不是留白，而是立刻用新文本重发——编辑重开带编辑后的文本，
 * 刷新末条带原提问的文本。截断即清产物：`artifacts` 是 messages 的深 watch
 * 扫描映射，消息没了，卡片随下一次扫描自然消失，不维护副账。
 * 失败分层：rewindTurn 抛错落这里的 failNote（编辑/重发各有其词）；
 * dispatch 阶段的失败 dispatchToPi 内部已落「内核未响应」进消息流，不重复报。
 */
const resending = ref(false)

async function rollbackAndResend(
  msg: { id: string; turnSeq?: number; text: string; attachments?: PiAttachment[]; quotes?: PiQuote[] },
  text: string,
  failNote: string,
  origin: 'edit' | 'regen',
) {
  const seq = msg.turnSeq
  if (!seq || streaming.value || rewinding.value || resending.value) return
  resending.value = true
  try {
    await rewindTurn(seq)
    const idx = messages.value.findIndex((m) => m.id === msg.id)
    if (idx >= 0) messages.value.splice(idx)
    // 专家身份取当前选择：与「现在重新发这条消息」的语义一致，不复刻历史轮身份。
    await dispatchToPi(text, msg.attachments, expertQueue.value.slice(), msg.quotes)
    traceLog(`resend:${origin}`, String(seq))
  } catch (e) {
    pushSystem(failNote)
    traceLog(`resend:${origin}:fail`, String(e))
  } finally {
    resending.value = false
  }
}

/** 就地编辑提交 → 回滚该轮 + 用编辑后文本重派。 */
function onEditResend(payload: { id: string; text: string }) {
  const msg = messages.value.find((m) => m.id === payload.id)
  if (!msg) return
  void rollbackAndResend(msg, payload.text, t('对话编辑失败，请稍后重试'), 'edit')
}

/** 刷新最后一条回复 → 撤该轮回复与产物，同文本重派。 */
function onRegen(msg: { id: string; turnSeq?: number; text: string; attachments?: PiAttachment[]; quotes?: PiQuote[] }) {
  void rollbackAndResend(msg, msg.text, t('对话重发失败，请稍后重试'), 'regen')
}

/**
 * 「开始执行」：批准计划 → 关掉 plan 模式（执行轮再注入计划指令会无限
 * 循环出计划）→ 把「已批准步骤 + 原始任务」作为新 prompt 下发。
 * 执行 prompt 走完整 dispatchToPi：该轮同样有 checkpoint 与 turn 记账。
 */
function onPlanExecute(m: {
  id: string
  plan?: { steps: string[]; task: string; state: 'pending' | 'executing' }
}) {
  if (!m.plan || m.plan.state !== 'pending' || streaming.value) return
  m.plan.state = 'executing'
  // 执行轮回到默认模式（再注入计划指令会无限循环出计划）
  workMode.value = 'agent'
  void dispatchToPi(buildExecPrompt(m.plan.task, m.plan.steps))
  traceLog('plan:execute', String(m.plan.steps.length))
}

/**
 * 「修改计划」：步骤回填输入框，plan 模式保持开启——
 * 用户改完再发仍是计划请求（出一版新计划卡），不会误触发执行。
 */
function onPlanRevise(m: {
  id: string
  plan?: { steps: string[]; task: string; state: 'pending' | 'executing' }
}) {
  if (!m.plan || m.plan.state !== 'pending') return
  draft.value = m.plan.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')
}

async function submit() {
  const text = draft.value.trim()
  // 允许「只发附件/引用、不写正文」。
  if (!text && pendingAttachments.value.length === 0 && pendingQuotes.value.length === 0) return
  if (!cwd.value) {
    warn(t('请先在「项目」中添加并选中一个活动项目'))
    return
  }
  const atts = attachmentsPayload()
  const qs = pendingQuotes.value.slice()
  draft.value = ''
  pendingAttachments.value = []
  pendingQuotes.value = []
  // 流式中提交 = 入队（内核 follow_up，本轮完全结束后自动执行），
  // 消息气泡照落——对话流连续，队列 chip 另行提示「排队中」。
  if (streaming.value) {
    pushUser(text, atts, qs)
    try {
      await followUp(text, atts, qs)
      traceLog('queue:follow-up', text.slice(0, 40))
    } catch (e) {
      pushSystem(t('入队失败：{0}', [String(e)]))
    }
    return
  }
  // 团队在后台跑、主内核已收口 = 插话给团队（steer）。成员是 one-shot 子进程，
  // 跑动中的那位插不进去——修正排在**下一个成员开工前**注入，这里如实告知时机，
  // 不假装「立刻生效」。附件/引用拼进下发全文，跟主链路口径一致。
  if (teamLive.value) {
    pushUser(text, atts, qs)
    const full = buildPrompt(text, atts, qs)
    try {
      const refs = liveDispatchRefs.value
      await Promise.all(refs.map((r) => agentTeamSteer(r.teamId, full, r.runId)))
      pushSystem(t('已排队插话：将在下一个成员开工时注入（当前跑动的成员不受影响）。'))
      traceLog('team:steer', text.slice(0, 40))
    } catch (e) {
      pushSystem(describeIpcError(e, t('插话')))
    }
    return
  }
  // 专家持续生效：发出去不清空，直到用户点 chip 的移除键才收回身份。
  const experts = expertQueue.value.slice()
  await dispatchToPi(text, atts, experts, qs)
}

/**
 * 「插话」：steer 注入当前轮（工具跑完后、下次 LLM 调用前生效），
 * 把跑偏的 agent 拽回当前输入。同样落 user 气泡保持对话连续。
 */
async function onSteer() {
  const text = draft.value.trim()
  if (!text || !streaming.value || !cwd.value) return
  const atts = attachmentsPayload()
  const qs = pendingQuotes.value.slice()
  draft.value = ''
  pendingAttachments.value = []
  pendingQuotes.value = []
  pushUser(text, atts, qs)
  try {
    await steerTurn(text, atts, qs)
    traceLog('queue:steer', text.slice(0, 40))
  } catch (e) {
    pushSystem(t('插话失败：{0}', [String(e)]))
  }
}

/** 「清空队列」：内核双清，被清出的文本恢复回编辑器——清空不该让用户白打一遍字。 */
async function onClearQueue() {
  try {
    const cleared = await clearQueue()
    const restored = [...(cleared?.steering ?? []), ...(cleared?.followUp ?? [])]
    if (restored.length && !draft.value.trim()) {
      draft.value = restored.join('\n')
    }
    traceLog('queue:clear', String(restored.length))
  } catch (e) {
    pushSystem(t('清空队列失败：{0}', [String(e)]))
  }
}

/**
 * 回车发送，但**中文/日文输入法合成期间要放行**。
 * 合成未结束时按回车是「确认候选词」，键码为 229、`isComposing=true`；
 * 这时若 `.prevent` 掉默认行为并清空输入框，输入法的 run loop 会被打断，
 * macOS 报 `IMKCFRunLoopWakeUpReliable`，输入框随后卡死。所以合成中直接 return，
 * 让输入法自己把中文提交进 `draft`，真正的发送在合成结束后的那次回车触发。
 */
function onEnter(e: KeyboardEvent) {
  if (e.isComposing || (e as KeyboardEvent & { keyCode?: number }).keyCode === 229) return
  e.preventDefault()
  void submit()
}

watch(cwd, async (v) => {
  if (!v) return
  const startedAt = performance.now()
  // 启动失败不能静默：静默之后用户点发送就是「毫无反应」，且无从排查。
  await start(v).catch((e) => {
    warn(t('Pi 内核启动失败：{0}', [String(e)]))
    traceLog('kernel:start-fail', String(e))
  })
  traceLog('boot:kernel-start', `${Math.round(performance.now() - startedAt)}ms`)
  traceLog('kernel:started', v)
  // 内核重启后 thinking level 会回到默认，落一次当前选择保持一致。
  await applyThinking()
  // 首页「先选目录再发送」：目录一就位就把暂存的那句补发出去（专家、附件一起带上）。
  const pending = pendingHero.value
  const pendingExperts = pendingHeroExperts.value
  const pendingAtts = pendingHeroAtts.value.map(({ id, name, kind, path, size }) => ({ id, name, kind, path, size }))
  pendingHero.value = ''
  pendingHeroExperts.value = []
  pendingHeroAtts.value = []
  if (pending || pendingAtts.length) await dispatchToPi(pending, pendingAtts.length ? pendingAtts : undefined, pendingExperts)
})

/**
 * 工作模式（1:1 WorkBuddy：默认/计划/仅问答，互斥）：
 * - plan：发送的任务先带计划指令前缀（内核先出分步计划、不动工具），
 * 该轮回复落定后消息流渲染计划卡，用户点「开始执行」才发执行 prompt；
 * - ask：只答不动手前缀，不产生计划卡；
 * - agent：不加前缀，正常执行。
 * 与 thinking level 正交——一个管「想多深」，一个管「先审后做 / 只说不做」。
 * 状态只有一份，选择入口是输入框「+」菜单（顶栏不再有独立 plan-toggle）。
 */
const workMode = ref<WorkMode>('agent')
/** 兼容旧引用：plan 分支判定仍读 planMode（执行后自动回 agent）。 */
const planMode = computed(() => workMode.value === 'plan')

/** 「+」菜单技能行回插：斜杠命令进草稿，用户补一句上下文再发。 */
function onComposerInsert(text: string) {
  draft.value = draft.value.trim() ? `${draft.value.trim()}\n${text}` : text
}

/*
 * 队列变更编排：QueueStrip 把拖拽/↑↓/删除翻译成 QueueMutation 抛上来，
 * 统一走 applyQueueOp（clear→快照→变更→按新序重发）。坐标系是扁平索引
 * （steer 段在前），索引以「最近一次 clear 快照」为底，不依赖 UI 数组——
 * 毫秒窗口内两者可能错位，越界由 mutateQueueSnapshot 判 null 回退原序。
 */
/** 变更统一出口：失败不静默——落消息流，strip 由 queue_update 回推自愈。 */
async function runQueueOp(mutation: QueueMutation) {
  try {
    await applyQueueOp(mutation)
    traceLog('queue:op', mutation.kind)
  } catch (e) {
    pushSystem(t('队列操作失败：{0}', [String(e)]))
  }
}

const queueEditAt = ref<number | null>(null)
const queueEditDraft = ref('')
const queueEditInvalid = ref(false)
const queueEditSaving = ref(false)

function queueEditOpen(at: number) {
  queueEditAt.value = at
  // 预填只含正文——附件/引用标记块在保存时原样带回，不让用户看见标记语法
  queueEditDraft.value = splitPromptBody(queueEntries(queue.value)[at]?.body ?? '').text
  queueEditInvalid.value = false
}

async function queueEditSave() {
  const at = queueEditAt.value
  if (at === null || queueEditSaving.value) return
  const text = queueEditDraft.value.trim()
  if (!text) {
    queueEditInvalid.value = true
    return
  }
  // 只换正文：原条目携带的附件/引用标记块解析出来，buildPrompt 原样重组带回。
  const orig = queueEntries(queue.value)[at]?.body ?? ''
  const parts = splitPromptBody(orig)
  const body = buildPrompt(text, parts.attachments, parts.quotes)
  queueEditSaving.value = true
  await runQueueOp({ kind: 'edit', at, body })
  queueEditSaving.value = false
  queueEditAt.value = null
}

async function applyThinking() {
  if (!cwd.value) return
  await rpc('set_thinking_level', { level: thinkingLevel.value }).catch(() => {})
}

function setMode(mode: string) {
  setThinkingMode(mode)
  void applyThinking()
}

async function ensureDefaultRole() {
  if (!cwd.value) return
  const cur = await invoke<any | null>('role_current', { root: cwd.value }).catch(() => null)
  if (cur?.id) return
  await invoke('role_set', { id: 'general', root: cwd.value }).catch(() => {})
}

onMounted(async () => {
  // 首屏阶段打点：与 Rust 侧 [boot] 对齐，定位卡顿落在前端哪一段。
  const bootAt = performance.now()
  const bootMark = (stage: string) =>
    traceLog(`boot:${stage}`, `${Math.round(performance.now() - bootAt)}ms`)
  // 独立回放窗口：先消费 query 段号（权威目标），再做常规初始化。
  void consumeReplayQuery()
  await ensure()
  bootMark('ensure')
  await loadActive()
  bootMark('loadActive')
  await ensureDefaultRole()
  bootMark('defaultRole')
  stopArtifacts = autoArtifacts(messages, streaming)
  bootMark('mounted')
  // 工作台「在此对话」跨页交接：worktree 面板已裁出对话页，切入请求走模块级交接位。
  // 必须在常规初始化链之后——enterWorktree 只改 cwd/清消息，装配缺一半就切会炸。
  const wt = pendingWorktree.value
  if (wt) {
    pendingWorktree.value = null
    void enterWorktree(wt)
    bootMark('worktree-handoff')
  }
  // 团队面板「重放此节点」深链：内核就绪后发一条 prompt，让 Pi 调 team_replay 工具。
  void consumeTeamReplayQuery()
})

/**
 * 节点级重放深链（TeamsView 的重放按钮带 ?teamReplay=<id>&member=<key>&run=<id>）。
 * 不直接 invoke 扩展工具（Pi 没有反向 RPC）；发一句明确的 prompt 让 agent 调
 * team_replay。query 消费后立即 replace 掉，刷新页面不会重复触发。
 */
async function consumeTeamReplayQuery() {
  const team = String(route.query.teamReplay ?? '').trim()
  const member = String(route.query.member ?? '').trim()
  const run = String(route.query.run ?? '').trim()
  if (!team || !member) return
  await router.replace({ path: '/chat', query: {} })
  if (streaming.value) {
    warn(t('本轮还在执行中，等结束后再从团队面板重放节点。'))
    return
  }
  const prompt = run
    ? t('调用 team_replay 工具重放团队 {0} 的成员 {1}（运行 {2}），并把结果告诉我。', [team, member, run])
    : t('调用 team_replay 工具重放团队 {0} 的成员 {1}（最近一次运行），并把结果告诉我。', [team, member])
  void send(prompt)
}

/**
 * 会话持久化回放。内核是 --no-session（内存态），但 journal 落了全量事件；
 * 开页按当前项目回放最近一次会话，刷新/重启 App 后对话不再从零开始。
 * 挂载时项目可能还没加载完（loadActive 是异步的），用 watch(cwd) 覆盖三种时序：
 * 挂载即就绪 / 异步加载完 / 用户切项目。空回放不占坑——journal 可能属于
 * 切换后的项目；已 successful 回放过一次就不再重放（不把两个项目的对话混一起）。
 */
let replayDone = false
/**
 * 独立回放窗口（后端 open_replay_window 拉起，hash 路由带
 * `?replay=<段号>&cwd=<目录>`）已接管回放：此时挂载时的
 * tryReplay 必须让位——窗口里可能没有选中项目，而 query 给出的
 * 段号 + 目录才是权威目标，不能被活动项目的「最近一次会话」覆盖。
 */
const queryReplayActive = ref(false)
async function tryReplay() {
  const dir = cwd.value
  if (!dir || replayDone || queryReplayActive.value || messages.value.length > 0) return
  const rep = await loadReplay(undefined, dir)
  if (!rep.messages.length) return
  replayDone = true
  // 回放期间用户可能已经手动发了消息（极端快）：只补空列表，不覆盖。
  if (messages.value.length === 0) messages.value.push(...rep.messages)
}
watch(cwd, () => void tryReplay(), { immediate: true })

/**
 * 运行记录回放（WorkDSH「之前的运行记录」对位）：按 journal 段号重建历史会话，
 * 替换当前对话区。流式中禁止——半轮替换等于毁掉进行中的任务；
 * 手动回放后置 replayDone，挂载自动回放不再覆盖。
 */
const loadingHistory = ref(false)
async function openRunRecord(index: number) {
  if (streaming.value) {
    warn(t('本轮还在执行中，等它结束后再打开历史会话。'))
    return
  }
  if (loadingHistory.value) return
  loadingHistory.value = true
  try {
    const rep = await loadReplay(undefined, cwd.value || undefined, index)
    if (!rep.messages.length) {
      warn(t('这条记录没有可重建的消息（可能只剩内核启动标记）。'))
      return
    }
    replayDone = true
    messages.value = rep.messages
    activeReplayIndex.value = index
    traceLog('history:open', String(index))
  } finally {
    loadingHistory.value = false
  }
}

/**
 * 侧栏运行记录的跨组件信箱：侧栏塞段号（可能发生在本页挂载前），
 * 这里等 cwd 就位后消费——cwd 就位意味着活动项目已加载，回放的
 * 目录一致性校验才有意义。立即消费并清空，避免重复回放。
 */
watch(
  [pendingReplayIndex, cwd],
  ([index]) => {
    if (index === null || !cwd.value) return
    pendingReplayIndex.value = null
    void openRunRecord(index)
  },
  { immediate: true },
)

/**
 * 独立回放窗口消费：query 带 replay 段号时（有 cwd 用 query 的，没有
 * 退活动项目目录），直接走 loadReplay 按段重建——不等活动项目加载，
 * 窗口可能是为空项目/纯回放用途拉起的。与 pendingReplayIndex 信箱
 * 消费同一套回放入口（openRunRecord 的同款 guard 与 traceLog）。
 */
async function consumeReplayQuery() {
  const target = parseReplayQuery(route.query)
  if (!target) return
  queryReplayActive.value = true
  if (streaming.value) {
    warn(t('本轮还在执行中，等它结束后再打开历史会话。'))
    return
  }
  loadingHistory.value = true
  try {
    const rep = await loadReplay(undefined, target.cwd || cwd.value || undefined, target.index)
    if (!rep.messages.length) {
      warn(t('这条记录没有可重建的消息（可能只剩内核启动标记）。'))
      return
    }
    replayDone = true
    messages.value = rep.messages
    traceLog('history:open-window', String(target.index))
  } finally {
    loadingHistory.value = false
  }
}

onUnmounted(() => {
  stopArtifacts?.()
  stopArtifacts = null
  // 窗口级拖拽监听随组件生命周期摘除，不留给下一挂载实例双份回调。
  // dragDisposed 先置位：initDragDrop 是异步的，若 promise 还没落地就卸载，
  // unlistenDrag 仍是 null，靠这个标志让回调落地时自我摘除。
  dragDisposed = true
  unlistenDrag?.()
  unlistenDrag = null
  // 粘贴监听同随生命周期摘除（与拖拽同一窗口级监听的纪律）。
  window.removeEventListener('paste', onPasteImage)
})
</script>

<style src="./ChatView.css" scoped></style>
<style src="@/components/ui/ContextMenu.css" scoped></style>
