<template>
  <div class="security-credentials">
    <!-- E2：登录会话列表是前端 localStorage 模拟（网关单 token），「强制下线」不会让任何真实访问失效；
         这里如实说明并指向能让已有访问失效的真实手段。 -->
    <el-alert type="info" :closable="false" show-icon class="single-token-tip">
      <template #title>
        网关只支持单 token，没有可管理的多会话列表。要让已有访问失效，请
        <router-link to="/change-password">修改登录密码</router-link>。
      </template>
    </el-alert>
    <SubTabPanel :tabs="tabs" fallback="certificates" />
  </div>
</template>

<script setup lang="ts">
/**
 * 安全凭据：证书签发。
 *
 * 证书面向 TLS/服务端身份，属「网关对外身份与凭据」；旧 ?tab=certificates 由 aliases 转入。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import SubTabPanel from '@/components/SubTabPanel.vue'
import type { SubTab } from '@/components/SubTabPanel.vue'

const Certificates = defineAsyncComponent({ loader: () => import('../certs/Certificates.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const tabs: SubTab[] = [
  { name: 'certificates', label: '证书签发', component: Certificates, subtitle: '当前生效证书状态、上传证书或重新生成自签名，查看类型、有效期与绑定服务' },
]
</script>

<style scoped>
.single-token-tip { margin-bottom: var(--spacing-card-gap); }
</style>
