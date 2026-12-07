<template>
  <div class="subtab-panel">
    <!-- 合并后的 Hub 页签内部再分段：只在当前分段挂载子组件，
         与 HubShell 的「切走即卸载」一致，避免多个轮询页同时常驻。
         分段名同步到 ?sub=，旧页签深链（HubShell aliases）也落到这里。 -->
    <div class="subtab-bar">
      <el-radio-group :model-value="active" size="small" aria-label="分段视图" @update:model-value="select">
        <el-radio-button v-for="t in visibleTabs" :key="t.name" :value="t.name">{{ t.label }}</el-radio-button>
      </el-radio-group>
      <p v-if="current?.subtitle" class="subtab-subtitle">{{ current.subtitle }}</p>
    </div>
    <KeepAlive v-if="keepAlive" :max="tabs.length">
      <component :is="current?.component" :key="current?.name" />
    </KeepAlive>
    <component v-else :is="current?.component" />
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
import { computed, watch } from 'vue'
import type { Component } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { canAccessQueryTarget } from '@/router/access/tabPermissions'
import { useCurrentRouteAccess } from '@/router/access/useRouteAccess'

export interface SubTab {
  name: string
  label: string
  component: Component
  subtitle?: string
}

const props = withDefaults(defineProps<{
  tabs: SubTab[]
  /** 无有效 ?sub= 时打开的分段（通常为第一个） */
  fallback: string
  /**
   * 分段是否缓存实例（默认不缓存，切回重新拉取）。
   * 只给「分段本身就是会话现场」的面板开：抓包缓冲与单步队列原先由 HubShell 的
   * keep-alive 跨页签保住，合并进同一页签后必须由本组件接住，否则一切就丢。
   */
  keepAlive?: boolean
}>(), { keepAlive: false })

const route = useRoute()
const router = useRouter()
const { role, denied: currentTargetDenied, forbidCurrentTarget } = useCurrentRouteAccess()

const visibleTabs = computed(() => props.tabs.filter((tab) =>
  canAccessQueryTarget(
    { path: route.path, query: { ...route.query, sub: tab.name } },
    role.value,
  )))

function normalize(name: unknown): string | null {
  return typeof name === 'string' && visibleTabs.value.some((t) => t.name === name) ? name : null
}

const active = computed(() => currentTargetDenied.value
  ? ''
  : normalize(route.query.sub) ?? props.fallback)

const current = computed(() => {
  // 必须先拒绝当前 URL，再选择 fallback；否则无权 sub 会回退并挂载另一个分段。
  if (currentTargetDenied.value) {
    return undefined
  }
  return visibleTabs.value.find((t) => t.name === active.value)
    ?? visibleTabs.value.find((t) => t.name === props.fallback)
    ?? visibleTabs.value[0]
})

// 直接深链通常已被全局守卫拦下；这里另守会话内角色降级，避免静默回退到实时日志。
watch(currentTargetDenied, (denied) => {
  if (denied) forbidCurrentTarget()
}, { immediate: true })

function select(name: string | number | boolean | undefined): void {
  if (typeof name !== 'string' || name === active.value) return
  void router.replace({ query: { ...route.query, sub: name } })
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
