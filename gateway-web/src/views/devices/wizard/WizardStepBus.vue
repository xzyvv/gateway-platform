<template>
  <div>
    <el-form label-width="104px" style="max-width: 560px">
      <el-form-item label="总线">
        <el-select
          v-model="busPick"
          :placeholder="buses.length ? '选择已有总线' : '暂无总线，请先新建'"
          :disabled="!buses.length"
          style="width: 100%"
        >
          <el-option
            v-for="b in buses"
            :key="b.port_name"
            :label="`${b.port_name} · ${b.protocol} · ${b.baud_rate}`"
            :value="b.port_name"
          />
        </el-select>
        <div v-if="!canCreateBus" class="field-hint">
          当前凭证没有总线配置权限，只能选用管理员已建好的总线；若无可用总线，请联系管理员新增。
        </div>
        <div v-else class="field-hint">还没有可用总线，用下面三项新建一条（其余参数按工业默认值补齐）。</div>
      </el-form-item>
    </el-form>

    <!-- 新建表单与校验统一走 QuickBusForm + useQuickBusCreate（FE-06） -->
    <div v-if="showNewBus" class="new-bus">
      <QuickBusForm
        :bus="newBus"
        :adding="addingBus"
        title="新建总线"
        submit-text="新增并选中"
        :can-cancel="buses.length > 0"
        @update:bus="onBusPatch"
        @submit="emit('add-bus')"
        @cancel="closeNewBus"
      />
    </div>
    <div v-else-if="canCreateBus" class="step-actions">
      <el-button plain @click="openNewBus">新增一条总线</el-button>
    </div>

    <!-- 就地精调：建完总线不必跳页就能改超时 / 重试（与「运行参数 › 通信参数」同一组字段） -->
    <div v-if="selectedBus" class="bus-tuning">
      <div class="tuning-head">
        <strong>通信参数</strong>
        <span class="field-hint">超时 / 重试 / 重试间隔作用于整条总线，保存后该总线上所有设备一起生效</span>
      </div>
      <el-form label-width="104px" class="tuning-form">
        <el-form-item label="超时(ms)">
          <el-input-number
            v-model="tuning.timeout_ms"
            :min="100"
            :step="100"
            :disabled="!canCreateBus"
            size="small"
            controls-position="right"
          />
        </el-form-item>
        <el-form-item label="重试次数">
          <el-input-number
            v-model="tuning.retry_count"
            :min="0"
            :max="10"
            :disabled="!canCreateBus"
            size="small"
            controls-position="right"
          />
        </el-form-item>
        <el-form-item label="重试间隔(ms)">
          <el-input-number
            v-model="tuning.retry_delay_ms"
            :min="50"
            :step="50"
            :disabled="!canCreateBus"
            size="small"
            controls-position="right"
          />
        </el-form-item>
      </el-form>
      <div class="field-hint">
        其余参数（校验位 / 数据位 / 停止位 / 对端地址 / 通道容量 / 重连退避）按工业默认值补齐。
      </div>
      <div class="tuning-actions">
        <el-button
          v-if="canCreateBus"
          type="primary"
          size="small"
          :loading="savingBusParams"
          :disabled="!tuningDirty"
          @click="emit('save-bus-params', { ...tuning })"
        >保存通信参数</el-button>
        <el-button size="small" link @click="goBusSection">更多总线参数</el-button>
      </div>
      <div v-if="!canCreateBus" class="field-hint">
        当前凭证没有总线配置权限，通信参数只读；需要调整请联系管理员。
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 部署向导 · 第 1 步：配置通信总线。
 *
 * 已有总线直接下拉选择；没有可用总线时用「串口端口 / 波特率 / 协议」三项就地建一条。
 * 新建表单由 QuickBusForm 统一渲染（与设备表单、设备发现向导同一份 UI 与校验）。
 *
 * 选中总线后就地露出「超时 / 重试次数 / 重试间隔」三项：建完总线不必再跳到
 * 「配置管理 › 运行参数」才能调参（写入的是同一条总线，见 updateBusCommParams）。
 * 其余默认值项不在这里展开，只给一个到「运行参数 › 总线」的直达入口。
 *
 * Props:
 *   - buses:      网关现有总线列表（只读渲染下拉项）
 *   - busPick:    当前选中的总线端口名（v-model，选中结果由主组件用于后续步骤）
 *   - showNewBus: 是否展开「新建总线」表单（v-model）
 *   - newBus:     新建总线的表单值（v-model，字段改动以局部补丁上抛后合并）
 *   - addingBus:  新建总线请求进行中（按钮 loading）
 *   - savingBusParams: 保存通信参数请求进行中（按钮 loading）
 *
 * Emits:
 *   - add-bus:    点击「新增并选中」，由主组件调用真实接口写入配置
 *   - save-bus-params: 点击「保存通信参数」，由主组件写入当前总线
 *
 * 典型应用场景：部署向导的第 1 步，只负责渲染与局部交互，不直接发请求。
 */
import { computed, reactive, watch } from 'vue'
import { useRouter } from 'vue-router'
import QuickBusForm from '@/components/industrial/QuickBusForm.vue'
import { busConfigSectionLink } from '@/router/links'
import type { BusCommParams, QuickBusInput } from '@/composables/devices/useDevices/options'
import type { BusConfig } from '@/api/types'
import type { NewBusForm } from './types'

const props = defineProps<{
  buses: BusConfig[]
  addingBus: boolean
  /** config:write；无权限时隐藏新建入口与保存按钮，但仍可读取/选择已有总线 */
  canCreateBus: boolean
  savingBusParams?: boolean
}>()

/** 当前选中的总线端口名 */
const busPick = defineModel<string>('busPick', { required: true })
/** 是否展开新建总线表单 */
const showNewBus = defineModel<boolean>('showNewBus', { required: true })
/** 新建总线的表单值 */
const newBus = defineModel<NewBusForm>('newBus', { required: true })

const emit = defineEmits<{
  'add-bus': []
  'save-bus-params': [BusCommParams]
}>()

const router = useRouter()

/** 当前选中的总线对象 */
const selectedBus = computed(() => props.buses.find((b) => b.port_name === busPick.value))

/** 就地精调表单：切换总线或列表刷新后回到后端真实值，不保留上一条总线的输入 */
const tuning = reactive<BusCommParams>({ timeout_ms: 0, retry_count: 0, retry_delay_ms: 0 })
watch(selectedBus, (bus) => {
  if (!bus) return
  tuning.timeout_ms = bus.timeout_ms
  tuning.retry_count = bus.retry_count ?? 2
  tuning.retry_delay_ms = bus.retry_delay_ms
}, { immediate: true })

const tuningDirty = computed(() => {
  const bus = selectedBus.value
  if (!bus) return false
  return tuning.timeout_ms !== bus.timeout_ms
    || tuning.retry_count !== (bus.retry_count ?? 2)
    || tuning.retry_delay_ms !== bus.retry_delay_ms
})

/** 字段改动：就地合并进主组件持有的同一个表单对象（保持既有 v-model 写回语义） */
function onBusPatch(patch: Partial<QuickBusInput>) {
  Object.assign(newBus.value, patch)
}

/** 展开新建总线表单 */
function openNewBus() {
  showNewBus.value = true
}

/** 收起新建总线表单 */
function closeNewBus() {
  showNewBus.value = false
}

/** 其余默认值项的精调落点：运行参数 › 总线分节 */
function goBusSection() {
  void router.push(busConfigSectionLink())
}
</script>

<style scoped>
.field-hint { font-size: 0.75rem; color: var(--text-secondary); line-height: 1.5; margin-top: 2px; }
.new-bus { margin-top: 8px; padding-top: 12px; border-top: 1px dashed var(--border-light); }
.step-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--el-border-color-lighter); }
.bus-tuning { margin-top: 16px; padding-top: 12px; border-top: 1px dashed var(--border-light); }
.tuning-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 8px; }
.tuning-form { max-width: 560px; }
.tuning-actions { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
</style>
