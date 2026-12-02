<script setup lang="ts">
import { t } from '@/i18n'
/**
 * 代码库索引卡。
 * 索引是「项目资产」的生命周期管理（建/重建/重试 + 节点边计数），不是本次
 * 请求的轨迹——旧形态把它常驻在轨迹面板顶部，把结论/指标挤成三行。现在
 * 落在项目工作台「项目配置」页，和指令预算同属项目级配置。
 * 自动触发链路不变：ChatView 绑定目录后仍调 indexProjectCodebase；
 * 本卡只负责状态呈现与手动（重新）索引的入口。
 */
import { computed, onUnmounted, ref, watch } from 'vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppButton from '@/components/ui/AppButton.vue'
import {
  codebaseIndexing,
  codebaseStatus,
  indexProjectCodebase,
} from '@/composables/useProject'

const props = defineProps<{ projectId?: string | null }>()

/** 只在「项目已经加载过索引状态」时出现，避免没项目时占位。 */
const visible = computed(() => codebaseStatus.value !== null)
const tone = computed(() => {
  const s = codebaseStatus.value?.status
  if (codebaseIndexing.value) return 'indexing'
  if (s === 'error') return 'error'
  if (s === 'indexed') return 'ready'
  return 'idle'
})

const shortError = computed(() => {
  const e = codebaseStatus.value?.error
  if (!e) return ''
  return e.length > 60 ? `${e.slice(0, 57)}…` : e
})

/** 索引已耗时（秒）：没有刻度用户只能干等；显示 Ns 后「多久算异常」一目了然。 */
const indexElapsed = ref(0)
let indexTimer: ReturnType<typeof setInterval> | null = null
watch(codebaseIndexing, (on) => {
  if (on) {
    indexElapsed.value = 0
    indexTimer = setInterval(() => indexElapsed.value++, 1000)
  } else if (indexTimer) {
    clearInterval(indexTimer)
    indexTimer = null
  }
})
onUnmounted(() => indexTimer && clearInterval(indexTimer))

const statusText = computed(() => {
  const s = codebaseStatus.value
  if (codebaseIndexing.value) return t('索引代码库中… {0}s（全仓首次约 10-60s）', [indexElapsed.value])
  if (s?.status === 'indexed') return t('已索引 {0} 节点 / {1} 边', [s.nodes, s.edges])
  if (s?.status === 'error') return t('索引失败：{0}', [shortError.value])
  return t('代码库未索引')
})

/** 索引中不给按钮（点了也没用）；其余状态都给一条明确的下一步。 */
const actionLabel = computed(() => {
  if (codebaseIndexing.value) return ''
  const s = codebaseStatus.value?.status
  return s === 'indexed' ? t('重建') : s === 'error' ? t('重试') : t('索引')
})

async function reindex() {
  if (!props.projectId) return
  await indexProjectCodebase(props.projectId).catch(() => {})
}
</script>

<template>
  <div v-if="visible" class="ci-card" :class="`ci-${tone}`">
    <div class="ci-head">
      <AppIcon name="database" :size="13" />
      <b class="ci-title">{{ t('代码库索引') }}</b>
      <span class="ci-text">{{ statusText }}</span>
    </div>
    <AppButton
      v-if="actionLabel"
      variant="secondary"
      size="sm"
      class="ci-act"
      :title="t('{0}当前项目代码库', [actionLabel])"
      @click="reindex"
    >
      <AppIcon name="refresh" :size="12" />
      <span>{{ actionLabel }}</span>
    </AppButton>
  </div>
</template>

<style src="./CodebaseIndexCard.css" scoped></style>
