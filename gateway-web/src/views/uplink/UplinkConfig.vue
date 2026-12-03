<template>
  <div class="uplink-config-page">
    <!-- C3 术语收口：本页两段读的是同一份 /api/uplink/config，但职责不同——
         「通道转发」决定数据发往哪里（目标/周期/启停/连通性测试），
         「上送模板」决定数据长什么样（模板内容/编码/字节上限）。
         原「上行通道」/「上行通道参数」两名极易混淆，统一改名后各归其位。 -->
    <UplinkForwardConfig />
    <UplinkTemplate />
    <!-- 协议转换规则不单独占页签：它只影响上送值的形态，与「上送模板」同属一段。
         默认折叠且展开后才挂载，避免仅看转发配置时触发规则列表请求。 -->
    <el-collapse ref="extraRef" v-model="extraOpen" class="uplink-extra">
      <el-collapse-item title="协议转换规则（按源点位变换后随上行通道上送）" name="protocol-convert">
        <ProtocolConvert v-if="extraOpen.includes('protocol-convert')" />
      </el-collapse-item>
    </el-collapse>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import UplinkForwardConfig from './UplinkForwardConfig.vue'
import UplinkTemplate from './UplinkTemplate.vue'
import ProtocolConvert from '@/views/acquisition/simulate/ProtocolConvert.vue'
import { useSectionOpen } from '@/composables/core/useSectionOpen'

// 搜索索引 / 外部深链带 ?sub=protocol-convert 时直接展开并滚到该区块
const extraRef = ref<{ $el: HTMLElement } | null>(null)
const extraOpen = useSectionOpen('protocol-convert', () => extraRef.value?.$el ?? null)
</script>

<style scoped>
/* 两段各有一张 section-card，留出间距避免卡片贴在一起 */
.uplink-config-page {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.uplink-extra {
  border-top: 1px solid var(--border-light);
  padding-top: 4px;
}
</style>
