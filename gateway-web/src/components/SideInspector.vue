<template>
  <Teleport v-if="target" :to="target">
    <section ref="root" class="side-inspector" aria-label="详情检查器" tabindex="-1">
      <header class="side-inspector-head">
        <div class="side-inspector-heading">
          <h3 class="side-inspector-title">{{ title }}</h3>
          <p v-if="subtitle" class="side-inspector-subtitle">{{ subtitle }}</p>
        </div>
        <!-- drawer 形态才需要选：停靠成第三栏与列表同屏对照，或退回覆盖式抽屉 -->
        <el-button
          v-if="mode === 'drawer'"
          class="side-inspector-dock"
          text
          :aria-label="docked ? '恢复为右侧抽屉' : '停靠为第三栏'"
          :title="docked ? '恢复为右侧抽屉' : '停靠为第三栏，与列表同屏对照'"
          @click="toggleDock"
        >{{ docked ? '抽屉' : '停靠' }}</el-button>
        <el-button
          class="side-inspector-close"
          text
          :icon="Close"
          aria-label="关闭检查器"
          @click="emit('close')"
        />
      </header>
      <div class="side-inspector-body">
        <slot />
      </div>
      <footer v-if="$slots.footer" class="side-inspector-footer">
        <slot name="footer" />
      </footer>
    </section>
  </Teleport>
</template>

<script setup lang="ts">
/**
 * 右侧检查器容器。
 *
 * 由页面在「选中某行 / 打开编辑」时渲染，内部通过 Teleport 投递到 HubShell 预留的
 * 第三栏（#hub-inspector-target），HubShell 据此展开检查器；960–1240 为右侧抽屉，
 * >1240 为内联第三栏，<960 由页面自行回退到普通弹窗（见 useInspectorMode）。
 *
 * 检查器只服务 HubShell。找不到挂载节点（非 Hub 页面或脱离壳层的组件测试）时
 * 不渲染，也不退化为页面内联块，避免绕过统一容器规则。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { Close } from '@element-plus/icons-vue'
import { useInspectorDock, useInspectorMode, useInspectorPresence } from '@/composables/core/useInspector'

defineProps<{
  title: string
  subtitle?: string
}>()

const emit = defineEmits<{ close: [] }>()

/**
 * Esc 关闭：与 el-dialog / el-drawer 保持同一套关闭语义。
 * 只读详情从抽屉迁进检查器后不能因此丢掉 Esc；编辑表单经 EditSurface 的
 * requestClose 仍先过未保存守卫，口径与弹窗的 before-close 一致。
 */
function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') emit('close')
}

/**
 * 焦点管理：与 el-dialog / el-drawer 对齐。
 *
 * 弹窗打开会把焦点移入并把关闭后的焦点还给触发元素；检查器此前只挂 Esc，
 * 键盘/读屏用户打开编辑面后焦点还停在列表行上，需要再 Tab 一长串才能到表单，
 * 关闭后又落到 document.body。这里补上「进入即聚焦 + 关闭还原」。
 */
const root = ref<HTMLElement | null>(null)
let previouslyFocused: HTMLElement | null = null

onMounted(() => {
  previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null
  root.value?.focus()
  window.addEventListener('keydown', onKeydown)
})
onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  // 触发元素可能已随列表刷新被移除：不可连接时不再抢焦点
  if (previouslyFocused && previouslyFocused !== document.body && previouslyFocused.isConnected) {
    previouslyFocused.focus()
  }
})

// 挂载时 HubShell 的容器已在 DOM 中（父级先渲染），同步取到可避免先内联闪一下再传送
const target = ref<HTMLElement | null>(
  typeof document !== 'undefined' ? document.getElementById('hub-inspector-target') : null,
)

useInspectorPresence(computed(() => target.value !== null))

/** drawer 形态下的「停靠为第三栏」开关；选择会被记住（见 useInspectorDock） */
const mode = useInspectorMode()
const { docked, toggleDock } = useInspectorDock()
</script>

<style scoped>
.side-inspector {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  background: var(--el-bg-color);
}
.side-inspector-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--border-light);
}
.side-inspector-heading {
  min-width: 0;
}
.side-inspector-title {
  margin: 0;
  font-size: 0.9375rem;
  font-weight: 600;
  line-height: 1.4;
}
.side-inspector-subtitle {
  margin: 4px 0 0;
  font-size: 0.75rem;
  color: var(--text-secondary);
  line-height: 1.5;
}
.side-inspector-close {
  flex: none;
  margin: -4px -4px 0 0;
}
.side-inspector-dock {
  flex: none;
  margin: -4px 0 0 auto;
}
.side-inspector-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 14px;
}
.side-inspector-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 14px;
  border-top: 1px solid var(--border-light);
  background: var(--el-fill-color-lighter);
}
</style>
