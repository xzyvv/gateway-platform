<template>
  <!-- 只传目标设备：表单 / 批量 / 扫描 / 复制 / 工具 / 导入 / 脏守卫都是点位工作区那一套。
       壳层由工作区按断点二选一（宽屏右侧检查器、窄屏普通弹窗），不再出现「窄屏不渲染」。 -->
  <PointWorkspace
    ref="workspaceRef"
    shell="surface"
    :device-id="deviceId"
    :device-name="deviceName"
    :title="`配置点位 · ${deviceName}`"
    subtitle="设备已保存；总线与协议已继承，保存点位后自动回到空白表单，可继续添加下一个"
    submit-label="保存并继续"
    close-label="完成"
    :force-dialog="true"
    @close="emit('close')"
  />
</template>

<script setup lang="ts">
/**
 * 设备保存后的「续接点位」检查器。
 *
 * 背景：设备保存后原本只弹一条 5 秒通知、点按钮才跳到点位页，
 * 「总线 → 设备 → 点位」这条配置链在最后一跳断开。现在保存后直接续接点位工作区，
 * 设备列表始终留在左侧可对照；窄屏不再失效——工作区自带编辑壳，按断点走弹窗。
 *
 * 复用而非新增：能力全部来自 `PointWorkspace`（与接入工作台点位段、点位清单检查器同一份），
 * 本组件只负责把目标设备钉死为刚保存的这台，并给出本场景的标题与按钮文案。
 */
import { ref } from 'vue'
import PointWorkspace from '@/views/points/PointWorkspace.vue'

defineProps<{ deviceId: string; deviceName: string }>()
const emit = defineEmits<{ close: [] }>()

const workspaceRef = ref<InstanceType<typeof PointWorkspace> | null>(null)

/** 供父组件在打开设备表单前调用：点位表单有未保存修改时先确认，避免被静默顶掉 */
async function confirmClose(): Promise<boolean> {
  return (await workspaceRef.value?.confirmClose()) ?? true
}

defineExpose({ confirmClose })
</script>
