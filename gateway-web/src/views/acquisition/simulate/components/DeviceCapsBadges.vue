<template>
  <div class="protocol-caps">
    <!-- 设备/点位选择已上移到全局会话条（Layout 顶部），此处只保留与当前设备
         强相关的协议能力徽标，避免同一页出现两组设备/点位下拉。 -->
    <CapabilityBadges
      v-if="selectedProtocol"
      :caps-known="capsKnown"
      :supports-write="supportsWrite"
      :supports-batch-read="supportsBatchRead"
      :supports-scan-slaves="supportsScanSlaves"
      :supports-diag="supportsDiag"
    />
  </div>
</template>

<script setup lang="ts">
/**
 * 当前设备协议能力区（从 Tester.vue 拆出）
 *
 * 职责：渲染当前设备的协议能力徽标。
 *
 * 命名（#22）：设备/点位下拉早已上移到全局会话条，本组件不再做任何选择，
 * 只剩能力徽标；原名 `DevicePointSelector.vue` 已名不副实，改名为
 * `DeviceCapsBadges.vue`，与同目录的 `CapabilityBadges.vue` 语义对齐。
 *
 * Props:
 * - selectedProtocol：所选设备对应的协议名（为空时不渲染能力徽标）
 * - capsKnown / supportsWrite / supportsBatchRead / supportsScanSlaves / supportsDiag：协议能力声明
 *
 * 典型应用场景：点位读写测试页（Tester.vue）的「当前点位」卡片。
 */
import CapabilityBadges from './CapabilityBadges.vue'

defineProps<{
  /** 所选设备对应的协议名；为空表示尚未选择设备 */
  selectedProtocol: string
  /** 所选协议的能力元数据是否已知 */
  capsKnown: boolean
  /** 是否支持写入 */
  supportsWrite: boolean
  /** 是否支持批量读 */
  supportsBatchRead: boolean
  /** 是否支持扫描从站 */
  supportsScanSlaves: boolean
  /** 是否支持协议诊断 */
  supportsDiag: boolean
}>()
</script>

<style scoped>
.protocol-caps {
  min-height: 24px;
  margin: 2px 0 12px;
}
</style>
