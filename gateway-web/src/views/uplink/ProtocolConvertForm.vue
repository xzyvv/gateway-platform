<template>
  <el-form ref="formRef" :model="form" :rules="rules" label-width="100px">
    <el-form-item label="规则名称" prop="name"><el-input v-model="form.name" placeholder="请输入规则名称" /></el-form-item>
    <el-form-item label="源协议">
      <!-- 源协议属于采集侧，与点位/设备共用同一份协议注册表（protocolMeta） -->
      <ProtocolSelector v-model="form.sourceProto" aria-label="源协议" />
    </el-form-item>
    <el-form-item label="源点位 ID" prop="sourcePointId">
      <!-- 运行时按 ID 精确匹配：手填错一个字符，规则会静默不生效，故改为从配置点位里选 -->
      <el-select
        v-model="form.sourcePointId"
        filterable
        allow-create
        default-first-option
        :loading="pointsLoading"
        placeholder="选择采集点位（运行时按 ID 匹配）"
        style="width:100%"
        @change="emit('sourcePointChange', $event)"
      >
        <el-option v-for="o in sourcePointOptions" :key="o.value" :label="o.label" :value="o.value" />
      </el-select>
      <div v-if="!pointsLoading && points.length === 0" class="preview-tip">
        未读取到点位清单，请先在「设备 → 点位」中创建采集点位；也可直接输入已有 ID。
      </div>
    </el-form-item>
    <el-form-item label="源点位名称"><el-input v-model="form.sourcePointName" placeholder="展示名称（可选）" /></el-form-item>
    <el-form-item label="目标协议">
      <!-- 目标协议是通道转发的北向协议（MQTT / Modbus TCP 等），与南向协议注册表不是同一命名空间，保留独立清单 -->
      <el-select v-model="form.targetProto" style="width:100%"><el-option v-for="(l,k) in PROTO_LABEL" :key="k" :label="l" :value="k" /></el-select>
    </el-form-item>
    <el-form-item label="目标标签"><el-input v-model="form.targetTag" placeholder="如 factory/line1/temp" /></el-form-item>
    <el-form-item label="转换方式">
      <el-radio-group v-model="form.transform">
        <el-radio value="raw">原值</el-radio>
        <el-radio value="linear">线性变换</el-radio>
        <el-radio value="enum">枚举</el-radio>
      </el-radio-group>
    </el-form-item>
    <template v-if="form.transform === 'linear'">
      <el-form-item label="缩放系数"><el-input-number v-model="form.scale" :step="0.001" controls-position="right" /></el-form-item>
      <el-form-item label="偏移量"><el-input-number v-model="form.offset" :step="0.001" controls-position="right" /></el-form-item>
    </template>
    <template v-if="form.transform === 'enum'">
      <el-form-item label="枚举映射" prop="enumMap">
        <div v-for="(m, i) in form.enumMap" :key="i" class="enum-row">
          <el-input v-model="m.key" placeholder="值" />
          <el-input v-model="m.label" placeholder="标签" />
          <el-button type="danger" link @click="form.enumMap!.splice(i,1)">删除</el-button>
        </div>
        <el-button size="small" link @click="form.enumMap!.push({key:'',label:''})">新增</el-button>
      </el-form-item>
    </template>
    <el-form-item label="状态"><el-switch v-model="form.enabled" /></el-form-item>
    <el-form-item label="本地试跑">
      <div class="preview">
        <el-input
          :model-value="previewRaw"
          placeholder="输入采集原始值"
          style="width: 160px"
          @update:model-value="emit('update:previewRaw', $event)"
        />
        <span class="preview-arrow">→</span>
        <strong class="preview-out">{{ previewResult }}</strong>
      </div>
      <div class="preview-tip">
        仅在本页按当前表单参数即时换算，用于确认规则填得对不对；网关运行时以后端同一口径执行，本页不发请求、也不改动上行数据。
      </div>
    </el-form-item>
  </el-form>
</template>

<script setup lang="ts">
/** 转换规则表单主体：窄屏弹窗与宽屏检查器共用，校验仍由父级保存时统一触发。 */
import { ref } from 'vue'
import type { FormInstance, FormRules } from 'element-plus'
import ProtocolSelector from '@/components/industrial/ProtocolSelector.vue'
import { PROTO_LABEL } from '@/api/protocolTools'
import type { PointConfig } from '@/api/types'

export interface ConvertFormModel {
  name: string
  sourceProto: string
  sourcePointId: string
  sourcePointName: string
  targetProto: string
  targetTag: string
  transform: 'raw' | 'linear' | 'enum'
  scale?: number
  offset?: number
  enumMap?: { key: string; label: string }[]
  enabled: boolean
}

const props = defineProps<{
  form: ConvertFormModel
  rules: FormRules
  points: PointConfig[]
  pointsLoading: boolean
  sourcePointOptions: Array<{ value: string; label: string }>
  previewRaw: string
  previewResult: string
}>()

// 草稿由父级持有并在每次打开时 Object.assign 重置，不会整体替换；
// 表单直接修改同一 reactive 对象，保存与 dirty guard 仍只有一份状态。
const form = props.form

const emit = defineEmits<{
  (e: 'sourcePointChange', id: string): void
  (e: 'update:previewRaw', value: string): void
}>()

const formRef = ref<FormInstance>()
defineExpose({
  validate: () => formRef.value?.validate(),
  clearValidate: () => formRef.value?.clearValidate(),
})
</script>

<style scoped>
.enum-row { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 6px; }
.enum-row :deep(.el-input) { flex: 1 1 96px; min-width: 0; }
.enum-row .el-button { flex: 0 0 auto; margin-left: auto; }
.preview { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.preview-arrow { color: var(--el-text-color-secondary); }
.preview-out { color: var(--el-color-primary); }
.preview-tip { margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--el-text-color-secondary); }
</style>
