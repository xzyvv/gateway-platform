<template>
  <SubTabPanel :tabs="tabs" fallback="api-keys" />
</template>

<script setup lang="ts">
/**
 * 安全凭据：API 密钥 + 证书签发两页合并。
 *
 * 两者都是「网关对外身份与凭据」：API 密钥面向北向集成，证书面向 TLS/服务端身份。
 * 合并后共用同一安全入口，旧 ?tab=certificates 由 aliases 转入。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const ApiKeys = defineAsyncComponent({ loader: () => import('../access/ApiKeys.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const Certificates = defineAsyncComponent({ loader: () => import('../certs/Certificates.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  { name: 'api-keys', label: 'API 密钥', component: ApiKeys, subtitle: '签发与删除 API 密钥，查看权限范围、调用次数与过期时间' },
  { name: 'certificates', label: '证书签发', component: Certificates, subtitle: '当前生效证书状态、上传证书或重新生成自签名，查看类型、有效期与绑定服务' },
]
</script>
