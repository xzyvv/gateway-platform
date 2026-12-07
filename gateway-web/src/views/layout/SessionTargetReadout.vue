<template>
  <div v-if="visible" class="session-readout" role="region" aria-label="当前对象会话（只读）">
    <span class="session-readout-label">当前目标</span>

    <el-tag
      v-if="showBus"
      size="small"
      effect="plain"
      type="info"
      aria-label="当前会话总线（只读）"
    >
      总线 {{ bus }}
    </el-tag>
    <el-tag
      v-if="showDevice"
      size="small"
      effect="plain"
      type="info"
      aria-label="当前会话设备（只读）"
    >
      设备 {{ device }}
    </el-tag>
    <el-tag
      v-if="showPoint"
      size="small"
      effect="plain"
      type="info"
      aria-label="当前会话点位（只读）"
    >
      点位 {{ point }}
    </el-tag>

    <span class="session-readout-spacer" />

    <span class="session-readout-hint">
      只显示已选会话目标；本页筛选为空表示全部，二者互不影响
    </span>
  </div>
</template>

<script setup lang="ts">
/**
 * 会话目标只读条（FE-11）
 *
 * 设备清单 / 点位清单 / 历史 / 质量页的 bus/device/point 是**列表筛选条件**，
 * 允许为空表示「全部」；而会话目标是「当前在调哪台设备 / 哪个点位」。
 * 两者语义不同，所以这几页只**显示**已选会话目标：
 *
 * - 不提供改选控件：这里改选不会改变本页筛选，用户会误以为筛选被改了；
 * - 不调用 `useObjectSession`：它会把裸 `bus` / `device` / `point` 双向同步进地址栏，
 *   而设备清单 / 点位清单的 `action=edit` 深链正是读这两个裸键定位目标，
 *   历史页的 `fpoint` / `point_id` 也是它自己的点位契约——写进去等于把「全部」
 *   悄悄换成某一条。因此这里只读共享单例（`useSharedDebugTarget` / `useSharedPointTarget`），
 *   不注册任何 URL watcher，也不触发设备/总线/点位请求。
 * - 没有任何已选目标时整条不渲染：空在这里是「没有目标」，不是「全部」。
 */
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { useSharedDebugTarget } from '@/composables/acquisition/useDebugTargets'
import { useSharedPointTarget } from '@/composables/acquisition/useObjectSession'
import { sessionBarVisibility } from './sessionVisibility'

const route = useRoute()
const visibility = computed(() => sessionBarVisibility(route))
const { selectedBus, selectedDeviceId } = useSharedDebugTarget()
const point = useSharedPointTarget()

const bus = computed(() => selectedBus.value)
const device = computed(() => selectedDeviceId.value)

const showBus = computed(() => visibility.value.bus && Boolean(bus.value))
const showDevice = computed(() => visibility.value.device && Boolean(device.value))
const showPoint = computed(() => visibility.value.point && Boolean(point.value))
const visible = computed(
  () => visibility.value.show && visibility.value.readonly && (showBus.value || showDevice.value || showPoint.value),
)
</script>

<style scoped>
.session-readout {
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
.session-readout-label {
  font-size: 0.75rem;
  color: var(--text-secondary);
  white-space: nowrap;
}
.session-readout-spacer { flex: 1 1 auto; }
.session-readout-hint {
  font-size: 0.75rem;
  color: var(--text-secondary);
  white-space: nowrap;
}

/* 窄屏：说明文字先让位，标签换行即可，不挤压内容区 */
@media (max-width: 1100px) {
  .session-readout-hint { display: none; }
}
</style>
