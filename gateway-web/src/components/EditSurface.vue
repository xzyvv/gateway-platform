<template>
  <!-- 宿主本身已内嵌（页内卡片 / 已占第三栏）：不套壳，只把内容与 footer 原样渲染出来 -->
  <div v-if="inline" class="edit-surface-inline">
    <slot />
    <template v-if="$slots.footer">
      <slot name="footer" />
    </template>
  </div>
  <!-- 宽屏：右侧检查器（第三栏 / 抽屉），与列表同屏对照 -->
  <SideInspector
    v-else-if="mode !== 'dialog' && modelValue"
    :title="title"
    :subtitle="subtitle"
    @close="requestClose"
  >
    <slot />
    <template v-if="$slots.footer" #footer>
      <slot name="footer" />
    </template>
  </SideInspector>
  <!-- 窄屏 / 非 Hub：普通弹窗 -->
  <el-dialog
    v-else-if="mode === 'dialog'"
    v-model="open"
    :title="title"
    :width="width"
    :close-on-click-modal="closeOnClickModal"
    :before-close="guard?.beforeClose"
  >
    <slot />
    <template v-if="$slots.footer" #footer>
      <slot name="footer" />
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
/**
 * 统一编辑壳：同一个编辑面只写一份内容与 footer，壳层按断点二选一。
 *
 * 背景：编辑面此前各自维护「SideInspector + el-dialog」两套壳，标题、footer、
 * 未保存守卫与打开/关闭钩子在两套壳里各写一遍，改一处漏一处。这里把差异收进壳：
 * - inline / drawer 走右侧检查器，dialog 走 el-dialog（断点唯一事实源仍是 useInspector）；
 * - 关闭统一走 guard（检查器的 X、弹窗的 X/ESC/遮罩、页面的取消按钮同一口径）；
 * - onOpen / onClose 两种形态都会触发，页面不再为检查器补 watch；
 * - `inline` 时不套壳：宿主本身就是页内卡片或已占第三栏，只把内容与 footer 原样渲染。
 *
 * 用法：
 *   <EditSurface v-model="show" :title="..." :subtitle="..." :guard="formGuard" :on-open="reload">
 *     <XxxForm />
 *     <template #footer>...</template>
 *   </EditSurface>
 */
import { computed, onMounted, watch } from 'vue'
import { useInspectorMode } from '@/composables/core/useInspector'
import SideInspector from '@/components/SideInspector.vue'
import type { DialogDirtyGuard } from '@/composables/core/useDialogDirtyGuard'

const props = withDefaults(defineProps<{
  /** 打开状态；页面仍用自己的 ref + 守卫管理，壳只负责渲染 */
  modelValue: boolean
  title: string
  /** 检查器形态的副标题（弹窗形态忽略） */
  subtitle?: string
  /** 弹窗形态宽度（检查器形态忽略） */
  width?: string
  /** 未保存守卫：传入后关闭一律先确认 */
  guard?: DialogDirtyGuard
  /** 弹窗形态是否允许点遮罩关闭 */
  closeOnClickModal?: boolean
  /** 强制弹窗形态：宿主本身已占着右侧检查器时，不能再抢同一个第三栏 */
  forceDialog?: boolean
  /** 不套壳：宿主已内嵌内容（如页内卡片）时直接渲染插槽，footer 仍可用 */
  inline?: boolean
  /** 打开时回调（两种形态都会触发） */
  onOpen?: () => void
  /** 关闭后回调（两种形态都会触发） */
  onClose?: () => void
}>(), {
  width: '520px',
  closeOnClickModal: true,
  forceDialog: false,
  inline: false,
})

const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>()

/** inline / drawer 使用右侧检查器；非 Hub 与 <960 一律使用普通弹窗 */
const shellMode = useInspectorMode()
const mode = computed(() => (props.forceDialog ? 'dialog' : shellMode.value))

const open = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

/** 检查器的关闭按钮没有 el-dialog 的 before-close：统一交给守卫，没守卫就直接关 */
function requestClose(): void {
  if (props.guard) void props.guard.close()
  else emit('update:modelValue', false)
}

// 检查器没有 el-dialog 的 @open / @close，两种形态统一在这里补齐
watch(() => props.modelValue, (isOpen) => {
  if (isOpen) props.onOpen?.()
  else props.onClose?.()
})
// 父组件用 v-if 控制挂载时，壳可能一挂载就是打开态（el-dialog 会在此时触发 @open）
onMounted(() => {
  if (props.modelValue) props.onOpen?.()
})
</script>
