<template>
  <SubTabPanel :tabs="tabs" fallback="packet-capture" keep-alive />
</template>

<script setup lang="ts">
/**
 * 报文页签（FE-13）：把原「报文捕获 / 报文编辑 / 单步调试」三个 Hub 页签合并为一个页签内的三段。
 *
 * 合并理由：三段是同一条动线——先「看」总线上的原始帧，再「造/发」报文验证，最后「逐步」
 * 下发序列确认每一步的真实响应；原先散在三个页签里，切一次要重新选总线与超时。
 *
 * 深链兼容：分段名沿用旧页签名（packet-capture / packet-editor / step-debug），
 * 旧 `?tab=packet-capture` 等链接由 HubShell 的 aliases 转成 `?tab=packet&sub=<旧名>`。
 *
 * keep-alive：抓包缓冲与单步队列是会话现场，原先由 HubShell 的 keep-alive 跨页签保住；
 * 合并后切分段不再卸载页签，缓存必须由 SubTabPanel 接手，否则切一次就丢现场。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const PacketCapture = defineAsyncComponent({ loader: () => import('./PacketCapture.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const PacketEditor = defineAsyncComponent({ loader: () => import('./PacketEditor.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const StepDebug = defineAsyncComponent({ loader: () => import('./StepDebug.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  { name: 'packet-capture', label: '报文捕获', component: PacketCapture, subtitle: '观察现场原始帧；抓到的报文可送入报文编辑' },
  { name: 'packet-editor', label: '报文编辑', component: PacketEditor, subtitle: '选择总线与超时，填写 HEX 后发送并查看响应；下方附离线帧解析，可粘贴原始帧逐字段核对' },
  { name: 'step-debug', label: '单步调试', component: StepDebug, subtitle: '编辑并逐步下发自定义报文序列，确认真实响应，序列仅存本机浏览器' },
]
</script>
