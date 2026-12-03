<template>
  <div class="subtab-panel">
    <!-- 合并后的 Hub 页签内部再分段：只在当前分段挂载子组件，
         与 HubShell 的「切走即卸载」一致，避免多个轮询页同时常驻。
         分段名同步到 ?sub=，旧页签深链（HubShell aliases）也落到这里。 -->
    <div class="subtab-bar">
      <el-radio-group :model-value="active" size="small" aria-label="分段视图" @update:model-value="select">
        <el-radio-button v-for="t in tabs" :key="t.name" :value="t.name">{{ t.label }}</el-radio-button>
      </el-radio-group>
      <p v-if="current?.subtitle" class="subtab-subtitle">{{ current.subtitle }}</p>
    </div>
    <component :is="current.component" />
  </div>
</template>

<script setup lang="ts">
/**
 * SubTabPanel：把多个原独立页签收进同一个 Hub 页签后的内部分段切换器。
 *
 * 设计取舍：
 *  - 只渲染当前分段组件（v-if），不常驻：这些子页自带轮询/图表，常驻会叠加后台任务
 *  - 分段名写入 `?sub=`，让合并前的旧深链（HubShell aliases 转换而来）能直达对应分段
 *  - 不缓存分段状态：切回时重新拉取，符合「观测类页面看到最新数据」的预期
 */
import { computed, ref, watch } from 'vue'
import type { Component } from 'vue'
import { useRoute, useRouter } from 'vue-router'

export interface SubTab {
  name: string
  label: string
  component: Component
  subtitle?: string
}

const props = defineProps<{
  tabs: SubTab[]
  /** 无有效 ?sub= 时打开的分段（通常为第一个） */
  fallback: string
}>()

const route = useRoute()
const router = useRouter()

function normalize(name: unknown): string | null {
  return typeof name === 'string' && props.tabs.some((t) => t.name === name) ? name : null
}

const active = ref(normalize(route.query.sub) ?? props.fallback)

const current = computed(() => props.tabs.find((t) => t.name === active.value) ?? props.tabs[0]!)

// 旧深链经 HubShell 别名转换后写入 ?sub=，这里跟随
watch(() => route.query.sub, (q) => {
  const name = normalize(q)
  if (name && name !== active.value) active.value = name
})

function select(name: string | number | boolean | undefined): void {
  if (typeof name !== 'string' || name === active.value) return
  active.value = name
  router.replace({ query: { ...route.query, sub: name } })
}
</script>

<style scoped>
.subtab-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: var(--spacing-card-gap);
}
.subtab-subtitle {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--text-secondary);
}
</style>
