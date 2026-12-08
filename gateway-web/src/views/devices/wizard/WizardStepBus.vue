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
            :label="busOptionLabel(b)"
            :value="b.port_name"
          />
        </el-select>
        <div v-if="!canCreateBus" class="field-hint">
          当前凭证没有总线配置权限，只能选用管理员已建好的总线；若无可用总线，请联系管理员新增。
        </div>
        <div v-else class="field-hint">还没有可用总线，用下面几项新建一条（超时与重试按工业默认值补齐）。</div>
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

    <!-- 就地精调：选中总线后全部参数都在本页改（超时 / 重试 / 帧格式 / 对端地址 / 协议变体 /
         采集调优），不必再跳到「运行参数 › 总线」；那一页已改只读展示并指回这里。 -->
    <div v-if="selectedBus" class="bus-tuning">
      <div class="tuning-head">
        <strong>总线参数</strong>
        <span class="field-hint">保存后立即写入网关并热重载，作用于整条总线上的所有设备</span>
      </div>
      <el-form label-width="104px" class="tuning-form">
        <!-- G2：协议切换收敛到本页（唯一可写入口）。切换是破坏性改动（清空变体 / 对端地址 /
             OPC UA 认证并重建采集器），因此与参数就地保存同页完成，不再跳「运行参数 › 总线」。 -->
        <el-form-item label="协议">
          <ProtocolSelector
            :model-value="selectedBus.protocol"
            :disabled="!canCreateBus || !!savingBusParams"
            @update:model-value="(v: string) => emit('change-protocol', v)"
          />
          <div class="field-hint">
            切换协议会清空协议变体、对端地址与 OPC UA 认证，并立即热重载重建采集器（在采设备短暂中断）
          </div>
        </el-form-item>
        <el-form-item label="超时(ms)">
          <el-input-number
            :model-value="draft.timeout_ms"
            :min="100"
            :step="100"
            :disabled="!canCreateBus"
            size="small"
            controls-position="right"
            @update:model-value="(v: number | undefined) => (draft.timeout_ms = v ?? draft.timeout_ms)"
          />
        </el-form-item>
        <el-form-item label="重试次数">
          <el-input-number
            :model-value="draft.retry_count ?? 2"
            :min="0"
            :max="10"
            :disabled="!canCreateBus"
            size="small"
            controls-position="right"
            @update:model-value="(v: number | undefined) => (draft.retry_count = v ?? 2)"
          />
        </el-form-item>
        <el-form-item label="重试间隔(ms)">
          <el-input-number
            :model-value="draft.retry_delay_ms"
            :min="50"
            :step="50"
            :disabled="!canCreateBus"
            size="small"
            controls-position="right"
            @update:model-value="(v: number | undefined) => (draft.retry_delay_ms = v ?? draft.retry_delay_ms)"
          />
        </el-form-item>
        <!-- 其余参数与「运行参数 › 总线」共用同一份字段实现；本页可写，那一页只读 -->
        <BusParamFields :bus="draft" :readonly="!canCreateBus" @update:bus="applyPatch" />
      </el-form>
      <div class="tuning-actions">
        <el-button
          v-if="canCreateBus"
          type="primary"
          size="small"
          :loading="savingBusParams"
          :disabled="!dirty"
          @click="emit('save-bus-params', patch)"
        >保存总线参数</el-button>
        <span v-else class="field-hint">
          当前凭证没有总线配置权限，总线参数只读；需要调整请联系管理员。
        </span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 部署向导 · 第 1 步：配置通信总线。
 *
 * 已有总线直接下拉选择；没有可用总线时用「串口端口 / 波特率 / 帧格式 / 协议」就地建一条。
 * 新建表单由 QuickBusForm 统一渲染（与设备表单、设备发现向导同一份 UI 与校验）。
 *
 * 选中总线后本页是**总线参数与协议的唯一可写入口**：超时 / 重试 / 重试间隔加上 `BusParamFields`
 * 的全部字段（帧格式、对端地址、协议变体、OPC UA 认证、IEC104 公共地址长度、TCP 并发、
 * 通道容量、RS485 方向引脚、重连退避）都在这里就地改，保存即落盘并热重载；协议也在本页切换
 * （第二轮 G2），切换会清空变体 / 对端地址 / OPC UA 认证并重建采集器。
 * 「运行参数 › 总线」与「运行参数 › 通信参数」都已改只读展示并给深链指回本页，
 * 不再造第二处可写入口（两处可写会让现场误判是否已保存，且草稿会覆盖本页的立即写入）。
 *
 * Props:
 *   - buses:      网关现有总线列表（只读渲染下拉项）
 *   - busPick:    当前选中的总线端口名（v-model，选中结果由主组件用于后续步骤）
 *   - showNewBus: 是否展开「新建总线」表单（v-model）
 *   - newBus:     新建总线的表单值（v-model，字段改动以局部补丁上抛后合并）
 *   - addingBus:  新建总线请求进行中（按钮 loading）
 *   - savingBusParams: 保存总线参数 / 切换协议请求进行中（按钮 loading）
 *
 * Emits:
 *   - add-bus:    点击「新增并选中」，由主组件调用真实接口写入配置
 *   - save-bus-params: 点击「保存总线参数」，上抛**改动过的字段**，由主组件写入当前总线
 *   - change-protocol: 选择了新协议，由主组件确认影响范围后写入（不在本页改草稿）
 *
 * 典型应用场景：部署向导的第 1 步，只负责渲染与局部交互，不直接发请求。
 */
import { computed, ref, watch } from 'vue'
import QuickBusForm from '@/components/industrial/QuickBusForm.vue'
import BusParamFields from '@/components/industrial/BusParamFields.vue'
import ProtocolSelector from '@/components/industrial/ProtocolSelector.vue'
import { busFrameText, type BusParamsPatch, type QuickBusInput } from '@/composables/devices/useDevices/options'
import { defaultBusReconnectBackoff } from '@/utils/config/configDefaults'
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
  'save-bus-params': [BusParamsPatch]
  /** 切换协议：由主组件确认影响范围后写入（副作用规则见 busProtocolChangePatch） */
  'change-protocol': [next: string]
}>()

/** 当前选中的总线对象 */
const selectedBus = computed(() => props.buses.find((b) => b.port_name === busPick.value))

/** 下拉项文案：串行总线带上帧格式（如 8N1），只看波特率认不出仪表实际帧格式 */
function busOptionLabel(bus: BusConfig): string {
  const frame = busFrameText(bus)
  return `${bus.port_name} · ${bus.protocol} · ${bus.baud_rate}${frame ? ` · ${frame}` : ''}`
}

/** 参与比对的参数字段：只有这些字段的改动会被保存（总线名称不在本页改；协议走 change-protocol 事件单独写入） */
const PARAM_KEYS = [
  'timeout_ms',
  'retry_count',
  'retry_delay_ms',
  'baud_rate',
  'parity',
  'data_bits',
  'stop_bits',
  'tcp_addr',
  'variant',
  'asdu_addr_len',
  'tcp_concurrent',
  'channel_capacity',
  'de_pin',
  'opcua',
  'reconnect_backoff',
] as const

/** 占位总线：渲染由 selectedBus 门控，未选中总线时不会被读到 */
function emptyBus(): BusConfig {
  return {
    port_name: '',
    baud_rate: 9600,
    parity: 'none',
    data_bits: 8,
    stop_bits: 1,
    timeout_ms: 0,
    protocol: '',
    retry_count: 0,
    retry_delay_ms: 0,
    de_pin: null,
    modbus_mode: 'rtu',
    dlt645_version: '2007',
    variant: null,
    tcp_addr: null,
    opcua: null,
    tcp_concurrent: null,
    channel_capacity: 128,
    asdu_addr_len: null,
    reconnect_backoff: defaultBusReconnectBackoff(),
  }
}

/** 深一层拷贝：认证块与退避档位是对象，浅拷贝会让草稿与基线共享引用 */
function cloneBus(bus: BusConfig): BusConfig {
  return {
    ...bus,
    opcua: bus.opcua ? { ...bus.opcua } : null,
    reconnect_backoff: bus.reconnect_backoff
      ? { ...bus.reconnect_backoff, seconds: [...bus.reconnect_backoff.seconds] }
      : bus.reconnect_backoff,
  }
}

/** 后端真实值（比对基线）：retry_count 为 null 时按默认 2 展示，避免一进来就判脏 */
const baseline = ref<BusConfig>(emptyBus())
/** 就地编辑草稿：切换总线或列表刷新后回到后端真实值，不保留上一条总线的输入 */
const draft = ref<BusConfig>(emptyBus())

watch(selectedBus, (bus) => {
  const next = bus ? cloneBus({ ...bus, retry_count: bus.retry_count ?? 2 }) : emptyBus()
  baseline.value = cloneBus(next)
  draft.value = cloneBus(next)
}, { immediate: true })

/** 改动过的字段：只上抛 diff，不整条覆盖（避免把别的会话刚改的字段一起写回去） */
const patch = computed<BusParamsPatch>(() => {
  const out: Record<string, unknown> = {}
  for (const key of PARAM_KEYS) {
    if (JSON.stringify(draft.value[key] ?? null) !== JSON.stringify(baseline.value[key] ?? null)) {
      out[key] = draft.value[key]
    }
  }
  return out as BusParamsPatch
})

const dirty = computed(() => Object.keys(patch.value).length > 0)

/** 字段组件的局部补丁并入草稿（只读态不会上抛，所以无权限时草稿不会被改） */
function applyPatch(next: Partial<BusConfig>): void {
  Object.assign(draft.value, next)
}

/** 字段改动：就地合并进主组件持有的同一个表单对象（保持既有 v-model 写回语义） */
function onBusPatch(next: Partial<QuickBusInput>) {
  Object.assign(newBus.value, next)
}

/** 展开新建总线表单 */
function openNewBus() {
  showNewBus.value = true
}

/** 收起新建总线表单 */
function closeNewBus() {
  showNewBus.value = false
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
