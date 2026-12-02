<script setup lang="ts">
import { t } from '@/i18n'
import { computed } from 'vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import { activityMessage, type ActivityState } from '@/composables/useActivity'

/**
 * composer 这一行只承担「本轮在做什么」。
 * 中断动作已并入发送键的位置（运行中该位置就是停止键），这里不再重复第二个按钮。
 * 第二档活体：牵头轮落定但派出的团队还在后台跑（waiting）——这里显
 * 「团队执行中…」，发送键变绿不再被误读成「任务收工」。信号只加不改：
 * streaming 优先于 waiting（内核还在流式时团队必然未收口，同一盏灯一个语义）。
 */
const props = defineProps<{
  state: ActivityState
  running: boolean
  /** 任一派遣运行未收口（ChatView 的 teamLive）：轮落了、派遣没落。 */
  waiting?: boolean
}>()

const message = computed(() => activityMessage(props.state))
const phaseClass = computed(() => `phase-${props.state.phase}`)
</script>

<template>
  <div class="composer-status" :class="[phaseClass, { running, waiting: waiting && !running }]">
    <template v-if="running">
      <span class="spinner" aria-hidden="true" />
      <span class="status-main">{{ message }}</span>
    </template>

    <template v-else-if="waiting">
      <span class="spinner" aria-hidden="true" />
      <span class="status-main">{{ t('团队执行中…') }}</span>
    </template>

    <span v-else class="hint">
      <AppIcon name="corner-down-left" :size="11" />{{ t('Enter 发送 · Shift+Enter 换行') }}</span>
  </div>
</template>

<style src="./ComposerStatus.css" scoped></style>
