<script setup lang="ts">
/**
 * 分段选择控件：短选项（≤4 项、每项 ≤8 字）替代下拉——一眼看全、单击即切。
 * 长列表仍用 AppSelect；两者语义分工，禁拿原生 radio 冒充（铁律 3）。
 */
import type { SelectOption } from './AppSelect.vue'

defineProps<{
  modelValue: string
  options: SelectOption[]
  disabled?: boolean
}>()

const emit = defineEmits<{ 'update:modelValue': [string] }>()
</script>

<template>
  <div class="app-segmented" role="radiogroup">
    <button
      v-for="o in options"
      :key="o.value"
      type="button"
      class="seg-item"
      :class="{ on: o.value === modelValue }"
      role="radio"
      :aria-checked="o.value === modelValue"
      :disabled="disabled"
      @click="emit('update:modelValue', o.value)"
    >
      {{ o.label }}
    </button>
  </div>
</template>

<style src="./AppSegmented.css" scoped></style>
