<script setup lang="ts">
import { t } from '@/i18n'
/**
 * 浏览器会话。
 * 读取 `agent_browser_status`；打开走 `agent_browser_open`。
 */
import { computed, onMounted, ref } from 'vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppButton from '@/components/ui/AppButton.vue'
import AppInput from '@/components/ui/AppInput.vue'
import RuntimeNote from '@/components/runtime/RuntimeNote.vue'
import { agentBrowserStatus, agentBrowserOpen, type BrowserStatus } from '@/composables/useAgentOps'

defineProps<{ embedded?: boolean }>()

const status = ref<BrowserStatus>({ active: false })
const busy = ref(false)
const url = ref('')
const msg = ref('')
const msgError = ref(false)

const lastAt = computed(() => {
  const at = status.value?.at
  if (!at) return ''
  const d = Date.now() - at
  if (d < 60_000) return t('刚刚')
  if (d < 3_600_000) return t('{0} 分钟前', [Math.floor(d / 60_000)])
  return new Date(at).toLocaleString()
})

async function refresh() {
  busy.value = true
  msg.value = ''
  msgError.value = false
  try {
    status.value = await agentBrowserStatus()
  } catch (e) {
    msg.value = String(e)
    msgError.value = true
  }
  busy.value = false
}

async function open() {
  const u = url.value.trim()
  if (!/^https?:\/\//.test(u)) {
    msg.value = t('请输入以 http(s):// 开头的网址')
    msgError.value = true
    return
  }
  try {
    const r = await agentBrowserOpen(u)
    msg.value = r.opened ? t('已在浏览器打开 {0}', [u]) : t('打开失败')
    msgError.value = !r.opened
    url.value = ''
    await refresh()
  } catch (e) {
    msg.value = String(e)
    msgError.value = true
  }
}

onMounted(refresh)
</script>

<template>
  <section class="agent-ops browser" :class="{ embedded }">
    <RuntimeNote />

    <header class="aops-head">
      <div class="aops-title">
        <h1>{{ t('浏览器自动化') }}</h1>
        <p class="muted">{{ t('在这里打开网页看内容。需要抓取页面文字或截图时，直接在对话里告诉助手。') }}</p>
      </div>
      <div class="aops-meta">
        <AppButton variant="icon" class="tool-btn" :disabled="busy" :title="t('刷新')" @click="refresh()">
          <AppIcon name="refresh" :size="14" />
        </AppButton>
      </div>
    </header>

    <div class="aops-toolbar">
      <div class="url-box">
        <AppIcon name="external" :size="14" />
        <!-- 原生 input → UI Kit AppInput（v-model + enter 行为不变） -->
        <AppInput v-model="url" class="url-input" placeholder="https://example.com" @keyup.enter="open()" />
      </div>
      <AppButton variant="primary" class="btn primary" :disabled="busy" @click="open()">
        <AppIcon name="monitor" :size="14" />{{ t('打开') }}</AppButton>
      <span v-if="msg" class="aops-status" :class="{ err: msgError }">{{ msg }}</span>
    </div>

    <div v-if="status.active" class="sess-card">
      <div class="sess-row">
        <AppIcon name="monitor" :size="15" />
        <span class="sess-label">{{ t('当前会话') }}</span>
        <span class="sess-dot" />
        <span class="sess-state">{{ t('活跃') }}</span>
      </div>
      <div class="sess-url">
        <a :href="status.url" target="_blank" rel="noopener">{{ status.url }}</a>
      </div>
      <div class="sess-meta">
        <span>{{ t('方式：{0}', [status.method ?? '—']) }}</span>
        <span v-if="lastAt">{{ t('最近：{0}', [lastAt]) }}</span>
      </div>
    </div>

    <div v-else class="empty-state">
      <div class="empty-icon"><AppIcon name="monitor" :size="20" /></div>
      <p class="empty-title">{{ t('没有进行中的浏览器会话') }}</p>
      <p class="empty-hint">{{ t('输入网址点「打开」即可查看；抓取和截图交给对话里的助手。') }}</p>
    </div>
  </section>
</template>

<style src="./BrowserView.css" scoped></style>
