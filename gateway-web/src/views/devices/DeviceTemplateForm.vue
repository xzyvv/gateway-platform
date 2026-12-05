<template>
  <el-form label-width="100px" class="template-form">
    <el-form-item label="模板名称"><el-input v-model="form.name" placeholder="请输入模板名称" /></el-form-item>
    <!-- 模板随 JSON 文件分发，说明会一起带走（适配固件/接线/变比须知） -->
    <el-form-item label="描述">
      <el-input v-model="form.description" placeholder="适配型号、固件版本、接线与变比注意事项（可留空）" />
    </el-form-item>
    <el-form-item label="协议"><ProtocolSelector v-model="form.protocol" /></el-form-item>
    <el-form-item label="默认采集周期">
      <!-- 与其他页面统一为「数字 + 单位」，避免用户自行换算分钟/秒 -->
      <DurationSelect v-model="form.defaultInterval" :min="1" :max="3600" :units="['s', 'min']" unit-width="82px" />
      <span class="tpl-hint">设备未单独配置采集周期时使用该值</span>
    </el-form-item>
    <el-form-item label="点位列表">
      <div class="point-list">
        <div v-for="(p, i) in form.points" :key="p._uid" class="point-row">
          <el-input v-model="p.name" placeholder="名称" />
          <el-input v-model="p.address" placeholder="0 基偏移" />
          <!-- 功能码决定读取区段，也决定列表展示地址的首位 -->
          <el-select v-model="p.function_code">
            <el-option v-for="fc in FUNCTION_CODES" :key="fc.value" :label="fc.label" :value="fc.value" />
          </el-select>
          <el-select v-model="p.data_type">
            <el-option v-for="t in DATA_TYPES" :key="t" :label="t" :value="t" />
          </el-select>
          <!-- 单位与点位表单共用清单，禁止自定义同义写法 -->
          <el-select v-model="p.unit" filterable clearable placeholder="单位">
            <el-option v-for="u in unitChoices(p.unit)" :key="u" :label="u" :value="u" />
          </el-select>
          <!-- 变比留空=不启用；电流/功率/电量吃 CT，电压/功率/电量吃 PT -->
          <el-input-number v-model="p.ct_ratio" :min="0" :controls="false" placeholder="CT" />
          <el-input-number v-model="p.pt_ratio" :min="0" :controls="false" placeholder="PT" />
          <el-button class="point-remove" size="small" type="danger" link @click="emit('removePoint', i)">删除</el-button>
        </div>
        <el-button size="small" @click="emit('addPoint')"><el-icon><Plus /></el-icon> 新增点位</el-button>
      </div>
    </el-form-item>
  </el-form>
</template>

<script setup lang="ts">
/**
 * 设备模板表单主体：宽屏第三栏与窄屏 1080px 弹窗共用。
 * 点位行使用自适应网格：宽弹窗保持多列横排，窄检查器自动折成多行卡片，
 * 避免为了塞进 380px 而出现横向滚动或字段被截断。
 */
import { Plus } from '@element-plus/icons-vue'
import ProtocolSelector from '@/components/industrial/ProtocolSelector.vue'
import DurationSelect from '@/components/industrial/DurationSelect.vue'
import { DATA_TYPES } from '@/composables/devices/decodeParams'
import { unitChoices } from '@/composables/devices/useUnits'

interface TemplateFormPoint {
  _uid: number
  name: string
  address: string
  function_code: number
  data_type: string
  unit: string
  ct_ratio: number | null
  pt_ratio: number | null
}

const props = defineProps<{
  form: {
    name: string
    description: string
    protocol: string
    defaultInterval: number
    points: TemplateFormPoint[]
  }
}>()
const emit = defineEmits<{
  (e: 'addPoint'): void
  (e: 'removePoint', index: number): void
}>()

// 父级持有 reactive 草稿；输入直接修改同一对象，dirty guard 与保存只认这一份状态。
const form = props.form

const FUNCTION_CODES = [
  { value: 3, label: '03 保持寄存器' },
  { value: 4, label: '04 输入寄存器' },
  { value: 1, label: '01 线圈' },
  { value: 2, label: '02 离散输入' },
]
</script>

<style scoped>
.tpl-hint { margin-left: 8px; color: var(--el-text-color-secondary); font-size: 12px; }
.point-list { width: 100%; min-width: 0; container-type: inline-size; }
.point-row {
  display: grid;
  grid-template-columns: minmax(110px, 1.3fr) minmax(90px, 1fr) minmax(130px, 1.4fr) minmax(90px, 1fr) minmax(90px, 1fr) 76px 76px auto;
  gap: 6px;
  align-items: center;
  margin-bottom: 8px;
  padding-bottom: 8px;
  border-bottom: 1px dashed var(--border-light);
}
.point-row > * { min-width: 0; }
.point-row :deep(.el-input),
.point-row :deep(.el-select),
.point-row :deep(.el-input-number) { width: 100%; min-width: 0; }
.point-remove { justify-self: start; }
/* 以表单实际宽度为准：宽弹窗保持单行多列，380px 检查器自动折成两列。 */
@container (max-width: 700px) {
  .point-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .point-remove { grid-column: 2; justify-self: end; }
}
</style>
