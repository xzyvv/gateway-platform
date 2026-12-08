<template>
  <div class="quick-bus-form">
    <div v-if="title" class="quick-bus-form__title">{{ title }}</div>
    <div class="quick-bus-form__row">
      <span class="quick-bus-form__label">{{ needsEndpoint ? '总线名称' : '串口端口' }}</span>
      <el-input
        v-if="needsEndpoint"
        :model-value="bus.port_name"
        aria-label="总线名称"
        placeholder="如: iec104_1（仅作总线标识）"
        @update:model-value="(v: string) => emit('update:bus', { port_name: v })"
      />
      <PortSelect
        v-else
        :model-value="bus.port_name"
        @update:model-value="(v: string | null) => emit('update:bus', { port_name: v ?? '' })"
      />
    </div>
    <div v-if="needsEndpoint" class="quick-bus-form__row">
      <span class="quick-bus-form__label">对端地址</span>
      <el-input
        :model-value="bus.tcp_addr ?? ''"
        aria-label="对端地址"
        :placeholder="protocolEndpointPlaceholder(bus.protocol)"
        @update:model-value="(v: string) => emit('update:bus', { tcp_addr: v })"
      />
    </div>
    <div v-else class="quick-bus-form__row">
      <span class="quick-bus-form__label">波特率</span>
      <BaudrateSelect
        :model-value="bus.baud_rate"
        @update:model-value="(v: number | string | null) => emit('update:bus', { baud_rate: Number(v) || 9600 })"
      />
    </div>
    <div v-if="!needsEndpoint" class="quick-bus-form__row">
      <span class="quick-bus-form__label">帧格式</span>
      <div class="quick-bus-form__frame">
        <DataBitsSelect
          :model-value="bus.data_bits ?? 8"
          aria-label="数据位"
          @update:model-value="(v: number | null) => emit('update:bus', { data_bits: Number(v) || 8 })"
        />
        <ParitySelect
          :model-value="bus.parity ?? 'none'"
          aria-label="校验位"
          @update:model-value="(v: string | null) => emit('update:bus', { parity: v || 'none' })"
        />
        <StopBitsSelect
          :model-value="bus.stop_bits ?? 1"
          aria-label="停止位"
          @update:model-value="(v: number | null) => emit('update:bus', { stop_bits: Number(v) || 1 })"
        />
      </div>
    </div>
    <div class="quick-bus-form__row">
      <span class="quick-bus-form__label">协议</span>
      <ProtocolSelector
        :model-value="bus.protocol"
        @update:model-value="(v: string) => emit('update:bus', { protocol: v })"
      />
    </div>
    <div class="quick-bus-form__actions">
      <el-button v-if="canCancel" size="small" @click="emit('cancel')">取消</el-button>
      <el-button type="primary" size="small" :loading="adding" @click="emit('submit')">
        {{ submitText }}
      </el-button>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 就地新建总线的表单（FE-06 唯一 UI）。
 *
 * 只负责渲染与上抛：字段值由宿主持有（`bus` 只读），改动通过 `update:bus` 传回局部补丁，
 * 校验与写入统一在 useQuickBusCreate → appendQuickBus。
 * 网络类协议不填串口参数，改填「总线名称 + 对端地址」；串行协议填「端口 / 波特率 / 帧格式 / 协议」。
 */
import { computed } from 'vue'
import PortSelect from '@/components/industrial/PortSelect.vue'
import BaudrateSelect from '@/components/industrial/BaudrateSelect.vue'
import ParitySelect from '@/components/industrial/ParitySelect.vue'
import DataBitsSelect from '@/components/industrial/DataBitsSelect.vue'
import StopBitsSelect from '@/components/industrial/StopBitsSelect.vue'
import ProtocolSelector from '@/components/industrial/ProtocolSelector.vue'
import { quickBusNeedsEndpoint, type QuickBusInput } from '@/composables/devices/useDevices/options'
import { protocolEndpointPlaceholder } from '@/composables/devices/protocolMeta'

const props = defineProps<{
  bus: QuickBusInput
  adding: boolean
  title?: string
  submitText?: string
  /** 是否显示「取消」（无已有总线时无处可取消） */
  canCancel?: boolean
}>()

const emit = defineEmits<{
  'update:bus': [patch: Partial<QuickBusInput>]
  submit: []
  cancel: []
}>()

const needsEndpoint = computed(() => quickBusNeedsEndpoint(props.bus.protocol))
</script>

<style scoped>
.quick-bus-form__title {
  margin-bottom: 8px;
  font-size: 0.8125rem;
  font-weight: 600;
}
.quick-bus-form__row {
  display: grid;
  grid-template-columns: 72px minmax(0, 1fr);
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.quick-bus-form__label {
  font-size: 0.75rem;
  color: var(--text-secondary);
}
.quick-bus-form__frame {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
.quick-bus-form__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>
