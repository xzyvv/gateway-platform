<template>
  <el-dialog
    v-model="showForm"
    :title="formMode === 'create' ? '新增点位' : '编辑点位'"
    width="620px"
    :before-close="formGuard.beforeClose"
    @close="resetForm"
  >
    <PointsFormBody />
    <template #footer>
      <el-button @click="formGuard.close()">取消</el-button>
      <el-button type="primary" :loading="submitting" @click="submitPoint">
        {{ formMode === 'create' ? '创建' : '保存' }}
      </el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
/**
 * 单点新增 / 编辑弹窗（窄屏入口）。
 *
 * 表单体已抽到 PointsFormBody.vue：宽屏在右侧检查器渲染同一份表单，
 * 这里只保留弹窗外壳。表单模型、校验、提交与未保存守卫仍由 PointList 提供。
 */
import { inject } from 'vue'
import { pointFormContextKey } from '../pointFormContext'
import PointsFormBody from './PointsFormBody.vue'

const ctx = inject(pointFormContextKey, null)
if (!ctx) throw new Error('PointsFormDialog 必须在 PointList 内使用（缺少点位表单上下文）')

const { formMode, submitting, showForm, formGuard, submitPoint, resetForm } = ctx
</script>
