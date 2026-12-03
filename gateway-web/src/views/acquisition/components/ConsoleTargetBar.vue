<template>
  <!-- 兼容导出：旧调用点只关心总线目标，保留该组件名，内部复用统一会话条 -->
  <SessionBar :show-device="false" />
</template>

<script setup lang="ts">
/**
 * 调试台目标条（兼容入口）。
 *
 * 统一会话条 SessionBar 上线后，本组件只保留「总线维度」的旧语义：
 * 协议调试台的扫描 / 抓包动作都以总线为单位，设备维度由各动作页自行选择。
 * 新代码请优先使用 SessionBar。
 */
import SessionBar from './SessionBar.vue'
</script>
