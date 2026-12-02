<script setup lang="ts">
import { t } from '@/i18n'
import { computed, onMounted, ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import AppButton from '@/components/ui/AppButton.vue'
import AppInput from '@/components/ui/AppInput.vue'
import AppCheckbox from '@/components/ui/AppCheckbox.vue'
import AppSwitch from '@/components/ui/AppSwitch.vue'
import AppIcon from '@/components/ui/AppIcon.vue'
import { describeIpcError } from '@/composables/useRuntime'
import type {
  CatalogProviderEntry,
  CatalogModel,
  CatalogProvider,
  CatalogSelection,
} from './catalogTypes'
import { catalogMetaName } from './catalogTypes'

/**
 * Provider 目录式模型配置。
 * 与上方「手工模型卡」并存而不是替换：卡片走「我知道端点、我知道模型名」的自定义
 * 通道，目录走「Pi 认识这家 provider，我只挑要用哪些模型」。
 * 数据源只有 Pi 官方目录（pi.dev），由 Rust 侧 `catalog_fetch` 归一化后返回。
 * 刻意不做本地快照回落：目录拉不到就是拉不到，界面显式 degraded。静默用旧数据或
 * 空列表会让用户以为「这家就是没模型」，那是造假。
 * 勾选结果落进 `app-settings.json` 的 `catalog_providers`，保存时由后端写
 * `models.json`（逐模型带 api/baseUrl/元数据），Pi 的 `--list-models` 才会出现它们。
 * DOM 结构注意：AppCheckbox / AppSwitch 的根元素本身就是 `<label>`，所以行容器
 * 只能是 `<div>` —— `<label>` 套 `<label>`、`<button>` 套表单控件都是非法 HTML，
 * 浏览器会拆开层级，点击行为随之变得不可预期。
 */

const providers = defineModel<CatalogProvider[]>('providers', { default: () => [] })

defineProps<{ busy?: boolean }>()
const emit = defineEmits<{ save: [] }>()

const dir = ref<CatalogProviderEntry[]>([])
const loading = ref(false)
const error = ref('')
/** 勾选状态按 provider 分桶存 Set：412 条逐个线性查找在筛选输入时会卡。 */
const selected = ref<Record<string, Set<string>>>({})
const activeId = ref('')
const filter = ref('')
const freeOnly = ref(false)
/** 左列 provider 名的筛选框：目录有 43 家，没有筛选等于让人滚动条找。 */
const listFilter = ref('')

async function loadCatalog() {
  loading.value = true
  error.value = ''
  try {
    dir.value = await invoke<CatalogProviderEntry[]>('catalog_fetch', { provider: null })
    if (!activeId.value) activeId.value = providers.value[0]?.id ?? ''
  } catch (e) {
    // degraded 而不是清空已有勾选：一次断网不该让用户以为配置丢了。
    error.value = describeIpcError(e, t('拉取模型目录'))
    dir.value = []
  } finally {
    loading.value = false
  }
  syncSelectedFromProviders()
}

function providerDir(id: string): CatalogProviderEntry | undefined {
  return dir.value.find((p) => p.id === id)
}

function cfg(id: string): CatalogProvider | undefined {
  return providers.value.find((p) => p.id === id)
}

/** 磁盘勾选 → 内存 Set。目录没到手前也要先按磁盘值铺好，界面才不是空白。 */
function syncSelectedFromProviders() {
  const next: Record<string, Set<string>> = {}
  for (const p of providers.value) next[p.id] = new Set(p.models.map((m) => m.id))
  selected.value = next
}

/**
 * 内存 Set → 磁盘结构。
 * 目录里查不到的历史勾选**沿用磁盘原值**而不是删掉：删了用户看不到「这条现在
 * 不可用」，等于静默改配置。api/baseUrl 留空的条目后端写盘会过滤（内核遇空
 * baseUrl 抛错），但它仍留在勾选里，界面用「查不到」一段说明状态。
 */
function persistSelection(id: string) {
  const p = cfg(id)
  const set = selected.value[id]
  if (!p || !set) return
  const known = providerDir(id)
  const models: CatalogSelection[] = [...set]
    .map((mid) => {
      const m = known?.models.find((x) => x.id === mid)
      const prev = p.models.find((x) => x.id === mid)
      return {
        id: mid,
        api: m?.api ?? prev?.api ?? '',
        base_url: m?.base_url ?? prev?.base_url ?? '',
        meta: m?.meta ?? prev?.meta ?? {},
      }
    })
    .sort((a, b) => a.id.localeCompare(b.id))
  p.models = models
}

const activeCfg = computed(() => (activeId.value ? cfg(activeId.value) : undefined))
const activeDir = computed(() => (activeId.value ? providerDir(activeId.value) : undefined))

/** 目录总数：目录没拉到就退回磁盘勾选数，不显示 0/N 骗人说「这家没模型」。 */
function dirCount(id: string): number {
  return providerDir(id)?.models.length ?? cfg(id)?.models.length ?? 0
}

function checkedCount(id: string): number {
  return selected.value[id]?.size ?? 0
}

/**
 * 目录不可用时退回磁盘条目生成行。
 * 这不是造数据：条目本来就保存在本机 settings 里，free 判定与内核同口径（`:free`
 * 后缀），baseUrl 为空照样标成不可勾选。少了它，断网时右列直接空白，用户连
 * 「自己勾过什么」都看不到，更没法取消勾选。
 */
function diskModels(p: CatalogProvider): CatalogModel[] {
  return p.models.map((m) => ({
    id: m.id,
    name: catalogMetaName(m.meta) || m.id,
    api: m.api,
    base_url: m.base_url,
    free: m.id.endsWith(':free'),
    needs_base_url: !m.base_url.trim(),
    meta: m.meta,
  }))
}

/** 当前 provider 下可见的模型行（筛选 + 只看 free 之后）。 */
const visibleModels = computed<CatalogModel[]>(() => {
  const source = activeDir.value?.models ?? (activeCfg.value ? diskModels(activeCfg.value) : [])
  const q = filter.value.trim().toLowerCase()
  return source.filter((m) => {
    if (freeOnly.value && !m.free) return false
    if (!q) return true
    return m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q)
  })
})

const selectableVisible = computed(() => visibleModels.value.filter((m) => !m.needs_base_url))

/** 勾选但目录里已查不到的历史模型：单列说明，不静默吞掉。 */
const orphanSelected = computed(() => {
  const d = activeDir.value
  const set = selected.value[activeId.value]
  if (!d || !set || !set.size) return []
  return [...set].filter((mid) => !d.models.some((m) => m.id === mid)).sort()
})

/**
 * 左列行 = 目录全量 ∪ 已有配置的 provider（后者在前）。
 * 为什么不是「只显示已添加的」：目录形态的价值就是能浏览 Pi 认识的所有 provider，
 * 空白左栏 + 一个添加选择器把这个价值抹掉了。也不是「全塞进 catalog_providers」：
 * 43 家全部落盘会让后端把它们全记成受管 key，用户手改 models.json 里同名的
 * openai / anthropic 条目就会被当成「本 App 写的」删掉 —— 那是在擦用户的东西。
 * 所以未交互的 provider 只存在于目录里，一旦拨杆/勾选/填 key 才落配置条目。
 */
interface ListRow {
  id: string
  name: string
  /** 目录里有没有这家（决定右列能否展示模型清单）。 */
  inDir: boolean
  /** 是否已有配置条目（决定显示拨杆还是「写入」提示）。 */
  managed: boolean
  dirTotal: number
  checked: number
  enabled: boolean
}

const rows = computed<ListRow[]>(() => {
  const managedFirst = providers.value.map((p) => ({
    id: p.id,
    name: providerDir(p.id)?.name ?? p.name,
    inDir: !!providerDir(p.id),
    managed: true,
    dirTotal: dirCount(p.id),
    checked: checkedCount(p.id),
    enabled: p.enabled,
  }))
  const rest = dir.value
    .filter((d) => !cfg(d.id))
    .map((d) => ({
      id: d.id,
      name: d.name,
      inDir: true,
      managed: false,
      dirTotal: d.models.length,
      checked: 0,
      enabled: false,
    }))
  return [...managedFirst, ...rest]
})

const visibleRows = computed(() => {
  const q = listFilter.value.trim().toLowerCase()
  if (!q) return rows.value
  return rows.value.filter((r) => r.id.toLowerCase().includes(q) || r.name.toLowerCase().includes(q))
})

function ensureCfg(id: string, name: string): CatalogProvider {
  const found = cfg(id)
  if (found) return found
  const p: CatalogProvider = { id, name, api_key: '', enabled: false, models: [] }
  providers.value = [...providers.value, p]
  if (!selected.value[id]) selected.value[id] = new Set()
  return p
}

function pickActive(id: string) {
  activeId.value = id
  filter.value = ''
  freeOnly.value = false
}

function toggleProvider(id: string, enabled: boolean) {
  const p = ensureCfg(id, providerDir(id)?.name ?? id)
  p.enabled = enabled
  persistSelection(id)
}

function isModelChecked(id: string): boolean {
  return selected.value[activeId.value]?.has(id) ?? false
}

function toggleModel(m: CatalogModel, checked: boolean) {
  const id = activeId.value
  if (!id || m.needs_base_url) return
  const p = ensureCfg(id, activeDir.value?.name ?? id)
  const set = selected.value[id] ?? new Set<string>()
  selected.value[id] = set
  if (checked) set.add(m.id)
  else set.delete(m.id)
  persistSelection(id)
  // 首次勾选即打开拨杆：拨杆关着时模型永远不会进 models.json，
  // 用户会以为「勾了怎么没生效」。这里替他打开，而不是让他勾一排空等。
  if (checked && !p.enabled) p.enabled = true
}

function removeProvider(id: string) {
  providers.value = providers.value.filter((p) => p.id !== id)
  const next = { ...selected.value }
  delete next[id]
  selected.value = next
  // 回退到仍有条目的行；目录首项也行，因为它没有 cfg 时右列会走「未写入」分支，
  // 不会得到死控件（死控件只发生在有 activeId 却既无 cfg 也无目录项的情况）。
  if (activeId.value === id) activeId.value = providers.value[0]?.id ?? visibleRows.value[0]?.id ?? ''
}

/** 全选当前筛选结果：412 条逐个点不现实，这也是「只看 free」存在的理由。 */
function checkVisible(checked: boolean) {
  const id = activeId.value
  if (!id) return
  const set = selected.value[id] ?? new Set<string>()
  selected.value[id] = set
  for (const m of selectableVisible.value) {
    if (checked) set.add(m.id)
    else set.delete(m.id)
  }
  persistSelection(id)
  if (checked && selectableVisible.value.length) {
    const p = ensureCfg(id, providerDir(id)?.name ?? id)
    p.enabled = true
  }
}

const allVisibleChecked = computed(
  () => selectableVisible.value.length > 0 && selectableVisible.value.every((m) => isModelChecked(m.id)),
)

function saveAll() {
  for (const p of providers.value) persistSelection(p.id)
  emit('save')
}

function setApiKey(v: string) {
  const id = activeId.value
  if (!id) return
  const p = ensureCfg(id, providerDir(id)?.name ?? id)
  p.api_key = v
}

/** 右列是否可编辑：既没配置条目也没目录项时不给表单（否则是死控件）。 */
const detailReady = computed(() => !!activeId.value && (!!activeCfg.value || !!activeDir.value))

watch(
  providers,
  (list) => {
    if (!activeId.value && list.length) activeId.value = list[0].id
  },
  { immediate: true },
)

onMounted(() => {
  void loadCatalog()
})

defineExpose({ reload: loadCatalog })
</script>

<template>
  <section class="catalog-panel">
    <div class="cp-head">
      <h3>{{ t('Provider 目录') }}</h3>
      <p class="cp-desc">
        {{
          t(
            '勾选后写入 models.json，Pi 的 --list-models 才会出现这些模型。保存 API Key 写入同一份 models.json 的 provider 条目供 Pi 读取；本应用不代管 Pi 自身的 auth.json。',
          )
        }}
      </p>
    </div>

    <p v-if="error" class="cp-error">
      <AppIcon name="alert-triangle" :size="13" />
      <span class="cp-error-text">{{ error }}</span>
      <AppButton type="button" variant="secondary" @click="loadCatalog">
        {{ t('重试') }}
      </AppButton>
    </p>
    <p v-else-if="loading" class="cp-loading">{{ t('正在加载模型目录…') }}</p>

    <div class="cp-body">
      <!-- 左列：目录全量 provider（拨杆 + N/M 计数） -->
      <div class="cp-list">
        <AppInput
          v-model="listFilter"
          class="cp-list-filter"
          :placeholder="t('筛选 provider')"
        />
        <div
          v-for="r in visibleRows"
          :key="r.id"
          class="cp-item"
          :class="{ active: r.id === activeId, off: r.managed && !r.enabled }"
          role="button"
          tabindex="0"
          :aria-label="t('选择 {0}', [r.name])"
          @click="pickActive(r.id)"
          @keydown.enter.prevent="pickActive(r.id)"
          @keydown.space.prevent="pickActive(r.id)"
        >
          <div class="cp-item-top">
            <AppSwitch
              v-if="r.managed"
              :model-value="r.enabled"
              :label="r.name"
              @update:model-value="(v) => toggleProvider(r.id, v)"
              @click.stop
            />
            <span v-else class="cp-item-name">{{ r.name }}</span>
            <span class="cp-item-count">
              {{ r.checked }}/{{ r.dirTotal }}
            </span>
          </div>
          <p v-if="!r.managed" class="cp-item-note">{{ t('未写入，勾选模型后自动加入') }}</p>
          <p v-else-if="!r.enabled" class="cp-item-note">{{ t('已停用，不写入 models.json') }}</p>
        </div>

        <p v-if="!visibleRows.length" class="cp-hint">
          <!-- 三种空态要说清是哪种：加载中、目录不可用、还是筛选没命中。
               混成一句「没有匹配」会让断网看起来像用户筛错了。 -->
          {{
            loading
              ? t('正在加载模型目录…')
              : error
                ? t('目录不可用，且本机没有已保存的 provider')
                : t('没有匹配的 provider')
          }}
        </p>
      </div>

      <!-- 右列：选中 provider 的凭据与模型勾选 -->
      <div class="cp-detail">
        <template v-if="detailReady">
          <div class="cp-key-row">
            <label class="cp-key-field">
              <span>API Key</span>
              <AppInput
                :model-value="activeCfg?.api_key ?? ''"
                type="password"
                :placeholder="t('sk-…')"
                @update:model-value="setApiKey"
              />
            </label>
            <AppButton type="button" variant="secondary" @click="saveAll">
              {{ t('保存') }}
            </AppButton>
            <AppButton
              v-if="activeCfg"
              type="button"
              variant="text"
              class="cp-remove"
              @click="removeProvider(activeId)"
            >
              <AppIcon name="trash" :size="14" />
              <span>{{ t('移除') }}</span>
            </AppButton>
          </div>

          <div class="cp-toolbar">
            <AppSwitch v-model="freeOnly" :label="t('只看 free 模型')" label-position="left" />
            <AppInput v-model="filter" class="cp-filter" :placeholder="t('输入筛选，如 deepseek')" />
            <AppCheckbox
              :model-value="allVisibleChecked"
              :label="t('全选当前')"
              :disabled="!selectableVisible.length"
              @update:model-value="checkVisible"
            />
          </div>

          <p class="cp-count">
            {{
              t('共 {0} 个模型，当前显示 {1} 条', [
                String(dirCount(activeId)),
                String(visibleModels.length),
              ])
            }}
          </p>

          <div class="cp-models">
            <div v-for="m in visibleModels" :key="m.id" class="cp-model" :class="{ dead: m.needs_base_url }">
              <AppCheckbox
                :model-value="isModelChecked(m.id)"
                :label="m.id"
                :disabled="m.needs_base_url"
                @update:model-value="(v) => toggleModel(m, v)"
              />
              <em v-if="m.free" class="cp-free">(free)</em>
              <span v-if="m.needs_base_url" class="cp-dead-reason">
                {{ t('目录未提供端点，需用上方模型卡自行填 Base URL') }}
              </span>
            </div>

            <p v-if="!visibleModels.length && !loading" class="cp-hint">
              {{
                activeDir
                  ? t('没有匹配的模型')
                  : error
                    ? t('目录不可用，也没有已保存的勾选')
                    : t('这个 provider 在目录里没有条目')
              }}
            </p>
            <p v-else-if="!activeDir && !loading" class="cp-hint cp-disk-note">
              {{ t('目录不可用，下面列出的是本机已保存的勾选') }}
            </p>

            <div v-if="orphanSelected.length" class="cp-orphans">
              <p class="cp-orphans-title">{{ t('已勾选但目录里现在查不到（保留勾选，不写入）') }}</p>
              <p v-for="id in orphanSelected" :key="id" class="cp-orphan">{{ id }}</p>
            </div>
          </div>
        </template>

        <p v-else class="cp-hint">{{ t('从左侧选择一个 provider') }}</p>
      </div>
    </div>

    <div class="cp-footer">
      <AppButton type="button" variant="primary" :disabled="$props.busy" @click="saveAll">
        <AppIcon name="save" :size="14" />
        <span>{{ t('保存 provider 列表') }}</span>
      </AppButton>
    </div>
  </section>
</template>

<style src="./ModelCatalogPanel.css" scoped></style>
