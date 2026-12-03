<template>
  <el-button @click="emit('cancel')"><el-icon><Close /></el-icon> 取消</el-button>
  <el-button :loading="testingConn" @click="emit('test')"><el-icon><Connection /></el-icon> 测试连接</el-button>
  <el-button type="primary" :loading="saving" @click="emit('save')"><el-icon><Check /></el-icon> 保存</el-button>
</template>

<script setup lang="ts">
/** 设备表单的底部动作：弹窗与检查器共用，避免两处按钮行为漂移 */
import { Check, Close, Connection } from '@element-plus/icons-vue'

defineProps<{
  saving: boolean
  testingConn: boolean
}>()

const emit = defineEmits<{ cancel: []; test: []; save: [] }>()
</script>
