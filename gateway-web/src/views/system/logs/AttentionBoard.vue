<template>
  <div class="attention-board">
    <AttentionPanel :signals="signals" />
    <div class="attention-board-actions">
      <el-button size="small" :loading="refreshing" @click="onRefresh">
        <el-icon><Refresh /></el-icon> 重新检查
      </el-button>
      <span class="attention-board-hint">
        异常判定由网关后端统一给出；处置入口随条目直达对应页面。
      </span>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 当前异常：告警收敛后的唯一异常清单入口。
 *
 * 原「运行总览 › 需要关注」面板整体迁到「系统 › 日志与审计」的第一个分段：
 * 异常、实时日志、配置审计同属「出了事从哪看」这条动线，放在一起可少一次跨页跳转。
 * 总览只保留一张跳转卡，不再重复渲染清单。
 *
 * 判定与展示逻辑完全复用 components/overview/AttentionPanel 与
 * composables/dashboard/useHealthSignals，本文件只负责取数与手动刷新。
 */
import { ref } from 'vue'
import { Refresh } from '@element-plus/icons-vue'
import AttentionPanel from '@/components/overview/AttentionPanel.vue'
import { useAttentionSignals } from '@/composables/dashboard/useAttentionSignals'

const { signals, refresh } = useAttentionSignals()
const refreshing = ref(false)

async function onRefresh(): Promise<void> {
  if (refreshing.value) return
  refreshing.value = true
  try {
    await refresh()
  } finally {
    refreshing.value = false
  }
}
</script>

<style scoped>
.attention-board-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: var(--spacing-card-gap);
}
.attention-board-hint {
  font-size: 0.75rem;
  color: var(--text-secondary);
}
</style>
