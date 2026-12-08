<template>
  <div class="uplink-config-page">
    <!-- 术语表（全站统一，勿再新增同义词）：
         · 通道转发：数据发往哪里（目标 / 周期 / 运行态 / 连通性测试；参数与启用在「运行参数」改）
         · 上送模板：数据长什么样（只读展示当前生效的模板内容；可写入口在「运行参数 › MQTT › 高级」）
         · 上行通道：运行中的一条北向连接，是「通道转发」配置启用后的实例；
           只在状态页统计与排障时使用，不再用来指代配置入口。 -->
    <UplinkForwardConfig />
    <UplinkTemplate />
    <!-- 协议转换规则不单独占页签：它只影响上送值的形态，与「上送模板」同属一段。
         默认折叠且展开后才挂载，避免仅看转发配置时触发规则列表请求。 -->
    <el-collapse ref="extraRef" v-model="extraOpen" class="uplink-extra">
      <el-collapse-item title="协议转换规则（按源点位变换后随通道转发上送）" name="protocol-convert">
        <ProtocolConvert v-if="extraOpen.includes('protocol-convert')" />
      </el-collapse-item>
    </el-collapse>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import UplinkForwardConfig from './UplinkForwardConfig.vue'
import UplinkTemplate from './UplinkTemplate.vue'
import ProtocolConvert from './ProtocolConvert.vue'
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
