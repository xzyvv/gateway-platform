<template>
  <div class="bus-params">
    <!-- 串行协议才有波特率与帧格式；网络类协议这些字段无意义，不渲染 -->
    <template v-if="isSerial">
      <el-form-item label="波特率">
        <BaudrateSelect
          :model-value="bus.baud_rate"
          :disabled="readonly"
          @update:model-value="(v: number | string | null) => patch({ baud_rate: Number(v) || bus.baud_rate })"
        />
      </el-form-item>
      <el-form-item label="校验位">
        <ParitySelect
          :model-value="bus.parity"
          :disabled="readonly"
          @update:model-value="(v: string | null) => patch({ parity: v || 'none' })"
        />
      </el-form-item>
      <el-form-item label="数据位">
        <DataBitsSelect
          :model-value="bus.data_bits"
          :disabled="readonly"
          @update:model-value="(v: number | null) => patch({ data_bits: Number(v) || bus.data_bits })"
        />
      </el-form-item>
      <el-form-item label="停止位">
        <StopBitsSelect
          :model-value="bus.stop_bits"
          :disabled="readonly"
          @update:model-value="(v: number | null) => patch({ stop_bits: Number(v) || bus.stop_bits })"
        />
      </el-form-item>
    </template>

    <!-- 网络类协议填对端地址；Modbus 留空走串口，填写后走 Modbus TCP -->
    <el-form-item v-if="showEndpoint" label="对端地址">
      <el-input
        :model-value="bus.tcp_addr ?? ''"
        :disabled="readonly"
        clearable
        :placeholder="protocolEndpointPlaceholder(bus.protocol)"
        @update:model-value="(v: string) => patch({ tcp_addr: v.trim() || null })"
      />
      <div class="field-hint">{{ endpointHint(bus.protocol) }}</div>
    </el-form-item>

    <el-form-item v-if="variants.length > 0" label="协议变体">
      <el-select
        :model-value="bus.variant ?? ''"
        :disabled="readonly"
        placeholder="默认"
        clearable
        aria-label="协议变体"
        @update:model-value="(v: string) => patch({ variant: v || null })"
      >
        <el-option v-for="v in variants" :key="v.value" :label="v.label" :value="v.value" />
      </el-select>
    </el-form-item>

    <!-- OPC UA Client 认证：不配置（opcua 为 null）即匿名 + 明文，存量配置行为不变 -->
    <div v-if="bus.protocol === 'opcua'" class="bus-opcua">
      <div class="bus-opcua-title">OPC UA 认证（不配置即匿名只读）</div>
      <el-form-item label="认证方式">
        <el-select
          :model-value="auth.auth"
          :disabled="readonly"
          aria-label="OPC UA 认证方式"
          @update:model-value="(v: string) => patchOpcua({ auth: v })"
        >
          <el-option label="匿名（默认）" value="anonymous" />
          <el-option label="用户名 / 密码" value="username" />
          <el-option label="X.509 证书" value="certificate" />
        </el-select>
      </el-form-item>
      <template v-if="auth.auth === 'username'">
        <el-form-item label="用户名">
          <el-input
            :model-value="auth.username ?? ''"
            :disabled="readonly"
            placeholder="Server 分配的用户名"
            @update:model-value="(v: string) => patchOpcua({ username: v === '' ? null : v })"
          />
        </el-form-item>
        <el-form-item label="密码">
          <el-input
            type="password"
            show-password
            :model-value="auth.password ?? ''"
            :disabled="readonly"
            placeholder="支持 enc: 密文"
            @update:model-value="(v: string) => patchOpcua({ password: v === '' ? null : v })"
          />
        </el-form-item>
      </template>
      <el-form-item label="安全策略">
        <el-select
          :model-value="auth.security_policy"
          :disabled="readonly"
          aria-label="OPC UA 安全策略"
          @update:model-value="(v: string) => setPolicy(v)"
        >
          <el-option label="None（明文，默认）" value="none" />
          <el-option label="Basic256Sha256" value="basic256sha256" />
        </el-select>
      </el-form-item>
      <el-form-item label="安全模式">
        <el-select
          :model-value="auth.security_mode"
          :disabled="readonly"
          aria-label="OPC UA 安全模式"
          @update:model-value="(v: string) => setMode(v)"
        >
          <el-option label="None（默认）" value="none" />
          <el-option label="Sign（仅签名）" value="sign" />
          <el-option label="Sign & Encrypt（签名+加密）" value="sign_and_encrypt" />
        </el-select>
      </el-form-item>
      <template v-if="needsCert">
        <el-form-item label="客户端证书">
          <el-input
            :model-value="auth.client_cert_path ?? ''"
            :disabled="readonly"
            placeholder="/etc/gateway/opcua/client.crt"
            @update:model-value="(v: string) => patchOpcua({ client_cert_path: v === '' ? null : v })"
          />
        </el-form-item>
        <el-form-item label="客户端私钥">
          <el-input
            :model-value="auth.client_key_path ?? ''"
            :disabled="readonly"
            placeholder="/etc/gateway/opcua/client.key"
            @update:model-value="(v: string) => patchOpcua({ client_key_path: v === '' ? null : v })"
          />
        </el-form-item>
      </template>
      <el-form-item label="信任服务器证书">
        <el-switch
          :model-value="auth.trust_server_certs"
          :disabled="readonly"
          @update:model-value="(v: boolean) => patchOpcua({ trust_server_certs: v })"
        />
        <div class="field-hint">默认自动信任；生产环境建议关闭并预置 Server 证书。</div>
      </el-form-item>
    </div>

    <!-- IEC104 公共地址（CA）仅支持 1 / 2 字节，留空按 2 字节 -->
    <el-form-item v-if="bus.protocol === 'iec104'" label="公共地址长度">
      <el-select
        :model-value="bus.asdu_addr_len ?? undefined"
        :disabled="readonly"
        placeholder="默认 2 字节"
        clearable
        aria-label="公共地址长度"
        @update:model-value="(v: number | undefined) => patch({ asdu_addr_len: v ?? null })"
      >
        <el-option label="2 字节（默认）" :value="2" />
        <el-option label="1 字节" :value="1" />
      </el-select>
    </el-form-item>

    <!-- 填了对端地址才有多事务并发可言，串口总线恒为 1 -->
    <el-form-item v-if="bus.tcp_addr" label="TCP 并发">
      <PresetNumberSelect
        :model-value="tcpConcurrentOf"
        :options="TCP_CONCURRENT_PRESETS"
        :min="1"
        :max="1024"
        :disabled="readonly"
        aria-label="TCP 并发数"
        @update:model-value="(v: number) => patch({ tcp_concurrent: v })"
      />
      <div class="field-hint">单连接同时在途请求数，默认 8</div>
    </el-form-item>

    <!-- 采集调优：吞吐/硬件相关，默认值适配多数现场，折叠起来避免误改 -->
    <el-collapse class="bus-advanced">
      <el-collapse-item name="advanced">
        <template #title>
          <span class="advanced-name">高级（采集调优）</span>
        </template>
        <el-form-item label="通道容量">
          <PresetNumberSelect
            :model-value="bus.channel_capacity"
            :options="CHANNEL_CAPACITY_PRESETS"
            :min="1"
            :max="4096"
            :disabled="readonly"
            aria-label="通道容量"
            @update:model-value="(v: number) => patch({ channel_capacity: v })"
          />
          <div class="field-hint">
            单总线在途采集事件的缓冲深度（默认 128）；高频 TCP 总线可调大，改完保存即重建该总线。
          </div>
        </el-form-item>
        <el-form-item label="RS485 方向引脚">
          <el-input-number
            :model-value="bus.de_pin ?? undefined"
            :disabled="readonly"
            :min="0"
            :max="1024"
            placeholder="留空=内核自动方向"
            controls-position="right"
            style="width: 100%"
            aria-label="RS485 方向引脚"
            @update:model-value="(v: number | undefined) => patch({ de_pin: v ?? null })"
          />
          <div class="field-hint">
            仅串口总线有效；填 GPIO 编号（如 17）由程序控制 DE/RE 收发方向，留空沿用内核自动方向。
          </div>
        </el-form-item>
        <el-form-item label="重连退避">
          <div class="backoff-field">
            <el-select
              :model-value="backoffPreset"
              :disabled="readonly"
              style="width: 100%"
              aria-label="重连退避预设"
              @update:model-value="(v: BackoffPreset) => setBackoff(v)"
            >
              <el-option
                v-for="opt in BACKOFF_OPTIONS"
                :key="opt.value"
                :value="opt.value"
                :label="opt.label"
              />
            </el-select>
            <div class="field-hint">当前：{{ backoffText }}</div>
          </div>
        </el-form-item>
      </el-collapse-item>
    </el-collapse>
  </div>
</template>

<script setup lang="ts">
/**
 * 一条已有总线的全部「参数」字段（不含总线名称、协议与删除）。
 *
 * 两个宿主共用同一份字段与联动规则，避免各写一套：
 *  - 接入工作台（唯一可写入口）：就地改完点保存 → 立即落盘并热重载；
 *  - 运行参数 › 总线：只读展示同一批字段，并给「前往快速接入」深链。
 *
 * 组件不直接改模型：改动以局部补丁 `update:bus` 上抛，由宿主合并进自己的草稿或总线对象。
 * 只读态（`readonly`）下一律不上抛——配置页不得写回宿主草稿，否则会与工作台的立即写入互相覆盖。
 */
import { computed } from 'vue'
import BaudrateSelect from '@/components/industrial/BaudrateSelect.vue'
import ParitySelect from '@/components/industrial/ParitySelect.vue'
import DataBitsSelect from '@/components/industrial/DataBitsSelect.vue'
import StopBitsSelect from '@/components/industrial/StopBitsSelect.vue'
import PresetNumberSelect from '@/components/industrial/PresetNumberSelect.vue'
import {
  protocolEndpointPlaceholder,
  protocolTransportOf,
  protocolVariantsOf,
} from '@/composables/devices/protocolMeta'
import { defaultBusReconnectBackoff } from '@/utils/config/configDefaults'
import {
  BACKOFF_OPTIONS,
  applyPreset,
  presetOf,
  type BackoffPreset,
} from '@/utils/config/backoffPresets'
import type { BusConfig, OpcUaClientConfig } from '@/api/types'

const props = defineProps<{
  bus: BusConfig
  /** 只读展示：可写入口唯一在接入工作台，只读态不得上抛任何改动 */
  readonly?: boolean
}>()

const emit = defineEmits<{
  'update:bus': [patch: Partial<BusConfig>]
}>()

/** 统一上抛口：只读态直接吞掉，配置页因此不会写回宿主草稿 */
function patch(next: Partial<BusConfig>): void {
  if (props.readonly) return
  emit('update:bus', next)
}

const isSerial = computed(() => protocolTransportOf(props.bus.protocol) === 'serial')

/**
 * 对端地址输入是否展示。
 *
 * - 网络协议（transport = tcp）必填，否则采集器没有连接目标；
 * - Modbus 是串行协议，但填写 `tcp_addr` 后走 Modbus TCP，故也展示，留空即走串口。
 */
const showEndpoint = computed(
  () => protocolTransportOf(props.bus.protocol) === 'tcp' || props.bus.protocol === 'modbus',
)

const variants = computed(() => protocolVariantsOf(props.bus.protocol))

const endpointHint = (protocol: string) =>
  protocol === 'modbus'
    ? '留空走串口 Modbus RTU / ASCII；填写后走 Modbus TCP'
    : protocol === 'bacnet_mstp'
      ? '主站参数，纯串行总线可留空'
      : '网络协议必填，如未填写该总线无法建立连接'

/** 常用 TCP 并发档位（默认 8）：单连接在途请求数 */
const TCP_CONCURRENT_PRESETS = [1, 2, 4, 8, 16, 32, 64]
/** 常用通道容量档位（默认 128） */
const CHANNEL_CAPACITY_PRESETS = [32, 64, 128, 256, 512, 1024, 2048]

/** `tcp_concurrent` 为 null 表示走后端默认 8；下拉展示该默认值，用户改动后才显式写入 */
const tcpConcurrentOf = computed(() => props.bus.tcp_concurrent ?? 8)

/** 与后端 OpcUaClientConfig::default() 对齐：匿名 + 明文 + 自动信任服务器证书。 */
const OPCUA_DEFAULTS: OpcUaClientConfig = {
  auth: 'anonymous',
  username: null,
  password: null,
  security_policy: 'none',
  security_mode: 'none',
  client_cert_path: null,
  client_key_path: null,
  trust_server_certs: true,
}

/** 读取认证块：未配置时返回默认值，不在渲染期写回模型（避免副作用）。 */
const auth = computed<OpcUaClientConfig>(() => props.bus.opcua ?? OPCUA_DEFAULTS)

/** 局部更新认证块：首次修改时才把 bus.opcua 物化出来。 */
function patchOpcua(next: Partial<OpcUaClientConfig>): void {
  patch({ opcua: { ...auth.value, ...next } })
}

/** 策略与模式互为约束：none 策略只能配 none 模式；切到非 none 策略时自动升级为签名加密，
 *  避免用户保存时才被后端校验拦下。 */
function setPolicy(policy: string): void {
  const current = auth.value.security_mode
  patchOpcua({
    security_policy: policy,
    security_mode: policy === 'none' ? 'none' : current === 'none' ? 'sign_and_encrypt' : current,
  })
}

/** 选择签名/加密模式时，策略不能停留在 none，自动升级为 Basic256Sha256。 */
function setMode(mode: string): void {
  const policy = auth.value.security_policy
  patchOpcua({
    security_mode: mode,
    security_policy: mode === 'none' || policy !== 'none' ? policy : 'basic256sha256',
  })
}

/** 需要证书/私钥：X.509 认证，或非 none 的安全策略。 */
const needsCert = computed(
  () => auth.value.auth === 'certificate' || auth.value.security_policy !== 'none',
)

// DD-10：缺字段时用**后端** BusConfig 默认退避兜底，而不是 MQTT 的标准档
// （2/4/8/16/32/60 + 40%）；两套默认值不同，旧兜底会把实际运行参数显示错。
const backoff = computed(() => props.bus.reconnect_backoff ?? defaultBusReconnectBackoff())

/** 反查总线当前退避档位（不在预设内则为「自定义」展示态） */
const backoffPreset = computed<BackoffPreset>(() => presetOf(backoff.value))

/** 当前退避的可读描述；旧配置可能没有该字段，回落后端总线默认档 */
const backoffText = computed(
  () => `${backoff.value.seconds.join(' / ')} 秒，抖动 ${Math.round(backoff.value.jitter_ratio * 100)}%`,
)

/** 选中预设时改写退避参数；「自定义」不改写，保护现场手调的档位 */
function setBackoff(preset: BackoffPreset): void {
  const next = applyPreset(preset)
  if (!next) return
  patch({ reconnect_backoff: next })
}
</script>

<style scoped>
.bus-opcua-title {
  margin: 4px 0 8px;
  font-size: 0.75rem;
  color: var(--text-secondary);
}
.field-hint {
  font-size: 0.75rem;
  color: var(--text-secondary);
  line-height: 1.5;
  margin-top: 2px;
}
.bus-advanced {
  margin: 4px 0 8px;
}
.bus-advanced :deep(.el-collapse-item__header) {
  padding-left: 0;
}
.bus-advanced :deep(.el-collapse-item__wrap) {
  padding-left: 0;
  padding-right: 0;
}
.advanced-name {
  font-weight: 600;
}
.backoff-field {
  width: 100%;
}
</style>
