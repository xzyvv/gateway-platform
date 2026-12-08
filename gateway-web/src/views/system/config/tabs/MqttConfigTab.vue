<template>
  <el-form v-if="mqtt" :model="mqtt" label-width="140px" class="mqtt-form">
    <!-- 基础连接：日常接入必填，平铺直出 -->
    <el-form-item label="启用 MQTT">
      <el-switch v-model="mqtt.enabled" active-text="启用" inactive-text="禁用" />
    </el-form-item>
    <el-form-item label="Broker 地址">
      <el-input v-model="mqtt.broker" placeholder="mqtt://broker.example.com:1883">
        <template #prefix><el-icon><ChatDotRound /></el-icon></template>
      </el-input>
    </el-form-item>
    <el-form-item label="Topic">
      <el-input v-model="mqtt.topic" placeholder="gateway/data" />
    </el-form-item>
    <el-form-item label="告警 Topic">
      <!-- 告警 Topic 由数据 Topic 派生，只读展示，避免对接方猜测订阅地址 -->
      <div class="derived-topics">
        <el-input :model-value="alarmTopic" readonly placeholder="点位告警/恢复" />
        <el-input :model-value="systemAlarmTopic" readonly placeholder="系统（磁盘）告警" />
        <div class="field-hint">由数据 Topic 派生，不可单独配置</div>
      </div>
    </el-form-item>
    <el-form-item label="QoS 等级">
      <!-- ROI-23：确认链路（PubAck/超时重发/outbox 续传）只支持 QoS1，
           0/2 会被后端配置校验拒绝，因此不再提供其它选项 -->
      <el-select v-model="mqtt.qos" style="width: 100%">
        <el-option :value="1" label="1 - 至少一次（固定）" />
      </el-select>
      <div class="field-hint">固定 QoS1：依赖 broker 确认与离线 outbox 重传</div>
    </el-form-item>
    <el-form-item label="上报周期">
      <!-- max 以「秒」为单位（3600 秒 = 1 小时） -->
      <DurationSelect v-model="mqtt.publish_interval" :max="3600" :units="['s', 'min']" />
    </el-form-item>
    <!-- 上报策略：4 个预设卡片 + 点位级配置引导（细节见 ReportStrategy.vue） -->
    <ReportStrategy v-model="mqtt" />
    <el-form-item label="用户名">
      <el-input v-model="mqtt.username" placeholder="留空=匿名连接" clearable />
    </el-form-item>
    <el-form-item label="密码">
      <el-input v-model="mqtt.password" type="password" show-password placeholder="留空=无密码" clearable />
    </el-form-item>

    <!-- 连通性测试：配完即验，不必再去「上行转发 › 通道转发」测一次。
         必须写清「测的是已生效配置」：本页是草稿，未保存的修改不参与测试，
         否则用户会以为改完 broker 立刻就能测通。 -->
    <el-form-item label="连通性测试">
      <div class="mqtt-test">
        <el-button :loading="testing" @click="runTest">
          <el-icon><Connection /></el-icon> 测试当前生效配置
        </el-button>
        <span v-if="testResult" class="mqtt-test-result" :class="testResult.ok ? 'ok' : 'bad'">
          {{ testResult.message }}
        </span>
      </div>
      <div class="field-hint">
        向网关当前生效的 MQTT 配置真实发一条消息。本页未「保存并应用」的修改不参与测试。
      </div>
    </el-form-item>

    <!-- 高级参数：心跳/ACK/压缩/限速/Payload 模板属于调优项，多数部署用默认值即可，
         默认折叠避免与必填项抢注意力；折叠标题上直接摘要当前值，不展开也能看到配置现状。 -->
    <el-collapse v-model="advancedOpen" class="mqtt-advanced">
      <el-collapse-item name="advanced">
        <template #title>
          <div class="mqtt-advanced-title">
            <span class="mqtt-advanced-name">高级参数</span>
            <span class="mqtt-advanced-summary">{{ advancedSummary }}</span>
          </div>
        </template>

        <el-form-item label="心跳间隔（秒）">
          <PresetNumberSelect
            v-model="mqtt.keep_alive"
            :options="KEEP_ALIVE_PRESETS"
            :min="5"
            :max="300"
            unit="秒"
            placeholder="默认 30"
            aria-label="心跳间隔"
          />
        </el-form-item>
        <el-form-item label="ACK 超时（秒）">
          <PresetNumberSelect
            v-model="mqtt.ack_timeout_secs"
            :options="ACK_TIMEOUT_PRESETS"
            :min="1"
            :max="120"
            unit="秒"
            placeholder="默认 10"
            aria-label="ACK 超时"
          />
        </el-form-item>
        <el-form-item label="压缩方式">
          <!-- 空串代理「不压缩」：el-option 的 value 只接受字符串/数字，直接绑 null 会触发 prop 类型警告 -->
          <el-select v-model="compressionProxy" style="width: 100%" clearable placeholder="不压缩">
            <el-option value="" label="无" />
            <el-option value="gzip" label="gzip" />
            <el-option value="zstd" label="zstd" />
          </el-select>
        </el-form-item>
        <el-form-item label="压缩阈值（字节）">
          <el-input-number v-model="mqtt.compression_threshold" :min="0" placeholder="0=始终压缩" />
        </el-form-item>
        <el-form-item label="续传限速（条/秒）">
          <el-input-number v-model="mqtt.resume_rate_limit" :min="0" placeholder="0=不限速" />
        </el-form-item>
        <el-form-item label="CA 证书路径">
          <el-input
            :model-value="mqtt.tls?.ca_cert_path ?? ''"
            placeholder="留空 = 使用系统根证书"
            clearable
            @update:model-value="onCaCertInput"
          />
          <div class="field-hint">
            仅 Broker 使用 TLS（mqtts/wss）时生效；填 PEM/DER 证书的绝对路径，用于自签或企业私有 CA。
          </div>
        </el-form-item>
        <el-form-item label="重连退避">
          <!-- 逐档秒数是调优项，前端只给三个预设；现场特殊需求仍可直接改 config.json -->
          <div class="backoff-field">
            <el-select v-model="backoffPreset" style="width: 100%">
              <el-option
                v-for="opt in BACKOFF_OPTIONS"
                :key="opt.value"
                :value="opt.value"
                :label="opt.label"
              />
            </el-select>
            <div class="field-hint">
              当前：{{ backoff.seconds.join(' / ') }} 秒，抖动 {{ Math.round(backoff.jitter_ratio * 100) }}%
            </div>
          </div>
        </el-form-item>
        <el-form-item label="上送模板">
          <el-input v-model="mqtt.payload_template" type="textarea" :rows="3" placeholder="留空=默认 JSON 格式" />
          <!-- 与「上行转发 › 上行配置 › 上送模板」是同一个配置字段（config.mqtt.payload_template）：
               写入口已收敛到本页，那一页只读展示同一份值，避免现场分不清改的是哪一份 -->
          <div class="field-hint">
            本页是上送模板的唯一可写入口；「上行转发 › 上行配置 › 上送模板」只读展示同一项配置。留空 = 使用网关默认 JSON 格式。
          </div>
        </el-form-item>
      </el-collapse-item>
    </el-collapse>
  </el-form>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { Connection } from '@element-plus/icons-vue'
import DurationSelect from '@/components/industrial/DurationSelect.vue'
import PresetNumberSelect from '@/components/industrial/PresetNumberSelect.vue'
import ReportStrategy from './ReportStrategy.vue'
import type { MqttConfig } from '@/api/types'
import { getUplinkConfig, testUplink } from '@/api/uplink/uplink'
import { extractErrorReason } from '@/utils/error/errorHandler'
import { explainMqttTestError } from '@/utils/uplink/explainMqttTestError'
import {
  BACKOFF_LABELS,
  BACKOFF_OPTIONS,
  BACKOFF_PRESETS,
  applyPreset,
  presetOf,
  type Backoff,
  type BackoffPreset,
} from '@/utils/config/backoffPresets'

const mqtt = defineModel<MqttConfig>({ required: true })

/** 高级分组默认收起：这些参数多数部署用默认值即可 */
const advancedOpen = ref<string[]>([])

/**
 * 就地连通性测试：复用「上行转发 › 通道转发」的真实探测（POST /api/uplink/test，send=true），
 * 由网关向真实 broker 发一条并回执 delivered / latency_ms。
 *
 * 注意语义：探测走的是**已生效**配置，本页草稿不参与；因此按钮文案与提示都写明这一点，
 * 避免用户改完 broker 立刻点测试、失败后误判「地址填错了」。
 */
const testing = ref(false)
const testResult = ref<{ ok: boolean; message: string } | null>(null)

async function runTest(): Promise<void> {
  if (testing.value) return
  testing.value = true
  const started = Date.now()
  try {
    const uplink = await getUplinkConfig()
    const r = await testUplink({
      template: uplink.template || '{"point_id":"${point_id}","value":${value}}',
      vars: { point_id: 'connection_test', device_id: 'connection_test', value: 1 },
      send: true,
    })
    const latency = r.publish?.latency_ms ?? Math.round(Date.now() - started)
    testResult.value = r.ok && r.publish?.delivered
      ? {
          ok: true,
          message: `连接成功：已发布一条测试消息（Topic：${r.publish?.topic || mqtt.value?.topic || '-'}，延迟 ${latency} ms）`,
        }
      : {
          ok: false,
          message: explainMqttTestError(r.error, {
            enabled: !!mqtt.value?.enabled,
            broker: mqtt.value?.broker,
          }),
        }
  } catch (e) {
    testResult.value = { ok: false, message: extractErrorReason(e, '连接测试请求失败') }
  } finally {
    testing.value = false
  }
}

/** 心跳常用档位（后端默认 30 秒，校验区间 5~300） */
const KEEP_ALIVE_PRESETS = [15, 30, 60, 120, 180, 300]
/** ACK 超时常用档位（后端默认 10 秒，校验区间 1~120） */
const ACK_TIMEOUT_PRESETS = [5, 10, 15, 30, 60, 120]

/**
 * 点位告警/恢复主题（后端 `format!("{}/alarm", topic)`）。
 *
 * 刻意不做斜杠归一化：后端是直接字符串拼接，展示必须与真实下发主题一致，
 * 否则用户按这里显示的地址去订阅会收不到消息。
 */
const alarmTopic = computed(() => (mqtt.value?.topic ? `${mqtt.value.topic}/alarm` : ''))

/** 系统告警主题（后端 `{topic}/system/alarm`，当前用于磁盘告警） */
const systemAlarmTopic = computed(() =>
  mqtt.value?.topic ? `${mqtt.value.topic}/system/alarm` : '',
)

/**
 * 压缩方式的代理值：下拉里用空串表示「不压缩」，写回配置时还原为后端约定的 null。
 * 清空（clearable）同样落到 ''，统一转成 null，避免保存出空字符串。
 */
const compressionProxy = computed<string>({
  get: () => mqtt.value?.compression ?? '',
  set: (v) => {
    if (!mqtt.value) return
    mqtt.value.compression = v === '' ? null : v
  },
})

/**
 * 重连退避：预设与总线页共用（见 @/utils/backoffPresets），避免两处档位漂移。
 */
const backoff = computed<Backoff>(() => mqtt.value?.reconnect_backoff ?? BACKOFF_PRESETS.standard)

const backoffPreset = computed<BackoffPreset>({
  get: () => presetOf(backoff.value),
  set: (preset) => {
    // 「自定义」只是展示态：选中时不改写配置，避免覆盖现场手调的档位
    const next = applyPreset(preset)
    if (!next || !mqtt.value) return
    mqtt.value.reconnect_backoff = next
  },
})

/**
 * 自定义 CA 证书路径。
 *
 * - 清空时把 `tls` 整体置 null，恢复「使用系统根证书」的旧语义；
 * - 只暴露 ca_cert_path：insecure_skip_verify 会被后端校验直接拒绝，不提供开关；
 * - 后端用 rumqttc 建链，改完保存即重建客户端（连不上会保留旧连接）。
 */
function onCaCertInput(v: string) {
  if (!mqtt.value) return
  const path = v.trim()
  if (!path) {
    mqtt.value.tls = null
    return
  }
  mqtt.value.tls = {
    ca_cert_path: path,
    insecure_skip_verify: mqtt.value.tls?.insecure_skip_verify ?? false,
  }
}

/** 折叠状态下仍能看到当前高级参数取值，不必展开就能确认配置是否生效 */
const advancedSummary = computed(() => {
  const m = mqtt.value
  if (!m) return ''
  // null 表示用后端默认值（心跳/ACK 未显式配置时如此），摘要里写「默认」而不是空值
  const fmt = (v: number | null | undefined, unit = '') =>
    v === null || v === undefined ? '默认' : `${v}${unit}`
  const parts = [
    `心跳 ${fmt(m.keep_alive, 's')}`,
    `ACK ${fmt(m.ack_timeout_secs, 's')}`,
    `压缩 ${m.compression || '不压缩'}`,
    `退避 ${BACKOFF_LABELS[backoffPreset.value]}`,
    `上报 ${m.report_mode === 'snapshot' ? '快照' : '逐样本'}`,
  ]
  if (m.resume_rate_limit) parts.push(`限速 ${m.resume_rate_limit} 条/秒`)
  if (m.tls?.ca_cert_path) parts.push('自签 CA')
  if (m.payload_template) parts.push('自定义 Payload')
  return parts.join(' · ')
})
</script>

<style scoped>
.mqtt-advanced {
  margin-top: 4px;
}
.mqtt-advanced :deep(.el-collapse-item__header),
.mqtt-advanced :deep(.el-collapse-item__wrap) {
  padding-left: 0;
  padding-right: 0;
}
.mqtt-advanced-title {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
}
.mqtt-advanced-name {
  font-weight: 600;
}
.mqtt-advanced-summary {
  font-size: 0.75rem;
  color: var(--text-secondary);
}
.derived-topics {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
}
.derived-topics :deep(.el-input__inner) {
  color: var(--text-secondary);
}
.backoff-field {
  width: 100%;
}
/* 字段下方的辅助说明：旧 .derived-hint / .backoff-hint / .tls-hint 三套同类样式
   统一收敛为 .field-hint，与其它配置页保持同一套类名与间距。 */
.field-hint {
  margin-top: 4px;
  font-size: 0.75rem;
  line-height: 1.5;
  color: var(--text-secondary);
}
.mqtt-test {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.mqtt-test-result {
  font-size: 0.8125rem;
  line-height: 1.5;
}
.mqtt-test-result.ok { color: var(--text-success); }
.mqtt-test-result.bad { color: var(--text-danger); }
</style>
