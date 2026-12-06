<template>
  <div class="trash">
    <el-card shadow="never" class="section-card">
      <template #header>
        <SectionHeader title="已删除点位" icon="Delete">
          <template #extra>
            <el-tag type="info" effect="plain" round size="small" class="count-badge">
              {{ items.length }} 个
            </el-tag>
          </template>
          <el-tooltip content="刷新已删除点位" placement="bottom">
            <el-button size="small" aria-label="刷新" @click="load"><el-icon><Refresh /></el-icon></el-button>
          </el-tooltip>
          <!-- 与页签 / 区块标题统一叫「已删除点位」，不再混用「回收站」 -->
          <el-tooltip :disabled="items.length > 0" content="暂无已删除点位，删除点位后才会出现可清空项" placement="bottom">
            <span>
              <el-button
                type="danger"
                size="small"
                :disabled="items.length === 0 || clearing"
                :loading="clearing"
                @click="clearAll"
              >
                <el-icon><Delete /></el-icon> 清空已删除点位
              </el-button>
            </span>
          </el-tooltip>
        </SectionHeader>
      </template>

      <DataTable
        :data="items"
        :columns="columns"
        :row-key="rowKey"
        stripe
        :loading="loading"
        empty-text="暂无已删除点位，删除的点位会暂存 30 天后自动清理"
      />
    </el-card>
  </div>
</template>

<script setup lang="ts">
import { h, onMounted, ref } from 'vue'
import { ElButton, } from 'element-plus'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { Delete, Refresh } from '@element-plus/icons-vue'
import { confirmAction } from '@/utils/ui/confirm'
import { listPointTrash, purgeAllTrash, purgeTrashPoint, restorePoint } from '@/api/acquisition/points'
import type { PointTrashEntry } from '@/api/acquisition/points'
import { mapIdFields, type WithCamelIds } from '@/utils/case/keys'
import type { ColumnDef } from '@/components/DataTable.vue'
import { actionColumn } from '@/composables/core/commonColumns'
import { formatDateTime } from '@/utils/time/datetime'
import { extractErrorReason } from '@/utils/error/errorHandler'
import { useUnmountedGuard } from '@/composables/core/useUnmountedGuard'

/** 视图层回收站条目：标识字段（point.device_id 等）转 camelCase，其余字段保持 snake */
type TrashItem = WithCamelIds<PointTrashEntry>

const items = ref<TrashItem[]>([])
const loading = ref(false)
const clearing = ref(false)
const { isUnmounted } = useUnmountedGuard()

/** 后端错误优先取响应体 message/error；包装层业务码错误已由拦截器转成 Error(message) */
function backendMessage(e: unknown, fallback: string): string {
  const data = (e as { response?: { data?: { error?: unknown; message?: unknown } } })?.response?.data
  const msg = data?.error ?? data?.message
  if (typeof msg === 'string' && msg.trim()) return msg
  return extractErrorReason(e, fallback)
}

async function load() {
  loading.value = true
  try {
    const data = await listPointTrash()
    if (isUnmounted()) return
    items.value = mapIdFields(data)
  } catch {
    /* 读取失败由全局拦截器留痕，这里不再重复弹窗 */
  } finally {
    if (!isUnmounted()) loading.value = false
  }
}

async function restore(row: TrashItem) {
  try {
    await restorePoint(row.point.id)
    if (isUnmounted()) return
    ElMessage.success('已恢复')
    load()
  } catch (e) {
    // id 已被占用时后端会拒绝恢复，把后端 message 原样透出
    if (!isUnmounted()) ElMessage.error(backendMessage(e, `恢复点位 ${row.point.id} 失败，请稍后重试`))
  }
}

async function purge(row: TrashItem) {
  const ok = await confirmAction({
    message: `确定彻底删除点位「${row.point.id}」？此操作不可恢复`,
    title: '彻底删除',
    type: 'error',
    confirmText: '彻底删除',
  })
  if (!ok || isUnmounted()) return
  try {
    await purgeTrashPoint(row.point.id)
    if (isUnmounted()) return
    ElMessage.success('已彻底删除')
    load()
  } catch (e) {
    if (!isUnmounted()) ElMessage.error(backendMessage(e, `彻底删除点位 ${row.point.id} 失败，请稍后重试`))
  }
}

async function clearAll() {
  if (items.value.length === 0) return
  const count = items.value.length
  const ok = await confirmAction({
    message: `确定清空已删除点位中的 ${count} 个点位？清空后不可恢复`,
    title: '清空已删除点位',
    type: 'error',
    confirmText: '清空',
  })
  if (!ok || isUnmounted()) return
  clearing.value = true
  try {
    await purgeAllTrash()
    if (isUnmounted()) return
    ElMessage.success('已删除点位已清空')
    await load()
  } catch (e) {
    if (!isUnmounted()) ElMessage.error(backendMessage(e, '清空已删除点位失败，请稍后重试'))
  } finally {
    if (!isUnmounted()) clearing.value = false
  }
}

const columns: ColumnDef<TrashItem>[] = [
  {
    key: 'id',
    title: '点位 ID',
    minWidth: 180,
    ellipsis: true,
    cell: (row) => h('span', { class: 'cell-mono' }, row.point.id),
  },
  {
    key: 'name',
    title: '名称',
    width: 160,
    ellipsis: true,
    cell: (row) => row.point.name || '—',
  },
  {
    key: 'device_id',
    title: '所属设备',
    width: 160,
    ellipsis: true,
    cell: (row) => row.point.deviceId || '—',
  },
  {
    key: 'protocol_address',
    title: '协议 / 地址',
    minWidth: 180,
    ellipsis: true,
    cell: (row) => `${row.point.protocol} / ${row.point.address}`,
  },
  {
    key: 'deleted_at_ms',
    title: '删除时间',
    width: 180,
    cell: (row) => formatDateTime(row.deleted_at_ms),
  },
  actionColumn<TrashItem>({
    width: 170,
    fixed: 'right',
    cell: (row) =>
      h('div', null, [
        h(ElButton, { size: 'small', type: 'primary', link: true, onClick: () => restore(row) }, () => '恢复'),
        h(ElButton, { size: 'small', type: 'danger', link: true, onClick: () => purge(row) }, () => '彻底删除'),
      ]),
  }),
]

const rowKey = (row: TrashItem) => row.point.id

onMounted(load)
</script>

<style scoped>
.trash {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-card-gap);
}
.section-card {
  border-radius: var(--radius-card);
}
.count-badge {
  margin-left: 4px;
  font-weight: 400;
}
</style>
