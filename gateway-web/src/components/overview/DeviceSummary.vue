<template>
  <el-card shadow="never" class="section-card">
    <template #header>
      <SectionHeader title="设备概览" icon="Cpu">
        <template #extra>
          <el-tag type="info" effect="plain" round size="small" class="count-badge">
            {{ deviceList.length }} 台
          </el-tag>
        </template>
      </SectionHeader>
    </template>
    <div v-if="deviceList.length === 0" class="empty-devices">
      <empty-state description="暂无设备，请先到设备管理中新增" :image-size="80" />
    </div>
    <div v-else class="device-grid">
      <div
        v-for="d in deviceList"
        :key="d.id"
        class="device-card"
        role="button"
        tabindex="0"
        @click="emit('device-click', d)"
        @keydown.enter.prevent="emit('device-click', d)"
        @keydown.space.prevent="emit('device-click', d)"
      >
        <div class="device-card-header">
          <div class="device-title">
            <span
              class="device-status-dot"
              :class="onlineStateOf(d)"
              role="img"
              :aria-label="onlineLabelOf(d)"
              :title="onlineLabelOf(d)"
            ></span>
            <span class="device-name" :title="d.name">{{ d.name }}</span>
          </div>
          <el-tag :type="protocolType(d.protocol)" size="small" effect="dark" round>{{ protocolLabel[d.protocol] || d.protocol }}</el-tag>
        </div>
        <div class="device-info">
          <div class="info-row">
            <el-icon><Connection /></el-icon>
            <span class="info-label">总线</span>
            <span class="info-value">{{ d.bus }}</span>
          </div>
          <div class="info-row">
            <el-icon><Location /></el-icon>
            <span class="info-label">地址</span>
            <span class="info-value">{{ d.address }}</span>
          </div>
          <div class="info-row" v-if="d.template">
            <el-icon><Collection /></el-icon>
            <span class="info-label">模板</span>
            <span class="info-value ellipsis" :title="d.template">{{ d.template }}</span>
          </div>
        </div>
      </div>
    </div>
  </el-card>
</template>

<script setup lang="ts">
import { Connection, Location, Collection } from '@element-plus/icons-vue'
import type { DeviceConfig } from '@/api/types'
import { protocolLabel, protocolType } from '@/composables/devices/protocolMeta'

/** 在线态三值：配置里没有运行态字段，取不到设备指标时必须显式表达「未知」 */
type OnlineState = 'online' | 'offline' | 'unknown'

const ONLINE_LABEL: Record<OnlineState, string> = {
  online: '在线',
  offline: '离线',
  unknown: '未知（暂无采集数据）',
}

const props = defineProps<{
  deviceList: DeviceConfig[]
  /** 设备 id -> 是否在线；缺省表示该设备还没有采集数据 */
  onlineState?: Record<string, boolean>
}>()
const emit = defineEmits<{ 'device-click': [d: DeviceConfig] }>()

function onlineStateOf(d: DeviceConfig): OnlineState {
  const online = props.onlineState?.[d.id]
  if (online === undefined) return 'unknown'
  return online ? 'online' : 'offline'
}

function onlineLabelOf(d: DeviceConfig): string {
  return ONLINE_LABEL[onlineStateOf(d)]
}
</script>
