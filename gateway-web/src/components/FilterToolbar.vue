<template>
  <div class="filter-toolbar">
    <template v-for="f in primaryFields" :key="f.key">
      <el-select
        v-if="f.type === 'select'"
        :model-value="modelValue[f.key]"
        size="small"
        filterable
        :clearable="f.clearable ?? true"
        :placeholder="f.placeholder"
        :aria-label="fieldLabel(f)"
        :style="{ width: (f.width ?? 150) + 'px' }"
        @update:model-value="(v: unknown) => setField(f.key, v, true)"
      >
        <el-option v-for="o in normOptions(f)" :key="o.value" :label="o.label" :value="o.value" />
      </el-select>
      <el-input
        v-else
        :model-value="(modelValue[f.key] as string | undefined) ?? ''"
        size="small"
        clearable
        :placeholder="f.placeholder"
        :aria-label="fieldLabel(f)"
        :style="{ width: (f.width ?? 160) + 'px' }"
        @update:model-value="(v: string) => pushInput(f.key, v)"
        @keyup.enter="onInputEnter(f.key)"
        @clear="onInputClear(f.key)"
      />
    </template>

    <!-- 自定义控件（高频时间范围、操作按钮等） -->
    <slot />

    <el-button
      v-if="advancedFields.length || $slots.advanced"
      size="small"
      class="more-filters-button"
      :aria-expanded="showAdvanced"
      @click="showAdvanced = !showAdvanced"
    >
      <el-icon><ArrowUp v-if="showAdvanced" /><ArrowDown v-else /></el-icon>
      {{ showAdvanced ? '收起筛选' : '更多筛选' }}
      <span v-if="advancedActiveCount" class="advanced-active-count">{{ advancedActiveCount }}</span>
    </el-button>

    <div v-show="showAdvanced" class="advanced-fields">
      <template v-for="f in advancedFields" :key="f.key">
        <el-select
          v-if="f.type === 'select'"
          :model-value="modelValue[f.key]"
          size="small"
          filterable
          :clearable="f.clearable ?? true"
          :placeholder="f.placeholder"
          :aria-label="fieldLabel(f)"
          :style="{ width: (f.width ?? 150) + 'px' }"
          @update:model-value="(v: unknown) => setField(f.key, v, true)"
        >
          <el-option v-for="o in normOptions(f)" :key="o.value" :label="o.label" :value="o.value" />
        </el-select>
        <el-input
          v-else
          :model-value="(modelValue[f.key] as string | undefined) ?? ''"
          size="small"
          clearable
          :placeholder="f.placeholder"
          :aria-label="fieldLabel(f)"
          :style="{ width: (f.width ?? 160) + 'px' }"
          @update:model-value="(v: string) => pushInput(f.key, v)"
          @keyup.enter="onInputEnter(f.key)"
          @clear="onInputClear(f.key)"
        />
      </template>
      <slot name="advanced" />
    </div>

    <template v-if="hasSearch">
      <el-button size="small" type="primary" @click="searchNow">
        <el-icon><Search /></el-icon> 查询
      </el-button>
      <el-button size="small" @click="emit('reset')">重置</el-button>
    </template>
    <el-button
      v-if="activeCount"
      size="small"
      link
      type="primary"
      class="clear-filters-button"
      @click="clearFilters"
    >
      清除筛选<span class="clear-count">({{ activeCount }})</span>
    </el-button>
    <slot name="append" />
  </div>
</template>

<script lang="ts">
/**
 * 文本输入防抖窗口（毫秒）。
 *
 * 每敲一个键就同步筛选条件，等于每键一次 `router.replace`（连带路由守卫）和一次
 * 列表全量重算；输入 20 个字就是 20 轮。停顿 300ms 再统一生效，输入体验不变，
 * 回车 / 清空 / 点「查询」仍立即落地，不让用户等。
 *
 * 导出给页面测试推进定时器用，避免测试里再写死一个数字。
 */
export const INPUT_DEBOUNCE_MS = 300

/** 筛选字段描述 */
export interface FilterFieldOption {
  label: string
  value: string | number
}

export interface FilterField {
  /** 对应 v-model 对象的键 */
  key: string
  type: 'input' | 'select'
  placeholder?: string
  /** 无障碍名称（读屏器播报用）；缺省时回落到 placeholder，再缺省用 key */
  ariaLabel?: string
  width?: number
  /** select 可选项：原始值数组或 {label,value} 数组 */
  options?: Array<FilterFieldOption | string | number>
  /** select 是否可清空（默认可） */
  clearable?: boolean
  /** 低频条件收进「更多筛选」；默认 false，保持既有页面外露习惯 */
  advanced?: boolean
  /** 默认值：不计入已生效条件，一键清除时恢复该值（如审计日志默认 200 条） */
  defaultValue?: string | number
}
</script>

<script setup lang="ts">
import { computed, getCurrentInstance, onBeforeUnmount, ref } from 'vue'
import { ArrowDown, ArrowUp, Search } from '@element-plus/icons-vue'

const props = defineProps<{
  /** 筛选值对象，key 与 fields 对应 */
  modelValue: Record<string, unknown>
  fields: FilterField[]
  /** 父页面自定义控件（如时间范围）的生效数量；仅用于“清除筛选(n)”提示 */
  extraActiveCount?: number
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', v: Record<string, unknown>): void
  (e: 'search'): void
  (e: 'reset'): void
  (e: 'clear'): void
}>()

const showAdvanced = ref(false)
const primaryFields = computed(() => props.fields.filter((f) => !f.advanced))
const advancedFields = computed(() => props.fields.filter((f) => f.advanced))

function isActive(v: unknown, f?: FilterField): boolean {
  if (f?.defaultValue !== undefined && String(v ?? '') === String(f.defaultValue)) return false
  if (Array.isArray(v)) return v.length > 0
  if (typeof v === 'number') return Number.isFinite(v)
  return v !== undefined && v !== null && String(v).trim() !== ''
}

/** 父页面自定义控件（如时间范围）的生效数量；仅用于“清除筛选(n)”提示。 */
const activeCount = computed(() =>
  props.fields.reduce((n, f) => n + (isActive(props.modelValue[f.key], f) ? 1 : 0), 0)
  + (props.extraActiveCount ?? 0),
)
const advancedActiveCount = computed(() =>
  advancedFields.value.reduce((n, f) => n + (isActive(props.modelValue[f.key], f) ? 1 : 0), 0),
)

/** 一键清除仅处理 fields 声明的条件；时间范围等自定义控件由父页面在 clear 中复位。 */
function clearFilters(): void {
  // 防抖中的旧输入必须先丢弃，否则 300ms 后会把刚清掉的条件又写回 URL
  dropPendingInputs()
  const next = { ...props.modelValue }
  for (const f of props.fields) {
    next[f.key] = f.defaultValue ?? (Array.isArray(next[f.key]) ? [] : '')
  }
  emit('update:modelValue', next)
  emit('clear')
  triggerSearch()
}

// 未监听 @search 时不渲染查询/重置按钮（纯本地过滤页面）。
// search/reset 已声明为 emits，Vue 会把对应监听器从 $attrs 中排除，
// 因此 useAttrs().onSearch 恒为 undefined（按钮曾因此永远不渲染）；
// 必须读 vnode.props——它保留父组件传入的原始监听器。
const instance = getCurrentInstance()
const hasSearch = computed(() => {
  const vnodeProps = instance?.vnode.props as Record<string, unknown> | null | undefined
  return !!(vnodeProps && (vnodeProps.onSearch || vnodeProps.onReset))
})

function setField(key: string, v: unknown, trigger: boolean) {
  emit('update:modelValue', { ...props.modelValue, [key]: v })
  if (trigger) triggerSearch()
}

/**
 * 文本输入防抖：连续键入只落最终值，见 INPUT_DEBOUNCE_MS 的说明。
 * 回车 / 清空 / 点「查询」走 flush，立即落地。
 */
const pendingInputs = new Map<string, { value: string; timer: ReturnType<typeof setTimeout> }>()

function pushInput(key: string, value: string) {
  const prev = pendingInputs.get(key)
  if (prev) clearTimeout(prev.timer)
  const timer = setTimeout(() => {
    pendingInputs.delete(key)
    setField(key, value, false)
  }, INPUT_DEBOUNCE_MS)
  pendingInputs.set(key, { value, timer })
}

function cancelInput(key: string) {
  const pending = pendingInputs.get(key)
  if (!pending) return
  clearTimeout(pending.timer)
  pendingInputs.delete(key)
}

/** 立即提交某个字段尚未落地的输入（回车 / 点「查询」前调用） */
function flushInput(key: string) {
  const pending = pendingInputs.get(key)
  if (!pending) return
  clearTimeout(pending.timer)
  pendingInputs.delete(key)
  setField(key, pending.value, false)
}

function flushAllInputs() {
  for (const key of [...pendingInputs.keys()]) flushInput(key)
}

/** 丢弃所有未落地的输入：一键清除/卸载时不能让它把旧值再写回去 */
function dropPendingInputs() {
  for (const pending of pendingInputs.values()) clearTimeout(pending.timer)
  pendingInputs.clear()
}

function onInputEnter(key: string) {
  // 回车是「我现在就要结果」：先落地防抖中的值，再查询
  flushInput(key)
  triggerSearch()
}

function onInputClear(key: string) {
  // 清空要立刻生效，否则列表在防抖窗口内仍按旧关键词过滤
  cancelInput(key)
  setField(key, '', false)
  triggerSearch()
}

/** 查询按钮：先落地所有防抖中的输入，否则会查到上一版条件 */
function searchNow() {
  flushAllInputs()
  triggerSearch()
}

onBeforeUnmount(dropPendingInputs)

// select 变更 / input 回车与清空时触发查询（对齐既有页面交互）
function triggerSearch() {
  if (hasSearch.value) emit('search')
}

function normOptions(f: FilterField): FilterFieldOption[] {
  return (f.options ?? []).map((o) => (typeof o === 'object' ? o : { label: String(o), value: o }))
}

/**
 * 字段的无障碍名称：ariaLabel → placeholder → key。
 * placeholder 常带提示文案（如「选择设备（可搜索）」），作名称不够干净，
 * 因此优先用 ariaLabel；调用方未给时用 placeholder 兜底，保证读屏器至少有名字。
 */
function fieldLabel(f: FilterField): string {
  return f.ariaLabel || f.placeholder || f.key
}
</script>

<style scoped>
.filter-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.advanced-fields {
  display: contents;
}
.advanced-active-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: var(--radius-table);
  font-size: 0.6875rem;
  color: var(--color-primary);
  background: var(--color-primary-lightest);
}
.clear-count { margin-left: 2px; }
@media (max-width: 768px) {
  .more-filters-button { order: 20; }
  .advanced-fields {
    flex-basis: 100%;
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    order: 21;
  }
}
</style>
