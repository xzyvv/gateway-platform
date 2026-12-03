<template>
  <Teleport :to="target ?? 'body'" :disabled="!target">
    <section class="side-inspector" aria-label="详情检查器">
      <header class="side-inspector-head">
        <div class="side-inspector-heading">
          <h3 class="side-inspector-title">{{ title }}</h3>
          <p v-if="subtitle" class="side-inspector-subtitle">{{ subtitle }}</p>
        </div>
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
 * 第三栏（#hub-inspector-target），HubShell 据此展开 380px 列；1280–1600px 时该列
 * 变为右侧抽屉，更窄时页面自行回退到原有弹窗（见 useInspectorMode）。
 *
 * 没有 HubShell（如单元测试直接挂载页面）时退化为在页面内渲染，不报错。
 */
import { ref } from 'vue'
import { Close } from '@element-plus/icons-vue'
import { useInspectorPresence } from '@/composables/core/useInspector'

defineProps<{
  title: string
  subtitle?: string
}>()

const emit = defineEmits<{ close: [] }>()

// 挂载时 HubShell 的容器已在 DOM 中（父级先渲染），同步取到可避免先内联闪一下再传送
const target = ref<HTMLElement | null>(
  typeof document !== 'undefined' ? document.getElementById('hub-inspector-target') : null,
)

useInspectorPresence()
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
