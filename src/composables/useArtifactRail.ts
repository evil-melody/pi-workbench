import { computed, ref } from 'vue'
import type { Artifact } from './useArtifacts'

/**
 * 右栏文件段的开档栈（会话级单例，与 useChatSession 同寿命）。
 * 段 = 对象：「过程」是流、「文件」是物。多个产物并排开，active 指当前页签。
 * 关到空栈时文件段整段隐藏，段带回落「过程」——零成本回退的判据就是 length。
 */
const openArtifacts = ref<Artifact[]>([])
const activePath = ref<string | null>(null)
/** 右栏当前段：过程（流）| 文件（物）。开档自动进文件段，关空栈自动回落过程段。 */
const railSeg = ref<'process' | 'files'>('process')

/** 开档：已在栈内只切换 active，不重复入栈（同一产物从多处点开是一份档）。 */
function openArtifact(a: Artifact) {
  if (!openArtifacts.value.some((x) => x.path === a.path)) {
    openArtifacts.value = [...openArtifacts.value, a]
  }
  activePath.value = a.path
  railSeg.value = 'files'
}

/** 关档：关掉的是 active 时回落到栈里相邻一份（VS Code 同款语义），栈空回过程段。 */
function closeArtifact(path: string) {
  const idx = openArtifacts.value.findIndex((x) => x.path === path)
  if (idx < 0) return
  const next = openArtifacts.value.filter((x) => x.path !== path)
  openArtifacts.value = next
  if (activePath.value === path) {
    const fallback = next[Math.min(idx, next.length - 1)]
    activePath.value = fallback ? fallback.path : null
  }
  if (!next.length) railSeg.value = 'process'
}

function setActiveArtifact(path: string) {
  if (openArtifacts.value.some((x) => x.path === path)) activePath.value = path
}

const activeArtifact = computed(
  () => openArtifacts.value.find((x) => x.path === activePath.value) ?? null,
)

/** 文件段是否该出现在段带上：无开档整段隐藏 = 回落到现形态。 */
const hasOpenArtifacts = computed(() => openArtifacts.value.length > 0)

/** 会话终结才清（新会话/深链换会话）；切路由页不清——与 traceOpen 同策略。 */
function clearArtifactRail() {
  openArtifacts.value = []
  activePath.value = null
  railSeg.value = 'process'
}

export function useArtifactRail() {
  return {
    openArtifacts,
    activePath,
    activeArtifact,
    hasOpenArtifacts,
    railSeg,
    openArtifact,
    closeArtifact,
    setActiveArtifact,
    clearArtifactRail,
  }
}
