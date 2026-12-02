<script setup lang="ts">
import { t } from '@/i18n'
import { computed, onMounted, ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { open as openFile } from '@tauri-apps/plugin-dialog'
import AppIcon from '@/components/ui/AppIcon.vue'
import AppButton from '@/components/ui/AppButton.vue'
import AppInput from '@/components/ui/AppInput.vue'
import AppSelect, { type SelectOption } from '@/components/ui/AppSelect.vue'
import AppCheckbox from '@/components/ui/AppCheckbox.vue'
import ModelCatalogPanel from './ModelCatalogPanel.vue'
import type { CatalogProvider } from './catalogTypes'
import { describeIpcError } from '@/composables/useRuntime'

/**
 * 远端模型配置面板：Pi 内核卡 + 手工模型卡 + Provider 目录，
 * 与本地引擎同在「模型」一级页并列——模型配置要单一入口。
 * 坑：settings_save 是**整包覆盖**。面板自持 rawSettings，保存时先读回
 * 磁盘最新一份再叠加模型字段，「读回→合并→写」的窗口里只有本面板自己的
 * 写会竞争，其它分区不会被动到。
 */

interface ModelConfig {
  id: string
  name: string
  provider: string
  base_url: string
  model: string
  api_key: string
  temperature: number
  max_tokens: number
  enabled: boolean
}

interface AppSettings {
  models: ModelConfig[]
  /** Provider 目录形态：与 models（手工卡）并存，缺省空数组 = 老配置直接可用。 */
  catalog_providers?: CatalogProvider[]
  /** 后端写 models.json 的受管 key 账本；前端只透传，不自行维护。 */
  managed_providers?: string[]
  default_model_id?: string
  [key: string]: unknown
}

const saving = ref(false)
const testing = ref<string | null>(null)
/** 行尾测试回显：胶囊只装状态词（可达/不通），全义句子落 title。 */
const testState = ref<{ id: string; ok: boolean; detail: string } | null>(null)
const message = ref('')
const error = ref('')
const loading = ref(true)
const rawSettings = ref<AppSettings | null>(null)

const providers: SelectOption[] = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'azure', label: 'Azure OpenAI' },
  { value: 'local', label: 'Local / vLLM' },
  { value: 'custom', label: t('自定义') },
]

const models = ref<ModelConfig[]>([])
/** Provider 目录形态的勾选结果；与 models 并存，保存时由后端一起落成 models.json。 */
const catalogProviders = ref<CatalogProvider[]>([])
const defaultModelId = ref('')
const expandedIds = ref<Set<string>>(new Set())
const showKey = ref('')
const inputMap = ref<Record<string, { temperature: string; max_tokens: string }>>({})

const hasModels = computed(() => models.value.length > 0)

function syncInputMap(id: string, m?: ModelConfig) {
  if (!m) {
    delete inputMap.value[id]
    return
  }
  inputMap.value[id] = {
    temperature: String(m.temperature),
    max_tokens: String(m.max_tokens),
  }
}

function applyInputs() {
  for (const m of models.value) {
    const inputs = inputMap.value[m.id]
    if (!inputs) continue
    const temp = parseFloat(inputs.temperature)
    if (!Number.isNaN(temp)) m.temperature = Math.min(Math.max(temp, 0), 2)
    const n = parseInt(inputs.max_tokens, 10)
    if (!Number.isNaN(n)) m.max_tokens = Math.max(n, 1)
  }
}

function providerLabel(p: string) {
  return providers.find((x) => x.value === p)?.label ?? p
}

function newId() {
  return crypto.randomUUID()
}

function defaultModel(): ModelConfig {
  return {
    id: newId(),
    name: t('新模型'),
    provider: 'openai',
    base_url: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    api_key: '',
    temperature: 0.6,
    max_tokens: 4096,
    enabled: true,
  }
}

/**
 * Temperature / Max Tokens 用字符串受控（允许中途输入 "0." 这种非法中间态），
 * 因此需要一张 id → 字符串的旁路表。模板里会直接读 `inputMap[m.id]`，
 * 一旦缺条目就是渲染期抛错、整面板失活，所以这里保证不变量：**models 里的每个 id 必有条目**。
 */
watch(
  models,
  (list) => {
    for (const m of list) if (!inputMap.value[m.id]) syncInputMap(m.id, m)
  },
  { immediate: true },
)

// Pi 内核可执行文件
const piBin = ref('')
const piDoctor = ref<{ found: boolean; path?: string; error?: string } | null>(null)

/**
 * 桌面 App 的 PATH 里通常没有 pi（macOS GUI 进程只有 /usr/bin 等），
 * 后端已在常见目录自动探测；探测不到时在这里手动指定绝对路径。
 */
async function detectPi() {
  piDoctor.value = null
  try {
    const r = await invoke<{ found: boolean; path?: string; error?: string }>('pi_doctor')
    piDoctor.value = r
    if (r.found && r.path && !piBin.value.trim()) piBin.value = r.path
  } catch (e) {
    piDoctor.value = { found: false, error: describeIpcError(e, t('内核自检')) }
  }
}

async function pickPiBin() {
  try {
    const picked = await openFile({ multiple: false, title: t('选择 pi 可执行文件') })
    const p = Array.isArray(picked) ? picked[0] : picked
    if (p) piBin.value = p
  } catch {
    // 取消选择：保持原值
  }
}

async function load() {
  try {
    const s = await invoke<AppSettings>('settings_load')
    rawSettings.value = s
    models.value = s.models?.length ? s.models : [defaultModel()]
    catalogProviders.value = s.catalog_providers ?? []
    defaultModelId.value = s.default_model_id ?? models.value[0]?.id ?? ''
    piBin.value = typeof s.pi_bin === 'string' ? s.pi_bin : ''
    expandedIds.value = new Set([defaultModelId.value])
    inputMap.value = {}
    for (const m of models.value) syncInputMap(m.id, m)
    message.value = ''
    error.value = ''
    testState.value = null
  } catch (e) {
    error.value = describeIpcError(e, t('读取设置'))
  } finally {
    loading.value = false
  }
  // 一进面板就自检：找不到 pi 时模型配得再对也跑不起来。
  void detectPi()
}

function fullSettings(): AppSettings {
  return {
    ...(rawSettings.value ?? { models: [] }),
    models: models.value,
    catalog_providers: catalogProviders.value,
    // managed_providers 不单独赋值：它是后端的账本，settings_save 里用
    // merge_managed（旧账本 ∪ 当前 key）整体覆盖，上面 ...rawSettings 带过来的
    // 旧值会被盖掉 —— 前端自己算只会造成口径分叉，删除 provider 就会不生效。
    default_model_id: defaultModelId.value,
    pi_bin: piBin.value.trim() || null,
  }
}

async function save() {
  saving.value = true
  message.value = ''
  error.value = ''
  applyInputs()
  try {
    // 读回磁盘最新一份再叠加：rawSettings 是挂载时的快照，期间其它分区
    // （语言/权限/下载源）可能已即时落盘，直接回写快照会把它们的改动写丢。
    const disk = await invoke<AppSettings>('settings_load').catch(() => rawSettings.value)
    if (disk) rawSettings.value = disk
    const settings = fullSettings()
    await invoke('settings_save', { settings })
    rawSettings.value = settings
    // 模型是启动参数注入内核的，改完必须重启才生效；内核没在跑时后端会跳过。
    const restarted = await invoke<boolean>('pi_restart').catch(() => false)
    // 路径可能刚改过：重启后立刻自检，让用户当场知道内核现在能不能起来。
    await detectPi()
    message.value = restarted ? t('已保存，内核已重启生效') : t('已保存')
  } catch (e) {
    error.value = describeIpcError(e, t('保存设置'))
  } finally {
    saving.value = false
  }
}

async function testModel(m: ModelConfig) {
  testing.value = m.id
  testState.value = null
  message.value = ''
  error.value = ''
  applyInputs()
  try {
    const result = await invoke<string>('settings_test_model', { config: m })
    // 回显贴行——状态词胶囊落 model-badges，全义句子（含探测边界）落 title。
    testState.value = { id: m.id, ok: true, detail: `${m.name}: ${result}` }
  } catch (e) {
    const detail = `${m.name}: ${describeIpcError(e, t('连通性测试'))}`
    // 失败原因要能读，不能只藏进 title：行尾红胶囊 + 底部整句双显。
    testState.value = { id: m.id, ok: false, detail }
    error.value = detail
  } finally {
    testing.value = null
  }
}

function addModel() {
  const m = defaultModel()
  m.name = t('模型 {0}', [models.value.length + 1])
  models.value.push(m)
  syncInputMap(m.id, m)
  expandedIds.value = new Set([...expandedIds.value, m.id])
}

function removeModel(id: string) {
  models.value = models.value.filter((m) => m.id !== id)
  syncInputMap(id)
  expandedIds.value.delete(id)
  expandedIds.value = new Set(expandedIds.value)
  if (defaultModelId.value === id) {
    defaultModelId.value = models.value.find((m) => m.enabled)?.id ?? models.value[0]?.id ?? ''
  }
  if (!models.value.length) {
    addModel()
    defaultModelId.value = models.value[0].id
  }
}

function setDefault(id: string) {
  defaultModelId.value = id
  const m = models.value.find((x) => x.id === id)
  if (m) m.enabled = true
}

function toggleExpand(id: string) {
  const next = new Set(expandedIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expandedIds.value = next
}

function onEnabledChange(id: string, enabled: boolean) {
  const m = models.value.find((x) => x.id === id)
  if (!m) return
  m.enabled = enabled
  if (defaultModelId.value === id && !enabled) {
    defaultModelId.value = models.value.find((x) => x.enabled && x.id !== id)?.id ?? ''
  }
  if (enabled && !defaultModelId.value) {
    defaultModelId.value = id
  }
}

onMounted(load)
</script>

<template>
  <div class="msp">
    <!-- 内核排在最前：找不到 pi 时点发送毫无反应，模型配得再对也跑不起来。 -->
    <div class="kernel-card">
      <div class="kernel-head">
        <AppIcon name="terminal" :size="14" />
        <strong>{{ t('Pi 内核') }}</strong>
      </div>
      <p class="kernel-note">{{ t('桌面 App 的 PATH 里常没有 pi，找不到时发送无响应') }}</p>

      <label class="field full">
        <span>{{ t('pi 可执行文件（留空 = 自动探测）') }}</span>
        <div class="password-row">
          <AppInput v-model="piBin" placeholder="/Users/.../bin/pi" class="flex" />
          <AppButton type="button" variant="icon" class="eye-btn" :title="t('从磁盘选择')" :aria-label="t('从磁盘选择内核路径')" @click="pickPiBin">
            <AppIcon name="folder" :size="16" />
          </AppButton>
        </div>
      </label>

      <div class="form-actions">
        <AppButton type="button" variant="secondary" @click="detectPi">
          <AppIcon name="search" :size="14" />
          <span>{{ t('自动检测') }}</span>
        </AppButton>
      </div>

      <p v-if="piDoctor?.found" class="form-message ok">{{ t('已找到内核：{0}', [piDoctor.path]) }}</p>
      <p v-else-if="piDoctor?.error" class="form-message err">{{ piDoctor.error }}</p>
    </div>

    <p class="msp-note">{{ t('支持配置多个模型，可切换默认模型。API Key 仅保存在本地配置文件中，不会回显到日志。') }}</p>

    <div v-if="loading" class="models-list" role="status" :aria-label="t('正在加载设置…')">
      <div v-for="n in 2" :key="n" class="sk-card">
        <span class="skeleton sk-line tall w-40"></span>
        <span class="skeleton sk-line w-80"></span>
        <span class="skeleton sk-line w-60"></span>
        <span class="skeleton sk-line w-30"></span>
      </div>
    </div>
    <div v-else-if="!hasModels && !error" class="empty-state">
      <div class="empty-icon"><AppIcon name="cpu" :size="20" /></div>
      <p class="empty-title">{{ t('还没有模型') }}</p>
      <p class="empty-hint">{{ t('点击「新增模型」添加第一个对话模型。') }}</p>
    </div>

    <div class="models-list">
      <div
        v-for="m in models"
        :key="m.id"
        class="model-card"
        :class="{ expanded: expandedIds.has(m.id), default: defaultModelId === m.id }"
      >
        <!-- 折叠头只留身份与状态：名称 + 服务商 + 徽章。动作全数下沉展开体，
             窄窗里头部不再被 五个控件 挤成文字墙。 -->
        <div class="model-header" @click="toggleExpand(m.id)">
          <AppIcon name="chevron-right" :size="14" class="mh-caret" :class="{ open: expandedIds.has(m.id) }" />
          <div class="model-title">
            <span class="model-name">{{ m.name || m.model }}</span>
            <span class="model-provider">{{ providerLabel(m.provider) }}</span>
          </div>
          <div class="model-badges">
            <span v-if="defaultModelId === m.id" class="badge st run">{{ t('默认') }}</span>
            <span v-if="!m.enabled" class="badge st dim">{{ t('已禁用') }}</span>
            <span
              v-if="testing === m.id"
              class="badge st run"
              data-testid="model-test-run"
            >{{ t('测试中…') }}</span>
            <span
              v-else-if="testState?.id === m.id && testState.ok"
              class="badge st ok"
              data-testid="model-test-ok"
              :title="testState.detail"
            >{{ t('可达') }}</span>
            <span
              v-else-if="testState?.id === m.id && !testState.ok"
              class="badge st bad"
              data-testid="model-test-bad"
              :title="testState.detail"
            >{{ t('不通') }}</span>
          </div>
        </div>

        <div v-if="expandedIds.has(m.id)" class="model-body">
          <div class="model-actions">
            <AppCheckbox
              :model-value="m.enabled"
              :label="t('启用')"
              @update:model-value="(v) => onEnabledChange(m.id, v)"
            />
            <AppButton
              type="button"
              variant="secondary"
              size="sm"
              :disabled="defaultModelId === m.id"
              @click="setDefault(m.id)"
            >
              <AppIcon name="check-circle" :size="14" />
              <span>{{ t('设为默认') }}</span>
            </AppButton>
            <AppButton
              type="button"
              variant="secondary"
              size="sm"
              class="danger"
              @click="removeModel(m.id)"
            >
              <AppIcon name="trash" :size="14" />
              <span>{{ t('删除') }}</span>
            </AppButton>
          </div>

          <section class="field-group">
            <h4 class="fg-title">{{ t('模型身份') }}</h4>
            <div class="form-grid">
              <label class="field">
                <span>{{ t('显示名') }}</span>
                <AppInput v-model="m.name" :placeholder="t('例如：OpenAI 默认')" />
              </label>

              <label class="field">
                <span>{{ t('服务商') }}</span>
                <AppSelect v-model="m.provider" :options="providers" width="100%" />
              </label>

              <label class="field full">
                <span>{{ t('模型名') }}</span>
                <AppInput v-model="m.model" placeholder="gpt-4o-mini" />
              </label>
            </div>
          </section>

          <section class="field-group">
            <h4 class="fg-title">{{ t('接入端点') }}</h4>
            <div class="form-grid">
              <label class="field full">
                <span>Base URL</span>
                <AppInput v-model="m.base_url" placeholder="https://api.openai.com/v1" />
              </label>

              <label class="field full">
                <span>API Key</span>
                <div class="password-row">
                  <AppInput
                    v-model="m.api_key"
                    :type="showKey === m.id ? 'text' : 'password'"
                    placeholder="sk-..."
                    class="flex"
                  />
                  <AppButton
                    type="button"
                    variant="icon"
                    class="eye-btn"
                    :title="showKey === m.id ? t('隐藏') : t('显示')"
                    :aria-label="showKey === m.id ? t('隐藏 API Key') : t('显示 API Key')"
                    @click="showKey = showKey === m.id ? '' : m.id"
                  >
                    <AppIcon :name="showKey === m.id ? 'eye-off' : 'eye'" :size="16" />
                  </AppButton>
                </div>
              </label>
            </div>
          </section>

          <section class="field-group">
            <h4 class="fg-title">{{ t('生成参数') }}</h4>
            <div class="form-grid">
              <!-- v-if 兜底：inputMap 缺条目时不渲染，避免读取 undefined.temperature 导致整面板失活 -->
              <label v-if="inputMap[m.id]" class="field">
                <span>Temperature</span>
                <AppInput v-model="inputMap[m.id].temperature" type="text" />
              </label>

              <label v-if="inputMap[m.id]" class="field">
                <span>Max Tokens</span>
                <AppInput v-model="inputMap[m.id].max_tokens" type="text" />
              </label>
            </div>
          </section>

          <div class="form-actions">
            <AppButton
              variant="secondary"
              :disabled="testing === m.id"
              @click="testModel(m)"
            >
              <AppIcon name="plug" :size="14" />
              <span>{{ testing === m.id ? t('测试中…') : t('测试连接') }}</span>
            </AppButton>
          </div>
        </div>
      </div>
    </div>

    <!-- v-if="!loading"：目录面板挂载瞬间会用 providers 快照铺勾选态。
         旧路径（设置页 v-if 分区）天然保证先加载后挂载；远端页签是 v-show，
         去掉这层门就会让子面板抢在 settings_load 落值前同步空数组，勾选全丢
         （visual-check「2/5 计数」「已保存勾选呈选中态」失败即此竞态）。 -->
    <ModelCatalogPanel
      v-if="!loading"
      v-model:providers="catalogProviders"
      :busy="saving"
      @save="save"
    />

    <div class="form-actions">
      <AppButton variant="secondary" @click="addModel">
        <AppIcon name="plus" :size="14" />
        <span>{{ t('新增模型') }}</span>
      </AppButton>
      <AppButton variant="primary" :disabled="saving" @click="save">
        <AppIcon name="save" :size="14" />
        <span>{{ saving ? t('保存中…') : t('保存') }}</span>
      </AppButton>
    </div>

    <p v-if="message" class="form-message ok">{{ message }}</p>
    <p v-if="error" class="form-message err">{{ error }}</p>
  </div>
</template>

<style src="./ModelSettingsPanel.css" scoped></style>
