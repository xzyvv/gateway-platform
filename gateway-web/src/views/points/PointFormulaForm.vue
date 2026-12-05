<template>
  <el-form label-width="90px">
    <el-form-item label="名称"><el-input v-model="form.name" placeholder="请输入虚拟点位名称" /></el-form-item>
    <el-form-item label="设备">
      <el-select v-model="form.deviceId" filterable style="width: 100%">
        <el-option v-for="d in devices" :key="d.id" :label="d.name || d.id" :value="d.id" />
      </el-select>
    </el-form-item>
    <el-form-item label="公式">
      <el-input v-model="form.formula" type="textarea" :rows="3" placeholder="{voltage} * {current} * 0.85" />
      <div class="formula-help">
        <el-tag size="small" effect="plain">支持函数：ABS / ROUND / MAX / MIN / SQRT / POW / AVG / CEIL / FLOOR / LOG / EXP / IF</el-tag>
        <el-tag size="small" effect="plain">点位引用：{point_id}</el-tag>
        <el-tag size="small" effect="plain">常量：PI / E</el-tag>
        <el-tag size="small" type="info" effect="plain">LOG 为自然对数；^ 右结合</el-tag>
      </div>
    </el-form-item>
    <el-form-item label="单位">
      <!-- 与采集点位同源：纯下拉、禁止自定义，避免同义写法导致上行分组混乱 -->
      <el-select
        v-model="form.unit"
        filterable
        clearable
        placeholder="选择单位（可留空）"
        style="width: 100%"
      >
        <el-option v-for="u in unitChoices(form.unit)" :key="u" :label="u" :value="u" />
      </el-select>
    </el-form-item>
    <el-form-item label="小数位"><el-input-number v-model="form.decimals" :min="0" :max="6" controls-position="right" /></el-form-item>
    <el-form-item label="状态">
      <el-switch v-model="form.enabled" active-text="启用" inactive-text="停用" />
    </el-form-item>
    <el-form-item v-if="form.formula" label="引用点位">
      <div class="refs">
        <el-tag v-for="r in refs" :key="r" size="small" effect="plain">{{ r }}</el-tag>
        <el-tag v-if="refs.length === 0" type="info" size="small">无</el-tag>
      </div>
    </el-form-item>
    <el-form-item v-if="form.formula" label="公式校验">
      <el-tag :type="checkResult.valid ? 'success' : 'danger'" size="small">
        {{ checkResult.valid ? '语法通过' : checkResult.error }}
      </el-tag>
    </el-form-item>
  </el-form>
</template>

<script setup lang="ts">
/**
 * 虚拟点位表单主体：窄屏弹窗与宽屏检查器共用。
 * 表单状态仍由 PointFormula 持有；这里只负责字段渲染，避免两套布局出现不同校验口径。
 */
import { unitChoices } from '@/composables/devices/useUnits'

const props = defineProps<{
  form: {
    name: string
    deviceId: string
    formula: string
    unit: string
    decimals: number
    enabled: boolean
  }
  devices: Array<{ id: string; name: string }>
  refs: string[]
  checkResult: { valid: boolean; error?: string }
}>()

// 父级始终对同一个 reactive 对象 Object.assign，不会整体替换，因此可安全持有引用。
const form = props.form
</script>

<style scoped>
.formula-help {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  width: 100%;
  min-width: 0;
  margin-top: 6px;
}
/* el-tag 默认不换行；长函数清单在 380px 第三栏里会超出右边界。 */
.formula-help :deep(.el-tag) {
  max-width: 100%;
  height: auto;
  min-height: 20px;
  white-space: normal;
  overflow-wrap: anywhere;
}
.formula-help :deep(.el-tag__content) { min-width: 0; white-space: normal; }
.refs { display: flex; gap: 4px; flex-wrap: wrap; }
</style>
