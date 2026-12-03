<template>
  <TesterBoard />
</template>

<script setup lang="ts">
/**
 * 点位读写（一级页面）
 *
 * 本页只有一个业务能力（按点位下发前先单点验证），不再套 HubShell 的整套页内导航：
 * 一层侧栏已经指向本页，再出现一条只有一项的左侧导航只是多一层空壳。
 * 「点位读写 / 批量命令」属于同一动作的两种粒度，改由页内 SubTabPanel 分段承载。
 *
 * 旧深链兼容（内容与地址栏语义不变）：
 *  - `?tab=tester&sub=batch-command` → 由 SubTabPanel 读取 `?sub=`，直达批量命令
 *  - `?tab=batch-command`（合并前的旧页签名）→ 归一化为 `?tab=tester&sub=batch-command`
 *  - 其它 / 缺失 tab → 统一补成 `?tab=tester`，保持与旧 Hub 相同的地址栏不变量
 */
import { watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import TesterBoard from './TesterBoard.vue'

const route = useRoute()
const router = useRouter()

function normalizeLegacyQuery(): void {
  const tab = typeof route.query.tab === 'string' ? route.query.tab : ''
  if (tab === 'tester') return
  router.replace({
    query:
      tab === 'batch-command'
        ? { ...route.query, tab: 'tester', sub: 'batch-command' }
        : { ...route.query, tab: 'tester' },
  })
}

watch(() => route.query.tab, normalizeLegacyQuery, { immediate: true })
</script>
