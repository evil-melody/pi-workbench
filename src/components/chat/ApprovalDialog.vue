<script setup lang="ts">
import { t } from '@/i18n'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppButton from '@/components/ui/AppButton.vue'
import { useApproval } from '@/composables/useApproval'

/**
 * 硬审批横幅：内核扩展拦截到风险工具调用时，等待用户批准。
 * 非模态条（不挡聊天流），挂在 composer 上方，一条一批。
 */
const { requests, ensure, respond, dismiss } = useApproval()

const cursor = ref(0)
/** 队列变化时夹紧游标；响应掉当前项后自动落到同序号的下一条。 */
watch(requests, (list) => {
  if (cursor.value >= list.length) cursor.value = Math.max(0, list.length - 1)
})
const current = computed(() => requests.value[cursor.value] ?? requests.value[0] ?? null)
const queued = computed(() => Math.max(0, requests.value.length - 1))
const position = computed(() => (requests.value.length ? `${cursor.value + 1} / ${requests.value.length}` : ''))
function step(delta: number) {
  const n = requests.value.length
  if (!n) return
  cursor.value = (cursor.value + delta + n) % n
}
// 等待时长改为实计时。原实现用 Date.now() 现算，但它不是响应式
// 依赖——除非 requests 变化，模板永远重算不出新值，秒数冻结在挂载那一刻。
// 用 1s interval 驱动 now ref，对话框消失/批准/拒绝即随组件卸载清理。
const now = ref(Date.now())
let waitTimer: ReturnType<typeof setInterval> | null = null

onMounted(() => {
  void ensure()
  waitTimer = setInterval(() => {
    now.value = Date.now()
  }, 1000)
})

onUnmounted(() => {
  if (waitTimer) clearInterval(waitTimer)
  waitTimer = null
})

/** 已等待时长 mm:ss：超一分钟也读得出来，不会溢成「3789s」。 */
const waitText = computed(() => {
  const r = current.value
  if (!r) return '00:00'
  const s = Math.max(0, Math.floor((now.value - r.receivedAt) / 1000))
  const mm = String(Math.floor(s / 60)).padStart(2, '0')
  const ss = String(s % 60).padStart(2, '0')
  return `${mm}:${ss}`
})
</script>

<template>
  <transition name="approval-slide">
    <!-- ag-ui 风格审批卡：白卡 + 细边框 + 柔和阴影 + 等宽详情块，对齐
         apps/dojo 的 human_in_the_loop_approval ApprovalCard。
         多请求排队时顶部给上一步/下一步，逐条决策，不一次摊开。 -->
    <div v-if="current" class="approval" role="alertdialog" aria-live="assertive">
      <div class="ap-card">
        <header class="ap-head">
          <AppIcon name="lock" :size="15" class="approval-icon" />
          <strong class="ap-title">{{ current.title || t('工具调用需要批准') }}</strong>
          <span v-if="current.method" class="ap-method">{{ current.method }}</span>
          <AppButton
            variant="icon"
            class="approval-btn dismiss"
            :title="t('忽略（内核超时后自动拒绝）')"
            :aria-label="t('忽略审批')"
            @click="dismiss(current.id)"
          >
            <AppIcon name="close" :size="13" />
          </AppButton>
        </header>

        <nav v-if="requests.length > 1" class="ap-nav" :aria-label="t('审批队列导航')">
          <AppButton variant="text" class="ap-nav-btn" :disabled="requests.length < 2" :title="t('上一条审批')" @click="step(-1)">
            <AppIcon name="chevron-left" :size="12" />{{ t('上一步') }}
          </AppButton>
          <span class="ap-pos">{{ position }}</span>
          <AppButton variant="text" class="ap-nav-btn" :disabled="requests.length < 2" :title="t('下一条审批')" @click="step(1)">
            {{ t('下一步') }}<AppIcon name="chevron-right" :size="12" />
          </AppButton>
        </nav>

        <div class="approval-body">
          <p v-if="current.message" class="approval-msg">{{ current.message }}</p>
          <pre v-else class="ap-empty">{{ t('未给出说明。请查看工具调用详情后决定。') }}</pre>
          <p class="approval-meta">{{ t('等待批准 {0}', [waitText]) }}<span v-if="queued">{{ t('· 还有 {0} 条排队', [queued]) }}</span></p>
        </div>

        <footer class="approval-actions">
          <AppButton variant="secondary" class="approval-btn reject" @click="respond(current.id, false)">
            <AppIcon name="close" :size="13" />{{ t('拒绝') }}</AppButton>
          <AppButton variant="primary" class="approval-btn approve" @click="respond(current.id, true)">
            <AppIcon name="check" :size="13" />{{ t('批准') }}</AppButton>
        </footer>
      </div>
    </div>
  </transition>
</template>

<style src="./ApprovalDialog.css" scoped></style>
