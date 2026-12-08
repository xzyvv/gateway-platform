<template>
  <div class="bus-actions">
    <!-- 新增总线只有「设备 › 快速接入 › 总线」一个入口：那条路径是「读最新配置 → 追加 → 后端校验
         → 立即落盘并热重载」，与本页「草稿 + 保存并应用」是两种生效语义；两处都能新增会让现场
         误判「改完到底生效没有」。本页保留已有总线的身份（名称 / 协议）与删除。 -->
    <el-button type="primary" size="small" @click="goAddBus">
      <el-icon><Plus /></el-icon> 前往快速接入新增总线
    </el-button>
  </div>
  <!-- 总线参数在本页只读：唯一可写入口是接入工作台的总线段（就地保存并立即生效）。
       两处可写会让用户误判「已经保存」，工作台的立即写入还会与本页未保存草稿互相覆盖。 -->
  <div class="readonly-note">
    <span>总线参数（波特率 / 帧格式 / 对端地址 / 协议变体 / 采集调优）此处仅展示当前值；修改请前往「快速接入 › 总线」就地保存并立即生效。</span>
    <el-button link type="primary" size="small" @click="goAddBus">前往快速接入</el-button>
  </div>
  <el-form v-for="(bus, index) in buses" :key="index" label-width="100px" class="bus-form">
    <div class="bus-header">
      <div class="bus-title">
        <span class="bus-badge">{{ index + 1 }}</span>
        <el-tag :type="protocolType(bus.protocol)" size="small" effect="light">
          {{ protocolLabel[bus.protocol] || bus.protocol }}
        </el-tag>
        <span class="bus-transport">{{ transportText(bus.protocol) }}</span>
      </div>
      <el-button type="danger" size="small" plain @click="emit('remove', index)">
        <el-icon><Delete /></el-icon> 删除
      </el-button>
    </div>
    <!-- 网络类协议缺对端地址：这类总线没有连接目标，采集器必然建不了链。本页参数只读，
         补填与协议切换都在「快速接入 › 总线」完成。条件保持无状态（只看当前草稿值）。 -->
    <div v-if="needsEndpoint(bus)" class="fill-note">
      <span>该总线是网络协议但未填对端地址，采集器无法建立连接；本页参数只读，请到工作台补填。</span>
      <el-button link type="primary" size="small" @click="goFillBus(bus)">前往快速接入补填</el-button>
    </div>
    <div class="bus-fields">
      <!-- 串行协议选串口；网络协议为纯标识名（后端 port_name 同时是总线名） -->
      <el-form-item label="总线名称" :error="portErrors.get(index)">
        <PortSelect v-if="isSerial(bus.protocol)" v-model="bus.port_name" />
        <el-input v-else v-model="bus.port_name" placeholder="如: iec104_1（仅作总线标识）" />
      </el-form-item>

      <!-- G2：协议切换已收敛到「快速接入 › 总线」（唯一可写入口）。切换会清空 variant / tcp_addr /
           opcua 并重建采集器，必须与参数就地保存在同页完成；本页只读展示并给带总线名的深链。 -->
      <el-form-item label="协议" class="bus-protocol">
        <span class="protocol-readonly">{{ protocolLabel[bus.protocol] || bus.protocol }}</span>
        <el-button link type="primary" size="small" @click="goFillBus(bus)">前往快速接入切换协议</el-button>
      </el-form-item>

      <!-- 其余参数与接入工作台共用同一份字段实现；本页只读，那一页可写 -->
      <BusParamFields :bus="bus" readonly />
    </div>
  </el-form>
  <empty-state
    v-if="buses.length === 0"
    description="还没有总线，请到「设备 › 快速接入 › 总线」创建第一条"
    :image-size="80"
    action-text="前往快速接入新增总线"
    @action="goAddBus"
  />
</template>

<script setup lang="ts">
/**
 * 运行参数 › 总线：只读展示总线参数，保留名称编辑与删除。
 *
 * 参数（波特率 / 帧格式 / 对端地址 / 协议变体 / OPC UA 认证 / IEC104 公共地址长度 /
 * TCP 并发 / 通道容量 / RS485 方向引脚 / 重连退避）统一由 `BusParamFields` 渲染，
 * 与接入工作台共用同一份字段与联动规则；本页传 `readonly`，组件不会上抛任何改动，
 * 因此不会写回宿主草稿——可写入口唯一在「设备 › 快速接入 › 总线」（立即落盘并热重载）。
 * 协议同样只读（第二轮 G2）：切换是破坏性改动（清空变体 / 对端地址 / OPC UA 认证并重建采集器），
 * 只在工作台完成，本页给带总线名的深链。
 */
import { useRouter } from 'vue-router'
import PortSelect from '@/components/industrial/PortSelect.vue'
import BusParamFields from '@/components/industrial/BusParamFields.vue'
import { protocolLabel, protocolTransportOf, protocolType } from '@/composables/devices/protocolMeta'
import type { BusConfig } from '@/api/types'
import { onboardingLink } from '@/router/links'

// 总线列表为受控模型；删除等业务逻辑仍由 useConfigActions 提供，经事件上抛。
// 新增总线已收敛到「快速接入」：本页不再新增一行，避免「立即生效」与「保存并应用」两种语义并存。
const buses = defineModel<BusConfig[]>({ required: true })
defineProps<{ portErrors: Map<number, string> }>()
const emit = defineEmits<{
  remove: [index: number]
}>()

const router = useRouter()

/** 新增总线与参数调整的唯一入口：设备 › 快速接入 › 总线（立即落盘并热重载） */
function goAddBus() {
  void router.push(onboardingLink())
}

/**
 * 网络类协议缺对端地址：这类总线没有连接目标，采集器必然建不了链。
 *
 * Modbus 是例外（串行协议，留空即走 RTU），因此只按 transport = tcp 判定，
 * 与 BusParamFields 的「网络协议必填」提示同一口径。
 */
const needsEndpoint = (bus: BusConfig) =>
  protocolTransportOf(bus.protocol) === 'tcp' && !(bus.tcp_addr ?? '').trim()

/** 带总线名预填跳到工作台：走一次性键 onb_bus，不占用会话键 bus */
function goFillBus(bus: BusConfig) {
  void router.push(onboardingLink({ bus: bus.port_name }))
}

const isSerial = (protocol: string) => protocolTransportOf(protocol) === 'serial'

const transportText = (protocol: string) => {
  const t = protocolTransportOf(protocol)
  return t === 'tcp' ? '网络' : t === 'local' ? '本机' : '串行'
}
</script>

<style scoped>
.readonly-note {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  font-size: 0.75rem;
  color: var(--el-text-color-secondary);
}
/* 缺必填参数的补填提示：与只读说明同一行高，但用告警色区分「必须处理」 */
.fill-note {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  font-size: 0.75rem;
  color: var(--text-warning);
}
/* 协议只读展示：与下拉同高，避免与可编辑控件混淆 */
.protocol-readonly {
  font-size: 0.8125rem;
  color: var(--el-text-color-regular);
  margin-right: 8px;
}
</style>
