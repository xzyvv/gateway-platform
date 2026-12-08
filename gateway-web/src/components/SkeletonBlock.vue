<template>
  <el-skeleton animated>
    <template #template>
      <el-skeleton-item :variant="variant" :style="itemStyle" />
    </template>
  </el-skeleton>
</template>

<script setup lang="ts">
/**
 * 页面级骨架占位的最小原语（块 / 圆 / 标题 / 文本行）。
 *
 * 背景（D15）：总览、系统运行状态、上行状态此前各自手写 `<el-skeleton>` +
 * 尺寸类，同一「加载中」在字重、圆角、行距上略有差异，想统一观感只能三处一起改。
 * 这里把「一个占位块」收敛成组件，各页只描述尺寸；表格骨架仍由 TableSkeleton
 * 负责（它需要按列/单元格铺满，属于另一种布局，不硬塞进本组件）。
 *
 * 实现仍复用 Element Plus 的骨架动画与配色，不自定义颜色，保证与全站一致。
 */
import { computed } from 'vue'
import { ElSkeleton, ElSkeletonItem } from 'element-plus'

const props = withDefaults(defineProps<{
  variant?: 'rect' | 'text' | 'h1' | 'h3' | 'circle' | 'button'
  /** 宽度，如 '55%' / '40px'；缺省由 inner 撑满 */
  width?: string
  /** 高度，如 '16px' / '220px'；缺省沿用 Element Plus 对应 variant 的默认高度 */
  height?: string
  /** 圆角，如 'var(--radius-button)' */
  radius?: string
}>(), { variant: 'rect' })

const itemStyle = computed(() => ({
  ...(props.width ? { width: props.width } : {}),
  ...(props.height ? { height: props.height } : {}),
  ...(props.radius ? { borderRadius: props.radius } : {}),
}))
</script>
