<script setup lang="ts">
import { t } from '@/i18n'
import AppButton from '@/components/ui/AppButton.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppModal from '@/components/ui/AppModal.vue'
import type { BatchPublishItem } from '@/composables/useBatchPublish'

defineProps<{
  open: boolean
  items: BatchPublishItem[]
  notice: string
  running: boolean
}>()

const emit = defineEmits<{ cancel: []; confirm: [] }>()
</script>

<template>
  <AppModal :open="open" :title="t('批量发布专家')" size="md" @close="emit('cancel')">
    <div class="bp-head">
      <span class="bp-badge"><AppIcon name="lock" :size="14" /></span>
      <p>{{ t('每位专家都会单独申请授权并发布；内容在确认后变动会使授权失效。') }}</p>
    </div>

    <ul class="bp-list">
      <li v-for="item in items" :key="item.id" class="bp-row" :data-state="item.state">
        <span class="bp-name">{{ item.name }}</span>
        <span v-if="item.message" class="bp-msg">{{ item.message }}</span>
        <span v-else class="bp-wait">{{ t('待发布') }}</span>
      </li>
    </ul>

    <p v-if="notice" class="bp-notice">{{ notice }}</p>

    <template #footer>
      <AppButton variant="secondary" :disabled="running" @click="emit('cancel')">
        {{ t('关闭') }}
      </AppButton>
      <AppButton variant="primary" :disabled="running || !items.length" @click="emit('confirm')">
        {{ running ? t('发布中…') : t('确认批量发布') }}
      </AppButton>
    </template>
  </AppModal>
</template>

<style src="./BatchPublishDialog.css" scoped></style>
