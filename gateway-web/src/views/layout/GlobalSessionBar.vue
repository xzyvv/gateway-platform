<template>
  <div v-if="visible" class="global-session" role="region" aria-label="当前对象会话">
    <span class="global-session-label">当前目标</span>

    <!-- 总线：扫描/抓包等以总线为单位的动作需要；点位读写只按设备定位，不显示总线 -->
    <BusSelect
      v-if="showBus"
      v-model="bus"
      :options="busOptions"
      :loading="loading"
      :width="190"
      size="small"
      aria-label="当前会话总线"
    />

    <el-select
      v-if="showDevice"
      v-model="device"
      class="global-session-device"
      size="small"
      filterable
      clearable
      :loading="loading"
      :disabled="!deviceOptions.length"
      placeholder="选择设备"
      aria-label="当前会话设备"
    >
      <el-option v-for="d in deviceOptions" :key="d.value" :label="d.label" :value="d.value" />
    </el-select>

    <el-select
      v-if="showPoint"
      v-model="point"
      class="global-session-point"
      size="small"
      filterable
      clearable
      :loading="pointsLoading"
      :disabled="!device"
      placeholder="选择点位"
      aria-label="当前会话点位"
    >
      <el-option v-for="p in pointOptions" :key="p.value" :label="p.label" :value="p.value" />
    </el-select>

    <el-tag v-if="protocol" size="small" effect="plain" type="info" class="global-session-proto">
      {{ protocolLabel[protocol] || protocol }}
    </el-tag>

    <span class="global-session-spacer" />

    <span class="global-session-hint">
      目标会随链接保留，换页或刷新后不变
    </span>
    <el-button link size="small" class="global-session-copy" @click="copySessionLink">
      <el-icon><Link /></el-icon>
      复制链接
    </el-button>
  </div>
</template>

<script setup lang="ts">
/**
 * 全局对象会话条（第二批 ROI #5）
 *
 * 目标：把「当前在调哪台设备 / 哪个点位」从各页内部的隐形状态提升为壳层可见状态。
 * 总线 / 设备 / 点位仍是 useObjectSession 的同一份模块级单例，并双向同步到地址栏；
 * 本组件只负责展示与改选，不新增第二套状态。
 *
 * 与页面内筛选器的边界：
 * - 本条承载「操作目标」（扫描哪条总线、读写哪个点位、诊断哪个对象），可改选并双向同步地址栏；
 * - 报文捕获页的 bus/device 是「结果过滤器」，允许为空（=全部），语义不同，
 *   因此该页不显示全局条，过滤器留在原地，避免把「全部」误改成默认第一条；
 * - 设备/点位/历史/质量页的 bus/device/point 同样是「列表筛选」而非单对象操作，
 *   它们改挂只读的 `SessionTargetReadout.vue`（只显示已选目标、不改选、不写地址栏）。
 *
 * 路由显隐与读写模式见 sessionVisibility.ts。
 */
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { Link } from '@element-plus/icons-vue'
import BusSelect from '@/components/industrial/BusSelect.vue'
import { useObjectSession } from '@/composables/acquisition/useObjectSession'
import { protocolLabel } from '@/composables/devices/protocolMeta'
import { copyText } from '@/utils/ui/clipboard'
import { sessionBarVisibility } from './sessionVisibility'

const route = useRoute()
const visibility = computed(() => sessionBarVisibility(route))
// 只读页（设备/点位/历史/质量）由 SessionTargetReadout 承接：本条若被直接挂载也不渲染，
// 避免在这几页注册 URL 同步 watcher、把会话键写进它们的地址栏。
const visible = computed(() => visibility.value.show && !visibility.value.readonly)
const showBus = computed(() => visibility.value.bus)
const showDevice = computed(() => visibility.value.device)
const showPoint = computed(() => visibility.value.point)

// 全局条常驻 Layout：写入必须跟随当前路由，而不是 setup 时的 path。
const {
  bus, device, point, protocol,
  busOptions, deviceOptions, pointOptions,
  loading, pointsLoading,
} = useObjectSession({ followRoute: true })

async function copySessionLink(): Promise<void> {
  // 复制完整地址（含 tab/sub/筛选）：现场把「我正在看的这一屏」发给研发，
  // 比只发一个设备 ID 更有复原价值。copyText 已负责成功/失败提示，避免双 Toast。
  await copyText(window.location.href, '已复制链接，包含当前目标与筛选条件')
}
</script>

<style scoped>
.global-session {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-height: 38px;
  margin-bottom: 10px;
  padding: 5px 12px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-small);
  background: var(--el-fill-color-lighter);
}
.global-session-label {
  font-size: 0.75rem;
  color: var(--text-secondary);
  white-space: nowrap;
}
.global-session-device { width: 210px; }
.global-session-point { width: 230px; }
.global-session-proto { flex-shrink: 0; }
.global-session-spacer { flex: 1 1 auto; }
.global-session-hint {
  font-size: 0.75rem;
  color: var(--text-secondary);
  white-space: nowrap;
}
.global-session-copy { padding: 0; height: auto; font-size: 0.75rem; }

/* 窄屏：说明文字先让位，控件换行即可，不挤压内容区 */
@media (max-width: 1100px) {
  .global-session-hint { display: none; }
}
</style>
