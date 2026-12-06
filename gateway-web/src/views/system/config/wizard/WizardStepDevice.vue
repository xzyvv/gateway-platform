<template>
  <div>
    <el-descriptions :column="3" border size="small" class="info-line">
      <el-descriptions-item label="总线">{{ effectiveBusName }}</el-descriptions-item>
      <el-descriptions-item label="协议">{{ effectiveProtocol }}</el-descriptions-item>
      <el-descriptions-item label="波特率">{{ effectiveBaudRate }}</el-descriptions-item>
    </el-descriptions>

    <el-alert
      v-if="!canCreateDevice && deviceForm.source !== 'existing'"
      type="warning"
      :closable="false"
      show-icon
      class="permission-tip"
      title="当前凭证没有设备写权限，不能新建设备"
      description="可切换到「选择已有设备」继续配置点位；或联系管理员授予 devices:write。"
    />

    <el-radio-group v-model="deviceSource" class="source-switch" aria-label="设备来源">
      <el-radio-button value="create" :disabled="!canCreateDevice">新建设备</el-radio-button>
      <el-radio-button value="existing">选择已有设备</el-radio-button>
    </el-radio-group>

    <el-form v-if="deviceForm.source === 'existing'" label-width="104px" style="max-width: 620px">
      <el-form-item label="已有设备" required>
        <el-select
          :model-value="deviceForm.existingId"
          placeholder="搜索并选择网关中的已有设备"
          filterable
          style="width: 100%"
          @update:model-value="onChooseExisting"
        >
          <el-option
            v-for="device in busDevices"
            :key="device.id"
            :label="`${device.name}（${device.id} / ${device.bus} / ${device.protocol} / 地址 ${device.address}）`"
            :value="device.id"
          />
        </el-select>
        <div v-if="!busDevices.length" class="field-hint">
          网关中还没有已加载的设备，可切换「新建设备」或到设备清单确认配置。
        </div>
        <div v-else class="field-hint">可跨总线选择；选择后直接加载该设备现有点位，后续地址与协议跟随设备。</div>
      </el-form-item>
    </el-form>

    <el-form v-else label-width="104px" style="max-width: 560px">
      <el-form-item label="设备名称" required>
        <el-input v-model="deviceForm.name" placeholder="如：1 号电表" maxlength="40" />
      </el-form-item>
      <el-form-item :label="isModbus ? '从站地址' : '设备地址'" required>
        <el-input-number
          v-if="isModbus"
          v-model="deviceForm.slaveId"
          :min="1"
          :max="247"
          controls-position="right"
        />
        <el-input
          v-else
          v-model="deviceForm.address"
          placeholder="如 DLT645 表号 / CJT188 通信地址"
          maxlength="64"
          style="max-width: 280px"
        />
        <div class="field-hint">
          {{ isModbus ? 'Modbus 从站地址 1~247，按设备铭牌或拨码填写。' : '填写设备铭牌上的表号/通信地址；点位数据标识在下一步填写。' }}
        </div>
      </el-form-item>
      <el-form-item label="设备模板" required>
        <el-select v-model="deviceForm.template" placeholder="选择设备模板（必选）" style="width: 100%">
          <el-option
            v-for="t in templates"
            :key="t.name"
            :label="`${t.name}（${t.points?.length ?? 0} 个点位）`"
            :value="t.name"
          />
        </el-select>
        <div class="field-hint">网关要求每台设备绑定模板，模板决定它能读哪些点位。</div>
        <el-button
          v-if="canCreateTemplate"
          link
          type="primary"
          size="small"
          @click="emit('open-new-template')"
        >
          没有合适的？新建模板
        </el-button>
        <div v-else class="field-hint">没有合适模板时，请联系管理员在「设备模板」中新建。</div>
      </el-form-item>
    </el-form>
  </div>
</template>

<script setup lang="ts">
/**
 * 部署向导 · 第 2 步：新建设备或选择已有设备。
 * 已有设备模式只读选择，不要求 devices:write；后续点位仍按 points:write 控制。
 */
import { computed } from 'vue'
import type { BusConfig, DeviceConfig } from '@/api/types'
import type { DeviceTemplate } from '@/api/acquisition/templates'
import type { DeviceFormModel } from './types'

const props = defineProps<{
  selectedBus: BusConfig | undefined
  templates: DeviceTemplate[]
  devices?: DeviceConfig[]
  canCreateDevice: boolean
  canCreateTemplate: boolean
}>()

const deviceForm = defineModel<DeviceFormModel>('deviceForm', { required: true })

const emit = defineEmits<{
  'open-new-template': []
  'choose-existing': [device: DeviceConfig]
}>()

const busDevices = computed(() => [...(props.devices ?? [])].sort((a, b) => {
  const aCurrent = a.bus === props.selectedBus?.port_name ? 0 : 1
  const bCurrent = b.bus === props.selectedBus?.port_name ? 0 : 1
  return aCurrent - bCurrent || a.name.localeCompare(b.name)
}))
const selectedExisting = computed(() =>
  (props.devices ?? []).find((device) => device.id === deviceForm.value.existingId),
)
const effectiveBusName = computed(() =>
  deviceForm.value.source === 'existing' ? selectedExisting.value?.bus ?? '—' : props.selectedBus?.port_name,
)
const effectiveProtocol = computed(() =>
  deviceForm.value.source === 'existing' ? selectedExisting.value?.protocol ?? '—' : props.selectedBus?.protocol,
)
const effectiveBaudRate = computed(() =>
  deviceForm.value.source === 'existing' && selectedExisting.value?.bus !== props.selectedBus?.port_name
    ? '以该总线配置为准'
    : props.selectedBus?.baud_rate,
)

const isModbus = computed(() => (props.selectedBus?.protocol ?? '').toLowerCase().startsWith('modbus'))

const deviceSource = computed({
  get: () => deviceForm.value.source ?? 'create',
  set: (source: 'create' | 'existing') => {
    deviceForm.value.source = source
    if (source === 'existing' && !deviceForm.value.existingId && busDevices.value[0]) {
      onChooseExisting(busDevices.value[0].id)
    }
  },
})

function onChooseExisting(id: string): void {
  const device = (props.devices ?? []).find((item) => item.id === id)
  if (!device) return
  deviceForm.value.source = 'existing'
  deviceForm.value.existingId = id
  emit('choose-existing', device)
}
</script>

<style scoped>
.info-line { margin-bottom: 16px; }
.permission-tip { margin-bottom: 16px; }
.source-switch { margin-bottom: 18px; }
.field-hint { font-size: 0.75rem; color: var(--text-secondary); line-height: 1.5; margin-top: 2px; }
</style>
