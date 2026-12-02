<script setup lang="ts">
import { t } from '@/i18n'
import { computed, onBeforeUnmount, ref, watch } from 'vue'

/**
 * 提问导航刻度条：
 * - 每刻度 = 一条 user 提问，**均匀小圆点**；当前所在（视口折算的 activeId）
 * 大一档、亮一档——一眼读出「读到哪一轮」。
 * - hover 单颗刻度 → 该颗左侧弹出深色气泡（带右向箭头，正文三行截断）；
 * 只弹单颗——整列大块弹出会压正文。
 * - 点刻度 → 定位到那条提问。
 * - 双阈值：提问 ≥ MIN_PROMPTS 轮才出现；宿主对话区太窄（< MIN_WIDTH）隐藏。
 * 宽度判定量宿主（.center）而不是自己：absolute 浮层的父链宽度不可靠，
 * ResizeObserver 挂在宿主上，拉窗即时重算。哨兵常驻（v-show 而非 v-if）：
 * 「先窄后宽」的窗口里，v-if 会把组件整个卸载，观察者跟着没了——
 * 变宽的事件永远不会发生。
 */
const props = defineProps<{
  /** 提问清单（id/text/ts），ChatView 从 messages 折算。 */
  prompts: { id: string; text: string; ts?: number }[]
  /** 当前视口所在提问的 id（MessageList 滚动折算）。 */
  activeId: string | null
  /** 宿主元素（.center）：宽度阈值量它。null = 尚未就位，不观察。 */
  host: HTMLElement | null
}>()

const emit = defineEmits<{
  jump: [id: string]
}>()

const MIN_PROMPTS = 4
const MIN_WIDTH = 560

const hostWidth = ref(0)
let ro: ResizeObserver | null = null

watch(
  () => props.host,
  (el) => {
    ro?.disconnect()
    ro = null
    if (!el) return
    // 首读与观察解耦：没有 ResizeObserver 的环境（jsdom/老浏览器）宽度仍读得到，
    // 只是失去动态重算——静态环境本来也不会变宽。
    hostWidth.value = el.getBoundingClientRect().width
    if (typeof ResizeObserver === 'undefined') return
    ro = new ResizeObserver((entries) => {
      for (const e of entries) hostWidth.value = e.contentRect.width
    })
    ro.observe(el)
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  ro?.disconnect()
  ro = null
})

const railVisible = computed(
  () => props.prompts.length >= MIN_PROMPTS && hostWidth.value >= MIN_WIDTH,
)

function jump(id: string) {
  emit('jump', id)
}

/** 列表按最新在下呈现（与消息流同序，倒排会让「最上面=最近」的直觉打架）。 */
const ordered = computed(() => props.prompts)
</script>

<template>
  <!-- 哨兵常驻：根容器挂载以保 ResizeObserver 阈值实时重算。 -->
  <div class="prompt-rail">
    <template v-if="railVisible">
      <button
        v-for="p in ordered"
        :key="p.id"
        type="button"
        class="pr-tick"
        :class="{ active: p.id === activeId }"
        :aria-label="t('跳转到提问：{0}', [p.text.slice(0, 24)])"
        @click="jump(p.id)"
      >
        <!-- hover 气泡：该颗提问的正文预览（三行截断），CSS :hover 驱动、零 JS 态。
             不带 title——原生 tooltip 会和气泡叠成两层。 -->
        <span class="pr-tip">{{ p.text || t('（无正文）') }}</span>
      </button>
    </template>
  </div>
</template>

<style src="./PromptRail.css" scoped></style>
