<template>
  <el-button :disabled="busy" @click="emit('cancel')"><el-icon><Close /></el-icon> 取消</el-button>
  <el-button :loading="testingConn" :disabled="busy" @click="emit('test')"><el-icon><Connection /></el-icon> 测试连接</el-button>
  <el-button type="primary" :loading="saving" :disabled="saveDisabled" @click="emit('save')"><el-icon><Check /></el-icon> {{ saveLabel }}</el-button>
</template>

<script setup lang="ts">
/**
 * 设备表单的底部动作：设备清单弹窗、点位页编辑壳与接入工作台共用，
 * 避免三处按钮行为漂移（第二轮 H3）。
 */
import { Check, Close, Connection } from '@element-plus/icons-vue'

withDefaults(defineProps<{
  saving: boolean
  testingConn: boolean
  /** 整体禁用：其它请求进行中时不允许取消 / 重复探测 */
  busy?: boolean
  /** 保存按钮额外禁用（无 device.write 权限等） */
  saveDisabled?: boolean
  /** 保存按钮文案：宿主语境不同（「编辑设备」弹窗用「保存」，工作台 / 点位页用「保存设备修改」） */
  saveLabel?: string
}>(), {
  saveLabel: '保存',
})

const emit = defineEmits<{ cancel: []; test: []; save: [] }>()
</script>
