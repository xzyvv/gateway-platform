<template>
  <div>
    <el-descriptions :column="2" border size="small" class="info-line">
      <el-descriptions-item label="设备">{{ deviceName }}</el-descriptions-item>
      <el-descriptions-item label="点位">{{ pointCount }} 个</el-descriptions-item>
    </el-descriptions>

    <p>
      逐个读取已配置的点位，确认总线、从站地址与数据类型正确。
      单次最多读取 {{ sampleLimit }} 个点位；超过时按顺序等距抽样，每批 {{ batchSize }} 个，
      抽样结果只代表本次实际读取的点位。
    </p>
    <el-button type="primary" :icon="VideoPlay" :loading="verifying" @click="emit('verify')">执行采集测试</el-button>

    <div v-if="progress" class="verify-progress" aria-live="polite">
      <el-progress
        :percentage="progressPercent"
        :status="verifying ? undefined : (verifyFailed ? 'warning' : 'success')"
        :stroke-width="14"
        text-inside
      />
      <span class="progress-text">
        已完成 {{ progress.completed }}/{{ progress.total }} 个抽检点位
        <template v-if="verifying && progress.batchIndex">
          · 第 {{ progress.batchIndex }}/{{ progress.batchCount }} 批
        </template>
        <template v-if="progress.sampled">
          · 原始 {{ progress.pointCount }} 个，未抽检 {{ progress.omittedCount }} 个
        </template>
      </span>
    </div>

    <el-alert
      v-if="verifySummary"
      :type="verifyFailed ? 'warning' : 'success'"
      :closable="false"
      show-icon
      :title="verifySummary"
      class="verify-alert"
    />
    <DataTable
      v-if="readResults.length"
      :data="readResults"
      :columns="readColumns"
      row-key="id"
      class="verify-table"
    />
  </div>
</template>

<script setup lang="ts">
/**
 * 部署向导 · 第 5 步：验证采集。
 *
 * 逐个读取已配置的点位，把每条读结果（成功 / 失败 + 数值）如实列出，
 * 失败项不隐藏，便于现场核对从站地址、寄存器地址与数据类型。
 *
 * Props:
 *   - deviceName:    设备名称（只读回显）
 *   - pointCount:    已配置点位数量
 *   - verifying:     采集测试进行中（按钮 loading）
 *   - verifySummary: 测试结论文案（为空时不显示结论条）
 *   - verifyFailed:  是否有失败点位（决定结论条是 warning 还是 success）
 *   - readResults:   逐点读取结果
 *   - progress:      抽样数量、已完成数与当前批次
 *   - progressPercent: 进度条百分比
 *   - sampleLimit / batchSize: 抽样上限与每批大小
 *
 * Emits:
 *   - verify: 点击「执行采集测试」，由主组件逐点调用真实读取接口
 *
 * 典型应用场景：部署向导的最后一步，只负责渲染与局部交互，不直接发请求。
 */
import { h } from 'vue'
import { ElTag } from 'element-plus'
import { VideoPlay } from '@element-plus/icons-vue'
import DataTable, { type ColumnDef } from '@/components/DataTable.vue'
import { qualityText } from '@/utils/ui/qualityLabels'
import { qualityTagType } from '@/utils/ui/statusType'
import type { ReadResult, VerifyProgress } from './types'

defineProps<{
  deviceName: string
  pointCount: number
  verifying: boolean
  verifySummary: string
  verifyFailed: boolean
  readResults: ReadResult[]
  progress: VerifyProgress | null
  progressPercent: number
  sampleLimit: number
  batchSize: number
}>()

const emit = defineEmits<{
  verify: []
}>()

/** 读取结果表列定义：与统一读结果呈现同口径（数值 / 质量 / 读取时间 / 原因 / 处置建议） */
const readColumns: ColumnDef<ReadResult>[] = [
  { key: 'name', title: '点位', minWidth: 140, ellipsis: true },
  { key: 'id', title: '点位 ID', minWidth: 180, ellipsis: true },
  {
    key: 'ok',
    title: '结果',
    width: 120,
    cell: (row) =>
      h(ElTag, { type: row.ok ? 'success' : 'danger', size: 'small' }, () =>
        row.ok ? '读取成功' : '读取失败',
      ),
  },
  { key: 'value', title: '数值', width: 140 },
  {
    key: 'quality',
    title: '质量',
    width: 100,
    cell: (row) =>
      row.quality
        ? h(ElTag, { type: qualityTagType(row.quality), size: 'small' }, () => qualityText(row.quality))
        : '—',
  },
  { key: 'readAt', title: '读取时间', width: 110 },
  { key: 'reason', title: '失败原因', minWidth: 160, ellipsis: true },
  { key: 'advice', title: '处置建议', minWidth: 220, ellipsis: true },
]
</script>

<style scoped>
.info-line { margin-bottom: 16px; }
.verify-progress { margin-top: 16px; }
.progress-text { display: block; margin-top: 6px; color: var(--el-text-color-secondary); font-size: 12px; }
.verify-alert { margin-top: 16px; }
.verify-table { margin-top: 12px; }
</style>
