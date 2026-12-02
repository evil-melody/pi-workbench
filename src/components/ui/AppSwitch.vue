<script setup lang="ts">
/**
 * 拨杆开关。与 AppCheckbox 的区别是语义而非外观包装：
 * checkbox 表达「多选一项」，switch 表达「打开/关闭一个已有能力的状态」。
 * Provider 目录里 provider 的启用状态、`只看 free` 都是后者，所以单独成件，
 * 而不是把方框 checkbox 圆角化冒充 —— 那会让同一页面里两种控件说同一种话。
 */
const props = defineProps<{
  modelValue: boolean
  label: string
  disabled?: boolean
  /** 标签在拨杆哪一侧：列表行用 right 保持文字对齐，紧凑工具条用 left。 */
  labelPosition?: 'left' | 'right'
}>()

const emit = defineEmits<{ 'update:modelValue': [boolean] }>()
</script>

<template>
  <label
    class="app-switch"
    :class="{ on: props.modelValue, off: props.disabled, 'label-left': props.labelPosition === 'left' }"
  >
    <input
      type="checkbox"
      role="switch"
      class="native"
      :checked="props.modelValue"
      :disabled="props.disabled"
      :aria-label="props.label"
      @change="emit('update:modelValue', ($event.target as HTMLInputElement).checked)"
    />
    <span class="track" aria-hidden="true"><span class="thumb"></span></span>
    <span class="text">{{ props.label }}</span>
  </label>
</template>

<style src="./AppSwitch.css" scoped></style>
