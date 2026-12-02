import { ref } from 'vue'
import { t } from '@/i18n'
import {
  expertConfirm,
  expertPublish,
  expertRequestConfirmation,
  describeExpertError,
  type ExpertPublication,
  type ExpertSummary,
} from '@/composables/useExperts'

export interface BatchPublishItem {
  id: string
  name: string
  state: 'pending' | 'done' | 'failed'
  message: string
}

/** 批量发布：逐个走「申请挑战 → 确认 → 换取 proof → 发布」，单项失败不挡后续。 */
export function useBatchPublish() {
  const running = ref(false)
  const items = ref<BatchPublishItem[]>([])
  const notice = ref('')

  function prepare(experts: ExpertSummary[]): void {
    items.value = experts.map((e) => ({ id: e.id, name: e.name || e.id, state: 'pending', message: '' }))
    notice.value = ''
  }

  async function publishAll(experts: ExpertSummary[], root?: string | null): Promise<void> {
    if (running.value || !experts.length) return
    running.value = true
    notice.value = ''
    items.value = experts.map((e) => ({ id: e.id, name: e.name || e.id, state: 'pending', message: '' }))

    let done = 0
    let failed = 0
    for (const item of items.value) {
      const expert = experts.find((e) => e.id === item.id)
      if (!expert) continue
      try {
        const challenge = await expertRequestConfirmation(
          expert.id,
          expert.draft_revision,
          expert.digest,
        )
        const proof = await expertConfirm(challenge.confirmation_token)
        await expertPublish(expert.id, proof, root)
        item.state = 'done'
        item.message = t('已发布')
        done++
      } catch (e) {
        item.state = 'failed'
        item.message = describeExpertError(e, t('发布失败'))
        failed++
      }
    }

    notice.value = t('批量发布完成：成功 {0} 个，失败 {1} 个。', [done, failed])
    running.value = false
  }

  return { running, items, notice, prepare, publishAll }
}
