<template>
  <div class="session-bar">
    <div class="session-bar-row">
      <span class="session-bar-label">会话目标</span>
      <BusSelect
        id="session-target-bus"
        v-model="bus"
        :options="busOptions"
        :loading="loading"
        :width="220"
        size="small"
        aria-label="会话目标总线"
      />
      <el-select
        v-if="showDevice"
        v-model="device"
        class="session-device"
        size="small"
        filterable
        clearable
        :loading="loading"
        :disabled="!deviceOptions.length"
        placeholder="选择设备（可选）"
        aria-label="会话目标设备"
      >
        <el-option v-for="d in deviceOptions" :key="d.value" :label="d.label" :value="d.value" />
      </el-select>
      <el-tag v-if="protocol" size="small" effect="plain" type="info">
        {{ protocolLabel[protocol] || protocol }}
      </el-tag>
      <el-tag v-else-if="!loading && !busOptions.length" size="small" effect="plain" type="warning">
        未配置总线
      </el-tag>
    </div>
    <p class="session-bar-hint">
      <template v-if="busOptions.length">
        目标会写进地址栏（bus / device / point），换页或刷新后保持；在任一调试页改选，其余页跟随
      </template>
      <template v-else-if="loading">正在加载总线…</template>
      <template v-else>
        还没有可用总线，请先到
        <router-link to="/system/config?tab=runtime-config">配置管理</router-link>
        添加
      </template>
    </p>
  </div>
</template>

<script setup lang="ts">
/**
 * 会话目标条：总线 + 设备 + 协议 的统一入口。
 *
 * 与旧 ConsoleTargetBar 的区别是把「设备」也纳入同一份会话（useObjectSession），
 * 并把选择写进地址栏；协议由总线配置推导，只做展示。
 * 只关心总线的页可传 :show-device="false"（ConsoleTargetBar 即这种用法）。
 */
import BusSelect from '@/components/industrial/BusSelect.vue'
import { protocolLabel } from '@/composables/devices/protocolMeta'
import { useObjectSession } from '@/composables/acquisition/useObjectSession'

withDefaults(defineProps<{
  /** 是否显示设备选择：所有动作都以总线为单位的页可关掉 */
  showDevice?: boolean
}>(), {
  showDevice: true,
})

// 目标条只承载总线/设备/协议；点位由具体动作页自己同步
const { bus, device, protocol, busOptions, deviceOptions, loading } = useObjectSession({ point: false })
</script>

<style scoped>
/* 紧凑条状容器：只占一行（+ 一行说明），不把内容区首屏往下推 */
.session-bar {
  margin-bottom: 12px;
  padding: 8px 12px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-small);
  background: var(--el-fill-color-lighter);
}
.session-bar-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.session-bar-label {
  font-size: 0.8125rem;
  color: var(--text-secondary);
  white-space: nowrap;
}
.session-device {
  width: 220px;
}
.session-bar-hint {
  margin: 4px 0 0;
  font-size: 0.75rem;
  color: var(--text-secondary);
}
</style>
